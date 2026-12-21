import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";
import { releaseExpiredRentals } from "./expiry-d1.js";
import { releaseExpiredDevices } from "./lifecycle.js";
import { issueCode } from "./otp.js";
import { sendCustomerMail, sendDeliveryCodeMail } from "./notify.js";
import {
	RUSTDESK_DOWNLOAD_URL,
	RUSTDESK_PASSWORD_LENGTH,
	clearRustdeskCredentials,
	customerRustdeskCredential,
	generateRustdeskPassword,
	normalizeRustdeskId,
	rustdeskConfigured,
	rustdeskVisibleToCustomer,
} from "./rustdesk.js";

const ORDER = "abcdef0123456789";
const ADMIN_HEADERS = {
	cookie: "sid=test",
	origin: "https://example.com",
	"content-type": "application/json",
};
const PUBLIC_HEADERS = {
	"content-type": "application/json",
	"cf-connecting-ip": "192.0.2.1",
};

function memKv(entries = []) {
	const data = new Map(entries);
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

function makeOrder(overrides = {}) {
	const now = Date.now();
	return {
		id: ORDER,
		name: "测试客户",
		contact: "wx-test",
		email: "buyer@example.test",
		status: "paid",
		amount: 899,
		months: 1,
		planName: "纯机器 1 个月",
		deviceId: "",
		deliveredAt: now - 60_000,
		expiresAt: now + 30 * 86_400_000,
		deliveryState: "done",
		uuCode: "UUASSIST01",
		uuPass: "uupass123",
		uuAssistId: "UUASSIST01",
		...overrides,
	};
}

function makeEnv(order = makeOrder(), extra = {}) {
	const kv = memKv();
	kv.data.set("s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600_000 }));
	kv.data.set("u:admin", JSON.stringify({ name: "admin", role: "admin" }));
	if (order) kv.data.set("ord:" + order.id, JSON.stringify(order));
	return { env: { STATS: kv, KV: kv, RESEND_API_KEY: "test", ...extra }, kv };
}

function adminPost(env, path, body, headers = ADMIN_HEADERS) {
	return handleRentAdmin(new Request("https://example.com/api/admin/rent/" + path, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	}), env);
}

function adminGet(env, path, headers = { cookie: "sid=test" }) {
	return handleRentAdmin(new Request("https://example.com/api/admin/rent/" + path, { headers }), env);
}

async function verifyOrder(env, orderNo, code) {
	const response = await handleRentApi(new Request("https://x.test/rent/api/order/otp-verify", {
		method: "POST",
		headers: PUBLIC_HEADERS,
		body: JSON.stringify({ no: orderNo, code }),
	}), env);
	return { response, body: await response.json() };
}

/** 直接签发一次 OTP（绕过发信），返回客户验证后的响应。 */
async function otpVerified(env, orderNo) {
	const order = JSON.parse(env.KV.data.get("ord:" + orderNo));
	const { code } = await issueCode(env.KV, order, { now: Date.now() });
	return verifyOrder(env, orderNo, code);
}

function stored(env, orderNo = ORDER) {
	return JSON.parse(env.KV.data.get("ord:" + orderNo));
}

/* --------------------------------------------------------------------------
 * 1. 密码生成与纯函数
 * ------------------------------------------------------------------------ */

test("自动验证码：10 位、密码学随机、含大小写字母和数字、避开易混淆字符", () => {
	const seen = new Set();
	for (let i = 0; i < 300; i++) {
		const password = generateRustdeskPassword();
		assert.equal(password.length, RUSTDESK_PASSWORD_LENGTH);
		assert.equal(password.length, 10);
		assert.match(password, /^[A-HJ-NP-Za-hjkmnp-z2-9]+$/);
		assert.doesNotMatch(password, /[0Oo1lIi]/);
		assert.match(password, /[A-Z]/);
		assert.match(password, /[a-z]/);
		assert.match(password, /[0-9]/);
		seen.add(password);
	}
	assert.ok(seen.size >= 298, `随机性异常：300 次只得到 ${seen.size} 个不同验证码`);
});

test("ID 规范化：去首尾空白、拒绝空/超长/危险字符；缺省字段按未配置处理", () => {
	assert.equal(normalizeRustdeskId("  123456789  "), "123456789");
	assert.equal(normalizeRustdeskId("mac-mini_01.prod"), "mac-mini_01.prod");
	assert.equal(normalizeRustdeskId(""), "");
	assert.equal(normalizeRustdeskId("   "), "");
	assert.equal(normalizeRustdeskId("a".repeat(65)), "");
	assert.equal(normalizeRustdeskId("abc def"), "");
	assert.equal(normalizeRustdeskId("abc/def"), "");
	assert.equal(normalizeRustdeskId("abc?x=1"), "");
	assert.equal(normalizeRustdeskId(null), "");
	assert.equal(rustdeskConfigured({}), false, "旧订单缺省字段 = 未配置");
	assert.equal(rustdeskConfigured({ rustdeskId: "123" }), false, "只有 ID 没验证码不算已配置");
	assert.equal(rustdeskConfigured({ rustdeskId: "123", rustdeskPassword: "Abcdef2345" }), true);
});

test("客户可见判定：必须 paid + 已实际交付 + 已配置 + 未终结；缺省/终态一律 false", () => {
	const now = Date.now();
	const base = makeOrder({ rustdeskId: "RD-1", rustdeskPassword: "RdPass2345", deliveredAt: now - 1000 });
	assert.equal(rustdeskVisibleToCustomer(base, now), true);
	assert.deepEqual(customerRustdeskCredential(base, now), { provider: "rustdesk", id: "RD-1", password: "RdPass2345" });
	for (const overrides of [
		{ status: "pending" },
		{ status: "reserved" },
		{ status: "refunded" },
		{ status: "cancelled" },
		{ deliveredAt: 0 },
		{ deliveredAt: now + 60_000 },
		{ finishedAt: now },
		{ credentialsRevokedAt: now },
		{ rustdeskRevokedAt: now },
		{ releasedAt: now },
		{ rustdeskPassword: "" },
		{ rustdeskId: "" },
	]) {
		assert.equal(rustdeskVisibleToCustomer({ ...base, ...overrides }, now), false, JSON.stringify(overrides));
		assert.equal(customerRustdeskCredential({ ...base, ...overrides }, now), null);
	}
});

test("清理 helper 会清 ID/验证码/时间戳并写 rustdeskRevokedAt，但不动 UU 字段", () => {
	const order = { uuCode: "U", uuPass: "P", uuAssistId: "U", rustdeskId: "RD", rustdeskPassword: "RdPass2345", rustdeskUpdatedAt: 11, rustdeskPasswordUpdatedAt: 22, rustdeskRevokedAt: 0 };
	clearRustdeskCredentials(order, 333);
	assert.equal(order.rustdeskId, "");
	assert.equal(order.rustdeskPassword, "");
	assert.equal(order.rustdeskUpdatedAt, 0);
	assert.equal(order.rustdeskPasswordUpdatedAt, 0);
	assert.equal(order.rustdeskRevokedAt, 333);
	assert.equal(order.uuCode, "U");
	assert.equal(order.uuPass, "P");
	assert.equal(order.uuAssistId, "U");
});

/* --------------------------------------------------------------------------
 * 2. 管理员接口：鉴权 / 自动生成 / 保留 / 轮换 / 清除 / 列表不泄漏
 * ------------------------------------------------------------------------ */

test("RustDesk 管理接口必须管理员登录：未登录 401、普通用户 403，订单不被修改", async () => {
	const { env, kv } = makeEnv();
	const unauthGet = await handleRentAdmin(new Request("https://example.com/api/admin/rent/rustdesk?id=" + ORDER), env);
	assert.equal(unauthGet.status, 401);
	const unauthPost = await handleRentAdmin(new Request("https://example.com/api/admin/rent/rustdesk", {
		method: "POST",
		headers: { origin: "https://example.com", "content-type": "application/json" },
		body: JSON.stringify({ id: ORDER, action: "save", rustdeskId: "123456789" }),
	}), env);
	assert.equal(unauthPost.status, 401);
	assert.equal(stored(env).rustdeskId, undefined, "未认证请求不能写入");

	// 普通登录用户不是管理员；rent_admin 仍按现有后台角色允许。
	kv.data.set("u:admin", JSON.stringify({ name: "user", role: "user" }));
	assert.equal((await adminGet(env, "rustdesk?id=" + ORDER)).status, 403);
	assert.equal((await adminPost(env, "rustdesk", { id: ORDER, action: "save", rustdeskId: "123456789" })).status, 403);
	kv.data.set("u:admin", JSON.stringify({ name: "ops", role: "rent_admin" }));
	const allowed = await adminPost(env, "rustdesk", { id: ORDER, action: "save", rustdeskId: "123456789" });
	assert.equal(allowed.status, 200, await allowed.text());
});

test("保存 ID 自动生成验证码；重复保存保留已有验证码；GET / 列表绝不换码也不回密码", async (t) => {
	const logs = [];
	t.mock.method(console, "log", (...args) => { logs.push(args.map(String).join(" ")); });
	t.mock.method(console, "error", (...args) => { logs.push(args.map(String).join(" ")); });
	const { env, kv } = makeEnv(makeOrder());

	const saved = await adminPost(env, "rustdesk", { id: ORDER, action: "save", rustdeskId: "  123456789  " });
	assert.equal(saved.status, 200);
	const savedBody = await saved.json();
	assert.equal(savedBody.ok, true);
	assert.equal(savedBody.rustdeskId, "123456789");
	assert.equal(savedBody.rustdeskPassword.length, 10);
	assert.equal(savedBody.generated, true);
	assert.equal(savedBody.preserved, false);
	assert.equal(savedBody.rustdeskConfigured, true);
	assert.equal(savedBody.customerVisible, true);
	const firstPassword = savedBody.rustdeskPassword;
	assert.match(firstPassword, /^[A-HJ-NP-Za-hjkmnp-z2-9]{10}$/);

	let order = stored(env);
	assert.equal(order.rustdeskId, "123456789");
	assert.equal(order.rustdeskPassword, firstPassword);
	assert.ok(order.rustdeskUpdatedAt > 0);
	assert.ok(order.rustdeskPasswordUpdatedAt > 0);
	assert.equal(order.rustdeskRevokedAt, 0);
	// 原有 UU 与订单状态原样保留
	assert.equal(order.uuCode, "UUASSIST01");
	assert.equal(order.uuPass, "uupass123");
	assert.equal(order.status, "paid");
	assert.equal(order.deliveryState, "done");

	// GET 只读接口：可回填当前值，但调用多次不会换码、不会写 KV。
	const beforeGet = kv.data.get("ord:" + ORDER);
	const get1 = await (await adminGet(env, "rustdesk?id=" + ORDER)).json();
	const get2 = await (await adminGet(env, "rustdesk?id=" + ORDER)).json();
	assert.equal(get1.rustdeskId, "123456789");
	assert.equal(get1.rustdeskPassword, firstPassword);
	assert.equal(get2.rustdeskPassword, firstPassword);
	assert.equal(kv.data.get("ord:" + ORDER), beforeGet, "GET 不得修改订单（不得每次 GET 自动换码）");

	// 订单列表：可显示 ID / 已配置，但绝不带密码；多次拉列表也不换码。
	const listRes = await adminGet(env, "orders");
	assert.equal(listRes.status, 200);
	const listBody = await listRes.json();
	const listed = listBody.orders.find((item) => item.id === ORDER);
	assert.equal(listed.rustdeskId, "123456789");
	assert.equal(listed.rustdeskConfigured, true);
	assert.equal("rustdeskPassword" in listed, false, "订单列表不得返回 rustdeskPassword");
	assert.equal(JSON.stringify(listBody).includes(firstPassword), false, "列表响应全文不得含验证码");
	assert.equal(kv.data.get("ord:" + ORDER), beforeGet, "拉列表不得换码");
	await adminGet(env, "orders");
	assert.equal(stored(env).rustdeskPassword, firstPassword);

	// 再次保存（只改 ID）：保留已有验证码，不意外换码。
	const updated = await adminPost(env, "rustdesk", { id: ORDER, action: "save", rustdeskId: "987654321" });
	assert.equal(updated.status, 200);
	const updatedBody = await updated.json();
	assert.equal(updatedBody.rustdeskId, "987654321");
	assert.equal(updatedBody.rustdeskPassword, firstPassword);
	assert.equal(updatedBody.generated, false);
	assert.equal(updatedBody.preserved, true);
	assert.equal(stored(env).rustdeskPassword, firstPassword);
	assert.equal(stored(env).rustdeskId, "987654321");

	// 显式轮换：生成新验证码，旧码不再被任何接口返回。
	const rotated = await adminPost(env, "rustdesk", { id: ORDER, action: "rotate" });
	assert.equal(rotated.status, 200);
	const rotatedBody = await rotated.json();
	assert.equal(rotatedBody.rotated, true);
	assert.equal(rotatedBody.rustdeskPassword.length, 10);
	assert.notEqual(rotatedBody.rustdeskPassword, firstPassword);
	const newPassword = rotatedBody.rustdeskPassword;
	assert.equal(stored(env).rustdeskPassword, newPassword);
	const afterRotate = await (await adminGet(env, "rustdesk?id=" + ORDER)).json();
	assert.equal(afterRotate.rustdeskPassword, newPassword);
	assert.equal(JSON.stringify(afterRotate).includes(firstPassword), false, "旧验证码不得再返回");

	// 清除：ID / 验证码 / 时间戳清零并写 rustdeskRevokedAt；UU 与订单状态不动。
	const cleared = await adminPost(env, "rustdesk", { id: ORDER, action: "clear" });
	assert.equal(cleared.status, 200);
	const clearedBody = await cleared.json();
	assert.equal(clearedBody.cleared, true);
	assert.equal(clearedBody.rustdeskConfigured, false);
	order = stored(env);
	assert.equal(order.rustdeskId, "");
	assert.equal(order.rustdeskPassword, "");
	assert.equal(order.rustdeskUpdatedAt, 0);
	assert.equal(order.rustdeskPasswordUpdatedAt, 0);
	assert.ok(order.rustdeskRevokedAt > 0);
	assert.equal(order.uuCode, "UUASSIST01");
	assert.equal(order.uuPass, "uupass123");
	assert.equal(order.status, "paid");
	const afterClear = await (await adminGet(env, "rustdesk?id=" + ORDER)).json();
	assert.equal(afterClear.rustdeskPassword, "");
	assert.equal(afterClear.rustdeskId, "");

	// 管理员接口全程不得把验证码写进日志。
	const joined = logs.join("\n");
	assert.equal(joined.includes(firstPassword), false, "日志不得出现旧验证码");
	assert.equal(joined.includes(newPassword), false, "日志不得出现新验证码");
});

test("保存 ID 校验：空 ID / 非法 ID 被拒；未保存 ID 时不能轮换；不存在订单 404", async () => {
	const { env, kv } = makeEnv(makeOrder());
	assert.equal((await adminPost(env, "rustdesk", { id: ORDER, action: "save", rustdeskId: "   " })).status, 400);
	assert.equal((await adminPost(env, "rustdesk", { id: ORDER, action: "save", rustdeskId: "bad id/../x" })).status, 400);
	assert.equal(stored(env).rustdeskId, undefined);
	const rotate = await adminPost(env, "rustdesk", { id: ORDER, action: "rotate" });
	assert.equal(rotate.status, 409);
	assert.match((await rotate.json()).error, /先保存 RustDesk ID/);
	assert.equal((await adminPost(env, "rustdesk", { id: "ffffffffffffffff", action: "save", rustdeskId: "1" })).status, 404);
	assert.equal((await adminPost(env, "rustdesk", { id: ORDER, action: "bogus" })).status, 400);
	// 未登录 GET 不得读到密码；带会话的 GET 才可回填
	assert.equal((await adminGet(env, "rustdesk?id=" + ORDER, {})).status, 401);
	const unauth = await handleRentAdmin(new Request("https://example.com/api/admin/rent/rustdesk?id=" + ORDER), env);
	assert.equal(unauth.status, 401);
	assert.equal(stored(env).rustdeskId, undefined, "未认证请求不得写入订单");
});

/* --------------------------------------------------------------------------
 * 3. 客户 OTP 门禁与不泄漏
 * ------------------------------------------------------------------------ */

test("OTP 门禁：正确 OTP 且已到账、已交付才返回 remote；UU 字段继续原样返回", async () => {
	const order = makeOrder({ rustdeskId: "RD-ID-12345", rustdeskPassword: "RdPassSecret99" });
	const { env } = makeEnv(order);
	const checked = await otpVerified(env, ORDER);
	assert.equal(checked.response.status, 200);
	assert.deepEqual(checked.body.remote, { provider: "rustdesk", id: "RD-ID-12345", password: "RdPassSecret99" });
	assert.equal(checked.body.uuCode, "UUASSIST01", "原有 UU 字段保持原样");
	assert.equal(checked.body.uuPass, "uupass123");
	assert.equal(checked.body.hasCredential, true);
	assert.equal(JSON.stringify(checked.body).includes("rustdeskPassword"), false, "客户响应不夹带原始密码字段名");
});

test("未配置 RustDesk 的旧单：不返回 remote、不出现空卡片数据，UU 照常返回", async () => {
	const { env } = makeEnv(makeOrder());
	const checked = await otpVerified(env, ORDER);
	assert.equal(checked.response.status, 200);
	assert.equal(checked.body.remote, undefined);
	assert.equal(JSON.stringify(checked.body).includes("rustdesk"), false);
	assert.equal(checked.body.uuCode, "UUASSIST01");
	assert.equal(checked.body.uuPass, "uupass123");
	assert.equal(checked.body.hasCredential, true);
	// 旧单在后台列表也按未配置处理，不报错、不产生空密码字段。
	const listBody = await (await adminGet(env, "orders")).json();
	const listed = listBody.orders.find((item) => item.id === ORDER);
	assert.equal(listed.rustdeskConfigured, false);
	assert.equal("rustdeskPassword" in listed, false);
});

test("轮换 / 清除后客户 OTP 看到的是当前码：轮换返回新码，清除后不再返回 remote", async () => {
	const { env } = makeEnv(makeOrder());
	const first = await adminPost(env, "rustdesk", { id: ORDER, action: "save", rustdeskId: "123456789" });
	const firstPassword = (await first.json()).rustdeskPassword;
	const seen1 = await otpVerified(env, ORDER);
	assert.equal(seen1.body.remote.password, firstPassword);

	const rotated = await adminPost(env, "rustdesk", { id: ORDER, action: "rotate" });
	const rotatedPassword = (await rotated.json()).rustdeskPassword;
	assert.notEqual(rotatedPassword, firstPassword);
	const seen2 = await otpVerified(env, ORDER);
	assert.equal(seen2.body.remote.password, rotatedPassword);
	assert.notEqual(seen2.body.remote.password, firstPassword);

	await adminPost(env, "rustdesk", { id: ORDER, action: "clear" });
	const seen3 = await otpVerified(env, ORDER);
	assert.equal(seen3.response.status, 200);
	assert.equal(seen3.body.remote, undefined);
	assert.equal(JSON.stringify(seen3.body).includes(rotatedPassword), false);
	assert.equal(JSON.stringify(seen3.body).includes(firstPassword), false);
	// 清除 RustDesk 不应影响 UU 凭据
	assert.equal(seen3.body.uuCode, "UUASSIST01");
	assert.equal(seen3.body.uuPass, "uupass123");
});

test("公开 GET /order、OTP 发码错误、错误验证码都不泄漏任何 RustDesk 凭据", async (t) => {
	const secretId = "RD-ID-12345";
	const secretPassword = "RdPassSecret99";
	const { env } = makeEnv(makeOrder({ rustdeskId: secretId, rustdeskPassword: secretPassword }));

	const publicGet = await handleRentApi(new Request("https://x.test/rent/api/order?no=" + ORDER), env);
	const publicText = await publicGet.text();
	assert.equal(publicGet.status, 200);
	assert.equal(publicText.includes(secretPassword), false);
	assert.equal(publicText.includes(secretId), false);
	assert.equal(/"remote"|rustdeskId|rustdeskPassword/.test(publicText), false);

	// OTP 发码前错误：邮箱不匹配 / 订单号不存在
	for (const body of [
		{ no: ORDER, email: "attacker@example.test" },
		{ no: "ffffffffffffffff", email: "buyer@example.test" },
		{ no: "bad", email: "buyer@example.test" },
	]) {
		const response = await handleRentApi(new Request("https://x.test/rent/api/order/otp", {
			method: "POST", headers: PUBLIC_HEADERS, body: JSON.stringify(body),
		}), env);
		const text = await response.text();
		assert.ok(response.status >= 400);
		assert.equal(text.includes(secretPassword), false);
		assert.equal(text.includes(secretId), false);
		assert.equal(/remote|rustdesk/i.test(text), false);
	}

	// 发码成功的响应也不带任何凭据；随后用错误验证码被拒，响应同样不泄漏。
	const sent = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		sent.push(JSON.parse(init.body));
		return new Response("{}", { status: 200 });
	});
	const otpResponse = await handleRentApi(new Request("https://x.test/rent/api/order/otp", {
		method: "POST", headers: PUBLIC_HEADERS, body: JSON.stringify({ no: ORDER, email: "buyer@example.test" }),
	}), env);
	const otpText = await otpResponse.text();
	assert.equal(otpResponse.status, 200, otpText);
	assert.equal(/remote|rustdesk/i.test(otpText), false);
	assert.equal(otpText.includes(secretPassword), false);
	const code = /订单查询验证码：(\d{6})/.exec(sent[0].subject)[1];
	const wrong = await verifyOrder(env, ORDER, code === "000000" ? "111111" : "000000");
	assert.equal(wrong.response.status, 400);
	assert.equal(JSON.stringify(wrong.body).includes(secretPassword), false);
	assert.equal(wrong.body.remote, undefined);
	// 正确的码仍然拿到当前凭据（说明发码本身没有换码）
	const right = await verifyOrder(env, ORDER, code);
	assert.equal(right.response.status, 200);
	assert.equal(right.body.remote.password, secretPassword);
});

