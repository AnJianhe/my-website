import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 客户页（/rent/）在手机弱网下不能「一直转圈」：所有 /rent/api/ 请求都要有超时。
// 这条测试盯两件事：①页面里不再有裸 fetch 直接打接口；②rentFetch 真的会在超时后 abort。
const PAGE = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
const BEGIN = "/* RENT_FETCH_TIMEOUT_BEGIN */";
const END = "/* RENT_FETCH_TIMEOUT_END */";

function helperSource() {
	const start = PAGE.indexOf(BEGIN);
	const end = PAGE.indexOf(END);
	assert.ok(start > 0 && end > start, "rent.astro 里找不到 rentFetch 的超时实现块");
	return PAGE.slice(start + BEGIN.length, end);
}

function makeRentFetch(fetchImpl) {
	const factory = new Function("fetch", "AbortController", "setTimeout", "clearTimeout",
		helperSource() + "\nreturn { rentFetch: rentFetch, RENT_FETCH_TIMEOUT_MS: RENT_FETCH_TIMEOUT_MS };");
	return factory(fetchImpl, AbortController, setTimeout, clearTimeout);
}

test("客户页不再有裸 fetch 直接打 /rent/api/", () => {
	const bare = PAGE.match(/(^|[^t])fetch\("\/rent\/api\//g) || [];
	assert.deepEqual(bare, [], "还有接口请求绕过了超时封装：" + bare.join(", "));
	assert.match(PAGE, /rentFetch\("\/rent\/api\/account\/login/);
	assert.match(PAGE, /rentFetch\("\/rent\/api\/account\/order/);
});

test("默认超时是 15 秒，不是无限等", () => {
	const { RENT_FETCH_TIMEOUT_MS } = makeRentFetch(async () => ({ ok: true }));
	assert.equal(RENT_FETCH_TIMEOUT_MS, 15000);
});

test("超时后会 abort 并让请求失败，页面能提示重试", async () => {
	const seen = [];
	const fakeFetch = (url, init) => new Promise((_resolve, reject) => {
		seen.push({ url, init });
		init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
	});
	const { rentFetch } = makeRentFetch(fakeFetch);
	await assert.rejects(() => rentFetch("/rent/api/order/find", { method: "POST" }, 5), /aborted/);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, "/rent/api/order/find");
});

test("正常返回时保留原有请求参数（method/body/headers/keepalive）", async () => {
	const seen = [];
	const fakeFetch = async (url, init) => {
		seen.push({ url, init });
		return { ok: true, json: async () => ({ ok: true }) };
	};
	const { rentFetch } = makeRentFetch(fakeFetch);
	const body = JSON.stringify({ no: "abcdef0123456789" });
	const response = await rentFetch("/rent/api/order/otp", { method: "POST", body, headers: { "content-type": "application/json" }, keepalive: true });
	assert.equal(response.ok, true);
	assert.equal(seen[0].init.method, "POST");
	assert.equal(seen[0].init.body, body);
	assert.equal(seen[0].init.headers["content-type"], "application/json");
	assert.equal(seen[0].init.keepalive, true);
	assert.ok(seen[0].init.signal, "应该带上 abort signal");
});
