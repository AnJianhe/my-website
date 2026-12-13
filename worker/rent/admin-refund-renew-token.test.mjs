import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";

// P2 回归：退款不清设备字段/不回写 D1、续期不拦已释放订单、重置设备 token 把整条记录重建。
// 每一条都先在旧逻辑下能复现，改完必须不再复现。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";
const HOUR = 3600 * 1000;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function makeEnv({ kvSeed = {}, deviceRows = [], orderRow = null } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	for (const row of deviceRows) {
		sqlite
			.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, ?, ?, ?, ?)")
			.run(row.id, row.deploymentStatus || "ready", row.orderId || "", row.claimedAt || 0, 0);
	}
	if (orderRow) {
		sqlite
			.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, ?, ?, ?)")
			.run(orderRow.id, orderRow.status, orderRow.createdAt, orderRow.deviceId || "");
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
	const data = new Map(Object.entries({
		["s:test"]: JSON.stringify({ user: "test", exp: Date.now() + 600000 }),
		["u:test"]: JSON.stringify({ name: "test", role: "rent_admin" }),
		...kvSeed,
	}));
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
	return { env: { STATS: kv, KV: kv, RENT_DB: db }, kv, sqlite };
}

const adminPost = (env, path, body) => handleRentAdmin(new Request("https://x.test/api/admin/rent/" + path, {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
	body: JSON.stringify(body),
}), env);

/** 已到账、已交付、占着设备的订单现场。 */
function paidOrderEnv(extra = {}) {
	const now = Date.now();
	return makeEnv({
		kvSeed: {
			["ord:" + ORDER]: JSON.stringify({
				id: ORDER, name: "客户", contact: "微信", email: "buyer@example.test",
				status: "paid", paidAt: now - 2 * HOUR, amount: 1460, months: 1,
				planName: "Claude Max · 1 个月", deviceId: DEVICE, deviceTokenHash: "h",
				deliveredAt: now - 2 * HOUR, expiresAt: now + 30 * 24 * HOUR,
				deliveryState: "done", deliveryId: "d".repeat(16),
				uuCode: "assist-1", uuPass: "888888", uuAssistId: "assist-1",
				...extra.order,
			}),
			["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: ORDER, claimedAt: now - 2 * HOUR, assignments: [{ orderId: ORDER, at: now - 2 * HOUR }] }),
			["dly:" + DEVICE]: JSON.stringify({ id: "d".repeat(16), orderId: ORDER, deviceId: DEVICE, state: "pending", at: now - 2 * HOUR }),
		},
		deviceRows: [{ id: DEVICE, orderId: ORDER, claimedAt: now - 2 * HOUR }],
		orderRow: { id: ORDER, status: "paid", createdAt: now - 2 * HOUR, deviceId: DEVICE },
		...extra.env,
	});
}

test("P2-D：退款清掉 KV 上的设备字段与交付状态", async () => {
	const { env, kv } = paidOrderEnv();
	const res = await adminPost(env, "refund", { id: ORDER, refundAmount: 1460, refundReason: "客户要求" });
	assert.equal(res.status, 200, await res.text());

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "refunded");
	assert.equal(order.deviceId, "", "退款后订单不能再挂着设备（机器已经回池、甚至租给别人了）");
	assert.equal(order.deviceTokenHash, "", "设备 token 也不能留在已退款订单上");
	assert.equal(order.deliveryState, "released", "交付状态要明确写成 released，后台才能看出这单已收尾");
});

test("P2-D：退款回写 D1（status=refunded、device_id 清空、released_at 有值）", async () => {
	const { env, sqlite } = paidOrderEnv();
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)").run(DEVICE, ORDER, Date.now() - 2 * HOUR);

	const res = await adminPost(env, "refund", { id: ORDER, refundAmount: 1460, refundReason: "客户要求" });
	assert.equal(res.status, 200, await res.text());

	const row = sqlite.prepare("SELECT status, device_id, released_at FROM orders WHERE id = ?").get(ORDER);
	assert.equal(row.status, "refunded", "D1 里这单必须标成已退款，否则对账永远显示已到账");
	assert.equal(row.device_id, "");
	assert.ok(row.released_at > 0);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = ?").get(DEVICE).order_id, "");
});

