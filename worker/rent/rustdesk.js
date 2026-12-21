/**
 * RustDesk 远程入口：凭据生成、校验与清理的唯一出口。
 *
 * 设计约束：
 *   · 订单上独立保存 rustdeskId / rustdeskPassword / rustdeskUpdatedAt 等字段，
 *     不碰原有 UU 的 uuCode / uuPass / uuAssistId，也不改订单状态。
 *   · 验证码（即 RustDesk 固定密码）只在管理员保存 ID 时自动生成、或管理员显式轮换时重生成；
 *     普通读取（订单列表 / 公开查单 / GET 管理只读接口）绝不会触发换码。
 *   · 客户只有在「已邮箱 OTP 验证 + status=paid + 已实际交付 + 未终结」时才能拿到凭据，
 *     返回给客户的对象只有 { provider, id, password }，不夹带其它订单字段。
 *   · 清理统一走 clearRustdeskCredentials，和 UU 凭据清理保持同步，减少以后漏清。
 *   · 本模块不打印任何凭据；调用方也不得把凭据写进日志 / 埋点 / 非交付邮件。
 */

/**
 * RustDesk 客户端下载工具地址（独立常量，换地址只改这里）。
 * 实际托管由部署方负责；代码里不假设该地址已经上线。
 */
export const RUSTDESK_DOWNLOAD_URL = "https://dl.mycathe.cn/rustdesk/";

// 去掉容易看错的 0/O/o、1/l/I/i，只保留清晰的大写字母 / 小写字母 / 数字。
const PASSWORD_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const PASSWORD_LOWER = "abcdefghjkmnpqrstuvwxyz";
const PASSWORD_DIGITS = "23456789";
const PASSWORD_ALPHABET = PASSWORD_UPPER + PASSWORD_LOWER + PASSWORD_DIGITS;

export const RUSTDESK_PASSWORD_LENGTH = 10;
export const RUSTDESK_ID_MAX_LENGTH = 64;

/** 设备代理实际设置到 RustDesk 的固定密码。只接受我们自己生成字符集内的 8–64 位字母数字。 */
export function normalizeRustdeskPassword(value) {
	if (typeof value !== "string") return "";
	const password = value.trim();
	if (password.length < 8 || password.length > 64 || !/^[A-Za-z0-9]+$/.test(password)) return "";
	return password;
}

/** 无模偏差的密码学随机整数，[0, max)。 */
function randomIndex(max) {
	const buf = new Uint32Array(1);
	const limit = Math.floor(0x100000000 / max) * max;
	let value;
	do {
		crypto.getRandomValues(buf);
		value = buf[0];
	} while (value >= limit);
	return value % max;
}

/**
 * 生成 10 位强随机验证码：保证同时含大写、小写、数字（满足 RustDesk 固定密码常见策略），
 * 再用 Fisher–Yates 洗牌，避免固定位置的规律。字符集避开易混淆字符。
 */
export function generateRustdeskPassword() {
	const chars = [
		PASSWORD_UPPER[randomIndex(PASSWORD_UPPER.length)],
		PASSWORD_LOWER[randomIndex(PASSWORD_LOWER.length)],
		PASSWORD_DIGITS[randomIndex(PASSWORD_DIGITS.length)],
	];
	for (let i = chars.length; i < RUSTDESK_PASSWORD_LENGTH; i++) {
		chars.push(PASSWORD_ALPHABET[randomIndex(PASSWORD_ALPHABET.length)]);
	}
	for (let i = chars.length - 1; i > 0; i--) {
		const j = randomIndex(i + 1);
		const tmp = chars[i];
		chars[i] = chars[j];
		chars[j] = tmp;
	}
	return chars.join("");
}

/** 去掉首尾空白并校验 RustDesk ID；不合法返回空串。允许字母、数字、点、下划线、短横线。 */
export function normalizeRustdeskId(value) {
	if (typeof value !== "string") return "";
	const id = value.trim();
	if (!id || id.length > RUSTDESK_ID_MAX_LENGTH) return "";
	if (!/^[A-Za-z0-9._-]+$/.test(id)) return "";
	return id;
}

