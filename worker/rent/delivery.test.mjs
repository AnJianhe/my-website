/**
 * 交付编排测试：内存 KV，不访问生产服务，不发真实邮件。
 * 运行：node --test worker/rent/delivery.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import worker from "../index.js";
import { handleRentAdmin } from "./admin.js";
import { completeDelivery, failDelivery, MAX_ASSIST_ID, MAX_CODE, startDelivery, takeDelivery } from "./delivery.js";
import { handleRentApi } from "./index.js";
import { recordReset } from "./reset.js";

const ORDER_ID = "a1b2c3d4e5f60718";
const DEVICE_ID = "mini-delivery-01";
const OTHER_DEVICE = "another-device-01";
const DEVICE_TOKEN = "0123456789abcdef".repeat(4);

// ---------- 极简 KV / 请求工具 ----------
function memKv(entries = []) {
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

async function sha256Hex(text) {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 写入一个已绑定设备的订单（默认已付款） */
function seedOrder(kv, { orderId = ORDER_ID, deviceId = DEVICE_ID, status = "paid", ...rest } = {}) {
	const order = {
		id: orderId,
		status,
		deviceId,
		deviceTokenHash: "hash",
		name: "客户甲",
		email: "customer@example.com",
		planName: "纯机器 · 1 个月",
		months: 1,
		expiresAt: Date.now() + 30 * 86400000,
		createdAt: Date.now(),
		...rest,
	};
	kv.data.set("ord:" + orderId, JSON.stringify(order));
	if (deviceId) kv.data.set("dev:" + deviceId, JSON.stringify({ orderId, tokenHash: "x" }));
	return order;
}

