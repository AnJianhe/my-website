import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
	new URL("../src/pages/rent/admin.astro", import.meta.url),
	"utf8",
);

function section(start, end) {
	const a = source.indexOf(start);
	const b = source.indexOf(end, a + start.length);
	assert.ok(a >= 0 && b > a, `找不到页面片段：${start}`);
	return source.slice(a, b);
}

// 设备台账区：按钮必须挂在 h2#admin-h-devices 这个区块里，且在设备表格之前
function devicesSection() {
	return section('<h2 id="admin-h-devices"', '<tbody id="rent-devices">');
}

// 「立即检查到期」的点击处理块：从注释到下一个按钮的绑定处
function clickHandlerScript() {
	return section(
		"        // 立即检查到期：",
		"        document.getElementById('rent-add-device')",
	);
}

// 订单卡片渲染函数（不含依赖的辅助函数，靠 vm 上下文注入）
function orderCardScript() {
	return section(
		"        function orderCard(o) {",
		"\n        /** 批量操作选中的订单号 */",
	);
}

function fakeButton() {
	const listeners = {};
	return {
		textContent: "立即检查到期",
		disabled: false,
		addEventListener(type, fn) {
			listeners[type] = fn;
		},
		listeners,
	};
}

function setupClick(apiImpl) {
	const button = fakeButton();
	const calls = [];
	const toasts = [];
	const context = vm.createContext({
		document: {
			getElementById: (id) => (id === "rent-expiry-check" ? button : null),
		},
		api: async (path, body) => {
			calls.push([path, body]);
			return apiImpl(path, body);
		},
		toast: (message, kind) => {
			toasts.push([message, kind]);
			return { remove() {} };
		},
	});
	vm.runInContext(clickHandlerScript(), context);
	return {
		button,
		calls,
		toasts,
		click: () => button.listeners.click({ currentTarget: button }),
	};
}

function renderOrderCard(order) {
	const context = vm.createContext({
		STATUS_LABEL: {
			pending: "待付款",
			paid: "已到账",
			reserved: "预定（缺货）",
			refunded: "已退款",
		},
		queuePositions: new Map(),
		selected: new Set(),
		escape: (value) =>
			String(value ?? "").replace(
				/[&<>"']/g,
				(c) =>
					({
						"&": "&amp;",
						"<": "&lt;",
						">": "&gt;",
						'"': "&quot;",
						"'": "&#39;",
					})[c],
			),
		date: (value) => (Number(value) > 0 ? new Date(value).toISOString() : "—"),
		orderTimeline: () => "",
		// 订单卡片还会算「待确认等了多久」，这里返回 null（不作为本用例的检查点）
		rentUnconfirmedHours: () => null,
	});
	vm.runInContext(orderCardScript(), context);
	return context.orderCard(order);
}

const baseOrder = {
	id: "0123456789abcdef",
	status: "paid",
	amount: 1299,
	name: "张三",
	contact: "wx-zhangsan",
	planName: "M4 12 个月",
	createdAt: 1800000000000,
};

test("设备台账区有「立即检查到期」按钮，并绑定了点击处理", () => {
	assert.match(
		devicesSection(),
		/<button id="rent-expiry-check" type="button"[^>]*>立即检查到期<\/button>/,
	);
	assert.match(
		clickHandlerScript(),
		/document\.getElementById\('rent-expiry-check'\)\.addEventListener\('click'/,
	);
});

test("点击后调用 expiry-release，成功提示写明释放 / 跳过 / 需人工的台数", async () => {
	const state = setupClick(async () => ({
		ok: true,
		checked: 3,
		released: 2,
		skipped: 1,
		needsReview: 1,
	}));
	await state.click();
	assert.equal(state.calls.length, 1);
	assert.equal(state.calls[0][0], "expiry-release");
	// 跨 vm realm 的对象不能 deepStrictEqual，按序列化比较请求体
	assert.equal(JSON.stringify(state.calls[0][1]), "{}");
	assert.equal(state.toasts.length, 1);
	const [message, kind] = state.toasts[0];
	assert.equal(kind, "ok");
	assert.match(message, /已释放 2 台/);
	assert.match(message, /跳过 1 台/);
	assert.match(message, /需人工 1 台/);
	assert.equal(state.button.disabled, false);
	assert.equal(state.button.textContent, "立即检查到期");
});

test("处理中按钮禁用并显示「处理中…」，结束后恢复", async () => {
	let resolve;
	const pending = new Promise((done) => {
		resolve = done;
	});
	const state = setupClick(() => pending);
	const running = state.click();
	assert.equal(state.button.disabled, true);
	assert.equal(state.button.textContent, "处理中…");
	assert.equal(state.calls.length, 1);
	assert.equal(state.calls[0][0], "expiry-release");
	resolve({ ok: true, checked: 0, released: 0, skipped: 0, needsReview: 0 });
	await running;
	assert.equal(state.button.disabled, false);
	assert.equal(state.button.textContent, "立即检查到期");
});

test("接口 404（旧版本还没上线）时给温和提示，不报成错误", async () => {
	const error = new Error("接口不存在");
	error.httpStatus = 404;
	const state = setupClick(async () => {
		throw error;
	});
	await state.click();
	assert.equal(state.toasts.length, 1);
	const [message, kind] = state.toasts[0];
	assert.match(message, /当前版本还不支持/);
	assert.match(message, /稍后再试/);
	assert.notEqual(kind, "error");
	assert.equal(state.button.disabled, false);
	assert.equal(state.button.textContent, "立即检查到期");
});

test("接口失败时提示失败并恢复按钮", async () => {
	const state = setupClick(async () => {
		throw new Error("网络错误");
	});
	await state.click();
	assert.equal(state.toasts.length, 1);
	const [message, kind] = state.toasts[0];
	assert.equal(kind, "error");
	assert.match(message, /检查到期失败/);
	assert.match(message, /网络错误/);
	assert.equal(state.button.disabled, false);
});

test("订单没有 resetRequiredAt 字段时不渲染重置状态", () => {
	const html = renderOrderCard({ ...baseOrder });
	assert.doesNotMatch(html, /重置状态/);
	assert.doesNotMatch(html, /已要求重置/);
	assert.doesNotMatch(html, /交付前需完成重置/);
});

test("订单带 resetRequiredAt 时如实渲染「已要求重置 / 交付前需完成重置」", () => {
	const html = renderOrderCard({
		...baseOrder,
		resetRequiredAt: 1800000000000,
	});
	assert.match(html, /<dt>重置状态<\/dt>/);
	// 文案改成「交付前需完成重置（尚未交付）」：旧文案「已要求重置（未完成）」在交付完成后也会一直显示，
	// 和旁边的「凭据已上报」自相矛盾。断言同步更新，但仍然不允许出现「已隔离干净」这种结论性措辞。
	assert.match(html, /交付前需完成重置（尚未交付）/);
	assert.doesNotMatch(html, /已隔离干净/);
});

test("订单已交付完成时不再提示重置未完成", () => { 	const html = renderOrderCard({ ...baseOrder, resetRequiredAt: 1800000000000, deliveryState: "done" }); 	assert.doesNotMatch(html, /重置状态/); });