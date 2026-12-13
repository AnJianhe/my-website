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
