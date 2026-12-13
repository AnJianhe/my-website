import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";

// 全链路：下单（D1 认领设备）→ 确认到账（补到期 + 发起交付）→ 设备侧先重置再回传凭据 → 客户查单拿到凭据。
// 这条链以前在第二步就断了：订单带着 deviceId，付款时被当成「已经分配过」直接返回，交付从未发起。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const DEVICE = "mac601";
const TOKEN = "a".repeat(64);

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	const db = {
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
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) } },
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
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', '', 0)").run(DEVICE);
	return db;
}

function makeKv(seed) {
	const data = new Map(Object.entries(seed));
	return {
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
}

async function sha256(text) {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...bytes].map((v) => v.toString(16).padStart(2, "0")).join("");
}

test("下单→付款→重置→交付→客户拿到凭据，整条链走通", async (t) => {
	const mails = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		mails.push(JSON.parse(init.body));
		return new Response("{}", { status: 200 });
	});
	t.mock.method(console, "log", () => {});

	const d1 = makeD1();
	const kv = makeKv({
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: await sha256(TOKEN), orderId: "" }),
		["s:test"]: JSON.stringify({ user: "test", exp: Date.now() + 600000 }),
		["u:test"]: JSON.stringify({ name: "test", role: "rent_admin" }),
	});
	const env = { KV: kv, STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test", MAIL_FROM: "a@example.test" };

	// 1) 下单：有货，D1 认领设备
	const created = await handleRentApi(new Request("https://x.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "客户甲", contact: "13800138000", email: "buyer@example.test", platform: "none", tier: "", months: 1, startDate: "2026-12-23" }),
	}), env);
	const createdBody = await created.json();
	assert.equal(created.status, 200, JSON.stringify(createdBody));
	assert.equal(createdBody.reserved, false, "有机器时不应落预定");
	const orderNo = createdBody.orderNo;
	let order = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.equal(order.deviceId, DEVICE, "下单就应认领设备");
	assert.equal(order.deliveredAt || 0, 0, "还没付款，不该开始计租");

	// 2) 确认到账：应补到期时间并真的发起交付
	const paid = await handleRentAdmin(new Request("https://x.test/api/admin/rent/paid", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
		body: JSON.stringify({ id: orderNo, status: "paid" }),
	}), env);
	const paidBody = await paid.json();
	assert.equal(paid.status, 200, JSON.stringify(paidBody));
	assert.equal(paidBody.autoDelivered, true);
	assert.equal(paidBody.deliveryStarted, true, "付款后必须真的发起交付");
	order = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.ok(order.deliveredAt > 0, "要写交付时间");
	assert.ok(order.expiresAt > order.deliveredAt, "要算出到期时间");
	assert.equal(order.deliveryState, "pending");
	const delivery = JSON.parse(kv.data.get("dly:" + DEVICE));
	assert.equal(delivery.orderId, orderNo);

	// 3) 设备侧：先上报隔离重置（交付闸门要求），再回传 UU 凭据
	const reset = await handleRentApi(new Request("https://x.test/rent/api/device/reset", {
		method: "POST",
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify({ deviceId: DEVICE, deliveryId: delivery.id, passed: true, items: ["已清空用户目录"], agentVersion: "3" }),
	}), env);
	assert.equal(reset.status, 200, await reset.text());

	const reported = await handleRentApi(new Request("https://x.test/rent/api/device/delivery", {
		method: "POST",
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify({ deviceId: DEVICE, deliveryId: delivery.id, assistId: "123456789", code: "888888" }),
	}), env);
	assert.equal(reported.status, 200, await reported.text());
	order = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.equal(order.uuCode, "123456789");
	assert.equal(order.deliveryState, "done");

	// 4) 客户凭邮箱验证码查单，应能拿到连接凭据
	const otpSent = await handleRentApi(new Request("https://x.test/rent/api/order/otp", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ no: orderNo, email: "buyer@example.test" }),
	}), env);
	assert.equal(otpSent.status, 200, await otpSent.text());
	const mail = mails.find((m) => /验证码/.test(m.subject || ""));
	assert.ok(mail, "应发出查单验证码邮件");
	const code = /(\d{6})/.exec(mail.subject + mail.text)[1];
	const queried = await handleRentApi(new Request("https://x.test/rent/api/order/otp-verify", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ no: orderNo, email: "buyer@example.test", code }),
	}), env);
	const queriedBody = await queried.json();
	assert.equal(queried.status, 200, JSON.stringify(queriedBody));
	assert.equal(queriedBody.uuCode, "123456789", "客户应看到设备码");
	assert.equal(queriedBody.uuPass, "888888", "客户应看到验证码");
});
