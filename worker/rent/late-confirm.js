/**
 * 12 / 24 小时确认收款规则（协议里对客户的承诺，见 /rent/terms/）。
 *
 * 协议原文：
 *   · 自你付款成功时起，我方会在 12 小时内确认收款；
 *   · 超过 12 小时仍未确认的，赔偿 1 天使用时间；
 *   · 超过 24 小时仍未确认的，你可以选择退款。
 *
 * 这里只负责「算」：到底该不该补天、客户有没有退款资格。
 * 真正写进订单的是 admin.js 里确认到账那条路径。
 *
 * 关于「付款成功时间」：支付宝个人码没有回调，我们拿不到精确到账时刻，
 * 只能用客户自己留下的最早证据（点了「我付了」 / 上传了付款截图）。
 * 两个都没有就不补 —— 没有证据就不该自动送天，宁可人工看一眼。
 */

export const LATE_CONFIRM_MS = 12 * 3600 * 1000;
export const REFUND_WINDOW_MS = 24 * 3600 * 1000;
export const DAY_MS = 86400000;

/** 客户留下的最早付款证据（毫秒时间戳），没有就是 0。 */
export function paidEvidenceAt(order) {
	if (!order || typeof order !== "object") return 0;
	// 三个来源都是「客户自己说已经付了」的时间点：
	//   paidClaimedAt  —— 点了「我已付款」按钮
	//   fullReceiptAt  —— 上传了全款截图（收到截图那一刻）
	//   receiptAt      —— 老字段，历史订单可能只有这个
	const candidates = [Number(order.paidClaimedAt) || 0, Number(order.fullReceiptAt) || 0, Number(order.receiptAt) || 0]
		.filter((ts) => Number.isFinite(ts) && ts > 0);
	if (!candidates.length) return 0;
	return Math.min(...candidates);
}

/**
 * 算这单该不该补天。
 * @returns {{days:number, hours:number, refundEligible:boolean, evidenceAt:number, alreadyCompensated:boolean}}
 */
export function lateConfirmCompensation(order, now = Date.now()) {
	const evidenceAt = paidEvidenceAt(order);
	const hours = evidenceAt > 0 && now > evidenceAt ? (now - evidenceAt) / 3600000 : 0;
	const alreadyCompensated = Number(order?.compensation?.days) > 0;
	const refundEligible = hours * 3600000 >= REFUND_WINDOW_MS;
	if (!evidenceAt || hours * 3600000 < LATE_CONFIRM_MS) {
		return { days: 0, hours, refundEligible, evidenceAt, alreadyCompensated };
	}
	// 已经补过的不要再补一次（重复点「确认到账」不能变成刷天数）
	return { days: alreadyCompensated ? 0 : 1, hours, refundEligible, evidenceAt, alreadyCompensated };
}
