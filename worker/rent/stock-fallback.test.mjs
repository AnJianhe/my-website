import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";
import { getStockFromSnapshot } from "./stock.js";

const snapEntries = [
	{ key: "rent:inventory:mac601", value: JSON.stringify({ deviceId: "mac601", label: "Mac mini", cost: 4799 }) },
	{ key: "ord:0123456789abcdef", value: JSON.stringify({ id: "0123456789abcdef", status: "pending", deviceId: "mac601" }) },
];

function brokenListKv(extra = {}) {
	const records = new Map([
		["bak:index", JSON.stringify([{ day: "2026-12-11", count: 2, createdAt: 1797000000000 }])],
		["bak:2026-12-11", JSON.stringify({ day: "2026-12-11", entries: snapEntries })],
		...Object.entries(extra),
	]);
	return {
		records,
		async get(key) { return records.get(key) ?? null; },
		async put(key, value) { records.set(key, value); },
		async list() { throw new Error("KV list quota exceeded"); },
	};
}

test("stock display falls back to the latest snapshot when listing fails", async (t) => {
	t.mock.method(console, "log", () => {});
	delete globalThis.caches;
	const kv = brokenListKv();
	const response = await handleRentApi(new Request("https://example.test/rent/api/stock"), { KV: kv });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.stale, true);
	assert.equal(body.snapshotDay, "2026-12-11");
	assert.equal(body.total, 1);
	assert.equal(body.available, 1);
});

test("snapshot fallback ignores unusable snapshots", async (t) => {
	t.mock.method(console, "log", () => {});
	assert.equal(await getStockFromSnapshot({ async get() { return null; } }), null);
	assert.equal(await getStockFromSnapshot({ async get(key) { return key === "bak:index" ? "not json" : null; } }), null);
	const noEntries = { async get(key) { return key === "bak:index" ? JSON.stringify([{ day: "2026-12-11" }]) : JSON.stringify({ day: "2026-12-11" }); } };
	assert.equal(await getStockFromSnapshot(noEntries), null);
});

test("stock display still reports failure when neither live nor snapshot data exists", async (t) => {
	t.mock.method(console, "log", () => {});
	delete globalThis.caches;
	const kv = {
		async get() { return null; },
		async put() {},
		async list() { throw new Error("KV list quota exceeded"); },
	};
	const response = await handleRentApi(new Request("https://example.test/rent/api/stock"), { KV: kv });
	assert.equal(response.status, 503);
});

test("列表不可用时按快照库存下单，并标记库存未核实", async (t) => {
	t.mock.method(console, "log", () => {});
	delete globalThis.caches;
	const kv = brokenListKv();
	const request = new Request("https://example.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "客户", contact: "contact-1", email: "buyer@example.test", platform: "none", months: 1, startDate: "2026-12-15" }),
	});
	const response = await handleRentApi(request, { KV: kv, ctx: null });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
	// 快照里还有 1 台空闲，就按可租下单；订单上标记 stockUnverified 供后台核对。
	assert.equal(body.reserved, false, "快照显示还有空机时不该按售罄处理");
	assert.equal(body.stockUnverified, true);
	const stored = JSON.parse(kv.records.get("ord:" + body.orderNo));
	assert.equal(stored.stockUnverified, true);
	assert.equal(stored.status, "pending");
});
