/**
 * 租赁设备控制台的专用鉴权与受控动作入口。
 *
 * 安全边界：
 * - 与设备 token、管理员 ADMIN_TOKEN 完全分离。环境未配置密码哈希/会话密钥时
 *   fail closed；密码只通过 HTTPS 请求体传入并立即哈希，不写入 KV、日志或 URL。
 * - 只返回白名单状态与受控动作，不返回设备 token hash、指标原文、订单联系人。
 * - 动作队列使用固定 allowlist。破坏性动作（cleanup_user_data / reinstall_tools /
 *   factory_reset）必须由 GUI 在设备本地再次显式确认后才可能执行，服务端不会直接
 *   执行任何动作。reinstall_tools 可带 selection（dsh/codex/claude/antigravity）。
 * - KV 是最终一致存储：失败限速、revision 并发、动作取消与执行结果之间都不是严格
 *   事务（详见 docs/rent-console-auth.md）。这里只用于低并发单设备管理，不宣称强一致。
 */

import { mergeDeviceHeartbeat, readDeviceHeartbeat } from "./heartbeat-d1.js";
import { readDeviceAuthState } from "./device-auth.js";

const SESSION_TTL_DEFAULT = 900;
const SESSION_TTL_MIN = 60;
const SESSION_TTL_MAX = 3600;
const MAX_BODY_BYTES = 8192;
const MAX_LOGIN_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const ACTION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESULT_CODE_RE = /^[a-z0-9_]{1,48}$/;
const CONFIG_PREFIX = "cfg:device:";
const FAIL_PREFIX = "cfg:fail:";
const AUDIT_PREFIX = "cfg:audit:";
const ACTIONS_PREFIX = "cfg:actions:";
const AUDIT_TTL_SECONDS = 60 * 60 * 24 * 90;

// 受控动作 allowlist。confirm 是“服务端二次确认口令”，不是认证凭据；真正的执行闸门是
// 设备本地显式确认（见原生 GUI）。口令会原样出现在文档与客户端常量中，切勿当作密码。
const ACTION_TYPES = Object.freeze({
	refresh_report: Object.freeze({ sensitive: false, confirm: null, ttlMs: 5 * 60 * 1000 }),
	cleanup_preview: Object.freeze({ sensitive: false, confirm: null, ttlMs: 5 * 60 * 1000 }),
	cleanup_user_data: Object.freeze({ sensitive: true, confirm: "CLEANUP_USER_DATA", ttlMs: 10 * 60 * 1000 }),
	// 离线重装可能持续数十分钟；TTL 必须长于真实执行时间，否则轮询会把进行中的动作标成过期。
	reinstall_tools: Object.freeze({ sensitive: true, confirm: "REINSTALL_TOOLS", ttlMs: 60 * 60 * 1000 }),
	// 从零重置含完整清理、离线重装、重建基线与凭据验证；更长 TTL 避免执行中途被过期。
	factory_reset: Object.freeze({ sensitive: true, confirm: "FACTORY_RESET_FROM_ZERO", ttlMs: 90 * 60 * 1000 }),
});
const REINSTALL_SELECTION = Object.freeze(["dsh", "codex", "claude", "antigravity"]);
const ACTION_STATUSES = new Set(["pending", "queued", "succeeded", "failed", "cancelled", "expired"]);
const MAX_ACTIONS_STORED = 20;
const MAX_ACTIVE_ACTIONS = 5;

const encoder = new TextEncoder();
const HEADERS = {
	"content-type": "application/json; charset=utf-8",
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
};

function reply(data, status = 200, extra = {}) {
	return new Response(JSON.stringify(data), { status, headers: { ...HEADERS, ...extra } });
}

function methodNotAllowed(allow) {
	return reply({ ok: false, error: "请求方法不支持" }, 405, { allow });
}

