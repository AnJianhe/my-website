import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import worker from "../index.js";
import { handleRentAdmin } from "./admin.js";

globalThis.crypto ||= webcrypto;

const DAY = 86400000;
const beijingDay = (timestamp) =>
	new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10);

// 内存 KV：带分页 list 与 put 记录，用来验证只读聚合和分页上限。
function mockKv(entries = [], pageSize = 1000) {
	const data = new Map(entries);
	data.set(
		"s:test",
		JSON.stringify({ user: "admin", exp: Date.now() + 60000 }),
	);
	data.set("u:admin", JSON.stringify({ name: "admin", role: "admin" }));
	data.set("u:rent", JSON.stringify({ name: "rent", role: "rent_admin" }));
	data.set("u:user", JSON.stringify({ name: "user", role: "user" }));
	data.set("s:rent", JSON.stringify({ user: "rent", exp: Date.now() + 60000 }));
	data.set("s:user", JSON.stringify({ user: "user", exp: Date.now() + 60000 }));
	const puts = [];
	return {
		data,
		puts,
		async get(key) {
			return data.has(key) ? data.get(key) : null;
		},
		async put(key, value) {
			puts.push(key);
			data.set(key, value);
		},
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()]
				.filter((key) => key.startsWith(prefix))
				.sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + Math.min(limit, pageSize), keys.length);
			return {
				keys: keys.slice(start, end).map((name) => ({ name })),
				list_complete: end === keys.length,
				cursor: String(end),
			};
		},
	};
}

function request(kv, path = "funnel", cookie = "sid=test") {
	return handleRentAdmin(
		new Request(`https://example.com/api/admin/rent/${path}`, {
			headers: cookie ? { cookie } : {},
		}),
		{ STATS: kv },
	);
}

let keySeq = 0;
// 埋点记录：键格式为 rt:<北京日期>:<时间戳 base36>:<随机>。
function event(step, timestamp) {
	const key = `rt:${beijingDay(timestamp)}:${timestamp.toString(36)}:${(keySeq++).toString(16).padStart(8, "0")}`;
	return [key, JSON.stringify({ t: timestamp, s: step, p: "/rent/" })];
}

async function funnelOf(kv) {
	const response = await request(kv);
	const result = await response.json();
	assert.equal(response.status, 200);
	assert.equal(result.ok, true);
	return result;
}

test("今日和近 7 天按步骤计数，并给出相对上一步的转化率", async () => {
	const now = Date.now();
	const entries = [];
	// 今天：view 3 / price 2 / cta 1 / form 0 / submit 0。
	for (let i = 0; i < 3; i++) entries.push(event("view", now));
	for (let i = 0; i < 2; i++) entries.push(event("price", now));
	entries.push(event("cta", now));
	// 2 天前：补 1 view / 1 price / 1 cta / 1 form / 1 submit。
	entries.push(
		event("view", now - 2 * DAY),
		event("price", now - 2 * DAY),
		event("cta", now - 2 * DAY),
	);
	entries.push(event("form", now - 2 * DAY), event("submit", now - 2 * DAY));
	// 窗口外（10 天前）不应计入。
	entries.push(event("view", now - 10 * DAY));
	// 非法记录应跳过：坏 JSON、未知步骤、缺时间。
	entries.push([`rt:${beijingDay(now)}:bad:00000000`, "{bad"]);
	entries.push([
		`rt:${beijingDay(now)}:bad2:00000001`,
		JSON.stringify({ t: now, s: "purchase", p: "/rent/" }),
	]);
	entries.push([
		`rt:${beijingDay(now)}:bad3:00000002`,
		JSON.stringify({ s: "view", p: "/rent/" }),
	]);
	// 去重键前缀是 rtd:，不能被当成事件；统计脚本自身的 d:/v: 记录也不能混入。
	entries.push(["rtd:abc", "1"]);
	entries.push(["d:abc", "1"]);
	entries.push(["v:abc", JSON.stringify({ t: now, p: "/blog/" })]);
	const kv = mockKv(entries);
	const result = await funnelOf(kv);

	assert.equal(result.timezone, "Asia/Shanghai");
	assert.equal(result.today.date, beijingDay(now));
	assert.deepEqual(result.steps, ["view", "price", "cta", "form", "submit"]);
	assert.deepEqual(result.today.counts, {
		view: 3,
		price: 2,
		cta: 1,
		form: 0,
		submit: 0,
	});
	assert.deepEqual(result.last7.counts, {
		view: 4,
		price: 3,
		cta: 2,
		form: 1,
		submit: 1,
	});
	assert.equal(result.last7.from, beijingDay(now - 6 * DAY));
	assert.equal(result.last7.to, beijingDay(now));
	assert.equal(result.today.sample, 6);

	assert.deepEqual(result.rates.today, [
		{ from: "view", to: "price", pct: 66.7 },
		{ from: "price", to: "cta", pct: 50 },
		{ from: "cta", to: "form", pct: 0 },
		{ from: "form", to: "submit", pct: null },
	]);
	assert.deepEqual(result.rates.last7, [
		{ from: "view", to: "price", pct: 75 },
		{ from: "price", to: "cta", pct: 66.7 },
		{ from: "cta", to: "form", pct: 50 },
		{ from: "form", to: "submit", pct: 100 },
	]);
	assert.equal(result.limits.approximate, true);
	assert.equal(result.limits.truncated, false);
	assert.match(result.notice, /KV 最终一致/);
	assert.match(result.notice, /近似值，不是精确报表/);
	// 只读聚合：不返回事件明细、IP、UA 或原始来源，也不写 KV。
	assert.equal(JSON.stringify(result).includes("203.0.113"), false);
	assert.equal("events" in result, false);
	assert.equal(kv.puts.length, 0);
});