function orderOf(kv, orderId = ORDER_ID) {
	return JSON.parse(kv.data.get("ord:" + orderId));
}
function deliveryOf(kv, deviceId = DEVICE_ID) {
	const raw = kv.data.get("dly:" + deviceId);
	return raw ? JSON.parse(raw) : null;
}
function adminKv() {
	const kv = memKv();
	kv.data.set("s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 }));
	kv.data.set("u:admin", JSON.stringify({ name: "admin", role: "admin" }));
	return kv;
}
function adminRequest(kv, path, body, { cookie = "sid=test" } = {}) {
	return handleRentAdmin(
		new Request("https://example.com/api/admin/rent/" + path, {
			method: "POST",
			headers: { cookie, origin: "https://example.com", "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ STATS: kv },
	);
}
function deviceRequest(kv, path, body, authorization) {
	return handleRentApi(
		new Request("https://x.test/rent/api" + path, {
			method: "POST",
			headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
			body: JSON.stringify(body),
		}),
		{ KV: kv },
	);
}

async function deviceLogin(kv, { token = DEVICE_TOKEN, deviceId = DEVICE_ID, orderId = ORDER_ID } = {}) {
	kv.data.set("dev:" + deviceId, JSON.stringify({ orderId, tokenHash: await sha256Hex(token) }));
}

/** 交付前必须有的隔离重置：写一条绑定本次 deliveryId 的成功记录。 */
async function passReset(kv, deliveryId, deviceId = DEVICE_ID) {
	return recordReset(kv, deviceId, {
		deliveryId,
		passed: true,
		items: ["~/Library/Application Support/Google/Chrome", "~/.ssh", "~/Library/Keychains"],
		reason: "",
		scriptVersion: "reset-macos-test",
		agentVersion: "3",
	});
}

// ---------- startDelivery ----------

test("管理员发起交付：写交付编号与 pending，重复发起被拒", async () => {
	const kv = memKv();
	seedOrder(kv);

	const first = await startDelivery(kv, ORDER_ID);
	assert.equal(first.ok, true);
	assert.match(first.deliveryId, /^[a-f0-9]{16}$/);

	const record = deliveryOf(kv);
	assert.equal(record.id, first.deliveryId);
	assert.equal(record.orderId, ORDER_ID);
	assert.equal(record.deviceId, DEVICE_ID);
	assert.equal(record.state, "pending");
	assert.ok(Number(record.at) > 0);

	const order = orderOf(kv);
	assert.equal(order.deliveryId, first.deliveryId);
	assert.equal(order.deliveryState, "pending");
	// 发起阶段不能把上一轮或本轮的验证码写进订单
	assert.equal(order.uuCode, undefined);
	assert.equal(order.uuPass, undefined);
	assert.equal(order.uuAssistId, undefined);

	const again = await startDelivery(kv, ORDER_ID);
	assert.equal(again.ok, false);
	assert.equal(again.status, 409);
	assert.match(again.error, /已有待交付/);
	// 重复发起不能换掉正在进行的交付编号
	assert.equal(deliveryOf(kv).id, first.deliveryId);
});

test("发起交付前校验订单状态、设备绑定与设备归属", async () => {
	// 未付款
	const unpaid = memKv();
	seedOrder(unpaid, { status: "pending" });
	const unpaidResult = await startDelivery(unpaid, ORDER_ID);
	assert.equal(unpaidResult.ok, false);
	assert.equal(unpaidResult.status, 409);
	assert.equal(unpaid.data.has("dly:" + DEVICE_ID), false, "未付款不能写待办");

	// 已付款但没绑定设备
	const unbound = memKv();
	seedOrder(unbound, { deviceId: "" });
	assert.equal((await startDelivery(unbound, ORDER_ID)).status, 409);
	assert.equal(unbound.data.has("dly:" + DEVICE_ID), false);

	// 设备记录指向别的订单
	const wrongOwner = memKv();
	seedOrder(wrongOwner);
	wrongOwner.data.set("dev:" + DEVICE_ID, JSON.stringify({ orderId: "ffffffffffffffff", tokenHash: "x" }));
	const ownerResult = await startDelivery(wrongOwner, ORDER_ID);
	assert.equal(ownerResult.ok, false);
	assert.equal(ownerResult.status, 409);
	assert.equal(wrongOwner.data.has("dly:" + DEVICE_ID), false, "归属不对不能写待办");

	// 订单不存在 / 订单号格式不对
	assert.equal((await startDelivery(memKv(), ORDER_ID)).status, 404);
	assert.equal((await startDelivery(memKv(), "not-an-order")).status, 400);
});

// ---------- takeDelivery ----------

test("心跳取待办：单次 KV get，只回编号与订单号，完成后不再待办", async () => {
	const kv = memKv();
	seedOrder(kv);
	assert.equal(await takeDelivery(kv, DEVICE_ID), null);

	const { deliveryId } = await startDelivery(kv, ORDER_ID);
	let gets = 0;
	const get = kv.get;
	kv.get = async (key) => { gets++; return get(key); };
	assert.deepEqual(await takeDelivery(kv, DEVICE_ID), { deliveryId, orderId: ORDER_ID });
	assert.equal(gets, 1, "待办查询只能有 1 次 KV get，不能 list");
	kv.get = get;

	await passReset(kv, deliveryId);
	await completeDelivery(kv, DEVICE_ID, deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(await takeDelivery(kv, DEVICE_ID), null);

	// 损坏记录不能把心跳带崩
	kv.data.set("dly:" + DEVICE_ID, "{not-json");
	assert.equal(await takeDelivery(kv, DEVICE_ID), null);
});

// ---------- completeDelivery ----------

test("设备回传凭据：写订单字段，dly 保留 done 审计且不存验证码明文", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);

	await passReset(kv, deliveryId);
	const result = await completeDelivery(kv, DEVICE_ID, deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(result.ok, true);
	assert.equal(result.duplicate, false);
	assert.equal(result.orderId, ORDER_ID);

	const order = orderOf(kv);
	assert.equal(order.uuCode, "200000001");
	assert.equal(order.uuPass, "654321");
	assert.equal(order.uuAssistId, "200000001");
	assert.equal(order.deliveryState, "done");
	assert.ok(Number(order.deliveredCodeAt) > 0);

	const record = deliveryOf(kv);
	assert.equal(kv.data.has("dly:" + DEVICE_ID), true, "dly 记录要保留，不删除");
	assert.equal(record.state, "done");
	assert.equal(record.id, deliveryId);
	assert.ok(Number(record.completedAt) > 0);
	assert.ok(!kv.data.get("dly:" + DEVICE_ID).includes("654321"), "dly 里不能存验证码明文");
});

test("deliveryId、设备或订单归属不匹配时拒绝，不写订单", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);

	const before = kv.data.get("ord:" + ORDER_ID);
	const wrongId = await completeDelivery(kv, DEVICE_ID, "0123456789abcdef", { assistId: "1", code: "2" });
	assert.equal(wrongId.ok, false);
	assert.equal(wrongId.status, 409);
	assert.equal(kv.data.get("ord:" + ORDER_ID), before, "编号不对不能写订单");

	// 待办记录的 deviceId 与调用设备不一致
	kv.data.set(
		"dly:" + OTHER_DEVICE,
		JSON.stringify({ id: deliveryId, orderId: ORDER_ID, deviceId: DEVICE_ID, state: "pending", at: Date.now() }),
	);
	const wrongDevice = await completeDelivery(kv, OTHER_DEVICE, deliveryId, { assistId: "1", code: "2" });
	assert.equal(wrongDevice.ok, false);
	assert.equal(wrongDevice.status, 409);

	// 订单上的设备与调用设备不一致
	const moved = orderOf(kv);
	moved.deviceId = OTHER_DEVICE;
	kv.data.set("ord:" + ORDER_ID, JSON.stringify(moved));
	const wrongOwner = await completeDelivery(kv, DEVICE_ID, deliveryId, { assistId: "1", code: "2" });
	assert.equal(wrongOwner.ok, false);
	assert.equal(wrongOwner.status, 409);
	assert.equal(orderOf(kv).uuPass, undefined);
});

test("同一交付重复提交：内容一致幂等成功，内容不同拒绝", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);

	await passReset(kv, deliveryId);
	const first = await completeDelivery(kv, DEVICE_ID, deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(first.ok, true);
	assert.equal(first.duplicate, false);
	const snapshot = kv.data.get("ord:" + ORDER_ID);

	const again = await completeDelivery(kv, DEVICE_ID, deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(again.ok, true);
	assert.equal(again.duplicate, true);
	assert.equal(kv.data.get("ord:" + ORDER_ID), snapshot, "幂等重复不能改订单");

	const changedCode = await completeDelivery(kv, DEVICE_ID, deliveryId, { assistId: "200000001", code: "111111" });
	assert.equal(changedCode.ok, false);
	assert.equal(changedCode.status, 409);
	assert.equal(kv.data.get("ord:" + ORDER_ID), snapshot);

	const changedAssist = await completeDelivery(kv, DEVICE_ID, deliveryId, { assistId: "200000002", code: "654321" });
	assert.equal(changedAssist.ok, false);
	assert.equal(changedAssist.status, 409);
	assert.equal(kv.data.get("ord:" + ORDER_ID), snapshot);
});

test("协助 ID / 验证码缺失或超长都拒绝，边界长度可用", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);
	const snapshot = kv.data.get("ord:" + ORDER_ID);

	for (const credentials of [
		{},
		{ assistId: "", code: "2" },
		{ assistId: "1", code: "" },
		{ assistId: "   ", code: "2" },
		{ assistId: 123, code: "2" },
		{ assistId: "1", code: null },
		{ assistId: "a".repeat(MAX_ASSIST_ID + 1), code: "2" },
		{ assistId: "1", code: "b".repeat(MAX_CODE + 1) },
	]) {
		const result = await completeDelivery(kv, DEVICE_ID, deliveryId, credentials);
		assert.equal(result.ok, false, JSON.stringify(credentials));
		assert.equal(result.status, 400, JSON.stringify(credentials));
	}
	assert.equal(kv.data.get("ord:" + ORDER_ID), snapshot, "非法输入不能改订单");

	await passReset(kv, deliveryId);
	const boundary = await completeDelivery(kv, DEVICE_ID, deliveryId, {
		assistId: "a".repeat(MAX_ASSIST_ID),
		code: "b".repeat(MAX_CODE),
	});
	assert.equal(boundary.ok, true);
});

