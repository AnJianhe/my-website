/**
 * 客户隔离重置闸门测试：内存 KV，不访问生产服务，不发真实邮件。
 * 运行：node --test worker/rent/reset.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import worker from "../index.js";
import { completeDelivery, startDelivery } from "./delivery.js";
import { handleRentApi } from "./index.js";
import {
	MAX_ITEM_LEN,
	MAX_ITEMS,
	MAX_REASON,
	MAX_VERSION,
	readReset,
	recordReset,
	resetSatisfied,
} from "./reset.js";

const ORDER_ID = "a1b2c3d4e5f60718";
const DEVICE_ID = "mini-reset-01";
const OTHER_DEVICE = "another-reset-01";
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

const RESET_ITEMS = [
	"~/Library/Application Support/Google/Chrome",
	"~/.ssh",
	"~/Library/Keychains",
	"/Users/Shared/旧租客数据",
];

/** 设备上报的典型 payload（绑定指定 deliveryId）。 */
function resetPayload(deliveryId, passed = true, extra = {}) {
	return {
		deviceId: DEVICE_ID,
		deliveryId,
		passed,
		items: RESET_ITEMS,
		reason: passed ? "" : "钥匙串文件被占用",
		scriptVersion: "reset-macos-test",
		agentVersion: "3",
		...extra,
	};
}

// ---------- startDelivery 写入时间门槛 ----------

test("发起交付写入 resetRequiredAt，dly 与订单一致", async () => {
	const kv = memKv();
	seedOrder(kv);

	const started = await startDelivery(kv, ORDER_ID);
	assert.equal(started.ok, true);
	assert.ok(Number(started.at) > 0);
	assert.equal(started.resetRequiredAt, started.at);

	const record = deliveryOf(kv);
	const order = orderOf(kv);
	assert.equal(record.resetRequiredAt, started.at);
	assert.equal(order.resetRequiredAt, started.at);
	// 发起阶段仍然不能写任何凭据
	assert.equal(order.uuCode, undefined);
	assert.equal(order.uuPass, undefined);
});

// ---------- 闸门：没重置 / 重置失败 / 时间太早 ----------

test("没有重置就提交凭据：409 且不写订单凭据", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);
	const orderBefore = kv.data.get("ord:" + ORDER_ID);
	const pendingBefore = kv.data.get("dly:" + DEVICE_ID);

	const result = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(result.ok, false);
	assert.equal(result.status, 409);
	assert.match(result.error, /隔离重置/);

	assert.equal(kv.data.get("ord:" + ORDER_ID), orderBefore, "订单不能被写入");
	assert.equal(orderOf(kv).uuPass, undefined);
	assert.equal(orderOf(kv).deliveryState, "pending");
	assert.equal(kv.data.get("dly:" + DEVICE_ID), pendingBefore, "待办保持 pending");
	assert.equal(kv.data.has("rst:" + DEVICE_ID), false);
});

test("重置失败上报后仍然 409，失败记录留审计", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);

	const reported = await recordReset(kv, DEVICE_ID, resetPayload(started.deliveryId, false));
	assert.equal(reported.ok, true);
	const reset = await readReset(kv, DEVICE_ID);
	assert.equal(reset.ok, false);
	assert.equal(reset.deliveryId, started.deliveryId);
	assert.equal(reset.reason, "钥匙串文件被占用");
	assert.deepEqual(reset.items, RESET_ITEMS);
	assert.ok(Number(reset.at) > 0, "要记录服务端收到上报的时间");

	const orderBefore = kv.data.get("ord:" + ORDER_ID);
	const result = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(result.ok, false);
	assert.equal(result.status, 409);
	assert.match(result.error, /隔离重置/);
	assert.equal(kv.data.get("ord:" + ORDER_ID), orderBefore, "订单不能被写入");
	assert.equal(orderOf(kv).uuPass, undefined);
	assert.equal(deliveryOf(kv).state, "pending");
});

test("重置时间早于本次交付发起：409 且不写订单", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);
	const requiredAt = deliveryOf(kv).resetRequiredAt;

	kv.data.set(
		"rst:" + DEVICE_ID,
		JSON.stringify({
			deviceId: DEVICE_ID,
			deliveryId: started.deliveryId,
			ok: true,
			at: requiredAt - 1,
			items: ["~/.ssh"],
			scriptVersion: "reset-macos-test",
			agentVersion: "3",
			reason: "",
		}),
	);
	const orderBefore = kv.data.get("ord:" + ORDER_ID);
	const result = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(result.ok, false);
	assert.equal(result.status, 409);
	assert.match(result.error, /隔离重置/);
	assert.equal(kv.data.get("ord:" + ORDER_ID), orderBefore);
	assert.equal(orderOf(kv).uuPass, undefined);
});

