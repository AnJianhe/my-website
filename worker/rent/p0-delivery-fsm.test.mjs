import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";
import { startDelivery, completeDelivery } from "./delivery.js";

// 四条 P0 回归：退款后仍能交付、重复确认到账重写租期、交付半写卡死、上报接口绕过闸门。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";
const TOKEN = "a".repeat(64);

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
}

function makeKv(seed = {}, { failOnce } = {}) {
	const data = new Map(Object.entries(seed));
	let failed = false;
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) {
			if (!failed && failOnce && failOnce(key)) { failed = true; throw new Error("kv put failed"); }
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

const adminBase = () => ({
	["s:test"]: JSON.stringify({ user: "test", exp: Date.now() + 600000 }),
	["u:test"]: JSON.stringify({ name: "test", role: "rent_admin" }),
});

const paidOrder = (extra = {}) => JSON.stringify({
	id: ORDER, name: "客户", email: "buyer@example.test", status: "paid", paidAt: 1797000000000,
	months: 1, plan: "none:1", planName: "裸机", amount: 899, deviceId: DEVICE,
	deliveredAt: 1797000000000, expiresAt: 1797025920000, deliveryState: "pending",
	deliveryId: "b".repeat(16), ...extra,
});

test("退款后的订单不能再完成交付，也不会写入凭据", async () => {
	const kv = makeKv({
		["ord:" + ORDER]: paidOrder({ status: "refunded", releasedAt: Date.now(), deliveryState: "pending" }),
		["dly:" + DEVICE]: JSON.stringify({ id: "b".repeat(16), orderId: ORDER, deviceId: DEVICE, state: "pending", at: Date.now(), resetRequiredAt: 0 }),
		["rst:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deliveryId: "b".repeat(16), ok: true, at: Date.now() + 1000 }),
	});
	const result = await completeDelivery(kv, DEVICE, "b".repeat(16), { assistId: "A1", code: "123456" });
	assert.equal(result.ok, false);
	assert.equal(result.status, 409);
	assert.match(result.error, /不允许交付|已经释放/);
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.uuCode, undefined, "绝不能把凭据写给已退款订单");
});

test("到期释放后（releasedAt 有值）的订单也不能再交付", async () => {
	const kv = makeKv({
		["ord:" + ORDER]: paidOrder({ releasedAt: Date.now(), deliveryState: "pending" }),
		["dly:" + DEVICE]: JSON.stringify({ id: "b".repeat(16), orderId: ORDER, deviceId: DEVICE, state: "pending", at: Date.now(), resetRequiredAt: 0 }),
		["rst:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deliveryId: "b".repeat(16), ok: true, at: Date.now() + 1000 }),
	});
	const result = await completeDelivery(kv, DEVICE, "b".repeat(16), { assistId: "A1", code: "123456" });
	assert.equal(result.ok, false);
	assert.equal(result.status, 409);
});

test("重复点确认到账：不会重写计租起点（否则等于白送租期）", async () => {
	const originalDeliveredAt = 1797000000000;
	const originalExpiresAt = 1797025920000;
	const kv = makeKv({
		...adminBase(),
		["ord:" + ORDER]: paidOrder({ deliveredAt: originalDeliveredAt, expiresAt: originalExpiresAt, deliveryState: "failed" }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: ORDER }),
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }),
	});
	const d1 = makeD1();
	d1.sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', ?, 0)").run(DEVICE, ORDER);
	d1.sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, delivered_at, expires_at) VALUES (?, 'paid', 0, ?, ?, ?)")
		.run(ORDER, DEVICE, originalDeliveredAt, originalExpiresAt);
	const env = { KV: kv, STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test" };
	const res = await handleRentAdmin(new Request("https://x.test/api/admin/rent/paid", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
		body: JSON.stringify({ id: ORDER, status: "paid" }),
	}), env);
	assert.equal(res.status, 200, await res.text());
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.deliveredAt, originalDeliveredAt, "交付时间必须保持原值");
	assert.equal(order.expiresAt, originalExpiresAt, "到期时间必须保持原值");
});

