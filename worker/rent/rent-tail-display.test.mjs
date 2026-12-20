import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// 客户查单页的尾款展示与两步付款回归。
// 线上真实事故 1：订单 1460、已确认定金 199 后，查单仍把 1460 标成「应付」，
// 客户只看「应付」就可能按全款再付一次。
// 线上真实事故 2：已确认定金的按钮直接叫「上传尾款截图」，点它同时出 QR + 打开上传区，
// 把「先付款」和「付完再上传」两步混在一起。这里从 rent.astro 抽出真实查单渲染逻辑与
// 「付尾款」「上传尾款截图」点击处理器跑运行时断言。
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

function handlerBody(source, startMarker, endMarker) {
	const start = source.indexOf(startMarker);
	assert.ok(start >= 0, `missing handler ${startMarker}`);
	const end = source.indexOf(endMarker, start);
	assert.ok(end > start, `missing handler end ${endMarker}`);
	const block = source.slice(start, end);
	const fnStart = block.indexOf("function () {") + "function () {".length;
	const fnEnd = block.lastIndexOf("});");
	assert.ok(fnEnd > fnStart, `bad handler body ${startMarker}`);
	return block.slice(fnStart, fnEnd);
}

const payTailBody = handlerBody(
	rent,
	'document.getElementById("payTail").addEventListener("click", function () {',
	'document.getElementById("uploadFull").addEventListener("click", function () {',
);
const uploadFullBody = handlerBody(
	rent,
	'document.getElementById("uploadFull").addEventListener("click", function () {',
	'document.getElementById("lkReceiptFile").addEventListener("change"',
);

