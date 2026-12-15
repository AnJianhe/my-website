import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { recordManualBinding, releaseStaleHolds, syncDeviceLedger } from "./d1-store.js";

// 这一组针对审计指出的四个泄漏路径。每条都先在旧逻辑下能复现，改完必须不再复现。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const HOUR = 3600 * 1000;
const A = "a".repeat(16);
const B = "b".repeat(16);

function makeEnv(kvSeed = {}) {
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
	const data = new Map(Object.entries(kvSeed));
	const kv = {
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "" } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name }));
			return { keys, list_complete: true };
		},
	};
	return { env: { RENT_DB: db, STATS: kv }, sqlite, kvData: data };
}

const now = 1797000000000;
const addDevice = (sqlite, id, orderId = "") =>
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, 0)").run(id, orderId, orderId ? now : 0);
const addOrder = (sqlite, id, status = "paid", deviceId = "", createdAt = now) =>
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, ?, ?, ?)").run(id, status, createdAt, deviceId);
const addAssignment = (sqlite, deviceId, orderId, releasedAt = null) =>
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at, released_at) VALUES (?, ?, ?, ?)").run(deviceId, orderId, now, releasedAt);
const activeCount = (sqlite, deviceId) =>
	sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE device_id = ? AND released_at IS NULL").get(deviceId).n;

test("换绑设备：旧设备必须被释放，不能永久占死", async () => {
	const { env, sqlite } = makeEnv({ ["dev:mac601"]: JSON.stringify({ orderId: A, tokenHash: "h" }) });
	addDevice(sqlite, "mac601", A);
	addDevice(sqlite, "mac602");
	addOrder(sqlite, A, "paid", "mac601");
	addAssignment(sqlite, "mac601", A);

	const result = await recordManualBinding(env, { orderId: A, deviceId: "mac602", deliveredAt: now, expiresAt: now + 30 * 86400000 });
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.previousDeviceId, "mac601");
	// 新设备归这单
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac602'").get().order_id, A);
	// 旧设备被释放（这是旧逻辑下的泄漏点）
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, "");
	assert.equal(activeCount(sqlite, "mac601"), 0, "旧设备的分配历史必须关闭");
	// KV 台账也跟着放开
});

test("换绑时 KV 里的旧设备占用也会被放开", async () => {
	const { env, sqlite, kvData } = makeEnv({ ["dev:mac601"]: JSON.stringify({ orderId: A, tokenHash: "h" }) });
	addDevice(sqlite, "mac601", A);
	addDevice(sqlite, "mac602");
	addOrder(sqlite, A, "paid", "mac601");
	addAssignment(sqlite, "mac601", A);
	await recordManualBinding(env, { orderId: A, deviceId: "mac602", deliveredAt: now, expiresAt: now + 86400000 });
	const rec = JSON.parse(kvData.get("dev:mac601"));
	assert.equal(rec.orderId, "", "KV 台账不能还指着这单");
});

test("目标设备属于别的订单：什么都不改，尤其不能关掉对方的分配历史", async () => {
	const { env, sqlite } = makeEnv();
	addDevice(sqlite, "mac601", B);
	addOrder(sqlite, B, "paid", "mac601");
	addAssignment(sqlite, "mac601", B);
	const result = await recordManualBinding(env, { orderId: A, deviceId: "mac601", deliveredAt: now, expiresAt: now + 86400000 });
	assert.equal(result.ok, false);
	assert.equal(result.conflict, true);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, B, "设备归属不能被抢");
	assert.equal(activeCount(sqlite, "mac601"), 1, "别人的 active 历史必须保留");
});

test("没有到期时间或到期时间不合法：拒绝绑定，不留下永不过期的占用", async () => {
	const { env, sqlite } = makeEnv();
	addDevice(sqlite, "mac601");
	for (const expiresAt of [0, undefined, now - 1, now]) {
		const result = await recordManualBinding(env, { orderId: A, deviceId: "mac601", deliveredAt: now, expiresAt });
		assert.equal(result.ok, false, `expiresAt=${expiresAt} 应被拒`);
		assert.equal(result.reason, "bad_expiry");
	}
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, "");
});

test("滞留释放会同时清 D1 和 KV，不会留下隐形占用", async () => {
	const seed = {
		["ord:" + A]: JSON.stringify({ id: A, status: "pending", deviceId: "mac601" }),
		["dev:mac601"]: JSON.stringify({ orderId: A, tokenHash: "h", assignments: [{ orderId: A, at: now }] }),
	};
	const { env, sqlite, kvData } = makeEnv(seed);
	addDevice(sqlite, "mac601", A);
	addOrder(sqlite, A, "pending", "mac601", now - 3 * HOUR);
	addAssignment(sqlite, "mac601", A);

	const result = await releaseStaleHolds(env, { now });
	assert.equal(result.released, 1);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, "");
	assert.equal(JSON.parse(kvData.get("dev:mac601")).orderId, "", "KV 设备记录必须一起放开");
	assert.ok(JSON.parse(kvData.get("ord:" + A)).releasedAt > 0, "KV 订单要标记已释放");
});

test("台账同步不会把 D1 的占用清空（否则有效订单的机器会被放跑）", async () => {
	const { env, sqlite } = makeEnv();
	addDevice(sqlite, "mac601", B); // D1 认为被 B 占用
	addOrder(sqlite, B, "paid", "mac601");
	// KV 台账滞后，说这台空闲
	const result = await syncDeviceLedger(env, [{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { orderId: "" } }]);
	assert.equal(result.conflicts.length, 1);
	assert.equal(result.conflicts[0].keptD1, true);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, B, "不能被 KV 清空");
});

test("台账同步仍会把 KV 里的占用补进来（人工绑过、D1 还不知道的情形）", async () => {
	// KV 里订单还活着；同步会把它补进 D1，并补齐订单引用与 active 分配历史。
	const { env, sqlite } = makeEnv({ ["ord:" + A]: JSON.stringify({ id: A, status: "paid", createdAt: now - 1000, deliveredAt: now, expiresAt: now + 30 * 86400000 }) });
	addDevice(sqlite, "mac602");
	const result = await syncDeviceLedger(env, [{ deviceId: "mac602", inventory: { deploymentStatus: "ready" }, mapping: { orderId: A, claimedAt: now, tokenHash: "h2" } }]);
	assert.equal(result.conflicts.length, 0);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac602'").get().order_id, A);
	assert.equal(sqlite.prepare("SELECT device_id FROM orders WHERE id=?").get(A).device_id, "mac602", "订单引用要对齐");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE device_id='mac602' AND order_id=? AND released_at IS NULL").get(A).n, 1, "active 分配历史要补出来");
});
