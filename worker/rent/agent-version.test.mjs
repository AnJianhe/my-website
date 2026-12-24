import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { handleRentApi } from "./index.js";
import { recordMetrics } from "./monitor.js";

const DEVICE = "DEV-AGENT01";
const TOKEN = "a".repeat(64);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function makeKv(deviceExtra = {}) {
	const store = new Map([
		["dev:" + DEVICE, JSON.stringify({ tokenHash: sha256(TOKEN), orderId: "", ...deviceExtra })],
	]);
	return {
		store,
		async get(key) { return store.get(key) ?? null; },
		async put(key, value) { store.set(key, value); },
		async delete(key) { store.delete(key); },
		async list() { return { keys: [], list_complete: true }; },
	};
}

function report(kv, body) {
	return handleRentApi(new Request("https://x.test/rent/api/device/report", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN },
		body: JSON.stringify({ deviceId: DEVICE, ...body }),
	}), { KV: kv });
}

test("心跳把代理版本写进设备记录，非法版本被忽略", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const metrics = { cpu: 5, mem: 20, diskUsed: 100, diskTotal: 500, netRx: 1, netTx: 2, connOut: 3, mailPorts: 0, procs: [] };
	const ok = await report(kv, { metrics, agentVersion: "2" });
	assert.equal(ok.status, 200);
	assert.equal(JSON.parse(kv.store.get("dev:" + DEVICE)).agentVersion, "2");

	// 太长的、带空格的版本串都不采信，避免把任意内容写进设备记录
	for (const bad of ["2 0", "x".repeat(40), "<script>"]) {
		await report(kv, { metrics, agentVersion: bad });
		assert.equal(JSON.parse(kv.store.get("dev:" + DEVICE)).agentVersion, "2", bad);
	}

	// 旧代理不报版本时，不应清掉已知版本
	await report(kv, { metrics });
	assert.equal(JSON.parse(kv.store.get("dev:" + DEVICE)).agentVersion, "2");
});

test("5.x 小版本号（v5.0）被服务端接受并记录", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const metrics = { cpu: 5, mem: 20, diskUsed: 1, diskTotal: 2, netRx: 0, netTx: 0, connOut: 0, mailPorts: 0, procs: [] };
	const res = await report(kv, { metrics, agentVersion: "5.0" });
	assert.equal(res.status, 200);
	assert.equal(JSON.parse(kv.store.get("dev:" + DEVICE)).agentVersion, "5.0");
});

test("recordMetrics 只在版本合法时覆盖，且不影响风险字段", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const metrics = { cpu: 5, mem: 20, diskUsed: 1, diskTotal: 2, netRx: 0, netTx: 0, connOut: 0, mailPorts: 0, procs: [] };
	await recordMetrics(kv, DEVICE, metrics, "3");
	const rec = JSON.parse(kv.store.get("dev:" + DEVICE));
	assert.equal(rec.agentVersion, "3");
	assert.equal(typeof rec.lastSeenAt, "number");
	assert.ok(rec.metrics && typeof rec.metrics === "object");
	await recordMetrics(kv, DEVICE, metrics, "");
	assert.equal(JSON.parse(kv.store.get("dev:" + DEVICE)).agentVersion, "3");
});

test("管理员远程恢复：recover:<设备号> 的临时 RustDesk 密码随心跳下发，非法值不下发", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const metrics = { cpu: 5, mem: 20, diskUsed: 100, diskTotal: 500, netRx: 1, netTx: 2, connOut: 3, mailPorts: 0, procs: [] };
	kv.store.set("recover:" + DEVICE, JSON.stringify({ password: "TempPass9x", at: 123 }));
	const withMetrics = await report(kv, { metrics });
	const bodyA = await withMetrics.json();
	assert.equal(bodyA.recover.password, "TempPass9x");
	const noMetrics = await report(kv, {});
	const bodyB = await noMetrics.json();
	assert.equal(bodyB.recover.password, "TempPass9x");
	// 非法字符 / 过短的密码不下发
	for (const bad of ["short", "has space1", "a".repeat(65), ""]) {
		kv.store.set("recover:" + DEVICE, JSON.stringify({ password: bad, at: 1 }));
		const badRes = await report(kv, { metrics });
		const badBody = await badRes.json();
		assert.equal(badBody.recover, undefined, bad);
	}
	// 没有管理员记录时，正常心跳响应不受影响
	kv.store.delete("recover:" + DEVICE);
	const plain = await report(kv, { metrics });
	const plainBody = await plain.json();
	assert.equal(plainBody.recover, undefined);
	assert.equal(plainBody.ok, true);
});
