import test from "node:test";
import assert from "node:assert/strict";
import { getStatsSummary, handleStats } from "./stats.js";

function kv(records, complete = true) {
	const values = new Map(records.map((r, i) => [`v:${i}`, typeof r === "string" ? r : JSON.stringify(r)]));
	return {
		async list(options) { assert.deepEqual(options, { prefix: "v:", limit: 1000 }); return { keys: [...values.keys()].map((name) => ({ name })), list_complete: complete }; },
		async get(key) { return values.get(key) ?? null; },
	};
}

const visit = { t: Date.now(), p: "/blog/", ip: "192.0.2.123", ipk: "IPv4", br: "Chrome", os: "Linux", dev: "桌面", c: "CN", ref: "https://example.org/path?secret=hello", ua: "private-agent" };

test("管理员聚合不需要 token 且只输出受限聚合", async () => {
	const summary = await getStatsSummary({ STATS: kv([visit, { ...visit, ip: "2001:db8::1", ipk: "IPv6", ref: "not a url" }, "{bad", { t: "bad" }], false) });
	assert.equal(summary.total, 2);
	assert.equal(summary.todayCount, 2);
	assert.equal(summary.uniqIps, 2);
	assert.equal(summary.v6, 1);
	assert.deepEqual(summary.pages, [["/blog/", 2]]);
	assert.deepEqual(summary.refs, [["example.org", 1]]);
	assert.deepEqual(summary.limits, { retentionDays: 30, maxKeys: 1000, listedKeys: 4, listComplete: false, ordering: "kv-key", recentLimit: false });
	for (const secret of ["192.0.2.123", "2001:db8::1", "private-agent", "secret=hello", "recent"]) {
		if (secret !== "recent") assert.equal(JSON.stringify(summary).includes(secret), false);
	}
	assert.equal("recent" in summary, false);
});

test("可控维度不应回显 IP、无效来源或任意 UA 分类", async () => {
	const summary = await getStatsSummary({ STATS: kv([{ ...visit, p: "/192.0.2.123/", br: "192.0.2.123", c: "192.0.2.123", ref: "https://192.0.2.123/" }, { ...visit, ref: "https://mycathe.com/" }]) });
	assert.equal(JSON.stringify(summary).includes("192.0.2.123"), false);
	assert.deepEqual(summary.refs, []);
});

test("未绑定 KV 时失败；旧接口仍要求 token", async () => {
	await assert.rejects(getStatsSummary({}), /not bound/);
	const env = { STATS: kv([visit]), STATS_TOKEN: "test-token" };
	assert.equal((await handleStats(new Request("https://example.test/_stats?format=json"), env)).status, 404);
	const response = await handleStats(new Request("https://example.test/_stats?format=json&token=test-token"), env);
	assert.equal(response.status, 200);
	assert.equal((await response.json()).total, 1);
});
