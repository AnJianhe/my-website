import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";

// 审计实测出来的真实泄漏：D1 已经认领设备，KV 却写订单失败。
// 返修前结果是「503 + 设备永久占死」——台账里没有这单，滞留释放和到期释放都选不中它。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const DEVICE = "mac601";

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', '', 0)").run(DEVICE);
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

function makeKv(seed = {}, { failOrderPut = false } = {}) {
	const data = new Map(Object.entries(seed));
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) {
			if (failOrderPut && key.startsWith("ord:")) throw new Error("kv put failed");
			data.set(key, value);
		},
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

const orderBody = {
	name: "客户", contact: "13800138000", email: "buyer@example.test",
	platform: "none", tier: "", months: 1, startDate: "2026-12-23",
};

test("KV 写订单失败时，D1 认领到的设备必须立刻还回去（不能永久占死）", async () => {
	const kv = makeKv({
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: "" }),
	}, { failOrderPut: true });
	const d1 = makeD1();
	const env = { KV: kv, STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test" };

	const res = await handleRentApi(new Request("https://x.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(orderBody),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 503, JSON.stringify(body));
	assert.match(body.error, /重试/);
	// 关键断言：设备回到空闲，分配历史关闭
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "", "设备必须被释放");
	assert.equal(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0, "不能留下未关闭的分配历史");
	assert.equal(kv.data.has("ord:" + (body.orderNo || "")), false);
});

test("KV 正常时下单仍然拿到设备（补偿不能误伤正常路径）", async () => {
	const kv = makeKv({
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" }),
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: "" }),
	});
	const d1 = makeD1();
	const env = { KV: kv, STATS: kv, RENT_DB: d1, RESEND_API_KEY: "test" };
	const res = await handleRentApi(new Request("https://x.test/rent/api/order", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(orderBody),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.reserved, false);
	const order = JSON.parse(kv.data.get("ord:" + body.orderNo));
	assert.equal(order.deviceId, DEVICE);
	assert.equal(d1.sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, body.orderNo);
});

test("schema 的「同机只能有一条未释放分配」唯一约束确实存在且会拦人", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	const indexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_assignments_active'").all();
	assert.equal(indexes.length, 1, "唯一索引被删掉了，一机两单就没人拦了");
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES ('mac601', 'a', 1)").run();
	assert.throws(
		() => sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES ('mac601', 'b', 2)").run(),
		/UNIQUE|constraint/i,
		"同一台设备不能同时有两条未释放分配",
	);
	// 释放之后可以再分配（历史保留）
	sqlite.prepare("UPDATE device_assignments SET released_at = 3 WHERE order_id = 'a'").run();
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES ('mac601', 'c', 4)").run();
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 2);
});
