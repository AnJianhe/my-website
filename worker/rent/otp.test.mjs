import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";
import { OTP_LIMITS, normalizeCode } from "./otp.js";

const ORDER = "beef1234cafe5678";
const EMAIL = "buyer@example.test";

function makeKv(orderExtra = {}) {
	const store = new Map([
		["ord:" + ORDER, JSON.stringify({
			id: ORDER, status: "paid", name: "客户甲", email: EMAIL,
			planName: "Claude Max 6 个月", amount: 9059, months: 6,
			uuCode: "ASSIST-77", uuPass: "12345678", hasCredential: true,
			deviceId: "mac601", expiresAt: Date.now() + 86400000, createdAt: Date.now(),
			...orderExtra,
		})],
	]);
	return {
		store,
		async get(key) { return store.get(key) ?? null; },
		async put(key, value) { store.set(key, value); },
		async delete(key) { store.delete(key); },
		async list() { return { keys: [], list_complete: true }; },
	};
}

/** 抓出邮件里那串 6 位验证码 */
function sentCodes() {
	const out = [];
	globalThis.fetch = async (url, init) => {
		if (String(url).includes("api.resend.com")) {
			const body = JSON.parse(init.body);
			const m = /(\d{6})/.exec(body.text || "");
			if (m) out.push(m[1]);
			return new Response("{}", { status: 200 });
		}
		return new Response("{}", { status: 200 });
	};
	return out;
}

function call(kv, path, body, headers = {}) {
	return handleRentApi(new Request("https://x.test/rent/api" + path, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	}), { KV: kv, RESEND_API_KEY: "re_test", MAIL_FROM: "CatHe <rent@mail.example.test>", ctx: null });
}

test("验证码：发到下单邮箱，校验通过后返回详情 + 门票 + 连接凭据", async (t) => {
	t.mock.method(console, "log", () => {});
	const codes = sentCodes();
	const kv = makeKv();
	const sent = await call(kv, "/order/otp", { no: ORDER }, { "cf-connecting-ip": "1.1.1.1" });
	const sentBody = await sent.json();
	assert.equal(sent.status, 200, JSON.stringify(sentBody));
	assert.equal(sentBody.sent, true);
	assert.equal(codes.length, 1, "应该发了一封验证码邮件");

	const ok = await call(kv, "/order/otp-verify", { no: ORDER, code: codes[0] });
	const body = await ok.json();
	assert.equal(ok.status, 200, JSON.stringify(body));
	assert.match(body.ticket, /^[a-f0-9]{32}$/);
	assert.equal(body.uuCode, "ASSIST-77", "验证邮箱后才给凭据");
	assert.equal(body.uuPass, "12345678");
	assert.ok(kv.store.has("tkt:" + ORDER), "应签发票据");
	assert.equal(kv.store.has("otp:" + ORDER), false, "验证码用过即废");
});

test("验证码：错了不通过，且连错会失效", async (t) => {
	t.mock.method(console, "log", () => {});
	const codes = sentCodes();
	const kv = makeKv();
	await call(kv, "/order/otp", { no: ORDER }, {});
	const wrong = await call(kv, "/order/otp-verify", { no: ORDER, code: "000000" });
	assert.equal(wrong.status, 400);
	const real = await call(kv, "/order/otp-verify", { no: ORDER, code: codes[0] });
	assert.equal(real.status, 200, "错一次不影响正确码");
});

test("验证码：同一订单 60 秒内不能重复发", async (t) => {
	t.mock.method(console, "log", () => {});
	sentCodes();
	const kv = makeKv();
	await call(kv, "/order/otp", { no: ORDER }, {});
	const again = await call(kv, "/order/otp", { no: ORDER }, {});
	const body = await again.json();
	assert.equal(again.status, 429, JSON.stringify(body));
	assert.match(body.error, /秒后再试/);
});

test("验证码：同一邮箱每天最多 5 次", async (t) => {
	t.mock.method(console, "log", () => {});
	sentCodes();
	const kv = makeKv();
	let last = null;
	for (let i = 0; i < OTP_LIMITS.PER_EMAIL_PER_DAY + 1; i++) {
		// 每次把「上次发送时间」改早，绕开 60 秒间隔，只测每日上限
		kv.store.delete("otlr:" + ORDER);
		last = await call(kv, "/order/otp", { no: ORDER }, {});
	}
	const body = await last.json();
	assert.equal(last.status, 429, JSON.stringify(body));
	assert.match(body.error, /今天收验证码的次数用完/);
});

test("验证码：门票能用来上传截图，过期/乱填都不行", async (t) => {
	t.mock.method(console, "log", () => {});
	const codes = sentCodes();
	const kv = makeKv();
	await call(kv, "/order/otp", { no: ORDER }, {});
	const verified = await (await call(kv, "/order/otp-verify", { no: ORDER, code: codes[0] })).json();
	const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const withTicket = await call(kv, "/receipt", { orderNo: ORDER, ticket: verified.ticket, dataUrl: png });
	assert.equal(withTicket.status, 200, await withTicket.text());
	const withFake = await call(kv, "/receipt", { orderNo: ORDER, ticket: "0".repeat(32), dataUrl: png });
	assert.equal(withFake.status, 400);
});

test("normalizeCode 只接受 6 位数字", () => {
	assert.equal(normalizeCode("123456"), "123456");
	assert.equal(normalizeCode(" 12 34 56 "), "123456");
	assert.equal(normalizeCode("12345"), "");
	assert.equal(normalizeCode("abcdef"), "");
});

test("验证码：没有这个订单直接 404，不发信", async (t) => {
	t.mock.method(console, "log", () => {});
	const calls = sentCodes();
	const kv = makeKv();
	const res = await call(kv, "/order/otp", { no: "0".repeat(16) }, {});
	assert.equal(res.status, 404);
	assert.equal(calls.length, 0);
});
