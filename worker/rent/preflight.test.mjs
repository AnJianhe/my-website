import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { preflight } from "./preflight.js";
import { handleRentAdmin } from "./admin.js";

// 接单预检：回答「现在能不能接单」。之前这些前提散在 D1 / KV / 交付闸门 / 人工确认四处。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const NOW = 1_800_000_000_000;
const MIN = 60000;

function makeEnv({ devices = [], deliveries = {}, paidOrders = [] } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	for (const device of devices) {
		sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, ?, ?, 0)")
			.run(device.deviceId, device.deploymentStatus || "ready", device.orderId || "");
	}
	for (const order of paidOrders) {
		sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, 'paid', 0, ?)").run(order.orderId, order.deviceId || "");
	}
	const db = {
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
	const data = new Map();
	for (const device of devices) {
		if (device.lastSeenAt === undefined) continue;
		data.set("dev:" + device.deviceId, JSON.stringify({ tokenHash: "h", orderId: device.orderId || "", lastSeenAt: device.lastSeenAt }));
	}
	for (const [deviceId, record] of Object.entries(deliveries)) data.set("dly:" + deviceId, JSON.stringify(record));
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
	return { env: { KV: kv, STATS: kv, RENT_DB: db }, kv };
}

const byKey = (result, key) => result.items.find((item) => item.key === key);

test("一切就绪：可用机器在线、没有卡住的交付、没有已到账无机器 → 可以接单", async () => {
	const { env } = makeEnv({ devices: [{ deviceId: "mac601", lastSeenAt: NOW - 2 * MIN }] });
	const result = await preflight(env, { now: NOW });
	assert.equal(result.ok, true);
	assert.equal(result.canTakeOrders, true);
	assert.equal(result.ready, 1);
	assert.equal(result.failed, 0);
	assert.equal(byKey(result, "ready").status, "ok");
	assert.equal(byKey(result, "heartbeat").status, "ok");
	assert.equal(byKey(result, "delivery").status, "ok");
	assert.equal(byKey(result, "paid").status, "fail" === "fail" ? byKey(result, "paid").status : "ok");
	assert.equal(byKey(result, "paid").status, "ok");
});

test("没有已验收就绪的机器：直接判不能接单，并说明去哪改", async () => {
	const { env } = makeEnv({ devices: [{ deviceId: "mac601", deploymentStatus: "pending_deployment", lastSeenAt: NOW - MIN }] });
	const result = await preflight(env, { now: NOW });
	assert.equal(result.canTakeOrders, false);
	assert.equal(byKey(result, "ready").status, "fail");
	assert.match(byKey(result, "ready").detail, /部署状态/);
});

test("机器显示就绪但心跳过期 / 从没上报：给警告但不算失败", async () => {
	const { env } = makeEnv({
		devices: [
			{ deviceId: "mac601", lastSeenAt: NOW - 40 * MIN },
			{ deviceId: "mac602" },
		],
	});
	const result = await preflight(env, { now: NOW });
	const heartbeat = byKey(result, "heartbeat");
	assert.equal(heartbeat.status, "warn");
	assert.match(heartbeat.detail, /mac601/);
	assert.match(heartbeat.detail, /从没上报过心跳/);
	assert.equal(result.canTakeOrders, true, "心跳问题只警告，不直接判死");
});

test("有卡住的交付：警告并说明处置办法", async () => {
	const { env } = makeEnv({
		devices: [{ deviceId: "mac601", lastSeenAt: NOW - MIN }],
		deliveries: { mac601: { id: "d1", orderId: "abcdef0123456789", deviceId: "mac601", state: "pending" } },
	});
	const result = await preflight(env, { now: NOW });
	const delivery = byKey(result, "delivery");
	assert.equal(delivery.status, "warn");
	assert.match(delivery.detail, /标记交付失败/);
});

test("已到账却没有机器：判失败（钱收了没机器最要紧）", async () => {
	const { env } = makeEnv({
		devices: [{ deviceId: "mac601", lastSeenAt: NOW - MIN }],
		paidOrders: [{ orderId: "abcdef0123456789", deviceId: "" }],
	});
	const result = await preflight(env, { now: NOW });
	assert.equal(byKey(result, "paid").status, "fail");
	assert.equal(result.failed, 1);
	assert.equal(result.canTakeOrders, false);
});

test("UU 登录态只能给提示（服务端看不到），不假装知道", async () => {
	const { env } = makeEnv({ devices: [{ deviceId: "mac601", lastSeenAt: NOW - MIN }] });
	const result = await preflight(env, { now: NOW });
	const uu = byKey(result, "uu");
	assert.equal(uu.status, "warn");
	assert.match(uu.detail, /--uu-check/);
});

test("没绑定 D1/KV 时明确失败，不返回假结论", async () => {
	const result = await preflight({}, { now: NOW });
	assert.equal(result.ok, false);
	assert.equal(result.reason, "no_d1_or_kv");
});

test("后台接口暴露 preflight（只读，receive 正常）", async () => {
	const { env, kv } = makeEnv({ devices: [{ deviceId: "mac601", lastSeenAt: Date.now() - MIN }] });
	kv.data.set("s:test", JSON.stringify({ user: "test", exp: Date.now() + 600000 }));
	kv.data.set("u:test", JSON.stringify({ name: "test", role: "rent_admin" }));
	const res = await handleRentAdmin(new Request("https://example.com/api/admin/rent/preflight", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: "{}",
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.ok(Array.isArray(body.items));
	assert.ok(body.items.some((item) => item.key === "uu"));
});
