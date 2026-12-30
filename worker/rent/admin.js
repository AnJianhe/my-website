import { listKv } from "../kv-list.js";
import { applyDeposit, confirmDeposit, readDeposit, refundDeposit, submitDeposit } from "./deposit-kv.js";
/** 博客租赁后台。KV 仅最终一致；所有写操作须由管理员串行执行并人工核对，禁止自动锁机或清空数据。 */
import { currentUser, json } from "../auth.js";
import { consumePromo, getPromo, listPromos, makeCode, normalizeCode, savePromo } from "./promo.js";
import { MACHINE } from "./pricing.js";
import { sendCustomerMail, sendCustomerStatus, sendDeliveryCodeMail } from "./notify.js";
import { failDelivery, startDelivery } from "./delivery.js";
import { loadDevices, rememberDevice } from "./dev-index.js";
import { assignDeviceToOrder, forgetOrder, markOrderPaid, markOrderRefunded, pendingRotateDeviceIds, recordManualBinding, releaseDevice, syncDeviceLedger, updateOrderExpiry, upsertDevice } from "./d1-store.js";
import { auditDrift } from "./drift.js";
import { preflight } from "./preflight.js";
import { releaseExpiredRentals } from "./expiry-d1.js";
import { enqueueOrder, leaveQueue, readQueue } from "./queue-d1.js";
import { getSnapshot, listSnapshots, makeSnapshot } from "./snapshot.js";
import { dispatchAlert } from "./alert.js";
import { DAY_MS, lateConfirmCompensation } from "./late-confirm.js";
import { rotateTask, withRotatePending } from "./uu-rotate.js";
import { applyRustdeskId, clearRustdeskCredentials, rotateRustdeskPassword, rustdeskConfigured, rustdeskVisibleToCustomer } from "./rustdesk.js";
import { bindLegacyDeviceSerial, issueEnrollCodes, revealDeviceAdminPassword } from "./enroll.js";
import { hasHeartbeatD1, listDeviceAlertsD1, mergeDeviceHeartbeat, readAllDeviceHeartbeats } from "./heartbeat-d1.js";
import {
	deviceInventoryFromD1Row,
	deviceMappingFromD1Row,
	hasDeviceAuthD1,
	readAllD1DeviceEntries,
	readD1DeviceEntry,
	readDeviceAuthState,
	readDeviceInventoryRecord,
	writeDeviceTokenD1,
} from "./device-auth.js";

const NOTICE = "KV 最终一致，数据和提醒可能延迟或冲突；请人工核对并串行操作，禁止自动锁机或清空数据。";
const FUNNEL_STEPS = ["view", "price", "cta", "form", "submit"];
const FUNNEL_DAYS = 7;
const FUNNEL_PREFIX = "rt:";
const FUNNEL_DAY_PAGE_LIMIT = 1000;
// 整个聚合请求最多读取的 key 数：list(7) + get(≤600) 仍在 Worker 付费版 1000 个子请求以内。
const FUNNEL_MAX_KEYS = 600;
const FUNNEL_NOTICE = "KV 最终一致，写入非原子；同 IP 同步骤 60 秒内去重，数字是近似值，不是精确报表。submit 是前端上报的事件，实际订单数以订单表（ord:）为准。";
const idOk = (id) => typeof id === "string" && /^[a-f0-9]{16}$/.test(id);
const deviceOk = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(id);
const isTerminalOrder = (o) => ["refunded", "cancelled"].includes(o.status) || !!(o.refundedAt || o.finishedAt || o.credentialsRevokedAt) || !!(o.releasedAt && !(o.holdReleasedAt && o.releasedAt === o.holdReleasedAt && !o.holdReleaseClearedAt));
const noBalanceDue = (o) => ["paid", "refunded", "cancelled"].includes(o.status);
// 订单列表 / 通用响应里不能带 RustDesk 验证码；只给可展示的 ID、状态与时间戳。
// 管理员需要查看 / 复制当前验证码时，走受认证保护的 GET /api/admin/rent/rustdesk?id=... 专门接口。
const safeOrder = (order) => {
	const { deviceTokenHash, ip, rustdeskPassword, ...rest } = order;
	return { ...rest, rustdeskConfigured: !!(order.rustdeskId && order.rustdeskPassword) };
};
// Device reports arrive every five minutes; allow three intervals for delayed writes.
const DEVICE_ONLINE_MS = 15 * 60 * 1000;
function safeDevice(id, inventory, mapping, now) {
	const inv = inventory && typeof inventory === "object" && !Array.isArray(inventory) ? inventory : {};
	const dev = mapping && typeof mapping === "object" && !Array.isArray(mapping) ? mapping : {};
	const result = { deviceId: id };
	for (const field of ["label", "model", "serial", "note"]) {
		if (typeof inv[field] === "string") result[field] = inv[field];
	}
	for (const field of ["cost", "acquiredAt", "updatedAt"]) {
		if (Number.isFinite(inv[field])) result[field] = inv[field];
	}
	if (Array.isArray(inv.faults)) result.faults = inv.faults.map((f) => ({
		at: Number.isFinite(f?.at) ? f.at : 0,
		note: typeof f?.note === "string" ? f.note : "",
		resolved: f?.resolved === true,
	}));
	result.deploymentStatus = inv.deploymentStatus || "unverified";
	if (Number.isFinite(inv.expectedAvailableAt)) result.expectedAvailableAt = inv.expectedAvailableAt;
	result.orderId = typeof dev.orderId === "string" ? dev.orderId : "";
	const lastSeenAt = Number.isFinite(dev.lastSeenAt) && dev.lastSeenAt > 0 && dev.lastSeenAt <= now ? dev.lastSeenAt : 0;
	if (lastSeenAt) {
		result.lastSeenAt = lastSeenAt;
		result.lastHeartbeatAt = lastSeenAt;
	}
	result.online = !lastSeenAt ? "unknown" : now - lastSeenAt < DEVICE_ONLINE_MS ? "online" : "offline";
	// 代理自报版本：用来确认 Mac 上是不是已经换成能处理交付任务的新脚本
	if (typeof dev.agentVersion === "string" && /^[0-9A-Za-z.]{1,20}$/.test(dev.agentVersion)) result.agentVersion = dev.agentVersion;
	result.status = "unknown"; // Preserve the legacy response field.
	if (dev.metrics && typeof dev.metrics === "object" && !Array.isArray(dev.metrics)) {
		result.metrics = {};
		for (const field of ["at", "cpu", "mem", "diskUsed", "diskTotal", "netRx", "netTx", "connOut", "mailPorts"]) {
			if (Number.isFinite(dev.metrics[field])) result.metrics[field] = dev.metrics[field];
		}
	}
	if (["ok", "P0", "P1", "P2"].includes(dev.risk?.level)) result.risk = { level: dev.risk.level };
	return result;
}
async function read(kv, key) {
	const raw = await kv.get(key);
	if (!raw) return null;
	try { return JSON.parse(raw); } catch { throw new Error("invalid stored record"); }
}
async function list(kv, prefix, source) {
	const records = []; let cursor;
	do {
		const page = await listKv(kv, source, { prefix, cursor, limit: 100 });
		// Bound in-flight KV requests while preserving the list order and every page.
		for (let i = 0; i < page.keys.length; i += 10) {
			const batch = await Promise.all(page.keys.slice(i, i + 10).map(async (key) => {
				if (prefix === "dev:") {
					const raw = await kv.get(key.name);
					if (raw === null) return { key: key.name, value: null };
					let value; try { value = JSON.parse(raw); } catch { value = raw; }
					return { key: key.name, value };
				}
				return { key: key.name, value: await read(kv, key.name) };
			}));
			records.push(...batch);
		}
		if (page.list_complete) break;
		if (!page.cursor || page.cursor === cursor) throw new Error("invalid cursor");
		cursor = page.cursor;
	} while (true);
	return records.filter((r) => r.value !== null);
}
function addMonths(timestamp, months) {
	// 按北京时间（UTC+8）算月：以前这里写的是 +9（首尔），与全站业务时间不一致，
	// 交付时刻落在 UTC 15:00–16:00 且跨月末时会差一天甚至几天（与 index.js 口径对齐）。
	const d = new Date(timestamp + 8 * 3600000);
	const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
	const y = Math.floor(total / 12), m = total % 12;
	if (y < 2000 || y > 9999) return null;
	const day = Math.min(d.getUTCDate(), new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
	return Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()) - 8 * 3600000;
}
function instant(s) {
	if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(s)) return null;
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(s);
	const [y, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
	if (y < 2000 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(y, month, 0)).getUTCDate() || hour > 23 || minute > 59 || second > 59) return null;
	let offset = 0;
	if (m[8] !== "Z") {
		const oh = Number(m[8].slice(1, 3)), om = Number(m[8].slice(4, 6));
		if (oh > 14 || om > 59 || (oh === 14 && om !== 0)) return null;
		offset = (oh * 60 + om) * (m[8][0] === "+" ? 1 : -1);
	}
	return Date.UTC(y, month - 1, day, hour, minute, second, Number((m[7] || "").padEnd(3, "0"))) - offset * 60000;
}
const fail = (error, status = 400) => json({ ok: false, error, notice: NOTICE }, status);

/* ---------- 租赁转化（只读聚合，数据来自 worker/rent/index.js 的 rt: 埋点） ---------- */

function beijingDay(timestamp) {
	return new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10);
}
// rates[i] 表示「上一步 → 这一步」的转化率；上一步为 0 时返回 null，前端显示为 —。
function funnelRates(counts) {
	return FUNNEL_STEPS.slice(1).map((step, index) => {
		const previous = counts[FUNNEL_STEPS[index]];
		return { from: FUNNEL_STEPS[index], to: step, pct: previous > 0 ? Math.round((counts[step] / previous) * 1000) / 10 : null };
	});
}
// 按天分别 list：键里带日期，才能拿到今天的数据而不被最早的 1000 条占满。
// budget 是整个请求共享的读取上限，从今天往前消耗，超出的日期标记为截断。
async function countFunnelDay(kv, day, budget) {
	const prefix = FUNNEL_PREFIX + day + ":";
	const names = [];
	let cursor;
	let truncated = false;
	while (budget.left > 0) {
		const listed = await listKv(kv, "http.rent.admin.funnel", { prefix, cursor, limit: Math.min(FUNNEL_DAY_PAGE_LIMIT, budget.left) });
		const keys = listed.keys.map((key) => key.name);
		if (keys.length === 0 && !listed.list_complete) { truncated = true; break; }
		names.push(...keys);
		budget.left -= keys.length;
		if (listed.list_complete) break;
		if (!listed.cursor || listed.cursor === cursor) { truncated = true; break; }
		cursor = listed.cursor;
		if (budget.left <= 0) truncated = true;
	}
	const counts = Object.fromEntries(FUNNEL_STEPS.map((step) => [step, 0]));
	let sample = 0;
	for (let i = 0; i < names.length; i += 20) {
		const raws = await Promise.all(names.slice(i, i + 20).map((name) => kv.get(name)));
		for (const raw of raws) {
			if (!raw) continue;
			let record;
			try { record = JSON.parse(raw); } catch { continue; }
			if (!record || typeof record !== "object" || !Number.isFinite(record.t) || !FUNNEL_STEPS.includes(record.s)) continue;
			counts[record.s]++;
			sample++;
		}
	}
	return { counts, sample, truncated };
}
/** 汇总近 N 天的停留时长（dwl:<日期> 聚合记录） */
async function readDwell(kv, days) {
	let count = 0, totalMs = 0, maxMs = 0;
	const buckets = { "10 秒内": 0, "10–30 秒": 0, "30–60 秒": 0, "1–3 分钟": 0, "3 分钟以上": 0 };
	for (const day of days) {
		const raw = await kv.get("dwl:" + day);
		if (!raw) continue;
		let a;
		try { a = JSON.parse(raw); } catch { continue; }
		if (!a || typeof a !== "object") continue;
		count += Number(a.count) || 0;
		totalMs += Number(a.totalMs) || 0;
		maxMs = Math.max(maxMs, Number(a.maxMs) || 0);
		buckets["10 秒内"] += Number(a.b10) || 0;
		buckets["10–30 秒"] += Number(a.b30) || 0;
		buckets["30–60 秒"] += Number(a.b60) || 0;
		buckets["1–3 分钟"] += Number(a.b180) || 0;
		const rest = (Number(a.count) || 0) - (Number(a.b10) || 0) - (Number(a.b30) || 0) - (Number(a.b60) || 0) - (Number(a.b180) || 0);
		buckets["3 分钟以上"] += Math.max(0, rest);
	}
	return {
		samples: count,
		avgMs: count > 0 ? Math.round(totalMs / count) : 0,
		maxMs,
		buckets,
	};
}

