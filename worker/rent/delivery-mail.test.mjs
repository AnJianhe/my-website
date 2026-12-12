import assert from "node:assert/strict";
import test from "node:test";
import { handleRentAdmin } from "./admin.js";

function memKv() {
	const data = new Map();
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix));
			return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit };
		},
	};
}

// 管理员会话按现有 auth.js 的约定写入 KV：s:<sid> 保存会话，u:<user> 保存角色
function adminEnv() {
	const kv = memKv();
	kv.data.set("s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 }));
	kv.data.set("u:admin", JSON.stringify({ name: "admin", role: "admin" }));
	// 后台接口读 env.STATS（和线上绑定一致）
	return { STATS: kv, KV: kv, RESEND_API_KEY: "re_test_key", MAIL_FROM: "CatHe 租赁 <rent@mail.example.test>" };
}

function post(env, path, body) {
	return handleRentAdmin(new Request("https://example.com/api/admin/rent/" + path, {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify(body),
	}), env);
}

test("重发交付邮件：未交付的订单被拒，且不调用发信", async (t) => {
	t.mock.method(console, "log", () => {});
	let calls = 0;
	t.mock.method(globalThis, "fetch", async () => { calls++; return new Response("{}", { status: 200 }); });
	const env = adminEnv();
	const id = "a".repeat(16);
	env.KV.data.set("ord:" + id, JSON.stringify({ id, status: "paid", email: "buyer@example.test" }));
	const res = await post(env, "delivery-mail", { orderId: id });
	assert.equal(res.status, 409, await res.text());
	assert.equal(calls, 0);
});

test("重发交付邮件：已交付则重发同一份凭据，不改动订单里的凭据", async (t) => {
	t.mock.method(console, "log", () => {});
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		sent.push(JSON.parse(init.body));
		return new Response("{}", { status: 200 });
	});
	const env = adminEnv();
	const id = "b".repeat(16);
	env.KV.data.set("ord:" + id, JSON.stringify({
		id, status: "paid", email: "buyer@example.test", name: "客户",
		deliveryState: "done", uuCode: "ASSIST-1", uuPass: "12345678", uuAssistId: "ASSIST-1",
		planName: "Claude Pro 1 个月", expiresAt: Date.now() + 86400000,
	}));
	const res = await post(env, "delivery-mail", { orderId: id });
	assert.equal(res.status, 200, await res.text());
	assert.equal(sent.length, 1);
	assert.equal(sent[0].to[0], "buyer@example.test");
	assert.match(sent[0].text, /ASSIST-1/);
	assert.match(sent[0].text, /12345678/);
	const stored = JSON.parse(env.KV.data.get("ord:" + id));
	assert.equal(stored.uuPass, "12345678", "重发不应改动凭据");
	assert.ok(stored.deliveredMailedAt > 0);
});

test("重发交付邮件：发信失败返回 502，且不记录已发送时间", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("nope", { status: 500 }));
	const env = adminEnv();
	const id = "c".repeat(16);
	env.KV.data.set("ord:" + id, JSON.stringify({
		id, status: "paid", email: "buyer@example.test", deliveryState: "done", uuCode: "A", uuPass: "12345678", uuAssistId: "A",
	}));
	const res = await post(env, "delivery-mail", { orderId: id });
	assert.equal(res.status, 502);
	assert.equal(JSON.parse(env.KV.data.get("ord:" + id)).deliveredMailedAt, undefined);
});
