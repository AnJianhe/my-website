import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { RUSTDESK_DOWNLOAD_URL } from "./rustdesk.js";

// 客户页 / 管理后台的 RustDesk 入口契约。
const RENT = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
const ADMIN = readFileSync(new URL("../../src/pages/rent/admin.astro", import.meta.url), "utf8");

function section(source, start, end) {
	const i = source.indexOf(start);
	const j = source.indexOf(end, i + start.length);
	assert.ok(i >= 0 && j > i, `missing section ${start}`);
	return source.slice(i, j);
}

function inlineScripts(source) {
	const scripts = [];
	const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
	let m;
	while ((m = re.exec(source))) {
		if (!/is:inline/.test(m[1]) || /application\/json/.test(m[1])) continue;
		scripts.push(m[2]);
	}
	return scripts;
}

function makeEl(tag) {
	const el = {
		tagName: String(tag || "div").toUpperCase(),
		children: [],
		className: "",
		id: "",
		href: "",
		target: "",
		rel: "",
		type: "",
		value: "",
		style: {},
		attrs: {},
		listeners: {},
		_text: "",
	};
	const classes = new Set();
	el.classList = {
		add(c) { classes.add(c); el.className = [...classes].join(" "); },
		remove(c) { classes.delete(c); el.className = [...classes].join(" "); },
		contains(c) { return classes.has(c); },
	};
	Object.defineProperty(el, "textContent", {
		get() { return el._text; },
		set(value) {
			el._text = String(value == null ? "" : value);
			if (value === "" || value === null || value === undefined) el.children = [];
		},
	});
	el.appendChild = (child) => { el.children.push(child); return child; };
	el.setAttribute = (key, value) => { el.attrs[key] = String(value); };
	el.addEventListener = (type, fn) => { el.listeners[type] = fn; };
	el.focus = () => {};
	el.select = () => {};
	el.remove = () => {};
	return el;
}

function walk(root) {
	const out = [];
	const stack = [root];
	while (stack.length) {
		const el = stack.pop();
		out.push(el);
		for (const child of el.children || []) stack.push(child);
	}
	return out;
}

function setupRentCard() {
	const els = new Map();
	const document = {
		getElementById(id) { return els.get(id) || null; },
		createElement(tag) { return makeEl(tag); },
		body: makeEl("body"),
	};
	const box = makeEl("div");
	box.classList.add("hidden");
	els.set("lkRustdesk", box);
	const uuBox = makeEl("div");
	uuBox.classList.add("hidden");
	els.set("lkCredential", uuBox);
	const ctx = vm.createContext({
		document,
		D: { rustdeskDownloadUrl: RUSTDESK_DOWNLOAD_URL },
		encodeURIComponent,
		Number,
		String,
		Date,
		Math,
		navigator: {},
	});
	const source = section(
		RENT,
		"            function copyCredentialText(text, done) {",
		"            /**\n             * 自助开票",
	);
	vm.runInContext(source, ctx);
	return { ctx, box, uuBox };
}

test("客户页 RustDesk 卡片：正确显示 ID/验证码、打开客户端链接（ID 已 URL 编码）、同一下载链接与复制入口", () => {
	const { ctx, box, uuBox } = setupRentCard();
	const now = Date.now();
	const id = "mac mini/01?x=1";
	const password = "Abcd2345XY";
	ctx.renderCredential({
		paid: true,
		deliveredAt: now - 1000,
		hasCredential: true,
		uuCode: "UUASSIST01",
		uuPass: "uupass123",
		remote: { provider: "rustdesk", id, password },
	});
	assert.equal(box.classList.contains("hidden"), false, "已到账且已交付时应显示 RustDesk 卡片");
	const nodes = walk(box);
	assert.ok(nodes.some((n) => n._text === "RustDesk 远程连接"), "应有清晰标题「RustDesk 远程连接」");
	assert.ok(nodes.some((n) => n._text === id), "应显示 RustDesk ID");
	assert.ok(nodes.some((n) => n._text === password), "应显示验证码");
	const open = nodes.find((n) => n._text === "打开 RustDesk");
	assert.ok(open, "应有「打开 RustDesk」按钮");
	assert.equal(open.href, "rustdesk://connection/new/" + encodeURIComponent(id), "客户端协议里的 ID 必须正确 URL 编码");
	assert.equal(open.href, "rustdesk://connection/new/mac%20mini%2F01%3Fx%3D1");
	const download = nodes.find((n) => n._text === "下载安装 RustDesk");
	assert.ok(download, "应有「下载安装 RustDesk」入口");
	assert.equal(download.href, RUSTDESK_DOWNLOAD_URL, "客户页下载链接应与邮件 / 后台共用同一个常量");
	assert.equal(download.target, "_blank");
	assert.ok(nodes.some((n) => n._text === "复制 ID"));
	assert.ok(nodes.some((n) => n._text === "复制验证码"));
	assert.ok(nodes.some((n) => n._text === "复制 ID 和验证码"));
	assert.ok(nodes.some((n) => n._text === "还没有安装 RustDesk？"));
	assert.ok(nodes.some((n) => /输入上面的 ID 和验证码/.test(n._text)), "应提示安装后输入 ID 和验证码");
	assert.ok(nodes.some((n) => /只会唤起本机已安装的 RustDesk/.test(n._text)), "应说明只在客户端远程");
	assert.equal(nodes.some((n) => n._text.includes("undefined")), false);
	// UU 仍有凭据：保留为备用，不丢失也不抢主入口
	assert.equal(uuBox.classList.contains("hidden"), false);
	assert.match(uuBox.textContent, /^备用 UU 连接：UU 设备码：UUASSIST01/);
	assert.ok(uuBox._text.includes("uupass123"));
});

