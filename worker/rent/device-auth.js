/**
 * 设备报名 / 设备 token 鉴权 / 管理员初始密码信封的 D1 权威存储。
 *
 * 背景（2026-12-23）：Cloudflare 免费 KV 每天只有 1000 次写入，前几次迁移已经把登录、
 * 访问统计、设备心跳迁到 D1。`POST /rent/api/enroll` 原来在 D1 提交后再顺序写 5 个 KV 键
 * （含 `dev:<id>`）；KV 写额度耗尽时报名在 D1 已提交后失败，还留下残留的 `enroll_serials`。
 * 本模块把「设备 token / SN 绑定 / 设备台账 / 管理员密码信封」的权威放到 D1，KV 只保留
 * 迁移前的旧记录（兼容读取）和可选镜像（best-effort，失败不影响业务结果）。
 *
 * 表（运行时也会幂等 CREATE TABLE IF NOT EXISTS）：
 *   · devices（既有表）：token_hash / order_id / serial / model / label / deployment_status ...
 *     是设备鉴权与台账的权威；本模块不建/不改旧表结构。
 *   · device_enroll_meta：报名专属元数据（hardware_uuid_hash / enrolled_at / token_* 时间戳）。
 *     token_updated_at 用于判断 D1 与 KV 哪个 token 更新：迁移后的所有写方（enroll、
 *     device-token、bind）都会同时写 D1 并推进这个时间；旧 KV 记录只在它比 D1 新时生效。
 *   · device_admin_credentials：AES-256-GCM 加密信封（envelope_json，不含明文/密钥）。
 *     只有 enrollment 的 D1 batch 与受审审计的 reveal 读取会碰它；D1 有行就不再读 KV。
 *
 * 读取顺序（D1 优先 + 旧 KV 兼容）：
 *   1. D1 `devices` 有 token_hash 且未被更新的 KV token 覆盖 → 只用 D1（旧 KV token 不再有效）。
 *   2. D1 行存在但 token_hash 为空，或 D1 还是迁移前的旧镜像（token_updated_at=0），
 *      或 KV 的 tokenUpdatedAt 严格更新（滚动发布期间旧实例只写了 KV）→ 用 KV，并尽力把
 *      KV token 回写进 D1（heal），下一次请求起以 D1 为准。
 *   3. D1 没有这台设备（纯 KV 旧记录）→ 用 KV；D1 未绑定（本地/预览）→ 全走 KV。
 *   4. D1 已绑定但读失败 → fail closed 503，不退回可能滞后的 KV。
 *
 * 注意：`dev:` 里的 uuRotatePending / assignments / 旧心跳字段仍归 KV（心跳字段由
 * heartbeat-d1.js 优先读 D1）；本模块把 KV 记录叠加到 D1 权威字段上供既有接口使用。
 */

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const DEVICE_PREFIX = "dev:";
const ADMIN_SEC_PREFIX = "sec:device-admin:";
const encoder = new TextEncoder();

