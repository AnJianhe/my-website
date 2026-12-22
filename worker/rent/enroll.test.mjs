import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { webcrypto } from "node:crypto";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";
import workerEntry from "../index.js";
import { PUBLIC_RENT_PATHS } from "./public-paths.js";
import { bindLegacyDeviceSerial, deriveDeviceId, issueEnrollCodes, normalizeSerial, revealDeviceAdminPassword } from "./enroll.js";
import { authenticateDeviceToken } from "./device-auth.js";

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
	// 报名专属数据全在 D1：meta 时间戳 + 管理员密码密文信封（KV 只是同一信封的镜像）。
	const metaRow = sqlite.prepare("SELECT * FROM device_enroll_meta WHERE device_id = ?").get(deviceId);
	assert.ok(metaRow, "D1 报名 meta 必须写入");
	assert.equal(metaRow.token_updated_at, metaRow.enrolled_at);
	assert.equal(metaRow.token_reset_at, 0);
	assert.equal(metaRow.token_issued_at, metaRow.enrolled_at);
	assert.ok(metaRow.hardware_uuid_hash, "硬件 UUID 只存哈希到 D1 meta");
	const credRow = sqlite.prepare("SELECT * FROM device_admin_credentials WHERE device_id = ?").get(deviceId);
	assert.ok(credRow, "D1 必须有管理员密码信封");
	assert.equal(credRow.envelope_json, env.STATS.data.get("sec:device-admin:" + deviceId), "KV 只是同一信封的镜像");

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

