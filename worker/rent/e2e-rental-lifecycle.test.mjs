import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";
import { releaseExpiredRentals } from "./expiry-d1.js";

// 整条租期生命周期（这才是「跑通」的定义）：
//   下单 → 确认到账 → 自动分配 → 代理先重置 → 回传 UU 凭据 → 客户拿到
//   → 租期结束/客户自助退租 → 凭据作废、设备回池、标记待清理
//   → 下一单交付前必须重新过重置闸门（不重置就发不出凭据）
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const DEVICE = "mac601";
const TOKEN = "b".repeat(64);
const HOUR = 3600000;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', '', 0)").run(DEVICE);
	return {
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
			try {
				const out = [];
				for (const statement of statements) out.push(await statement.run());
				sqlite.exec("COMMIT");
				return out;
			} catch (error) { sqlite.exec("ROLLBACK"); throw error; }
		},
	};
}

function makeEnv(d1, extra = {}) {
	const data = new Map(Object.entries({
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: sha256(TOKEN), orderId: "" }),
		["s:test"]: JSON.stringify({ user: "test", exp: Date.now() + 600000 }),
		["u:test"]: JSON.stringify({ name: "test", role: "rent_admin" }),
		...extra,
	}));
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
	return { env: { KV: kv, STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test", MAIL_FROM: "a@example.test" }, kv };
}

const json = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function createAndPay(env, kv, mails) {
	const created = await handleRentApi(new Request("https://x.test/rent/api/order", json({
		name: "客户", contact: "13800138000", email: "buyer@example.test",
		platform: "none", tier: "", months: 1, startDate: "2026-12-23",
	})), env);
	const createdBody = await created.json();
	assert.equal(created.status, 200, JSON.stringify(createdBody));
	const orderNo = createdBody.orderNo;
	const paid = await handleRentAdmin(new Request("https://x.test/api/admin/rent/paid", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
		body: JSON.stringify({ id: orderNo, status: "paid" }),
	}), env);
	const paidBody = await paid.json();
	assert.equal(paid.status, 200, JSON.stringify(paidBody));
	assert.equal(paidBody.deliveryStarted, true, "付款后必须真的发起交付");
	const delivery = JSON.parse(kv.data.get("dly:" + DEVICE));
	assert.equal(delivery.orderId, orderNo);
	return { orderNo, delivery };
}

const devicePost = (path, body) => new Request("https://x.test/rent/api/device/" + path, {
	method: "POST",
	headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
	body: JSON.stringify({ deviceId: DEVICE, ...body }),
});

// 到期/退租后设备会挂上「换新 UU 验证码」待办；下一单分配会等它完成，
// 真实流程里是代理在心跳里调 reset-code 后回 /device/rotate。测试里直接模拟这个确认。
const finishRotation = async (env) => {
	const res = await handleRentApi(devicePost("rotate", { rotated: true }), env);
	assert.equal(res.status, 200, await res.text());
};

