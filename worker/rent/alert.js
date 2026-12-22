import { listKv } from "../kv-list.js";
import { OWNER_EMAIL } from "./notify.js";
import {
	claimAlertDedupeD1,
	deleteAlertEscalationD1,
	hasHeartbeatD1,
	listAlertEscalationsD1,
	pruneHeartbeatHistoryD1,
	scheduleAlertEscalationD1,
} from "./heartbeat-d1.js";
/**
 * 告警通道。
 *
 * 设计原则：
 *   · 所有通道都是可选的 —— 没配凭据就跳过，绝不抛错，绝不能因为告警失败影响主流程
 *   · 分级：P0 全通道（含语音电话），P1 推送+邮件，P2 只邮件
 *   · 去重：同一告警码 6 小时内只发一次，避免刷屏
 */

const DEDUPE_TTL = 60 * 60 * 6; // 6 小时

/* ---------------- 基础通道 ---------------- */

async function postJson(url, body, headers = {}) {
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
		if (!res.ok) console.log("alert: POST 失败", res.status);
		return res.ok;
	} catch {
		console.log("alert: POST 异常");
		return false;
	}
}

/** 邮件：走 Resend（和客户邮件同一套凭据） */
async function sendMail(env, to, subject, text) {
	if (!env.RESEND_API_KEY || !to) return false;
	try {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
			body: JSON.stringify({
				from: env.MAIL_FROM || "CatHe 告警 <onboarding@resend.dev>",
				to: [to],
				subject,
				text,
			}),
		});
		return res.ok;
	} catch {
		return false;
	}
}

/** Bark：iOS 推送，URL 里自带 token */
async function sendBark(env, title, body) {
	const base = env.BARK_URL; // 形如 https://api.day.app/xxxxxx
	if (!base) return false;
	return postJson(base.replace(/\/$/, ""), { title, body, group: "租机告警", level: "timeSensitive" });
}

/** 飞书 / 企业微信 / 钉钉 群机器人 */
async function sendFeishu(env, title, text) {
	if (!env.FEISHU_WEBHOOK) return false;
	return postJson(env.FEISHU_WEBHOOK, { msg_type: "text", content: { text: title + "\n" + text } });
}

/** Telegram Bot */
async function sendTelegram(env, title, text) {
	if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) return false;
	return postJson(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
		chat_id: env.TG_CHAT_ID,
		text: title + "\n" + text,
		disable_web_page_preview: true,
	});
}

/* ---------------- 阿里云 RPC 签名（短信 / 语音共用） ---------------- */

