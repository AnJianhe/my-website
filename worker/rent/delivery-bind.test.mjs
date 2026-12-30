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

const ORDER = "a1b2c3d4e5f60718";
const DEVICE = "mac601";

function seedOrder(kv, extra = {}) {
	kv.data.set("ord:" + ORDER, JSON.stringify({
		id: ORDER, status: "paid", name: "客户甲", email: "buyer@example.test",
		plan: "claude:pro:1", planName: "Claude Pro 1 个月", months: 1, amount: 999,
		deviceId: "", expiresAt: 0, ...extra,
	}));
}

test("绑定已有设备：沿用该设备原 token，不新建、不改写 dev 的 tokenHash", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const e = env();
	seedOrder(e.KV);
	e.KV.data.set("rent:inventory:" + DEVICE, JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }));
	e.KV.data.set("dev:" + DEVICE, JSON.stringify({ tokenHash: "fixed-hash", orderId: "" }));
	const res = await post(e, "delivery-bind", { orderId: ORDER, deviceId: DEVICE });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const order = JSON.parse(e.KV.data.get("ord:" + ORDER));
	assert.equal(order.deviceId, DEVICE);
	assert.equal(order.deviceTokenHash, "fixed-hash");
	assert.ok(order.expiresAt > Date.now());
	const device = JSON.parse(e.KV.data.get("dev:" + DEVICE));
	assert.equal(device.tokenHash, "fixed-hash", "不能改写既有 token");
	assert.equal(device.orderId, ORDER);
	assert.equal(device.assignments.length, 1);
});

test("绑定已有设备：未到账、已绑定、设备占用、设备无 token 都拒绝", async (t) => {
	t.mock.method(console, "log", () => {});
	const cases = [
		[{ status: "pending" }, { tokenHash: "h", orderId: "" }, "订单还没确认到账"],
		[{ deviceId: DEVICE }, { tokenHash: "h", orderId: "" }, "已经绑定过设备"],
		[{}, { tokenHash: "h", orderId: "other" }, "已经挂着别的订单"],
		[{}, { orderId: "" }, "还没有 token"],
	];
	for (const [orderExtra, device, hint] of cases) {
		const e = env();
		seedOrder(e.KV, orderExtra);
		e.KV.data.set("rent:inventory:" + DEVICE, JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }));
		e.KV.data.set("dev:" + DEVICE, JSON.stringify(device));
		const before = e.KV.data.get("ord:" + ORDER);
		const res = await post(e, "delivery-bind", { orderId: ORDER, deviceId: DEVICE });
		const body = await res.json();
		assert.equal(res.status, 409, hint + " → " + JSON.stringify(body));
		assert.equal(e.KV.data.get("ord:" + ORDER), before, hint + "：不能改订单");
	}
});

test("确认到账时自动分配失败（列表不可用）不影响到账结果", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const e = env();
	seedOrder(e.KV, { status: "pending" });
	// 模拟列表额度用尽：autoDeliver 的 list 会抛错
	const originalList = e.KV.list;
	e.KV.list = async () => { throw new Error("KV list quota exceeded"); };
	const res = await post(e, "paid", { id: ORDER, status: "paid" });
	e.KV.list = originalList;
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(JSON.parse(e.KV.data.get("ord:" + ORDER)).status, "paid");
	assert.notEqual(body.autoDelivered, true);
});

test('新设备绑定遇已登记设备时提示使用已有设备入口，不改订单或凭据', async () => {
  const e = env(); seedOrder(e.KV);
  e.KV.data.set('rent:inventory:' + DEVICE, JSON.stringify({deviceId: DEVICE, deploymentStatus: 'ready'}));
  e.KV.data.set('dev:' + DEVICE, JSON.stringify({tokenHash: 'fixed-hash', orderId: ''}));
  const before = e.KV.data.get('ord:' + ORDER);
  const response = await post(e, 'bind', {id: ORDER, deviceId: DEVICE, deliveredAt: new Date(Date.now() - 1000).toISOString()});
  const result = await response.json();
  assert.equal(response.status, 409);
  assert.match(result.error, /绑定已登记设备/);
  assert.equal(e.KV.data.get('ord:' + ORDER), before);
  assert.equal(JSON.parse(e.KV.data.get('dev:' + DEVICE)).tokenHash, 'fixed-hash');
});
