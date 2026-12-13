import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { enqueueOrder, leaveQueue, readQueue } from "./queue-d1.js";
import { forgetOrder } from "./d1-store.js";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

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
	return { env: { RENT_DB: db }, sqlite };
}

const A = "a".repeat(16);
const B = "b".repeat(16);
const C = "c".repeat(16);

test("按入队先后给出 1、2、3 的位置", async () => {
	const { env } = makeEnv();
	assert.deepEqual(await enqueueOrder(env, { orderId: A, at: 1000 }), { ok: true, position: 1, duplicate: false });
	assert.deepEqual(await enqueueOrder(env, { orderId: B, at: 2000 }), { ok: true, position: 2, duplicate: false });
	assert.deepEqual(await enqueueOrder(env, { orderId: C, at: 3000 }), { ok: true, position: 3, duplicate: false });
	const queue = await readQueue(env);
	assert.deepEqual(queue.map((q) => q.orderId), [A, B, C]);
	assert.deepEqual(queue.map((q) => q.position), [1, 2, 3]);
});

test("同一订单重复入队不会把排位往后推", async () => {
	const { env } = makeEnv();
	await enqueueOrder(env, { orderId: A, at: 1000 });
	await enqueueOrder(env, { orderId: B, at: 2000 });
	const again = await enqueueOrder(env, { orderId: A, at: 9000 });
	assert.equal(again.duplicate, true);
	assert.equal(again.position, 1);
	const queue = await readQueue(env);
	assert.deepEqual(queue.map((q) => q.orderId), [A, B]);
});

test("出队后其余人位置不变，新入队排到末尾", async () => {
	const { env } = makeEnv();
	await enqueueOrder(env, { orderId: A, at: 1000 });
	await enqueueOrder(env, { orderId: B, at: 2000 });
	await leaveQueue(env, A);
	const afterLeave = await readQueue(env);
	assert.deepEqual(afterLeave.map((q) => q.orderId), [B]);
	const next = await enqueueOrder(env, { orderId: C, at: 3000 });
	assert.equal(next.position, 3, "位置是递增的，不回收空位，避免和已发出的排位冲突");
});

test("非法订单号不入队", async () => {
	const { env } = makeEnv();
	assert.equal((await enqueueOrder(env, { orderId: "not-hex" })).ok, false);
	assert.deepEqual(await readQueue(env), []);
});

test("清理测试单时把排队行一起删掉", async () => {
	const { env, sqlite } = makeEnv();
	await enqueueOrder(env, { orderId: A, at: 1000 });
	sqlite.prepare("INSERT INTO orders (id, status, created_at) VALUES (?, 'reserved', ?)").run(A, 1000);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM queue").get().n, 1);
	await forgetOrder(env, A);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM queue").get().n, 0);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 0);
});

test("没有绑定 D1 时返回 null，调用方可以跳过", async () => {
	assert.equal(await enqueueOrder({}, { orderId: A }), null);
	assert.equal(await leaveQueue({}, A), null);
	assert.equal(await readQueue({}), null);
});

test("没有可分配机器时下单会自动进队列", async () => {
	const { env, sqlite } = makeEnv();
	const { handleRentApi } = await import("./index.js");
	// KV 侧设备待部署 → 库存 0 → 订单落 reserved
	const kvData = new Map([
		["rent:inventory:mac601", JSON.stringify({ deviceId: "mac601", deploymentStatus: "pending_deployment" })],
		["dev:mac601", JSON.stringify({ tokenHash: "hash" })],
	]);
	const kv = {
		async get(key) { return kvData.has(key) ? kvData.get(key) : null; },
		async put(key, value) { kvData.set(key, value); },
		async delete(key) { kvData.delete(key); },
		async list({ prefix = "", cursor, limit = 100 }) {
			const keys = [...kvData.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
	sqlite
		.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, ?, '', ?)")
		.run("mac601", "pending_deployment", 0);
	const requestEnv = { KV: kv, RENT_DB: env.RENT_DB, RESEND_API_KEY: "test" };
	const res = await handleRentApi(new Request("https://x.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "测试客户", contact: "13800138000", email: "test@example.com", platform: "none", tier: "", months: 1, startDate: "2026-12-20" }),
	}), requestEnv);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.reserved, true);
	const queued = await readQueue(requestEnv);
	assert.deepEqual(queued.map((q) => q.orderId), [body.orderNo]);
});
