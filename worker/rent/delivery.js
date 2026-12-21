/**
 * 交付编排。
 *
 * 背景：Mac 上有一个每 5 分钟心跳的代理（设备 token 认证）。每位新租客交付时，
 * 需要刷新一次 UU 远程验证码（uuyc-cli assist id / reset-code），再把协助 ID
 * 和验证码交给客户。客户身份通过下单邮箱（Resend 发送）证明可控。
 *
 * 一次交付的流程：
 *   1. 管理员 POST delivery-start        → 写 dly:<设备号>（pending）+ 订单 deliveryState=pending，
 *                                          同时记下本次的 resetRequiredAt（隔离重置时间门槛）
 *   2. 设备心跳 GET 待办                 → 只回 deliveryId / orderId，不回任何验证码
 *   3. 设备先跑客户隔离重置并上报         → POST /device/reset，写 rst:<设备号>（见 reset.js）
 *   4. 重置通过后才刷新 UU 验证码并回传   → 写订单 uuCode/uuPass/uuAssistId + deliveryState=done
 *   5. 服务端把协助 ID 与验证码发到客户邮箱
 * 失败时管理员 delivery-fail 标记 failed，可以重新发起。
 *
 * 存储（全部在 KV）：
 *   dly:<设备号> -> { id, orderId, deviceId, state: "pending" | "done" | "failed", at, resetRequiredAt, ... }
 *   ord:<订单号> -> { ..., deliveryId, deliveryState, resetRequiredAt, uuCode, uuPass, uuAssistId, deliveredCodeAt }
 *   rst:<设备号> -> 这台设备最近一次隔离重置上报（成功或失败），由 reset.js 维护
 *
 * KV 是最终一致存储，没有原子 CAS：这里的「拒绝重复交付」只能靠先读后写，
 * 极端并发下仍有窗口。交付是管理员串行操作，接受这个限制；真要严格互斥得换 D1。
 *
 * 安全约定：
 *   · dly: 记录里不写验证码，验证码只落在订单上（与现有 uuCode/uuPass 一致）；
 *   · 任何函数都不打印验证码、协助 ID、邮箱；
 *   · 所有写入前都校验订单状态与设备归属；
 *   · 协助 ID / 验证码来自请求体，不接受 URL 参数；
 *   · completeDelivery 在写凭据前要求「本次交付发起之后」的成功隔离重置记录，
 *     否则返回 409 且不写订单凭据；重置记录绑定 deliveryId，不能跨交付复用。
 */

import { readReset, resetSatisfied } from "./reset.js";
import { normalizeRustdeskId, normalizeRustdeskPassword } from "./rustdesk.js";

const DELIVERY_PREFIX = "dly:";
const ORDER_PREFIX = "ord:";
const DEVICE_PREFIX = "dev:";

const ORDER_ID_RE = /^[a-f0-9]{16}$/;
const DELIVERY_ID_RE = /^[a-f0-9]{16}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

// 输入长度上限：UU 协助 ID 和验证码都是短码，超长直接拒绝，不往订单里写大字段。
export const MAX_ASSIST_ID = 64;
export const MAX_CODE = 64;
export const MAX_REASON = 200;

const ok = (data) => ({ ok: true, ...data });
const fail = (error, status = 400) => ({ ok: false, error, status });

