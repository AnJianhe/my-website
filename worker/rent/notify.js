import { listKv } from "../kv-list.js";
import { RUSTDESK_DOWNLOAD_URL, rustdeskConfigured } from "./rustdesk.js";
import { paidEvidenceAt } from "./late-confirm.js";
/**
 * 租赁邮件通知。
 *
 * 只发给你自己的邮箱（Cloudflare Workers 免费版只允许发给账号内已验证的目标地址）。
 * 任何发信失败都只记日志，绝不影响下单或其它业务流程。
 *
 * 需要两件事才能真的发出去：
 *   1. wrangler.jsonc 里有 send_email 绑定（绑定名 EMAIL）
 *   2. mycathe.com 在 Cloudflare Email Service 里完成发信认证，且收件地址已验证
 * 缺任何一样，send() 会抛错，这里会吞掉并把原因写进 console。
 */

const TO_ADDRESS = "2789791910@qq.com";
/** 老板（运维）邮箱：告警没有单独配 ALERT_EMAIL 时用它兜底，别让告警悄悄发不出去。 */
export const OWNER_EMAIL = TO_ADDRESS;
const FROM = { email: "cathe@mycathe.cn", name: "CatHe" };

function beijingTime(ts) {
	if (!Number.isFinite(ts)) return "—";
	return new Date(ts + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ") + " (北京时间)";
}

/**
 * 给已配置 RustDesk 的订单生成「怎么连」段落：RustDesk 为主入口，UU 凭据齐全时仅作备用。
 * 纯文本，不打印、不记录任何验证码；未配置 RustDesk 的旧单不会走这里（保留原 UU 邮件内容）。
 */
function rustdeskConnectionLines(order, { assistId = "", code = "", uuLabel = "协助 ID" } = {}) {
	const lines = [
		"RustDesk 远程连接（推荐）",
		"1. 下载并安装 RustDesk 远程工具：" + RUSTDESK_DOWNLOAD_URL,
		"2. 安装后打开 RustDesk，输入下面的 ID 和验证码，发起连接。",
		"",
		"RustDesk ID：" + order.rustdeskId,
		"验证码：" + order.rustdeskPassword,
	];
	if (assistId && code) {
		lines.push(
			"",
			"备用连接方式（UU 远程）",
			uuLabel + "：" + assistId,
			"UU 验证码：" + code,
			"怎么连：打开 UU 远程 → 远程协助 → 开始连接 → 填" + uuLabel + " → 再填验证码。",
		);
	}
	return lines;
}

/** 给运维（老板）自己发一封纯文本邮件；告警/提醒类复用这一个出口。 */
export async function sendOwnerMail(env, subject, lines) {
	return send(env, subject, lines);
}

async function send(env, subject, lines) {
	if (!env.EMAIL) {
		console.log("notify: 没有 EMAIL 绑定，跳过");
		return false;
	}
	try {
		await env.EMAIL.send({
			to: TO_ADDRESS,
			from: FROM,
			subject,
			text: lines.join("\n"),
		});
		return true;
	} catch (error) {
		// 把 Cloudflare 的错误码写出来，方便排查是没认证还是没验证
		const code = error && typeof error === "object" && "code" in error ? error.code : "";
		console.log("notify: 发信失败");
		return false;
	}
}

/**
 * 新订单通知。同一个订单只发一次（用 KV 记标记，30 天过期）。
 */
export async function notifyNewOrder(env, ctx, order) {
	// 下单路径传进来的是 { KV, EMAIL, ctx }，定时任务传进来的是完整 env（有 STATS），两处都要兼容
	const kv = env.KV || env.STATS;
	if (!kv || !order || !order.id) return;
	const marker = "nt:order:" + order.id;
	try {
		if (await kv.get(marker)) return;
		const ok = await send(env, "新订单：" + order.planName + " · " + order.name, [
			"有人下了单。",
			"",
			"订单号：" + order.id,
			"客户：" + order.name,
			"联系方式：" + order.contact,
			"租期：" + order.planName + "（" + order.months + " 个月）",
			"期望开始：" + order.startDate,
			order.note ? "备注：" + order.note : "",
			"",
			"下单时间：" + beijingTime(order.createdAt),
			"",
			"到账确认、交付绑定请到 /rent/admin/ 处理。",
		].filter((line) => line !== ""));
		// 只有真的发出去了才记标记，否则下次还有机会补发
		if (ok) await kv.put(marker, "1", { expirationTtl: 60 * 60 * 24 * 30 });
	} catch (error) {
		console.log("notify: 新订单通知异常");
	}
}

/**
 * 给客户发「已就绪」邮件。
 *
 * Cloudflare Workers 免费版的 EMAIL 绑定只能发到自己已验证的邮箱，
 * 发客户必须走第三方（这里用 Resend 免费额度 100 封/天）。
 * 没配 RESEND_API_KEY 时不报错，只记日志，后台仍能复制凭据手动发。
 */
export async function sendCustomerMail(env, order) {
	if (!order || !order.email) return { sent: false, reason: "订单没有邮箱" };
	if (!env.RESEND_API_KEY) {
		console.log("mail: 未配置 RESEND_API_KEY，跳过客户邮件");
		return { sent: false, reason: "未配置发信服务" };
	}
	const header = [
		(order.name || "") + " 你好，",
		"",
		"你的 Mac mini 已经准备好了，按下面的信息就能连上。",
		"",
		"订单号：" + order.id,
		"套餐：" + (order.planName || ""),
		"到期时间：" + beijingTime(order.expiresAt),
		"",
	];
	const footer = ["", "有问题直接回复这封邮件，或者微信找我。", "", "— CatHe"];
	// 已配置 RustDesk：RustDesk 作为主入口；UU 凭据还在时列在备用段。
	// 未配置 RustDesk 的旧单：完全保留原有 UU 邮件文案（不出现 RustDesk / undefined）。
	const lines = rustdeskConfigured(order)
		? [
				...header,
				...rustdeskConnectionLines(order, { assistId: order.uuCode || "", code: order.uuPass || "", uuLabel: "UU 设备码" }),
				"",
				"也可以打开订单页 https://mycathe.cn/rent/ ，用租赁账号查询订单后查看当前连接信息。",
				...footer,
			]
		: [
				...header,
				"UU 远程设备码：" + (order.uuCode || "（稍后单独发你）"),
				"验证码：" + (order.uuPass || "（稍后单独发你）"),
				"",
				"怎么连：打开 UU 远程 → 远程协助 → 开始连接 → 填设备码 → 再填验证码。",
				"建议用你自己的 UU 账号，同一时间只在一台设备上登录。",
				...footer,
			];
	try {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				authorization: "Bearer " + env.RESEND_API_KEY,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				from: env.MAIL_FROM || "CatHe 租赁 <onboarding@resend.dev>",
				reply_to: TO_ADDRESS,
				to: [order.email],
				subject: "你的 Mac mini 已就绪 · 订单 " + order.id,
				text: lines.join("\n"),
			}),
		});
		if (!res.ok) {
			const detail = (await res.text()).slice(0, 300);
			console.log("mail: Resend 返回失败", res.status);
			return { sent: false, reason: "HTTP " + res.status };
		}
		return { sent: true };
	} catch (error) {
		console.log("mail: 发送异常");
		return { sent: false, reason: "网络异常" };
	}
}

