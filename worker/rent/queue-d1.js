/**
 * 排队（D1）。
 *
 * 只做一件事：把「现在没机器、先占个位置」的预定单按先后顺序记下来，让后台和客户看得到排第几。
 *
 * 为什么不在空闲时自动分配给队首：预定单还没付清，自动派机等于把库存押在未付款的订单上，
 * 而客户可能反悔、也可能只是问问。所以这里只维护顺序，真正的分配仍然由「确认到账」触发。
 *
 * 位置用 position = max(position) + 1，出队时按 order_id 删除；同一订单重复入队是幂等的。
 */

const QUEUE_TABLE_OK = "queue";

export async function enqueueOrder(env, { orderId, at = Date.now(), note = "" }) {
	if (!hasDb(env)) return null;
	if (typeof orderId !== "string" || !/^[a-f0-9]{16}$/.test(orderId)) return { ok: false, reason: "bad_order" };
	const db = env.RENT_DB;
	// 已有位置就不再动：重复请求不能把客户的排位往后推
	const existing = await db.prepare("SELECT position FROM queue WHERE order_id = ?1").bind(orderId).first();
	if (existing) return { ok: true, position: Number(existing.position), duplicate: true };
	const next = await db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM queue").first();
	const position = Number(next && next.p) || 1;
	await db.prepare("INSERT INTO queue (order_id, position, created_at, note) VALUES (?1, ?2, ?3, ?4)")
		.bind(orderId, position, Number(at) || Date.now(), String(note || "").slice(0, 200))
		.run();
	return { ok: true, position, duplicate: false };
}

export async function leaveQueue(env, orderId) {
	if (!hasDb(env)) return null;
	if (typeof orderId !== "string") return null;
	await env.RENT_DB.prepare("DELETE FROM queue WHERE order_id = ?1").bind(orderId).run();
	return { ok: true };
}

/** 读整条队列：返回 [{orderId, position, createdAt, note}]，按 position 升序。 */
export async function readQueue(env) {
	if (!hasDb(env)) return null;
	const rows = await env.RENT_DB.prepare(
		"SELECT order_id, position, created_at, note FROM queue ORDER BY position ASC, created_at ASC LIMIT 200",
	).all();
	return (rows?.results || []).map((row) => ({
		orderId: String(row.order_id || ""),
		position: Number(row.position) || 0,
		createdAt: Number(row.created_at) || 0,
		note: typeof row.note === "string" ? row.note : "",
	}));
}

function hasDb(env) {
	return !!(env && env.RENT_DB && typeof env.RENT_DB.prepare === "function");
}

/** 队列里躺太久没人管的单：预定单一直不付款会永久占着位置，把别人的「排第几」算歪。 */
export const QUEUE_STALE_MS = 7 * 24 * 3600 * 1000;

/**
 * 清掉队列里已经不该存在的行：
 *   · 订单在 KV 里已经没了（被清理/迁移过）；
 *   · 订单状态不是 pending / reserved（已到账、已退款、已取消）；
 *   · 还是 pending/reserved，但入队已经超过 maxAgeMs（默认 7 天）。
 *
 * KV 读失败时**跳过**这一行（fail closed）：宁可多留一轮，也不能把有效订单的排位删掉。
 * @returns {{ok:boolean, checked:number, pruned:number, removed:string[]}}
 */
export async function pruneQueue(env, { kv = env.KV || env.STATS, now = Date.now(), maxAgeMs = QUEUE_STALE_MS } = {}) {
	// 未绑定 KV 时无法核对订单状态，绝不能把「无法读取」当成「订单不存在」清空队列。
	if (!hasDb(env) || !kv || typeof kv.get !== "function") return { ok: false, checked: 0, pruned: 0, removed: [] };
	const queue = await readQueue(env);
	if (!queue) return { ok: false, checked: 0, pruned: 0, removed: [] };
	let pruned = 0;
	const removed = [];
	for (const entry of queue) {
		let order = null;
		try {
			const raw = kv ? await kv.get("ord:" + entry.orderId) : null;
			order = raw ? JSON.parse(raw) : null;
		} catch {
			continue; // KV 读失败：这一轮不动它
		}
		const status = order && typeof order === "object" ? String(order.status || "") : "";
		const alive = !!order && (status === "pending" || status === "reserved");
		const tooOld = alive && Number.isFinite(entry.createdAt) && entry.createdAt > 0 && now - entry.createdAt > maxAgeMs;
		if (alive && !tooOld) continue;
		await leaveQueue(env, entry.orderId).catch(() => null);
		pruned++;
		if (removed.length < 20) removed.push(entry.orderId);
	}
	return { ok: true, checked: queue.length, pruned, removed };
}