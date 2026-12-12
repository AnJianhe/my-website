import test from "node:test";
import assert from "node:assert/strict";
import { handleRentAdmin } from "./admin.js";

function mockKv(entries, pageSize = 23) {
	const data = new Map(entries);
	data.set("s:test", JSON.stringify({ user: "admin", exp: Date.now() + 60000 }));
	data.set("u:admin", JSON.stringify({ name: "admin", role: "admin" }));
	let active = 0, maxActive = 0;
	const calls = [];
	return {
		calls,
		get maxActive() { return maxActive; },
		async get(key) {
			if (!key.startsWith("s:") && !key.startsWith("u:")) {
				active++;
				maxActive = Math.max(maxActive, active);
				await new Promise((resolve) => setTimeout(resolve, 1));
				active--;
			}
			return data.has(key) ? data.get(key) : null;
		},
		async list({ prefix, cursor, limit }) {
			calls.push({ prefix, cursor, limit });
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + pageSize, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

async function request(kv, path, cookie = "sid=test") {
	return handleRentAdmin(new Request(`https://example.com/api/admin/rent/${path}`, { headers: { cookie } }), { STATS: kv });
}

test("orders read all pages concurrently within a bound, preserving order and notice", async () => {
	const entries = Array.from({ length: 67 }, (_, i) => [`ord:${String(i).padStart(3, "0")}`, JSON.stringify({ id: i, createdAt: 1, deviceTokenHash: "secret", ip: "secret" })]);
	const kv = mockKv(entries);
	const response = await request(kv, "orders");
	const result = await response.json();
	assert.equal(response.status, 200);
	assert.deepEqual(result.orders.map((order) => order.id), entries.map((_, i) => i));
	assert.ok(result.orders.every((order) => !("deviceTokenHash" in order) && !("ip" in order)));
	assert.match(result.notice, /KV 最终一致/);
	assert.ok(kv.maxActive > 1 && kv.maxActive <= 10, `peak ${kv.maxActive}`);
	assert.deepEqual(kv.calls.map(({ cursor }) => cursor), [undefined, "23", "46"]);
	assert.ok(kv.calls.every(({ limit }) => limit === 100));
});

test("devices read inventory and raw/JSON mappings across pages", async () => {
	const entries = Array.from({ length: 51 }, (_, i) => [`rent:inventory:device${String(i).padStart(3, "0")}`, JSON.stringify({ deviceId: `device${String(i).padStart(3, "0")}` })]);
	for (let i = 0; i < 51; i++) entries.push([`dev:device${String(i).padStart(3, "0")}`, i % 2 ? "legacy-raw" : JSON.stringify({ orderId: `order${i}` })]);
	const kv = mockKv(entries, 19);
	const response = await request(kv, "devices");
	const result = await response.json();
	assert.equal(response.status, 200);
	assert.equal(result.devices.length, 51);
	assert.deepEqual(result.devices.map((device) => device.orderId), Array.from({ length: 51 }, (_, i) => i % 2 ? "" : `order${i}`));
	assert.ok(result.devices.every((device) => device.status === "unknown"));
	assert.match(result.notice, /KV 最终一致/);
	assert.ok(kv.maxActive > 1 && kv.maxActive <= 10);
	assert.equal(kv.calls.length, 6);
});

test("keys disappearing between list and get are filtered without losing other records", async () => {
	const kv = mockKv(Array.from({ length: 31 }, (_, i) => [`ord:${String(i).padStart(3, "0")}`, JSON.stringify({ id: i })]), 12);
	const get = kv.get;
	kv.get = async (key) => key === "ord:010" ? null : get(key);
	const response = await request(kv, "orders");
	const result = await response.json();
	assert.equal(response.status, 200);
	assert.deepEqual(result.orders.map((order) => order.id), Array.from({ length: 31 }, (_, i) => i).filter((i) => i !== 10));
});

test("invalid JSON and cursor fail closed; authorization remains enforced", async () => {
	const invalid = mockKv([["ord:bad", "{"]]);
	assert.equal((await request(invalid, "orders")).status, 503);
	const badCursor = mockKv([]);
	badCursor.list = async () => ({ keys: [], list_complete: false });
	assert.equal((await request(badCursor, "orders")).status, 503);
	const unauthorized = mockKv([["ord:one", "{}"]]);
	assert.equal((await request(unauthorized, "orders", "")).status, 401);
	assert.equal(unauthorized.calls.length, 0);
});


test("device telemetry is merged with strict nested allowlists and UI status", async () => {
	const now = Date.now();
	const secret = "secret-marker";
	const entries = [
		["rent:inventory:deviceA", JSON.stringify({ deviceId: "wrong", label: "mini", cost: 100, token: secret, uuPass: secret, faults: [{ at: 1, note: "repair", resolved: true, password: secret }] })],
		["dev:deviceA", JSON.stringify({ orderId: "order1", tokenHash: secret, uuCode: secret, lastSeenAt: now - 1000, metrics: { at: now, cpu: 23, mem: 42, netTx: 10, procs: [secret], token: secret }, risk: { level: "P0", detail: [secret] } })],
		["dev:deviceB", JSON.stringify({ lastSeenAt: now - 16 * 60 * 1000, metrics: { cpu: 9 } })],
		["dev:deviceC", JSON.stringify({ lastSeenAt: now + 86400000, metrics: { cpu: 3 } })],
		["rent:inventory:deviceD", JSON.stringify({ label: "only inventory" })],
	];
	const response = await request(mockKv(entries, 2), "devices");
	const result = await response.json();
	assert.equal(response.status, 200);
	assert.ok(!JSON.stringify(result).includes(secret));
	const devices = Object.fromEntries(result.devices.map((d) => [d.deviceId, d]));
	assert.equal(devices.deviceA.online, "online");
	assert.equal(devices.deviceA.lastSeenAt, now - 1000);
	assert.equal(devices.deviceA.lastHeartbeatAt, now - 1000);
	assert.deepEqual(devices.deviceA.metrics, { at: now, cpu: 23, mem: 42, netTx: 10 });
	assert.deepEqual(devices.deviceA.risk, { level: "P0" });
	assert.deepEqual(devices.deviceA.faults, [{ at: 1, note: "repair", resolved: true }]);
	assert.equal(devices.deviceB.online, "offline");
	assert.equal(devices.deviceC.online, "unknown");
	assert.equal(devices.deviceD.online, "unknown");
	assert.equal(devices.deviceD.label, "only inventory");
});

test("device online boundary and invalid timestamps", async () => {
	const now = Date.now();
	const entries = [
		["dev:before", JSON.stringify({ lastSeenAt: now - 15 * 60000 + 10000 })],
		["dev:after", JSON.stringify({ lastSeenAt: now - 15 * 60000 - 10000 })],
		["dev:invalid", JSON.stringify({ lastSeenAt: "not-a-time" })],
		["dev:legacy", "legacy-raw"],
	];
	const { devices } = await (await request(mockKv(entries), "devices")).json();
	const byId = Object.fromEntries(devices.map((d) => [d.deviceId, d]));
	assert.equal(byId.before.online, "online");
	assert.equal(byId.after.online, "offline");
	assert.equal(byId.invalid.online, "unknown");
	assert.equal(byId.legacy.online, "unknown");
});
