import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { createHash } from "node:crypto";

const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

// 客户自助退租「我用完了」：必须邮箱验证（ticket），只能作用于自己的订单，
// 效果是释放设备、清凭据、标记待清理；重复点击幂等。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";
const TICKET = "a1b2c3d4".repeat(4); // 必须是 32 位十六进制，verifyTicket 会先校验格式

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', ?, 0)").run(DEVICE, ORDER);
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id) VALUES (?, 'paid', 0, ?)").run(ORDER, DEVICE);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, 0)").run(DEVICE, ORDER);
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

function makeEnv(orderExtra = {}) {
	const order = {
		id: ORDER, name: "客户", email: "buyer@example.test", status: "paid",
		amount: 1460, months: 1, deviceId: DEVICE, deliveredAt: 1797000000000,
		expiresAt: 1797025920000, deliveryState: "done", uuCode: "A1", uuPass: "123456",
		...orderExtra,
	};
	const data = new Map([
		["ord:" + ORDER, JSON.stringify(order)],
		["dev:" + DEVICE, JSON.stringify({ tokenHash: "h", orderId: ORDER })],
		["dly:" + DEVICE, JSON.stringify({ id: "d1", orderId: ORDER, deviceId: DEVICE, state: "pending", at: 1 })],
		["tkt-v2:" + ORDER, JSON.stringify({ hash: sha256(TICKET), emailHash: sha256("buyer@example.test"), exp: Date.now() + 600000 })],
	]);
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
	return { env: { KV: kv, STATS: kv, RENT_DB: makeD1(), RESEND_API_KEY: "test" }, kv };
}

const post = (env, payload) => handleRentApi(new Request("https://x.test/rent/api/order/finish", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(payload),
}), env);

test("没有票据不能退租", async () => {
	const { env, kv } = makeEnv();
	const res = await post(env, { no: ORDER });
	assert.equal(res.status, 401);
	assert.equal(JSON.parse(kv.data.get("ord:" + ORDER)).finishedAt, undefined, "不该改动订单");
});

test("订单号或票据不匹配时拒绝", async () => {
	const { env } = makeEnv();
	const res = await post(env, { no: ORDER, ticket: "wrong" });
	assert.equal(res.status, 401);
});

test("验证通过后退租：释放设备、清凭据、清交付待办、标记待清理", async () => {
	const { env, kv } = makeEnv();
	const res = await post(env, { no: ORDER, ticket: TICKET });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.ok(order.finishedAt > 0);
	assert.equal(order.finishedBy, "customer");
	assert.equal(order.resetPending, true);
	assert.equal(order.deviceId, "");
	assert.equal(order.uuCode, "");
	assert.equal(order.uuPass, "");
	const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.equal(dev.orderId, "", "设备要释放回池子");
	assert.equal(kv.data.has("dly:" + DEVICE), false, "待交付任务要清掉");
	const d1Order = env.RENT_DB.sqlite.prepare("SELECT device_id FROM orders WHERE id=?").get(ORDER);
	assert.equal(d1Order.device_id, "", "D1 也要释放");
	assert.equal(env.RENT_DB.sqlite.prepare("SELECT COUNT(*) AS n FROM device_assignments WHERE released_at IS NULL").get().n, 0);
});

test("重复点「我用完了」是幂等的", async () => {
	const { env, kv } = makeEnv();
	await post(env, { no: ORDER, ticket: TICKET });
	const second = await (await post(env, { no: ORDER, ticket: TICKET })).json();
	assert.equal(second.ok, true);
	assert.equal(second.duplicate, true);
});

test("还没付款的订单：不写「已用完」，而是明确说不用退租", async () => {
	for (const status of ["pending", "reserved"]) {
		const { env, kv } = makeEnv({ status });
		const res = await post(env, { no: ORDER, ticket: TICKET });
		assert.equal(res.status, 409, status);
		const body = await res.json();
		assert.match(body.error, /还没有到账/, status + " 的提示：" + JSON.stringify(body));
		const order = JSON.parse(kv.data.get("ord:" + ORDER));
		assert.equal(order.finishedAt, undefined, "不该给未付款订单盖上「已用完」");
		assert.equal(order.resetPending, undefined, "也不该给它打「待清理」");
	}
});
test("已退款/已取消的订单不能再退租", async () => {
	for (const status of ["refunded", "cancelled"]) {
		const { env } = makeEnv({ status });
		const res = await post(env, { no: ORDER, ticket: TICKET });
		assert.equal(res.status, 409, status);
	}
});

test("客户页有「我用完了」入口，且不会绕过邮箱验证", async () => {
	const rent = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
	assert.match(rent, /id="finishRent"/);
	assert.match(rent, /我用完了（退租）/);
	assert.match(rent, /rentFetch\("\/rent\/api\/order\/finish"/);
	assert.match(rent, /if \(!lkTicket\) \{ lkMsg\("请先点「发送验证码」验证邮箱，再操作退租。"/);
});

test("未付款的订单不显示「我用完了」按钮（点了也只会被拒）", () => {
	const rent = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
	assert.match(rent, /finishRent"\)\.style\.display = d\.paid && !closed && !d\.finishedAt \? "" : "none"/);
});
test("用户协议写明了自助退租与清理时机", async () => {
	const terms = readFileSync(new URL("../../src/pages/rent/terms.astro", import.meta.url), "utf8");
	assert.match(terms, /我用完了（退租）/);
	assert.match(terms, /到期前 7 天、3 天、1 天/);
	assert.match(terms, /24 小时宽限期/);
});
