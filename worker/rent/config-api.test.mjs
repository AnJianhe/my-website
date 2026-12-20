import test from "node:test";
import assert from "node:assert/strict";
import { handleRentConfig, __configTest } from "./config-api.js";
import websiteWorker from "../index.js";

const PASSWORD = "correct-horse-session-test";
const SESSION_SECRET = "x".repeat(48);

class MemoryKV {
	constructor() { this.data = new Map(); this.ttls = []; }
	async get(key) { return this.data.has(key) ? this.data.get(key) : null; }
	async put(key, value, options) { this.data.set(key, String(value)); if (options?.expirationTtl) this.ttls.push([key, options.expirationTtl]); }
	async delete(key) { this.data.delete(key); }
}

async function envFor(kv, extra = {}) {
	const hash = await __configTest.sha256Hex(PASSWORD);
	return { KV: kv, RENT_CONFIG_PASSWORD_HASH: hash, RENT_CONFIG_SESSION_SECRET: SESSION_SECRET, ...extra };
}

function post(path, body, headers = {}) {
	return new Request("https://x.test/rent/api" + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

async function login(env, deviceId = "test-device") {
	const res = await handleRentConfig(post("/config/session", { password: PASSWORD, deviceId }, { "cf-connecting-ip": "203.0.113.9" }), env, "/config/session");
	return { res, body: await res.json() };
}

test("配置入口默认关闭，缺少密码哈希或会话密钥都拒绝", async () => {
	const kv = new MemoryKV();
	assert.equal((await handleRentConfig(post("/config/session", { password: PASSWORD, deviceId: "test-device" }), { KV: kv }, "/config/session")).status, 503);
	const env = await envFor(kv);
	env.RENT_CONFIG_SESSION_SECRET = "short";
	assert.equal((await handleRentConfig(post("/config/session", { password: PASSWORD, deviceId: "test-device" }), env, "/config/session")).status, 503);
});

test("专用密码登录签发会话，不写密码，不返回其他 token", async () => {
	const kv = new MemoryKV();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "sensitive-token-hash", orderId: "order-secret", metrics: { at: Date.now(), cpu: 12 }, agentVersion: "5.1" }));
	const env = await envFor(kv);
	const { res, body } = await login(env);
	assert.equal(res.status, 200);
	assert.equal(body.ok, true);
	assert.equal(body.deviceId, "test-device");
	assert.equal(typeof body.token, "string");
	assert.ok(body.expiresAt > Date.now());
	assert.ok(!JSON.stringify(body).includes("sensitive-token-hash"));
	assert.ok(![...kv.data.values()].join("\n").includes(PASSWORD));
});

test("密码错误统一返回 401，同一 IP 连续五次后返回 429", async () => {
	const kv = new MemoryKV();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "x" }));
	const env = await envFor(kv);
	for (let i = 0; i < 5; i++) {
		const response = await handleRentConfig(post("/config/session", { password: "wrong-" + i, deviceId: "test-device" }, { "cf-connecting-ip": "198.51.100.2" }), env, "/config/session");
		assert.equal(response.status, 401);
		assert.equal((await response.json()).error, "配置密码不正确");
	}
	const blocked = await handleRentConfig(post("/config/session", { password: PASSWORD, deviceId: "test-device" }, { "cf-connecting-ip": "198.51.100.2" }), env, "/config/session");
	assert.equal(blocked.status, 429);
	assert.ok((await blocked.json()).retryAfter > 0);
});

test("读取配置概览要求绑定设备的有效 HMAC 会话，不泄露设备凭据和订单信息", async () => {
	const kv = new MemoryKV();
	const now = Date.now();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "sensitive-token-hash", orderId: "order-secret", metrics: { at: now, cpu: 12 }, agentVersion: "5.1", uuRotatePending: { orderId: "order-secret" } }));
	const env = await envFor(kv);
	const { body } = await login(env);
	const get = (token, id = "test-device") => handleRentConfig(new Request("https://x.test/rent/api/config/overview?deviceId=" + id, { headers: { authorization: "Bearer " + token } }), env, "/config/overview");
	let res = await get(body.token);
	assert.equal(res.status, 200);
	let data = await res.json();
	assert.equal(data.ok, true);
	assert.equal(data.device.agentVersion, "5.1");
	assert.equal(data.device.hasActiveOrder, true);
	assert.equal(data.device.rotatePending, true);
	const text = JSON.stringify(data);
	assert.ok(!text.includes("sensitive-token-hash"));
	assert.ok(!text.includes("order-secret"));
	assert.ok(!text.includes("cpu"));
	assert.equal(data.settings.reportIntervalSeconds, 300);
	assert.equal((await get(body.token + "tampered")).status, 401);
	kv.data.set("dev:other-device", JSON.stringify({ tokenHash: "other" }));
	assert.equal((await get(body.token, "other-device")).status, 401);
	assert.equal((await handleRentConfig(new Request("https://x.test/rent/api/config/overview?deviceId=test-device"), env, "/config/overview")).status, 401);
});

test("过期会话被拒绝", async () => {
	const kv = new MemoryKV();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "x" }));
	const env = await envFor(kv, { RENT_CONFIG_SESSION_TTL_SECONDS: "60" });
	const { body } = await login(env);
	const realNow = Date.now;
	try {
		Date.now = () => realNow() + 61000;
		const res = await handleRentConfig(new Request("https://x.test/rent/api/config/overview?deviceId=test-device", { headers: { authorization: "Bearer " + body.token } }), env, "/config/overview");
		assert.equal(res.status, 401);
	} finally { Date.now = realNow; }
});

