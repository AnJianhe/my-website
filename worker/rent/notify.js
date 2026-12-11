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
const FROM = { email: "notify@mycathe.com", name: "Mac mini 租赁" };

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