export const DEVICE_AUTH_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS device_enroll_meta (
		device_id TEXT PRIMARY KEY,
		hardware_uuid_hash TEXT NOT NULL DEFAULT '',
		enrolled_at INTEGER NOT NULL DEFAULT 0,
		token_updated_at INTEGER NOT NULL DEFAULT 0,
		token_reset_at INTEGER NOT NULL DEFAULT 0,
		token_issued_at INTEGER NOT NULL DEFAULT 0
	)`,
	`CREATE TABLE IF NOT EXISTS device_admin_credentials (
		device_id TEXT PRIMARY KEY,
		envelope_json TEXT NOT NULL,
		created_at INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL DEFAULT 0
	)`,
];

const schemaReady = new WeakSet();

export function hasDeviceAuthD1(env) {
	return !!(env && env.RENT_DB && typeof env.RENT_DB.prepare === "function");
}

/** 幂等建表：只建本模块的两张新表，不动 devices 旧表。每个 isolate 的 D1 绑定只跑一次。 */
export async function ensureDeviceAuthSchema(db) {
	if (!db || typeof db.prepare !== "function") throw new Error("no_d1");
	if (schemaReady.has(db)) return db;
	for (const sql of DEVICE_AUTH_SCHEMA_STATEMENTS) await db.prepare(sql).run();
	schemaReady.add(db);
	return db;
}

function toHex(bytes) {
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashDeviceToken(token) {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));
	return toHex(new Uint8Array(digest));
}

function equalHex(a, b) {
	if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

async function readKvDevice(kv, deviceId) {
	const out = { rec: null, corrupt: false, error: false };
	if (!kv || typeof kv.get !== "function") return out;
	let raw;
	try {
		raw = await kv.get(DEVICE_PREFIX + deviceId);
	} catch {
		out.error = true;
		return out;
	}
	if (raw === null || raw === undefined || raw === "") return out;
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out.rec = parsed;
		else out.corrupt = true;
	} catch {
		out.corrupt = true;
	}
	return out;
}

function finiteNumber(value) {
	const n = Number(value);
	return Number.isFinite(n) ? n : 0;
}

/**
 * 读一台设备的鉴权/占用记录（只读，不校验 token）。
 * 返回 { ok:true, rec, tokenHash, tokenSource, orderId, d1Row, meta, kvRec, ... }
 * 或 { ok:false, status, error }。D1 绑定后读失败 fail closed 503。
 */
export async function readDeviceAuthState(env, kv, deviceId) {
	if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) {
		return { ok: false, status: 400, error: "设备号格式不对" };
	}
	const kvState = await readKvDevice(kv, deviceId);
	const db = env && env.RENT_DB;
	const hasD1 = !!(db && typeof db.prepare === "function");
	let d1Row = null;
	let meta = null;
	let d1Error = false;
	if (hasD1) {
		try {
			// 新表可能还没建（部署前的旧 D1）：失败时 meta 视为 null，但仍可读 devices。
			await ensureDeviceAuthSchema(db).catch(() => null);
			d1Row = (await db
				.prepare("SELECT id, token_hash, order_id, serial, model, label, deployment_status, claimed_at, updated_at FROM devices WHERE id = ?1")
				.bind(deviceId)
				.first()) ?? null;
		} catch {
			d1Error = true;
		}
		if (!d1Error) {
			try {
				meta = (await db
					.prepare("SELECT device_id, hardware_uuid_hash, enrolled_at, token_updated_at, token_reset_at, token_issued_at FROM device_enroll_meta WHERE device_id = ?1")
					.bind(deviceId)
					.first()) ?? null;
			} catch {
				meta = null;
			}
		}
	}
	if (d1Error) return { ok: false, status: 503, error: "设备认证暂不可用" };
	if (!hasD1 && kvState.error) return { ok: false, status: 503, error: "设备认证暂不可用" };
	if (hasD1 && !d1Row && kvState.error) return { ok: false, status: 503, error: "设备认证暂不可用" };

	const kvRec = kvState.rec;
	const kvHash = typeof kvRec?.tokenHash === "string" ? kvRec.tokenHash : "";
	const d1Hash = d1Row && typeof d1Row.token_hash === "string" ? d1Row.token_hash : "";
	const d1UpdatedAt = finiteNumber(meta?.token_updated_at);
	const kvUpdatedAt = finiteNumber(kvRec?.tokenUpdatedAt);

	let tokenHash = "";
	let tokenSource = "none";
	if (d1Hash && kvHash) {
		if (d1Hash === kvHash) {
			tokenHash = d1Hash;
			tokenSource = "d1";
		} else if (d1UpdatedAt === 0 || kvUpdatedAt > d1UpdatedAt) {
			// D1 还是迁移前的镜像 / KV 比 D1 更新（旧实例只写了 KV、滚动发布）→ 先信 KV 并 heal。
			tokenHash = kvHash;
			tokenSource = "kv";
		} else {
			tokenHash = d1Hash;
			tokenSource = "d1";
		}
	} else if (d1Hash) {
		tokenHash = d1Hash;
		tokenSource = "d1";
	} else if (kvHash) {
		tokenHash = kvHash;
		tokenSource = "kv";
	}

	// KV 更新时把 D1 补齐：之后所有新写入都同时更新 D1，D1 成为唯一权威。
	if (hasD1 && d1Row && tokenSource === "kv" && tokenHash && tokenHash !== d1Hash) {
		try {
			const at = Date.now();
			const stamp = Math.max(kvUpdatedAt, at);
			await db.batch([
				db.prepare("UPDATE devices SET token_hash = ?2, updated_at = ?3 WHERE id = ?1").bind(deviceId, tokenHash, at),
				db
					.prepare(
						`INSERT INTO device_enroll_meta (device_id, token_updated_at) VALUES (?1, ?2)
						 ON CONFLICT(device_id) DO UPDATE SET token_updated_at =
							CASE WHEN excluded.token_updated_at > device_enroll_meta.token_updated_at THEN excluded.token_updated_at ELSE device_enroll_meta.token_updated_at END`,
					)
					.bind(deviceId, stamp),
			]);
			meta = { ...(meta || {}), token_updated_at: stamp };
		} catch {
			// heal 失败不阻断本次（KV 仍是当前最新）；下一次请求会再尝试。
		}
	}

	const kvOrder = typeof kvRec?.orderId === "string" ? kvRec.orderId : "";
	const d1Order = d1Row && typeof d1Row.order_id === "string" ? d1Row.order_id : "";
	// 占用判断取两者中任一非空：D1 是分配权威，但 KV 陈旧占用也 fail closed（避免踢掉现役租客）。
	const orderId = d1Order || kvOrder;

	const rec = { ...(kvRec || {}) };
	rec.tokenHash = tokenHash || rec.tokenHash || "";
	rec.orderId = orderId;
	if (d1Row) {
		if (typeof d1Row.serial === "string" && d1Row.serial) rec.serial = d1Row.serial;
		if (typeof d1Row.model === "string" && d1Row.model) rec.model = d1Row.model;
		if (typeof d1Row.label === "string" && d1Row.label) rec.label = d1Row.label;
		if (typeof d1Row.deployment_status === "string" && d1Row.deployment_status) rec.deploymentStatus = d1Row.deployment_status;
		if (finiteNumber(d1Row.claimed_at) > 0) rec.claimedAt = finiteNumber(d1Row.claimed_at);
		if (finiteNumber(d1Row.updated_at) > 0) rec.updatedAt = finiteNumber(d1Row.updated_at);
	}
	if (meta) {
		if (meta.hardware_uuid_hash) rec.hardwareUuidHash = meta.hardware_uuid_hash;
		if (finiteNumber(meta.enrolled_at) > 0) rec.enrolledAt = finiteNumber(meta.enrolled_at);
		if (finiteNumber(meta.token_updated_at) > 0) rec.tokenUpdatedAt = finiteNumber(meta.token_updated_at);
		if (finiteNumber(meta.token_reset_at) > 0) rec.tokenResetAt = finiteNumber(meta.token_reset_at);
		if (finiteNumber(meta.token_issued_at) > 0) rec.tokenIssuedAt = finiteNumber(meta.token_issued_at);
	}

	return {
		ok: true,
		rec,
		tokenHash,
		tokenSource,
		orderId,
		d1Row: d1Row || null,
		meta: meta || null,
		kvRec: kvRec || null,
		kvCorrupt: kvState.corrupt,
	};
}

/**
 * 校验设备 Bearer token。返回 { ok:true, ...state } 或 { ok:false, status, error }。
 * 只在 `devices` 有该设备或 KV 有旧记录时接受；D1 读失败一律 503（不退回旧 KV）。
 */
export async function authenticateDeviceToken(env, kv, deviceId, token) {
	const state = await readDeviceAuthState(env, kv, deviceId);
	if (!state.ok) return state;
	if (typeof token !== "string" || !/^[0-9a-f]{64}$/i.test(token)) {
		return { ok: false, status: 401, error: "设备认证失败" };
	}
	if (!state.tokenHash) return { ok: false, status: 401, error: "设备认证失败" };
	const given = await hashDeviceToken(token);
	if (!equalHex(given, state.tokenHash)) return { ok: false, status: 401, error: "设备认证失败" };
	return { ok: true, ...state };
}

/**
 * 读管理员初始密码信封：D1 device_admin_credentials 优先；D1 没有该行时退回旧 KV
 * `sec:device-admin:<id>`（只读兼容，不回写）。D1 有行但读/解析失败 → 503，绝不悄悄用 KV 旧值。
 * 返回 { ok:true, envelope|null, source } 或 { ok:false, status, error }。
 */
export async function readDeviceAdminEnvelope(env, kv, deviceId) {
	const db = env && env.RENT_DB;
	if (db && typeof db.prepare === "function") {
		let row;
		try {
			await ensureDeviceAuthSchema(db).catch(() => null);
			row = (await db.prepare("SELECT envelope_json, updated_at FROM device_admin_credentials WHERE device_id = ?1").bind(deviceId).first()) ?? null;
		} catch {
			return { ok: false, status: 503, error: "管理员密码记录读取失败，已拒绝读取" };
		}
		if (row) {
			let envelope;
			try {
				envelope = JSON.parse(row.envelope_json);
			} catch {
				return { ok: false, status: 503, error: "管理员密码记录损坏，已拒绝读取" };
			}
			if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
				return { ok: false, status: 503, error: "管理员密码记录损坏，已拒绝读取" };
			}
			return {
				ok: true,
				envelope: { ...envelope, updatedAt: finiteNumber(envelope.updatedAt) || finiteNumber(row.updated_at) },
				source: "d1",
			};
		}
	}
	if (!kv || typeof kv.get !== "function") return { ok: true, envelope: null, source: "none" };
	let raw;
	try {
		raw = await kv.get(ADMIN_SEC_PREFIX + deviceId);
	} catch {
		return { ok: false, status: 503, error: "管理员密码记录读取失败，已拒绝读取" };
	}
	if (raw === null || raw === undefined || raw === "") return { ok: true, envelope: null, source: "none" };
	let envelope;
	try {
		envelope = JSON.parse(raw);
	} catch {
		return { ok: false, status: 503, error: "管理员密码记录损坏，已拒绝读取" };
	}
	if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
		return { ok: false, status: 503, error: "管理员密码记录损坏，已拒绝读取" };
	}
	return { ok: true, envelope, source: "kv" };
}

/* ---------------- 设备台账（D1 devices ↔ 既有 KV 形状） ---------------- */

const DEVICE_COLUMNS = "id, token_hash, order_id, serial, model, label, note, cost, acquired_at, deployment_status, expected_available_at, claimed_at, updated_at";
const META_COLUMNS = "device_id, hardware_uuid_hash, enrolled_at, token_updated_at, token_reset_at, token_issued_at";

/** 读一台设备的 D1 台账行 + 报名 meta（只读；D1 未绑定返回 null）。 */
export async function readD1DeviceEntry(env, deviceId) {
	const db = env && env.RENT_DB;
	if (!db || typeof db.prepare !== "function") return null;
	await ensureDeviceAuthSchema(db).catch(() => null);
	const row = (await db.prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ?1`).bind(deviceId).first()) ?? null;
	if (!row) return null;
	let meta = null;
	try {
		meta = (await db.prepare(`SELECT ${META_COLUMNS} FROM device_enroll_meta WHERE device_id = ?1`).bind(deviceId).first()) ?? null;
	} catch {
		meta = null;
	}
	return { row, meta: meta || null };
}

