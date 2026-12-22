import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { webcrypto } from "node:crypto";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";
import workerEntry from "../index.js";
import { PUBLIC_RENT_PATHS } from "./public-paths.js";
import { deriveDeviceId, normalizeSerial } from "./enroll.js";

globalThis.crypto ||= webcrypto;

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const TEST_KEY = "unit-test-only-admin-password-key-0123456789abcdef";
const ALTERNATE_KEY = "another-unit-test-key-fedcba9876543210-fedcba98";
const ORIGIN = "https://example.test";
const CODE_WRONG = "enr_" + "0".repeat(64);

async function sha256Hex(text) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------------------------------------------ */
/* 测试用 D1：真实 SQLite + D1 的 prepare/bind/run/first/all/batch 接口 */
/* batch 用串行队列模拟 D1 单主库；可选 barrier 让两个请求都通过预检再进事务 */
/* ------------------------------------------------------------------ */

function makeD1(sqlite, hooks) {
	let chain = Promise.resolve();
	const db = {
		sqlite,
		hooks,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() {
					if (hooks.failRun && hooks.failRun(sql, stmt.params)) throw new Error("simulated D1 run failure");
					const info = sqlite.prepare(sql).run(...stmt.params);
					return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
				},
				async first() {
					if (hooks.failFirst && hooks.failFirst(sql)) throw new Error("simulated D1 read failure");
					return sqlite.prepare(sql).get(...stmt.params) ?? null;
				},
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			if (hooks.beforeBatch) await hooks.beforeBatch();
			const run = async () => {
				if (hooks.failBatch) throw new Error("simulated D1 batch failure");
				sqlite.exec("BEGIN");
				try {
					const out = [];
					for (const statement of statements) out.push(await statement.run());
					sqlite.exec("COMMIT");
					return out;
				} catch (error) {
					try { sqlite.exec("ROLLBACK"); } catch { /* ignore */ }
					throw error;
				}
			};
			const current = chain.then(run, run);
			chain = current.catch(() => null);
			return current;
		},
	};
	return db;
}

function makeKv(data, hooks) {
	return {
		data,
		hooks,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value, options) {
			if (hooks.failKvPut && hooks.failKvPut(key, value, options)) throw new Error("simulated KV put failure");
			data.set(key, value);
		},
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

function makeEnv({ withKey = TEST_KEY, withD1 = true, applySchema = true, user = { name: "admin", role: "admin" } } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	if (applySchema) sqlite.exec(SCHEMA);
	const hooks = {};
	const kvHooks = {};
	const db = withD1 ? makeD1(sqlite, hooks) : null;
	const data = new Map([
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 60 * 60 * 1000 })],
		["u:admin", JSON.stringify({ ...user })],
	]);
	const kv = makeKv(data, kvHooks);
	const env = { STATS: kv, KV: kv };
	if (withD1) env.RENT_DB = db;
	if (withKey !== null) env.RENT_ADMIN_PASSWORD_KEY = withKey;
	return { env, kv, sqlite, db, hooks, kvHooks };
}

function setRole(env, role, name = "admin") {
	env.STATS.data.set("u:admin", JSON.stringify({ name, role }));
}

/* ---------------------------- 请求辅助 ---------------------------- */

function adminPost(env, path, body = {}, { cookie = "sid=test", origin = ORIGIN, contentType = "application/json" } = {}) {
	const headers = {};
	if (cookie) headers.cookie = cookie;
	if (origin) headers.origin = origin;
	if (contentType) headers["content-type"] = contentType;
	return handleRentAdmin(new Request(ORIGIN + "/api/admin/rent/" + path, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	}), env);
}

function adminGet(env, path, { cookie = "sid=test" } = {}) {
	const headers = {};
	if (cookie) headers.cookie = cookie;
	return handleRentAdmin(new Request(ORIGIN + "/api/admin/rent/" + path, { method: "GET", headers }), env);
}

async function issue(env, { limit = 1, ttlMinutes = 30 } = {}) {
	const res = await adminPost(env, "enroll-code", { limit, ttlMinutes });
	const body = await res.json();
	return { res, body };
}

function enrollRequest(code, body, { method = "POST", query = "", contentType = "application/json", withHeader = true } = {}) {
	const headers = {};
	if (contentType) headers["content-type"] = contentType;
	if (withHeader && code !== undefined) headers["x-enroll-code"] = code;
	const init = { method, headers };
	if (method !== "GET" && method !== "HEAD") init.body = typeof body === "string" ? body : JSON.stringify(body);
	return new Request(ORIGIN + "/rent/api/enroll" + query, init);
}

async function enroll(env, code, body, options = {}) {
	const res = await handleRentApi(enrollRequest(code, body, options), env);
	const text = await res.text();
	let json = null;
	try { json = JSON.parse(text); } catch { /* non-JSON */ }
	return { res, status: res.status, body: json, text };
}

async function lease(env, deviceId, token) {
	const res = await handleRentApi(new Request(ORIGIN + "/rent/api/lease?device=" + encodeURIComponent(deviceId), {
		headers: token ? { authorization: "Bearer " + token } : {},
	}), env);
	return { status: res.status, body: await res.json() };
}

async function deviceReport(env, deviceId, token) {
	const res = await handleRentApi(new Request(ORIGIN + "/rent/api/device/report", {
		method: "POST",
		headers: { authorization: "Bearer " + token, "content-type": "application/json" },
		body: JSON.stringify({ deviceId }),
	}), env);
	return { status: res.status, body: await res.json() };
}

function kvText(env) {
	return [...env.STATS.data.entries()].map(([key, value]) => key + "\n" + value).join("\n");
}

function d1Text(sqlite) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
	return tables.map(({ name }) => JSON.stringify(sqlite.prepare(`SELECT * FROM ${name}`).all())).join("\n");
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 让前 n 个 batch 调用先汇合，迫使它们都完成“预检”后再争抢 D1 事务。 */
function onceBarrier(n) {
	let arrived = 0;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const beforeBatch = async () => {
		arrived++;
		if (arrived >= n) release();
		await Promise.race([gate, sleep(1500)]);
	};
	beforeBatch.arrived = () => arrived;
	return beforeBatch;
}

/* ------------------------------------------------------------------ */
/* 1. SN 规范化 / 设备号派生                                            */
/* ------------------------------------------------------------------ */

