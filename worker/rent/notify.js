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
const FROM = { email: "cathe@mycathe.com", name: "CatHe" };

function beijingTime(ts) {
	if (!Number.isFinite(ts)) return "—";
	return new Date(ts + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ") + " (北京时间)";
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
		console.log("notify: 发信失败", code || "", error instanceof Error ? error.message : String(error));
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
		console.log("notify: 新订单通知异常", error instanceof Error ? error.message : String(error));
	}
}

/**
 * 到期前 3 天提醒。每个订单只提醒一次（不是每天提醒）。
 * 由 worker/index.js 的 scheduled() 每 4 小时跑一次。
 */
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
		console.log("mail: 未配置 RESEND_API_KEY，跳过客户邮件", order.id);
		return { sent: false, reason: "未配置发信服务" };
	}
	const lines = [
		(order.name || "") + " 你好，",
		"",
		"你的 Mac mini 已经准备好了，按下面的信息就能连上。",
		"",
		"订单号：" + order.id,
		"套餐：" + (order.planName || ""),
		"到期时间：" + beijingTime(order.expiresAt),
		"",
		"UU 远程设备码：" + (order.uuCode || "（稍后单独发你）"),
		"验证码：" + (order.uuPass || "（稍后单独发你）"),
		"",
		"怎么连：打开 UU 远程 → 远程协助 → 开始连接 → 填设备码 → 再填验证码。",
		"建议用你自己的 UU 账号，同一时间只在一台设备上登录。",
		"",
		"有问题直接回复这封邮件，或者微信找我。",
		"",
		"— CatHe",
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
				to: [order.email],
				subject: "你的 Mac mini 已就绪 · 订单 " + order.id,
				text: lines.join("\n"),
			}),
		});
		if (!res.ok) {
			const detail = (await res.text()).slice(0, 300);
			console.log("mail: Resend 返回失败", res.status, detail);
			return { sent: false, reason: "HTTP " + res.status };
		}
		return { sent: true };
	} catch (error) {
		console.log("mail: 发送异常", error instanceof Error ? error.message : String(error));
		return { sent: false, reason: "网络异常" };
	}
}

/**
 * 提醒客户本人：租期快到了。
 * 和给管理员的那封分开，用客户自己的话术，并带上续费入口。
 */
export async function sendCustomerExpiryReminder(env, order) {
	if (!order || !order.email) return { sent: false, reason: "订单没有邮箱" };
	if (!env.RESEND_API_KEY) return { sent: false, reason: "未配置发信服务" };
	const renewUrl = "https://mycathe.com/rent/?renew=" + encodeURIComponent(order.id);
	const lines = [
		(order.name || "") + " 你好，",
		"",
		"你的 Mac mini 租期还有不到 3 天到期。",
		"",
		"订单号：" + order.id,
		"套餐：" + (order.planName || ""),
		"到期时间：" + beijingTime(order.expiresAt),
		"",
		"想继续用的话，在这里续费：" + renewUrl,
		"到期后如果不续费，机器会收回给下一位客户，里面的数据也会清理。",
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
				to: [order.email],
				subject: "租期还有 3 天到期 · 订单 " + order.id,
				text: lines.join("\n"),
			}),
		});
		if (!res.ok) {
			console.log("mail: 客户到期提醒失败", res.status, (await res.text()).slice(0, 200));
			return { sent: false, reason: "HTTP " + res.status };
		}
		return { sent: true };
	} catch (error) {
		console.log("mail: 客户到期提醒异常", error instanceof Error ? error.message : String(error));
		return { sent: false, reason: "网络异常" };
	}
}

export async function notifyExpiringOrders(env) {
	const kv = env.KV || env.STATS;
	if (!kv || !env.EMAIL) return { checked: 0, sent: 0 };
	const now = Date.now();
	const threeDays = 3 * 86400000;
	let sent = 0, checked = 0;
	try {
		let cursor;
		for (let page = 0; page < 6; page++) {
			const listed = await kv.list({ prefix: "ord:", cursor, limit: 100 });
			const raw = await Promise.all(listed.keys.map((key) => kv.get(key.name)));
			for (const value of raw) {
				if (!value) continue;
				let order;
				try { order = JSON.parse(value); } catch { continue; }
				if (!order || order.status !== "paid") continue;
				if (!Number.isFinite(order.expiresAt) || order.expiresAt <= now) continue;
				if (order.expiresAt - now > threeDays) continue;
				checked++;
				const marker = "nt:exp3:" + order.id;
				if (await kv.get(marker)) continue;
				const ok = await send(env, "3 天内到期：" + order.name + " · " + order.planName, [
					"这台机器的租期快到了。",
					"",
					"订单号：" + order.id,
					"客户：" + order.name,
					"联系方式：" + order.contact,
					"租期：" + order.planName,
					"到期时间：" + beijingTime(order.expiresAt),
					"设备号：" + (order.deviceId || "（未绑定）"),
					"",
					"到期前联系客户确认是否续费。不续费按协议清空数据。",
					"到 /rent/admin/ 处理。",
				]);
				if (ok) {
					await kv.put(marker, "1", { expirationTtl: 60 * 60 * 24 * 90 });
					sent++;
				}
				// 同时提醒客户本人（没邮箱或不续费就跳过）
				await sendCustomerExpiryReminder(env, order);
			}
			if (listed.list_complete) break;
			if (!listed.cursor || listed.cursor === cursor) break;
			cursor = listed.cursor;
		}
	} catch (error) {
		console.log("notify: 到期检查异常", error instanceof Error ? error.message : String(error));
	}
	return { checked, sent };
}
