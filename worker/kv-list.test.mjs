import assert from "node:assert/strict";
import { test } from "node:test";
import { isFourHourSlot } from "./cron-timing.js";
import { listKv } from "./kv-list.js";

test("KV List emits one safe event per attempt without altering results or errors", async (t) => {
	const logs = t.mock.method(console, "log", () => {});
	const options = { prefix: "private-prefix", cursor: "private-cursor" };
	const page = { keys: [{ name: "private-key" }] };
	const failure = new Error("private error");
	const binding = { async list(input) {
		assert.equal(this, binding);
		assert.equal(input, options);
		if (++calls === 1) return page;
		throw failure;
	} };
	let calls = 0;
	assert.equal(await listKv(binding, "http.test", options), page);
	await assert.rejects(listKv(binding, "http.test", options), (error) => error === failure);
	assert.equal(calls, 2);
	const events = logs.mock.calls.map(({ arguments: [event] }) => event);
	assert.deepEqual(events.map(({ durationMs, ...event }) => {
		assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
		return event;
	}), [
		{ event: "kv_list", source: "http.test", outcome: "ok" },
		{ event: "kv_list", source: "http.test", outcome: "error" },
	]);
});

test("15-minute trigger selects exactly six four-hour slots per day", () => {
	const start = Date.UTC(2026, 11, 12);
	const slots = Array.from({ length: 96 }, (_, i) => start + i * 900_000);
	assert.deepEqual(slots.filter(isFourHourSlot).map((time) => new Date(time).getUTCHours()), [0, 4, 8, 12, 16, 20]);
	assert.equal(isFourHourSlot(undefined), false);
});