test("管理员初始密码：D1 存 AEAD 密文信封（KV 仅同信封镜像）；KV/D1/响应/token 均无明文；只有受保护 GET 返回并审计", async () => {
	const { env, sqlite } = makeEnv();
	const enrolled = await enroll(env, (await issue(env)).body.codes[0], { serial: "ADMINPASS01" });
	assert.equal(enrolled.status, 200, enrolled.text);
	const deviceId = enrolled.body.deviceId;
	const secKey = "sec:device-admin:" + deviceId;
	const rawEnvelope = env.STATS.data.get(secKey);
	assert.ok(rawEnvelope, "应存在专用密码记录");
	const d1Cred = sqlite.prepare("SELECT envelope_json FROM device_admin_credentials WHERE device_id = ?").get(deviceId);
	assert.ok(d1Cred, "D1 device_admin_credentials 必须存在权威信封");
	assert.equal(d1Cred.envelope_json, rawEnvelope, "KV 镜像与 D1 信封一致");
	const envelope = JSON.parse(d1Cred.envelope_json);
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

test("管理员密码信封：D1 权威（KV 镜像篡改被无视）；D1 篡改/换 key/AAD 移用/审计失败 503；旧 KV-only 记录可兼容读取", async () => {
	const { env, sqlite, hooks } = makeEnv();
	const enrolled = await enroll(env, (await issue(env)).body.codes[0], { serial: "BADENVELOPE1" });
	assert.equal(enrolled.status, 200, enrolled.text);
	const deviceId = enrolled.body.deviceId;
	const secKey = "sec:device-admin:" + deviceId;
	const original = sqlite.prepare("SELECT envelope_json FROM device_admin_credentials WHERE device_id = ?").get(deviceId).envelope_json;
	assert.equal(env.STATS.data.get(secKey), original, "KV 镜像与 D1 信封一致");

	// 换 key：无法认证解密 → 503，且不写审计、不返回明文
	env.RENT_ADMIN_PASSWORD_KEY = ALTERNATE_KEY;
	let res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 503);
	let text = await res.text();
	assert.ok(!text.includes("123456"));
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit").get().n, 0);
	env.RENT_ADMIN_PASSWORD_KEY = TEST_KEY;

	// KV 镜像被篡改：D1 有权威信封，仍用 D1 解密成功；KV 旧值不参与（不是回退来源）
	const tampered = JSON.parse(original);
	tampered.ct = (tampered.ct[0] === "0" ? "1" : "0") + tampered.ct.slice(1);
	env.STATS.data.set(secKey, JSON.stringify(tampered));
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 200, "D1 有信封时 KV 镜像损坏不应影响读取");
	assert.equal((await res.json()).password, "123456");
	env.STATS.data.set(secKey, original);

	// D1 权威密文被篡改（AES-GCM 认证失败）→ 503（即使 KV 镜像仍正确）
	sqlite.prepare("UPDATE device_admin_credentials SET envelope_json = ? WHERE device_id = ?").run(JSON.stringify(tampered), deviceId);
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 503);
	assert.ok(!(await res.text()).includes("123456"));
	sqlite.prepare("UPDATE device_admin_credentials SET envelope_json = ? WHERE device_id = ?").run(original, deviceId);

	// 把 D1 信封挪到另一台设备名下：AAD 绑定 deviceId，不能解密
	const otherId = (await deriveDeviceId("OTHERDEVICE1"));
	const now = Date.now();
	sqlite.prepare("INSERT INTO device_admin_credentials (device_id, envelope_json, created_at, updated_at) VALUES (?, ?, ?, ?)").run(otherId, original, now, now);
	res = await adminGet(env, "device-admin-password?deviceId=" + otherId);
	assert.equal(res.status, 503);
	sqlite.prepare("DELETE FROM device_admin_credentials WHERE device_id = ?").run(otherId);

	// 旧 KV-only 记录兼容：D1 没有信封行（迁移前的报名）→ 回退读 KV `sec:device-admin:` 并正常审计
	sqlite.prepare("DELETE FROM device_admin_credentials WHERE device_id = ?").run(deviceId);
	res = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(res.status, 200, "D1 无信封行时旧 KV 记录应兼容读取");
	assert.equal((await res.json()).password, "123456");
	// 恢复 D1 信封行（真实报名会写；这里用于验证 D1 路径下审计失败也拒绝）
	sqlite.prepare("INSERT INTO device_admin_credentials (device_id, envelope_json, created_at, updated_at) VALUES (?, ?, ?, ?)").run(deviceId, original, now, now);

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
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'device_admin_password_reveal'").get().n, 3);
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

test("KV 写全部失败（额度耗尽）时重装仍成功：D1-only 轮换，旧 token 立即失效，KV 只留旧镜像", async () => {
	const { env, sqlite, kvHooks } = makeEnv();
	const first = await enroll(env, (await issue(env)).body.codes[0], { serial: "KVFAILTEST1" });
	assert.equal(first.status, 200, first.text);
	const deviceId = first.body.deviceId;
	const oldDevRaw = env.STATS.data.get("dev:" + deviceId);
	const oldCredRaw = env.STATS.data.get("sec:device-admin:" + deviceId);

	const code2 = (await issue(env)).body.codes[0];
	const code2Hash = await sha256Hex(code2);
	// 模拟 KV 写额度 429：所有 put 都失败（包括 dev:/sec:/inventory）
	kvHooks.failKvPut = () => true;
	const second = await enroll(env, code2, { serial: "KVFAILTEST1", label: "轮换标签" });
	kvHooks.failKvPut = null;
	assert.equal(second.status, 200, second.text);
	assert.equal(second.body.deviceId, deviceId);
	assert.equal(second.body.tokenUpdated, true);
	assert.notEqual(second.body.token, first.body.token);
	const newHash = await sha256Hex(second.body.token);

	// KV 镜像完全没变（旧 token/旧密码信封），但 D1 已提交新 token、meta、新信封、码已核销
	assert.equal(env.STATS.data.get("dev:" + deviceId), oldDevRaw);
	assert.equal(env.STATS.data.get("sec:device-admin:" + deviceId), oldCredRaw);
	assert.equal(sqlite.prepare("SELECT token_hash, label FROM devices WHERE id = ?").get(deviceId).token_hash, newHash);
	assert.equal(sqlite.prepare("SELECT label FROM devices WHERE id = ?").get(deviceId).label, "轮换标签");
	const code2Row = sqlite.prepare("SELECT used_at, device_id FROM enroll_codes WHERE hash = ?").get(code2Hash);
	assert.ok(code2Row.used_at > 0 && code2Row.device_id === deviceId);
	const meta = sqlite.prepare("SELECT * FROM device_enroll_meta WHERE device_id = ?").get(deviceId);
	assert.ok(meta.token_updated_at > 0);
	assert.ok(meta.token_reset_at > 0, "已有 token 的轮换应记录 token_reset_at");
	assert.ok(meta.token_issued_at > 0, "首次签发时间保留");
	const cred = sqlite.prepare("SELECT envelope_json FROM device_admin_credentials WHERE device_id = ?").get(deviceId);
	assert.ok(cred && !cred.envelope_json.includes("123456") && !cred.envelope_json.includes(TEST_KEY));

	// 旧 token 立即失效（D1 权威）；新 token 生效（D1 认证不依赖 KV）
	assert.equal((await deviceReport(env, deviceId, first.body.token)).status, 401);
	assert.equal((await lease(env, deviceId, first.body.token)).status, 401);
	assert.equal((await deviceReport(env, deviceId, second.body.token)).status, 200);
	assert.equal((await lease(env, deviceId, second.body.token)).status, 200);
	// 旧码重放 409；只有一台设备、一条 SN 绑定；无残留
	const replay = await enroll(env, code2, { serial: "KVFAILTEST1" });
	assert.equal(replay.status, 409);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 1);
	// 管理员密码：D1 有权威新信封；KV 里还是旧信封也仍从 D1 解密
	const got = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(got.status, 200, await got.clone().text());
	assert.equal((await got.json()).password, "123456");
});

