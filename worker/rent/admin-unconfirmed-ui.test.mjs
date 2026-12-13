import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 协议承诺 12 小时内确认收款；后台订单卡片要能看出「这单已经等了多久」，
// 不然只能靠翻时间线自己算。
const PAGE = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");
const BEGIN = "/* RENT_UNCONFIRMED_BEGIN */";
const END = "/* RENT_UNCONFIRMED_END */";
const HOUR = 3600000;

function hours() {
	const start = PAGE.indexOf(BEGIN);
	const end = PAGE.indexOf(END);
	assert.ok(start > 0 && end > start, "admin.astro 里找不到 rentUnconfirmedHours");
	const source = PAGE.slice(start + BEGIN.length, end);
	return new Function(source + "\nreturn rentUnconfirmedHours;")();
}

test("客户说付了、还没确认：按最早的付款证据算等待小时", () => {
	const at = hours();
	const now = 1_800_000_000_000;
	assert.equal(at({ status: "reserved", paidClaimedAt: now - 13 * HOUR }, now), 13);
	assert.equal(at({ status: "pending", fullReceiptAt: now - 2.5 * HOUR }, now), 2.5);
	// 两个证据取最早的
	assert.equal(at({ status: "reserved", paidClaimedAt: now - 2 * HOUR, fullReceiptAt: now - 20 * HOUR }, now), 20);
});

test("已到账 / 已退款 / 已取消 / 没有付款证据：不算「待确认」", () => {
	const at = hours();
	const now = 1_800_000_000_000;
	for (const order of [
		{ status: "paid", paidClaimedAt: now - 20 * HOUR },
		{ status: "refunded", paidClaimedAt: now - 20 * HOUR },
		{ status: "cancelled", paidClaimedAt: now - 20 * HOUR },
		{ status: "reserved" },
		{ status: "reserved", paidClaimedAt: 0 },
	]) {
		assert.equal(at(order, now), null, JSON.stringify(order));
	}
	assert.equal(at(null, now), null);
});

test("订单卡片真的把「待确认 + 已等多久」画出来，超过 12 小时会提示补偿", () => {
	assert.match(PAGE, /rentUnconfirmedHours\(o\)/);
	assert.match(PAGE, /客户说已付款，已等 /);
	assert.match(PAGE, /已超协议承诺的 12 小时/);
	assert.match(PAGE, /\+ waitedRow/);
});
