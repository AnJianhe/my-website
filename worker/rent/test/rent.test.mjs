/** 租赁接口测试：内存 KV，不访问生产服务。运行：node --test worker/rent/test/rent.test.mjs */
import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "../index.js";

const ADMIN = "test-admin";
const DEVICE = "DEV-ABC123";
const REQUEST_ID = "renewal-request-0001";

function makeEnv() {
	// 这些租约测试使用已人工验收的设备；未验收设备的拒绝另有专项覆盖。
	const store = new Map([[`rent:inventory:${DEVICE}`, JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" })]]);
	const kv = {
		async get(key) { return store.get(key) ?? null; },
		async put(key, value) { store.set(key, value); },
		async delete(key) { store.delete(key); },
		async list({ prefix = "", cursor, limit = 1000 } = {}) {
			const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? keys.indexOf(cursor) + 1 : 0;
			const page = keys.slice(start, start + limit);
			return { keys: page.map((name) => ({ name })), list_complete: start + limit >= keys.length, cursor: page.at(-1) };
		},
	};
	return { env: { KV: kv, ADMIN_TOKEN: ADMIN }, store };
}
function req(env, path, init) {
	return handleRentApi(new Request("https://x.test/rent/api" + path, init), env);
}
function post(env, path, body, headers = {}) {
	return req(env, path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}
function admin(env, path, body) {
	return post(env, path, body, { authorization: `Bearer ${ADMIN}` });
}
const PLAN_MONTHS = { month: 1, quarter: 3, half: 6, year: 12, three: 36 };
async function order(env, overrides = {}) {
	// 现行接口按 platform/tier/months 定价，邮箱必填（交付凭据发邮箱）
	const { plan = "year", ...rest } = overrides;
	const body = { name: "客户甲", contact: "13800138000", email: "customer@example.test", platform: "claude", tier: "pro", months: PLAN_MONTHS[plan] ?? plan, startDate: "2026-12-10", ...rest };
	const res = await post(env, "/order", body);
	return { res, data: await res.json() };
}
async function paidOrder(env, overrides = {}) {
	const { res, data } = await order(env, overrides);
	assert.equal(res.status, 200);
	assert.equal((await admin(env, "/paid", { id: data.orderNo })).status, 200);
	return data.orderNo;
}
async function bind(env, id, deviceId = DEVICE, deliveredAt = new Date(Date.now() - 86400000).toISOString()) {
	const res = await admin(env, "/bind", { id, deviceId, deliveredAt });
	return { res, data: await res.json() };
}
function lease(env, device = DEVICE, token) {
	return req(env, `/lease?device=${encodeURIComponent(device)}`, token === undefined ? undefined : { headers: { authorization: `Bearer ${token}` } });
}

test("五档租期可下单，非法输入及不可能日期被拒", async () => {
	const { env } = makeEnv();
	// 现行定价表按 platform/tier/months 组合，标准档位是 1/3/6/12/36 个月
	for (const months of [1, 3, 6, 12, 36]) assert.equal((await order(env, { months })).res.status, 200, String(months));
	for (const overrides of [{ name: "a" }, { contact: "" }, { platform: "forever" }, { tier: "constructor" }, { months: 2 }, { months: 0 }, { email: "" }, { startDate: "2026/12/10" }, { startDate: "2026-02-29" }, { startDate: "2026-04-31" }]) {
		assert.equal((await order(env, overrides)).res.status, 400, JSON.stringify(overrides));
	}
	assert.equal((await order(env, { startDate: "2024-02-29" })).res.status, 200);
});

test("管理员鉴权：默认关闭、Bearer 优先、兼容旧查询参数", async () => {
	const { env } = makeEnv();
	assert.equal((await req({ ...env, ADMIN_TOKEN: "" }, "/orders")).status, 404);
	assert.equal((await req(env, "/orders")).status, 403);
	assert.equal((await req(env, "/orders?token=wrong")).status, 403);
	assert.equal((await req(env, `/orders?token=${ADMIN}`)).status, 200);
	assert.equal((await req(env, "/orders", { headers: { authorization: `Bearer ${ADMIN}` } })).status, 200);
	for (const authorization of ["Bearer wrong", "Basic abc", "Bearer"]) {
		assert.equal((await req(env, `/orders?token=${ADMIN}`, { headers: { authorization } })).status, 403);
	}
	for (const path of ["/paid", "/bind", "/extend"]) assert.equal((await post(env, path, {})).status, 403);
});

test("必须先付款、指定真实非未来交付时间", async () => {
	const { env, store } = makeEnv();
	const { data } = await order(env);
	const id = data.orderNo;
	assert.equal((await bind(env, id, DEVICE, "2024-01-31T12:00:00+09:00")).res.status, 409);
	await admin(env, "/paid", { id });
	for (const deliveredAt of [undefined, "2024-01-31", "2024-01-31T12:00:00", "2024-02-30T12:00:00Z", "2024-01-31T25:00:00Z", "2024-01-31T12:00:00+14:01", "9999-01-01T00:00:00Z"]) {
		const res = await admin(env, "/bind", { id, deviceId: DEVICE, deliveredAt });
		assert.equal(res.status, 400, String(deliveredAt));
	}
	assert.equal(JSON.parse(store.get(`ord:${id}`)).deviceId, "");
});

test("交付时间而非期望开始日期计算到期：首尔月底和闰年", async () => {
	for (const [delivered, expected] of [
		["2024-01-31T12:34:56+09:00", "2024-02-29T03:34:56.000Z"],
		["2025-01-31T12:34:56+09:00", "2025-02-28T03:34:56.000Z"],
		["2024-03-31T23:45:00Z", "2024-04-30T23:45:00.000Z"],
	]) {
		const { env } = makeEnv();
		const id = await paidOrder(env, { plan: "month", startDate: "2030-12-10" });
		const result = await bind(env, id, DEVICE, delivered);
		assert.equal(result.res.status, 200);
		assert.equal(result.data.order.deliveredAt, Date.parse(delivered));
		assert.equal(new Date(result.data.order.expiresAt).toISOString(), expected);
	}
});

test("设备凭证只在绑定时发放，lease 鉴权且不泄露隐私", async () => {
	const { env, store } = makeEnv();
	const id = await paidOrder(env);
	const { res, data } = await bind(env, id);
	assert.equal(res.status, 200);
	assert.match(data.deviceToken, /^[0-9a-f]{64}$/);
	assert.ok(!("deviceTokenHash" in data.order));
	const stored = JSON.parse(store.get(`ord:${id}`));
	assert.notEqual(stored.deviceTokenHash, data.deviceToken);
	assert.ok(![...store.values()].some((value) => value.includes(data.deviceToken)));
	for (const token of [undefined, "0".repeat(64), "bad"]) assert.equal((await lease(env, DEVICE, token)).status, 401);
	assert.equal((await lease(env, "UNKNOWN", data.deviceToken)).status, 401);
	assert.equal((await req(env, `/lease?device=${DEVICE}&token=${data.deviceToken}`)).status, 401);
	const response = await lease(env, DEVICE, data.deviceToken);
	assert.equal(response.headers.get("cache-control"), "no-store");
	const info = await response.json();
	assert.equal(info.known, true);
	assert.equal(info.active, true);
	assert.equal(info.reason, "active");
	for (const key of ["owner", "name", "contact", "orderNo", "deviceToken", "deviceTokenHash"]) assert.ok(!(key in info), key);
	assert.match(info.notice, /禁止用于自动锁定/);
	const orders = await (await req(env, "/orders", { headers: { authorization: `Bearer ${ADMIN}` } })).json();
	assert.ok(!("deviceTokenHash" in orders.orders[0]));
	assert.ok(!JSON.stringify(orders).includes(data.deviceToken));
});

test("重复绑定和设备冲突被拒，原凭证仍有效", async () => {
	const { env } = makeEnv();
	const first = await paidOrder(env), second = await paidOrder(env);
	const { data } = await bind(env, first);
	assert.equal((await bind(env, first, "DEV-OTHER")).res.status, 409);
	assert.equal((await bind(env, second)).res.status, 409);
	assert.equal((await lease(env, DEVICE, data.deviceToken)).status, 200);
	assert.equal((await lease(env, "DEV-OTHER", data.deviceToken)).status, 401);
});

test("续期按到期日计算，重复 requestId 幂等，不同参数冲突", async () => {
	const { env, store } = makeEnv();
	const id = await paidOrder(env, { plan: "month" });
	const { data } = await bind(env, id);
	const before = JSON.parse(store.get(`ord:${id}`)).expiresAt;
	for (const payload of [{ months: 0, requestId: REQUEST_ID }, { months: 1.5, requestId: REQUEST_ID }, { months: 37, requestId: REQUEST_ID }, { months: 1 }, { months: 1, requestId: "short" }]) assert.equal((await admin(env, "/extend", { id, ...payload })).status, 400);
	const first = await (await admin(env, "/extend", { id, months: 2, requestId: REQUEST_ID })).json();
	assert.equal(first.duplicate, false);
	assert.ok(first.order.expiresAt > before);
	const snapshot = store.get(`ord:${id}`);
	const again = await (await admin(env, "/extend", { id, months: 2, requestId: REQUEST_ID })).json();
	assert.equal(again.duplicate, true);
	assert.equal(store.get(`ord:${id}`), snapshot);
	assert.equal((await admin(env, "/extend", { id, months: 3, requestId: REQUEST_ID })).status, 409);
	assert.equal(store.get(`ord:${id}`), snapshot);
	assert.equal((await (await lease(env, DEVICE, data.deviceToken)).json()).expiresAt, first.order.expiresAt);
	const undelivered = await paidOrder(env);
	assert.equal((await admin(env, "/extend", { id: undelivered, months: 1, requestId: REQUEST_ID })).status, 409);
});

test("状态仅供读取参考，过期、未付款及不一致都不指示锁机", async () => {
	const { env, store } = makeEnv();
	const id = await paidOrder(env);
	const { data } = await bind(env, id);
	const key = `ord:${id}`;
	const initial = JSON.parse(store.get(key));
	for (const [change, reason, active] of [
		[{ status: "pending" }, "unpaid", false],
		[{ expiresAt: Date.now() - 1000 }, "expired", false],
		[{ deliveredAt: Date.now() + 86400000 }, "not_delivered", false],
		[{ deviceId: "DEV-OTHER" }, "state_unavailable", null],
		[{ expiresAt: 0 }, "state_unavailable", null],
	]) {
		store.set(key, JSON.stringify({ ...initial, ...change }));
		const before = new Map(store);
		const result = await (await lease(env, DEVICE, data.deviceToken)).json();
		assert.equal(result.reason, reason);
		assert.equal(result.active, active);
		assert.equal(result.known, reason !== "state_unavailable");
		assert.match(result.notice, /禁止用于自动锁定/);
		for (const field of ["lock", "locked", "command", "action"]) assert.ok(!(field in result), field);
		assert.deepEqual(store, before);
	}
	store.set(`dev:${DEVICE}`, id); // 旧版明文映射不能绕过凭证验证
	assert.equal((await lease(env, DEVICE, data.deviceToken)).status, 401);
});
