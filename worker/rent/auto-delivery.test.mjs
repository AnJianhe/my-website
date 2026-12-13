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

test("确认到账：没有 D1 时只记录付款，退回人工分配", async (t) => {
	t.mock.method(console, "log", () => {});
	const mails = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => { mails.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); });
	const e = env();
	seedPaidPendingOrder(e.KV);
	const beforeDevice = e.KV.data.get("dev:" + DEVICE);
	const res = await post(e, "paid", { id: ORDER, status: "paid" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.manualActionRequired, true);
	assert.match(body.message, /D1 未绑定/);
	assert.match(body.message, /人工处理/);
	assert.equal(body.autoDelivered, false);
	assert.equal(body.deliveryStarted, false);
	const order = JSON.parse(e.KV.data.get("ord:" + ORDER));
	assert.equal(order.status, "paid");
	assert.ok(order.paidAt > 0);
	assert.equal(order.deviceId, "");
	assert.equal(order.deliveryState, undefined);
	assert.equal(e.KV.data.get("dev:" + DEVICE), beforeDevice);
	assert.equal(e.KV.data.has("dly:" + DEVICE), false);
	// 一封给客户确认到账，一封给运维报「分配失败」（客户付了钱却没机器，必须有人看见）
	const customerMails = mails.filter((m) => Array.isArray(m.to) && m.to.includes("buyer@example.test"));
	assert.equal(customerMails.length, 1);
	assert.doesNotMatch(customerMails[0].subject, /交付信息/);
	assert.match(customerMails[0].text, /确认到账/);
	const alertMail = mails.find((m) => /分配失败/.test(String(m.subject || "")));
	assert.ok(alertMail, "分配失败应该给运维发一封 P1 告警");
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
	e.KV.data.set("rent:inventory:" + DEVICE, JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }));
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
