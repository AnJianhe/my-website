import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 定金台账新增了 applied / refunded 两个状态（整单到账抵扣、客户不租了退还），
// 后台和客户页都要能看懂，而不是继续显示「已人工确认」。
const ADMIN = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");
const RENT = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");

test("后台定金核账：已抵扣 / 已退还都有独立说明", () => {
	assert.match(ADMIN, /rec\.status === 'applied'/);
	assert.match(ADMIN, /已在整单里抵扣/);
	assert.match(ADMIN, /rec\.status === 'refunded'/);
	assert.match(ADMIN, /已标记退还/);
});

test("后台可以标记定金退还，且提示「只记账不转账」", () => {
	assert.match(ADMIN, /path = 'deposit-refund'/);
	assert.match(ADMIN, /只记账，不会自动退钱/);
	assert.match(ADMIN, /await api\(path, body\)/);
});

test("客户查单页把「已抵扣 / 已退还」也写出来", () => {
	assert.match(RENT, /dep\.status === "applied" \? "已在整单里抵扣"/);
	assert.match(RENT, /dep\.status === "refunded" \? "已退还"/);
});
