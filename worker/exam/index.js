/**
 * 工作室考核 · 路由（挂在主站 Worker 的 /exam 下）
 *
 * 主站 worker/index.js 里这样接：
 *   if (path === EXAM_BASE || path.startsWith(EXAM_BASE + "/")) {
 *     return handleExam(request, { KV: env.STATS, ADMIN_TOKEN: env.EXAM_ADMIN_TOKEN });
 *   }
 *
 * 存储用主站已有的 KV 绑定（STATS 命名空间），不额外建库；
 * 如果以后给主站加上 D1，把 env.DB 传进来就会自动切到 D1。
 */

import {
	ADMIN_TOKEN_ENV,
	DIRECTIONS,
	DIRECTION_BY_KEY,
	EXAM_BASE,
	EXAM_MINUTES,
	QUESTIONS_PER_EXAM,
	REQUIRE_INVITE,
} from "./config.js";
import { bankStats, findQuestion, grade, newSession, publicQuestions, validateApplicant } from "./exam.js";
import { INVITE_SET } from "./invites.js";
import { adminPage, applyPage, donePage, errorPage, examPage, homePage, submissionPage } from "./pages.js";
import { createStore } from "./store.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(data, status = 200) {
	return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function html(body, status = 200) {
	return new Response(body, {
		status,
		headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
	});
}

async function readJson(request) {
	if (!(request.headers.get("content-type") || "").includes("application/json")) return null;
	try {
		return await request.json();
	} catch {
		return null;
	}
}

const APPLY_LIMIT = 8;

async function rateLimited(env, request) {
	if (!env.KV) return false;
	const ip = request.headers.get("cf-connecting-ip") || "unknown";
	const key = `rl:apply:${ip}:${Math.floor(Date.now() / 3600000)}`;
	const n = Number((await env.KV.get(key)) || 0);
	if (n >= APPLY_LIMIT) return true;
	await env.KV.put(key, String(n + 1), { expirationTtl: 3700 });
	return false;
}

