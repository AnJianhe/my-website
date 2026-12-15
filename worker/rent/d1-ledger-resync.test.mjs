import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";
import { releaseDevice, syncDeviceLedger } from "./d1-store.js";
import { auditDrift } from "./drift.js";

// P1：syncDeviceLedger 的「从 KV 恢复/重建 D1」路径。
// 旧实现只补 devices.order_id：
//   · 不补 orders.device_id / 订单行 / device_assignments → 释放、到期、退款都找不到这台设备；
//   · mapping 缺失时把 token_hash 覆盖成空串；
//   · sync 只遍历 rent:inventory:，只有 dev: 记录的设备会被漏掉；
//   · 重建时按 KV 里已终结/缺失订单的陈旧占用把 D1 设备重新占死。
// 修复目标：占用、订单引用、分配历史、token 哈希在恢复后保持一致；只补空仍不清空有效 D1 占用。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const A = "a".repeat(16);
const B = "b".repeat(16);
const DAY = 86400000;
const now = 1797000000000;

function makeSqliteDb() {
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
	return { db, sqlite };
}

function makeKv(seed = {}) {
	const data = new Map(Object.entries(seed));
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
	return { kv, data };
}

function activeOrder(id, overrides = {}) {
	return { id, status: "paid", createdAt: now - 5000, paidAt: now - 4000, deliveredAt: now - 3000, expiresAt: now + 30 * DAY, ...overrides };
}

const adminKeys = {
	"s:test": JSON.stringify({ user: "admin", exp: Date.now() + 600000 }),
	"u:admin": JSON.stringify({ name: "admin", role: "admin" }),
};

const adminPost = (env) => handleRentAdmin(new Request("https://x.test/api/admin/rent/sync-devices-d1", {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
	body: "{}",
}), env);

const addDeviceRow = (sqlite, id, { orderId = "", tokenHash = "", status = "ready" } = {}) =>
	sqlite.prepare("INSERT INTO devices (id, token_hash, deployment_status, order_id, claimed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, tokenHash, status, orderId, orderId ? now - 1000 : 0, 0);
const addOrderRow = (sqlite, id, { status = "paid", deviceId = "", expiresAt = now + 30 * DAY } = {}) =>
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, expires_at) VALUES (?, ?, ?, ?, ?)").run(id, status, now - 5000, deviceId, expiresAt);
const addAssignmentRow = (sqlite, deviceId, orderId) =>
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)").run(deviceId, orderId, now - 1000);

test("后台「同步到 D1」从 KV 重建空台账：有 inventory 的和只有 dev: 的设备都要补齐占用/订单引用/分配历史/token", async (t) => {
	t.mock.method(console, "log", () => {});
	const { db, sqlite } = makeSqliteDb();
	const { kv } = makeKv({
		...adminKeys,
		"rent:inventory:mac601": JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready", label: "Mac mini 1", cost: 4799 }),
		"dev:mac601": JSON.stringify({ orderId: A, claimedAt: now - 1000, tokenHash: "hash-a" }),
		["ord:" + A]: JSON.stringify(activeOrder(A)),
		// 只有 dev: 记录、没有 rent:inventory: 的设备（KV 台账不完整/人工只写过占用）
		"dev:mac602": JSON.stringify({ orderId: B, claimedAt: now - 1000, tokenHash: "hash-b" }),
		["ord:" + B]: JSON.stringify(activeOrder(B, { expiresAt: now + 10 * DAY })),
	});
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	const res = await adminPost(env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.synced, 2, "inventory 与 dev: 两侧设备都必须参与同步");
	assert.equal(body.created, 2);
	assert.equal(body.conflicts.length, 0, JSON.stringify(body.conflicts));

	const dev601 = sqlite.prepare("SELECT * FROM devices WHERE id = 'mac601'").get();
	assert.equal(dev601.order_id, A, "KV 占用要补进 D1");
	assert.equal(dev601.token_hash, "hash-a");
	assert.equal(dev601.deployment_status, "ready");
	assert.equal(dev601.claimed_at, now - 1000);
	const dev602 = sqlite.prepare("SELECT * FROM devices WHERE id = 'mac602'").get();
	assert.ok(dev602, "只有 dev: 记录的设备也必须重建进 D1，不能丢");
	assert.equal(dev602.order_id, B);
	assert.equal(dev602.token_hash, "hash-b");
	assert.equal(dev602.deployment_status, "pending_deployment", "缺 inventory 时按待部署保守处理，便于人工验收");

	const orderA = sqlite.prepare("SELECT * FROM orders WHERE id = ?").get(A);
	assert.equal(orderA.device_id, "mac601", "orders.device_id 必须与 devices.order_id 对齐，否则释放/到期找不到设备");
	assert.equal(orderA.status, "paid");
	assert.equal(orderA.expires_at, now + 30 * DAY, "重建订单行要沿用 KV 的到期时间");
	assert.equal(orderA.created_at, now - 5000);
	const orderB = sqlite.prepare("SELECT * FROM orders WHERE id = ?").get(B);
	assert.equal(orderB.device_id, "mac602");
	assert.equal(orderB.expires_at, now + 10 * DAY);

	const active = sqlite.prepare("SELECT device_id, order_id FROM device_assignments WHERE released_at IS NULL ORDER BY device_id").all();
	assert.equal(active.length, 2, "两台设备都要有 active 分配历史");
	assert.deepEqual(active.map((row) => [row.device_id, row.order_id]), [["mac601", A], ["mac602", B]]);

	const drift = await auditDrift(env);
	assert.equal(drift.total, 0, "重建后两边应无偏差：" + JSON.stringify(drift));

	// 再同步一次必须幂等：不重复建订单/分配历史，也不报冲突。
	const again = await (await adminPost(env)).json();
	assert.equal(again.conflicts.length, 0, JSON.stringify(again.conflicts));
	assert.equal(again.released, 0);
	assert.equal(again.ordersLinked, 0, "订单引用已对齐，重复同步不应再改");
	assert.equal(again.assignmentsLinked, 0, "已有 active 分配历史，重复同步不应再插");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 2);

	// 重建后的占用必须真的能被释放（旧实现 orders 行缺失，releaseDevice 直接 no-op，设备永久占死）
	const released = await releaseDevice(env, A);
	assert.equal(released.released, true, "重建出的占用要能被正常释放");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac601'").get().order_id, "");
	assert.equal(sqlite.prepare("SELECT device_id FROM orders WHERE id = ?").get(A).device_id, "");
});

