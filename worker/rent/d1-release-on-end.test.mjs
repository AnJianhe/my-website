import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";

// 这些用例盯着一件事：无论订单怎么结束，D1 里的设备占用都必须跟着还回去。
// 否则那台机器会被永久判定为「已占用」，人工在后台也看不出是谁占着。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	return {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() {
					const info = sqlite.prepare(sql).run(...stmt.params);
					return { success: true, meta: { changes: Number(info.changes) } };
				},
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try {
				const out = [];
				for (const statement of statements) out.push(await statement.run());
				sqlite.exec("COMMIT");
				return out;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

function makeKv(seed = {}) {
	const data = new Map(Object.entries(seed));
	return {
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
}

// 先造一笔「已到账 + 已占设备」的订单，模拟自动分配之后的状态
async function paidAndAssigned(orderExtra = {}) {
	const seed = {
		["ord:" + ORDER]: JSON.stringify({
			id: ORDER, name: "客户", email: "buyer@example.test", status: "paid", paidAt: 1797000000000,
			months: 1, plan: "none:1", planName: "裸机", amount: 899, createdAt: 1797000000000, ...orderExtra,
		}),
		["s:test"]: JSON.stringify({ user: "test", exp: Date.now() + 60000 }),
		["u:test"]: JSON.stringify({ name: "test", role: "rent_admin" }),
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: "hash", orderId: ORDER, claimedAt: 1797000000000 }),
	};
	const kv = makeKv(seed);
	const d1 = makeD1();
	d1.sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, ?)")
		.run(DEVICE, ORDER, 1797000000000, 1797000000000);
	d1.sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, paid_at) VALUES (?, 'paid', ?, ?, ?)")
		.run(ORDER, 1797000000000, DEVICE, 1797000000000);
	d1.sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)")
		.run(DEVICE, ORDER, 1797000000000);
	// 订单与设备的 KV 关联也要补上，退款分支才会去释放
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	order.deviceId = DEVICE;
	order.deliveredAt = 1797000000000;
	order.expiresAt = 1797025920000;
	kv.data.set("ord:" + ORDER, JSON.stringify(order));
	return { kv, d1, env: { STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test" } };
}

const adminPost = (env, path, body) => handleRentAdmin(new Request("https://x.test/api/admin/rent/" + path, {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
	body: JSON.stringify(body),
}), env);

test("退款：D1 里的设备占用和分配历史一起释放", async () => {
	const { kv, d1, env } = await paidAndAssigned();
	const res = await adminPost(env, "refund", { id: ORDER, refundAmount: 899, refundReason: "客户取消" });
	assert.equal(res.status, 200, await res.text());
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
	assert.equal(d1.sqlite.prepare("SELECT device_id FROM orders WHERE id=?").get(ORDER).device_id, "");
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).orderId, "");
});

test("退款后这台机器可以被下一笔订单重新分配", async () => {
	const { d1, env } = await paidAndAssigned();
	await adminPost(env, "refund", { id: ORDER, refundAmount: 899 });
	const { claimAndInsertOrder } = await import("./d1-store.js");
	const result = await claimAndInsertOrder(env, {
		id: "1111111111111111", name: "下一位", email: "next@example.test", months: 1,
		plan: "none:1", planName: "裸机", amount: 899, createdAt: 1797000300000,
	});
	assert.equal(result.reserved, false);
	assert.equal(result.claimed, DEVICE);
});

test("清理测试单：D1 的订单行和占用一起消失", async () => {
	const { kv, d1, env } = await paidAndAssigned({ isTest: true });
	const res = await adminPost(env, "purge-test", { id: ORDER, confirmOrderId: ORDER });
	assert.equal(res.status, 200, await res.text());
	assert.equal(kv.data.has("ord:" + ORDER), false);
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM orders WHERE id=?").get(ORDER).n, 0);
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
});