function bytesToB64url(bytes) {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64urlToBytes(value) {
	const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
	const binary = atob(padded);
	return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

async function sha256Hex(value) {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sameHex(left, right) {
	if (left.length !== right.length) return false;
	let diff = 0;
	for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
	return diff === 0;
}

function configured(env) {
	const hash = String(env?.RENT_CONFIG_PASSWORD_HASH || "").trim().toLowerCase();
	const secret = String(env?.RENT_CONFIG_SESSION_SECRET || "");
	if (!/^[a-f0-9]{64}$/.test(hash) || secret.length < 32) return { hash: "", secret: "" };
	return { hash, secret };
}

function sessionTtl(env) {
	const raw = Number(env?.RENT_CONFIG_SESSION_TTL_SECONDS);
	if (!Number.isInteger(raw)) return SESSION_TTL_DEFAULT;
	return Math.max(SESSION_TTL_MIN, Math.min(SESSION_TTL_MAX, raw));
}

async function signingKey(config) {
	// 换密码或换会话密钥都会让旧会话失效。
	return crypto.subtle.importKey(
		"raw",
		encoder.encode(config.secret + "\n" + config.hash),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

async function issueSession(config, deviceId, now) {
	const ttl = sessionTtl({ RENT_CONFIG_SESSION_TTL_SECONDS: config.ttl, RENT_CONFIG_PASSWORD_HASH: config.hash, RENT_CONFIG_SESSION_SECRET: config.secret });
	const payload = { sub: "rent-config", did: deviceId, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + ttl, sid: crypto.randomUUID() };
	const body = bytesToB64url(encoder.encode(JSON.stringify(payload)));
	const key = await signingKey(config);
	const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
	return { token: body + "." + bytesToB64url(new Uint8Array(signature)), expiresAt: payload.exp * 1000 };
}

async function verifySession(token, config, now) {
	if (typeof token !== "string" || token.length > 1600) return null;
	const parts = token.split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	let signature;
	let payload;
	try {
		signature = b64urlToBytes(parts[1]);
		payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
	} catch { return null; }
	const key = await signingKey(config);
	const valid = await crypto.subtle.verify("HMAC", key, signature, encoder.encode(parts[0]));
	if (!valid || payload?.sub !== "rent-config" || !DEVICE_ID_RE.test(payload?.did || "")) return null;
	if (!Number.isInteger(payload.exp) || payload.exp * 1000 <= now) return null;
	if (!Number.isInteger(payload.iat) || payload.iat > payload.exp || payload.exp - payload.iat > SESSION_TTL_MAX) return null;
	return payload;
}

/**
 * 读取有上限的请求体：先看 Content-Length，再流式计数，避免把超大请求整体读进内存。
 * 返回 { text } 或 { tooLarge: true }。
 */
async function readLimitedText(request, max) {
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > max) return { tooLarge: true };
	if (!request.body) return { text: "" };
	const reader = request.body.getReader();
	const chunks = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > max) {
				try { await reader.cancel(); } catch { /* 已关闭 */ }
				return { tooLarge: true };
			}
			chunks.push(value);
		}
	} finally {
		try { reader.releaseLock(); } catch { /* 已释放 */ }
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { text: new TextDecoder().decode(merged) };
}

async function jsonBody(request) {
	const raw = await readLimitedText(request, MAX_BODY_BYTES);
	if (raw.tooLarge) return { error: reply({ ok: false, error: "请求过大" }, 413) };
	try {
		const body = JSON.parse(raw.text);
		if (!body || typeof body !== "object" || Array.isArray(body)) return { error: reply({ ok: false, error: "请求格式错误" }, 400) };
		return { body };
	} catch { return { error: reply({ ok: false, error: "请求格式错误" }, 400) }; }
}

function clientIp(request) {
	// Cloudflare 会注入 cf-connecting-ip；不让客户端可伪造的请求头决定限速桶。
	const ip = String(request.headers.get("cf-connecting-ip") || "unknown").trim().slice(0, 128) || "unknown";
	return ip;
}

async function failBucket(request) {
	// 只存 IP 的 SHA-256，不在 KV key 里落原始 IP。
	return FAIL_PREFIX + await sha256Hex(clientIp(request));
}

function readFailState(raw, now) {
	let state = null;
	try { state = raw && JSON.parse(raw); } catch { state = null; }
	const resetAt = Number(state?.resetAt);
	const count = Number(state?.count);
	if (!Number.isFinite(resetAt) || resetAt <= now || resetAt > now + LOGIN_WINDOW_MS + 60_000 || !Number.isFinite(count) || count < 0) {
		return { count: 0, resetAt: now + LOGIN_WINDOW_MS };
	}
	return { count: Math.min(MAX_LOGIN_FAILURES, Math.floor(count)), resetAt: Math.floor(resetAt) };
}

async function writeAudit(kv, deviceId, entry) {
	const auditId = entry.at + "-" + crypto.randomUUID();
	await kv.put(AUDIT_PREFIX + deviceId + ":" + auditId, JSON.stringify(entry), { expirationTtl: AUDIT_TTL_SECONDS });
}

async function login(request, env, kv, config, now) {
	const parsed = await jsonBody(request);
	if (parsed.error) return parsed.error;
	const bucket = await failBucket(request);
	const state = readFailState(await kv.get(bucket), now);
	if (state.count >= MAX_LOGIN_FAILURES) {
		return reply({ ok: false, error: "尝试次数过多，请稍后再试", retryAfter: Math.max(1, Math.ceil((state.resetAt - now) / 1000)) }, 429, { "retry-after": String(Math.max(1, Math.ceil((state.resetAt - now) / 1000))) });
	}
	const password = typeof parsed.body.password === "string" ? parsed.body.password : "";
	const deviceId = typeof parsed.body.deviceId === "string" ? parsed.body.deviceId : "";
	const passwordHash = await sha256Hex(password);
	if (!password || !sameHex(passwordHash, config.hash)) {
		state.count = Math.min(MAX_LOGIN_FAILURES, state.count + 1);
		const ttl = Math.max(60, Math.ceil((state.resetAt - now) / 1000));
		await kv.put(bucket, JSON.stringify(state), { expirationTtl: ttl });
		return reply({ ok: false, error: "配置密码不正确" }, 401);
	}
	if (!DEVICE_ID_RE.test(deviceId)) return reply({ ok: false, error: "设备号格式不对" }, 400);
	// 设备是否已注册/token 是否下发：D1 优先（报名后的设备即使 KV 镜像缺失也算已注册），旧 KV 记录兼容。
	let deviceState = null;
	try { deviceState = await readDeviceAuthState(env, kv, deviceId); } catch { deviceState = null; }
	if (deviceState && !deviceState.ok && deviceState.status === 503) return reply({ ok: false, error: "设备配置暂不可读" }, 503);
	if (!deviceState || !deviceState.ok || !deviceState.rec || !deviceState.rec.tokenHash) {
		return reply({ ok: false, error: "设备未注册" }, 403);
	}
	// 成功登录后清掉失败桶。会话只在客户端内存，不写 cookie/localStorage。
	await kv.delete(bucket);
	const session = await issueSession({ ...config, ttl: String(sessionTtl(env)) }, deviceId, now);
	return reply({ ok: true, token: session.token, expiresAt: session.expiresAt, serverTime: now, deviceId });
}

async function requireSession(request, env, kv, deviceId, now) {
	const config = configured(env);
	if (!config.hash) return { error: reply({ ok: false, error: "配置入口未启用" }, 503) };
	const header = request.headers.get("authorization") || "";
	const match = /^Bearer\s+(.+)$/i.exec(header);
	const payload = match ? await verifySession(match[1].trim(), config, now) : null;
	if (!payload || payload.did !== deviceId) return { error: reply({ ok: false, error: "配置会话无效或已过期" }, 401) };
	return { payload };
}

function initialSettings() {
	return { reportIntervalSeconds: 300, displayName: "" };
}

function readSettings(raw) {
	const base = initialSettings();
	if (!raw || typeof raw !== "object") return { settings: base, revision: 0 };
	const revision = Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
	const saved = raw.settings && typeof raw.settings === "object" ? raw.settings : {};
	if (Number.isInteger(saved.reportIntervalSeconds) && saved.reportIntervalSeconds >= 60 && saved.reportIntervalSeconds <= 3600) base.reportIntervalSeconds = saved.reportIntervalSeconds;
	if (typeof saved.displayName === "string") base.displayName = saved.displayName.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 64);
	return { settings: base, revision };
}

function overview(rec, stored, now) {
	const settings = stored.settings;
	const heartbeatAt = Number(rec?.metrics?.at || rec?.lastSeenAt || rec?.heartbeatAt) || 0;
	const freshWithin = Math.max(60, settings.reportIntervalSeconds * 2.5) * 1000;
	return {
		ok: true,
		serverTime: now,
		device: {
			id: String(rec?.id || ""),
			agentVersion: typeof rec?.agentVersion === "string" ? rec.agentVersion.slice(0, 32) : "",
			heartbeatAt,
			heartbeatFresh: heartbeatAt > 0 && now - heartbeatAt <= freshWithin,
			hasActiveOrder: Boolean(rec?.orderId),
			rotatePending: Boolean(rec?.uuRotatePending),
		},
		settings,
		revision: stored.revision,
	};
}

async function getOverview(request, env, kv, config, now) {
	const url = new URL(request.url);
	const deviceId = url.searchParams.get("deviceId") || "";
	if (!DEVICE_ID_RE.test(deviceId)) return reply({ ok: false, error: "设备号格式不对" }, 400);
	const auth = await requireSession(request, env, kv, deviceId, now);
	if (auth.error) return auth.error;
	let stored;
	try {
		stored = readSettings(JSON.parse((await kv.get(CONFIG_PREFIX + deviceId)) || "null"));
	} catch { return reply({ ok: false, error: "设备配置暂不可读" }, 503); }
	let deviceState;
	try { deviceState = await readDeviceAuthState(env, kv, deviceId); } catch { return reply({ ok: false, error: "设备配置暂不可读" }, 503); }
	if (!deviceState.ok) return reply({ ok: false, error: deviceState.status === 503 ? "设备配置暂不可读" : "设备未注册" }, deviceState.status === 503 ? 503 : 404);
	let rec = deviceState.rec;
	if (!rec || typeof rec !== "object") return reply({ ok: false, error: "设备未注册" }, 404);
	// 心跳字段以 D1 为准；只有 D1 没有这台设备的心跳行时才沿用 KV 旧字段。
	const heartbeat = await readDeviceHeartbeat(env, deviceId);
	if (heartbeat) rec = mergeDeviceHeartbeat(rec, heartbeat);
	rec.id = deviceId;
	return reply(overview(rec, stored, now));
}

async function saveSettings(request, env, kv, now) {
	const parsed = await jsonBody(request);
	if (parsed.error) return parsed.error;
	const deviceId = typeof parsed.body.deviceId === "string" ? parsed.body.deviceId : "";
	if (!DEVICE_ID_RE.test(deviceId)) return reply({ ok: false, error: "设备号格式不对" }, 400);
	const auth = await requireSession(request, env, kv, deviceId, now);
	if (auth.error) return auth.error;
	// 必须带 revision：避免旧页面/旧客户端在不知情的情况下覆盖新配置。
	if (!Number.isInteger(parsed.body.revision) || parsed.body.revision < 0) return reply({ ok: false, error: "缺少配置版本" }, 400);
	const patch = parsed.body.settings;
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) return reply({ ok: false, error: "缺少设置" }, 400);
	const allowed = new Set(["reportIntervalSeconds", "displayName"]);
	const keys = Object.keys(patch);
	if (!keys.length || keys.some((key) => !allowed.has(key))) return reply({ ok: false, error: "包含不支持的设置项" }, 400);
	let raw;
	try { raw = JSON.parse((await kv.get(CONFIG_PREFIX + deviceId)) || "null"); } catch { return reply({ ok: false, error: "配置暂不可读" }, 503); }
	const current = readSettings(raw);
	if (parsed.body.revision !== current.revision) return reply({ ok: false, error: "配置已变化，请刷新后重试" }, 409);
	const next = { ...current.settings };
	if ("reportIntervalSeconds" in patch) {
		if (!Number.isInteger(patch.reportIntervalSeconds) || patch.reportIntervalSeconds < 60 || patch.reportIntervalSeconds > 3600) return reply({ ok: false, error: "上报间隔必须是 60–3600 秒的整数" }, 400);
		next.reportIntervalSeconds = patch.reportIntervalSeconds;
	}
	if ("displayName" in patch) {
		if (typeof patch.displayName !== "string" || patch.displayName.length > 64 || /[\u0000-\u001f\u007f]/.test(patch.displayName)) return reply({ ok: false, error: "设备名称不合法" }, 400);
		next.displayName = patch.displayName.trim();
	}
	const revision = current.revision + 1;
	await kv.put(CONFIG_PREFIX + deviceId, JSON.stringify({ settings: next, revision, updatedAt: now }));
	await writeAudit(kv, deviceId, { at: now, event: "settings_saved", changed: keys, revision });
	return reply({ ok: true, deviceId, settings: next, revision });
}