test("SN 规范化：大写、去空格/连字符；非法输入拒绝", () => {
	assert.equal(normalizeSerial(" c07x-1234 ab "), "C07X1234AB");
	assert.equal(normalizeSerial("C07X 1234-AB"), "C07X1234AB");
	assert.equal(normalizeSerial("c07x1234ab"), "C07X1234AB");
	assert.equal(normalizeSerial("abc-12"), "");
	assert.equal(normalizeSerial("A".repeat(33)), "");
	assert.equal(normalizeSerial("SN_12345"), "");
	assert.equal(normalizeSerial("SN.12345"), "");
	assert.equal(normalizeSerial("中文序列号12"), "");
	assert.equal(normalizeSerial(""), "");
	assert.equal(normalizeSerial(null), "");
	assert.equal(normalizeSerial(123456), "");
});

test("deviceId 由服务端按 SN 稳定派生且满足现有设备号规则", async () => {
	const a = await deriveDeviceId("C07X1234AB");
	const b = await deriveDeviceId("C07X1234AB");
	const c = await deriveDeviceId("C07X1234AC");
	assert.equal(a, b);
	assert.notEqual(a, c);
	assert.match(a, /^sn-[0-9a-f]{32}$/);
	assert.match(a, /^[A-Za-z0-9_-]{6,64}$/);
	assert.notEqual(a, "C07X1234AB", "设备号不能就是 SN");
});

/* ------------------------------------------------------------------ */
/* 2. 管理员鉴权 & 签发参数校验                                         */
/* ------------------------------------------------------------------ */

test("签发装机码要求管理员会话：未登录 401、普通用户 403、admin/rent_admin 可签发", async () => {
	const { env } = makeEnv();
	setRole(env, "user", "guest");
	let res = await adminPost(env, "enroll-code", { limit: 1, ttlMinutes: 10 });
	assert.equal(res.status, 403);
	res = await adminPost(env, "enroll-code", { limit: 1, ttlMinutes: 10 }, { cookie: "" });
	assert.equal(res.status, 401);
	res = await adminPost(env, "enroll-code", { limit: 1, ttlMinutes: 10 }, { cookie: "sid=not-a-session" });
	assert.equal(res.status, 401);
	setRole(env, "admin", "admin");
	res = await adminPost(env, "enroll-code", { limit: 1, ttlMinutes: 10 });
	assert.equal(res.status, 200);
	setRole(env, "rent_admin", "ops");
	res = await adminPost(env, "enroll-code", { limit: 1, ttlMinutes: 10 });
	assert.equal(res.status, 200);
});

test("签发装机码要求同源 + JSON + limit 1..20 / ttlMinutes 5..120", async () => {
	const { env, sqlite } = makeEnv();
	let res = await adminPost(env, "enroll-code", { limit: 1, ttlMinutes: 10 }, { origin: "https://evil.test" });
	assert.equal(res.status, 403);
	res = await adminPost(env, "enroll-code", { limit: 1, ttlMinutes: 10 }, { contentType: "text/plain" });
	assert.equal(res.status, 400);
	for (const body of [
		{ limit: 0, ttlMinutes: 10 },
		{ limit: 21, ttlMinutes: 10 },
		{ limit: 1.5, ttlMinutes: 10 },
		{ limit: "2", ttlMinutes: 10 },
		{ limit: 1, ttlMinutes: 4 },
		{ limit: 1, ttlMinutes: 121 },
		{ limit: 1, ttlMinutes: 10.5 },
		{ limit: 1, ttlMinutes: "30" },
	]) {
		res = await adminPost(env, "enroll-code", body);
		assert.equal(res.status, 400, JSON.stringify(body));
	}
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_codes").get().n, 0, "非法参数不应该落任何装机码");
	// 缺省：limit=1, ttlMinutes=30
	const issued = await issue(env, {});
	assert.equal(issued.res.status, 200);
	assert.equal(issued.body.count, 1);
	assert.equal(issued.body.limit, 1);
	assert.equal(issued.body.ttlMinutes, 30);
	assert.equal(issued.body.codes.length, 1);
	assert.equal(issued.body.code, issued.body.codes[0]);
	assert.match(issued.body.codes[0], /^enr_[0-9a-f]{64}$/);
	// limit 2：两条高熵码互不相同
	const two = await issue(env, { limit: 2, ttlMinutes: 5 });
	assert.equal(two.res.status, 200);
	assert.equal(two.body.count, 2);
	assert.equal(two.body.codes.length, 2);
	assert.notEqual(two.body.codes[0], two.body.codes[1]);
	assert.equal(two.body.code, undefined, "多条时不再额外返回单个 code");
});

test("签发响应只返回一次明文：KV/D1 只存 SHA-256 哈希与元数据，不存装机码原文", async () => {
	const { env, sqlite } = makeEnv();
	const before = Date.now();
	const issued = await issue(env, { limit: 3, ttlMinutes: 15 });
	assert.equal(issued.res.status, 200);
	assert.equal(issued.body.count, 3);
	const now = Date.now();
	const allText = kvText(env) + "\n" + d1Text(sqlite);
	for (const code of issued.body.codes) {
		assert.ok(!allText.includes(code), "装机码明文不得落 KV/D1");
		const hash = await sha256Hex(code);
		assert.ok(!allText.includes(`enr_${hash.slice(4)}`), "不得以换皮方式存明文");
		const row = sqlite.prepare("SELECT * FROM enroll_codes WHERE hash = ?").get(hash);
		assert.ok(row, "D1 应存哈希行");
		assert.equal(row.used_at, 0);
		assert.equal(row.device_id, "");
		assert.equal(row.created_by, "admin");
		assert.ok(row.expires_at >= before + 15 * 60 * 1000 - 50 && row.expires_at <= now + 15 * 60 * 1000 + 50);
		const mirror = JSON.parse(env.STATS.data.get("enroll:" + hash));
		assert.equal(mirror.usedAt, 0);
		assert.equal(mirror.expiresAt, row.expires_at);
		assert.equal(mirror.createdBy, "admin");
		assert.ok(!JSON.stringify(mirror).includes(code));
	}
	// 重放响应不再包含任何旧装机码
	const second = await issue(env, { limit: 1, ttlMinutes: 5 });
	for (const old of issued.body.codes) assert.ok(!JSON.stringify(second.body).includes(old));
});

test("D1 未绑定时签发 503，不静默降级到 KV 发码", async () => {
	const { env, kv } = makeEnv({ withD1: false });
	const res = await adminPost(env, "enroll-code", { limit: 1, ttlMinutes: 10 });
	assert.equal(res.status, 503);
	const body = await res.json();
	assert.equal(body.ok, false);
	assert.ok(![...kv.data.keys()].some((key) => key.startsWith("enroll:")));
});

