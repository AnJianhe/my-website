import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";

// 新 P1 回归：下单的 D1 认领必须先排除「挂着 UU 换新凭据待办」的设备，
// 否则新单占用待办机后，心跳/rotate 确认会被 D1 归属挡住，付款后既交不出又清不掉。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const TOKEN = "b".repeat(64);
const sha256 = (t) => createHash("sha256").update(String(t)).digest("hex");

function makeEnv() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac601', 'ready', '', 0)").run();
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac602', 'ready', '', 0)").run();
	const db = {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql, params: [],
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
	const data = new Map([
		["rent:inventory:mac601", JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" })],
		["rent:inventory:mac602", JSON.stringify({ deviceId: "mac602", deploymentStatus: "ready" })],
		["dev:mac601", JSON.stringify({ tokenHash: sha256(TOKEN), orderId: "", uuRotatePending: { orderId: "1111111111111111", reason: "expired", at: 1 } })],
		["dev:mac602", JSON.stringify({ tokenHash: sha256(TOKEN), orderId: "" })],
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
	return { env: { KV: kv, STATS: kv, RENT_DB: db, ctx: { waitUntil() {} } }, kv, sqlite };
}

test("下单认领跳过挂着换新凭据待办的设备，改认领正常设备", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(console, "error", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const { env, kv, sqlite } = makeEnv();
	const res = await handleRentApi(new Request("https://x.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "客户甲", contact: "13800138000", email: "buyer@example.test", platform: "claude", tier: "max", months: 6, startDate: "2026-12-15" }),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.reserved, false, "还有一台正常设备时应能直接成交");
	const order = JSON.parse(kv.data.get("ord:" + body.orderNo));
	assert.equal(order.deviceId, "mac602", "不能认领挂着换新凭据待办的 mac601");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, "", "待办设备必须保持空闲等轮换确认");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id='mac602'").get().order_id, body.orderNo);
});

test("所有 ready 设备都在等换新凭据时，下单转为预定单而不占用待办设备", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(console, "error", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const { env, kv, sqlite } = makeEnv();
	// 第二台也挂上待办
	kv.data.set("dev:mac602", JSON.stringify({ tokenHash: sha256(TOKEN), orderId: "", uuRotatePending: { orderId: "2222222222222222", reason: "finished", at: 2 } }));
	const res = await handleRentApi(new Request("https://x.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "客户乙", contact: "13800138001", email: "buyer2@example.test", platform: "claude", tier: "max", months: 6, startDate: "2026-12-15" }),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.reserved, true, "没有可分配设备时落预定单");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE order_id <> ''").get().n, 0, "不能占用任何待办设备");
});