test("重建/同步不会用空 mapping 覆盖 D1 已有的 token_hash；KV 给了新 token 才更新", async (t) => {
	t.mock.method(console, "log", () => {});
	const { db, sqlite } = makeSqliteDb();
	addDeviceRow(sqlite, "mac601", { tokenHash: "keep-me", status: "ready" });
	const { kv } = makeKv({ "rent:inventory:mac601": JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" }) });
	const env = { STATS: kv, KV: kv, RENT_DB: db };

	// 只有 inventory、没有 dev:（mapping 未知）：不能把 D1 的 token 抹掉
	await syncDeviceLedger(env, [{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: null }]);
	assert.equal(sqlite.prepare("SELECT token_hash, deployment_status FROM devices WHERE id = 'mac601'").get().token_hash, "keep-me", "mapping 缺失不能清空已有 token_hash");
	assert.equal(sqlite.prepare("SELECT deployment_status FROM devices WHERE id = 'mac601'").get().deployment_status, "ready", "没有 inventory 时也不能把已有部署状态改回待部署");

	// KV 下发/重置 token 后，同步才跟着更新
	kv.data.set("dev:mac601", JSON.stringify({ tokenHash: "new-hash", orderId: "" }));
	await syncDeviceLedger(env, [{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { tokenHash: "new-hash", orderId: "" } }]);
	assert.equal(sqlite.prepare("SELECT token_hash FROM devices WHERE id = 'mac601'").get().token_hash, "new-hash", "KV 明确给出新 token 时必须更新");
});

test("KV 里已终结/缺失订单的陈旧占用不会在重建时重新占死空设备", async (t) => {
	t.mock.method(console, "log", () => {});
	const { db, sqlite } = makeSqliteDb();
	const { kv } = makeKv({
		"rent:inventory:mac601": JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" }),
		"dev:mac601": JSON.stringify({ orderId: A, claimedAt: now - 1000, tokenHash: "hash-a" }),
		["ord:" + A]: JSON.stringify(activeOrder(A, { status: "refunded", refundedAt: now - 100, credentialsRevokedAt: now - 100 })),
		"rent:inventory:mac602": JSON.stringify({ deviceId: "mac602", deploymentStatus: "ready" }),
		"dev:mac602": JSON.stringify({ orderId: B, claimedAt: now - 1000, tokenHash: "hash-b" }),
		// ord:B 缺失（订单已被清理，但 dev: 仍挂着陈旧占用）
	});
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	const result = await syncDeviceLedger(env, [
		{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { orderId: A, claimedAt: now - 1000, tokenHash: "hash-a" } },
		{ deviceId: "mac602", inventory: { deploymentStatus: "ready" }, mapping: { orderId: B, claimedAt: now - 1000, tokenHash: "hash-b" } },
	]);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac601'").get().order_id, "", "已退款订单的陈旧占用不能再写回 D1");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac602'").get().order_id, "", "KV 里订单已缺失时也不能凭空重建占用");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments").get().n, 0, "不应给陈旧占用创建 active 分配历史");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 0, "不应为缺失/终结订单造行");
	assert.equal(result.conflicts.length, 2, "陈旧占用要在 conflicts 里报出来");
	assert.equal(result.conflicts.every((c) => c.stale && c.keptD1 === false), true, JSON.stringify(result.conflicts));
});