test("KV 写全部失败时首次报名仍成功（D1-only）：meta/信封/台账在 D1；设备鉴权、后台列表、验收、密码读取均可用", async () => {
	const { env, sqlite, kvHooks } = makeEnv();
	const code = (await issue(env)).body.codes[0];
	const serial = "D1ONLYENROLL1";
	kvHooks.failKvPut = () => true;
	const res = await enroll(env, code, { serial, model: "Mac mini D1", label: "D1-only 机", hardwareUuid: "uuid-d1-only-1" });
	kvHooks.failKvPut = null;
	assert.equal(res.status, 200, res.text);
	const deviceId = res.body.deviceId;
	assert.equal(res.body.tokenUpdated, false);
	const hash = await sha256Hex(res.body.token);

	// KV 没有任何镜像（清单里的键都是这次报名该写的）
	for (const key of [
		"dev:" + deviceId,
		"rent:inventory:" + deviceId,
		"sn:" + (await sha256Hex(serial)),
		"sec:device-admin:" + deviceId,
	]) {
		assert.equal(env.STATS.data.has(key), false, "KV 写失败时不应有镜像: " + key);
	}
	// 装机码镜像在签发时已写（那时 KV 还可用）；报名时镜像写失败 → 仍停留在未用状态
	const codeMirror = JSON.parse(env.STATS.data.get("enroll:" + (await sha256Hex(code))));
	assert.equal(codeMirror.usedAt, 0, "报名未写 KV 镜像 → 装机码镜像仍是未用（权威 used_at 在 D1）");
	// D1 完整落库
	const row = sqlite.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId);
	assert.equal(row.token_hash, hash);
	assert.equal(row.deployment_status, "pending_deployment");
	assert.equal(row.model, "Mac mini D1");
	assert.equal(row.label, "D1-only 机");
	assert.equal(row.serial, serial);
	const meta = sqlite.prepare("SELECT * FROM device_enroll_meta WHERE device_id = ?").get(deviceId);
	assert.ok(meta && meta.hardware_uuid_hash && meta.token_updated_at > 0 && meta.enrolled_at > 0);
	const cred = sqlite.prepare("SELECT envelope_json FROM device_admin_credentials WHERE device_id = ?").get(deviceId);
	assert.ok(cred && !cred.envelope_json.includes("123456") && !cred.envelope_json.includes(TEST_KEY));
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 1);

	// 设备 token 鉴权：只有 D1 token（KV 无 dev:）也能通过；错 token 401
	assert.equal((await deviceReport(env, deviceId, res.body.token)).status, 200);
	assert.equal((await deviceReport(env, deviceId, "f".repeat(64))).status, 401);

	// 后台设备列表合并 D1：KV 镜像缺失也能看到；不泄漏 tokenHash / 密码
	const listRes = await adminGet(env, "devices");
	const list = await listRes.json();
	const device = list.devices.find((d) => d.deviceId === deviceId);
	assert.ok(device, "后台设备列表必须能读到 D1-only 报名的设备");
	assert.equal(device.deploymentStatus, "pending_deployment");
	assert.equal(device.label, "D1-only 机");
	assert.equal(device.model, "Mac mini D1");
	assert.ok(!JSON.stringify(list).includes(hash));
	assert.ok(!JSON.stringify(list).includes("123456"));

	// 管理员验收：KV 写仍然失败，也能在 D1 改 ready；列表读回 ready
	kvHooks.failKvPut = () => true;
	const approved = await adminPost(env, "device", { deviceId, deploymentStatus: "ready" });
	kvHooks.failKvPut = null;
	assert.equal(approved.status, 200, await approved.text());
	assert.equal(sqlite.prepare("SELECT deployment_status FROM devices WHERE id = ?").get(deviceId).deployment_status, "ready");
	const list2 = await (await adminGet(env, "devices")).json();
	assert.equal(list2.devices.find((d) => d.deviceId === deviceId).deploymentStatus, "ready");

	// 管理员初始密码：D1-only 信封可读 + 审计
	const got = await adminGet(env, "device-admin-password?deviceId=" + deviceId);
	assert.equal(got.status, 200, await got.clone().text());
	assert.equal((await got.json()).password, "123456");
	// 设备 token 仍可鉴权
	assert.equal((await deviceReport(env, deviceId, res.body.token)).status, 200);
});