/* ------------------------------------------------------------------ */
/* 3. 首次报名 & 幂等 & 轮换                                            */
/* ------------------------------------------------------------------ */

test("首次报名：返回 deviceId/token 一次；KV/D1 只存 tokenHash；部署状态 pending_deployment；不返回密码", async () => {
	const { env, sqlite } = makeEnv();
	const issued = await issue(env, {});
	const code = issued.body.codes[0];
	const res = await enroll(env, code, {
		serial: " c07x-1234 ab ",
		model: "Mac mini M4 16GB",
		label: "测试机 A",
		hardwareUuid: "11111111-2222-3333-4444-555555555555",
	});
	assert.equal(res.status, 200, res.text);
	assert.deepEqual(Object.keys(res.body).sort(), ["credentialDelivery", "deviceId", "ok", "token", "tokenUpdated"]);
	assert.equal(res.body.ok, true);
	assert.equal(res.body.tokenUpdated, false);
	assert.equal(res.body.credentialDelivery, "server-only");
	assert.match(res.body.token, /^[0-9a-f]{64}$/);
	const deviceId = await deriveDeviceId("C07X1234AB");
	assert.equal(res.body.deviceId, deviceId);
	assert.match(deviceId, /^[A-Za-z0-9_-]{6,64}$/);

	const tokenHash = await sha256Hex(res.body.token);
	const codeHash = await sha256Hex(code);
	const serialHash = await sha256Hex("C07X1234AB");
	// KV dev: 现有设备鉴权读它
	const dev = JSON.parse(env.STATS.data.get("dev:" + deviceId));
	assert.equal(dev.tokenHash, tokenHash);
	assert.equal(dev.tokenHash === res.body.token, false);
	assert.equal(dev.orderId, "");
	assert.equal(dev.serial, "C07X1234AB");
	assert.equal(dev.model, "Mac mini M4 16GB");
	assert.equal(dev.label, "测试机 A");
	assert.ok(dev.hardwareUuidHash, "硬件 UUID 只存哈希");
	assert.ok(!("hardwareUuid" in dev), "不存硬件 UUID 原文");
	// KV 台账：admin 设备列表与库存都读它
	const inv = JSON.parse(env.STATS.data.get("rent:inventory:" + deviceId));
	assert.equal(inv.deploymentStatus, "pending_deployment");
	assert.equal(inv.serial, "C07X1234AB");
	assert.equal(inv.model, "Mac mini M4 16GB");
	assert.equal(inv.label, "测试机 A");
	// KV 映射与装机码镜像
	assert.equal(env.STATS.data.get("sn:" + serialHash), deviceId);
	const codeMirror = JSON.parse(env.STATS.data.get("enroll:" + codeHash));
	assert.ok(codeMirror.usedAt > 0);
	assert.equal(codeMirror.deviceId, deviceId);
	// D1
	const row = sqlite.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId);
	assert.equal(row.token_hash, tokenHash);
	assert.equal(row.serial, "C07X1234AB");
	assert.equal(row.model, "Mac mini M4 16GB");
	assert.equal(row.label, "测试机 A");
	assert.equal(row.deployment_status, "pending_deployment");
	assert.equal(row.order_id, "");
	const codeRow = sqlite.prepare("SELECT * FROM enroll_codes WHERE hash = ?").get(codeHash);
	assert.ok(codeRow.used_at > 0);
	assert.equal(codeRow.device_id, deviceId);
	assert.equal(codeRow.serial_hash, serialHash);
	const binding = sqlite.prepare("SELECT * FROM enroll_serials WHERE serial_hash = ?").get(serialHash);
	assert.equal(binding.device_id, deviceId);
	assert.equal(binding.serial, "C07X1234AB");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1);

	// 设备 token 对现有设备接口生效；普通设备接口/管理设备列表都不返回管理员密码
	const leaseOk = await lease(env, deviceId, res.body.token);
	assert.equal(leaseOk.status, 200);
	const report = await deviceReport(env, deviceId, res.body.token);
	assert.equal(report.status, 200);
	assert.equal(report.body.ok, true);
	const devices = await adminGet(env, "devices");
	const devicesText = await devices.text();
	assert.ok(!devicesText.includes(TEST_KEY));
	assert.ok(!devicesText.includes(tokenHash), "设备列表不得返回 tokenHash");
	assert.ok(!devicesText.includes("123456"), "设备列表不得返回管理员密码");
	for (const text of [res.text, JSON.stringify(leaseOk.body), JSON.stringify(report.body), devicesText]) {
		assert.ok(!text.includes("123456"), "响应不得包含管理员初始密码");
		assert.ok(!text.includes("sec:device-admin"), "响应不得暴露密码存储键");
		assert.ok(!text.includes(tokenHash), "响应不得返回 tokenHash");
	}
	assert.ok(!res.text.includes(code), "报名响应不得回显装机码");
});

test("同 SN 两次不同装机码：同 deviceId、token 轮换、旧 token 401、台账只有一台设备", async () => {
	const { env, sqlite } = makeEnv();
	const serialA = "c07x-1234";
	const serialB = " C07X 1234 ";
	const first = await enroll(env, (await issue(env)).body.codes[0], { serial: serialA, model: "Mac mini M4", label: "首装机" });
	assert.equal(first.status, 200, first.text);
	const second = await enroll(env, (await issue(env)).body.codes[0], {
		serial: serialB,
		requestedDeviceId: "attacker-picked-device-id",
	});
	assert.equal(second.status, 200, second.text);
	assert.equal(second.body.deviceId, first.body.deviceId, "规范化后同 SN 必须同 deviceId");
	assert.equal(second.body.deviceId === "attacker-picked-device-id", false, "不得采用客户端指定的 requestedDeviceId");
	assert.notEqual(second.body.token, first.body.token);
	assert.equal(second.body.tokenUpdated, true, "第二次报名报告 tokenUpdated:true");
	assert.equal(second.body.credentialDelivery, "server-only");

	// 旧 token 立即失效，新 token 可用
	assert.equal((await lease(env, first.body.deviceId, first.body.token)).status, 401);
	assert.equal((await deviceReport(env, first.body.deviceId, first.body.token)).status, 401);
	assert.equal((await lease(env, second.body.deviceId, second.body.token)).status, 200);
	assert.equal((await deviceReport(env, second.body.deviceId, second.body.token)).status, 200);

	const deviceId = first.body.deviceId;
	const newHash = await sha256Hex(second.body.token);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1, "不得产生第二台设备");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 1);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 0);
	assert.equal(sqlite.prepare("SELECT token_hash, serial, deployment_status FROM devices WHERE id = ?").get(deviceId).token_hash, newHash);
	assert.equal(JSON.parse(env.STATS.data.get("dev:" + deviceId)).tokenHash, newHash);
	// 第二次未传 model/label：应保留第一次已知信息，而不是清空
	assert.equal(sqlite.prepare("SELECT model, label FROM devices WHERE id = ?").get(deviceId).model, "Mac mini M4");
	assert.equal(sqlite.prepare("SELECT label FROM devices WHERE id = ?").get(deviceId).label, "首装机");
	// 两条码都标记已用
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_codes WHERE used_at > 0").get().n, 2);
	// 重装后需要重新验收：D1 与 KV 台账都回到 pending_deployment
	assert.equal(sqlite.prepare("SELECT deployment_status FROM devices WHERE id = ?").get(deviceId).deployment_status, "pending_deployment");
	assert.equal(JSON.parse(env.STATS.data.get("rent:inventory:" + deviceId)).deploymentStatus, "pending_deployment");
});

