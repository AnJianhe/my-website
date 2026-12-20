import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// 客户查单页的尾款展示回归。
// 线上真实事故：订单 1460、已确认定金 199 后，查单仍把 1460 标成「应付」，
// 再追加一行「尾款：¥1,261（应付 ¥1,460 − 已确认定金 ¥199）」；客户只看
// 「应付」就可能按全款再付一次。这里从 rent.astro 抽出真实查单渲染逻辑跑运行时断言。
const rent = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");

function section(source, start, end) {
	const i = source.indexOf(start);
	const j = source.indexOf(end, i + start.length);
	assert.ok(i >= 0 && j > i, `missing section ${start}`);
	return source.slice(i, j);
}

const lookup = section(
	rent,
	"                            lkOrder = d;",
	"                        })\n                        .catch(function () {",
);

function harness() {
	const els = new Map();
	function element(id) {
		if (!els.has(id)) {
			els.set(id, {
				textContent: "",
				innerHTML: "",
				style: {},
				classList: { add() {}, remove() {} },
				scrollIntoView() {},
				addEventListener() {},
			});
		}
		return els.get(id);
	}
	const ctx = {
		document: { getElementById: element },
		escape: String,
		fmtBeijing: () => "日期",
		renderProgress() {},
		renderCredential() {},
		renderService() {},
		lkMsg() {},
		codeEl: null,
		Number,
		Date,
		Math,
		Event: class {},
		startRenew() {},
		selected: new Set(),
		queuePositions: new Map(),
		STATUS_LABEL: { pending: "待付款", paid: "已到账", refunded: "已退款", cancelled: "已取消" },
		date: () => "日期",
		rentUnconfirmedHours: () => null,
		orderTimeline: () => "",
	};
	vm.createContext(ctx);
	vm.runInContext("function applyLookup(d) {\n" + lookup + "\n}", ctx);
	return { ctx, element };
}

const base = {
	orderNo: "TEST",
	id: "TEST",
	planName: "套餐",
	amount: 1000,
	discount: 0,
	deposit: 100,
	depositConfirmed: 100,
	balanceDue: 900,
	depositRecord: { status: "confirmed", amount: 100 },
	status: "pending",
	paid: false,
	reserved: false,
	fullReceiptSubmitted: false,
};

function run(overrides) {
	const { ctx, element } = harness();
	ctx.applyLookup({ ...base, ...overrides });
	return { element, info: element("lkInfo").textContent };
}

test("1000 总价 + 已确认定金 100：主文案是待补尾款 900，不再把 1000 写成应付", () => {
	const { element, info } = run({});
	assert.match(info, /待补尾款：¥900/);
	assert.match(info, /订单金额 ¥1,000 − 已确认定金 ¥100/);
	assert.doesNotMatch(info, /应付/);
	assert.doesNotMatch(info, /应付 ¥1,000/);
	assert.equal(element("uploadFull").textContent, "上传尾款截图 ¥900");
	assert.equal(element("uploadFull").style.display, "");
	assert.equal(element("payDeposit").style.display, "none");
	assert.equal(element("uploadDeposit").style.display, "none");
});

test("线上真实档位 1460 + 已确认定金 199：待补尾款 1261，订单金额 1460", () => {
	const { element, info } = run({
		planName: "Claude Max · 1 个月",
		amount: 1460,
		deposit: 199,
		depositConfirmed: 199,
		balanceDue: 1261,
		depositRecord: { status: "confirmed", amount: 199 },
	});
	assert.match(info, /待补尾款：¥1,261/);
	assert.match(info, /订单金额 ¥1,460 − 已确认定金 ¥199/);
	assert.doesNotMatch(info, /应付/);
	assert.equal(element("uploadFull").textContent, "上传尾款截图 ¥1,261");
	assert.equal(element("uploadFull").style.display, "");
});

