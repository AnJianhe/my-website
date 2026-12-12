import { listKv } from "./kv-list.js";
/**
 * 站点后端：邀请码注册 / 登录 / 发文章。
 *
 * 存储全部复用已有的 KV 绑定 STATS（不再新增绑定，免去控制台操作）：
 *   u:<用户名>     用户 { name, salt, hash, iter, role, invite, createdAt }
 *   s:<会话token>  会话 { user, exp }
 *   i:<邀请码哈希> 邀请码使用状态 { user, at }
 *   p:<slug>       文章 { slug, title, body, author, tags, createdAt, updatedAt, published }
 *
 * 密码：PBKDF2-SHA256 + 每用户随机盐。迭代次数刻意压低（Workers 免费版 CPU 10ms）。
 */

import { isPublishedPost } from "./post-visibility.js";

// 会话有效期。Chromium 系浏览器（含鸿蒙 ArkWeb）对 cookie 生命周期的上限是 400 天，
// 写更长的值会被截断，所以这里就取 400 天。cookie 和 KV 记录用同一个值，避免一个过期一个还在。
const SESSION_TTL = 60 * 60 * 24 * 400; // 400 天
const PBKDF2_ITER = 10000;

/* ---------------- 工具 ---------------- */

const enc = new TextEncoder();

function json(obj, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(obj), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
			...extraHeaders,
		},
	});
}

function toHex(buf) {
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(str) {
	const d = await crypto.subtle.digest("SHA-256", enc.encode(str));
	return toHex(d);
}

async function pbkdf2(password, saltHex, iter) {
	const salt = new Uint8Array(saltHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
	const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" },
		key,
		256,
	);
	return toHex(bits);
}

function randomHex(bytes = 16) {
	const b = new Uint8Array(bytes);
	crypto.getRandomValues(b);
	return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
	if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
	let out = 0;
	for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return out === 0;
}

function getCookie(request, name) {
	const raw = request.headers.get("cookie") || "";
	for (const part of raw.split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k === name) return v.join("=");
	}
	return "";
}