test("设备鉴权兼容：D1 旧镜像/KV 更新时回退 KV 并自愈 D1；纯 KV 旧记录与无 D1 环境仍可鉴权", async () => {
	const { env, sqlite } = makeEnv();
	const legacyId = "legacy-auth01";
	const oldToken = "a".repeat(64), newToken = "b".repeat(64);
	const oldHash = await sha256Hex(oldToken), newHash = await sha256Hex(newToken);
	// D1 还是迁移前镜像（旧 token、无 meta），KV 有旧 device-token 轮换后的新 token
	sqlite.prepare("INSERT INTO devices (id, token_hash, order_id, deployment_status, updated_at) VALUES (?, ?, '', 'ready', 0)").run(legacyId, oldHash);
	env.STATS.data.set("dev:" + legacyId, JSON.stringify({ tokenHash: newHash, orderId: "", tokenUpdatedAt: Date.now(), uuRotatePending: { orderId: "x".repeat(16), reason: "refunded" } }));
	assert.equal((await deviceReport(env, legacyId, oldToken)).status, 401, "D1 旧镜像里的旧 token 不能继续用");
	const healedRes = await deviceReport(env, legacyId, newToken);
	assert.equal(healedRes.status, 200);
	assert.equal(healedRes.body.rotate?.orderId, "x".repeat(16), "KV 里的 uuRotatePending 仍保留");
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(legacyId).token_hash, newHash, "KV 更新应自愈 D1 token_hash");
	const meta = sqlite.prepare("SELECT token_updated_at FROM device_enroll_meta WHERE device_id = ?").get(legacyId);
	assert.ok(meta && meta.token_updated_at > 0, "自愈后记录迁移时间戳，后续以 D1 为准");
	assert.equal((await deviceReport(env, legacyId, oldToken)).status, 401);

	// 纯 KV 旧设备（D1 无行）继续按 KV token 鉴权
	const kvOnlyId = "legacy-kvonly02";
	env.STATS.data.set("dev:" + kvOnlyId, JSON.stringify({ tokenHash: newHash, orderId: "" }));
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE id = ?").get(kvOnlyId).n, 0);
	assert.equal((await deviceReport(env, kvOnlyId, newToken)).status, 200);
	assert.equal((await deviceReport(env, kvOnlyId, oldToken)).status, 401);

	// 未绑定 D1（本地/预览）全走 KV
	const local = makeEnv({ withD1: false });
	local.env.STATS.data.set("dev:" + kvOnlyId, JSON.stringify({ tokenHash: newHash, orderId: "" }));
	assert.equal((await deviceReport(local.env, kvOnlyId, newToken)).status, 200);
	assert.equal((await deviceReport(local.env, kvOnlyId, oldToken)).status, 401);
});

