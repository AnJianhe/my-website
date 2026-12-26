import { customerRustdeskCredential, normalizeRustdeskId, normalizeRustdeskPassword } from "./rustdesk.js";

const DEFAULT_PASSWORD = "123456";
const SESSION_MS = 30 * 60_000;
const RESET_MS = 30 * 60_000;
const ITERATIONS = 100_000; // Workers Web Crypto maximum for PBKDF2.
const ORDER_NO = /^[a-f0-9]{16}$/;
const TOKEN = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const unverified = "订单暂不可查询，请核对登录账号与订单号。旧订单请先通过邮箱重置密码。";
const tables = new WeakMap();

export const accountsEnabled = (env) => env.RENT_ACCOUNTS_V1 === "1";
export function normalizeRentalEmail(input) {
	const email = typeof input === "string" ? input.trim().toLowerCase() : "";
	return email.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : "";
}
const validPassword = (password) => typeof password === "string" && password.length >= 12 && password.length <= 128 && password !== DEFAULT_PASSWORD;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const random = (size = 32) => hex(crypto.getRandomValues(new Uint8Array(size)));
const digest = async (text) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
async function derive(password, salt) {
	const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
	const bytes = Uint8Array.from(salt.match(/../g), (byte) => Number.parseInt(byte, 16));
	return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: bytes, iterations: ITERATIONS, hash: "SHA-256" }, key, 256)));
}
function equal(left, right) {
	if (left.length !== right.length) return false;
	let result = 0;
	for (let i = 0; i < left.length; i++) result |= left.charCodeAt(i) ^ right.charCodeAt(i);
	return result === 0;
}
const reply = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const error = (message, status, code) => reply({ ok: false, error: message, code }, status);
const passwordError = () => error("密码请使用 12–128 个字符。已有租赁账号请使用原密码。", 400);
const loginError = () => error("邮箱或密码不正确。旧订单请从「我的机器」进入密码重置。", 401);
const limited = () => error("尝试过于频繁，请稍后重试。", 429);
const resetReply = () => reply({ ok: true, message: "如果该邮箱关联了租赁账号或订单，将收到一封密码重置邮件。" });
const binding = (env) => env.RENT_DB;

async function ready(env) {
	const db = binding(env);
	if (!db) throw new Error("Missing rental database");
	if (!tables.has(db)) {
		const pending = db.prepare("SELECT 1 FROM rent_accounts LIMIT 1").bind().first();
		tables.set(db, pending);
		try { await pending; } catch (err) { tables.delete(db); throw err; }
	} else await tables.get(db);
	return db;
}
const stmt = (db, sql, ...values) => db.prepare(sql).bind(...values);
const first = (db, sql, ...values) => stmt(db, sql, ...values).first();
const run = (db, sql, ...values) => stmt(db, sql, ...values).run();
const accountByEmail = (db, email) => first(db, "SELECT * FROM rent_accounts WHERE email = ?", email);
const legacyOrder = (db, email) => first(db, "SELECT id FROM orders WHERE lower(trim(email)) = ? AND is_test = 0 LIMIT 1", email);

async function allowed(db, request, scope, email, { windowMs = 15 * 60_000, perEmail = 8, perIp = 40 } = {}) {
	const now = Date.now();
	const start = Math.floor(now / windowMs) * windowMs;
	const ip = request.headers.get("cf-connecting-ip") || "unknown";
	const buckets = [["ip:" + ip, perIp], ["email:" + email, perEmail]];
	if (scope === "reset") buckets.push(["global", 20]);
	const results = await db.batch(await Promise.all(buckets.map(async ([key, max]) => stmt(db,
		"INSERT INTO rent_account_limits (bucket, hits, expires_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET hits = hits + 1 WHERE hits < ? RETURNING hits",
		scope + ":" + start + ":" + await digest(key), start + windowMs, max))));
	return results.every((result) => result.results?.length === 1);
}

export async function pruneRentalAccounts(env, now = Date.now()) {
	if (!accountsEnabled(env)) return;
	const db = await ready(env);
	await db.batch([
		stmt(db, "DELETE FROM rent_account_sessions WHERE expires_at <= ?", now),
		stmt(db, "DELETE FROM rent_account_limits WHERE expires_at <= ?", now),
		stmt(db, "DELETE FROM rent_account_resets WHERE expires_at <= ?", now),
	]);
}

async function createAccount(db, email, password) {
	const salt = random(16);
	const hash = await derive(password, salt);
	await run(db, "INSERT INTO rent_accounts (email, id, salt, password_hash) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO NOTHING", email, random(16), salt, hash);
	return accountByEmail(db, email);
}

// New orders are bound to an immutable account id, never linked to an existing order by an unverified email.
export async function checkoutRentalAccount(env, request, email, password) {
	if (!validPassword(password)) return { response: passwordError() };
	const db = await ready(env);
	if (!await allowed(db, request, "checkout", email)) return { response: limited() };
	const account = await accountByEmail(db, email) || await createAccount(db, email, password);
	if (!equal(await derive(password, account.salt), account.password_hash)) return { response: loginError() };
	return { account };
}

