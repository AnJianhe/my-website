import { listKv } from "../kv-list.js";
import { sendOwnerMail } from "./notify.js";
/**
 * 「说好 12 小时内确认收款，快到点了还没确认」的提醒。
 *
 * 协议里对客户承诺：自付款起 12 小时内确认收款，超时赔 1 天。
 * 之前只有客户提醒（到期提醒）和催款（超 24 小时没付），
 * **没有任何东西提醒自己「这单快到 12 小时了」** —— 承诺全靠人记。
 *
 * 规则：
 *   · 只看还等确认的单（status 是 reserved / pending），已到账/已退/已取消都不算；
 *   · 证据时间取客户留下的最早付款证据（点了「我已付款」或传了全款截图）；
 *   · 等满 9 小时（每小时检查一次）就发一封汇总；
 *   · 同一单只提醒一次（nt:unconfirmed:<订单号>，TTL 90 天）。
 */

export const UNCONFIRMED_NOTICE_MS = 9 * 60 * 60 * 1000;
const MARKER_TTL = 60 * 60 * 24 * 90;

function evidenceAt(order) {
	const candidates = [Number(order.paidClaimedAt) || 0, Number(order.fullReceiptAt) || 0, Number(order.receiptAt) || 0]
		.filter((ts) => Number.isFinite(ts) && ts > 0);
	return candidates.length ? Math.min(...candidates) : 0;
}

export async function notifyUnconfirmedPayments(env, { now = Date.now(), noticeMs = UNCONFIRMED_NOTICE_MS } = {}) {
	const kv = env.KV || env.STATS;
	if (!kv || !env.EMAIL) return { checked: 0, sent: 0 };
	const waiting = [];
	let cursor;
	for (let page = 0; page < 6; page++) {
		const listed = await listKv(kv, "cron.rent.unconfirmed", { prefix: "ord:", cursor, limit: 100 });
		const raw = await Promise.all(listed.keys.map((key) => kv.get(key.name).catch(() => null)));
		for (const value of raw) {
			if (!value) continue;
			let order;
			try { order = JSON.parse(value); } catch { continue; }
			if (!order || !order.id || order.isTest === true) continue;
			if (order.status !== "reserved" && order.status !== "pending") continue;
			const at = evidenceAt(order);
			if (!at) continue;
			const waitedMs = now - at;
			if (waitedMs < noticeMs) continue;
			waiting.push({
				id: order.id,
				name: order.name || "",
				hours: Math.round((waitedMs / 3600000) * 10) / 10,
				amount: Number(order.amount || 0),
				planName: order.planName || "",
				over12: waitedMs >= 12 * 3600000,
			});
		}
		if (listed.list_complete) break;
		if (!listed.cursor || listed.cursor === cursor) break;
		cursor = listed.cursor;
	}
	if (!waiting.length) return { checked: 0, sent: 0 };

	// 同一单只提醒一次：先把没发过的挑出来，再逐条打标记
	const fresh = [];
	for (const item of waiting) {
		const marker = "nt:unconfirmed:" + item.id;
		if (await kv.get(marker).catch(() => null)) continue;
		fresh.push({ ...item, marker });
	}
	if (!fresh.length) return { checked: waiting.length, sent: 0 };

	fresh.sort((a, b) => b.hours - a.hours);
	const overdue = fresh.filter((item) => item.over12);
	const lines = [
		"有 " + fresh.length + " 单客户说已经付款，但还没确认收款。",
		"",
		...fresh.slice(0, 20).map((item) =>
			"· " + item.id + "　" + item.name + "　" + item.planName +
			"　¥" + item.amount.toLocaleString("zh-CN") +
			"　已等 " + item.hours + " 小时" + (item.over12 ? "（已超 12 小时）" : "")),
		"",
		overdue.length
			? "其中 " + overdue.length + " 单已经超过协议承诺的 12 小时，按协议要补 1 天使用时间（确认到账时会自动补）。"
			: "都还在 12 小时以内，抓紧核对一下就不会触发补偿。",
		"",
		"到 /rent/admin/ 处理。",
	];
	const ok = await sendOwnerMail(env, "收款待确认：" + fresh.length + " 单已等 " + noticeMs / 3600000 + " 小时以上", lines);
	if (ok) {
		for (const item of fresh) {
			await kv.put(item.marker, "1", { expirationTtl: MARKER_TTL }).catch(() => null);
		}
	}
	return { checked: waiting.length, sent: ok ? 1 : 0, orders: fresh.length };
}
