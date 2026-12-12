import assert from "node:assert/strict";
import test from "node:test";
import { handleRentAdmin } from "./admin.js";

function memKv(seed = []) {
	const data = new Map(seed);
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix));
			return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit };
		},
	};
}

function env() {
	const kv = memKv([
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 })],
		["u:admin", JSON.stringify({ name: "admin", role: "admin" })],
	]);
	return { STATS: kv, KV: kv, RESEND_API_KEY: "re_test", MAIL_FROM: "CatHe <rent@mail.example.test>" };
}

function post(env, path, body) {
	return handleRentAdmin(new Request("https://example.com/api/admin/rent/" + path, {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify(body),
	}), env);
}

const ORDER = "c0ffee1234567890";
const DEVICE = "mac601";

function seedPaidPendingOrder(kv) {
	kv.data.set("ord:" + ORDER, JSON.stringify({
		id: ORDER, status: "pending", name: "客户甲", email: "buyer@example.test",
		plan: "claude:pro:1", planName: "Claude Pro 1 个月", months: 1, amount: 999,
		deviceId: "", expiresAt: 0, createdAt: Date.now(),
	}));
	kv.data.set("dev:index", JSON.stringify([DEVICE]));
	kv.data.set("dev:" + DEVICE, JSON.stringify({ tokenHash: "fixed-hash", orderId: "" }));
}

test("确认到账：自动分配后立刻发起交付，不需要再点", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const e = env();
	seedPaidPendingOrder(e.KV);
	e.KV.list = async () => { throw new Error("list quota"); };
	const res = await post(e, "paid", { id: ORDER, status: "paid" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.autoDelivered, true);
	assert.equal(body.deliveryStarted, true, "分配成功后应自动进入交付");

	const order = JSON.parse(e.KV.data.get("ord:" + ORDER));
	assert.equal(order.deliveryState, "pending");
	assert.ok(/^[a-f0-9]{16}$/.test(order.deliveryId));
	const task = JSON.parse(e.KV.data.get("dly:" + DEVICE));
	assert.equal(task.state, "pending");
	assert.equal(task.orderId, ORDER);
});

test("手动绑定设备后同样自动发起交付", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const e = env();
	e.KV.data.set("ord:" + ORDER, JSON.stringify({
		id: ORDER, status: "paid", name: "客户甲", email: "buyer@example.test",
		plan: "claude:pro:1", planName: "Claude Pro 1 个月", months: 1, amount: 999,
		deviceId: "", expiresAt: 0, paidAt: Date.now(),
	}));
	e.KV.data.set("dev:" + DEVICE, JSON.stringify({ tokenHash: "fixed-hash", orderId: "" }));
	const res = await post(e, "delivery-bind", { orderId: ORDER, deviceId: DEVICE });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.deliveryStarted, true);
	assert.equal(JSON.parse(e.KV.data.get("dly:" + DEVICE)).state, "pending");
});

test("没有空闲设备时不发起交付，前端仍可手动处理", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const e = env();
	e.KV.data.set("ord:" + ORDER, JSON.stringify({
		id: ORDER, status: "pending", name: "客户甲", email: "buyer@example.test",
		plan: "claude:pro:1", planName: "Claude Pro 1 个月", months: 1, amount: 999,
		deviceId: "", expiresAt: 0, createdAt: Date.now(),
	}));
	e.KV.data.set("dev:index", JSON.stringify([DEVICE]));
	e.KV.data.set("dev:" + DEVICE, JSON.stringify({ tokenHash: "h", orderId: "busy-order" }));
	const res = await post(e, "paid", { id: ORDER, status: "paid" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.notEqual(body.autoDelivered, true);
	assert.notEqual(body.deliveryStarted, true);
	assert.equal(JSON.parse(e.KV.data.get("ord:" + ORDER)).deliveryState, undefined);
});