/** 交付邮件可选附言的最大长度（纯文本，超出部分截断）。 */
export const DELIVERY_NOTE_MAX_LENGTH = 500;

/**
 * 交付邮件附言只接受纯文本：统一换行、去掉控制字符/零宽字符、压缩多余空行并限制长度。
 * null / 非字符串 / 纯空白 → 空串（调用方不追加任何内容，原有邮件正文保持逐字不变）。
 */
export function sanitizeDeliveryNote(value) {
	if (typeof value !== "string") return "";
	const text = value
		.replace(/\r\n?/g, "\n")
		.replace(/\u00a0/g, " ")
		.replace(/\t/g, " ")
		.replace(/[\u200B-\u200D\uFEFF]/g, "")
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (!text) return "";
	if (text.length <= DELIVERY_NOTE_MAX_LENGTH) return text;
	let clipped = text.slice(0, DELIVERY_NOTE_MAX_LENGTH);
	// 不要把代理对截成半个（emoji 等）；宁可少一个字符。
	if (/[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
	return clipped.trimEnd();
}

/**
 * 交付完成：把当前连接信息发给客户。
 *   · 已配置 RustDesk：优先展示 RustDesk 下载地址、ID、验证码与连接步骤；UU 凭据齐全时仅作备用。
 *   · 未配置 RustDesk：保持原有 UU 交付邮件内容不变。
 *
 * 通过 Resend 发到订单里的下单邮箱；没配 RESEND_API_KEY 时只记日志、返回 sent:false，
 * 交付本身不受影响（凭据已在订单里，后台可以人工补发）。
 * 验证码、协助 ID、邮箱都不进日志。
 *
 * 第 4 个参数是可选附言（供一次性定时发送使用）：`{ note }`。
 * 附言为纯文本、经 sanitizeDeliveryNote 清洗后追加在正文末尾；不传 / 空串时正文与旧版完全一致。
 */
export async function sendDeliveryCodeMail(env, order, credentials = {}, options = {}) {
	if (!order || !order.email) return { sent: false, reason: "订单没有邮箱" };
	if (!env.RESEND_API_KEY) {
		console.log("mail: 未配置 RESEND_API_KEY，跳过交付邮件");
		return { sent: false, reason: "未配置发信服务" };
	}
	const assistId = typeof credentials.assistId === "string" ? credentials.assistId : "";
	const code = typeof credentials.code === "string" ? credentials.code : "";
	const hasUu = !!(assistId && code);
	const hasRustdesk = rustdeskConfigured(order);
	if (!hasUu && !hasRustdesk) return { sent: false, reason: "缺少交付凭据" };
	const header = [
		(order.name || "") + " 你好，",
		"",
		"你的 Mac mini 已经准备好交付了，按下面的信息就能连上。",
		"",
		"订单号：" + order.id,
		"套餐：" + (order.planName || ""),
		"到期时间：" + beijingTime(order.expiresAt),
		"",
	];
	const footer = ["", "有问题直接回复这封邮件，或者微信找我。", "", "— CatHe"];
	const lines = hasRustdesk
		? [
				...header,
				...rustdeskConnectionLines(order, { assistId, code, uuLabel: "协助 ID" }),
				"",
				"也可以打开订单页 https://mycathe.cn/rent/ ，用租赁账号查询订单后，点「打开 RustDesk」唤起客户端。",
				...footer,
			]
		: [
				...header,
				"协助 ID：" + assistId,
				"验证码：" + code,
				"",
				"怎么连：打开 UU 远程 → 远程协助 → 开始连接 → 填协助 ID → 再填验证码。",
				"建议用你自己的 UU 账号，同一时间只在一台设备上登录。",
				...footer,
			];
	const note = sanitizeDeliveryNote(options && typeof options === "object" ? options.note : "");
	const bodyLines = note ? [...lines, "", note] : lines;
	try {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				authorization: "Bearer " + env.RESEND_API_KEY,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				from: env.MAIL_FROM || "CatHe 租赁 <onboarding@resend.dev>",
				reply_to: TO_ADDRESS,
				to: [order.email],
				subject: "你的 Mac mini 交付信息 · 订单 " + order.id,
				text: bodyLines.join("\n"),
			}),
		});
		if (!res.ok) {
			console.log("mail: 交付邮件发送失败", res.status);
			return { sent: false, reason: "HTTP " + res.status };
		}
		return { sent: true };
	} catch (error) {
		console.log("mail: 交付邮件发送异常");
		return { sent: false, reason: "网络异常" };
	}
}