test("客户页未配置/未到账/未交付/已终结：不显示空 RustDesk 卡片，也不影响原 UU 显示", () => {
	const now = Date.now();
	const remote = { provider: "rustdesk", id: "RD-1", password: "Abcd2345XY" };
	const base = { paid: true, deliveredAt: now - 1000, hasCredential: true, uuCode: "UUASSIST01", uuPass: "uupass123" };
	const cases = [
		["未配置 remote", { ...base }],
		["只有 ID 没密码", { ...base, remote: { provider: "rustdesk", id: "RD-1" } }],
		["provider 不对", { ...base, remote: { ...remote, provider: "other" } }],
		["未到账", { ...base, paid: false, remote }],
		["未交付", { ...base, deliveredAt: 0, remote }],
		["交付时间在未来", { ...base, deliveredAt: now + 3_600_000, remote }],
		["已退租", { ...base, finishedAt: now, remote }],
		["已释放", { ...base, releasedAt: now, remote }],
	];
	for (const [label, d] of cases) {
		const { ctx, box, uuBox } = setupRentCard();
		ctx.renderCredential(d);
		assert.equal(box.classList.contains("hidden"), true, label + "：不得显示 RustDesk 卡片");
		assert.equal(box.children.length, 0, label + "：不得残留空卡片 DOM");
		assert.equal(box._text, "", label + "：不得残留信");
		const uuVisible = d.paid && Number(d.deliveredAt) > 0 && Number(d.deliveredAt) <= now && d.hasCredential;
		assert.equal(uuBox.classList.contains("hidden"), !uuVisible, label + "：UU 显示必须保持原逻辑");
		if (uuVisible) {
			assert.equal(uuBox.textContent.includes("备用 UU 连接"), false, label + "：没有 RustDesk 时 UU 文案不应改成备用");
			assert.match(uuBox.textContent, /^UU 设备码：UUASSIST01/);
		}
	}
});

test("客户页仅配置 RustDesk 没有 UU 时：只显示 RustDesk 卡片，隐藏旧 UU 区块", () => {
	const { ctx, box, uuBox } = setupRentCard();
	ctx.renderCredential({
		paid: true,
		deliveredAt: Date.now() - 1000,
		hasCredential: false,
		remote: { provider: "rustdesk", id: "123456789", password: "Abcd2345XY" },
	});
	assert.equal(box.classList.contains("hidden"), false);
	assert.equal(uuBox.classList.contains("hidden"), true);
	assert.equal(uuBox.children.length, 0);
	assert.ok(walk(box).some((n) => n.href === "rustdesk://connection/new/123456789"));
});

test("客户页内联脚本语法可解析、无 console 输出、动态内容不拼 innerHTML", () => {
	const scripts = inlineScripts(RENT);
	assert.ok(scripts.length >= 1);
	for (const script of scripts) assert.doesNotThrow(() => new Function(script));
	const big = scripts.find((s) => s.includes("renderRustdeskCard"));
	assert.ok(big, "找不到客户侧脚本");
	assert.doesNotMatch(big, /console\.(log|error|warn|info|debug)/, "前端不得把凭据写进 console");
	const card = section(big, "            function renderRustdeskCard(d) {", "            function renderCredential(d) {");
	assert.doesNotMatch(card, /innerHTML/, "RustDesk 卡片必须用 textContent/createElement 组装");
	assert.match(card, /encodeURIComponent\(rdId\)/);
	assert.match(card, /"rustdesk:\/\/connection\/new\/"/);
	assert.match(card, /remote\.provider === "rustdesk"/);
	assert.match(card, /!d\.finishedAt && !d\.releasedAt/);
});