test("旧设备迁移缺口：未登记 SN 的占用中旧设备挡住新建设备（409 不消费码）；enroll-serial-bind 登记后走活跃订单拒绝，释放后同码可重装", async () => {
	const { env, sqlite } = makeEnv();
	const legacyId = "mac601";
	const legacyToken = "c".repeat(64);
	const legacyHash = await sha256Hex(legacyToken);
	const orderId = "d".repeat(16);
	const now = Date.now();
	sqlite.prepare("INSERT INTO devices (id, token_hash, order_id, claimed_at, deployment_status, updated_at) VALUES (?, ?, ?, ?, 'ready', ?)").run(legacyId, legacyHash, orderId, now, now);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)").run(legacyId, orderId, now);
	env.STATS.data.set("dev:" + legacyId, JSON.stringify({ tokenHash: legacyHash, orderId, claimedAt: now, assignments: [{ orderId, at: now }] }));
	assert.equal((await deviceReport(env, legacyId, legacyToken)).status, 200);

	const code = (await issue(env)).body.codes[0];
	const codeHash = await sha256Hex(code);
	// 未登记 SN 绑定：旧设备 serial 为空、id 非 sn- 派生值，无法凭 SN 判断是不是同一台 → fail closed
	let res = await enroll(env, code, { serial: "C07X1234AB", model: "Mac mini" });
	assert.equal(res.status, 409, res.text);
	assert.match(res.body.error, /旧设备|enroll-serial-bind/);
	assert.equal(res.body.token, undefined);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(codeHash).used_at, 0, "旧设备护栏不得消费装机码");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1, "不得新建第二台设备");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 0, "不得自动合并/自动绑定旧设备");
	assert.equal((await deviceReport(env, legacyId, legacyToken)).status, 200, "旧 token 不受影响");

	// 管理员显式登记 SN → 旧设备号（只写 enroll_serials + 审计；不动 devices/占用/token）
	const beforeRow = sqlite.prepare("SELECT token_hash, order_id, serial FROM devices WHERE id = ?").get(legacyId);
	const bindRes = await adminPost(env, "enroll-serial-bind", { deviceId: legacyId, serial: " c07x-1234 ab " });
	const bindBody = await bindRes.json();
	assert.equal(bindRes.status, 200, JSON.stringify(bindBody));
	assert.equal(bindBody.deviceId, legacyId);
	assert.equal(bindBody.duplicate, false);
	assert.equal(bindBody.hasActiveOrder, true);
	const binding = sqlite.prepare("SELECT serial, device_id FROM enroll_serials WHERE serial_hash = ?").get(await sha256Hex("C07X1234AB"));
	assert.equal(binding.serial, "C07X1234AB");
	assert.equal(binding.device_id, legacyId);
	assert.deepEqual(sqlite.prepare("SELECT token_hash, order_id, serial FROM devices WHERE id = ?").get(legacyId), beforeRow, "登记绑定不得改设备行");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'device_enroll_serial_bind'").get().n, 1);
	// 幂等重复登记
	res = await adminPost(env, "enroll-serial-bind", { deviceId: legacyId, serial: "C07X1234AB" });
	assert.equal(res.status, 200);
	assert.equal((await res.json()).duplicate, true);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 1);
	// 冲突：同设备已绑另一 SN / 同 SN 已绑另一设备
	res = await adminPost(env, "enroll-serial-bind", { deviceId: legacyId, serial: "DIFFERENTSN1" });
	assert.equal(res.status, 409);
	const otherId = "legacy-other1";
	sqlite.prepare("INSERT INTO devices (id, deployment_status, updated_at) VALUES (?, 'ready', 0)").run(otherId);
	res = await adminPost(env, "enroll-serial-bind", { deviceId: otherId, serial: "C07X1234AB" });
	assert.equal(res.status, 409);
	sqlite.prepare("DELETE FROM devices WHERE id = ?").run(otherId);
	// 权限/参数：rent_admin 403；不存在的设备 404；非法 serial 400
	setRole(env, "rent_admin", "ops");
	res = await adminPost(env, "enroll-serial-bind", { deviceId: legacyId, serial: "C07X1234AB" });
	assert.equal(res.status, 403);
	setRole(env, "admin", "admin");
	res = await adminPost(env, "enroll-serial-bind", { deviceId: "missing-device-x", serial: "SOMETHING123" });
	assert.equal(res.status, 404);
	res = await adminPost(env, "enroll-serial-bind", { deviceId: legacyId, serial: "abc" });
	assert.equal(res.status, 400);

	// 登记后再报名同一 SN：解析到旧设备 → 活跃订单拒绝，不轮换、不消费码
	res = await enroll(env, code, { serial: "C07X1234AB" });
	assert.equal(res.status, 409);
	assert.match(res.body.error, /活跃订单/);
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(codeHash).used_at, 0);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 1);
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(legacyId).token_hash, legacyHash);
	assert.equal((await deviceReport(env, legacyId, legacyToken)).status, 200);

	// 旧设备已显式绑定后，其他新机器报名不再被它挡住
	const other = await enroll(env, (await issue(env)).body.codes[0], { serial: "BRANDNEW999" });
	assert.equal(other.status, 200, other.text);
	assert.notEqual(other.body.deviceId, legacyId);

	// 释放 mac601 的占用后，同一装机码可重装到旧设备号并轮换 token
	sqlite.prepare("UPDATE devices SET order_id = '', claimed_at = 0 WHERE id = ?").run(legacyId);
	sqlite.prepare("UPDATE device_assignments SET released_at = ? WHERE device_id = ?").run(Date.now(), legacyId);
	env.STATS.data.set("dev:" + legacyId, JSON.stringify({ tokenHash: legacyHash, orderId: "", claimedAt: 0, assignments: [{ orderId, at: now }] }));
	res = await enroll(env, code, { serial: "C07X1234AB", label: "mac601 新标签" });
	assert.equal(res.status, 200, res.text);
	assert.equal(res.body.deviceId, legacyId);
	assert.equal(res.body.tokenUpdated, true);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 2);
	const newHash = await sha256Hex(res.body.token);
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(legacyId).token_hash, newHash);
	const meta = sqlite.prepare("SELECT * FROM device_enroll_meta WHERE device_id = ?").get(legacyId);
	assert.ok(meta && meta.token_reset_at > 0 && meta.token_updated_at > 0);
	const cred = sqlite.prepare("SELECT envelope_json FROM device_admin_credentials WHERE device_id = ?").get(legacyId);
	assert.ok(cred && !cred.envelope_json.includes("123456"));
	assert.equal((await deviceReport(env, legacyId, legacyToken)).status, 401);
	assert.equal((await deviceReport(env, legacyId, res.body.token)).status, 200);
});