async function sha256Hex(text) {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 邀请码校验：必须命中哈希表，且没被用过 */
async function checkInvite(store, code) {
	const normalized = String(code || "").trim().toUpperCase();
	if (!normalized) return { ok: false, error: "请填写邀请码" };
	const hash = await sha256Hex(normalized);
	if (!INVITE_SET.has(hash)) return { ok: false, error: "邀请码无效，请找工作室确认" };
	const used = await store.getInvite(hash);
	if (used) return { ok: false, error: "这个邀请码已经被用掉了" };
	return { ok: true, hash };
}

function adminOk(env, url) {
	const expected = env[ADMIN_TOKEN_ENV];
	if (!expected) return false;
	const given = url.searchParams.get("token") || "";
	if (given.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}

/** 把 /exam/xxx 变成 /xxx */
function innerPath(pathname) {
	if (pathname === EXAM_BASE) return "/";
	if (pathname.startsWith(EXAM_BASE + "/")) return pathname.slice(EXAM_BASE.length);
	return pathname;
}

export async function handleExam(request, env) {
	const url = new URL(request.url);
	const path = innerPath(url.pathname);
	const store = createStore(env);

	// ---------- 自检 ----------
	if (path === "/health") {
		return json({
			ok: true,
			store: store ? store.kind : null,
			examMinutes: EXAM_MINUTES,
			questionsPerExam: QUESTIONS_PER_EXAM,
			bank: bankStats(),
		});
	}

	// ---------- 页面 ----------
	if (path === "/" || path === "/index.html") {
		return html(homePage(DIRECTIONS, bankStats()));
	}

	if (path === "/apply" || path === "/apply/") {
		return html(applyPage(DIRECTIONS));
	}

	if (path === "/done" || path === "/done/") {
		return html(donePage(0, 0));
	}

	// ---------- 抽题 ----------
	if (path === "/api/apply" && request.method === "POST") {
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);
		if (await rateLimited(env, request)) return json({ ok: false, error: "请求太频繁，请稍后再试" }, 429);

		const body = await readJson(request);
		if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

		const invalid = validateApplicant(body);
		if (invalid) return json({ ok: false, error: invalid }, 400);

		const direction = String(body.direction || "");
		if (!DIRECTION_BY_KEY.has(direction)) return json({ ok: false, error: "请选择一个有效方向" }, 400);

		let inviteHash = "";
		if (REQUIRE_INVITE) {
			const invite = await checkInvite(store, body.invite);
			if (!invite.ok) return json({ ok: false, error: invite.error }, 403);
			inviteHash = invite.hash;
		}

		const session = newSession({
			name: String(body.name).trim(),
			phone: String(body.phone).replace(/[\s-]/g, ""),
			source: String(body.source).trim(),
			direction,
			count: QUESTIONS_PER_EXAM,
		});
		if (!session) return json({ ok: false, error: "这个方向的题库暂时为空" }, 503);

		await store.createSession(session);
		if (inviteHash) await store.markInvite(inviteHash, { name: session.name, phone: session.phone });
		return json({
			ok: true,
			token: session.id,
			minutes: EXAM_MINUTES,
			questions: publicQuestions(session.questions),
		});
	}

	// ---------- 答题页 ----------
	if (path === "/exam" || path === "/exam/") {
		const token = url.searchParams.get("t") || "";
		if (!token) return html(errorPage(400, "缺少考核凭证，请重新开始"), 400);

		const session = store ? await store.getSession(token) : null;
		if (!session) return html(errorPage(404, "这次考核已失效，请重新开始"), 404);
		if (session.expiresAt < Date.now()) {
			await store.deleteSession(token);
			return html(errorPage(410, "这次考核已经超时，请重新开始"), 410);
		}

		const dir = DIRECTION_BY_KEY.get(session.direction);
		return html(examPage(session, dir ? dir.name : session.direction));
	}

	// ---------- 交卷 ----------
	if (path === "/api/submit" && request.method === "POST") {
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const body = await readJson(request);
		if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

		const token = String(body.token || "");
		const session = token ? await store.getSession(token) : null;
		if (!session) return json({ ok: false, error: "这次考核已失效或已交卷" }, 409);

		if (session.expiresAt + 5000 < Date.now()) {
			await store.deleteSession(token);
			return json({ ok: false, error: "已超过答题时间" }, 410);
		}

		const { score, total, detail } = grade(session.questions, Array.isArray(body.answers) ? body.answers : []);

		await store.saveSubmission({
			id: session.id,
			name: session.name,
			phone: session.phone,
			source: session.source,
			direction: session.direction,
			score,
			total,
			durationMs: Math.max(0, Date.now() - session.createdAt),
			answers: detail,
			createdAt: Date.now(),
			ip: request.headers.get("cf-connecting-ip") || "",
		});

		await store.deleteSession(token);
		return json({ ok: true, submitted: true });
	}

	// ---------- 后台 ----------
	if (path === "/admin" || path === "/admin/") {
		if (!env[ADMIN_TOKEN_ENV]) return html(errorPage(404, "后台未启用"), 404);
		if (!adminOk(env, url)) return html(errorPage(403, "口令不对"), 403);
		if (!store) return html(errorPage(500, "服务端未配置存储"), 500);

		const token = url.searchParams.get("token") || "";
		const subs = await store.listSubmissions(200);
		const count = await store.countSubmissions();

		if (url.searchParams.get("format") === "json") {
			return json({ ok: true, count, store: store.kind, submissions: subs });
		}
		return html(adminPage(subs, count, store.kind, token));
	}

	if (path === "/admin/submission" || path === "/admin/submission/") {
		if (!env[ADMIN_TOKEN_ENV]) return html(errorPage(404, "后台未启用"), 404);
		if (!adminOk(env, url)) return html(errorPage(403, "口令不对"), 403);
		if (!store) return html(errorPage(500, "服务端未配置存储"), 500);

		const id = url.searchParams.get("id") || "";
		const sub = id ? await store.getSubmission(id) : null;
		if (!sub) return html(errorPage(404, "没有这份答卷"), 404);

		const questions = (sub.answers || []).map((a) => findQuestion(a.id) || { q: "", options: [], answer: -1, explanation: "" });
		return html(submissionPage(sub, questions));
	}

	return html(errorPage(404, "页面不存在"), 404);
}