function sessionCookie(token, maxAge = SESSION_TTL) {
	return `sid=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

async function readJson(request) {
	const ct = request.headers.get("content-type") || "";
	if (!ct.includes("application/json")) return null;
	try {
		return await request.json();
	} catch {
		return null;
	}
}

function cleanName(s) {
	return String(s || "").trim().toLowerCase();
}

/* ---------------- 用户 ---------------- */

async function getUser(env, name) {
	const raw = await env.STATS.get("u:" + cleanName(name));
	return raw ? JSON.parse(raw) : null;
}

async function putUser(env, user) {
	await env.STATS.put("u:" + cleanName(user.name), JSON.stringify(user));
}

async function currentUser(request, env) {
	// 优先 cookie；cookie 写不进去的设备（部分手机浏览器）用 Authorization: Bearer 兜底
	let token = getCookie(request, "sid");
	if (!token) {
		const auth = request.headers.get("authorization") || "";
		const m = /^Bearer\s+([0-9a-f]{64})$/i.exec(auth);
		if (m) token = m[1];
	}
	if (!token) return null;
	const raw = await env.STATS.get("s:" + token);
	if (!raw) return null;
	const s = JSON.parse(raw);
	if (!s.exp || s.exp < Date.now()) return null;
	return await getUser(env, s.user);
}

/* ---------------- 注册 / 登录 ---------------- */

async function loadInvites(env) {
	try {
		const res = await env.ASSETS.fetch(new Request("https://x/auth/invites.json"));
		if (!res.ok) return [];
		const data = await res.json();
		return data.invites || [];
	} catch {
		return [];
	}
}

async function handleRegister(request, env) {
	const body = await readJson(request);
	if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

	const name = String(body.name || "").trim();
	const password = String(body.password || "");
	const invite = String(body.invite || "").trim();

	if (name.length < 2 || name.length > 20) return json({ ok: false, error: "用户名需要 2–20 个字符" }, 400);
	if (!/^[\w\u4e00-\u9fa5-]+$/.test(name)) return json({ ok: false, error: "用户名只能用中英文、数字、下划线、短横线" }, 400);
	if (password.length < 8) return json({ ok: false, error: "密码至少 8 位" }, 400);
	if (!invite) return json({ ok: false, error: "需要邀请码" }, 400);

	if (await getUser(env, name)) return json({ ok: false, error: "用户名已被占用" }, 409);

	const inviteHash = await sha256Hex(invite);
	const invites = await loadInvites(env);
	const matched = invites.find((i) => safeEqual(i.hash, inviteHash));
	if (!matched) return json({ ok: false, error: "邀请码无效" }, 403);

	const used = await env.STATS.get("i:" + inviteHash);
	if (used) return json({ ok: false, error: "邀请码已被使用" }, 403);

	const salt = randomHex(16);
	const hash = await pbkdf2(password, salt, PBKDF2_ITER);
	const user = {
		name,
		salt,
		hash,
		iter: PBKDF2_ITER,
		role: matched.role === "admin" ? "admin" : "user",
		invite: inviteHash.slice(0, 8),
		createdAt: Date.now(),
	};

	await putUser(env, user);
	await env.STATS.put("i:" + inviteHash, JSON.stringify({ user: name, at: Date.now() }));

	return json({ ok: true, user: { name: user.name, role: user.role } });
}

async function handleLogin(request, env) {
	const body = await readJson(request);
	if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

	const name = String(body.name || "").trim();
	const password = String(body.password || "");
	const ip = request.headers.get("cf-connecting-ip") || "unknown";

	// 简单的暴力破解限制：同 IP 5 分钟内最多 10 次
	const rlKey = "r:" + ip;
	const attempts = Number((await env.STATS.get(rlKey)) || 0);
	if (attempts >= 10) return json({ ok: false, error: "尝试次数过多，请 5 分钟后再试" }, 429);

	const user = await getUser(env, name);
	if (!user) {
		await env.STATS.put(rlKey, String(attempts + 1), { expirationTtl: 300 });
		return json({ ok: false, error: "用户名或密码错误" }, 401);
	}

	const hash = await pbkdf2(password, user.salt, user.iter || PBKDF2_ITER);
	if (!safeEqual(hash, user.hash)) {
		await env.STATS.put(rlKey, String(attempts + 1), { expirationTtl: 300 });
		return json({ ok: false, error: "用户名或密码错误" }, 401);
	}

	await env.STATS.delete(rlKey);

	const token = randomHex(32);
	await env.STATS.put("s:" + token, JSON.stringify({ user: user.name, exp: Date.now() + SESSION_TTL * 1000 }), {
		expirationTtl: SESSION_TTL,
	});

	return json(
		// 同时返回 token：cookie 写不进去的浏览器可以存起来，用 Authorization: Bearer 兜底
		{ ok: true, user: { name: user.name, role: user.role }, token },
		200,
		{ "set-cookie": sessionCookie(token) },
	);
}

async function handleLogout(request, env) {
	const token = getCookie(request, "sid");
	if (token) await env.STATS.delete("s:" + token).catch(() => {});
	return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
}

/* ---------------- 文章 ---------------- */

function slugify(s) {
	const base = String(s || "")
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60);
	return base || "post-" + randomHex(4);
}

const P_LIMIT = 300;

async function handleCreatePost(request, env) {
	const user = await currentUser(request, env);
	if (!user) return json({ ok: false, error: "请先登录" }, 401);
	if (user.role === "rent_admin") return json({ ok: false, error: "没有文章权限" }, 403);

	const body = await readJson(request);
	if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

	const title = String(body.title || "").trim();
	const content = String(body.body || "");
	if (title.length < 2) return json({ ok: false, error: "标题太短" }, 400);
	if (content.length < 10) return json({ ok: false, error: "正文太短" }, 400);
	if (content.length > 200000) return json({ ok: false, error: "正文过长" }, 413);

	const id = Number((await env.STATS.get("cnt:p")) || 0) + 1;
	if (id > P_LIMIT) return json({ ok: false, error: "文章数量已达上限" }, 507);
	await env.STATS.put("cnt:p", String(id));

	const slug = slugify(title) + "-" + id;
	const post = {
		slug,
		title,
		body: content,
		author: user.name,
		description: String(body.description || "").slice(0, 200),
		category: String(body.category || "随笔").slice(0, 20),
		image: String(body.image || "").slice(0, 500),
		tags: Array.isArray(body.tags)
			? body.tags.slice(0, 8).map((t) => String(t).slice(0, 20))
			: [],
		series: String(body.series || "").slice(0, 40),
		seriesOrder: Number.isFinite(Number(body.seriesOrder)) ? Number(body.seriesOrder) : 0,
		draft: body.draft === true,
		pinned: body.pinned === true,
		createdAt: Date.now(),
		updatedAt: Date.now(),
		published: body.draft !== true,
	};
	await env.STATS.put("p:" + slug, JSON.stringify(post));

	return json({ ok: true, slug });
}

async function listPublishedPosts(env, source = "http.posts") {
	const out = [];
	let cursor;
	for (let i = 0; i < 4; i++) {
		const page = await listKv(env.STATS, source, { prefix: "p:", cursor, limit: 100 });
		for (const k of page.keys) {
			const raw = await env.STATS.get(k.name);
			if (raw) {
				try {
					const post = JSON.parse(raw);
					if (isPublishedPost(post)) out.push(post);
				} catch {}
			}
		}
		if (page.list_complete) break;
		cursor = page.cursor;
	}
	out.sort((a, b) => b.createdAt - a.createdAt);
	return out;
}

/** 管理员调整某个用户的角色（user / admin） */
async function handleSetRole(request, env) {
	const me = await currentUser(request, env);
	if (!me) return json({ ok: false, error: "请先登录" }, 401);
	if (me.role !== "admin") return json({ ok: false, error: "只有管理员能改权限" }, 403);
	if (request.headers.get("origin") !== new URL(request.url).origin) return json({ ok: false, error: "请求来源不合法" }, 403);

	const body = await readJson(request);
	if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

	const name = String(body.name || "").trim();
	const role = body.role === "rent_admin" ? "rent_admin" : body.role === "admin" ? "admin" : "user";
	if (!name) return json({ ok: false, error: "缺少用户名" }, 400);
	if (cleanName(name) === cleanName(me.name) && role !== "admin") {
		return json({ ok: false, error: "不能取消自己的管理员权限" }, 400);
	}

	const target = await getUser(env, name);
	if (!target) return json({ ok: false, error: "用户不存在" }, 404);

	target.role = role;
	await putUser(env, target);
	return json({ ok: true, user: { name: target.name, role: target.role } });
}

export {
	sessionCookie,
	handleSetRole,
	handleRegister,
	handleLogin,
	handleLogout,
	currentUser,
	handleCreatePost,
	listPublishedPosts,
	getUser,
	putUser,
	loadInvites,
	json,
	slugify,
	PBKDF2_ITER,
};
