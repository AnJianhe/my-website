import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

const ORDER = "d00dfeed12345678";

function makeKv(extra = {}) {
	const store = new Map([
		["ord:" + ORDER, JSON.stringify({
			id: ORDER, status: "pending", name: "客户甲", email: "buyer@example.test",
			planName: "Claude Max · 6 个月", amount: 9059, createdAt: Date.now(),
			...extra,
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

function claim(kv, body) {
	return handleRentApi(new Request("https://x.test/rent/api/order/paid-claim", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	}), { KV: kv, ctx: null });
}

test("我已付款：记录提醒时间，不改订单状态", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const res = await claim(kv, { no: ORDER, email: "buyer@example.test" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	const stored = JSON.parse(kv.store.get("ord:" + ORDER));
	assert.equal(stored.status, "pending", "客户点按钮不能直接把单标成已到账");
	assert.ok(stored.paidClaimedAt > 0);
	assert.equal(stored.paidClaimCount, 1);
});

test("我已付款：10 分钟内重复点击不重复记录", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv({ paidClaimedAt: Date.now() - 60 * 1000, paidClaimCount: 1 });
	const res = await claim(kv, { no: ORDER });
	const body = await res.json();
	assert.equal(body.duplicate, true);
	assert.equal(JSON.parse(kv.store.get("ord:" + ORDER)).paidClaimCount, 1);
});

test("我已付款：已到账的单不再提醒", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv({ status: "paid" });
	const res = await claim(kv, { no: ORDER });
	assert.equal((await res.json()).alreadyPaid, true);
});

test("我已付款：订单号不存在时 404，非法订单号 400", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	assert.equal((await claim(kv, { no: "0".repeat(16) })).status, 404);
	assert.equal((await claim(kv, { no: "abc" })).status, 400);
});
