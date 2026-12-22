import test from "node:test";
import assert from "node:assert/strict";
import { trackVisit } from "./stats.js";

function makeKv() {
	const data = new Map();
	const puts = [];
	return {
		data,
		puts,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value, options) {
			puts.push({ key, value, options });
			data.set(key, value);
		},
	};
}

function makeCtx() {
	const pending = [];
	return {
		pending,
		ctx: { waitUntil(promise) { pending.push(promise); } },
		async drain() { await Promise.all(pending.splice(0)); },
	};
}

const CHROME_UA =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function makeRequest(path, { ip = "198.51.100.10", cf, ua = CHROME_UA } = {}) {
	const req = new Request("https://example.test" + path, {
		headers: { "user-agent": ua, "sec-fetch-mode": "navigate", accept: "text/html", "cf-connecting-ip": ip },
	});
	req.cf = cf;
	return req;
}

test("被过滤的机房访问按 ASN+路径每天只写 1 条（原来每个 IP/分钟都写 2 条）", async () => {
	const realNow = Date.now;
	let now = Date.parse("2026-12-22T16:00:00Z");
	Date.now = () => now;
	try {
		const kv = makeKv();
		const { ctx, drain } = makeCtx();
		const env = { STATS: kv };
		const cloudflare = { asn: 13335, asOrganization: "Cloudflare", country: "US" };
		for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) {
			await trackVisit(makeRequest("/blog/", { ip, cf: cloudflare }), env, ctx);
			await drain();
		}
		assert.equal(kv.puts.length, 1, "同 ASN+路径当天无论多少 IP 都只写一条");
		await trackVisit(makeRequest("/rent/", { ip: "203.0.113.4", cf: cloudflare }), env, ctx);
		await drain();
		assert.equal(kv.puts.length, 2, "不同路径各留一条");
		await trackVisit(makeRequest("/blog/", { ip: "203.0.113.5", cf: { asn: 15169, asOrganization: "Google LLC", country: "US" } }), env, ctx);
		await drain();
		assert.equal(kv.puts.length, 3, "不同 ASN 各留一条");
		assert.ok(kv.puts.every((item) => item.key.startsWith("vx:") && item.options.expirationTtl === 86400));
		assert.equal(kv.puts.some((item) => item.key.startsWith("dx:")), false, "不再写额外的 60 秒去重键");
		for (const item of kv.puts) {
			const rec = JSON.parse(item.value);
			assert.equal(rec.why, "datacenter");
			assert.equal(JSON.stringify(rec).includes("203.0.113."), false, "过滤记录不存 IP");
		}

		now += 24 * 3600 * 1000;
		await trackVisit(makeRequest("/blog/", { ip: "203.0.113.6", cf: cloudflare }), env, ctx);
		await drain();
		assert.equal(kv.puts.length, 4, "换一天后同一 ASN+路径可以再留一条");
	} finally {
		Date.now = realNow;
	}
});

test("正常访问按 IP+页面每分钟只写 1 次 KV（原来 2 次），访问记录字段不变", async () => {
	const realNow = Date.now;
	let now = Date.parse("2026-12-22T16:00:00Z");
	Date.now = () => now;
	try {
		const kv = makeKv();
		const { ctx, drain } = makeCtx();
		const env = { STATS: kv };
		const cn = { asn: 4134, asOrganization: "Chinanet", country: "CN" };
		const visit = async (path, ip) => {
			await trackVisit(makeRequest(path, { ip, cf: cn }), env, ctx);
			await drain();
		};
		await visit("/blog/", "198.51.100.20");
		await visit("/blog/", "198.51.100.20"); // 同一分钟重复访问
		await visit("/rent/", "198.51.100.20");
		await visit("/blog/", "198.51.100.21");
		assert.equal(kv.puts.length, 3, "重复访问不重复写；不同页面/不同 IP 各写 1 条");
		assert.ok(kv.puts.every((item) => item.key.startsWith("v:") && item.options.expirationTtl === 30 * 24 * 3600));
		assert.equal(kv.puts.some((item) => item.key.startsWith("d:")), false, "不再写独立的 d: 去重键");
		const rec = JSON.parse(kv.puts[0].value);
		assert.equal(rec.p, "/blog/");
		assert.equal(rec.ip, "198.51.100.20");
		assert.equal(rec.br, "Chrome");
		assert.equal(rec.dev, "桌面");
		assert.equal(rec.c, "CN");
		// 管理端按 v: 前缀读取记录，字段仍完整
		const stored = [...kv.data.entries()].filter(([key]) => key.startsWith("v:")).map(([, value]) => JSON.parse(value));
		assert.equal(stored.length, 3);
		assert.equal(stored.filter((r) => r.p === "/blog/").length, 2);

		// 下一分钟同一 IP 同一页面可以再记一条（按分钟分桶）
		now += 60 * 1000;
		await visit("/blog/", "198.51.100.20");
		assert.equal(kv.puts.length, 4);
		assert.ok(kv.puts[3].key > kv.puts[0].key, "v: key 仍以分钟时间开头，保持按时间排序（管理端只 list 前 1000 个）");
	} finally {
		Date.now = realNow;
	}
});
