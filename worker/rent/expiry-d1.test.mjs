import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { releaseExpiredRentals } from "./expiry-d1.js";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";
const HOUR = 3600 * 1000;

function makeEnv({ kvOrder = {}, d1ExpiresAt, kvFails = false } = {}) {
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
	const order = {
		id: ORDER, status: "paid", deviceId: DEVICE, deliveredAt: 1797000000000,
		deliveryState: "done", expiresAt: d1ExpiresAt, ...kvOrder,
	};
	if (kvOrder !== null) data.set("ord:" + ORDER, JSON.stringify(order));
	data.set("dev:" + DEVICE, JSON.stringify({ tokenHash: "hash", orderId: ORDER, assignments: [{ orderId: ORDER, at: 1797000000000 }] }));
	const kv = {
		async get(key) { if (kvFails) throw new Error("kv down"); return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list() { return { keys: [], list_complete: true }; },
	};
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, ?)")
		.run(DEVICE, ORDER, 1797000000000, 1797000000000);
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, delivered_at, expires_at) VALUES (?, 'paid', ?, ?, ?, ?)")
		.run(ORDER, 1797000000000, DEVICE, 1797000000000, d1ExpiresAt);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)")
		.run(DEVICE, ORDER, 1797000000000);
	return { env: { STATS: kv, RENT_DB: db }, sqlite, kvData: data };
}

const now = 1797000000000 + 400 * 24 * HOUR;

test("到期超过宽限期且已交付：释放设备、关闭历史、订单标结束", async () => {
	const expiresAt = now - 48 * HOUR;
	const { env, sqlite, kvData } = makeEnv({ d1ExpiresAt: expiresAt, kvOrder: { expiresAt } });
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 1);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
	assert.equal(JSON.parse(kvData.get("dev:" + DEVICE)).orderId, "");
	const order = JSON.parse(kvData.get("ord:" + ORDER));
	assert.ok(order.releasedAt > 0);
	assert.equal(sqlite.prepare("SELECT device_id FROM orders WHERE id=?").get(ORDER).device_id, "");
});

test("到期回收同时作废远程凭据，并标记待清理", async () => {
	const expiresAt = now - 48 * HOUR;
	const { env, kvData } = makeEnv({
		d1ExpiresAt: expiresAt,
		kvOrder: { expiresAt, uuCode: "ASSIST-9", uuPass: "778899", uuAssistId: "ASSIST-9" },
	});
	kvData.set("dly:" + DEVICE, JSON.stringify({ id: "d1", orderId: ORDER, deviceId: DEVICE, state: "pending", at: 1 }));
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 1);
	const order = JSON.parse(kvData.get("ord:" + ORDER));
	assert.equal(order.uuCode, "", "到期后不能还留着协助 ID");
	assert.equal(order.uuPass, "", "到期后不能还留着验证码");
	assert.equal(order.uuAssistId, "");
	assert.ok(order.credentialsRevokedAt > 0);
	assert.equal(order.resetPending, true, "要标成待清理，交付闸门才会强制重置");
	assert.equal(order.resetPendingReason, "expired");
	assert.equal(order.deviceId, "", "释放后 KV 订单不该还挂着已经回池的机器号");
	assert.equal(order.uuRotatePending, true, "要挂 UU 轮换待办，让代理换掉旧验证码");
	assert.equal(kvData.has("dly:" + DEVICE), false, "没走完的交付待办要清掉，别挡下一位租客");
});

test("还在宽限期内的订单，凭据不动（客户还在合法使用）", async () => {
	const expiresAt = now - 1 * HOUR;
	const { env, kvData } = makeEnv({ d1ExpiresAt: expiresAt, kvOrder: { expiresAt, uuCode: "A", uuPass: "B" } });
	await releaseExpiredRentals(env, { now });
	const order = JSON.parse(kvData.get("ord:" + ORDER));
	assert.equal(order.uuCode, "A");
	assert.equal(order.uuPass, "B");
	assert.equal(order.credentialsRevokedAt, undefined);
});

test("还在宽限期内（刚到期 1 小时）不释放", async () => {
	const expiresAt = now - 1 * HOUR;
	const { env, sqlite } = makeEnv({ d1ExpiresAt: expiresAt, kvOrder: { expiresAt } });
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 0);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, ORDER);
});

test("KV 说已经续期：不释放，并把 D1 的到期时间纠正过来", async () => {
	const future = now + 30 * 24 * HOUR;
	const { env, sqlite } = makeEnv({ d1ExpiresAt: now - 48 * HOUR, kvOrder: { expiresAt: future } });
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 0);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, ORDER);
	assert.equal(sqlite.prepare("SELECT expires_at FROM orders WHERE id=?").get(ORDER).expires_at, future);
});

test("客户从没拿到机器就到期：不动，交人工处理", async () => {
	const expiresAt = now - 48 * HOUR;
	const { env, sqlite } = makeEnv({
		d1ExpiresAt: expiresAt,
		kvOrder: { expiresAt, deliveredAt: 0, deliveryState: "pending", deviceId: "" },
	});
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 0);
	assert.equal(result.needsReview, 1);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, ORDER);
});

test("KV 读失败时一律不动（fail closed）", async () => {
	const expiresAt = now - 48 * HOUR;
	const { env, sqlite } = makeEnv({ d1ExpiresAt: expiresAt, kvOrder: { expiresAt }, kvFails: true });
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 0);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, ORDER);
});

test("订单已退款/已释放过：跳过，不重复处理", async () => {
	const expiresAt = now - 48 * HOUR;
	const { env } = makeEnv({ d1ExpiresAt: expiresAt, kvOrder: { expiresAt, status: "refunded" } });
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 0);
});

test("没有绑定 D1 时直接返回失败，不做任何改动", async () => {
	const result = await releaseExpiredRentals({ STATS: { async get() { return null; } } }, { now });
	assert.equal(result.ok, false);
});

test("到期时设备 KV 记录已换绑到别的订单：不挂旧单轮换待办，订单标 skipped", async () => {
	const expiresAt = now - 48 * HOUR;
	const { env, kvData } = makeEnv({ d1ExpiresAt: expiresAt, kvOrder: { expiresAt, uuCode: "A", uuPass: "B" } });
	const other = "ffffffffffffffff";
	kvData.set("dev:" + DEVICE, JSON.stringify({ tokenHash: "hash", orderId: other, assignments: [{ orderId: other, at: 1 }] }));
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 1, JSON.stringify(result));
	const order = JSON.parse(kvData.get("ord:" + ORDER));
	assert.equal(order.uuRotatePending, false, "订单上的待办标记不能永远挂着");
	assert.ok(order.uuRotateSkippedAt > 0, "跳过要留痕");
	const dev = JSON.parse(kvData.get("dev:" + DEVICE));
	assert.equal(dev.orderId, other, "绝不能动新租客的设备归属");
	assert.equal(dev.uuRotatePending, undefined, "不能把旧单轮换待办挂到新租客机器上");
});