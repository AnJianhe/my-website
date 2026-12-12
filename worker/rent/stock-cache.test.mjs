import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

function makeKv() {
	const records = new Map([["fleet:mac601", JSON.stringify({ deviceId: "mac601", occupiedUntil: 0 })]]);
	const calls = { list: 0, get: 0 };
	const kv = {
		async get(key) { calls.get++; return records.get(key) ?? null; },
		async put(key, value) { records.set(key, value); },
		async list(options) {
			calls.list++;
			return { keys: [...records.keys()].filter((key) => key.startsWith(options.prefix)).map((name) => ({ name })), list_complete: true };
		},
	};
	return { kv, calls };
}

function makeCaches() {
	const store = new Map();
	const calls = { match: 0, put: 0 };
	return {
		calls,
		store,
		api: {
			async match(request) { calls.match++; return store.get(request.url)?.clone() ?? undefined; },
			async put(request, response) { calls.put++; store.set(request.url, response.clone()); },
		},
	};
}

test("stock display is edge-cached, order creation stays uncached", async (t) => {
	t.mock.method(console, "log", () => {});
	const { kv, calls } = makeKv();
	const caches = makeCaches();
	globalThis.caches = { default: caches.api };
	t.after(() => { delete globalThis.caches; });

	const url = "https://example.test/rent/api/stock?secret=private-query";
	const first = await handleRentApi(new Request(url), { KV: kv });
	assert.equal(first.status, 200);
	const firstBody = await first.json();
	const listAfterFirst = calls.list;
	assert.ok(listAfterFirst >= 2, "第一次请求应扫描 KV 列表");
	assert.equal(caches.calls.put, 1);
	assert.match(first.headers.get("cache-control"), /s-maxage=300/);
	assert.doesNotMatch(first.headers.get("cache-control"), /no-store/);

	// 缓存命中：不再扫 KV 列表，返回同样内容。
	const second = await handleRentApi(new Request(url), { KV: kv });
	assert.equal(second.status, 200);
	assert.equal(calls.list, listAfterFirst, "命中缓存后不应再调用 KV list");
	assert.deepEqual(await second.json(), firstBody);
	assert.equal(caches.calls.match, 2);

	// 下单路径必须实时算库存，不能复用展示缓存。
	const orderRequest = new Request("https://example.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "客户", contact: "contact-1", email: "buyer@example.test", platform: "none", months: 1, startDate: "2026-12-15" }),
	});
	const before = calls.list;
	const orderResponse = await handleRentApi(orderRequest, { KV: kv });
	assert.equal(orderResponse.status, 200, await orderResponse.text());
	assert.ok(calls.list > before, "下单应实时扫描库存");
});

test("stock display still works when the Cache API is unavailable", async (t) => {
	t.mock.method(console, "log", () => {});
	const { kv, calls } = makeKv();
	delete globalThis.caches;
	const response = await handleRentApi(new Request("https://example.test/rent/api/stock"), { KV: kv });
	assert.equal(response.status, 200);
	assert.ok(calls.list >= 2);
	// 没有 Cache API 时仍可用浏览器缓存，但不会在边缘存储。
	assert.match(response.headers.get("cache-control"), /max-age=300/);
});

test("cache failures fall back to a live response", async (t) => {
	t.mock.method(console, "log", () => {});
	const { kv } = makeKv();
	globalThis.caches = {
		default: {
			async match() { throw new Error("cache down"); },
			async put() { throw new Error("cache down"); },
		},
	};
	t.after(() => { delete globalThis.caches; });
	const response = await handleRentApi(new Request("https://example.test/rent/api/stock"), { KV: kv });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
});
