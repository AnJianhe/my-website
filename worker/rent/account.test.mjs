import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";

const legacyId = "a".repeat(16);
const email = "tenant@example.test";
const password = "a-long-test-password";
const endpoint = "https://mycathe.com/rent/api";
function fixture() {
	const sql = new DatabaseSync(":memory:");
	for (const name of ["schema.sql", "account-schema.sql"]) sql.exec(readFileSync(new URL(name, import.meta.url), "utf8"));
	const db = {
		prepare(query) {
			return { bind: (...args) => ({
				first: async () => sql.prepare(query).get(...args) ?? null,
				all: async () => ({ results: sql.prepare(query).all(...args) }),
				exec() {
					const st = sql.prepare(query);
					if (query.endsWith("RETURNING hits")) return { results: st.all(...args) };
					return { meta: { changes: Number(st.run(...args).changes) } };
				},
				async run() { return this.exec(); },
			}) };
		},
		async batch(stmts) {
			sql.exec("BEGIN");
			try { const result = stmts.map((st) => st.exec()); sql.exec("COMMIT"); return result; }
			catch (err) { sql.exec("ROLLBACK"); throw err; }
		},
	};
	const data = new Map();
	const kv = { async get(k) { return data.get(k) ?? null; }, async put(k, v) { data.set(k, v); }, async list() { return { keys: [], list_complete: true }; } };
	const env = { RENT_DB: db, RENT_ACCOUNTS_V1: "1", KV: kv, RESEND_API_KEY: "mock" };
	const request = (path, body, token) => handleRentApi(new Request(endpoint + path, {
		method: body ? "POST" : "GET",
		headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.1", ...(token ? { authorization: "Bearer " + token } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	}), env);
	return { sql, data, request };
}

const checkout = { name: "Test Tenant", contact: "tenant", email, password, startDate: "2026-12-28", platform: "none", tier: "", months: 1 };
const login = async (f, e = email, p = password) => (await (await f.request("/account/login", { email: e, password: p })).json()).token;

test("下单绑定账号、大小写邮箱归一、错密码与越权不能查单或传凭证", async () => {
	const f = fixture();
	assert.equal((await f.request("/order", { ...checkout, password: "123456" })).status, 400);
	assert.equal(f.sql.prepare("SELECT COUNT(*) AS total FROM rent_accounts").get().total, 0);
	const checkoutResponse = await f.request("/order", { ...checkout, email: "TENANT@EXAMPLE.TEST" });
	assert.equal(checkoutResponse.status, 200);
	const { orderNo } = await checkoutResponse.json();
	assert.equal((await f.request("/order", { ...checkout, password: "someone-elses-password" })).status, 401);
	const order = JSON.parse(f.data.get("ord:" + orderNo));
	assert.equal(order.email, email);
	assert.equal("password" in order, false);
	assert.equal((await f.request("/order?no=" + orderNo)).status, 401);
	assert.equal((await f.request("/order/otp", { no: orderNo, email })).status, 410);
	const session = await login(f);
	assert.ok(session);
	assert.notEqual(f.sql.prepare("SELECT token_hash FROM rent_account_sessions").get().token_hash, session);
	assert.equal((await (await f.request("/account/orders", null, session)).json()).orders[0].orderNo, orderNo);
	assert.equal((await f.request("/account/order", { no: orderNo }, session)).status, 200);
	assert.equal((await f.request("/account/connect", { no: orderNo }, session)).status, 409);
	const stranger = "other@example.test";
	assert.equal((await f.request("/order", { ...checkout, email: stranger })).status, 200);
	const strangerToken = await login(f, stranger);
	assert.equal((await f.request("/account/order", { no: orderNo }, strangerToken)).status, 404);
	assert.equal((await f.request("/account/connect", { no: orderNo }, strangerToken)).status, 404);
	const receipt = { orderNo, stage: "full", dataUrl: "data:image/png;base64,YQ==" };
	assert.equal((await f.request("/receipt", { ...receipt, ticket: strangerToken })).status, 401);
	assert.equal((await f.request("/receipt", { ...receipt, ticket: session })).status, 200);
	assert.equal((await f.request("/account/logout", {}, session)).status, 200);
	assert.equal((await f.request("/account/orders", null, session)).status, 401);
});

test("旧单仅在邮箱重置后可见，令牌一次性使用，连接前检查设备归属和有效期", async (t) => {
	const f = fixture();
	const now = Date.now();
	f.sql.prepare("INSERT INTO orders (id, status, email, created_at) VALUES (?, 'paid', ?, ?)").run(legacyId, email.toUpperCase(), now - 2000);
	const order = { id: legacyId, email, status: "paid", deviceId: "device-demo", deliveredAt: now - 1000, expiresAt: now + 100_000, rustdeskId: "123456789", rustdeskPassword: "FakeDesk123" };
	f.data.set("ord:" + legacyId, JSON.stringify(order));
	f.sql.prepare("INSERT INTO devices (id, order_id, updated_at) VALUES (?, ?, ?)").run(order.deviceId, legacyId, now);
	const first = await f.request("/account/login", { email, password: "123456" });
	assert.equal(first.status, 403);
	assert.equal((await first.json()).token, undefined);
	assert.equal((await f.request("/order", checkout)).status, 200);
	const prior = await login(f);
	assert.equal((await f.request("/account/order", { no: legacyId }, prior)).status, 404);
	let resetToken;
	t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(url, "https://api.resend.com/emails");
		const mail = JSON.parse(init.body);
		assert.deepEqual(mail.to, [email]);
		resetToken = /#reset=([a-f0-9]{64})/.exec(mail.text)?.[1];
		return Response.json({ id: "mock" });
	});
	assert.equal((await f.request("/account/reset/request", { email })).status, 200);
	assert.ok(resetToken);
	const newPassword = "new-long-test-password";
	assert.equal((await f.request("/account/reset/confirm", { token: resetToken, password: newPassword })).status, 200);
	assert.equal((await f.request("/account/reset/confirm", { token: resetToken, password: newPassword })).status, 400);
	assert.equal((await f.request("/account/orders", null, prior)).status, 401);
	const session = await login(f, email, newPassword);
	const orders = (await (await f.request("/account/orders", null, session)).json()).orders;
	assert.ok(orders.some((o) => o.orderNo === legacyId && o.state === "ready"));
	assert.ok(orders.every((o) => !Object.hasOwn(o, "remote")));
	const connected = await f.request("/account/connect", { no: legacyId }, session);
	assert.equal(connected.status, 200);
	assert.deepEqual((await connected.json()).remote, { provider: "rustdesk", id: order.rustdeskId, password: order.rustdeskPassword });
	f.sql.prepare("UPDATE devices SET order_id = '' WHERE id = ?").run(order.deviceId);
	assert.equal((await f.request("/account/connect", { no: legacyId }, session)).status, 409);
	f.sql.prepare("UPDATE devices SET order_id = ? WHERE id = ?").run(legacyId, order.deviceId);
	f.data.set("ord:" + legacyId, JSON.stringify({ ...order, expiresAt: now - 1 }));
	assert.equal((await f.request("/account/connect", { no: legacyId }, session)).status, 409);
});
