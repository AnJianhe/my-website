import { listKv } from "../kv-list.js";
import { clearRustdeskCredentials } from "./rustdesk.js";
/**
 * 租期生命周期：到期释放设备。
 *
 * 背景：自动交付会占用 `dev:<设备号>.orderId`，如果到期不清空，
 * 这台机器就永远从可用池里消失了 —— 池子迟早被吃光。
 *
 * 规则：设备记录的 orderId 指向的订单不存在、未付款、或已到期，
 * 就把这台机器释放回池子。
 */

const MAX_PAGES = 6;

async function listAll(kv, prefix, source) {
	const out = [];
	let cursor;
	for (let i = 0; i < MAX_PAGES; i++) {
		const page = await listKv(kv, source, { prefix, cursor, limit: 100 });
		for (const key of page.keys) {
			const raw = await kv.get(key.name);
			if (!raw) continue;
			try {
				const value = JSON.parse(raw);
				if (value && typeof value === "object") out.push({ key: key.name, value });
			} catch {
				/* 坏数据跳过 */
			}
		}
		if (!page.list_complete) cursor = page.cursor;
		else break;
		if (!cursor) break;
	}
	return out;
}

/**
 * 纠正重复分配。
 *
 * KV 没有原子 CAS，极端情况下可能两个订单都拿到了同一个 deviceId。
 * 这里按「谁先下单谁赢」的原则把冲突清掉：
 *   · 同一台机器被多个未到期订单占用 → 保留 createdAt 最早的，其余清空 deviceId
 *   · 设备记录里的 orderId 指向的订单并不持有该设备 → 以订单为准，修正设备记录
 */
export async function reconcileAssignments(env) {
	const kv = env.KV || env.STATS;
	if (!kv) return { conflicts: 0, fixed: 0 };

	const now = Date.now();
	const orders = await listAll(kv, "ord:", "job.rent.reconcile.orders");
	const devices = await listAll(kv, "dev:", "job.rent.reconcile.devices");

	// deviceId -> 占用它的订单列表
	const byDevice = new Map();
	for (const { value: order } of orders) {
		if (!order || order.status !== "paid" || !order.deviceId) continue;
		if (!Number.isFinite(order.expiresAt) || order.expiresAt <= now || order.releasedAt) continue;
		const list = byDevice.get(order.deviceId) || [];
		list.push(order);
		byDevice.set(order.deviceId, list);
	}

	const deviceOwner = new Map();
	let conflicts = 0;
	let fixed = 0;

	for (const [deviceId, holders] of byDevice) {
		if (holders.length > 1) {
			conflicts++;
			holders.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
			const winner = holders[0];
			deviceOwner.set(deviceId, winner.id);
			for (const loser of holders.slice(1)) {
				delete loser.deviceId;
				delete loser.deliveredAt;
				delete loser.expiresAt;
				delete loser.deviceTokenHash;
				loser.needsDevice = true;
				loser.conflictResolvedAt = now;
				await kv.put("ord:" + loser.id, JSON.stringify(loser));
				fixed++;
				console.log("reconcile: 冲突订单已让位");
			}
		} else {
			deviceOwner.set(deviceId, holders[0].id);
		}
	}

	// 设备记录与实际持有人对齐
	for (const { key, value } of devices) {
		const deviceId = key.slice(4);
		const owner = deviceOwner.get(deviceId) || "";
		if ((value.orderId || "") === owner) continue;
		await kv.put(key, JSON.stringify({ ...value, orderId: owner }));
		fixed++;
	}

	return { conflicts, fixed };
}

/**
 * 扫描所有设备，把不该继续占用的释放掉。
 * 返回 {checked, released}。
 */
export async function releaseExpiredDevices(env) {
	const kv = env.KV || env.STATS;
	if (!kv) return { checked: 0, released: 0 };

	const now = Date.now();
	const devices = await listAll(kv, "dev:", "cron.rent.release");
	let checked = 0;
	let released = 0;

	for (const { key, value } of devices) {
		if (!value.orderId) continue;
		checked++;

		const deviceId = key.slice(4);
		const raw = await kv.get("ord:" + value.orderId);
		let order;
		try {
			order = raw ? JSON.parse(raw) : null;
		} catch {
			order = null;
		}

		// 订单没了 / 没付款 / 已到期 / 到期时间坏掉 —— 都算该释放
		const expired =
			!order ||
			order.status !== "paid" ||
			!Number.isFinite(order.expiresAt) ||
			order.expiresAt <= now;

		if (!expired) continue;

		// 结束这次分配记录，方便日后追「这台机器给谁用过」
		const assignments = Array.isArray(value.assignments) ? value.assignments.map((a) =>
			a && a.orderId === value.orderId && !a.releasedAt ? { ...a, releasedAt: now } : a) : [];

		await kv.put(key, JSON.stringify({ ...value, orderId: "", releasedAt: now, assignments }));
		released++;

		// 订单还在的话，标一个结束时间，后台能看出这台机器已经腾出来了
		if (order && !order.releasedAt) {
			order.releasedAt = now;
			// 旧版到期释放路径也同步作废 RustDesk 凭据（正式 cron 走 expiry-d1.js，已同样清理）。
			clearRustdeskCredentials(order, now);
			await kv.put("ord:" + order.id, JSON.stringify(order));
		}
		console.log("lifecycle: 已释放设备");
	}

	return { checked, released };
}