async function readFunnel(kv) {
	const now = Date.now();
	// 近 7 天含今日：today … today-6，按北京时间切天（与 stats.js 一致）；从今天往前读以保住最新数据。
	const days = [];
	for (let i = 0; i < FUNNEL_DAYS; i++) days.push(beijingDay(now - i * 86400000));
	const budget = { left: FUNNEL_MAX_KEYS };
	const perDay = [];
	for (const day of days) perDay.push(await countFunnelDay(kv, day, budget));
	const total = (keep) => Object.fromEntries(FUNNEL_STEPS.map((step) => [step, perDay.reduce((sum, day, index) => (keep(index) ? sum + day.counts[step] : sum), 0)]));
	const todayCounts = total((index) => index === 0);
	const weekCounts = total(() => true);
	return {
		generatedAt: new Date().toISOString(),
		timezone: "Asia/Shanghai",
		steps: FUNNEL_STEPS,
		today: { date: days[0], counts: todayCounts, sample: perDay[0].sample },
		last7: { from: days[days.length - 1], to: days[0], counts: weekCounts, sample: perDay.reduce((sum, day) => sum + day.sample, 0) },
		rates: { today: funnelRates(todayCounts), last7: funnelRates(weekCounts) },
		dwell: await readDwell(kv, days),
		limits: {
			retentionDays: 30,
			days: FUNNEL_DAYS,
			maxKeys: FUNNEL_MAX_KEYS,
			dayPageLimit: FUNNEL_DAY_PAGE_LIMIT,
			truncated: perDay.some((day) => day.truncated),
			ordering: "kv-key",
			approximate: true,
		},
	};
}

/**
 * 下单时已经认领设备、但交付还没发起的订单，在确认到账时补完分配。
 *
 * 为什么需要：下单（有货）时 D1 已经把这台设备记到订单上，KV 订单也带上了 deviceId。
 * 到了「确认到账」这步，旧代码看到 deviceId 就当成「已经分配过」直接返回，
 * 结果到期时间没写、交付任务没发起、客户永远收不到凭据——后台却显示一切正常。
 */
/**
 * 把「超 12 小时才确认收款」的补偿写进订单，同时只写一次。
 * 协议承诺的是 1 天使用时间，所以补在 expiresAt 上（调用方已经加过），
 * 这里只记录凭证，方便后台和客户查单页显示、也防止重复补。
 */
function applyLateConfirmCompensation(order, comp, now) {
	if (!comp || comp.days <= 0) {
		if (comp && comp.refundEligible && !order.refundEligibleAt) {
			// 超过 24 小时仍未确认：客户按协议可以选择退款，后台要能看见这条
			order.refundEligibleAt = now;
		}
		return;
	}
	order.compensation = {
		days: comp.days,
		hours: Math.round(comp.hours),
		reason: "late-confirm",
		at: now,
	};
	order.lateConfirmDays = (Number(order.lateConfirmDays) || 0) + comp.days;
	if (comp.refundEligible) order.refundEligibleAt = now;
}

async function completePreboundAssignment(env, kv, order) {
	const deviceId = order.deviceId;
	const months = Number(order.months);
	if (!Number.isInteger(months) || months < 1 || months > 36) return { ok: false, reason: ASSIGN_REASONS.bad_expiry };
	// D1 优先（报名后 token 可能只在 D1）；旧 KV 记录 / 未绑定 D1 时自动回退。
	const deviceState = await readDeviceAuthState(env, kv, deviceId);
	if (!deviceState.ok && deviceState.status === 503) return { ok: false, reason: "设备记录读取失败" };
	const device = deviceState.ok ? deviceState.rec : null;
	if (!device || typeof device !== "object" || !device.tokenHash) return { ok: false, reason: ASSIGN_REASONS.device_without_token };
	if (device.uuRotatePending) return { ok: false, reason: "设备轮换待完成，不能交付" };
	// 这台机器在 KV 里可能已经属于别的订单（人工 bind 只写 KV、D1 不知情时就会出现）。
	// 直接接管会把别人的租客顶掉，必须拒绝。
	if (typeof device.orderId === "string" && device.orderId && device.orderId !== order.id) {
		return { ok: false, reason: "设备已被其它订单占用，请人工核对" };
	}
	// 计租起点只能写一次：老订单（例如旧流程 bind 绑过、或之前确认过账）已经有 deliveredAt，
	// 再算一遍等于把租期从今天重新开始——每点一次「确认到账」就白送一段。
	const now = Date.now();
	const alreadyStarted = Number(order.deliveredAt) > 0 && Number(order.expiresAt) > 0;
	const deliveredAt = alreadyStarted ? Number(order.deliveredAt) : now;
	const comp = alreadyStarted ? { days: 0, hours: 0, refundEligible: false } : lateConfirmCompensation(order, now);
	const expiresAt = alreadyStarted ? Number(order.expiresAt) : addMonths(now, months) + comp.days * DAY_MS;
	if (!Number.isFinite(expiresAt) || expiresAt <= deliveredAt) return { ok: false, reason: ASSIGN_REASONS.bad_expiry };
	try {
		order.deviceTokenHash = device.tokenHash;
		order.deliveredAt = deliveredAt;
		order.expiresAt = expiresAt;
		if (!alreadyStarted) applyLateConfirmCompensation(order, comp, now);
		await kv.put("ord:" + order.id, JSON.stringify(order));
		const history = Array.isArray(device.assignments) ? device.assignments.slice(-19) : [];
		history.push({ orderId: order.id, name: order.name || "", at: now });
		await kv.put("dev:" + deviceId, JSON.stringify({ ...device, orderId: order.id, claimedAt: device.claimedAt || now, assignments: history }));
		await rememberDevice(kv, deviceId);
	} catch {
		if (!alreadyStarted) {
			order.deliveredAt = 0;
			order.expiresAt = 0;
		}
		return { ok: false, reason: ASSIGN_REASONS.kv_write_failed };
	}
	// D1 侧补齐到期时间与归属（失败不阻塞交付，漂移由每日对账兜住）
	await recordManualBinding(env, { orderId: order.id, deviceId, deliveredAt, expiresAt }).catch(() => null);
	let deliveryStarted = false;
	try { deliveryStarted = (await startDelivery(kv, order.id)).ok === true; } catch { deliveryStarted = false; }
	return { ok: true, deviceId, deliveryStarted };
}

const ASSIGN_REASONS = {
	no_d1: "D1 未绑定",
	no_ready_device: "没有 ready 且空闲的设备",
	device_unavailable: "指定设备当前不可分配",
	device_without_token: "设备还没有下发 token",
	kv_write_failed: "台账写入失败",
	bad_expiry: "订单租期无效，算不出到期时间",
};

/**
 * 确认到账后的自动分配。
 *
 * 顺序是「D1 先原子占设备 → 再写 KV 台账 → 再发起交付」，每一步失败都要把上一步还回去：
 *   · D1 没抢到 → 直接退回人工，KV 一点没动；
 *   · 设备没有 token（还没下发） → 释放 D1 占用；
 *   · KV 写失败 → 释放 D1 占用并把订单恢复成未分配。
 * 宁可退回人工，也不要出现「机器被占着、订单却没有设备号」这种两边都不认的状态。
 */
async function autoAssignAfterPayment(env, kv, order) {
	if (order.isTest === true) return { ok: false, reason: "测试单不参与自动分配" };
	if (order.deviceId) return { ok: false, reason: "这单已经绑定过设备" };
	const months = Number(order.months);
	if (!Number.isInteger(months) || months < 1 || months > 36) return { ok: false, reason: ASSIGN_REASONS.bad_expiry };
	const now = Date.now();
	const comp = lateConfirmCompensation(order, now);
	const expiresAt = addMonths(now, months) + comp.days * DAY_MS;
	if (expiresAt === null) return { ok: false, reason: ASSIGN_REASONS.bad_expiry };
	// 先把「还没换完 UU 验证码」的设备排除掉，避免认领到待办机后付款却交付不了。
	const rotateBlocked = await pendingRotateDeviceIds(env, kv);
	const picked = await assignDeviceToOrder(env, { orderId: order.id, deliveredAt: now, expiresAt, exclude: rotateBlocked });
	if (!picked || !picked.ok) {
		// 有机器但全被换新凭据待办排除时，明确告诉管理员原因（不是「没机器」）。
		if (rotateBlocked.length && picked && picked.reason === "no_ready_device") {
			return { ok: false, reason: "设备还有换新凭据待办，暂不能分配" };
		}
		return { ok: false, reason: ASSIGN_REASONS[picked?.reason] || picked?.reason || "分配失败" };
	}
	const deviceId = picked.deviceId;
	const deviceState = await readDeviceAuthState(env, kv, deviceId);
	if (!deviceState.ok && deviceState.status === 503) {
		await releaseDevice(env, order.id).catch(() => null);
		return { ok: false, reason: "设备记录读取失败" };
	}
	const device = deviceState.ok ? deviceState.rec : null;
	if (!device || typeof device !== "object" || !device.tokenHash) {
		await releaseDevice(env, order.id).catch(() => null);
		return { ok: false, reason: ASSIGN_REASONS.device_without_token };
	}
	// 换新凭据待办没完成前不能把设备分给下一单：旧待办可能让代理在新租客拿到码之后又 reset-code，
	// 把新验证码刷掉。设备归属冲突同理，交给人工核对，不能覆盖。
	if (device.uuRotatePending) {
		await releaseDevice(env, order.id).catch(() => null);
		return { ok: false, reason: "设备还有换新凭据待办，暂不能分配" };
	}
	if (device.orderId && device.orderId !== order.id) {
		await releaseDevice(env, order.id).catch(() => null);
		return { ok: false, reason: "设备归属冲突，暂不能分配" };
	}
	try {
		order.deviceId = deviceId;
		order.deviceTokenHash = device.tokenHash;
		order.deliveredAt = now;
		order.expiresAt = expiresAt;
		applyLateConfirmCompensation(order, comp, now);
		await kv.put("ord:" + order.id, JSON.stringify(order));
		const history = Array.isArray(device.assignments) ? device.assignments.slice(-19) : [];
		history.push({ orderId: order.id, name: order.name || "", at: now });
		await kv.put("dev:" + deviceId, JSON.stringify({ ...device, orderId: order.id, claimedAt: now, assignments: history }));
		await rememberDevice(kv, deviceId);
	} catch {
		await releaseDevice(env, order.id).catch(() => null);
		order.deviceId = "";
		order.deviceTokenHash = "";
		order.deliveredAt = 0;
		order.expiresAt = 0;
		try { await kv.put("ord:" + order.id, JSON.stringify(order)); } catch { /* 留给人工核对 */ }
		return { ok: false, reason: ASSIGN_REASONS.kv_write_failed };
	}
	let deliveryStarted = false;
	try { deliveryStarted = (await startDelivery(kv, order.id)).ok === true; } catch { deliveryStarted = false; }
	return { ok: true, deviceId, deliveryStarted };
}