// ---------------------------------------------------------------------------
// 受控动作队列（仅记录意图 + 结果；Worker 本身不执行任何设备操作）
// ---------------------------------------------------------------------------

function isActiveAction(action) {
	return action.status === "pending" || action.status === "queued";
}

function readActionStore(raw) {
	if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) return { items: [] };
	const items = raw.items.filter((a) =>
		a && typeof a === "object"
		&& typeof a.id === "string" && ACTION_ID_RE.test(a.id)
		&& typeof a.type === "string" && Object.hasOwn(ACTION_TYPES, a.type)
		&& typeof a.status === "string" && ACTION_STATUSES.has(a.status));
	return { items: items.slice(-MAX_ACTIONS_STORED) };
}

function sortNewestFirst(items) {
	return items.slice().sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
}

function trimActions(items) {
	const active = items.filter(isActiveAction);
	const finished = sortNewestFirst(items.filter((a) => !isActiveAction(a))).slice(0, Math.max(0, MAX_ACTIONS_STORED - active.length));
	return [...active, ...finished].sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
}

function expireActions(store, now) {
	let changed = false;
	for (const action of store.items) {
		if (isActiveAction(action) && Number(action.expiresAt) <= now) {
			action.status = "expired";
			action.finishedAt = now;
			action.result = { code: "expired" };
			changed = true;
		}
	}
	return changed;
}

