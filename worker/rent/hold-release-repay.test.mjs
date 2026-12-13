import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";
import { completeDelivery } from "./delivery.js";
import { releaseStaleHolds } from "./d1-store.js";
import { preflight } from "./preflight.js";
import { recordReset } from "./reset.js";

// P0-1 回归：下单时抢到机器但客户没付款 → cron 滞留释放收回设备。
// 旧逻辑只在 KV 订单上写 releasedAt，不清 deviceId、不改 status：
//   客户之后付款 → 后台「确认到账」→ 交付终态闸门看到 releasedAt 永久 409，
//   代理每 5 分钟重试一次重置，客户永远收不到凭据。
// 这一组覆盖：滞留释放后的 KV 形状、客户再付款的完整链路、交付闸门的真假终态区分。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";
const HOUR = 3600 * 1000;

function makeEnv({ kvSeed = {}, deviceRows = [], orderRow = null, resend = false } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	for (const row of deviceRows) {
		sqlite
			.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, ?, ?, ?, ?)")
			.run(row.id, row.deploymentStatus || "ready", row.orderId || "", row.claimedAt || 0, 0);
	}
	if (orderRow) {
		sqlite
			.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, ?, ?, ?)")
			.run(orderRow.id, orderRow.status, orderRow.createdAt, orderRow.deviceId || "");
	}
	const db = {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() { const info = sqlite.prepare(sql).run(...stmt.params); return { success: true, meta: { changes: Number(info.changes) } }; },
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try { const out = []; for (const s of statements) out.push(await s.run()); sqlite.exec("COMMIT"); return out; } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
		},
	};
	const data = new Map(Object.entries(kvSeed));
	const kv = {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	if (resend) env.RESEND_API_KEY = "test";
	return { env, kv, sqlite, data };
}

const adminBase = () => ({
	["s:test"]: JSON.stringify({ user: "test", exp: Date.now() + 600000 }),
	["u:test"]: JSON.stringify({ name: "test", role: "rent_admin" }),
});

const adminPost = (env, path, body) => handleRentAdmin(new Request("https://x.test/api/admin/rent/" + path, {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
	body: JSON.stringify(body),
}), env);

/** 下单即认领了设备、但客户超过 2 小时没付款的现场。 */
function staleHoldEnv(extra = {}) {
	const now = Date.now();
	const createdAt = now - 3 * HOUR;
	const kvSeed = {
		...adminBase(),
		["ord:" + ORDER]: JSON.stringify({
			id: ORDER, name: "客户", contact: "微信", email: "buyer@example.test",
			status: "pending", months: 1, plan: "none:1", planName: "裸机",
			amount: 899, baseAmount: 899, discount: 0, createdAt,
			deviceId: DEVICE, deviceTokenHash: "stale-hash",
		}),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: "device-hash", orderId: ORDER, claimedAt: createdAt, assignments: [{ orderId: ORDER, at: createdAt }] }),
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }),
		...extra.kvSeed,
	};
	return makeEnv({
		kvSeed,
		deviceRows: [{ id: DEVICE, orderId: ORDER, claimedAt: createdAt }],
		orderRow: { id: ORDER, status: "pending", createdAt, deviceId: DEVICE },
		resend: extra.resend === true,
	});
}

test("滞留释放：清掉 KV 上的 deviceId、退回 reserved，并写 holdReleasedAt", async () => {
	const now = Date.now();
	const { env, kv, sqlite } = staleHoldEnv();
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)").run(DEVICE, ORDER, now - 3 * HOUR);

	const result = await releaseStaleHolds(env, { now });
	assert.equal(result.released, 1);

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.deviceId, "", "必须清掉 deviceId：否则客户再付款会去接管一台已经被别人拿走的机器");
	assert.equal(order.deviceTokenHash, "", "旧 token 不能留在订单上（付款后的绑定校验会误判）");
	assert.equal(order.status, "reserved", "设备已收回、订单还没付款：应退回待分配状态");
	assert.ok(order.holdReleasedAt > 0, "滞留释放要留独立时间戳，表示「设备收回但订单还活着」");

	const row = sqlite.prepare("SELECT status, device_id FROM orders WHERE id = ?").get(ORDER);
	assert.equal(row.device_id, "");
	assert.equal(row.status, "reserved", "D1 订单行也要退回 reserved，才能被「确认到账」重新分配");
});