test("未到账、未交付、交付时间在未来、已退租/已作废/已释放：OTP 通过也不返回 remote", async () => {
	const base = makeOrder({ rustdeskId: "RD-ID-12345", rustdeskPassword: "RdPassSecret99" });
	const now = Date.now();
	const cases = [
		["未到账 pending", { status: "pending", deliveredAt: 0 }],
		["预定 reserved", { status: "reserved", deliveredAt: 0 }],
		["已到账未交付", { deliveredAt: 0 }],
		["交付时间在未来", { deliveredAt: now + 3_600_000 }],
		["已退款", { status: "refunded" }],
		["已取消", { status: "cancelled" }],
		["已退租 finishedAt", { finishedAt: now }],
		["凭据已作废 credentialsRevokedAt", { credentialsRevokedAt: now }],
		["RustDesk 已撤销", { rustdeskRevokedAt: now }],
		["设备已释放 releasedAt", { releasedAt: now }],
	];
	for (let i = 0; i < cases.length; i++) {
		const [label, overrides] = cases[i];
		const id = ("000000000000000" + (i + 16).toString(16)).slice(-16);
		const { env } = makeEnv({ ...base, ...overrides, id });
		const checked = await otpVerified(env, id);
		assert.equal(checked.response.status, 200, label + " 应能完成 OTP，只是不下发 remote");
		assert.equal(checked.body.remote, undefined, label + " 不得返回 remote");
		const text = JSON.stringify(checked.body);
		assert.equal(text.includes("RdPassSecret99"), false, label + " 不得泄漏密码");
		assert.equal(text.includes("RD-ID-12345"), false, label + " 不得泄漏 ID");
		// UU 字段仍按原逻辑（paid + delivered 且有 uuCode/uuPass）返回
		if (overrides.status === "paid" || overrides.status === undefined) {
			if (Number(overrides.deliveredAt ?? base.deliveredAt) > 0 && (overrides.deliveredAt ?? base.deliveredAt) <= now && !overrides.finishedAt && !overrides.credentialsRevokedAt && !overrides.releasedAt) {
				assert.equal(checked.body.uuCode, "UUASSIST01", label + " 不应影响 UU 字段");
			}
		}
	}
});

