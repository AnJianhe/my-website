import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker from "../index.js";
import { escalateAlerts } from "./alert.js";

globalThis.crypto ||= webcrypto;

const ORDER_ID = "0123456789abcdef";

/** 内存 KV：升级逻辑要 list/get/put/delete，路由下的报警要 get/put。 */
function memKv(entries = []) {
	const data = new Map(entries);
	return {
		data,
		async get(key) {
			return data.has(key) ? data.get(key) : null;
		},
		async put(key, value) {
			data.set(key, value);
		},
		async delete(key) {
			data.delete(key);
		},
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return {
				keys: keys.slice(start, end).map((name) => ({ name })),
				list_complete: end === keys.length,
				cursor: String(end),
			};
		},
	};
}

async function sha256Hex(text) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function paidClaimRequest() {
	return new Request("https://example.test/rent/api/order/paid-claim", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ no: ORDER_ID }),
	});
}

function pendingOrder() {
	return JSON.stringify({ id: ORDER_ID, status: "pending", amount: 3999 });
}

/* ---------------- P1-A：入口必须把告警通道 env 透传下去 ---------------- */

test("入口透传告警 env：只配 BARK_URL，客户付款提醒也能推到 Bark（P1-A）", async (t) => {
	const kv = memKv([["ord:" + ORDER_ID, pendingOrder()]]);
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
		return new Response("{}", { status: 200 });
	});

	// 线上就是这样：告警没单独配管理口令，只挂了 Bark 的 URL。
	const res = await worker.fetch(paidClaimRequest(), { STATS: kv, BARK_URL: "https://bark.example.test/key/" }, { waitUntil() {} });
	assert.equal(res.status, 200);

	// 入口以前只挑 KV/RESEND_API_KEY 等几个字段传给 handleRentApi，
	// BARK_URL 根本没到 dispatchAlert，请求不会发出 —— 这个断言守住回归。
	const bark = calls.find((call) => call.url.startsWith("https://bark.example.test/key"));
	assert.ok(bark, "入口没把 BARK_URL 透传下去，Bark 推送不会发出");
	assert.match(bark.body.title, /客户已付款/);
	assert.equal(bark.body.group, "租机告警");
});

test("入口透传多个 P1 通道凭据：Bark / 飞书 / TG 同时发出（P1-A）", async (t) => {
	const kv = memKv([["ord:" + ORDER_ID, pendingOrder()]]);
	const urls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		urls.push(String(url));
		return new Response("{}", { status: 200 });
	});

	await worker.fetch(
		paidClaimRequest(),
		{
			STATS: kv,
			BARK_URL: "https://bark.example.test/key",
			FEISHU_WEBHOOK: "https://open.feishu.test/hook/abc",
			TG_BOT_TOKEN: "123456:test-token",
			TG_CHAT_ID: "-100123456",
		},
		{ waitUntil() {} },
	);

	assert.ok(urls.includes("https://bark.example.test/key"), "BARK_URL 没透传");
	assert.ok(urls.includes("https://open.feishu.test/hook/abc"), "FEISHU_WEBHOOK 没透传");
	assert.ok(urls.includes("https://api.telegram.org/bot123456:test-token/sendMessage"), "TG_BOT_TOKEN / TG_CHAT_ID 没透传");
});

test("入口透传阿里云/手机号凭据：设备风险 P0 能真的发短信和语音（P1-A）", async (t) => {
	const deviceId = "mac601p0test";
	const token = "a".repeat(64);
	const kv = memKv([["dev:" + deviceId, JSON.stringify({ orderId: ORDER_ID, tokenHash: await sha256Hex(token) })]]);
	const hosts = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		hosts.push(new URL(String(url)).host);
		// 阿里云成功响应不带 Code 字段；带 Code 会被 aliyunRpc 当成失败。
		return new Response(JSON.stringify({ RequestId: "req-1" }), { status: 200, headers: { "content-type": "application/json" } });
	});

	const res = await worker.fetch(
		new Request("https://example.test/rent/api/device/report", {
			method: "POST",
			headers: { authorization: "Bearer " + token, "content-type": "application/json" },
			body: JSON.stringify({ deviceId, metrics: { procs: ["xmrig"] } }),
		}),
		{
			STATS: kv,
			ALIYUN_ACCESS_KEY_ID: "test-id",
			ALIYUN_ACCESS_KEY_SECRET: "test-secret",
			ALIYUN_SMS_TEMPLATE_CODE: "SMS_001",
			ALIYUN_VOICE_TEMPLATE_CODE: "TTS_001",
			ALERT_PHONE: "13800000000",
		},
		{ waitUntil() {} },
	);

	assert.equal(res.status, 200);
	const data = await res.json();
	assert.equal(data.ok, true);
	assert.equal(data.risk.level, "P0");
	assert.equal(data.alert?.sms, true, "短信通道应在入口层拿到 ALIYUN_* / ALERT_PHONE 凭据");
	assert.equal(data.alert?.voice, true, "语音通道应在入口层拿到 ALIYUN_* / ALERT_PHONE 凭据");
	assert.ok(hosts.includes("dysmsapi.aliyuncs.com"), "没发短信请求");
	assert.ok(hosts.includes("dyvmsapi.aliyuncs.com"), "没发语音请求");
});

