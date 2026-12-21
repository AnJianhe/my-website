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
import { dispatchAlert } from "./alert.js";
import { rotateTask, withRotatePending } from "./uu-rotate.js";
import { clearRustdeskCredentials } from "./rustdesk.js";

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
	const releasedIds = [];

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
		// 释放后这单不再占着机器：KV 订单也清掉设备号（D1 那边 79-80 行已清），
		// 否则查单/后台卡片仍显示它占着那台已经给别人用的机器。
		order.deviceId = "";
		order.deviceTokenHash = "";
		// 到期回收时把远程凭据一起作废：租期已经结束（还过了 24 小时宽限期），
		// 客户手上那组 UU 验证码不该还能连上机器。
		// 注意：这里**不**立刻清数据 —— 按协议，没人接租时数据保留到客户自己
		// 点「我用完了」或下次交付前；只标 resetPending，让交付闸门强制重置。
		order.uuCode = "";
		order.uuPass = "";
		order.uuAssistId = "";
		order.uuUpdatedAt = 0;
		order.credentialsRevokedAt = at;
		// 到期回收同时作废 RustDesk 远程入口（清 ID / 验证码 / 时间戳，并写 rustdeskRevokedAt）。
		clearRustdeskCredentials(order, at);
		order.resetPending = true;
		order.resetPendingReason = "expired";
		order.releasedBy = "expiry";
		// 清空我们存的凭据只是「不再展示」，UU 那边的旧验证码还能用。给设备挂一个轮换待办，
		// 代理下次心跳会调 assist reset-code 让旧码失效、换一个新码（订单上留痕，后台/导出能看到）。
		const rotate = rotateTask(orderId, "expired", at);
		order.uuRotatePending = true;
		await kv.put("ord:" + orderId, JSON.stringify(order));
		// 这单的交付待办一律清掉（pending 会挡住下一位租客，done 留着只是脏数据）
		try {
			const dlyRaw = await kv.get("dly:" + deviceId);
			const dlyRec = dlyRaw ? JSON.parse(dlyRaw) : null;
			if (dlyRec && dlyRec.orderId === orderId) {
				await kv.delete("dly:" + deviceId);
			}
		} catch {
			// 清待办失败不影响释放结论
		}
		let rotateSkipped = false;
		try {
			const draw = await kv.get("dev:" + deviceId);
			const drec = draw ? JSON.parse(draw) : null;
			// 设备记录只读改写：保留 assignments / tokenHash / metrics 等原字段；已经绑到别的订单
			// （orderId 既不是这一单也不为空）时 withRotatePending 返回 null，不能把旧单的轮换
			// 待办挂到新租客的机器上。
			if (drec && typeof drec === "object" && (!drec.orderId || drec.orderId === orderId)) {
				const assignments = Array.isArray(drec.assignments)
					? drec.assignments.map((a) => (a && a.orderId === orderId && !a.releasedAt ? { ...a, releasedAt: at } : a))
					: [];
				const base = drec.orderId === orderId
					? { ...drec, orderId: "", releasedAt: at, assignments }
					: drec;
				const next = withRotatePending(base, rotate);
				if (next) await kv.put("dev:" + deviceId, JSON.stringify(next));
				else rotateSkipped = true;
			} else {
				rotateSkipped = true;
			}
		} catch {
			// KV 设备记录没写成功不影响 D1 的释放结论，但要在计数里体现
			needsReview++;
		}
		// 设备已换绑到别的订单：不把旧单待办挂过去，订单上的 uuRotatePending 也不能永远挂着
		if (rotateSkipped) {
			order.uuRotatePending = false;
			order.uuRotateSkippedAt = at;
			try { await kv.put("ord:" + orderId, JSON.stringify(order)); } catch { /* 回写失败留给对账 */ }
		}
		released++;
		releasedIds.push(orderId);
		console.log("expiry-d1: 已释放到期设备并作废远程凭据");
	}

	// 一轮只发一封汇总，别把告警额度按单烧掉
	if (releasedIds.length) {
		try {
			await dispatchAlert(env, "P2", "[到期回收] " + releasedIds.length + " 单已释放", [
				"已过 24 小时宽限期，设备已回池、远程凭据已作废（UU 的 uuCode/uuPass 与 RustDesk 凭据均已清空）。",
				"数据未清：等客户自己点「我用完了」，或下次交付前由交付闸门强制重置。",
				"订单：" + releasedIds.slice(0, 20).join("、"),
			]);
		} catch {
			// 告警失败不影响释放结果
		}
	}

	// 顺手把「未付款却占着设备」的滞留释放掉：客户不付款时机器不能一直被押着
	const holds = await releaseStaleHolds(env, { now }).catch(() => null);
	return { ok: true, checked: rows.length, released, skipped, needsReview, holdsReleased: holds?.released || 0 };
}