test("pending_review：主金额仍为全额 1460，但改称订单金额并明确尚未抵扣、勿重复付款", () => {
	const { element, info } = run({
		amount: 1460,
		deposit: 199,
		depositConfirmed: 0,
		balanceDue: 1460,
		depositRecord: { status: "pending_review", amount: 199 },
	});
	assert.match(info, /订单金额 ¥1,460/);
	assert.match(info, /定金截图已提交，待人工核对，尚未抵扣，请勿重复付款/);
	assert.doesNotMatch(info, /应付/);
	assert.doesNotMatch(info, /待补尾款：/);
	assert.equal(element("payDeposit").style.display, "none");
	assert.equal(element("uploadDeposit").style.display, "none");
	// 保留上传入口：客户若改付全款仍可上传；文案已警告勿重复付款
	assert.equal(element("uploadFull").textContent, "上传全款截图");
	assert.equal(element("uploadFull").style.display, "");
});

test("已到账终态：显示无需再付，不再出现应付或待补尾款，付款入口隐藏", () => {
	const { element, info } = run({
		status: "paid",
		paid: true,
		amount: 1460,
		deposit: 199,
		depositConfirmed: 199,
		balanceDue: 0,
		depositRecord: { status: "applied", amount: 199 },
	});
	assert.match(info, /状态：已到账/);
	assert.match(info, /订单金额 ¥1,460/);
	assert.match(info, /无需再付/);
	assert.doesNotMatch(info, /应付/);
	assert.doesNotMatch(info, /待补尾款/);
	for (const id of ["payDeposit", "uploadDeposit", "uploadFull"]) {
		assert.equal(element(id).style.display, "none", id);
	}
});

test("退款/取消/已退租终态：无需再付，不显示应付或待补尾款", () => {
	const cases = [
		{ status: "refunded", paid: false, depositRecord: { status: "refunded", amount: 199 }, depositConfirmed: 0, balanceDue: 0 },
		{ status: "cancelled", paid: false, depositRecord: null, depositConfirmed: 0, balanceDue: 0 },
		{ status: "paid", paid: true, finishedAt: 1, depositRecord: { status: "applied", amount: 199 }, depositConfirmed: 199, balanceDue: 0 },
	];
	for (const extra of cases) {
		const { element, info } = run({ ...extra });
		assert.match(info, /无需再付/, JSON.stringify(extra));
		assert.doesNotMatch(info, /应付/, JSON.stringify(extra));
		assert.doesNotMatch(info, /待补尾款/, JSON.stringify(extra));
		assert.equal(element("uploadFull").style.display, "none");
		assert.equal(element("payDeposit").style.display, "none");
	}
});

test("无定金订单：保留应付全额 1460，按钮/上传仍是全款口径", () => {
	const { element, info } = run({
		amount: 1460,
		deposit: 199,
		depositConfirmed: 0,
		balanceDue: 1460,
		depositRecord: null,
	});
	assert.match(info, /应付 ¥1,460/);
	assert.doesNotMatch(info, /待补尾款/);
	assert.equal(element("uploadFull").textContent, "上传全款截图");
	assert.equal(element("uploadFull").style.display, "");
	assert.equal(element("payDeposit").textContent, "付定金 ¥199");
	assert.notEqual(element("payDeposit").style.display, "none");
	assert.notEqual(element("uploadDeposit").style.display, "none");
});

test("优惠已计入 amount：订单 900（原价 1000 − 优惠 100）、确认定金 180 → 待补 720，不重复扣优惠", () => {
	const { element, info } = run({
		amount: 900,
		discount: 100,
		deposit: 180,
		depositConfirmed: 180,
		balanceDue: 720,
		depositRecord: { status: "confirmed", amount: 180 },
	});
	assert.match(info, /待补尾款：¥720/);
	assert.match(info, /订单金额 ¥900 − 已确认定金 ¥180/);
	assert.match(info, /已优惠 ¥100（已计入订单金额，不再重复扣减）/);
	assert.doesNotMatch(info, /待补尾款：¥620/);
	assert.doesNotMatch(info, /待补尾款：¥440/);
	assert.doesNotMatch(info, /应付/);
	assert.equal(element("uploadFull").textContent, "上传尾款截图 ¥720");
});

test("尾款截图已提交待核对：保留待补尾款，但注明尾款截图已提交、勿重复付款，隐藏上传入口", () => {
	const { element, info } = run({
		amount: 1460,
		deposit: 199,
		depositConfirmed: 199,
		balanceDue: 1261,
		depositRecord: { status: "confirmed", amount: 199 },
		fullReceiptSubmitted: true,
	});
	assert.match(info, /待补尾款：¥1,261/);
	assert.match(info, /尾款截图已提交，待人工核对，请勿重复付款/);
	assert.equal(element("uploadFull").style.display, "none");
});

