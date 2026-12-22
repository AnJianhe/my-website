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
 * - D1 是报名结果的唯一权威（2026-12-23 迁移）：同一个 D1 batch 里原子完成
 *   「SN 绑定 → 核销装机码 → devices upsert（token_hash/占用/台账）→ 报名 meta →
 *   管理员密码信封」。token 在 batch 提交的那一刻就生效（设备鉴权 D1 优先），
 *   不再以“KV `dev:<id>` 写成功”为前提。
 * - KV（`dev:` / `rent:inventory:` / `sn:` / `enroll:` / `sec:device-admin:`）只是
 *   **可选镜像**：D1 提交并回读校验成功后尽力写，失败/额度耗尽绝不影响报名结果；
 *   线上通过 `ctx.waitUntil` 异步执行，测试/无 ctx 环境 awaited 但逐个吞错。
 * - 管理员初始密码用 Worker secret `RENT_ADMIN_PASSWORD_KEY` 经 HKDF-SHA256 派生
 *   AES-256-GCM key 认证加密；信封写在 D1 `device_admin_credentials`（KV 仅镜像）。
 *   没有合格 secret 时报名与读取都 fail closed（503），绝不写明文。
 * - 旧数据兼容：D1 没有 token 或仍是迁移前镜像（meta.token_updated_at=0）时，鉴权与
 *   报名预检会回退读 KV `dev:`/`sn:`；D1 未绑定（本地/预览）仍全走原 KV 逻辑。
 * - 旧设备迁移缺口：`serial` 留空、id 又不是 SN 派生值的旧设备无法凭 SN 推断是不是
 *   同一台（禁止按 hostname 自动合并）。在未用管理员接口 `enroll-serial-bind` 显式登记
 *   SN→设备号 之前，只要还有这类**占用中**的旧设备，新设备报名会 fail closed 409；
 *   登记后该 SN 会解析到旧设备并走活跃订单拒绝。详见文档。
 */

import { DEVICE_AUTH_SCHEMA_STATEMENTS, readDeviceAdminEnvelope } from "./device-auth.js";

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
	...DEVICE_AUTH_SCHEMA_STATEMENTS,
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
	if (!kv || typeof kv.get !== "function") return null;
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

/**
 * 执行可选 KV 镜像：线上有 ctx.waitUntil 时异步跑（不等 KV，也不让它影响响应）；
 * 测试/无 ctx 环境 awaited，方便断言镜像结果；任务内部已经吞掉所有异常。
 */
