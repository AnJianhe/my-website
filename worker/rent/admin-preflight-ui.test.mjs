import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 接单预检入口在后台页面上：按钮 + 结果渲染；并且必须用 POST 调（drift/preflight 都是 POST 接口）。
const PAGE = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");

test("后台有「现在能不能接单」入口，并真的调 preflight", () => {
	assert.match(PAGE, /id="rent-preflight"/);
	assert.match(PAGE, /id="rent-preflight-out"/);
	assert.match(PAGE, /function renderPreflight\(result\)/);
	assert.match(PAGE, /await api\('preflight', \{\}\)/);
});

test("预检结果按项渲染状态色，并给出「可以接单 / 不建议接单」的总判断", () => {
	assert.match(PAGE, /可以接单/);
	assert.match(PAGE, /现在不建议接单/);
	assert.match(PAGE, /result\.canTakeOrders/);
	assert.match(PAGE, /color\[item\.status\]/);
});

test("对账和预检都必须是 POST（不传 body 会变 GET，只回 404）", () => {
	assert.match(PAGE, /await api\('drift', \{\}\)/);
	assert.doesNotMatch(PAGE, /await api\('drift'\)/);
	assert.match(PAGE, /await api\('preflight', \{\}\)/);
});
