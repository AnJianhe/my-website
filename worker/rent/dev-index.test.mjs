import assert from "node:assert/strict";
import test from "node:test";
import { handleRentAdmin } from "./admin.js";
import { loadDevices, rememberDevice } from "./dev-index.js";

function memKv(seed = []) {
	const data = new Map(seed);
	const calls = { list: 0 };
	return {
		data,
		calls,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", limit = 100 } = {}) {
			calls.list++;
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

const ORDER = "aa11bb22cc33dd44";

test("设备索引：写入去重、非法设备号忽略", async () => {
	const kv = memKv();
	assert.equal(await rememberDevice(kv, "mac601"), true);
	assert.equal(await rememberDevice(kv, "mac601"), true);
	assert.equal(await rememberDevice(kv, "bad id!"), false);
	assert.deepEqual(JSON.parse(kv.data.get("dev:index")), ["mac601"]);
});

test("设备索引：有索引时不调用 KV list", async () => {
	const kv = memKv([
		["dev:index", JSON.stringify(["mac601"])],
		["dev:mac601", JSON.stringify({ tokenHash: "h1", orderId: "" })],
	]);
	let fallbackCalled = 0;
	const rows = await loadDevices(kv, async () => { fallbackCalled++; return []; });
	assert.equal(fallbackCalled, 0);
	assert.equal(kv.calls.list, 0, "索引命中时不应 list");
	assert.deepEqual(rows.map((r) => r.deviceId), ["mac601"]);
});

test("设备索引：索引为空时回退 list 并重建索引", async () => {
	const kv = memKv([
		["dev:mac601", JSON.stringify({ tokenHash: "h1", orderId: "" })],
		["dev:mac602", JSON.stringify({ tokenHash: "h2", orderId: "x" })],
	]);
	const rows = await loadDevices(kv, () => kv.list.call ? (async () => {
		const page = await kv.list({ prefix: "dev:" });
		return page.keys.filter((k) => k.name !== "dev:index").map((k) => ({ key: k.name, value: JSON.parse(kv.data.get(k.name)) }));
	})() : []);
	assert.deepEqual(rows.map((r) => r.deviceId).sort(), ["mac601", "mac602"]);
	assert.deepEqual(JSON.parse(kv.data.get("dev:index")).sort(), ["mac601", "mac602"]);
});

test("确认到账：列表不可用时仍能靠索引自动分配空闲设备", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const e = env();
	e.KV.data.set("dev:index", JSON.stringify(["mac601"]));
	e.KV.data.set("dev:mac601", JSON.stringify({ tokenHash: "fixed-hash", orderId: "" }));
	e.KV.data.set("ord:" + ORDER, JSON.stringify({
		id: ORDER, status: "pending", name: "客户甲", email: "buyer@example.test",
		plan: "claude:pro:1", planName: "Claude Pro 1 个月", months: 1, amount: 999,
		deviceId: "", expiresAt: 0, createdAt: Date.now(),
	}));
	// 模拟列表额度用尽
	e.KV.list = async () => { throw new Error("KV list quota exceeded"); };
	const res = await post(e, "paid", { id: ORDER, status: "paid" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.autoDelivered, true, "应该自动分配成功");
	assert.equal(body.deviceId, "mac601");
	const order = JSON.parse(e.KV.data.get("ord:" + ORDER));
	assert.equal(order.deviceId, "mac601");
	assert.equal(order.deviceTokenHash, "fixed-hash");
	const device = JSON.parse(e.KV.data.get("dev:mac601"));
	assert.equal(device.orderId, ORDER);
});