test("老 dly 记录没有 resetRequiredAt 时用发起时间兜底", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);

	// 模拟部署升级前留下的 pending 记录：没有 resetRequiredAt 字段
	const legacy = deliveryOf(kv);
	delete legacy.resetRequiredAt;
	kv.data.set("dly:" + DEVICE_ID, JSON.stringify(legacy));

	const resetAt = (at) => ({
		deviceId: DEVICE_ID,
		deliveryId: started.deliveryId,
		ok: true,
		at,
		items: ["~/.ssh"],
		scriptVersion: "reset-macos-test",
		agentVersion: "3",
		reason: "",
	});

	kv.data.set("rst:" + DEVICE_ID, JSON.stringify(resetAt(started.at - 1)));
	const early = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "1", code: "2" });
	assert.equal(early.status, 409, "早于发起时间仍然拒绝");

	kv.data.set("rst:" + DEVICE_ID, JSON.stringify(resetAt(started.at)));
	const boundary = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "1", code: "2" });
	assert.equal(boundary.ok, true, "发起同一毫秒后的重置放行");
});

// ---------- 闸门：成功路径 ----------

test("重置成功且时间正确：交付成功，重置记录不含凭据", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);

	const reported = await recordReset(kv, DEVICE_ID, resetPayload(started.deliveryId));
	assert.equal(reported.ok, true);

	const result = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(result.ok, true);
	assert.equal(result.duplicate, false);

	const order = orderOf(kv);
	assert.equal(order.uuAssistId, "200000001");
	assert.equal(order.uuPass, "654321");
	assert.equal(order.deliveryState, "done");
	assert.ok(Number(order.deliveredCodeAt) > 0);

	const reset = await readReset(kv, DEVICE_ID);
	assert.equal(reset.ok, true);
	assert.equal(reset.deliveryId, started.deliveryId);
	assert.equal(reset.scriptVersion, "reset-macos-test");
	assert.equal(reset.agentVersion, "3");
	assert.ok(Number(reset.at) >= deliveryOf(kv).resetRequiredAt);
	const resetText = JSON.stringify(reset);
	assert.ok(!resetText.includes("200000001"), "重置记录里不能出现协助 ID");
	assert.ok(!resetText.includes("654321"), "重置记录里不能出现验证码");

	// 完成后的幂等重放不写凭据，也不需要新的重置记录
	const replay = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(replay.ok, true);
	assert.equal(replay.duplicate, true);
});

test("上一次交付的重置记录不能冒充本次（deliveryId 绑定）", async () => {
	const kv = memKv();
	seedOrder(kv);

	const first = await startDelivery(kv, ORDER_ID);
	await recordReset(kv, DEVICE_ID, resetPayload(first.deliveryId));
	const firstDone = await completeDelivery(kv, DEVICE_ID, first.deliveryId, { assistId: "111", code: "222" });
	assert.equal(firstDone.ok, true);

	const second = await startDelivery(kv, ORDER_ID);
	assert.equal(second.ok, true);
	assert.notEqual(second.deliveryId, first.deliveryId);

	// 把重置时间改成「现在」但绑定旧 deliveryId：时间满足、绑定不满足，必须拒绝
	kv.data.set(
		"rst:" + DEVICE_ID,
		JSON.stringify({
			deviceId: DEVICE_ID,
			deliveryId: first.deliveryId,
			ok: true,
			at: Date.now(),
			items: ["~/.ssh"],
			scriptVersion: "reset-macos-test",
			agentVersion: "3",
			reason: "",
		}),
	);
	const orderBefore = kv.data.get("ord:" + ORDER_ID);
	const replayed = await completeDelivery(kv, DEVICE_ID, second.deliveryId, { assistId: "333", code: "444" });
	assert.equal(replayed.ok, false);
	assert.equal(replayed.status, 409);
	assert.match(replayed.error, /隔离重置/);
	assert.equal(kv.data.get("ord:" + ORDER_ID), orderBefore);

	// 设备为本次交付重新重置后放行
	await recordReset(kv, DEVICE_ID, resetPayload(second.deliveryId));
	const done = await completeDelivery(kv, DEVICE_ID, second.deliveryId, { assistId: "333", code: "444" });
	assert.equal(done.ok, true);
	assert.equal(orderOf(kv).uuPass, "444");
});

