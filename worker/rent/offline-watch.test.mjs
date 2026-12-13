import test from "node:test";
import assert from "node:assert/strict";
import { watchOfflineDevices, DEFAULT_OFFLINE_MS } from "./offline-watch.js";

// 机器该在线却掉线时，后台必须被叫醒 —— 客户可能正等着 UU 凭据。
const NOW = 1_800_000_000_000;
const MIN = 60000;

function makeEnv(devices, { deliveries = {}, alerts = [] } = {}) {
	const data = new Map([["dev:index", JSON.stringify(devices.map((d) => d.deviceId))]]);
	for (const device of devices) data.set("dev:" + device.deviceId, JSON.stringify(device));
	for (const [deviceId, record] of Object.entries(deliveries)) data.set("dly:" + deviceId, JSON.stringify(record));
	const kv = {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
	return { env: { STATS: kv, KV: kv, RESEND_API_KEY: "test", alerts }, kv };
}

test("有单的机器超过 30 分钟没心跳：告警一次", async (t) => {
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		sent.push({ url: String(url), body: init && init.body });
		return new Response("{}", { status: 200 });
	});
	const { env } = makeEnv([{ deviceId: "mac601", orderId: "abcdef0123456789", lastSeenAt: NOW - 45 * MIN }]);
	env.ALERT_EMAIL = "owner@example.test";
	const result = await watchOfflineDevices(env, { now: NOW });
	assert.equal(result.ok, true);
	assert.equal(result.checked, 1);
	assert.equal(result.alerted, 1);
	assert.equal(result.offline[0].deviceId, "mac601");
	assert.equal(result.offline[0].minutes, 45);
	// 告警真的发出去了（这里走邮件通道），内容里要能看出是哪台机器
	assert.equal(sent.length, 1);
	assert.match(String(sent[0].url), /resend/);
	assert.match(String(sent[0].body), /mac601/);
});

test("同一天同一台机器只告警一次，不刷屏", async () => {
	const { env } = makeEnv([{ deviceId: "mac601", orderId: "abcdef0123456789", lastSeenAt: NOW - 60 * MIN }]);
	const first = await watchOfflineDevices(env, { now: NOW });
	assert.equal(first.alerted, 1);
	const second = await watchOfflineDevices(env, { now: NOW + 5 * MIN });
	assert.equal(second.alerted, 0, "同一天不该再告警一次");
});

test("心跳还新鲜（15 分钟）不告警", async () => {
	const { env } = makeEnv([{ deviceId: "mac601", orderId: "abcdef0123456789", lastSeenAt: NOW - 15 * MIN }]);
	assert.equal((await watchOfflineDevices(env, { now: NOW })).alerted, 0);
});

test("空闲机器（没单、没待交付）掉线是正常的，不告警", async () => {
	const { env } = makeEnv([{ deviceId: "mac602", orderId: "", lastSeenAt: NOW - 10 * 60 * MIN }]);
	assert.equal((await watchOfflineDevices(env, { now: NOW })).alerted, 0);
});

test("没有心跳记录但有待交付任务：也算掉线", async () => {
	const { env } = makeEnv(
		[{ deviceId: "mac601", orderId: "", lastSeenAt: 0 }],
		{ deliveries: { mac601: { id: "d1", orderId: "abcdef0123456789", deviceId: "mac601", state: "pending" } } },
	);
	const result = await watchOfflineDevices(env, { now: NOW });
	assert.equal(result.alerted, 1);
	assert.equal(result.offline[0].pendingDelivery, true);
	assert.equal(result.offline[0].minutes, null, "从没心跳过要说清是「从没心跳」");
});

test("没有设备索引时安静返回，不报错", async () => {
	const kv = { async get() { return null; }, async put() {}, async delete() {}, async list() { return { keys: [], list_complete: true }; } };
	const result = await watchOfflineDevices({ STATS: kv }, { now: NOW });
	assert.equal(result.ok, true);
	assert.equal(result.checked, 0);
	assert.equal(DEFAULT_OFFLINE_MS, 30 * 60 * 1000);
});