/** 读全部 D1 设备（后台设备列表用）。读失败返回 null，让调用方退回 KV 旧行为。 */
export async function readAllD1DeviceEntries(env) {
	const db = env && env.RENT_DB;
	if (!db || typeof db.prepare !== "function") return null;
	try {
		await ensureDeviceAuthSchema(db).catch(() => null);
		const rows = (await db.prepare(`SELECT ${DEVICE_COLUMNS} FROM devices ORDER BY id`).all())?.results || [];
		let metas = [];
		try {
			metas = (await db.prepare(`SELECT ${META_COLUMNS} FROM device_enroll_meta`).all())?.results || [];
		} catch {
			metas = [];
		}
		const metaById = new Map(metas.map((m) => [m.device_id, m]));
		return rows.map((row) => ({ row, meta: metaById.get(row.id) || null }));
	} catch {
		return null;
	}
}

function optionalFinite(value) {
	if (value === null || value === undefined || value === "") return undefined;
	const n = Number(value);
	return Number.isFinite(n) ? n : undefined;
}

/** D1 devices 行 → 既有 KV `rent:inventory:<id>` 形状（只含台账/报名相关字段）。 */
export function deviceInventoryFromD1Row(row, meta) {
	const out = {
		deviceId: row.id,
		label: typeof row.label === "string" ? row.label : "",
		model: typeof row.model === "string" ? row.model : "",
		serial: typeof row.serial === "string" ? row.serial : "",
		note: typeof row.note === "string" ? row.note : "",
		deploymentStatus: typeof row.deployment_status === "string" && row.deployment_status ? row.deployment_status : "pending_deployment",
		updatedAt: finiteNumber(row.updated_at),
	};
	const cost = optionalFinite(row.cost);
	if (cost !== undefined) out.cost = cost;
	const acquiredAt = optionalFinite(row.acquired_at);
	if (acquiredAt !== undefined) out.acquiredAt = acquiredAt;
	const expectedAvailableAt = optionalFinite(row.expected_available_at);
	if (expectedAvailableAt !== undefined) out.expectedAvailableAt = expectedAvailableAt;
	if (meta) {
		if (meta.hardware_uuid_hash) out.hardwareUuidHash = meta.hardware_uuid_hash;
		if (finiteNumber(meta.enrolled_at) > 0) out.enrolledAt = finiteNumber(meta.enrolled_at);
	}
	return out;
}