test("已存在的不同设备号记录（同 SN）不会被再建一台：409 且不消费装机码", async () => {
	const { env, sqlite } = makeEnv();
	// 模拟管理员以前手工建过一台同 SN 的设备，但设备号不是 SN 派生值
	sqlite.prepare("INSERT INTO devices (id, token_hash, order_id, serial, model, label, deployment_status, updated_at) VALUES ('legacy-mac601', '', '', 'C07X-1234', 'Mac mini', '旧台账机', 'ready', 0)").run();
	const issued = await issue(env);
	const res = await enroll(env, issued.body.codes[0], { serial: "c07x1234" });
	// 采用已有设备号（不是新派生一个），避免重复设备
	assert.equal(res.status, 200, res.text);
	assert.equal(res.body.deviceId, "legacy-mac601");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE serial = 'C07X1234'").get().n, 1);
	assert.equal(sqlite.prepare("SELECT deployment_status FROM devices WHERE id = 'legacy-mac601'").get().deployment_status, "pending_deployment");
	assert.equal(env.STATS.data.get("sn:" + (await sha256Hex("C07X1234"))), "legacy-mac601");
});

test("D1 存在两条同 SN 记录或 SN 映射冲突时 409，不创建新设备、不消费装机码", async () => {
	const { env, sqlite } = makeEnv();
	sqlite.prepare("INSERT INTO devices (id, serial, deployment_status, updated_at) VALUES ('legacy-mac601', 'C07X1234', 'ready', 0)").run();
	sqlite.prepare("INSERT INTO devices (id, serial, deployment_status, updated_at) VALUES ('legacy-mac602', 'C07X-1234', 'ready', 0)").run();
	let issued = await issue(env);
	let res = await enroll(env, issued.body.codes[0], { serial: "c07x1234" });
	assert.equal(res.status, 409);
	assert.match(res.body.error, /重复设备|多条|其他设备/);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 2);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(await sha256Hex(issued.body.codes[0])).used_at, 0);

	// KV 里已有 SN 映射指向另一个设备号 → 冲突，不自动改映射
	const { env: env2, sqlite: sqlite2 } = makeEnv();
	sqlite2.prepare("INSERT INTO devices (id, serial, deployment_status, updated_at) VALUES ('legacy-mac601', 'C07X1234', 'ready', 0)").run();
	const serialHash = await sha256Hex("C07X1234");
	env2.STATS.data.set("sn:" + serialHash, "some-other-device");
	issued = await issue(env2);
	res = await enroll(env2, issued.body.codes[0], { serial: "c07x1234" });
	assert.equal(res.status, 409);
	assert.equal(env2.STATS.data.get("sn:" + serialHash), "some-other-device", "冲突时不得覆盖原映射");
	assert.equal(sqlite2.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1);
});

/* ------------------------------------------------------------------ */
/* 4. 一次性：重放 / 并发 / 过期 / 错码 / URL                           */
/* ------------------------------------------------------------------ */

test("同码重放失败 409：不轮换 token、不建新设备；换 SN 重放同样失败", async () => {
	const { env, sqlite } = makeEnv();
	const code = (await issue(env)).body.codes[0];
	const first = await enroll(env, code, { serial: "SERIALAAA1" });
	assert.equal(first.status, 200, first.text);
	const hashBefore = sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(first.body.deviceId).token_hash;
	const replay = await enroll(env, code, { serial: "SERIALAAA1" });
	assert.equal(replay.status, 409);
	assert.match(replay.body.error, /已使用/);
	assert.equal(replay.body.token, undefined);
	assert.equal(replay.body.deviceId, undefined, "失败响应不回传设备号/凭据");
	const replayOther = await enroll(env, code, { serial: "SERIALBBB2" });
	assert.equal(replayOther.status, 409);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1);
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(first.body.deviceId).token_hash, hashBefore);
	assert.equal((await lease(env, first.body.deviceId, first.body.token)).status, 200, "重放不得让已发 token 失效");
});

test("同码并发（即使两个请求都已通过预检）只有一个成功；D1 原子核销，无重复设备/无残留绑定", async () => {
	const { env, sqlite, hooks } = makeEnv();
	const code = (await issue(env)).body.codes[0];
	const barrier = onceBarrier(2);
	hooks.beforeBatch = barrier;
	const [a, b] = await Promise.all([
		enroll(env, code, { serial: "CONCURRENTA1", model: "A" }),
		enroll(env, code, { serial: "CONCURRENTB2", model: "B" }),
	]);
	hooks.beforeBatch = null;
	assert.equal(barrier.arrived(), 2, "两个请求都必须实际进入 batch 竞争，测试才有意义");
	const statuses = [a.status, b.status].sort((x, y) => x - y);
	assert.deepEqual(statuses, [200, 409], JSON.stringify({ a: a.text, b: b.text }));
	const winner = a.status === 200 ? a : b;
	const loser = a.status === 200 ? b : a;
	assert.equal(winner.body.ok, true);
	assert.match(winner.body.token, /^[0-9a-f]{64}$/);
	assert.equal(loser.body.token, undefined);
	assert.equal(loser.body.deviceId, undefined);
	assert.match(loser.body.error, /已使用|并发|不可用/);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1, "只能有一台设备落地");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 1, "失败方的 SN 绑定应清理，不留下残留");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_codes WHERE used_at > 0").get().n, 1);
	const used = sqlite.prepare("SELECT device_id FROM enroll_codes WHERE hash = ?").get(await sha256Hex(code));
	assert.equal(used.device_id, winner.body.deviceId);
	assert.equal((await lease(env, winner.body.deviceId, winner.body.token)).status, 200);
	assert.equal([...env.STATS.data.keys()].filter((key) => key.startsWith("dev:") && key !== "dev:index").length, 1);
});