/* --------------------------------------------------------------------------
 * 4. 生命周期：退款 / 到期 / 退租 / 匿名化 同步清 RustDesk
 * ------------------------------------------------------------------------ */

test("退款：同步清空 RustDesk 凭据并写 rustdeskRevokedAt，UU 原逻辑不变，之后 OTP 拿不到 remote", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const order = makeOrder({
		rustdeskId: "RD-ID-12345",
		rustdeskPassword: "RdPassSecret99",
		rustdeskUpdatedAt: 111,
		rustdeskPasswordUpdatedAt: 222,
		deliveredAt: Date.now() - 60_000,
	});
	const { env } = makeEnv(order);
	const res = await adminPost(env, "refund", { id: ORDER, refundAmount: 899, refundReason: "客户要求" });
	assert.equal(res.status, 200, await res.text());
	const after = stored(env);
	assert.equal(after.status, "refunded");
	assert.equal(after.rustdeskId, "");
	assert.equal(after.rustdeskPassword, "");
	assert.equal(after.rustdeskUpdatedAt, 0);
	assert.equal(after.rustdeskPasswordUpdatedAt, 0);
	assert.ok(after.rustdeskRevokedAt > 0);
	assert.ok(after.credentialsRevokedAt > 0);
	assert.equal(after.uuCode, "");
	assert.equal(after.uuPass, "");
	assert.equal(after.uuAssistId, "");
	// 即使有人伪造旧凭据字段，终态判定也不会再对客户下发
	const checked = await otpVerified(env, ORDER);
	assert.equal(checked.body.remote, undefined);
	assert.equal(JSON.stringify(checked.body).includes("RdPassSecret99"), false);
});