function normalizeSelection(value) {
	if (value === undefined) return { ok: true, selection: [...REINSTALL_SELECTION] };
	if (!Array.isArray(value) || value.length === 0 || value.length > REINSTALL_SELECTION.length) return { ok: false };
	const picked = new Set();
	for (const item of value) {
		if (typeof item !== "string" || !REINSTALL_SELECTION.includes(item)) return { ok: false };
		picked.add(item);
	}
	if (!picked.size) return { ok: false };
	return { ok: true, selection: REINSTALL_SELECTION.filter((id) => picked.has(id)) };
}

function publicAction(action) {
	const def = ACTION_TYPES[action.type] || {};
	const out = {
		id: action.id,
		type: action.type,
		status: action.status,
		createdAt: action.createdAt,
		expiresAt: action.expiresAt,
		sensitive: Boolean(def.sensitive),
	};
	if (action.confirmedAt) out.confirmedAt = action.confirmedAt;
	if (action.finishedAt) out.finishedAt = action.finishedAt;
	if (action.type === "reinstall_tools") {
		// 旧动作可能没有 selection 字段：一律回显为全部 AI 工具，保证新 GUI 可读。
		const selection = Array.isArray(action.selection) ? REINSTALL_SELECTION.filter((id) => action.selection.includes(id)) : [];
		out.selection = selection.length ? selection : [...REINSTALL_SELECTION];
	}
	if (action.result && typeof action.result === "object") {
		const result = {};
		if (typeof action.result.code === "string") result.code = action.result.code;
		if (Number.isInteger(action.result.exitCode)) result.exitCode = action.result.exitCode;
		if (Number.isInteger(action.result.count)) result.count = action.result.count;
		out.result = result;
	}
	// 待确认动作回显口令提示，方便 GUI 显示要求输入的文字；口令不是密码，真正的闸门在设备本地确认。
	if (action.status === "pending" && def.confirm) out.confirmHint = def.confirm;
	return out;
}