test("P0-1 e2e：滞留释放 → 客户付款确认 → 重新分配 → 交付能完成（旧行为 409）", async () => {
	const now = Date.now();
	const { env, kv } = staleHoldEnv();
	env.RENT_DB.sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)").run(DEVICE, ORDER, now - 3 * HOUR);

	// 1) cron 先把没付款的设备收回
	const released = await releaseStaleHolds(env, { now });
	assert.equal(released.released, 1);
	// 这一刻 releasedAt 有值 —— 旧代码的交付闸门会在这里永久 409
	assert.ok(JSON.parse(kv.data.get("ord:" + ORDER)).releasedAt > 0);

	// 2) 客户事后付款，后台点「确认到账」
	const res = await adminPost(env, "paid", { id: ORDER, status: "paid" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.autoDelivered, true);
	assert.equal(body.deviceId, DEVICE, "确认到账要重新分配设备");
	assert.equal(body.deliveryStarted, true, "确认到账后要真的把交付任务发起起来");

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "paid");
	assert.equal(order.deviceId, DEVICE);
	assert.equal(order.releasedAt, 0, "客户已经付款：滞留释放的兼容标记必须清掉，否则交付/到期/续期都会当成已终结");
	assert.ok(order.holdReleasedAt > 0, "历史事实（设备被收回过）保留");

	const row = env.RENT_DB.sqlite.prepare("SELECT status, device_id, released_at FROM orders WHERE id = ?").get(ORDER);
	assert.equal(row.status, "paid");
	assert.equal(row.device_id, DEVICE);
	assert.equal(row.released_at, 0, "D1 的 released_at 要归零，对账才查得到这单");

	// 3) 设备跑完客户隔离重置并回传凭据 —— 旧行为在这里被 releasedAt 永久 409
	const dly = JSON.parse(kv.data.get("dly:" + DEVICE));
	assert.equal(dly.state, "pending");
	const reset = await recordReset(kv, DEVICE, { deliveryId: dly.id, passed: true });
	assert.equal(reset.ok, true, JSON.stringify(reset));
	const delivery = await completeDelivery(kv, DEVICE, dly.id, { assistId: "A1", code: "123456" });
	assert.equal(delivery.ok, true, "滞留释放后客户付款的订单必须能完成交付，实际：" + JSON.stringify(delivery));
	const delivered = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(delivered.uuPass, "123456");
	assert.equal(delivered.deliveryState, "done");
});

test("交付闸门：滞留释放留下的 releasedAt 不再挡交付（真终态才挡）", async () => {
	const now = Date.now();
	const deliveryId = "b".repeat(16);
	const kv = staleHoldEnv().kv; // 只借它的 KV 形状
	const data = kv.data;
	data.set("ord:" + ORDER, JSON.stringify({
		id: ORDER, name: "客户", email: "buyer@example.test", status: "paid", months: 1,
		deviceId: DEVICE, deliveredAt: now - HOUR, expiresAt: now + 30 * 24 * HOUR,
		deliveryId, deliveryState: "pending",
		// 滞留释放的两个标记同时存在：订单已经被客户重新付款
		releasedAt: now - 2 * HOUR,
		holdReleasedAt: now - 2 * HOUR,
	}));
	data.set("dev:" + DEVICE, JSON.stringify({ tokenHash: "h", orderId: ORDER, assignments: [] }));
	data.set("dly:" + DEVICE, JSON.stringify({ id: deliveryId, orderId: ORDER, deviceId: DEVICE, state: "pending", at: now - HOUR, resetRequiredAt: now - HOUR }));
	data.set("rst:" + DEVICE, JSON.stringify({ deviceId: DEVICE, deliveryId, ok: true, at: now - 1000, items: [] }));

	const result = await completeDelivery(kv, DEVICE, deliveryId, { assistId: "A2", code: "654321" });
	assert.equal(result.ok, true, "滞留释放不是订单终态，不能挡交付，实际：" + JSON.stringify(result));
	assert.equal(result.order.uuPass, "654321");
});

