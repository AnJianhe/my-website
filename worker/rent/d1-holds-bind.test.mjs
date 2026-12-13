import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { recordManualBinding, releaseStaleHolds } from "./d1-store.js";

// 两个真实缺口：
//   1. 客户下单抢到机器却不付款 → 机器被永久占住，没有释放出口；
//   2. 后台人工绑定只写 KV → D1 仍认为设备空闲，自动分配可能重复派发。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const HOUR = 3600 * 1000;

function makeEnv({ kvOrder = null } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	const db = {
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
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) } },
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
	const data = new Map();
	if (kvOrder) data.set("ord:" + kvOrder.id, JSON.stringify(kvOrder));
	const kv = {
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
	};
	return { env: { RENT_DB: db, STATS: kv }, sqlite, kvData: data };
}

const now = 1797000000000;

function seedHold(sqlite, { orderId, deviceId, createdAt, status = "pending" }) {
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, ?)")
		.run(deviceId, orderId, createdAt, createdAt);
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, ?, ?, ?)")
		.run(orderId, status, createdAt, deviceId);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)")
		.run(deviceId, orderId, createdAt);
}

test("未付款超过 2 小时：释放设备、关闭分配历史", async () => {
	const orderId = "a".repeat(16);
	const { env, sqlite } = makeEnv({ kvOrder: { id: orderId, status: "pending" } });
	seedHold(sqlite, { orderId, deviceId: "mac601", createdAt: now - 3 * HOUR });
	const result = await releaseStaleHolds(env, { now });
	assert.equal(result.released, 1);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, "");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
});

test("刚下单 30 分钟：还在付款窗口内，不动它", async () => {
	const orderId = "b".repeat(16);
	const { env, sqlite } = makeEnv({ kvOrder: { id: orderId, status: "pending" } });
	seedHold(sqlite, { orderId, deviceId: "mac601", createdAt: now - 30 * 60 * 1000 });
	const result = await releaseStaleHolds(env, { now });
	assert.equal(result.released, 0);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, orderId);
});

test("KV 说已付款：即便 D1 里还是 pending 也不释放", async () => {
	const orderId = "c".repeat(16);
	const { env, sqlite } = makeEnv({ kvOrder: { id: orderId, status: "paid" } });
	seedHold(sqlite, { orderId, deviceId: "mac601", createdAt: now - 10 * HOUR });
	const result = await releaseStaleHolds(env, { now });
	assert.equal(result.released, 0);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, orderId);
});

test("KV 里没有这单：跳过，交人工核对，不擅自释放", async () => {
	const orderId = "d".repeat(16);
	const { env, sqlite } = makeEnv();
	seedHold(sqlite, { orderId, deviceId: "mac601", createdAt: now - 10 * HOUR });
	const result = await releaseStaleHolds(env, { now });
	assert.equal(result.released, 0);
	assert.equal(result.skipped, 1);
});

test("人工绑定：D1 里补上订单行、设备归属与到期时间", async () => {
	const orderId = "e".repeat(16);
	const { env, sqlite } = makeEnv();
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac602','ready','',0)").run();
	const expires = now + 30 * 86400000;
	const result = await recordManualBinding(env, { orderId, deviceId: "mac602", deliveredAt: now, expiresAt: expires });
	assert.equal(result.ok, true);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac602'").get().order_id, orderId);
	const order = sqlite.prepare("SELECT device_id, status, delivered_at, expires_at FROM orders WHERE id=?").get(orderId);
	assert.equal(order.device_id, "mac602");
	assert.equal(order.status, "paid");
	assert.equal(order.expires_at, expires);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 1);
});

test("人工绑定不会从别的订单手里抢设备", async () => {
	const holder = "1111111111111111";
	const orderId = "f".repeat(16);
	const { env, sqlite } = makeEnv();
	seedHold(sqlite, { orderId: holder, deviceId: "mac603", createdAt: now - HOUR, status: "paid" });
	const result = await recordManualBinding(env, { orderId, deviceId: "mac603", deliveredAt: now, expiresAt: now + 86400000 });
	assert.equal(result.ok, false);
	assert.equal(result.conflict, true);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac603'").get().order_id, holder);
});

test("没有绑定 D1 时两个函数都安全返回", async () => {
	assert.deepEqual(await releaseStaleHolds({}), { ok: false, reason: "no_d1" });
	assert.equal(await recordManualBinding({}, { orderId: "a".repeat(16), deviceId: "mac601" }), null);
});