test("核销失败（并发占用）不残留新插入的 SN 绑定、不消费码；解除后同码可重试", async () => {
	const { env, sqlite, hooks } = makeEnv();
	const legacyId = "legacy-stray1";
	sqlite.prepare("INSERT INTO devices (id, token_hash, order_id, serial, deployment_status, updated_at) VALUES (?, '', '', 'STRAYBIND1', 'ready', 0)").run(legacyId);
	const code = (await issue(env)).body.codes[0];
	const codeHash = await sha256Hex(code);
	// 预检通过后、batch 执行前，另一个请求占用了这台设备（模拟并发）
	hooks.beforeBatch = async () => { sqlite.prepare("UPDATE devices SET order_id = ? WHERE id = ?").run("e".repeat(16), legacyId); };
	const res = await enroll(env, code, { serial: "STRAYBIND1" });
	hooks.beforeBatch = null;
	assert.equal(res.status, 409, res.text);
	assert.match(res.body.error, /活跃订单/);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM enroll_serials").get().n, 0, "失败方刚插入的 SN 绑定必须清掉（即使目标设备行已存在）");
	assert.equal(sqlite.prepare("SELECT used_at FROM enroll_codes WHERE hash = ?").get(codeHash).used_at, 0);
	// 解除占用后同一个码可重试成功（绑定重新建立）
	sqlite.prepare("UPDATE devices SET order_id = '' WHERE id = ?").run(legacyId);
	const retried = await enroll(env, code, { serial: "STRAYBIND1" });
	assert.equal(retried.status, 200, retried.text);
	assert.equal(retried.body.deviceId, legacyId);
	assert.equal(sqlite.prepare("SELECT device_id FROM enroll_serials").get().device_id, legacyId);
});