/** D1 devices 行 → 既有 KV `dev:<id>` 形状（鉴权/归属字段；uuRotatePending/assignments 等仍来自 KV）。 */
export function deviceMappingFromD1Row(row, meta) {
	const out = {
		id: row.id,
		tokenHash: typeof row.token_hash === "string" ? row.token_hash : "",
		orderId: typeof row.order_id === "string" ? row.order_id : "",
		claimedAt: finiteNumber(row.claimed_at),
		serial: typeof row.serial === "string" ? row.serial : "",
		model: typeof row.model === "string" ? row.model : "",
		label: typeof row.label === "string" ? row.label : "",
		deploymentStatus: typeof row.deployment_status === "string" ? row.deployment_status : "",
		updatedAt: finiteNumber(row.updated_at),
	};
	if (meta) {
		if (meta.hardware_uuid_hash) out.hardwareUuidHash = meta.hardware_uuid_hash;
		if (finiteNumber(meta.enrolled_at) > 0) out.enrolledAt = finiteNumber(meta.enrolled_at);
		if (finiteNumber(meta.token_updated_at) > 0) out.tokenUpdatedAt = finiteNumber(meta.token_updated_at);
	}
	return out;
}

/**
 * 读单台设备台账（KV + D1 合并）。
 * 已报名（有 device_enroll_meta）的设备以 D1 字段为准；旧设备保留 KV 台账优先，
 * D1 只在 KV 缺字段/整条缺失时补位。D1 读失败时退回 KV（只读展示/校验用）。
 */
