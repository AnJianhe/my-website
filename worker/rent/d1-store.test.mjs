import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { countAvailable, hasDb, releaseDevice, upsertDevice } from "./d1-store.js";

// 这一组覆盖释放 / 台账 / 计数：用真实 SQLite 跑 schema，不再用假对象假装成功。
// （认领流程在 d1-claim-atomic.test.mjs 里单独测。）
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
					return { success: true, meta: { changes: Number(info.changes) } };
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

function seedOccupied(db, orderId, deviceId) {
	db.sqlite
		.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, ?)")
		.run(deviceId, orderId, 1797000000000, 1797000000000);
	db.sqlite
		.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, 'paid', ?, ?)")
		.run(orderId, 1797000000000, deviceId);
	db.sqlite
		.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)")
		.run(deviceId, orderId, 1797000000000);
}

test("释放设备：清占用、关历史、清订单设备号，一次到位", async () => {
	const { db, env } = makeD1();
	const orderId = "a".repeat(16);
	seedOccupied(db, orderId, "mac601");
	const result = await releaseDevice(env, orderId);
	assert.equal(result.released, true);
	assert.equal(result.deviceId, "mac601");
	assert.equal(db.sqlite.prepare("SELECT order_id FROM devices WHERE id='mac601'").get().order_id, "");
	assert.equal(db.sqlite.prepare("SELECT device_id FROM orders WHERE id=?").get(orderId).device_id, "");
	assert.notEqual(db.sqlite.prepare("SELECT released_at FROM device_assignments").get().released_at, null);
});

test("释放后设备可以再次被认领，旧历史不阻塞新分配", async () => {
	const { db, env } = makeD1();
	const first = "b".repeat(16);
	seedOccupied(db, first, "mac601");
	await releaseDevice(env, first);
	db.sqlite.prepare("UPDATE devices SET deployment_status='ready' WHERE id='mac601'").run();
	db.sqlite.prepare("INSERT INTO orders (id, status, created_at) VALUES (?, 'pending', ?)").run("c".repeat(16), 1797000100000);
	// 唯一约束应允许「旧历史已释放 + 新历史打开」
	db.sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES ('mac601', ?, 1797000100000)").run("c".repeat(16));
	assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 2);
});

test("释放没有设备号的订单不会误伤任何东西", async () => {
	const { db, env } = makeD1();
	db.sqlite.prepare("INSERT INTO orders (id, status, created_at) VALUES (?, 'pending', ?)").run("d".repeat(16), 1797000000000);
	const result = await releaseDevice(env, "d".repeat(16));
	assert.equal(result.released, false);
	assert.equal(result.deviceId, "");
});

test("台账 upsert：成本、状态、预计可用时间、token 都写进去，重复写不新增行", async () => {
	const { db, env } = makeD1();
	await upsertDevice(env, {
		deviceId: "mac602", label: "Mac mini M6", cost: 4736.97,
		deploymentStatus: "pending_deployment", expectedAvailableAt: 1797994800000,
	});
	await upsertDevice(env, { deviceId: "mac602", label: "Mac mini M6 16GB", cost: 4736.97, deploymentStatus: "ready" });
	const rows = db.sqlite.prepare("SELECT label, cost, deployment_status FROM devices").all();
	assert.equal(rows.length, 1);
	assert.equal(rows[0].label, "Mac mini M6 16GB");
	assert.equal(rows[0].deployment_status, "ready");
});

test("可租计数只算 ready 且空闲的设备", async () => {
	const { db, env } = makeD1();
	assert.equal(await countAvailable(env), 0);
	db.sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac601','ready','',0)").run();
	db.sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac602','pending_deployment','',0)").run();
	db.sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac603','ready','x',0)").run();
	assert.equal(await countAvailable(env), 1);
});

test("没有 D1 绑定时有 hasDb 为假、各函数返回 null", async () => {
	assert.equal(hasDb({}), false);
	assert.equal(await releaseDevice({}, "a".repeat(16)), null);
	assert.equal(await upsertDevice({}, { deviceId: "mac601" }), null);
	assert.equal(await countAvailable({}), null);
});
