/**
 * CATHE Mac 一键装机：一次性装机码签发 + 设备报名（MVP）。
 *
 * 安全边界（详见 docs/mac-oneclick-enroll-backend.md）：
 * - 装机码只以 SHA-256 哈希落库；明文只在管理员签发响应里返回一次。
 * - 报名必须 POST，装机码只从 `x-enroll-code` 请求头读取，绝不接受 URL 参数。
 * - 一码一兑的权威是 D1 的 enroll_codes 行：单条条件 UPDATE 原子核销；
 *   KV 里的 `enroll:<hash>` 只是镜像/诊断，**不是**并发仲裁者。
 * - 同一 SN 的 deviceId 永久稳定：先查 D1 的 enroll_serials 绑定与 devices.serial，
 *   再查 KV 的 `sn:<sha256(serial)>`，都没有时才由 SN 派生 `sn-<sha256 前 32 hex>`。
 *   enroll_serials 上 serial_hash / device_id 唯一约束保证并发首装不会产生第二台设备。
 * - 设备 token 只在 D1 事务提交成功、且除 `dev:<id>` 外的配套 KV 记录都写成功之后，
 *   才写入现有设备鉴权所读的 KV `dev:<id>`；任何一步失败都不会返回新 token。
 *   若写 KV 失败，会尽力把 D1 的 token_hash / 部署状态恢复为报名前的值（fail closed）。
 * - 管理员初始密码只在报名成功后，用 Worker secret `RENT_ADMIN_PASSWORD_KEY`
 *   经 HKDF-SHA256 派生 AES-256-GCM key 认证加密后写入 `sec:device-admin:<deviceId>`；
 *   没有合格 secret 时报名与读取都 fail closed（503），绝不写明文。
 * - KV 与 D1 之间没有跨存储事务：极端网络错误下仍可能留下“码已核销、设备未拿到
 *   新 token”或短暂的 KV/D1 字段不一致；此时不会返回可用 token，恢复手段见文档。
 */

const ENROLL_PREFIX = "enroll:";
const SN_PREFIX = "sn:";
const DEVICE_PREFIX = "dev:";
const INVENTORY_PREFIX = "rent:inventory:";
const ADMIN_SEC_PREFIX = "sec:device-admin:";
const AUDIT_ACTION_REVEAL = "device_admin_password_reveal";
const ADMIN_PASSWORD_ENV = "RENT_ADMIN_PASSWORD_KEY";
const INITIAL_ADMIN_PASSWORD = "123456";
const PASSWORD_ENVELOPE_VERSION = 1;
const PASSWORD_AAD_PREFIX = "cathe:device-admin:v1:";
const PASSWORD_KEY_SALT = "cathe-device-admin-salt-v1";
const PASSWORD_KEY_INFO = "cathe-device-admin-aes-256-gcm-v1";
const CODE_PREFIX = "enr_";
const SERIAL_HASH_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

const encoder = new TextEncoder();
const JSON_HEADERS = {
	"content-type": "application/json; charset=utf-8",
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
};