test("鉴权：未登录 401，普通用户 403，admin 放行；rent_admin 看不了访问统计（403）", async () => {
	const entries = [event("view", Date.now())];
	const admin = mockKv(entries);
	const rentAdmin = mockKv(entries);
	const user = mockKv(entries);
	assert.equal((await request(user, "funnel", "")).status, 401);
	const forbidden = await request(user, "funnel", "sid=user");
	assert.equal(forbidden.status, 403);
	assert.equal((await forbidden.json()).ok, false);
	assert.equal((await request(admin)).status, 200);
	assert.equal((await request(rentAdmin, "funnel", "sid=rent")).status, 403);
});

test("单日超过读取上限时截断并标记 truncated，未超限时完整跨页统计", async () => {
	const now = Date.now();
	const many = [];
	for (let i = 0; i < 2001; i++) many.push(event("view", now));
	const truncated = await funnelOf(mockKv(many, 1000));
	// 整个聚合请求最多读取 limits.maxKeys 条，超出的只标记截断，不假装是完整数据。
	assert.equal(truncated.today.counts.view, truncated.limits.maxKeys);
	assert.equal(truncated.limits.maxKeys, 600);
	assert.equal(truncated.limits.truncated, true);

	const paginated = [];
	for (let i = 0; i < 500; i++) paginated.push(event("view", now));
	const full = await funnelOf(mockKv(paginated, 300));
	assert.equal(full.today.counts.view, 500);
	assert.equal(full.today.sample, 500);
	assert.equal(full.limits.truncated, false);
});

test("未绑定 KV 时返回 503；funnel 只接受 GET", async () => {
	const response = await handleRentAdmin(
		new Request("https://example.com/api/admin/rent/funnel", {
			headers: { cookie: "sid=test" },
		}),
		{},
	);
	assert.equal(response.status, 503);

	const kv = mockKv([event("view", Date.now())]);
	// POST 未定义路由：沿用 admin.js 的通用兜底（缺少订单号 → 400），不会静默写入。
	const post = await handleRentAdmin(
		new Request("https://example.com/api/admin/rent/funnel", {
			method: "POST",
			headers: {
				cookie: "sid=test",
				origin: "https://example.com",
				"content-type": "application/json",
			},
			body: JSON.stringify({}),
		}),
		{ STATS: kv },
	);
	assert.equal(post.status, 400);
	assert.equal(kv.puts.length, 0);
});

test("端到端：经 worker 路由上报 5 个步骤后，后台 funnel 取到同样的计数与 100% 转化率", async () => {
	const kv = mockKv();
	const env = {
		STATS: kv,
		ASSETS: {
			fetch() {
				return new Response("");
			},
		},
	};
	for (const step of ["view", "price", "cta", "form", "submit"]) {
		const response = await worker.fetch(
			new Request("https://example.com/rent/api/track", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"cf-connecting-ip": "203.0.113.77",
				},
				body: JSON.stringify({ s: step, p: "/rent/" }),
			}),
			env,
			{ waitUntil() {} },
		);
		assert.equal(response.status, 204);
	}
	const response = await worker.fetch(
		new Request("https://example.com/api/admin/rent/funnel", {
			headers: { cookie: "sid=test" },
		}),
		env,
		{ waitUntil() {} },
	);
	assert.equal(response.status, 200);
	const result = await response.json();
	assert.deepEqual(result.today.counts, {
		view: 1,
		price: 1,
		cta: 1,
		form: 1,
		submit: 1,
	});
	assert.deepEqual(result.rates.today, [
		{ from: "view", to: "price", pct: 100 },
		{ from: "price", to: "cta", pct: 100 },
		{ from: "cta", to: "form", pct: 100 },
		{ from: "form", to: "submit", pct: 100 },
	]);
});