/**
 * 订单状态变化时通知客户。
 *
 * 只在配了 RESEND_API_KEY 时才真的发；没配就静默跳过，不影响主流程。
 * event: "paid" | "delivered" | "refunded" | "expiring"
 */
export async function sendCustomerStatus(env, order, event) {
	if (!order || !order.email) return { sent: false, reason: "订单没有邮箱" };
	if (!env.RESEND_API_KEY) return { sent: false, reason: "未配置发信服务" };

	const head = (order.name || "") + " 你好，";
	const body = [];

	if (event === "paid") {
		body.push(
			"已经收到你的付款，订单确认到账。",
			"",
			"订单号：" + order.id,
			"套餐：" + (order.planName || ""),
			"实付：¥" + Number(order.amount || 0).toLocaleString("zh-CN"),
			"",
			"接下来我会把机器准备好，连接信息会再发一封邮件给你。",
			"如果着急，也可以在订单页输入订单号自查。",
		);
	} else if (event === "refunded") {
		body.push(
			"我们已登记退款信息，实际退款进度请与我们确认。",
			"",
			"订单号：" + order.id,
			"退款金额：¥" + Number(order.refundAmount || order.amount || 0).toLocaleString("zh-CN"),
			order.refundReason ? "原因：" + order.refundReason : "",
			"",
			"退款是否到账及到账时间以实际支付渠道处理结果为准。",
		);
	} else {
		return { sent: false, reason: "未知事件" };
	}

	body.push("", "有问题直接回复这封邮件，或者微信找我。", "", "— CatHe");

	try {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
			body: JSON.stringify({
				from: env.MAIL_FROM || "CatHe 租赁 <onboarding@resend.dev>",
				reply_to: TO_ADDRESS,
				to: [order.email],
				subject: (event === "paid" ? "已收到付款 · 订单 " : "退款信息已登记 · 订单 ") + order.id,
				text: [head, "", ...body.filter((x) => x !== "")].join("\n"),
			}),
		});
		if (!res.ok) {
			console.log("mail: 状态通知失败", res.status);
			return { sent: false, reason: "HTTP " + res.status };
		}
		return { sent: true };
	} catch (error) {
		console.log("mail: 状态通知异常");
		return { sent: false, reason: "网络异常" };
	}
}

