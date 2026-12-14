import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";

// 协议写了「已确认定金在交付核对时抵扣，尾款以核对结果为准」，但页面以前只显示全额：
// 客户按全额扫码就会多付。这里把「尾款 = 订单金额 − 已确认定金」做进查单响应与后台列表。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const EMAIL = "buyer@example.test";
const CODE = "123456";
const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

function makeEnv(orderExtra = {}, depositRecord = null) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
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
			try { const out = []; for (const s of statements) out.push(await s.run()); sqlite.exec("COMMIT"); return out; } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
		},
	};
	const order = {
		id: ORDER, name: "客户", email: EMAIL, contact: "微信", status: "reserved",
		amount: 1460, months: 1, plan: "claude:max:1", planName: "Claude Max · 1 个月",
		deviceId: "", expiresAt: 0, createdAt: 1, ...orderExtra,
	};
	const data = new Map([
		["ord:" + ORDER, JSON.stringify(order)],
		["otp:" + ORDER, JSON.stringify({ hash: sha256(ORDER + ":" + CODE), tries: 0, exp: Date.now() + 600000 })],
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 })],
		["u:admin", JSON.stringify({ name: "admin", role: "admin" })],
	]);
	if (depositRecord) data.set("deposit:" + ORDER, JSON.stringify(depositRecord));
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
	return { env: { KV: kv, STATS: kv, RENT_DB: db, RESEND_API_KEY: "test" }, kv };
}

const lookup = (env) => handleRentApi(new Request("https://x.test/rent/api/order/otp-verify", {
	method: "POST",
	headers: { "content-type": "application/json", origin: "https://x.test" },
	body: JSON.stringify({ no: ORDER, code: CODE }),
}), env);

const confirmedDeposit = { orderId: ORDER, amount: 199, orderAmount: 1460, status: "confirmed", confirmedAt: 1 };

test("定金已人工确认：查单返回已确认定金与尾款（1460 − 199 = 1261）", async () => {
	const { env } = makeEnv({}, confirmedDeposit);
	const back = await lookup(env);
	const body = await back.json();
	assert.equal(back.status, 200, JSON.stringify(body));
	assert.equal(body.depositConfirmed, 199);
	assert.equal(body.balanceDue, 1261);
});

test("没有定金 / 定金只是待核对：尾款仍是全额", async () => {
	const { env: e1 } = makeEnv({});
	const b1 = await (await lookup(e1)).json();
	assert.equal(b1.depositConfirmed, 0);
	assert.equal(b1.balanceDue, 1460);

	const { env: e2 } = makeEnv({}, { ...confirmedDeposit, status: "pending_review", confirmedAt: 0 });
	const b2 = await (await lookup(e2)).json();
	assert.equal(b2.depositConfirmed, 0, "截图待核对不算数");
	assert.equal(b2.balanceDue, 1460);
});

test("订单已到账：尾款为 0", async () => {
	const { env } = makeEnv({ status: "paid" }, { ...confirmedDeposit, status: "applied" });
	const body = await (await lookup(env)).json();
	assert.equal(body.depositConfirmed, 199);
	assert.equal(body.balanceDue, 0);
});

test("后台订单列表给未到账单子附上已确认定金与尾款", async () => {
	const { env } = makeEnv({}, confirmedDeposit);
	const res = await handleRentAdmin(new Request("https://example.com/api/admin/rent/orders", {
		headers: { cookie: "sid=test" },
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const order = body.orders.find((o) => o.id === ORDER);
	assert.equal(order.depositConfirmed, 199);
	assert.equal(order.balanceDue, 1261);
});

test("后台导出也带定金与尾款字段", async () => {
	const { env } = makeEnv({}, confirmedDeposit);
	const res = await handleRentAdmin(new Request("https://example.com/api/admin/rent/export", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify({ id: ORDER }),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.data.depositConfirmed, 199);
	assert.equal(body.data.balanceDue, 1261);
});

test("客户页与后台页都把尾款显示出来", () => {
	const rent = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
	const admin = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");
	assert.match(rent, /尾款：¥/);
	assert.match(rent, /已确认定金 ¥/);
	assert.match(admin, /oc-meta-row"><dt>尾款<\/dt>/);
});