// ---------- failDelivery ----------

test("交付失败后可重新发起，旧 deliveryId 失效", async () => {
	const kv = memKv();
	seedOrder(kv);
	const first = await startDelivery(kv, ORDER_ID);

	const failed = await failDelivery(kv, DEVICE_ID, first.deliveryId, "uuyc-cli assist id 超时");
	assert.equal(failed.ok, true);
	assert.equal(failed.duplicate, false);
	assert.equal(deliveryOf(kv).state, "failed");
	assert.equal(deliveryOf(kv).reason, "uuyc-cli assist id 超时");
	assert.equal(orderOf(kv).deliveryState, "failed");
	assert.equal(await takeDelivery(kv, DEVICE_ID), null);

	// 失败后再提交旧编号不行
	const stale = await completeDelivery(kv, DEVICE_ID, first.deliveryId, { assistId: "1", code: "2" });
	assert.equal(stale.ok, false);
	assert.equal(stale.status, 409);

	// 可以重新发起
	const second = await startDelivery(kv, ORDER_ID);
	assert.equal(second.ok, true);
	assert.notEqual(second.deliveryId, first.deliveryId);
	assert.equal(deliveryOf(kv).state, "pending");
	assert.deepEqual(await takeDelivery(kv, DEVICE_ID), { deliveryId: second.deliveryId, orderId: ORDER_ID });

	// 已完成的交付不能再标记失败
	await passReset(kv, second.deliveryId);
	await completeDelivery(kv, DEVICE_ID, second.deliveryId, { assistId: "1", code: "2" });
	assert.equal((await failDelivery(kv, DEVICE_ID, second.deliveryId, "x")).status, 409);
});

