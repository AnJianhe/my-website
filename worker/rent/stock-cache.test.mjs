import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

test("cached stock never promises availability and avoids repeat KV lists", async (t) => {
	t.mock.method(console, "log", () => {});
	const records = new Map([["rent:inventory:mac601", JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" })]]);
	let lists = 0, keyUsed;
	const kv = {
		async get(key) { return records.get(key) ?? null; },
		async list({ prefix }) { lists++; return { keys: [...records.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
	};
	let stored;
	const previous = globalThis.caches;
	globalThis.caches = { default: { async match(key) { keyUsed = key.url; return stored?.clone(); }, async put(key, value) { stored = value.clone(); } } };
	t.after(() => { if (previous === undefined) delete globalThis.caches; else globalThis.caches = previous; });
	const url = "https://example.test/rent/api/stock?secret=private-query";
	const first = await handleRentApi(new Request(url), { KV: kv });
	assert.equal((await first.json()).available, 1);
	assert.match(first.headers.get("cache-control"), /no-store/);
	assert.equal(keyUsed, "https://example.test/rent/api/stock-display-v3");
	const previousLists = lists;
	records.set("rent:inventory:mac601", JSON.stringify({ deviceId: "mac601", deploymentStatus: "pending_deployment" }));
	const second = await handleRentApi(new Request(url), { KV: kv });
	const body = await second.json();
	assert.equal(body.available, 0);
	assert.equal(body.stale, undefined);
	assert.equal(body.cached, true);
	assert.ok(body.cachedAt > 0);
	assert.ok(body.serverTime > 0);
	assert.equal(lists, previousLists);
	assert.match(second.headers.get("cache-control"), /no-store/);
});

test("cache hit is sanitized even if cache contains availability", async (t) => {
	t.mock.method(console, "log", () => {});
	const previous = globalThis.caches;
	globalThis.caches = { default: { async match() { return Response.json({ ok: true, available: 99 }); }, async put() {} } };
	t.after(() => { if (previous === undefined) delete globalThis.caches; else globalThis.caches = previous; });
	const kv = { async list() { throw new Error("unexpected list"); } };
	const res = await handleRentApi(new Request("https://example.test/rent/api/stock"), { KV: kv });
	assert.deepEqual(await res.json(), { ok: true, available: 0, cached: true });
});

test("stock works without the Cache API and forbids browser caching", async (t) => {
	t.mock.method(console, "log", () => {});
	const previous = globalThis.caches;
	delete globalThis.caches;
	t.after(() => { if (previous !== undefined) globalThis.caches = previous; });
	const kv = { async get() { return null; }, async list() { return { keys: [], list_complete: true }; } };
	const response = await handleRentApi(new Request("https://example.test/rent/api/stock"), { KV: kv });
	assert.equal(response.status, 200);
	assert.match(response.headers.get("cache-control"), /no-store/);
});

 test("cached snapshot remains stale and is never promoted to fresh", async (t) => {
  const previous = globalThis.caches;
  globalThis.caches = { default: { async match() { return Response.json({ok:true, stale:true, available:5, snapshotAt:123}); } } };
  t.after(() => { if (previous === undefined) delete globalThis.caches; else globalThis.caches = previous; });
  const response = await handleRentApi(new Request("https://example.test/rent/api/stock"), { KV: {} });
  assert.deepEqual(await response.json(), {ok:true, stale:true, available:0, snapshotAt:123, cached:true});
 });
