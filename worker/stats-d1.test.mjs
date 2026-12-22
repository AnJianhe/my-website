import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { getStatsSummary, handleStats, pruneOldVisits, trackVisit } from "./stats.js";

// 访问统计迁到 D1（RENT_DB）后的专项回归：用真实 SQLite 跑建表 / 去重 / 保留期 / 读取端点，
// 用 KV 间谍对象证明 D1 路径完全不碰 KV，同时保留未绑定 RENT_DB 时的 KV 回退测试。
const NOW = Date.now();
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const CHROME_UA =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function makeD1() {
	const sqlite = new DatabaseSync(":memory:");
	const prepared = [];
	const db = {
		prepare(sql) {
			prepared.push(sql);
			const stmt = {
				params: [],
				bind(...params) {
					stmt.params = params;
					return stmt;
				},
				async run() {
					const info = sqlite.prepare(sql).run(...stmt.params);
					return { success: true, meta: { changes: Number(info.changes) } };
				},
				async all() {
					return { success: true, results: sqlite.prepare(sql).all(...stmt.params) };
				},
			};
			return stmt;
		},
	};
	return { db, sqlite, prepared };
}

function makeKv() {
	const calls = [];
	const store = new Map();
	return {
		calls,
		store,
		async get(key) {
			calls.push(["get", key]);
			return store.get(key) ?? null;
		},
		async put(key, value, options) {
			calls.push(["put", key, options]);
			store.set(key, value);
		},
		async list(options = {}) {
			calls.push(["list", options]);
			const keys = [...store.keys()].filter((name) => name.startsWith(options.prefix || "")).map((name) => ({ name }));
			return { keys, list_complete: true };
		},
	};
}

function visitRequest({
	path = "/blog/",
	ip = "192.0.2.123",
	referer = "https://example.org/path?secret=hello",
	cf = { country: "CN", city: "Shanghai", region: "Shanghai", asn: 12345, asOrganization: "China Unicom" },
	ua = CHROME_UA,
	method = "GET",
} = {}) {
	const headers = {
		"user-agent": ua,
		"sec-fetch-mode": "navigate",
		accept: "text/html,application/xhtml+xml",
		"cf-connecting-ip": ip,
	};
	if (referer) headers.referer = referer;
	const request = new Request("https://example.test" + path, { method, headers });
	request.cf = cf;
	return request;
}

function makeCtx() {
	const pending = [];
	return {
		pending,
		waitUntil(promise) {
			pending.push(promise);
		},
	};
}

function countRows(sqlite) {
	return sqlite.prepare("SELECT COUNT(*) AS n FROM stats_visits").get().n;
}

