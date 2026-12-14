/**
 * UU 验证码轮换（旧凭据作废、换一个新凭据）。
 *
 * 到期 / 客户自助退租 / 退款时，订单上的 uuCode/uuPass 清空只是「我们不再展示」，
 * UU 那一边的旧验证码其实仍可能有效。服务端在这里给设备记录挂一个待办：
 *
 *   dev:<设备号>.uuRotatePending = { orderId, reason: "expired"|"finished"|"refunded", at }
 *
 * 代理下次心跳（/device/report）拿到 rotate 后调用 `uuyc-cli assist reset-code` 换新码，
 * 再 POST /device/rotate 确认：成功才清待办并写 dev.uuRotatedAt / order.uuCredentialsRotatedAt；
 * 失败保留待办，下次心跳继续重试（单轮心跳重试次数由代理脚本限制）。
 *
 * 本模块只放纯函数：读写 KV 由各调用点完成（它们本来就已经读到了设备记录）。
 */

/**
 * 生成轮换待办。reason 只允许三种释放原因，避免把任意字符串写进设备记录。
 */
export function rotateTask(orderId, reason, at = Date.now()) {
	const safeReason = reason === "expired" || reason === "finished" || reason === "refunded" ? reason : "finished";
	return { orderId: String(orderId || ""), reason: safeReason, at: Number(at) || Date.now() };
}

/**
 * 把轮换待办合并进设备记录。
 *
 * 设备记录必须「读出来 → 只改这一个字段 → 原样写回」：tokenHash / assignments / metrics /
 * agentVersion / risk / claimedAt / lastSeenAt 都是监控与交付历史的依据，重建记录等于把一台
 * 在用机器从台账里抹掉（参考 admin.js 里 device-token 的写法与注释）。
 *
 * 设备已经绑到别的订单上（比如释放后马上又租给了下一位客户）时返回 null：绝不能把旧单的
 * 轮换待办挂上去，否则下一次心跳会把新租客刚拿到的验证码重置掉。设备空闲（orderId 为空）
 * 时可以挂，代理会照常把旧码换掉。
 */
export function withRotatePending(rec, task) {
	if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null;
	if (!task || typeof task !== "object" || !task.orderId) return null;
	if (rec.orderId && rec.orderId !== task.orderId) return null;
	return { ...rec, uuRotatePending: task };
}
