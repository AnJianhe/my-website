import { accountsEnabled, checkoutRentalAccount, handleRentalAccount, linkRentalOrder, rentalOwnsOrder, rentalSession } from "./account.js";
import { listKv } from "../kv-list.js";
/**
 * 租赁接口。KV 是最终一致存储，不支持原子检查/写入或跨区域读后写一致性。
 * 设备状态仅供参考，绝不能据此自动锁机；绑定、续期必须由管理员串行操作，
 * 并发操作、跨区域陈旧读取及部分写入仍可能产生冲突。本实现不具备生产安全保证；
 * 生产用途须迁移到支持事务/强一致性的存储，并重新设计可靠的执行机制。
 * 管理认证优先 Authorization: Bearer，兼容旧 ?token=（会泄露在日志中，应迁移）。
 * bind 接受 deliveredAt（带时区 ISO 时间）；返回一次 deviceToken，应安全交付给设备。
 * lease 使用 ?device=<公开设备号> 和 Authorization: Bearer <deviceToken>。
 * POST /rent/api/track 是公开转化埋点：只接受白名单步骤，写 KV rt:（30 天），
 * 同 IP 同步步骤 60 秒去重；任何失败都静默 204，绝不影响下单。
 */

import { dispatchAlert, shouldAlert } from "./alert.js";
import { completeDelivery, takeDelivery } from "./delivery.js";
import { recordReset } from "./reset.js";
import { reviewReset } from "./reset-review.js";
import { claimAndInsertOrder, pendingRotateDeviceIds, recordManualBinding, releaseDevice } from "./d1-store.js";
import { enqueueOrder } from "./queue-d1.js";
import { recordMetrics } from "./monitor.js";
import { notifyNewOrder, sendDeliveryCodeMail, sendOrderCodeMail } from "./notify.js";
import { checkSendLimit, issueCode, releaseSendLimit, verifyCode, verifyTicket } from "./otp.js";
import { customerDeposit, handleDepositReceipt, readDeposit } from "./deposit-kv.js";
import { allPrices, planLabel, priceFor } from "./pricing.js";
import { applyPromo, checkPromo, consumePromo, getPromo, normalizeCode } from "./promo.js";
import { getStock, getStockFromSnapshot, STOCK_SOURCES } from "./stock.js";
import { rotateTask, withRotatePending } from "./uu-rotate.js";
import { handleRentConfig } from "./config-api.js";
import { clearRustdeskCredentials, customerRustdeskCredential, normalizeRustdeskPassword } from "./rustdesk.js";
import { handleEnroll } from "./enroll.js";
import { hasHeartbeatD1, recordDeviceAlertD1, recordMetricsD1 } from "./heartbeat-d1.js";
import { authenticateDeviceToken, readDeviceAuthState, writeDeviceTokenD1 } from "./device-auth.js";

const ORDER_PREFIX = "ord:";
// 预订单定金：客户先付这笔锁位，交付时从全款里扣掉
const DEPOSIT_AMOUNT = 199;
/**
 * 定金上限：《民法典》第 586 条，定金不得超过主合同标的额的 20%。
 * 所以小单（比如 899/月）不能收 199，要按 20% 算出来 179。
 * 只有大单才用满 199。
 */
export function depositFor(amount) {
	const cap = Math.floor(Number(amount || 0) * 0.2);
	const value = Math.min(DEPOSIT_AMOUNT, cap);
	return value >= 50 ? value : 0; // 小于 50 就不收定金了，没意义
}
// 服务协议版本：改动条款时同步更新，订单里会留痕，出纠纷时能证明当时同意的是哪一版
const TERMS_VERSION = "2026-12-24b";
const DEVICE_PREFIX = "dev:";
const ADMIN_TOKEN_ENV = "ADMIN_TOKEN";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const NOTICE = "仅供参考；KV 最终一致，禁止用于自动锁定或可靠的即时状态判断。";

/* ---------- 转化埋点（推广用，只统计事件，不介入下单） ---------- */

const TRACK_PREFIX = "rt:";
const TRACK_DEDUPE_PREFIX = "rtd:";
const TRACK_STEPS = new Set(["view", "price", "cta", "form", "submit"]);
const TRACK_TTL = 60 * 60 * 24 * 30; // 30 天，与 stats.js 的 v: 一致
const TRACK_DEDUPE_TTL = 60; // KV expirationTtl 下限就是 60 秒，参考 stats.js 的 d:
const TRACK_SOURCE_MAX = 64;