/**
 * 提醒客户本人：租期快到了。
 * 和给管理员的那封分开，用客户自己的话术，并带上续费入口。
 */
export async function sendCustomerExpiryReminder(env, order, days = 3) {
	if (!order || !order.email) return { sent: false, reason: "订单没有邮箱" };
	if (!env.RESEND_API_KEY) return { sent: false, reason: "未配置发信服务" };
	const renewUrl = "https://mycathe.cn/rent/?renew=" + encodeURIComponent(order.id);
	const lines = [
		(order.name || "") + " 你好，",
		"",
		"你的 Mac mini 租期将在 " + days + " 天内到期。",
		"",
		"订单号：" + order.id,
		"套餐：" + (order.planName || ""),
		"到期时间：" + beijingTime(order.expiresAt),
		"",
		"想继续用的话，在这里续费：" + renewUrl,
		"到期后如不续费，我们会联系你确认后续处理，不会自动删除数据。",
		"需要把东西拷出来，请在到期前处理。",
		"",
		"有问题直接回复这封邮件，或者微信找我。",
		"",
		"— CatHe",
	];
	try {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
			body: JSON.stringify({
				from: env.MAIL_FROM || "CatHe 租赁 <onboarding@resend.dev>",
				reply_to: TO_ADDRESS,
				to: [order.email],
				subject: "租期将在 " + days + " 天内到期 · 订单 " + order.id,
				text: lines.join("\n"),
			}),
		});
		if (!res.ok) {
			console.log("mail: 客户到期提醒失败", (await res.text(), res.status));
			return { sent: false, reason: "HTTP " + res.status };
		}
		return { sent: true };
	} catch (error) {
		console.log("mail: 客户到期提醒异常");
		return { sent: false, reason: "网络异常" };
	}
}

/**
 * 催款提醒：下单超过 24 小时还没付款的单子，发一封汇总给管理员。
 * 每天只发一次（用日期做标记）。
 */
export async function notifyPendingOrders(env) {
	const kv = env.KV || env.STATS;
	if (!kv || !env.EMAIL) return { checked: 0, sent: 0 };
	const now = Date.now();
	const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10); // 北京日期
	const marker = "nt:pending:" + day;
	if (await kv.get(marker)) return { checked: 0, sent: 0, skipped: "今天已发过" };

	const stale = [];
	let cursor;
	for (let page = 0; page < 6; page++) {
		const listed = await listKv(kv, "cron.rent.pending", { prefix: "ord:", cursor, limit: 100 });
		const raw = await Promise.all(listed.keys.map((key) => kv.get(key.name)));
		for (const value of raw) {
			if (!value) continue;
			let order;
			try { order = JSON.parse(value); } catch { continue; }
			if (!order || order.status !== "pending" || order.isTest === true) continue;
			// 已有付款证据的订单归入待确认提醒，不能再当作未付款催款。
			if (paidEvidenceAt(order)) continue;
			const age = now - (order.createdAt || 0);
			if (age < 24 * 3600000) continue;
			stale.push({ order, hours: Math.floor(age / 3600000) });
		}
		if (listed.list_complete) break;
		if (!listed.cursor || listed.cursor === cursor) break;
		cursor = listed.cursor;
	}
	if (!stale.length) return { checked: 0, sent: 0 };

	stale.sort((a, b) => b.hours - a.hours);
	const total = stale.reduce((sum, x) => sum + Number(x.order.amount || 0), 0);
	const lines = [
		"有 " + stale.length + " 个订单下单超过 24 小时还没付款，合计 ¥" + total.toLocaleString("zh-CN") + "。",
		"",
		...stale.slice(0, 20).map((x) =>
			"· " + x.order.id + "　" + x.order.name + "　" + x.order.planName +
			"　¥" + Number(x.order.amount || 0).toLocaleString("zh-CN") +
			"　已过 " + x.hours + " 小时"),
		"",
		"要不要主动问一句？有时客户只是忘了。",
		"到 /rent/admin/ 处理。",
	];
	const ok = await send(env, "催款提醒：" + stale.length + " 单待付款", lines);
	if (ok) await kv.put(marker, "1", { expirationTtl: 60 * 60 * 48 });
	return { checked: stale.length, sent: ok ? 1 : 0 };
}