// ---------- 设备接口 ----------

test("设备重置上报接口：token 不对 401 且不落库", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);
	await deviceLogin(kv);
	const payload = resetPayload(started.deliveryId);
	const pendingBefore = kv.data.get("dly:" + DEVICE_ID);
	const orderBefore = kv.data.get("ord:" + ORDER_ID);

	for (const authorization of [undefined, "Bearer " + "0".repeat(64), "Bearer not-a-token", "Basic abc"]) {
		const res = await deviceRequest(kv, "/device/reset", payload, authorization);
		const text = await res.text();
		assert.equal(res.status, 401, String(authorization) + " → " + text);
	}
	// 别的设备的合法 token 也不能替这台机器上报
	await deviceLogin(kv, { deviceId: OTHER_DEVICE, orderId: ORDER_ID, token: "f".repeat(64) });
	assert.equal((await deviceRequest(kv, "/device/reset", payload, "Bearer " + "f".repeat(64))).status, 401);

	assert.equal(kv.data.has("rst:" + DEVICE_ID), false, "认证失败不能落库");
	assert.equal(kv.data.get("dly:" + DEVICE_ID), pendingBefore);
	assert.equal(kv.data.get("ord:" + ORDER_ID), orderBefore);
});

test("设备 token 认证上报重置成功，响应不回显步骤清单，之后交付放行", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);
	await deviceLogin(kv);
	const payload = resetPayload(started.deliveryId);

	const res = await deviceRequest(kv, "/device/reset", payload, "Bearer " + DEVICE_TOKEN);
	assert.equal(res.status, 200);
	const data = await res.json();
	assert.equal(data.ok, true);
	assert.equal(data.deviceId, DEVICE_ID);
	assert.equal(data.deliveryId, started.deliveryId);
	assert.ok(Number(data.resetAt) > 0);
	const text = JSON.stringify(data);
	assert.ok(!text.includes("~/.ssh"), "响应不回显步骤清单");
	assert.ok(!text.includes("reset-macos-test"), "响应不回显脚本版本");

	const reset = await readReset(kv, DEVICE_ID);
	assert.equal(reset.ok, true);
	assert.deepEqual(reset.items, RESET_ITEMS);
	assert.equal(reset.scriptVersion, "reset-macos-test");

	const result = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "200000001", code: "654321" });
	assert.equal(result.ok, true);
});

test("worker 路由白名单接受 /rent/api/device/reset", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);
	await deviceLogin(kv);

	const res = await worker.fetch(
		new Request("https://x.test/rent/api/device/reset", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer " + DEVICE_TOKEN },
			body: JSON.stringify(resetPayload(started.deliveryId)),
		}),
		{ STATS: kv },
		{ waitUntil() {} },
	);
	assert.equal(res.status, 200);
	const data = await res.json();
	assert.equal(data.ok, true);
	assert.equal(data.deliveryId, started.deliveryId);
});

// ---------- recordReset 输入校验 ----------

test("recordReset 校验输入与交付绑定，非法上报不落库", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);
	const base = resetPayload(started.deliveryId);

	const cases = [
		["设备号格式不对", "bad", base],
		["缺少交付编号", DEVICE_ID, { ...base, deliveryId: "" }],
		["交付编号格式不对", DEVICE_ID, { ...base, deliveryId: "not-a-delivery" }],
		["passed 不是布尔值", DEVICE_ID, { ...base, passed: "true" }],
		["items 不是数组", DEVICE_ID, { ...base, items: "~/.ssh" }],
		["items 项为空", DEVICE_ID, { ...base, items: [""] }],
		["items 项超长", DEVICE_ID, { ...base, items: ["a".repeat(MAX_ITEM_LEN + 1)] }],
		["items 项太多", DEVICE_ID, { ...base, items: Array.from({ length: MAX_ITEMS + 1 }, () => "x") }],
		["reason 超长", DEVICE_ID, { ...base, reason: "r".repeat(MAX_REASON + 1) }],
		["scriptVersion 超长", DEVICE_ID, { ...base, scriptVersion: "v".repeat(MAX_VERSION + 1) }],
		["agentVersion 超长", DEVICE_ID, { ...base, agentVersion: "v".repeat(MAX_VERSION + 1) }],
	];
	for (const [label, deviceId, payload] of cases) {
		const result = await recordReset(kv, deviceId, payload);
		assert.equal(result.ok, false, label);
		assert.equal(result.status, 400, label);
	}
	assert.equal(kv.data.has("rst:" + DEVICE_ID), false, "非法上报不能落库");

	// 没有待办交付
	assert.equal((await recordReset(memKv(), DEVICE_ID, base)).status, 404);
	// 交付编号与当前待办不匹配
	const mismatch = await recordReset(kv, DEVICE_ID, { ...base, deliveryId: "ffffffffffffffff" });
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.status, 409);
	assert.equal(kv.data.has("rst:" + DEVICE_ID), false);

	// 交付完成之后不能补报
	await recordReset(kv, DEVICE_ID, base);
	const done = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "1", code: "2" });
	assert.equal(done.ok, true);
	const late = await recordReset(kv, DEVICE_ID, base);
	assert.equal(late.ok, false);
	assert.equal(late.status, 409);
});

