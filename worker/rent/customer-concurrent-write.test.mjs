import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { handleRentApi } from "./index.js";

// P1-C：客户侧「读整单 → 改两三个字段 → 整单 put」会覆盖管理员的并发写入（lost update）。
// 触发场景：客户点「我已付款」/ 传付款截图，与管理员点「确认到账」几乎同时 →
// 陈旧对象写回把 status:"paid"、deviceId、deliveredAt、expiresAt、uuCode 全部回滚；
// 之后滞留释放会把这单当「未付款占机」收走。
// 修复后：客户侧只写独立键（pcl: / rcpt: / fullrcpt:）；订单上的兼容时间戳用
// 「重读最新订单 + 只补缺失字段」的最小合并来写，绝不再整单回写旧对象。

const ORDER = "d00dfeed12345678";
const EMAIL = "buyer@example.test";
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");

function memoryKv(entries = [], onPut) {
	const data = new Map(entries);
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value, options) {
			data.set(key, value);
			if (onPut) await onPut(key, data, options);
		},
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

const claim = (kv) => handleRentApi(new Request("https://x.test/rent/api/order/paid-claim", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ no: ORDER }),
}), { KV: kv, ctx: null });

// 管理员侧的并发写入：确认到账 + 绑定设备 + 交付凭据
function applyAdminPaid(data, now) {
	const admin = JSON.parse(data.get("ord:" + ORDER));
	Object.assign(admin, {
		status: "paid",
		paidAt: now,
		deviceId: "mac601",
		deliveredAt: now + 60000,
		expiresAt: now + 30 * 86400000,
		uuCode: "ASSIST-9",
		uuPass: "888888",
	});
	data.set("ord:" + ORDER, JSON.stringify(admin));
}

test("「我已付款」与管理员确认到账并发：不会把 status/deviceId/uuCode 回滚成旧值", async (t) => {
	t.mock.method(console, "log", () => {});
	const now = Date.now();
	const pending = { id: ORDER, status: "pending", email: EMAIL, amount: 899, planName: "Claude Max · 1 个月", createdAt: now };
	let adminWrites = 0;
	// 客户侧写自己的 pcl: 键的那一刻，模拟管理员同时完成了确认到账 + 绑定
	const kv = memoryKv([["ord:" + ORDER, JSON.stringify(pending)]], (key, data) => {
		if (key === "pcl:" + ORDER && adminWrites === 0) {
			adminWrites++;
			applyAdminPaid(data, now);
		}
	});
	const res = await claim(kv);
	assert.equal(res.status, 200, await res.text());

	const stored = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(stored.status, "paid", "客户侧写回不能把管理员的「已到账」回滚");
	assert.equal(stored.deviceId, "mac601", "不能清掉管理员刚绑定的设备");
	assert.equal(stored.deliveredAt, now + 60000, "不能回滚交付时间");
	assert.equal(stored.expiresAt, now + 30 * 86400000, "不能回滚到期时间");
	assert.equal(stored.uuCode, "ASSIST-9", "不能清掉远程凭据");
	assert.ok(stored.paidClaimedAt > 0, "兼容字段 paidClaimedAt 仍要补：late-confirm.js 靠它算 12/24 小时补偿");
	assert.equal(JSON.parse(kv.data.get("pcl:" + ORDER)).count, 1, "权威记录写在独立键 pcl:");
});

test("「我已付款」10 分钟去重同时看独立键 pcl:：订单字段被整单重写后仍然生效", async (t) => {
	t.mock.method(console, "log", () => {});
	const kv = memoryKv([["ord:" + ORDER, JSON.stringify({ id: ORDER, status: "pending", email: EMAIL, amount: 899 })]]);
	const store = kv.data;
	// 第一次提醒：写 pcl: 并补订单兼容字段
	assert.equal((await (await claim(kv)).json()).ok, true);
	assert.ok(store.has("pcl:" + ORDER));
	// 模拟管理员随后整单重写了一版订单（不再带 paidClaimedAt 这个兼容字段）
	const rewritten = JSON.parse(store.get("ord:" + ORDER));
	delete rewritten.paidClaimedAt;
	store.set("ord:" + ORDER, JSON.stringify(rewritten));

	const second = await (await claim(kv)).json();
	assert.equal(second.duplicate, true, "去重必须同时看独立键，不能只看订单字段");
});

test("上传全款截图与管理员确认到账并发：不回滚 status，仍写 fullReceiptAt/fullrcpt: 证据", async (t) => {
	t.mock.method(console, "log", () => {});
	const TICKET = "a1b2c3d4".repeat(4); // verifyTicket 要求 32 位十六进制
	const now = Date.now();
	const reserved = { id: ORDER, status: "reserved", email: EMAIL, amount: 1460, planName: "Claude Max · 1 个月", createdAt: now };
	let adminWrites = 0;
	// 截图真正落盘（rcpt:）的那一刻，模拟管理员同时确认到账
	const kv = memoryKv([
		["ord:" + ORDER, JSON.stringify(reserved)],
		["tkt-v2:" + ORDER, JSON.stringify({ hash: sha256(TICKET), emailHash: sha256(EMAIL), exp: now + 600000 })],
	], (key, data) => {
		if (key === "rcpt:" + ORDER && adminWrites === 0) {
			adminWrites++;
			applyAdminPaid(data, now);
		}
	});
	const res = await handleRentApi(new Request("https://x.test/rent/api/receipt", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ orderNo: ORDER, stage: "full", ticket: TICKET, dataUrl: "data:image/png;base64,YQ==" }),
	}), { KV: kv });
	assert.equal(res.status, 200, await res.text());

	const stored = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(stored.status, "paid", "截图记账不能把管理员的「已到账」回滚");
	assert.equal(stored.deviceId, "mac601", "不能清掉已绑定设备");
	assert.ok(stored.fullReceiptAt > 0, "兼容字段 fullReceiptAt 仍要补：后台和补偿规则要读");
	assert.ok(kv.data.has("rcpt:" + ORDER), "截图本体照旧写在 rcpt:");
	assert.ok(Number(kv.data.get("fullrcpt:" + ORDER)) > 0, "权威证据时间要写独立键 fullrcpt:");
});
