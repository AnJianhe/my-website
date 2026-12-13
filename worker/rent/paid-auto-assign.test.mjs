import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";

function makeD1() {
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
	return db;
}

function makeKv(seed = {}, { failOn } = {}) {
	const data = new Map(Object.entries(seed));
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) {
			if (failOn && key.startsWith(failOn)) throw new Error("kv write failed");
			data.set(key, value);
		},
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

function setup({ ready = true, withToken = true, failOn, isTest = false, stockAvailable = true } = {}) {
	const order = {
		id: ORDER, name: "客户", contact: "13800000000", email: "buyer@example.test",
		status: "pending", months: 1, plan: "none::1", planName: "裸机 1 个月", amount: 899,
		createdAt: 1797000000000, ...(isTest ? { isTest: true } : {}),
	};
	const seed = {
		["ord:" + ORDER]: JSON.stringify(order),
		["s:test"]: JSON.stringify({ user: "test", exp: Date.now() + 60000 }),
		["u:test"]: JSON.stringify({ name: "test", role: "rent_admin" }),
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: ready ? "ready" : "pending_deployment", label: "Mac mini" }),
	};
	if (withToken) seed["dev:" + DEVICE] = JSON.stringify({ tokenHash: "token-hash" });
	else seed["dev:" + DEVICE] = JSON.stringify({});
	const kv = makeKv(seed, { failOn });
	const d1 = makeD1();
	d1.sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, ?, '', ?)")
		.run(DEVICE, ready ? "ready" : "pending_deployment", 1797000000000);
	d1.sqlite.prepare("INSERT INTO orders (id, status, created_at) VALUES (?, 'pending', ?)").run(ORDER, 1797000000000);
	return { order, kv, d1, env: { STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test" } };
}

const markPaid = (env) => handleRentAdmin(new Request("https://x.test/api/admin/rent/paid", {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
	body: JSON.stringify({ id: ORDER, status: "paid" }),
}), env);

test("确认到账：D1 里原子分配设备、写历史、改订单，并发起交付", async () => {
	const { kv, d1, env } = setup();
	const res = await markPaid(env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.autoDelivered, true);
	assert.equal(body.deviceId, DEVICE);

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "paid");
	assert.equal(order.deviceId, DEVICE);
	assert.equal(order.deviceTokenHash, "token-hash");
	assert.ok(order.deliveredAt > 0);
	assert.ok(order.expiresAt > order.deliveredAt);

	const device = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.equal(device.orderId, ORDER);
	assert.equal(device.assignments.at(-1).orderId, ORDER);

	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, ORDER);
	assert.equal(d1.sqlite.prepare("SELECT device_id FROM orders WHERE id=?").get(ORDER).device_id, DEVICE);
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 1);
	// 交付任务已经写入，等设备心跳取
	assert.equal(JSON.parse(kv.data.get("dly:" + DEVICE)).orderId, ORDER);
});

test("确认到账：没有 ready 设备时退回人工，不留下任何占用", async () => {
	const { kv, d1, env } = setup({ ready: false });
	const res = await markPaid(env);
	const body = await res.json();
	assert.equal(res.status, 200);
	assert.equal(body.autoDelivered, false);
	assert.equal(body.manualActionRequired, true);
	assert.match(body.message, /没有 ready/);
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.deviceId || "", "");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE order_id <> ''").get().n, 0);
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 0);
});

test("确认到账：设备还没下发 token 时把 D1 占用还回去", async () => {
	const { kv, d1, env } = setup({ withToken: false });
	const res = await markPaid(env);
	const body = await res.json();
	assert.equal(body.autoDelivered, false);
	assert.match(body.message, /token/);
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "paid");
	assert.equal(order.deviceId || "", "");
});

test("确认到账：KV 写失败时回滚 D1 分配，不出现「机器被占但订单没设备」", async () => {
	const { kv, d1, env } = setup({ failOn: "dev:" });
	const res = await markPaid(env);
	const body = await res.json();
	assert.equal(body.autoDelivered, false);
	assert.match(body.message, /台账写入失败/);
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.deviceId || "", "");
	assert.equal(order.status, "paid");
});

test("测试单即使到账也不自动分配", async () => {
	const { d1, env } = setup({ isTest: true });
	const res = await markPaid(env);
	const body = await res.json();
	assert.equal(body.autoDelivered, false);
	assert.match(body.message, /测试单/);
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE order_id <> ''").get().n, 0);
});

test("重复确认到账：不重复分配，直接说明已分配到哪台", async () => {
	const { kv, d1, env } = setup();
	await markPaid(env);
	const deviceAfterFirst = d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id;
	const second = await (await markPaid(env)).json();
	assert.equal(second.autoDelivered, true);
	assert.equal(second.deviceId, DEVICE);
	assert.match(second.message, /没有重复分配/);
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, deviceAfterFirst);
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 1);
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM orders WHERE id=?").get(ORDER).n, 1);
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.deviceId, DEVICE);
});
