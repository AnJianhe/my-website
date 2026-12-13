import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";

// 下单幂等：同一个 requestId 重复提交（浏览器双击、响应丢失后重试）只能产生一个订单、
// 只占一台设备。之前没有幂等键，重试会再建一单、再占一台。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

function makeD1(deviceCount = 2) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	for (let i = 1; i <= deviceCount; i += 1) {
		sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', '', 0)").run(`mac60${i}`);
	}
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
	return db;
}

function makeEnv(deviceCount = 2) {
	const data = new Map();
	for (let i = 1; i <= deviceCount; i += 1) {
		data.set(`rent:inventory:mac60${i}`, JSON.stringify({ deviceId: `mac60${i}`, deploymentStatus: "ready" }));
		data.set(`dev:mac60${i}`, JSON.stringify({ tokenHash: "h", orderId: "" }));
	}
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
	const d1 = makeD1(deviceCount);
	return { env: { KV: kv, STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test" }, kv, d1 };
}

const body = (requestId) => ({
	name: "客户", contact: "13800138000", email: "buyer@example.test",
	platform: "none", tier: "", months: 1, startDate: "2026-12-23",
	...(requestId ? { requestId } : {}),
});

const post = (env, payload) => handleRentApi(new Request("https://x.test/rent/api/order", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(payload),
}), env);

test("同一个 requestId 重复提交只产生一个订单、只占一台设备", async () => {
	const { env, kv, d1 } = makeEnv();
	const rid = "req-" + "a".repeat(20);
	const first = await (await post(env, body(rid))).json();
	const second = await (await post(env, body(rid))).json();
	assert.equal(first.ok, true, JSON.stringify(first));
	assert.equal(second.ok, true, JSON.stringify(second));
	assert.equal(second.duplicate, true);
	assert.equal(second.orderNo, first.orderNo, "重复提交必须返回同一张订单");
	const orders = [...kv.data.keys()].filter((k) => k.startsWith("ord:"));
	assert.equal(orders.length, 1, "KV 里只能有一张订单");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE order_id <> ''").get().n, 1, "只能占一台设备");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 1);
});

test("不同 requestId 是两笔不同订单（幂等不能误伤正常下单）", async () => {
	const { env, kv } = makeEnv();
	const a = await (await post(env, body("req-" + "b".repeat(20)))).json();
	const b = await (await post(env, body("req-" + "c".repeat(20)))).json();
	assert.notEqual(a.orderNo, b.orderNo);
	assert.equal([...kv.data.keys()].filter((k) => k.startsWith("ord:")).length, 2);
});

test("没有 requestId 时行为与以前一致（老客户端不受影响）", async () => {
	const { env } = makeEnv();
	const a = await (await post(env, body())).json();
	const b = await (await post(env, body())).json();
	assert.equal(a.ok, true);
	assert.equal(b.ok, true);
	assert.notEqual(a.orderNo, b.orderNo);
});

test("非法 requestId 被忽略，不会写脏映射", async () => {
	const { env, kv } = makeEnv();
	const res = await (await post(env, body("短"))).json();
	assert.equal(res.ok, true);
	assert.equal([...kv.data.keys()].filter((k) => k.startsWith("req:")).length, 0);
});
