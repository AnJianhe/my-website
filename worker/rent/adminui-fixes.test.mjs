import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 后台页 /rent/admin/ 的前端缺陷修复回归。这里只做源码级断言：
// 页面脚本是 <script is:inline>，没有构建期转译，行为只能靠读源码守住。
const PAGE = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");
const ADMIN = readFileSync(new URL("./admin.js", import.meta.url), "utf8");
const DELIVERY = readFileSync(new URL("./delivery.js", import.meta.url), "utf8");

/** 取一段源码，方便对某个处理分支做排除法断言 */
function slice(startMarker, endMarker) {
	const start = PAGE.indexOf(startMarker);
	const end = PAGE.indexOf(endMarker, start);
	assert.ok(start >= 0, "找不到起始标记：" + startMarker);
	assert.ok(end > start, "找不到结束标记：" + endMarker);
	return PAGE.slice(start, end);
}

test("P2-4：只有 admin 能用的按钮带 data-admin-only，登录后按角色隐藏", () => {
	// 对账 / 同步 D1 / 到期释放 后端都是 me.role !== "admin" 直接 403
	for (const id of ["rent-drift-check", "rent-sync-d1", "rent-expiry-check"]) {
		assert.match(
			PAGE,
			new RegExp('id="' + id + '"[^>]*data-admin-only="1"'),
			id + " 没有标 data-admin-only，rent_admin 会看到一个点了必 403 的按钮",
		);
	}
	// 页面必须真的按 root.dataset.adminRole 开关这些入口，而不是只写个标记
	assert.match(PAGE, /function applyAdminOnlyVisibility\(\)/);
	assert.match(PAGE, /for \(const node of root\.querySelectorAll\('\[data-admin-only="1"\]'\)\)/);
	assert.match(PAGE, /node\.style\.display = admin \? '' : 'none'/);
	assert.match(PAGE, /applyAdminOnlyVisibility\(\);/);
	// 后端 guard 与页面判断保持一致（防止哪天后端收紧、页面没跟上）
	assert.match(ADMIN, /if \(me\.role !== "admin"\) return fail\("只有 admin 能查看对账结果", 403\)/);
	assert.match(ADMIN, /if \(me\.role !== "admin"\) return fail\("只有 admin 能触发到期释放", 403\)/);
	assert.match(ADMIN, /if \(me\.role !== "admin"\) return fail\("只有 admin 能同步 D1 台账", 403\)/);
});

