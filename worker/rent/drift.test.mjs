import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { auditDrift } from "./drift.js";
import { updateOrderExpiry } from "./d1-store.js";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

function makeEnv({ kvDevices = {}, kvOrders = {} } = {}) {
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
	for (const [id, orderId] of Object.entries(kvDevices)) {
		data.set("dev:" + id, JSON.stringify({ tokenHash: "h", orderId }));
	}
	for (const [id, order] of Object.entries(kvOrders)) {
		data.set("ord:" + id, JSON.stringify(order));
	}
	const kv = {
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "" } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name }));
			return { keys, list_complete: true };
		},
	};
	return { env: { RENT_DB: db, STATS: kv }, sqlite };
}

const addDevice = (sqlite, id, orderId = "") =>
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', ?, 0)").run(id, orderId);
// 已付款且绑了设备的订单必须有到期时间，否则「永不过期」检查（正确行为）会命中，干扰这些用例的计数
const addOrder = (sqlite, id, status = "paid", deviceId = "") =>
	sqlite
		.prepare("INSERT INTO orders (id, status, created_at, device_id, expires_at) VALUES (?, ?, 0, ?, ?)")
		.run(id, status, deviceId, deviceId && status === "paid" ? Date.now() + 86400000 : 0);

test("两边一致时没有偏差", async () => {
	const orderId = "a".repeat(16);
	const { env, sqlite } = makeEnv({ kvDevices: { mac601: orderId } });
	addDevice(sqlite, "mac601", orderId);
	addOrder(sqlite, orderId, "paid", "mac601");
	const result = await auditDrift(env);
	assert.equal(result.total, 0, JSON.stringify(result));
	assert.equal(result.checked.kvDevices, 1);
	assert.equal(result.checked.d1Devices, 1);
});

test("同一个设备两边记的订单不一样：报占用不一致", async () => {
	const { env, sqlite } = makeEnv({ kvDevices: { mac601: "b".repeat(16) } });
	addDevice(sqlite, "mac601", "c".repeat(16));
	// 订单行存在，这样只暴露"占用不一致"一个问题，不会同时报孤儿占用
	addOrder(sqlite, "c".repeat(16), "paid", "mac601");
	const result = await auditDrift(env);
	assert.equal(result.occupancy.length, 1);
	assert.equal(result.occupancy[0].deviceId, "mac601");
	assert.equal(result.total, 1);
});

test("KV 有设备但 D1 没同步：报缺失，且不写任何一边", async () => {
	const { env, sqlite } = makeEnv({ kvDevices: { mac602: "" } });
	const before = sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n;
	const result = await auditDrift(env);
	assert.deepEqual(result.missingInD1, ["mac602"]);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, before);
});

test("D1 有机器但 KV 没有 dev 记录：报缺 token（交付会失败）", async () => {
	const { env, sqlite } = makeEnv();
	addDevice(sqlite, "mac603");
	const result = await auditDrift(env);
	assert.deepEqual(result.missingInKv, ["mac603"]);
});

test("D1 设备被占用但订单行不存在：报孤儿占用", async () => {
	const ghost = "d".repeat(16);
	const { env, sqlite } = makeEnv();
	addDevice(sqlite, "mac604", ghost);
	const result = await auditDrift(env);
	assert.equal(result.orphanOccupancy.length, 1);
	assert.equal(result.orphanOccupancy[0].orderId, ghost);
});

test("已付款订单没有设备：报出来等人工分配", async () => {
	const { env, sqlite } = makeEnv();
	const id = "e".repeat(16);
	addOrder(sqlite, id, "paid", "");
	const result = await auditDrift(env);
	assert.deepEqual(result.paidWithoutDevice, [id]);
});

test("续期：只改这单的到期时间，改不到时如实返回", async () => {
	const { env, sqlite } = makeEnv();
	const id = "f".repeat(16);
	addOrder(sqlite, id, "paid", "");
	const ok = await updateOrderExpiry(env, id, 1797994800000);
	assert.equal(ok.ok, true);
	assert.equal(sqlite.prepare("SELECT expires_at FROM orders WHERE id=?").get(id).expires_at, 1797994800000);
	const missing = await updateOrderExpiry(env, "9".repeat(16), 1797994800000);
	assert.equal(missing.ok, false);
	assert.equal(missing.reason, "order_not_in_d1");
});

test("没有绑定 D1 时对账直接说明原因", async () => {
	const result = await auditDrift({ STATS: { async list() { return { keys: [], list_complete: true }; } } });
	assert.equal(result.ok, false);
});
