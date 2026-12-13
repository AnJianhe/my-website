import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";
import { handleRentApi } from "./index.js";
import { createHash } from "node:crypto";

const sha256 = (value) => createHash("sha256").update(String(value)).digest("hex");
import { lateConfirmCompensation, paidEvidenceAt, DAY_MS } from "./late-confirm.js";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";
const HOUR = 3600000;

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, 'ready', '', 0)").run(DEVICE);
	return {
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
}

function makeEnv(orderExtra = {}) {
	const order = {
		id: ORDER, name: "客户", email: "buyer@example.test", contact: "微信：x",
		status: "reserved", months: 1, amount: 1460, plan: "claude:max:1",
		planName: "Claude Max · 1 个月", deviceId: "", createdAt: 1, ...orderExtra,
	};
	const data = new Map([
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 })],
		["u:admin", JSON.stringify({ name: "admin", role: "admin" })],
		["ord:" + ORDER, JSON.stringify(order)],
		["dev:" + DEVICE, JSON.stringify({ tokenHash: "h", orderId: "" })],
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


/** 和 admin.js 里同一套「按自然月加」的算法，测试里独立写一份，避免自证 */
function addMonthsLike(timestamp, months) {
	const d = new Date(timestamp + 9 * 3600000);
	const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
	const y = Math.floor(total / 12), m = total % 12;
	const day = Math.min(d.getUTCDate(), new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
	return Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()) - 9 * 3600000;
}
const confirmPaid = (env) => handleRentAdmin(new Request("https://example.com/api/admin/rent/paid", {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
	body: JSON.stringify({ id: ORDER, status: "paid" }),
}), env);

test("付款证据时间取最早的那个时间戳", () => {
	const now = 1_800_000_000_000;
	assert.equal(paidEvidenceAt({ paidClaimedAt: now - 3 * HOUR, receiptAt: now - 5 * HOUR }), now - 5 * HOUR);
	assert.equal(paidEvidenceAt({ paidClaimedAt: 0, receiptAt: now - 5 * HOUR }), now - 5 * HOUR);
	assert.equal(paidEvidenceAt({}), 0, "没有任何证据就是 0，不能瞎补");
});

test("只上传了全款截图没点「我已付款」，也要算证据", () => {
	const now = 1_800_000_000_000;
	assert.equal(paidEvidenceAt({ fullReceiptAt: now - 2 * HOUR }), now - 2 * HOUR);
	assert.equal(paidEvidenceAt({ fullReceiptAt: now - 2 * HOUR, paidClaimedAt: now - 14 * HOUR }), now - 14 * HOUR);
	const result = lateConfirmCompensation({ fullReceiptAt: now - 13 * HOUR }, now);
	assert.equal(result.days, 1, "只传了截图、超 12 小时确认的也要补天");
});

test("12 小时内确认：不补天", () => {
	const now = 1_800_000_000_000;
	const result = lateConfirmCompensation({ paidClaimedAt: now - 8 * HOUR }, now);
	assert.equal(result.days, 0);
	assert.equal(result.refundEligible, false);
});

test("超过 12 小时确认：补 1 天", () => {
	const now = 1_800_000_000_000;
	const result = lateConfirmCompensation({ paidClaimedAt: now - 13 * HOUR }, now);
	assert.equal(result.days, 1);
	assert.equal(result.refundEligible, false);
});

test("超过 24 小时：补 1 天且客户可退款", () => {
	const now = 1_800_000_000_000;
	const result = lateConfirmCompensation({ receiptAt: now - 30 * HOUR }, now);
	assert.equal(result.days, 1);
	assert.equal(result.refundEligible, true);
});

test("已经补过的不再补（重复点确认到账不能刷天数）", () => {
	const now = 1_800_000_000_000;
	const order = { paidClaimedAt: now - 40 * HOUR, compensation: { days: 1 } };
	const result = lateConfirmCompensation(order, now);
	assert.equal(result.days, 0);
	assert.equal(result.alreadyCompensated, true);
});

test("确认到账时超 12 小时：到期时间真的多一天，并记下补偿", async () => {
	const claimedAt = Date.now() - 13 * HOUR;
	const { env, kv } = makeEnv({ paidClaimedAt: claimedAt });
	const res = await confirmPaid(env);
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.ok, true, JSON.stringify(body));
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "paid");
	assert.equal(order.deviceId, DEVICE, "应该自动分配到一台空闲机器");
	assert.ok(order.compensation, "要留下补偿记录");
	assert.equal(order.compensation.days, 1);
	assert.equal(order.compensation.reason, "late-confirm");
	assert.equal(order.lateConfirmDays, 1);
	// 到期时间 = 自然月 + 1 天补偿（允许几分钟误差）
	const expected = addMonthsLike(Date.now(), 1) + DAY_MS;
	assert.ok(Math.abs(order.expiresAt - expected) < 10 * 60000, "到期时间要多 1 天：" + order.expiresAt);
});

test("12 小时内确认：不加天，也不留补偿记录", async () => {
	const { env, kv } = makeEnv({ paidClaimedAt: Date.now() - HOUR });
	const res = await confirmPaid(env);
	assert.equal(res.status, 200);
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "paid");
	assert.equal(order.compensation, undefined);
	const expected = addMonthsLike(Date.now(), 1);
	assert.ok(Math.abs(order.expiresAt - expected) < 10 * 60000);
});

test("超 24 小时确认：除了补天，还要标出退款资格给后台看", async () => {
	const { env, kv } = makeEnv({ receiptAt: Date.now() - 30 * HOUR });
	await confirmPaid(env);
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.compensation.days, 1);
	assert.ok(order.refundEligibleAt > 0, "超过 24 小时要标退款资格");
});

test("上传全款截图会记下 fullReceiptAt（12 小时规则要用的证据）", async () => {
	const { env, kv } = makeEnv({ status: "reserved" });
	const ticket = "e".repeat(32);
	kv.data.set("tkt-v2:" + ORDER, JSON.stringify({
		hash: sha256(ticket),
		emailHash: sha256("buyer@example.test"),
		exp: Date.now() + 600000,
	}));
	const res = await handleRentApi(new Request("https://x.test/rent/api/receipt", {
		method: "POST",
		headers: { "content-type": "application/json", origin: "https://x.test" },
		body: JSON.stringify({
			stage: "full", orderNo: ORDER, ticket,
			dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
		}),
	}), env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.ok(order.fullReceiptAt > 0, "要记下客户声称付全款的时间");
	assert.equal(order.status, "reserved", "收图不改订单状态");
});