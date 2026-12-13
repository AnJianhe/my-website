import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 客户页库存轮询的「闲置」语义：
//   · 页面闲置 2 分钟停刷新，只认「继续更新」按钮恢复（省 KV 额度）
//   · 切到后台标签页立刻停，切回来再按闲置规则重新开始
const PAGE = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");

/** 抓出第二段脚本里库存轮询那一块，看看它到底做了什么 */
function pollingBlock() {
	const start = PAGE.indexOf("var IDLE_MS = 120000;");
	assert.ok(start > 0, "找不到库存轮询的闲置常量");
	const end = PAGE.indexOf("loadStock();\n            startStockPolling();", start);
	assert.ok(end > start, "找不到库存轮询的启动点");
	return PAGE.slice(start, end);
}

test("闲置 120 秒后停轮询，并且只认「继续更新」按钮恢复", () => {
	const block = pollingBlock();
	assert.match(block, /IDLE_MS = 120000/);
	assert.match(block, /Date\.now\(\) - stockIdleSince > IDLE_MS\) \{ pauseStockPolling\(\); return; \}/);
	assert.match(block, /stockResume/);
	assert.match(block, /只认这一个按钮/);
});

test("切到后台标签页会停掉定时器，不会在看不见的页面上继续刷", () => {
	const block = pollingBlock();
	const handlerStart = block.indexOf('document.addEventListener("visibilitychange"');
	assert.ok(handlerStart > 0, "库存轮询没有处理 visibilitychange");
	const handler = block.slice(handlerStart, handlerStart + 700);
	assert.match(handler, /if \(document\.hidden\)/);
	assert.match(handler, /clearInterval\(stockTimer\)/);
	assert.match(handler, /stockTimer = null/);
});

test("切回前台时：没被「闲置暂停」就恢复刷新，被暂停的要等客户点按钮", () => {
	const block = pollingBlock();
	const handlerStart = block.indexOf('document.addEventListener("visibilitychange"');
	const handler = block.slice(handlerStart, handlerStart + 700);
	assert.match(handler, /if \(stockPaused\) return;/);
	assert.match(handler, /loadStock\(\);/);
	assert.match(handler, /startStockPolling\(\);/);
});