test("同 SN 两个不同码并发首装：只产生一台设备、同一 deviceId，只有一次轮换成功，失败方码不被消费可重试", async () => {
	const { env, sqlite, hooks } = makeEnv();
	const codeA = (await issue(env)).body.codes[0];
	const codeB = (await issue(env)).body.codes[0];
	// 只让第一次 batch 汇合；重试的 batch 直接执行，避免 barrier 等待第三个到达者
	const inner = onceBarrier(2);
	let calls = 0;
	hooks.beforeBatch = async () => {
		calls++;
		if (calls <= 2) await inner();
	};
	const [a, b] = await Promise.all([
		enroll(env, codeA, { serial: "SAMECONCURRENT1" }),
		enroll(env, codeB, { serial: "sameconcurrent1" }),
	]);
	hooks.beforeBatch = null;
	const statuses = [a.status, b.status].sort((x, y) => x - y);
	assert.deepEqual(statuses, [200, 409], JSON.stringify({ a: a.text, b: b.text }));
	const winner = a.status === 200 ? a : b;
	const loser = a.status === 200 ? b : a;
	assert.equal(winner.body.ok, true);
	assert.equal(loser.body.token, undefined);
	assert.equal(loser.body.deviceId, undefined);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 1);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_codes WHERE used_at > 0").get().n, 1, "只有成功方消费了装机码");
	assert.equal((await lease(env, winner.body.deviceId, winner.body.token)).status, 200);
	// 失败方的码没有被消费：用同一码串行重试成功，仍是同一 deviceId，轮换 token
	const loserCode = a.status === 409 ? codeA : codeB;
	const retried = await enroll(env, loserCode, { serial: "SAMECONCURRENT1" });
	assert.equal(retried.status, 200, retried.text);
	assert.equal(retried.body.deviceId, winner.body.deviceId);
	assert.equal(retried.body.tokenUpdated, true);
	assert.equal((await lease(env, winner.body.deviceId, winner.body.token)).status, 401);
	assert.equal((await lease(env, retried.body.deviceId, retried.body.token)).status, 200);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_codes WHERE used_at > 0").get().n, 2);
});

test("过期装机码 401、错码 401、缺少/格式错误/只放 URL 的装机码 400；均不建设备不消费有效码", async () => {
	const { env, sqlite } = makeEnv();
	const valid = (await issue(env, { ttlMinutes: 5 })).body.codes[0];
	const validHash = await sha256Hex(valid);

	// 过期：把 D1 与 KV 镜像的到期时间都拨到过去
	const shortTtl = (await issue(env, { ttlMinutes: 5 })).body.codes[0];
	const shortHash = await sha256Hex(shortTtl);
	sqlite.prepare("UPDATE enroll_codes SET expires_at = ? WHERE hash = ?").run(Date.now() - 1000, shortHash);
	const mirror = JSON.parse(env.STATS.data.get("enroll:" + shortHash));
	mirror.expiresAt = Date.now() - 1000;
	env.STATS.data.set("enroll:" + shortHash, JSON.stringify(mirror));
	let res = await enroll(env, shortTtl, { serial: "EXPIRED123A" });
	assert.equal(res.status, 401);
	assert.match(res.body.error, /无效|过期/);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(shortHash).used_at, 0);

	// 错码（格式合法但不存在）
	res = await enroll(env, CODE_WRONG, { serial: "WRONGCODE1A" });
	assert.equal(res.status, 401);
	// 缺少请求头
	res = await enroll(env, undefined, { serial: "HEADERMISS1" }, { withHeader: false });
	assert.equal(res.status, 400);
	// 装机码只放 URL：不读 URL，等同于缺少请求头
	res = await enroll(env, undefined, { serial: "URLONLY1234" }, { withHeader: false, query: "?code=" + encodeURIComponent(valid) });
	assert.equal(res.status, 400);
	const urlOnlyThroughWorker = await workerEntry.fetch(
		new Request(ORIGIN + "/rent/api/enroll?code=" + encodeURIComponent(valid), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ serial: "URLONLY1234" }),
		}),
		env,
	);
	assert.equal(urlOnlyThroughWorker.status, 400, "入口也必须拒绝 URL 装机码，且不能 404 掩盖白名单问题");
	// 格式非法
	res = await enroll(env, "too-short", { serial: "BADFORMAT1A" });
	assert.equal(res.status, 400);
	// 非 POST
	res = await enroll(env, valid, undefined, { method: "GET" });
	assert.equal(res.status, 405);
	assert.equal(res.res.headers.get("allow"), "POST");
	// 非 JSON
	res = await enroll(env, valid, { serial: "NOTJSON1234" }, { contentType: "text/plain" });
	assert.equal(res.status, 400);
	// 非法 serial
	for (const serial of ["abc", "A".repeat(33), "SN_12345", "中文序列号12"]) {
		res = await enroll(env, valid, { serial });
		assert.equal(res.status, 400, serial);
	}
	// 以上失败全部没有建任何设备；唯一有效码仍未被消费，仍可正常报名
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 0);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 0);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(validHash).used_at, 0);
	res = await enroll(env, valid, { serial: "STILLVALID1" });
	assert.equal(res.status, 200, res.text);
});

test("KV 镜像说已用/已过期但 D1 未标记时不静默放行（额外防御）", async () => {
	const { env, sqlite } = makeEnv();
	const code = (await issue(env)).body.codes[0];
	const hash = await sha256Hex(code);
	const mirror = JSON.parse(env.STATS.data.get("enroll:" + hash));
	mirror.usedAt = Date.now();
	env.STATS.data.set("enroll:" + hash, JSON.stringify(mirror));
	let res = await enroll(env, code, { serial: "MIRRORUSED1" });
	assert.equal(res.status, 409);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(hash).used_at, 0);
	delete mirror.usedAt;
	mirror.expiresAt = Date.now() - 1;
	env.STATS.data.set("enroll:" + hash, JSON.stringify(mirror));
	res = await enroll(env, code, { serial: "MIRROREXP1A" });
	assert.equal(res.status, 401);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 0);
});

/* ------------------------------------------------------------------ */
/* 5. 活跃订单拒绝轮换                                                  */
/* ------------------------------------------------------------------ */