// ---------- 后台接口 ----------

test("后台 delivery-start / delivery-fail 走管理员鉴权并串起完整流程", async () => {
	const kv = adminKv();
	seedOrder(kv);

	const started = await adminRequest(kv, "delivery-start", { orderId: ORDER_ID });
	assert.equal(started.status, 200);
	const startedData = await started.json();
	assert.match(startedData.deliveryId, /^[a-f0-9]{16}$/);
	assert.equal(startedData.orderId, ORDER_ID);
	assert.equal(startedData.deviceId, DEVICE_ID);
	assert.equal(deliveryOf(kv).state, "pending");

	// 重复发起
	assert.equal((await adminRequest(kv, "delivery-start", { orderId: ORDER_ID })).status, 409);

	// 未登录 / 非管理员的会话
	assert.equal((await adminRequest(kv, "delivery-start", { orderId: ORDER_ID }, { cookie: "" })).status, 401);
	kv.data.set("s:limited", JSON.stringify({ user: "user", exp: Date.now() + 600000 }));
	kv.data.set("u:user", JSON.stringify({ name: "user", role: "user" }));
	assert.equal(
		(await adminRequest(kv, "delivery-start", { orderId: ORDER_ID }, { cookie: "sid=limited" })).status,
		403,
	);

	// 标记失败，然后重新发起
	const failed = await adminRequest(kv, "delivery-fail", { orderId: ORDER_ID, reason: "设备侧刷新失败" });
	assert.equal(failed.status, 200);
	assert.equal(deliveryOf(kv).state, "failed");
	const restarted = await adminRequest(kv, "delivery-start", { orderId: ORDER_ID });
	assert.equal(restarted.status, 200);
	assert.equal(deliveryOf(kv).state, "pending");

	// 参数与状态校验
	assert.equal((await adminRequest(kv, "delivery-start", { orderId: "bad" })).status, 400);
	assert.equal((await adminRequest(kv, "delivery-fail", { orderId: "bad" })).status, 400);
	assert.equal((await adminRequest(kv, "delivery-fail", { orderId: "ffffffffffffffff", reason: "x" })).status, 404);
});

test("后台发起交付同样拒绝未付款订单", async () => {
	const kv = adminKv();
	seedOrder(kv, { status: "pending" });
	const res = await adminRequest(kv, "delivery-start", { orderId: ORDER_ID });
	assert.equal(res.status, 409);
	const data = await res.json();
	assert.equal(data.ok, false);
	assert.equal(kv.data.has("dly:" + DEVICE_ID), false);
});

// ---------- 心跳 / 设备回传接口 ----------

