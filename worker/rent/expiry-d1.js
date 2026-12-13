/**
 * 到期释放（D1 版）。
 *
 * 之前为什么停掉：旧实现直接扫 KV 列表，列表被截断时会漏读，并发下还可能把**有效订单**
 * 的机器释放掉。现在换成「D1 找候选 + KV 逐单复核 + D1 原子释放」，只在两边都确认之后才动手。
 *
 * 释放条件（全部满足才释放）：
 *   1. D1 里这单是 paid、有 device_id、expires_at 已过【宽限期】；
 *   2. KV 里这单还在、状态仍是 paid、expiresAt 同样已过宽限期、没有 releasedAt；
 *   3. 这单确实交付过（deliveredAt/deliveryState），否则客户根本没拿到机器，直接释放会丢掉他的租期；
 *   4. KV 读失败 → 一律跳过（fail closed），宁可多等一轮。
 *
 * 宽限期默认 24 小时：给人工续期、给客户补钱留出余地，避免刚过点就把人踢下去。
 */

import { releaseStaleHolds } from "./d1-store.js";

const DEFAULT_GRACE_MS = 24 * 60 * 60 * 1000;
const MAX_PER_RUN = 20;

export async function releaseExpiredRentals(env, { now = Date.now(), graceMs = DEFAULT_GRACE_MS } = {}) {
	const kv = env.STATS || env.KV;
	if (!env.RENT_DB || !kv) return { ok: false, reason: "no_d1_or_kv", checked: 0, released: 0 };
	const db = env.RENT_DB;
	const cutoff = now - graceMs;

	// 分页取候选，而不是只取前 20 条：一旦候选集里堆了永远跳过的记录（KV 里查不到这单、
	// 状态对不上），单页查询会把 20 个名额全占满，后面真正到期的订单永远排不上——静默饥饿。
	// 这里最多翻 10 页（200 条）并提前在页不满时结束，保证「跳过」不会挡住「该释放的」。
	const rows = [];
	const PAGE = MAX_PER_RUN;
	for (let page = 0; page < 10; page += 1) {
		const batch = await db
			.prepare("SELECT id, device_id, expires_at FROM orders WHERE status = 'paid' AND device_id <> '' AND expires_at > 0 AND expires_at <= ?1 ORDER BY expires_at ASC, id ASC LIMIT ?2 OFFSET ?3")
			.bind(cutoff, PAGE, page * PAGE)
			.all();
		const list = batch?.results || [];
		for (const item of list) rows.push(item);
		if (list.length < PAGE) break;
	}
	let released = 0;
	let skipped = 0;
	let needsReview = 0;

	for (const row of rows) {
		const orderId = String(row.id || "");
		const deviceId = String(row.device_id || "");
		if (!orderId || !deviceId) { skipped++; continue; }

		let order = null;
		try {
			const raw = await kv.get("ord:" + orderId);
			order = raw ? JSON.parse(raw) : null;
		} catch {
			// KV 读失败或数据损坏：这一轮不动它
			skipped++;
			continue;
		}
		if (!order || order.id !== orderId) { skipped++; continue; }
		if (order.status !== "paid" || order.releasedAt) { skipped++; continue; }
		if (!Number.isFinite(order.expiresAt) || order.expiresAt > cutoff) {
			// KV 比 D1 新（比如刚续期）：把 D1 的到期时间纠正过来，别让下一轮又挑中它
			if (Number.isFinite(order.expiresAt) && order.expiresAt > 0) {
				await db.prepare("UPDATE orders SET expires_at = ?2 WHERE id = ?1").bind(orderId, order.expiresAt).run().catch(() => null);
			}
			skipped++;
			continue;
		}
		// 客户根本没拿到机器就到期：不释放，留给人工处理，免得把他的租期直接吞掉
		const delivered = Number(order.deliveredAt) > 0 || order.deliveryState === "done";
		if (!delivered) { needsReview++; continue; }

		const at = Date.now();
		await db.batch([
			db.prepare("UPDATE device_assignments SET released_at = ?2 WHERE device_id = ?1 AND order_id = ?3 AND released_at IS NULL").bind(deviceId, at, orderId),
			db.prepare("UPDATE devices SET order_id = '', claimed_at = 0, updated_at = ?2 WHERE id = ?1 AND order_id = ?3").bind(deviceId, at, orderId),
			db.prepare("UPDATE orders SET device_id = '', released_at = ?2 WHERE id = ?1").bind(orderId, at),
		]);

		order.releasedAt = at;
		await kv.put("ord:" + orderId, JSON.stringify(order));
		try {
			const draw = await kv.get("dev:" + deviceId);
			const drec = draw ? JSON.parse(draw) : null;
			if (drec && typeof drec === "object" && drec.orderId === orderId) {
				const assignments = Array.isArray(drec.assignments)
					? drec.assignments.map((a) => (a && a.orderId === orderId && !a.releasedAt ? { ...a, releasedAt: at } : a))
					: [];
				await kv.put("dev:" + deviceId, JSON.stringify({ ...drec, orderId: "", releasedAt: at, assignments }));
			}
		} catch {
			// KV 设备记录没写成功不影响 D1 的释放结论，但要在计数里体现
			needsReview++;
		}
		released++;
		console.log("expiry-d1: 已释放到期设备");
	}

	// 顺手把「未付款却占着设备」的滞留释放掉：客户不付款时机器不能一直被押着
	const holds = await releaseStaleHolds(env, { now }).catch(() => null);
	return { ok: true, checked: rows.length, released, skipped, needsReview, holdsReleased: holds?.released || 0 };
}