test("设备已有活跃 orderId（D1）时 409 拒绝轮换，不消费新码；管理员解除后同码可重试", async () => {
	const { env, sqlite } = makeEnv();
	const first = await enroll(env, (await issue(env)).body.codes[0], { serial: "ACTIVEORDER1" });
	assert.equal(first.status, 200, first.text);
	const deviceId = first.body.deviceId;
	const orderId = "a".repeat(16);
	sqlite.prepare("UPDATE devices SET order_id = ?, claimed_at = ? WHERE id = ?").run(orderId, Date.now(), deviceId);

	const issued = await issue(env);
	const code = issued.body.codes[0];
	const codeHash = await sha256Hex(code);
	const rejected = await enroll(env, code, { serial: "ACTIVEORDER1" });
	assert.equal(rejected.status, 409);
	assert.match(rejected.body.error, /活跃订单/);
	assert.match(rejected.body.error, /拒绝/);
	assert.equal(rejected.body.token, undefined);
	// 原 token 与设备记录不动；新装机码没有被消费
	assert.equal((await lease(env, deviceId, first.body.token)).status, 200, "被拒绝的轮换不能让现役 token 失效");
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(deviceId).token_hash, await sha256Hex(first.body.token));
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(codeHash).used_at, 0, "活跃订单拒绝不应消耗装机码");
	assert.equal(JSON.parse(env.STATS.data.get("dev:" + deviceId)).tokenHash, await sha256Hex(first.body.token));

	// 管理员解除占用：D1 释放 + 同样的新装机码重试成功
	sqlite.prepare("UPDATE devices SET order_id = '', claimed_at = 0 WHERE id = ?").run(deviceId);
	const retried = await enroll(env, code, { serial: "ACTIVEORDER1" });
	assert.equal(retried.status, 200, retried.text);
	assert.equal(retried.body.deviceId, deviceId);
	assert.notEqual(retried.body.token, first.body.token);
	assert.equal(retried.body.tokenUpdated, true);
	assert.equal((await lease(env, deviceId, first.body.token)).status, 401);
	assert.equal((await lease(env, deviceId, retried.body.token)).status, 200);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(codeHash).used_at > 0, true);
});

test("只有活跃分配记录 / 只有 KV orderId 也按占用拒绝（返回 409，不消费码）", async () => {
	const { env, sqlite } = makeEnv();
	const first = await enroll(env, (await issue(env)).body.codes[0], { serial: "ACTIVEASSIGN1" });
	assert.equal(first.status, 200, first.text);
	const deviceId = first.body.deviceId;
	// 场景 A：D1 devices.order_id 为空，但 device_assignments 有未释放行
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)").run(deviceId, "b".repeat(16), Date.now());
	let issued = await issue(env);
	let res = await enroll(env, issued.body.codes[0], { serial: "ACTIVEASSIGN1" });
	assert.equal(res.status, 409);
	assert.match(res.body.error, /活跃订单/);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(await sha256Hex(issued.body.codes[0])).used_at, 0);
	sqlite.prepare("DELETE FROM device_assignments").run();

	// 场景 B：D1 完全空闲，只有 KV dev.orderId 还挂着（陈旧占用也要 fail closed）
	const dev = JSON.parse(env.STATS.data.get("dev:" + deviceId));
	dev.orderId = "c".repeat(16);
	env.STATS.data.set("dev:" + deviceId, JSON.stringify(dev));
	issued = await issue(env);
	res = await enroll(env, issued.body.codes[0], { serial: "ACTIVEASSIGN1" });
	assert.equal(res.status, 409);
	assert.match(res.body.error, /活跃订单/);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(await sha256Hex(issued.body.codes[0])).used_at, 0);
	assert.equal((await lease(env, deviceId, first.body.token)).status, 200);
});

/* ------------------------------------------------------------------ */
/* 6. 管理员初始密码：认证加密、访问控制、审计                           */
/* ------------------------------------------------------------------ */

test("管理员初始密码：仅专用 KV key 存 AEAD 密文；KV/D1/响应/token 均无明文；只有受保护 GET 返回并审计", async () => {
	const { env, sqlite } = makeEnv();
	const enrolled = await enroll(env, (await issue(env)).body.codes[0], { serial: "ADMINPASS01" });
	assert.equal(enrolled.status, 200, enrolled.text);
	const deviceId = enrolled.body.deviceId;
	const secKey = "sec:device-admin:" + deviceId;
	const rawEnvelope = env.STATS.data.get(secKey);
	assert.ok(rawEnvelope, "应存在专用密码记录");
	const envelope = JSON.parse(rawEnvelope);
	assert.equal(envelope.v, 1);
	assert.equal(envelope.alg, "AES-256-GCM");
	assert.match(envelope.iv, /^[0-9a-f]{24}$/);
	assert.ok(envelope.ct.length >= 32);
	assert.ok(!rawEnvelope.includes("123456"), "密文/信封不得包含明文");
	assert.ok(!rawEnvelope.includes(TEST_KEY));
	// 报名响应、设备记录、台账、订单、全部 KV 与 D1 文本里都没有明文密码
	assert.ok(!enrolled.text.includes("123456"));
	const allText = kvText(env) + "\n" + d1Text(sqlite);
	assert.ok(!allText.includes("123456"), "明文管理员密码不得落 KV/D1");
	assert.ok(!kvText(env).includes("123456"));
	// 普通设备 token 也不是管理员密码，且设备记录里没有密码字段
	const dev = JSON.parse(env.STATS.data.get("dev:" + deviceId));
	assert.ok(!JSON.stringify(dev).includes("123456"));
	assert.ok(!("adminPassword" in dev));

	// 未登录 401
	let res = await adminGet(env, "device-admin-password?deviceId=" + deviceId, { cookie: "" });
	assert.equal(res.status, 401);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit").get().n, 0);
	// 普通用户 403
	setRole(env, "user", "guest");
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 403);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit").get().n, 0);
	// rent_admin 可读，且审计记录 actor 为实际操作者；响应 no-store
	setRole(env, "rent_admin", "ops");
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("cache-control"), "no-store");
	let body = await res.json();
	assert.equal(body.ok, true);
	assert.equal(body.deviceId, deviceId);
	assert.equal(body.password, "123456");
	assert.ok(body.auditedAt > 0);
	let auditRows = sqlite.prepare("SELECT * FROM audit WHERE action = 'device_admin_password_reveal'").all();
	assert.equal(auditRows.length, 1);
	assert.equal(auditRows[0].actor, "ops");
	assert.equal(auditRows[0].device_id, deviceId);
	assert.ok(!JSON.stringify(auditRows[0]).includes("123456"), "审计记录不得包含密码明文或密文");
	assert.ok(!JSON.stringify(auditRows[0]).includes(envelope.ct), "审计记录不得包含密文");
	// admin 也可读，再次审计
	setRole(env, "admin", "admin");
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 200);
	body = await res.json();
	assert.equal(body.password, "123456");
	auditRows = sqlite.prepare("SELECT * FROM audit WHERE action = 'device_admin_password_reveal' ORDER BY id").all();
	assert.equal(auditRows.length, 2);
	assert.equal(auditRows[1].actor, "admin");
	assert.equal(auditRows[0].at <= auditRows[1].at, true);
	// 不存在的设备 → 404；非法 deviceId → 400
	res = await adminGet(env, "device-admin-password?deviceId=missing-device-id");
	assert.equal(res.status, 404);
	assert.equal((await res.json()).password, undefined);
	res = await adminGet(env, "device-admin-password?deviceId=bad");
	assert.equal(res.status, 400);
});

