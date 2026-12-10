/** 博客租赁后台。KV 仅最终一致；所有写操作须由管理员串行执行并人工核对，禁止自动锁机或清空数据。 */
import { currentUser, json } from "../auth.js";

const NOTICE = "KV 最终一致，数据和提醒可能延迟或冲突；请人工核对并串行操作，禁止自动锁机或清空数据。";
const idOk = (id) => typeof id === "string" && /^[a-f0-9]{16}$/.test(id);
const deviceOk = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(id);
const safeOrder = (order) => { const { deviceTokenHash, ip, ...rest } = order; return rest; };
async function read(kv, key) {
	const raw = await kv.get(key);
	if (!raw) return null;
	try { return JSON.parse(raw); } catch { throw new Error("invalid stored record"); }
}
async function list(kv, prefix) {
	const records = []; let cursor;
	do {
		const page = await kv.list({ prefix, cursor, limit: 100 });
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
	const d = new Date(timestamp + 9 * 3600000);
	const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
	const y = Math.floor(total / 12), m = total % 12;
	if (y < 2000 || y > 9999) return null;
	const day = Math.min(d.getUTCDate(), new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
	return Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()) - 9 * 3600000;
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

export async function handleRentAdmin(request, env) {
	try {
		const me = await currentUser(request, env);
		if (!me) return fail("请先登录", 401);
		if (me.role !== "admin" && me.role !== "rent_admin") return fail("只有管理员能操作", 403);
		const url = new URL(request.url), path = url.pathname.slice("/api/admin/rent/".length), kv = env.STATS;
		if (!kv) return fail("服务端未配置存储", 503);
		if (request.method === "GET" && path === "orders") {
			const orders = (await list(kv, "ord:")).map((r) => safeOrder(r.value)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
			return json({ ok: true, orders, notice: NOTICE });
		}
		if (request.method === "GET" && path === "devices") {
			const inventory = await list(kv, "rent:inventory:");
			const mappings = await list(kv, "dev:");
			const byId = new Map(inventory.map((r) => [r.key.slice(15), r.value]));
			for (const r of mappings) {
				const id = r.key.slice(4), d = byId.get(id) || { deviceId: id };
				d.orderId = typeof r.value === "object" && r.value ? r.value.orderId || "" : "";
				byId.set(id, d);
			}
			return json({ ok: true, devices: [...byId.values()].map((d) => ({ ...d, status: "unknown" })), notice: NOTICE });
		}
		if (request.method !== "POST") return fail("接口不存在", 404);
		if (request.headers.get("origin") !== url.origin) return fail("请求来源不合法", 403);
		if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return fail("需要 JSON 请求");
		let body; try { body = await request.json(); } catch { return fail("请求格式错误"); }
		if (!body || typeof body !== "object" || Array.isArray(body)) return fail("请求格式错误");
		if (path === "device") {
			const id = body.deviceId;
			if (!deviceOk(id)) return fail("设备号格式不对");
			const fields = ["label", "model", "serial", "note"];
			if (fields.some((f) => body[f] !== undefined && (typeof body[f] !== "string" || body[f].length > (f === "note" ? 500 : 120)))) return fail("设备信息格式不对");
			const key = "rent:inventory:" + id, old = await read(kv, key) || { deviceId: id };
			for (const field of fields) if (body[field] !== undefined) old[field] = body[field].trim();
			old.updatedAt = Date.now(); await kv.put(key, JSON.stringify(old));
			return json({ ok: true, device: { ...old, status: "unknown" }, notice: NOTICE });
		}
		const id = body.id;
		if (!idOk(id)) return fail("缺少有效订单号");
		const order = await read(kv, "ord:" + id);
		if (!order || order.id !== id) return fail("没有这个订单", 404);
		const save = async () => kv.put("ord:" + id, JSON.stringify(order));
		if (path === "note") {
			if (typeof body.adminNote !== "string" || body.adminNote.length > 1000) return fail("备注最多 1000 字");
			order.adminNote = body.adminNote; await save();
		} else if (path === "mark-test" || path === "delete-test") {
			if (order.status !== "pending" || order.paidAt) return fail("仅未付款且无付款记录的订单可标记或删除", 409);
			if (order.deviceId || order.deviceTokenHash || order.deliveredAt || order.expiresAt || (await list(kv, "dev:")).some((r) => r.value === id || (r.value && typeof r.value === "object" && r.value.orderId === id))) return fail("已绑定或交付设备的订单禁止标记或删除", 409);
			if (path === "mark-test") {
				if (body.isTest !== true && body.isTest !== false) return fail("请明确指定测试标记");
				order.isTest = body.isTest; await save();
			} else {
				if (order.isTest !== true || body.confirmOrderId !== id) return fail("只允许删除明确标记的测试订单，且须确认订单号", 409);
				await kv.delete("ord:" + id); return json({ ok: true, notice: NOTICE });
			}
		} else if (path === "paid") {
			if (body.status !== "pending" && body.status !== "paid") return fail("支付状态无效");
			order.status = body.status; if (body.status === "paid") order.paidAt = order.paidAt || Date.now(); await save();
		} else if (path === "bind") {
			const deviceId = body.deviceId, deliveredAt = instant(body.deliveredAt);
			if (!deviceOk(deviceId) || deliveredAt === null || deliveredAt > Date.now()) return fail("设备号或交付时间无效，交付时间需带时区且不在未来");
			const months = order.plan === "custom" ? body.months : order.months;
			if (!Number.isInteger(months) || months < 1 || months > 36) return fail("交付租期须为 1–36 整月");
			if (order.isTest === true || order.status !== "paid" || order.deviceId || order.deviceTokenHash || await kv.get("dev:" + deviceId)) return fail("订单或设备不能绑定，请人工核对", 409);
			const expiresAt = addMonths(deliveredAt, months); if (expiresAt === null) return fail("到期时间超出范围");
			if (order.plan === "custom") order.months = months;
			const bytes = crypto.getRandomValues(new Uint8Array(32));
			const deviceToken = [...bytes].map((v) => v.toString(16).padStart(2, "0")).join("");
			const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceToken));
			const tokenHash = [...new Uint8Array(hash)].map((v) => v.toString(16).padStart(2, "0")).join("");
			Object.assign(order, { deviceId, deviceTokenHash: tokenHash, deliveredAt, expiresAt });
			await save(); await kv.put("dev:" + deviceId, JSON.stringify({ orderId: id, tokenHash }));
			return json({ ok: true, order: safeOrder(order), deviceToken, notice: NOTICE });
		} else if (path === "renew") {
			const { months, requestId } = body;
			if (!Number.isInteger(months) || months < 1 || months > 36 || typeof requestId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(requestId)) return fail("续期需要 1–36 整月和唯一 requestId");
			if (order.status !== "paid" || !order.deviceId || !order.deviceTokenHash || !Number.isFinite(order.expiresAt) || order.expiresAt <= 0 || !Number.isFinite(order.deliveredAt)) return fail("仅已付款且已交付的订单可续期", 409);
			if (order.renewals !== undefined && (!Array.isArray(order.renewals) || order.renewals.length > 100)) return fail("续期记录无效", 409);
			const renewals = order.renewals || [], previous = renewals.find((r) => r.id === requestId);
			if (previous) return previous.months === months ? json({ ok: true, order: safeOrder(order), duplicate: true, notice: NOTICE }) : fail("requestId 已用于不同的续期", 409);
			if (renewals.length >= 100 || !Number.isInteger(order.months)) return fail("续期记录已达上限或租期无效", 409);
			const expiresAt = addMonths(Math.max(order.expiresAt, Date.now()), months); if (expiresAt === null) return fail("到期时间超出范围");
			order.expiresAt = expiresAt; order.months += months; order.renewals = [...renewals, { id: requestId, months, expiresAt }]; await save();
			return json({ ok: true, order: safeOrder(order), duplicate: false, notice: NOTICE });
		} else return fail("接口不存在", 404);
		return json({ ok: true, order: safeOrder(order), notice: NOTICE });
	} catch { return fail("服务暂不可用，请人工核对写入结果后再重试", 503); }
}
