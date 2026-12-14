import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";
import { releaseExpiredRentals } from "./expiry-d1.js";
import { PUBLIC_RENT_PATHS } from "./public-paths.js";
import { rotateTask, withRotatePending } from "./uu-rotate.js";

// 到期 / 退租 / 退款后，服务端清空 uuCode/uuPass 只是「不再展示」，UU 那边的旧验证码仍可能有效。
// 这里验证完整闭环：释放时给 dev:<设备号> 挂 uuRotatePending + 订单留痕 → 心跳下发 rotate →
// 代理调 reset-code 换新码后 POST /device/rotate → 清待办、写 uuRotatedAt / uuCredentialsRotatedAt。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const NEXT_ORDER = "fedcba9876543210";
const DEVICE = "mac601";
const EMAIL = "buyer@example.test";
const TICKET = "a1b2c3d4".repeat(4); // verifyTicket 要求 32 位十六进制
const TOKEN = "b".repeat(64);
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");
const HOUR = 3600 * 1000;

function makeD1({ status = "paid", deliveredAt = 1797000000000, expiresAt = 1797025920000 } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, ?)")
		.run(DEVICE, ORDER, 1797000000000, 1797000000000);
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, delivered_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(ORDER, status, 1797000000000, DEVICE, deliveredAt, expiresAt);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)")
		.run(DEVICE, ORDER, 1797000000000);
	return {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() {
					const info = sqlite.prepare(sql).run(...stmt.params);
					return { success: true, meta: { changes: Number(info.changes) } };
				},
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try {
				const out = [];
				for (const statement of statements) out.push(await statement.run());
				sqlite.exec("COMMIT");
				return out;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

function makeKv(entries = {}) {
	const data = new Map(Object.entries(entries));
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

// 设备记录刻意带齐监控/交付历史字段：轮换只能「读改写」，不能整条重建。
function deviceRec(extra = {}) {
	return {
		tokenHash: sha256(TOKEN),
		orderId: ORDER,
		claimedAt: 1797000000000,
		lastSeenAt: 1797000000000,
		agentVersion: "5",
		metrics: { cpu: 3, mem: 20 },
		assignments: [{ orderId: ORDER, at: 1797000000000 }],
		...extra,
	};
}

function orderRec(extra = {}) {
	return {
		id: ORDER, name: "客户", contact: "微信", email: EMAIL, status: "paid",
		amount: 1460, months: 1, deviceId: DEVICE, deviceTokenHash: sha256(TOKEN),
		deliveredAt: 1797000000000, expiresAt: 1797025920000,
		deliveryState: "done", deliveryId: "d1",
		uuCode: "assist-1", uuPass: "888888", uuAssistId: "assist-1",
		...extra,
	};
}

function rotateRequest(token, payload) {
	return new Request("https://x.test/rent/api/device/rotate", {
		method: "POST",
		headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
		body: JSON.stringify(payload),
	});
}

function reportRequest(token, payload) {
	return new Request("https://x.test/rent/api/device/report", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer " + token },
		body: JSON.stringify(payload),
	});
}

test("客户自助退租后：设备挂 uuRotatePending（reason=finished），订单留痕且原字段保留", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const kv = makeKv({
		["ord:" + ORDER]: JSON.stringify(orderRec()),
		["dev:" + DEVICE]: JSON.stringify(deviceRec()),
		["dly:" + DEVICE]: JSON.stringify({ id: "d1", orderId: ORDER, deviceId: DEVICE, state: "pending", at: 1 }),
		["tkt-v2:" + ORDER]: JSON.stringify({ hash: sha256(TICKET), emailHash: sha256(EMAIL), exp: Date.now() + 600000 }),
	});
	const res = await handleRentApi(new Request("https://x.test/rent/api/order/finish", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ no: ORDER, ticket: TICKET }),
	}), { KV: kv, STATS: kv, RENT_DB: makeD1() });
	assert.equal(res.status, 200, await res.text());

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.uuRotatePending, true, "订单上要留轮换痕迹，方便后台/导出看到");
	const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.ok(dev.uuRotatePending && typeof dev.uuRotatePending === "object", "设备记录要有轮换待办");
	assert.equal(dev.uuRotatePending.orderId, ORDER);
	assert.equal(dev.uuRotatePending.reason, "finished");
	assert.ok(dev.uuRotatePending.at > 0, "要记挂待办的时间");
	assert.equal(dev.orderId, "", "设备仍要释放回池子");
	assert.ok(dev.releasedAt > 0);
	// 读改写，不是重建：监控/历史字段都要在
	assert.equal(dev.tokenHash, sha256(TOKEN));
	assert.equal(dev.agentVersion, "5");
	assert.deepEqual(dev.metrics, { cpu: 3, mem: 20 });
	assert.ok(Array.isArray(dev.assignments) && dev.assignments[0].releasedAt > 0, "交付历史赋值要保留并标释放");
});