/* ---------------- P2-B：升级失败不能删升级记录 ---------------- */

const ESCALATION_KEY = "esc:1700000000000:test01";
const ESCALATION_RECORD = JSON.stringify({
	title: "[租机告警] mac601 未处理，已升级",
	lines: ["CPU 连续 3 次上报高于 90%（当前 97%）"],
	dueAt: Date.now() - 60 * 1000,
	createdAt: Date.now() - 31 * 60 * 1000,
});

const ALIYUN_ENV = {
	ALIYUN_ACCESS_KEY_ID: "test-id",
	ALIYUN_ACCESS_KEY_SECRET: "test-secret",
	ALIYUN_SMS_TEMPLATE_CODE: "SMS_001",
	ALIYUN_VOICE_TEMPLATE_CODE: "TTS_001",
	ALERT_PHONE: "13800000000",
};

function escalationKv() {
	return memKv([[ESCALATION_KEY, ESCALATION_RECORD]]);
}

const aliyunOk = () => new Response(JSON.stringify({ RequestId: "req-1" }), { status: 200, headers: { "content-type": "application/json" } });

test("升级：短信/语音都成功才删升级记录（P2-B）", async (t) => {
	const kv = escalationKv();
	t.mock.method(globalThis, "fetch", async () => aliyunOk());

	const result = await escalateAlerts(ALIYUN_ENV, kv);
	assert.equal(result.checked, 1);
	assert.equal(result.escalated, 1);
	assert.equal(kv.data.has(ESCALATION_KEY), false, "至少一个通道成功就该删记录，避免重复打电话");
});

test("升级：短信和语音全失败时保留升级记录，等下一个 cron 重试（P2-B 回归）", async (t) => {
	const kv = escalationKv();
	const urls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		urls.push(String(url));
		throw new Error("network down");
	});

	const result = await escalateAlerts(ALIYUN_ENV, kv);
	assert.equal(result.checked, 1);
	assert.equal(result.escalated, 0);
	assert.equal(urls.length, 2, "短信和语音应各尝试一次");
	// 以前这里无条件 kv.delete：一次网络抖动就把这条 P1→P0 升级永久丢掉，
	// 而它正是「没人确认告警」的最后一道兜底。
	assert.equal(kv.data.has(ESCALATION_KEY), true, "全失败必须保留记录，下个 15 分钟 cron 才能重试");
});

test("升级：一个通道失败、另一个成功也算送达（P2-B）", async (t) => {
	const kv = escalationKv();
	t.mock.method(globalThis, "fetch", async (url) => {
		if (new URL(String(url)).host === "dysmsapi.aliyuncs.com") throw new Error("sms down");
		return aliyunOk();
	});

	const result = await escalateAlerts(ALIYUN_ENV, kv);
	assert.equal(result.escalated, 1);
	assert.equal(kv.data.has(ESCALATION_KEY), false, "语音打通了就应删除记录，别让电话重复轰炸");
});

test("升级：没配短信/语音凭据时记录保留，不假装已经打通电话（P2-B）", async (t) => {
	const kv = escalationKv();
	let fetchCalls = 0;
	t.mock.method(globalThis, "fetch", async () => {
		fetchCalls++;
		throw new Error("没配凭据不该发请求");
	});

	const result = await escalateAlerts({}, kv);
	assert.equal(result.escalated, 0);
	assert.equal(fetchCalls, 0, "没配凭据就不该向阿里云发请求");
	assert.equal(kv.data.has(ESCALATION_KEY), true, "没送达就不能删，记录按 TTL 自然过期");
});
