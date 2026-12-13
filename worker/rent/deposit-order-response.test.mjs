import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

function makeKv({ ready = false, discount } = {}) {
	const records = new Map();
	if (ready) records.set("rent:inventory:mac601", JSON.stringify({ deploymentStatus: "ready" }));
	if (discount !== undefined) records.set("promo:TEST", JSON.stringify({ code: "TEST", kind: "fixed", value: discount }));
	return {
		records,
		async get(key) { return records.get(key) ?? null; },
		async put(key, value) { records.set(key, value); },
		async delete(key) { records.delete(key); },
		async list({ prefix }) { return { keys: [...records.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
	};
}

async function placeOrder(kv, extra = {}) {
	const response = await handleRentApi(new Request("https://example.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "客户甲", contact: "13800138000", email: "buyer@example.test", platform: "none", tier: "", months: 1, startDate: "2026-12-15", ...extra }),
	}), { KV: kv });
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	return body;
}

test("预订单返回服务端计算的定金，查单一致且不采信客户端金额", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const order = await placeOrder(kv, { amount: 9999, deposit: 199 });
	assert.equal(order.reserved, true);
	assert.equal(order.amount, 899);
	assert.equal(order.deposit, 179);
	const stored = JSON.parse(kv.records.get("ord:" + order.orderNo));
	assert.equal(stored.amount, 899);
	const response = await handleRentApi(new Request("https://example.test/rent/api/order?no=" + order.orderNo), { KV: kv });
	assert.equal((await response.json()).deposit, order.deposit);
});

test("按优惠后金额计算定金，含不足 50 元的零定金", async (t) => {
	t.mock.method(console, "log", () => {});
	for (const [discount, amount, deposit] of [[300, 599, 119], [700, 199, 0]]) {
		const order = await placeOrder(makeKv({ discount }), { code: "TEST" });
		assert.equal(order.reserved, true);
		assert.equal(order.amount, amount);
		assert.equal(order.discount, discount);
		assert.equal(order.deposit, deposit);
	}
});

test("有库存的待付款单同样返回定金，较大订单封顶 199", async (t) => {
	t.mock.method(console, "log", () => {});
	const order = await placeOrder(makeKv({ ready: true }), { months: 3 });
	assert.equal(order.reserved, false);
	assert.equal(order.amount, 2599);
	assert.equal(order.deposit, 199);
});