test("心跳响应只带交付编号与订单号，不含任何验证码明文", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);
	await deviceLogin(kv);

	// 订单里塞入旧凭据，确认心跳不会把它们带出来
	const order = orderOf(kv);
	order.uuCode = "SECRET-ASSIST";
	order.uuPass = "SECRET-CODE";
	kv.data.set("ord:" + ORDER_ID, JSON.stringify(order));

	const res = await deviceRequest(kv, "/device/report", { deviceId: DEVICE_ID, metrics: { cpu: 10, mem: 20 } }, "Bearer " + DEVICE_TOKEN);
	assert.equal(res.status, 200);
	const text = await res.text();
	assert.ok(!text.includes("SECRET-ASSIST"), "心跳不能带设备码明文");
	assert.ok(!text.includes("SECRET-CODE"), "心跳不能带验证码明文");
	const data = JSON.parse(text);
	assert.deepEqual(data.delivery, { deliveryId, orderId: ORDER_ID });
	assert.deepEqual(Object.keys(data.delivery).sort(), ["deliveryId", "orderId"]);

	// 完成后待办消失，心跳不再返回 delivery
	await passReset(kv, deliveryId);
	await completeDelivery(kv, DEVICE_ID, deliveryId, { assistId: "200000001", code: "654321" });
	const after = await deviceRequest(kv, "/device/report", { deviceId: DEVICE_ID, metrics: { cpu: 10 } }, "Bearer " + DEVICE_TOKEN);
	const afterData = await after.json();
	assert.equal(afterData.ok, true);
	assert.equal("delivery" in afterData, false);
	assert.equal(JSON.stringify(afterData).includes("654321"), false);
});

test("未授权设备 token 被拒，且不改待办与订单", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);
	await deviceLogin(kv);
	const payload = { deviceId: DEVICE_ID, deliveryId, assistId: "200000001", code: "654321" };
	const pendingBefore = kv.data.get("dly:" + DEVICE_ID);
	const orderBefore = kv.data.get("ord:" + ORDER_ID);

	for (const authorization of [undefined, "Bearer " + "0".repeat(64), "Bearer not-a-token", "Basic abc"]) {
		const res = await deviceRequest(kv, "/device/delivery", payload, authorization);
		assert.equal(res.status, 401, String(authorization));
	}

	// 别的设备的合法 token 也不能替这台机器回传
	await deviceLogin(kv, { deviceId: OTHER_DEVICE, orderId: ORDER_ID, token: "f".repeat(64) });
	const otherDevice = await deviceRequest(kv, "/device/delivery", payload, "Bearer " + "f".repeat(64));
	assert.equal(otherDevice.status, 401);

	assert.equal(kv.data.get("dly:" + DEVICE_ID), pendingBefore);
	assert.equal(kv.data.get("ord:" + ORDER_ID), orderBefore);
});

test("设备 token 认证回传成功，响应不含凭据，客户邮件含协助 ID 与验证码", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);
	await deviceLogin(kv);

	const mailCalls = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		mailCalls.push({ url, init });
		return { ok: true, status: 200, text: async () => "" };
	};
	try {
		const env = { STATS: kv, RENT_ADMIN_TOKEN: "admin-token", RESEND_API_KEY: "re_test", MAIL_FROM: "CatHe <rent@test.local>" };
		const call = (body) =>
			worker.fetch(
				new Request("https://x.test/rent/api/device/delivery", {
					method: "POST",
					headers: { "content-type": "application/json", authorization: "Bearer " + DEVICE_TOKEN },
					body: JSON.stringify(body),
				}),
				env,
				{ waitUntil() {} },
			);

		await passReset(kv, deliveryId);
		const res = await call({ deviceId: DEVICE_ID, deliveryId, assistId: "200000001", code: "654321" });
		assert.equal(res.status, 200);
		const data = await res.json();
		assert.equal(data.ok, true);
		assert.equal(data.deliveryState, "done");
		assert.equal(data.duplicate, false);
		assert.equal(data.mailed, true);
		const responseText = JSON.stringify(data);
		assert.ok(!responseText.includes("200000001"), "响应不能回显协助 ID");
		assert.ok(!responseText.includes("654321"), "响应不能回显验证码");

		const order = orderOf(kv);
		assert.equal(order.deliveryState, "done");
		assert.equal(order.uuCode, "200000001");
		assert.equal(order.uuPass, "654321");
		assert.equal(order.uuAssistId, "200000001");

		// 邮件内容包含协助 ID 与验证码，发给下单邮箱
		assert.equal(mailCalls.length, 1);
		assert.equal(mailCalls[0].url, "https://api.resend.com/emails");
		const payload = JSON.parse(mailCalls[0].init.body);
		assert.deepEqual(payload.to, ["customer@example.com"]);
		assert.match(payload.text, /协助 ID：200000001/);
		assert.match(payload.text, /验证码：654321/);
		assert.match(payload.subject, new RegExp(ORDER_ID));

		// 幂等重复：成功但不再重复发信
		const again = await call({ deviceId: DEVICE_ID, deliveryId, assistId: "200000001", code: "654321" });
		assert.equal(again.status, 200);
		const againData = await again.json();
		assert.equal(againData.duplicate, true);
		assert.equal(againData.mailed, false);
		assert.equal(mailCalls.length, 1, "重复提交不能重复发邮件");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("设备回传的错误不会把验证码或邮箱写进响应", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);
	await deviceLogin(kv);

	const res = await deviceRequest(
		kv,
		"/device/delivery",
		{ deviceId: DEVICE_ID, deliveryId: "0123456789abcdef", assistId: "200000001", code: "654321" },
		"Bearer " + DEVICE_TOKEN,
	);
	assert.equal(res.status, 409);
	const text = await res.text();
	assert.ok(!text.includes("200000001"));
	assert.ok(!text.includes("654321"));
	assert.ok(!text.includes("customer@example.com"));
});

