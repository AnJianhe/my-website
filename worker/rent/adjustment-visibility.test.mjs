import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";

// 补偿天数、退款资格、待清理状态：写进订单之后必须「人看得见」，
// 否则规则只在代码里存在，客户和后台都不知道发生过什么。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const EMAIL = "buyer@example.test";
const CODE = "123456";
const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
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

function makeEnv(orderExtra = {}) {
	const order = {
		id: ORDER, name: "客户", email: EMAIL, status: "paid", amount: 1460, months: 1,
		deviceId: "", deliveredAt: 1797000000000, expiresAt: 1797025920000,
		uuCode: "", uuPass: "", ...orderExtra,
	};
	const data = new Map([
		["ord:" + ORDER, JSON.stringify(order)],
		["otp:" + ORDER, JSON.stringify({ hash: sha256(ORDER + ":" + CODE), tries: 0, exp: Date.now() + 600000 })],
	]);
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
	return { env: { KV: kv, STATS: kv, RENT_DB: makeD1(), RESEND_API_KEY: "test" }, kv };
}

test("客户查单能看到补偿天数、退款资格和待清理状态", async () => {
	const { env } = makeEnv({
		compensation: { days: 1, hours: 13, reason: "late-confirm", at: 1 },
		refundEligibleAt: 2,
		resetPending: true,
		releasedAt: 3,
	});
	const res = await handleRentApi(new Request("https://x.test/rent/api/order/otp-verify", {
		method: "POST",
		headers: { "content-type": "application/json", origin: "https://x.test" },
		body: JSON.stringify({ no: ORDER, code: CODE }),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.compensationDays, 1);
	assert.equal(body.refundEligible, true);
	assert.equal(body.resetPending, true);
	assert.equal(body.releasedAt, 3);
	// 凭据不能被这几条顺出来
	assert.equal(body.uuCode, undefined);
});

test("没有补偿的订单不会平白多出提示", async () => {
	const { env } = makeEnv();
	const res = await handleRentApi(new Request("https://x.test/rent/api/order/otp-verify", {
		method: "POST",
		headers: { "content-type": "application/json", origin: "https://x.test" },
		body: JSON.stringify({ no: ORDER, code: CODE }),
	}), env);
	const body = await res.json();
	assert.equal(body.compensationDays, 0);
	assert.equal(body.refundEligible, false);
	assert.equal(body.resetPending, false);
});

test("后台导出带着补偿/退款/待清理字段", async () => {
	const { env } = makeEnv({
		compensation: { days: 1, hours: 30 },
		refundEligibleAt: 2,
		resetPending: true,
		resetPendingReason: "expired",
		credentialsRevokedAt: 4,
	});
	env.STATS.data.set("s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 }));
	env.STATS.data.set("u:admin", JSON.stringify({ name: "admin", role: "admin" }));
	const res = await handleRentAdmin(new Request("https://example.com/api/admin/rent/export", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify({ id: ORDER }),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.data.compensationDays, 1);
	assert.equal(body.data.compensationHours, 30);
	assert.equal(body.data.refundEligibleAt, 2);
	assert.equal(body.data.resetPending, true);
	assert.equal(body.data.resetPendingReason, "expired");
	assert.equal(body.data.credentialsRevokedAt, 4);
});

test("后台订单卡片和客户页都真的把这些状态画出来", () => {
	const admin = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");
	assert.match(admin, /补 ' \+ escape\(String\(Number\(o\.compensation\.days\)\)\) \+ ' 天/);
	assert.match(admin, /可退款/);
	assert.match(admin, /待清理/);
	const rent = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
	assert.match(rent, /已按协议补偿 /);
	assert.match(rent, /按协议你可以要求退款/);
	assert.match(rent, /机器已回收，数据会在下次交付前清空/);
});
