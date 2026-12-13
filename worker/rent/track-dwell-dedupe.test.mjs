import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

// P2-F：track 的 dwell（页面停留时长）分支没有去重/限流。
// 其它漏斗步骤都有「同 IP 60 秒只记一次」，dwell 当时漏了：这个分支每次都要读改写
// dwl:<日期> 的当天聚合，同一个 IP 反复发就能把「页面停留时长」灌成假数据、白耗 KV 写次数。
// 修复后：dwell 也走 trackDedupeKey(ip, "dwell")，TTL 与其它步骤一致（60 秒，KV 下限）。

const TTL = 60 * 60 * 24 * 30;

function mockKv(entries = []) {
	const data = new Map(entries);
	const puts = [];
	return {
		data,
		puts,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value, options) { puts.push({ key, value, options }); data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

const dwellRequest = (ms, ip = "203.0.113.9") => new Request("https://x.test/rent/api/track", {
	method: "POST",
	headers: { "content-type": "application/json", "cf-connecting-ip": ip },
	body: JSON.stringify({ s: "dwell", ms }),
});

const dwellAggregates = (kv) =>
	[...kv.data.entries()]
		.filter(([key]) => key.startsWith("dwl:"))
		.map(([, value]) => JSON.parse(value));

test("同一 IP 60 秒内重复上报停留时长只记一次，去重键 TTL 60 秒", async () => {
	const kv = mockKv();
	for (let i = 0; i < 5; i++) {
		const res = await handleRentApi(dwellRequest(12000), { KV: kv });
		assert.equal(res.status, 204, "埋点接口永远 204");
	}
	const aggregates = dwellAggregates(kv);
	assert.equal(aggregates.length, 1, "当天只该有一份聚合记录");
	assert.equal(aggregates[0].count, 1, "灌水请求不能被计入停留次数");
	assert.equal(aggregates[0].totalMs, 12000);

	const dedupe = kv.puts.find((entry) => entry.key.startsWith("rtd:"));
	assert.ok(dedupe, "dwell 必须写去重键");
	assert.equal(dedupe.options.expirationTtl, 60, "去重键 TTL 与其它步骤一致");

	const aggregatePut = kv.puts.find((entry) => entry.key.startsWith("dwl:"));
	assert.ok(aggregatePut);
	assert.equal(aggregatePut.options.expirationTtl, TTL, "日聚合仍保留 30 天");
});

test("不同 IP 分别记录；dwell 不写漏斗 rt: 记录", async () => {
	const kv = mockKv();
	await handleRentApi(dwellRequest(20000, "203.0.113.9"), { KV: kv });
	await handleRentApi(dwellRequest(40000, "203.0.113.10"), { KV: kv });
	const aggregates = dwellAggregates(kv);
	assert.equal(aggregates.length, 1);
	assert.equal(aggregates[0].count, 2, "不同 IP 应该各记一次");
	assert.equal(aggregates[0].totalMs, 60000);
	assert.equal(aggregates[0].maxMs, 40000);
	assert.equal([...kv.data.keys()].some((key) => key.startsWith("rt:")), false, "dwell 不该进转化漏斗");
});

test("非法停留时长既不写日聚合，也不占去重键", async () => {
	const kv = mockKv();
	for (const ms of [0, 100, 300, 3600001, "abc", null]) {
		assert.equal((await handleRentApi(dwellRequest(ms), { KV: kv })).status, 204);
	}
	assert.equal(dwellAggregates(kv).length, 0);
	assert.equal(kv.puts.length, 0, "参数不合法就直接返回，不产生任何写入");
});