export async function linkRentalOrder(env, account, order) {
	const db = await ready(env);
	await run(db, "INSERT INTO rent_account_orders (account_id, order_id, created_at) VALUES (?, ?, ?)", account.id, order.id, order.createdAt);
}

export async function rentalSession(env, token) {
	if (typeof token !== "string" || !TOKEN.test(token)) return null;
	const db = await ready(env);
	return first(db, "SELECT a.id, a.email, a.verified FROM rent_account_sessions s JOIN rent_accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ?", await digest(token), Date.now());
}

export function rentalOwnsOrder(account, order) {
	if (!account || !order || order.isTest || order.archived || normalizeRentalEmail(order.email) !== account.email) return false;
	return order.rentalAccountId ? order.rentalAccountId === account.id : account.verified === 1;
}

const bearer = (request) => /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get("authorization") || "")?.[1];
async function readOwnedOrder(getOrder, kv, account, no) {
	if (typeof no !== "string" || !ORDER_NO.test(no)) return null;
	const order = await getOrder(kv, no);
	return order?.id === no && rentalOwnsOrder(account, order) ? order : null;
}
export function rentalOrderState(order, now = Date.now()) {
	if (order.status === "cancelled" || order.status === "refunded" || order.finishedAt || order.releasedAt) return "ended";
	if (Number(order.expiresAt) > 0 && Number(order.expiresAt) <= now) return "expired";
	if (order.status !== "paid") return order.status === "reserved" ? "reserved" : "pending_payment";
	return order.deviceId && Number(order.deliveredAt) > 0 && Number(order.deliveredAt) <= now && !order.resetPending && !order.credentialsRevokedAt ? "ready" : "preparing";
}

async function sendReset(env, email, token) {
	if (!env.RESEND_API_KEY) return false;
	// Do not use Host, Origin or a caller-provided redirect to build a reset URL.
	const text = "请打开下面的链接设置租赁密码（30 分钟内有效）：\n\nhttps://mycathe.cn/rent/my/#reset=" + token + "\n\n如果不是你发起的，请忽略此邮件。";
	try {
		const sent = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
			body: JSON.stringify({ from: env.MAIL_FROM || "CatHe 租赁 <rent@mail.mycathe.cn>", to: [email], subject: "重置你的 CatHe 租赁密码", text }),
		});
		return sent.ok;
	} catch { return false; }
}