test("到期释放后：设备挂 uuRotatePending（reason=expired），订单留痕且原字段保留", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const now = 1797000000000 + 400 * 24 * HOUR;
	const expiresAt = now - 48 * HOUR;
	const kv = makeKv({
		["ord:" + ORDER]: JSON.stringify(orderRec({ expiresAt })),
		["dev:" + DEVICE]: JSON.stringify(deviceRec()),
	});
	const result = await releaseExpiredRentals({ STATS: kv, KV: kv, RENT_DB: makeD1({ expiresAt }) }, { now });
	assert.equal(result.released, 1, JSON.stringify(result));

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.uuRotatePending, true, "订单上要留轮换痕迹");
	const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.ok(dev.uuRotatePending && typeof dev.uuRotatePending === "object");
	assert.equal(dev.uuRotatePending.orderId, ORDER);
	assert.equal(dev.uuRotatePending.reason, "expired");
	assert.ok(dev.uuRotatePending.at > 0);
	assert.equal(dev.orderId, "");
	assert.equal(dev.tokenHash, sha256(TOKEN));
	assert.equal(dev.agentVersion, "5");
	assert.deepEqual(dev.metrics, { cpu: 3, mem: 20 });
	assert.ok(Array.isArray(dev.assignments) && dev.assignments[0].releasedAt > 0);
});

test("退款后：设备挂 uuRotatePending（reason=refunded），订单留痕且原字段保留", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const kv = makeKv({
		["s:test"]: JSON.stringify({ user: "admin", exp: Date.now() + 600000 }),
		["u:admin"]: JSON.stringify({ name: "admin", role: "admin" }),
		["ord:" + ORDER]: JSON.stringify(orderRec()),
		["dev:" + DEVICE]: JSON.stringify(deviceRec()),
		["dly:" + DEVICE]: JSON.stringify({ id: "d1", orderId: ORDER, deviceId: DEVICE, state: "pending", at: 1 }),
	});
	const res = await handleRentAdmin(new Request("https://example.com/api/admin/rent/refund", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify({ id: ORDER, refundAmount: 1460, refundReason: "客户要求" }),
	}), { KV: kv, STATS: kv, RENT_DB: makeD1(), RESEND_API_KEY: "test" });
	assert.equal(res.status, 200, await res.text());

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "refunded");
	assert.equal(order.uuRotatePending, true, "订单上要留轮换痕迹");
	const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.ok(dev.uuRotatePending && typeof dev.uuRotatePending === "object");
	assert.equal(dev.uuRotatePending.orderId, ORDER);
	assert.equal(dev.uuRotatePending.reason, "refunded");
	assert.ok(dev.uuRotatePending.at > 0);
	assert.equal(dev.orderId, "");
	assert.equal(dev.tokenHash, sha256(TOKEN));
	assert.equal(dev.agentVersion, "5");
	assert.deepEqual(dev.metrics, { cpu: 3, mem: 20 });
	assert.ok(Array.isArray(dev.assignments) && dev.assignments.length === 1);
});

test("/device/report 心跳只在有待办时返回 rotate（含 orderId/reason），且不丢待办", async (t) => {
	t.mock.method(console, "log", () => {});
	const metrics = { cpu: 5, mem: 20, diskUsed: 100, diskTotal: 500, netRx: 1, netTx: 2, connOut: 0, mailPorts: 0, procs: [] };
	const pending = { orderId: ORDER, reason: "expired", at: 123 };
	const kv = makeKv({
		["dev:" + DEVICE]: JSON.stringify(deviceRec({ orderId: "", uuRotatePending: pending })),
	});

	// 带 metrics 的心跳分支
	const res = await handleRentApi(reportRequest(TOKEN, { deviceId: DEVICE, metrics, agentVersion: "5" }), { KV: kv });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.deepEqual(body.rotate, { orderId: ORDER, reason: "expired" });
	assert.ok(body.risk && typeof body.risk === "object", "原有 risk 字段还要在");
	assert.deepEqual(JSON.parse(kv.data.get("dev:" + DEVICE)).uuRotatePending, pending, "指标上报后轮换待办不能被覆盖掉");

	// 纯心跳分支
	const plain = await (await handleRentApi(reportRequest(TOKEN, { deviceId: DEVICE }), { KV: kv })).json();
	assert.deepEqual(plain.rotate, { orderId: ORDER, reason: "expired" });

	// 没有待办：不加 rotate 字段，保持旧响应结构
	const kv2 = makeKv({ ["dev:" + DEVICE]: JSON.stringify(deviceRec({ orderId: "" })) });
	const none = await (await handleRentApi(reportRequest(TOKEN, { deviceId: DEVICE, metrics }), { KV: kv2 })).json();
	assert.equal("rotate" in none, false, "没有待办时不应出现 rotate 字段");
	assert.equal(none.ok, true);
});

