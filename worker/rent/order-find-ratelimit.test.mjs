import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

// P1-B：/order/find（用邮箱找回订单号）之前完全没有限流。
// 每次请求都要 list 最多 500 个 ord: 键 + 逐条 get，命中时还直接 fetch Resend 发信；
// Resend 日额度全站共享（OTP 60 封/天、总 100 封/天），被刷满后验证码和交付邮件全部发不出去。
// 修复后：同 IP 每小时 5 次、同邮箱每天 3 次，命中直接 429 且不 list、不发信。

function memoryKv(entries = []) {
	const data = new Map(entries);
	const state = { lists: 0 };
	return {
		data,
		state,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			state.lists++;
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

function makeEnv(entries) {
	const kv = memoryKv(entries);
	return { kv, env: { KV: kv, RESEND_API_KEY: "test" } };
}

const findRequest = (email, ip = "198.51.100.7") => new Request("https://x.test/rent/api/order/find", {
	method: "POST",
	headers: { "content-type": "application/json", "cf-connecting-ip": ip },
	body: JSON.stringify({ email }),
});

// 记录真实发出的邮件；返回数组便于断言「命中限流后不再发信」。
function captureMail(t) {
	const sent = [];
	const previous = globalThis.fetch;
	globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); };
	t.after(() => { globalThis.fetch = previous; });
	return sent;
}

test("同一邮箱每天最多 3 次：第 4 次返回 429、不发信、也不再扫订单", async (t) => {
	t.mock.method(console, "log", () => {});
	const sent = captureMail(t);
	const order = JSON.stringify({ id: "abcdefabcdefabcd", email: "buyer@example.test", status: "reserved", planName: "Claude Max · 1 个月" });
	const { kv, env } = makeEnv([["ord:abcdefabcdefabcd", order]]);
	for (let i = 0; i < 3; i++) {
		const res = await handleRentApi(findRequest("buyer@example.test"), env);
		assert.equal(res.status, 200, "第 " + (i + 1) + " 次应放行");
	}
	assert.equal(sent.length, 3);
	const listsBefore = kv.state.lists;

	const blocked = await handleRentApi(findRequest("buyer@example.test"), env);
	assert.equal(blocked.status, 429, "第 4 次应被限流");
	const body = await blocked.json();
	assert.equal(body.ok, false);
	assert.match(body.error, /操作过于频繁/);
	assert.equal(body.orderNo, undefined, "限流响应也不能回任何订单数据");
	assert.equal(sent.length, 3, "命中限流后绝不能再发信");
	assert.equal(kv.state.lists, listsBefore, "命中限流后不应再去 list 订单");
});

test("同一 IP 每小时最多 5 次：换邮箱也拦，别的 IP 不受牵连", async (t) => {
	t.mock.method(console, "log", () => {});
	const sent = captureMail(t);
	// 每个邮箱都给一单，这样每次放行的请求都会真的走到发信那一步
	const entries = [];
	for (let i = 0; i < 6; i++) {
		const id = i.toString(16).padStart(16, "0");
		entries.push(["ord:" + id, JSON.stringify({ id, email: "customer" + i + "@example.test", status: "reserved" })]);
	}
	const { env } = makeEnv(entries);
	for (let i = 0; i < 5; i++) {
		const res = await handleRentApi(findRequest("customer" + i + "@example.test"), env);
		assert.equal(res.status, 200, "同 IP 第 " + (i + 1) + " 次应放行");
	}
	const blocked = await handleRentApi(findRequest("customer5@example.test"), env);
	assert.equal(blocked.status, 429, "同 IP 第 6 次应被限流");
	assert.equal(sent.length, 5, "命中 IP 限流后不能再发信");

	// 限流按 IP 分桶：换一个 IP 仍然可以正常用
	const other = await handleRentApi(findRequest("customer5@example.test", "203.0.113.44"), env);
	assert.equal(other.status, 200);
	assert.equal(sent.length, 6);
});

test("额度键按 UTC 天/小时分桶，并带 expirationTtl，不会永久占额", async (t) => {
	t.mock.method(console, "log", () => {});
	captureMail(t);
	const kv = memoryKv([]);
	const puts = [];
	const basePut = kv.put.bind(kv);
	kv.put = async (key, value, options) => { puts.push({ key, value, options }); return basePut(key, value, options); };
	const res = await handleRentApi(findRequest("fresh@example.test"), { KV: kv, RESEND_API_KEY: "test" });
	assert.equal(res.status, 200);

	const emailPut = puts.find((entry) => entry.key.startsWith("fndd:"));
	const ipPut = puts.find((entry) => entry.key.startsWith("fndp:"));
	assert.ok(emailPut, "要写邮箱日计数");
	assert.ok(ipPut, "要写 IP 小时计数");
	assert.match(emailPut.key, /^fndd:[0-9a-f]{64}:\d{4}-\d{2}-\d{2}$/, "邮箱键按 UTC 天分桶");
	assert.equal(emailPut.options.expirationTtl, 86400);
	assert.match(ipPut.key, /^fndp:198\.51\.100\.7:\d{4}-\d{2}-\d{2}T\d{2}$/, "IP 键按 UTC 小时分桶");
	assert.equal(ipPut.options.expirationTtl, 3600);
});
