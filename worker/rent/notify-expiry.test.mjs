import { test } from "node:test";
import assert from "node:assert/strict";
import { notifyExpiringOrders } from "./notify.js";

const DAY = 86400000;
function setup(days) {
	const order = { id: "abc", status: "paid", name: "客户", planName: "套餐", email: "test@example.com", expiresAt: Date.now() + days * DAY };
	const values = new Map([["ord:abc", JSON.stringify(order)]]);
	const kv = {
		async get(key) { return values.get(key); },
		async put(key, value) { values.set(key, value); },
		async list() { return { keys: [{ name: "ord:abc" }], list_complete: true }; },
	};
	return { values, env: { KV: kv, RESEND_API_KEY: "mock" } };
}

test("各档文案一致且双方分别标记，重复执行不重复发送", async () => {
	const original = globalThis.fetch;
	try {
		for (const days of [7, 3, 1]) {
			const { env, values } = setup(days - 0.01);
			const admin = [], customer = [];
			env.EMAIL = { async send(mail) { admin.push(mail); } };
			globalThis.fetch = async (_url, options) => { customer.push(JSON.parse(options.body)); return new Response("{}", { status: 200 }); };
			await notifyExpiringOrders(env);
			await notifyExpiringOrders(env);
			assert.equal(admin.length, 1);
			assert.equal(customer.length, 1);
			for (const mail of [admin[0], customer[0]]) {
				assert.match(mail.subject, new RegExp(`${days} 天内到期`));
				assert.match(mail.text, new RegExp(`${days} 天内到期`));
			}
			assert.equal(values.get(`nt:exp${days}:abc`), "1");
			assert.equal(values.get(`nt:exp${days}:abc:customer`), "1");
		}
	} finally { globalThis.fetch = original; }
});

test("管理员失败或缺少 EMAIL 时客户仍发送，管理员可独立重试", async () => {
	const original = globalThis.fetch;
	try {
		for (const missing of [true, false]) {
			const { env, values } = setup(2);
			let customer = 0, admin = 0;
			globalThis.fetch = async () => { customer++; return new Response("{}", { status: 200 }); };
			if (!missing) env.EMAIL = { async send() { throw new Error("mock failure"); } };
			await notifyExpiringOrders(env);
			assert.equal(customer, 1);
			assert.equal(values.has("nt:exp3:abc"), false);
			assert.equal(values.get("nt:exp3:abc:customer"), "1");
			env.EMAIL = { async send() { admin++; } };
			await notifyExpiringOrders(env);
			assert.equal(admin, 1);
			assert.equal(customer, 1);
		}
	} finally { globalThis.fetch = original; }
});

test("客户失败后独立重试，旧管理员标记继续生效", async () => {
	const original = globalThis.fetch;
	try {
		const { env, values } = setup(2);
		let admin = 0, customer = 0;
		env.EMAIL = { async send() { admin++; } };
		globalThis.fetch = async () => { customer++; return new Response("error", { status: 500 }); };
		await notifyExpiringOrders(env);
		assert.equal(values.get("nt:exp3:abc"), "1");
		assert.equal(values.has("nt:exp3:abc:customer"), false);
		globalThis.fetch = async () => { customer++; return new Response("{}", { status: 200 }); };
		await notifyExpiringOrders(env);
		assert.equal(admin, 1);
		assert.equal(customer, 2);
		assert.equal(values.get("nt:exp3:abc:customer"), "1");
	} finally { globalThis.fetch = original; }
});
