/**
 * 订单邮箱验证码（OTP）。
 *
 * 为什么要有它：之前查询订单、上传付款截图只靠「订单号 + 邮箱」，但邮箱本身可能被人知道，
 * 拿到订单号就能覆盖别人的付款截图。改成往「下单邮箱」发一次性验证码，证明能收到信，
 * 才允许查看详情 / 上传截图。
 *
 * 额度（Resend 免费版 100 封/天）：
 *   · 同一订单 60 秒内只发一次
 *   · 同一个邮箱每天最多 5 次
 *   · 全局每天最多 60 次（给交付邮件留余量）
 *   · 同一 IP 每小时最多 10 次
 *
 * KV 里只存验证码的 SHA-256，不存明文；验证码 6 位、5 分钟有效、最多试 5 次、用过即废。
 */
const CODE_TTL_MS = 5 * 60 * 1000;
const TICKET_TTL_MS = 30 * 60 * 1000;
const RESEND_GAP_MS = 60 * 1000;
const PER_EMAIL_PER_DAY = 5;
const GLOBAL_PER_DAY = 60;
const PER_IP_PER_HOUR = 10;
const MAX_TRIES = 5;

const dayKey = (now) => new Date(now).toISOString().slice(0, 10);
const hourKey = (now) => new Date(now).toISOString().slice(0, 13);