test("自有远控交付：只有代理回传的 RustDesk 真实验证码才落库，不写 UU 字段", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);
	await passReset(kv, deliveryId);
	const credentials = { provider: "rustdesk", rustdeskId: "123456789", rustdeskPassword: "Abcd2345Xy" };
	const first = await completeDelivery(kv, DEVICE_ID, deliveryId, credentials);
	assert.equal(first.ok, true);
	assert.equal(first.duplicate, false);
	const order = orderOf(kv);
	assert.equal(order.rustdeskId, "123456789");
	assert.equal(order.rustdeskPassword, "Abcd2345Xy");
	assert.equal(order.remoteProvider, "rustdesk");
	assert.equal(order.deliveryState, "done");
	assert.equal(order.uuPass, undefined);
	assert.equal(order.uuAssistId, undefined);
	assert.ok(Number(order.rustdeskPasswordUpdatedAt) > 0);
	assert.ok(Number(order.deliveredCodeAt) > 0);
	assert.ok(!kv.data.get("dly:" + DEVICE_ID).includes("Abcd2345Xy"));

	const again = await completeDelivery(kv, DEVICE_ID, deliveryId, credentials);
	assert.equal(again.ok, true);
	assert.equal(again.duplicate, true);
	const changed = await completeDelivery(kv, DEVICE_ID, deliveryId, { ...credentials, rustdeskPassword: "Other2345Xy" });
	assert.equal(changed.ok, false);
	assert.equal(changed.status, 409);
});

test("自有远控交付：ID/验证码不合法或尚未重置时拒绝，不污染订单", async () => {
	const kv = memKv();
	seedOrder(kv);
	const { deliveryId } = await startDelivery(kv, ORDER_ID);
	const before = kv.data.get("ord:" + ORDER_ID);
	const noReset = await completeDelivery(kv, DEVICE_ID, deliveryId, { provider: "rustdesk", rustdeskId: "123456789", rustdeskPassword: "Abcd2345Xy" });
	assert.equal(noReset.ok, false);
	assert.equal(noReset.status, 409);
	assert.equal(kv.data.get("ord:" + ORDER_ID), before);
	await passReset(kv, deliveryId);
	for (const bad of [
		{ provider: "rustdesk", rustdeskId: "../../bad", rustdeskPassword: "Abcd2345Xy" },
		{ provider: "rustdesk", rustdeskId: "123456789", rustdeskPassword: "short" },
		{ provider: "rustdesk", rustdeskId: "123456789", rustdeskPassword: "含中文密码12345" },
	]) {
		const res = await completeDelivery(kv, DEVICE_ID, deliveryId, bad);
		assert.equal(res.ok, false);
	}
	assert.equal(orderOf(kv).rustdeskPassword, undefined);
});