async function loadActions(kv, deviceId) {
	let store;
	try { store = readActionStore(JSON.parse((await kv.get(ACTIONS_PREFIX + deviceId)) || "null")); }
	catch { store = { items: [] }; }
	return store;
}

async function saveActions(kv, deviceId, store, now) {
	store.items = trimActions(store.items);
	await kv.put(ACTIONS_PREFIX + deviceId, JSON.stringify({ items: store.items, updatedAt: now }));
}

async function listActions(request, env, kv, now) {
	const url = new URL(request.url);
	const deviceId = url.searchParams.get("deviceId") || "";
	if (!DEVICE_ID_RE.test(deviceId)) return reply({ ok: false, error: "设备号格式不对" }, 400);
	const auth = await requireSession(request, env, kv, deviceId, now);
	if (auth.error) return auth.error;
	const store = await loadActions(kv, deviceId);
	if (expireActions(store, now)) {
		try { await saveActions(kv, deviceId, store, now); } catch { /* 过期标记持久化失败不阻塞读取 */ }
	}
	return reply({ ok: true, serverTime: now, actions: sortNewestFirst(store.items).map(publicAction) });
}

async function createAction(request, env, kv, now) {
	const parsed = await jsonBody(request);
	if (parsed.error) return parsed.error;
	const deviceId = typeof parsed.body.deviceId === "string" ? parsed.body.deviceId : "";
	if (!DEVICE_ID_RE.test(deviceId)) return reply({ ok: false, error: "设备号格式不对" }, 400);
	const auth = await requireSession(request, env, kv, deviceId, now);
	if (auth.error) return auth.error;
	const type = typeof parsed.body.type === "string" ? parsed.body.type : "";
	if (!Object.hasOwn(ACTION_TYPES, type)) return reply({ ok: false, error: "不支持的动作类型" }, 400);
	const def = ACTION_TYPES[type];
	let selection;
	if (type === "reinstall_tools") {
		const normalized = normalizeSelection(parsed.body.selection);
		if (!normalized.ok) return reply({ ok: false, error: "重装工具选择不合法（只接受 dsh/codex/claude/antigravity）" }, 400);
		selection = normalized.selection;
	} else if (parsed.body.selection !== undefined) {
		return reply({ ok: false, error: "该动作不接受 selection" }, 400);
	}
	const store = await loadActions(kv, deviceId);
	expireActions(store, now);
	const active = store.items.filter(isActiveAction);
	if (active.some((a) => a.type === type)) return reply({ ok: false, error: "已有同类待处理动作，请先完成或取消" }, 409);
	if (active.length >= MAX_ACTIVE_ACTIONS) return reply({ ok: false, error: "待处理动作过多，请先完成或取消" }, 429);
	const action = {
		id: crypto.randomUUID(),
		type,
		status: def.sensitive ? "pending" : "queued",
		createdAt: now,
		expiresAt: now + def.ttlMs,
	};
	if (!def.sensitive) action.confirmedAt = now;
	if (selection) action.selection = selection;
	store.items.push(action);
	await saveActions(kv, deviceId, store, now);
	await writeAudit(kv, deviceId, { at: now, event: "action_requested", actionId: action.id, type, status: action.status, ...(selection ? { selection } : {}) });
	return reply({ ok: true, action: publicAction(action) });
}

