import assert from "node:assert/strict";
import test from "node:test";
import { handleRentAdmin } from "./admin.js";
import { handleRentApi } from "./index.js";

const ID = "a1b2c3d4e5f60718";
const DEVICE = "device-01";
const DELIVERED = "2025-01-01T00:00:00Z";

function fixture(inventory, mapping) {
	const data = new Map([
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 })],
		["u:admin", JSON.stringify({ name: "admin", role: "admin" })],
		["ord:" + ID, JSON.stringify({ id: ID, status: "paid", months: 1, plan: "basic", deviceId: "", name: "Test", email: "buyer@example.test" })],
	]);
	if (inventory !== undefined) data.set("rent:inventory:" + DEVICE, JSON.stringify(inventory));
	if (mapping !== undefined) data.set("dev:" + DEVICE, JSON.stringify(mapping));
	return { data, async get(k) { return data.get(k) ?? null; }, async put(k, v) { data.set(k, v); }, async delete(k) { data.delete(k); }, async list({ prefix = "" } = {}) { return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
}
function admin(kv, path, body) {
	return handleRentAdmin(new Request("https://example.com/api/admin/rent/" + path, {
		method: body ? "POST" : "GET", headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
	}), { STATS: kv });
}
function legacy(kv) {
	return handleRentApi(new Request("https://example.com/rent/api/bind", { method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" }, body: JSON.stringify({ id: ID, deviceId: DEVICE, deliveredAt: DELIVERED }) }), { KV: kv, ADMIN_TOKEN: "test-token" });
}
function inventory(kv) { return JSON.parse(kv.data.get("rent:inventory:" + DEVICE)); }

test("新设备默认待部署，人工验收 ready，列表返回状态和预计时间", async () => {
	const kv = fixture();
	let res = await admin(kv, "device", { deviceId: DEVICE, label: "mini", expectedAvailableAt: "2026-12-15T10:30:00+08:00" });
	assert.equal(res.status, 200);
	assert.equal(inventory(kv).deploymentStatus, "pending_deployment");
	assert.equal(inventory(kv).expectedAvailableAt, Date.parse("2026-12-15T02:30:00Z"));
	res = await admin(kv, "device", { deviceId: DEVICE, deploymentStatus: "ready" });
	assert.equal(res.status, 200);
	assert.equal(inventory(kv).deploymentStatus, "ready");
	assert.equal(inventory(kv).expectedAvailableAt, Date.parse("2026-12-15T02:30:00Z"));
	const list = await (await admin(kv, "devices")).json();
	const device = list.devices.find((d) => d.deviceId === DEVICE);
	assert.equal(device.deploymentStatus, "ready");
	assert.equal(device.expectedAvailableAt, Date.parse("2026-12-15T02:30:00Z"));
});

test("预计时间需为合法带时区的完整时间，可清除；非法状态不落盘", async () => {
	const kv = fixture({ deviceId: DEVICE, deploymentStatus: "pending_deployment" });
	for (const value of ["2026-12-15T10:30:00", "2026-12-15T10:30+08:00", "2026-02-30T10:30:00Z", "2026-12-15T10:30:00+14:30", "garbage"]) {
		const before = kv.data.get("rent:inventory:" + DEVICE);
		const res = await admin(kv, "device", { deviceId: DEVICE, expectedAvailableAt: value });
		assert.equal(res.status, 400, value);
		assert.equal(kv.data.get("rent:inventory:" + DEVICE), before);
	}
	assert.equal((await admin(kv, "device", { deviceId: DEVICE, deploymentStatus: "invalid" })).status, 400);
	assert.equal((await admin(kv, "device", { deviceId: DEVICE, expectedAvailableAt: "2026-12-15T02:30:00.123Z" })).status, 200);
	assert.equal(inventory(kv).expectedAvailableAt, Date.parse("2026-12-15T02:30:00.123Z"));
	assert.equal((await admin(kv, "device", { deviceId: DEVICE, expectedAvailableAt: "" })).status, 200);
	assert.equal("expectedAvailableAt" in inventory(kv), false);
});

test("故障记录创建的设备也默认待部署，旧台账缺状态应安全地视为待部署", async () => {
	const kv = fixture();
	assert.equal((await admin(kv, "fault", { deviceId: DEVICE, note: "故障" })).status, 200);
	assert.equal(inventory(kv).deploymentStatus, "pending_deployment");
	const old = fixture({ deviceId: DEVICE, label: "legacy" });
	assert.equal((await admin(old, "device", { deviceId: DEVICE, note: "edited" })).status, 200);
	const result = await (await admin(old, "devices")).json();
	assert.notEqual(result.devices.find((d) => d.deviceId === DEVICE).deploymentStatus, "ready");
});

test("所有人工绑定入口拒绝待部署或缺状态的设备且不修改订单或设备", async () => {
	for (const mode of ["delivery-bind", "bind", "legacy"]) {
		for (const inv of [{ deviceId: DEVICE, deploymentStatus: "pending_deployment" }, { deviceId: DEVICE }, undefined]) {
		const kv = fixture(inv, mode === "delivery-bind" ? { tokenHash: "hash", orderId: "" } : undefined);
		const before = new Map(kv.data);
		const res = mode === "legacy" ? await legacy(kv) : await admin(kv, mode, mode === "delivery-bind" ? { orderId: ID, deviceId: DEVICE } : { id: ID, deviceId: DEVICE, deliveredAt: DELIVERED });
		assert.equal(res.status, 409, mode + " " + JSON.stringify(await res.json()));
			assert.deepEqual(kv.data, before, mode);
		}
	}
});

test("三条绑定入口接受已验收设备", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	for (const mode of ["delivery-bind", "bind", "legacy"]) {
		for (const inv of [{ deviceId: DEVICE, deploymentStatus: "ready" }]) {
			const kv = fixture(inv, mode === "delivery-bind" ? { tokenHash: "hash", orderId: "" } : undefined);
			const res = mode === "legacy" ? await legacy(kv) : await admin(kv, mode, mode === "delivery-bind" ? { orderId: ID, deviceId: DEVICE } : { id: ID, deviceId: DEVICE, deliveredAt: DELIVERED });
			assert.equal(res.status, 200, mode + " " + JSON.stringify(inv) + " " + JSON.stringify(await res.json()));
			assert.equal(JSON.parse(kv.data.get("ord:" + ID)).deviceId, DEVICE);
			assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).orderId, ID);
		}
	}
});

