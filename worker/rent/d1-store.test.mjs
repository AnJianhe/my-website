import test from "node:test";
import assert from "node:assert/strict";
import { claimAndInsertOrder, countAvailable, hasDb, releaseDevice, upsertDevice } from "./d1-store.js";

// 极简 D1 替身：只实现本模块用到的 prepare/bind/run/first/batch。
// 语义按「设备表里有一台 ready 且空闲」来模拟，用来验证分支逻辑（不是验证 SQL 语法）。
function stubDb({ freeDevice = "mac601" } = {}) {
	const state = { claimedBy: "", status: "", orderId: "", assignment: null, writes: [] };
	return {
		state,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() { state.writes.push({ sql, params: stmt.params }); return { success: true, meta: { changes: 1 } }; },
				async first() {
					if (sql.includes("SELECT id FROM devices WHERE order_id")) {
						return state.claimedBy ? { id: state.claimedBy } : null;
					}
					if (sql.includes("SELECT id, device_id FROM orders")) {
						return { id: state.orderId, device_id: state.claimedBy };
					}
					if (sql.includes("COUNT(*)")) return { n: freeDevice ? 1 : 0 };
					return null;
				},
			};
			return stmt;
		},
		async batch(stmts) {
			for (const stmt of stmts) state.writes.push({ sql: stmt.sql, params: stmt.params });
			// 第一条是认领：只有在有 freeDevice 时才算成功
			const changes = freeDevice ? 1 : 0;
			if (changes) state.claimedBy = freeDevice;
			return [
				{ success: true, meta: { changes } },
				{ success: true, meta: { changes: 1 } },
			];
		},
	};
}

const baseOrder = {
	id: "0123456789abcdef",
	name: "客户",
	email: "buyer@example.test",
	platform: "claude",
	tier: "max",
	months: 1,
	plan: "claude:max:1",
	planName: "Claude Max · 1 个月",
	amount: 1559,
	baseAmount: 1658,
	discount: 99,
	createdAt: 1797000000000,
	ip: "203.0.113.9",
};

test("有 D1 时抢到设备，订单落到 pending 并记一条分配历史", async () => {
	const db = stubDb({ freeDevice: "mac601" });
	const env = { RENT_DB: db };
	const result = await claimAndInsertOrder(env, baseOrder);
	assert.equal(result.reserved, false);
	assert.equal(result.claimed, "mac601");
	// 分配历史：device_assignments 写入
	const historyWrite = db.state.writes.find((w) => w.sql.includes("device_assignments"));
	assert.ok(historyWrite, "应写入 device_assignments");
	assert.deepEqual(historyWrite.params, ["mac601", baseOrder.id, baseOrder.createdAt]);
});

test("没有空闲设备时订单必须是预定单（不超卖）", async () => {
	const db = stubDb({ freeDevice: "" });
	const result = await claimAndInsertOrder({ RENT_DB: db }, baseOrder);
	assert.equal(result.reserved, true);
	assert.equal(result.claimed, "");
});

test("没绑定 D1 时返回 null，调用方可以退回 KV 逻辑", async () => {
	assert.equal(hasDb({}), false);
	assert.equal(await claimAndInsertOrder({}, baseOrder), null);
	assert.equal(await countAvailable({}), null);
	assert.equal(await releaseDevice({}, baseOrder.id), null);
	assert.equal(await upsertDevice({}, { deviceId: "mac601" }), null);
});

test("释放设备：清掉占用并关闭分配历史", async () => {
	const db = stubDb({ freeDevice: "mac601" });
	await claimAndInsertOrder({ RENT_DB: db }, baseOrder);
	const result = await releaseDevice({ RENT_DB: db }, baseOrder.id);
	assert.equal(result.released, true);
	assert.equal(result.deviceId, "mac601");
	const releaseSql = db.state.writes.filter((w) => w.sql.includes("UPDATE devices SET order_id = ''"));
	assert.equal(releaseSql.length, 1);
});

test("设备台账 upsert 会带上成本与预计可用时间", async () => {
	const db = stubDb();
	await upsertDevice({ RENT_DB: db }, {
		deviceId: "mac602", label: "Mac mini M6", cost: 4736.97,
		deploymentStatus: "pending_deployment", expectedAvailableAt: 1797991200000,
	});
	const write = db.state.writes.find((w) => w.sql.includes("INSERT INTO devices"));
	assert.ok(write);
	assert.equal(write.params[0], "mac602");
	assert.equal(write.params[5], 4736.97);
	assert.equal(write.params[7], "pending_deployment");
	assert.equal(write.params[8], 1797991200000);
});
