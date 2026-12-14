import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

const request = (path, body) => new Request("https://x.test/rent/api" + path, body === undefined ? {} : {
	method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

function setup({ stale = false } = {}) {
	const expiry = Date.now() + 3600000;
	const records = new Map([
		["rent:inventory:free", JSON.stringify({ deviceId: "free", deploymentStatus: "ready" })],
		["rent:inventory:busy", JSON.stringify({ deviceId: "busy", deploymentStatus: "ready", occupiedUntil: expiry })],
	]);
	const kv = {
		async get(key) { return records.get(key) ?? null; },
		async put(key, value) { records.set(key, value); },
		async delete(key) { records.delete(key); },
		async list({ prefix }) {
			if (stale) throw new Error("list unavailable");
			return { keys: [...records.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
		},
	};
	return { kv, records, expiry };
}

const details = { name: "客户甲", contact: "13800138000", email: "buyer@example.test", platform: "claude", tier: "max", months: 6, startDate: "2026-12-15" };

async function otpQuery(env, orderNo) {
	const previous = globalThis.fetch;
	let sent;
	globalThis.fetch = async (_url, init) => { sent = JSON.parse(init.body); return new Response("{}", { status: 200 }); };
	try {
		assert.equal((await handleRentApi(request("/order/otp", { no: orderNo, email: details.email }), env)).status, 200);
		const code = /订单查询验证码：(\d{6})/.exec(sent.subject)[1];
		const response = await handleRentApi(request("/order/otp-verify", { no: orderNo, code }), env);
		assert.equal(response.status, 200);
		return await response.json();
	} finally { globalThis.fetch = previous; }
}

test("D1 认领抛错时，持久化、下单和两种查单均保留未核实状态，不隐藏实时排期", async (t) => {
	t.mock.method(console, "log", () => {});
	const { kv, records, expiry } = setup();
	let attempts = 0;
	const env = { KV: kv, RENT_DB: { prepare() { attempts++; throw new Error("D1 unavailable"); } } };
	// 下单通知不依赖真实网络。
	env.ctx = { waitUntil() {} };
	const createdResponse = await handleRentApi(request("/order", details), env);
	assert.equal(createdResponse.status, 200);
	const created = await createdResponse.json();
	// 换新凭据预检 + 认领各会碰一次 D1（都抛错），最终仍要退回 KV 判断并标记未核实
	assert.ok(attempts >= 1);
	assert.equal(created.reserved, false);
	assert.equal(created.stockUnverified, true);
	assert.equal(created.nextFreeAt, expiry);
	assert.equal(JSON.parse(records.get("ord:" + created.orderNo)).stockUnverified, true);
	const query = await (await handleRentApi(request("/order?no=" + created.orderNo), env)).json();
	assert.equal(query.stockUnverified, true);
	assert.equal(query.nextFreeAt, expiry);
	const verified = await otpQuery({ ...env, RESEND_API_KEY: "test" }, created.orderNo);
	assert.equal(verified.stockUnverified, true);
	assert.equal(verified.nextFreeAt, expiry);
});

test("健康库存及未绑定 D1 的订单保持已核实，旧订单无字段也为 false", async (t) => {
	t.mock.method(console, "log", () => {});
	const { kv, records, expiry } = setup();
	const env = { KV: kv };
	const created = await (await handleRentApi(request("/order", details), env)).json();
	assert.equal(created.stockUnverified, false);
	assert.equal(created.nextFreeAt, expiry);
	assert.equal((await (await handleRentApi(request("/order?no=" + created.orderNo), env)).json()).stockUnverified, false);
	const old = JSON.parse(records.get("ord:" + created.orderNo));
	delete old.stockUnverified;
	records.set("ord:" + old.id, JSON.stringify(old));
	assert.equal((await (await handleRentApi(request("/order?no=" + old.id), env)).json()).stockUnverified, false);
});

test("库存 stale 仍标记未核实并隐藏排期，即使订单原本已核实", async (t) => {
	t.mock.method(console, "log", () => {});
	const { kv, records } = setup({ stale: true });
	const id = "0123456789abcdef";
	records.set("ord:" + id, JSON.stringify({ id, email: details.email, stockUnverified: false }));
	const env = { KV: kv, RESEND_API_KEY: "test" };
	const query = await (await handleRentApi(request("/order?no=" + id), env)).json();
	assert.equal(query.stockUnverified, true);
	assert.equal(query.nextFreeAt, 0);
	const verified = await otpQuery(env, id);
	assert.equal(verified.stockUnverified, true);
	assert.equal(verified.nextFreeAt, 0);
	const created = await (await handleRentApi(request("/order", details), { KV: kv })).json();
	assert.equal(created.stockUnverified, true);
	assert.equal(created.nextFreeAt, 0);
	assert.equal(created.reserved, true);
});