function randomHex(bytes) {
	const buf = new Uint8Array(bytes);
	crypto.getRandomValues(buf);
	return [...buf].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function readRecord(kv, key) {
	const raw = await kv.get(key);
	if (!raw) return null;
	try {
		const value = JSON.parse(raw);
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch {
		return null;
	}
}

/** 去掉首尾空白；非字符串、空串或超过上限都返回 null（由调用方决定报什么错）。 */
function cleanText(value, max) {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (!text || text.length > max) return null;
	return text;
}

/**
 * 管理员发起交付。
 *
 * 要求订单已付款且已绑定设备，并确认设备当前归属这单；
 * 同一台设备已有 pending 交付时拒绝，避免重复刷新验证码。
 * 订单上只记 deliveryId / deliveryState，不写任何明文验证码。
 * resetRequiredAt 记下本次交付的发起时间：设备必须在这之后完成隔离重置，
 * completeDelivery 会拿它对重置记录做时间门槛校验。
 */
export async function startDelivery(kv, orderId) {
	if (typeof orderId !== "string" || !ORDER_ID_RE.test(orderId)) return fail("订单号格式不对");
	const order = await readRecord(kv, ORDER_PREFIX + orderId);
	if (!order || order.id !== orderId) return fail("没有这个订单", 404);
	if (order.status !== "paid") return fail("订单尚未付款，不能发起交付", 409);
	if (order.refundedAt || order.finishedAt || order.credentialsRevokedAt || (order.releasedAt && !order.holdReleasedAt)) return fail("订单已经终结，不能发起交付", 409);

	const deviceId = typeof order.deviceId === "string" ? order.deviceId : "";
	if (!DEVICE_ID_RE.test(deviceId)) return fail("订单还没有绑定设备，不能发起交付", 409);

	// 设备归属：dev:<设备号>.orderId 必须指向这一单，避免把待办写到别人的机器上。
	const device = await readRecord(kv, DEVICE_PREFIX + deviceId);
	if (!device || device.orderId !== orderId) return fail("设备归属校验失败，请人工核对", 409);

	const current = await readRecord(kv, DELIVERY_PREFIX + deviceId);
	if (current && current.state === "pending") {
		return fail("这台设备已有待交付任务，请勿重复发起", 409);
	}

	const at = Date.now();
	const record = { id: randomHex(8), orderId, deviceId, state: "pending", at, resetRequiredAt: at };
	// 先写订单，再写设备待办。反过来的话，待办写成功、订单写失败时，
	// 设备会带着一个订单不认识的 deliveryId 卡在 pending：重试被「已有待交付任务」拒，
	// 「标记交付失败」又因为订单没有 deliveryId 被拒，这台设备从此发不起交付，只能手改 KV。
	order.deliveryId = record.id;
	order.deliveryState = "pending";
	order.deliveryRequestedAt = at;
	order.resetRequiredAt = at;
	await kv.put(ORDER_PREFIX + orderId, JSON.stringify(order));
	try {
		await kv.put(DELIVERY_PREFIX + deviceId, JSON.stringify(record));
	} catch {
		// 设备待办没写进去：把订单上的交付标记撤回，保持「没发起」的一致状态，让管理员可以直接重试
		order.deliveryId = "";
		order.deliveryState = "";
		order.deliveryRequestedAt = 0;
		order.resetRequiredAt = 0;
		await kv.put(ORDER_PREFIX + orderId, JSON.stringify(order)).catch(() => null);
		return fail("写设备交付待办失败，请稍后重试", 503);
	}

	return ok({ deliveryId: record.id, orderId, deviceId, at, resetRequiredAt: at });
}

/**
 * 设备心跳读取待办：单次 KV get，不做 list。
 * 只返回 deliveryId / orderId，绝不把验证码交给设备之外的一方。
 */
export async function takeDelivery(kv, deviceId) {
	if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) return null;
	const record = await readRecord(kv, DELIVERY_PREFIX + deviceId);
	if (!record || record.state !== "pending") return null;
	if (typeof record.id !== "string" || !DELIVERY_ID_RE.test(record.id)) return null;
	if (typeof record.orderId !== "string") return null;
	return { deliveryId: record.id, orderId: record.orderId };
}

/**
 * 设备回传交付结果。
 *
 * 校验设备与 deliveryId 匹配且 state 为 pending；**写凭据前**还要求这台设备
 * 在本次交付发起之后上报过一次成功的客户隔离重置（rst: 记录绑定同一个 deliveryId），
 * 没有就返回 409 且不写任何订单字段。
 * 成功后写订单凭据并把 dly: 标成 done（保留审计，不删除）。
 * 幂等：同一个 deliveryId 重复提交、且协助 ID / 验证码都没变，视为成功；
 * 内容不同则拒绝，避免用后一次请求悄悄覆盖已经发出去的凭据。
 * 幂等分支不再要求重置记录：它不写凭据，重复放行不会造成新数据落库。
 */
export async function completeDelivery(kv, deviceId, deliveryId, credentials = {}) {
	if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) return fail("设备号格式不对");
	if (typeof deliveryId !== "string" || !DELIVERY_ID_RE.test(deliveryId)) return fail("交付编号格式不对");
	// provider 省略时保持旧版 UU 语义；自有远控使用独立的 rustdesk 字段，避免把真实密码误写进 UU。
	const ownRemote = credentials.provider === "rustdesk";
	let assistId = "";
	let code = "";
	if (ownRemote) {
		assistId = normalizeRustdeskId(credentials.rustdeskId);
		code = normalizeRustdeskPassword(credentials.rustdeskPassword);
		if (!assistId) return fail("RustDesk ID 不合法");
		if (!code) return fail("RustDesk 验证码不合法");
	} else {
		assistId = cleanText(credentials.assistId, MAX_ASSIST_ID);
		code = cleanText(credentials.code, MAX_CODE);
		if (assistId === null) return fail("协助 ID 不能为空，且不能超过 " + MAX_ASSIST_ID + " 个字符");
		if (code === null) return fail("验证码不能为空，且不能超过 " + MAX_CODE + " 个字符");
	}

	const record = await readRecord(kv, DELIVERY_PREFIX + deviceId);
	if (!record) return fail("没有待办交付", 404);
	if (record.deviceId !== deviceId) return fail("交付与设备不匹配", 409);
	if (record.id !== deliveryId) return fail("交付编号不匹配", 409);

	const order = await readRecord(kv, ORDER_PREFIX + record.orderId);
	if (!order || order.id !== record.orderId) return fail("找不到对应订单", 404);
	if (order.deviceId !== deviceId) return fail("设备归属校验失败", 409);
	// 终态闸门：退款、取消、到期/退租释放的单绝不能再完成交付——否则客户既拿到退款又拿到验证码。
	// 以前只看 releasedAt 一个字段，这个字段被两件事共用：到期释放（真终态）和未付款滞留释放
	// （只是把设备收回去，订单还活着，客户随时可以再付款）。结果「滞留释放 → 客户付款 → 交付」
	// 被永久 409，客户永远收不到凭据。
	// 现在按真正的终态字段判断：status / credentialsRevokedAt / refundedAt / finishedAt；
	// releasedAt 只有在不是滞留释放（没有 holdReleasedAt）时才算终态。
	const terminated = !!(order.credentialsRevokedAt || order.refundedAt || order.finishedAt);
	if (order.status !== "paid") return fail("订单状态不允许交付（可能已退款或已取消）", 409);
	if (terminated) return fail("这单已终结（退款、退租或租期结束），不能交付", 409);
	if (order.releasedAt && !order.holdReleasedAt) return fail("这单已经释放（到期或已退款），不能交付", 409);

	if (record.state === "done") {
		// 幂等分支：只有内容完全一致才算重复成功
		const same = ownRemote
			? order.deliveryId === deliveryId && order.rustdeskId === assistId && order.rustdeskPassword === code
			: order.deliveryId === deliveryId && order.uuAssistId === assistId && order.uuPass === code;
		if (same) return ok({ deliveryId, orderId: order.id, deviceId, duplicate: true, order });
		return fail("这单交付已经完成，不能用不同的凭据重复提交", 409);
	}
	if (record.state !== "pending") return fail("交付任务已失效，请让管理员重新发起", 409);
	if (order.deliveryId !== deliveryId) return fail("订单上的交付编号不一致，请人工核对", 409);

	// 客户隔离重置闸门：必须在本次交付发起之后、且绑定同一个 deliveryId 的成功重置记录。
	// 老 dly: 记录没有 resetRequiredAt 时退回用发起时间 at，保证部署升级期间也能守住闸门。
	const resetRequiredAt = Number(record.resetRequiredAt) > 0 ? Number(record.resetRequiredAt) : Number(record.at);
	const reset = await readReset(kv, deviceId);
	if (!reset || reset.deviceId !== deviceId || !resetSatisfied(reset, resetRequiredAt, deliveryId)) {
		return fail("本次交付还没有通过客户隔离重置，不能提交凭据", 409);
	}

	const at = Date.now();
	if (ownRemote) {
		// 这两个值必须由 Mac 上代理实际设置成功后回传；服务端不再凭空生成独立于设备的验证码。
		order.rustdeskId = assistId;
		order.rustdeskPassword = code;
		order.rustdeskUpdatedAt = at;
		order.rustdeskPasswordUpdatedAt = at;
		order.rustdeskRevokedAt = 0;
		order.remoteProvider = "rustdesk";
	} else {
		// uuCode 是客户在「设备码」里填的值，旧流程里就是协助 ID；uuPass 是验证码。
		order.uuCode = assistId;
		order.uuPass = code;
		order.uuAssistId = assistId;
		order.uuUpdatedAt = at;
		order.remoteProvider = "uu";
	}
	order.deliveryState = "done";
	order.deliveredCodeAt = at;
	// 交付过了闸门 = 这台机器确实被清过一遍；把「待清理」标记收掉，
	// 否则客户退租/到期后打过的那面旗子会一直挂在后台订单上（假待办）。
	if (order.resetPending === true) {
		order.resetPending = false;
		order.resetClearedAt = at;
		order.resetClearedByDelivery = deliveryId;
	}
	await kv.put(ORDER_PREFIX + order.id, JSON.stringify(order));

	record.state = "done";
	record.completedAt = at;
	await kv.put(DELIVERY_PREFIX + deviceId, JSON.stringify(record));

	// 收掉「待清理」旗子：这次交付已经把整台机器清过一遍，之前那些退租/到期订单留下的
	// 「待清理」标记就不再是事实了。只清「旗子是在本次重置之前打的」那些，
	// 免得把交付过程中刚好退租的新旗子也一起清掉。best effort，失败不影响交付结论。
	try {
		const device = await readRecord(kv, DEVICE_PREFIX + deviceId);
		const history = Array.isArray(device?.assignments) ? device.assignments.slice(-20) : [];
		for (const item of history) {
			const pastId = typeof item === "string" ? item : item && item.orderId;
			if (typeof pastId !== "string" || !pastId || pastId === order.id) continue;
			const past = await readRecord(kv, ORDER_PREFIX + pastId);
			if (!past || past.resetPending !== true) continue;
			const flaggedAt = Number(past.releasedAt || past.finishedAt || 0);
			if (flaggedAt > resetRequiredAt) continue;
			past.resetPending = false;
			past.resetClearedAt = at;
			past.resetClearedByDelivery = deliveryId;
			await kv.put(ORDER_PREFIX + pastId, JSON.stringify(past));
		}
	} catch {
		// 清理标记失败只是后台少收一面旗子，不影响客户拿到凭据
	}

	return ok({ deliveryId, orderId: order.id, deviceId, duplicate: false, order });
}