test("到期回收：releaseExpiredRentals 同步清空 RustDesk 凭据与时间戳，并写 rustdeskRevokedAt", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
	const now = 1_797_000_000_000 + 40 * 86_400_000;
	const expiresAt = now - 48 * 3_600_000;
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, ?)").run("mac601", ORDER, 1, 1);
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, delivered_at, expires_at) VALUES (?, 'paid', 1, ?, 1, ?)").run(ORDER, "mac601", expiresAt);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, 1)").run("mac601", ORDER);
	const db = {
		prepare(sql) {
			const stmt = {
				sql, params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() { const info = sqlite.prepare(sql).run(...stmt.params); return { success: true, meta: { changes: Number(info.changes) } }; },
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try { const out = []; for (const s of statements) out.push(await s.run()); sqlite.exec("COMMIT"); return out; } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
		},
	};
	const kv = memKv();
	kv.data.set("ord:" + ORDER, JSON.stringify(makeOrder({
		expiresAt,
		deliveredAt: 1,
		deviceId: "mac601",
		rustdeskId: "RD-ID-12345",
		rustdeskPassword: "RdPassSecret99",
		rustdeskUpdatedAt: 111,
		rustdeskPasswordUpdatedAt: 222,
	})));
	kv.data.set("dev:mac601", JSON.stringify({ tokenHash: "h", orderId: ORDER, assignments: [{ orderId: ORDER, at: 1 }] }));
	const env = { STATS: kv, KV: kv, RENT_DB: db };
	const result = await releaseExpiredRentals(env, { now });
	assert.equal(result.released, 1);
	const after = stored(env);
	assert.ok(after.releasedAt > 0);
	assert.equal(after.rustdeskId, "");
	assert.equal(after.rustdeskPassword, "");
	assert.equal(after.rustdeskUpdatedAt, 0);
	assert.equal(after.rustdeskPasswordUpdatedAt, 0);
	assert.ok(after.rustdeskRevokedAt > 0);
	assert.ok(after.credentialsRevokedAt > 0);
	assert.equal(after.uuCode, "");
	assert.equal(after.uuPass, "");
});

