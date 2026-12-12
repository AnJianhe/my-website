import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";
import { getStock } from "./stock.js";

test("stock lists use fixed distinct sources for each actual route and every page", async (t) => {
	const logs = t.mock.method(console, "log", () => {});
	const id = "0123456789abcdef";
	const records = new Map([
		[`ord:${id}`, JSON.stringify({ id, status: "pending" })],
		["fleet:private-device", JSON.stringify({ deviceId: "private-device" })],
		["rent:inventory:private-device", JSON.stringify({ deviceId: "private-device" })],
	]);
	const calls = [];
	const kv = {
		async get(key) { return records.get(key) ?? null; },
		async put(key, value) { records.set(key, value); },
		async list(options) {
			calls.push(options);
			if (!options.cursor) return { keys: [], cursor: "private-cursor", list_complete: false };
			return { keys: [...records.keys()].filter((key) => key.startsWith(options.prefix)).map((name) => ({ name })), list_complete: true };
		},
	};
	const requests = [
		[new Request(`https://example.test/rent/api/order?no=${id}&secret=private-query`), "http.rent.order.stock"],
		[new Request("https://example.test/rent/api/order", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Private Name", contact: "private-contact", email: "private@example.test", platform: "none", months: 1, startDate: "2026-12-15" }) }), "http.rent.order.create.stock"],
		[new Request("https://example.test/rent/api/stock?secret=private-query"), "http.rent.stock"],
	];
	for (const [request, source] of requests) {
		const beforeLogs = logs.mock.calls.length;
		const beforeCalls = calls.length;
		const response = await handleRentApi(request, { KV: kv });
		assert.equal(response.status, 200, await response.text());
		const events = logs.mock.calls.slice(beforeLogs).map(({ arguments: [event] }) => event).filter((event) => event?.event === "kv_list");
		assert.equal(calls.length - beforeCalls, 6);
		assert.deepEqual(events.map(({ source }) => source), [source, source, source, source, source, source]);
		assert.deepEqual(events.map(({ outcome }) => outcome), ["ok", "ok", "ok", "ok", "ok", "ok"]);
		for (const event of events) {
			assert.deepEqual(Object.keys(event).sort(), ["durationMs", "event", "outcome", "source"]);
			assert.doesNotMatch(JSON.stringify(event), /private|0123456789abcdef|fleet:|ord:|inventory:/);
		}
	}
	await assert.rejects(getStock(kv, "private-user-supplied"), /Invalid stock source/);
});
