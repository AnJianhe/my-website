import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { handleRentApi } from "./index.js";

// P2-D：/order/finish（客户自助退租）漏写 credentialsRevokedAt。
// docs/rent-lifecycle.md 写明「到期回收、退款、客户退租都会写」；
// 到期回收（expiry-d1.js）和退款（admin.js）都写了，只有客户退租漏了，
// 后台和排查时无法判断这单的 UU 凭据是什么时候作废的。

const ORDER = "abcdef0123456789";
const EMAIL = "buyer@example.test";
const TICKET = "a1b2c3d4".repeat(4); // verifyTicket 要求 32 位十六进制
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");

function makeKv(orderOverrides = {}) {
	const order = {
		id: ORDER, status: "paid", email: EMAIL, amount: 1460, months: 1,
		deviceId: "", deliveredAt: 1797000000000, expiresAt: 1797025920000,
		uuCode: "A1", uuPass: "123456", ...orderOverrides,
	};
	const data = new Map([
		["ord:" + ORDER, JSON.stringify(order)],
		["tkt-v2:" + ORDER, JSON.stringify({ hash: sha256(TICKET), emailHash: sha256(EMAIL), exp: Date.now() + 600000 })],
	]);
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

const finish = (kv) => handleRentApi(new Request("https://x.test/rent/api/order/finish", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ no: ORDER, ticket: TICKET }),
}), { KV: kv });

test("客户退租要写 credentialsRevokedAt，与到期回收/退款保持一致", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	const res = await finish(kv);
	assert.equal(res.status, 200, await res.text());

	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.ok(order.credentialsRevokedAt > 0, "作废远程凭据必须留时间戳");
	assert.equal(order.credentialsRevokedAt, order.finishedAt, "退租当场作废，两个时间戳应一致");
	assert.equal(order.finishedBy, "customer");
	assert.equal(order.uuCode, "", "退租后协助 ID 要清空");
	assert.equal(order.uuPass, "", "退租后验证码要清空");
	assert.equal(order.resetPending, true, "交付过的机器要标待清理");
});

test("重复点「我用完了」不会覆盖第一次的 credentialsRevokedAt", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = makeKv();
	await finish(kv);
	const first = JSON.parse(kv.data.get("ord:" + ORDER)).credentialsRevokedAt;
	const second = await (await finish(kv)).json();
	assert.equal(second.ok, true);
	assert.equal(second.duplicate, true);
	assert.equal(JSON.parse(kv.data.get("ord:" + ORDER)).credentialsRevokedAt, first, "幂等返回不能改写作废时间");
});

test("退租时设备正常：订单与设备都挂上换新凭据待办；设备已换绑：不挂新机器、订单标记跳过", async (t) => {
	t.mock.method(console, "log", () => {});
	// 正常：设备还属于这一单
	const kv1 = makeKv({ deviceId: "mac601" });
	kv1.data.set("dev:mac601", JSON.stringify({ tokenHash: "h", orderId: ORDER, assignments: [{ orderId: ORDER, at: 1 }] }));
	await finish(kv1);
	const o1 = JSON.parse(kv1.data.get("ord:" + ORDER));
	const d1 = JSON.parse(kv1.data.get("dev:mac601"));
	assert.equal(o1.uuRotatePending, true, "订单要留轮换待办");
	assert.equal(d1.uuRotatePending?.orderId, ORDER, "设备要挂轮换待办，代理心跳才会换新码");
	assert.equal(d1.orderId, "", "释放后设备应回到空闲");

	// 已换绑：设备已经挂到别的订单（下一位租客）
	const kv2 = makeKv({ deviceId: "mac601" });
	kv2.data.set("dev:mac601", JSON.stringify({ tokenHash: "h", orderId: "ffffffffffffffff" }));
	await finish(kv2);
	const o2 = JSON.parse(kv2.data.get("ord:" + ORDER));
	const d2 = JSON.parse(kv2.data.get("dev:mac601"));
	assert.equal(o2.uuRotatePending, false, "不能把旧单待办永远挂在订单上");
	assert.ok(o2.uuRotateSkippedAt > 0, "跳过了要留痕，后台/导出能看出来");
	assert.equal(d2.uuRotatePending, undefined, "绝不能把旧单轮换待办挂到新租客机器上");
	assert.equal(d2.orderId, "ffffffffffffffff", "不能动新租客的设备归属");
});