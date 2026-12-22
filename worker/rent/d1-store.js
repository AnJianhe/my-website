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
 * 找出「挂着 UU 换新凭据待办」的 ready 空闲设备。
 *
 * 待办存在 KV 的 dev:<设备> 里，而设备占用在 D1；下单/自动分配前先查一遍，
 * 把这些设备排除掉，避免认领到一台还没换完验证码的机器（否则付款后既不能交付，
 * 心跳/rotate 确认又会因设备已归属而被拒，设备会被占死）。
 * KV 读失败按「不可分配」处理，宁可这轮少一台机器也不把待办设备分出去。
 */
export async function pendingRotateDeviceIds(env, kv) {
	if (!hasDb(env) || !kv || typeof kv.get !== "function") return [];
	try {
		const rows = await env.RENT_DB.prepare("SELECT id FROM devices WHERE order_id = '' AND deployment_status = 'ready' ORDER BY id").all();
		const ids = (rows && Array.isArray(rows.results) ? rows.results : []).map((r) => r && r.id).filter((id) => typeof id === "string" && id);
		const pending = [];
		await Promise.all(ids.map(async (id) => {
			try {
				const raw = await kv.get("dev:" + id);
				const rec = raw ? JSON.parse(raw) : null;
				if (rec && rec.uuRotatePending) pending.push(id);
			} catch {
				pending.push(id);
			}
		}));
		return pending;
	} catch {
		return [];
	}
}

/**
 * 认领一台可租设备并写入订单行，两条 SQL 在同一个 batch 里执行（D1 保证事务）。
 *
 * 关键点：第二条 SQL 通过 `(SELECT id FROM devices WHERE order_id = ?)` 读回第一条刚写进去的
 * 占用关系，所以不需要「先查后写」这种有竞态的流程。
 *
 * 返回 { claimed: deviceId | "", reserved: boolean }。
 */