test("POST /device/rotate 成功：清设备待办、写 uuRotatedAt，并回写订单 uuCredentialsRotatedAt", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv({
		["ord:" + ORDER]: JSON.stringify(orderRec({ uuCode: "", uuPass: "", uuRotatePending: true, credentialsRevokedAt: 111, resetPending: true, resetPendingReason: "expired" })),
		["dev:" + DEVICE]: JSON.stringify(deviceRec({ orderId: "", uuRotatePending: { orderId: ORDER, reason: "expired", at: 123 } })),
	});
	const res = await handleRentApi(rotateRequest(TOKEN, { deviceId: DEVICE, rotated: true }), { KV: kv });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.equal(body.rotated, true);

	const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.equal("uuRotatePending" in dev, false, "成功后要清掉设备待办");
	assert.ok(dev.uuRotatedAt > 0, "要记设备轮换完成时间");
	assert.equal(dev.tokenHash, sha256(TOKEN), "设备记录原有字段要保留");
	assert.equal(dev.agentVersion, "5");
	assert.deepEqual(dev.metrics, { cpu: 3, mem: 20 });
	assert.equal(dev.orderId, "");

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.uuRotatePending, false, "订单待办要清掉");
	assert.equal(order.uuCredentialsRotatedAt, dev.uuRotatedAt, "订单上记换码完成时间");
	assert.equal(order.credentialsRevokedAt, 111, "订单原有字段要保留");
	assert.equal(order.resetPending, true);
});

test("POST /device/rotate 失败或带 error：返回 ok 但不清待办，并记一条固定日志", async (t) => {
	const logs = [];
	t.mock.method(console, "log", (...args) => logs.push(args));
	const seed = () => makeKv({
		["ord:" + ORDER]: JSON.stringify(orderRec({ uuRotatePending: true })),
		["dev:" + DEVICE]: JSON.stringify(deviceRec({ orderId: "", uuRotatePending: { orderId: ORDER, reason: "finished", at: 123 } })),
	});
	for (const payload of [
		{ deviceId: DEVICE, rotated: false, error: "reset-code failed" },
		{ deviceId: DEVICE, rotated: true, error: "still failed" },
		{ deviceId: DEVICE },
	]) {
		const kv = seed();
		const res = await handleRentApi(rotateRequest(TOKEN, payload), { KV: kv });
		const body = await res.json();
		assert.equal(res.status, 200, JSON.stringify(payload) + " -> " + JSON.stringify(body));
		assert.equal(body.ok, true);
		assert.equal(body.rotated, false);
		assert.equal(body.retry, true, "失败要告诉代理下次心跳还会重试");
		const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
		assert.ok(dev.uuRotatePending && dev.uuRotatePending.orderId === ORDER, "失败不能清设备待办：" + JSON.stringify(payload));
		assert.equal(dev.uuRotatedAt, undefined, "失败不能写轮换完成时间");
		const order = JSON.parse(kv.data.get("ord:" + ORDER));
		assert.equal(order.uuRotatePending, true, "失败不能清订单待办");
		assert.equal(order.uuCredentialsRotatedAt, undefined);
	}
	assert.ok(logs.some((entry) => entry[0] && entry[0].event === "device_rotate_failed"), "失败应记一条固定日志");
});

