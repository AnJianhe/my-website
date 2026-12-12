import test from "node:test";
import assert from "node:assert/strict";
import { makeSnapshot } from "./snapshot.js";

function mockKV(ordPages) {
	const store = new Map([["bak:index", "old index"], ["bak:existing", "old snapshot"]]);
	const writes = [];
	return {
		store, writes,
		async list({ prefix, cursor }) {
			if (prefix !== "ord:") return { keys: [], list_complete: true };
			return ordPages[cursor ? Number(cursor) : 0];
		},
		async get(key) { return store.get(key) ?? (key.startsWith("ord:") ? `value:${key}` : null); },
		async put(key, value) { writes.push(key); store.set(key, value); },
	};
}

function pages(count, completeLast) {
	return Array.from({ length: count }, (_, i) => ({
		keys: [{ name: `ord:${i}` }],
		list_complete: completeLast && i === count - 1,
		cursor: String(i + 1),
	}));
}

test("page limit fails closed without overwriting today's snapshot or index", async () => {
	const kv = mockKV(pages(8, false));
	const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
	kv.store.set(`bak:${day}`, "existing today");
	const result = await makeSnapshot({ KV: kv });
	assert.equal(result.ok, false);
	assert.match(result.reason, /ord:.*8.*未写入/);
	assert.deepEqual(kv.writes, []);
	assert.equal(kv.store.get(`bak:${day}`), "existing today");
	assert.equal(kv.store.get("bak:index"), "old index");
});

test("incomplete listing with missing or repeated cursor fails closed", async () => {
	for (const ordPages of [
		[{ keys: [], list_complete: false }],
		[{ keys: [], list_complete: false, cursor: "1" }, { keys: [], list_complete: false, cursor: "1" }],
		[{ keys: [], list_complete: false, cursor: "1" }, { keys: [], list_complete: false, cursor: "2" }, { keys: [], list_complete: false, cursor: "1" }],
	]) {
		const kv = mockKV(ordPages);
		const result = await makeSnapshot({ KV: kv });
		assert.equal(result.ok, false);
		assert.match(result.reason, /游标无效/);
		assert.deepEqual(kv.writes, []);
	}
});

test("listing completed on the last permitted page produces a complete snapshot", async () => {
	const kv = mockKV(pages(8, true));
	const result = await makeSnapshot({ KV: kv });
	assert.equal(result.ok, true);
	assert.equal(result.keys, 8);
	assert.deepEqual(kv.writes, [`bak:${result.day}`, "bak:index"]);
	const snapshot = JSON.parse(kv.store.get(`bak:${result.day}`));
	assert.equal(snapshot.count, 8);
	assert.deepEqual(snapshot.entries.map(({ key }) => key), Array.from({ length: 8 }, (_, i) => `ord:${i}`));
	assert.equal(JSON.parse(kv.store.get("bak:index"))[0].count, 8);
});
