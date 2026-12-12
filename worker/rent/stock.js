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
// 现在的设备台账：这批机器才代表「我们真的有哪几台」
const INVENTORY_PREFIX = "rent:inventory:";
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

/** 只按已解析好的记录算数字，供实时扫描和快照回退共用。 */
function computeStock({ inventory, fleet, orders }, now) {
	/** deviceId -> 空出时间（毫秒），0 表示没排期 */
	const slots = new Map();

	// 设备台账：每台机器都算「我们有一台」，没排期就是 0
	for (const d of inventory) {
		if (!d || typeof d !== "object") continue;
		const deviceId = typeof d.deviceId === "string" && d.deviceId ? d.deviceId : "";
		if (!deviceId) continue;
		const until = Number(d.occupiedUntil);
		slots.set(deviceId, Number.isFinite(until) ? until : 0);
	}

	// 旧台账（fleet:）：仍保留兼容，排期会覆盖上面的默认值
	for (const d of fleet) {
		if (typeof d.deviceId !== "string" || !d.deviceId) continue;
		const until = Number(d.occupiedUntil);
		slots.set(d.deviceId, Number.isFinite(until) ? until : 0);
	}

	// 真实订单覆盖台账：同设备以订单到期时间为准；订单里有设备但台账没有的，也算一台
	for (const o of orders) {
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

export async function getStock(kv, source) {
	if (!STOCK_SOURCE_SET.has(source)) throw new TypeError("Invalid stock source");
	const inventory = (await listAll(kv, INVENTORY_PREFIX, source)).map((r) => r.value);
	const fleet = (await listAll(kv, FLEET_PREFIX, source)).map((r) => r.value);
	const orders = (await listAll(kv, ORDER_PREFIX, source)).map((r) => r.value);
	return computeStock({ inventory, fleet, orders }, Date.now());
}

/**
 * KV 列表额度用尽时，从最近一份数据快照（bak:index → bak:<day>）估算库存。
 * 只用两次 get，不碰 list；返回 stale:true 让界面能标明「不是实时」。
 * 快照可能比现在旧，绝不能用它做「一定能租」的承诺。
 */
export async function getStockFromSnapshot(kv) {
	const indexRaw = await kv.get("bak:index");
	if (!indexRaw) return null;
	let index;
	try { index = JSON.parse(indexRaw); } catch { return null; }
	const latest = Array.isArray(index) ? index.find((x) => x && typeof x.day === "string") : null;
	if (!latest) return null;
	const raw = await kv.get("bak:" + latest.day);
	if (!raw) return null;
	let snap;
	try { snap = JSON.parse(raw); } catch { return null; }
	if (!snap || !Array.isArray(snap.entries)) return null;
	const inventory = [];
	const fleet = [];
	const orders = [];
	for (const entry of snap.entries) {
		if (!entry || typeof entry.key !== "string" || typeof entry.value !== "string") continue;
		let value;
		try { value = JSON.parse(entry.value); } catch { continue; }
		if (!value || typeof value !== "object") continue;
		if (entry.key.startsWith(INVENTORY_PREFIX)) {
			// 台账的 deviceId 可能在值里，也可能只体现在键尾
			if (!value.deviceId) value.deviceId = entry.key.slice(INVENTORY_PREFIX.length);
			inventory.push(value);
		} else if (entry.key.startsWith(FLEET_PREFIX)) fleet.push(value);
		else if (entry.key.startsWith(ORDER_PREFIX)) orders.push(value);
	}
	return { ...computeStock({ inventory, fleet, orders }, Date.now()), stale: true, snapshotDay: latest.day, snapshotAt: Number(latest.createdAt) || 0 };
}
