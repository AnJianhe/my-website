import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

const ORDER = "feedface12345678";
const EMAIL = "buyer@example.test";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeKv(email = EMAIL) {
	const store = new Map([
		["ord:" + ORDER, JSON.stringify({
			id: ORDER, status: "pending", name: "客户甲", email, planName: "Claude Max", amount: 9059, createdAt: Date.now(),
		})],
	]);
	return {
		store,
		async get(key) { return store.get(key) ?? null; },
		async put(key, value) { store.set(key, value); },
		async delete(key) { store.delete(key); },
		async list() { return { keys: [], list_complete: true }; },
	};
}

function upload(kv, body) {
	return handleRentApi(new Request("https://x.test/rent/api/receipt", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	}), { KV: kv, ctx: null });
}

test("付款截图：订单号 + 下单邮箱一致才收", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const res = await upload(kv, { orderNo: ORDER, email: EMAIL, dataUrl: PNG });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const stored = JSON.parse(kv.store.get("ord:" + ORDER));
	assert.ok(stored.receiptAt > 0);
	assert.ok(kv.store.has("rcpt:" + ORDER));
});

test("付款截图：邮箱不一致被拒，不能覆盖别人的截图", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const res = await upload(kv, { orderNo: ORDER, email: "stranger@example.test", dataUrl: PNG });
	assert.equal(res.status, 403);
	assert.equal(kv.store.has("rcpt:" + ORDER), false);
	assert.equal(JSON.parse(kv.store.get("ord:" + ORDER)).receiptAt, undefined);
});

test("付款截图：不写邮箱直接拒", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const res = await upload(kv, { orderNo: ORDER, dataUrl: PNG });
	assert.equal(res.status, 400);
});

test("付款截图：订单没有邮箱时拒绝，不允许裸订单号覆盖", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv("");
	const res = await upload(kv, { orderNo: ORDER, email: EMAIL, dataUrl: PNG });
	assert.equal(res.status, 403);
});