function flow() {
	const els = new Map();
	function element(id) {
		if (!els.has(id)) {
			const classes = new Set();
			els.set(id, {
				textContent: "",
				innerHTML: "",
				className: "",
				value: "",
				style: {},
				qrAmount: null,
				classList: {
					add(c) {
						classes.add(c);
					},
					remove(c) {
						classes.delete(c);
					},
					contains(c) {
						return classes.has(c);
					},
				},
				scrollIntoView() {},
				addEventListener() {},
			});
		}
		return els.get(id);
	}
	const qrCalls = [];
	const msgs = [];
	const ctx = {
		document: { getElementById: element },
		escape: String,
		fmtBeijing: () => "日期",
		renderProgress() {},
		renderCredential() {},
		renderService() {},
		lkMsg(text) {
			msgs.push(text);
		},
		codeEl: null,
		lkStage: "full",
		lkTicket: "ticket",
		lkOrder: null,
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
		renderQrInto(el, amount) {
			qrCalls.push(amount);
			el.qrAmount = amount;
			el.innerHTML = '<div data-mock-qr="' + amount + '">QR ¥' + amount + "</div>";
		},
	};
	vm.createContext(ctx);
	vm.runInContext(
		"function applyLookup(d) {\n" +
			lookup +
			"\n}\nfunction clickPayTail() {\n" +
			payTailBody +
			"\n}\nfunction clickUploadFull() {\n" +
			uploadFullBody +
			"\n}",
		ctx,
	);
	return {
		ctx,
		el: element,
		qrCalls,
		msgs,
		info: () => element("lkInfo").textContent,
		apply: (overrides) => {
			ctx.applyLookup({ ...base, ...overrides });
		},
		pay: () => ctx.clickPayTail(),
		upload: () => ctx.clickUploadFull(),
	};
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

const LIVE = {
	planName: "Claude Max · 1 个月",
	amount: 1460,
	deposit: 199,
	depositConfirmed: 199,
	balanceDue: 1261,
	depositRecord: { status: "confirmed", amount: 199 },
	status: "pending",
	paid: false,
};

test("1000 总价 + 已确认定金 100：初始主文案是待补尾款 900，只显示「付尾款」主按钮", () => {
	const h = flow();
	h.apply({});
	const info = h.info();
	assert.match(info, /待补尾款：¥900/);
	assert.match(info, /订单金额 ¥1,000 − 已确认定金 ¥100/);
	assert.doesNotMatch(info, /应付/);
	assert.equal(h.el("payTail").style.display, "");
	assert.equal(h.el("payTail").textContent, "付尾款 ¥900");
	// 初始不把「上传尾款截图」当付款主按钮：按钮可存在但必须隐藏
	assert.equal(h.el("uploadFull").style.display, "none");
	assert.equal(h.el("uploadFull").textContent, "上传尾款截图 ¥900");
	assert.equal(h.el("payDeposit").style.display, "none");
	assert.equal(h.el("uploadDeposit").style.display, "none");
	// 初始不出二维码、不打开上传区
	assert.equal(h.qrCalls.length, 0);
	assert.equal(h.el("lkQr").innerHTML, "");
	assert.equal(h.el("lkUpload").classList.contains("hidden"), true);
	assert.match(h.msgs.at(-1), /请先点「付尾款 ¥900」扫码付款，付完后再点「上传尾款截图」/);
});

test("两步顺序：先点「付尾款」只出 QR 和付款提示（上传区仍隐藏），再点「上传尾款截图」才打开上传区，QR 保持", () => {
	for (const item of [
		{ overrides: {}, tail: 900, full: 1000, dep: 100 },
		{ overrides: LIVE, tail: 1261, full: 1460, dep: 199 },
	]) {
		const h = flow();
		h.apply(item.overrides);
		const tailText = item.tail.toLocaleString("zh-CN");
		const fullText = item.full.toLocaleString("zh-CN");
		const depText = item.dep.toLocaleString("zh-CN");
		const label = JSON.stringify(item);
		assert.match(h.info(), new RegExp("待补尾款：¥" + tailText), label);
		assert.equal(h.el("payTail").style.display, "", label);
		assert.equal(h.el("payTail").textContent, "付尾款 ¥" + tailText, label);
		assert.equal(h.el("uploadFull").style.display, "none", label);
		assert.equal(h.qrCalls.length, 0, label);

		// 第 1 步：付尾款 → 只出二维码/付款提示，上传区保持隐藏
		h.pay();
		assert.deepEqual(h.qrCalls, [item.tail], label);
		assert.equal(h.el("lkQr").qrAmount, item.tail, label);
		assert.equal(h.el("lkUpload").classList.contains("hidden"), true, label);
		assert.equal(h.el("uploadFull").style.display, "", label);
		assert.equal(h.el("uploadFull").textContent, "上传尾款截图 ¥" + tailText, label);
		assert.equal(h.ctx.lkStage, "full", label);
		const payMsg = h.msgs.at(-1);
		assert.match(payMsg, new RegExp("请扫码付尾款 ¥" + tailText + "（手动输入金额）"), label);
		assert.match(payMsg, new RegExp("订单金额 ¥" + fullText + " − 已确认定金 ¥" + depText), label);
		assert.match(payMsg, /付完后再点「上传尾款截图」/, label);
		assert.match(payMsg, new RegExp("请勿按全款 ¥" + fullText + " 重复付款"), label);
		assert.doesNotMatch(payMsg, /请上传已支付尾款/, label);

		// 再点一次付尾款：仍然只显示收款码，不会偷偷打开上传区
		h.pay();
		assert.equal(h.el("lkUpload").classList.contains("hidden"), true, label);
		assert.equal(h.qrCalls.length, 2, label);

		// 第 2 步：点「上传尾款截图」才打开上传区；QR 保持可见（同金额重绘），不要求重新输码
		h.upload();
		assert.equal(h.el("lkUpload").classList.contains("hidden"), false, label);
		assert.equal(h.el("lkQr").qrAmount, item.tail, label);
		assert.equal(h.qrCalls.at(-1), item.tail, label);
		assert.equal(h.ctx.lkStage, "full", label);
		assert.match(h.msgs.at(-1), new RegExp("请上传已支付尾款 ¥" + tailText + " 的截图"), label);
		assert.match(h.msgs.at(-1), /二维码仍在上方/, label);
		assert.match(h.msgs.at(-1), /上传后需人工核对，不代表到账/, label);
		// 上传阶段仍走 full 槽（后台按 rcpt:/fullReceiptAt 读取），没有变成 deposit 槽
		assert.equal(h.ctx.lkStage, "full", label);
	}
});

test("pending_review：原有入口保持可用，不出现付尾款主按钮/尾款 QR", () => {
	const h = flow();
	h.apply({
		amount: 1460,
		deposit: 199,
		depositConfirmed: 0,
		balanceDue: 1460,
		depositRecord: { status: "pending_review", amount: 199 },
	});
	const info = h.info();
	assert.match(info, /订单金额 ¥1,460/);
	assert.match(info, /定金截图已提交，待人工核对，尚未抵扣，请勿重复付款/);
	assert.doesNotMatch(info, /应付/);
	assert.doesNotMatch(info, /待补尾款：/);
	assert.equal(h.el("payTail").style.display, "none");
	assert.equal(h.el("payDeposit").style.display, "none");
	assert.equal(h.el("uploadDeposit").style.display, "none");
	// 原有上传全款入口仍保留，文案提示待核对、勿重复付款
	assert.equal(h.el("uploadFull").style.display, "");
	assert.equal(h.el("uploadFull").textContent, "上传全款截图");
	assert.equal(h.qrCalls.length, 0);
	h.upload();
	assert.equal(h.el("lkUpload").classList.contains("hidden"), false);
	assert.equal(h.qrCalls.length, 0);
	assert.match(h.msgs.at(-1), /尚未抵扣，请勿重复付款/);
	assert.doesNotMatch(h.msgs.at(-1), /上传定金截图/);
});

test("无确认定金：普通全款/定金入口不受影响（上传全款仍可见、点它打开上传区，无付尾款按钮）", () => {
	const h = flow();
	h.apply({
		amount: 1460,
		deposit: 199,
		depositConfirmed: 0,
		balanceDue: 1460,
		depositRecord: null,
	});
	assert.match(h.info(), /应付 ¥1,460/);
	assert.doesNotMatch(h.info(), /待补尾款/);
	assert.equal(h.el("payTail").style.display, "none");
	assert.equal(h.el("uploadFull").style.display, "");
	assert.equal(h.el("uploadFull").textContent, "上传全款截图");
	assert.equal(h.el("payDeposit").style.display, "");
	assert.equal(h.el("payDeposit").textContent, "付定金 ¥199");
	assert.equal(h.el("uploadDeposit").style.display, "");
	assert.equal(h.el("lkUpload").classList.contains("hidden"), true);
	h.upload();
	assert.equal(h.el("lkUpload").classList.contains("hidden"), false);
	assert.equal(h.ctx.lkStage, "full");
	// 全款入口保持既有行为：只打开上传区，不在此处渲染二维码
	assert.equal(h.qrCalls.length, 0);
});

test("已到账终态：显示无需再付，不再出现应付或待补尾款，付款入口全部隐藏", () => {
	const h = flow();
	h.apply({
		status: "paid",
		paid: true,
		amount: 1460,
		deposit: 199,
		depositConfirmed: 199,
		balanceDue: 0,
		depositRecord: { status: "applied", amount: 199 },
	});
	const info = h.info();
	assert.match(info, /状态：已到账/);
	assert.match(info, /订单金额 ¥1,460/);
	assert.match(info, /无需再付/);
	assert.doesNotMatch(info, /应付/);
	assert.doesNotMatch(info, /待补尾款/);
	for (const id of ["payTail", "payDeposit", "uploadDeposit", "uploadFull"]) {
		assert.equal(h.el(id).style.display, "none", id);
	}
});

test("退款/取消/已退租终态：无需再付，不显示应付或待补尾款", () => {
	const cases = [
		{ status: "refunded", paid: false, depositRecord: { status: "refunded", amount: 199 }, depositConfirmed: 0, balanceDue: 0 },
		{ status: "cancelled", paid: false, depositRecord: null, depositConfirmed: 0, balanceDue: 0 },
		{ status: "paid", paid: true, finishedAt: 1, depositRecord: { status: "applied", amount: 199 }, depositConfirmed: 199, balanceDue: 0 },
	];
	for (const extra of cases) {
		const h = flow();
		h.apply(extra);
		assert.match(h.info(), /无需再付/, JSON.stringify(extra));
		assert.doesNotMatch(h.info(), /应付/, JSON.stringify(extra));
		assert.doesNotMatch(h.info(), /待补尾款/, JSON.stringify(extra));
		for (const id of ["payTail", "payDeposit", "uploadDeposit", "uploadFull"]) {
			assert.equal(h.el(id).style.display, "none", `${id} ${JSON.stringify(extra)}`);
		}
	}
});

test("优惠已计入 amount：订单 900（原价 1000 − 优惠 100）、确认定金 180 → 待补 720，不重复扣优惠", () => {
	const h = flow();
	h.apply({
		amount: 900,
		discount: 100,
		deposit: 180,
		depositConfirmed: 180,
		balanceDue: 720,
		depositRecord: { status: "confirmed", amount: 180 },
	});
	const info = h.info();
	assert.match(info, /待补尾款：¥720/);
	assert.match(info, /订单金额 ¥900 − 已确认定金 ¥180/);
	assert.match(info, /已优惠 ¥100（已计入订单金额，不再重复扣减）/);
	assert.doesNotMatch(info, /待补尾款：¥620/);
	assert.doesNotMatch(info, /待补尾款：¥440/);
	assert.doesNotMatch(info, /应付/);
	assert.equal(h.el("payTail").textContent, "付尾款 ¥720");
	assert.equal(h.el("uploadFull").style.display, "none");
	h.pay();
	assert.deepEqual(h.qrCalls, [720]);
	assert.equal(h.el("uploadFull").textContent, "上传尾款截图 ¥720");
	h.upload();
	assert.equal(h.el("lkUpload").classList.contains("hidden"), false);
	assert.equal(h.qrCalls.at(-1), 720);
});

test("尾款截图已提交待核对：保留待补尾款，但不显示付尾款/上传入口，也不出新 QR", () => {
	const h = flow();
	h.apply({
		...LIVE,
		fullReceiptSubmitted: true,
	});
	assert.match(h.info(), /待补尾款：¥1,261/);
	assert.match(h.info(), /尾款截图已提交，待人工核对，请勿重复付款/);
	assert.equal(h.el("payTail").style.display, "none");
	assert.equal(h.el("uploadFull").style.display, "none");
	assert.equal(h.qrCalls.length, 0);
});

test("源码约束：payTail 只出 QR/提示不打开上传区；上传按钮只在点过付尾款后显示；尾款仍走 full 槽", () => {
	// 旧主「应付 ¥amount + 尾款」双口径消失
	assert.doesNotMatch(rent, /d\.planName \+ "　应付 ¥" \+ Number\(d\.amount\)/);
	assert.doesNotMatch(rent, /\+ "　尾款：¥" \+ Number\(d\.balanceDue\)/);
	assert.match(rent, /"　待补尾款：¥" \+ tailDue\.toLocaleString\("zh-CN"\)/);
	assert.match(rent, /"（订单金额 ¥" \+ amount\.toLocaleString\("zh-CN"\) \+ " − 已确认定金 ¥" \+ confirmedDeposit\.toLocaleString\("zh-CN"\) \+ "）"/);
	assert.match(rent, /id="payTail"[^>]*>付尾款/);
	assert.match(rent, /"上传尾款截图" \+ \(tailDue > 0 \? " ¥" \+ tailDue\.toLocaleString\("zh-CN"\) : ""\)/);
	assert.match(rent, /document\.getElementById\("payTail"\)\.style\.display = tailMode && !d\.fullReceiptSubmitted \? "" : "none"/);
	assert.match(rent, /document\.getElementById\("uploadFull"\)\.style\.display = d\.paid \|\| closed \|\| noMorePay \|\| d\.fullReceiptSubmitted \|\| tailMode \? "none" : ""/);
	assert.match(rent, /"付尾款 ¥" \+ tailDue\.toLocaleString\("zh-CN"\)/);

	// 付尾款点击处理器：渲染 QR、显示上传按钮，但绝不打开上传区
	assert.match(payTailBody, /lkStage = "full"/);
	assert.match(payTailBody, /renderQrInto\(document\.getElementById\("lkQr"\), tailAmt\)/);
	assert.match(payTailBody, /classList\.add\("hidden"\)/);
	assert.doesNotMatch(payTailBody, /classList\.remove\("hidden"\)/);
	assert.match(payTailBody, /请扫码付尾款 ¥/);
	assert.match(payTailBody, /手动输入金额/);
	assert.match(payTailBody, /付完后再点「上传尾款截图」/);

	// 上传尾款截图处理器：保持/重绘 QR 并只打开上传区；仍是 full 槽
	assert.match(uploadFullBody, /lkStage = "full"/);
	assert.match(uploadFullBody, /renderQrInto\(document\.getElementById\("lkQr"\), tailAmt\)/);
	assert.match(uploadFullBody, /classList\.remove\("hidden"\)/);
	assert.match(rent, /var uploadStage = lkStage;/);
	assert.match(rent, /stage: uploadStage/);
	assert.match(rent, /if \(uploadStage === "deposit"\)/);

	// 原有定金/全款入口仍在
	assert.match(rent, /id="payDeposit"[^>]*>付定金/);
	assert.match(rent, /id="uploadDeposit"/);
	assert.match(rent, /document\.getElementById\("uploadDeposit"\)\.addEventListener\("click", function \(\) \{/);
	assert.match(rent, /定金截图已提交，待人工核对，尚未抵扣，请勿重复付款/);
	assert.match(rent, /无需再付/);
});