test("P1-3：快照下载不再整页导航，改用 fetch + blob + <a download>，失败只 toast", () => {
	// 旧实现 window.location.href = '/api/admin/rent/snapshot?...'：非 admin 会整页变成 403 JSON
	assert.doesNotMatch(PAGE, /window\.location\.href\s*=\s*['"]\/api\/admin\/rent\/snapshot/);
	assert.match(PAGE, /fetch\('\/api\/admin\/rent\/snapshot\?day=' \+ encodeURIComponent\(id\)/);
	assert.match(PAGE, /const blob = await response\.blob\(\)/);
	assert.match(PAGE, /link\.download = 'rent-snapshot-' \+ id \+ '\.json'/);
	assert.match(PAGE, /URL\.createObjectURL\(blob\)/);
	assert.match(PAGE, /toast\('下载快照失败：' \+ error\.message, 'error'\)/);
	// 快照列表渲染时也只有 admin 才出现「下载」按钮
	assert.match(PAGE, /const canDownload = root\.dataset\.adminRole === 'admin'/);
	assert.match(PAGE, /canDownload \? '<button type="button" data-action="snap-download"/);
	// 后端确认这个接口只给 admin（否则页面白隐藏）
	assert.match(ADMIN, /只有 admin 能下载完整快照/);
});

test("P2-5：订单卡片有「抹除信息」入口，仅 admin，且二次确认要求原样输入订单号", () => {
	// 渲染入口：带 data-admin-only，由 applyAdminOnlyVisibility 按角色隐藏；已抹除的单不再出现
	assert.match(PAGE, /if \(o\.anonymizedAt !== true\) \{/);
	assert.match(PAGE, /data-action="anonymize" data-admin-only="1" data-id="' \+ escape\(o\.id\) \+ '">抹除信息<\/button>/);
	// 卡片是 innerHTML 重绘，重绘后必须再收敛一次角色可见性
	assert.match(PAGE, /list\.map\(orderCard\)\.join\(''\)[\s\S]{0,400}applyAdminOnlyVisibility\(\);/);
	// 处理分支必须带 confirmOrderId（后端地址在 admin.js 的 anonymize 分支）
	assert.match(PAGE, /body = \{ id, confirmOrderId: id \}/);
	assert.match(PAGE, /typed\.trim\(\) !== id/);
	assert.match(ADMIN, /body\.confirmOrderId !== id\) return fail\("请确认订单号后再抹除", 409\)/);
	// 失败要有提示，不能说「操作未确认」就完事
	assert.match(PAGE, /抹除失败：' \+ \(error\.message \|\| '未知错误'\)/);
});

test("P2-16：「今天 09:00」在 9 点前不能生成未来时间", () => {
	// 打开绑定弹窗时按当前小时数禁用按钮，并解释原因
	assert.match(PAGE, /const tooEarly = new Date\(\)\.getHours\(\) < 9/);
	assert.match(PAGE, /nineBtn\.disabled = tooEarly/);
	// 点击处理里也兜底：9 点前填「现在」，不再无条件 setHours(9)
	assert.match(PAGE, /if \(now\.getHours\(\) < 9\)/);
	const branch = slice("document.getElementById('bind-today-9').addEventListener", "document.getElementById('bind-ok')");
	assert.match(branch, /bindTime\.value = toLocalInputValue\(Date\.now\(\)\)/);
	// 交付时间校验依旧是「不能是未来」，说明这个保护是必须的
	assert.match(PAGE, /交付时间不能是未来/);
});

test("P2-17：交付 409 时讲清「这台设备已有待交付任务」，并露出「标记交付失败」用于恢复", () => {
	// 后端真正的判重来源是设备待办 dly:（前端列表看不到）
	assert.match(DELIVERY, /这台设备已有待交付任务，请勿重复发起/);
	assert.match(PAGE, /error\.httpStatus === 409 && \/待交付任务\/\.test/);
	assert.match(PAGE, /这台设备已有待交付任务（可能是上一次发起没走完）/);
	// 失败后把本地状态标成 pending 并重绘，卡片才会出现「标记交付失败」
	assert.match(PAGE, /target\.deliveryState = 'pending'; renderOrders\(\)/);
	assert.match(PAGE, /标记交付失败/);
});

test("P2-18：状态筛选补齐「已退款 / 已取消」，STATUS_LABEL 同步", () => {
	assert.match(PAGE, /<option value="refunded">已退款<\/option>/);
	assert.match(PAGE, /<option value="cancelled">已取消<\/option>/);
	assert.match(PAGE, /cancelled: '已取消'/);
	// 终态单不能再点「确认到账」，这条既有保护不能被筛选改动破坏
	assert.match(PAGE, /o\.status === 'refunded' \|\| o\.status === 'cancelled'/);
});

test("P2-14：权限检查有 8 秒超时，超时/断网走「重试」而不是跳登录页", () => {
	const auth = slice("async function initAuth()", "async function initRentalAdmin()");
	assert.match(auth, /new AbortController\(\)/);
	assert.match(auth, /setTimeout\(\(\) => controller\.abort\(\), 8000\)/);
	assert.match(auth, /signal: controller\.signal/);
	assert.match(auth, /权限检查超时或网络错误/);
	// 重试按钮仍然由 catch 分支渲染
	assert.match(auth, /retry\.textContent = '重试'/);
});

test("P2-15：load() 有并发去重，进行中只排队一次而不是叠加请求", () => {
	assert.match(PAGE, /let loadInFlight = false;/);
	assert.match(PAGE, /let loadQueued = false;/);
	assert.match(PAGE, /if \(loadInFlight\) \{ loadQueued = true; return; \}/);
	assert.match(PAGE, /async function loadOnce\(\)/);
	// 真正的数据加载逻辑收在 loadOnce，load 只是去重壳
	const wrapper = slice("let loadInFlight = false;", "async function loadOnce()");
	assert.doesNotMatch(wrapper, /api\('orders'\)/);
	// 刷新按钮 / 自动刷新 / visibilitychange 仍然只调 load()
	assert.match(PAGE, /document\.getElementById\('rent-refresh'\)\.addEventListener\('click', load\)/);
	assert.match(PAGE, /setInterval\(autoTick, 90000\)/);
	assert.match(PAGE, /document\.addEventListener\('visibilitychange', \(\) => \{\s*if \(!document\.hidden\) load\(\);/);
});

test("P2-19：「最近搜过」用 escape() 完整转义，不再只换 < 和 \"", () => {
	assert.match(PAGE, /data-q="' \+ escape\(s\) \+ '">' \+ escape\(s\) \+ '<\/button>'/);
	assert.doesNotMatch(PAGE, /s\.replace\(\/"\/g, ''\)/);
	assert.doesNotMatch(PAGE, /s\.replace\(\/<\/g, '&lt;'\)/);
});

test("P2-24：筛选 / 搜索 / 优惠码 / 按订单号 / 绑定弹窗的控件都有可访问名称", () => {
	const ids = [
		"ordSearch",
		"ordStatus",
		"ordPlan",
		"ordRange",
		"ordSort",
		"ordArchive",
		"promo-kind",
		"promo-value",
		"promo-uses",
		"promo-prefix",
		"qo-order",
		"bind-device",
		"bind-time",
	];
	for (const id of ids) {
		assert.match(
			PAGE,
			new RegExp('id="' + id + '"[^>]*aria-label='),
			id + " 缺少 aria-label，读屏用户拿不到控件名",
		);
	}
});

test("定金退还拆成独立按钮：先查状态、原样输入订单号、备注必填；「定金核账」不再触发退还", () => {
	// 独立入口：终态单和测试单不渲染；是否真有已确认定金前端不总知道，点了再查
	assert.match(PAGE, /o\.status !== 'refunded' && o\.status !== 'cancelled' && o\.isTest !== true/);
	assert.match(PAGE, /data-action="deposit-refund"[^>]*>标记定金已退还</);
	// 点击时先读一次定金状态，不是 confirmed 直接拒绝（避免把错状态写成已退还）
	assert.match(PAGE, /dep\.status !== 'confirmed'/);
	assert.match(PAGE, /只有已人工确认的定金才能标记退还/);
	assert.match(PAGE, /typed\.trim\(\) !== id/);
	assert.match(PAGE, /if \(!reference\.trim\(\)\)/);
	assert.match(PAGE, /只记账，不会自动退钱/);
	// 「定金核账」的 confirmed 分支改成只读，不再发 deposit-refund
	const review = slice("button.dataset.action === 'deposit-review'", "button.dataset.action === 'deposit-refund'");
	assert.match(review, /rec\.status === 'confirmed'/);
	assert.doesNotMatch(review, /path = 'deposit-refund'/);
	assert.match(review, /要退还请点订单卡片上的「标记定金已退还」/);
	// 后端接口与字段保持一致：deposit-refund 只记账，reference 由页面传入
	assert.match(ADMIN, /if \(path === "deposit-refund"\)/);
	assert.match(PAGE, /body = \{ id, confirmOrderId: id, reference: reference\.trim\(\) \}/);
});

test("客户已退款订单不再显示「可退款」徽标（防御后端 refundEligible 字段残留）", () => {
	// 徽标只在「已到账」时才有意义；后端字段修好后这里只是兜底
	assert.match(PAGE, /o\.refundEligibleAt && o\.status === 'paid' \?/);
});

test("改动区域不含 Safari < 13.4 不支持的语法（?? / 可选链 / 可选 catch）", () => {
	// 这些是新旧浏览器都会整段 SyntaxError 的写法，改动到的分支必须干净
	const regions = [
		slice("async function initAuth()", "async function initRentalAdmin()"),
		slice("button.dataset.action === 'snap-download'", "button.dataset.action === 'timeline'"),
		slice("function renderHistory()", "if (ordSearch) {"),
	];
	for (const region of regions) {
		assert.doesNotMatch(region, /\?\?/, "改动区域仍有 ??");
		assert.doesNotMatch(region, /\?\./, "改动区域仍有可选链");
		assert.doesNotMatch(region, /catch\s*\{/, "改动区域仍有省略异常绑定的 catch {");
	}
	// escape() 本身也去掉了 ??，两个分支共用它时不至于连带报错
	assert.doesNotMatch(PAGE, /String\(value \?\? ''\)/);
});
