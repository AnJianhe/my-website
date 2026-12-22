/**
 * 一次性「定时交付邮件」：按 D1 `scheduled_delivery_emails` 里的排期，在到期后发送
 * 正常的交付凭据邮件（复用 notify.js 的 sendDeliveryCodeMail 模板）。
 *
 * 设计约束（窄口、一次性、宁可少发不可重发）：
 *   · 没有公开 HTTP 入口；只有 owner 通过 D1 插入行，cron 每 15 分钟检查一次（worker/index.js）。
 *   · 每个排期行只尝试一次：先用带条件的 UPDATE（status='pending'）原子抢占为 sending，
 *     抢到的那次调用才可能发信；发信后无论结果如何都不会自动回到 pending。
 *     发信异常/超时/进程崩溃时可能没发出去，但不重试（at-most-once）。
 *   · 到点窗口：due_at <= now <= due_at + 60 分钟宽限。cron 每 15 分钟一次，允许 Cloudflare
 *     延迟或漏掉几个 slot；超过宽限期的旧排期只标 failed（expired_grace），绝不补发。
 *   · 每次发信前从 KV 重新读 `ord:<order_id>`（当前订单为准，轮换后的 RustDesk 验证码生效），
 *     并检查订单仍有效：16 位十六进制订单号、JSON 里 id 一致、status=paid、未终结、
 *     已交付（deliveryState=done）、未过期（expiresAt > now）、有邮箱、有可用凭据。
 *   · 附言（note）只作为纯文本追加，由 sendDeliveryCodeMail 做清洗和 500 字符上限。
 *   · 日志只记聚合计数，不记收件人、订单号、凭据、邮件正文或上游响应；last_error 只存
 *     下面这些固定短码（以及 `mail_http_<三位状态码>`），不含客户/凭据信息。
 *   · 不改订单、不发 KV 写、不写其它表。发信结果只落在排期行上。
 *
 * 状态：pending → sending → sent / failed。sending 表示「已抢占、结果可能不确定」，
 * 不会自动重试；人工核对后可另行插入新行显式重排（需自行确认上一封确实没发出去）。
 */
import { sendDeliveryCodeMail } from "./notify.js";
import { rustdeskConfigured } from "./rustdesk.js";

/** 到点后的宽限期：60 分钟（cron 每 15 分钟一次，允许最多延迟 4 个 slot）。 */
export const SCHEDULED_DELIVERY_GRACE_MS = 60 * 60 * 1000;
/** 单次 cron 最多处理多少条到期排期，避免一个坏批量拖慢其它 cron 任务。 */
export const SCHEDULED_DELIVERY_BATCH = 10;

const ORDER_ID_RE = /^[a-f0-9]{16}$/;