test("交付 → 到期回收作废凭据 → 下一单不重新重置就发不出凭据", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	t.mock.method(console, "log", () => {});
	const dismissed = [];
	t.mock.method(console, "error", () => {});

	const d1 = makeD1();
	const { env, kv } = makeEnv(d1);
	const mails = dismissed;

	const { orderNo, delivery } = await createAndPay(env, kv, mails);

	// 代理按顺序：先重置，再回传凭据
	assert.equal((await handleRentApi(devicePost("reset", { deliveryId: delivery.id, passed: true, items: ["清空用户目录"] }), env)).status, 200);
	assert.equal((await handleRentApi(devicePost("delivery", { deliveryId: delivery.id, assistId: "assist-1", code: "111111" }), env)).status, 200);
	let order = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.equal(order.uuPass, "111111");
	assert.equal(order.deliveryState, "done");

	// 租期结束（超过 24 小时宽限期）
	const past = Date.now() - 48 * HOUR;
	order.expiresAt = past;
	kv.data.set("ord:" + orderNo, JSON.stringify(order));
	d1.sqlite.prepare("UPDATE orders SET expires_at = ? WHERE id = ?").run(past, orderNo);
	const released = await releaseExpiredRentals(env, { now: Date.now() });
	assert.equal(released.released, 1, JSON.stringify(released));

	order = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.ok(order.releasedAt > 0, "要标记释放时间");
	assert.equal(order.uuCode, "", "到期后协助 ID 必须作废");
	assert.equal(order.uuPass, "", "到期后验证码必须作废");
	assert.equal(order.resetPending, true, "要标记待清理");
	assert.equal(kv.data.has("dly:" + DEVICE), false, "没走完的交付待办要清掉");
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).orderId, "", "设备要回池子");
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).uuRotatePending?.orderId, orderNo, "到期后要给设备挂换新凭据待办");
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "");
	// 真实流程：代理先完成 UU 换新并确认，设备才能分给下一单（防止旧待办刷掉新租客验证码）
	await finishRotation(env);

	// 下一单：交付闸门要求「这次交付之后」重新跑过重置
	const next = await createAndPay(env, kv, mails);
	const premature = await handleRentApi(devicePost("delivery", { deliveryId: next.delivery.id, assistId: "assist-2", code: "222222" }), env);
	assert.notEqual(premature.status, 200, "没重置就发凭据必须被拒");
	const prematureBody = await premature.json();
	assert.match(prematureBody.error, /重置/, "拒绝理由要说清是没重置");

	// 代理补跑重置后放行，新客户的凭据落进新订单（不会串到上一单）
	assert.equal((await handleRentApi(devicePost("reset", { deliveryId: next.delivery.id, passed: true, items: ["清空用户目录"] }), env)).status, 200);
	const ok = await handleRentApi(devicePost("delivery", { deliveryId: next.delivery.id, assistId: "assist-2", code: "222222" }), env);
	assert.equal(ok.status, 200, await ok.text());
	const nextOrder = JSON.parse(kv.data.get("ord:" + next.orderNo));
	assert.equal(nextOrder.uuPass, "222222");
	const oldOrder = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.equal(oldOrder.uuPass, "", "上一单不能又被写回凭据");
	assert.equal(oldOrder.resetPending, false, "整机已经清过了，上一单的「待清理」旗子要收掉");
	assert.ok(oldOrder.resetClearedAt > 0);
});

test("客户自助退租：设备立即回池、凭据立刻失效、下一单重新过闸门", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	t.mock.method(console, "log", () => {});

	const d1 = makeD1();
	const { env, kv } = makeEnv(d1);
	const { orderNo, delivery } = await createAndPay(env, kv);

	assert.equal((await handleRentApi(devicePost("reset", { deliveryId: delivery.id, passed: true, items: ["清空用户目录"] }), env)).status, 200);
	assert.equal((await handleRentApi(devicePost("delivery", { deliveryId: delivery.id, assistId: "assist-9", code: "999999" }), env)).status, 200);

	// 客户验证邮箱拿到票据后点「我用完了」
	const ticket = "c".repeat(32);
	kv.data.set("tkt-v2:" + orderNo, JSON.stringify({ hash: sha256(ticket), emailHash: sha256("buyer@example.test"), exp: Date.now() + 600000 }));
	const finished = await handleRentApi(new Request("https://x.test/rent/api/order/finish", json({ no: orderNo, ticket })), env);
	const finishedBody = await finished.json();
	assert.equal(finished.status, 200, JSON.stringify(finishedBody));
	assert.equal(finishedBody.ok, true);

	const order = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.ok(order.finishedAt > 0);
	assert.equal(order.finishedBy, "customer");
	assert.equal(order.resetPending, true);
	assert.equal(order.uuCode, "");
	assert.equal(order.uuPass, "");
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).orderId, "");
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).uuRotatePending?.orderId, orderNo, "退租后要挂换新凭据待办");
	assert.equal(kv.data.has("dly:" + DEVICE), false);

	// 重复点不会把状态搞乱
	const again = await (await handleRentApi(new Request("https://x.test/rent/api/order/finish", json({ no: orderNo, ticket })), env)).json();
	assert.equal(again.ok, true);
	await finishRotation(env);
	assert.equal(again.duplicate, true);

	// 下一单：仍然必须先重置
	const next = await createAndPay(env, kv);
	const premature = await handleRentApi(devicePost("delivery", { deliveryId: next.delivery.id, assistId: "assist-10", code: "101010" }), env);
	assert.notEqual(premature.status, 200);
	assert.equal((await handleRentApi(devicePost("reset", { deliveryId: next.delivery.id, passed: true, items: ["清空用户目录"] }), env)).status, 200);
	const ok = await handleRentApi(devicePost("delivery", { deliveryId: next.delivery.id, assistId: "assist-10", code: "101010" }), env);
	assert.equal(ok.status, 200, await ok.text());
	// 新客户已经拿到机器：上一单（客户自助退租那单）的「待清理」旗子应当被收掉
	const finishedOrder = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.equal(finishedOrder.resetPending, false);
	assert.ok(finishedOrder.resetClearedAt > 0, "要记下是哪次交付清掉的");
});