/**
 * 标记交付失败，允许管理员重新发起。
 * 已经 done 的交付不能再标失败；重复标记 failed 视为成功（幂等）。
 */
export async function failDelivery(kv, deviceId, deliveryId, reason) {
	if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) return fail("设备号格式不对");
	if (typeof deliveryId !== "string" || !DELIVERY_ID_RE.test(deliveryId)) return fail("交付编号格式不对");
	if (reason !== undefined && typeof reason !== "string") return fail("失败原因格式不对");
	const text = typeof reason === "string" ? reason.trim() : "";
	if (text.length > MAX_REASON) return fail("失败原因不能超过 " + MAX_REASON + " 个字符");

	const record = await readRecord(kv, DELIVERY_PREFIX + deviceId);
	if (!record) return fail("没有待办交付", 404);
	if (record.deviceId !== deviceId || record.id !== deliveryId) return fail("交付编号不匹配", 409);
	if (record.state === "done") return fail("已完成的交付不能标记失败", 409);
	if (record.state === "failed") {
		return ok({ deliveryId, orderId: record.orderId, deviceId, duplicate: true });
	}
	if (record.state !== "pending") return fail("交付任务已失效，请人工核对", 409);

	const at = Date.now();
	record.state = "failed";
	record.failedAt = at;
	record.reason = text;
	await kv.put(DELIVERY_PREFIX + deviceId, JSON.stringify(record));

	// 订单跟着标失败，后台能看出这单交付没走完；验证码字段保持原样，不做清理。
	const order = await readRecord(kv, ORDER_PREFIX + record.orderId);
	if (order && order.deliveryId === deliveryId) {
		order.deliveryState = "failed";
		order.deliveryFailedAt = at;
		await kv.put(ORDER_PREFIX + order.id, JSON.stringify(order));
	}

	return ok({ deliveryId, orderId: record.orderId, deviceId, duplicate: false });
}
