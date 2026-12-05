/**
 * Worker 入口。
 *
 * 职责：
 *   1. 根路径 301 到 /blog/（静态构建发不出 301）
 *   2. /_stats 访问统计后台
 *   3. /login /register /write /p/ /admin 等运行时页面（不经过 Astro 构建）
 *   4. 其余交给静态资源
 *
 * 运行时页面意味着：新增文章不需要重新构建。
 */
import { handleStats, trackVisit } from "./stats.js";
import {
	currentUser,
	handleCreatePost,
	handleLogin,
	handleLogout,
	handleRegister,
	listPosts,
	loadInvites,
	handleSetRole,
	json,
} from "./auth.js";
import { adminPage, errorPage, listPage, postPage, writePage } from "./pages.js";
import { syncPostsToGitHub } from "./sync.js";

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		const path = url.pathname;

		// ---------- 统计 ----------
		if (path === "/_stats") return handleStats(request, env);

		// ---------- 认证 API ----------
		if (path === "/api/auth/register" && request.method === "POST") return handleRegister(request, env);
		if (path === "/api/auth/login" && request.method === "POST") return handleLogin(request, env);
		if (path === "/api/auth/logout" && request.method === "POST") return handleLogout(request, env);
		if (path === "/api/auth/me") {
			const user = await currentUser(request, env);
			return json(user ? { ok: true, user: { name: user.name, role: user.role } } : { ok: false });
		}

		// ---------- 文章 API ----------
		if (path === "/api/posts") {
			if (request.method === "POST") return handleCreatePost(request, env);
			const posts = await listPosts(env);
			return json({ ok: true, posts });
		}

		if (path === "/api/admin/role" && request.method === "POST") return handleSetRole(request, env);

		// 动态文章 sitemap（运行时文章不进 Astro 构建，需要单独给搜索引擎）
		if (path === "/sitemap-dynamic.xml") {
			const posts = await listPosts(env);
			const urls = posts
				.map((p) => {
					const when = new Date(p.createdAt).toISOString().slice(0, 10);
					return `  <url><loc>${url.origin}/p/${encodeURIComponent(p.slug)}/</loc><lastmod>${when}</lastmod></url>`;
				})
				.join("\n");
			const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${url.origin}/p/</loc></url>
${urls}
</urlset>`;
			return new Response(body, {
				headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=600" },
			});
		}

		// ---------- 运行时页面 ----------

		if (path === "/write" || path === "/write/") {
			const user = await currentUser(request, env);
			if (!user) return Response.redirect(url.origin + "/login/", 302);
			return html(writePage({ name: user.name, role: user.role }));
		}

		if (path === "/p" || path === "/p/") {
			const user = await currentUser(request, env);
			return html(listPage(await listPosts(env), user && { name: user.name, role: user.role }));
		}

		if (path.startsWith("/p/")) {
			const slug = decodeURIComponent(path.slice(3).replace(/\/$/, ""));
			const raw = slug ? await env.STATS.get("p:" + slug) : null;
			if (!raw) {
				// 已同步进仓库的文章：跳转到静态路径
				const target = slug ? await env.STATS.get("r:" + slug) : null;
				if (target) return Response.redirect(url.origin + target, 301);
				return html(errorPage(404, "没有这篇文章", null), 404);
			}
			const user = await currentUser(request, env);
			const post = JSON.parse(raw);
			return html(postPage(post, user && { name: user.name, role: user.role }));
		}

		if (path === "/admin" || path === "/admin/") {
			const user = await currentUser(request, env);
			if (!user) return Response.redirect(url.origin + "/login/", 302);
			if (user.role !== "admin") return html(errorPage(403, "只有管理员能进", { name: user.name, role: user.role }), 403);

			const invites = await loadInvites(env);
			const merged = [];
			for (const inv of invites) {
				const usedRaw = await env.STATS.get("i:" + inv.hash);
				const used = usedRaw ? JSON.parse(usedRaw) : null;
				merged.push({ role: inv.role, used: !!used, usedBy: used ? used.user : "" });
			}

			const users = [];
			let cursor;
			for (let i = 0; i < 4; i++) {
				const page = await env.STATS.list({ prefix: "u:", cursor, limit: 100 });
				for (const k of page.keys) {
					const raw = await env.STATS.get(k.name);
					if (raw) {
						try {
							const u = JSON.parse(raw);
							users.push({ name: u.name, role: u.role, createdAt: u.createdAt });
						} catch {}
					}
				}
				if (page.list_complete) break;
				cursor = page.cursor;
			}

			return html(adminPage(users, merged));
		}

		// ---------- 其余 ----------
		if (path === "/") return Response.redirect(url.origin + "/blog/", 301);

		trackVisit(request, env, ctx);

		return env.ASSETS.fetch(request);
	},
};

/** 定时任务：每 4 小时把 KV 文章写回 GitHub，成功即清空 */
export async function scheduled(event, env, ctx) {
	ctx.waitUntil(
		syncPostsToGitHub(env)
			.then((r) => console.log("sync:", JSON.stringify(r)))
			.catch((e) => console.error("sync failed:", e.message)),
	);
}

function html(body, status = 200) {
	return new Response(body, {
		status,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"x-robots-tag": "noindex",
		},
	});
}
