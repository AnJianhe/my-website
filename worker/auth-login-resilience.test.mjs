import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { currentUser, handleLogin, handleLogout } from "./auth.js";
import worker from "./index.js";

globalThis.crypto ||= webcrypto;

const encoder = new TextEncoder();

async function sha256Hex(value) {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function passwordHash(password, saltHex) {
	const salt = new Uint8Array(saltHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
	const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 10000, hash: "SHA-256" }, key, 256);
	return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 模拟 KV：可分别模拟读取失败（额度/故障）与写入失败（free usage limit 429）。 */
function makeKv({ failRead = false, failWrite = false } = {}) {
	const data = new Map();
	const puts = [];
	const deletes = [];
	let readFails = failRead;
	let writeFails = failWrite;
	return {
		data,
		puts,
		deletes,
		setReadFails(value) { readFails = value; },
		setWriteFails(value) { writeFails = value; },
		async get(key) {
			if (readFails) throw new Error("KV GET failed: free usage limit");
			return data.has(key) ? data.get(key) : null;
		},
		async put(key, value, options) {
			if (writeFails) throw new Error("KV PUT failed: 429 free usage limit");
			puts.push({ key, options });
			data.set(key, value);
		},
		async delete(key) {
			if (writeFails) throw new Error("KV DELETE failed: 429 free usage limit");
			deletes.push(key);
			data.delete(key);
		},
	};
}

/** 只认本文件用到的几条 SQL 的 D1 假实现，足够验证建表、会话、限流与失败分支。 */
function makeD1({ failAll = false, failSessionWrite = false, failAttemptWrite = false } = {}) {
	const sessions = new Map();
	const attempts = new Map();
	const calls = [];
	const prepare = (sql) => {
		const text = String(sql).replace(/\s+/g, " ").trim();
		let params = [];
		const stmt = {
			bind(...args) { params = args; return stmt; },
			async run() {
				calls.push({ sql: text, params });
				if (failAll) throw new Error("D1 unavailable");
				if (text.startsWith("CREATE TABLE")) return { success: true };
				if (text.startsWith("INSERT OR REPLACE INTO auth_sessions")) {
					if (failSessionWrite) throw new Error("D1 session write failed");
					sessions.set(params[0], { user: params[1], exp: params[2] });
					return { success: true };
				}
				if (text.startsWith("DELETE FROM auth_sessions")) { sessions.delete(params[0]); return { success: true }; }
				if (text.startsWith("INSERT INTO auth_login_attempts")) {
					if (failAttemptWrite) throw new Error("D1 attempt write failed");
					const [key, exp, now] = params;
					const prev = attempts.get(key);
					if (prev && prev.exp > now) attempts.set(key, { count: prev.count + 1, exp: prev.exp });
					else attempts.set(key, { count: 1, exp });
					return { success: true };
				}
				if (text.startsWith("DELETE FROM auth_login_attempts")) { attempts.delete(params[0]); return { success: true }; }
				throw new Error("unexpected SQL run: " + text);
			},
			async first() {
				calls.push({ sql: text, params });
				if (failAll) throw new Error("D1 unavailable");
				if (text.startsWith("SELECT user, exp FROM auth_sessions")) return sessions.get(params[0]) ?? null;
				if (text.startsWith("SELECT count, exp FROM auth_login_attempts")) return attempts.get(params[0]) ?? null;
				throw new Error("unexpected SQL first: " + text);
			},
		};
		return stmt;
	};
	return { sessions, attempts, calls, prepare };
}

async function seedUser(kv, name, password, role = "user") {
	const salt = "00112233445566778899aabbccddeeff";
	const hash = await passwordHash(password, salt);
	const user = { name, salt, hash, iter: 10000, role, invite: "test-only", createdAt: Date.now() };
	kv.data.set("u:" + name.toLowerCase(), JSON.stringify(user));
	return user;
}

const IP = "203.0.113.7";

function loginRequest(name, password, { ip = IP, headers = {} } = {}) {
	return new Request("https://example.test/api/auth/login", {
		method: "POST",
		headers: { "content-type": "application/json", origin: "https://example.test", "cf-connecting-ip": ip, ...headers },
		body: JSON.stringify({ name, password }),
	});
}

function meRequest({ cookie = "", bearer = "" } = {}) {
	return new Request("https://example.test/api/auth/me", {
		headers: { ...(cookie ? { cookie } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
	});
}

test("KV 写入额度耗尽且没有 D1：不存在账号返回明确 503，而不是 500 或“密码错误”", async () => {
	const kv = makeKv({ failWrite: true });
	const res = await handleLogin(loginRequest("__nonexistent__", "not-a-real-password"), { STATS: kv });
	assert.equal(res.status, 503);
	const body = await res.json();
	assert.equal(body.ok, false);
	assert.match(body.error, /登录服务暂时不可用/);
	assert.equal(body.error.includes("用户名或密码错误"), false, "KV 限额故障不能伪成凭据错误");
	assert.equal(body.token, undefined);
});

test("D1 限流兜底：KV 写失败时不存在账号仍 401，10 次后第 11 次 429，且 KV r: 键从未写入", async () => {
	const kv = makeKv({ failWrite: true });
	const db = makeD1();
	const env = { STATS: kv, RENT_DB: db };
	for (let i = 0; i < 10; i++) {
		const res = await handleLogin(loginRequest("__nonexistent__", "not-a-real-password"), env);
		assert.equal(res.status, 401, `第 ${i + 1} 次失败应是 401`);
		const body = await res.json();
		assert.equal(body.ok, false);
		assert.match(body.error, /用户名或密码错误/);
	}
	const blocked = await handleLogin(loginRequest("__nonexistent__", "not-a-real-password"), env);
	assert.equal(blocked.status, 429);
	assert.match((await blocked.json()).error, /尝试次数过多/);
	assert.equal(db.attempts.size, 1);
	assert.equal([...db.attempts.values()][0].count, 10);
	assert.equal([...kv.data.keys()].some((key) => key.startsWith("r:")), false);
	assert.ok(db.calls.some((call) => call.sql.startsWith("CREATE TABLE IF NOT EXISTS auth_login_attempts")));
});

test("D1 限流窗口过期后重新计数；限流账户哈希不落 IP 明文", async () => {
	const kv = makeKv({ failWrite: true });
	const db = makeD1();
	const env = { STATS: kv, RENT_DB: db };
	const ip = "203.0.113.9";
	const ipKey = await sha256Hex("login-ip:" + ip);
	db.attempts.set(ipKey, { count: 10, exp: Date.now() - 1000 });
	const res = await handleLogin(loginRequest("__nonexistent__", "not-a-real-password", { ip }), env);
	assert.equal(res.status, 401);
	assert.equal(ipKey.includes(ip), false);
	assert.equal(db.attempts.get(ipKey).count, 1);
});

test("真实账号 + KV 起限流/会话写入都失败：D1 兜底登录成功，currentUser 可读，logout 两边清", async () => {
	const kv = makeKv({ failWrite: true });
	const db = makeD1();
	const env = { STATS: kv, RENT_DB: db };
	await seedUser(kv, "alice", "correct-horse-1");
	const res = await handleLogin(loginRequest("alice", "correct-horse-1"), env);
	assert.equal(res.status, 200, "密码正确时不应因为 KV 写失败而 500");
	const body = await res.json();
	assert.equal(body.ok, true);
	assert.equal(body.user.name, "alice");
	assert.match(body.token, /^[0-9a-f]{64}$/);
	const cookie = res.headers.get("set-cookie").split(";")[0];
	assert.match(cookie, /^sid=[0-9a-f]{64}$/);
	// 会话只在 D1，且 D1 只存 token 的 SHA-256，不存明文
	assert.equal([...kv.data.keys()].some((key) => key.startsWith("s:")), false);
	assert.equal(db.sessions.size, 1);
	const tokenHash = [...db.sessions.keys()][0];
	assert.equal(tokenHash, await sha256Hex(body.token));
	assert.equal(JSON.stringify(db.sessions.get(tokenHash)).includes(body.token), false);
	// cookie 与 Bearer 都能认出登录态
	assert.equal((await currentUser(meRequest({ cookie }), env))?.name, "alice");
	assert.equal((await currentUser(meRequest({ bearer: body.token }), env))?.name, "alice");
	// 登出：D1 会话删除，之后认不出登录态
	const out = await handleLogout(new Request("https://example.test/api/auth/logout", { method: "POST", headers: { cookie } }), env);
	assert.equal(out.status, 200);
	assert.equal(db.sessions.size, 0);
	assert.equal(await currentUser(meRequest({ cookie }), env), null);
});

test("KV 正常时仍优先写 KV 会话，不额外写 D1 会话", async () => {
	const kv = makeKv();
	const db = makeD1();
	const env = { STATS: kv, RENT_DB: db };
	await seedUser(kv, "bob", "correct-horse-2");
	const res = await handleLogin(loginRequest("bob", "correct-horse-2"), env);
	assert.equal(res.status, 200);
	const { token } = await res.json();
	assert.ok(kv.data.has("s:" + token), "KV 健康时应使用原来的 KV 会话");
	assert.equal(db.sessions.size, 0);
	assert.equal((await currentUser(meRequest({ cookie: "sid=" + token }), env))?.name, "bob");
});

test("旧 KV 会话继续有效（D1 完全不可用也不影响）", async () => {
	const kv = makeKv();
	const env = { STATS: kv, RENT_DB: makeD1({ failAll: true }) };
	await seedUser(kv, "legacy", "unused-password");
	const token = "a".repeat(64);
	kv.data.set("s:" + token, JSON.stringify({ user: "legacy", exp: Date.now() + 60000 }));
	assert.equal((await currentUser(meRequest({ cookie: "sid=" + token }), env))?.name, "legacy");
});

test("KV 与 D1 限流写都失败时返回 503，不静默放行成 401/成功", async () => {
	const kv = makeKv({ failWrite: true });
	const db = makeD1({ failAttemptWrite: true });
	const res = await handleLogin(loginRequest("__nonexistent__", "not-a-real-password"), { STATS: kv, RENT_DB: db });
	assert.equal(res.status, 503);
	const body = await res.json();
	assert.equal(body.ok, false);
	assert.match(body.error, /登录服务暂时不可用/);
});

test("KV 读失败（无 D1 / 有 D1）都明确返回 503，不伪成“用户名或密码错误”", async () => {
	const noD1 = await handleLogin(loginRequest("__nonexistent__", "not-a-real-password"), { STATS: makeKv({ failRead: true }) });
	assert.equal(noD1.status, 503);
	assert.equal((await noD1.json()).error.includes("用户名或密码错误"), false);

	const withD1 = await handleLogin(loginRequest("__nonexistent__", "not-a-real-password"), {
		STATS: makeKv({ failRead: true }),
		RENT_DB: makeD1(),
	});
	assert.equal(withD1.status, 503, "限流能读但用户记录读不到，也不能说成凭据错误");
	assert.equal((await withD1.json()).error.includes("用户名或密码错误"), false);
});

test("会话 KV/D1 都写不进去时返回 503 且不返回 token / Set-Cookie（绝不发假会话）", async () => {
	const kv = makeKv({ failWrite: true });
	const db = makeD1({ failSessionWrite: true });
	const env = { STATS: kv, RENT_DB: db };
	await seedUser(kv, "carol", "correct-horse-3");
	const originalError = console.error;
	const logs = [];
	console.error = (...args) => logs.push(args);
	try {
		const res = await handleLogin(loginRequest("carol", "correct-horse-3"), env);
		assert.equal(res.status, 503);
		const body = await res.json();
		assert.equal(body.ok, false);
		assert.equal(body.token, undefined);
		assert.match(body.error, /登录服务暂时不可用/);
		assert.equal(res.headers.get("set-cookie"), null);
	} finally {
		console.error = originalError;
	}
	assert.ok(logs.some((args) => args[0] === "login session persist failed"), "会话落盘失败应留下日志");
});

test("错误密码计数后，正确密码登录成功会清掉 D1 失败计数", async () => {
	const kv = makeKv();
	const db = makeD1();
	const env = { STATS: kv, RENT_DB: db };
	await seedUser(kv, "dave", "correct-horse-4");
	for (let i = 0; i < 2; i++) {
		const res = await handleLogin(loginRequest("dave", "wrong-password"), env);
		assert.equal(res.status, 401);
	}
	assert.equal(db.attempts.size, 1);
	assert.equal([...db.attempts.values()][0].count, 2);
	const ok = await handleLogin(loginRequest("dave", "correct-horse-4"), env);
	assert.equal(ok.status, 200);
	assert.equal(db.attempts.size, 0, "成功登录后应清掉失败计数");
});

test("经 worker 路由（KV 写限额）：不存在账号是 401 而不是 uncaught 500；正确凭据 200 且 /api/auth/me 可读", async () => {
	const kv = makeKv({ failWrite: true });
	const db = makeD1();
	const env = { STATS: kv, RENT_DB: db, ASSETS: { async fetch() { return new Response("", { status: 404 }); } } };
	await seedUser(kv, "erin", "correct-horse-5");
	const login = (name, password) =>
		new Request("https://mycathe.cn/api/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json", origin: "https://mycathe.cn", "cf-connecting-ip": IP },
			body: JSON.stringify({ name, password }),
		});

	const bad = await worker.fetch(login("__cathe_healthcheck_nonexistent__", "not-a-real-password"), env, {});
	assert.equal(bad.status, 401);
	assert.equal((await bad.json()).ok, false);

	const good = await worker.fetch(login("erin", "correct-horse-5"), env, {});
	assert.equal(good.status, 200);
	const body = await good.json();
	assert.equal(body.ok, true);
	const me = await worker.fetch(new Request("https://mycathe.cn/api/auth/me", { headers: { cookie: "sid=" + body.token } }), env, {});
	assert.equal(me.status, 200);
	const meBody = await me.json();
	assert.equal(meBody.ok, true);
	assert.equal(meBody.user.name, "erin");
});

test("Bearer 会话优先于旧 Cookie，非法 Bearer 不回退旧账号，退出撤销两者", async () => {
 const kv=makeKv(); await seedUser(kv,'alice','password-alice','user'); await seedUser(kv,'admin','password-admin','admin');
 const a='a'.repeat(64), b='b'.repeat(64), exp=Date.now()+60000;
 kv.data.set('s:'+a,JSON.stringify({user:'alice',exp})); kv.data.set('s:'+b,JSON.stringify({user:'admin',exp}));
 const env={STATS:kv};
 assert.equal((await currentUser(meRequest({cookie:'sid='+a,bearer:b}),env)).name,'admin');
 assert.equal(await currentUser(meRequest({cookie:'sid='+a,bearer:'not-valid'}),env),null);
 const req=new Request('https://example.test/api/auth/logout',{method:'POST',headers:{cookie:'sid='+a,authorization:'Bearer '+b}});
 await handleLogout(req,env); assert.equal(kv.data.has('s:'+a),false); assert.equal(kv.data.has('s:'+b),false);
});
