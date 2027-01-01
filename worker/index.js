import { isFourHourSlot } from "./cron-timing.js";
import { listKv } from "./kv-list.js";
/**
 * Worker 入口。
 *
 * 职责：
 *   1. 根路径 301 到 /blog/（静态构建发不出 301）
 *   2. /_stats 访问统计后台
 *   3. /login /register /write /p/ /admin 等运行时页面（不经过 Astro 构建）
 *   4. 其余交给静态资源
 *
 * 运行时页面意味着：新增文章不需要重新构建。
 */
import { getStatsSummary, handleStats, trackVisit } from "./stats.js";
import {
	currentUser,
	handleCreatePost,
	handleLogin,
	handleLogout,
	handleRegister,
	listPublishedPosts,
	loadInvites,
	handleSetRole,
	json,
} from "./auth.js";
import { adminPage, errorPage, listPage, postPage, writePage } from "./pages.js";
import { canViewPost } from "./post-visibility.js";
import { syncPostsToGitHub } from "./sync.js";
import { handleExamApi } from "./exam/index.js";
import { handleTaojuApi } from "./taoju.js";
import { pruneRentalAccounts } from "./rent/account.js";
import { handleRentApi } from "./rent/index.js";
import { handleRentAdmin } from "./rent/admin.js";
import { PUBLIC_RENT_PATHS } from "./rent/public-paths.js";
import { notifyExpiringOrders, notifyPendingOrders } from "./rent/notify.js";
import { runScheduledDeliveryEmails } from "./rent/scheduled-delivery.js";
import { notifyUnconfirmedPayments } from "./rent/unconfirmed-payment.js";
import { releaseExpiredRentals } from "./rent/expiry-d1.js";
import { auditDrift } from "./rent/drift.js";
import { escalateAlerts } from "./rent/alert.js";
import { watchOfflineDevices } from "./rent/offline-watch.js";
import { makeSnapshot } from "./rent/snapshot.js";
import { pruneQueue } from "./rent/queue-d1.js";
import { EXAM_BASE } from "./exam/config.js";
import { redirectMycatheComToCn } from "./cn-redirect.js";

export default {
	scheduled,
	async fetch(request, env, ctx) {
		try {
			return await route(request, env, ctx);
		} catch (error) {
			return await handleUncaught(env, request, error);
		}
	},
};

/** 只提取排查需要的字段；不记录请求体 / 查询串，避免把凭据或客户信息写进日志。 */
function describeError(error) {
	if (error instanceof Error) {
		return {
			name: error.name || "Error",
			message: String(error.message || "").slice(0, 500),
			stack: typeof error.stack === "string" ? error.stack.slice(0, 2000) : undefined,
		};
	}
	return { message: String(error ?? "").slice(0, 500) };
}

/** 未捕获异常：记日志 + 限流告警，绝不把堆栈暴露给访客 */
async function handleUncaught(env, request, error) {
	let method = "";
	let path = "";
	try {
		method = request.method;
		path = new URL(request.url).pathname;
	} catch {}
	// 之前只打 "uncaught request"，真实异常（例如 KV 写入 429）被完全吞掉；现在把错误本身记下来。
	console.error("uncaught request", { method, path, error: describeError(error) });
	try {
		const kv = env.STATS || env.KV;
		if (kv) {
			// 同一分钟内同一路径只报一次，避免刷屏
			const minute = Math.floor(Date.now() / 60000);
			const key = "err:" + minute + ":" + (new URL(request.url).pathname || "/");
			if (!(await kv.get(key))) {
				await kv.put(key, "1", { expirationTtl: 3600 });
				const { dispatchAlert } = await import("./rent/alert.js");
				await dispatchAlert(env, "P1", "[站点错误] 请求处理失败", ["请求处理发生未捕获异常"]);
			}
		}
	} catch (inner) {
		console.error("error-report failed", { message: inner instanceof Error ? String(inner.message || "").slice(0, 200) : "error" });
	}
	const isApi = request.url.includes("/api/") || request.url.includes("/rent/api/");
	if (isApi) {
		return new Response(JSON.stringify({ ok: false, error: "服务暂时出错了，稍后再试" }), {
			status: 500,
			headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
		});
	}
	return new Response('<!doctype html><meta charset="utf-8"><title>出错了</title><body style="font-family:system-ui;padding:2rem"><h1>出错了</h1><p>服务暂时不可用，请稍后再试。</p></body>', {
		status: 500,
		headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
	});
}