async function scheduleMirror(env, task) {
	const running = Promise.resolve().then(task).catch(() => {});
	const ctx = env && env.ctx;
	if (ctx && typeof ctx.waitUntil === "function") {
		try {
			ctx.waitUntil(running);
			return;
		} catch {
			/* 落到 awaited 兜底 */
		}
	}
	await running;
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
 * D1 enroll_codes 是核销权威，KV 只保存哈希镜像（可选、best-effort）。D1 未绑定 /
 * D1 写失败一律 503；KV 未绑定或写失败（额度耗尽）**不**影响签发结果。
 *
 * 返回 { ok:true, codes:[...], code?:..., count, limit, ttlMinutes, expiresAt }
 * 或 { ok:false, status, error }。
 */
export async function issueEnrollCodes(env, { limit, ttlMinutes, createdBy } = {}) {
	const check = issueValidation({ limit, ttlMinutes });
	if (!check.ok) return { ok: false, status: 400, error: check.error };
	const kv = (env && env.STATS) || (env && env.KV) || null;
	const mirrorCapable = !!(kv && typeof kv.put === "function");
	if (!hasDb(env)) return { ok: false, status: 503, error: "服务端未绑定 D1，无法签发一次性装机码" };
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
	const mirrors = [];
	const cleanup = async () => {
		for (const item of created) {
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
				mirrors.push({ hash, record: codeMirrorRecord(hash, now, expiresAt, actor) });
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
		if (mirrorCapable) {
			// KV 镜像在 D1 已签发成功之后才跑；写失败（例如 KV 额度耗尽）不影响返回的装机码。
			await scheduleMirror(env, async () => {
				for (const mirror of mirrors) {
					try {
						await kv.put(ENROLL_PREFIX + mirror.hash, JSON.stringify(mirror.record), {
							expirationTtl: mirrorTtlSeconds(mirror.record.expiresAt, now),
						});
					} catch { /* best-effort mirror */ }
				}
			});
		}
		return result;
	} catch {
		await cleanup();
		return { ok: false, status: 503, error: "装机码签发未完成，请稍后重试" };
	}
}

/* ---------------- 管理员初始密码：受限读取 + 审计 ---------------- */

/**
 * 受保护管理员 GET 接口的实现：只在显式请求时解密并返回初始密码。
 * 信封以 D1 `device_admin_credentials` 为准（旧 KV `sec:device-admin:` 只在 D1 无行时兼容读取）；
 * 审计写入成功之前绝不返回明文；审计里不记录密码或密文。
 */
export async function revealDeviceAdminPassword(env, { deviceId, actor } = {}) {
	const kv = (env && env.STATS) || (env && env.KV) || null;
	if (!adminPasswordKeyConfigured(env)) return { ok: false, status: 503, error: "服务端未配置管理员密码加密密钥" };
	if (!hasDb(env)) return { ok: false, status: 503, error: "服务端未绑定 D1，无法记录敏感读取审计" };
	if (!deviceIdOk(deviceId)) return { ok: false, status: 400, error: "设备号格式不对" };
	const db = env.RENT_DB;
	try {
		await ensureEnrollSchema(db);
	} catch {
		return { ok: false, status: 503, error: "审计表初始化失败，已拒绝读取" };
	}
	const envelopeRead = await readDeviceAdminEnvelope(env, kv, deviceId);
	if (!envelopeRead.ok) return envelopeRead;
	const envelope = envelopeRead.envelope;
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
 * 返回 { ok:true, deviceId, binding, targetRow, devRec, invRec, hadToken, previousMeta, ... }
 * 或 { ok:false, status, error }。
 */
const LEGACY_UNMAPPED_MESSAGE = "存在尚未登记 SN 的占用中旧设备，无法确认本次报名是否与它同一台；请管理员先用 enroll-serial-bind 为旧设备登记 SN 绑定（或解除占用）后再报名";

async function resolveDevice(kv, db, { serial, serialHash }) {
	const derivedId = await deriveDeviceId(serial);
	const binding = await d1First(db, "SELECT serial_hash, serial, device_id FROM enroll_serials WHERE serial_hash = ?1", serialHash);
	const mapping = mappingDeviceId(await kvGetRaw(kv, SN_PREFIX + serialHash));
	if (mapping.invalid) return { ok: false, status: 409, error: "SN 映射记录损坏，请联系管理员核对后再试" };
	const serialRows = await d1All(
		db,
		"SELECT id, serial, order_id, token_hash, deployment_status, label, model, note, cost, acquired_at, expected_available_at, updated_at FROM devices WHERE serial <> ''",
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
			"SELECT id, serial, order_id, token_hash, deployment_status, label, model, note, cost, acquired_at, expected_available_at, updated_at FROM devices WHERE id = ?1",
			deviceId,
		);
	}
	if (targetRow) {
		if (!deviceIdOk(targetRow.id)) return { ok: false, status: 409, error: "D1 设备号不合规，请联系管理员核对" };
		if (targetRow.serial && normalizeSerial(targetRow.serial) !== serial) {
			return { ok: false, status: 409, error: "目标设备号已属于其他 SN，请联系管理员核对" };
		}
	}
	// 旧设备迁移缺口：早期手工建的设备 serial 留空、id 又不是 sn- 派生值，无法凭 SN 判断
	// 是不是同一台（禁止按 hostname 自动合并）。此时若还要新建一台设备，而 D1 里存在
	// 这类“占用中且未显式登记 SN 绑定”的旧设备，就 fail closed：不消费码、不轮换、
	// 不产生第二台设备。管理员用 enroll-serial-bind 显式登记后，该 SN 会解析到旧设备，
	// 由活跃订单检查拒绝；其他新机器也才能继续报名。
	if (!targetRow && !binding && !mapping.id) {
		const legacyActive = await d1First(
			db,
			`SELECT d.id FROM devices d
			 WHERE COALESCE(d.serial, '') = ''
			   AND (d.order_id <> '' OR EXISTS (SELECT 1 FROM device_assignments da WHERE da.device_id = d.id AND da.released_at IS NULL))
			   AND NOT EXISTS (SELECT 1 FROM enroll_serials es WHERE es.device_id = d.id)
			 LIMIT 1`,
		);
		if (legacyActive) return { ok: false, status: 409, error: LEGACY_UNMAPPED_MESSAGE };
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

	let previousMeta = null;
	if (targetRow) {
		try {
			previousMeta = await d1First(
				db,
				"SELECT hardware_uuid_hash, enrolled_at, token_updated_at, token_reset_at, token_issued_at FROM device_enroll_meta WHERE device_id = ?1",
				deviceId,
			);
		} catch {
			previousMeta = null;
		}
	}

	return {
		ok: true,
		deviceId,
		binding: binding || null,
		targetRow: targetRow || null,
		devRec,
		invRec,
		previousMeta: previousMeta || null,
		isNewDevice: !targetRow,
		hadToken: Boolean(
			(devRec && typeof devRec.tokenHash === "string" && devRec.tokenHash) ||
			(targetRow && typeof targetRow.token_hash === "string" && targetRow.token_hash),
		),
	};
}

/**
 * 本事务插入了 SN 绑定但装机码没核销成功（并发/占用/过期等）时，清掉这次插入的绑定。
 * 条件：没有其他已核销的装机码引用这个 SN（若别的请求已用我们的绑定成功，就不能删）。
 */
async function removeStraySerialBinding(db, { serialHash, deviceId }) {
	try {
		await d1Run(
			db,
			`DELETE FROM enroll_serials
			 WHERE serial_hash = ?1 AND device_id = ?2
			   AND NOT EXISTS (SELECT 1 FROM enroll_codes WHERE serial_hash = ?1 AND used_at > 0)`,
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
	// KV 只是可选镜像/旧记录兼容：D1 已提交并校验成功后，KV 未绑定或写失败都不影响报名结果。
	const kv = (env && (env.KV || env.STATS)) || null;
	if (!hasDb(env)) return fail("服务端未绑定 D1，装机报名暂不可用", 503);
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
	// KV 镜像只做额外防御：D1 说未用但 KV 已标记用/过期时也拒绝；KV 读失败/未绑定不阻断
	// D1 权威路径（D1 的 used_at/expires_at 已经校验过）。
	let kvCode = null;
	if (kv && typeof kv.get === "function") {
		try {
			kvCode = await kvGetJson(kv, ENROLL_PREFIX + codeHash);
		} catch {
			kvCode = null;
		}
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
		const { deviceId, binding, targetRow, devRec, invRec, previousMeta } = resolved;
		const previousRow = targetRow;
		// 乐观并发护栏：同一设备的 token_hash 必须仍是我们预检时看到的值。
		// 同 SN 两个不同装机码并发报名时，只有一个能轮换成功；另一个的码不被消费，可重试。
		const expectedTokenHash = previousRow ? String(previousRow.token_hash || "") : "";

		const token = randomHex(32);
		const tokenHash = await sha256Hex(token);
		const finalModel = model || (invRec && typeof invRec.model === "string" ? invRec.model : "") || (devRec && typeof devRec.model === "string" ? devRec.model : "") || (previousRow && typeof previousRow.model === "string" ? previousRow.model : "");
		const finalLabel = label || (invRec && typeof invRec.label === "string" ? invRec.label : "") || (devRec && typeof devRec.label === "string" ? devRec.label : "") || (previousRow && typeof previousRow.label === "string" ? previousRow.label : "");
		const finalHardwareUuidHash = hardwareUuidHash || (previousMeta && previousMeta.hardware_uuid_hash) || (devRec && devRec.hardwareUuidHash) || "";
		const tokenResetAt = resolved.hadToken ? now : Number(previousMeta?.token_reset_at) || 0;
		const tokenIssuedAt = resolved.hadToken ? Number(previousMeta?.token_issued_at) || 0 : now;
		// 台账旧字段（备注/成本/购入日期/预计可用）随 KV 旧台账带进 D1 devices，避免首次落 D1 时丢字段。
		const numOrNull = (value) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value));
		const inv = invRec && typeof invRec === "object" ? invRec : {};
		const carryNote = typeof inv.note === "string" ? inv.note : previousRow && typeof previousRow.note === "string" ? previousRow.note : "";
		const carryCost = inv.cost !== undefined ? numOrNull(inv.cost) : previousRow ? numOrNull(previousRow.cost) : null;
		const carryAcquiredAt = inv.acquiredAt !== undefined ? numOrNull(inv.acquiredAt) : previousRow ? numOrNull(previousRow.acquired_at) : null;
		const carryExpected = inv.expectedAvailableAt !== undefined ? numOrNull(inv.expectedAvailableAt) : previousRow ? numOrNull(previousRow.expected_available_at) : null;
		// 管理员初始密码信封在 batch 之前加密，并放进同一个 D1 事务：码核销、设备 token、meta、
		// 密码信封要么一起提交，要么一起回滚（不会出现码用了但密码/凭据只写了一半）。
		let envelope;
		try {
			envelope = await encryptAdminPassword(env, deviceId, INITIAL_ADMIN_PASSWORD, now);
		} catch {
			return fail("管理员初始密码加密失败，装机报名暂不可用", 503);
		}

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
				SELECT ?1, ?2, '', 0, ?3, ?4, ?5, ?10, ?11, ?12, 'pending_deployment', ?13, ?6
				WHERE EXISTS (SELECT 1 FROM enroll_codes ec WHERE ec.hash = ?7 AND ec.used_at = ?6 AND ec.device_id = ?1)
				  AND EXISTS (SELECT 1 FROM enroll_serials es WHERE es.serial_hash = ?8 AND es.device_id = ?1)
				ON CONFLICT(id) DO UPDATE SET
					token_hash = excluded.token_hash,
					label = CASE WHEN excluded.label <> '' THEN excluded.label ELSE devices.label END,
					model = CASE WHEN excluded.model <> '' THEN excluded.model ELSE devices.model END,
					serial = excluded.serial,
					note = CASE WHEN excluded.note <> '' THEN excluded.note ELSE devices.note END,
					cost = COALESCE(excluded.cost, devices.cost),
					acquired_at = COALESCE(excluded.acquired_at, devices.acquired_at),
					deployment_status = 'pending_deployment',
					expected_available_at = COALESCE(excluded.expected_available_at, devices.expected_available_at),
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
				carryNote,
				carryCost,
				carryAcquiredAt,
				carryExpected,
			),
		);
		const metaIndex = statements.length;
		// 报名 meta：与设备 token 同一事务；只有本事务核销的码 + 已写入的新 token_hash 才落。
		statements.push(
			statement(
				db,
				`INSERT INTO device_enroll_meta (device_id, hardware_uuid_hash, enrolled_at, token_updated_at, token_reset_at, token_issued_at)
				 SELECT ?1, ?2, ?3, ?3, ?4, ?5
				 WHERE EXISTS (SELECT 1 FROM enroll_codes ec WHERE ec.hash = ?6 AND ec.used_at = ?3 AND ec.device_id = ?1)
				   AND EXISTS (SELECT 1 FROM devices d WHERE d.id = ?1 AND d.token_hash = ?7)
				 ON CONFLICT(device_id) DO UPDATE SET
				   hardware_uuid_hash = excluded.hardware_uuid_hash,
				   enrolled_at = excluded.enrolled_at,
				   token_updated_at = excluded.token_updated_at,
				   token_reset_at = excluded.token_reset_at,
				   token_issued_at = excluded.token_issued_at
				 WHERE EXISTS (SELECT 1 FROM enroll_codes ec WHERE ec.hash = ?6 AND ec.used_at = ?3 AND ec.device_id = device_enroll_meta.device_id)
				   AND EXISTS (SELECT 1 FROM devices d WHERE d.id = device_enroll_meta.device_id AND d.token_hash = ?7)`,
				deviceId,
				finalHardwareUuidHash,
				now,
				tokenResetAt,
				tokenIssuedAt,
				codeHash,
				tokenHash,
			),
		);
		const credIndex = statements.length;
		// 管理员初始密码密文信封：AEAD 密文（无明文/无密钥），随报名同一事务写入；
		// 之后受保护 GET 先审计再解密，D1 有行时不再看 KV 旧信封。
		statements.push(
			statement(
				db,
				`INSERT INTO device_admin_credentials (device_id, envelope_json, created_at, updated_at)
				 SELECT ?1, ?2, ?3, ?3
				 WHERE EXISTS (SELECT 1 FROM enroll_codes ec WHERE ec.hash = ?4 AND ec.used_at = ?3 AND ec.device_id = ?1)
				   AND EXISTS (SELECT 1 FROM devices d WHERE d.id = ?1 AND d.token_hash = ?5)
				 ON CONFLICT(device_id) DO UPDATE SET
				   envelope_json = excluded.envelope_json,
				   updated_at = excluded.updated_at
				 WHERE EXISTS (SELECT 1 FROM enroll_codes ec WHERE ec.hash = ?4 AND ec.used_at = ?3 AND ec.device_id = device_admin_credentials.device_id)
				   AND EXISTS (SELECT 1 FROM devices d WHERE d.id = device_admin_credentials.device_id AND d.token_hash = ?5)`,
				deviceId,
				JSON.stringify(envelope),
				now,
				codeHash,
				tokenHash,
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
		const metaChanges = Number(results?.[metaIndex]?.meta?.changes) || 0;
		const credChanges = Number(results?.[credIndex]?.meta?.changes) || 0;
		if (claimChanges !== 1) {
			if (!binding) await removeStraySerialBinding(db, { serialHash, deviceId });
			return explainFailedClaim(kv, db, { codeHash, serial, deviceId, now });
		}
		if (deviceChanges !== 1 || metaChanges !== 1 || credChanges !== 1) {
			// 正常情况下四个条件更新在同一个事务里同时成立；这里只做防御，绝不返回 token。
			return fail("设备凭据或管理员密码记录未完整提交，请联系管理员核对后再试", 503);
		}
		// 提交后回读确认：D1 里必须同时是“本码已用给本设备”且“本设备 token_hash 已是新值、
		// 无占用”，并且 meta 与管理员密码信封都在。全部是 D1 内的一致性检查，与 KV 无关。
		try {
			const verifiedCode = await d1First(db, "SELECT used_at, device_id FROM enroll_codes WHERE hash = ?1", codeHash);
			const verifiedDevice = await d1First(db, "SELECT token_hash, order_id FROM devices WHERE id = ?1", deviceId);
			const verifiedMeta = await d1First(db, "SELECT token_updated_at FROM device_enroll_meta WHERE device_id = ?1", deviceId);
			const verifiedCred = await d1First(db, "SELECT envelope_json FROM device_admin_credentials WHERE device_id = ?1", deviceId);
			if (
				!verifiedCode ||
				Number(verifiedCode.used_at) !== now ||
				verifiedCode.device_id !== deviceId ||
				!verifiedDevice ||
				verifiedDevice.token_hash !== tokenHash ||
				String(verifiedDevice.order_id || "") !== "" ||
				!verifiedMeta ||
				Number(verifiedMeta.token_updated_at) !== now ||
				!verifiedCred ||
				verifiedCred.envelope_json !== JSON.stringify(envelope)
			) {
				return fail("设备凭据提交校验失败，请联系管理员核对后再试", 503);
			}
		} catch {
			return fail("装机服务暂不可用，请稍后重试", 503);
		}

		// —— D1 已经提交并校验成功；以下 KV 全是可选镜像，任何失败都不影响结果 ——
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
		if (finalHardwareUuidHash) nextDev.hardwareUuidHash = finalHardwareUuidHash;
		if (resolved.hadToken) nextDev.tokenResetAt = now;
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
		if (finalHardwareUuidHash) nextInventory.hardwareUuidHash = finalHardwareUuidHash;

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

		// KV 镜像按旧顺序写（sec → enroll → sn → inventory → dev 最后），每个独立吞错；
		// 线上用 ctx.waitUntil 异步跑，不阻塞响应，也不会因 KV 429/配额失败而改变报名结果。
		if (kv && typeof kv.put === "function") {
			await scheduleMirror(env, async () => {
				const writes = [
					// 1) 加密的管理员初始密码（只进专用受限 key，永不进 dev:/inventory/响应/日志）
					[ADMIN_SEC_PREFIX + deviceId, JSON.stringify(envelope), null],
					// 2) 装机码 KV 镜像标记已用（权威仍是 D1）
					[ENROLL_PREFIX + codeHash, JSON.stringify(nextCodeMirror), { expirationTtl: mirrorTtlSeconds(nextCodeMirror.expiresAt, now) }],
					// 3) SN → deviceId 映射镜像
					[SN_PREFIX + serialHash, deviceId, null],
					// 4) 设备台账（pending_deployment；重装后需管理员重新验收）
					[INVENTORY_PREFIX + deviceId, JSON.stringify(nextInventory), null],
					// 5) 设备鉴权镜像：D1 已是权威；这个键只给未迁移的旧读取方/备份用
					[DEVICE_PREFIX + deviceId, JSON.stringify(nextDev), null],
				];
				for (const [key, value, options] of writes) {
					try {
						if (options) await kv.put(key, value, options);
						else await kv.put(key, value);
					} catch { /* best-effort mirror */ }
				}
				// 设备索引只是加速表；写失败不影响已经生效的报名结果，下次同步会补。
				try {
					const { rememberDevice } = await import("./dev-index.js");
					await rememberDevice(kv, deviceId);
				} catch { /* non-critical */ }
			});
		}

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

/**
 * 管理员显式登记「旧设备号 ↔ SN」的永久绑定（D1 enroll_serials），用于迁移：
 * 早期手工建的设备（例如 id=mac601、serial 为空、id 不是 sn- 派生值）无法凭 SN 推断，
 * 禁止按 hostname 自动合并。管理员核实物理机器后调用本函数，之后：
 *   · 报名该 SN 会解析到旧设备号 → 若旧设备有活跃占用，走「活跃订单拒绝」409；
 *   · 旧设备空闲时报名会轮换它的 token（与正常重装一致），不会产生第二台设备；
 *   · 未登记的占用中旧设备会让新设备报名 fail closed 409（resolveDevice 的护栏）。
 * 只写 D1（enroll_serials + audit）；不写 devices、不写 KV、不改占用/凭据/订单。
 * 安全：只允许 admin；设备必须已存在于 D1；已有的不同 SN 绑定/同 SN 其他设备行一律 409。
 */
export async function bindLegacyDeviceSerial(env, { deviceId, serial, actor } = {}) {
	if (!hasDb(env)) return { ok: false, status: 503, error: "服务端未绑定 D1，无法登记 SN 绑定" };
	if (!deviceIdOk(deviceId)) return { ok: false, status: 400, error: "设备号格式不对" };
	const normalized = normalizeSerial(serial);
	if (!normalized) return { ok: false, status: 400, error: "serial 必须是 6–32 位字母数字（大小写、空格和连字符会被规范化）" };
	const db = env.RENT_DB;
	try {
		await ensureEnrollSchema(db);
	} catch {
		return { ok: false, status: 503, error: "装机码表初始化失败，请稍后重试" };
	}
	const now = Date.now();
	try {
		const row = await d1First(db, "SELECT id, serial, order_id FROM devices WHERE id = ?1", deviceId);
		if (!row) return { ok: false, status: 404, error: "D1 设备台账里没有这台设备，不能登记 SN 绑定" };
		if (typeof row.serial === "string" && row.serial.trim() && normalizeSerial(row.serial) !== normalized) {
			return { ok: false, status: 409, error: "设备台账里已有不同的 SN，请先人工核对，不能覆盖绑定" };
		}
		const serialHash = await sha256Hex(normalized);
		const bySerial = await d1First(db, "SELECT serial_hash, serial, device_id FROM enroll_serials WHERE serial_hash = ?1", serialHash);
		const byDevice = await d1First(db, "SELECT serial_hash, serial, device_id FROM enroll_serials WHERE device_id = ?1", deviceId);
		if (bySerial && bySerial.device_id !== deviceId) {
			return { ok: false, status: 409, error: "该 SN 已绑定到另一台设备，请先人工核对" };
		}
		if (byDevice && byDevice.serial_hash !== serialHash) {
			return { ok: false, status: 409, error: "这台设备已绑定到另一个 SN，请先人工核对" };
		}
		const sameSerialRows = (await d1All(db, "SELECT id, serial FROM devices WHERE serial <> ''")).filter(
			(item) => item.id !== deviceId && typeof item.serial === "string" && normalizeSerial(item.serial) === normalized,
		);
		if (sameSerialRows.length) return { ok: false, status: 409, error: "台账里已有其他设备登记了这个 SN，请先人工核对" };
		const hasActiveOrder = Boolean(typeof row.order_id === "string" && row.order_id);
		if (bySerial || byDevice) {
			return { ok: true, deviceId, duplicate: true, hasActiveOrder };
		}
		try {
			await db.batch([
				db
					.prepare("INSERT INTO enroll_serials (serial_hash, serial, device_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)")
					.bind(serialHash, normalized, deviceId, now),
				db
					.prepare("INSERT INTO audit (at, actor, action, order_id, device_id, detail_json) VALUES (?1, ?2, 'device_enroll_serial_bind', '', ?3, ?4)")
					.bind(now, cleanActor(actor), deviceId, JSON.stringify({ via: "enroll-serial-bind" })),
			]);
		} catch (error) {
			if (isUniqueConstraint(error)) {
				let raced = null;
				try {
					raced = await d1First(db, "SELECT serial_hash, device_id FROM enroll_serials WHERE serial_hash = ?1 OR device_id = ?2", serialHash, deviceId);
				} catch { raced = null; }
				if (raced && raced.device_id === deviceId && raced.serial_hash === serialHash) {
					return { ok: true, deviceId, duplicate: true, hasActiveOrder };
				}
				return { ok: false, status: 409, error: "SN 绑定发生并发冲突，请刷新后重试" };
			}
			throw error;
		}
		return { ok: true, deviceId, duplicate: false, hasActiveOrder };
	} catch {
		return { ok: false, status: 503, error: "SN 绑定登记未完成，请稍后重试" };
	}
}