function insertVisit(sqlite, overrides = {}) {
	const row = {
		dedupe_key: "seed:" + Math.random().toString(36).slice(2),
		t: NOW,
		p: "/seed/",
		ip: "192.0.2.50",
		ipk: "IPv4",
		br: "Chrome",
		os: "Windows 10/11",
		dev: "桌面",
		c: "CN",
		city: "",
		reg: "",
		asn: "",
		asorg: "",
		ref: "",
		ua: "",
		...overrides,
	};
	sqlite
		.prepare(
			`INSERT INTO stats_visits (dedupe_key, t, p, ip, ipk, br, os, dev, c, city, reg, asn, asorg, ref, ua)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(row.dedupe_key, row.t, row.p, row.ip, row.ipk, row.br, row.os, row.dev, row.c, row.city, row.reg, row.asn, row.asorg, row.ref, row.ua);
	return row;
}

test("D1 路径：懒建表写入完整记录，去重键为分钟桶+哈希（不含原始 IP），完全不触碰 KV", async () => {
	const { db, sqlite, prepared } = makeD1();
	const kv = makeKv();
	const env = { RENT_DB: db, STATS: kv };
	const ctx = makeCtx();

	await trackVisit(visitRequest(), env, ctx, NOW);
	await Promise.all(ctx.pending);

	assert.equal(ctx.pending.length, 1, "统计写入应挂到 ctx.waitUntil");
	assert.equal(kv.calls.length, 0, "D1 路径不得读写 KV（也不得回退写 d:/v:）");
	assert.ok(prepared.some((sql) => sql.includes("CREATE TABLE IF NOT EXISTS stats_visits")));
	assert.ok(prepared.some((sql) => sql.includes("CREATE INDEX IF NOT EXISTS idx_stats_visits_t")));

	const rows = sqlite.prepare("SELECT * FROM stats_visits").all();
	assert.equal(rows.length, 1);
	const row = rows[0];
	assert.equal(row.t, NOW);
	assert.equal(row.p, "/blog/");
	assert.equal(row.ip, "192.0.2.123");
	assert.equal(row.ipk, "IPv4");
	assert.equal(row.br, "Chrome");
	assert.equal(row.os, "Windows 10/11");
	assert.equal(row.dev, "桌面");
	assert.equal(row.c, "CN");
	assert.equal(row.city, "Shanghai");
	assert.equal(row.reg, "Shanghai");
	assert.equal(row.asn, "12345");
	assert.equal(row.asorg, "China Unicom");
	assert.equal(row.ref, "https://example.org/path?secret=hello");
	assert.ok(row.ua.includes("Chrome/131"));
	assert.match(row.dedupe_key, /^\d+:[0-9a-z]+$/);
	assert.equal(row.dedupe_key.includes("192.0.2.123"), false);
	assert.equal(row.dedupe_key.includes("/blog/"), false);

	// 同一 D1 绑定重复调用不会重复建表
	await trackVisit(visitRequest({ path: "/about/" }), env, null, NOW);
	assert.equal(prepared.filter((sql) => sql.includes("CREATE TABLE IF NOT EXISTS stats_visits")).length, 1);
	assert.equal(countRows(sqlite), 2);
});

test("D1 去重：同分钟同 IP+路径只记一次，跨分钟/换路径/换 IP 才新增；机房访问直接跳过", async () => {
	const { db, sqlite } = makeD1();
	const kv = makeKv();
	const env = { RENT_DB: db, STATS: kv };
	const aligned = Math.floor(NOW / MINUTE) * MINUTE;

	await trackVisit(visitRequest(), env, null, aligned);
	await trackVisit(visitRequest(), env, null, aligned + 20_000); // 同一分钟桶 → 去重
	assert.equal(countRows(sqlite), 1);

	await trackVisit(visitRequest(), env, null, aligned + MINUTE); // 跨分钟桶 → 新记录
	assert.equal(countRows(sqlite), 2);

	await trackVisit(visitRequest({ path: "/about/" }), env, null, aligned);
	assert.equal(countRows(sqlite), 3);

	await trackVisit(visitRequest({ ip: "192.0.2.200" }), env, null, aligned);
	assert.equal(countRows(sqlite), 4);

	// 机房/VPN 请求不再写任何存储（旧 vx:/dx: 已废弃）
	await trackVisit(visitRequest({ cf: { asn: 14061, asOrganization: "DigitalOcean" } }), env, null, aligned + 2 * MINUTE);
	assert.equal(countRows(sqlite), 4);
	assert.equal(kv.calls.length, 0);

	const keys = sqlite.prepare("SELECT dedupe_key, t FROM stats_visits ORDER BY t, dedupe_key").all();
	assert.equal(keys.some((r) => r.dedupe_key.includes("192.0.2.")), false);
	assert.deepEqual(keys.map((r) => r.t), [aligned, aligned, aligned, aligned + MINUTE]);
});

test("D1 保留期：读取过滤 30 天外记录，清理只删过期记录且有单次上限", async () => {
	const { db, sqlite } = makeD1();
	const env = { RENT_DB: db };
	const ctx = makeCtx();
	await trackVisit(visitRequest({ path: "/tracked/" }), env, ctx, NOW);
	await Promise.all(ctx.pending);

	insertVisit(sqlite, { dedupe_key: "old-a", t: NOW - 31 * DAY, p: "/old-a/" });
	insertVisit(sqlite, { dedupe_key: "old-b", t: NOW - 30 * DAY - 1000, p: "/old-b/" });
	insertVisit(sqlite, { dedupe_key: "fresh-a", t: NOW - 29 * DAY, p: "/fresh-a/", ip: "2001:db8::2", ipk: "IPv6" });

	const summary = await getStatsSummary(env);
	assert.equal(summary.total, 2);
	assert.equal(summary.todayCount, 1);
	assert.equal(summary.uniqIps, 2);
	assert.equal(summary.v6, 1);
	assert.deepEqual(summary.pages, [["/tracked/", 1], ["/fresh-a/", 1]]);
	assert.equal(JSON.stringify(summary).includes("/old-"), false);
	assert.equal(summary.limits.source, "d1");
	assert.equal(summary.limits.returnedRecords, 2);
	assert.equal(summary.limits.listComplete, true);
	assert.equal(summary.limits.ordering, "newest-first");
	assert.equal(summary.limits.maxRecords, 1000);

	const jsonEnv = { RENT_DB: db, STATS_TOKEN: "test-token" };
	const jsonRes = await handleStats(new Request("https://example.test/_stats?token=test-token&format=json"), jsonEnv);
	assert.equal(jsonRes.status, 200);
	const jsonData = await jsonRes.json();
	assert.equal(jsonData.total, 2);
	assert.deepEqual(jsonData.recent.map((r) => r.p), ["/tracked/", "/fresh-a/"]);
	assert.equal(JSON.stringify(jsonData).includes("/old-"), false);

	const htmlRes = await handleStats(new Request("https://example.test/_stats?token=test-token"), jsonEnv);
	assert.equal(htmlRes.status, 200);
	assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
	const html = await htmlRes.text();
	assert.ok(html.includes("<h1>访问统计</h1>"));
	assert.ok(html.includes("/fresh-a/"));
	assert.ok(html.includes("保留最近 30 天 · 最多读取 1000 条"));
	assert.equal(html.includes("/old-a/"), false);
	assert.equal(html.includes("/old-b/"), false);

	// 清理：没有 D1 时是 no-op；有 D1 时只删过期记录
	assert.equal(await pruneOldVisits({}, NOW), 0);
	assert.equal(await pruneOldVisits(env, NOW), 2);
	assert.equal(countRows(sqlite), 2);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM stats_visits WHERE p LIKE '/old-%'").get().n, 0);

	// 单次清理有上限：205 条过期记录分两次删完
	for (let i = 0; i < 205; i++) insertVisit(sqlite, { dedupe_key: `bulk-${i}`, t: NOW - 40 * DAY, p: `/bulk/${i}/` });
	assert.equal(await pruneOldVisits(env, NOW), 200);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM stats_visits WHERE dedupe_key LIKE 'bulk-%'").get().n, 5);
	assert.equal(await pruneOldVisits(env, NOW), 5);
	assert.equal(await pruneOldVisits(env, NOW), 0);
	assert.equal(countRows(sqlite), 2);
});

test("D1 读取上限与端点：按时间倒序取最新 1000 条，recent 300 条，HTML/JSON/鉴权保持兼容", async () => {
	const { db, sqlite } = makeD1();
	const kv = makeKv();
	const env = { RENT_DB: db, STATS: kv, STATS_TOKEN: "test-token" };

	await trackVisit(visitRequest({ path: "/tracked/" }), env, null, NOW);
	for (let i = 0; i < 1004; i++) {
		insertVisit(sqlite, {
			dedupe_key: `seed-${i}`,
			t: NOW - 2 * DAY + i * 1000,
			p: `/seed/${i}/`,
			ip: `192.0.2.${(i % 250) + 1}`,
		});
	}
	kv.calls.length = 0;

	const summary = await getStatsSummary(env);
	assert.equal(summary.total, 1000);
	assert.equal(summary.limits.source, "d1");
	assert.equal(summary.limits.ordering, "newest-first");
	assert.equal(summary.limits.maxRecords, 1000);
	assert.equal(summary.limits.returnedRecords, 1000);
	assert.equal(summary.limits.listComplete, false);
	assert.equal(summary.limits.maxKeys, 1000);
	assert.equal(summary.limits.listedKeys, 1000);
	assert.equal(summary.limits.retentionDays, 30);
	assert.equal(summary.limits.recentLimit, false);
	assert.equal("recent" in summary, false);
	assert.equal(summary.pages.length, 30);
	assert.equal(summary.pages[0][0], "/tracked/", "最新的记录排在聚合首位");
	assert.equal(kv.calls.length, 0, "D1 优先时聚合不应读取 KV");

	const jsonRes = await handleStats(new Request("https://example.test/_stats?token=test-token&format=json"), env);
	assert.equal(jsonRes.status, 200);
	const data = await jsonRes.json();
	assert.deepEqual(Object.keys(data).sort(), [
		"browsers",
		"countries",
		"devices",
		"generatedAt",
		"ok",
		"oses",
		"pages",
		"recent",
		"refs",
		"today",
		"todayCount",
		"total",
		"uniqIps",
		"v6",
	]);
	assert.equal(data.total, 1000);
	assert.equal(data.recent.length, 300);
	assert.equal(data.recent[0].p, "/tracked/");
	assert.equal(data.recent[0].t, NOW);
	// 保留期内共 1005 条，只取最新 1000 条（tracked + seed i=1003..5）；recent 再取最新 300 条。
	assert.equal(data.recent[299].p, "/seed/705/");
	for (let i = 1; i < data.recent.length; i++) assert.ok(data.recent[i - 1].t >= data.recent[i].t);
	assert.equal(kv.calls.length, 0);

	const htmlRes = await handleStats(new Request("https://example.test/_stats?token=test-token"), env);
	assert.equal(htmlRes.status, 200);
	assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
	assert.equal(htmlRes.headers.get("cache-control"), "no-store");
	const html = await htmlRes.text();
	assert.ok(html.includes("<h1>访问统计</h1>"));
	assert.ok(html.includes("最近访问（最多 300 条）"));
	assert.ok(html.includes("保留最近 30 天 · 最多读取 1000 条"));
	assert.ok(html.includes("/tracked/"));
	assert.equal(kv.calls.length, 0);

	assert.equal((await handleStats(new Request("https://example.test/_stats?format=json"), env)).status, 404);
	assert.equal((await handleStats(new Request("https://example.test/_stats?format=json&token=wrong"), env)).status, 404);
});

test("D1 失败不阻塞、不回写 KV；diag 暴露 d1Bound；只有 D1 时读取也正常", async () => {
	const kv = makeKv();
	const ctx = makeCtx();
	const env = { RENT_DB: { prepare() { throw new Error("D1 down"); } }, STATS: kv };
	await assert.doesNotReject(() => trackVisit(visitRequest(), env, ctx, NOW));
	await assert.doesNotReject(() => Promise.all(ctx.pending));
	assert.equal(kv.calls.length, 0, "D1 失败时不得回写 KV");

	const failingRun = {
		prepare() {
			return {
				bind() {
					return this;
				},
				async run() {
					throw new Error("D1 write failed");
				},
				async all() {
					throw new Error("D1 read failed");
				},
			};
		},
	};
	await assert.doesNotReject(() => trackVisit(visitRequest(), { RENT_DB: failingRun, STATS: kv }, null, NOW));
	assert.equal(kv.calls.length, 0);

	const { db, sqlite } = makeD1();
	const d1Only = { RENT_DB: db };
	await trackVisit(visitRequest({ path: "/only-d1/" }), d1Only, null, NOW);
	assert.equal(countRows(sqlite), 1);
	const summary = await getStatsSummary(d1Only);
	assert.equal(summary.total, 1);
	assert.equal(summary.limits.source, "d1");

	const diag = await handleStats(new Request("https://example.test/_stats?diag=1"), { RENT_DB: db, STATS_TOKEN: "test-token" });
	assert.equal(diag.status, 200);
	assert.deepEqual(await diag.json(), {
		ok: true,
		kvBound: false,
		d1Bound: true,
		tokenConfigured: true,
		kvTokenConfigured: false,
		worker: "my-website",
	});

	// 没有 STATS_TOKEN 时不会去读不存在的 KV，直接 404
	assert.equal((await handleStats(new Request("https://example.test/_stats?format=json&token=x"), d1Only)).status, 404);
	// 只有 D1 且配置了 token 时接口可用
	const res = await handleStats(new Request("https://example.test/_stats?format=json&token=test-token"), {
		RENT_DB: db,
		STATS_TOKEN: "test-token",
	});
	assert.equal(res.status, 200);
	assert.equal((await res.json()).total, 1);

	// 空 D1（尚未写过记录）读取时应懒建表并返回空统计
	const empty = makeD1();
	const emptySummary = await getStatsSummary({ RENT_DB: empty.db });
	assert.equal(emptySummary.total, 0);
	assert.equal(emptySummary.limits.source, "d1");
	assert.equal(emptySummary.limits.returnedRecords, 0);
	assert.equal(emptySummary.limits.listComplete, true);
	assert.equal(countRows(empty.sqlite), 0);
});

test("未绑定 RENT_DB 时保留 KV 回退（分钟桶单键）；机房访问不再写 vx:/dx:，也不写任何 KV", async () => {
	const kv = makeKv();
	const env = { STATS: kv };
	const ctx = makeCtx();
	await trackVisit(visitRequest(), env, ctx, NOW);
	await Promise.all(ctx.pending);

	const puts = kv.calls.filter(([op]) => op === "put");
	assert.equal(puts.length, 1, "同分钟同 IP+页面只写 1 次 KV");
	const [, putKey, putOptions] = puts[0];
	assert.match(putKey, /^v:[0-9a-z]+:[0-9a-z]+$/);
	assert.equal(putOptions.expirationTtl, 30 * 24 * 3600);
	assert.equal(kv.calls.some(([op, key]) => (op === "put" || op === "get") && /^(d|vx|dx):/.test(key)), false, "不再写 d:/vx:/dx: 键");

	// 同分钟重复访问直接命中同一条 v: key（先读后跳过），不再新增写入
	const before = kv.calls.length;
	await trackVisit(visitRequest(), env, null, NOW + 1000);
	assert.deepEqual(kv.calls.slice(before).map(([op]) => op), ["get"]);

	// KV 读取回退仍然可用，limits 保持旧形状
	kv.calls.length = 0;
	const summary = await getStatsSummary({ STATS: kv });
	assert.equal(summary.total, 1);
	assert.deepEqual(summary.limits, {
		retentionDays: 30,
		maxKeys: 1000,
		listedKeys: 1,
		listComplete: true,
		ordering: "kv-key",
		recentLimit: false,
	});
	assert.ok(kv.calls.some(([op, options]) => op === "list" && options.prefix === "v:" && options.limit === 1000));

	const res = await handleStats(new Request("https://example.test/_stats?format=json&token=test-token"), {
		STATS: kv,
		STATS_TOKEN: "test-token",
	});
	assert.equal(res.status, 200);
	assert.equal((await res.json()).total, 1);

	// 机房请求在 KV 回退路径也不再产生 dx:/vx: 写入（这是本次移除的写量）
	const dcKv = makeKv();
	const dcCtx = makeCtx();
	await trackVisit(visitRequest({ cf: { asn: 14061, asOrganization: "DigitalOcean" } }), { STATS: dcKv }, dcCtx, NOW);
	await Promise.all(dcCtx.pending);
	assert.equal(dcKv.calls.length, 0);
	assert.equal(dcCtx.pending.length, 0);
});

test("D1 聚合沿用受限分类：不回显 IP、无效来源或任意 UA 分类", async () => {
	const { db, sqlite } = makeD1();
	const env = { RENT_DB: db };
	await trackVisit(visitRequest({ referer: "" }), env, null, NOW);
	insertVisit(sqlite, {
		dedupe_key: "san-1",
		t: NOW - 1000,
		p: "/198.51.100.77/",
		ip: "198.51.100.77",
		br: "198.51.100.77",
		os: "evil",
		dev: "evil",
		c: "198.51.100.77",
		ref: "https://198.51.100.77/",
	});
	insertVisit(sqlite, { dedupe_key: "san-2", t: NOW - 2000, ip: "2001:db8::9", ipk: "IPv6", ref: "https://mycathe.com/" });

	const summary = await getStatsSummary(env);
	assert.equal(summary.total, 3);
	assert.equal(JSON.stringify(summary).includes("198.51.100.77"), false);
	assert.equal(JSON.stringify(summary).includes("192.0.2.123"), false);
	assert.deepEqual(summary.refs, []);
	assert.deepEqual(summary.pages, [["/blog/", 1], ["/seed/", 1]]);
	assert.deepEqual(summary.browsers, [["Chrome", 2]]);
	assert.deepEqual(summary.oses, [["Windows 10/11", 2]]);
	assert.deepEqual(summary.devices, [["桌面", 2]]);
	assert.deepEqual(summary.countries, [["CN", 2]]);
	assert.equal("recent" in summary, false);
});