test("损坏或字段不全的重置记录视为未通过", async () => {
	const kv = memKv();
	seedOrder(kv);
	const started = await startDelivery(kv, ORDER_ID);
	const valid = {
		deviceId: DEVICE_ID,
		deliveryId: started.deliveryId,
		ok: true,
		at: Date.now(),
		items: ["~/.ssh"],
		scriptVersion: "reset-macos-test",
		agentVersion: "3",
		reason: "",
	};

	const broken = [
		"{not-json",
		"[]",
		JSON.stringify({ ok: true, at: 1 }),
		JSON.stringify({ ok: true, at: 0, deliveryId: started.deliveryId }),
		JSON.stringify({ ...valid, deviceId: OTHER_DEVICE }),
	];
	for (const text of broken) {
		kv.data.set("rst:" + DEVICE_ID, text);
		assert.equal(await readReset(kv, DEVICE_ID), null, text);
		const result = await completeDelivery(kv, DEVICE_ID, started.deliveryId, { assistId: "1", code: "2" });
		assert.equal(result.status, 409, text);
		assert.equal(orderOf(kv).uuPass, undefined);
	}
});

// ---------- resetSatisfied 单元 ----------

test("resetSatisfied：成功、时间、deliveryId 绑定缺一不可", () => {
	const base = { ok: true, at: 2000, deliveryId: "a1b2c3d4e5f60718" };
	assert.equal(resetSatisfied(base, 2000), true, "同一毫秒内完成属于正常时序，视为之后");
	assert.equal(resetSatisfied(base, 2000, base.deliveryId), true);
	assert.equal(resetSatisfied(base, 2001), false, "早于发起时间");
	assert.equal(resetSatisfied({ ...base, ok: false }, 1000), false, "失败记录不放行");
	assert.equal(resetSatisfied({ ...base, deliveryId: "ffffffffffffffff" }, 1000, base.deliveryId), false, "绑定不符");
	assert.equal(resetSatisfied({ ...base, deliveryId: "" }, 1000), false, "记录本身必须带合法 deliveryId");
	assert.equal(resetSatisfied(base, 0), false, "requiredAt 缺失不能放行");
	assert.equal(resetSatisfied(base, undefined), false);
	assert.equal(resetSatisfied(null, 1000), false);
	assert.equal(resetSatisfied({ ...base, at: Number.NaN }, 1000), false);
	assert.equal(resetSatisfied([], 1000), false);
});



test("pre-review authenticates, persists sanitized summary and leaves reset state alone", async () => {
  const kv = memKv(); seedOrder(kv); const started = await startDelivery(kv, ORDER_ID); await deviceLogin(kv);
  const payload = { deviceId: DEVICE_ID, deliveryId: started.deliveryId, items: ["/Users/rent/Documents/private"] };
  assert.equal((await deviceRequest(kv, "/device/reset-review", payload, undefined)).status, 401);
  assert.equal((await deviceRequest(kv, "/device/reset-review", { ...payload, deliveryId: "0".repeat(16) }, "Bearer " + DEVICE_TOKEN)).status, 409);
  const response = await deviceRequest(kv, "/device/reset-review", payload, "Bearer " + DEVICE_TOKEN);
  assert.equal(response.status, 200); assert.equal((await response.json()).reviewStatus, "unavailable");
  const keys = [...kv.data.keys()].filter(k => k.startsWith("resetreview:")); assert.equal(keys.length, 1);
  const log = JSON.parse(kv.data.get(keys[0])); assert.equal(log.summary.phase, "pre_reset");
  assert.equal(JSON.stringify(log).includes("private"), false); assert.equal(kv.data.has("rst:" + DEVICE_ID), false);
});