test("设备已属于别的订单时，确认到账不能接管它", async () => {
	const other = "eeeeeeeeeeeeeeee";
	const kv = makeKv({
		...adminBase(),
		["ord:" + ORDER]: JSON.stringify({ id: ORDER, name: "客户", email: "buyer@example.test", status: "pending", months: 1, plan: "none:1", planName: "裸机", amount: 899, deviceId: DEVICE, createdAt: 1797000000000 }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: other }),
	});
	const d1 = makeD1();
	d1.sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', ?, 0)").run(DEVICE, other);
	const env = { KV: kv, STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test" };
	const res = await handleRentAdmin(new Request("https://x.test/api/admin/rent/paid", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
		body: JSON.stringify({ id: ORDER, status: "paid" }),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.autoDelivered, true);
	assert.equal(body.deliveryStarted, false, "不能给别人正在用的机器发交付");
	assert.match(body.message, /已被其它订单占用/);
	const device = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.equal(device.orderId, other, "设备归属不能被顶掉");
});

test("交付待办写失败时回滚订单上的交付标记，重试能成功（不会永久卡死）", async () => {
	let failedOnce = false;
	const kv = makeKv({
		...adminBase(),
		["ord:" + ORDER]: paidOrder({ deliveryState: "", deliveryId: "" }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: ORDER }),
	}, { failOnce: (key) => key === "dly:" + DEVICE && !failedOnce && (failedOnce = true) });
	const first = await startDelivery(kv, ORDER);
	assert.equal(first.ok, false, "写待办失败必须如实返回失败");
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.deliveryId || "", "", "订单上的交付编号必须撤回");
	assert.equal(order.deliveryState || "", "", "交付状态必须撤回");
	// 重试：这次待办能写进去
	const second = await startDelivery(kv, ORDER);
	assert.equal(second.ok, true, JSON.stringify(second));
	assert.equal(JSON.parse(kv.data.get("ord:" + ORDER)).deliveryState, "pending");
});

test("设备上报接口不再接受凭据（必须走带闸门的 /device/delivery）", async () => {
	const crypto = await import("node:crypto");
	const tokenHash = crypto.createHash("sha256").update(TOKEN).digest("hex");
	const kv = makeKv({
		["dev:" + DEVICE]: JSON.stringify({ tokenHash, orderId: ORDER }),
		["ord:" + ORDER]: paidOrder({ deliveryState: "pending" }),
	});
	const env = { KV: kv, STATS: kv, RESEND_API_KEY: "test" };
	const res = await handleRentApi(new Request("https://x.test/rent/api/device/report", {
		method: "POST",
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify({ deviceId: DEVICE, code: "ASSIST", pass: "999999" }),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.uuCode, undefined, "上报接口不能写设备码");
	assert.equal(order.uuPass, undefined, "上报接口不能写验证码");
});

test("标记交付失败：订单缺 deliveryId 时用设备上的待办收尾", async () => {
	const dlyId = "c".repeat(16);
	const kv = makeKv({
		...adminBase(),
		["ord:" + ORDER]: paidOrder({ deliveryState: "pending", deliveryId: "" }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: ORDER }),
		["dly:" + DEVICE]: JSON.stringify({ id: dlyId, orderId: ORDER, deviceId: DEVICE, state: "pending", at: Date.now() }),
	});
	const env = { KV: kv, STATS: kv };
	const res = await handleRentAdmin(new Request("https://x.test/api/admin/rent/delivery-fail", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
		body: JSON.stringify({ orderId: ORDER, reason: "半写状态清理" }),
	}), env);
	assert.equal(res.status, 200, await res.text());
	assert.equal(JSON.parse(kv.data.get("dly:" + DEVICE)).state, "failed");
});
