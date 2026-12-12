import { listKv } from "./kv-list.js";
/**
 * 定时同步：把已发布的运行时文章写回 GitHub → 触发一次构建 → 清理已同步记录。
 *
 * 目的：让运行时发布保持即时，同时最终沉淀成受版本控制的静态文章（进 sitemap）。
 *
 * 需要的 Secret：
 *   GH_TOKEN  GitHub 个人令牌（对仓库有 contents:write 权限）
 */

import { isPublishedPost } from "./post-visibility.js";

const REPO = "AnJianhe/my-website";
const BRANCH = "master";
const API = "https://api.github.com";

async function gh(env, path, init = {}) {
	const res = await fetch(API + path, {
		...init,
		headers: {
			authorization: `Bearer ${env.GH_TOKEN}`,
			accept: "application/vnd.github+json",
			"content-type": "application/json",
			"user-agent": "cathe-worker",
			...(init.headers || {}),
		},
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`GitHub ${path} ${res.status}: ${text.slice(0, 200)}`);
	}
	return res.json();
}

function toBase64(str) {
	const bytes = new TextEncoder().encode(str);
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin);
}

function escapeYaml(s) {
	return String(s || "").replace(/"/g, '\\"').replace(/\n/g, " ");
}

function buildMarkdown(post) {
	const date = new Date(post.createdAt).toISOString().slice(0, 10);
	const plain = String(post.body || "")
		.replace(/[#>*`\[\]]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 60);
	const tags = Array.isArray(post.tags) && post.tags.length ? post.tags : ["随笔"];

	const desc = post.description ? post.description : plain;
	const cat = post.category || "随笔";
	const extra = [];
	if (post.image) extra.push(`image: "${escapeYaml(post.image)}"`);
	if (post.pinned === true) extra.push("pinned: true");
	if (post.series) {
		extra.push(`series: "${escapeYaml(post.series)}"`);
		if (post.seriesOrder) extra.push(`seriesOrder: ${Number(post.seriesOrder)}`);
	}

	return `---
title: "${escapeYaml(post.title)}"
published: ${date}
description: "${escapeYaml(desc)}"
${extra.join("\n")}${extra.length ? "\n" : ""}tags: [${tags.map((t) => `"${escapeYaml(t)}"`).join(", ")}]
category: "${escapeYaml(cat)}"
draft: ${post.draft === true ? "true" : "false"}
---

${post.body}
`;
}

async function listPublishedKvPosts(env) {
	const out = [];
	let cursor;
	for (let i = 0; i < 5; i++) {
		const page = await listKv(env.STATS, "cron.posts.sync", { prefix: "p:", cursor, limit: 100 });
		for (const k of page.keys) {
			const raw = await env.STATS.get(k.name);
			if (!raw) continue;
			try {
				const post = JSON.parse(raw);
			if (isPublishedPost(post)) out.push(post);
			} catch {}
		}
		if (page.list_complete) break;
		cursor = page.cursor;
	}
	return out;
}

/** 把已发布的 KV 文章合成一次提交推回仓库，成功后从 KV 删除 */
export async function syncPostsToGitHub(env) {
	if (!env.GH_TOKEN) return { ok: false, reason: "缺少 GH_TOKEN" };

	const posts = await listPublishedKvPosts(env);
	if (!posts.length) return { ok: true, synced: 0 };

	// 1. 拿当前 head
	const ref = await gh(env, `/repos/${REPO}/git/ref/heads/${BRANCH}`);
	const headSha = ref.object.sha;
	const headCommit = await gh(env, `/repos/${REPO}/git/commits/${headSha}`);
	const baseTree = headCommit.tree.sha;

	// 2. 每个文件建 blob
	const tree = [];
	for (const p of posts) {
		const content = buildMarkdown(p);
		const blob = await gh(env, `/repos/${REPO}/git/blobs`, {
			method: "POST",
			body: JSON.stringify({ content: toBase64(content), encoding: "base64" }),
		});
		tree.push({ path: `src/content/posts/${p.slug}.md`, mode: "100644", type: "blob", sha: blob.sha });
	}

	// 3. 建 tree + commit + 移动分支
	const newTree = await gh(env, `/repos/${REPO}/git/trees`, {
		method: "POST",
		body: JSON.stringify({ base_tree: baseTree, tree }),
	});
	const newCommit = await gh(env, `/repos/${REPO}/git/commits`, {
		method: "POST",
		body: JSON.stringify({
			message: `chore: 同步 ${posts.length} 篇运行时文章`,
			tree: newTree.sha,
			parents: [headSha],
		}),
	});
	await gh(env, `/repos/${REPO}/git/refs/heads/${BRANCH}`, {
		method: "PATCH",
		body: JSON.stringify({ sha: newCommit.sha }),
	});

	// 4. 成功后删除 KV 原文，并留下跳转记录（旧的 /p/<slug>/ 仍可访问）
	for (const p of posts) {
		await env.STATS.put("r:" + p.slug, `/posts/${p.slug}/`);
		await env.STATS.delete("p:" + p.slug);
	}

	return { ok: true, synced: posts.length, commit: newCommit.sha };
}
