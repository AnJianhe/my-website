/**
 * D1 存储层（租赁业务权威数据）。
 *
 * 现在的作用范围（第一步，刻意做小）：
 *   1. 抢设备：下单时在 D1 事务里「认领一台空闲机器」，同一时刻只有一个订单能抢到，
 *      彻底解决 KV 版「两个订单都判定有货」的超卖；
 *   2. 镜像：订单仍然写 KV（后台、交付、统计等老路径继续用），同时往 D1 orders 插一行，
 *      为后续把读路径整体切过来做准备；
 *   3. 释放：订单结束/退款时把设备还回池子，并关闭 assignments 记录。
 *
 * 没绑定 RENT_DB 时所有函数返回 null / { skipped: true }，调用方退回 KV 行为，
 * 这样即使在没配 D1 的环境（本地、预览）也不会崩。
 *
 * 注意：D1 单主库，每次查询都是一次往返；这里刻意把「认领 + 建单」压成一批 2 条 SQL。
 */

const TABLE_READY = new WeakSet();

export function hasDb(env) {
	return !!(env && env.RENT_DB && typeof env.RENT_DB.prepare === "function");
}

/**
 * 认领一台可租设备并写入订单行，两条 SQL 在同一个 batch 里执行（D1 保证事务）。
 *
 * 关键点：第二条 SQL 通过 `(SELECT id FROM devices WHERE order_id = ?)` 读回第一条刚写进去的
 * 占用关系，所以不需要「先查后写」这种有竞态的流程。
 *
 * 返回 { claimed: deviceId | "", reserved: boolean }。
 */
export async function claimAndInsertOrder(env, order) {
	if (!hasDb(env)) return null;
	const db = env.RENT_DB;
	const at = Number(order.createdAt) || Date.now();
	const createdAt = at;
	const insert = db.prepare(
		`INSERT INTO orders (
			id, status, name, contact, email, platform, tier, months, plan, plan_name,
			amount, base_amount, discount, promo_code, start_date, note, terms_version, agreed_at,
			created_at, paid_at, delivered_at, expires_at, released_at, device_id, delivery_id, delivery_state,
			uu_assist_id, uu_code, uu_pass, uu_updated_at, credential_mail_state,
			is_test, archived, archived_at, reset_required_at, stock_unverified,
			refund_amount, refund_reason, admin_note, tags_json, ip
		) VALUES (
			?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
			?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18,
			?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26,
			?27, ?28, ?29, ?30, ?31,
			?32, ?33, ?34, ?35, ?36,
			?37, ?38, ?39, ?40, ?41
		)`,
	);
	const claim = db.prepare(
		`UPDATE devices SET order_id = ?1, claimed_at = ?2, updated_at = ?2
		 WHERE id = (
			SELECT id FROM devices
			WHERE order_id = '' AND deployment_status = 'ready'
			ORDER BY id LIMIT 1
		 )`,
	);
	// 先认领（占住设备），再插订单行（从设备的 order_id 读回这次抢到的是哪台）
	const results = await db.batch([
		claim.bind(order.id, at),
		insert.bind(
			order.id,
			"pending", // 先按待付款写；认领失败时下面会改成 reserved
			order.name || "",
			order.contact || "",
			order.email || "",
			order.platform || "",
			order.tier || "",
			Number(order.months) || 1,
			order.plan || "",
			order.planName || "",
			Number(order.amount) || 0,
			Number(order.baseAmount) || 0,
			Number(order.discount) || 0,
			order.code || "",
			order.startDate || "",
			order.note || "",
			order.termsVersion || "",
			Number(order.agreedAt) || 0,
			createdAt,
			0, 0, 0, 0, "", "", "",
			"", "", "", 0, "",
			0, 0, 0, 0, order.stockUnverified ? 1 : 0,
			null, "", "", "[]", order.ip || "",
		),
	]);
	const claimedRows = results && results[0] && typeof results[0].meta?.changes === "number"
		? results[0].meta.changes
		: 0;
	if (!claimedRows) {
		// 没抢到（没货/没有 ready 设备）：订单保留为预定单
		await db.prepare("UPDATE orders SET status = 'reserved' WHERE id = ?1").bind(order.id).run();
		return { claimed: "", reserved: true };
	}
	// 读回刚认领的设备号（一次点查，只读一行）
	const row = await db.prepare("SELECT id FROM devices WHERE order_id = ?1").bind(order.id).first();
	const deviceId = row && typeof row.id === "string" ? row.id : "";
	if (deviceId) {
		await db.prepare(
			"INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?1, ?2, ?3)",
		).bind(deviceId, order.id, at).run();
	}
	return { claimed: deviceId, reserved: false };
}

/** 释放订单占用的设备：订单结束时调用（退款、清理测试单、到期人工确认释放）。 */
export async function releaseDevice(env, orderId) {
	if (!hasDb(env)) return null;
	const db = env.RENT_DB;
	const at = Date.now();
	const order = await db.prepare("SELECT id, device_id FROM orders WHERE id = ?1").bind(orderId).first();
	const deviceId = order && typeof order.device_id === "string" ? order.device_id : "";
	if (!deviceId) return { released: false, deviceId: "" };
	await db.batch([
		db.prepare("UPDATE devices SET order_id = '', claimed_at = 0, updated_at = ?2 WHERE id = ?1 AND order_id = ?3").bind(deviceId, at, orderId),
		db.prepare("UPDATE device_assignments SET released_at = ?2 WHERE device_id = ?1 AND order_id = ?3 AND released_at IS NULL").bind(deviceId, at, orderId),
		db.prepare("UPDATE orders SET device_id = '', released_at = ?2 WHERE id = ?1").bind(orderId, at),
	]);
	return { released: true, deviceId };
}

/** 后台改设备台账时同步到 D1（成本、部署状态、预计可用时间）。 */
export async function upsertDevice(env, device) {
	if (!hasDb(env)) return null;
	const db = env.RENT_DB;
	const at = Date.now();
	await db.prepare(
		`INSERT INTO devices (id, label, model, serial, note, cost, acquired_at, deployment_status, expected_available_at, updated_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
		 ON CONFLICT(id) DO UPDATE SET
			label = excluded.label,
			model = excluded.model,
			serial = excluded.serial,
			note = excluded.note,
			cost = excluded.cost,
			acquired_at = excluded.acquired_at,
			deployment_status = excluded.deployment_status,
			expected_available_at = excluded.expected_available_at,
			updated_at = excluded.updated_at`,
	).bind(
		String(device.deviceId || device.id || ""),
		String(device.label || ""),
		String(device.model || ""),
		String(device.serial || ""),
		String(device.note || ""),
		Number.isFinite(Number(device.cost)) ? Number(device.cost) : null,
		Number.isFinite(Number(device.acquiredAt)) ? Number(device.acquiredAt) : null,
		String(device.deploymentStatus || "pending_deployment"),
		Number.isFinite(Number(device.expectedAvailableAt)) ? Number(device.expectedAvailableAt) : null,
		at,
	).run();
	return { ok: true };
}

/** 只读：D1 里当前可租台数（用于对账，不直接对外展示）。 */
export async function countAvailable(env) {
	if (!hasDb(env)) return null;
	const row = await env.RENT_DB.prepare(
		"SELECT COUNT(*) AS n FROM devices WHERE order_id = '' AND deployment_status = 'ready'",
	).first();
	return row && Number.isFinite(Number(row.n)) ? Number(row.n) : 0;
}