test("P2-E：已到期释放的订单不能再续期（409 并说明原因）", async () => {
	const now = Date.now();
	const { env, kv } = paidOrderEnv({ order: { releasedAt: now - HOUR, expiresAt: now - HOUR } });
	const before = JSON.parse(kv.data.get("ord:" + ORDER)).expiresAt;

	const res = await adminPost(env, "renew", { id: ORDER, months: 1, requestId: "r".repeat(16) });
	const body = await res.json();
	assert.equal(res.status, 409, JSON.stringify(body));
	assert.match(body.error, /到期释放/);
	assert.equal(JSON.parse(kv.data.get("ord:" + ORDER)).expiresAt, before, "被拒的续期不能偷偷延长 KV 的到期时间");
});

test("P2-E：客户已退租的订单不能再续期（409 并说明原因）", async () => {
	const now = Date.now();
	const { env } = paidOrderEnv({ order: { finishedAt: now - HOUR } });
	const res = await adminPost(env, "renew", { id: ORDER, months: 1, requestId: "f".repeat(16) });
	const body = await res.json();
	assert.equal(res.status, 409, JSON.stringify(body));
	assert.match(body.error, /退租/);
});

test("P2-E：正常在租订单续期仍然成功（没有误伤）", async () => {
	const { env, kv } = paidOrderEnv();
	const before = JSON.parse(kv.data.get("ord:" + ORDER)).expiresAt;
	const res = await adminPost(env, "renew", { id: ORDER, months: 1, requestId: "n".repeat(16) });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.ok(order.expiresAt > before, "续期要真的延长到期时间");
	assert.equal(order.renewals.length, 1);
});

test("P2-F：device-token reset 只换 tokenHash，其余设备字段原样保留", async () => {
	const now = Date.now();
	const { env, kv } = makeEnv({
		kvSeed: {
			["ord:" + ORDER]: JSON.stringify({
				id: ORDER, status: "paid", months: 1, deviceId: DEVICE, deviceTokenHash: "old-hash",
				deliveredAt: now - HOUR, expiresAt: now + 30 * 24 * HOUR,
			}),
			["dev:" + DEVICE]: JSON.stringify({
				tokenHash: "old-hash",
				orderId: ORDER,
				claimedAt: now - 48 * HOUR,
				lastSeenAt: now - 60000,
				metrics: { cpu: 12, mem: 34 },
				agentVersion: "1.2.3",
				risk: { level: "low", score: 1 },
				releasedAt: now - 72 * HOUR,
				assignments: [{ orderId: ORDER, at: now - HOUR }],
			}),
		},
	});

	const res = await adminPost(env, "device-token", { deviceId: DEVICE, reset: true });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.match(body.deviceToken, /^[0-9a-f]{64}$/);

	const record = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.notEqual(record.tokenHash, "old-hash", "新 token 必须换掉旧的");
	assert.equal(record.tokenHash, sha256(body.deviceToken));
	// 这些字段丢了会直接影响交付清理历史与监控判断，必须原样在
	assert.deepEqual(record.assignments, [{ orderId: ORDER, at: now - HOUR }], "交付清理历史依赖 assignments，不能丢");
	assert.equal(record.claimedAt, now - 48 * HOUR);
	assert.equal(record.lastSeenAt, now - 60000);
	assert.deepEqual(record.metrics, { cpu: 12, mem: 34 });
	assert.equal(record.agentVersion, "1.2.3");
	assert.deepEqual(record.risk, { level: "low", score: 1 });
	assert.equal(record.releasedAt, now - 72 * HOUR);
	assert.equal(record.orderId, ORDER);

	// 订单侧也要同步：/lease 用「订单上的 hash == 设备记录里的 hash」判断能否接管机器
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.deviceTokenHash, record.tokenHash, "订单侧 deviceTokenHash 必须同步，否则客户查单会变 state_unavailable");
	assert.equal(body.orderSynced, true);
});

test("P2-F：reset:false 时旧 token 保护仍然有效（不会误重置）", async () => {
	const now = Date.now();
	const { env } = makeEnv({
		kvSeed: {
			["dev:" + DEVICE]: JSON.stringify({ tokenHash: "old-hash", orderId: "" }),
			["ord:" + ORDER]: JSON.stringify({ id: ORDER, status: "paid", deviceId: "", months: 1 }),
			["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }),
		},
	});
	void now;
	const res = await adminPost(env, "device-token", { deviceId: DEVICE });
	assert.equal(res.status, 409);
});
