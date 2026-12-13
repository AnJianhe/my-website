import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

// P1-A：发信失败必须退还 OTP 额度。
// otp.js 里的 releaseSendLimit 一直存在、注释也写了「发信失败时调用方应调用」，但全仓零调用。
// Resend 抖动一次就白占「同邮箱 5 次/天」「全局 60 次/天」「同 IP 10 次/小时」，额度打满后
// 所有客户都不能查单、传截图、退租。

const ORDER = "beef1234cafe5678";
const EMAIL = "buyer@example.test";

function memoryKv(entries = []) {
	const data = new Map(entries);
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

function otpRequest(no, email) {
	return new Request("https://x.test/rent/api/order/otp", {
		method: "POST",
		headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.7" },
		body: JSON.stringify({ no, email }),
	});
}

// 额度键：otld:<邮箱哈希>:<UTC 天>、otlg:<UTC 天>、otlp:<IP>:<UTC 小时>
// 不按前缀写死具体日期，避免测试刚好跨天/跨小时时算错桶。
const quotaKeys = (data) =>
	[...data.keys()].filter((key) => key.startsWith("otld:") || key.startsWith("otlg:") || key.startsWith("otlp:"));

test("验证码发信失败：返回 503，并把邮箱/全局/IP 额度计数退回，间隔计数保留", async (t) => {
	t.mock.method(console, "log", () => {});
	const previous = globalThis.fetch;
	// 模拟 Resend 故障：notify.js 收到非 2xx 会返回 { sent: false }
	globalThis.fetch = async () => new Response("{}", { status: 500 });
	try {
		const kv = memoryKv([["ord:" + ORDER, JSON.stringify({ id: ORDER, email: EMAIL, name: "客户", amount: 899 })]]);
		const res = await handleRentApi(otpRequest(ORDER, EMAIL), { KV: kv, RESEND_API_KEY: "test" });
		assert.equal(res.status, 503);
		assert.equal((await res.json()).ok, false);

		const keys = quotaKeys(kv.data);
		assert.equal(keys.length, 3, "邮箱 / 全局 / IP 三个额度桶都应该被试写过：" + keys.join(","));
		for (const key of keys) assert.equal(Number(kv.data.get(key)), 0, key + " 应被退回到 0（发信失败不该白占额度）");
		assert.equal(kv.data.has("otp:" + ORDER), false, "失败后不能留下一个客户收不到的验证码");
		// 订单 60 秒间隔计数故意保留：退额度不等于允许连点
		assert.ok(Number(kv.data.get("otlr:" + ORDER)) > 0, "otlr: 间隔计数应保留");
	} finally {
		globalThis.fetch = previous;
	}
});

test("验证码发信成功：额度计数保留为 1，验证码可以正常验证", async (t) => {
	t.mock.method(console, "log", () => {});
	const previous = globalThis.fetch;
	let sent;
	globalThis.fetch = async (_url, init) => { sent = JSON.parse(init.body); return new Response("{}", { status: 200 }); };
	try {
		const kv = memoryKv([["ord:" + ORDER, JSON.stringify({ id: ORDER, email: EMAIL, name: "客户", amount: 899 })]]);
		const res = await handleRentApi(otpRequest(ORDER, EMAIL), { KV: kv, RESEND_API_KEY: "test" });
		assert.equal(res.status, 200);

		const keys = quotaKeys(kv.data);
		assert.equal(keys.length, 3);
		for (const key of keys) assert.equal(Number(kv.data.get(key)), 1, key + " 成功发信不该被退还");
		assert.ok(kv.data.has("otp:" + ORDER), "成功后要留下验证码记录");

		const code = /订单查询验证码：(\d{6})/.exec(sent.subject)[1];
		const verified = await handleRentApi(new Request("https://x.test/rent/api/order/otp-verify", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ no: ORDER, code }),
		}), { KV: kv, RESEND_API_KEY: "test" });
		assert.equal(verified.status, 200);
		assert.ok((await verified.json()).ticket, "验证成功应签发票据");
	} finally {
		globalThis.fetch = previous;
	}
});