export async function handleRentAdmin(request, env) {
	try {
		const me = await currentUser(request, env);
		if (!me) return fail("请先登录", 401);
		if (me.role !== "admin" && me.role !== "rent_admin") return fail("只有管理员能操作", 403);
		const url = new URL(request.url), path = url.pathname.slice("/api/admin/rent/".length), kv = env.STATS;
		if (!kv) return fail("服务端未配置存储", 503);
		if (request.method === "GET" && path === "deposit-receipt") {
			const id = url.searchParams.get("id") || "";
			if (!idOk(id)) return fail("订单号格式不对");
			const deposit = await readDeposit(kv, id);
			if (!deposit) return fail("没有定金记录", 404);
			const receipt = await read(kv, "deposit-receipt:" + deposit.receiptRef);
			if (!receipt || receipt.orderId !== id) return fail("没有凭证", 404);
			return json({ ok: true, dataUrl: receipt.dataUrl, at: receipt.at, notice: NOTICE });
		}
		if (request.method === "GET" && path === "deposit") {
			const id = url.searchParams.get("id") || "";
			if (!idOk(id)) return fail("订单号格式不对");
			return json({ ok: true, deposit: await readDeposit(kv, id), notice: NOTICE });
		}
		if (request.method === "GET" && path === "orders") {
			const orders = (await list(kv, "ord:", "http.rent.admin.orders")).map((r) => safeOrder(r.value)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
			// 给未到账的单子补上「已确认定金 / 尾款」，后台卡片直接显示，不用再点开定金核账去算。
			// 只对未到账的单子读定金记录（最多 100 条），避免列表接口 KV 读放大。
			const pending = orders.filter((o) => o && o.status !== "paid").slice(0, 100);
			await Promise.all(pending.map(async (o) => {
				let rec = null;
				try { rec = await readDeposit(kv, o.id); } catch { rec = null; }
				const confirmed = rec && (rec.status === "confirmed" || rec.status === "applied") ? Number(rec.amount) || 0 : 0;
				o.depositConfirmed = confirmed;
				o.balanceDue = noBalanceDue(o) ? 0 : Math.max(0, Number(o.amount || 0) - confirmed);
			}));
			return json({ ok: true, orders, notice: NOTICE });
		}
		// 管理员专用：读取单条订单当前的 RustDesk ID 与验证码（用于回填编辑表单、复制给客户）。
		// 密码只在这个需要管理员登录态的只读接口返回；订单列表里只有 rustdeskId / rustdeskConfigured。
		// 只读，不生成、不轮换验证码（GET 永远不换码）。
		if (request.method === "GET" && path === "rustdesk") {
			const id = url.searchParams.get("id") || "";
			if (!idOk(id)) return fail("订单号格式不对");
			const order = await read(kv, "ord:" + id);
			if (!order || order.id !== id) return fail("没有这个订单", 404);
			return json({
				ok: true,
				id,
				rustdeskId: order.rustdeskId || "",
				rustdeskPassword: order.rustdeskPassword || "",
				rustdeskConfigured: rustdeskConfigured(order),
				rustdeskUpdatedAt: order.rustdeskUpdatedAt || 0,
				rustdeskPasswordUpdatedAt: order.rustdeskPasswordUpdatedAt || 0,
				rustdeskRevokedAt: order.rustdeskRevokedAt || 0,
				customerVisible: rustdeskVisibleToCustomer(order),
				notice: NOTICE,
			});
		}
		// 一键装机：显式受保护的管理员 GET，才允许解密查看设备管理员初始密码。
		// 每次读取都必须先写 D1 审计；审计写不进去就不返回明文。密码绝不进订单/设备列表/日志。
		if (request.method === "GET" && path === "device-admin-password") {
			const deviceId = url.searchParams.get("deviceId") || "";
			if (!deviceOk(deviceId)) return fail("设备号格式不对");
			const revealed = await revealDeviceAdminPassword(env, { deviceId, actor: me.name || me.email || "admin" });
			if (!revealed.ok) return fail(revealed.error, revealed.status || 500);
			return json({
				ok: true,
				deviceId,
				password: revealed.password,
				updatedAt: revealed.updatedAt,
				auditedAt: revealed.auditedAt,
				notice: "管理员初始密码属于高敏感凭据：仅在本次受保护的管理员请求中显示，已写入审计；请勿转发、截图或写入日志。",
			});
		}
		// 排队顺序：只返回顺序，不返回客户信息；前端拿订单列表自己对应。
		if (request.method === "GET" && path === "queue") {
			const queue = await readQueue(env);
			if (queue === null) return fail("这台环境没有绑定 D1", 503);
			return json({ ok: true, queue: queue.map((item, index) => ({ orderId: item.orderId, position: index + 1, createdAt: item.createdAt })), notice: NOTICE });
		}
		if (request.method === "GET" && path === "devices") {
			// D1 是迁移后设备台账/占用/token 的权威：先读 D1 devices 行（含报名 meta）。
			// 已报名设备（有 device_enroll_meta）以 D1 字段为准；旧台账设备保留 KV 优先、D1 补缺。
			let d1Entries = null;
			if (hasDeviceAuthD1(env)) {
				try { d1Entries = await readAllD1DeviceEntries(env); } catch { d1Entries = null; }
			}
			let inventory = [];
			let mappings = [];
			try {
				inventory = await list(kv, "rent:inventory:", "http.rent.admin.devices.inventory");
				mappings = await list(kv, "dev:", "http.rent.admin.devices.mappings");
			} catch (error) {
				// KV list 失败（例如列表额度用尽）时，只要 D1 可读，仍返回 D1 里的设备。
				if (d1Entries === null) throw error;
			}
			// 心跳字段（lastSeenAt/metrics/risk/agentVersion）以 D1 为准；读不到就退回 KV 旧字段。
			const heartbeats = hasHeartbeatD1(env) ? await readAllDeviceHeartbeats(env) : null;
			const byId = new Map(inventory.map((r) => [r.key.slice(15), { inventory: r.value }]));
			for (const r of mappings) {
				const id = r.key.slice(4);
				// dev:index 是设备索引键，不是设备本身，别把它当成一台机器列出来。
				if (id === "index") continue;
				const entry = byId.get(id) || {};
				entry.mapping = r.value;
				byId.set(id, entry);
			}
			for (const { row, meta } of d1Entries || []) {
				const id = row.id;
				if (!deviceOk(id)) continue;
				const entry = byId.get(id) || {};
				const d1Inventory = deviceInventoryFromD1Row(row, meta);
				if (entry.inventory === undefined) entry.inventory = d1Inventory;
				else entry.inventory = meta ? { ...entry.inventory, ...d1Inventory } : { ...d1Inventory, ...entry.inventory };
				if (entry.mapping === undefined) {
					entry.mapping = deviceMappingFromD1Row(row, meta);
				} else if (meta) {
					// 迁移过的设备：归属/token 时间戳等以 D1 为准；KV 的 uuRotatePending/assignments/旧心跳字段保留。
					entry.mapping = { ...entry.mapping, ...deviceMappingFromD1Row(row, meta) };
				}
				byId.set(id, entry);
			}
			const now = Date.now();
			return json({
				ok: true,
				devices: [...byId].map(([id, d]) => {
					const heartbeat = heartbeats?.get(id);
					const mapping = heartbeat ? mergeDeviceHeartbeat(d.mapping, heartbeat) : d.mapping;
					return safeDevice(id, d.inventory, mapping, now);
				}),
				notice: NOTICE,
			});
		}
		// 回本只用机器租金算，会员月费是我们自己的硬性支出，不计入回本。
		if (request.method === "GET" && path === "machine-prices") {
			return json({ ok: true, machine: MACHINE, notice: NOTICE });
		}
		// 租赁转化：只读聚合，只返回 0 天/近 7 天的计数和转化率，不返回事件明细。
		// 访问统计只给 admin 看，rent_admin 不能看。
		if (request.method === "GET" && path === "funnel") {
			if (me.role !== "admin") return fail("没有查看访问统计的权限", 403);
			return json({ ok: true, ...(await readFunnel(kv)), notice: FUNNEL_NOTICE });
		}
		if (request.method === "GET" && path === "promo") {
			return json({ ok: true, promos: await listPromos(kv), notice: NOTICE });
		}
		// 设备告警：最近 30 天内的异常记录，按时间倒序
		if (request.method === "GET" && path === "alerts") {
			const merged = new Map();
			if (hasHeartbeatD1(env)) {
				// D1 是新告警的权威存储；KV 里迁移前的 alt: 记录仍合并展示，读不到不影响 D1 结果。
				for (const alert of (await listDeviceAlertsD1(env, 100)) || []) {
					merged.set(alert.deviceId + ":" + alert.at + ":" + alert.level, alert);
				}
				try {
					for (const r of await list(kv, "alt:", "http.rent.admin.alerts")) {
						const value = r.value;
						if (value && typeof value === "object" && value.at) {
							merged.set(String(value.deviceId || "") + ":" + value.at + ":" + String(value.level || ""), value);
						}
					}
				} catch { /* 旧 KV 告警读不到时只展示 D1 */ }
			} else {
				for (const r of await list(kv, "alt:", "http.rent.admin.alerts")) {
					const value = r.value;
					if (value && typeof value === "object" && value.at) {
						merged.set(String(value.deviceId || "") + ":" + value.at + ":" + String(value.level || ""), value);
					}
				}
			}
			const alerts = [...merged.values()].sort((a, b) => b.at - a.at).slice(0, 100);
			return json({ ok: true, alerts, notice: NOTICE });
		}
		// 数据快照：列出 / 下载 / 立即生成
		if (request.method === "GET" && path === "snapshots") {
			return json({ ok: true, snapshots: await listSnapshots(env), notice: NOTICE });
		}
		if (request.method === "GET" && path === "snapshot") {
			if (me.role !== "admin") return fail("只有 admin 能下载完整快照", 403);
			const day = String(url.searchParams.get("day") || "");
			const data = await getSnapshot(env, day);
			if (!data) return fail("没有这一天的快照", 404);
			return new Response(JSON.stringify(data), {
				headers: {
					"content-type": "application/json; charset=utf-8",
					"content-disposition": `attachment; filename="rent-snapshot-${day}.json"`,
					"cache-control": "no-store",
				},
			});
		}
		// 支出记录：买机器、宽带、电费、软件订阅等
		if (request.method === "GET" && path === "expenses") {
			const expenses = (await list(kv, "exp:", "http.rent.admin.expenses"))
				.map((r) => r.value)
				.filter((v) => v && typeof v === "object" && Number.isFinite(Number(v.amount)))
				.sort((a, b) => (b.at || 0) - (a.at || 0))
				.slice(0, 500);
			return json({ ok: true, expenses, notice: NOTICE });
		}
		if (request.method === "GET" && path === "receipt") {
			const id = url.searchParams.get("id") || "";
			if (!/^[a-f0-9]{16}$/.test(id)) return fail("订单号格式不对");
			const raw = await kv.get("rcpt:" + id);
			if (!raw) return fail("这个订单还没有上传截图", 404);
			let rec;
			try { rec = JSON.parse(raw); } catch { return fail("截图记录损坏", 500); }
			return json({ ok: true, dataUrl: rec.dataUrl, at: rec.at, size: rec.size, notice: NOTICE });
		}
		if (request.method !== "POST") return fail("接口不存在", 404);
		if (request.headers.get("origin") !== url.origin) return fail("请求来源不合法", 403);
		if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail("需要 JSON 请求");
		let body; try { body = await request.json(); } catch { return fail("请求格式错误"); }
		if (path === "deposit-refund") {
			// 定金退还（只记账，不转账）：客户不租了、定金已确认收到时用。
			if (!idOk(body?.id)) return fail("订单号格式不对");
			if (body.confirmOrderId !== body.id || typeof body.reference !== "string" || !body.reference.trim()) return fail("请确认订单号并填写退款备注", 409);
			const order = await read(kv, "ord:" + body.id);
			if (!order || order.id !== body.id) return fail("订单不存在", 404);
			try {
				const result = await refundDeposit(kv, order, { actor: me.name || me.email || "admin", reference: body.reference });
				return json({ ok: true, duplicate: result.duplicate === true, deposit: result.record, notice: NOTICE });
			} catch (error) {
				const reason = String(error && error.message ? error.message : "");
				if (reason === "no_deposit") return fail("这单没有定金记录", 409);
				if (reason === "not_confirmed") return fail("定金还没人工确认，不能标记退还", 409);
				if (reason === "already_applied") return fail("定金已经在整单里抵扣了，不能再标退还", 409);
				return fail("定金退还记账失败，请核对后重试", 409);
			}
		}
		if (path === "deposit-submit" || path === "deposit-confirm") {
			if (!idOk(body?.id)) return fail("订单号格式不对");
			const order = await read(kv, "ord:" + body.id);
			if (!order || order.id !== body.id) return fail("订单不存在", 404);
			try {
				const deposit = path === "deposit-submit"
					? await submitDeposit(kv, order, body.receiptRef)
					: await confirmDeposit(kv, order, { receivedAmount: body.receivedAmount, reference: body.reference, actor: me.name || me.email || "admin", estimatedDelivery: body.estimatedDelivery });
				return json({ ok: true, deposit, notice: NOTICE });
			} catch { return fail("操作未完成，请核对订单、金额和定金状态后重试", 409); }
		}
		if (path === "promo") {
			// 生成优惠码：面额固定额或百分比，可选次数、有效期、前缀
			const kind = body.kind === "percent" ? "percent" : "fixed";
			const value = Number(body.value);
			if (!Number.isFinite(value) || value <= 0) return fail("面额请填正数");
			if (kind === "percent" && value > 90) return fail("百分比不能超过 90");
			if (kind === "fixed" && value > 100000) return fail("固定面额过大");
			const maxUses = body.maxUses === undefined ? 1 : Number(body.maxUses);
			if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) return fail("可用次数须为 1–1000");
			let expiresAt = 0;
			if (body.expiresAt) {
				const ts = instant(String(body.expiresAt));
				if (ts === null) return fail("有效期格式不对，需要带时区的时间");
				expiresAt = ts;
			}
			const prefix = typeof body.prefix === "string" ? body.prefix : "XMAS";
			// 撞码就重试几次
			let code = makeCode(prefix);
			for (let i = 0; i < 5; i++) {
				if (!(await kv.get("promo:" + code))) break;
				code = makeCode(prefix);
			}
			const promo = {
				code,
				kind,
				value,
				maxUses,
				used: 0,
				expiresAt,
				note: typeof body.note === "string" ? body.note.slice(0, 100) : "",
				disabled: false,
				createdAt: Date.now(),
			};
			await savePromo(kv, promo);
			return json({ ok: true, promo, notice: NOTICE });
		}
		if (path === "promo-off") {
			const code = normalizeCode(body.code);
			if (!code) return fail("缺少优惠码");
			const promo = await getPromo(kv, code);
			if (!promo) return fail("没有这个优惠码", 404);
			promo.disabled = body.disabled !== false;
			await savePromo(kv, promo);
			return json({ ok: true, promo, notice: NOTICE });
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) return fail("请求格式错误");
		// 一键装机：签发一次性装机码（仅 admin / rent_admin，已在入口鉴权 + 同源校验）。
		// 明文装机码只在本次响应返回一次；服务端只存 SHA-256 哈希。D1 未绑定 / 写失败 503。
		if (path === "enroll-code") {
			const issued = await issueEnrollCodes(env, {
				limit: body.limit,
				ttlMinutes: body.ttlMinutes,
				createdBy: me.name || me.email || "admin",
			});
			if (!issued.ok) return fail(issued.error, issued.status || 500);
			const { ok: _ok, ...payload } = issued;
			return json({
				...payload,
				notice: "装机码只在本次响应显示一次，服务端仅保存哈希；请通过安全渠道交给装机器，过期/已用/重放都会失败。",
			});
		}
		// 一键装机：旧设备 SN ↔ 设备号 显式绑定（仅 admin；只写 D1 enroll_serials + 审计）。
		// 用于 serial 留空、id 非 sn- 派生值的旧设备迁移：管理员核实物理机器后登记一次，
		// 之后该 SN 的报名会解析到旧设备（活跃订单会被拒绝），不再新建第二台。
		if (path === "enroll-serial-bind") {
			if (me.role !== "admin") return fail("只有 admin 能登记旧设备 SN 绑定", 403);
			const bound = await bindLegacyDeviceSerial(env, {
				deviceId: body.deviceId,
				serial: body.serial,
				actor: me.name || me.email || "admin",
			});
			if (!bound.ok) return fail(bound.error, bound.status || 500);
			const { ok: _ok, ...payload } = bound;
			return json({
				...payload,
				notice: "已登记 SN→设备号显式绑定（仅 D1，不改设备/订单/凭据）。之后该 SN 报名会解析到这台旧设备并受活跃订单保护；其他新设备报名不再被未登记旧设备挡住。",
			});
		}
		// RustDesk 远程入口配置（管理员 / rent_admin 已在上方鉴权，POST + JSON + 同源校验）。
		//   save   { id, rustdeskId }       保存 ID；没有验证码时自动生成，已有验证码则保留
		//   rotate { id }                   显式重新生成验证码（旧码从此不再返回）
		//   clear  { id }                   清除 ID / 验证码 / 时间戳
		// 只写订单上的 RustDesk 独立字段，绝不动 uuCode / uuPass 或订单状态。
		if (path === "rustdesk") {
			if (!idOk(body.id)) return fail("订单号格式不对");
			const order = await read(kv, "ord:" + body.id);
			if (!order || order.id !== body.id) return fail("没有这个订单", 404);
			const action = typeof body.action === "string" ? body.action : "save";
			const now = Date.now();
			const summary = () => ({
				id: order.id,
				rustdeskId: order.rustdeskId || "",
				rustdeskConfigured: rustdeskConfigured(order),
				rustdeskUpdatedAt: order.rustdeskUpdatedAt || 0,
				rustdeskPasswordUpdatedAt: order.rustdeskPasswordUpdatedAt || 0,
				rustdeskRevokedAt: order.rustdeskRevokedAt || 0,
				customerVisible: rustdeskVisibleToCustomer(order),
				notice: NOTICE,
			});
			if (action === "save") {
				const result = applyRustdeskId(order, body.rustdeskId, now);
				if (!result.ok) return fail("请填写有效的 RustDesk ID（1–64 位字母、数字、点、下划线或短横线）");
				await kv.put("ord:" + order.id, JSON.stringify(order));
				// 验证码只在这次受认证的 POST 响应里回给管理员，用于弹窗展示/复制与设置为 Mac 固定密码。
				return json({ ok: true, ...summary(), rustdeskPassword: order.rustdeskPassword, generated: result.generated, preserved: result.preserved });
			}
			if (action === "rotate") {
				const result = rotateRustdeskPassword(order, now);
				if (!result.ok) return fail("请先保存 RustDesk ID，再重新生成验证码", 409);
				await kv.put("ord:" + order.id, JSON.stringify(order));
				return json({ ok: true, ...summary(), rustdeskPassword: order.rustdeskPassword, rotated: true });
			}
			if (action === "clear") {
				// 只清 RustDesk 的独立字段并写 rustdeskRevokedAt；不写 credentialsRevokedAt，避免把进行中的订单误判为终态。
				clearRustdeskCredentials(order, now);
				await kv.put("ord:" + order.id, JSON.stringify(order));
				return json({ ok: true, ...summary(), cleared: true });
			}
			return fail("不支持的 RustDesk 操作");
		}
		// 只修改订单邮箱，不触发邮件或交付。KV 读改写不是原子操作，须与所有订单写入串行并人工核对。
		if (path === "order-email") {
			if (Object.keys(body).some((key) => key !== "id" && key !== "email")) return fail("只允许修改邮箱");
			const id = body.id;
			if (!idOk(id)) return fail("订单号格式不对");
			if (typeof body.email !== "string") return fail("邮箱格式不对");
			const email = body.email.trim();
			if (email.length > 120 || !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(email)) return fail("邮箱格式不对");
			const order = await read(kv, "ord:" + id);
			if (!order || typeof order !== "object" || Array.isArray(order) || order.id !== id) return fail("没有这个订单", 404);
			await kv.put("ord:" + id, JSON.stringify({ ...order, email }));
			return json({ ok: true, id, email, notice: NOTICE });
		}
		// 交付编排：管理员发起一次交付（刷新 UU 验证码），设备心跳会领取待办。
		// 只写交付编号和状态，不写明文验证码；重复发起由 startDelivery 拒绝。
		if (path === "delivery-start") {
			const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
			if (!idOk(orderId)) return fail("缺少有效订单号");
			const result = await startDelivery(kv, orderId);
			if (!result.ok) return fail(result.error, result.status);
			return json({ ok: true, deliveryId: result.deliveryId, orderId: result.orderId, deviceId: result.deviceId, notice: NOTICE });
		}
		// 交付失败：标记 failed 后可以重新发起。body 只需要 orderId 和 reason。
		if (path === "delivery-fail") {
			const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
			if (!idOk(orderId)) return fail("缺少有效订单号");
			const target = await read(kv, "ord:" + orderId);
			if (!target || target.id !== orderId) return fail("没有这个订单", 404);
			if (!deviceOk(target.deviceId)) return fail("这单还没有绑定设备，没有交付可标记", 409);
			// 订单上可能没有 deliveryId（旧的半写状态：设备待办写了、订单没写）。
			// 这种时候用设备上的 pending 待办去收尾，否则这台设备会永远卡在「已有待交付任务」。
			let failId = target.deliveryId;
			if (!idOk(failId)) {
				const pending = await read(kv, "dly:" + target.deviceId);
				if (pending && pending.state === "pending" && idOk(pending.id) && pending.orderId === orderId) failId = pending.id;
			}
			if (!idOk(failId)) return fail("这单还没有进行中的交付", 409);
			const result = await failDelivery(kv, target.deviceId, failId, body.reason);
			if (!result.ok) return fail(result.error, result.status);
			return json({ ok: true, deliveryId: result.deliveryId, orderId: result.orderId, deviceId: result.deviceId, duplicate: result.duplicate === true, notice: NOTICE });
		}
		// 绑定已有设备：设备已经预置过 token（dev:<设备号> 存在但没挂订单）时用。
		// 不复用「bind」是因为那个会新建 token，而预置设备必须沿用原 token，否则 Mac 上的代理会立刻失效。
		// 这里只读写单条订单和单条设备，不列 KV，额度用尽也能用。
		if (path === "delivery-bind") {
			const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
			const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
			if (!idOk(orderId)) return fail("缺少有效订单号");
			if (!deviceOk(deviceId)) return fail("设备号格式不对");
			const target = await read(kv, "ord:" + orderId);
			if (!target || target.id !== orderId) return fail("没有这个订单", 404);
			if (target.isTest === true) return fail("测试单不参与交付绑定", 409);
			if (target.status !== "paid") return fail("订单还没确认到账", 409);
			if (isTerminalOrder(target)) return fail("订单已经终结，不能绑定设备", 409);
			if (target.deviceId) return fail("这单已经绑定过设备了", 409);
			// 台账/设备记录 D1 优先（已报名设备即使 KV 镜像缺失也能看到），旧 KV 记录自动兼容。
			const inventory = hasDeviceAuthD1(env) ? await readDeviceInventoryRecord(env, kv, deviceId) : await read(kv, "rent:inventory:" + deviceId);
			if (inventory?.deploymentStatus !== "ready") return fail("设备待部署，需先人工验收", 409);
			const deviceState = await readDeviceAuthState(env, kv, deviceId);
			if (!deviceState.ok && deviceState.status === 503) return fail("设备记录读取失败，请稍后重试", 503);
			const device = deviceState.ok ? deviceState.rec : null;
			if (!device || typeof device !== "object" || !device.tokenHash) return fail("这台设备还没有 token，请先下发 token", 409);
			if (device.orderId) return fail("这台设备已经挂着别的订单，请人工核对", 409);
			if (device.uuRotatePending) return fail("这台设备还有换新凭据待办，请等代理确认轮换完成后再绑定", 409);
			const months = Number(target.months);
			if (!Number.isInteger(months) || months < 1 || months > 36) return fail("订单租期无效，无法计算到期时间", 409);
			const now = Date.now();
			const expiresAt = addMonths(now, months);
			if (expiresAt === null) return fail("到期时间超出范围", 409);
			target.deviceId = deviceId;
			target.deviceTokenHash = device.tokenHash;
			target.deliveredAt = now;
			target.expiresAt = expiresAt;
			await kv.put("ord:" + orderId, JSON.stringify(target));
			const history = Array.isArray(device.assignments) ? device.assignments.slice(-19) : [];
			history.push({ orderId, name: target.name || "", at: now });
			await kv.put("dev:" + deviceId, JSON.stringify({ ...device, orderId, claimedAt: now, assignments: history }));
			await rememberDevice(kv, deviceId);
			// 手动绑定后同样自动发起交付，省掉再点一次
			let deliveryStarted = false;
			try {
				const started = await startDelivery(kv, orderId);
				deliveryStarted = started.ok === true;
			} catch {
				deliveryStarted = false;
			}
			// 人工绑定同样要落进 D1，否则自动分配会把这台机器再分给下一单
			const d1Bound = await recordManualBinding(env, { orderId, deviceId, deliveredAt: now, expiresAt }).catch(() => null);
			return json({ ok: true, orderId, deviceId, deliveredAt: now, expiresAt, deliveryStarted, d1Synced: d1Bound ? d1Bound.ok : null, notice: NOTICE });
		}
		// 重发交付凭据邮件：交付已完成但客户没收到时用，重发的是同一份凭据（不再刷新验证码）
		if (path === "delivery-mail") {
			const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
			if (!idOk(orderId)) return fail("缺少有效订单号");
			const target = await read(kv, "ord:" + orderId);
			if (!target || target.id !== orderId) return fail("没有这个订单", 404);
			// RustDesk 已配置的订单即使没有 UU 凭据也应能发送当前连接信息；旧单仍要求 UU 凭据齐全。
			const hasUuCredential = !!(target.uuCode && target.uuPass);
			const hasRustdeskCredential = rustdeskConfigured(target);
			if (target.deliveryState !== "done" || (!hasUuCredential && !hasRustdeskCredential)) return fail("这单还没有完成交付，没有可重发的凭据", 409);
			if (!target.email) return fail("订单没有邮箱，无法发信", 409);
			const mail = await sendDeliveryCodeMail(env, target, { assistId: target.uuAssistId || target.uuCode, code: target.uuPass });
			if (!mail.sent) return fail("邮件发送失败：" + (mail.reason || "未知原因"), 502);
			target.deliveredMailedAt = Date.now();
			target.deliveryMailState = "sent";
			target.deliveryMailAt = target.deliveredMailedAt;
			await kv.put("ord:" + target.id, JSON.stringify(target));
			return json({ ok: true, orderId: target.id, mailed: true, notice: NOTICE });
		}
		// 立即生成一份快照
		if (path === "snapshot-now") {
			const result = await makeSnapshot(env, "http.rent.admin.snapshot");
			if (!result.ok) return fail(result.reason || "生成失败", 500);
			return json({ ok: true, result, notice: NOTICE });
		}
		// 支出记录：新增 / 删除（不需要订单号，所以放在 id 校验之前）
		if (path === "expense") {
			const amount = Number(body.amount);
			if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) return fail("金额不合法");
			// 允许传 YYYY-MM-DD（按北京时区当天 0 点）或完整带时区时间
			const rawAt = String(body.at || "").trim();
			const at = /^\d{4}-\d{2}-\d{2}$/.test(rawAt) ? instant(rawAt + "T00:00:00+08:00") : instant(rawAt);
			const when = at ?? Date.now();
			const category = String(body.category || "其他").trim().slice(0, 20);
			const note = String(body.note || "").trim().slice(0, 200);
			const id = "e" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
			await kv.put("exp:" + id, JSON.stringify({ id, at: when, amount, category, note, createdAt: Date.now() }));
			return json({ ok: true, id, notice: NOTICE });
		}
		if (path === "expense-delete") {
			const id = String(body.id || "").trim();
			if (!/^e[a-z0-9]{4,20}$/.test(id)) return fail("支出编号格式不对");
			await kv.delete("exp:" + id);
			return json({ ok: true, notice: NOTICE });
		}
		// 给设备下发固定 token：装到 Mac 上一次，以后换租客不用再动
		if (path === "device-token") {
			const deviceId = body.deviceId;
			if (!deviceOk(deviceId)) return fail("设备号格式不对");
			const hasD1 = hasDeviceAuthD1(env);
			// D1 优先：报名后的设备可能只有 D1 记录（KV 镜像写失败）；旧 KV 记录自动兼容。
			let existing = null;
			if (hasD1) {
				const state = await readDeviceAuthState(env, kv, deviceId);
				if (!state.ok && state.status === 503) return fail("设备记录读取失败，请稍后重试", 503);
				existing = state.ok ? state.rec : null;
			} else {
				existing = await read(kv, "dev:" + deviceId);
			}
			if (existing && existing.tokenHash && body.reset !== true) {
				return fail("这台设备已经有 token 了。要重新下发请传 reset:true，旧的会立即失效。", 409);
			}
			const bytes = crypto.getRandomValues(new Uint8Array(32));
			const deviceToken = [...bytes].map((v) => v.toString(16).padStart(2, "0")).join("");
			const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceToken));
			const tokenHash = [...new Uint8Array(hashBuf)].map((v) => v.toString(16).padStart(2, "0")).join("");
			const now = Date.now();
			// reset:true 只换「凭据」，其余字段必须原样保留：assignments 是交付清理历史的依据
			// （delivery.js 靠它判断上一任租客打过哪些「待清理」旗子），claimedAt/lastSeenAt/metrics/
			// agentVersion/risk 是监控与风险判断的依据。以前整条记录重写成 {tokenHash, orderId}，
			// 等于把一台在用机器从台账里抹成新机。orderId 为空表示这台机器现在空闲。
			const base = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
			const record = {
				...base,
				tokenHash,
				orderId: typeof base.orderId === "string" ? base.orderId : "",
				tokenUpdatedAt: now,
			};
			if (base.tokenHash) record.tokenResetAt = now;
			else record.tokenIssuedAt = now;
			// D1 是迁移后 token 的权威：已存在的 D1 设备行先在同一 batch 换 token_hash + 时间戳；
			// 失败就 503，KV 也不动（旧 token 与 D1/KV 都保持不变）。D1 没有这台旧设备时
			// writeDeviceTokenD1 不改任何行，鉴权会按旧规则读 KV。
			if (hasD1) {
				try {
					await writeDeviceTokenD1(env, { deviceId, tokenHash, hadToken: Boolean(base.tokenHash), now });
				} catch {
					return fail("D1 设备凭据写入失败，请稍后重试", 503);
				}
			}
			// KV 镜像：未绑定 D1 时它是唯一鉴权来源（失败要报错）；绑定 D1 后失败不影响新 token 生效。
			try {
				await kv.put("dev:" + deviceId, JSON.stringify(record));
				// 记进设备索引，自动分配时不必再列 KV
				await rememberDevice(kv, deviceId);
			} catch (error) {
				if (!hasD1) throw error;
			}
			// 订单侧的 deviceTokenHash 也要同步：/lease 用「订单上的 hash == 设备记录里的 hash」
			// 判断这单是否还能接管机器，只换设备侧会让客户查单直接变成 state_unavailable。
			let orderSynced = false;
			const orderId = record.orderId;
			if (idOk(orderId)) {
				try {
					const order = await read(kv, "ord:" + orderId);
					if (order && order.id === orderId && order.deviceId === deviceId) {
						order.deviceTokenHash = tokenHash;
						order.deviceTokenUpdatedAt = now;
						await kv.put("ord:" + orderId, JSON.stringify(order));
						orderSynced = true;
					}
				} catch {
					// 订单回写失败不阻塞 token 下发：下一次绑定/确认到账会再补上
				}
			}
			return json({ ok: true, deviceId, deviceToken, orderSynced, notice: NOTICE });
		}
		if (path === "device") {
			const id = body.deviceId;
			if (!deviceOk(id)) return fail("设备号格式不对");
			const fields = ["label", "model", "serial", "note"];
			if (fields.some((f) => body[f] !== undefined && (typeof body[f] !== "string" || body[f].length > (f === "note" ? 500 : 120)))) return fail("设备信息格式不对");
			const key = "rent:inventory:" + id;
			const hasD1 = hasDeviceAuthD1(env);
			// 已报名设备以 D1 台账为底（KV 镜像可能缺失/滞后）；旧设备保留 KV 优先、D1 补缺。
			let entry = null;
			if (hasD1) {
				try { entry = await readD1DeviceEntry(env, id); } catch { return fail("D1 设备台账读取失败，请稍后重试", 503); }
			}
			const kvOld = await read(kv, key);
			let old;
			if (entry) {
				const d1Inv = deviceInventoryFromD1Row(entry.row, entry.meta);
				old = kvOld ? (entry.meta ? { ...kvOld, ...d1Inv } : { ...d1Inv, ...kvOld }) : d1Inv;
			} else {
				old = kvOld || { deviceId: id, deploymentStatus: "pending_deployment" };
			}
			for (const field of fields) if (body[field] !== undefined) old[field] = body[field].trim();
			if (body.deploymentStatus !== undefined) {
				if (!["ready", "pending_deployment"].includes(body.deploymentStatus)) return fail("部署状态不合法");
				old.deploymentStatus = body.deploymentStatus;
			}
			if (body.expectedAvailableAt !== undefined) {
				if (body.expectedAvailableAt === "") delete old.expectedAvailableAt;
				else {
					const ts = instant(String(body.expectedAvailableAt));
					if (ts === null) return fail("预计可用时间需要带时区");
					old.expectedAvailableAt = ts;
				}
			}
			// 采购成本与购入日期：用来算回本进度
			if (body.cost !== undefined) {
				const cost = Number(body.cost);
				if (!Number.isFinite(cost) || cost < 0 || cost > 1000000) return fail("采购成本不合法");
				old.cost = cost;
			}
			if (body.acquiredAt !== undefined) {
				const ts = instant(String(body.acquiredAt));
				if (ts === null) return fail("购入日期格式不对");
				old.acquiredAt = ts;
			}
			old.updatedAt = Date.now();
			// 有 D1 时先写 D1 台账（部署状态/成本/预计时间等都进 devices 表），再尽力写 KV 镜像；
			// D1 写失败就 503 不动 KV；KV 写失败在 D1 模式不影响验收/编辑结果。
			if (hasD1) {
				try { await upsertDevice(env, old); } catch { return fail("D1 设备台账写入失败，请稍后重试", 503); }
			}
			try { await kv.put(key, JSON.stringify(old)); } catch (error) { if (!hasD1) throw error; }
			return json({ ok: true, device: { ...old, status: "unknown" }, notice: NOTICE });
		}
		// 修改已有故障：以时间戳及原描述双重匹配，避免按变化的数组下标误改。
		if (path === "fault-update") {
			const deviceId = body.deviceId;
			if (!deviceOk(deviceId) || !Number.isSafeInteger(body.at) || typeof body.originalNote !== "string" || typeof body.note !== "string" || typeof body.resolved !== "boolean") return fail("故障参数不合法");
			const note = body.note.trim();
			if (!note || note.length > 300) return fail("故障描述须为 1–300 字");
			const key = "rent:inventory:" + deviceId;
			const rec = await read(kv, key);
			if (!rec || !Array.isArray(rec.faults)) return fail("故障记录不存在", 404);
			const matches = rec.faults.map((f, i) => f?.at === body.at && f?.note === body.originalNote ? i : -1).filter(i => i >= 0);
			if (matches.length !== 1) return fail("故障记录已变化或不唯一，请刷新后重试", 409);
			const index = matches[0];
			rec.faults[index] = { ...rec.faults[index], note, resolved: body.resolved, updatedAt: Date.now(), updatedBy: String(me.name || me.email || "admin").slice(0,100) };
			rec.updatedAt = Date.now();
			await kv.put(key, JSON.stringify(rec));
			return json({ ok: true, notice: NOTICE });
		}
		// 设备故障记录：追加一条，用于判断机器稳定性
		if (path === "fault") {
			const deviceId = body.deviceId;
			if (!deviceOk(deviceId)) return fail("设备号格式不对");
			const note = String(body.note || "").trim().slice(0, 300);
			if (!note) return fail("请写一句故障描述");
			const key = "rent:inventory:" + deviceId;
			const rec = (await read(kv, key)) || { deviceId, deploymentStatus: "pending_deployment" };
			const faults = Array.isArray(rec.faults) ? rec.faults.slice(-49) : [];
			faults.push({ at: Date.now(), note, resolved: body.resolved === true });
			rec.faults = faults;
			rec.updatedAt = Date.now();
			await kv.put(key, JSON.stringify(rec));
			return json({ ok: true, device: { ...rec, status: "unknown" }, notice: NOTICE });
		}
		// 接单预检（只读）：现在能不能接单 —— 可用机器 / 在线 / 待交付 / 已到账没机器 / UU 登录态提示。
		// 放在订单号守卫之前：它不对应任何一单。
		if (path === "preflight") {
			const result = await preflight(env);
			if (!result.ok) return fail("这台环境没有绑定 D1 或 KV", 503);
			return json({ ok: true, ...result, notice: NOTICE });
		}
		// 下面三个不对应具体订单，必须放在订单号守卫之前；
		// 之前它们在守卫后面，导致后台「检查漂移 / 立即到期释放 / 同步 D1 台账」全被 400 挡死。
		if (path === "drift") {
			// 只读对账：把 KV 与 D1 的偏差摆出来，不自动"纠正"，避免误把有效订单的机器放跑。
			if (me.role !== "admin") return fail("只有 admin 能查看对账结果", 403);
			const drift = await auditDrift(env);
			if (!drift.ok) return fail("这台环境没有绑定 D1 或 KV", 503);
			return json({ ok: true, ...drift, notice: NOTICE });
		}
		if (path === "expiry-release") {
			// 手动触发一次到期释放：cron 每 4 小时一次，这里让管理员立刻核对结果。
			// 条件与 cron 完全一致（D1 候选 + KV 复核 + 24 小时宽限期），手动点不会放宽。
			if (me.role !== "admin") return fail("只有 admin 能触发到期释放", 403);
			const result = await releaseExpiredRentals(env);
			if (!result.ok) return fail("这台环境没有绑定 D1 或 KV", 503);
			return json({ ok: true, ...result, notice: NOTICE });
		}
		if (path === "sync-devices-d1") {
			// 把 KV 设备台账镜像进 D1。只写 D1，不改 KV、不改订单。
			if (me.role !== "admin") return fail("只有 admin 能同步 D1 台账", 403);
			const inventory = await list(kv, "rent:inventory:", "http.rent.admin.devices.d1sync");
			const mappings = await list(kv, "dev:", "http.rent.admin.devices.d1sync");
			const inventoryById = new Map(inventory.map((r) => [r.key.slice("rent:inventory:".length), r.value]));
			const mappingById = new Map(mappings.filter((r) => r.key.slice(4) !== "index").map((r) => [r.key.slice(4), r.value]));
			// 取两侧的并集：只有 dev: 记录（没有 inventory）的设备也要纳入重建，
			// 否则 D1 会漏掉它的占用与 token，恢复后两边一直对不上。
			const entries = [...new Set([...inventoryById.keys(), ...mappingById.keys()])].map((deviceId) => ({
				deviceId,
				inventory: inventoryById.has(deviceId) ? inventoryById.get(deviceId) : null,
				mapping: mappingById.has(deviceId) ? mappingById.get(deviceId) : null,
			}));
			const result = await syncDeviceLedger(env, entries);
			if (!result) return fail("这台环境没有绑定 D1", 503);
			return json({ ok: true, ...result, notice: NOTICE });
		}
		const id = body.id;
		if (!idOk(id)) return fail("缺少有效订单号");
		const order = await read(kv, "ord:" + id);
		if (!order || order.id !== id) return fail("没有这个订单", 404);
		const save = async () => kv.put("ord:" + id, JSON.stringify(order));
		if (path === "note") {
			if (typeof body.adminNote !== "string" || body.adminNote.length > 1000) return fail("备注最多 1000 字");
			order.adminNote = body.adminNote; await save();
		} else if (path === "invoice") {
			// 开票台账：抬头 / 税号 / 票种 / 发票号 / 开票金额 / 开票日期
			if (order.status !== "paid") return fail("只有已到账的订单可以开票登记", 409);
			const clip = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
			const title = clip(body.invoiceTitle, 120);
			const taxNo = clip(body.invoiceTaxNo, 40).toUpperCase();
			const type = clip(body.invoiceType, 20) || "普通发票";
			const invoiceNo = clip(body.invoiceNo, 40);
			if (title && taxNo && !/^[0-9A-Z]{15,20}$/.test(taxNo)) return fail("纳税人识别号应为 15–20 位字母数字");
			if (body.clear === true) {
				delete order.invoiceTitle; delete order.invoiceTaxNo; delete order.invoiceType;
				delete order.invoiceNo; delete order.invoiceAmount; delete order.invoicedAt;
				await save();
				return json({ ok: true, order: safeOrder(order), notice: NOTICE });
			}
			if (!title) return fail("请填写发票抬头");
			order.invoiceTitle = title;
			order.invoiceTaxNo = taxNo;
			order.invoiceType = type;
			order.invoiceNo = invoiceNo;
			order.invoiceAmount = Number.isFinite(Number(body.invoiceAmount)) ? Number(body.invoiceAmount) : Number(order.amount || 0);
			order.invoicedAt = Number(body.invoicedAt) || Date.now();
			await save();
		} else if (path === "refund") {
			// 退款：订单置为 refunded，同时把设备释放回池子
			if (order.status !== "paid") return fail("只有已到账的订单可以退款", 409);
			const amount = Number(body.refundAmount);
			if (body.refundAmount !== undefined && (!Number.isFinite(amount) || amount <= 0 || amount > Number(order.amount || 0))) {
				return fail("退款金额必须大于 0 且不超过订单金额");
			}
			// 设备号先抓下来：退款后订单上这些字段必须清空，否则后台/对账会以为这台机器还属于
			// 一个已经退款的单（机器早就被释放、甚至已经租给下一位客户了）。
			const refundDeviceId = typeof order.deviceId === "string" ? order.deviceId : "";
			order.status = "refunded";
			order.refundedAt = Date.now();
			order.refundAmount = Number.isFinite(amount) && amount > 0 ? amount : Number(order.amount || 0);
			order.refundReason = String(body.refundReason || "").trim().slice(0, 200);
			order.refundedBy = me.name || "";
			// 退款就等于这段租期结束了：远程凭据必须当场作废，
			// 否则客户退了钱还能用那组 UU 验证码连上机器（交付闸门只拦"再交付"，拦不住已有凭据）。
			const refundAt = Date.now();
			order.uuCode = "";
			order.uuPass = "";
			order.uuAssistId = "";
			order.uuUpdatedAt = 0;
			order.credentialsRevokedAt = refundAt;
			// 退款同样作废 RustDesk 远程入口（独立字段 + rustdeskRevokedAt）。
			clearRustdeskCredentials(order, refundAt);
			// 清空我们存的凭据只是不再展示，UU 那边的旧验证码还能用：给设备挂轮换待办，
			// 代理下次心跳调 assist reset-code 让旧码失效、换一个新码；订单上留痕便于后台/导出看到。
			const rotate = refundDeviceId ? rotateTask(order.id, "refunded", refundAt) : null;
			if (rotate) order.uuRotatePending = true;
			// 交付过的机器上还留着客户数据：标待清理，下次交付前闸门会强制重置
			if (Number(order.deliveredAt) > 0 || order.deliveryState === "done") {
				order.resetPending = true;
				order.resetPendingReason = "refunded";
			}
			// 清掉绑定关系与交付状态：这单已经终结，任何后续流程都不该再按 deviceId/交付状态做事
			order.deviceId = "";
			order.deviceTokenHash = "";
			order.deliveryState = "released";
			await save();
			// 退款后不再占排队位置
			await leaveQueue(env, order.id).catch(() => null);
			if (refundDeviceId) {
				const dkey = "dev:" + refundDeviceId;
				const draw = await kv.get(dkey);
				let drec = null;
				try { drec = draw ? JSON.parse(draw) : null; } catch { drec = null; }
				// 设备记录只读改写：保留 tokenHash / assignments / metrics / agentVersion 等原字段
				// （参考 device-token 分支的注释）；已经挂到别的订单时 withRotatePending 返回 null，
				// 不把旧单的轮换待办挂到新租客的机器上。
				let rotateSkipped = false;
				if (drec && drec.orderId === order.id) {
					const base = { ...drec, orderId: "", releasedAt: refundAt };
					const next = rotate ? withRotatePending(base, rotate) : base;
					if (next) await kv.put(dkey, JSON.stringify(next));
					else rotateSkipped = true;
				} else if (drec && !drec.orderId && rotate) {
					// 设备已经空闲（例如释放步骤之前成功过）：只补挂轮换待办，不碰其它字段。
					const next = withRotatePending(drec, rotate);
					if (next) await kv.put(dkey, JSON.stringify(next));
					else rotateSkipped = true;
				} else if (rotate) {
					rotateSkipped = true;
				}
				// 设备已换绑到别的订单（不能把旧单待办挂到新租客机器上）时，订单上的
				// uuRotatePending 不能永远挂着：清掉并留痕，后台/导出能看出「已跳过」。
				if (rotateSkipped) {
					order.uuRotatePending = false;
					order.uuRotateSkippedAt = refundAt;
					await save();
				}
				// 没走完的交付待办也清掉，别让机器卡在 pending 状态挡住下一位租客
				try {
					const dlyKey = "dly:" + refundDeviceId;
					const dlyRaw = await kv.get(dlyKey);
					const dly = dlyRaw ? JSON.parse(dlyRaw) : null;
					if (dly && dly.orderId === order.id) await kv.delete(dlyKey);
				} catch { /* 清待办失败不影响退款结论 */ }
			}
			// D1 里也把占用还回去 + 订单行标成 refunded：否则这台机器永远「已占用」，
			// 而这单在对账里始终显示已到账（退款记录只存在 KV 里）。
			// releaseDevice 兼容「KV 已清但 D1 还绑着」的漂移，所以无条件调一次。
			await releaseDevice(env, order.id).catch(() => null);
			await markOrderRefunded(env, order.id).catch(() => null);
			// 通知客户：已退款（没配发信服务时静默跳过）
			await sendCustomerStatus(env, order, "refunded");
		} else if (path === "export") {
			// 个人信息导出：把这一单里跟客户有关的信息整理成 JSON 交给他（个保法权利）
			let exportDeposit = null;
			try { exportDeposit = await readDeposit(kv, order.id); } catch { exportDeposit = null; }
			const exportDepositConfirmed = exportDeposit && (exportDeposit.status === "confirmed" || exportDeposit.status === "applied")
				? Number(exportDeposit.amount) || 0 : 0;
			const payload = {
				orderNo: order.id,
				name: order.name || "",
				contact: order.contact || "",
				email: order.email || "",
				planName: order.planName || "",
				amount: order.amount || 0,
				discount: order.discount || 0,
				status: order.status || "",
				startDate: order.startDate || "",
				note: order.note || "",
				adminNote: order.adminNote || "",
				createdAt: order.createdAt || 0,
				paidAt: order.paidAt || 0,
				deliveredAt: order.deliveredAt || 0,
				expiresAt: order.expiresAt || 0,
				deviceId: order.deviceId || "",
				termsVersion: order.termsVersion || "",
				agreedAt: order.agreedAt || 0,
				// 按订单号查看（KV 列表不可用时的兜底）靠这几个字段判断交付到哪一步，之前漏了它们
				deliveryState: order.deliveryState || "",
				deliveryId: order.deliveryId || "",
				deliveryMailState: order.deliveryMailState || "",
				uuCode: order.uuCode || "",
				hasCredential: !!(order.uuCode || order.uuPass),
				releasedAt: order.releasedAt || 0,
				invoiceTitle: order.invoiceTitle || "",
				invoiceTaxNo: order.invoiceTaxNo || "",
				refundedAt: order.refundedAt || 0,
				refundAmount: order.refundAmount || 0,
				// 协议补偿与到期回收状态：导出对账时要能看出这单补过天、凭据是否已作废
				compensationDays: Number(order.compensation?.days) || 0,
				compensationHours: Number(order.compensation?.hours) || 0,
				refundEligibleAt: order.refundEligibleAt || 0,
				resetPending: order.resetPending === true,
				resetPendingReason: order.resetPendingReason || "",
				credentialsRevokedAt: order.credentialsRevokedAt || 0,
				// 换新凭据：是否还有待机器执行的轮换、机器什么时候换完
				uuRotatePending: order.uuRotatePending === true,
				uuCredentialsRotatedAt: order.uuCredentialsRotatedAt || 0,
				finishedAt: order.finishedAt || 0,
				finishedBy: order.finishedBy || "",
				// 定金与尾款（已确认定金从应付里扣掉；已到账的尾款为 0）
				depositConfirmed: exportDepositConfirmed,
				balanceDue: noBalanceDue(order) ? 0 : Math.max(0, Number(order.amount || 0) - exportDepositConfirmed),
				exportedAt: Date.now(),
			};
			return json({ ok: true, data: payload, notice: NOTICE });
		} else if (path === "anonymize") {
			// 个人信息删除：抹掉能识别到个人的字段，保留金额与时间用于对账报税
			if (me.role !== "admin") return fail("只有 admin 能抹除个人信息", 403);
			if (body.confirmOrderId !== id) return fail("请确认订单号后再抹除", 409);
			order.name = "已匿名的客户";
			order.contact = "";
			order.email = "";
			order.ip = "";
			order.note = "";
			order.uuCode = "";
			order.uuPass = "";
			// 手动清理个人信息时同步清掉 RustDesk 凭据（与 uuCode / uuPass 一起）。
			clearRustdeskCredentials(order, Date.now());
			order.invoiceTitle = "";
			order.invoiceTaxNo = "";
			order.anonymizedAt = Date.now();
			await save();
		} else if (path === "tag") {
			// 订单标签：最多 6 个，每个不超过 12 字
			const raw = Array.isArray(body.tags) ? body.tags : [];
			const tags = [];
			for (const t of raw) {
				const s = String(t == null ? "" : t).trim().slice(0, 12);
				if (s && !tags.includes(s)) tags.push(s);
				if (tags.length >= 6) break;
			}
			order.tags = tags;
			await save();
		} else if (path === "archive") {
			// 归档：把已结束的订单收起来，列表默认不显示
			order.archived = body.archived !== false;
			order.archivedAt = order.archived ? Date.now() : 0;
			await save();
		} else if (path === "mark-test") {
			// 只打标记、不动任何业务数据；已付款/已交付的单也能标记，
			// 之后要么归档，要么走「清理测试单」并留下审计快照。
			if (body.isTest !== true && body.isTest !== false) return fail("请明确指定测试标记");
			order.isTest = body.isTest;
			order.isTestAt = body.isTest === true ? Date.now() : 0;
			order.isTestBy = body.isTest === true ? (me.name || me.email || "admin") : "";
			await save();
		} else if (path === "delete-test") {
			// 老接口：只允许删「从没付过款、没绑过设备」的单，保持原样。
			if (order.status !== "pending" || order.paidAt) return fail("仅未付款且无付款记录的订单可删除；已付款测试单请用「清理测试单」", 409);
			if (order.deviceId || order.deviceTokenHash || order.deliveredAt || order.expiresAt) return fail("已绑定或交付设备的订单禁止删除", 409);
			if (order.isTest !== true || body.confirmOrderId !== id) return fail("只允许删除明确标记的测试订单，且须确认订单号", 409);
			await kv.delete("ord:" + id);
			// D1 侧也要清掉：下单时可能已经认领过设备，留着会变成孤儿占用
			await forgetOrder(env, id).catch(() => null);
			return json({ ok: true, notice: NOTICE });
		} else if (path === "purge-test") {
			// 清理已付款/已交付的测试单：先留审计快照，再按顺序收拾引用。
			// 只清「订单」这一侧，不重置任何设备 token，也不动真实客户数据。
			if (order.isTest !== true) return fail("只能清理明确标记为测试的订单", 409);
			if (body.confirmOrderId !== id) return fail("请原样输入订单号确认", 409);
			const at = Date.now();
			const deviceId = typeof order.deviceId === "string" ? order.deviceId : "";
			// 审计：整单快照留 1 年，事后能查清删了什么
			await kv.put("del:" + id + ":" + at, JSON.stringify({ order, deviceId, at, by: me.name || me.email || "admin" }), { expirationTtl: 365 * 24 * 3600 });
			const removed = [];
			if (deviceId) {
				if (deviceOk(deviceId)) {
					const dly = await read(kv, "dly:" + deviceId);
					if (dly && dly.orderId === id) { await kv.delete("dly:" + deviceId); removed.push("dly:" + deviceId); }
					const dev = await read(kv, "dev:" + deviceId);
					if (dev && typeof dev === "object" && dev.orderId === id) {
						// 保留 tokenHash 与 assignments 历史，只把占用释放掉
						await kv.put("dev:" + deviceId, JSON.stringify({ ...dev, orderId: "", claimedAt: 0 }));
						removed.push("dev:" + deviceId + ".orderId");
					}
				}
			}
			// 定金：先取出凭证引用，再删记录和截图
			const dep = await read(kv, "deposit:" + id);
			if (dep) {
				if (dep.receiptRef) {
					const rkey = "deposit-receipt:" + dep.receiptRef;
					if (await read(kv, rkey)) { await kv.delete(rkey); removed.push(rkey); }
				}
				await kv.delete("deposit:" + id);
				removed.push("deposit:" + id);
			}
			await kv.delete("ord:" + id);
			// D1 里也要把订单和占用一并清掉，否则那台机器会被永久判定为「已占用」
			await forgetOrder(env, id).catch(() => null);
			return json({ ok: true, id, deviceId, removed, auditKey: "del:" + id + ":" + at, notice: NOTICE });
		} else if (path === "paid") {
			if (body.status !== "pending" && body.status !== "paid") return fail("支付状态无效");
			// 变更前的状态：滞留释放的兼容标记只在「未付 → 已付」时清，
			// 重复点「确认到账」不能把一张真正到期释放的单复活。
			if (isTerminalOrder(order)) return fail("订单已经终结，不能更改到账状态", 409);
			if (body.status === "paid" && order.holdReleasedAt && order.releasedAt === order.holdReleasedAt && !order.holdReleaseClearedAt) {
				order.releasedAt = 0;
				order.holdReleaseClearedAt = Date.now();
			}
			order.status = body.status; if (body.status === "paid") order.paidAt = order.paidAt || Date.now(); await save();
			// 整单确认到账后，把已确认的定金标成「已抵扣」（只记账，不动金额）；
			// 没定金、定金还没确认、已退还都不影响这次确认。
			if (body.status === "paid") {
				// P0-1：未付款超时被滞留释放过的单，客户现在真的付款了——清掉当时留下的
				// releasedAt 兼容标记（holdReleasedAt 保留作历史）。
				// 不清的话这单会被交付闸门 / 到期释放 / 续期一起当成「已终结」：
				// 客户付了钱却永远拿不到机器。只在「未付 → 已付」且没有任何真正终态标记时清，
				// 避免重复点确认把一张到期回收的单改活。

				// P1-C：无论后面能不能分到机器，D1 订单行都要先标成 paid。
				// preflight / drift 都靠 status='paid' 找「已到账却没机器」的单，不回写等于把
				// 最要紧的一类问题藏起来（下单没货时 D1 行是 reserved，永远查不到）。
				// 失败不阻塞到账结论，交给每日对账。
				await markOrderPaid(env, order.id, { createdAt: order.createdAt }).catch(() => null);
				try { await applyDeposit(kv, order, { actor: me.name || me.email || "admin" }); } catch { /* 记账失败不影响到账 */ }
				// 预定单的优惠码在下单时故意没核销（等真正成交）；到账这里补一次，并且只核一次。
				// 不补的话，一次性优惠码可以被无限次用在预定单上（库存紧时新单全是预定单）。
				if (order.code && !order.promoConsumedAt) {
					try {
						const promo = await getPromo(kv, normalizeCode(order.code));
						if (promo) {
							const max = Number(promo.maxUses) || 0;
							const used = Number(promo.used) || 0;
							// 已经用满上限的码不再加一次（老订单没有 promoConsumedAt 痕迹时，
							// 靠用量是否到顶来判断「这单大概率已经核销过」）。
							if (!(max > 0 && used >= max)) await consumePromo(kv, promo);
							order.promoConsumedAt = Date.now();
							await save();
						}
					} catch { /* 核销失败不影响到账结论，后台仍能在优惠码页看到使用次数 */ }
				}
			}
			if (body.status === "paid") {
				if (order.deviceId) {
					// 交付已经在进行或完成：这才是真正的「重复点」
					if (order.deliveryState === "pending" || order.deliveryState === "done") {
						// 真·重复点击：不改任何状态、不重复发信，只是把事实说清楚
						return json({
							ok: true, order: safeOrder(order), autoDelivered: true,
							deliveryStarted: true, deviceId: order.deviceId, manualActionRequired: false,
							message: "这单已经分配到 " + order.deviceId + "，没有重复分配。", notice: NOTICE,
						});
					}
					// 下单时就认领了设备，但交付还没发起：补到期时间并真的把交付拉起来，
					// 否则客户拿不到凭据，后台却显示「已分配」。
					const finished = await completePreboundAssignment(env, kv, order);
					await sendCustomerStatus(env, order, "paid");
					if (finished.ok) {
						await leaveQueue(env, order.id).catch(() => null);
						return json({
							ok: true, order: safeOrder(order), autoDelivered: true,
							deliveryStarted: finished.deliveryStarted, deviceId: finished.deviceId,
							manualActionRequired: !finished.deliveryStarted,
							message: finished.deliveryStarted
								? "已确认到账，设备 " + finished.deviceId + " 已就绪并发起交付。"
								: "已确认到账，设备 " + finished.deviceId + " 已就绪，但交付任务没发起成功，请点「发起交付」重试。",
							notice: NOTICE,
						});
					}
					// P1-B：已到账但「下单时预绑定的设备」准备失败，必须和自动分配失败一样主动告警。
					// 只返回 manualActionRequired 的话，页面一关就没人记得这单收了钱却发不出凭据。
					try {
						await dispatchAlert(env, "P1", "[分配失败] 订单 " + order.id + " 已到账但预绑定设备准备失败：" + finished.reason, [
							"确认到账成功，但下单时预绑定的设备没能完成交付准备：" + finished.reason,
							"订单：" + order.id,
							"设备：" + (order.deviceId || "（无）"),
							"客户：" + (order.name || "") + "　" + (order.planName || ""),
							"金额：¥" + Number(order.amount || 0).toLocaleString("zh-CN"),
							"",
							"到 /rent/admin/ 核对设备归属与 token 后人工处理。",
						]);
					} catch {
						// 告警失败不影响「已记录到账」这个结论
					}
					return json({
						ok: true, order: safeOrder(order), autoDelivered: true, deliveryStarted: false,
						deviceId: order.deviceId, manualActionRequired: true,
						message: "已记录到账，设备 " + order.deviceId + " 已占用，但交付准备失败（" + finished.reason + "），请人工处理。",
						notice: NOTICE,
					});
				}
				// 到账后在 D1 事务里原子分配一台机器，再发起交付；分配不了就退回人工，绝不半占着设备。
				const assigned = await autoAssignAfterPayment(env, kv, order);
				await sendCustomerStatus(env, order, "paid");
				if (assigned.ok) {
					// 已经拿到机器，队列里的位置不再有意义
					await leaveQueue(env, order.id).catch(() => null);
					return json({
						ok: true, order: safeOrder(order), autoDelivered: true,
						deliveryStarted: assigned.deliveryStarted, deviceId: assigned.deviceId,
						manualActionRequired: !assigned.deliveryStarted,
						message: assigned.deliveryStarted
							? "已确认到账，已分配 " + assigned.deviceId + " 并发起交付。"
							: "已确认到账，已分配 " + assigned.deviceId + "，但交付任务没发起成功，请点「发起交付」重试。",
						notice: NOTICE,
					});
				}
				// 自动分配失败 → 主动告警：这单已经收钱却没机器，页面关掉就没人记得了。
				// 常见原因：没有 deployment_status='ready' 的空闲机器（待验收的设备不会自动分配）。
				try {
					await dispatchAlert(env, "P1", "[分配失败] 订单 " + order.id + " 已到账但没有机器", [
						"确认到账成功，但自动分配没有成功：" + assigned.reason,
						"订单：" + order.id,
						"客户：" + (order.name || "") + "　" + (order.planName || ""),
						"金额：¥" + Number(order.amount || 0).toLocaleString("zh-CN"),
						"",
						"要先确认有没有「已验收就绪」的空闲机器；后台设备卡片可以改部署状态。",
						"到 /rent/admin/ 处理。",
					]);
				} catch {
					// 告警失败不影响「已记录到账」这个结论
				}
				return json({ ok: true, order: safeOrder(order), autoDelivered: false, deliveryStarted: false, manualActionRequired: true, message: "已记录到账，但没能自动分配设备（" + assigned.reason + "），请人工处理。", notice: NOTICE });
			}
		} else if (path === "bind") {
			if (isTerminalOrder(order)) return fail("订单已经终结，不能绑定设备", 409);
			const deviceId = body.deviceId, deliveredAt = instant(body.deliveredAt);
			if (!deviceOk(deviceId) || deliveredAt === null || deliveredAt > Date.now()) return fail("设备号或交付时间无效，交付时间需带时区且不在未来");
			const months = order.plan === "custom" ? body.months : order.months;
			if (!Number.isInteger(months) || months < 1 || months > 36) return fail("交付租期须为 1–36 整月");
			const hasD1 = hasDeviceAuthD1(env);
			const inventory = hasD1 ? await readDeviceInventoryRecord(env, kv, deviceId) : await read(kv, "rent:inventory:" + deviceId);
			if (inventory?.deploymentStatus !== "ready") return fail("设备待部署，需先人工验收", 409);
			// D1 里已有 token/占用的设备也算“已绑定”，避免报名后 KV 镜像缺失时被旧 bind 入口抢绑。
			let existingDevice = null;
			if (hasD1) {
				const state = await readDeviceAuthState(env, kv, deviceId);
				if (!state.ok && state.status === 503) return fail("设备记录读取失败，请稍后重试", 503);
				existingDevice = state.ok ? state.rec : null;
			}
			if (order.isTest === true) return fail("测试单不参与交付绑定", 409);
			if (order.status !== "paid") return fail("订单尚未全额确认到账", 409);
			if (order.deviceId || order.deviceTokenHash) return fail("订单已有绑定设备或凭据，请人工核对", 409);
			if (await kv.get("dev:" + deviceId) || (hasD1 && (existingDevice?.tokenHash || existingDevice?.orderId))) return fail("设备已有登记凭据或占用：请使用绑定已登记设备，并核对设备是否空闲", 409);
			const expiresAt = addMonths(deliveredAt, months); if (expiresAt === null) return fail("到期时间超出范围");
			if (order.plan === "custom") order.months = months;
			const bytes = crypto.getRandomValues(new Uint8Array(32));
			const deviceToken = [...bytes].map((v) => v.toString(16).padStart(2, "0")).join("");
			const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceToken));
			const tokenHash = [...new Uint8Array(hash)].map((v) => v.toString(16).padStart(2, "0")).join("");
			// D1 已有这台设备时先把新 token 写进 devices.token_hash + meta（同一 batch）；
			// D1 没这台旧设备就保持 KV-only（鉴权会回退 KV）。
			if (hasD1) {
				try { await writeDeviceTokenD1(env, { deviceId, tokenHash, hadToken: false, now: Date.now() }); }
				catch { return fail("D1 设备凭据写入失败，请稍后重试", 503); }
			}
			Object.assign(order, { deviceId, deviceTokenHash: tokenHash, deliveredAt, expiresAt });
			await save(); await kv.put("dev:" + deviceId, JSON.stringify({ orderId: id, tokenHash }));
			// 人工绑定同样要落进 D1，否则自动分配会把这台机器再分给下一单
			if (hasD1) await recordManualBinding(env, { orderId: id, deviceId, deliveredAt, expiresAt }).catch(() => null);
			return json({ ok: true, order: safeOrder(order), deviceToken, notice: NOTICE });
		} else if (path === "renew") {
			const { months, requestId } = body;
			if (!Number.isInteger(months) || months < 1 || months > 36 || typeof requestId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(requestId)) return fail("续期需要 1–36 整月和唯一 requestId");
			// 到期释放 / 客户退租之后订单已经终结：这单的设备早就回池子（甚至租给别人了），
			// 再续期只会让 KV 的 expiresAt 变长，D1 和设备都不会认——客户付了钱拿不到机器。
			// 必须在这里直接 409 说清原因，而不是先收了续期费再让他发现没机器。
			if (order.releasedAt) return fail("这单已经到期释放，设备已回池，不能续期；请重新下单", 409);
			if (order.finishedAt) return fail("这单已经退租结束，不能续期；请重新下单", 409);
			if (order.status !== "paid" || !order.deviceId || !order.deviceTokenHash || !Number.isFinite(order.expiresAt) || order.expiresAt <= 0 || !Number.isFinite(order.deliveredAt)) return fail("仅已付款且已交付的订单可续期", 409);
			if (order.renewals !== undefined && (!Array.isArray(order.renewals) || order.renewals.length > 100)) return fail("续期记录无效", 409);
			const renewals = order.renewals || [], previous = renewals.find((r) => r.id === requestId);
			if (previous) return previous.months === months ? json({ ok: true, order: safeOrder(order), duplicate: true, notice: NOTICE }) : fail("requestId 已用于不同的续期", 409);
			if (renewals.length >= 100 || !Number.isInteger(order.months)) return fail("续期记录已达上限或租期无效", 409);
			const expiresAt = addMonths(Math.max(order.expiresAt, Date.now()), months); if (expiresAt === null) return fail("到期时间超出范围");
			order.expiresAt = expiresAt; order.months += months; order.renewals = [...renewals, { id: requestId, months, expiresAt }]; await save();
			// 续期后把 D1 的到期时间一起改掉：否则到期释放那一轮会先把这单挑出来，再靠 KV 纠正，白跑一趟
			await updateOrderExpiry(env, id, expiresAt).catch(() => null);
			return json({ ok: true, order: safeOrder(order), duplicate: false, notice: NOTICE });
		} else return fail("接口不存在", 404);
		return json({ ok: true, order: safeOrder(order), notice: NOTICE });
	} catch { return fail("服务暂不可用，请人工核对写入结果后再重试", 503); }
}