export const SCHEDULED_DELIVERY_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS scheduled_delivery_emails (
		id TEXT PRIMARY KEY,
		order_id TEXT NOT NULL,
		due_at INTEGER NOT NULL,
		status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
		attempts INTEGER NOT NULL DEFAULT 0,
		claimed_at INTEGER,
		sent_at INTEGER,
		last_error TEXT,
		note TEXT
	)`,
	`CREATE INDEX IF NOT EXISTS idx_scheduled_delivery_emails_due ON scheduled_delivery_emails(status, due_at)`,
];

const schemaReady = new WeakSet();

export function hasScheduledDeliveryD1(env) {
	return !!(env && env.RENT_DB && typeof env.RENT_DB.prepare === "function");
}

/** 幂等建表：只建本模块自己的新表，不动旧表；每个 isolate 的 D1 绑定只跑一次。 */
export async function ensureScheduledDeliverySchema(env) {
	if (!hasScheduledDeliveryD1(env)) throw new Error("D1 not bound");
	const db = env.RENT_DB;
	if (schemaReady.has(db)) return db;
	for (const sql of SCHEDULED_DELIVERY_SCHEMA_STATEMENTS) await db.prepare(sql).run();
	schemaReady.add(db);
	return db;
}

/** 把 sendDeliveryCodeMail 的返回原因映射成固定短码，绝不把上游响应正文写进 D1。 */
function mailFailureCode(result) {
	const reason = result && typeof result.reason === "string" ? result.reason : "";
	if (reason === "未配置发信服务") return "mail_not_configured";
	if (reason === "订单没有邮箱") return "order_no_email";
	if (reason === "缺少交付凭据") return "order_missing_credentials";
	if (/^HTTP \d{3}$/.test(reason)) return "mail_http_" + reason.slice(5);
	if (reason === "网络异常") return "mail_network_error";
	return "mail_failed";
}

/** 与管理员重发/交付路由相同的终结判定：已退款、已结束、凭据已撤销或已释放（非滞留释放）。 */
function isTerminalOrder(order) {
	if (order.refundedAt || order.finishedAt || order.credentialsRevokedAt) return true;
	if (order.releasedAt) {
		const holdRelease = order.holdReleasedAt && order.releasedAt === order.holdReleasedAt && !order.holdReleaseClearedAt;
		if (!holdRelease) return true;
	}
	return false;
}

/** 订单侧的只读校验；返回空串表示可以按当前凭据发信，否则返回非敏感短码。 */
function validateOrderForScheduledMail(order, now) {
	if (order.status !== "paid") return "order_not_paid";
	if (isTerminalOrder(order)) return "order_terminated";
	if (order.deliveryState !== "done") return "order_not_delivered";
	const expiresAt = Number(order.expiresAt);
	if (!Number.isFinite(expiresAt) || expiresAt <= now) return "order_expired";
	if (typeof order.email !== "string" || !order.email.trim()) return "order_no_email";
	const assistId = typeof order.uuAssistId === "string" && order.uuAssistId ? order.uuAssistId : order.uuCode;
	const hasUu = typeof assistId === "string" && assistId !== "" && typeof order.uuPass === "string" && order.uuPass !== "";
	if (!rustdeskConfigured(order) && !hasUu) return "order_missing_credentials";
	return "";
}

/** 已抢占（status='sending'）的一行：校验、发信、落终态。内部所有异常都吞成 failed 短码。 */
async function processClaimedRow(env, db, kv, row, now, summary) {
	const id = typeof row.id === "string" ? row.id : "";
	const orderId = typeof row.order_id === "string" ? row.order_id : "";
	const dueAt = Number(row.due_at);
	if (!id) {
		summary.failed++;
		return;
	}

	const markFailed = async (code, { expired = false } = {}) => {
		summary.failed++;
		if (expired) summary.expired++;
		try {
			await db
				.prepare("UPDATE scheduled_delivery_emails SET status = 'failed', last_error = ?1 WHERE id = ?2 AND status = 'sending'")
				.bind(code, id)
				.run();
		} catch {
			summary.stateErrors++;
			console.error("scheduled delivery: failed-state write error");
		}
	};

	const markSent = async () => {
		summary.sent++;
		try {
			await db
				.prepare("UPDATE scheduled_delivery_emails SET status = 'sent', sent_at = ?1, last_error = NULL WHERE id = ?2 AND status = 'sending'")
				.bind(now, id)
				.run();
		} catch {
			// 信已经发出去了：行留在 sending 表示「结果不确定但绝不自动重试」。
			summary.stateErrors++;
			console.error("scheduled delivery: sent-state write error");
		}
	};

	// 抢占后再复核时间窗口（防止时钟/注入时间异常；过期不补发）。
	if (!Number.isFinite(dueAt) || !Number.isFinite(now) || now < dueAt) return markFailed("bad_due");
	if (now > dueAt + SCHEDULED_DELIVERY_GRACE_MS) return markFailed("expired_grace", { expired: true });
	if (!ORDER_ID_RE.test(orderId)) return markFailed("order_id_invalid");

	let raw;
	try {
		raw = await kv.get("ord:" + orderId);
	} catch {
		return markFailed("order_read_failed");
	}
	if (raw === null || raw === undefined || raw === "") return markFailed("order_missing");

	let order;
	try {
		order = JSON.parse(raw);
	} catch {
		return markFailed("order_invalid");
	}
	if (!order || typeof order !== "object" || Array.isArray(order)) return markFailed("order_invalid");
	if (order.id !== orderId) return markFailed("order_mismatch");
	const invalid = validateOrderForScheduledMail(order, now);
	if (invalid) return markFailed(invalid);

	// 与正常自动交付邮件一致：RustDesk 订单用当前订单里的 RustDesk 凭据，不附旧 UU 备用段；
	// 旧 UU 订单才传 UU 协助 ID/验证码。凭据每次都从刚读到的订单取，不落排期表。
	const credentials = rustdeskConfigured(order)
		? {}
		: { assistId: order.uuAssistId || order.uuCode, code: order.uuPass };

	let result;
	try {
		result = await sendDeliveryCodeMail(env, order, credentials, { note: row.note });
	} catch {
		return markFailed("mail_exception");
	}
	if (result && result.sent === true) return markSent();
	return markFailed(mailFailureCode(result));
}

/**
 * 处理当前到期的排期行（由 cron 每 15 分钟调用一次）。
 *
 * `now` 可注入（默认 Date.now()）；返回聚合计数：
 *   { checked, claimed, sent, failed, expired, stateErrors }
 * `sent` 表示上游已接受；若随后写 D1 失败，`stateErrors` +1 且行保持 sending，不会重发。
 */
export async function runScheduledDeliveryEmails(env, { now = Date.now() } = {}) {
	const summary = { checked: 0, claimed: 0, sent: 0, failed: 0, expired: 0, stateErrors: 0 };
	if (!hasScheduledDeliveryD1(env)) return summary;
	const kv = env.KV || env.STATS;
	if (!kv || typeof kv.get !== "function") {
		console.error("scheduled delivery: KV not bound");
		return summary;
	}

	let db;
	try {
		db = await ensureScheduledDeliverySchema(env);
	} catch {
		console.error("scheduled delivery: schema error");
		return summary;
	}

	let rows;
	try {
		const listed = await db
			.prepare("SELECT id, order_id, due_at, note FROM scheduled_delivery_emails WHERE status = 'pending' AND due_at <= ?1 ORDER BY due_at ASC LIMIT ?2")
			.bind(now, SCHEDULED_DELIVERY_BATCH)
			.all();
		rows = Array.isArray(listed && listed.results) ? listed.results : [];
	} catch {
		console.error("scheduled delivery: due query error");
		return summary;
	}
	summary.checked = rows.length;

	for (const row of rows) {
		const id = row && typeof row.id === "string" ? row.id : "";
		if (!id) continue;
		let claim;
		try {
			// 原子抢占：只有仍为 pending、due_at 未变且已到点的行才能变成 sending。
			// 并发 cron / 重试同时抢同一行时，只有一个调用拿到 changes=1。
			claim = await db
				.prepare(
					"UPDATE scheduled_delivery_emails SET status = 'sending', attempts = attempts + 1, claimed_at = ?1 WHERE id = ?2 AND status = 'pending' AND due_at = ?3 AND due_at <= ?4",
				)
				.bind(now, id, row.due_at, now)
				.run();
		} catch {
			console.error("scheduled delivery: claim error");
			continue;
		}
		if ((Number(claim && claim.meta && claim.meta.changes) || 0) !== 1) continue;
		summary.claimed++;
		await processClaimedRow(env, db, kv, row, now, summary);
	}

	return summary;
}
