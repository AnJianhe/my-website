/**
 * 设备心跳 / 运行指标 / 风险 / 每日摘要 / 设备告警的 D1 存储。
 *
 * 背景：Cloudflare 免费 KV 每天只有 1000 次写入，设备每 5 分钟一次心跳原本要写
 * `dev:<设备号>` 和 `met:<设备号>:<日期>` 两条，是最大的剩余写入源。绑定 RENT_DB 时
 * 这些字段和记录改写到 D1；`dev:<设备号>` 只保留 tokenHash / orderId / assignments /
 * uuRotatePending 等鉴权与占用字段，心跳不再整条回写 KV。
 *
 * 一致性约定：
 *   · 写：有 RENT_DB 就只写 D1，绝不再双写 KV；没有 RENT_DB（本地/预览）仍走
 *     monitor.js / alert.js 的 KV 路径。
 *   · 读：有 D1 心跳行时以 D1 为准；没有心跳行（刚部署还没上报过的老设备）才读
 *     KV `dev:` 里的旧 lastSeenAt/metrics/risk/agentVersion 作为过渡兼容。
 *   · 表全部用 CREATE TABLE IF NOT EXISTS 幂等创建，不改 `devices` 旧表。
 */

import { beijingDay, computeHeartbeatUpdate, updateMetricDay } from "./monitor.js";

const RETENTION_MS = 60 * 60 * 24 * 200 * 1000;
const ESCALATION_TTL_MS = 60 * 60 * 3 * 1000;
const ALERT_DEDUPE_TTL_MS = 60 * 60 * 6 * 1000;

