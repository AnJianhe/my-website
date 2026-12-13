import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { claimAndInsertOrder, syncDeviceLedger } from "./d1-store.js";

// 用真实 SQLite 执行这些 SQL：只把 D1 的 prepare/bind/run/first/all/batch 接口套在上面。
// 这样能真正验证「五条语句在一个事务里」和约束，而不是靠假对象假装成功。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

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
					return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
				},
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
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
	};
	return { db, env: { RENT_DB: db } };
}

const order = (id) => ({
	id, name: "测试客户", contact: "13800000000", email: "buyer@example.test",
	platform: "none", tier: "", months: 1, plan: "none::1", planName: "裸机 1 个月",
	amount: 899, baseAmount: 899, discount: 0, createdAt: 1797000000000, ip: "203.0.113.9",
});

function addDevice(db, id, { ready = true, orderId = "" } = {}) {
	db.sqlite
		.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, ?, ?, ?)")
		.run(id, ready ? "ready" : "pending_deployment", orderId, 1797000000000);
}

test("有 ready 空闲机时，占设备、订单设备号、状态和分配历史在一个事务里全部落地", async () => {
	const { db, env } = makeD1();
	addDevice(db, "mac601");
	const result = await claimAndInsertOrder(env, order("a".repeat(16)));
	assert.deepEqual(result, { claimed: "mac601", reserved: false });

	const row = db.sqlite.prepare("SELECT status, device_id FROM orders WHERE id = ?").get("a".repeat(16));
	assert.equal(row.status, "pending");
	assert.equal(row.device_id, "mac601", "订单必须回填抢到的设备号，否则释放逻辑找不到它");
	assert.equal(db.sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac601'").get().order_id, "a".repeat(16));
	const history = db.sqlite.prepare("SELECT device_id, order_id, released_at FROM device_assignments").all();
	assert.equal(history.length, 1);
	assert.equal(history[0].device_id, "mac601");
	assert.equal(history[0].released_at, null);
});

test("没有 ready 设备时落预定单，且不留下任何占用或历史", async () => {
	const { db, env } = makeD1();
	const result = await claimAndInsertOrder(env, order("b".repeat(16)));
	assert.deepEqual(result, { claimed: "", reserved: true });
	const row = db.sqlite.prepare("SELECT status, device_id FROM orders WHERE id = ?").get("b".repeat(16));
	assert.equal(row.status, "reserved");
	assert.equal(row.device_id, "");
	assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 0);
});

test("待部署的设备不能被认领（12-23 之前两台机器都必须是这个状态）", async () => {
	const { db, env } = makeD1();
	addDevice(db, "mac601", { ready: false });
	addDevice(db, "mac602", { ready: false });
	const result = await claimAndInsertOrder(env, order("c".repeat(16)));
	assert.equal(result.reserved, true);
	assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE order_id <> ''").get().n, 0);
});

test("两台设备、两笔订单：各拿一台，不会重复占用同一台", async () => {
	const { db, env } = makeD1();
	addDevice(db, "mac601");
	addDevice(db, "mac602");
	const first = await claimAndInsertOrder(env, order("d".repeat(16)));
	const second = await claimAndInsertOrder(env, order("e".repeat(16)));
	assert.equal(first.reserved, false);
	assert.equal(second.reserved, false);
	assert.notEqual(first.claimed, second.claimed);
	const occupied = db.sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE order_id <> ''").get().n;
	assert.equal(occupied, 2);
});

test("同步台账：把 KV 的部署状态、成本、占用关系镜像进 D1，重复同步不重复建行", async () => {
	const { db, env } = makeD1();
	const entries = [
		{
			deviceId: "mac601",
			inventory: { label: "Mac mini M6 16GB+256GB", cost: 4799, deploymentStatus: "pending_deployment", expectedAvailableAt: 1797994800000 },
			mapping: { tokenHash: "hash-601" },
		},
		{
			deviceId: "mac602",
			inventory: { label: "Mac mini M6 16GB+256GB", cost: 4736.97, deploymentStatus: "pending_deployment", expectedAvailableAt: 1797994800000 },
			mapping: { tokenHash: "hash-602", orderId: "f".repeat(16), claimedAt: 1797000000000 },
		},
	];
	const first = await syncDeviceLedger(env, entries);
	assert.equal(first.synced, 2);
	assert.equal(first.created, 2);
	assert.equal(first.updated, 0);

	const rows = db.sqlite.prepare("SELECT id, deployment_status, cost, order_id, expected_available_at FROM devices ORDER BY id").all();
	assert.equal(rows[0].deployment_status, "pending_deployment");
	assert.equal(rows[0].cost, 4799);
	assert.equal(rows[1].cost, 4736.97);
	assert.equal(rows[1].order_id, "f".repeat(16), "KV 里占用的设备在 D1 里也必须算占用");
	assert.equal(rows[1].expected_available_at, 1797994800000);

	const second = await syncDeviceLedger(env, entries);
	assert.equal(second.created, 0);
	assert.equal(second.updated, 2);
	assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 2);
});

test("同步台账：占用关系与 D1 旧值不一致时会报冲突，而不是悄悄改掉", async () => {
	const { db, env } = makeD1();
	addDevice(db, "mac601", { ready: true, orderId: "9".repeat(16) });
	const result = await syncDeviceLedger(env, [
		{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { orderId: "" } },
	]);
	assert.equal(result.conflicts.length, 1);
	assert.equal(result.conflicts[0].deviceId, "mac601");
	assert.equal(result.conflicts[0].d1OrderId, "9".repeat(16));
	assert.equal(result.conflicts[0].kvOrderId, "");
	// 不覆写：KV 说空闲、D1 说被占时，保留 D1 的占用（照 KV 清空会让有效订单的机器被放跑，
	// 而且这台设备会被当成空闲派单、撞唯一约束导致之后所有认领都失败）
	assert.equal(result.conflicts[0].keptD1, true);
	assert.equal(db.sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, "9".repeat(16));
});

test("没有绑定 D1 时两个函数都返回 null，调用方可以退回原逻辑", async () => {
	assert.equal(await claimAndInsertOrder({}, order("1".repeat(16))), null);
	assert.equal(await syncDeviceLedger({}, []), null);
});