function parseActionId(value) {
	const id = typeof value === "string" ? value : "";
	return ACTION_ID_RE.test(id) ? id : "";
}

async function confirmAction(request, env, kv, now) {
	const parsed = await jsonBody(request);
	if (parsed.error) return parsed.error;
	const deviceId = typeof parsed.body.deviceId === "string" ? parsed.body.deviceId : "";
	if (!DEVICE_ID_RE.test(deviceId)) return reply({ ok: false, error: "设备号格式不对" }, 400);
	const auth = await requireSession(request, env, kv, deviceId, now);
	if (auth.error) return auth.error;
	const actionId = parseActionId(parsed.body.actionId);
	if (!actionId) return reply({ ok: false, error: "动作编号不合法" }, 400);
	const store = await loadActions(kv, deviceId);
	let expired = expireActions(store, now);
	const action = store.items.find((a) => a.id === actionId);
	if (!action) return reply({ ok: false, error: "动作不存在" }, 404);
	if (expired) await saveActions(kv, deviceId, store, now);
	if (action.status === "expired") return reply({ ok: false, error: "动作已过期，请重新发起" }, 409);
	if (action.status !== "pending") return reply({ ok: false, error: "动作已处理，无需重复确认" }, 409);
	const def = ACTION_TYPES[action.type];
	if (!def.sensitive || !def.confirm) return reply({ ok: false, error: "该动作无需二次确认" }, 400);
	const confirmation = typeof parsed.body.confirmation === "string" ? parsed.body.confirmation : "";
	if (confirmation !== def.confirm) return reply({ ok: false, error: "确认口令不正确" }, 400);
	action.status = "queued";
	action.confirmedAt = now;
	action.expiresAt = now + def.ttlMs;
	await saveActions(kv, deviceId, store, now);
	await writeAudit(kv, deviceId, { at: now, event: "action_confirmed", actionId: action.id, type: action.type });
	return reply({ ok: true, action: publicAction(action) });
}

