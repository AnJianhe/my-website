import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// KV 是台账主路径、D1 是库存事务，两边没有共同事务，必然会漂。
// 对账接口（admin `drift`）早就有了，但后台页面从来没地方调用 —— 只有每天 0 点的 cron 打一行日志。
const PAGE = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");
const DRIFT = readFileSync(new URL("./drift.js", import.meta.url), "utf8");

test("后台有「检查漂移」入口，并且真的调 drift 接口", () => {
	assert.match(PAGE, /id="rent-drift-check"/);
	assert.match(PAGE, /id="rent-drift"/);
	assert.match(PAGE, /await api\('drift', \{\}\)/, 'drift 是 POST 接口，必须带 body');
	assert.match(PAGE, /function renderDrift\(result\)/);
});

test("把漂移的每一类都摊开写出来，而不是只给一个数字", () => {
	for (const marker of [
		"设备占用不一致",
		"已到账但没有机器",
		"设备在 KV 有、D1 没有",
		"设备在 D1 有、KV 没有",
		"D1 占用但订单不存在",
		"订单与设备互相不认",
		"有分配记录但设备是空的",
		"已付款但没有到期时间",
	]) {
		assert.ok(PAGE.includes(marker), "后台没显示这一类漂移：" + marker);
	}
});

test("页面用到的字段名和 drift.js 的返回一致（防止改名后静默显示 0）", () => {
	for (const field of [
		"occupancy",
		"paidWithoutDevice",
		"missingInD1",
		"missingInKv",
		"orphanOccupancy",
		"orderDeviceMismatch",
		"assignmentWithoutOwner",
		"paidWithoutExpiry",
		"checked",
		"total",
	]) {
		assert.match(DRIFT, new RegExp("\\b" + field + "\\b"), "drift.js 没有这个字段：" + field);
		assert.ok(PAGE.includes(field), "后台没用到 drift 的这个字段：" + field);
	}
});

test("对账只报告不自动改：页面不提供任何写入动作", () => {
	// 按钮只调 GET 类接口（api('drift') 不带 body），不出现 drift 相关的写操作
	assert.doesNotMatch(PAGE, /api\('drift-fix'\)/);
	// 带空 body 只是为了走 POST；对账接口本身只读（服务端不写任何一边）
	assert.match(PAGE, /await api\('drift', \{\}\)/);
	assert.doesNotMatch(PAGE, /api\('drift', \s*\{[^}]/);
});
