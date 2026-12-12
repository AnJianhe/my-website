import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

/** 列表不可用（额度耗尽），只有最近快照可读的 KV */
function snapshotKv(available) {
	const fleet = available > 0 ? [{ key: "rent:inventory:mac601", value: JSON.stringify({ deviceId: "mac601" }) }] : [];
	const records = new Map([
		["bak:index", JSON.stringify([{ day: "2026-12-11", count: fleet.length, createdAt: 1797000000000 }])],
		["bak:2026-12-11", JSON.stringify({ day: "2026-12-11", entries: fleet })],
	]);
	return {
		records,
		async get(key) { return records.get(key) ?? null; },
		async put(key, value) { records.set(key, value); },
		async delete(key) { records.delete(key); },
		async list() { throw new Error("KV list quota exceeded"); },
	};
}

function placeOrder(kv) {
	return handleRentApi(new Request("https://x.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			name: "客户甲", contact: "13800138000", email: "buyer@example.test",
			platform: "claude", tier: "max", months: 6, startDate: "2026-12-15",
		}),
	}), { KV: kv, ctx: null });
}

test("列表不可用但快照显示有空机：保守转为预定", async (t) => {
	t.mock.method(console, "log", () => {});
	delete globalThis.caches;
	const kv = snapshotKv(1);
	const res = await placeOrder(kv);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.reserved, true, "快照不能证明当前有空机");
	assert.equal(body.stockUnverified, true, "这单是按旧汇总下的，要标记出来");
	const stored = JSON.parse(kv.records.get("ord:" + body.orderNo));
	assert.equal(stored.stockUnverified, true);
	assert.equal(stored.status, "reserved");
});

test("列表不可用且快照也没有空机：按预定处理", async (t) => {
	t.mock.method(console, "log", () => {});
	delete globalThis.caches;
	const kv = snapshotKv(0);
	const res = await placeOrder(kv);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.reserved, true);
});

test("查单与下单不透出旧快照到期时间", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = snapshotKv(0);
	const expiry = Date.now() + 600000;
	const snap = { day: "2026-12-11", entries: [
		{ key: "rent:inventory:mac601", value: JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" }) },
		{ key: "ord:aaaaaaaaaaaaaaaa", value: JSON.stringify({ id: "aaaaaaaaaaaaaaaa", status: "paid", deviceId: "mac601", expiresAt: expiry }) },
	] };
	kv.records.set("bak:2026-12-11", JSON.stringify(snap));
	const creation = await (await placeOrder(kv)).json();
	assert.equal(creation.stockUnverified, true);
	assert.equal(creation.nextFreeAt, 0);
	const query = await (await handleRentApi(new Request("https://x.test/rent/api/order?no=" + creation.orderNo), { KV: kv })).json();
	assert.equal(query.stockUnverified, true);
	assert.equal(query.nextFreeAt, 0);
});
