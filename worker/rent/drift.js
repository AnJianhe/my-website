/**
 * KV ↔ D1 漂移检查（只读，绝不写任何一边）。
 *
 * 为什么需要：两个存储没有共同事务，任何一次写失败都会留下「KV 说设备给了 A、D1 说空闲」这类偏差。
 * 单次修复不够，得有个能定期跑、把偏差摆到台面上的东西——但只报告，不自动"纠正"，
 * 因为哪一边为准要看具体场景（KV 是台账主路径，D1 是库存事务），自动合并可能把有效订单的机器放跑。
 *
 * 检查项：
 *   1. 设备占用不一致：KV dev:<id>.orderId 与 D1 devices.order_id 不同；
 *   2. KV 有设备记录但 D1 没有这台机器（未同步台账）；
 *   3. D1 有这台机器但 KV 没有 dev 记录（没下发 token，交付会失败）；
 *   4. D1 设备被占用、但对应订单在 D1 里不存在（孤儿占用）；
 *   5. D1 已付款订单没有设备（可能是自动分配失败、需人工）。
 *
 * 返回只含设备号/订单号，不含客户信息；日志里也只打计数。
 */
import { listKv } from "../kv-list.js";

const MAX_LISTED = 10;

export async function auditDrift(env, { kvLimit = 200 } = {}) {
	const kv = env?.STATS || env?.KV;
	if (!kv || !env?.RENT_DB) return { ok: false, reason: "no_d1_or_kv" };
	const db = env.RENT_DB;

	// KV 设备台账：dev:<id> 记录里的 orderId 就是"KV 认为谁在用这台机器"
	const kvDevices = new Map();
	let cursor;
	let pages = 0;
	do {
		const page = await listKv(kv, "job.rent.drift.devices", { prefix: "dev:", cursor, limit: kvLimit });
		for (const key of page.keys || []) {
			const id = key.name.slice(4);
			if (!id || id === "index") continue;
			let rec = null;
			try {
				const raw = await kv.get(key.name);
				rec = raw ? JSON.parse(raw) : null;
			} catch {
				rec = null;
			}
			if (rec && typeof rec === "object") kvDevices.set(id, typeof rec.orderId === "string" ? rec.orderId : "");
		}
		cursor = page.list_complete === false ? page.cursor : undefined;
		pages++;
	} while (cursor && pages < 10);

	const deviceRows = (await db.prepare("SELECT id, order_id, token_hash FROM devices").all())?.results || [];
	const d1Devices = new Map(deviceRows.map((row) => [String(row.id), typeof row.order_id === "string" ? row.order_id : ""]));
	// 迁移后 token 以 D1 devices.token_hash 为准：D1 已有 token 时，KV dev: 镜像缺失不算「缺 token」。
	const d1HasToken = new Map(deviceRows.map((row) => [String(row.id), typeof row.token_hash === "string" && !!row.token_hash]));

	const occupancy = [];
	const missingInD1 = [];
	const missingInKv = [];
	const orphanOccupancy = [];
	const paidWithoutDevice = [];

	for (const [id, kvOrderId] of kvDevices) {
		if (!d1Devices.has(id)) { missingInD1.push(id); continue; }
		const d1OrderId = d1Devices.get(id);
		if (d1OrderId !== kvOrderId) occupancy.push({ deviceId: id, kvOrderId, d1OrderId });
	}
	for (const id of d1Devices.keys()) {
		if (!kvDevices.has(id) && !d1HasToken.get(id)) missingInKv.push(id);
	}
	for (const [id, orderId] of d1Devices) {
		if (!orderId) continue;
		const row = await db.prepare("SELECT id FROM orders WHERE id = ?1").bind(orderId).first();
		if (!row) orphanOccupancy.push({ deviceId: id, orderId });
	}
	const paidRows = (await db
		.prepare("SELECT id FROM orders WHERE status = 'paid' AND device_id = '' AND released_at = 0 LIMIT 50")
		.all())?.results || [];
	for (const row of paidRows) paidWithoutDevice.push(String(row.id));

	// ---- 下面这几类以前完全查不到，正是审计揪出的「设备永久占死」会落的位置 ----
	// ① orders.device_id 与 devices.order_id 互不一致：释放逻辑只认 orders.device_id，
	//    对不上就意味着有一台机器再也不会被任何释放路径选中。
	const orderDeviceRows = (await db.prepare("SELECT id, device_id FROM orders WHERE device_id <> '' LIMIT 500").all())?.results || [];
	const orderDeviceMismatch = [];
	for (const row of orderDeviceRows) {
		const orderId = String(row.id || "");
		const deviceId = String(row.device_id || "");
		const owner = d1Devices.get(deviceId);
		if (owner !== orderId) orderDeviceMismatch.push({ orderId, deviceId, deviceOwner: owner === undefined ? "missing" : owner });
	}

	// ② 有未释放分配记录、但 devices.order_id 是空的：这台机器看着空闲却抢不到（认领会撞唯一约束）。
	const stuckRows = (await db
		.prepare("SELECT DISTINCT a.device_id AS device_id FROM device_assignments a LEFT JOIN devices d ON d.id = a.device_id WHERE a.released_at IS NULL AND (d.order_id = '' OR d.order_id IS NULL) LIMIT 50")
		.all())?.results || [];
	const assignmentWithoutOwner = stuckRows.map((row) => String(row.device_id || "")).filter(Boolean);

	// ③ 已付款但 expires_at 为 0：到期释放的候选要求 expires_at > 0，这类单永远不会过期。
	const noExpiryRows = (await db
		.prepare("SELECT id FROM orders WHERE status = 'paid' AND device_id <> '' AND (expires_at IS NULL OR expires_at = 0) LIMIT 50")
		.all())?.results || [];
	const paidWithoutExpiry = noExpiryRows.map((row) => String(row.id || "")).filter(Boolean);

	const total = occupancy.length + missingInD1.length + missingInKv.length + orphanOccupancy.length + paidWithoutDevice.length
		+ orderDeviceMismatch.length + assignmentWithoutOwner.length + paidWithoutExpiry.length;
	return {
		ok: true,
		checked: { kvDevices: kvDevices.size, d1Devices: d1Devices.size },
		total,
		occupancy: occupancy.slice(0, MAX_LISTED),
		missingInD1: missingInD1.slice(0, MAX_LISTED),
		missingInKv: missingInKv.slice(0, MAX_LISTED),
		orphanOccupancy: orphanOccupancy.slice(0, MAX_LISTED),
		paidWithoutDevice: paidWithoutDevice.slice(0, MAX_LISTED),
		orderDeviceMismatch: orderDeviceMismatch.slice(0, MAX_LISTED),
		assignmentWithoutOwner: assignmentWithoutOwner.slice(0, MAX_LISTED),
		paidWithoutExpiry: paidWithoutExpiry.slice(0, MAX_LISTED),
	};
}
