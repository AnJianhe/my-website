import test from "node:test";
import assert from "node:assert/strict";
import { handleRentAdmin } from "./admin.js";

const id = "a".repeat(16);
function setup(role = "admin") {
	const data = new Map([
		["s:test", JSON.stringify({ user: "test", exp: Date.now() + 60000 })],
		["u:test", JSON.stringify({ name: "test", role })],
		["ord:" + id, JSON.stringify({ id, email: "old@example.test", status: "paid", deviceId: "device1", deviceTokenHash: "secret", deliveryState: "done", nested: { keep: true } })],
		["dev:device1", JSON.stringify({ orderId: id, tokenHash: "token" })],
	]);
	const writes = [];
	return { data, writes, env: { STATS: { async get(key) { return data.get(key) ?? null; }, async put(key, value) { writes.push(key); data.set(key, value); } }, RESEND_API_KEY: "test" } };
}
function post(env, body, headers = {}) {
	return handleRentAdmin(new Request("https://example.test/api/admin/rent/order-email", {
		method: "POST", headers: { cookie: "sid=test", origin: "https://example.test", "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body),
	}), env);
}
test("管理员与租赁管理员可仅更新邮箱，不发送邮件或更改其他字段", async (t) => {
	let calls = 0;
	t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("unexpected mail"); });
	for (const role of ["admin", "rent_admin"]) {
		const { data, writes, env } = setup(role);
		const before = new Map(data);
		const res = await post(env, { id, email: " new@example.test " });
		assert.equal(res.status, 200, await res.text());
		assert.deepEqual(JSON.parse(data.get("ord:" + id)), { ...JSON.parse(before.get("ord:" + id)), email: "new@example.test" });
		assert.deepEqual(writes, ["ord:" + id]);
		assert.equal(data.get("dev:device1"), before.get("dev:device1"));
	}
	assert.equal(calls, 0);
});
test("拒绝未授权、跨站和非 JSON 请求", async () => {
	const { env, writes } = setup("user");
	assert.equal((await post(env, { id, email: "x@example.test" })).status, 403);
	const admin = setup();
	assert.equal((await post(admin.env, { id, email: "x@example.test" }, { cookie: "" })).status, 401);
	assert.equal((await post(admin.env, { id, email: "x@example.test" }, { origin: "https://evil.test" })).status, 403);
	assert.equal((await post(admin.env, { id, email: "x@example.test" }, { origin: "" })).status, 403);
	assert.equal((await post(admin.env, { id, email: "x@example.test" }, { "content-type": "text/plain" })).status, 400);
	assert.equal((await post(admin.env, "{")).status, 400);
	assert.deepEqual(writes, []); assert.deepEqual(admin.writes, []);
});
test("拒绝无效请求、其他字段及不存在的订单", async () => {
	const { env, writes } = setup();
	for (const email of ["", "bad", "a@b", "a@@example.test", "a b@example.test", "a..b@example.test", "a@-example.test", "a@example-.test", "a".repeat(121) + "@example.test", null, 123]) {
		assert.equal((await post(env, { id, email })).status, 400, String(email));
	}
	assert.equal((await post(env, { id, email: "x@example.test", status: "paid" })).status, 400);
	assert.equal((await post(env, { id: "bad", email: "x@example.test" })).status, 400);
	assert.equal((await post(env, { id: "b".repeat(16), email: "x@example.test" })).status, 404);
	assert.deepEqual(writes, []);
});

test("存储故障不能报告成功", async () => {
	const { env } = setup();
	env.STATS.put = async () => { throw new Error("offline"); };
	const response = await post(env, { id, email: "new@example.test" });
	assert.equal(response.status, 503);
	assert.equal((await response.json()).ok, false);
});