async function sha256(text) {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

function readInt(raw) {
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function normalizeCode(input) {
	const digits = String(input == null ? "" : input).replace(/\D/g, "");
	return /^\d{6}$/.test(digits) ? digits : "";
}

/** 判断现在能不能给这一单发码；不发送，只做检查，便于先给用户明确提示。 */
export async function checkSendLimit(kv, order, { ip = "", now = Date.now() } = {}) {
	const last = readInt(await kv.get("otlr:" + order.id));
	if (last && now - last < RESEND_GAP_MS) {
		return { ok: false, reason: "tooSoon", retryAfterMs: RESEND_GAP_MS - (now - last) };
	}
	const email = String(order.email || "").trim().toLowerCase();
	if (!email) return { ok: false, reason: "noEmail" };
	const perEmail = readInt(await kv.get("otld:" + (await sha256(email)) + ":" + dayKey(now)));
	if (perEmail >= PER_EMAIL_PER_DAY) return { ok: false, reason: "emailDaily" };
	const global = readInt(await kv.get("otlg:" + dayKey(now)));
	if (global >= GLOBAL_PER_DAY) return { ok: false, reason: "globalDaily" };
	if (ip) {
		const perIp = readInt(await kv.get("otlp:" + ip + ":" + hourKey(now)));
		if (perIp >= PER_IP_PER_HOUR) return { ok: false, reason: "ipHourly" };
	}
	return { ok: true };
}

/**
 * 生成验证码并写进 KV，同时把计数加上。返回 { ok, code }，发信由调用方负责
 * （发信失败时调用方应调用 releaseSendLimit 把计数退回去，避免白占额度）。
 */
export async function issueCode(kv, order, { ip = "", now = Date.now() } = {}) {
	// Rejection sampling avoids modulo bias; KV still cannot guarantee atomic consumption.
	const sample = new Uint32Array(1);
	do { crypto.getRandomValues(sample); } while (sample[0] >= 4294000000);
	const code = String(sample[0] % 1000000).padStart(6, "0");
	const hash = await sha256(order.id + ":" + code);
	await kv.put("otp:" + order.id, JSON.stringify({ hash, exp: now + CODE_TTL_MS, tries: 0 }), {
		expirationTtl: Math.ceil(CODE_TTL_MS / 1000) + 60,
	});
	await kv.put("otlr:" + order.id, String(now), { expirationTtl: 3600 });
	const email = String(order.email || "").trim().toLowerCase();
	if (email) {
		const key = "otld:" + (await sha256(email)) + ":" + dayKey(now);
		await kv.put(key, String(readInt(await kv.get(key)) + 1), { expirationTtl: 86400 });
	}
	const gk = "otlg:" + dayKey(now);
	await kv.put(gk, String(readInt(await kv.get(gk)) + 1), { expirationTtl: 86400 });
	if (ip) {
		const ik = "otlp:" + ip + ":" + hourKey(now);
		await kv.put(ik, String(readInt(await kv.get(ik)) + 1), { expirationTtl: 3600 });
	}
	return { ok: true, code };
}

/** 发信失败时退还全局/邮箱计数（订单间隔计数保留，避免连点）。 */
export async function releaseSendLimit(kv, order, { ip = "", now = Date.now() } = {}) {
	const email = String(order.email || "").trim().toLowerCase();
	if (email) {
		const key = "otld:" + (await sha256(email)) + ":" + dayKey(now);
		await kv.put(key, String(Math.max(0, readInt(await kv.get(key)) - 1)), { expirationTtl: 86400 });
	}
	const gk = "otlg:" + dayKey(now);
	await kv.put(gk, String(Math.max(0, readInt(await kv.get(gk)) - 1)), { expirationTtl: 86400 });
	if (ip) {
		const ik = "otlp:" + ip + ":" + hourKey(now);
		await kv.put(ik, String(Math.max(0, readInt(await kv.get(ik)) - 1)), { expirationTtl: 3600 });
	}
}

/**
 * 校验验证码：成功时删除验证码并签发一张 30 分钟的门票（ticket）。
 * 门票用于上传截图 / 查看详情，避免每次操作都发一封邮件。
 */
export async function verifyCode(kv, order, codeInput, { now = Date.now() } = {}) {
	const code = normalizeCode(codeInput);
	if (!code) return { ok: false, reason: "badFormat" };
	const raw = await kv.get("otp:" + order.id);
	if (!raw) return { ok: false, reason: "noCode" };
	let rec;
	try { rec = JSON.parse(raw); } catch { return { ok: false, reason: "noCode" }; }
	if (!rec || !rec.hash) return { ok: false, reason: "noCode" };
	if (Number(rec.exp) <= now) {
		await kv.delete("otp:" + order.id);
		return { ok: false, reason: "expired" };
	}
	const tries = readInt(rec.tries);
	if (tries >= MAX_TRIES) {
		await kv.delete("otp:" + order.id);
		return { ok: false, reason: "tooManyTries" };
	}
	const hash = await sha256(order.id + ":" + code);
	if (hash !== rec.hash) {
		await kv.put("otp:" + order.id, JSON.stringify({ ...rec, tries: tries + 1 }), {
			expirationTtl: Math.max(60, Math.ceil((Number(rec.exp) - now) / 1000)),
		});
		return { ok: false, reason: "wrong" };
	}
	await kv.delete("otp:" + order.id);
	const ticket = [...crypto.getRandomValues(new Uint8Array(16))].map((v) => v.toString(16).padStart(2, "0")).join("");
	const email = String(order.email || "").trim().toLowerCase();
	if (!email) return { ok: false, reason: "noEmail" };
	await kv.put("tkt-v2:" + order.id, JSON.stringify({ hash: await sha256(ticket), emailHash: await sha256(email), exp: now + TICKET_TTL_MS }), {
		expirationTtl: Math.ceil(TICKET_TTL_MS / 1000),
	});
	return { ok: true, ticket, ticketExp: now + TICKET_TTL_MS };
}

/** 校验门票（上传截图等操作用）。 */
export async function verifyTicket(kv, order, ticketInput, { now = Date.now() } = {}) {
	const ticket = String(ticketInput || "").trim().toLowerCase();
	if (!/^[a-f0-9]{32}$/.test(ticket)) return false;
	const email = String(order?.email || "").trim().toLowerCase();
	if (!email || !order?.id) return false;
	const raw = await kv.get("tkt-v2:" + order.id);
	if (!raw) return false;
	let rec;
	try { rec = JSON.parse(raw); } catch { return false; }
	if (!rec || !rec.hash || !rec.emailHash || !Number.isFinite(rec.exp) || rec.exp <= now) return false;
	return rec.emailHash === (await sha256(email)) && rec.hash === (await sha256(ticket));
}

export const OTP_LIMITS = { PER_EMAIL_PER_DAY, GLOBAL_PER_DAY, PER_IP_PER_HOUR, CODE_TTL_MS, TICKET_TTL_MS, MAX_TRIES, RESEND_GAP_MS };
