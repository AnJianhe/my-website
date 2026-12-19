import test from "node:test";
import assert from "node:assert/strict";
import { notifyUnconfirmedPayments, UNCONFIRMED_NOTICE_MS } from "./unconfirmed-payment.js";

// 协议承诺「付款后 12 小时内确认收款」，但以前只有催客户付钱的邮件，
// 没有任何东西提醒自己「这单快到 12 小时了」。
const HOUR = 3600000;
const NOW = 1_800_000_000_000;

function makeEnv(orders, extra = {}) {
	const data = new Map(orders.map((order) => ["ord:" + order.id, JSON.stringify(order)]));
	for (const [key, value] of Object.entries(extra)) data.set(key, value);
	const kv = {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
	const mails = [];
	const env = {
		KV: kv,
		STATS: kv,
		EMAIL: { async send(mail) { mails.push(mail); } },
	};
	return { env, kv, mails };
}

const baseOrder = (extra = {}) => ({
	id: "abcdef0123456789", status: "reserved", name: "客户甲",
	planName: "Claude Max · 1 个月", amount: 1460, ...extra,
});

test("等满 9 小时还没确认 → 给运维发一封汇总", async () => {
	const { env, mails } = makeEnv([baseOrder({ paidClaimedAt: NOW - 9 * HOUR })]);
	const result = await notifyUnconfirmedPayments(env, { now: NOW });
	assert.equal(result.orders, 1);
	assert.equal(result.sent, 1);
	assert.equal(mails.length, 1);
	assert.match(mails[0].subject, /收款待确认：1 单已等 9 小时以上/);
	assert.match(mails[0].text, /abcdef0123456789/);
	assert.match(mails[0].text, /已等 9 小时/);
	assert.match(mails[0].text, /12 小时以内/, "未超 12 小时时应当说还来得及");
	assert.equal(mails[0].to, "2789791910@qq.com", "发给运维自己");
});

test("超过 12 小时：明确提示按协议要补 1 天", async () => {
	const { env, mails } = makeEnv([baseOrder({ fullReceiptAt: NOW - 13 * HOUR })]);
	await notifyUnconfirmedPayments(env, { now: NOW });
	assert.match(mails[0].text, /已超 12 小时/);
	assert.match(mails[0].text, /补 1 天使用时间/);
});

test("还差 1 毫秒满 9 小时：不打扰", async () => {
	const { env, mails } = makeEnv([baseOrder({ paidClaimedAt: NOW - 9 * HOUR + 1 })]);
	const result = await notifyUnconfirmedPayments(env, { now: NOW });
	assert.equal(result.orders || 0, 0);
	assert.equal(mails.length, 0);
});

test("已经确认到账 / 已退款 / 已取消的单不再提醒", async () => {
	const orders = [
		baseOrder({ id: "aaaaaaaaaaaaaaaa", status: "paid", paidClaimedAt: NOW - 20 * HOUR }),
		baseOrder({ id: "bbbbbbbbbbbbbbbb", status: "refunded", paidClaimedAt: NOW - 20 * HOUR }),
		baseOrder({ id: "cccccccccccccccc", status: "cancelled", paidClaimedAt: NOW - 20 * HOUR }),
	];
	const { env, mails } = makeEnv(orders);
	const result = await notifyUnconfirmedPayments(env, { now: NOW });
	assert.equal(result.orders || 0, 0);
	assert.equal(mails.length, 0);
});

test("客户只下了单、没有付款证据的，不提醒（不能替他声称付了钱）", async () => {
	const { env, mails } = makeEnv([baseOrder({ createdAt: NOW - 30 * HOUR })]);
	await notifyUnconfirmedPayments(env, { now: NOW });
	assert.equal(mails.length, 0);
});

test("同一单只提醒一次：第二轮不再发", async () => {
	const { env, mails } = makeEnv([baseOrder({ paidClaimedAt: NOW - 11 * HOUR })]);
	assert.equal((await notifyUnconfirmedPayments(env, { now: NOW })).sent, 1);
	assert.equal((await notifyUnconfirmedPayments(env, { now: NOW + HOUR })).sent, 0);
	assert.equal(mails.length, 1);
});

test("测试单不打扰运维", async () => {
	const { env, mails } = makeEnv([baseOrder({ isTest: true, paidClaimedAt: NOW - 30 * HOUR })]);
	await notifyUnconfirmedPayments(env, { now: NOW });
	assert.equal(mails.length, 0);
});

test("没有 EMAIL 绑定时安静跳过", async () => {
	const { env } = makeEnv([baseOrder({ paidClaimedAt: NOW - 30 * HOUR })]);
	delete env.EMAIL;
	const result = await notifyUnconfirmedPayments(env, { now: NOW });
	assert.equal(result.sent, 0);
	assert.equal(UNCONFIRMED_NOTICE_MS, 9 * HOUR);
});