export async function handleRentalAccount(request, env, path, { readJson, getOrder, customerDetails }) {
	if (!accountsEnabled(env)) return error("接口不存在", 404);
	const db = await ready(env);
	const method = request.method;
	const kv = env.KV;
	if (!kv) return error("服务暂不可用", 503);
	if (path === "/account/login" && method === "POST") {
		const body = await readJson(request);
		const email = normalizeRentalEmail(body?.email);
		const password = body?.password;
		if (!email || typeof password !== "string" || !password || password.length > 128) return loginError();
		if (!await allowed(db, request, "login", email)) return limited();
		const account = await accountByEmail(db, email);
		const hash = await derive(password, account?.salt || "00000000000000000000000000000000");
		if (password === DEFAULT_PASSWORD) return error("旧订单请先通过邮箱重置初始密码，再登录查看订单。", 403, "reset_required");
		if (!account || !equal(hash, account.password_hash)) return loginError();
		const token = random();
		const expiresAt = Date.now() + SESSION_MS;
		const inserted = await run(db, "INSERT INTO rent_account_sessions (token_hash, account_id, expires_at) SELECT ?, id, ? FROM rent_accounts WHERE id = ? AND salt = ?", await digest(token), expiresAt, account.id, account.salt);
		if (inserted.meta?.changes !== 1) return loginError();
		return reply({ ok: true, token, expiresAt });
	}
	if (path === "/account/reset/request" && method === "POST") {
		const body = await readJson(request);
		const email = normalizeRentalEmail(body?.email);
		if (!email) return error("请填写有效的下单邮箱。", 400);
		if (!env.RESEND_API_KEY) return error("密码重置邮件服务暂不可用，请联系客服。", 503);
		if (!await allowed(db, request, "reset", email, { windowMs: 3600_000, perEmail: 3, perIp: 10 })) return limited();
		const send = (async () => {
			const no = typeof body?.no === "string" ? body.no.trim().toLowerCase() : "";
			const order = ORDER_NO.test(no) ? await getOrder(kv, no) : null;
			// An order number is optional; it allows recovery of older KV-only orders without scanning KV.
			const exact = order?.id === no && !order.isTest && normalizeRentalEmail(order.email) === email;
			if (!await accountByEmail(db, email) && !await legacyOrder(db, email) && !exact) return;
			const account = await accountByEmail(db, email) || await createAccount(db, email, DEFAULT_PASSWORD);
			if (exact && !order.rentalAccountId) {
				await run(db, "INSERT INTO rent_account_orders (account_id, order_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", account.id, order.id, Number(order.createdAt) || 0);
			}
			const token = random();
			const hash = await digest(token);
			await run(db, "INSERT INTO rent_account_resets (token_hash, email, expires_at) VALUES (?, ?, ?)", hash, email, Date.now() + RESET_MS);
			if (!await sendReset(env, email, token)) await run(db, "DELETE FROM rent_account_resets WHERE token_hash = ?", hash);
		})().catch(() => { console.log("rental password reset delivery failed"); });
		if (env.ctx?.waitUntil) env.ctx.waitUntil(send); else await send;
		return resetReply();
	}
	if (path === "/account/reset/confirm" && method === "POST") {
		const body = await readJson(request);
		if (!validPassword(body?.password)) return passwordError();
		const invalid = () => error("重置链接无效或已过期，请重新申请。", 400);
		if (typeof body?.token !== "string" || !TOKEN.test(body.token)) return invalid();
		const hash = await digest(body.token);
		const reset = await first(db, "SELECT email FROM rent_account_resets WHERE token_hash = ? AND expires_at > ?", hash, Date.now());
		if (!reset) return invalid();
		if (!await allowed(db, request, "confirm", reset.email)) return limited();
		const salt = random(16);
		const passwordHash = await derive(body.password, salt);
		const results = await db.batch([
			stmt(db, "UPDATE rent_accounts SET salt = ?, password_hash = ?, verified = 1 WHERE email = ? AND EXISTS (SELECT 1 FROM rent_account_resets WHERE token_hash = ? AND email = ? AND expires_at > ?)", salt, passwordHash, reset.email, hash, reset.email, Date.now()),
			stmt(db, "DELETE FROM rent_account_sessions WHERE account_id IN (SELECT id FROM rent_accounts WHERE email = ? AND salt = ?)", reset.email, salt),
			stmt(db, "DELETE FROM rent_account_resets WHERE email = ? AND EXISTS (SELECT 1 FROM rent_accounts WHERE email = ? AND salt = ?)", reset.email, reset.email, salt),
		]);
		return results[0].meta?.changes === 1 ? reply({ ok: true }) : invalid();
	}
	const sessionToken = bearer(request);
	const account = await rentalSession(env, sessionToken);
	if (!account) return error("请重新登录租赁账号。", 401);
	if (path === "/account/logout" && method === "POST") {
		await run(db, "DELETE FROM rent_account_sessions WHERE token_hash = ?", await digest(sessionToken));
		return reply({ ok: true });
	}
	if (path === "/account/orders" && method === "GET") {
		const cursor = new URL(request.url).searchParams.get("before") || "";
		const match = /^(\d{1,15}):([a-f0-9]{16})$/.exec(cursor);
		if (cursor && !match) return error("分页参数无效。", 400);
		const rows = await stmt(db,
			"SELECT id, MAX(created_at) AS created_at FROM (SELECT order_id AS id, created_at FROM rent_account_orders WHERE account_id = ? UNION ALL SELECT id, created_at FROM orders WHERE ? = 1 AND lower(trim(email)) = ? AND is_test = 0) WHERE (created_at, id) < (?, ?) GROUP BY id ORDER BY created_at DESC, id DESC LIMIT 21",
			account.id, account.verified, account.email, match ? Number(match[1]) : Number.MAX_SAFE_INTEGER, match?.[2] || "").all();
		const page = rows.results.slice(0, 20);
		const orders = await Promise.all(page.map(async ({ id }) => {
			const o = await readOwnedOrder(getOrder, kv, account, id);
			return o ? { orderNo: o.id, planName: o.planName || "", state: rentalOrderState(o), expiresAt: Number(o.expiresAt) || 0 } : null;
		}));
		const last = page.at(-1);
		return reply({ ok: true, orders: orders.filter(Boolean), next: rows.results.length > 20 ? last.created_at + ":" + last.id : "" });
	}
	if ((path === "/account/order" || path === "/account/connect") && method === "POST") {
		const body = await readJson(request);
		const no = typeof body?.no === "string" ? body.no.trim().toLowerCase() : "";
		const order = await readOwnedOrder(getOrder, kv, account, no);
		if (!order) return error(unverified, 404);
		const now = Date.now();
		const ready = rentalOrderState(order, now) === "ready";
		const owner = ready ? await first(db, "SELECT order_id FROM devices WHERE id = ?", order.deviceId) : null;
		const active = ready && owner?.order_id === order.id && Number(order.expiresAt) > now;
		if (path === "/account/order") return customerDetails(order, { ticket: sessionToken, ticketExp: 0 }, { showRemote: active });
		const remote = active ? customerRustdeskCredential(order, now) : null;
		if (!remote || normalizeRustdeskId(remote.id) !== remote.id || normalizeRustdeskPassword(remote.password) !== remote.password) {
			return error("机器尚未就绪、租期已结束，或未开通此客户端的远程连接。", 409);
		}
		return reply({ ok: true, remote });
	}
	return error("接口不存在", 404);
}