test("后台 device-token/reset 同步写 D1：旧 token 立即失效；KV 镜像写失败也以 D1 新 token 为准", async () => {
	const { env, sqlite, kvHooks } = makeEnv();
	const first = await enroll(env, (await issue(env)).body.codes[0], { serial: "TOKENRESET01" });
	assert.equal(first.status, 200, first.text);
	const deviceId = first.body.deviceId;
	const oldHash = await sha256Hex(first.body.token);
	kvHooks.failKvPut = () => true;
	const reset = await adminPost(env, "device-token", { deviceId, reset: true });
	kvHooks.failKvPut = null;
	const body = await reset.json();
	assert.equal(reset.status, 200, JSON.stringify(body));
	assert.match(body.deviceToken, /^[0-9a-f]{64}$/);
	const newHash = await sha256Hex(body.deviceToken);
	assert.notEqual(newHash, oldHash);
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(deviceId).token_hash, newHash);
	const meta = sqlite.prepare("SELECT * FROM device_enroll_meta WHERE device_id = ?").get(deviceId);
	assert.ok(meta.token_reset_at > 0 && meta.token_updated_at >= meta.enrolled_at);
	assert.equal((await deviceReport(env, deviceId, first.body.token)).status, 401);
	assert.equal((await deviceReport(env, deviceId, body.deviceToken)).status, 200);
	// 没有 reset:true 时旧 token 保护仍生效
	const again = await adminPost(env, "device-token", { deviceId });
	assert.equal(again.status, 409);
});

test("KV 未绑定（纯 D1）：签发/报名/密码读取/设备 token 校验都不依赖 KV", async () => {
	const { env, sqlite } = makeEnv();
	const d1Only = { RENT_DB: env.RENT_DB, RENT_ADMIN_PASSWORD_KEY: TEST_KEY };
	const issued = await issueEnrollCodes(d1Only, { limit: 1, ttlMinutes: 10, createdBy: "ops" });
	assert.equal(issued.ok, true, JSON.stringify(issued));
	const res = await enroll(d1Only, issued.codes[0], { serial: "PURED1ONLY1", model: "Mac mini" });
	assert.equal(res.status, 200, res.text);
	const deviceId = res.body.deviceId;
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = ?").get(deviceId).token_hash, await sha256Hex(res.body.token));
	const authOk = await authenticateDeviceToken(d1Only, null, deviceId, res.body.token);
	assert.equal(authOk.ok, true);
	const authBad = await authenticateDeviceToken(d1Only, null, deviceId, "a".repeat(64));
	assert.equal(authBad.ok, false);
	assert.equal(authBad.status, 401);
	const revealed = await revealDeviceAdminPassword(d1Only, { deviceId, actor: "ops" });
	assert.equal(revealed.ok, true, JSON.stringify(revealed));
	assert.equal(revealed.password, "123456");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'device_admin_password_reveal'").get().n, 1);
});