test("管理后台：订单卡片有 RustDesk 已配置/未配置状态与设置按钮；列表渲染不读取验证码", () => {
	const card = section(ADMIN, "        function orderCard(o) {", "\n        /** 批量操作选中的订单号 */");
	assert.match(card, /RustDesk：' \+ \(rdConfigured \? '已配置' : '未配置'\)/);
	assert.match(card, /data-action="rustdesk"/);
	assert.match(card, /设置 RustDesk/);
	assert.match(card, /o\.rustdeskConfigured === true/);
	assert.doesNotMatch(card, /rustdeskPassword/, "订单列表渲染绝不能读取 / 输出验证码");
	// 整个页面在「复制话术 / 设置弹窗」之前都不得出现验证码字段（列表、卡片、时间线都不碰它）。
	const beforeHandover = ADMIN.slice(0, ADMIN.indexOf("function buildHandoverText(o, rustdesk)"));
	assert.doesNotMatch(beforeHandover, /rustdeskPassword/, "验证码只能在设置弹窗与话术的专用接口数据里使用");
});

test("管理后台：设置弹窗走受保护 GET 回填、POST 保存/轮换/清除，轮换与清除需确认", () => {
	assert.match(ADMIN, /api\('rustdesk\?id=' \+ encodeURIComponent\(order\.id\)\)/);
	assert.match(ADMIN, /api\('rustdesk', \{ id: order\.id, action: 'save', rustdeskId: nextId \}\)/);
	assert.match(ADMIN, /api\('rustdesk', \{ id: order\.id, action: 'rotate' \}\)/);
	assert.match(ADMIN, /api\('rustdesk', \{ id: order\.id, action: 'clear' \}\)/);
	assert.match(ADMIN, /confirm\('重新生成 RustDesk 验证码？/);
	assert.match(ADMIN, /confirm\('清除该订单的 RustDesk ID 和验证码？/);
	assert.match(ADMIN, /readOnly = true/);
	assert.match(ADMIN, /placeholder = '保存 ID 后自动生成'/);
	assert.match(ADMIN, /自动生成 10 位随机验证码/);
	assert.match(ADMIN, /data-action="rustdesk"/);
});

test("管理后台：复制交付话术在已配置 RustDesk 时取当前验证码并优先 RustDesk，未配置保留 UU", () => {
	const handover = section(ADMIN, "        function buildHandoverText(o, rustdesk) {", "        // ---- RustDesk 设置对话框 ----");
	assert.match(handover, /RustDesk 远程连接|怎么连（RustDesk/);
	assert.match(handover, /RUSTDESK_URL/);
	assert.match(handover, /RustDesk ID：' \+ rdId/);
	assert.match(handover, /验证码：' \+ rdPass/);
	assert.match(handover, /备用连接方式（UU 远程）/);
	assert.match(handover, /function buildHandoverText\(o, rustdesk\)/);
	const branch = section(ADMIN, "} else if (button.dataset.action === 'copy-handover') {", "} else if (button.dataset.action === 'copy-uu') {");
	assert.match(branch, /o\.rustdeskConfigured === true && o\.rustdeskId/);
	assert.match(branch, /await api\('rustdesk\?id=' \+ encodeURIComponent\(id\)\)/);
	assert.match(branch, /buildHandoverText\(o, creds\)/);
	assert.match(branch, /buildHandoverText\(o\)/);
	// 复制失败时不能把含验证码的话术回显到状态栏
	assert.doesNotMatch(branch, /text\.slice/);
});

test("管理后台内联脚本语法可解析、无 console 输出、新代码不含 Safari 13.4 不支持的语法", () => {
	const scripts = inlineScripts(ADMIN);
	assert.ok(scripts.length >= 2);
	for (const script of scripts) assert.doesNotThrow(() => new Function(script));
	const big = scripts.find((s) => s.includes("openRustdeskDialog"));
	assert.ok(big);
	assert.doesNotMatch(big, /console\.(log|error|warn|info|debug)/, "后台不得把验证码写进 console");
	const dialog = section(ADMIN, "        async function openRustdeskDialog(order) {", "        const pad2 = n => String(n).padStart(2, '0');");
	assert.doesNotMatch(dialog, /\?\?/, "RustDesk 弹窗代码不应使用 ??");
	assert.doesNotMatch(dialog, /\?\./, "RustDesk 弹窗代码不应使用可选链");
	assert.doesNotMatch(dialog, /catch\s*\{/, "RustDesk 弹窗代码不应使用省略异常绑定的 catch");
	assert.doesNotMatch(dialog, /console\./, "弹窗代码不应输出到 console");
});

test("下载地址常量单一来源：客户页 / 邮件 / 后台都引用 worker/rent/rustdesk.js", () => {
	assert.match(RENT, /import \{ RUSTDESK_DOWNLOAD_URL \} from "\.\.\/\.\.\/worker\/rent\/rustdesk\.js"/);
	assert.match(RENT, /rustdeskDownloadUrl: RUSTDESK_DOWNLOAD_URL/);
	assert.match(ADMIN, /import \{ RUSTDESK_DOWNLOAD_URL \} from "\.\.\/\.\.\/\.\.\/worker\/rent\/rustdesk\.js"/);
	assert.match(ADMIN, /data-rustdesk-download=\{RUSTDESK_DOWNLOAD_URL\}/);
	assert.match(ADMIN, /root\.dataset\.rustdeskDownload/);
});