export async function readDeviceInventoryRecord(env, kv, deviceId) {
	let kvInv = null;
	if (kv && typeof kv.get === "function") {
		const raw = await kv.get("rent:inventory:" + deviceId);
		if (raw) {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) kvInv = parsed;
		}
	}
	let entry = null;
	try {
		entry = await readD1DeviceEntry(env, deviceId);
	} catch {
		entry = null;
	}
	if (!entry) return kvInv;
	const d1Inv = deviceInventoryFromD1Row(entry.row, entry.meta);
	if (!kvInv) return d1Inv;
	return entry.meta ? { ...kvInv, ...d1Inv } : { ...d1Inv, ...kvInv };
}

/**
 * 管理员下发/重置设备 token 时同步 D1（只更新已存在的 devices 行；D1 没有这台旧设备
 * 则保持 KV-only，鉴权会退回 KV 旧记录）。设备行与 meta 时间戳在同一个 batch 里写。
 * 返回 { ok:true, updated }。D1 写失败会抛错，调用方应在写 KV 之前调用并返回 503。
 */
export async function writeDeviceTokenD1(env, { deviceId, tokenHash, hadToken = false, now = Date.now() }) {
	const db = env && env.RENT_DB;
	if (!db || typeof db.prepare !== "function") return { ok: true, updated: false, skipped: true };
	await ensureDeviceAuthSchema(db);
	const metaSql = `INSERT INTO device_enroll_meta (device_id, token_updated_at, token_reset_at, token_issued_at)
		SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?1 AND token_hash = ?5)
		ON CONFLICT(device_id) DO UPDATE SET
			token_updated_at = excluded.token_updated_at,
			token_reset_at = CASE WHEN excluded.token_reset_at > 0 THEN excluded.token_reset_at ELSE device_enroll_meta.token_reset_at END,
			token_issued_at = CASE WHEN excluded.token_issued_at > 0 THEN excluded.token_issued_at ELSE device_enroll_meta.token_issued_at END
		WHERE EXISTS (SELECT 1 FROM devices WHERE id = device_enroll_meta.device_id AND token_hash = ?5)`;
	const results = await db.batch([
		db.prepare("UPDATE devices SET token_hash = ?2, updated_at = ?3 WHERE id = ?1").bind(deviceId, tokenHash, now),
		db.prepare(metaSql).bind(deviceId, now, hadToken ? now : 0, hadToken ? 0 : now, tokenHash),
	]);
	return { ok: true, updated: Number(results?.[0]?.meta?.changes) > 0 };
}