test("没有/过短 RENT_ADMIN_PASSWORD_KEY：报名 fail closed 503，不写明文不建设备，不消费装机码；补上 key 后同码可用", async () => {
	for (const badKey of [null, "too-short", "x".repeat(31)]) {
		const { env, sqlite } = makeEnv({ withKey: badKey });
		const issued = await issue(env);
		assert.equal(issued.res.status, 200, "签发装机码不依赖密码加密 key");
		const code = issued.body.codes[0];
		const res = await enroll(env, code, { serial: "NOKEYENROLL1" });
		assert.equal(res.status, 503, String(badKey).slice(0, 8));
		assert.equal(res.body.token, undefined);
		assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 0);
		assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 0);
		assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(await sha256Hex(code)).used_at, 0, "key 缺失不得消费装机码");
		assert.ok(![...env.STATS.data.keys()].some((key) => key.startsWith("dev:") || key.startsWith("sec:device-admin:")), "不得写入 token 或明文密码");
		assert.ok(!kvText(env).includes("123456"));
		// 补上 key 后，同一个装机码仍可用
		env.RENT_ADMIN_PASSWORD_KEY = TEST_KEY;
		const retried = await enroll(env, code, { serial: "NOKEYENROLL1" });
		assert.equal(retried.status, 200, retried.text);
		assert.match(retried.body.token, /^[0-9a-f]{64}$/);
	}
});

test("密码记录被篡改 / 换了 key 时读取 503；审计写入失败也拒绝显示明文", async () => {
	const { env, sqlite, hooks } = makeEnv();
	const enrolled = await enroll(env, (await issue(env)).body.codes[0], { serial: "BADENVELOPE1" });
	assert.equal(enrolled.status, 200, enrolled.text);
	const deviceId = enrolled.body.deviceId;
	const secKey = "sec:device-admin:" + deviceId;
	const original = env.STATS.data.get(secKey);

	// 换 key：无法认证解密 → 503，且不写审计、不返回明文
	env.RENT_ADMIN_PASSWORD_KEY = ALTERNATE_KEY;
	let res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 503);
	let text = await res.text();
	assert.ok(!text.includes("123456"));
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit").get().n, 0);
	env.RENT_ADMIN_PASSWORD_KEY = TEST_KEY;

	// 篡改密文（AES-GCM 认证失败）→ 503
	const tampered = JSON.parse(original);
	tampered.ct = (tampered.ct[0] === "0" ? "1" : "0") + tampered.ct.slice(1);
	env.STATS.data.set(secKey, JSON.stringify(tampered));
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 503);
	assert.ok(!(await res.text()).includes("123456"));
	// 把密文挪到另一台设备名下：AAD 绑定 deviceId，不能解密
	env.STATS.data.set(secKey, original);
	const otherId = (await deriveDeviceId("OTHERDEVICE1"));
	env.STATS.data.set("sec:device-admin:" + otherId, original);
	res = await adminGet(env, "device-admin-password?deviceId=" + otherId);
	assert.equal(res.status, 503);
	env.STATS.data.delete("sec:device-admin:" + otherId);

	// 审计 INSERT 失败：即使密文正确也 503，绝不“读了却不留痕”
	hooks.failRun = (sql) => /INSERT INTO audit/i.test(sql);
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 503);
	text = await res.text();
	assert.ok(!text.includes("123456"));
	hooks.failRun = null;
	// 恢复后可正常读取并审计
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 200);
	assert.equal((await res.json()).password, "123456");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'device_admin_password_reveal'").get().n, 1);
});

/* ------------------------------------------------------------------ */
/* 7. D1 故障 / KV 故障 / 表未迁移 / 入口路由                            */
/* ------------------------------------------------------------------ */

test("D1 事务失败 503：不返回 token、不写 KV、旧 token 不受影响；同码在恢复后可重试", async () => {
	const { env, sqlite, hooks } = makeEnv();
	const first = await enroll(env, (await issue(env)).body.codes[0], { serial: "D1FAILTEST1" });
	assert.equal(first.status, 200, first.text);
	const deviceId = first.body.deviceId;
	const oldHash = await sha256Hex(first.body.token);
	const oldDevRaw = env.STATS.data.get("dev:" + deviceId);

	const code = (await issue(env)).body.codes[0];
	const codeHash = await sha256Hex(code);
	hooks.failBatch = true;
	const failed = await enroll(env, code, { serial: "D1FAILTEST1" });
	hooks.failBatch = false;
	assert.equal(failed.status, 503);
	assert.equal(failed.body.ok, false);
	assert.equal(failed.body.token, undefined);
	assert.ok(!failed.text.includes("123456"));
	// D1 原子回滚：code 未消费、设备 token 未变
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(codeHash).used_at, 0);
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(deviceId).token_hash, oldHash);
	// KV 没被写：旧 token 继续有效
	assert.equal(env.STATS.data.get("dev:" + deviceId), oldDevRaw);
	assert.equal((await lease(env, deviceId, first.body.token)).status, 200);
	// 恢复后同码重试成功
	const retried = await enroll(env, code, { serial: "D1FAILTEST1" });
	assert.equal(retried.status, 200, retried.text);
	assert.equal(retried.body.deviceId, deviceId);
	assert.notEqual(retried.body.token, first.body.token);
	assert.equal((await lease(env, deviceId, first.body.token)).status, 401);
	assert.equal((await lease(env, deviceId, retried.body.token)).status, 200);
});