async function recordActionResult(request, env, kv, now) {
	const parsed = await jsonBody(request);
	if (parsed.error) return parsed.error;
	const deviceId = typeof parsed.body.deviceId === "string" ? parsed.body.deviceId : "";
	if (!DEVICE_ID_RE.test(deviceId)) return reply({ ok: false, error: "设备号格式不对" }, 400);
	const auth = await requireSession(request, env, kv, deviceId, now);
	if (auth.error) return auth.error;
	const actionId = parseActionId(parsed.body.actionId);
	if (!actionId) return reply({ ok: false, error: "动作编号不合法" }, 400);
	const status = parsed.body.status;
	if (status !== "succeeded" && status !== "failed") return reply({ ok: false, error: "结果状态不合法" }, 400);
	const code = typeof parsed.body.code === "string" ? parsed.body.code : "";
	if (!RESULT_CODE_RE.test(code)) return reply({ ok: false, error: "结果代码不合法" }, 400);
	let exitCode;
	if (parsed.body.exitCode !== undefined) {
		if (!Number.isInteger(parsed.body.exitCode) || parsed.body.exitCode < -1 || parsed.body.exitCode > 255) return reply({ ok: false, error: "退出码不合法" }, 400);
		exitCode = parsed.body.exitCode;
	}
	let count;
	if (parsed.body.count !== undefined) {
		if (!Number.isInteger(parsed.body.count) || parsed.body.count < 0 || parsed.body.count > 100000) return reply({ ok: false, error: "计数不合法" }, 400);
		count = parsed.body.count;
	}
	const store = await loadActions(kv, deviceId);
	const action = store.items.find((a) => a.id === actionId);
	if (!action) return reply({ ok: false, error: "动作不存在" }, 404);
	// 幂等：崩溃重启/网络重试时重复上报结果，直接返回已记录状态，不覆盖。
	if (!isActiveAction(action)) return reply({ ok: true, action: publicAction(action), duplicate: true });
	if (action.status === "pending") return reply({ ok: false, error: "动作尚未批准，不能上报结果" }, 409);
	// 允许“取到后在有效期内执行、结果稍晚到达”；过期只阻止之后再被取走，不吞掉已经发生的执行结果。
	const result = { code };
	if (exitCode !== undefined) result.exitCode = exitCode;
	if (count !== undefined) result.count = count;
	action.status = status;
	action.finishedAt = now;
	action.result = result;
	await saveActions(kv, deviceId, store, now);
	await writeAudit(kv, deviceId, { at: now, event: "action_finished", actionId: action.id, type: action.type, status, code, ...(exitCode !== undefined ? { exitCode } : {}) });
	return reply({ ok: true, action: publicAction(action) });
}