async function route(request, env, ctx) {
		const url = new URL(request.url);
		const path = url.pathname;

		// .com 的所有请求（含 API/非 GET）先到 .cn 同一路径；非 GET 用 308 保留方法。
		const cnRedirect = redirectMycatheComToCn(request, url);
		if (cnRedirect) return cnRedirect;

		// 博客管理员租赁后台（独立于旧口令接口）
		// 透传 ctx：报名码 KV 镜像是可选后台任务（ctx.waitUntil），不阻塞响应、不影响结果。
		if (path.startsWith("/api/admin/rent/")) return handleRentAdmin(request, { ...env, ctx });

		// ---------- Mac mini 租赁订单接口 ----------
		if (path.startsWith("/rent/api/")) {
			// 转化埋点：公开、无鉴权、失败静默，不需要加载管理口令。
			// 完整 env 透传：埋点本身只用 KV，但保持和下面同一条通道，避免以后
			// 埋点里加告警时又漏掉 Bark/飞书这些凭据。
			if (path === "/rent/api/track" && request.method === "POST") return handleRentApi(request, { ...env, KV: env.STATS });
			// The legacy token-based management endpoints are replaced by the
			// blog admin session API; keep only customer ordering and health.
			// 公开路径集中在 worker/rent/public-paths.js，public-paths.test.mjs 会
			// 拿客户页里真实的 fetch("/rent/api/...") 比对，漏加会红。
			if (!PUBLIC_RENT_PATHS.includes(path)) {
				// 旧口令管理接口（/orders /paid /bind /extend）已下线并被这里 404，
				// 所以下面也不再为解析 ADMIN_TOKEN 去读 KV 的 config:token。
				return json({ ok: false, error: "请使用博客管理后台" }, 404);
			}
			// 白名单内的接口都是公开面或设备自鉴权（订单号 + 票据 / Bearer 设备 token），
			// 不校验管理口令。以前这里每个公开请求都会顺手读一次 KV 的 config:token，
			// stock/order/health 这些高频接口白吃一次 KV 读；既然本分支已没有管理路径，
			// 那次兜底读也一并去掉，管理口令只保留环境变量这一层优先级。
			// 告警通道（BARK_URL / FEISHU_WEBHOOK / TG_BOT_TOKEN / TG_CHAT_ID / ALIYUN_*
			// / ALERT_PHONE / ALERT_EMAIL）都挂在 env 上，只挑几个字段传下去会让设备
			// 风险的 P0 实际只发一封邮件、短信和语音永远跳过（见 worker/rent/alert.js）。
			const rentAdminToken = env.RENT_ADMIN_TOKEN || env.EXAM_ADMIN_TOKEN || env.STATS_TOKEN || "";
			return handleRentApi(request, { ...env, KV: env.STATS, ADMIN_TOKEN: rentAdminToken, ctx });
		}

		// ---------- 工作室考核接口（页面由 Astro 构建）----------
		if (path.startsWith(EXAM_BASE + "/api/")) {
			// 后台口令：优先 EXAM_ADMIN_TOKEN，没设就退回已有的 STATS_TOKEN
			let examAdminToken = env.EXAM_ADMIN_TOKEN || env.STATS_TOKEN || "";
			if (!examAdminToken) examAdminToken = (await env.STATS.get("config:token")) || "";
			return handleExamApi(request, { KV: env.STATS, ADMIN_TOKEN: examAdminToken });
		}

		// ---------- 淘剧网网页版一键下载 ----------
		if (path.startsWith("/api/taoju/")) return handleTaojuApi(request);
		if (path === "/taoju") return Response.redirect(url.origin + "/taoju/", 301);

		// ---------- 统计 ----------
		if (path === "/_stats") return handleStats(request, env);
		if (path === "/api/admin/stats" && request.method === "GET") {
			const user = await currentUser(request, env);
			if (!user) return json({ ok: false, error: "请先登录" }, 401);
			if (user.role !== "admin") return json({ ok: false, error: "只有管理员能看" }, 403);
			return json(await getStatsSummary(env));
		}

		// ---------- 认证 API ----------
		if (path === "/api/auth/register" && request.method === "POST") return handleRegister(request, env);
		if (path === "/api/auth/login" && request.method === "POST") return handleLogin(request, env);
		if (path === "/api/auth/logout" && request.method === "POST") return handleLogout(request, env);
		if (path === "/api/auth/me") {
			const user = await currentUser(request, env);
			return json(user ? { ok: true, user: { name: user.name, role: user.role } } : { ok: false });
		}

		// ---------- 文章 API ----------
		if (path === "/api/posts") {
			if (request.method === "POST") return handleCreatePost(request, env);
			const posts = await listPublishedPosts(env, "http.posts.api");
			return json({ ok: true, posts });
		}

		if (path === "/api/admin/role" && request.method === "POST") return handleSetRole(request, env);

		// 管理数据（前端页面渲染用）
		if (path === "/api/admin/overview") {
			const me = await currentUser(request, env);
			if (!me) return json({ ok: false, error: "请先登录" }, 401);
			if (me.role !== "admin") return json({ ok: false, error: "只有管理员能看" }, 403);

			const invites = await loadInvites(env);
			const inviteValues = await readKvInBatches(env.STATS, invites.map((inv) => "i:" + inv.hash));
			const merged = invites.map((inv, i) => {
				const used = inviteValues[i] ? JSON.parse(inviteValues[i]) : null;
				return { role: inv.role, used: !!used, usedBy: used ? used.user : "" };
			});

			const users = [];
			let cursor;
			for (let i = 0; i < 4; i++) {
				const page = await listKv(env.STATS, "http.admin.overview", { prefix: "u:", cursor, limit: 100 });
				const values = await readKvInBatches(env.STATS, page.keys.map((k) => k.name));
				for (const raw of values) {
					if (raw) {
						try {
							const u = JSON.parse(raw);
							users.push({ name: u.name, role: u.role, createdAt: u.createdAt });
						} catch {}
					}
				}
				if (page.list_complete) break;
				cursor = page.cursor;
			}
			return json({ ok: true, users, invites: merged });
		}

		// 动态文章 sitemap（运行时文章不进 Astro 构建，需要单独给搜索引擎）
		if (path === "/sitemap-dynamic.xml") {
			const posts = await listPublishedPosts(env, "http.posts.sitemap");
			const urls = posts
				.map((p) => {
					const when = new Date(p.createdAt).toISOString().slice(0, 10);
					return `  <url><loc>${url.origin}/p/${encodeURIComponent(p.slug)}/</loc><lastmod>${when}</lastmod></url>`;
				})
				.join("\n");
			const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${url.origin}/p/</loc></url>
${urls}
</urlset>`;
			return new Response(body, {
				headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=600" },
			});
		}

		// ---------- 运行时页面 ----------

		if (path === "/p" || path === "/p/") {
			const user = await currentUser(request, env);
			return html(listPage(await listPublishedPosts(env, "http.posts.index"), user && { name: user.name, role: user.role }));
		}

		if (path.startsWith("/p/")) {
			const slug = decodeURIComponent(path.slice(3).replace(/\/$/, ""));
			const raw = slug ? await env.STATS.get("p:" + slug) : null;
			if (!raw) {
				// 已同步进仓库的文章：跳转到静态路径
				const target = slug ? await env.STATS.get("r:" + slug) : null;
				if (target) return Response.redirect(url.origin + target, 301);
				return html(errorPage(404, "没有这篇文章", null), 404);
			}
			const user = await currentUser(request, env);
			const post = JSON.parse(raw);
			if (!canViewPost(post, user)) return html(errorPage(404, "没有这篇文章", null), 404);
			return html(postPage(post, user && { name: user.name, role: user.role }));
		}

		// ---------- 其余 ----------
		if (path === "/") return Response.redirect(url.origin + "/blog/", 301);

		trackVisit(request, env, ctx);

		return env.ASSETS.fetch(request);
}

// Keep KV reads bounded while preserving the input order of each page.
async function readKvInBatches(kv, keys) {
	const values = [];
	const batchSize = 10;
	for (let i = 0; i < keys.length; i += batchSize) {
		values.push(...(await Promise.all(keys.slice(i, i + batchSize).map((key) => kv.get(key)))));
	}
	return values;
}

/**
 * 定时任务。
 *
 * cron 每 15 分钟跑一次，但重活按小时分频率：
 *   · 每 15 分钟：一次性定时交付邮件（D1 排期；只有到点且在宽限期内的 pending 行才发）
 *   · 每 15 分钟：告警升级检查（P1 超时转电话），很轻，只在有记录时才干活
 *   · 每 4 小时：文章同步 GitHub、到期提醒、催款、数据快照
 */
export async function scheduled(event, env, ctx) {
	if (env.RENT_ACCOUNTS_V1 === "1") ctx.waitUntil(pruneRentalAccounts(env).catch(() => console.error("rental account cleanup failed")));
	// —— 每 15 分钟：一次性定时交付邮件（D1 排期，仅在 due_at 起 60 分钟宽限内发送）——
	// 必须放在 isFourHourSlot 之前：10:00 北京时间 = 02:00 UTC；无论 scheduledTime 落在哪个 slot，
	// 每次 cron 都要检查，不能因为不是 4 小时档就跳过。
	ctx.waitUntil(
		runScheduledDeliveryEmails(env)
			.then((r) => {
				if (r.checked || r.stateErrors) {
					console.log("scheduled delivery:", {
						checked: r.checked,
						claimed: r.claimed,
						sent: r.sent,
						failed: r.failed,
						expired: r.expired,
						stateErrors: r.stateErrors,
					});
				}
			})
			.catch(() => console.error("scheduled delivery failed")),
	);
	// —— 每 15 分钟：告警升级 ——
	ctx.waitUntil(
		escalateAlerts(env, env.STATS || env.KV)
			.then((r) => { if (r.escalated) console.log("alert escalate:", { checked: r.checked, escalated: r.escalated }); })
			.catch((e) => console.error("escalate failed")),
	);
	// —— 每 15 分钟：有单/有待交付的机器掉线要说一声（客户可能正等着凭据）——
	ctx.waitUntil(
		watchOfflineDevices(env)
			.then((r) => { if (r.alerted) console.log("device offline:", { checked: r.checked, alerted: r.alerted }); })
			.catch(() => console.error("offline watch failed")),
	);

	// —— 每 4 小时才跑的重活 ——
	if (!isFourHourSlot(event.scheduledTime)) return;

	ctx.waitUntil(
		syncPostsToGitHub(env)
			.then((r) => console.log("sync:", { ok: r.ok === true, synced: typeof r.synced === "number" ? r.synced : 0 }))
			.catch((e) => console.error("sync failed")),
	);
	// 到期前 3 天提醒：每个订单只发一次；没有 EMAIL 绑定或发信失败都只记日志
	ctx.waitUntil(
		notifyExpiringOrders(env)
			.then((r) => console.log("rent notify:", { checked: r.checked, sent: r.sent }))
			.catch((e) => console.error("rent notify failed")),
	);
	// 到期释放：D1 找候选 + KV 逐单复核 + D1 原子释放（宽限期 24 小时）。
	// 之所以能恢复自动释放：旧实现扫 KV 列表，截断/并发会误伤有效订单；现在以 D1 事务为准，且逐单核对 KV 状态。
	ctx.waitUntil(
		releaseExpiredRentals(env)
			.then((r) => { if (r.released || r.needsReview) console.log("rent expiry:", { checked: r.checked, released: r.released, skipped: r.skipped, needsReview: r.needsReview }); })
			.catch(() => console.error("rent expiry failed")),
	);
	// 排队清理：预定单一直不付款会永久占着排队位置，把别人的「排第几」算歪。
	ctx.waitUntil(
		pruneQueue(env)
			.then((r) => { if (r.pruned) console.log("rent queue prune:", { checked: r.checked, pruned: r.pruned }); })
			.catch(() => console.error("rent queue prune failed")),
	);
	// 收款待确认：客户说付了、拖到 10 小时还没确认的，提醒一次（协议承诺 12 小时内确认）。
	ctx.waitUntil(
		notifyUnconfirmedPayments(env)
			.then((r) => { if (r.orders) console.log("rent unconfirmed:", { checked: r.checked, orders: r.orders, sent: r.sent }); })
			.catch(() => console.error("rent unconfirmed failed")),
	);
	// 催款：下单超 24 小时还没付款的单子，每天汇总一封
	ctx.waitUntil(
		notifyPendingOrders(env)
			.then((r) => console.log("rent pending:", { checked: r.checked, sent: r.sent }))
			.catch((e) => console.error("rent pending failed")),
	);
	// 每天 UTC 0 点：KV 与 D1 漂移检查（只报告，不自动纠正——哪边为准要看具体场景）
	if (new Date(event.scheduledTime).getUTCHours() === 0) {
		ctx.waitUntil(
			auditDrift(env)
				.then((r) => { if (r.ok && r.total > 0) console.log("rent drift:", { total: r.total, checked: r.checked }); })
				.catch(() => console.error("rent drift failed")),
		);
	}
	// 数据快照：每天一份，保留 30 天，防手滑改坏单条数据
	ctx.waitUntil(
		makeSnapshot(env)
			.then((r) => { if (r.ok) console.log("snapshot:", { keys: r.keys, bytes: r.bytes }); })
			.catch((e) => console.error("snapshot failed")),
	);
}

function html(body, status = 200) {
	return new Response(body, {
		status,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"x-robots-tag": "noindex",
		},
	});
}
