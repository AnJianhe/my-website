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

/* ---------------- 登录会话 / 限流（D1 兜底） ---------------- */

/**
 * Cloudflare KV 免费版每天只有 1000 次写入，和访问统计、设备心跳共用。
 * 额度耗尽后 KV 写入会抛错（429 / free usage limit），登录不能因此 500：
 *   · 会话：先写 KV；KV 写失败再写 D1（RENT_DB）。只有成功落盘才发 token，绝不发"假会话"。
 *   · 限流：D1 可用时直接用 D1 原子计数；D1 不可用才退回 KV。
 * D1 里只存 token 的 SHA-256 和 IP 的哈希，不存明文 token / IP。
 */
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;

const AUTH_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS auth_sessions (
		token_hash TEXT PRIMARY KEY,
		user TEXT NOT NULL,
		exp INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS auth_login_attempts (
		ip_hash TEXT PRIMARY KEY,
		count INTEGER NOT NULL,
		exp INTEGER NOT NULL
	)`,
];
const authSchemaReady = new WeakSet();

function hasD1(env) {
	return !!(env && env.RENT_DB && typeof env.RENT_DB.prepare === "function");
}

/** 幂等建表：生产 D1 可能还没执行过新 schema；只建新表，不改旧表。 */
async function ensureAuthSchema(env) {
	if (!hasD1(env)) throw new Error("D1 not bound");
	const db = env.RENT_DB;
	if (authSchemaReady.has(db)) return db;
	for (const sql of AUTH_SCHEMA_STATEMENTS) await db.prepare(sql).run();
	authSchemaReady.add(db);
	return db;
}

async function putSessionD1(env, token, session) {
	const db = await ensureAuthSchema(env);
	await db
		.prepare("INSERT OR REPLACE INTO auth_sessions (token_hash, user, exp) VALUES (?1, ?2, ?3)")
		.bind(await sha256Hex(token), session.user, session.exp)
		.run();
}

async function getSessionD1(env, token) {
	if (!hasD1(env) || !/^[0-9a-f]{64}$/i.test(token)) return null;
	try {
		const db = await ensureAuthSchema(env);
		const row = await db
			.prepare("SELECT user, exp FROM auth_sessions WHERE token_hash = ?1")
			.bind(await sha256Hex(token))
			.first();
		if (!row || typeof row.user !== "string" || !row.user) return null;
		return { user: row.user, exp: Number(row.exp) || 0 };
	} catch {
		return null;
	}
}

async function deleteSessionD1(env, token) {
	if (!hasD1(env) || !/^[0-9a-f]{64}$/i.test(token)) return;
	try {
		const db = await ensureAuthSchema(env);
		await db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?1").bind(await sha256Hex(token)).run();
	} catch { /* 清 cookie 已能登出；D1 清理失败不阻塞 */ }
}

/**
 * 读取某个 IP 的登录失败计数。优先 D1（不占 KV 写入额度）；D1 未绑定或查询失败时退回 KV。
 * 两者都读不到时向上抛，由 handleLogin 返回 503，不能伪装成“用户名或密码错误”。
 */
async function readLoginAttempts(env, ip) {
	if (hasD1(env)) {
		try {
			const db = await ensureAuthSchema(env);
			const key = await sha256Hex("login-ip:" + ip);
			const row = await db.prepare("SELECT count, exp FROM auth_login_attempts WHERE ip_hash = ?1").bind(key).first();
			const exp = row ? Number(row.exp) || 0 : 0;
			return { store: "d1", key, count: exp > Date.now() ? Number(row.count) || 0 : 0 };
		} catch { /* D1 故障时退回 KV */ }
	}
	const key = "r:" + ip;
	return { store: "kv", key, count: Number((await env.STATS.get(key)) || 0) };
}

/**
 * 记一次登录失败。返回 true 表示计数已落盘；false 表示 KV / D1 都写不进去，
 * 此时无法保证“5 分钟 10 次”的限流，调用方应返回 503，而不是静默放行成 401。
 */
async function recordFailedLogin(env, ip, attempt) {
	if (attempt.store === "d1") {
		try {
			const db = await ensureAuthSchema(env);
			const now = Date.now();
			const exp = now + LOGIN_WINDOW_MS;
			await db
				.prepare(
					`INSERT INTO auth_login_attempts (ip_hash, count, exp) VALUES (?1, 1, ?2)
					ON CONFLICT(ip_hash) DO UPDATE SET
						count = CASE WHEN auth_login_attempts.exp > ?3 THEN auth_login_attempts.count + 1 ELSE 1 END,
						exp = CASE WHEN auth_login_attempts.exp > ?3 THEN auth_login_attempts.exp ELSE ?2 END`,
				)
				.bind(attempt.key, exp, now)
				.run();
			return true;
		} catch { /* D1 写失败时退回 KV */ }
	}
	try {
		const key = "r:" + ip;
		const current = Number((await env.STATS.get(key)) || 0);
		await env.STATS.put(key, String(current + 1), { expirationTtl: 300 });
		return true;
	} catch {
		return false;
	}
}

async function clearLoginAttempts(env, ip, attempt) {
	// 成功登录后把两套计数都清掉，避免 D1/KV 切换时留下旧的 429 记录。
	try {
		if (attempt.store === "d1") {
			const db = await ensureAuthSchema(env);
			await db.prepare("DELETE FROM auth_login_attempts WHERE ip_hash = ?1").bind(attempt.key).run();
		}
	} catch {}
	try { await env.STATS.delete("r:" + ip); } catch {}
}

async function currentUser(request, env) {
	// 显式 Bearer 表示当前页面选择的会话，不能被残留的旧 Cookie 覆盖。
	// 有 Authorization 但格式不对时拒绝，不退回另一账号的 Cookie。
	const auth = request.headers.get("authorization");
	const match = auth === null ? null : /^Bearer\s+([0-9a-f]{64})$/i.exec(auth);
	const token = auth === null ? getCookie(request, "sid") : (match ? match[1] : "");
	if (!token) return null;
	// KV 未绑定属于部署故障，保持和以前一样向上抛（由各入口转 503/500），不要伪装成“未登录”。
	if (!env.STATS || typeof env.STATS.get !== "function") throw new Error("STATS KV not bound");
	let s = null;
	try {
		const raw = await env.STATS.get("s:" + token);
		if (raw) s = JSON.parse(raw);
	} catch {
		s = null;
	}
	// KV 没有（例如 KV 写入额度耗尽时会话落在 D1）再查 D1 兜底
	if (!s) s = await getSessionD1(env, token);
	if (!s || !s.exp || s.exp < Date.now()) return null;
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

	// 简单的暴力破解限制：同 IP 5 分钟内最多 10 次。
	// 限流状态读不到（KV/D1 都故障）时既不能校验密码，也不能说成“用户名或密码错误”，明确返回 503。
	let attempt;
	let user;
	try {
		attempt = await readLoginAttempts(env, ip);
		if (attempt.count >= LOGIN_MAX_ATTEMPTS) return json({ ok: false, error: "尝试次数过多，请 5 分钟后再试" }, 429);
		user = await getUser(env, name);
	} catch {
		return json({ ok: false, error: "登录服务暂时不可用，请稍后再试" }, 503);
	}

	if (!user) {
		if (!(await recordFailedLogin(env, ip, attempt))) return json({ ok: false, error: "登录服务暂时不可用，请稍后再试" }, 503);
		return json({ ok: false, error: "用户名或密码错误" }, 401);
	}

	const hash = await pbkdf2(password, user.salt, user.iter || PBKDF2_ITER);
	if (!safeEqual(hash, user.hash)) {
		if (!(await recordFailedLogin(env, ip, attempt))) return json({ ok: false, error: "登录服务暂时不可用，请稍后再试" }, 503);
		return json({ ok: false, error: "用户名或密码错误" }, 401);
	}

	// 密码已通过：清限流是尽力而为，不能因为清理失败把成功登录变成 500。
	await clearLoginAttempts(env, ip, attempt);

	const token = randomHex(32);
	const session = { user: user.name, exp: Date.now() + SESSION_TTL * 1000 };
	let saved = false;
	let kvError = null;
	try {
		await env.STATS.put("s:" + token, JSON.stringify(session), { expirationTtl: SESSION_TTL });
		saved = true;
	} catch (error) {
		kvError = error;
	}
	if (!saved) {
		// KV 写入额度耗尽（429）等：会话退回 D1。只有 D1 写成功才发 token；都失败则明确 503。
		try {
			await putSessionD1(env, token, session);
			saved = true;
		} catch (d1Error) {
			console.error("login session persist failed", {
				kv: kvError instanceof Error ? String(kvError.message || "").slice(0, 160) : "error",
				d1: d1Error instanceof Error ? String(d1Error.message || "").slice(0, 160) : "error",
			});
		}
	}
	if (!saved) return json({ ok: false, error: "登录服务暂时不可用，请稍后再试" }, 503);

	return json(
		// 同时返回 token：cookie 写不进去的浏览器可以存起来，用 Authorization: Bearer 兜底
		{ ok: true, user: { name: user.name, role: user.role }, token },
		200,
		{ "set-cookie": sessionCookie(token) },
	);
}

async function handleLogout(request, env) {
	const cookie = getCookie(request, "sid");
	const match = /^Bearer\s+([0-9a-f]{64})$/i.exec(request.headers.get("authorization") || "");
	for (const token of new Set([cookie, match && match[1]].filter(Boolean))) {
		await env.STATS.delete("s:" + token).catch(() => {});
		await deleteSessionD1(env, token);
	}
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