function runUploadFullClick(lkOrder) {
	const start = rent.indexOf('document.getElementById("uploadFull").addEventListener("click", function () {');
	const end = rent.indexOf('document.getElementById("lkReceiptFile").addEventListener("change"', start);
	assert.ok(start >= 0 && end > start, "找不到 uploadFull 点击处理器");
	const block = rent.slice(start, end);
	const fnStart = block.indexOf("function () {") + "function () {".length;
	const fnEnd = block.lastIndexOf("});");
	assert.ok(fnEnd > fnStart, "找不到 uploadFull 点击处理器函数体");
	const body = block.slice(fnStart, fnEnd);
	const qrCalls = [];
	const msgs = [];
	const ctx = {
		lkOrder,
		lkStage: "full",
		Number,
		Math,
		document: {
			getElementById() {
				return { innerHTML: "", classList: { add() {}, remove() {} } };
			},
		},
		renderQrInto(_el, amount) {
			qrCalls.push(amount);
		},
		lkMsg(text) {
			msgs.push(text);
		},
	};
	vm.runInNewContext("(function () {" + body + "})()", ctx);
	return { qrCalls, msgs, stage: ctx.lkStage };
}

test("已确认定金后点「上传尾款截图」：二维码金额用 balanceDue，提示不再按全款引导", () => {
	for (const item of [
		{ tail: 900, full: 1000, dep: 100 },
		{ tail: 1261, full: 1460, dep: 199 },
	]) {
		const result = runUploadFullClick({
			_tailMode: true,
			_tailDue: item.tail,
			_fullAmount: item.full,
			_confirmedDeposit: item.dep,
			amount: item.full,
			deposit: item.dep,
			depositRecord: { status: "confirmed", amount: item.dep },
		});
		assert.deepEqual(result.qrCalls, [item.tail], JSON.stringify(item));
		assert.equal(result.stage, "full");
		assert.match(result.msgs[0], new RegExp("请扫码付尾款 ¥" + item.tail.toLocaleString("zh-CN")));
		assert.match(result.msgs[0], new RegExp("订单金额 ¥" + item.full.toLocaleString("zh-CN") + " − 已确认定金 ¥" + item.dep.toLocaleString("zh-CN")));
		assert.match(result.msgs[0], new RegExp("请勿按全款 ¥" + item.full.toLocaleString("zh-CN") + " 重复付款"));
		assert.doesNotMatch(result.msgs[0], /请扫码付全款/);
	}
});

test("pending_review 点击上传全款入口：不渲染二维码，只提示待核对/勿重复付款，不再指向已隐藏的定金上传", () => {
	const result = runUploadFullClick({
		_tailMode: false,
		_depositPending: true,
		amount: 1460,
		deposit: 199,
		depositRecord: { status: "pending_review", amount: 199 },
	});
	assert.deepEqual(result.qrCalls, []);
	assert.match(result.msgs[0], /尚未抵扣，请勿重复付款/);
	assert.doesNotMatch(result.msgs[0], /上传定金截图/);
});

test("源码约束：旧的主「应付 ¥amount + 尾款」双口径消失，尾款公式/按钮/二维码用 balanceDue", () => {
	assert.doesNotMatch(rent, /d\.planName \+ "　应付 ¥" \+ Number\(d\.amount\)/);
	assert.doesNotMatch(rent, /\+ "　尾款：¥" \+ Number\(d\.balanceDue\)/);
	assert.match(rent, /"　待补尾款：¥" \+ tailDue\.toLocaleString\("zh-CN"\)/);
	assert.match(rent, /"（订单金额 ¥" \+ amount\.toLocaleString\("zh-CN"\) \+ " − 已确认定金 ¥" \+ confirmedDeposit\.toLocaleString\("zh-CN"\) \+ "）"/);
	assert.match(rent, /"上传尾款截图" \+ \(tailDue > 0 \? " ¥" \+ tailDue\.toLocaleString\("zh-CN"\) : ""\)/);
	assert.match(rent, /renderQrInto\(document\.getElementById\("lkQr"\), tailAmt\)/);
	assert.match(rent, /定金截图已提交，待人工核对，尚未抵扣，请勿重复付款/);
	assert.match(rent, /无需再付/);
});