/** 订单当前是否配置了完整的 RustDesk 凭据（ID + 验证码）。 */
export function rustdeskConfigured(order) {
	return !!(
		order &&
		typeof order.rustdeskId === "string" &&
		order.rustdeskId.length > 0 &&
		typeof order.rustdeskPassword === "string" &&
		order.rustdeskPassword.length > 0
	);
}

/**
 * 客户是否有资格看到 RustDesk 凭据。
 * 除了「已到账 + 已实际交付 + 已配置」外，还显式排除已退租 / 已作废 / 已释放的订单，
 * 避免管理员事后误补配置时把远程入口重新暴露给已经结束的订单。
 * 是否完成邮箱 OTP 由 OTP 成功分支本身保证（本函数不能用于公开接口）。
 */
export function rustdeskVisibleToCustomer(order, now = Date.now()) {
	if (!order || !rustdeskConfigured(order)) return false;
	if (order.status !== "paid") return false;
	const deliveredAt = Number(order.deliveredAt);
	if (!(deliveredAt > 0 && deliveredAt <= now)) return false;
	if (order.finishedAt || order.credentialsRevokedAt || order.rustdeskRevokedAt) return false;
	if (order.releasedAt) return false;
	return true;
}

/** 仅给 otp-verify 成功响应使用：合格时返回客户可见凭据对象，否则返回 null。 */
export function customerRustdeskCredential(order, now = Date.now()) {
	if (!rustdeskVisibleToCustomer(order, now)) return null;
	return { provider: "rustdesk", id: order.rustdeskId, password: order.rustdeskPassword };
}

/**
 * 管理员保存 RustDesk ID：
 *   · 订单已有验证码 → 原样保留（重复保存 / 只改 ID 不会意外换码）；
 *   · 订单还没有验证码 → 自动生成一组强随机验证码；
 *   · 只改 RustDesk 字段，不动 UU，也不改订单状态。
 */
export function applyRustdeskId(order, rawId, now = Date.now()) {
	const id = normalizeRustdeskId(rawId);
	if (!id) return { ok: false, reason: "invalid_id" };
	const hasPassword = typeof order.rustdeskPassword === "string" && order.rustdeskPassword.length > 0;
	const password = hasPassword ? order.rustdeskPassword : generateRustdeskPassword();
	order.rustdeskId = id;
	order.rustdeskPassword = password;
	order.rustdeskUpdatedAt = now;
	if (!hasPassword || !(Number(order.rustdeskPasswordUpdatedAt) > 0)) order.rustdeskPasswordUpdatedAt = now;
	order.rustdeskRevokedAt = 0;
	return { ok: true, id, password, generated: !hasPassword, preserved: hasPassword };
}

/** 管理员显式轮换验证码：要求已有 ID；生成新码后旧码不再被任何接口返回。 */
export function rotateRustdeskPassword(order, now = Date.now()) {
	if (!(typeof order.rustdeskId === "string" && order.rustdeskId.length > 0)) return { ok: false, reason: "missing_id" };
	const password = generateRustdeskPassword();
	order.rustdeskPassword = password;
	order.rustdeskPasswordUpdatedAt = now;
	order.rustdeskUpdatedAt = now;
	order.rustdeskRevokedAt = 0;
	return { ok: true, id: order.rustdeskId, password };
}

/**
 * 清空 RustDesk 凭据。所有「退款 / 到期回收 / 客户退租 / 匿名化 / 管理员手动清除」统一调用这里：
 *   · 清空 ID、验证码与时间戳（旧订单缺省字段同样当空处理）；
 *   · 写 rustdeskRevokedAt 留痕（与 UU 的 credentialsRevokedAt 分开，避免误触交付终态闸门）；
 *   · 不改 uuCode / uuPass / uuAssistId —— UU 由调用方按原有逻辑清理。
 */
export function clearRustdeskCredentials(order, at = Date.now(), { revoked = true } = {}) {
	if (!order || typeof order !== "object") return;
	order.rustdeskId = "";
	order.rustdeskPassword = "";
	order.rustdeskUpdatedAt = 0;
	order.rustdeskPasswordUpdatedAt = 0;
	if (revoked) order.rustdeskRevokedAt = at;
}
