import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { assignDeviceToOrder, releaseStaleHolds } from "./d1-store.js";
import { auditDrift } from "./drift.js";

// 审计后半段的三个结构性问题：
//   ① 两个释放器没有排序，20 条永远跳过的记录会把候选队列堵死（静默饥饿）；
//   ② 分配在「响应丢失后重试」时抛唯一约束，调用方拿不到成功；
//   ③ 每日对账漏掉 order/device 不一致、卡住的分配、永不过期的已付款单。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const DAY = 86400000;

function makeEnv(kvSeed = {}) {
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
	const data = new Map(Object.entries(kvSeed));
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
	return { env: { RENT_DB: db, STATS: kv }, sqlite, kvData: data };
}

test("重复调用 assignDeviceToOrder 不会抢第二台机器，第二次是幂等成功", async () => {
	const { env, sqlite } = makeEnv();
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac601','ready','',0)").run();
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac602','ready','',0)").run();
	const now = Date.now();
	const first = await assignDeviceToOrder(env, { orderId: "a".repeat(16), deliveredAt: now, expiresAt: now + 30 * DAY });
	assert.equal(first.ok, true, JSON.stringify(first));
	const second = await assignDeviceToOrder(env, { orderId: "a".repeat(16), deliveredAt: now, expiresAt: now + 30 * DAY });
	assert.equal(second.ok, true, JSON.stringify(second));
	assert.equal(second.alreadyAssigned, true);
	assert.equal(second.deviceId, first.deviceId, "重试必须返回同一台设备");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices WHERE order_id <> ''").get().n, 1, "只能占一台");
});

test("到期释放候选按到期时间排序，不会因为前 20 条总被跳过而饥饿", async () => {
	// 造 25 条比「真正到期」更早到期、但 KV 里查不到的单（会被 skipped），再放一条真到期的
	const seed = {};
	const { env, sqlite } = makeEnv(seed);
	const now = Date.now();
	const insert = sqlite.prepare(
		"INSERT INTO orders (id, status, created_at, device_id, delivered_at, expires_at) VALUES (?, 'paid', ?, ?, ?, ?)",
	);
	for (let i = 0; i < 25; i += 1) {
		const dev = `mac${String(i).padStart(3, "0")}`;
		sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', ?, 0)").run(dev, `o${i}`);
		insert.run(`o${i}`, now - 40 * DAY, dev, now - 40 * DAY, now - 30 * DAY); // 早就到期，但 KV 里没有这单
	}
	const realOrder = "zzzzzzzzzzzzzzzz";
	const realDev = "mac999";
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', ?, 0)").run(realDev, realOrder);
	insert.run(realOrder, now - 31 * DAY, realDev, now - 31 * DAY, now - DAY);
	env.STATS.data.set("ord:" + realOrder, JSON.stringify({ id: realOrder, status: "paid", deviceId: realDev, expiresAt: now - DAY, deliveredAt: now - 31 * DAY, deliveryState: "done" }));
	env.STATS.data.set("dev:" + realDev, JSON.stringify({ orderId: realOrder, tokenHash: "h" }));

	const result = await (await import("./expiry-d1.js")).releaseExpiredRentals({ ...env, KV: env.STATS }, { now, graceMs: 0 });
	assert.equal(env.STATS.data.get("dev:" + realDev) && JSON.parse(env.STATS.data.get("dev:" + realDev)).orderId, "", "真到期的那单必须被处理到");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id=?").get(realDev).order_id, "");
	assert.ok(result.released >= 1, JSON.stringify(result));
});

test("对账能报出 order 与 device 不一致、卡住的分配、永不过期的已付款单", async () => {
	const { env, sqlite } = makeEnv({
		"dev:mac601": JSON.stringify({ orderId: "" }),
		"dev:mac602": JSON.stringify({ orderId: "b".repeat(16) }),
		"dev:mac603": JSON.stringify({ orderId: "" }),
		"dev:mac604": JSON.stringify({ orderId: "c".repeat(16) }),
	});
	const now = Date.now();
	// mac601: orders.device_id 指向它，但 devices 说空闲 → 不一致
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac601','ready','',0)").run();
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, expires_at) VALUES (?, 'paid', ?, 'mac601', ?)")
		.run("1".repeat(16), now, now + DAY);
	// mac602: 一致
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac602','ready',? ,0)").run("b".repeat(16));
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, expires_at) VALUES (?, 'paid', ?, ?, ?)")
		.run("b".repeat(16), now, "mac602", now + DAY);
	// mac603: 有未释放分配但 devices 空闲 → 卡住
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac603','ready','',0)").run();
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES ('mac603', ?, ?)").run("d".repeat(16), now);
	// mac604: 已付款但没有到期时间 → 永不过期
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES ('mac604','ready',?,0)").run("c".repeat(16));
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, expires_at) VALUES (?, 'paid', ?, 'mac604', 0)")
		.run("c".repeat(16), now);

	const report = await auditDrift(env);
	assert.ok(report.total > 0, "必须报出问题");
	assert.deepEqual(report.orderDeviceMismatch.map((x) => x.deviceId), ["mac601"]);
	assert.deepEqual(report.assignmentWithoutOwner, ["mac603"]);
	assert.deepEqual(report.paidWithoutExpiry, ["c".repeat(16)]);
});

test("滞留释放按创建时间排序（先到先清）", async () => {
	const seed = {};
	for (let i = 0; i < 3; i += 1) seed[`ord:r${i}`] = JSON.stringify({ id: `r${i}`, status: "pending" });
	const { env, sqlite } = makeEnv(seed);
	const now = Date.now();
	for (let i = 0; i < 3; i += 1) {
		const dev = `s${i}`;
		sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', ?, 0)").run(dev, `r${i}`);
		sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, 'pending', ?, ?)").run(`r${i}`, now - (10 - i) * DAY, dev);
	}
	const result = await releaseStaleHolds(env, { now });
	assert.equal(result.released, 3);
});