test("POST /device/rotate 重复上报幂等：仍返回 ok，不改第一次写入的时间戳", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv({
		["ord:" + ORDER]: JSON.stringify(orderRec({ uuRotatePending: true })),
		["dev:" + DEVICE]: JSON.stringify(deviceRec({ orderId: "", uuRotatePending: { orderId: ORDER, reason: "finished", at: 123 } })),
	});
	const first = await (await handleRentApi(rotateRequest(TOKEN, { deviceId: DEVICE, rotated: true }), { KV: kv })).json();
	assert.equal(first.ok, true);
	const devBefore = JSON.parse(kv.data.get("dev:" + DEVICE));
	const orderBefore = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.ok(devBefore.uuRotatedAt > 0);
	assert.equal(orderBefore.uuCredentialsRotatedAt, devBefore.uuRotatedAt);

	// 模拟第一次确认丢了/重复上报：待办已经不在，仍应返回 ok 且不刷新时间戳
	const res = await handleRentApi(rotateRequest(TOKEN, { deviceId: DEVICE, rotated: true }), { KV: kv });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.equal(body.duplicate, true);
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).uuRotatedAt, devBefore.uuRotatedAt);
	assert.equal(JSON.parse(kv.data.get("ord:" + ORDER)).uuCredentialsRotatedAt, orderBefore.uuCredentialsRotatedAt);
});

test("POST /device/rotate 鉴权：缺 token / 错 token / 错设备号一律 401，且不动待办", async (t) => {
	t.mock.method(console, "log", () => {});
	const cases = [
		["缺少 token", 401, new Request("https://x.test/rent/api/device/rotate", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ deviceId: DEVICE, rotated: true }),
		})],
		["token 格式不对", 401, rotateRequest("not-a-token", { deviceId: DEVICE, rotated: true })],
		["token 不匹配", 401, rotateRequest("c".repeat(64), { deviceId: DEVICE, rotated: true })],
		["deviceId 格式不对", 400, rotateRequest(TOKEN, { deviceId: "x", rotated: true })],
	];
	for (const [label, expected, request] of cases) {
		const kv = makeKv({
			["ord:" + ORDER]: JSON.stringify(orderRec({ uuRotatePending: true })),
			["dev:" + DEVICE]: JSON.stringify(deviceRec({ orderId: "", uuRotatePending: { orderId: ORDER, reason: "expired", at: 123 } })),
		});
		const res = await handleRentApi(request, { KV: kv });
		assert.equal(res.status, expected, label + " 应返回 " + expected);
		const body = await res.json();
		assert.equal(body.ok, false, label);
		const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
		assert.ok(dev.uuRotatePending && dev.uuRotatePending.orderId === ORDER, label + " 不应清待办");
		assert.equal(dev.uuRotatedAt, undefined, label + " 不应写完成时间");
	}
	assert.ok(PUBLIC_RENT_PATHS.includes("/rent/api/device/rotate"), "/rent/api/device/rotate 不在入口白名单里，线上会 404");
});

test("POST /device/rotate 成功但订单已被删除：忽略订单回写，设备侧仍确认成功", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv({
		["dev:" + DEVICE]: JSON.stringify(deviceRec({ orderId: "", uuRotatePending: { orderId: NEXT_ORDER, reason: "refunded", at: 123 } })),
	});
	const res = await handleRentApi(rotateRequest(TOKEN, { deviceId: DEVICE, rotated: true }), { KV: kv });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.equal("uuRotatePending" in dev, false, "即使订单没了，设备待办也要清掉");
	assert.ok(dev.uuRotatedAt > 0);
	assert.equal(kv.data.has("ord:" + NEXT_ORDER), false, "不存在的订单不该被凭空创建");
});

test("withRotatePending：设备已换绑到别的订单时返回 null（避免重置新租客的验证码）", () => {
	const task = rotateTask(ORDER, "expired", 123);
	assert.deepEqual(task, { orderId: ORDER, reason: "expired", at: 123 });
	// 空闲设备（orderId 为空）可以挂
	const idle = withRotatePending({ orderId: "", tokenHash: "h" }, task);
	assert.deepEqual(idle, { orderId: "", tokenHash: "h", uuRotatePending: task });
	// 仍属于本单：保留原字段并挂待办
	const mine = withRotatePending({ orderId: ORDER, tokenHash: "h", assignments: [] }, task);
	assert.equal(mine.tokenHash, "h");
	assert.deepEqual(mine.uuRotatePending, task);
	// 已经绑到下一单：拒绝挂旧单的轮换待办
	assert.equal(withRotatePending({ orderId: NEXT_ORDER, tokenHash: "h" }, task), null);
	assert.equal(withRotatePending(null, task), null);
});
