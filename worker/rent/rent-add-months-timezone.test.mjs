import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

// P2-E：index.js 的 addMonths 曾按 UTC+9（首尔）算月，而全站业务时间是北京 UTC+8。
// 交付时刻落在 UTC 15:00–16:00 且跨月末时，「本地日期」会比北京时间早一天落到下个月，
// 整月推算就可能差好几天。这里通过遗留的 /bind 入口验证实际写进订单的 expiresAt。

const ID = "a1b2c3d4e5f60718";
const DEVICE = "device-01";

function makeEnv(overrides = {}) {
	const order = {
		id: ID, status: "paid", months: 1, plan: "basic", deviceId: "",
		name: "客户", email: "buyer@example.test", ...overrides,
	};
	const data = new Map([
		["ord:" + ID, JSON.stringify(order)],
		["rent:inventory:" + DEVICE, JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready" })],
	]);
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

function bind(kv, deliveredAt, months) {
	if (months !== undefined) {
		const order = JSON.parse(kv.data.get("ord:" + ID));
		order.months = months;
		kv.data.set("ord:" + ID, JSON.stringify(order));
	}
	return handleRentApi(new Request("https://x.test/rent/api/bind", {
		method: "POST",
		headers: { authorization: "Bearer test-token", "content-type": "application/json" },
		body: JSON.stringify({ id: ID, deviceId: DEVICE, deliveredAt }),
	}), { KV: kv, ADMIN_TOKEN: "test-token" });
}

const expiresOf = (kv) => JSON.parse(kv.data.get("ord:" + ID)).expiresAt;

test("跨月末按北京时间（UTC+8）算月：2026-02-28T15:30Z 起租 1 个月得 03-28，不是首尔口径的 03-31", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeEnv();
	const res = await bind(kv, "2026-02-28T15:30:00Z");
	assert.equal(res.status, 200, await res.text());
	// 北京时间：2026-02-28 23:30 → +1 个月 → 2026-03-28 23:30(+08) = 2026-03-28T15:30Z
	assert.equal(expiresOf(kv), Date.parse("2026-03-28T15:30:00Z"));
	// 旧的 UTC+9 口径会先看成 2026-03-01 00:30，再 +1 月得到 03-31 15:30Z —— 差 3 天
	assert.notEqual(expiresOf(kv), Date.parse("2026-03-31T15:30:00Z"));
});

test("普通日期保持「交付时的墙上时间」不变：带 +08:00 的交付时间 +2 个月", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeEnv({ months: 2 });
	const res = await bind(kv, "2026-03-15T12:00:00+08:00");
	assert.equal(res.status, 200, await res.text());
	// 12:00(+08) → +2 月 → 05-15 12:00(+08) = 2026-05-15T04:00Z
	assert.equal(expiresOf(kv), Date.parse("2026-05-15T04:00:00Z"));
});

test("目标月没有这一天时夹到月末（非闰年 1 月 31 日 +1 个月 = 2 月 28 日）", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeEnv();
	const res = await bind(kv, "2026-01-31T20:00:00+08:00", 1);
	assert.equal(res.status, 200, await res.text());
	// 2026-01-31 20:00(+08) → 2 月没有 31 日 → 2026-02-28 20:00(+08) = 2026-02-28T12:00Z
	assert.equal(expiresOf(kv), Date.parse("2026-02-28T12:00:00Z"));
});