test("配置更新只接受允许字段，版本冲突返回 409，不记录敏感凭据", async () => {
	const kv = new MemoryKV();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "secret" }));
	const env = await envFor(kv);
	const { body: session } = await login(env);
	const put = (settings, revision, extra = {}) => handleRentConfig(post("/config/settings", { deviceId: "test-device", settings, revision, ...extra }, { authorization: "Bearer " + session.token }), env, "/config/settings");
	let res = await put({ reportIntervalSeconds: 600, displayName: "首尔演示机" }, 0);
	assert.equal(res.status, 200);
	let data = await res.json();
	assert.equal(data.revision, 1);
	assert.equal(data.settings.reportIntervalSeconds, 600);
	assert.equal(data.settings.displayName, "首尔演示机");
	assert.equal((await put({ reportIntervalSeconds: 120 }, 0)).status, 409);
	res = await put({ reportIntervalSeconds: 30 }, 1);
	assert.equal(res.status, 400);
	res = await put({ reportIntervalSeconds: 300, tokenHash: "x" }, 1);
	assert.equal(res.status, 400);
	res = await put({ displayName: "x".repeat(65) }, 1);
	assert.equal(res.status, 400);
	const audits = [...kv.data.entries()].filter(([key]) => key.startsWith("cfg:audit:test-device:"));
	assert.equal(audits.length, 1);
	assert.ok(!audits[0][1].includes(PASSWORD));
	res = await handleRentConfig(new Request("https://x.test/rent/api/config/overview?deviceId=test-device", { headers: { authorization: "Bearer " + session.token } }), env, "/config/overview");
	data = await res.json();
	assert.equal(data.settings.reportIntervalSeconds, 600);
	assert.equal(data.revision, 1);
});

test("非 HTTPS、超大请求体和畸形 JSON 被拒绝", async () => {
	const kv = new MemoryKV();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "secret" }));
	const env = await envFor(kv);
	const httpRes = await handleRentConfig(new Request("http://x.test/rent/api/config/session", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ password: PASSWORD, deviceId: "test-device" }),
	}), env, "/config/session");
	assert.equal(httpRes.status, 400);
	const huge = await handleRentConfig(post("/config/session", { password: "x".repeat(9000), deviceId: "test-device" }), env, "/config/session");
	assert.equal(huge.status, 413);
	const malformed = await handleRentConfig(new Request("https://x.test/rent/api/config/session", { method: "POST", body: "{not-json" }), env, "/config/session");
	assert.equal(malformed.status, 400);
	const wrongMethod = await handleRentConfig(new Request("https://x.test/rent/api/config/session"), env, "/config/session");
	assert.equal(wrongMethod.status, 405);
});

test("设置更新必须携带 revision，缺失或非法值不会被当成 0", async () => {
	const kv = new MemoryKV();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "secret" }));
	const env = await envFor(kv);
	const { body: session } = await login(env);
	const send = (payload) => handleRentConfig(post("/config/settings", { deviceId: "test-device", ...payload }, { authorization: "Bearer " + session.token }), env, "/config/settings");
	assert.equal((await send({ settings: { reportIntervalSeconds: 600 } })).status, 400);
	assert.equal((await send({ settings: { reportIntervalSeconds: 600 }, revision: -1 })).status, 400);
	assert.equal((await send({ settings: { reportIntervalSeconds: 600 }, revision: "0" })).status, 400);
	const ok = await send({ settings: { reportIntervalSeconds: 600 }, revision: 0 });
	assert.equal(ok.status, 200);
});

test("失败限速桶只保存 IP 摘要，不在 KV key 里写原始 IP", async () => {
	const kv = new MemoryKV();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "secret" }));
	const env = await envFor(kv);
	const ip = "198.51.100.77";
	for (let i = 0; i < 3; i++) {
		const res = await handleRentConfig(post("/config/session", { password: "bad-" + i, deviceId: "test-device" }, { "cf-connecting-ip": ip }), env, "/config/session");
		assert.equal(res.status, 401);
	}
	const keys = [...kv.data.keys()];
	assert.ok(keys.some((key) => key.startsWith("cfg:fail:")));
	assert.ok(keys.every((key) => !key.includes(ip)));
	assert.ok(![...kv.data.values()].join("\n").includes(PASSWORD));
});

test("登录响应带 serverTime，设备不存在时正确密码也拿不到会话", async () => {
	const kv = new MemoryKV();
	const env = await envFor(kv);
	const missing = await login(env);
	assert.equal(missing.res.status, 403);
	kv.data.set("dev:test-device", JSON.stringify({ orderId: "not-a-registered-token-holder" }));
	assert.equal((await login(env)).res.status, 403);
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "secret" }));
	const { res, body } = await login(env);
	assert.equal(res.status, 200);
	assert.ok(Number.isInteger(body.serverTime));
	assert.ok(body.expiresAt - body.serverTime >= 60_000);
	assert.ok(body.expiresAt - body.serverTime <= 3_600_000);
});

test("Worker 入口 /rent/api/config/* 经外层白名单进入配置模块，不要求 ADMIN_TOKEN", async () => {
	const kv = new MemoryKV();
	kv.data.set("dev:test-device", JSON.stringify({ tokenHash: "secret" }));
	const env = await envFor(kv);
	const res = await websiteWorker.fetch(new Request("https://x.test/rent/api/config/session", {
		method: "POST",
		headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.44" },
		body: JSON.stringify({ password: PASSWORD, deviceId: "test-device" }),
	}), { ...env, STATS: kv, KV: kv }, { waitUntil() {}, passThroughOnException() {} });
	assert.equal(res.status, 200);
	const data = await res.json();
	assert.equal(data.ok, true);
	assert.equal(typeof data.token, "string");
});
