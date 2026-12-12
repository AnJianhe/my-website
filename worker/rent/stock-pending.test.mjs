import assert from "node:assert/strict";
import test from "node:test";
import { getStock, STOCK_SOURCES } from "./stock.js";
import { handleRentApi } from "./index.js";

function makeKv(entries) {
	const records = new Map(Object.entries(entries).map(([key, value]) => [key, JSON.stringify(value)]));
	return {
		async get(key) { return records.get(key) ?? null; },
		async list({ prefix }) { return { keys: [...records.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
	};
}

test("pending deployment takes precedence over fleet and paid orders", async (t) => {
	t.mock.method(console, "log", () => {});
	const now = Date.now();
	const expected = now + 86400000;
	const kv = makeKv({
		"rent:inventory:mac601": { deploymentStatus: "pending_deployment", expectedAvailableAt: expected },
		"fleet:mac601": { deviceId: "mac601", occupiedUntil: now + 100000 },
		"ord:123": { id: "123", status: "paid", deviceId: "mac601", expiresAt: now + 200000 },
	});
	const stock = await getStock(kv, STOCK_SOURCES.STOCK);
	assert.equal(stock.total, 1);
	assert.equal(stock.pendingDeployment, 1);
	assert.equal(stock.available, 0);
	assert.equal(stock.inUse, 1);
	assert.equal(stock.nextFreeAt, now + 200000);
	assert.equal(stock.nextDeploymentAt, expected);
});

test("past expected deployment time does not make a pending device available", async (t) => {
	t.mock.method(console, "log", () => {});
	const past = Date.now() - 86400000;
	const stock = await getStock(makeKv({ "rent:inventory:mac601": { deploymentStatus: "pending_deployment", expectedAvailableAt: past } }), STOCK_SOURCES.STOCK);
	assert.equal(stock.total, 1);
	assert.equal(stock.pendingDeployment, 1);
	assert.equal(stock.available, 0);
	assert.equal(stock.nextDeploymentAt, past);
});

test("legacy inventory and fleet-only devices fail closed without deployment status", async (t) => {
	t.mock.method(console, "log", () => {});
	const stock = await getStock(makeKv({
		"rent:inventory:mac601": { label: "legacy" },
		"fleet:mac602": { deviceId: "mac602", occupiedUntil: 0 },
	}), STOCK_SOURCES.STOCK);
	assert.equal(stock.total, 2);
	assert.equal(stock.available, 0);
	assert.equal(stock.pendingDeployment, 2);
});

test("incomplete pagination fails closed instead of exposing partial stock", async (t) => {
	t.mock.method(console, "log", () => {});
	for (const page of [
		{ keys: [{ name: "rent:inventory:mac601" }], list_complete: false },
		{ keys: [{ name: "rent:inventory:mac601" }], list_complete: false, cursor: "same" },
	]) {
		const kv = {
			async get(key) { return key === "rent:inventory:mac601" ? JSON.stringify({ deploymentStatus: "ready" }) : null; },
			async list() { return page; },
		};
		await assert.rejects(getStock(kv, STOCK_SOURCES.STOCK), /incomplete stock listing/);
		const response = await handleRentApi(new Request("https://example.test/rent/api/stock"), { KV: kv });
		assert.equal(response.status, 503);
	}
});

test("legacy paid device remains unavailable without double subtraction", async (t) => {
	t.mock.method(console, "log", () => {});
	const expiry = Date.now() + 600000;
	const stock = await getStock(makeKv({
		"rent:inventory:mac601": {},
		"rent:inventory:mac602": { deploymentStatus: "ready" },
		"ord:a": { id: "a", status: "paid", deviceId: "mac601", expiresAt: expiry },
	}), STOCK_SOURCES.STOCK);
	assert.equal(stock.total, 2);
	assert.equal(stock.inUse, 1);
	assert.equal(stock.pendingDeployment, 1);
	assert.equal(stock.available, 1);
	assert.equal(stock.nextFreeAt, expiry);
});

test("inventory and fleet schedules use latest time regardless of source", async (t) => {
 t.mock.method(console, "log", () => {});
 const now = Date.now();
 for (const [inventoryUntil, fleetUntil] of [[now+600000,0],[now+600000,now+300000],[now+300000,now+600000]]) {
  const stock = await getStock(makeKv({
   "rent:inventory:mac601": { deploymentStatus: "ready", occupiedUntil: inventoryUntil },
   "fleet:mac601": { deviceId: "mac601", occupiedUntil: fleetUntil },
  }), STOCK_SOURCES.STOCK);
  assert.equal(stock.available, 0);
  assert.equal(stock.inUse, 1);
  assert.equal(stock.nextFreeAt, Math.max(inventoryUntil, fleetUntil));
 }
});

test("paid order does not shorten a later inventory schedule", async (t) => {
 t.mock.method(console, "log", () => {});
 const now = Date.now();
 const stock = await getStock(makeKv({
  "rent:inventory:mac601": { deploymentStatus: "ready", occupiedUntil: now + 900000 },
  "ord:one": { id: "one", status: "paid", deviceId: "mac601", expiresAt: now + 300000 },
  "ord:two": { id: "two", status: "paid", deviceId: "mac601", expiresAt: now + 600000 },
 }), STOCK_SOURCES.STOCK);
 assert.equal(stock.total, 1);
 assert.equal(stock.available, 0);
 assert.equal(stock.nextFreeAt, now + 900000);
});