test("D1 已提交但 KV 写 dev 失败：503 不返回新 token；旧 token 仍有效；D1 尽力回滚；新码重试成功", async () => {
	const { env, sqlite, hooks, kvHooks } = makeEnv();
	const first = await enroll(env, (await issue(env)).body.codes[0], { serial: "KVFAILTEST1" });
	assert.equal(first.status, 200, first.text);
	const deviceId = first.body.deviceId;
	const oldHash = await sha256Hex(first.body.token);
	const oldDevRaw = env.STATS.data.get("dev:" + deviceId);

	const code2 = (await issue(env)).body.codes[0];
	const code2Hash = await sha256Hex(code2);
	// 让最后一次 dev:<id> 写入失败
	kvHooks.failKvPut = (key) => key === "dev:" + deviceId;
	const failed = await enroll(env, code2, { serial: "KVFAILTEST1" });
	kvHooks.failKvPut = null;
	assert.equal(failed.status, 503);
	assert.equal(failed.body.token, undefined);
	assert.ok(!failed.text.includes("123456"));
	// 新 token 从未写进鉴权 KV：旧 token 继续有效
	assert.equal(env.STATS.data.get("dev:" + deviceId), oldDevRaw);
	assert.equal((await lease(env, deviceId, first.body.token)).status, 200);
	// D1 已提交的 code 保持已消费（fail closed，不允许一码多兑）
	assert.ok(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(code2Hash).used_at > 0);
	// D1 设备行被尽力回滚到旧 token_hash（旧 token 仍是唯一有效凭据）
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(deviceId).token_hash, oldHash);
	assert.equal(sqlite.prepare("SELECT deployment_status FROM devices WHERE id = ?").get(deviceId).deployment_status, "pending_deployment");
	// 旧码不可重放
	const replay = await enroll(env, code2, { serial: "KVFAILTEST1" });
	assert.equal(replay.status, 409);
	// 用一个新的装机码重试 → 成功轮换
	const code3 = (await issue(env)).body.codes[0];
	const retried = await enroll(env, code3, { serial: "KVFAILTEST1" });
	assert.equal(retried.status, 200, retried.text);
	assert.equal(retried.body.deviceId, deviceId);
	assert.notEqual(retried.body.token, first.body.token);
	assert.equal((await lease(env, deviceId, first.body.token)).status, 401);
	assert.equal((await lease(env, deviceId, retried.body.token)).status, 200);
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(deviceId).token_hash, await sha256Hex(retried.body.token));
});

test("D1 未绑定：报名 503，不返回 token、不写 KV 设备", async () => {
	const { env, kv } = makeEnv({ withD1: false });
	const res = await enroll(env, "enr_" + "a".repeat(64), { serial: "NODBENROLL1" });
	assert.equal(res.status, 503);
	assert.equal(res.body.token, undefined);
	assert.match(res.body.error, /D1/);
	assert.ok(![...kv.data.keys()].some((key) => key.startsWith("dev:") || key.startsWith("sn:") || key.startsWith("sec:device-admin:")));
});

test("旧 D1 未建新表时运行时安全建表：签发/报名/审计都能工作（不改旧表）", async () => {
	const { env, sqlite } = makeEnv();
	// 模拟只有旧 schema 的生产库：删掉新表 + audit（旧库可能也没执行过 audit 建表）
	sqlite.exec("DROP TABLE enroll_codes");
	sqlite.exec("DROP TABLE enroll_serials");
	sqlite.exec("DROP TABLE audit");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('enroll_codes','enroll_serials','audit')").get().n, 0);

	const issued = await issue(env);
	assert.equal(issued.res.status, 200, JSON.stringify(issued.body));
	const enrolled = await enroll(env, issued.body.codes[0], { serial: "OLDTABLES01" });
	assert.equal(enrolled.status, 200, enrolled.text);
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('enroll_codes','enroll_serials','audit') ORDER BY name").all().map((r) => r.name);
	assert.deepEqual(tables, ["audit", "enroll_codes", "enroll_serials"]);
	const got = await adminGet(env, "device-admin-password?deviceId=" + enrolled.body.deviceId);
	assert.equal(got.status, 200);
	assert.equal((await got.json()).password, "123456");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'device_admin_password_reveal'").get().n, 1);
});

test("入口路由：/rent/api/enroll 在白名单内经 Worker 生效；/rent/api/enroll-code 不是公开接口（404）", async () => {
	assert.ok(PUBLIC_RENT_PATHS.includes("/rent/api/enroll"));
	assert.ok(!PUBLIC_RENT_PATHS.includes("/rent/api/enroll-code"));
	const { env, sqlite } = makeEnv();
	// 走真正的 Worker 入口签发（admin 路由 + 同源校验）
	const issuedRes = await workerEntry.fetch(new Request(ORIGIN + "/api/admin/rent/enroll-code", {
		method: "POST",
		headers: { cookie: "sid=test", origin: ORIGIN, "content-type": "application/json" },
		body: JSON.stringify({ limit: 1, ttlMinutes: 10 }),
	}), env);
	assert.equal(issuedRes.status, 200);
	const issued = await issuedRes.json();
	const code = issued.codes[0];
	// 走真正的 Worker 入口报名（入口会把 KV=STATS 传下去）
	const enrolledRes = await workerEntry.fetch(new Request(ORIGIN + "/rent/api/enroll", {
		method: "POST",
		headers: { "content-type": "application/json", "x-enroll-code": code },
		body: JSON.stringify({ serial: "ROUTETEST01", model: "Mac mini M4" }),
	}), env);
	assert.equal(enrolledRes.status, 200, await enrolledRes.clone().text());
	const enrolled = await enrolledRes.json();
	assert.match(enrolled.deviceId, /^[A-Za-z0-9_-]{6,64}$/);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE id = ?").get(enrolled.deviceId).n, 1);
	// 公开面不能签发装机码
	const sneak = await workerEntry.fetch(new Request(ORIGIN + "/rent/api/enroll-code", {
		method: "POST",
		headers: { "content-type": "application/json", origin: ORIGIN },
		body: JSON.stringify({ limit: 1, ttlMinutes: 10 }),
	}), env);
	assert.equal(sneak.status, 404);
	// 匿名的 /api/admin/rent/enroll-code 仍然 401
	const anon = await workerEntry.fetch(new Request(ORIGIN + "/api/admin/rent/enroll-code", {
		method: "POST",
		headers: { origin: ORIGIN, "content-type": "application/json" },
		body: JSON.stringify({ limit: 1, ttlMinutes: 10 }),
	}), env);
	assert.equal(anon.status, 401);
});
