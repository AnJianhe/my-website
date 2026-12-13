import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 后台「机器回本」只能按机器租金算（会员月费是刚性支出）。
// 价目表只有标准档，客户买非标月数（2 个月、4 个月）时以前直接当 0 元，
// 结果回本被低估、整笔钱还被误算成会员费。这里盯住折算逻辑。
const PAGE = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");
const BEGIN = "/* RENT_PAYBACK_BEGIN */";
const END = "/* RENT_PAYBACK_END */";

function rentMachinePrice() {
	const start = PAGE.indexOf(BEGIN);
	const end = PAGE.indexOf(END);
	assert.ok(start > 0 && end > start, "admin.astro 里找不到 rentMachinePrice 实现");
	const source = PAGE.slice(start + BEGIN.length, end);
	return new Function(source + "\nreturn rentMachinePrice;")();
}

const PRICES = { 1: 1000, 3: 2700, 6: 4800, 12: 8400 };

test("标准档直接命中价目表", () => {
	const pick = rentMachinePrice();
	assert.deepEqual(pick(PRICES, 1), { price: 1000, exact: true, estimated: false, known: true });
	assert.equal(pick(PRICES, 3).price, 2700);
	assert.equal(pick(PRICES, "12").price, 8400, "字符串月数也要认");
});

test("非标月数按最近标准档等比折算", () => {
	const pick = rentMachinePrice();
	// 2 个月：离 1 和 3 一样近（差 1），取小的那档 → 1000 * 2 = 2000
	assert.deepEqual(pick(PRICES, 2), { price: 2000, exact: false, estimated: true, known: true });
	// 4 个月：最近 3 个月档 → 2700 / 3 * 4 = 3600
	assert.equal(pick(PRICES, 4).price, 3600);
	// 8 个月：最近 6 个月档 → 4800 / 6 * 8 = 6400
	assert.equal(pick(PRICES, 8).price, 6400);
});

test("价目表拿不到或月数无效时算「不知道」，不能当成 0 元", () => {
	const pick = rentMachinePrice();
	for (const [prices, months] of [[null, 1], [{}, 1], [{ 1: 0 }, 1], [PRICES, 0], [PRICES, -2], [PRICES, "abc"], [PRICES, undefined]]) {
		const result = pick(prices, months);
		assert.equal(result.known, false, "这些情况必须标成不知道：" + JSON.stringify([prices, months]));
		assert.equal(result.price, 0);
	}
});

test("后台页面用折算结果算回本，并就「估的」「缺价目」给出提示", () => {
	assert.match(PAGE, /rentMachinePrice\(machinePrices, monthsOf\(x\)\)/);
	assert.match(PAGE, /按档位折算/);
	assert.match(PAGE, /没有价目，未计入回本/);
	assert.doesNotMatch(PAGE, /machinePrices && machinePrices\[monthsOf\(x\)\]/, "不该再退回「取不到就算 0」的老写法");
});
