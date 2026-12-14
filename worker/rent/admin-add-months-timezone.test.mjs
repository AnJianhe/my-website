import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";

// P2：admin.js 的 addMonths 曾按 UTC+9（首尔）算月，与全站北京 UTC+8 不一致。
// 通过后台「续期」验证：跨月末的交付时刻两种口径会差好几天。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";

function makeEnv() {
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
	// 到期时刻放在 2027-02-28 23:30（北京时间）：+1 个月应是 2027-03-28 23:30（北京）。
	// 旧的首尔口径会把它看成 2027-03-01 00:30，再加一个月得到 2027-03-31 23:30（北京）—— 差 3 天。
	const expiresAt = Date.parse("2027-02-28T15:30:00Z");
	const order = {
		id: ORDER, name: "客户", email: "buyer@example.test", contact: "微信",
		status: "paid", months: 1, plan: "claude:max:1", planName: "Claude Max · 1 个月",
		amount: 1460, deviceId: "mac601", deviceTokenHash: "hash", expiresAt, deliveredAt: 1, createdAt: 1,
	};
	const data = new Map([
		["ord:" + ORDER, JSON.stringify(order)],
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 })],
		["u:admin", JSON.stringify({ name: "admin", role: "admin" })],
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
	return { env: { STATS: kv, KV: kv, RENT_DB: db }, kv };
}

test("后台续期按北京时间（UTC+8）算月：2027-02-28 23:30 起续 1 个月得 2027-03-28 23:30，不是首尔口径的 03-31", async () => {
	const { env, kv } = makeEnv();
	const res = await handleRentAdmin(new Request("https://example.com/api/admin/rent/renew", {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify({ id: ORDER, months: 1, requestId: "renew-req-0123456789" }),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.expiresAt, Date.parse("2027-03-28T15:30:00Z"));
	assert.notEqual(order.expiresAt, Date.parse("2027-03-31T15:30:00Z"));
});