test("交付闸门：真正的到期释放（releasedAt 没有 holdReleasedAt）仍然 409", async () => {
	const now = Date.now();
	const deliveryId = "c".repeat(16);
	const { env, kv } = staleHoldEnv();
	const data = kv.data;
	data.set("ord:" + ORDER, JSON.stringify({
		id: ORDER, name: "客户", email: "buyer@example.test", status: "paid", months: 1,
		deviceId: DEVICE, deliveredAt: now - 40 * 24 * HOUR, expiresAt: now - 24 * HOUR,
		deliveryId, deliveryState: "pending",
		releasedAt: now - HOUR,
		credentialsRevokedAt: now - HOUR,
	}));
	data.set("dly:" + DEVICE, JSON.stringify({ id: deliveryId, orderId: ORDER, deviceId: DEVICE, state: "pending", at: now - HOUR, resetRequiredAt: now - HOUR }));
	data.set("rst:" + DEVICE, JSON.stringify({ deviceId: DEVICE, deliveryId, ok: true, at: now - 1000, items: [] }));
	void env;

	const result = await completeDelivery(kv, DEVICE, deliveryId, { assistId: "A3", code: "111111" });
	assert.equal(result.ok, false);
	assert.equal(result.status, 409);
});

test("P1-C：已到账但没分到机器时，D1 订单行也要标成 paid（preflight 才查得到）", async () => {
	const now = Date.now();
	const { env, kv, sqlite } = makeEnv({
		kvSeed: {
			...adminBase(),
			["ord:" + ORDER]: JSON.stringify({
				id: ORDER, name: "客户", email: "buyer@example.test", status: "reserved",
				months: 1, plan: "none:1", planName: "裸机", amount: 899, createdAt: now - HOUR,
			}),
		},
		// 唯一一台机器还在待部署：自动分配必然失败
		deviceRows: [{ id: DEVICE, deploymentStatus: "pending_deployment" }],
		orderRow: { id: ORDER, status: "reserved", createdAt: now - HOUR, deviceId: "" },
	});

	const res = await adminPost(env, "paid", { id: ORDER, status: "paid" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.manualActionRequired, true);

	const row = sqlite.prepare("SELECT status, device_id FROM orders WHERE id = ?").get(ORDER);
	assert.equal(row.status, "paid", "D1 订单行必须回写 paid，否则巡检/对账永远查不出「收了钱没机器」");
	assert.equal(row.device_id, "");

	const report = await preflight(env);
	assert.equal(report.ok, true);
	const paidItem = report.items.find((item) => item.key === "paid");
	assert.equal(paidItem.status, "fail", "preflight 必须把这单报成「已到账但没有机器」");
	assert.match(paidItem.detail, /1 单/);
	void kv;
});

test("P1-B：预绑定设备准备失败也要发 P1 告警（标题带订单号与原因）", async (t) => {
	const sent = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		sent.push(String(init && init.body));
		return new Response("{}", { status: 200 });
	});
	t.mock.method(console, "log", () => {});

	const now = Date.now();
	const { env } = makeEnv({
		kvSeed: {
			...adminBase(),
			["ord:" + ORDER]: JSON.stringify({
				id: ORDER, name: "客户", email: "buyer@example.test", status: "pending",
				months: 1, plan: "none:1", planName: "裸机", amount: 899, createdAt: now - HOUR,
				deviceId: DEVICE,
			}),
			// 设备记录存在但还没下发 token：预绑定分配必然失败
			["dev:" + DEVICE]: JSON.stringify({ orderId: "", tokenHash: "" }),
		},
		deviceRows: [{ id: DEVICE, orderId: ORDER }],
		orderRow: { id: ORDER, status: "pending", createdAt: now - HOUR, deviceId: DEVICE },
		resend: true,
	});

	const res = await adminPost(env, "paid", { id: ORDER, status: "paid" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.manualActionRequired, true);
	assert.match(body.message, /设备还没有下发 token/);

	const alert = sent.find((payload) => /分配失败/.test(payload));
	assert.ok(alert, "预绑定失败必须发告警，实际发出 " + sent.length + " 封邮件请求");
	assert.match(alert, new RegExp(ORDER), "告警里要有订单号");
	assert.match(alert, /设备还没有下发 token/, "告警里要有失败原因");
});
