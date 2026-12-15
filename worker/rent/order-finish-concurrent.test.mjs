import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { handleRentApi } from "./index.js";

// P1：/order/finish 之前用请求开头读到的旧订单对象整单 putOrder。
// 客户点「我用完了」的同时，管理员确认到账 / 绑定设备 / 续期 / 退款 / 加备注，
// 旧对象会把管理员的写入整段回滚（lost update），还可能留下已释放订单仍占着设备。
// 修复后：写入前重读最新订单、只合并退租自己拥有的字段；状态已终结则按最新状态返回。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";
const TICKET = "a1b2c3d4".repeat(4); // 32 位十六进制
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");
const now = 1797000000000;

function makeEnv({ order, kvSeed = {}, seedDb, onFirstOrderRead } = {}) {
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
	const baseOrder = {
		id: ORDER, name: "客户", email: "buyer@example.test", status: "paid",
		amount: 1460, months: 1, ...order,
	};
	const data = new Map([
		["ord:" + ORDER, JSON.stringify(baseOrder)],
		["tkt-v2:" + ORDER, JSON.stringify({ hash: sha256(TICKET), emailHash: sha256("buyer@example.test"), exp: Date.now() + 600000 })],
		...Object.entries(kvSeed),
	]);
	let orderReads = 0;
	const kv = {
		data,
		async get(key) {
			const value = data.has(key) ? data.get(key) : null;
			if (key === "ord:" + ORDER) {
				orderReads++;
				// 第一次读是 /order/finish 开头的旧对象；读完后模拟管理员并发写入。
				if (orderReads === 1 && onFirstOrderRead) onFirstOrderRead({ data, sqlite });
			}
			return value;
		},
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
	if (seedDb) seedDb(sqlite);
	return { env: { KV: kv, STATS: kv, RENT_DB: db, RESEND_API_KEY: "test" }, kv, sqlite };
}

function seedOccupied(sqlite, orderId = ORDER, deviceId = DEVICE) {
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, ?)").run(deviceId, orderId, now - 1000, now - 1000);
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, delivered_at, expires_at) VALUES (?, 'paid', ?, ?, ?, ?)").run(orderId, now - 2000, deviceId, now - 1000, now + 30 * 86400000);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)").run(deviceId, orderId, now - 1000);
}

const post = (env) => handleRentApi(new Request("https://x.test/rent/api/order/finish", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ no: ORDER, ticket: TICKET }),
}), env);

test("退租与管理员退款并发：最新状态是已退款，不能被旧对象写回成已付款", async (t) => {
	t.mock.method(console, "log", () => {});
	const refundAt = now + 5000;
	const { env, kv } = makeEnv({
		order: { deviceId: DEVICE, deliveredAt: now - 1000, expiresAt: now + 30 * 86400000, deliveryState: "done", uuCode: "A1", uuPass: "123456" },
		kvSeed: { ["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: ORDER }) },
		seedDb: (sqlite) => seedOccupied(sqlite),
		onFirstOrderRead: ({ data }) => {
			// 管理员已在验证票据期间完成退款（终态）；退租请求手里还是旧的 paid 对象。
			const fresh = JSON.parse(data.get("ord:" + ORDER));
			Object.assign(fresh, {
				status: "refunded", refundedAt: refundAt, refundAmount: 1460, refundedBy: "admin",
				deviceId: "", deviceTokenHash: "", deliveryState: "released",
				uuCode: "", uuPass: "", uuAssistId: "", uuUpdatedAt: 0, credentialsRevokedAt: refundAt,
			});
			data.set("ord:" + ORDER, JSON.stringify(fresh));
			data.set("dev:" + DEVICE, JSON.stringify({ tokenHash: "h", orderId: "", releasedAt: refundAt }));
		},
	});
	const res = await post(env);
	const body = await res.json();
	assert.equal(res.status, 409, "最新状态已退款，应直接告知已关闭");
	assert.match(body.error, /关闭状态/);
	const stored = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(stored.status, "refunded", "不能把已退款订单整单写回成 paid");
	assert.equal(stored.refundedAt, refundAt, "退款时间不能被旧对象抹掉");
	assert.equal(stored.finishedAt, undefined, "已退款订单不该再盖退租标记");
	assert.equal(stored.credentialsRevokedAt, refundAt, "作废时间应保留管理员的写入");
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).uuRotatePending, undefined, "已退款单不能再给空闲设备挂轮换待办");
});

