import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import worker from "../index.js";
import { handleRentApi } from "./index.js";

globalThis.crypto ||= webcrypto;

const TTL = 60 * 60 * 24 * 30;
const beijingDay = (timestamp) =>
	new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10);

// 内存 KV：记录 put 的 key/value/options，用来验证 TTL、前缀和隐私字段。
function mockKv(entries = []) {
	const data = new Map(entries);
	const puts = [];
	return {
		data,
		puts,
		async get(key) {
			return data.has(key) ? data.get(key) : null;
		},
		async put(key, value, options) {
			puts.push({ key, value, options });
			data.set(key, value);
		},
		async delete(key) {
			data.delete(key);
		},
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()]
				.filter((key) => key.startsWith(prefix))
				.sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return {
				keys: keys.slice(start, end).map((name) => ({ name })),
				list_complete: end === keys.length,
				cursor: String(end),
			};
		},
	};
}

const records = (kv) =>
	[...kv.data.entries()].filter(
		([key]) => key.startsWith("rt:") && !key.startsWith("rtd:"),
	);
const dedupes = (kv) =>
	[...kv.data.entries()].filter(([key]) => key.startsWith("rtd:"));

function trackRequest(
	body,
	rawBody,
	headers = { "cf-connecting-ip": "203.0.113.9" },
) {
	return new Request("https://example.test/rent/api/track", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: rawBody === undefined ? JSON.stringify(body) : rawBody,
	});
}

test("合法步骤写入 rt: 记录：30 天 TTL，只存 t/s/截断后的来源 path", async () => {
	const kv = mockKv();
	const response = await handleRentApi(
		trackRequest({ s: "view", p: `/rent/${"x".repeat(200)}?utm=secret#frag` }),
		{ KV: kv },
	);
	assert.equal(response.status, 204);
	assert.equal(await response.text(), "");

	const written = records(kv);
	assert.equal(written.length, 1);
	const [key, raw] = written[0];
	const record = JSON.parse(raw);
	assert.match(key, /^rt:\d{4}-\d{2}-\d{2}:[0-9a-z]+:[0-9a-f]{8}$/);
	assert.equal(key.split(":")[1], beijingDay(record.t));
	assert.equal(record.s, "view");
	assert.equal(typeof record.t, "number");
	assert.ok(Number.isFinite(record.t));
	// 来源只保留 pathname 并截断；不出现查询串、完整 referer、IP、UA。
	assert.equal(record.p.length, 64);
	assert.ok(record.p.startsWith("/rent/"));
	assert.deepEqual(Object.keys(record).sort(), ["p", "s", "t"]);
	for (const secret of [
		"utm=secret",
		"secret",
		"203.0.113.9",
		"user-agent",
		"referer",
	])
		assert.equal(raw.includes(secret), false);

	const put = kv.puts.find((entry) => entry.key === key);
	assert.equal(put.options.expirationTtl, TTL);
	// 去重键用独立命名空间，不和 stats.js 的 d: 冲突；TTL 为 KV 下限 60 秒。
	const dedupe = kv.puts.find((entry) => entry.key.startsWith("rtd:"));
	assert.ok(dedupe);
	assert.equal(dedupe.options.expirationTtl, 60);
	assert.equal(
		kv.puts.some((entry) => /^(d|v):/.test(entry.key)),
		false,
	);
});

test("来源页不是站内 pathname 时留空，长路径按长度截断", async () => {
	const kv = mockKv();
	await handleRentApi(
		trackRequest({ s: "price", p: "https://evil.example/path?x=1" }),
		{ KV: kv },
	);
	await handleRentApi(trackRequest({ s: "cta", p: `/${"y".repeat(200)}` }), {
		KV: kv,
	});
	const parsed = records(kv).map(([, raw]) => JSON.parse(raw));
	assert.equal(parsed[0].p, "");
	assert.equal(parsed[1].p.length, 64);
});

test("同 IP 同步步骤 60 秒内只记一次；不同步骤、不同 IP、去重过期后分别记录", async () => {
	const kv = mockKv();
	await handleRentApi(trackRequest({ s: "price" }), { KV: kv });
	await handleRentApi(trackRequest({ s: "price" }), { KV: kv });
	assert.equal(records(kv).length, 1);

	await handleRentApi(trackRequest({ s: "cta" }), { KV: kv });
	assert.equal(records(kv).length, 2);

	await handleRentApi(
		trackRequest({ s: "price" }, undefined, {
			"cf-connecting-ip": "203.0.113.10",
		}),
		{ KV: kv },
	);
	assert.equal(records(kv).length, 3);

	// 模拟 60 秒过去：去重键过期（真实 KV 会按 TTL 删除）。
	for (const [key] of dedupes(kv)) kv.data.delete(key);
	await handleRentApi(trackRequest({ s: "price" }), { KV: kv });
	assert.equal(records(kv).length, 4);
	assert.equal(dedupes(kv).length, 1);
});

test("非法步骤 / 非法请求体 / 错误 content-type / GET / 缺 KV / 写入失败都静默 204 且不抛异常", async () => {
	const kv = mockKv();
	for (const body of [{ s: "buy" }, { s: "view " }, { s: 1 }, { s: [1] }, {}]) {
		const response = await handleRentApi(trackRequest(body), { KV: kv });
		assert.equal(response.status, 204);
		assert.equal(await response.text(), "");
	}
	assert.equal(
		(await handleRentApi(trackRequest(null, "{bad"), { KV: kv })).status,
		204,
	);
	const plain = new Request("https://example.test/rent/api/track", {
		method: "POST",
		body: "s=view",
	});
	assert.equal((await handleRentApi(plain, { KV: kv })).status, 204);
	assert.equal(
		(await handleRentApi(trackRequest({ s: "view" }), {})).status,
		204,
	);
	assert.equal(records(kv).length, 0);

	const broken = mockKv();
	broken.put = async () => {
		throw new Error("KV unavailable");
	};
	const failed = await handleRentApi(trackRequest({ s: "view" }), {
		KV: broken,
	});
	assert.equal(failed.status, 204);
	assert.equal(await failed.text(), "");

	// 只开放 POST：GET 仍是原有的 404 契约。
	const get = await handleRentApi(
		new Request("https://example.test/rent/api/track"),
		{ KV: kv },
	);
	assert.equal(get.status, 404);
});

test("worker 路由把 /rent/api/track 交给埋点接口，且不读取管理口令", async () => {
	const kv = mockKv();
	let configTokenReads = 0;
	const get = kv.get;
	kv.get = async (key) => {
		if (key === "config:token") configTokenReads++;
		return get(key);
	};
	const response = await worker.fetch(
		trackRequest({ s: "cta", p: "/rent/" }),
		{
			STATS: kv,
			ASSETS: {
				fetch() {
					throw new Error("不应访问静态资源");
				},
			},
		},
		{ waitUntil() {} },
	);
	assert.equal(response.status, 204);
	assert.equal(records(kv).length, 1);
	assert.equal(configTokenReads, 0);
	// 埋点键按北京日期分天，后台可以按天精确 list。
	assert.equal(records(kv)[0][0].split(":")[1], beijingDay(Date.now()));
});
