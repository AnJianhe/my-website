import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";

// 退款 = 这段租期结束。但以前只改状态、还设备，**不清远程凭据**：
// 客户退了钱，手上那组 UU 验证码还能连机器（交付闸门只拦「再交付」，拦不住已经有凭据的人）。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, 1, 1)").run(DEVICE, ORDER);
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, delivered_at, expires_at) VALUES (?, 'paid', 1, ?, 1, 2)").run(ORDER, DEVICE);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, 1)").run(DEVICE, ORDER);
	return {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() { const info = sqlite.prepare(sql).run(...stmt.params); return { success: true, meta: { changes: Number(info.changes) } }; },
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try { const out = []; for (const s of statements) out.push(await s.run()); sqlite.exec("COMMIT"); return out; } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
		},
	};
}

function makeEnv() {
	const order = {
		id: ORDER, name: "客户", contact: "微信", email: "buyer@example.test",
		status: "paid", amount: 1460, months: 1, deviceId: DEVICE, deviceTokenHash: "h",
		deliveredAt: 1797000000000, expiresAt: 1797025920000,
		deliveryState: "done", deliveryId: "d1", uuCode: "assist-1", uuPass: "888888", uuAssistId: "assist-1",
	};
	const data = new Map([
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 })],
		["u:admin", JSON.stringify({ name: "admin", role: "admin" })],
		["ord:" + ORDER, JSON.stringify(order)],
		["dev:" + DEVICE, JSON.stringify({ tokenHash: "h", orderId: ORDER, assignments: [{ orderId: ORDER, at: 1 }] })],
		["dly:" + DEVICE, JSON.stringify({ id: "d1", orderId: ORDER, deviceId: DEVICE, state: "pending", at: 1 })],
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
	const d1 = makeD1();
	return { env: { STATS: kv, KV: kv, RENT_DB: d1, RESEND_API_KEY: "test" }, kv, d1 };
}

const refund = (env) => handleRentAdmin(new Request("https://example.com/api/admin/rent/refund", {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
	body: JSON.stringify({ id: ORDER, refundAmount: 1460, refundReason: "客户要求" }),
}), env);

test("退款当场作废远程凭据、标记待清理、清掉交付待办", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	t.mock.method(console, "log", () => {});
	const { env, kv, d1 } = makeEnv();
	const res = await refund(env);
	assert.equal(res.status, 200, await res.text());

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "refunded");
	assert.equal(order.uuCode, "", "退款后协助 ID 必须作废");
	assert.equal(order.uuPass, "", "退款后验证码必须作废");
	assert.equal(order.uuAssistId, "");
	assert.ok(order.credentialsRevokedAt > 0);
	assert.equal(order.resetPending, true, "交付过的机器还留着客户数据，要标待清理");
	assert.equal(order.resetPendingReason, "refunded");

	// 设备回池、待办清掉、D1 也释放
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).orderId, "");
	assert.equal(kv.data.has("dly:" + DEVICE), false);
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
});

test("没交付过就退款的订单：清凭据但不打「待清理」", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	t.mock.method(console, "log", () => {});
	const { env, kv, d1 } = makeEnv();
	// 场景：确认到账、还没交付就退款
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	order.deliveryState = "pending";
	order.deliveredAt = 1797000000000;
	order.uuCode = "";
	order.uuPass = "";
	kv.data.set("ord:" + ORDER, JSON.stringify(order));
	d1.sqlite.prepare("UPDATE orders SET delivered_at = 0 WHERE id = ?").run(ORDER);
	const res = await handleRentAdmin(new Request("https://example.com/api/admin/rent/refund", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify({ id: ORDER }),
	}), env);
	assert.equal(res.status, 200, await res.text());
	const after = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(after.status, "refunded");
	assert.ok(after.credentialsRevokedAt > 0);
	assert.equal(after.resetPending, true, "交付过（deliveredAt 有值）就该标待清理");
});
