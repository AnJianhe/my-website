import { listKv } from "../kv-list.js";
/**
 * 库存看板。
 *
 * 数据来源：
 *   fleet:<设备号>  —— 机器台账 + 预计空出时间（occupiedUntil）
 *   ord:<订单号>    —— 真实订单：已付款且未到期 = 占用中，会覆盖同设备的台账时间
 *
 * 所以现在是假数据撑着，等真有订单进来，同一台机器的档期会自动被订单的真实到期时间盖掉。
 * 空出时间一过，这台机器自动算回「可租」，不需要人工改。
 */

const FLEET_PREFIX = "fleet:";
const ORDER_PREFIX = "ord:";
const MAX_PAGES = 6;

export const STOCK_SOURCES = Object.freeze({
	ORDER_QUERY: "http.rent.order.stock",
	ORDER_CREATE: "http.rent.order.create.stock",
	STOCK: "http.rent.stock",
});
const STOCK_SOURCE_SET = new Set(Object.values(STOCK_SOURCES));

async function listAll(kv, prefix, source) {
	const out = [];
	let cursor;
	for (let i = 0; i < MAX_PAGES; i++) {
		const page = await listKv(kv, source, { prefix, cursor, limit: 100 });
		for (const k of page.keys) {
			const raw = await kv.get(k.name);
			if (!raw) continue;
			try {
				const v = JSON.parse(raw);
				if (v && typeof v === "object") out.push({ key: k.name, value: v });
			} catch {
				/* 跳过损坏记录 */
			}
		}
		if (page.list_complete) break;
		if (!page.cursor || page.cursor === cursor) break;
		cursor = page.cursor;
	}
	return out;
}

export async function getStock(kv, source) {
	if (!STOCK_SOURCE_SET.has(source)) throw new TypeError("Invalid stock source");
	const now = Date.now();
	/** deviceId -> 空出时间（毫秒），0 表示没排期 */
	const slots = new Map();

	for (const r of await listAll(kv, FLEET_PREFIX, source)) {
		const d = r.value;
		if (typeof d.deviceId !== "string" || !d.deviceId) continue;
		const until = Number(d.occupiedUntil);
		slots.set(d.deviceId, Number.isFinite(until) ? until : 0);
	}

	// 真实订单覆盖台账：同设备以订单到期时间为准；订单里有设备但台账没有的，也算一台
	for (const r of await listAll(kv, ORDER_PREFIX, source)) {
		const o = r.value;
		if (!o || o.status !== "paid") continue;
		if (!Number.isFinite(o.expiresAt) || o.expiresAt <= now) continue;
		const deviceId = typeof o.deviceId === "string" && o.deviceId ? o.deviceId : "order:" + o.id;
		slots.set(deviceId, o.expiresAt);
	}

	const total = slots.size;
	let inUse = 0;
	let nextFreeAt = 0;
	for (const until of slots.values()) {
		if (until > now) {
			inUse++;
			if (nextFreeAt === 0 || until < nextFreeAt) nextFreeAt = until;
		}
	}

	return {
		ok: true,
		total,
		inUse,
		available: Math.max(0, total - inUse),
		nextFreeAt,
		serverTime: now,
	};
}
