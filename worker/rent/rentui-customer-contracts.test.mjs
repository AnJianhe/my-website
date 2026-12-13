// 客户页 /rent/ 的前后端契约回归。
//
// 这里全是「前端读后端根本不返回的字段」「下载把整页导航成裸 JSON」「成功后还能再下第二单」
// 这类线上会真实坑到客户的缺陷，用源码文本断言守住，避免以后又被改回去。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const PAGE = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
const inline = PAGE.match(/<script is:inline>([\s\S]*?)<\/script>/);
assert.ok(inline, "rent.astro 里应该有 <script is:inline> 客户脚本");
const SCRIPT = inline[1];

test("找回订单只用后端 message，不再读后端从不返回的 count/orders", () => {
	assert.match(SCRIPT, /\/rent\/api\/order\/find/);
	// 后端 /order/find 只回统一话术（防邮箱枚举），前端只能把 message 原样反馈
	assert.match(SCRIPT, /setMsg\(d\.message \|\|/);
	assert.doesNotMatch(SCRIPT, /d\.count/);
	assert.doesNotMatch(SCRIPT, /d\.orders/);
	assert.doesNotMatch(SCRIPT, /findResult/, "findResult 的渲染死代码应已删除");
	assert.doesNotMatch(PAGE, /id="findResult"/, "页面里不该再留 #findResult 容器");
});

test("找回订单按钮有 busy 态和 60 秒冷却，避免连点重复发信", () => {
	assert.match(SCRIPT, /var FIND_COOLDOWN_MS = 60000;/);
	assert.match(SCRIPT, /if \(findBusy\) return;/);
	assert.match(SCRIPT, /findBtn\.disabled = true;/);
	assert.match(SCRIPT, /findBtn\.textContent = "发送中…";/);
	assert.match(SCRIPT, /findCooldownUntil = Date\.now\(\) \+ FIND_COOLDOWN_MS;/);
	assert.match(SCRIPT, /waitMs > 0/);
});

test("下载备份先查 status 再 fetch/blob，不把整页导航成裸 JSON", () => {
	// 后端 /backup/status 的签名是 GET ?no=<订单号>&pass=<密码>
	assert.match(SCRIPT, /\/rent\/api\/backup\/status\?no=/);
	assert.match(SCRIPT, /function downloadBackup\(orderNo, password, btn\)/);
	assert.match(SCRIPT, /URL\.createObjectURL\(blob\)/);
	assert.match(SCRIPT, /a\.download = name;/);
	assert.match(SCRIPT, /r\.blob\(\)/);
	// 关键：不能再有整页跳转
	assert.doesNotMatch(SCRIPT, /window\.location\.href\s*=/);
	assert.doesNotMatch(SCRIPT, /location\.href\s*=/);

	const fn = SCRIPT.slice(SCRIPT.indexOf("function downloadBackup"));
	const statusAt = fn.indexOf("/rent/api/backup/status?no=");
	const downloadAt = fn.indexOf("/rent/api/backup/download?no=");
	assert.ok(statusAt >= 0 && downloadAt > statusAt, "必须先查 status 再拼下载地址");
	assert.match(fn, /d\.status !== "stored"/, "只有 stored 状态才允许下载");
});

test("备份下载失败只在页面内提示（backupMsg），不离开当前页", () => {
	const fn = SCRIPT.slice(SCRIPT.indexOf("function downloadBackup"));
	assert.match(fn, /var fail = function \(text\)/);
	assert.match(fn, /fail\(\(e && e\.error\) \|\| "下载失败，请稍后重试"\)/);
	assert.match(fn, /fail\("下载失败，请检查网络后重试"\)/);
	// 后端这两个接口目前只支持 GET + query 里的密码，注释里要写清楚，不能假装已经支持 token
	assert.match(SCRIPT, /只支持 GET/);
});

test("备份文案不再自相矛盾，且如实说明「已有备份不会覆盖」", () => {
	assert.doesNotMatch(PAGE, /把密码发给客服/);
	assert.match(PAGE, /我们也打不开、也不需要你的密码/);
	// 后端已有备份时返回 409 且不会覆盖，但它的 error 文案写成「重新备份会覆盖上一次」
	assert.match(SCRIPT, /__status === 409/);
	assert.match(SCRIPT, /不会覆盖也不会重新生成/);
	assert.match(SCRIPT, /不会覆盖旧备份/);
});

test("退租确认框换行是真正的 \\n，不是字面量反斜杠 n", () => {
	const line = SCRIPT.split("\n").find((l) => l.includes("确认已经用完这台机器了吗"));
	assert.ok(line, "找不到退租确认框文案");
	assert.ok(line.includes("？\\n确认后"), "确认框应使用真正的换行转义 \\n");
	assert.ok(!line.includes("\\\\n"), "不能再出现字面量反斜杠反斜杠 n（弹窗里会显示成 \\n 文本）");
});

test("下单成功后锁死提交按钮，并提示「未付款可继续用本单」", () => {
	const start = SCRIPT.indexOf("window.__rentSubmitId = null;");
	assert.ok(start >= 0, "找不到下单成功分支");
	const end = SCRIPT.indexOf('funnel("submit")', start);
	assert.ok(end > start);
	const successBlock = SCRIPT.slice(start, end);
	assert.match(successBlock, /btn\.disabled = true;/);
	assert.doesNotMatch(successBlock, /btn\.disabled = false;/);
	assert.match(successBlock, /btn\.textContent = "订单已提交";/);
	assert.match(successBlock, /已提交，未付款可继续用本单/);
	// 回车等隐式提交也要拦
	assert.match(SCRIPT, /if \(btn && btn\.disabled\) return;/);
});

test("查询订单有 busy 态，成功后清空验证码，失败时清掉上一次结果", () => {
	assert.match(SCRIPT, /lookupBtn\.disabled = true;/);
	assert.match(SCRIPT, /lookupBtn\.textContent = "查询中…";/);
	assert.match(SCRIPT, /lookupBtn\.textContent = "查询订单";/);
	assert.match(SCRIPT, /var clearLookup = function \(\)/);
	assert.match(SCRIPT, /box\.classList\.add\("hidden"\)/);
	assert.match(SCRIPT, /clearLookup\(\);\s*\n\s+lkMsg\(\(d && d\.error\) \|\| "查询失败"/);
	assert.match(SCRIPT, /if \(codeEl\) codeEl\.value = "";/);
});

test("自助开票/报障已接上 /rent/api/order/request（需邮箱票据）", () => {
	assert.match(SCRIPT, /var serviceRequestUrl = "\/rent\/api\/order\/request";/);
	assert.match(SCRIPT, /kind: kind\.value/);
	assert.match(SCRIPT, /ticket: lkTicket/);
	assert.match(SCRIPT, /if \(!lkTicket\) \{ box\.classList\.add\("hidden"\); return; \}/);
	assert.doesNotMatch(SCRIPT, /自助开票和报障暂不可用/);
});

test("退租成功后更新进度条并清掉期满提示", () => {
	assert.match(SCRIPT, /已退租，机器已释放回池子/);
	assert.match(SCRIPT, /progressBox\.textContent =/);
	assert.match(SCRIPT, /lkOrder\.finishedAt = Date\.now\(\);/);
});

test("上传 stage 用发起时的闭包决定隐藏哪个按钮，不在响应时读 lkStage", () => {
	assert.match(SCRIPT, /var uploadStage = lkStage;/);
	assert.match(SCRIPT, /stage: uploadStage/);
	assert.match(SCRIPT, /if \(uploadStage === "deposit"\)/);
	assert.doesNotMatch(SCRIPT, /stage: lkStage/);
	assert.doesNotMatch(SCRIPT, /if \(lkStage === "deposit"\)/);
});

test("开始日期/续费日期按北京时间取日期，不再用 UTC 截断", () => {
	assert.match(SCRIPT, /function fmtBeijingDate\(ts\)/);
	assert.match(SCRIPT, /var today = fmtBeijingDate\(Date\.now\(\)\);/);
	assert.match(SCRIPT, /dateEl\.min = today;/);
	assert.match(SCRIPT, /startEl\.value = fmtBeijingDate\(Number\(d\.expiresAt\) \+ 86400000\);/);
	assert.doesNotMatch(SCRIPT, /toISOString\(\)\.slice\(0, 10\)/);
	// 无论库存请求成败都要先设开始日期
	const bootStart = SCRIPT.indexOf("fillTiers();");
	const callAt = SCRIPT.indexOf("applyStartDateDefaults();", bootStart);
	const stockAt = SCRIPT.indexOf("loadStock();", bootStart);
	assert.ok(callAt > bootStart && stockAt > callAt, "applyStartDateDefaults 应在 loadStock 之前无条件调用");
});

test("闲置轮询约 2 分钟停（60 秒 tick 的抖动不再拖到第 3 分钟）", () => {
	assert.match(SCRIPT, /var IDLE_MS = 120000;/);
	assert.match(SCRIPT, /stockTickCount\+\+;/);
	assert.match(SCRIPT, /if \(stockTickCount >= 2\) \{ pauseStockPolling\(\); return; \}/);
	// 保留按时间比较的兜底，同时注释与行为对齐
	assert.match(SCRIPT, /Date\.now\(\) - stockIdleSince > IDLE_MS/);
	assert.match(SCRIPT, /第 2 个 tick（约 2 分钟）就停/);
});

test("「更新于」统一北京时间，不再用浏览器本地时间", () => {
	assert.match(SCRIPT, /set\("stockUpdated", "更新于 " \+ fmtBeijing\(Date\.now\(\)\) \+ "（北京时间）"\);/);
	assert.doesNotMatch(SCRIPT, /toLocaleTimeString/);
});

test("删掉指向不存在元素的死代码（#receiptFile / #receiptMsg）", () => {
	assert.doesNotMatch(SCRIPT, /getElementById\("receiptFile"\)/);
	assert.doesNotMatch(SCRIPT, /getElementById\("receiptMsg"\)/);
	assert.doesNotMatch(SCRIPT, /setReceiptMsg/);
});
