/**
 * 客户隔离重置记录（KV）。
 *
 * 背景：一台 Mac 在交给下一位租客前，设备上的 reset-macos.sh 会清理上一位租客的
 * 用户态数据；脚本跑完由 rent-agent.sh 把结果上报到这里。交付回传凭据前，服务端
 * 要求存在一条「本次交付发起之后」的成功重置记录，否则拒绝写订单凭据（409）。
 *
 * 能证明什么、不能证明什么：
 *   · 能证明：这台设备为本次 deliveryId 上报过一次成功重置，且上报时间不早于管理员
 *     发起本次交付的时间；
 *   · 不能证明：机器已被「彻底隔离」。重置只是用户态数据的部分清理，不覆盖系统级残留、
 *     恢复分区、全盘擦除，也不保证正在运行的进程/已登录会话不会把数据写回来；
 *   · 也不能远程证明文件真的被删了：设备本身是被信任的执行端，上报内容由设备自述。
 *     这道闸门挡住的是「忘了重置 / 拿旧结果复用 / 没重置就回传凭据」，挡不住
 *     被完全攻陷的设备伪造上报。要更强保证只能在设备侧加签名硬件/可信启动，不在本层。
 *     这里只是把「交付前至少跑过一次清理」变成可审计的硬前置条件，不夸大成保证隔离。
 *
 * 防绕过：
 *   · 记录绑定 deliveryId：不能拿上一次交付的重置结果冒充本次；
 *   · 时间用服务端收到上报的 at 与本次交付的 resetRequiredAt 比较，设备自报时间只留痕，
 *     不参与判断，改本机时钟绕不过闸门；
 *   · 每台设备只保留最新一条，重试（失败→重跑成功）覆盖旧结果。
 *
 * 存储：
 *   rst:<设备号> -> {
 *     deviceId, deliveryId, ok: boolean, at: 服务端收到上报的时间,
 *     items: string[],              // 步骤/路径清单，纯文本，不含任何凭据
 *     scriptVersion, agentVersion,  // 脚本自报版本，只做审计
 *     reason: string                // 失败原因或空串
 *   }
 */

const RESET_PREFIX = "rst:";
// 与 delivery.js 的 DELIVERY_PREFIX 保持一致：这里读 dly: 交叉校验交付编号。
const DELIVERY_PREFIX = "dly:";
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const DELIVERY_ID_RE = /^[a-f0-9]{16}$/;

// 上报字段上限：步骤清单只放路径/步骤名，超长直接拒绝，不往 KV 写大字段。
export const MAX_ITEMS = 64;
export const MAX_ITEM_LEN = 160;
export const MAX_REASON = 200;
export const MAX_VERSION = 32;

const ok = (data) => ({ ok: true, ...data });
const fail = (error, status = 400) => ({ ok: false, error, status });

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

/** 可选字段：缺省/空串返回 ""，格式不对返回 null。 */
function optionalText(value, max) {
	if (value === undefined || value === null) return "";
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (text.length > max) return null;
	return text;
}

/**
 * 步骤清单：字符串数组，可以为空；任何非字符串、空串或超长项都整体拒绝。
 * 返回 null 表示格式不合法。
 */
function cleanItems(value) {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > MAX_ITEMS) return null;
	const items = [];
	for (const item of value) {
		const text = cleanText(item, MAX_ITEM_LEN);
		if (text === null) return null;
		items.push(text);
	}
	return items;
}

/** 读取这台设备最近一次重置上报（含失败记录）。记录损坏或字段不完整时返回 null。 */
export async function readReset(kv, deviceId) {
	if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) return null;
	const record = await readRecord(kv, RESET_PREFIX + deviceId);
	if (!record) return null;
	if (record.deviceId !== deviceId) return null;
	if (typeof record.deliveryId !== "string" || !DELIVERY_ID_RE.test(record.deliveryId)) return null;
	if (typeof record.ok !== "boolean") return null;
	if (!Number.isFinite(record.at) || record.at <= 0) return null;
	if (!Array.isArray(record.items)) return null;
	return record;
}

/**
 * 这条重置记录是否满足 requiredAt（本次交付发起时间）之后的要求。
 *
 * deliveryId 可选：传了才校验绑定（交付回传时必传），只传两个参数时只校验
 * 「成功 + 时间不早于 requiredAt + 记录本身带合法 deliveryId」。
 */
export function resetSatisfied(reset, requiredAt, deliveryId) {
	if (!reset || typeof reset !== "object" || Array.isArray(reset)) return false;
	if (reset.ok !== true) return false;
	const at = Number(reset.at);
	const required = Number(requiredAt);
	if (!Number.isFinite(at) || at <= 0) return false;
	if (!Number.isFinite(required) || required <= 0) return false;
	// 同一毫秒内完成「发起 → 重置 → 回传」是正常时序，所以用 >= 而不是 >。
	if (at < required) return false;
	if (typeof reset.deliveryId !== "string" || !DELIVERY_ID_RE.test(reset.deliveryId)) return false;
	if (typeof deliveryId === "string" && deliveryId && reset.deliveryId !== deliveryId) return false;
	return true;
}

/**
 * 设备上报一次重置结果（成功或失败都记，覆盖这台设备的上一条记录）。
 *
 * 必须绑定当前 pending 的交付编号：设备不能凭空上报一个「已通过」，
 * 也不能把旧交付的结果挪用到新交付上。上报时间由服务端生成。
 */
export async function recordReset(kv, deviceId, payload = {}) {
	if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) return fail("设备号格式不对");
	const deliveryId = typeof payload?.deliveryId === "string" ? payload.deliveryId.trim() : "";
	if (!DELIVERY_ID_RE.test(deliveryId)) return fail("交付编号格式不对");
	if (typeof payload?.passed !== "boolean") return fail("必须上报重置结果 passed（布尔值）");

	const items = cleanItems(payload?.items);
	if (items === null) {
		return fail("步骤清单格式不对：最多 " + MAX_ITEMS + " 项，每项不超过 " + MAX_ITEM_LEN + " 个字符");
	}
	const reason = optionalText(payload?.reason, MAX_REASON);
	if (reason === null) return fail("失败原因不能超过 " + MAX_REASON + " 个字符");
	const scriptVersion = optionalText(payload?.scriptVersion, MAX_VERSION);
	if (scriptVersion === null) return fail("脚本版本不能超过 " + MAX_VERSION + " 个字符");
	const agentVersion = optionalText(payload?.agentVersion, MAX_VERSION);
	if (agentVersion === null) return fail("代理版本不能超过 " + MAX_VERSION + " 个字符");

	// 绑定校验：只接受这台设备当前 pending 交付的重置上报。
	const delivery = await readRecord(kv, DELIVERY_PREFIX + deviceId);
	if (!delivery) return fail("没有待办交付，不能上报重置结果", 404);
	if (delivery.deviceId !== deviceId || delivery.id !== deliveryId) {
		return fail("重置结果与本次待办交付不匹配", 409);
	}
	if (delivery.state !== "pending") return fail("交付任务已失效，请让管理员重新发起", 409);

	const at = Date.now();
	const record = {
		deviceId,
		deliveryId,
		ok: payload.passed === true,
		at,
		items,
		scriptVersion,
		agentVersion,
		reason,
	};
	await kv.put(RESET_PREFIX + deviceId, JSON.stringify(record));
	return ok({ deviceId, deliveryId, resetAt: at });
}
