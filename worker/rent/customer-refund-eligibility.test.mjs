import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { handleRentApi } from "./index.js";

// 复核补充：订单已退款（或已取消）之后，refundEligibleAt / compensation 仍留在订单上，
// 客户查单的响应里如果照旧回 true，客户页会同时显示「已退款」和「按协议你可以要求退款」，
// 自相矛盾；补偿天数同理（钱都退了，N 天使用时间已经没有意义）。
// 修复后：这两个字段只在 status === "paid"（还在履约中的已付款订单）时展示。

const ORDER = "abcdef0123456789";
const EMAIL = "buyer@example.test";
const CODE = "123456";
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");

function makeKv(order) {
	const data = new Map([
		["ord:" + ORDER, JSON.stringify(order)],
		["otp:" + ORDER, JSON.stringify({ hash: sha256(ORDER + ":" + CODE), tries: 0, exp: Date.now() + 600000 })],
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

const verify = (kv) => handleRentApi(new Request("https://x.test/rent/api/order/otp-verify", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ no: ORDER, code: CODE }),
}), { KV: kv, RESEND_API_KEY: "test" });

const BASE_ORDER = {
	id: ORDER, name: "客户", email: EMAIL, amount: 1460, months: 1, deviceId: "",
	deliveredAt: 1797000000000, expiresAt: 1797025920000,
	refundEligibleAt: 2, compensation: { days: 1, hours: 30 },
};

test("已退款的订单：客户查单不再显示退款资格和补偿天数", async () => {
	const body = await (await verify(makeKv({ ...BASE_ORDER, status: "refunded" }))).json();
	assert.equal(body.status, "refunded");
	assert.equal(body.refundEligible, false, "已退款还提示「可以要求退款」是自相矛盾的");
	assert.equal(body.compensationDays, 0, "已退款后补偿天数没有使用意义，不再展示");
});

test("已取消的订单同样不显示这两个提示", async () => {
	const body = await (await verify(makeKv({ ...BASE_ORDER, status: "cancelled" }))).json();
	assert.equal(body.status, "cancelled");
	assert.equal(body.refundEligible, false);
	assert.equal(body.compensationDays, 0);
});

test("在租的已付款订单照旧显示（不改变原有行为）", async () => {
	const body = await (await verify(makeKv({ ...BASE_ORDER, status: "paid" }))).json();
	assert.equal(body.status, "paid");
	assert.equal(body.refundEligible, true, "已付款且超 24 小时未确认时仍要提示可退款");
	assert.equal(body.compensationDays, 1, "已补偿天数仍要展示");
});