test("滞留释放后（订单还活着但设备已收回）的陈旧占用：不补回空 D1，D1 残留则安全释放", async (t) => {
	t.mock.method(console, "log", () => {});
	const { db, sqlite } = makeSqliteDb();
	// mac602：D1 还占着 B，但 KV 订单已滞留释放（设备已收回、订单还没终结，客户以后仍可再付款）
	addDeviceRow(sqlite, "mac602", { orderId: B, tokenHash: "hash-b", status: "ready" });
	addOrderRow(sqlite, B, { deviceId: "mac602" });
	addAssignmentRow(sqlite, "mac602", B);
	const holdReleased = { ...activeOrder(B, { status: "reserved", holdReleasedAt: now - 100, releasedAt: now - 100, deviceId: "" }) };
	const { kv } = makeKv({
		"rent:inventory:mac601": JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" }),
		"dev:mac601": JSON.stringify({ orderId: A, tokenHash: "hash-a" }),
		// mac601：KV 订单已滞留释放、但 dev: 还挂着旧占用 → 空 D1 不能再把它补回来
		["ord:" + A]: JSON.stringify({ ...activeOrder(A, { status: "reserved", holdReleasedAt: now - 100, releasedAt: now - 100, deviceId: "" }) }),
		"rent:inventory:mac602": JSON.stringify({ deviceId: "mac602", deploymentStatus: "ready" }),
		"dev:mac602": JSON.stringify({ orderId: "", tokenHash: "hash-b" }),
		["ord:" + B]: JSON.stringify(holdReleased),
	});
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	const result = await syncDeviceLedger(env, [
		{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { orderId: A, tokenHash: "hash-a" } },
		{ deviceId: "mac602", inventory: { deploymentStatus: "ready" }, mapping: { orderId: "", tokenHash: "hash-b" } },
	]);
	assert.equal(result.released, 1, "D1 残留的滞留释放占用要释放");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac601'").get().order_id, "", "空 D1 不能补回已收回的陈旧占用");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac602'").get().order_id, "");
	assert.equal(sqlite.prepare("SELECT device_id FROM orders WHERE id = ?").get(B).device_id, "", "滞留释放订单的 D1 引用要一起清");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
	assert.ok(result.conflicts.some((c) => c.deviceId === "mac601" && c.stale === "released"), JSON.stringify(result.conflicts));
});

test("只补空策略仍保留有效 D1 占用：KV 滞后说空闲时不能把正在履约的机器放跑", async (t) => {
	t.mock.method(console, "log", () => {});
	const { db, sqlite } = makeSqliteDb();
	addDeviceRow(sqlite, "mac601", { orderId: B, tokenHash: "hash-b", status: "ready" });
	addOrderRow(sqlite, B, { deviceId: "mac601" });
	addAssignmentRow(sqlite, "mac601", B);
	const { kv } = makeKv({
		"rent:inventory:mac601": JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" }),
		"dev:mac601": JSON.stringify({ orderId: "", tokenHash: "hash-b" }),
		["ord:" + B]: JSON.stringify(activeOrder(B)), // 订单还活着，只是 KV dev: 台账滞后
	});
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	const result = await syncDeviceLedger(env, [{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { orderId: "", tokenHash: "hash-b" } }]);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac601'").get().order_id, B, "有效占用必须保留");
	assert.equal(sqlite.prepare("SELECT device_id FROM orders WHERE id = ?").get(B).device_id, "mac601");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 1);
	assert.equal(result.conflicts.length, 1);
	assert.equal(result.conflicts[0].keptD1, true);
	assert.equal(result.released, 0);
});

test("D1 已有有效占用但 orders/分配历史缺失：同步要补齐订单引用与 active 历史", async (t) => {
	t.mock.method(console, "log", () => {});
	const { db, sqlite } = makeSqliteDb();
	addDeviceRow(sqlite, "mac601", { orderId: A, tokenHash: "hash-a", status: "ready" });
	// 模拟只恢复了 devices 表：orders 行与 device_assignments 都没了
	const { kv } = makeKv({
		"rent:inventory:mac601": JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" }),
		"dev:mac601": JSON.stringify({ orderId: A, claimedAt: now - 1000, tokenHash: "hash-a" }),
		["ord:" + A]: JSON.stringify(activeOrder(A)),
	});
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	const result = await syncDeviceLedger(env, [{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { orderId: A, claimedAt: now - 1000, tokenHash: "hash-a" } }]);
	assert.equal(result.conflicts.length, 0, JSON.stringify(result.conflicts));
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac601'").get().order_id, A);
	const orderA = sqlite.prepare("SELECT device_id, status, expires_at FROM orders WHERE id = ?").get(A);
	assert.ok(orderA, "缺的订单行要补出来");
	assert.equal(orderA.device_id, "mac601");
	assert.equal(orderA.status, "paid");
	assert.equal(orderA.expires_at, now + 30 * DAY);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE device_id = 'mac601' AND order_id = ? AND released_at IS NULL").get(A).n, 1, "active 分配历史要补出来");
});

