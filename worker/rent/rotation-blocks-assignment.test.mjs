import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";
import { handleRentApi } from "./index.js";

// N2：到期/退租后设备挂着「换新 UU 验证码」待办；在代理确认换新之前不能把设备分给下一单，
// 否则旧待办可能让代理在新租客拿到码之后再次 reset-code，把新验证码刷掉。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const OLD_ORDER = "1111111111111111";
const DEVICE = "mac601";
const TOKEN = "b".repeat(64);
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");

function makeEnv() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', '', 0, 0)").run(DEVICE);
	const db = {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql, params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() { const info = sqlite.prepare(sql).run(...stmt.params); return { success: true, meta: { changes: Number(info.changes) } }; },
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try { const out = []; for (const s of statements) out.push(await s.run()); sqlite.exec("COMMIT"); return out; } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
		},
	};
	const data = new Map([
		["ord:" + ORDER, JSON.stringify({ id: ORDER, name: "新客户", email: "buyer@example.test", contact: "微信", status: "reserved", reservedAt: Date.now(), amount: 1460, months: 1, plan: "claude:max:1", planName: "Claude Max · 1 个月", deviceId: "", expiresAt: 0, createdAt: Date.now() })],
		["dev:" + DEVICE, JSON.stringify({ tokenHash: sha256(TOKEN), orderId: "", lastSeenAt: Date.now(), uuRotatePending: { orderId: OLD_ORDER, reason: "expired", at: Date.now() } })],
		["rent:inventory:" + DEVICE, JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" })],
		["s:test", JSON.stringify({ user: "test", exp: Date.now() + 600000 })],
		["u:test", JSON.stringify({ name: "admin", role: "admin" })],
	]);
	const kv = {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
	return { env: { KV: kv, STATS: kv, RENT_DB: db, RESEND_API_KEY: "test" }, kv, sqlite };
}

const paid = (env) => handleRentAdmin(new Request("https://x.test/api/admin/rent/paid", {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
	body: JSON.stringify({ id: ORDER, status: "paid" }),
}), env);

const rotate = (env) => handleRentApi(new Request("https://x.test/rent/api/device/rotate", {
	method: "POST",
	headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" },
	body: JSON.stringify({ deviceId: DEVICE, rotated: true }),
}), env);

test("设备换新凭据未确认前，到账不会把设备分给下一单；确认后才自动分配并发起交付", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const { env, kv, sqlite } = makeEnv();

	const first = await paid(env);
	const firstBody = await first.json();
	assert.equal(first.status, 200, JSON.stringify(firstBody));
	assert.equal(firstBody.autoDelivered, false, "有待办时不能分配设备");
	assert.match(firstBody.message || "", /换新凭据待办/, "失败原因要说清是待换新凭据");
	assert.equal(JSON.parse(kv.data.get("ord:" + ORDER)).deviceId, "", "订单不能绑定设备");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "", "D1 设备占用要回滚");

	const done = await rotate(env);
	assert.equal(done.status, 200, await done.text());
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).uuRotatePending, undefined);

	const second = await paid(env);
	const secondBody = await second.json();
	assert.equal(second.status, 200, JSON.stringify(secondBody));
	assert.equal(secondBody.autoDelivered, true, "换新确认后应能自动分配");
	assert.equal(secondBody.deliveryStarted, true, "并真的发起交付");
	assert.equal(JSON.parse(kv.data.get("ord:" + ORDER)).deviceId, DEVICE);
});
