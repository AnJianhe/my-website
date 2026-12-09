/**
 * Mac mini 租赁 · 订单接口（挂在 /rent/api/）
 *
 *   POST /rent/api/order     提交订单（存 KV）
 *   GET  /rent/api/orders    订单列表（需口令）
 *   POST /rent/api/paid      标记已到账（需口令）
 *   GET  /rent/api/health    自检
 *
 * 存储复用主站已有的 KV（STATS 命名空间），key 前缀 `ord:`。
 */

const ORDER_PREFIX = "ord:";
const ADMIN_TOKEN_ENV = "ADMIN_TOKEN";

const PLANS = {
	month: { name: "单月", months: 1 },
	quarter: { name: "一季", months: 3 },
	half: { name: "半年", months: 6 },
	year: { name: "一年", months: 12 },
	three: { name: "三年", months: 36 },
	custom: { name: "两年及以上（详询）", months: 0 },
};

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(data, status = 200) {
	return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

async function readJson(request) {
	if (!(request.headers.get("content-type") || "").includes("application/json")) return null;
	try {
		return await request.json();
	} catch {
		return null;
	}
}

function adminOk(env, url) {
	const expected = env[ADMIN_TOKEN_ENV];
	if (!expected) return false;
	const given = url.searchParams.get("token") || "";
	if (given.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}

function randomId() {
	const b = new Uint8Array(8);
	crypto.getRandomValues(b);
	return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function innerPath(pathname) {
	const base = "/rent/api";
	if (pathname === base) return "/";
	return pathname.startsWith(base + "/") ? pathname.slice(base.length) : pathname;
}

export async function handleRentApi(request, env) {
	const url = new URL(request.url);
	const path = innerPath(url.pathname);
	const kv = env.KV;

	if (path === "/health") {
		return json({ ok: true, kvBound: !!kv, plans: Object.keys(PLANS) });
	}

	// ---------- 下单 ----------
	if (path === "/order" && request.method === "POST") {
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const body = await readJson(request);
		if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

		const name = String(body.name || "").trim();
		const contact = String(body.contact || "").trim();
		const plan = String(body.plan || "").trim();
		const startDate = String(body.startDate || "").trim();
		const note = String(body.note || "").trim().slice(0, 300);

		if (name.length < 2 || name.length > 20) return json({ ok: false, error: "姓名请填 2–20 个字" }, 400);
		if (contact.length < 3 || contact.length > 60) return json({ ok: false, error: "请填写有效的联系方式" }, 400);
		if (!PLANS[plan]) return json({ ok: false, error: "请选择租期" }, 400);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return json({ ok: false, error: "请选择期望开始日期" }, 400);

		const id = randomId();
		const order = {
			id,
			name,
			contact,
			plan,
			planName: PLANS[plan].name,
			months: PLANS[plan].months,
			startDate,
			note,
			status: "pending",
			createdAt: Date.now(),
			ip: request.headers.get("cf-connecting-ip") || "",
		};

		await kv.put(ORDER_PREFIX + id, JSON.stringify(order));
		return json({ ok: true, orderNo: id });
	}

	// ---------- 后台 ----------
	if (path === "/orders") {
		if (!env[ADMIN_TOKEN_ENV]) return json({ ok: false, error: "后台未启用" }, 404);
		if (!adminOk(env, url)) return json({ ok: false, error: "口令不对" }, 403);
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const list = [];
		let cursor;
		for (let i = 0; i < 6; i++) {
			const page = await kv.list({ prefix: ORDER_PREFIX, cursor, limit: 100 });
			for (const k of page.keys) {
				const raw = await kv.get(k.name);
				if (!raw) continue;
				try {
					list.push(JSON.parse(raw));
				} catch {}
			}
			if (page.list_complete) break;
			cursor = page.cursor;
		}
		list.sort((a, b) => b.createdAt - a.createdAt);

		return json({
			ok: true,
			count: list.length,
			pending: list.filter((o) => o.status === "pending").length,
			orders: list,
		});
	}

	if (path === "/paid" && request.method === "POST") {
		if (!env[ADMIN_TOKEN_ENV]) return json({ ok: false, error: "后台未启用" }, 404);
		if (!adminOk(env, url)) return json({ ok: false, error: "口令不对" }, 403);
		if (!kv) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const body = await readJson(request);
		const id = String(body?.id || "").trim();
		if (!id) return json({ ok: false, error: "缺少订单号" }, 400);

		const raw = await kv.get(ORDER_PREFIX + id);
		if (!raw) return json({ ok: false, error: "没有这个订单" }, 404);

		const order = JSON.parse(raw);
		order.status = body?.status === "pending" ? "pending" : "paid";
		order.paidAt = order.status === "paid" ? Date.now() : 0;
		await kv.put(ORDER_PREFIX + id, JSON.stringify(order));

		return json({ ok: true, order });
	}

	return json({ ok: false, error: "接口不存在" }, 404);
}