test("旧版到期释放路径（lifecycle.releaseExpiredDevices）同样清空 RustDesk 凭据", async () => {
	const kv = memKv();
	kv.data.set("ord:" + ORDER, JSON.stringify(makeOrder({
		expiresAt: Date.now() - 60_000,
		deviceId: "mac601",
		rustdeskId: "RD-ID-12345",
		rustdeskPassword: "RdPassSecret99",
		rustdeskUpdatedAt: 111,
		rustdeskPasswordUpdatedAt: 222,
	})));
	kv.data.set("dev:mac601", JSON.stringify({ orderId: ORDER, tokenHash: "h", assignments: [{ orderId: ORDER, at: 1 }] }));
	const result = await releaseExpiredDevices({ KV: kv });
	assert.equal(result.released, 1);
	assert.equal(JSON.parse(kv.data.get("dev:mac601")).orderId, "");
	const after = stored({ KV: kv });
	assert.ok(after.releasedAt > 0);
	assert.equal(after.rustdeskId, "");
	assert.equal(after.rustdeskPassword, "");
	assert.equal(after.rustdeskUpdatedAt, 0);
	assert.equal(after.rustdeskPasswordUpdatedAt, 0);
	assert.ok(after.rustdeskRevokedAt > 0);
});

test("客户自助退租：/order/finish 同步清空 RustDesk 凭据并写 rustdeskRevokedAt", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const order = makeOrder({
		rustdeskId: "RD-ID-12345",
		rustdeskPassword: "RdPassSecret99",
		rustdeskUpdatedAt: 111,
		rustdeskPasswordUpdatedAt: 222,
	});
	const { env } = makeEnv(order);
	const checked = await otpVerified(env, ORDER);
	assert.equal(checked.body.remote.password, "RdPassSecret99");
	const ticket = checked.body.ticket;
	const finish = await handleRentApi(new Request("https://x.test/rent/api/order/finish", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ no: ORDER, ticket }),
	}), env);
	assert.equal(finish.status, 200, await finish.text());
	const after = stored(env);
	assert.ok(after.finishedAt > 0);
	assert.equal(after.rustdeskId, "");
	assert.equal(after.rustdeskPassword, "");
	assert.equal(after.rustdeskUpdatedAt, 0);
	assert.equal(after.rustdeskPasswordUpdatedAt, 0);
	assert.ok(after.rustdeskRevokedAt > 0);
	assert.equal(after.uuCode, "");
	assert.equal(after.uuPass, "");
});