function percentEncode(value) {
	return encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

async function hmacSha1Base64(secret, message) {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-1" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
	let binary = "";
	for (const byte of new Uint8Array(sig)) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/**
 * 调阿里云 RPC 接口（SMS / 语音都是这套签名）。
 * host 例：dysmsapi.aliyuncs.com
 */
async function aliyunRpc(env, host, params) {
	const id = env.ALIYUN_ACCESS_KEY_ID;
	const secret = env.ALIYUN_ACCESS_KEY_SECRET;
	if (!id || !secret) return { ok: false, reason: "未配置阿里云凭据" };

	const all = {
		Format: "JSON",
		AccessKeyId: id,
		SignatureMethod: "HMAC-SHA1",
		SignatureVersion: "1.0",
		SignatureNonce: crypto.randomUUID(),
		Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
		...params,
	};

	const canonical = Object.keys(all)
		.sort()
		.map((k) => percentEncode(k) + "=" + percentEncode(String(all[k])))
		.join("&");
	const stringToSign = "GET&%2F&" + percentEncode(canonical);
	const signature = await hmacSha1Base64(secret + "&", stringToSign);
	const url = `https://${host}/?Signature=${percentEncode(signature)}&${canonical}`;

	try {
		const res = await fetch(url, { method: "GET" });
		const data = await res.json().catch(() => ({}));
		if (!res.ok || data.Code) {
			console.log("alert: 阿里云失败", res.status);
			return { ok: false, reason: data.Code || "HTTP " + res.status };
		}
		return { ok: true, data };
	} catch (error) {
		console.log("alert: 阿里云异常");
		return { ok: false, reason: "网络异常" };
	}
}

/** 阿里云短信 */
async function sendAliyunSms(env, text) {
	if (!env.ALIYUN_SMS_TEMPLATE_CODE || !env.ALERT_PHONE) return false;
	const r = await aliyunRpc(env, "dysmsapi.aliyuncs.com", {
		Action: "SendSms",
		Version: "2017-05-25",
		RegionId: "cn-hangzhou",
		PhoneNumbers: env.ALERT_PHONE,
		SignName: env.ALIYUN_SMS_SIGN_NAME || "",
		TemplateCode: env.ALIYUN_SMS_TEMPLATE_CODE,
		TemplateParam: JSON.stringify({ msg: text.slice(0, 40) }),
	});
	return r.ok;
}

/** 阿里云语音通知（TTS 外呼，真正会打你电话） */
async function sendAliyunVoice(env, text) {
	if (!env.ALIYUN_VOICE_TEMPLATE_CODE || !env.ALERT_PHONE) return false;
	const r = await aliyunRpc(env, "dyvmsapi.aliyuncs.com", {
		Action: "SingleCallByTts",
		Version: "2017-05-25",
		RegionId: "cn-hangzhou",
		CalledNumber: env.ALERT_PHONE,
		CalledShowNumber: env.ALIYUN_VOICE_SHOW_NUMBER || "",
		TtsCode: env.ALIYUN_VOICE_TEMPLATE_CODE,
		TtsParam: JSON.stringify({ msg: text.slice(0, 40) }),
	});
	return r.ok;
}

/* ---------------- 对外入口 ---------------- */

/**
 * 发一条告警。按级别决定走哪些通道。
 * 返回各通道结果，方便后台展示「报警发到哪了」。
 */
export async function dispatchAlert(env, level, title, lines) {
	const text = lines.join("\n");
	const results = {};
	// 没单独配 ALERT_EMAIL 就发给老板邮箱：线上只有 RESEND_API_KEY，「告警配了但没人收」等于没告警。
	results.mail = await sendMail(env, env.ALERT_EMAIL || OWNER_EMAIL, title, text);
	results.bark = await sendBark(env, title, text.slice(0, 200));
	results.feishu = await sendFeishu(env, title, text);
	results.telegram = await sendTelegram(env, title, text);
	if (level === "P0") {
		results.sms = await sendAliyunSms(env, title);
		results.voice = await sendAliyunVoice(env, title);
	}
	return results;
}

/**
 * 6 小时内同一个告警码只发一次。
 * 绑定 RENT_DB 时用 D1 的原子去重窗口（不消耗 KV 写）；同时把迁移前 KV 里还在的
 * `ald:` 记录视为已发过，避免部署当天重复告警。出错时宁可多报一次也不吞掉告警。
 */
export async function shouldAlert(kv, code, env) {
	const key = "ald:" + code;
	if (hasHeartbeatD1(env)) {
		try {
			const first = await claimAlertDedupeD1(env, key, DEDUPE_TTL * 1000);
			if (!first) return false;
			if (await kv.get(key).catch(() => null)) return false;
			return true;
		} catch {
			// D1 去重失败：退回旧 KV 去重；KV 也写不动时放行，宁可重复也不能丢 P0。
		}
	}
	const seen = await kv.get(key);
	if (seen) return false;
	await kv.put(key, "1", { expirationTtl: DEDUPE_TTL });
	return true;
}

/* ---------------- 升级链 ---------------- */

const ESCALATE_MS = 30 * 60 * 1000; // P1 发出 30 分钟没人确认就升级

/**
 * 登记一条待升级的告警。只有配了短信/语音才会真正打电话，
 * 没配就是普通 P1，不会因为这条记录产生副作用。
 */
export async function scheduleEscalation(env, kv, title, lines) {
	const now = Date.now();
	if (hasHeartbeatD1(env)) {
		await scheduleAlertEscalationD1(env, { title, lines, dueAt: now + ESCALATE_MS, now });
		return;
	}
	if (!kv) return;
	const key = "esc:" + now + ":" + Math.random().toString(36).slice(2, 8);
	await kv.put(
		key,
		JSON.stringify({ title, lines: lines.slice(0, 6), dueAt: now + ESCALATE_MS, createdAt: now }),
		{ expirationTtl: 60 * 60 * 3 },
	);
}

/**
 * 定时调用：把到点还没确认的 P1 升级成 P0（短信 + 语音电话）。
 * 返回 { checked, escalated }。
 */
export async function escalateAlerts(env, kv) {
	const now = Date.now();
	let checked = 0;
	let escalated = 0;
	if (hasHeartbeatD1(env)) {
		// 顺带清理过期去重窗口 / 升级记录 / 超过 200 天的摘要与告警（对应 KV TTL）。
		await pruneHeartbeatHistoryD1(env, now).catch(() => null);
		const records = await listAlertEscalationsD1(env);
		for (const rec of records) {
			checked++;
			if (Number(rec.dueAt) > now) continue;
			const sms = await sendAliyunSms(env, rec.title || "租机告警");
			const voice = await sendAliyunVoice(env, rec.title || "租机告警");
			// 只有至少一个通道真的送达，才把升级记录删掉；全失败保留下个 cron 重试。
			if (sms === true || voice === true) {
				await deleteAlertEscalationD1(env, rec.id);
				escalated++;
				console.log("alert: 升级为电话", { sms: sms === true, voice: voice === true });
			} else {
				console.log({ event: "alert_escalate_unsent", sms: sms === true, voice: voice === true });
			}
		}
		return { checked, escalated };
	}
	if (!kv) return { checked: 0, escalated: 0 };
	const listed = await listKv(kv, "cron.rent.escalate", { prefix: "esc:", limit: 100 });
	for (const key of listed.keys) {
		const raw = await kv.get(key.name);
		if (!raw) continue;
		checked++;
		let rec;
		try { rec = JSON.parse(raw); } catch { await kv.delete(key.name); continue; }
		if (!rec || Number(rec.dueAt) > now) continue;
		const sms = await sendAliyunSms(env, rec.title || "租机告警");
		const voice = await sendAliyunVoice(env, rec.title || "租机告警");
		// 只有至少一个通道真的送达，才把升级记录删掉。
		// 短信/语音全失败（没配凭据、网络抖动、阿里云限流）时保留记录，
		// 下个 15 分钟 cron 还能重试 —— 以前无条件删除，一次抖动就把这条
		// P1→P0 升级永久丢掉，而它正是「没人确认告警」的最后一道兜底。
		if (sms === true || voice === true) {
			await kv.delete(key.name);
			escalated++;
			console.log("alert: 升级为电话", { sms: sms === true, voice: voice === true });
		} else {
			// 结构化日志，方便按 event 统计「升级一直发不出去」的情况。
			console.log({ event: "alert_escalate_unsent", sms: sms === true, voice: voice === true });
		}
	}
	return { checked, escalated };
}