test("D1 仍指着已终结订单、KV 已确认该单终结：同步可安全释放陈旧占用（订单引用/历史一起清）", async (t) => {
	t.mock.method(console, "log", () => {});
	const { db, sqlite } = makeSqliteDb();
	addDeviceRow(sqlite, "mac601", { orderId: A, tokenHash: "hash-a", status: "ready" });
	addOrderRow(sqlite, A, { deviceId: "mac601" });
	addAssignmentRow(sqlite, "mac601", A);
	addDeviceRow(sqlite, "mac602", { orderId: B, tokenHash: "hash-b", status: "ready" });
	addOrderRow(sqlite, B, { deviceId: "mac602" });
	addAssignmentRow(sqlite, "mac602", B);
	const { kv } = makeKv({
		"rent:inventory:mac601": JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" }),
		"dev:mac601": JSON.stringify({ orderId: "", tokenHash: "hash-a" }), // KV 台账已空闲，D1 释放失败残留
		["ord:" + A]: JSON.stringify(activeOrder(A, { status: "paid", finishedAt: now - 100, credentialsRevokedAt: now - 100 })),
		"rent:inventory:mac602": JSON.stringify({ deviceId: "mac602", deploymentStatus: "ready" }),
		"dev:mac602": JSON.stringify({ orderId: B, tokenHash: "hash-b" }), // KV 台账也还挂着，但订单已到期释放
		["ord:" + B]: JSON.stringify(activeOrder(B, { releasedAt: now - 100, releasedBy: "expiry", credentialsRevokedAt: now - 100 })),
	});
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	const result = await syncDeviceLedger(env, [
		{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { orderId: "", tokenHash: "hash-a" } },
		{ deviceId: "mac602", inventory: { deploymentStatus: "ready" }, mapping: { orderId: B, tokenHash: "hash-b" } },
	]);
	assert.equal(result.released, 2, "两台的 KV 订单都已终结，D1 陈旧占用应被释放");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac601'").get().order_id, "");
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac602'").get().order_id, "");
	assert.equal(sqlite.prepare("SELECT device_id, released_at FROM orders WHERE id = ?").get(A).device_id, "", "订单引用要一起清");
	assert.ok(sqlite.prepare("SELECT released_at FROM orders WHERE id = ?").get(A).released_at > 0);
	assert.equal(sqlite.prepare("SELECT device_id FROM orders WHERE id = ?").get(B).device_id, "");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0, "分配历史必须关闭，否则机器看着空闲却抢不到");
});

test("D1 订单引用与设备占用指向不同设备：不补录、不抢设备，报冲突", async (t) => {
	t.mock.method(console, "log", () => {});
	const { db, sqlite } = makeSqliteDb();
	// D1 里 order A 指向 mac602，但 KV 台账说 mac601 被 A 占用：不能把 A 再挂到 mac601
	addDeviceRow(sqlite, "mac601", { status: "ready" });
	addDeviceRow(sqlite, "mac602", { orderId: A, status: "ready" });
	addOrderRow(sqlite, A, { deviceId: "mac602" });
	addAssignmentRow(sqlite, "mac602", A);
	const { kv } = makeKv({
		"rent:inventory:mac601": JSON.stringify({ deviceId: "mac601", deploymentStatus: "ready" }),
		"dev:mac601": JSON.stringify({ orderId: A, tokenHash: "hash-a" }),
		["ord:" + A]: JSON.stringify(activeOrder(A)),
	});
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	const result = await syncDeviceLedger(env, [{ deviceId: "mac601", inventory: { deploymentStatus: "ready" }, mapping: { orderId: A, tokenHash: "hash-a" } }]);
	assert.equal(sqlite.prepare("SELECT order_id FROM devices WHERE id = 'mac601'").get().order_id, "", "不能把已被别的设备引用的订单再挂过来");
	assert.equal(sqlite.prepare("SELECT device_id FROM orders WHERE id = ?").get(A).device_id, "mac602", "不能抢走别的设备的订单引用");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE device_id = 'mac601'").get().n, 0);
	assert.equal(result.orderConflicts.length, 1, JSON.stringify(result.orderConflicts));
});