export const HEARTBEAT_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS device_heartbeats (
		device_id TEXT PRIMARY KEY,
		last_seen_at INTEGER NOT NULL DEFAULT 0,
		agent_version TEXT NOT NULL DEFAULT '',
		metrics_json TEXT NOT NULL DEFAULT '{}',
		risk_json TEXT NOT NULL DEFAULT '{}',
		cpu_streak INTEGER NOT NULL DEFAULT 0,
		last_net_tx REAL NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL DEFAULT 0
	)`,
	`CREATE TABLE IF NOT EXISTS device_metric_days (
		device_id TEXT NOT NULL,
		day TEXT NOT NULL,
		max_cpu REAL NOT NULL DEFAULT 0,
		total_tx REAL NOT NULL DEFAULT 0,
		reports INTEGER NOT NULL DEFAULT 0,
		rule_hits INTEGER NOT NULL DEFAULT 0,
		codes_json TEXT NOT NULL DEFAULT '[]',
		procs_json TEXT NOT NULL DEFAULT '[]',
		updated_at INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (device_id, day)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_device_metric_days_day ON device_metric_days(day)`,
	`CREATE TABLE IF NOT EXISTS device_alerts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		device_id TEXT NOT NULL,
		at INTEGER NOT NULL,
		level TEXT NOT NULL,
		codes_json TEXT NOT NULL DEFAULT '[]',
		detail_json TEXT NOT NULL DEFAULT '[]',
		created_at INTEGER NOT NULL DEFAULT 0
	)`,
	`CREATE INDEX IF NOT EXISTS idx_device_alerts_at ON device_alerts(at)`,
	`CREATE TABLE IF NOT EXISTS alert_dedupe (
		key TEXT PRIMARY KEY,
		expires_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS alert_escalations (
		id TEXT PRIMARY KEY,
		title TEXT NOT NULL,
		lines_json TEXT NOT NULL DEFAULT '[]',
		due_at INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS idx_alert_escalations_due ON alert_escalations(due_at)`,
];

const schemaReady = new WeakSet();

export function hasHeartbeatD1(env) {
	return !!(env && env.RENT_DB && typeof env.RENT_DB.prepare === "function");
}

/** 幂等建表：只建本模块自己的新表，不动旧表；每个 isolate 的 D1 绑定只执行一次。 */
export async function ensureHeartbeatSchema(env) {
	if (!hasHeartbeatD1(env)) throw new Error("D1 not bound");
	const db = env.RENT_DB;
	if (schemaReady.has(db)) return db;
	for (const sql of HEARTBEAT_SCHEMA_STATEMENTS) await db.prepare(sql).run();
	schemaReady.add(db);
	return db;
}

function parseJson(raw, fallback) {
	if (typeof raw !== "string" || !raw) return fallback;
	try {
		const value = JSON.parse(raw);
		return value === null || value === undefined ? fallback : value;
	} catch {
		return fallback;
	}
}

function asNumber(value, fallback = 0) {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function rowToHeartbeat(row) {
	if (!row || typeof row !== "object") return null;
	const metrics = parseJson(row.metrics_json, {});
	const risk = parseJson(row.risk_json, {});
	return {
		lastSeenAt: asNumber(row.last_seen_at, 0),
		agentVersion: typeof row.agent_version === "string" ? row.agent_version : "",
		metrics: metrics && typeof metrics === "object" && !Array.isArray(metrics) ? metrics : {},
		risk: risk && typeof risk === "object" && !Array.isArray(risk) ? risk : {},
		cpuStreak: asNumber(row.cpu_streak, 0),
		lastNetTx: asNumber(row.last_net_tx, 0),
	};
}

/**
 * 把 D1 心跳行叠加到 KV 设备记录（只覆盖心跳拥有的字段，不动 tokenHash/orderId/
 * assignments/uuRotatePending 等 KV 字段）。heartbeat 为 null 时原样返回。
 */
export function mergeDeviceHeartbeat(rec, heartbeat) {
	if (!heartbeat) return rec;
	const base = rec && typeof rec === "object" && !Array.isArray(rec) ? rec : {};
	const merged = { ...base };
	merged.lastSeenAt = heartbeat.lastSeenAt;
	merged.metrics = heartbeat.metrics;
	merged.risk = heartbeat.risk;
	merged.cpuStreak = heartbeat.cpuStreak;
	merged.lastNetTx = heartbeat.lastNetTx;
	if (heartbeat.agentVersion) merged.agentVersion = heartbeat.agentVersion;
	return merged;
}

/** 读单台设备的 D1 心跳；读不到/未建表/出错返回 null（调用方退回 KV 旧字段）。 */
export async function readDeviceHeartbeat(env, deviceId) {
	if (!hasHeartbeatD1(env) || typeof deviceId !== "string" || !deviceId) return null;
	try {
		const db = await ensureHeartbeatSchema(env);
		const row = await db
			.prepare("SELECT device_id, last_seen_at, agent_version, metrics_json, risk_json, cpu_streak, last_net_tx FROM device_heartbeats WHERE device_id = ?1")
			.bind(deviceId)
			.first();
		return row ? rowToHeartbeat(row) : null;
	} catch {
		return null;
	}
}

/** 读全部 D1 心跳（管理后台设备列表、离线巡夜等一次查询）；出错返回 null。 */
export async function readAllDeviceHeartbeats(env) {
	if (!hasHeartbeatD1(env)) return null;
	try {
		const db = await ensureHeartbeatSchema(env);
		const rows = (await db
			.prepare("SELECT device_id, last_seen_at, agent_version, metrics_json, risk_json, cpu_streak, last_net_tx FROM device_heartbeats")
			.all())?.results || [];
		const map = new Map();
		for (const row of rows) {
			const id = String(row?.device_id || "");
			if (id) map.set(id, rowToHeartbeat(row));
		}
		return map;
	} catch {
		return null;
	}
}

/** 读 D1 devices 的占用关系（离线巡夜判断机器「该不该在线」用）；出错返回 null。 */
export async function readDeviceOwnersD1(env, limit = 200) {
	if (!hasHeartbeatD1(env)) return null;
	try {
		const db = await ensureHeartbeatSchema(env);
		const rows = (await db
			.prepare("SELECT id, order_id FROM devices ORDER BY id LIMIT ?1")
			.bind(Math.max(1, Math.min(500, Number(limit) || 200)))
			.all())?.results || [];
		const map = new Map();
		for (const row of rows) {
			const id = String(row?.id || "");
			if (id) map.set(id, typeof row.order_id === "string" ? row.order_id : "");
		}
		return map;
	} catch {
		return null;
	}
}

/**
 * 记录一次设备上报：心跳快照 + 每日摘要，在一个 D1 batch 里原子提交。
 *
 * fallback 是调用方刚读到的 KV `dev:` 记录：仅在 D1 还没有这台设备的心跳行时，用来
 * 延续旧 cpuStreak / lastNetTx / agentVersion（避免迁移后的第一拍丢掉连续高 CPU 判定）。
 * 只要 D1 已有心跳行，就以 D1 为准，不再看 KV 的旧心跳字段。
 */
export async function recordMetricsD1(env, deviceId, metrics, agentVersion, fallback = null, now = Date.now()) {
	const db = await ensureHeartbeatSchema(env);
	const existingRow = await db
		.prepare("SELECT device_id, last_seen_at, agent_version, metrics_json, risk_json, cpu_streak, last_net_tx FROM device_heartbeats WHERE device_id = ?1")
		.bind(deviceId)
		.first();
	const existing = existingRow ? rowToHeartbeat(existingRow) : null;
	const prev = existing || {
		cpuStreak: asNumber(fallback?.cpuStreak, 0),
		lastNetTx: asNumber(fallback?.lastNetTx, 0),
		agentVersion: typeof fallback?.agentVersion === "string" ? fallback.agentVersion : "",
	};
	const { verdict, next, prevTx, curTx } = computeHeartbeatUpdate(prev, metrics, agentVersion, now);

	const dayKey = beijingDay(now);
	const dayRow = await db
		.prepare("SELECT device_id, day, max_cpu, total_tx, reports, rule_hits, codes_json, procs_json, updated_at FROM device_metric_days WHERE device_id = ?1 AND day = ?2")
		.bind(deviceId, dayKey)
		.first();
	let day = null;
	if (dayRow) {
		const codes = parseJson(dayRow.codes_json, []);
		const procs = parseJson(dayRow.procs_json, []);
		day = {
			deviceId: String(dayRow.device_id || deviceId),
			day: String(dayRow.day || dayKey),
			maxCpu: asNumber(dayRow.max_cpu, 0),
			totalTx: asNumber(dayRow.total_tx, 0),
			reports: asNumber(dayRow.reports, 0),
			ruleHits: asNumber(dayRow.rule_hits, 0),
			codes: Array.isArray(codes) ? codes : [],
			procs: Array.isArray(procs) ? procs : [],
			updatedAt: asNumber(dayRow.updated_at, 0),
		};
	}
	day = updateMetricDay(day, deviceId, metrics, verdict, prevTx, curTx, now);

	await db.batch([
		db
			.prepare(
				`INSERT INTO device_heartbeats (device_id, last_seen_at, agent_version, metrics_json, risk_json, cpu_streak, last_net_tx, updated_at)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
				 ON CONFLICT(device_id) DO UPDATE SET
					last_seen_at = excluded.last_seen_at,
					agent_version = excluded.agent_version,
					metrics_json = excluded.metrics_json,
					risk_json = excluded.risk_json,
					cpu_streak = excluded.cpu_streak,
					last_net_tx = excluded.last_net_tx,
					updated_at = excluded.updated_at`,
			)
			.bind(
				deviceId,
				next.lastSeenAt,
				typeof next.agentVersion === "string" ? next.agentVersion : "",
				JSON.stringify(next.metrics),
				JSON.stringify(next.risk),
				next.cpuStreak,
				next.lastNetTx,
				now,
			),
		db
			.prepare(
				`INSERT INTO device_metric_days (device_id, day, max_cpu, total_tx, reports, rule_hits, codes_json, procs_json, updated_at)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
				 ON CONFLICT(device_id, day) DO UPDATE SET
					max_cpu = excluded.max_cpu,
					total_tx = excluded.total_tx,
					reports = excluded.reports,
					rule_hits = excluded.rule_hits,
					codes_json = excluded.codes_json,
					procs_json = excluded.procs_json,
					updated_at = excluded.updated_at`,
			)
			.bind(
				deviceId,
				day.day,
				day.maxCpu,
				day.totalTx,
				day.reports,
				day.ruleHits,
				JSON.stringify(day.codes),
				JSON.stringify(day.procs),
				day.updatedAt,
			),
	]);

	if (verdict.level === "ok") return { risk: next.risk, alert: null };
	return { risk: next.risk, alert: { deviceId, level: verdict.level, codes: verdict.codes, detail: verdict.detail } };
}

/* ---------------- 设备告警记录 / 去重 / P1 升级 ---------------- */

/** 写一条设备风险告警记录（替代 KV alt:<设备>:<at>，保留 200 天）。 */
export async function recordDeviceAlertD1(env, alert, at = Date.now()) {
	const db = await ensureHeartbeatSchema(env);
	const deviceId = String(alert?.deviceId || "");
	const level = ["P0", "P1", "P2"].includes(alert?.level) ? alert.level : "P2";
	const codes = Array.isArray(alert?.codes) ? alert.codes.map((code) => String(code)) : [];
	const detail = Array.isArray(alert?.detail) ? alert.detail.map((line) => String(line)) : [];
	await db
		.prepare("INSERT INTO device_alerts (device_id, at, level, codes_json, detail_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
		.bind(deviceId, at, level, JSON.stringify(codes), JSON.stringify(detail), at)
		.run();
	return { ok: true };
}

/** 读最近的设备风险告警（管理后台 /alerts）；出错返回 null。 */
export async function listDeviceAlertsD1(env, limit = 100) {
	if (!hasHeartbeatD1(env)) return null;
	try {
		const db = await ensureHeartbeatSchema(env);
		const rows = (await db
			.prepare("SELECT device_id, at, level, codes_json, detail_json FROM device_alerts ORDER BY at DESC, id DESC LIMIT ?1")
			.bind(Math.max(1, Math.min(500, Number(limit) || 100)))
			.all())?.results || [];
		return rows.map((row) => {
			const codes = parseJson(row.codes_json, []);
			const detail = parseJson(row.detail_json, []);
			return {
				deviceId: String(row.device_id || ""),
				level: String(row.level || ""),
				codes: Array.isArray(codes) ? codes : [],
				detail: Array.isArray(detail) ? detail : [],
				at: asNumber(row.at, 0),
			};
		});
	} catch {
		return null;
	}
}

/** 原子抢占一个去重窗口（替代 KV ald:/offline: 标记）。返回 true 表示本窗口第一次命中。 */
export async function claimAlertDedupeD1(env, key, ttlMs = ALERT_DEDUPE_TTL_MS, now = Date.now()) {
	const db = await ensureHeartbeatSchema(env);
	const info = await db
		.prepare(
			`INSERT INTO alert_dedupe (key, expires_at) VALUES (?1, ?2)
			 ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at
			 WHERE alert_dedupe.expires_at <= ?3`,
		)
		.bind(key, now + ttlMs, now)
		.run();
	return (Number(info?.meta?.changes) || 0) > 0;
}

/** 登记一条 P1 待升级记录（替代 KV esc:*，3 小时 TTL）。 */
export async function scheduleAlertEscalationD1(env, { title, lines, dueAt, now = Date.now() } = {}) {
	const db = await ensureHeartbeatSchema(env);
	const id = "esc:" + now + ":" + Math.random().toString(36).slice(2, 8);
	const safeLines = Array.isArray(lines) ? lines.slice(0, 6).map((line) => String(line)) : [];
	await db
		.prepare("INSERT INTO alert_escalations (id, title, lines_json, due_at, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
		.bind(id, String(title || ""), JSON.stringify(safeLines), Number(dueAt) || now, now, now + ESCALATION_TTL_MS)
		.run();
	return id;
}

/** 读待检查的升级记录（包括还没到点的，保持与 KV 版相同的 checked 语义）。 */
export async function listAlertEscalationsD1(env, limit = 100) {
	const db = await ensureHeartbeatSchema(env);
	const rows = (await db
		.prepare("SELECT id, title, lines_json, due_at, created_at, expires_at FROM alert_escalations ORDER BY created_at ASC, id ASC LIMIT ?1")
		.bind(Math.max(1, Math.min(500, Number(limit) || 100)))
		.all())?.results || [];
	return rows.map((row) => {
		const lines = parseJson(row.lines_json, []);
		return {
			id: String(row.id || ""),
			title: String(row.title || ""),
			lines: Array.isArray(lines) ? lines : [],
			dueAt: asNumber(row.due_at, 0),
			createdAt: asNumber(row.created_at, 0),
			expiresAt: asNumber(row.expires_at, 0),
		};
	});
}

export async function deleteAlertEscalationD1(env, id) {
	const db = await ensureHeartbeatSchema(env);
	await db.prepare("DELETE FROM alert_escalations WHERE id = ?1").bind(String(id)).run();
}

/**
 * 清理过期数据：每日摘要 / 告警记录超过 200 天、去重窗口与升级记录到期后删除。
 * 由 15 分钟一次的 escalateAlerts 在 D1 路径顺带执行，保持与 KV TTL 相同的保留口径。
 */
export async function pruneHeartbeatHistoryD1(env, now = Date.now()) {
	const db = await ensureHeartbeatSchema(env);
	const dayCutoff = beijingDay(now - RETENTION_MS);
	const atCutoff = now - RETENTION_MS;
	await db.batch([
		db.prepare("DELETE FROM alert_dedupe WHERE expires_at <= ?1").bind(now),
		db.prepare("DELETE FROM alert_escalations WHERE expires_at <= ?1").bind(now),
		db.prepare("DELETE FROM device_alerts WHERE at < ?1").bind(atCutoff),
		db.prepare("DELETE FROM device_metric_days WHERE day < ?1").bind(dayCutoff),
	]);
}