export async function notifyExpiringOrders(env) {
	const kv = env.KV || env.STATS;
	if (!kv) return { checked: 0, sent: 0 };
	const now = Date.now();
	let sent = 0, checked = 0;
	try {
		let cursor;
		for (let page = 0; page < 6; page++) {
			const listed = await listKv(kv, "cron.rent.expiry", { prefix: "ord:", cursor, limit: 100 });
			const raw = await Promise.all(listed.keys.map((key) => kv.get(key.name)));
			for (const value of raw) {
				if (!value) continue;
				let order;
				try { order = JSON.parse(value); } catch { continue; }
				if (!order || !order.id || order.status !== "paid") continue;
				if (!Number.isFinite(order.expiresAt) || order.expiresAt <= now) continue;
				// 7 / 3 / 1 天三档提醒：取已经跨过的最小那一档，每档只发一次
				const daysLeft = Math.ceil((order.expiresAt - now) / 86400000);
				const hit = [7, 3, 1].filter((d) => daysLeft <= d).pop();
				if (hit === undefined) continue;
				checked++;
				const marker = "nt:exp" + hit + ":" + order.id;
				const customerMarker = marker + ":customer";
				const urgency = hit + " 天内到期";
				try {
					if (!await kv.get(marker)) {
						const ok = await send(env, urgency + "：" + order.name + " · " + order.planName, [
							"这台机器的租期将在 " + hit + " 天内到期。",
							"",
							"订单号：" + order.id,
							"客户：" + order.name,
							"联系方式：" + order.contact,
							"邮箱：" + (order.email || "（未填）"),
							"租期：" + order.planName,
							"到期时间：" + beijingTime(order.expiresAt),
							"设备号：" + (order.deviceId || "（未绑定）"),
							"",
							hit <= 1
								? "今天联系客户确认续费及后续处理；不得自动删除数据。"
								: "到期前联系客户确认是否续费及后续处理；不得自动删除数据。",
							"到 /rent/admin/ 处理。",
						]);
						if (ok) {
							await kv.put(marker, "1", { expirationTtl: 60 * 60 * 24 * 90 });
							sent++;
						}
					}
				} catch (error) {
					console.log("notify: 管理员到期提醒异常");
				}
				try {
					if (!await kv.get(customerMarker)) {
						const result = await sendCustomerExpiryReminder(env, order, hit);
						if (result.sent) await kv.put(customerMarker, "1", { expirationTtl: 60 * 60 * 24 * 90 });
					}
				} catch (error) {
					console.log("notify: 客户到期提醒异常");
				}
			}
			if (listed.list_complete) break;
			if (!listed.cursor || listed.cursor === cursor) break;
			cursor = listed.cursor;
		}
	} catch (error) {
		console.log("notify: 到期检查异常");
	}
	return { checked, sent };
}
/** 订单验证码邮件：只发验证码，不带任何凭据。 */
export async function sendOrderCodeMail(env, order, code) {
	if (!order || !order.email) return { sent: false, reason: "订单没有邮箱" };
	if (!env.RESEND_API_KEY) {
		console.log("mail: 未配置 RESEND_API_KEY，跳过验证码邮件");
		return { sent: false, reason: "未配置发信服务" };
	}
	const lines = [
		(order.name || "") + " 你好，",
		"",
		"这是你在 CatHe 租赁查询订单用的验证码：",
		"",
		"    " + code,
		"",
		"订单号：" + order.id,
		"5 分钟内有效，只能使用一次。",
		"",
		"如果不是你在操作，忽略这封邮件即可，你的订单不会有任何变化。",
		"",
		"— CatHe",
	];
	try {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
			body: JSON.stringify({
				from: env.MAIL_FROM || "CatHe 租赁 <rent@mail.mycathe.cn>",
				to: [order.email],
				subject: "订单查询验证码：" + code,
				text: lines.join("\n"),
			}),
		});
		if (!res.ok) {
			console.log("mail: 验证码发信失败 status=" + res.status);
			return { sent: false, reason: "发信失败", status: res.status };
		}
		return { sent: true };
	} catch (error) {
		console.log("mail: 验证码发信异常");
		return { sent: false, reason: "发信异常" };
	}
}
