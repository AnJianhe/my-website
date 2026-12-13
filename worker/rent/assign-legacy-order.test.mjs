import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { assignDeviceToOrder } from "./d1-store.js";

// 这条回归针对一个真实泄漏：D1 上线前建的订单在 D1 里没有行。
// 旧实现先认领设备、再回填订单，回填更新 0 行 → 返回「没有空闲设备」，
// 但设备已经被占住、分配历史也已经打开，人工在后台看不出来是谁占的。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";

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
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', '', 0)").run(DEVICE);
	return { env: { RENT_DB: db }, sqlite };
}

const now = 1797000000000;

test("历史订单在 D1 没有行时也能正常分配，并补上订单行", async () => {
	const { env, sqlite } = makeEnv();
	const result = await assignDeviceToOrder(env, { orderId: ORDER, deliveredAt: now, expiresAt: now + 30 * 86400000 });
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.deviceId, DEVICE);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, ORDER);
	assert.equal(sqlite.prepare("SELECT device_id, status FROM orders WHERE id=?").get(ORDER).device_id, DEVICE);
	assert.equal(sqlite.prepare("SELECT status FROM orders WHERE id=?").get(ORDER).status, "paid");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 1);
});

test("没有空闲设备时既不留占用，也不凭空造出订单占用", async () => {
	const { env, sqlite } = makeEnv();
	sqlite.prepare("UPDATE devices SET order_id = ? WHERE id = ?").run("1111111111111111", DEVICE);
	const result = await assignDeviceToOrder(env, { orderId: ORDER, deliveredAt: now, expiresAt: now + 30 * 86400000 });
	assert.equal(result.ok, false);
	assert.equal(result.reason, "no_ready_device");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 0);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE order_id = ?").get(ORDER).n, 0);
});

test("指定一台已被别的订单占用的设备：拒绝且不改变归属", async () => {
	const { env, sqlite } = makeEnv();
	const other = "2222222222222222";
	sqlite.prepare("UPDATE devices SET order_id = ? WHERE id = ?").run(other, DEVICE);
	const result = await assignDeviceToOrder(env, { orderId: ORDER, deviceId: DEVICE, deliveredAt: now, expiresAt: now + 86400000 });
	assert.equal(result.ok, false);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, other);
});

test("到期时间不合法时直接拒绝，不动任何数据", async () => {
	const { env, sqlite } = makeEnv();
	const result = await assignDeviceToOrder(env, { orderId: ORDER, deliveredAt: now, expiresAt: now - 1 });
	assert.equal(result.ok, false);
	assert.equal(result.reason, "bad_expiry");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 0);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(DEVICE).order_id, "");
});
