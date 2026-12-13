import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";

// 下单时如果是「预定单」（没有 ready 空闲设备），优惠码故意不核销，等真正成交再核。
// 但「确认到账」这条路径以前没有补核销 → 一次性优惠码可以被无限次用在预定单上。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const CODE = "XMAS537G";

function makeEnv({ used = 0 } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	// 故意不放 ready 设备：确认到账会走「分配失败」分支，但优惠码核销必须照样发生
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac601', 'pending_deployment', '', 0)").run();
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
	const data = new Map([
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 })],
		["u:admin", JSON.stringify({ name: "admin", role: "admin" })],
		["ord:" + ORDER, JSON.stringify({
			id: ORDER, name: "客户", email: "buyer@example.test", contact: "微信",
			status: "reserved", reservedAt: Date.now(), months: 1, amount: 1460, baseAmount: 1559,
			discount: 99, code: CODE, plan: "claude:max:1", planName: "Claude Max · 1 个月",
			deviceId: "", expiresAt: 0, createdAt: Date.now(),
		})],
		["promo:" + CODE, JSON.stringify({ code: CODE, kind: "fixed", value: 99, maxUses: 1, used, active: true })],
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
	return { env: { STATS: kv, KV: kv, RENT_DB: db, RESEND_API_KEY: "test", ALERT_EMAIL: "owner@example.test" }, kv };
}

const confirmPaid = (env) => handleRentAdmin(new Request("https://example.com/api/admin/rent/paid", {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
	body: JSON.stringify({ id: ORDER, status: "paid" }),
}), env);

test("预定单到账时补核销优惠码：used+1，并在订单上留痕", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	t.mock.method(console, "log", () => {});
	const { env, kv } = makeEnv({ used: 0 });
	const res = await confirmPaid(env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const promo = JSON.parse(kv.data.get("promo:" + CODE));
	assert.equal(promo.used, 1, "优惠码必须真的被核销一次");
	assert.ok(promo.lastUsedAt > 0);
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.ok(order.promoConsumedAt > 0, "订单上要留痕，避免重复核销");
});

test("重复点「确认到账」不会把优惠码核销两次", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	t.mock.method(console, "log", () => {});
	const { env, kv } = makeEnv({ used: 0 });
	await confirmPaid(env);
	await confirmPaid(env);
	const promo = JSON.parse(kv.data.get("promo:" + CODE));
	assert.equal(promo.used, 1);
});

test("下单时已经核销过（非预定单）的订单，到账时不再重复核销", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	t.mock.method(console, "log", () => {});
	const { env, kv } = makeEnv({ used: 1 });
	await confirmPaid(env);
	const promo = JSON.parse(kv.data.get("promo:" + CODE));
	assert.equal(promo.used, 1, "非预定单下单时已核销，到账不该再加一次");
});