test("退租与管理员绑定设备并发：要释放管理员刚绑定的设备，不能按旧对象（无设备）跳过", async (t) => {
	t.mock.method(console, "log", () => {});
	const boundAt = now - 1000;
	const expiresAt = now + 30 * 86400000;
	const { env, kv, sqlite } = makeEnv({
		order: { deviceId: "", deliveredAt: 0, expiresAt: 0, uuCode: "", uuPass: "" },
		seedDb: (sqlite) => {
			sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES ('mac601', 'ready', '', 0, 0)").run();
			sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES ('mac602', 'ready', '', 0, 0)").run();
			sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, 'paid', ?, '')").run(ORDER, now - 2000);
		},
		onFirstOrderRead: ({ data, sqlite }) => {
			// 管理员已在退租请求读到旧对象之后、写回之前，把订单绑到了 mac602。
			const fresh = JSON.parse(data.get("ord:" + ORDER));
			Object.assign(fresh, {
				deviceId: "mac602", deviceTokenHash: "h2", deliveredAt: boundAt, expiresAt,
				uuCode: "ZZ", uuPass: "999999", deliveryState: "pending",
			});
			data.set("ord:" + ORDER, JSON.stringify(fresh));
			data.set("dev:mac602", JSON.stringify({ tokenHash: "h2", orderId: ORDER, claimedAt: boundAt, assignments: [{ orderId: ORDER, at: boundAt }] }));
			sqlite.prepare("UPDATE devices SET order_id = ?, claimed_at = ?, updated_at = ? WHERE id = 'mac602'").run(ORDER, boundAt, boundAt);
			sqlite.prepare("UPDATE orders SET device_id = 'mac602', delivered_at = ?, expires_at = ? WHERE id = ?").run(boundAt, expiresAt, ORDER);
			sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES ('mac602', ?, ?)").run(ORDER, boundAt);
		},
	});
	const res = await post(env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const stored = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.ok(stored.finishedAt > 0, "退租必须落到最新订单上");
	assert.equal(stored.deviceId, "", "退租要清掉最新绑定的设备号");
	assert.equal(stored.uuRotatePending, true, "刚绑定的设备要挂换新凭据待办");
	assert.equal(stored.deliveredAt, boundAt, "管理员刚写入的交付时间不能被旧对象清零");
	assert.equal(stored.expiresAt, expiresAt, "管理员刚写入的到期时间不能被旧对象清零");
	const dev = JSON.parse(kv.data.get("dev:mac602"));
	assert.equal(dev.orderId, "", "管理员刚绑定的 mac602 必须被释放回池子");
	assert.equal(dev.uuRotatePending?.orderId, ORDER, "释放后要给 mac602 挂上轮换待办");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac602'").get().order_id, "", "D1 里 mac602 也必须释放，不能留下隐形占用");
	assert.equal(sqlite.prepare("SELECT device_id FROM orders WHERE id = ?").get(ORDER).device_id, "", "D1 订单的 device_id 要一起清掉");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE device_id = 'mac602' AND released_at IS NULL").get().n, 0, "active 分配历史必须关闭");
});

test("退租与管理员续期/备注并发：退租字段生效，但管理员写入必须保留", async (t) => {
	t.mock.method(console, "log", () => {});
	const renewedExpiry = now + 60 * 86400000;
	const { env, kv } = makeEnv({
		order: { deviceId: DEVICE, deliveredAt: now - 1000, expiresAt: now + 30 * 86400000, uuCode: "A1", uuPass: "123456" },
		kvSeed: { ["dev:" + DEVICE]: JSON.stringify({ tokenHash: "h", orderId: ORDER }) },
		seedDb: (sqlite) => seedOccupied(sqlite),
		onFirstOrderRead: ({ data }) => {
			const fresh = JSON.parse(data.get("ord:" + ORDER));
			Object.assign(fresh, {
				adminNote: "VIP 续期客户", expiresAt: renewedExpiry, months: 3,
				renewals: [{ id: "renew-1", months: 2, expiresAt: renewedExpiry }],
				deliveryMailState: "sent", uuCredentialsRotatedAt: now - 100,
			});
			data.set("ord:" + ORDER, JSON.stringify(fresh));
		},
	});
	const res = await post(env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const stored = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.ok(stored.finishedAt > 0, "退租字段要生效");
	assert.equal(stored.finishedBy, "customer");
	assert.equal(stored.adminNote, "VIP 续期客户", "不能覆盖管理员刚加的备注");
	assert.equal(stored.expiresAt, renewedExpiry, "不能把管理员刚续期的到期时间回滚成旧值");
	assert.equal(stored.months, 3, "不能把续期后的月数回滚");
	assert.equal(stored.renewals?.length, 1, "续期记录不能被旧对象抹掉");
	assert.equal(stored.deliveryMailState, "sent", "交付邮件状态不能被旧对象覆盖");
	assert.equal(stored.uuCredentialsRotatedAt, now - 100, "历史轮换确认时间不能被旧对象抹掉");
	assert.equal(stored.deviceId, "", "退租后订单不应再指向设备");
	assert.equal(stored.uuCode, "", "退租后凭据清空");
	assert.equal(stored.uuPass, "");
});
