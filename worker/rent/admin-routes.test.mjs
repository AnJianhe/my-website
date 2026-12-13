import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";

// 三个「不对应具体订单」的后台动作：检查漂移 / 立即到期释放 / 同步设备台账到 D1。
// 它们以前排在「缺少有效订单号」的守卫后面，前端又都是空 body 调用 →
// 线上点这三个按钮只会得到 400「缺少有效订单号」，功能等于全坏。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

function makeEnv() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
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
		["rent:inventory:mac601", JSON.stringify({ deviceId: "mac601", deploymentStatus: "pending_deployment" })],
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
	return { env: { STATS: kv, KV: kv, RENT_DB: db }, kv, sqlite };
}

function post(env, path, body = {}) {
	return handleRentAdmin(new Request("https://example.com/api/admin/rent/" + path, {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify(body),
	}), env);
}

test("空 body 调「检查漂移」→ 200，不再被订单号守卫挡成 400", async () => {
	const { env } = makeEnv();
	const res = await post(env, "drift");
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.ok("total" in body, "应返回对账结果");
});

test("空 body 调「立即检查到期」→ 200", async () => {
	const { env } = makeEnv();
	const res = await post(env, "expiry-release");
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.ok("released" in body);
});

test("空 body 调「同步到 D1」→ 200，且把设备写进 D1", async () => {
	const { env, sqlite } = makeEnv();
	const res = await post(env, "sync-devices-d1");
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	const row = sqlite.prepare("SELECT deployment_status FROM devices WHERE id=?").get("mac601");
	assert.ok(row, "设备应已同步进 D1");
});

test("这三个动作仍然要求 admin 角色（rent_admin 只读不了对账）", async () => {
	const { env, kv } = makeEnv();
	kv.data.set("u:admin", JSON.stringify({ name: "ops", role: "rent_admin" }));
	for (const path of ["drift", "expiry-release", "sync-devices-d1"]) {
		const res = await post(env, path);
		assert.equal(res.status, 403, path + " 应拒绝 rent_admin");
	}
});

test("真实存在订单号守卫的接口仍然会挡空 body（没有被改坏）", async () => {
	const { env } = makeEnv();
	const res = await post(env, "note", {});
	const body = await res.json();
	assert.equal(res.status, 400, JSON.stringify(body));
	assert.match(body.error, /订单号/);
});
