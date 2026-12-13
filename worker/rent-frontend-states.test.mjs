import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 前端这几处都是「看着正常、点下去没反应」的类型，用源码断言守住：
// 退款终态不能再付款 / 续费要真的填套餐 / 备份要带票据 / 查看订单要拿到交付字段。
const admin = readFileSync(new URL("../src/pages/rent/admin.astro", import.meta.url), "utf8");
const rent = readFileSync(new URL("../src/pages/rent.astro", import.meta.url), "utf8");

test("后台：已退款/已取消的订单不再渲染「确认到账」按钮", () => {
	assert.match(admin, /o\.status === 'refunded' \|\| o\.status === 'cancelled'/);
	assert.match(admin, /不可再确认到账/);
	// 按钮本身仍要在正常分支里存在，别把功能删了
	assert.match(admin, /data-action="paid"/);
	assert.match(admin, /标为未到账/);
});

test("后台：交付完成后不再显示「重置未完成」", () => {
	assert.match(admin, /o\.resetRequiredAt && o\.deliveryState !== 'done' && !o\.releasedAt/);
});

test("客户页：退款/取消有独立状态文案，并且不给付款入口", () => {
	assert.match(rent, /var closed = d\.status === "refunded" \? "已退款" : d\.status === "cancelled" \? "已取消" : ""/);
	assert.match(rent, /document\.getElementById\("payDeposit"\)\.style\.display = d\.paid \|\| closed \|\| dep/);
	assert.match(rent, /document\.getElementById\("uploadFull"\)\.style\.display = d\.paid \|\| closed \|\|/);
});

test("客户页：续费按 plan 字段填回平台/档位/月数，不再靠中文文案匹配", () => {
	assert.match(rent, /String\(d\.plan \|\| ""\)\.split\(":"\)/);
	assert.match(rent, /platEl\.value = platform/);
	assert.match(rent, /monEl\.value = String\(months\)/);
	assert.doesNotMatch(rent, /plan\.indexOf\("只租机器"\)/, "旧的错误字符串匹配必须消失");
});

test("客户页：创建备份要带上邮箱验证票据", () => {
	assert.match(rent, /body: JSON\.stringify\(\{ orderId: orderNo, ticket: lkTicket \}\)/);
});
