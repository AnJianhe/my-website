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
	assert.match(rent, /var closed = d\.status === "refunded" \? "已退款" : d\.status === "cancelled" \? "已取消" : d\.finishedAt \? "已退租" : ""/);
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

test("客户页：定金与全款截图是两个独立入口，付了定金不会落到全款槽", () => {
	// 真实事故：客户付了定金、点了唯一的「上传已付款截图」，截图进全款槽，
	// 后台「定金核账」看不到，只能人工去 KV 里翻。
	assert.match(rent, /id="uploadDeposit"/);
	assert.match(rent, /id="uploadFull"/);
	assert.match(rent, /document\.getElementById\("uploadDeposit"\)\.addEventListener\("click", function \(\) \{/);
	// 定金按钮把 stage 设成 deposit，全款按钮设成 full，互不覆盖
	const depositHandler = rent.slice(rent.indexOf('document.getElementById("uploadDeposit").addEventListener'));
	const fullHandlerAt = rent.indexOf('document.getElementById("uploadFull").addEventListener');
	assert.ok(depositHandler.length > 0);
	assert.ok(fullHandlerAt > 0);
	assert.match(depositHandler.slice(0, 400), /lkStage = "deposit"/);
	assert.match(rent.slice(fullHandlerAt, fullHandlerAt + 400), /lkStage = "full"/);
});

test('后台：删除测试单只对未付款测试单显示，未到账文案按提交状态区分', () => {
	assert.match(admin, /o\.status === 'pending' && !o\.paidAt && !o\.deviceId/);
	assert.match(admin, /已标记为未到账；设备占用与交付不受影响/);
	assert.match(admin, /body\.status === 'pending'/);
});

test('后台：加载失败提示写到真实元素上（不再赋值给 window.status 导致静默失败）', () => {
	assert.match(admin, /var statusEl = document\.getElementById\('rent-status'\)/);
	assert.doesNotMatch(admin, /^\s+status\.textContent = '后台数据加载失败/m);
});

test('客户页：上传失败后清空 file input，同一张图能重选', () => {
	assert.match(rent, /var fileInput = this;/);
	assert.match(rent, /fileInput\.value = "";/);
});

test('后台：交付时间校验与后端一致（不再放行未来 60 秒）', () => {
	assert.doesNotMatch(admin, /ts > Date\.now\(\) \+ 60000/);
	assert.match(admin, /if \(ts > Date\.now\(\)\) return setMsg/);
});