function json(data, status = 200) {
	return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
// 展示缓存只保存保守结果；版本化 key 避免命中旧版可售缓存。
async function cachedStock(request, compute) {
	const store = typeof caches !== "undefined" && caches.default ? caches.default : null;
	const key = new Request(new URL(request.url).origin + "/rent/api/stock-display-v3", { method: "GET" });
	if (store) {
		try {
			const hit = await store.match(key);
			if (hit) {
				const data = await hit.json();
				return json({ ...data, available: 0, cached: true });
			}
		} catch { /* cache unavailable: compute normally */ }
	}
	const data = await compute();
	if (store) {
		try {
			const safe = { ...data, available: 0, cached: true, cachedAt: Date.now() };
			await store.put(key, new Response(JSON.stringify(safe), {
				headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300, s-maxage=300" },
			}));
		} catch { /* cache unavailable: next request computes again */ }
	}
	return json(data);
}
/**
 * 下单/查单用的库存：实时算失败时退回快照，但一律按「没有可租机器」处理。
 * 宁可让客户走预定、由人工确认，也不拿旧数据承诺立刻交付。
 */
async function stockForOrder(kv, source) {
	try {
		return await getStock(kv, source);
	} catch {
		const fallback = await getStockFromSnapshot(kv).catch(() => null);
		// 快照仅供参考，不能证明当前有可租设备。
		if (fallback && Number.isFinite(fallback.available)) return { ...fallback, available: 0, stale: true };
		return { available: 0, stale: true };
	}
}
async function readJson(request) {
	if (!(request.headers.get("content-type") || "").includes("application/json")) return null;
	try { return await request.json(); } catch { return null; }
}
function equal(a, b) {
	if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}
function adminOk(request, env, url) {
	const expected = env[ADMIN_TOKEN_ENV];
	if (typeof expected !== "string" || !expected) return false;
	// A supplied header always takes precedence, even when malformed or incorrect.
	const header = request.headers.get("authorization");
	const given = header !== null ? (/^Bearer\s+(\S+)$/i.exec(header)?.[1] || "") : (url.searchParams.get("token") || "");
	return equal(given, expected);
}
function randomHex(bytes) {
	const b = new Uint8Array(bytes);
	crypto.getRandomValues(b);
	return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function hashToken(token) {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return [...new Uint8Array(hash)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function noContent() {
	return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
// 来源页只保留 pathname 并截断；不存完整 referer，也不落盘 IP/UA。
function trackSource(value) {
	if (typeof value !== "string") return "";
	const path = value.split(/[?#]/, 1)[0];
	return path.startsWith("/") ? path.slice(0, TRACK_SOURCE_MAX) : "";
}
// rt:<北京时间日期>:<时间戳 base36>:<随机>。日期段让后台能按天精确 list，
// 避免像 v: 那样只看到按键排序的首批记录、拿不到今天的数据。
function trackKey(now) {
	const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
	return `${TRACK_PREFIX}${day}:${now.toString(36)}:${randomHex(4)}`;
}
// 同 IP 同步骤 60 秒内只记一次；IP 只参与计算去重键，不写入记录。
function trackDedupeKey(ip, step) {
	let hash = 0;
	const signature = ip + "|" + step;
	for (let i = 0; i < signature.length; i++) hash = (hash * 31 + signature.charCodeAt(i)) | 0;
	return TRACK_DEDUPE_PREFIX + (hash >>> 0).toString(36);
}
// 任何失败都静默返回 204：埋点绝不能影响下单，也无法被用来判断订单是否成功。
async function track(request, kv) {
	try {
		if (!kv || request.method !== "POST") return noContent();
		const body = await readJson(request);
		const step = body && typeof body === "object" && typeof body.s === "string" ? body.s : "";

		// 停留时长：独立统计，不进漏斗步骤，避免影响转化率计算
		if (step === "dwell") {
			const ms = Number(body.ms);
			if (!Number.isFinite(ms) || ms <= 300 || ms > 3600000) return noContent();
			// 去重：其它漏斗步骤都有 60 秒 IP 去重，dwell 分支之前漏了。
			// 这个分支每次都要读改写 dwl:<日期> 的当天聚合，没有去重时同一个 IP 反复发
			// 就能把「页面停留时长」灌成假数据（也会白耗 KV 写次数）。这里补同样的 60 秒桶。
			const ip = request.headers.get("cf-connecting-ip") || "";
			const dedupeKey = trackDedupeKey(ip, "dwell");
			if (await kv.get(dedupeKey)) return noContent();
			await kv.put(dedupeKey, "1", { expirationTtl: TRACK_DEDUPE_TTL });
			const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
			const dkey = "dwl:" + day;
			let agg = null;
			try {
				const rawAgg = await kv.get(dkey);
				agg = rawAgg ? JSON.parse(rawAgg) : null;
			} catch { agg = null; }
			if (!agg || typeof agg !== "object") agg = { day, count: 0, totalMs: 0, maxMs: 0, b10: 0, b30: 0, b60: 0, b180: 0 };
			agg.count += 1;
			agg.totalMs += ms;
			agg.maxMs = Math.max(agg.maxMs || 0, ms);
			if (ms < 10000) agg.b10 += 1;
			else if (ms < 30000) agg.b30 += 1;
			else if (ms < 60000) agg.b60 += 1;
			else if (ms < 180000) agg.b180 += 1;
			await kv.put(dkey, JSON.stringify(agg), { expirationTtl: TRACK_TTL });
			return noContent();
		}

		if (!TRACK_STEPS.has(step)) return noContent();
		const ip = request.headers.get("cf-connecting-ip") || "";
		const dedupeKey = trackDedupeKey(ip, step);
		if (await kv.get(dedupeKey)) return noContent();
		await kv.put(dedupeKey, "1", { expirationTtl: TRACK_DEDUPE_TTL });
		const now = Date.now();
		await kv.put(trackKey(now), JSON.stringify({ t: now, s: step, p: trackSource(body.p) }), { expirationTtl: TRACK_TTL });
	} catch { /* 静默：埋点失败不影响任何业务流程 */ }
	return noContent();
}
/* ---------- 用邮箱找回订单号的频控 ---------- */

// /order/find 每次都要 list 最多 500 个 ord: 键、逐条 get，命中时再发一封信；
// 之前完全没限流，一个人就能把 KV 读次数和 Resend 日额度（全站共享 100 封/天）打满，
// 打满之后验证码邮件、交付邮件全部发不出去。这里用与 otp.js 同款的
// 「UTC 天/小时分桶 + expirationTtl」做软上限；KV 没有 CAS，多区域并发下可能略超，但足以挡住刷接口。
const FIND_IP_PER_HOUR = 5;
const FIND_EMAIL_PER_DAY = 3;
const findDayKey = (now) => new Date(now).toISOString().slice(0, 10);
const findHourKey = (now) => new Date(now).toISOString().slice(0, 13);
function readCount(raw) {
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

function innerPath(pathname) {
	const base = "/rent/api";
	if (pathname === base) return "/";
	return pathname.startsWith(base + "/") ? pathname.slice(base.length) : pathname;
}
function validDate(y, m, d) {
	if (!Number.isInteger(y) || y < 2000 || y > 9999 || m < 1 || m > 12 || d < 1) return false;
	return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}
function validDateString(value) {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	return !!match && validDate(...match.slice(1).map(Number));
}
// Require an explicit offset, validate all fields rather than relying on Date.parse normalization.
function parseInstant(value) {
	if (typeof value !== "string") return null;
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
	if (!m) return null;
	const [y, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
	if (!validDate(y, month, day) || hour > 23 || minute > 59 || second > 59) return null;
	let offset = 0;
	if (m[8] !== "Z") {
		const oh = Number(m[8].slice(1, 3)), om = Number(m[8].slice(4, 6));
		if (oh > 14 || om > 59 || (oh === 14 && om !== 0)) return null;
		offset = (oh * 60 + om) * (m[8][0] === "+" ? 1 : -1);
	}
	return Date.UTC(y, month - 1, day, hour, minute, second, Number((m[7] || "").padEnd(3, "0"))) - offset * 60000;
}
// 业务时间统一按北京时间（Asia/Shanghai, UTC+08:00）算月：保留「交付时的墙上时间」，目标日超出当月天数时夹到月末。
// 这里曾经写的是 UTC+09:00（首尔），交付时刻落在 UTC 15:00–16:00 且跨月末时，
// +9 的「本地日期」会比北京时间早一天落到下个月，整月推算就可能差几天（如 2026-02-28T15:30Z 起租 1 个月，
// +8 得 03-28，+9 得 03-31）。全站其它地方（track 按天分桶等）都用 +8，这里改为一致。
function addMonths(timestamp, months) {
	const local = new Date(timestamp + 8 * 3600000);
	const total = local.getUTCFullYear() * 12 + local.getUTCMonth() + months;
	const year = Math.floor(total / 12), month = total % 12;
	if (year < 2000 || year > 9999) return null;
	const day = Math.min(local.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
	return Date.UTC(year, month, day, local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds(), local.getUTCMilliseconds()) - 8 * 3600000;
}
async function getOrder(kv, id) {
	const raw = await kv.get(ORDER_PREFIX + id);
	if (!raw) return null;
	try { const order = JSON.parse(raw); return order && typeof order === "object" ? order : null; } catch { return null; }
}
async function putOrder(kv, order) { await kv.put(ORDER_PREFIX + order.id, JSON.stringify(order)); }
/**
 * 客户侧对订单的写入只做「重读 + 最小合并」，绝不拿请求开始时读到的旧对象整单回写。
 *
 * 为什么：KV 是最终一致存储，没有 CAS。管理员点「确认到账」/绑定设备与客户点「我已付款」/
 * 传截图几乎同时发生时，「读整单 → 改两个字段 → 整单 put」会把管理员刚写进去的
 * status:"paid"、deviceId、deliveredAt、expiresAt、uuCode 全部回滚成旧值（lost update），
 * 之后滞留释放会把这单当成「未付款占机」收走。
 * 折中做法：重新读一次最新订单，只允许改 patch 里的字段，再写回；调用方仍应把权威信息
 * 优先写进独立键（pcl: / rcpt: / fullrcpt:），订单字段只为兼容现有读取方。
 * onlyIfMissing：只补「订单上还没有」的字段，避免把管理员/更早一次留下的时间戳覆盖掉。
 */
async function updateOrderFields(kv, id, patch, { onlyIfMissing = false } = {}) {
	const fresh = await getOrder(kv, id);
	if (!fresh || fresh.id !== id) return null; // 订单已被删除或损坏：不动它
	let changed = false;
	for (const [key, value] of Object.entries(patch)) {
		if (onlyIfMissing && Number(fresh[key]) > 0) continue;
		if (fresh[key] === value) continue;
		fresh[key] = value;
		changed = true;
	}
	if (changed) await putOrder(kv, fresh);
	return fresh;
}
function publicOrder(order) {
	const { deviceTokenHash, ...rest } = order;
	return rest;
}

async function handle(request, env) {
	const url = new URL(request.url), path = innerPath(url.pathname), kv = env.KV;
	const accounts = accountsEnabled(env);
	const customerDetails = async (o, checked, { showRemote }) => {
		const stock = await stockForOrder(kv, STOCK_SOURCES.ORDER_QUERY);
		// 连接凭据只在「已到账 + 已实际交付」后返回；只付定金或待交付时一律不给。
		const delivered = Number(o.deliveredAt) > 0 && o.deliveredAt <= Date.now();
		const showCredential = showRemote && o.status === "paid" && delivered && !!(o.uuCode || o.uuPass);
		// 补偿天数 / 退款资格只对「还在履约中的已付款订单」展示：
		// 订单已退款（status="refunded"）或已取消之后，refundEligibleAt 还留在订单上，
		// 客户页会同时显示「已退款」和「按协议你可以要求退款」，自相矛盾；
		// 补偿天数同理（退款之后这 N 天使用时间已经没有意义），一并按 status==="paid" 收口。
		const showAdjustment = o.status === "paid";
		// 定金抵扣展示：已确认（或被抵扣）的定金从应付里扣掉，给出「尾款」；
		// 只认人工核对过的 confirmed/applied，pending_review 的截图不算数。
		let depositRecord = null;
		try { depositRecord = await readDeposit(kv, o.id); } catch { depositRecord = null; }
		const depositConfirmed = depositRecord && (depositRecord.status === "confirmed" || depositRecord.status === "applied")
			? Number(depositRecord.amount) || 0 : 0;
		const balanceDue = ["paid", "refunded", "cancelled"].includes(o.status) ? 0 : Math.max(0, Number(o.amount || 0) - depositConfirmed);
		const payload = { ok: true, ticket: checked.ticket, ticketExp: checked.ticketExp, orderNo: o.id, planName: o.planName || "", amount: o.amount || 0, discount: o.discount || 0, status: o.status || "", reserved: o.status === "reserved", paid: o.status === "paid", startDate: o.startDate || "", receiptAt: o.receiptAt || 0, deposit: depositFor(o.amount), depositRecord: customerDeposit(depositRecord), depositConfirmed: depositConfirmed, balanceDue: balanceDue, nextFreeAt: stock.stale === true ? 0 : stock.nextFreeAt, stockUnverified: o.stockUnverified === true || stock.stale === true, fullReceiptSubmitted: !!(await kv.get("rcpt:" + o.id)), createdAt: o.createdAt || 0, paidAt: o.paidAt || 0, deliveredAt: o.deliveredAt || 0, expiresAt: o.expiresAt || 0, deviceId: o.deviceId || "", hasCredential: !!(o.uuCode || o.uuPass), uuCode: showCredential ? o.uuCode || "" : undefined, uuPass: showCredential ? o.uuPass || "" : undefined, compensationDays: showAdjustment ? Number(o.compensation?.days) || 0 : 0, refundEligible: showAdjustment && !!o.refundEligibleAt, resetPending: o.resetPending === true, releasedAt: o.releasedAt || 0, finishedAt: o.finishedAt || 0 };
		// Only a caller that has authenticated the order may opt in to credentials.
		const remote = showRemote ? customerRustdeskCredential(o) : null;
		if (remote) payload.remote = remote;
		return json(payload);
	};
	const verifyCustomerTicket = (store, order, token) => accounts
		? rentalSession(env, token).then((account) => rentalOwnsOrder(account, order))
		: verifyTicket(store, order, token);
	if (path.startsWith("/account/")) return handleRentalAccount(request, env, path, { readJson, getOrder, customerDetails });
	if (accounts && ["/order/otp", "/order/otp-verify", "/order/find"].includes(path)) {
		return json({ ok: false, error: "请使用租赁账号登录，或前往「我的机器」重置密码。" }, 410);
	}
	if (path === "/health") return json({ ok: true, kvBound: !!kv, combos: allPrices().length });
	// 一键装机报名：只支持 POST + x-enroll-code；一码一兑由 D1 原子核销，详见 enroll.js。
	if (path === "/enroll") return handleEnroll(request, env);
	// 专用配置密码会话：与设备 token / 管理员口令分离；未配置时由模块 fail closed。
	if (path.startsWith("/config/")) return handleRentConfig(request, env, path);
	// 公开埋点：无鉴权、不做业务判断、失败静默 204。
	if (path === "/track" && request.method === "POST") return track(request, kv);
	// 设备端上报 UU 远程凭据（Mac mini 上的定时脚本调用，用设备 token 认证）
	if (path === "/device/report" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const token = /^Bearer\s+([0-9a-f]{64})$/i.exec(request.headers.get("authorization") || "")?.[1];
		if (!token) return json({ ok: false, error: "缺少设备凭据" }, 401);
		const body = await readJson(request);
		const deviceId = String(body?.deviceId || "").trim();
		if (!/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) return json({ ok: false, error: "设备号格式不对" }, 400);
		// D1 优先（报名后的 token 只写 D1 也生效）；D1 没有 token 或是迁移前镜像时自动兼容 KV。
		const auth = await authenticateDeviceToken(env, kv, deviceId, token);
		if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status || 401);
		const rec = auth.rec;
		// 管理员远程恢复：管理员把一次性临时 RustDesk 密码写进 recover:<设备号>，
		// 仅对已通过设备 token 认证的本机心跳下发，由代理调用 root 助手写入 RustDesk。
		// 这是交付之外的应急通道：不写订单、不改交付状态、不绕过任何闸门。
		let recoverField = {};
		try {
			const rawRecover = await kv.get("recover:" + deviceId);
			if (rawRecover) {
				const parsedRecover = JSON.parse(rawRecover);
				const recoverPassword = normalizeRustdeskPassword(parsedRecover?.password);
				if (recoverPassword) recoverField = { recover: { password: recoverPassword, at: Number(parsedRecover.at) || 0 } };
			}
		} catch { recoverField = {}; }
		// 代理回传的恢复执行结果（v5.6+）：只保存短的固定状态串，供排查恢复是否成功。
		const recoverReport = typeof body?.recoverReport === "string" ? body.recoverReport.trim().slice(0, 200) : "";
		if (recoverReport && /^[A-Za-z0-9:_.= -]+$/.test(recoverReport)) {
			try { await kv.put("recoverreport:" + deviceId, JSON.stringify({ report: recoverReport, at: Date.now() })); } catch { /* 诊断记录失败不影响心跳 */ }
		}
		// 交付待办：每次心跳顺手查一次（单次 KV get），只回交付编号和订单号。
		// 验证码只落在订单上，由管理员/客户邮件获取，绝不随心跳下发。
		const pendingDelivery = await takeDelivery(kv, deviceId);
		const deliveryField = pendingDelivery ? { delivery: pendingDelivery } : {};
		// D1 is authoritative where configured; an unknown owner fails closed.
		let rotateOwnerSafe = !rec.orderId;
		if (rotateOwnerSafe && env.RENT_DB) {
			try { const owner = await env.RENT_DB.prepare("SELECT order_id FROM devices WHERE id = ?1").bind(deviceId).first(); rotateOwnerSafe = !!owner && !owner.order_id; }
			catch { rotateOwnerSafe = false; }
		}
		// 换新凭据待办：到期 / 退租 / 退款后旧验证码要作废，心跳里只回「哪一单、为什么」，
		// 代理自己调 assist reset-code 换新码，再 POST /device/rotate 确认。没有待办时不加这个字段。
		const pendingRotate = rotateOwnerSafe && rec.uuRotatePending && typeof rec.uuRotatePending === "object" ? rec.uuRotatePending : null;
		const rotateField = pendingRotate
			? { rotate: { orderId: String(pendingRotate.orderId || ""), reason: String(pendingRotate.reason || "") } }
			: {};
		// 这个接口只做两件事：上报运行指标、取交付待办。
		// 曾经它还会把 body 里的 code/pass 直接写进订单——那等于开了一条绕过「交付前必须隔离重置」
		// 的侧门（不需要 deliveryId，也不需要重置记录）。凭据只能经 /device/delivery 落库，那里有闸门。
		const ignoredCredential = !!(body?.code || body?.pass);
		if (ignoredCredential) console.log({ event: "device_report_credential_ignored", deviceId });

		// 运行指标（可选）：评估风险，必要时告警
		let alertSent = null;
		if (body?.metrics && typeof body.metrics === "object") {
			// 代理自报版本（可选）：只接受短的字母数字点号串，用来判断 Mac 是否已升级
			const agentVersion = String(body?.agentVersion || "").trim();
			const safeVersion = /^[0-9A-Za-z.]{1,20}$/.test(agentVersion) ? agentVersion : "";
			// 绑定 RENT_DB 时心跳只写 D1（不再回写 KV dev:/met:）；rec 只在 D1 还没有
			// 这台设备的心跳行时，用来延续旧的 cpuStreak/lastNetTx/agentVersion。
			const { risk, alert } = hasHeartbeatD1(env)
				? await recordMetricsD1(env, deviceId, body.metrics, safeVersion, rec)
				: await recordMetrics(kv, deviceId, body.metrics, safeVersion);
			let firstAlert = true;
			if (alert) {
				try { firstAlert = await shouldAlert(kv, deviceId + ":" + alert.codes.join("+"), env); }
				catch { firstAlert = true; } // 去重失败时宁可重复通知，也不能吞掉 P0
			}
			if (alert && firstAlert) {
				const at = Date.now();
				try {
					if (hasHeartbeatD1(env)) await recordDeviceAlertD1(env, { ...alert, at }, at);
					else await kv.put("alt:" + deviceId + ":" + at, JSON.stringify({ ...alert, at }), { expirationTtl: 60 * 60 * 24 * 200 });
				} catch {
					// 告警记录落库失败不能阻断真正的 P0 通知，也不能把失败伪装成已记录。
					console.log({ event: "alert_record_failed", deviceId, level: alert.level });
				}
				alertSent = await dispatchAlert(env, alert.level, "[租机告警] " + deviceId + " · " + alert.level, alert.detail);
				// P1 发出 30 分钟没人处理，升级成电话
				if (alert.level === "P1") {
					try {
						const { scheduleEscalation } = await import("./alert.js");
						await scheduleEscalation(env, kv, "[租机告警] " + deviceId + " 未处理，已升级", alert.detail);
					} catch {
						console.log({ event: "alert_escalation_schedule_failed", deviceId, level: alert.level });
					}
				}
				console.log("alert: 已触发");
			}
			return json({ ok: true, risk, alert: alertSent, ...deliveryField, ...rotateField, ...recoverField });
		}

		// 只要带了指标或心跳就正常回；凭据不再走这里。
		return json({ ok: true, at: Date.now(), ...deliveryField, ...rotateField, ...recoverField, ignoredCredential });
	}
	// 设备确认 UU 验证码轮换结果（到期 / 退租 / 退款后代理调完 assist reset-code 回来确认）。
	// 鉴权方式与 /device/report 一致：Bearer 设备 token + body.deviceId。
	// 成功：清 dev.uuRotatePending、写 dev.uuRotatedAt；对应订单清 uuRotatePending、写 uuCredentialsRotatedAt。
	// 失败/带 error：只回 ok 不清待办（下次心跳还会下发 rotate），不抛错阻断心跳。
	if (path === "/device/rotate" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const token = /^Bearer\s+([0-9a-f]{64})$/i.exec(request.headers.get("authorization") || "")?.[1];
		if (!token) return json({ ok: false, error: "缺少设备凭据" }, 401);
		const body = await readJson(request);
		const deviceId = String(body?.deviceId || "").trim();
		if (!/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) return json({ ok: false, error: "设备号格式不对" }, 400);
		const auth = await authenticateDeviceToken(env, kv, deviceId, token);
		if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status || 401);
		const rec = auth.rec;
		if (rec.orderId) return json({ ok: false, error: "设备已有当前租客，不能确认旧轮换" }, 409);
		if (env.RENT_DB) {
			try { const owner = await env.RENT_DB.prepare("SELECT order_id FROM devices WHERE id = ?1").bind(deviceId).first(); if (!owner || owner.order_id) return json({ ok: false, error: "设备归属不明或已被占用" }, 409); }
			catch { return json({ ok: false, error: "设备归属检查失败" }, 503); }
		}
		const now = Date.now();
		const task = rec.uuRotatePending && typeof rec.uuRotatePending === "object" ? rec.uuRotatePending : null;
		const error = typeof body?.error === "string" ? body.error.trim().slice(0, 200) : "";
		// 只有明确 rotated:true 且没有 error 才算成功：宁可下次心跳重试，也不能把没换掉的旧码当成已失效。
		if (body?.rotated !== true || error) {
			if (task) console.log({ event: "device_rotate_failed", deviceId, orderId: String(task.orderId || ""), error: error || "rotated!=true", at: now });
			return json({ ok: true, deviceId, rotated: false, retry: true, orderId: task ? String(task.orderId || "") : "" });
		}
		if (!task) {
			// 幂等：重复上报（或本来就没有待办）一律返回 ok，不改动任何时间戳。
			return json({ ok: true, deviceId, rotated: true, duplicate: true });
		}
		const orderId = String(task.orderId || "");
		// 设备记录只改待办与轮换时间，保留 tokenHash / assignments / metrics 等原有字段。
		// 以 KV 现有字段为底（保留 uuRotatePending 以外的所有历史字段），tokenHash/orderId 用已校验的
		// D1 权威值覆盖，避免把 KV 里可能滞后的旧 token 再写回去。
		const next = {
			...(auth.kvRec && typeof auth.kvRec === "object" ? auth.kvRec : rec),
			tokenHash: auth.tokenHash,
			orderId: rec.orderId,
			uuRotatedAt: now,
		};
		delete next.uuRotatePending;
		await kv.put(DEVICE_PREFIX + deviceId, JSON.stringify(next));
		// 订单可能已经被删除/清理：拿不到就忽略，不影响设备侧确认成功。
		if (orderId) {
			try {
				const order = await getOrder(kv, orderId);
				if (order && order.id === orderId) {
					order.uuRotatePending = false;
					order.uuCredentialsRotatedAt = now;
					await putOrder(kv, order);
				}
			} catch { /* 订单回写失败不阻塞设备确认 */ }
		}
		return json({ ok: true, deviceId, rotated: true, duplicate: false, orderId, rotatedAt: now });
	}
	// 设备提交脱敏摘要以做删除前审查；结果仅作建议，不改计划或交付状态。
	if (path === "/device/reset-review" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const token = /^Bearer\s+([0-9a-f]{64})$/i.exec(request.headers.get("authorization") || "")?.[1];
		if (!token) return json({ ok: false, error: "缺少设备凭据" }, 401);
		const body = await readJson(request);
		const deviceId = String(body?.deviceId || "").trim();
		if (!/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) return json({ ok: false, error: "设备号格式不对" }, 400);
		const auth = await authenticateDeviceToken(env, kv, deviceId, token);
		if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status || 401);
		const pending = await takeDelivery(kv, deviceId);
		if (!pending || pending.deliveryId !== body?.deliveryId) return json({ ok: false, error: "交付不匹配" }, 409);
		if (!Array.isArray(body.items) || body.items.length > 64 || body.items.some(x => typeof x !== "string" || x.length > 160)) return json({ ok: false, error: "计划格式不对" }, 400);
		try {
			const result = await reviewReset(kv, env.DEEPSEEK_API_KEY, deviceId, pending.deliveryId, { items: body.items, phase: "pre_reset", scriptVersion: body.scriptVersion });
			return json({ ok: true, reviewStatus: result.status });
		} catch { return json({ ok: false, error: "审查日志暂不可用" }, 503); }
	}
	// 设备上报交付前的客户隔离重置结果（Mac 上跑完 reset-macos.sh 后调用）。
	// 认证方式与 /device/delivery 一致：Bearer 设备 token + body.deviceId。
	// 只接受绑定了当前 pending 交付编号的上报；completeDelivery 会据此放行或拒绝凭据。
	if (path === "/device/reset" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const token = /^Bearer\s+([0-9a-f]{64})$/i.exec(request.headers.get("authorization") || "")?.[1];
		if (!token) return json({ ok: false, error: "缺少设备凭据" }, 401);
		const body = await readJson(request);
		const deviceId = String(body?.deviceId || "").trim();
		if (!/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) return json({ ok: false, error: "设备号格式不对" }, 400);
		const auth = await authenticateDeviceToken(env, kv, deviceId, token);
		if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status || 401);
		const result = await recordReset(kv, deviceId, {
			deliveryId: body?.deliveryId,
			passed: body?.passed,
			items: body?.items,
			reason: body?.reason,
			scriptVersion: body?.scriptVersion,
			agentVersion: body?.agentVersion,
		});
		if (!result.ok) return json({ ok: false, error: result.error }, result.status || 400);
		// Advisory only: failures cannot alter the reset or delivery result.
		try { await reviewReset(kv, env.DEEPSEEK_API_KEY, deviceId, result.deliveryId, { ...body, phase: "post_reset" }); }
		catch { /* diagnostic storage unavailable; preserve existing reset behavior */ }
		return json({ ok: true, deviceId: result.deviceId, deliveryId: result.deliveryId, resetAt: result.resetAt });
	}
	// 设备回传交付结果：刷新完 UU 验证码后，把协助 ID 和验证码交上来，服务端转发给客户邮箱
	if (path === "/device/delivery" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const token = /^Bearer\s+([0-9a-f]{64})$/i.exec(request.headers.get("authorization") || "")?.[1];
		if (!token) return json({ ok: false, error: "缺少设备凭据" }, 401);
		const body = await readJson(request);
		const deviceId = String(body?.deviceId || "").trim();
		if (!/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) return json({ ok: false, error: "设备号格式不对" }, 400);
		const auth = await authenticateDeviceToken(env, kv, deviceId, token);
		if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status || 401);
		const result = await completeDelivery(kv, deviceId, String(body?.deliveryId || "").trim(), {
			provider: body?.provider,
			assistId: body?.assistId,
			code: body?.code,
			rustdeskId: body?.rustdeskId,
			rustdeskPassword: body?.rustdeskPassword,
		});
		if (!result.ok) return json({ ok: false, error: result.error }, result.status || 400);
		// 发信失败不影响交付：凭据已经写进订单，后台能看到并人工补发。
		// 重复提交同一份凭据不再重复发信，避免给客户刷邮件。
		let mailed = false;
		if (!result.duplicate) {
			const mail = await sendDeliveryCodeMail(env, result.order, result.order.remoteProvider === "rustdesk" ? {} : {
				assistId: result.order.uuAssistId,
				code: result.order.uuPass,
			});
			mailed = mail.sent === true;
			// 把发信结果记进订单：后台据此提示「邮件可能没发出」，并提供重发入口。
			try {
				result.order.deliveryMailState = mailed ? "sent" : "failed";
				result.order.deliveryMailAt = Date.now();
				if (mailed) result.order.deliveredMailedAt = result.order.deliveryMailAt;
				await putOrder(kv, result.order);
			} catch { /* 记录失败不影响交付结果 */ }
		}
		return json({ ok: true, orderId: result.orderId, deliveryState: "done", duplicate: result.duplicate === true, mailed });
	}
	// 自助开票 / 报障：必须持有该订单的邮箱验证票据，避免他人凭订单号代提。
	if (path === "/order/request" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const body = await readJson(request);
		const no = String(body?.orderNo || "").trim();
		if (!/^[a-f0-9]{16}$/.test(no)) return json({ ok: false, error: "订单号格式不对" }, 400);
		const kind = String(body?.kind || "").trim();
		if (kind !== "invoice" && kind !== "fault") return json({ ok: false, error: "请选择开票或报障" }, 400);
		const detail = String(body?.detail || "").trim();
		if (!detail || detail.length > 500) return json({ ok: false, error: "请填写 1~500 字的说明" }, 400);
		const o = await getOrder(kv, no);
		if (!o || o.id !== no) return json({ ok: false, error: "验证失败，请核对订单号或重新验证邮箱。" }, 401);
		if (!(await verifyCustomerTicket(kv, o, body?.ticket))) return json({ ok: false, error: "验证失败，请重新登录并查询订单。" }, 401);
		const at = Date.now();
		// 只追加独立的请求记录，不改订单本体（KV 读改写会覆盖并发写入）。
		await kv.put("req:" + no + ":" + at, JSON.stringify({ orderId: no, kind, detail, at }), { expirationTtl: 180 * 24 * 3600 });
		return json({ ok: true, message: "已提交，我们会尽快联系你处理。" });
	}
	// 客户按订单号查自己的单（只回套餐和金额，不回姓名/联系方式/IP）
	if (path === "/order" && request.method === "GET") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const no = String(url.searchParams.get("no") || "").trim();
		if (!/^[a-f0-9]{16}$/.test(no)) return json({ ok: false, error: "订单号是 16 位字母数字，请核对" }, 400);
		if (accounts) return json({ ok: false, error: "请登录租赁账号后查询订单。" }, 401);
		const o = await getOrder(kv, no);
		if (!o || o.id !== no) return json({ ok: false, error: "没有这个订单，请核对订单号" }, 404);
		const stock = await stockForOrder(kv, STOCK_SOURCES.ORDER_QUERY);
		const payload = {
			ok: true,
			orderNo: o.id,
			planName: o.planName || "",
			amount: o.amount || 0,
			discount: o.discount || 0,
			status: o.status || "",
			reserved: o.status === "reserved",
			paid: o.status === "paid",
			startDate: o.startDate || "",
			receiptAt: o.receiptAt || 0,
			deposit: depositFor(o.amount),
			nextFreeAt: stock.stale === true ? 0 : stock.nextFreeAt,
			stockUnverified: o.stockUnverified === true || stock.stale === true,
			// 进度条与倒计时要用
			createdAt: o.createdAt || 0,
			paidAt: o.paidAt || 0,
			deliveredAt: o.deliveredAt || 0,
			expiresAt: o.expiresAt || 0,
			deviceId: o.deviceId || "",
			hasCredential: !!(o.uuCode || o.uuPass),
		};
		// 仅知道邮箱不能证明邮箱所有权，远程连接凭据不通过公开接口返回。
		// 客户可联系客服获取，待引入可靠的邮箱所有权验证后再恢复自助查询。
		return json(payload);
	}
	// KV is eventually consistent: concurrent OTP attempts, issuance, deletion and
	// quota updates are not atomic, so one-time use and limits are best effort only.
	if ((path === "/order/otp" || path === "/order/otp-verify") && request.method === "POST") {
		if (!kv || !env.RESEND_API_KEY) return json({ ok: false, error: "验证服务暂不可用" }, 503);
		const body = await readJson(request);
		const no = String(body?.no || "").trim().toLowerCase();
		if (!/^[a-f0-9]{16}$/.test(no)) return json({ ok: false, error: "请核对订单号" }, 400);
		try {
			const o = await getOrder(kv, no);
			if (!o || o.id !== no || !o.email || (path === "/order/otp" && String(body?.email || "").trim().toLowerCase() !== String(o.email).trim().toLowerCase())) return json({ ok: false, error: "验证失败，请核对信息或联系客服。" }, 400);
			if (path === "/order/otp") {
				const ip = request.headers.get("cf-connecting-ip") || "";
				const limit = await checkSendLimit(kv, o, { ip });
				if (!limit.ok) return json({ ok: false, error: "操作过于频繁，请稍后重试。" }, 429);
				// 发码和退额度用同一个 now：跨天/跨小时时不会因为两次取时间不同而退错桶。
				const issuedAt = Date.now();
				const issued = await issueCode(kv, o, { ip, now: issuedAt });
				const mail = await sendOrderCodeMail(env, o, issued.code);
				if (!mail.sent) {
					await kv.delete("otp:" + no);
					// 发信失败必须把刚占用的「邮箱每天 5 次 / 全局每天 60 次 / IP 每小时 10 次」退回去。
					// releaseSendLimit 早就写好了却一直没人调用：Resend 一抖，额度就被白吃掉，
					// 打满之后所有客户都不能查单、传截图、退租（Resend 日额度全站共享）。
					// 订单间隔计数（otlr:）故意保留，避免客户连点刷发信。
					try { await releaseSendLimit(kv, o, { ip, now: issuedAt }); } catch { /* 退额度失败不改变对外提示 */ }
					return json({ ok: false, error: "验证码未发送，请稍后重试。" }, 503);
				}
				return json({ ok: true, message: "验证码已发送至下单邮箱，请查收。" });
			}
			const checked = await verifyCode(kv, o, body?.code);
			if (!checked.ok) return json({ ok: false, error: "验证失败，请核对信息或重新获取验证码。" }, 400);
			return await customerDetails(o, checked, { showRemote: true });
		} catch { return json({ ok: false, error: "验证服务暂不可用" }, 503); }
	}
	// 用邮箱找回订单号：把订单号寄到该邮箱，接口本身不返回任何订单数据（避免按邮箱枚举）。
	if (path === "/order/find" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const body = await readJson(request);
		const email = String(body?.email || "").trim().toLowerCase();
		if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
			return json({ ok: false, error: "请填写下单时用的邮箱" }, 400);
		}
		// 无论有没有命中，都回同一句话，不泄露某个邮箱是否存在订单。
		const reply = { ok: true, message: "如果这个邮箱有订单，订单号已发到该邮箱，请连同垃圾邮件箱一起查看。" };
		if (!env.RESEND_API_KEY) return json(reply);
		// 频控：同 IP 每小时 5 次、同邮箱每天 3 次。命中后直接 429，既不去 list 订单也不发信。
		// 429 文案不区分「这个邮箱有没有订单」，不会变成邮箱枚举工具。
		const now = Date.now();
		const ip = request.headers.get("cf-connecting-ip") || "";
		const emailKey = "fndd:" + (await hashToken(email)) + ":" + findDayKey(now);
		const emailCount = readCount(await kv.get(emailKey));
		if (emailCount >= FIND_EMAIL_PER_DAY) return json({ ok: false, error: "操作过于频繁，请稍后再试。" }, 429);
		let ipKey = "";
		let ipCount = 0;
		if (ip) {
			ipKey = "fndp:" + ip + ":" + findHourKey(now);
			ipCount = readCount(await kv.get(ipKey));
			if (ipCount >= FIND_IP_PER_HOUR) return json({ ok: false, error: "操作过于频繁，请稍后再试。" }, 429);
		}
		// 先记额度再干活：软上限，多区域并发时可能略微超发，但不会让额度和实际发信量脱钩太多。
		await kv.put(emailKey, String(emailCount + 1), { expirationTtl: 86400 });
		if (ipKey) await kv.put(ipKey, String(ipCount + 1), { expirationTtl: 3600 });
		try {
			// 已知限制：这里只 list 一页（limit 500，不跟进 cursor / list_complete）。
			// KV list 按 key 字典序返回，而订单号是随机 16 位，所以订单数超过 500 之后，
			// 排在后面的订单会「随机查不到」——接口话术不变（避免泄露邮箱是否存在订单），
			// 但确实会静默漏掉。彻底解决要把订单表迁到 D1，按 email 建索引查询；
			// 在迁移之前，别把「没收到邮件」当成「这个邮箱没有订单」。
			const listed = await listKv(kv, "http.rent.order.find", { prefix: "ord:", limit: 500 });
			const found = [];
			for (const key of listed.keys) {
				const raw = await kv.get(key.name);
				if (!raw) continue;
				let o;
				try { o = JSON.parse(raw); } catch { continue; }
				if (!o || !o.email || String(o.email).trim().toLowerCase() !== email) continue;
				found.push(o);
				if (found.length >= 10) break;
			}
			if (found.length) {
				const stateText = (s) => (s === "paid" ? "已付款" : s === "reserved" ? "预定中" : s === "refunded" ? "已退款" : "待付款");
				const lines = ["你好，", "", "这是用该邮箱下单的 CatHe 租赁订单：", ""];
				for (const o of found) {
					lines.push("订单号：" + o.id + "　套餐：" + (o.planName || "-") + "　状态：" + stateText(o.status));
				}
				lines.push("", "打开 https://mycathe.cn/rent ，填订单号与这个邮箱即可查询详情、付定金。", "", "如果这不是你本人操作，忽略这封邮件即可，订单不会有任何变化。", "", "— CatHe");
				await fetch("https://api.resend.com/emails", {
					method: "POST",
					headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
					body: JSON.stringify({
						from: env.MAIL_FROM || "CatHe 租赁 <rent@mail.mycathe.cn>",
						to: [email],
						subject: "你的租赁订单号",
						text: lines.join("\n"),
					}),
				});
			}
		} catch { /* 统一话术：失败也不透露邮箱是否存在订单 */ }
		return json(reply);
	}
	if (path === "/order" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const body = await readJson(request);
		if (!body || typeof body !== "object") return json({ ok: false, error: "请求格式错误" }, 400);
		const name = String(body.name || "").trim(), contact = String(body.contact || "").trim();
		const email = String(body.email || "").trim().toLowerCase();
		const startDate = String(body.startDate || "").trim();
		const platform = String(body.platform || "").trim();
		const tier = String(body.tier || "").trim();
		const months = Number(body.months);
		const note = String(body.note || "").trim().slice(0, 300);
		if (name.length < 2 || name.length > 20) return json({ ok: false, error: "姓名请填 2–20 个字" }, 400);
		if (contact.length < 3 || contact.length > 60) return json({ ok: false, error: "请填写有效的联系方式" }, 400);
		// 交付凭据发邮箱，所以邮箱是必填
		if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
			return json({ ok: false, error: "请填写有效邮箱，交付信息会发到这里" }, 400);
		}
		// 价格只认服务端这张表，前端传什么金额都不采信
		// 幂等：同一个 requestId 只建一单。客户端在「提交」时生成、网络失败重试时复用，
		// 服务端把它映射到订单号（24 小时），重复请求直接返回原来那单，不再占第二台设备。
		const requestId = typeof body.requestId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(body.requestId) ? body.requestId : "";
		const checkout = accounts ? await checkoutRentalAccount(env, request, email, body.password) : null;
		if (checkout?.response) return checkout.response;
		if (requestId) {
			let seen = null;
			try { seen = JSON.parse((await kv.get("req:" + requestId)) || "null"); } catch { seen = null; }
			if (seen && typeof seen.orderNo === "string") {
				const prev = await getOrder(kv, seen.orderNo);
				if (prev && (!checkout || rentalOwnsOrder(checkout.account, prev))) {
					return json({
						ok: true, duplicate: true, orderNo: prev.id,
						amount: prev.amount || 0, discount: prev.discount || 0,
						deposit: depositFor(prev.amount || 0), planName: prev.planName || "",
						reserved: prev.status === "reserved",
						nextFreeAt: 0, stockUnverified: prev.stockUnverified === true,
						message: "这次提交已经处理过，返回的是同一张订单，没有重复下单。",
					});
				}
			}
		}

		const baseAmount = priceFor(platform, tier, months);
		if (baseAmount === null) return json({ ok: false, error: "请选择有效的套餐" }, 400);
		if (!validDateString(startDate)) return json({ ok: false, error: "请选择有效的期望开始日期" }, 400);
		// 优惠码：服务端再校验一次，前端算的只是预览
		let amount = baseAmount;
		let discount = 0;
		let promo = null;
		const code = normalizeCode(body.code);
		if (code) {
			const found = await getPromo(kv, code);
			const chk = checkPromo(found);
			if (!chk.ok) return json({ ok: false, error: "优惠码不可用：" + chk.reason }, 400);
			promo = chk.promo;
			const applied = applyPromo(promo, baseAmount);
			amount = applied.amount;
			discount = applied.discount;
		}
		// 库存：现在没有可租机器时，不直接成交，转为「预定」并保留名额
		const stock = await stockForOrder(kv, STOCK_SOURCES.ORDER_CREATE);
		const reservedByStock = stock.available <= 0;
		const id = randomHex(8);
		const order = { id, name, contact, email, stockUnverified: stock.stale === true, termsVersion: TERMS_VERSION, agreedAt: Date.now(), platform, tier, months, amount, baseAmount, discount, code: promo ? promo.code : "", plan: `${platform}:${tier}:${months}`, planName: planLabel(platform, tier, months), startDate, note, status: reservedByStock ? "reserved" : "pending", reservedAt: reservedByStock ? Date.now() : 0, deviceId: "", expiresAt: 0, rustdeskId: "", rustdeskPassword: "", rustdeskUpdatedAt: 0, rustdeskPasswordUpdatedAt: 0, rustdeskRevokedAt: 0, createdAt: Date.now(), ip: request.headers.get("cf-connecting-ip") || "" };
		// 经营分析用的来源信息（只用 Cloudflare 的城市级，不要精确定位）
		const cfProps = request.cf || {};
		const refHeader = request.headers.get("referer") || "";
		let refHost = "";
		try { refHost = refHeader ? new URL(refHeader).hostname : ""; } catch { refHost = ""; }
		order.geo = { city: cfProps.city || "", region: cfProps.region || "", country: cfProps.country || "" };
		order.refHost = refHost.slice(0, 80);
		if (checkout) {
			order.rentalAccountId = checkout.account.id;
			await linkRentalOrder(env, checkout.account, order);
		}
		// D1 是「有没有货」的权威：在事务里认领一台设备，抢不到就是预定单。
		// 没绑定 RENT_DB（本地/预览）时返回 null，退回纯 KV 判断。
		let reserved = reservedByStock;
		try {
			// 还没换完 UU 验证码的设备不能认领给新单：否则新单付款后待办未清、设备被占死。
			const rotateBlocked = await pendingRotateDeviceIds(env, kv);
			const claimedResult = await claimAndInsertOrder(env, order, { exclude: rotateBlocked });
			if (claimedResult) {
				reserved = claimedResult.reserved;
				if (claimedResult.claimed) order.deviceId = claimedResult.claimed;
				if (reserved) order.reservedAt = Date.now();
			}
		} catch (error) {
			// D1 出错不能让客户下单失败：退回 KV 判断，但标记出来便于排查
			console.log("d1 claim failed");
			order.stockUnverified = true;
		}
		order.status = reserved ? "reserved" : "pending";
		// 非预定单下单时就核销优惠码；在订单上留痕，避免后台「确认到账」再核销一次。
		// 预定单这里不核销、也不留痕（等真正成交时由后台补核）。
		if (promo && !reserved) order.promoConsumedAt = Date.now();
		try {
			await putOrder(kv, order);
		} catch (error) {
			// D1 已经把这台设备认领给这单了，但 KV 没写下订单。不补偿的话：
			// 台账里查不到这单 → 滞留释放跳过、到期释放也选不中 → 设备永久占死。
			// 这里立刻把 D1 的占用还回去，宁可让客户重试，也不留隐形占用。
			await releaseDevice(env, id).catch(() => null);
			return json({ ok: false, error: "下单未完成，请重试；如已重复提交请联系客服核对" }, 503);
		}
		// 没抢到机器就进排队表：只记先后顺序，不自动分配（预定单还没付清，不能押库存）。
		if (reserved) {
			const queueJob = enqueueOrder(env, { orderId: id }).catch(() => null);
			if (env.ctx && typeof env.ctx.waitUntil === "function") env.ctx.waitUntil(queueJob);
			else await queueJob;
		}
		if (requestId) { try { await kv.put("req:" + requestId, JSON.stringify({ orderNo: id, at: Date.now() }), { expirationTtl: 86400 }); } catch { /* 记录失败只会少一层幂等，不影响已建好的订单 */ } }
		// 核销优惠码：预定还没付款，先不占用，等真正成交再核销
		if (promo && !reserved) await consumePromo(kv, promo);
		// 邮件通知：用 waitUntil 异步发，不拖慢下单响应，也不让发信失败影响订单
		const job = notifyNewOrder(env, env.ctx, order);
		if (env.ctx && typeof env.ctx.waitUntil === "function") env.ctx.waitUntil(job);
		else await job;
		return json({ ok: true, orderNo: id, amount, discount, deposit: depositFor(amount), planName: order.planName, reserved, nextFreeAt: stock.stale === true ? 0 : stock.nextFreeAt, stockUnverified: order.stockUnverified === true });
	}
	// 客户说「我已付款」：只做提醒，不改订单状态（是否到账必须人工核对）
	if (path === "/order/paid-claim" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		const body = await readJson(request);
		if (!body || typeof body !== "object") return json({ ok: false, error: "请求格式错误" }, 400);
		const no = String(body.no || "").trim().toLowerCase();
		if (!/^[a-f0-9]{16}$/.test(no)) return json({ ok: false, error: "订单号格式不对" }, 400);
		const order = await getOrder(kv, no);
		if (!order || order.id !== no) return json({ ok: false, error: "没有这个订单，请核对订单号" }, 404);
		if (order.status === "paid") return json({ ok: true, alreadyPaid: true, message: "这单已经确认到账了，不用重复提交。" });
		const now = Date.now();
		// 客户侧只写独立键 pcl:<订单号>，以它作为「客户说已付款」的权威记录；
		// 不再拿请求开头读到的旧订单对象整单写回 —— 管理员同时点「确认到账」/绑定设备时，
		// 旧对象会把 status/deviceId/deliveredAt/expiresAt/uuCode 一起回滚（lost update）。
		let previous = null;
		try { previous = JSON.parse((await kv.get("pcl:" + no)) || "null"); } catch { previous = null; }
		const prevAt = Math.max(Number(order.paidClaimedAt) || 0, Number(previous?.at) || 0);
		// 同一单 10 分钟内只提醒一次，避免客户连点刷屏
		if (prevAt && now - prevAt < 10 * 60 * 1000) {
			return json({ ok: true, duplicate: true, message: "已经收到你的付款提醒，我核对到账后会联系你。" });
		}
		const count = Math.max(Number(order.paidClaimCount) || 0, Number(previous?.count) || 0) + 1;
		await kv.put("pcl:" + no, JSON.stringify({ at: now, count }));
		// 兼容现有读取方（late-confirm.js 的 12/24 小时补偿、后台待确认列表只读订单字段，
		// 且它们不在本次改动范围内）：重读最新订单，只补「订单上还不存在」的时间戳，
		// 不碰其它任何字段，所以并发写回不会再覆盖管理员的修改。
		try {
			await updateOrderFields(kv, no, { paidClaimedAt: now, paidClaimCount: count }, { onlyIfMissing: true });
		} catch { /* 兼容字段写失败不影响「已收到提醒」这个结果 */ }
		// 只发给管理员：金额和订单号，不带任何凭据或客户隐私
		try {
			await dispatchAlert(env, "P1", "[客户已付款] 订单 " + no, [
				"客户点了我已付款，请核对到账",
				"订单：" + no,
				"金额：¥" + Number(order.amount || 0).toLocaleString("zh-CN") + (order.status === "reserved" ? "（预定单）" : ""),
			]);
		} catch { /* 告警失败不影响客户看到的提示 */ }
		return json({ ok: true, message: "已通知客服，核对到账后会尽快联系你确认交付。" });
	}
	// 客户自助退租：「我用完了」。必须先用订单邮箱验证码换票据（ticket），
	// 只作用于自己的订单，效果是把设备释放回池子、清掉凭据，并标记待清理。
	// 为什么不 silently 删：数据是客户的，必须由他点一下确认；同时也是「到期后自动清」
	// 之外的另一条出口——没到期的客户想提前退租，可以自己收尾。
	if (path === "/order/finish" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 503);
		const body = await readJson(request);
		const no = String(body?.no || "").trim().toLowerCase();
		if (!/^[a-f0-9]{16}$/.test(no)) return json({ ok: false, error: "请核对订单号" }, 400);
		const initial = await getOrder(kv, no);
		if (!initial || initial.id !== no) return json({ ok: false, error: "验证失败，请核对信息或联系客服。" }, 400);
		if (!(await verifyCustomerTicket(kv, initial, body?.ticket))) return json({ ok: false, error: "验证失败，请重新登录并查询订单。" }, 401);
		// 验证期间管理员可能已经确认到账 / 绑定设备 / 退款 / 续期 / 加备注。
		// 退租只写自己拥有的字段，且必须以「写前重读」的最新订单为准：拿请求开头的旧对象整单写回
		// 会把管理员刚写进去的 status/deviceId/expiresAt/... 全部回滚（lost update），
		// 甚至出现「订单已退款却又被写回已付款」「刚绑定的设备没被释放」。
		const fresh = await getOrder(kv, no);
		if (!fresh || fresh.id !== no) return json({ ok: false, error: "验证失败，请核对信息或联系客服。" }, 400);
		if (fresh.finishedAt) {
			return json({ ok: true, duplicate: true, message: "这单已经退租过了，机器和数据都已回收。" });
		}
		if (fresh.status === "refunded" || fresh.status === "cancelled") {
			return json({ ok: false, error: "这单已经是关闭状态，无需再退租。" }, 409);
		}
		// 还没付款的单没有「退租」这回事：以前这里会照样写 finishedAt/resetPending，
		// 留下一张「既没付款、又标了已用完」的怪单给后台看。直接说清楚，别改状态。
		if (fresh.status !== "paid") {
			return json({ ok: false, error: "这单还没有到账，不需要退租；如果不打算租了，直接回复邮件或微信找我就行。" }, 409);
		}
		const now = Date.now();
		const deviceId = typeof fresh.deviceId === "string" ? fresh.deviceId : "";
		// 只合并退租字段，其余（status/paidAt/expiresAt/adminNote/renewals/交付状态…）原样保留。
		const next = {
			...fresh,
			finishedAt: now,
			finishedBy: "customer",
			resetPending: true,
			uuCode: "",
			uuPass: "",
			uuUpdatedAt: 0,
			// 与到期回收（expiry-d1.js）、退款（admin.js）保持一致：作废远程凭据时要留时间戳。
			// docs/rent-lifecycle.md 明确写「到期回收、退款、客户退租都会写」，之前这里漏了，
			// 后台和排查时无法判断这单的 UU 凭据是什么时候作废的。
			credentialsRevokedAt: now,
		};
		// 退租同样作废 RustDesk 凭据（ID / 验证码 / 时间戳清零，并写 rustdeskRevokedAt）。
		clearRustdeskCredentials(next, now);
		if (deviceId) {
			// 清空 uuCode/uuPass 只是不再展示，UU 那边的旧验证码还能用：挂一个轮换待办，
			// 让代理下次心跳调 assist reset-code 把旧码作废、换一个新码。
			next.deviceId = "";
			next.uuRotatePending = true;
		}
		await putOrder(kv, next);
		if (deviceId) {
			const rotate = rotateTask(no, "finished", now);
			// D1 侧释放 + KV 设备记录放开（失败不阻塞，交给每日对账）
			await releaseDevice(env, no).catch(() => null);
			let rotateSkipped = false;
			try {
				const raw = await kv.get("dev:" + deviceId);
				const rec = raw ? JSON.parse(raw) : null;
				// 只改释放字段与轮换待办，保留 assignments / tokenHash / metrics 等原有字段；
				// 设备若已经挂到别的订单（orderId 既不是空也不是这一单），withRotatePending 返回 null，
				// 不覆盖新租客的机器状态。
				if (rec && typeof rec === "object" && (!rec.orderId || rec.orderId === no)) {
					const assignments = Array.isArray(rec.assignments)
						? rec.assignments.map((a) => (a && a.orderId === no && !a.releasedAt ? { ...a, releasedAt: now } : a))
						: [];
					const base = rec.orderId === no ? { ...rec, orderId: "", releasedAt: now, assignments } : rec;
					const updated = withRotatePending(base, rotate);
					if (updated) await kv.put("dev:" + deviceId, JSON.stringify(updated));
					else rotateSkipped = true;
				} else {
					rotateSkipped = true;
				}
			} catch { /* KV 失败不阻塞退租 */ }
			// 设备已换绑时不能挂旧单待办：订单上的 uuRotatePending 不能永远挂着，清掉并留痕。
			// 同样用「重读 + 最小合并」：退租期间管理员/代理可能刚写过订单，不能整单回写旧快照。
			if (rotateSkipped) {
				try {
					await updateOrderFields(kv, no, { uuRotatePending: false, uuRotateSkippedAt: now });
				} catch { /* 回写失败留给对账 */ }
			}
			// 清掉这台机器上的交付待办（pending 会挡住下一位租客，done 留着只是脏数据）
			try {
				const dly = await kv.get("dly:" + deviceId);
				const rec = dly ? JSON.parse(dly) : null;
				if (rec && rec.orderId === no) await kv.delete("dly:" + deviceId);
			} catch { /* 失败不影响退租结果 */ }
		}
		try {
			await dispatchAlert(env, "P2", "[客户自助退租] 订单 " + no, [
				"客户点了「我用完了」，设备已释放、凭据已清除。",
				"订单：" + no,
				"下次交付前会强制做一次数据清理。",
			]);
		} catch { /* 告警失败不影响客户 */ }
		return json({ ok: true, message: "已收到，机器和数据会在下次交付前清理干净。感谢使用。" });
	}

	// 两种凭证分开存：定金进 deposit:，全款截图进 rcpt:。
	// 都只接受绑定当前订单邮箱的 OTP v2 票据，订单号 + 邮箱不再算凭据。
	if (path === "/receipt" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 503);
		let receiptBody;
		try { receiptBody = await request.clone().json(); } catch { return json({ ok: false, error: "请求格式错误" }, 400); }
		if (receiptBody?.stage === "deposit") return handleDepositReceipt(request, kv, verifyCustomerTicket);
		// 全款/尾款截图：独立存储，不写定金台账，也绝不改动订单支付状态。
		if (receiptBody?.stage !== "full" || typeof receiptBody.orderNo !== "string" || !/^[a-f0-9]{16}$/.test(receiptBody.orderNo)) return json({ ok: false, error: "请求格式错误" }, 400);
		let receiptOrder = null;
		try { receiptOrder = JSON.parse(await kv.get("ord:" + receiptBody.orderNo)); } catch { receiptOrder = null; }
		if (!receiptOrder || receiptOrder.id !== receiptBody.orderNo || !(await verifyCustomerTicket(kv, receiptOrder, receiptBody.ticket))) return json({ ok: false, error: "验证失败，请重新登录并查询订单" }, 401);
		if (typeof receiptBody.dataUrl !== "string" || receiptBody.dataUrl.length > 1800000 || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(receiptBody.dataUrl)) return json({ ok: false, error: "截图格式或大小不正确" }, 400);
		if (receiptOrder.status === "paid" || receiptOrder.status === "cancelled" || receiptOrder.status === "refunded") return json({ ok: false, error: "订单状态不允许提交，请联系客服核对，勿重复付款" }, 409);
		if (await kv.get("rcpt:" + receiptOrder.id)) return json({ ok: false, error: "已提交过全款截图，请联系客服核对，勿重复付款" }, 409);
		const receiptAt = Date.now();
		await kv.put("rcpt:" + receiptOrder.id, JSON.stringify({ orderId: receiptOrder.id, dataUrl: receiptBody.dataUrl, at: receiptAt, size: receiptBody.dataUrl.length }));
		// 记下「客户声称已付全款」的时间：协议里 12/24 小时的补偿规则要靠它当证据
		// （支付宝个人码没有回调，我们只能拿客户自己留下的最早证据）。写失败不影响收图。
		// 权威记录写独立键 fullrcpt:<订单号>；订单上的 fullReceiptAt 只为兼容现有读取方
		// （后台页面、late-confirm.js），用「重读 + 最小合并」补，绝不拿旧对象整单回写。
		try { await kv.put("fullrcpt:" + receiptOrder.id, String(receiptAt)); } catch { /* 证据键失败不影响收图 */ }
		try {
			await updateOrderFields(kv, receiptOrder.id, { fullReceiptAt: receiptAt }, { onlyIfMissing: true });
		} catch { /* 记账失败不影响收图 */ }
		// KV 最终一致：这里只能尽力避免重复写，结果不确定时提示人工核对。
		return json({ ok: true, message: "已收到截图，待人工核对到账；请勿重复付款。" });
	}
	// 库存展示缓存仅返回保守数字，待部署设备须人工验收。
	if (path === "/stock" && request.method === "GET") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		return cachedStock(request, async () => {
			try {
				return await getStock(kv, STOCK_SOURCES.STOCK);
			} catch {
				// 列表额度用尽时退回最近快照，明确标成非实时，避免整页不可用。
				const fallback = await getStockFromSnapshot(kv).catch(() => null);
				if (fallback) return fallback;
				throw new Error("stock unavailable");
			}
		});
	}
	// 优惠码预览：只回面额，不回使用次数等内部信息
	if (path === "/promo" && request.method === "GET") {
		const code = normalizeCode(url.searchParams.get("code"));
		if (!code) return json({ ok: false, error: "请输入优惠码" }, 400);
		const found = await getPromo(kv, code);
		const chk = checkPromo(found);
		if (!chk.ok) return json({ ok: false, error: chk.reason }, 200);
		return json({ ok: true, kind: chk.promo.kind, value: chk.promo.value, note: chk.promo.note || "" });
	}
	if (path === "/lease" && request.method === "GET") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储", notice: NOTICE }, 500);
		const device = url.searchParams.get("device") || "";
		const token = /^Bearer\s+([0-9a-f]{64})$/i.exec(request.headers.get("authorization") || "")?.[1];
		if (!/^[A-Za-z0-9_-]{6,64}$/.test(device) || !token) return json({ ok: false, error: "设备认证失败", notice: NOTICE }, 401);
		// token 校验 D1 优先（报名后只有 D1 token 也有效）；旧 KV 记录兼容。
		const auth = await authenticateDeviceToken(env, kv, device, token);
		if (!auth.ok) return json({ ok: false, error: auth.error, notice: NOTICE }, auth.status || 401);
		const record = auth.rec;
		const order = await getOrder(kv, record.orderId);
		if (!order || order.id !== record.orderId || order.deviceId !== device || order.deviceTokenHash !== record.tokenHash || !Number.isFinite(order.expiresAt) || order.expiresAt <= 0 || !Number.isFinite(order.deliveredAt)) {
			return json({ ok: true, known: false, active: null, reason: "state_unavailable", notice: NOTICE });
		}
		const now = Date.now();
		const active = order.status === "paid" && order.deliveredAt <= now && order.expiresAt > now;
		return json({ ok: true, known: true, active, reason: order.status !== "paid" ? "unpaid" : order.deliveredAt > now ? "not_delivered" : order.expiresAt <= now ? "expired" : "active", expiresAt: order.expiresAt, serverTime: now, notice: NOTICE });
	}
	if (["/orders", "/paid", "/bind", "/extend"].includes(path)) {
		if (!env[ADMIN_TOKEN_ENV]) return json({ ok: false, error: "后台未启用" }, 404);
		if (!adminOk(request, env, url)) return json({ ok: false, error: "口令不对" }, 403);
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);
		if (path === "/orders" && request.method === "GET") {
			const list = []; let cursor;
			for (let i = 0; i < 6; i++) {
				const page = await listKv(kv, "http.rent.legacy.orders", { prefix: ORDER_PREFIX, cursor, limit: 100 });
				for (const k of page.keys) { const order = await getOrder(kv, k.name.slice(ORDER_PREFIX.length)); if (order) list.push(order); }
				if (page.list_complete) break;
				cursor = page.cursor;
			}
			list.sort((a, b) => b.createdAt - a.createdAt);
			return json({ ok: true, count: list.length, pending: list.filter((o) => o.status === "pending").length, active: list.filter((o) => o.status === "paid" && o.deliveredAt <= Date.now() && o.expiresAt > Date.now()).length, orders: list.map(publicOrder) });
		}
		if (request.method !== "POST") return json({ ok: false, error: "接口不存在" }, 404);
		const body = await readJson(request);
		const id = typeof body?.id === "string" ? body.id.trim() : "";
		if (!/^[a-f0-9]{16}$/.test(id)) return json({ ok: false, error: "缺少有效订单号" }, 400);
		const order = await getOrder(kv, id);
		if (!order || order.id !== id) return json({ ok: false, error: "没有这个订单" }, 404);
		if (path === "/paid") {
			if (body.status !== undefined && body.status !== "pending" && body.status !== "paid") return json({ ok: false, error: "支付状态无效" }, 400);
			order.status = body.status === "pending" ? "pending" : "paid";
			order.paidAt = order.status === "pending" ? 0 : (order.paidAt || Date.now());
			await putOrder(kv, order);
			return json({ ok: true, order: publicOrder(order) });
		}
		if (path === "/bind") {
			const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
			const deliveredAt = parseInstant(body.deliveredAt);
			if (!/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) return json({ ok: false, error: "设备号格式不对" }, 400);
			if (deliveredAt === null || deliveredAt > Date.now()) return json({ ok: false, error: "请填写带时区的有效实际交付时间，且不能在未来" }, 400);
			if (order.status !== "paid") return json({ ok: false, error: "订单尚未付款" }, 409);
			if (!Number.isInteger(order.months) || order.months < 1 || order.months > 36) return json({ ok: false, error: "订单租期无效，请人工处理" }, 409);
			if (order.deviceId || order.deviceTokenHash) return json({ ok: false, error: "订单已经绑定设备，不能重复绑定" }, 409);
			const hasD1 = !!(env.RENT_DB && typeof env.RENT_DB.prepare === "function");
			let inv = null;
			if (hasD1) {
				inv = await readDeviceInventoryRecord(env, kv, deviceId);
			} else {
				const invRaw = await kv.get("rent:inventory:" + deviceId);
				try { inv = invRaw && JSON.parse(invRaw); } catch { inv = null; }
			}
			if (!inv || typeof inv !== "object" || inv.deploymentStatus !== "ready") return json({ ok: false, error: "设备待部署或状态未知，需先人工验收" }, 409);
			if (await kv.get(DEVICE_PREFIX + deviceId)) return json({ ok: false, error: "设备已经绑定订单" }, 409);
			if (hasD1) {
				const existing = await readDeviceAuthState(env, kv, deviceId);
				if (existing.ok && (existing.rec?.tokenHash || existing.rec?.orderId)) return json({ ok: false, error: "设备已经绑定订单" }, 409);
			}
			const expiresAt = addMonths(deliveredAt, order.months);
			if (expiresAt === null) return json({ ok: false, error: "到期时间超出范围" }, 400);
			const deviceToken = randomHex(32), tokenHash = await hashToken(deviceToken);
			// D1 已有这台设备时先把新 token 写入 devices.token_hash + meta；D1 写失败不写 KV。
			if (hasD1) {
				try { await writeDeviceTokenD1(env, { deviceId, tokenHash, hadToken: false, now: Date.now() }); }
				catch { return json({ ok: false, error: "D1 设备凭据写入失败，请稍后重试" }, 503); }
			}
			Object.assign(order, { deviceId, deviceTokenHash: tokenHash, deliveredAt, expiresAt });
			await putOrder(kv, order);
			await kv.put(DEVICE_PREFIX + deviceId, JSON.stringify({ orderId: id, tokenHash }));
			if (hasD1) await recordManualBinding(env, { orderId: id, deviceId, deliveredAt, expiresAt }).catch(() => null);
			return json({ ok: true, order: publicOrder(order), deviceToken, notice: NOTICE });
		}
		if (path === "/extend") {
			const months = body.months, requestId = body.requestId;
			if (!Number.isInteger(months) || months < 1 || months > 36 || typeof requestId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(requestId)) return json({ ok: false, error: "续期需要 1–36 整月和唯一 requestId" }, 400);
			if (order.status !== "paid" || !order.deviceId || !order.deviceTokenHash || !Number.isFinite(order.expiresAt) || order.expiresAt <= 0 || !Number.isFinite(order.deliveredAt)) return json({ ok: false, error: "仅已付款且已交付的订单可续期" }, 409);
			if (order.renewals !== undefined && (!Array.isArray(order.renewals) || order.renewals.length > 100)) return json({ ok: false, error: "续期记录无效" }, 409);
			const renewals = order.renewals || [];
			const previous = renewals.find((r) => r.id === requestId);
			if (previous) {
				if (previous.months !== months) return json({ ok: false, error: "requestId 已用于不同的续期" }, 409);
				return json({ ok: true, order: publicOrder(order), duplicate: true, notice: NOTICE });
			}
			if (renewals.length >= 100) return json({ ok: false, error: "续期记录已达上限" }, 409);
			const expiresAt = addMonths(Math.max(order.expiresAt, Date.now()), months);
			if (expiresAt === null) return json({ ok: false, error: "到期时间超出范围" }, 400);
			order.expiresAt = expiresAt;
			order.months += months;
			order.renewals = [...renewals, { id: requestId, months, expiresAt }];
			await putOrder(kv, order);
			return json({ ok: true, order: publicOrder(order), duplicate: false, notice: NOTICE });
		}
	}
	return json({ ok: false, error: "接口不存在" }, 404);
}

export async function handleRentApi(request, env) {
	try { return await handle(request, env); }
	catch { return json({ ok: false, error: "服务暂不可用", notice: NOTICE }, 503); }
}