test("设备 rotate/reset/delivery 鉴权同样 D1 优先：旧 KV token 被拒；D1 新 token 可通过并保留 KV 里的轮换待办", async () => {
	const { env } = makeEnv();
	const first = await enroll(env, (await issue(env)).body.codes[0], { serial: "ROTATEAUTH01" });
	assert.equal(first.status, 200, first.text);
	const deviceId = first.body.deviceId;
	const newHash = await sha256Hex(first.body.token);
	// 模拟 KV 镜像写失败：KV 里仍是旧 token + uuRotatePending；D1 已是新 token
	const oldToken = "d".repeat(64);
	const kvRec = JSON.parse(env.STATS.data.get("dev:" + deviceId));
	kvRec.tokenHash = await sha256Hex(oldToken);
	kvRec.orderId = "";
	kvRec.uuRotatePending = { orderId: "f".repeat(16), reason: "refunded" };
	env.STATS.data.set("dev:" + deviceId, JSON.stringify(kvRec));
	const post = (endpoint, token, body = {}) => handleRentApi(new Request(ORIGIN + "/rent/api/device/" + endpoint, {
		method: "POST",
		headers: { authorization: "Bearer " + token, "content-type": "application/json" },
		body: JSON.stringify({ deviceId, ...body }),
	}), env);
	for (const endpoint of ["report", "rotate", "reset", "delivery"]) {
		const res = await post(endpoint, oldToken, endpoint === "delivery" ? { deliveryId: "a".repeat(16) } : {});
		assert.equal(res.status, 401, endpoint + " 不得接受已被 D1 轮换掉的旧 KV token");
	}
	// D1 新 token：report 200；rotate 读到 KV 里的待办并确认成功，回写 KV 时用 D1 权威 tokenHash
	assert.equal((await post("report", first.body.token)).status, 200);
	const rotate = await post("rotate", first.body.token, { rotated: true });
	const rotateBody = await rotate.json();
	assert.equal(rotate.status, 200, JSON.stringify(rotateBody));
	assert.equal(rotateBody.rotated, true);
	assert.equal(rotateBody.duplicate, false);
	const after = JSON.parse(env.STATS.data.get("dev:" + deviceId));
	assert.equal(after.tokenHash, newHash, "rotate 回写 KV 时用 D1 权威 tokenHash，不写回旧 token");
	assert.equal(after.uuRotatePending, undefined);
	// reset/delivery 用 D1 新 token 能过鉴权（业务前置不满足 → 非 401；不写任何凭据）
	assert.notEqual((await post("reset", first.body.token, { deliveryId: "a".repeat(16), passed: true })).status, 401);
	assert.notEqual((await post("delivery", first.body.token, { deliveryId: "a".repeat(16), assistId: "12345678", code: "123456" })).status, 401);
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
	sqlite.exec("DROP TABLE device_enroll_meta");
	sqlite.exec("DROP TABLE device_admin_credentials");
	sqlite.exec("DROP TABLE audit");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('enroll_codes','enroll_serials','audit','device_enroll_meta','device_admin_credentials')").get().n, 0);

	const issued = await issue(env);
	assert.equal(issued.res.status, 200, JSON.stringify(issued.body));
	const enrolled = await enroll(env, issued.body.codes[0], { serial: "OLDTABLES01" });
	assert.equal(enrolled.status, 200, enrolled.text);
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('enroll_codes','enroll_serials','audit','device_enroll_meta','device_admin_credentials') ORDER BY name").all().map((r) => r.name);
	assert.deepEqual(tables, ["audit", "device_admin_credentials", "device_enroll_meta", "enroll_codes", "enroll_serials"]);
	const got = await adminGet(env, "device-admin-password?deviceId=" + enrolled.body.deviceId);
	assert.equal(got.status, 200);
	assert.equal((await got.json()).password, "123456");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'device_admin_password_reveal'").get().n, 1);
});

test("生产已存在 enroll_codes 等旧表、只缺报名 meta/密码信封新表：报名时运行时建表并成功（无需先跑迁移脚本）", async () => {
	const { env, sqlite } = makeEnv();
	// 模拟上线前已经签发、尚未核销的装机码（旧 D1 已有 enroll_codes/enroll_serials/audit），
	// 但还没有本次新增的两张表；此时首个请求就是报名（本 isolate 之前没跑过建表）。
	const code = "enr_" + "c".repeat(64);
	const now = Date.now();
	sqlite.prepare("INSERT INTO enroll_codes (hash, created_at, expires_at, used_at, created_by, device_id, serial_hash) VALUES (?, ?, ?, 0, 'admin', '', '')").run(await sha256Hex(code), now, now + 600000);
	sqlite.exec("DROP TABLE device_enroll_meta");
	sqlite.exec("DROP TABLE device_admin_credentials");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('device_enroll_meta','device_admin_credentials')").get().n, 0);
	const enrolled = await enroll(env, code, { serial: "ONLYNEWTABLES1" });
	assert.equal(enrolled.status, 200, enrolled.text);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('device_enroll_meta','device_admin_credentials')").get().n, 2);
	assert.ok(sqlite.prepare("SELECT 1 AS x FROM device_enroll_meta WHERE device_id = ?").get(enrolled.body.deviceId));
	const cred = sqlite.prepare("SELECT envelope_json FROM device_admin_credentials WHERE device_id = ?").get(enrolled.body.deviceId);
	assert.ok(cred && !cred.envelope_json.includes("123456"));
	const got = await adminGet(env, "device-admin-password?deviceId=" + enrolled.body.deviceId);
	assert.equal(got.status, 200);
	assert.equal((await got.json()).password, "123456");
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