export async function claimAndInsertOrder(env, order, { exclude = [] } = {}) {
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
	const excludeIds = (Array.isArray(exclude) ? exclude : []).filter((id) => typeof id === "string" && id);
	const excludeSql = excludeIds.length ? ` AND id NOT IN (${excludeIds.map((_, i) => `?${i + 3}`).join(", ")})` : "";
	const claim = db.prepare(
		`UPDATE devices SET order_id = ?1, claimed_at = ?2, updated_at = ?2
		 WHERE id = (
			SELECT id FROM devices
			WHERE order_id = '' AND deployment_status = 'ready'${excludeSql}
			ORDER BY id LIMIT 1
		 )
		 AND order_id = ''`,
	);
	// 一个批次里做完五件事：占设备 → 插订单 → 回填设备号 → 定状态 → 写分配历史。
	// D1 的 batch 是单事务，所以不会出现「占了设备却没订单」「订单没历史」「状态和占用不一致」这类半完成状态。
	const linkDevice = db.prepare(
		"UPDATE orders SET device_id = COALESCE((SELECT id FROM devices WHERE order_id = ?1), '') WHERE id = ?1",
	);
	const settleStatus = db.prepare(
		"UPDATE orders SET status = CASE WHEN device_id = '' THEN 'reserved' ELSE 'pending' END WHERE id = ?1",
	);
	const recordAssignment = db.prepare(
		"INSERT INTO device_assignments (device_id, order_id, assigned_at) SELECT id, ?1, ?2 FROM devices WHERE order_id = ?1",
	);
	const results = await db.batch([
		claim.bind(order.id, at, ...excludeIds),
		insert.bind(
			order.id,
			"pending", // 事务里稍后由 settleStatus 改写成 pending / reserved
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
		linkDevice.bind(order.id),
		settleStatus.bind(order.id),
		recordAssignment.bind(order.id, at),
	]);
	const claimedRows = results && results[0] && typeof results[0].meta?.changes === "number"
		? results[0].meta.changes
		: 0;
	// 以订单行上真正落库的设备号为准：拿到设备号才算抢到，避免只看 changes 造成误判。
	const saved = await db.prepare("SELECT device_id, status FROM orders WHERE id = ?1").bind(order.id).first();
	const deviceId = saved && typeof saved.device_id === "string" ? saved.device_id : "";
	if (!claimedRows && deviceId) {
		// 同批次里占设备与回填是原子的，正常不会出现；出现即说明被并发改过，交给上层标记待核对。
		return { claimed: deviceId, reserved: false, inconsistent: true };
	}
	return { claimed: deviceId, reserved: deviceId === "" };
}

/**
 * 确认到账后自动分配设备：在 D1 事务里原子地「占设备 + 写分配历史 + 更新订单」。
 *
 * 为什么不沿用 KV：KV 没有事务也没有 CAS，读空闲 → 写入占用之间可能被另一单插进来，
 * 结果两台订单拿到同一台机器。D1 的 batch 是单事务，这里把三件事压在一起。
 *
 * 注意这是「分配」，不是「交付」：交付仍由管理员/设备心跳完成，客户拿到的验证码还是走原流程。
 * 传 deviceId 表示管理员指定了机器；不传就按设备号取第一台 ready 且空闲的。
 *
 * 返回 { ok: true, deviceId } 或 { ok: false, reason }。
 */
export async function assignDeviceToOrder(env, { orderId, deviceId = "", deliveredAt, expiresAt, exclude = [] }) {
	if (!hasDb(env)) return { ok: false, reason: "no_d1" };
	const db = env.RENT_DB;
	const at = Number(deliveredAt) || Date.now();
	const expiry = Number(expiresAt) || 0;
	if (expiry <= at) return { ok: false, reason: "bad_expiry" };
	// 幂等：这单在 D1 里已经绑着设备、且分配记录还没释放，就当成功返回。
	// 否则「响应丢失后重试」会去抢第二台机器，然后撞唯一索引整批回滚、调用方拿不到成功。
	const existing = await db.prepare("SELECT device_id FROM orders WHERE id = ?1").bind(orderId).first();
	const existingDevice = existing && typeof existing.device_id === "string" ? existing.device_id : "";
	if (existingDevice) {
		const active = await db
			.prepare("SELECT 1 AS ok FROM device_assignments WHERE device_id = ?1 AND order_id = ?2 AND released_at IS NULL LIMIT 1")
			.bind(existingDevice, orderId)
			.first();
		const ownerOk = await db.prepare("SELECT 1 AS ok FROM devices WHERE id = ?1 AND order_id = ?2 LIMIT 1").bind(existingDevice, orderId).first();
		if (active && ownerOk) return { ok: true, deviceId: existingDevice, alreadyAssigned: true };
	}
	// 0) 先保证 D1 里有这单的行：D1 上线前建的历史订单没有行，
	//    若直接认领，后面的回填会更新 0 行，留下「设备被占住、订单却没设备号」的泄漏。
	const ensureOrder = db.prepare(
		"INSERT INTO orders (id, status, created_at) VALUES (?1, 'paid', ?2) ON CONFLICT(id) DO NOTHING",
	);
	const excludeIds = (Array.isArray(exclude) ? exclude : []).filter((id) => typeof id === "string" && id);
	const excludeSql = excludeIds.length ? ` AND id NOT IN (${excludeIds.map((_, i) => `?${i + 4}`).join(", ")})` : "";
	const claim = db.prepare(
		`UPDATE devices SET order_id = ?1, claimed_at = ?2, updated_at = ?2
		 WHERE id = COALESCE(NULLIF(?3, ''), (SELECT id FROM devices WHERE order_id = '' AND deployment_status = 'ready'${excludeSql} ORDER BY id LIMIT 1))
		   AND order_id = ''
		   AND deployment_status = 'ready'`,
	);
	const recordAssignment = db.prepare(
		"INSERT INTO device_assignments (device_id, order_id, assigned_at) SELECT id, ?1, ?2 FROM devices WHERE order_id = ?1",
	);
	const linkOrder = db.prepare(
		`UPDATE orders SET device_id = COALESCE((SELECT id FROM devices WHERE order_id = ?1), ''),
			delivered_at = ?2, expires_at = ?3, status = 'paid'
		 WHERE id = ?1`,
	);
	const results = await db.batch([
		ensureOrder.bind(orderId, at),
		claim.bind(orderId, at, String(deviceId || ""), ...excludeIds),
		recordAssignment.bind(orderId, at),
		linkOrder.bind(orderId, at, expiry),
	]);
	// 认领是第 2 条语句（下标 1），别把前面那条 INSERT 的 changes 当成认领结果
	const claimedRows = results && results[1] && typeof results[1].meta?.changes === "number" ? results[1].meta.changes : 0;
	const saved = await db.prepare("SELECT device_id FROM orders WHERE id = ?1").bind(orderId).first();
	const assigned = saved && typeof saved.device_id === "string" ? saved.device_id : "";
	if (!claimedRows || !assigned) {
		// 兜底：万一占了设备却没回填成功，立刻还回去，绝不留占用
		if (claimedRows && !assigned) {
			await db.batch([
				db.prepare("UPDATE device_assignments SET released_at = ?2 WHERE order_id = ?1 AND released_at IS NULL").bind(orderId, Date.now()),
				db.prepare("UPDATE devices SET order_id = '', claimed_at = 0, updated_at = ?2 WHERE order_id = ?1").bind(orderId, Date.now()),
			]).catch(() => null);
		}
		return { ok: false, reason: deviceId ? "device_unavailable" : "no_ready_device" };
	}
	return { ok: true, deviceId: assigned, claimedRows };
}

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

/**
 * 确认到账后把 D1 订单行标成 paid。
 *
 * 为什么必须做：下单时没抢到设备的订单行是 status='reserved'（或旧数据里根本没有行），
 * 确认到账后 D1 一直停在旧状态；而 preflight / drift 的对账查询都按 status='paid' 找
 * 「已到账却没机器」的单——不回写就等于把最要紧的一类问题藏起来，页面关掉就没人记得。
 *
 * 两点细节：
 *   · 先 INSERT ... ON CONFLICT DO NOTHING 兜住 D1 上线前的历史订单（没有行就查不出来）；
 *   · 未付 → 已付时把 released_at 归零：D1 用 released_at=0 表示「这单还在租期内」，
 *     滞留释放留下的历史时间不归零，对账查询照样会漏掉它（历史时间在 KV 的 holdReleasedAt 里）。
 *     SQLite 的 SET 右侧读的是更新前的值，所以已 paid 的单不会被动到 released_at。
 * 失败不阻塞「已记录到账」这个结论，返回的 changed=0 交给每日对账。
 */
export async function markOrderPaid(env, orderId, { createdAt = 0 } = {}) {
	if (!hasDb(env)) return null;
	if (typeof orderId !== "string" || !orderId) return { ok: false, reason: "bad_input" };
	const db = env.RENT_DB;
	const at = Date.now();
	const created = Number.isFinite(Number(createdAt)) && Number(createdAt) > 0 ? Number(createdAt) : at;
	try {
		const results = await db.batch([
			db.prepare("INSERT INTO orders (id, status, created_at, paid_at) VALUES (?1, 'paid', ?2, ?3) ON CONFLICT(id) DO NOTHING").bind(orderId, created, at),
			db.prepare(
				`UPDATE orders SET status = 'paid',
					paid_at = CASE WHEN paid_at = 0 THEN ?2 ELSE paid_at END,
					released_at = CASE WHEN status = 'paid' THEN released_at ELSE 0 END
				 WHERE id = ?1`,
			).bind(orderId, at),
		]);
		const changed = Number(results?.[1]?.meta?.changes) || 0;
		return { ok: changed === 1, changed };
	} catch {
		return { ok: false, reason: "d1_write_failed" };
	}
}

/**
 * 退款后把 D1 订单行标成 refunded，并解开设备占用。
 *
 * 为什么必须做：KV 退款只改 KV，D1 里这单会永远停在 status='paid'、device_id 指着已退掉的机器，
 * 对账看不出它已退款，那台设备也会被当成「已占用」再也分不出去。
 * 正常路径上 releaseDevice 已经先跑过；这里再兜一次 device_id/released_at，防止两边状态打架。
 */
export async function markOrderRefunded(env, orderId) {
	if (!hasDb(env)) return null;
	if (typeof orderId !== "string" || !orderId) return { ok: false, reason: "bad_input" };
	const at = Date.now();
	try {
		const info = await env.RENT_DB.prepare(
			"UPDATE orders SET status = 'refunded', device_id = '', released_at = ?2 WHERE id = ?1",
		).bind(orderId, at).run();
		const changed = Number(info?.meta?.changes) || 0;
		return { ok: changed === 1, changed };
	} catch {
		return { ok: false, reason: "d1_write_failed" };
	}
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

const LEDGER_ORDER_STATUSES = new Set(["pending", "reserved", "paid", "refunded", "cancelled"]);

/** 与 admin.js 的 isTerminalOrder 同口径：订单是否已终结（退款/取消/退租/到期释放）。 */
function isTerminalLedgerOrder(order) {
	if (!order || typeof order !== "object") return false;
	if (order.status === "refunded" || order.status === "cancelled") return true;
	if (order.refundedAt || order.finishedAt || order.credentialsRevokedAt) return true;
	return !!(order.releasedAt && !(order.holdReleasedAt && order.releasedAt === order.holdReleasedAt && !order.holdReleaseClearedAt));
}

/**
 * 订单是否已经不再占用设备：true/false；订单未知（读不到/无 KV）返回 null。
 * 与「订单终结」不同：滞留释放（holdReleasedAt）后订单还活着（可再付款），但设备已经收回，
 * 重建台账时也不能把旧占用再补回去。
 */
function ledgerOrderReleasesDevice(order) {
	if (!order || typeof order !== "object") return null;
	if (order.status === "refunded" || order.status === "cancelled") return true;
	if (order.refundedAt || order.finishedAt || order.credentialsRevokedAt || order.releasedAt) return true;
	return false;
}

/**
 * 读 KV 订单，仅用于判断占用是否还有效。
 * 返回 undefined = 读失败/没有绑定 KV（未知，沿用补录）；null = 订单确实不存在。
 */
async function readLedgerOrder(kv, orderId) {
	if (!kv || typeof kv.get !== "function" || typeof orderId !== "string" || !orderId) return undefined;
	try {
		const raw = await kv.get("ord:" + orderId);
		if (!raw) return null;
		const order = JSON.parse(raw);
		return order && typeof order === "object" && order.id === orderId ? order : null;
	} catch {
		return undefined;
	}
}

/** 补 D1 orders 行时用：只从 KV 订单取恢复需要的最小字段，不覆盖已有行的业务状态。 */
function ledgerOrderFields(order, fallbackCreatedAt) {
	const status = order && LEDGER_ORDER_STATUSES.has(order.status) ? order.status : "pending";
	const created = Number(order?.createdAt);
	return {
		status,
		createdAt: Number.isFinite(created) && created > 0 ? created : fallbackCreatedAt,
		paidAt: Number(order?.paidAt) || 0,
		deliveredAt: Number(order?.deliveredAt) || 0,
		expiresAt: Number(order?.expiresAt) || 0,
	};
}

/**
 * 把 KV 里的设备台账镜像进 D1（只写 D1，不改 KV）。
 *
 * 为什么需要：D1 的 devices 表空着时，下单认领永远抢不到设备，所有订单都会变成预定单。
 * 这个函数按 KV（当前的事实来源）逐台写入：部署状态、预计可用时间、成本、以及当前的占用关系。
 *
 * 恢复/重建路径的一致性约束（踩过的坑）：
 *   · 占用只补空、不清空：D1 已有占用时保留，避免 KV 滞后把有效订单的机器放跑；
 *   · 补进来的占用必须同时补齐 orders.device_id（缺行则补行）和 active 的 device_assignments，
 *     否则 devices.order_id 有了、释放/到期却按 orders.device_id 找不到这台设备，机器永久占死；
 *   · KV 里订单已终结或缺失时，不把它的陈旧占用补进空设备；D1 已占用且 KV 明确显示该单
 *     已终结时，可安全释放这段陈旧占用（订单引用与分配历史一并清掉）；
 *   · 没有 tokenHash 的 mapping 不能把 D1 已有 token_hash 覆盖成空串。
 *
 * 返回的 conflicts 只包含设备号和我们自己的订单号，不含客户信息。
 */
export async function syncDeviceLedger(env, entries) {
	if (!hasDb(env)) return null;
	if (!Array.isArray(entries)) throw new TypeError("entries required");
	const db = env.RENT_DB;
	const kv = env.STATS || env.KV;
	const at = Date.now();
	const existingRows = (await db.prepare("SELECT id, order_id, token_hash FROM devices").all())?.results || [];
	const before = new Map(existingRows.map((row) => [row.id, {
		orderId: typeof row.order_id === "string" ? row.order_id : "",
		tokenHash: typeof row.token_hash === "string" ? row.token_hash : "",
	}]));
	// 迁移后的 token_hash 以 D1 为权威：只有 D1 还没有 token、D1 还是迁移前旧镜像
	// （device_enroll_meta.token_updated_at=0），或 KV 的 tokenUpdatedAt 严格更新时才用 KV 覆盖。
	// 旧 D1 没有 meta 表时按迁移前行为（KV 优先）处理。
	let tokenMeta = new Map();
	let metaTableAvailable = false;
	try {
		const metaRows = (await db.prepare("SELECT device_id, token_updated_at FROM device_enroll_meta").all())?.results || [];
		tokenMeta = new Map(metaRows.map((row) => [row.device_id, Number(row.token_updated_at) || 0]));
		metaTableAvailable = true;
	} catch { /* 尚未建表：沿用 KV 优先 */ }
	const tokenMetaUpdates = [];
	const activeAssignments = new Map();
	const assignmentRows = (await db.prepare("SELECT device_id, order_id FROM device_assignments WHERE released_at IS NULL").all())?.results || [];
	for (const row of assignmentRows) {
		if (typeof row.device_id === "string" && row.device_id) activeAssignments.set(row.device_id, typeof row.order_id === "string" ? row.order_id : "");
	}
	const orderRowCache = new Map();
	async function d1OrderRow(orderId) {
		if (!orderId) return null;
		if (orderRowCache.has(orderId)) return orderRowCache.get(orderId);
		const row = await db.prepare("SELECT id, device_id FROM orders WHERE id = ?1").bind(orderId).first();
		const value = row && typeof row === "object"
			? { id: String(row.id || ""), deviceId: typeof row.device_id === "string" ? row.device_id : "" }
			: null;
		orderRowCache.set(orderId, value);
		return value;
	}

	const conflicts = [];
	const orderConflicts = [];
	const releaseStatements = [];
	const deviceStatements = [];
	const linkStatements = [];
	const ownersSeen = new Map();
	let synced = 0;
	let created = 0;
	let updated = 0;
	let released = 0;
	let ordersLinked = 0;
	let assignmentsLinked = 0;

	for (const entry of entries) {
		const deviceId = String(entry?.deviceId || "");
		if (!/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) continue;
		const inventoryProvided = !!entry && entry.inventory !== null && entry.inventory !== undefined && typeof entry.inventory === "object" && !Array.isArray(entry.inventory);
		const inventory = inventoryProvided ? entry.inventory : {};
		const mappingProvided = !!entry && entry.mapping !== null && entry.mapping !== undefined && typeof entry.mapping === "object" && !Array.isArray(entry.mapping);
		const mapping = mappingProvided ? entry.mapping : {};
		const kvOrderId = mappingProvided && typeof mapping.orderId === "string" ? mapping.orderId : "";
		const claimedAt = Number.isFinite(Number(mapping.claimedAt)) ? Number(mapping.claimedAt) : 0;
		const previous = before.get(deviceId);
		const previousOwner = previous ? previous.orderId : "";
		if (previous === undefined) created++;
		else updated++;
		synced++;

		// 订单信息：调用方可用 entry.order 显式传入（null 表示已确认缺失）；否则从 KV 读。
		const explicitOrder = entry && Object.prototype.hasOwnProperty.call(entry, "order") ? entry.order : undefined;
		const resolveOrder = async (owner) => {
			if (!owner) return undefined;
			if (owner === kvOrderId && explicitOrder !== undefined) {
				if (explicitOrder === null) return null;
				if (explicitOrder && typeof explicitOrder === "object" && explicitOrder.id && explicitOrder.id !== owner) return null;
				return explicitOrder;
			}
			return readLedgerOrder(kv, owner);
		};
		const kvOrderInfo = mappingProvided && kvOrderId ? await resolveOrder(kvOrderId) : undefined;
		const kvOrderMissing = mappingProvided && !!kvOrderId && kvOrderInfo === null;
		const kvOrderReleases = ledgerOrderReleasesDevice(kvOrderInfo);
		const kvOrderDevice = kvOrderInfo && typeof kvOrderInfo === "object" && typeof kvOrderInfo.deviceId === "string" ? kvOrderInfo.deviceId : "";
		const previousOrderInfo = previousOwner && previousOwner !== kvOrderId ? await resolveOrder(previousOwner) : (previousOwner ? kvOrderInfo : undefined);
		const previousReleases = ledgerOrderReleasesDevice(previousOrderInfo);

		let effectiveOwner = previousOwner;
		let releasePrevious = false;

		if (previousOwner) {
			// D1 已有占用：默认保留（只补空、不清空）。
			const kvSaysFree = mappingProvided && kvOrderId === "";
			const kvSaysOther = mappingProvided && kvOrderId !== "" && kvOrderId !== previousOwner;
			if (kvSaysOther) {
				conflicts.push({ deviceId, d1OrderId: previousOwner, kvOrderId, keptD1: true });
			} else if (previousReleases === true && (kvSaysFree || (mappingProvided && kvOrderId === previousOwner))) {
				// 只有 KV 明确显示这单已终结/已释放设备（退款/退租/到期/滞留释放/取消）才释放陈旧占用；
				// KV 只是读不到/读失败时仍保留 D1，避免误放有效订单。
				releasePrevious = true;
				effectiveOwner = "";
				released++;
				if (kvSaysFree) conflicts.push({ deviceId, d1OrderId: previousOwner, kvOrderId: "", keptD1: false, releasedStale: true });
			} else if (kvSaysFree) {
				conflicts.push({ deviceId, d1OrderId: previousOwner, kvOrderId: "", keptD1: true });
			}
		} else if (mappingProvided && kvOrderId) {
			// D1 空闲、KV 有占用：只补有效占用，避免把陈旧 KV 占用重新写回空设备。
			if (kvOrderMissing || kvOrderReleases === true) {
				conflicts.push({ deviceId, d1OrderId: "", kvOrderId, keptD1: false, stale: kvOrderMissing ? "missing" : isTerminalLedgerOrder(kvOrderInfo) ? "terminal" : "released" });
			} else if (ownersSeen.has(kvOrderId) && ownersSeen.get(kvOrderId) !== deviceId) {
				conflicts.push({ deviceId, d1OrderId: "", kvOrderId, keptD1: false, duplicateOwnerDeviceId: ownersSeen.get(kvOrderId) });
			} else if (kvOrderDevice && kvOrderDevice !== deviceId) {
				orderConflicts.push({ deviceId, orderId: kvOrderId, orderDeviceId: kvOrderDevice, reason: "order_device_mismatch" });
				conflicts.push({ deviceId, d1OrderId: "", kvOrderId, keptD1: false, orderDeviceId: kvOrderDevice });
			} else {
				const orderRow = await d1OrderRow(kvOrderId);
				const activeOwner = activeAssignments.get(deviceId);
				if (orderRow && orderRow.deviceId && orderRow.deviceId !== deviceId) {
					orderConflicts.push({ deviceId, orderId: kvOrderId, orderDeviceId: orderRow.deviceId, reason: "order_device_mismatch" });
					conflicts.push({ deviceId, d1OrderId: "", kvOrderId, keptD1: false, orderDeviceId: orderRow.deviceId });
				} else if (activeOwner !== undefined && activeOwner !== kvOrderId) {
					orderConflicts.push({ deviceId, orderId: kvOrderId, assignmentOrderId: activeOwner, reason: "active_assignment_mismatch" });
					conflicts.push({ deviceId, d1OrderId: "", kvOrderId, keptD1: false, assignmentOrderId: activeOwner });
				} else {
					effectiveOwner = kvOrderId;
				}
			}
		}
		if (effectiveOwner) ownersSeen.set(effectiveOwner, deviceId);

		const effectiveClaimedAt = effectiveOwner ? claimedAt : 0;
		const previousTokenHash = previous ? previous.tokenHash : "";
		const previousTokenAt = Number(tokenMeta.get(deviceId)) || 0;
		const kvTokenHash = mappingProvided && typeof mapping.tokenHash === "string" ? mapping.tokenHash : "";
		const kvTokenAt = mappingProvided && Number(mapping.tokenUpdatedAt) > 0 ? Number(mapping.tokenUpdatedAt) : 0;
		let tokenHash = previousTokenHash;
		if (kvTokenHash) {
			if (!previousTokenHash || previousTokenHash === kvTokenHash) tokenHash = kvTokenHash;
			else if (previousTokenAt === 0 || kvTokenAt > previousTokenAt) tokenHash = kvTokenHash;
			// 否则保留 D1：迁移后的 token 是权威，KV 可能只是滞后的镜像（例如写入额度耗尽）。
		}
		if (metaTableAvailable && previousTokenAt > 0 && kvTokenAt > previousTokenAt && kvTokenHash && tokenHash === kvTokenHash) {
			tokenMetaUpdates.push({ deviceId, at: kvTokenAt });
		}

		if (releasePrevious) {
			releaseStatements.push(
				db.prepare("UPDATE device_assignments SET released_at = ?3 WHERE device_id = ?1 AND order_id = ?2 AND released_at IS NULL").bind(deviceId, previousOwner, at),
				db.prepare("UPDATE devices SET order_id = '', claimed_at = 0, updated_at = ?3 WHERE id = ?1 AND order_id = ?2").bind(deviceId, previousOwner, at),
				db.prepare("UPDATE orders SET device_id = '', released_at = CASE WHEN released_at = 0 THEN ?3 ELSE released_at END WHERE id = ?1 AND device_id = ?2").bind(previousOwner, deviceId, at),
			);
		}

		if (inventoryProvided) {
			deviceStatements.push(
				db.prepare(
					`INSERT INTO devices (id, token_hash, order_id, claimed_at, label, model, serial, note, cost, acquired_at,
						deployment_status, expected_available_at, updated_at)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
					 ON CONFLICT(id) DO UPDATE SET
						token_hash = excluded.token_hash,
						-- 占用关系只「补空」不「清空」：D1 已有占用时保持原样，避免台账滞后把有效订单的机器放跑
						order_id = CASE WHEN devices.order_id = '' THEN excluded.order_id ELSE devices.order_id END,
						claimed_at = CASE WHEN devices.order_id = '' THEN excluded.claimed_at ELSE devices.claimed_at END,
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
					deviceId,
					tokenHash,
					effectiveOwner,
					effectiveClaimedAt,
					String(inventory.label || ""),
					String(inventory.model || ""),
					String(inventory.serial || ""),
					String(inventory.note || ""),
					Number.isFinite(Number(inventory.cost)) ? Number(inventory.cost) : null,
					Number.isFinite(Number(inventory.acquiredAt)) ? Number(inventory.acquiredAt) : null,
					String(inventory.deploymentStatus || "pending_deployment"),
					Number.isFinite(Number(inventory.expectedAvailableAt)) ? Number(inventory.expectedAvailableAt) : null,
					at,
				),
			);
		} else {
			// 没有 inventory（只有 dev: 记录）时不动部署状态/台账字段，避免把已有部署状态改回默认值。
			deviceStatements.push(
				db.prepare(
					`INSERT INTO devices (id, token_hash, order_id, claimed_at, updated_at)
					 VALUES (?1, ?2, ?3, ?4, ?5)
					 ON CONFLICT(id) DO UPDATE SET
						token_hash = excluded.token_hash,
						order_id = CASE WHEN devices.order_id = '' THEN excluded.order_id ELSE devices.order_id END,
						claimed_at = CASE WHEN devices.order_id = '' THEN excluded.claimed_at ELSE devices.claimed_at END,
						updated_at = excluded.updated_at`,
				).bind(deviceId, tokenHash, effectiveOwner, effectiveClaimedAt, at),
			);
		}

		if (!effectiveOwner) continue;
		// 给有效占用补齐订单引用与分配历史，和 devices.order_id 对齐。
		const ownerOrderInfo = effectiveOwner === kvOrderId ? kvOrderInfo : previousOrderInfo;
		const ownerDevice = ownerOrderInfo && typeof ownerOrderInfo === "object" && typeof ownerOrderInfo.deviceId === "string" ? ownerOrderInfo.deviceId : "";
		if (ownerDevice && ownerDevice !== deviceId) {
			// KV 订单自己指着另一台设备：不抢引用、不补分配历史，报冲突交给人工核对。
			orderConflicts.push({ deviceId, orderId: effectiveOwner, orderDeviceId: ownerDevice, reason: "order_device_mismatch" });
			continue;
		}
		const orderRow = await d1OrderRow(effectiveOwner);
		if (orderRow && orderRow.deviceId && orderRow.deviceId !== deviceId) {
			orderConflicts.push({ deviceId, orderId: effectiveOwner, orderDeviceId: orderRow.deviceId, reason: "order_device_mismatch" });
			continue;
		}
		const fields = ledgerOrderFields(ownerOrderInfo, effectiveClaimedAt || at);
		if (!orderRow) {
			linkStatements.push(
				db.prepare(
					`INSERT INTO orders (id, status, created_at, paid_at, delivered_at, expires_at, device_id)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
					 ON CONFLICT(id) DO UPDATE SET device_id = CASE WHEN orders.device_id = '' THEN excluded.device_id ELSE orders.device_id END`,
				).bind(effectiveOwner, fields.status, fields.createdAt, fields.paidAt, fields.deliveredAt, fields.expiresAt, deviceId),
			);
			ordersLinked++;
		} else if (!orderRow.deviceId) {
			linkStatements.push(db.prepare("UPDATE orders SET device_id = ?2 WHERE id = ?1 AND device_id = ''").bind(effectiveOwner, deviceId));
			ordersLinked++;
		}
		const activeOwner = activeAssignments.get(deviceId);
		if (activeOwner === undefined) {
			linkStatements.push(
				db.prepare(
					`INSERT OR IGNORE INTO device_assignments (device_id, order_id, assigned_at)
					 SELECT ?1, ?2, ?3
					 WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?1 AND order_id = ?2)
					   AND EXISTS (SELECT 1 FROM orders WHERE id = ?2 AND device_id = ?1)
					   AND NOT EXISTS (SELECT 1 FROM device_assignments WHERE device_id = ?1 AND released_at IS NULL)`,
				).bind(deviceId, effectiveOwner, effectiveClaimedAt || at),
			);
			assignmentsLinked++;
		} else if (activeOwner !== effectiveOwner) {
			orderConflicts.push({ deviceId, orderId: effectiveOwner, assignmentOrderId: activeOwner, reason: "active_assignment_mismatch" });
		}
	}

	const metaStatements = tokenMetaUpdates.map((update) =>
		db
			.prepare(
				`INSERT INTO device_enroll_meta (device_id, token_updated_at) VALUES (?1, ?2)
				 ON CONFLICT(device_id) DO UPDATE SET token_updated_at =
					CASE WHEN excluded.token_updated_at > device_enroll_meta.token_updated_at THEN excluded.token_updated_at ELSE device_enroll_meta.token_updated_at END`,
			)
			.bind(update.deviceId, update.at),
	);
	const statements = [...releaseStatements, ...deviceStatements, ...linkStatements, ...metaStatements];
	if (statements.length) await db.batch(statements);
	return { synced, created, updated, conflicts, released, ordersLinked, assignmentsLinked, orderConflicts };
}

/**
 * 彻底忘掉一笔订单（清理测试单时用）：释放设备占用、关闭分配历史、删掉订单行。
 *
 * 为什么必须做：D1 里留着占用，这台机器就永远被判定为「已占用」，再也分不出去；
 * 而订单已经从 KV 删掉了，人工在后台也看不到是谁占着。
 */
export async function forgetOrder(env, orderId) {
	if (!hasDb(env)) return null;
	const db = env.RENT_DB;
	const at = Date.now();
	const order = await db.prepare("SELECT device_id FROM orders WHERE id = ?1").bind(orderId).first();
	const deviceId = order && typeof order.device_id === "string" ? order.device_id : "";
	const statements = [];
	if (deviceId) {
		statements.push(
			db.prepare("UPDATE device_assignments SET released_at = ?2 WHERE device_id = ?1 AND order_id = ?3 AND released_at IS NULL").bind(deviceId, at, orderId),
			db.prepare("UPDATE devices SET order_id = '', claimed_at = 0, updated_at = ?2 WHERE id = ?1 AND order_id = ?3").bind(deviceId, at, orderId),
		);
	}
	statements.push(db.prepare("DELETE FROM queue WHERE order_id = ?1").bind(orderId));
	statements.push(db.prepare("DELETE FROM orders WHERE id = ?1").bind(orderId));
	await db.batch(statements);
	return { deviceId, forgotten: true };
}

/**
 * 人工绑定设备后，把结果补写进 D1。
 *
 * 为什么需要：后台「交付绑定」和旧版 bind 都只写 KV。D1 不知道这笔绑定，
 * 就会出现「KV 说这台机器给了 A，D1 还认为它空闲」——自动分配可能把它再分给 B。
 *
 * 三条不变量（都踩过坑）：
 *   · 换绑必须先释放本单原来那台，否则旧设备再也找不到、永久占死；
 *   · 只关闭「本单」在这台设备上的历史记录，别人的 active 记录一概不动——那是别的订单的证据，
 *     而且关掉它就等于让唯一约束对那单失效；
 *   · 绝不从别人手里抢：目标设备已属于别的订单时，什么都不改，直接返回冲突。
 */
export async function recordManualBinding(env, { orderId, deviceId, deliveredAt, expiresAt }) {
	if (!hasDb(env)) return null;
	if (typeof orderId !== "string" || typeof deviceId !== "string") return null;
	const db = env.RENT_DB;
	const kv = env.STATS || env.KV;
	const at = Number(deliveredAt) || Date.now();
	const expiry = Number(expiresAt) || 0;
	// 没有到期时间的绑定等于"永不过期"，到期释放不会选它 → 设备永久占死。这里直接拒绝。
	if (!Number.isFinite(expiry) || expiry <= at) return { ok: false, conflict: false, reason: "bad_expiry" };

	// 本单原来挂的设备（可能是下单认领的，也可能是上一次绑定）
	const before = await db.prepare("SELECT device_id FROM orders WHERE id = ?1").bind(orderId).first();
	const previous = before && typeof before.device_id === "string" ? before.device_id : "";

	if (previous && previous !== deviceId) {
		// 换绑：先原子释放旧设备（只释放本单占的那台）
		await db.batch([
			db.prepare("UPDATE device_assignments SET released_at = ?3 WHERE device_id = ?2 AND order_id = ?1 AND released_at IS NULL").bind(orderId, previous, at),
			db.prepare("UPDATE devices SET order_id = '', claimed_at = 0, updated_at = ?3 WHERE id = ?2 AND order_id = ?1").bind(orderId, previous, at),
		]);
		if (kv) {
			// KV 侧也把旧设备的占用放开，否则台账与 D1 会一直打架
			try {
				const raw = await kv.get("dev:" + previous);
				const rec = raw ? JSON.parse(raw) : null;
				if (rec && typeof rec === "object" && rec.orderId === orderId) {
					await kv.put("dev:" + previous, JSON.stringify({ ...rec, orderId: "", releasedAt: at }));
				}
			} catch { /* KV 失败不阻塞绑定，交给每日对账 */ }
		}
	}

	const statements = [
		db.prepare("INSERT INTO orders (id, status, created_at) VALUES (?1, 'paid', ?2) ON CONFLICT(id) DO NOTHING").bind(orderId, at),
		// 只关「本单」在这台设备上的旧历史，别碰别人的
		db.prepare("UPDATE device_assignments SET released_at = ?3 WHERE device_id = ?2 AND order_id = ?1 AND released_at IS NULL").bind(orderId, deviceId, at),
		db.prepare(
			"UPDATE devices SET order_id = ?1, claimed_at = CASE WHEN claimed_at = 0 THEN ?3 ELSE claimed_at END, updated_at = ?3 WHERE id = ?2 AND (order_id = '' OR order_id = ?1)",
		).bind(orderId, deviceId, at),
		db.prepare("UPDATE orders SET device_id = ?2, delivered_at = ?3, expires_at = ?4, status = 'paid' WHERE id = ?1 AND (SELECT order_id FROM devices WHERE id = ?2) = ?1").bind(orderId, deviceId, at, expiry),
		db.prepare(
			"INSERT INTO device_assignments (device_id, order_id, assigned_at) SELECT ?2, ?1, ?3 WHERE (SELECT order_id FROM devices WHERE id = ?2) = ?1 AND NOT EXISTS (SELECT 1 FROM device_assignments WHERE device_id = ?2 AND order_id = ?1 AND released_at IS NULL)",
		).bind(orderId, deviceId, at),
	];
	await db.batch(statements);

	const saved = await db.prepare("SELECT device_id FROM orders WHERE id = ?1").bind(orderId).first();
	const bound = saved && saved.device_id === deviceId;
	return { ok: bound === true, deviceId, previousDeviceId: previous || "", conflict: bound !== true };
}

/**
 * 未付款订单的设备滞留释放。
 *
 * 背景：下单时如果抢到了机器，D1 会把设备记到这张单上（占住库存，等客户付款）。
 * 但客户可能根本不付款——旧逻辑里没有到期概念，这台机器就会被一张没付钱的单永久占住。
 *
 * 规则：订单未付款（status 不是 paid）且占用时间超过 holdMs（默认 2 小时）才释放；
 * 释放前必须复核 KV 订单状态，KV 说已付款或读不到就跳过（fail closed）；
 * 释放后 D1 与 KV 两边都要放开，否则台账同步会把设备写回去，变成谁都拆不掉的隐形占用。
 */
const DEFAULT_HOLD_MS = 2 * 60 * 60 * 1000;
const MAX_PER_RUN = 20;
export async function releaseStaleHolds(env, { now = Date.now(), holdMs = DEFAULT_HOLD_MS } = {}) {
	if (!hasDb(env)) return { ok: false, reason: "no_d1" };
	const kv = env.STATS || env.KV;
	if (!kv) return { ok: false, reason: "no_kv" };
	const db = env.RENT_DB;
	const cutoff = now - holdMs;
	const rows = (await db
		// 同样要排序：按 created_at 先到先清，避免 20 条永远跳过的记录把队列堵死
		.prepare("SELECT id, device_id FROM orders WHERE status <> 'paid' AND device_id <> '' AND created_at <= ?1 ORDER BY created_at ASC, id ASC LIMIT ?2")
		.bind(cutoff, MAX_PER_RUN)
		.all())?.results || [];
	let released = 0;
	let skipped = 0;
	for (const row of rows) {
		const orderId = String(row.id || "");
		const deviceId = String(row.device_id || "");
		if (!orderId || !deviceId) { skipped++; continue; }
		let order = null;
		try {
			const raw = await kv.get("ord:" + orderId);
			order = raw ? JSON.parse(raw) : null;
		} catch {
			skipped++;
			continue;
		}
		// KV 说已付款（或单据已不存在）就别动：已付款的单归到期释放管，不存在的单交人工核对
		if (!order || order.status === "paid") { skipped++; continue; }
		const at = Date.now();
		await db.batch([
			db.prepare("UPDATE device_assignments SET released_at = ?2 WHERE device_id = ?1 AND order_id = ?3 AND released_at IS NULL").bind(deviceId, at, orderId),
			db.prepare("UPDATE devices SET order_id = '', claimed_at = 0, updated_at = ?2 WHERE id = ?1 AND order_id = ?3").bind(deviceId, at, orderId),
			// 只把「还没付、还能再付款」的单退回预定；已退款/已取消的单不能因为清设备被一起改活。
			db.prepare(
				"UPDATE orders SET device_id = '', released_at = ?2, status = CASE WHEN status IN ('pending', 'reserved') THEN 'reserved' ELSE status END WHERE id = ?1",
			).bind(orderId, at),
		]);
		// KV 侧也必须放开：否则下一轮台账同步会按 KV 把这台设备又写回本单，
		// 而 orders.device_id 已经是空 —— 这台设备从此既不会被滞留释放（要求 device_id<>''），
		// 也不会被到期释放（要求 status='paid'）选中，永久隐形占用。
		//
		// P0-1 的关键：滞留释放**不等于订单终结**。客户完全可能两小时后才付款，
		// 所以这里必须清掉 KV 订单上的 deviceId、把它退回「待分配」状态（reserved），
		// 否则客户付款后「确认到账」会看到 deviceId 还在，走「预绑定设备」分支撞上一台
		// 已经被别的订单拿走的机器，交付再也发不出去。
		//   · holdReleasedAt：滞留释放的专用时间戳，表示「设备被收回，但订单还活着」；
		//   · releasedAt：为了兼容既有报表/后台展示再写一份，但它在「未付 → 已付」时会被
		//     admin 的确认到账流程清掉（见 admin.js），不能当作订单终态使用；
		//   · deviceTokenHash 一起清空：未付款单本不该有，留着会让付款后的绑定校验误判。
		try {
			const draw = await kv.get("dev:" + deviceId);
			const drec = draw ? JSON.parse(draw) : null;
			if (drec && typeof drec === "object" && drec.orderId === orderId) {
				const assignments = Array.isArray(drec.assignments)
					? drec.assignments.map((a) => (a && a.orderId === orderId && !a.releasedAt ? { ...a, releasedAt: at } : a))
					: [];
				await kv.put("dev:" + deviceId, JSON.stringify({ ...drec, orderId: "", releasedAt: at, assignments }));
			}
			const status = typeof order.status === "string" ? order.status : "";
			order.deviceId = "";
			order.deviceTokenHash = "";
			if (status === "pending" || status === "reserved" || status === "") order.status = "reserved";
			order.holdReleasedAt = at;
			order.releasedAt = at;
			await kv.put("ord:" + orderId, JSON.stringify(order));
		} catch {
			// KV 写失败：D1 已经释放，台账下次同步前会短暂不一致，交给每日对账
		}
		released++;
		console.log("d1: 释放未付款订单占用的设备");
	}
	return { ok: true, checked: rows.length, released, skipped };
}

/**
 * 只改 D1 里这单的到期时间。
 *
 * 续期是在 KV 上做的（order.expiresAt），D1 若不同步，到期释放那一轮会先把这单挑出来、
 * 再发现 KV 说还没到期而跳过——不算错误，但白跑一趟，而且后台看到的两边到期时间不一致。
 */
export async function updateOrderExpiry(env, orderId, expiresAt) {
	if (!hasDb(env)) return null;
	const expiry = Number(expiresAt);
	if (typeof orderId !== "string" || !Number.isFinite(expiry) || expiry <= 0) return { ok: false, reason: "bad_input" };
	const info = await env.RENT_DB.prepare("UPDATE orders SET expires_at = ?2 WHERE id = ?1").bind(orderId, expiry).run();
	const changes = Number(info?.meta?.changes) || 0;
	return { ok: changes === 1, changed: changes, reason: changes === 1 ? "" : "order_not_in_d1" };
}

/** 只读：D1 里当前可租台数（用于对账，不直接对外展示）。 */
export async function countAvailable(env) {
	if (!hasDb(env)) return null;
	const row = await env.RENT_DB.prepare(
		"SELECT COUNT(*) AS n FROM devices WHERE order_id = '' AND deployment_status = 'ready'",
	).first();
	return row && Number.isFinite(Number(row.n)) ? Number(row.n) : 0;
}