test("管理员抹除信息：同步清空 RustDesk 凭据（与 uuCode/uuPass 一起），且不影响原来 UU 清理", async () => {
	const order = makeOrder({ rustdeskId: "RD-ID-12345", rustdeskPassword: "RdPassSecret99", rustdeskUpdatedAt: 111, rustdeskPasswordUpdatedAt: 222 });
	const { env } = makeEnv(order);
	const res = await adminPost(env, "anonymize", { id: ORDER, confirmOrderId: ORDER });
	assert.equal(res.status, 200, await res.text());
	const after = stored(env);
	assert.equal(after.anonymizedAt > 0, true);
	assert.equal(after.uuCode, "");
	assert.equal(after.uuPass, "");
	assert.equal(after.rustdeskId, "");
	assert.equal(after.rustdeskPassword, "");
	assert.equal(after.rustdeskUpdatedAt, 0);
	assert.equal(after.rustdeskPasswordUpdatedAt, 0);
	assert.ok(after.rustdeskRevokedAt > 0);
});

/* --------------------------------------------------------------------------
 * 5. 交付邮件：有 RustDesk 用 RustDesk 主入口 + UU 备用；旧单保持原 UU 文案
 * ------------------------------------------------------------------------ */

async function captureMail(send) {
	const sent = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (_url, init) => {
		sent.push(JSON.parse(init.body));
		return new Response("{}", { status: 200 });
	};
	try {
		const result = await send();
		return { result, sent };
	} finally {
		globalThis.fetch = original;
	}
}