async function cancelAction(request, env, kv, now) {
	const parsed = await jsonBody(request);
	if (parsed.error) return parsed.error;
	const deviceId = typeof parsed.body.deviceId === "string" ? parsed.body.deviceId : "";
	if (!DEVICE_ID_RE.test(deviceId)) return reply({ ok: false, error: "设备号格式不对" }, 400);
	const auth = await requireSession(request, env, kv, deviceId, now);
	if (auth.error) return auth.error;
	const actionId = parseActionId(parsed.body.actionId);
	if (!actionId) return reply({ ok: false, error: "动作编号不合法" }, 400);
	const store = await loadActions(kv, deviceId);
	let expired = expireActions(store, now);
	const action = store.items.find((a) => a.id === actionId);
	if (!action) return reply({ ok: false, error: "动作不存在" }, 404);
	if (!isActiveAction(action)) {
		if (expired) await saveActions(kv, deviceId, store, now);
		return reply({ ok: true, action: publicAction(action), duplicate: true });
	}
	action.status = "cancelled";
	action.finishedAt = now;
	action.result = { code: "cancelled_by_admin" };
	await saveActions(kv, deviceId, store, now);
	await writeAudit(kv, deviceId, { at: now, event: "action_cancelled", actionId: action.id, type: action.type });
	return reply({ ok: true, action: publicAction(action) });
}

export async function handleRentConfig(request, env, path) {
	const kv = env?.KV;
	if (!kv) return reply({ ok: false, error: "服务端未配置存储" }, 500);
	const config = configured(env);
	if (!config.hash) return reply({ ok: false, error: "配置入口未启用" }, 503);
	let protocol = "";
	try { protocol = new URL(request.url).protocol; } catch { return reply({ ok: false, error: "请求地址无效" }, 400); }
	if (protocol !== "https:") return reply({ ok: false, error: "配置接口必须通过 HTTPS 访问" }, 400);
	const now = Date.now();
	const method = request.method;
	switch (path) {
		case "/config/session":
			if (method !== "POST") return methodNotAllowed("POST");
			return login(request, env, kv, config, now);
		case "/config/overview":
			if (method !== "GET") return methodNotAllowed("GET");
			return getOverview(request, env, kv, config, now);
		case "/config/settings":
			if (method !== "POST") return methodNotAllowed("POST");
			return saveSettings(request, env, kv, now);
		case "/config/actions":
			if (method === "GET") return listActions(request, env, kv, now);
			if (method === "POST") return createAction(request, env, kv, now);
			return methodNotAllowed("GET, POST");
		case "/config/actions/confirm":
			if (method !== "POST") return methodNotAllowed("POST");
			return confirmAction(request, env, kv, now);
		case "/config/actions/result":
			if (method !== "POST") return methodNotAllowed("POST");
			return recordActionResult(request, env, kv, now);
		case "/config/actions/cancel":
			if (method !== "POST") return methodNotAllowed("POST");
			return cancelAction(request, env, kv, now);
		default:
			return reply({ ok: false, error: "接口不存在" }, 404);
	}
}

export const __configTest = { sha256Hex, configured, sessionTtl, readSettings, readActionStore, ACTION_TYPES };