function reply(data, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

function fail(error, status = 400) {
	return reply({ ok: false, error }, status);
}

function toHex(bytes) {
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
	if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

function randomHex(bytes) {
	const b = new Uint8Array(bytes);
	crypto.getRandomValues(b);
	return toHex(b);
}

async function sha256Hex(value) {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
	return toHex(new Uint8Array(digest));
}

function hasDb(env) {
	return !!(env && env.RENT_DB && typeof env.RENT_DB.prepare === "function");
}

function deviceIdOk(id) {
	return typeof id === "string" && DEVICE_ID_RE.test(id);
}

function isUniqueConstraint(error) {
	const message = String(error && error.message ? error.message : error || "");
	return /unique constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(message);
}

function isSerialBindingConflict(error) {
	return isUniqueConstraint(error) && /enroll_serials/i.test(String(error && error.message ? error.message : error || ""));
}

/* ---------------- 输入规范化 ---------------- */

/**
 * 硬件 SN 规范化：NFKC → 大写 → 去掉空白与连字符 → 仅允许 6–32 位 A-Z0-9。
 * 非法返回空串。
 */
export function normalizeSerial(input) {
	if (typeof input !== "string" || input.length > 200) return "";
	let value;
	try {
		value = input.normalize("NFKC").trim().toUpperCase().replace(/[\s-]+/g, "");
	} catch {
		return "";
	}
	return /^[A-Z0-9]{6,32}$/.test(value) ? value : "";
}

/** 由规范化 SN 派生稳定的兜底设备号（sn- + SHA-256 前 32 hex，共 35 字符）。 */
export async function deriveDeviceId(normalizedSerial) {
	if (typeof normalizedSerial !== "string" || !/^[A-Z0-9]{6,32}$/.test(normalizedSerial)) return "";
	const digest = await sha256Hex("cathe-device-id-v1:" + normalizedSerial);
	return "sn-" + digest.slice(0, 32);
}

function cleanText(value, maxLength = 120) {
	if (value === undefined || value === null) return "";
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) return null;
	return text;
}

function normalizeHardwareUuid(value) {
	if (value === undefined || value === null) return "";
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (!text) return "";
	if (text.length > 64 || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
	return text;
}

function normalizeEnrollCodeHeader(value) {
	if (typeof value !== "string") return "";
	const code = value.trim();
	return CODE_RE.test(code) ? code : "";
}

function cleanActor(value) {
	return String(value || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) || "admin";
}

function mappingDeviceId(raw) {
	if (raw === null || raw === undefined) return { empty: true, id: "" };
	const text = String(raw).trim();
	if (!text) return { empty: true, id: "" };
	if (deviceIdOk(text)) return { id: text };
	try {
		const parsed = JSON.parse(text);
		if (parsed && typeof parsed === "object" && deviceIdOk(parsed.deviceId)) return { id: parsed.deviceId };
	} catch { /* invalid mapping */ }
	return { invalid: true, id: "" };
}

/* ---------------- D1 / KV 基础访问 ---------------- */

const SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS enroll_codes (
		hash TEXT PRIMARY KEY,
		created_at INTEGER NOT NULL DEFAULT 0,
		expires_at INTEGER NOT NULL,
		used_at INTEGER NOT NULL DEFAULT 0,
		created_by TEXT NOT NULL DEFAULT '',
		device_id TEXT NOT NULL DEFAULT '',
		serial_hash TEXT NOT NULL DEFAULT ''
	)`,
	`CREATE TABLE IF NOT EXISTS enroll_serials (
		serial_hash TEXT PRIMARY KEY,
		serial TEXT NOT NULL,
		device_id TEXT NOT NULL UNIQUE,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS audit (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		at INTEGER NOT NULL,
		actor TEXT NOT NULL DEFAULT '',
		action TEXT NOT NULL,
		order_id TEXT NOT NULL DEFAULT '',
		device_id TEXT NOT NULL DEFAULT '',
		detail_json TEXT NOT NULL DEFAULT '{}'
	)`,
	`CREATE INDEX IF NOT EXISTS idx_enroll_codes_expires ON enroll_codes(expires_at)`,
	`CREATE INDEX IF NOT EXISTS idx_audit_action_at ON audit(action, at)`,
];

const schemaReady = new WeakSet();

/**
 * 运行时安全建表：生产 D1 可能还没执行过新 schema.sql；这里只做幂等
 * `CREATE TABLE IF NOT EXISTS`，让新表在第一次使用时自动出现，不改旧表。
 */
async function ensureEnrollSchema(db) {
	if (!db || typeof db.prepare !== "function") throw new Error("no_d1");
	if (schemaReady.has(db)) return;
	for (const sql of SCHEMA_STATEMENTS) await db.prepare(sql).run();
	schemaReady.add(db);
}

function statement(db, sql, ...params) {
	let stmt = db.prepare(sql);
	if (typeof stmt.bind === "function") stmt = stmt.bind(...params);
	return stmt;
}

async function d1First(db, sql, ...params) {
	return (await statement(db, sql, ...params).first()) ?? null;
}

async function d1All(db, sql, ...params) {
	const result = await statement(db, sql, ...params).all();
	return Array.isArray(result?.results) ? result.results : [];
}

async function d1Run(db, sql, ...params) {
	return statement(db, sql, ...params).run();
}

async function kvGetRaw(kv, key) {
	const value = await kv.get(key);
	return value === undefined ? null : value;
}

async function kvGetJson(kv, key, { strict = false } = {}) {
	const raw = await kvGetRaw(kv, key);
	if (raw === null || raw === "") return null;
	try {
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			if (strict) throw new Error("invalid_kv_record");
			return null;
		}
		return parsed;
	} catch (error) {
		if (strict) throw error;
		return null;
	}
}

/* ---------------- 管理员初始密码：认证加密 ---------------- */

function adminPasswordSecret(env) {
	if (!env || typeof env[ADMIN_PASSWORD_ENV] !== "string") return "";
	const secret = env[ADMIN_PASSWORD_ENV];
	if (secret.length < 32 || secret.trim().length < 32 || encoder.encode(secret).length < 32) return "";
	return secret;
}

function adminPasswordKeyConfigured(env) {
	return !!adminPasswordSecret(env);
}

async function deriveAdminPasswordKey(env) {
	const secret = adminPasswordSecret(env);
	if (!secret) throw new Error("admin_password_key_missing");
	const baseKey = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: encoder.encode(PASSWORD_KEY_SALT),
			info: encoder.encode(PASSWORD_KEY_INFO),
		},
		baseKey,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

function passwordAad(deviceId) {
	return encoder.encode(PASSWORD_AAD_PREFIX + deviceId);
}

/**
 * AEAD 加密管理员初始密码。AAD 绑定 deviceId，密文挪到另一台设备名下也无法解密。
 * 返回可 JSON 化的信封，不含明文；调用方只允许把它写入 sec:device-admin:<id>。
 */
async function encryptAdminPassword(env, deviceId, password, now) {
	const key = await deriveAdminPasswordKey(env);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const cipher = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: passwordAad(deviceId), tagLength: 128 },
		key,
		encoder.encode(password),
	);
	return {
		v: PASSWORD_ENVELOPE_VERSION,
		alg: "AES-256-GCM",
		iv: toHex(iv),
		ct: toHex(new Uint8Array(cipher)),
		createdAt: now,
		updatedAt: now,
	};
}

async function decryptAdminPassword(env, deviceId, envelope) {
	if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) throw new Error("bad_envelope");
	if (envelope.v !== PASSWORD_ENVELOPE_VERSION || envelope.alg !== "AES-256-GCM") throw new Error("bad_envelope");
	const iv = hexToBytes(envelope.iv);
	const cipher = hexToBytes(envelope.ct);
	if (!iv || iv.length !== 12 || !cipher || cipher.length < 16) throw new Error("bad_envelope");
	const key = await deriveAdminPasswordKey(env);
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv, additionalData: passwordAad(deviceId), tagLength: 128 },
		key,
		cipher,
	);
	return new TextDecoder().decode(plain);
}

/* ---------------- 管理员签发一次性装机码 ---------------- */

function issueValidation(body) {
	const limit = body.limit === undefined ? 1 : body.limit;
	const ttlMinutes = body.ttlMinutes === undefined ? 30 : body.ttlMinutes;
	if (!Number.isInteger(limit) || limit < 1 || limit > 20) return { ok: false, error: "limit 必须是 1–20 的整数" };
	if (!Number.isInteger(ttlMinutes) || ttlMinutes < 5 || ttlMinutes > 120) return { ok: false, error: "ttlMinutes 必须是 5–120 的整数" };
	return { ok: true, limit, ttlMinutes };
}

function mirrorTtlSeconds(expiresAt, now) {
	return Math.max(60, Math.ceil(Math.max(0, expiresAt - now) / 1000) + 24 * 60 * 60);
}

function codeMirrorRecord(codeHash, createdAt, expiresAt, createdBy) {
	return { kind: "rent-enroll", hash: codeHash, createdAt, expiresAt, createdBy, usedAt: 0, deviceId: "", serialHash: "" };
}

/**
 * 签发一批高熵一次性装机码。明文只出现在返回值的 codes 里一次；
 * D1 enroll_codes 是核销权威，KV 只保存哈希镜像。D1 未绑定 / 写失败一律 503。
 *
 * 返回 { ok:true, codes:[...], code?:..., count, limit, ttlMinutes, expiresAt }
 * 或 { ok:false, status, error }。
 */
export async function issueEnrollCodes(env, { limit, ttlMinutes, createdBy } = {}) {
	const check = issueValidation({ limit, ttlMinutes });
	if (!check.ok) return { ok: false, status: 400, error: check.error };
	const kv = (env && env.STATS) || (env && env.KV);
	if (!hasDb(env)) return { ok: false, status: 503, error: "服务端未绑定 D1，无法签发一次性装机码" };
	if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") return { ok: false, status: 503, error: "服务端未配置存储" };
	const db = env.RENT_DB;
	try {
		await ensureEnrollSchema(db);
	} catch {
		return { ok: false, status: 503, error: "装机码表初始化失败，请稍后重试" };
	}
	const now = Date.now();
	const expiresAt = now + check.ttlMinutes * 60 * 1000;
	const actor = cleanActor(createdBy);
	const created = [];
	const cleanup = async () => {
		for (const item of created) {
			try { await kv.delete(ENROLL_PREFIX + item.hash); } catch { /* best effort */ }
			try { await d1Run(db, "DELETE FROM enroll_codes WHERE hash = ?1 AND used_at = 0", item.hash); } catch { /* best effort */ }
		}
	};
	try {
		for (let i = 0; i < check.limit; i++) {
			let saved = null;
			for (let attempt = 0; attempt < 4 && !saved; attempt++) {
				const code = CODE_PREFIX + randomHex(32);
				const hash = await sha256Hex(code);
				try {
					// D1 插入作为“已存在”的权威；撞主键就换一个码重试。
					await d1Run(
						db,
						"INSERT INTO enroll_codes (hash, created_at, expires_at, used_at, created_by, device_id, serial_hash) VALUES (?1, ?2, ?3, 0, ?4, '', '')",
						hash,
						now,
						expiresAt,
						actor,
					);
				} catch (error) {
					if (isUniqueConstraint(error)) continue;
					throw error;
				}
				try {
					await kv.put(ENROLL_PREFIX + hash, JSON.stringify(codeMirrorRecord(hash, now, expiresAt, actor)), {
						expirationTtl: mirrorTtlSeconds(expiresAt, now),
					});
				} catch (error) {
					// KV 镜像没写成：这条码不返回，同时清掉 D1 行，避免留下不可见但已占位的码。
					try { await d1Run(db, "DELETE FROM enroll_codes WHERE hash = ?1 AND used_at = 0", hash); } catch { /* best effort */ }
					throw error;
				}
				saved = { code, hash };
			}
			if (!saved) throw new Error("code_generation_failed");
			created.push(saved);
		}
		const codes = created.map((item) => item.code);
		const result = {
			ok: true,
			codes,
			count: codes.length,
			limit: check.limit,
			ttlMinutes: check.ttlMinutes,
			expiresAt,
		};
		if (codes.length === 1) result.code = codes[0];
		return result;
	} catch {
		await cleanup();
		return { ok: false, status: 503, error: "装机码签发未完成，请稍后重试" };
	}
}

/* ---------------- 管理员初始密码：受限读取 + 审计 ---------------- */

/**
 * 受保护管理员 GET 接口的实现：只在显式请求时解密并返回初始密码。
 * 审计写入成功之前绝不返回明文；审计里不记录密码或密文。
 */
export async function revealDeviceAdminPassword(env, { deviceId, actor } = {}) {
	const kv = (env && env.STATS) || (env && env.KV);
	if (!kv || typeof kv.get !== "function") return { ok: false, status: 503, error: "服务端未配置存储" };
	if (!adminPasswordKeyConfigured(env)) return { ok: false, status: 503, error: "服务端未配置管理员密码加密密钥" };
	if (!hasDb(env)) return { ok: false, status: 503, error: "服务端未绑定 D1，无法记录敏感读取审计" };
	if (!deviceIdOk(deviceId)) return { ok: false, status: 400, error: "设备号格式不对" };
	const db = env.RENT_DB;
	try {
		await ensureEnrollSchema(db);
	} catch {
		return { ok: false, status: 503, error: "审计表初始化失败，已拒绝读取" };
	}
	let envelope;
	try {
		envelope = await kvGetJson(kv, ADMIN_SEC_PREFIX + deviceId, { strict: true });
	} catch {
		return { ok: false, status: 503, error: "管理员密码记录损坏，已拒绝读取" };
	}
	if (!envelope) return { ok: false, status: 404, error: "没有该设备的管理员初始密码记录" };
	let password;
	try {
		password = await decryptAdminPassword(env, deviceId, envelope);
	} catch {
		return { ok: false, status: 503, error: "管理员密码记录无法解密（密钥不匹配或记录损坏），已拒绝读取" };
	}
	const at = Date.now();
	const who = cleanActor(actor);
	try {
		await d1Run(
			db,
			"INSERT INTO audit (at, actor, action, order_id, device_id, detail_json) VALUES (?1, ?2, ?3, '', ?4, ?5)",
			at,
			who,
			AUDIT_ACTION_REVEAL,
			deviceId,
			JSON.stringify({ purpose: "device_admin_password_read", envelopeVersion: envelope.v }),
		);
	} catch {
		// 审计失败就不显示敏感值，避免“读了却查不到谁读过”。
		return { ok: false, status: 503, error: "审计记录写入失败，已拒绝显示管理员密码" };
	}
	return { ok: true, password, updatedAt: Number(envelope.updatedAt) || 0, auditedAt: at };
}

/* ---------------- 设备报名 ---------------- */

async function readJsonBody(request) {
	const contentType = (request.headers.get("content-type") || "").toLowerCase();
	if (!contentType.startsWith("application/json")) return { ok: false };
	const declared = Number(request.headers.get("content-length") || 0);
	if (Number.isFinite(declared) && declared > 32 * 1024) return { ok: false, tooLarge: true };
	try {
		// 即使没有 Content-Length（chunked），也要在解析前限制实际文本大小。
		const text = await request.text();
		if (text.length > 32 * 1024) return { ok: false, tooLarge: true };
		const body = JSON.parse(text);
		if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false };
		return { ok: true, body };
	} catch {
		return { ok: false };
	}
}

const ACTIVE_ORDER_MESSAGE = "设备已有活跃订单，拒绝自动轮换设备凭据；请管理员先解除占用或完成交付后再报名";
const CODE_USED_MESSAGE = "装机码已使用，不能重复兑换";
const CODE_INVALID_MESSAGE = "装机码无效或已过期";

function codeValidity(row, now) {
	if (!row) return { ok: false, status: 401, error: CODE_INVALID_MESSAGE };
	if (Number(row.used_at) > 0) return { ok: false, status: 409, error: CODE_USED_MESSAGE };
	if (Number(row.expires_at) <= now) return { ok: false, status: 401, error: CODE_INVALID_MESSAGE };
	return { ok: true };
}

/**
 * 解析并校验“这个 SN 这台设备”的当前状态。只读，不写任何存储。
 * 返回 { ok:true, deviceId, hadToken, hadPreviousRow, previousRow, nextMeta..., }
 * 或 { ok:false, status, error }。
 */
async function resolveDevice(kv, db, { serial, serialHash }) {
	const derivedId = await deriveDeviceId(serial);
	const binding = await d1First(db, "SELECT serial_hash, serial, device_id FROM enroll_serials WHERE serial_hash = ?1", serialHash);
	const mapping = mappingDeviceId(await kvGetRaw(kv, SN_PREFIX + serialHash));
	if (mapping.invalid) return { ok: false, status: 409, error: "SN 映射记录损坏，请联系管理员核对后再试" };
	const serialRows = await d1All(
		db,
		"SELECT id, serial, order_id, token_hash, deployment_status, label, model, updated_at FROM devices WHERE serial <> ''",
	);
	const sameSerial = serialRows.filter((row) => typeof row?.serial === "string" && normalizeSerial(row.serial) === serial);
	const serialConflict = { ok: false, status: 409, error: "该 SN 在 D1 已存在其他设备记录，为避免重复设备已拒绝报名，请联系管理员处理" };
	if (sameSerial.length > 1) return serialConflict;

	let deviceId = "";
	if (binding) {
		if (!deviceIdOk(binding.device_id) || typeof binding.serial !== "string" || normalizeSerial(binding.serial) !== serial) {
			return { ok: false, status: 409, error: "SN 绑定记录不一致，请联系管理员核对后再试" };
		}
		deviceId = binding.device_id;
		if (mapping.id && mapping.id !== deviceId) return serialConflict;
		if (sameSerial.length === 1 && sameSerial[0].id !== deviceId) return serialConflict;
	} else if (mapping.id) {
		deviceId = mapping.id;
		if (sameSerial.length === 1 && sameSerial[0].id !== deviceId) return serialConflict;
	} else if (sameSerial.length === 1 && deviceIdOk(sameSerial[0].id)) {
		deviceId = sameSerial[0].id;
	} else {
		deviceId = derivedId;
	}
	if (!deviceIdOk(deviceId)) return { ok: false, status: 409, error: "设备号无法由 SN 安全派生，请联系管理员核对" };

	let targetRow = sameSerial.find((row) => row.id === deviceId) || null;
	if (!targetRow) {
		targetRow = await d1First(
			db,
			"SELECT id, serial, order_id, token_hash, deployment_status, label, model, updated_at FROM devices WHERE id = ?1",
			deviceId,
		);
	}
	if (targetRow) {
		if (!deviceIdOk(targetRow.id)) return { ok: false, status: 409, error: "D1 设备号不合规，请联系管理员核对" };
		if (targetRow.serial && normalizeSerial(targetRow.serial) !== serial) {
			return { ok: false, status: 409, error: "目标设备号已属于其他 SN，请联系管理员核对" };
		}
	}

	let devRec = null;
	try {
		devRec = await kvGetJson(kv, DEVICE_PREFIX + deviceId, { strict: true });
	} catch {
		return { ok: false, status: 503, error: "设备记录损坏，请联系管理员核对后再试" };
	}
	let invRec = null;
	try {
		invRec = await kvGetJson(kv, INVENTORY_PREFIX + deviceId, { strict: true });
	} catch {
		return { ok: false, status: 503, error: "设备台账记录损坏，请联系管理员核对后再试" };
	}
	for (const rec of [devRec, invRec]) {
		if (rec && typeof rec.serial === "string" && rec.serial.trim() && normalizeSerial(rec.serial) !== serial) {
			return { ok: false, status: 409, error: "设备记录上的 SN 与本次不一致，请联系管理员核对" };
		}
	}

	if (targetRow && typeof targetRow.order_id === "string" && targetRow.order_id) {
		return { ok: false, status: 409, error: ACTIVE_ORDER_MESSAGE };
	}
	if (devRec && typeof devRec.orderId === "string" && devRec.orderId) {
		return { ok: false, status: 409, error: ACTIVE_ORDER_MESSAGE };
	}
	const activeAssignment = await d1First(db, "SELECT order_id FROM device_assignments WHERE device_id = ?1 AND released_at IS NULL LIMIT 1", deviceId);
	if (activeAssignment && activeAssignment.order_id) return { ok: false, status: 409, error: ACTIVE_ORDER_MESSAGE };

	return {
		ok: true,
		deviceId,
		binding: binding || null,
		targetRow: targetRow || null,
		devRec,
		invRec,
		hadToken: Boolean(
			(devRec && typeof devRec.tokenHash === "string" && devRec.tokenHash) ||
			(targetRow && typeof targetRow.token_hash === "string" && targetRow.token_hash),
		),
	};
}

/** D1 事务已提交但后续 KV 失败时，尽量把设备行恢复为报名前状态（token 不生效）。 */
async function rollbackD1Device(db, { deviceId, newTokenHash, previousRow }) {
	try {
		if (previousRow) {
			await d1Run(
				db,
				`UPDATE devices
				 SET token_hash = ?1, deployment_status = ?2, serial = ?3, label = ?4, model = ?5, updated_at = ?6
				 WHERE id = ?7 AND token_hash = ?8 AND order_id = ''`,
				String(previousRow.token_hash || ""),
				String(previousRow.deployment_status || "pending_deployment"),
				String(previousRow.serial || ""),
				String(previousRow.label || ""),
				String(previousRow.model || ""),
				Number(previousRow.updated_at) || 0,
				deviceId,
				newTokenHash,
			);
		} else {
			// 本次新建的 D1 设备行：新 token 从未写入 KV，删除它不会让任何 token 生效。
			await d1Run(db, "DELETE FROM devices WHERE id = ?1 AND token_hash = ?2 AND order_id = ''", deviceId, newTokenHash);
		}
	} catch { /* 补偿失败：旧 token 仍在 KV 生效，下一次台账同步会以 KV 为准修复 D1 */ }
}

async function removeStraySerialBinding(db, { serialHash, deviceId }) {
	try {
		await d1Run(
			db,
			"DELETE FROM enroll_serials WHERE serial_hash = ?1 AND device_id = ?2 AND NOT EXISTS (SELECT 1 FROM devices WHERE id = ?2)",
			serialHash,
			deviceId,
		);
	} catch { /* best effort */ }
}

async function explainFailedClaim(kv, db, { codeHash, serial, deviceId, now }) {
	let row;
	try {
		row = await d1First(db, "SELECT hash, expires_at, used_at, device_id FROM enroll_codes WHERE hash = ?1", codeHash);
	} catch {
		return fail("装机服务暂不可用，请稍后重试", 503);
	}
	const validity = codeValidity(row, now);
	if (!validity.ok) return fail(validity.error, validity.status);
	try {
		const dev = await d1First(db, "SELECT order_id, serial FROM devices WHERE id = ?1", deviceId);
		const assign = await d1First(db, "SELECT order_id FROM device_assignments WHERE device_id = ?1 AND released_at IS NULL LIMIT 1", deviceId);
		const devRec = await kvGetJson(kv, DEVICE_PREFIX + deviceId);
		if ((dev && dev.order_id) || (assign && assign.order_id) || (devRec && devRec.orderId)) return fail(ACTIVE_ORDER_MESSAGE, 409);
		const others = (await d1All(db, "SELECT id, serial FROM devices WHERE serial <> ''")).filter(
			(item) => item.id !== deviceId && typeof item.serial === "string" && normalizeSerial(item.serial) === serial,
		);
		if (others.length) return fail("该 SN 已存在其他设备记录，为避免重复设备已拒绝报名，请联系管理员处理", 409);
	} catch {
		return fail("装机服务暂不可用，请稍后重试", 503);
	}
	return fail("装机码当前不可用（设备状态已变化），请核对后重试", 409);
}

/**
 * 设备报名入口：POST /rent/api/enroll。
 * 返回 { ok:true, deviceId, token, tokenUpdated, credentialDelivery:"server-only" }。
 * 绝不返回管理员初始密码 / 密文 / tokenHash / 装机码。
 */
export async function handleEnroll(request, env) {
	if (request.method !== "POST") {
		return reply({ ok: false, error: "只支持 POST" }, 405, { allow: "POST" });
	}
	const kv = env && (env.KV || env.STATS);
	if (!hasDb(env)) return fail("服务端未绑定 D1，装机报名暂不可用", 503);
	if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") return fail("服务端未配置存储", 503);
	if (!adminPasswordKeyConfigured(env)) return fail("服务端未配置管理员初始密码加密密钥，装机报名暂不可用", 503);

	const codeHeader = normalizeEnrollCodeHeader(request.headers.get("x-enroll-code"));
	if (!codeHeader) return fail("缺少或格式不正确的装机码请求头 x-enroll-code（不接受 URL 参数）", 400);

	const parsed = await readJsonBody(request);
	if (!parsed.ok) return fail(parsed.tooLarge ? "请求体过大" : "请求格式错误（需要 application/json）", parsed.tooLarge ? 413 : 400);
	const body = parsed.body;
	const serial = normalizeSerial(body.serial);
	if (!serial) return fail("serial 必须是 6–32 位字母数字（大小写、空格和连字符会被规范化）", 400);
	const model = cleanText(body.model, 120);
	if (model === null) return fail("model 格式不对（最多 120 字，不能含控制字符）", 400);
	const label = cleanText(body.label, 120);
	if (label === null) return fail("label 格式不对（最多 120 字，不能含控制字符）", 400);
	const hardwareUuid = normalizeHardwareUuid(body.hardwareUuid);
	if (hardwareUuid === null) return fail("hardwareUuid 格式不对", 400);

	const db = env.RENT_DB;
	try {
		await ensureEnrollSchema(db);
	} catch {
		return fail("装机服务暂不可用，请稍后重试", 503);
	}

	const now = Date.now();
	const codeHash = await sha256Hex(codeHeader);
	const serialHash = await sha256Hex(serial);
	const hardwareUuidHash = hardwareUuid ? await sha256Hex("cathe-hardware-uuid-v1:" + hardwareUuid.toUpperCase()) : "";

	// 先读权威装机码，再做任何写入。
	let codeRow;
	try {
		codeRow = await d1First(db, "SELECT hash, expires_at, used_at, device_id, serial_hash FROM enroll_codes WHERE hash = ?1", codeHash);
	} catch {
		return fail("装机服务暂不可用，请稍后重试", 503);
	}
	const codeCheck = codeValidity(codeRow, now);
	if (!codeCheck.ok) return fail(codeCheck.error, codeCheck.status);
	// KV 镜像只做额外防御：D1 说未用但 KV 已标记用/过期时也拒绝，避免镜像状态被无视。
	let kvCode;
	try {
		kvCode = await kvGetJson(kv, ENROLL_PREFIX + codeHash);
	} catch {
		return fail("装机服务暂不可用，请稍后重试", 503);
	}
	if (kvCode) {
		if (Number(kvCode.usedAt) > 0) return fail(CODE_USED_MESSAGE, 409);
		if (Number(kvCode.expiresAt) > 0 && Number(kvCode.expiresAt) <= now) return fail(CODE_INVALID_MESSAGE, 401);
	}

	// 只尝试一次 D1 事务：同 SN 首装并发时，enroll_serials 的唯一约束会让整批回滚（装机码未消费），
	// 失败方直接返回 409，由客户端稍后用同一码重试；绝不在这里自动重试，避免两个并发请求都轮换成功。
	for (let attempt = 0; attempt < 1; attempt++) {
		let resolved;
		try {
			resolved = await resolveDevice(kv, db, { serial, serialHash });
		} catch {
			return fail("装机服务暂不可用，请稍后重试", 503);
		}
		if (!resolved.ok) return fail(resolved.error, resolved.status);
		const { deviceId, binding, targetRow, devRec, invRec } = resolved;
		const previousRow = targetRow;
		// 乐观并发护栏：同一设备的 token_hash 必须仍是我们预检时看到的值。
		// 同 SN 两个不同装机码并发报名时，只有一个能轮换成功；另一个的码不被消费，可重试。
		const expectedTokenHash = previousRow ? String(previousRow.token_hash || "") : "";

		const token = randomHex(32);
		const tokenHash = await sha256Hex(token);
		const finalModel = model || (invRec && typeof invRec.model === "string" ? invRec.model : "") || (devRec && typeof devRec.model === "string" ? devRec.model : "") || (previousRow && typeof previousRow.model === "string" ? previousRow.model : "");
		const finalLabel = label || (invRec && typeof invRec.label === "string" ? invRec.label : "") || (devRec && typeof devRec.label === "string" ? devRec.label : "") || (previousRow && typeof previousRow.label === "string" ? previousRow.label : "");

		const statements = [];
		if (!binding) {
			statements.push(
				statement(
					db,
					"INSERT INTO enroll_serials (serial_hash, serial, device_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
					serialHash,
					serial,
					deviceId,
					now,
				),
			);
		}
		const claimIndex = statements.length;
		// 单条 UPDATE 是权威核销点：未用、未过期、SN 已绑定到本设备、设备无活跃占用。
		statements.push(
			statement(
				db,
				`UPDATE enroll_codes
				 SET used_at = ?1, device_id = ?2, serial_hash = ?3
				 WHERE hash = ?4
				   AND used_at = 0
				   AND expires_at > ?1
				   AND device_id = ''
				   AND EXISTS (SELECT 1 FROM enroll_serials es WHERE es.serial_hash = ?3 AND es.device_id = ?2)
				   AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.id = ?2 AND d.order_id <> '')
				   AND NOT EXISTS (SELECT 1 FROM device_assignments da WHERE da.device_id = ?2 AND da.released_at IS NULL)
				   AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.serial = ?5 AND d.id <> ?2)
				   AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.id = ?2 AND d.token_hash <> ?6)`,
				now,
				deviceId,
				serialHash,
				codeHash,
				serial,
				expectedTokenHash,
			),
		);
		const deviceIndex = statements.length;
		// 只有在本事务里刚刚由我们核销的装机码，才允许写入/轮换 token；
		// 设备被占用（order_id 非空 / 活跃分配）时条件不成立，不会动旧 token。
		statements.push(
			statement(
				db,
				`INSERT INTO devices (
					id, token_hash, order_id, claimed_at, label, model, serial, note, cost, acquired_at,
					deployment_status, expected_available_at, updated_at
				)
				SELECT ?1, ?2, '', 0, ?3, ?4, ?5, '', NULL, NULL, 'pending_deployment', NULL, ?6
				WHERE EXISTS (SELECT 1 FROM enroll_codes ec WHERE ec.hash = ?7 AND ec.used_at = ?6 AND ec.device_id = ?1)
				  AND EXISTS (SELECT 1 FROM enroll_serials es WHERE es.serial_hash = ?8 AND es.device_id = ?1)
				ON CONFLICT(id) DO UPDATE SET
					token_hash = excluded.token_hash,
					label = CASE WHEN excluded.label <> '' THEN excluded.label ELSE devices.label END,
					model = CASE WHEN excluded.model <> '' THEN excluded.model ELSE devices.model END,
					serial = excluded.serial,
					deployment_status = 'pending_deployment',
					updated_at = excluded.updated_at
				WHERE devices.order_id = ''
				  AND NOT EXISTS (SELECT 1 FROM device_assignments da WHERE da.device_id = devices.id AND da.released_at IS NULL)
				  AND devices.token_hash = ?9
				  AND EXISTS (SELECT 1 FROM enroll_codes ec WHERE ec.hash = ?7 AND ec.used_at = ?6 AND ec.device_id = devices.id)`,
				deviceId,
				tokenHash,
				finalLabel,
				finalModel,
				serial,
				now,
				codeHash,
				serialHash,
				expectedTokenHash,
			),
		);

		let results;
		try {
			results = await db.batch(statements);
		} catch (error) {
			// batch 是原子的：唯一约束冲突意味着整批回滚（装机码未消费、设备未被改动）。
			if (isSerialBindingConflict(error)) return fail("该 SN / 设备号正在并发绑定，本次未消耗装机码，请稍后重试", 409);
			return fail("装机服务暂不可用，请稍后重试", 503);
		}
		const claimChanges = Number(results?.[claimIndex]?.meta?.changes) || 0;
		const deviceChanges = Number(results?.[deviceIndex]?.meta?.changes) || 0;
		if (claimChanges !== 1) {
			if (!binding) await removeStraySerialBinding(db, { serialHash, deviceId });
			return explainFailedClaim(kv, db, { codeHash, serial, deviceId, now });
		}
		if (deviceChanges !== 1) {
			// 装机码已经核销但设备行没有按预期更新：不写 KV、不返回 token。
			return fail("设备凭据轮换未完成，请联系管理员核对后再试", 503);
		}
		// 提交后回读确认：D1 里必须同时是“本码已用给本设备”且“本设备 token_hash 已是新值、无占用”。
		try {
			const verifiedCode = await d1First(db, "SELECT used_at, device_id FROM enroll_codes WHERE hash = ?1", codeHash);
			const verifiedDevice = await d1First(db, "SELECT token_hash, order_id FROM devices WHERE id = ?1", deviceId);
			if (
				!verifiedCode ||
				Number(verifiedCode.used_at) !== now ||
				verifiedCode.device_id !== deviceId ||
				!verifiedDevice ||
				verifiedDevice.token_hash !== tokenHash ||
				String(verifiedDevice.order_id || "") !== ""
			) {
				return fail("设备凭据提交校验失败，请联系管理员核对后再试", 503);
			}
		} catch {
			return fail("装机服务暂不可用，请稍后重试", 503);
		}

		// —— KV 配套记录（均先于 dev:<id> 写入；任何失败都不能让新 token 生效）——
		const nextDev = {
			...(devRec && typeof devRec === "object" ? devRec : {}),
			tokenHash,
			orderId: devRec && typeof devRec.orderId === "string" ? devRec.orderId : "",
			serial,
			serialHash,
			model: finalModel,
			label: finalLabel,
			enrolledAt: now,
			tokenUpdatedAt: now,
		};
		if (hardwareUuidHash) nextDev.hardwareUuidHash = hardwareUuidHash;
		if (devRec && devRec.tokenHash) nextDev.tokenResetAt = now;
		else nextDev.tokenIssuedAt = now;

		const nextInventory = {
			...(invRec && typeof invRec === "object" ? invRec : {}),
			deviceId,
			deploymentStatus: "pending_deployment",
			serial,
			model: finalModel,
			label: finalLabel,
			enrolledAt: now,
			updatedAt: now,
		};
		if (hardwareUuidHash) nextInventory.hardwareUuidHash = hardwareUuidHash;

		const nextCodeMirror = {
			...(kvCode && typeof kvCode === "object" ? kvCode : codeMirrorRecord(codeHash, now, Number(codeRow.expires_at) || now + 30 * 60 * 1000, "")),
			usedAt: now,
			deviceId,
			serialHash,
		};
		// 保留签发时写入的字段，防止镜像被简化；不写 token / 密码。
		if (!nextCodeMirror.createdAt) nextCodeMirror.createdAt = now;
		if (!nextCodeMirror.expiresAt) nextCodeMirror.expiresAt = Number(codeRow.expires_at) || now + 30 * 60 * 1000;
		if (typeof nextCodeMirror.createdBy !== "string") nextCodeMirror.createdBy = "";

		let envelope;
		try {
			envelope = await encryptAdminPassword(env, deviceId, INITIAL_ADMIN_PASSWORD, now);
		} catch {
			return fail("管理员初始密码加密失败，装机报名暂不可用", 503);
		}

		try {
			// 1) 加密的管理员初始密码（只进专用受限 key，永不进 dev:/inventory/响应/日志）
			await kv.put(ADMIN_SEC_PREFIX + deviceId, JSON.stringify(envelope));
			// 2) 装机码 KV 镜像标记已用（权威仍是 D1）
			await kv.put(ENROLL_PREFIX + codeHash, JSON.stringify(nextCodeMirror), {
				expirationTtl: mirrorTtlSeconds(nextCodeMirror.expiresAt, now),
			});
			// 3) SN → deviceId 映射镜像
			await kv.put(SN_PREFIX + serialHash, deviceId);
			// 4) 设备台账（pending_deployment；重装后需管理员重新验收）
			await kv.put(INVENTORY_PREFIX + deviceId, JSON.stringify(nextInventory));
			// 5) 最后写设备鉴权记录：现有 /device/* 与 /lease 都读这里，这一步成功才算 token 真正生效。
			try {
				await kv.put(DEVICE_PREFIX + deviceId, JSON.stringify(nextDev));
			} catch {
				// 写失败可能是“其实写成功、响应丢了”：回读确认；确认已生效才允许返回 token。
				let landed = null;
				try {
					landed = await kvGetJson(kv, DEVICE_PREFIX + deviceId);
				} catch { landed = null; }
				if (!landed || landed.tokenHash !== tokenHash) {
					await rollbackD1Device(db, { deviceId, newTokenHash: tokenHash, previousRow });
					return fail("设备凭据保存未完成，请稍后重试", 503);
				}
			}
		} catch {
			await rollbackD1Device(db, { deviceId, newTokenHash: tokenHash, previousRow });
			return fail("设备凭据保存未完成，请稍后重试", 503);
		}

		// 设备索引只是加速表；写失败不影响已经生效的报名结果，下次同步会补。
		try {
			const { rememberDevice } = await import("./dev-index.js");
			await rememberDevice(kv, deviceId);
		} catch { /* non-critical */ }

		return reply({
			ok: true,
			deviceId,
			token,
			tokenUpdated: resolved.hadToken === true,
			credentialDelivery: "server-only",
		});
	}
	return fail("同 SN 报名发生并发冲突，请用新的装机码重试", 409);
}