test("交付邮件（sendDeliveryCodeMail）：已配置 RustDesk 时展示下载地址/ID/验证码/步骤，UU 仅作备用", async (t) => {
	t.mock.method(console, "log", () => {});
	const order = makeOrder({ rustdeskId: "RD-ID-12345", rustdeskPassword: "RdPassSecret99", uuCode: "UUASSIST01", uuPass: "uupass123", uuAssistId: "UUASSIST01" });
	const { result, sent } = await captureMail(() => sendDeliveryCodeMail({ RESEND_API_KEY: "test" }, order, { assistId: "UUASSIST01", code: "uupass123" }));
	assert.equal(result.sent, true);
	assert.equal(sent.length, 1);
	const text = sent[0].text;
	assert.match(text, /RustDesk 远程连接（推荐）/);
	assert.match(text, new RegExp(RUSTDESK_DOWNLOAD_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.match(text, /RustDesk ID：RD-ID-12345/);
	assert.match(text, /验证码：RdPassSecret99/);
	assert.match(text, /备用连接方式（UU 远程）/);
	assert.match(text, /协助 ID：UUASSIST01/);
	assert.match(text, /UU 验证码：uupass123/);
	assert.doesNotMatch(text, /undefined/);
});

test("交付邮件（sendCustomerMail）：已配置 RustDesk 用 RustDesk 主入口；未配置旧单保持原 UU 文案", async (t) => {
	t.mock.method(console, "log", () => {});
	const rdOrder = makeOrder({ rustdeskId: "RD-ID-12345", rustdeskPassword: "RdPassSecret99" });
	const rdMail = await captureMail(() => sendCustomerMail({ RESEND_API_KEY: "test" }, rdOrder));
	assert.equal(rdMail.result.sent, true);
	const rdText = rdMail.sent[0].text;
	assert.match(rdText, /RustDesk 远程连接（推荐）/);
	assert.match(rdText, new RegExp(RUSTDESK_DOWNLOAD_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.match(rdText, /RustDesk ID：RD-ID-12345/);
	assert.match(rdText, /验证码：RdPassSecret99/);
	assert.match(rdText, /UU 设备码：UUASSIST01/);
	assert.doesNotMatch(rdText, /undefined/);

	const uuOrder = makeOrder();
	const uuMail = await captureMail(() => sendCustomerMail({ RESEND_API_KEY: "test" }, uuOrder));
	assert.equal(uuMail.result.sent, true);
	const uuText = uuMail.sent[0].text;
	assert.match(uuText, /UU 远程设备码：UUASSIST01/);
	assert.match(uuText, /验证码：uupass123/);
	assert.match(uuText, /怎么连：打开 UU 远程/);
	assert.doesNotMatch(uuText, /RustDesk|rustdesk|undefined/);

	const legacy = await captureMail(() => sendDeliveryCodeMail({ RESEND_API_KEY: "test" }, uuOrder, { assistId: "UUASSIST01", code: "uupass123" }));
	assert.equal(legacy.result.sent, true);
	const legacyText = legacy.sent[0].text;
	assert.match(legacyText, /协助 ID：UUASSIST01/);
	assert.match(legacyText, /验证码：uupass123/);
	assert.match(legacyText, /怎么连：打开 UU 远程/);
	assert.doesNotMatch(legacyText, /RustDesk|rustdesk|undefined/);
});

test("重发交付邮件：已配置 RustDesk 的订单重发含 RustDesk；不刷新/不改动任何凭据", async (t) => {
	t.mock.method(console, "log", () => {});
	const order = makeOrder({ rustdeskId: "RD-ID-12345", rustdeskPassword: "RdPassSecret99", deliveryState: "done" });
	const { env, kv } = makeEnv(order);
	const { result, sent } = await captureMail(() => adminPost(env, "delivery-mail", { orderId: ORDER }));
	assert.equal(result.status, 200, await result.text());
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /RustDesk ID：RD-ID-12345/);
	assert.match(sent[0].text, /验证码：RdPassSecret99/);
	assert.match(sent[0].text, /协助 ID：UUASSIST01/);
	assert.equal(stored(env).rustdeskPassword, "RdPassSecret99");
	assert.equal(stored(env).uuPass, "uupass123");
	assert.ok(stored(env).deliveredMailedAt > 0);
	// 重发后管理员只读接口仍然拿到同一组
	const current = await (await adminGet(env, "rustdesk?id=" + ORDER)).json();
	assert.equal(current.rustdeskPassword, "RdPassSecret99");
	assert.equal(kv.data.get("ord:" + ORDER), JSON.stringify(stored(env)));
});

test("邮件发送与 OTP 流程不把验证码写进日志", async (t) => {
	const logs = [];
	t.mock.method(console, "log", (...args) => { logs.push(args.map(String).join(" ")); });
	t.mock.method(console, "error", (...args) => { logs.push(args.map(String).join(" ")); });
	const order = makeOrder({ rustdeskId: "RD-ID-12345", rustdeskPassword: "RdPassSecret99" });
	const { env } = makeEnv(order);
	const { sent } = await captureMail(() => sendDeliveryCodeMail({ RESEND_API_KEY: "test" }, order, { assistId: "UUASSIST01", code: "uupass123" }));
	assert.equal(sent.length, 1);
	await otpVerified(env, ORDER);
	const joined = logs.join("\n");
	assert.equal(joined.includes("RdPassSecret99"), false);
	assert.equal(joined.includes("uupass123"), false);
});
