import test from "node:test";
import assert from "node:assert/strict";
import worker from "./index.js";

test("handleUncaught 记录真实异常（不泄露给访客），错误上报本身写 KV 失败也留下具体原因", async () => {
	const calls = [];
	const originalError = console.error;
	console.error = (...args) => calls.push(args);
	try {
		const env = {
			STATS: {
				async get(key) {
					if (key.startsWith("err:")) return null;
					throw new Error("KV GET failed");
				},
				async put() {
					throw new Error("KV PUT failed: 429 free usage limit");
				},
				async list() {
					throw new Error("KV LIST failed: free usage limit");
				},
			},
			ASSETS: { async fetch() { return new Response("not found", { status: 404 }); } },
		};
		const response = await worker.fetch(new Request("https://example.test/api/posts", { method: "GET" }), env, {});
		assert.equal(response.status, 500);
		const text = await response.text();
		assert.equal(text, JSON.stringify({ ok: false, error: "服务暂时出错了，稍后再试" }));
		assert.equal(text.includes("KV LIST failed"), false, "响应不能泄露内部错误");

		const uncaught = calls.find((args) => args[0] === "uncaught request");
		assert.ok(uncaught, "应记录 uncaught request");
		const info = uncaught[1];
		assert.equal(info.method, "GET");
		assert.equal(info.path, "/api/posts");
		assert.equal(info.error.name, "Error");
		assert.match(info.error.message, /KV LIST failed/);
		assert.match(info.error.stack, /Error: KV LIST failed/);

		const reportFailed = calls.find((args) => args[0] === "error-report failed");
		assert.ok(reportFailed, "错误上报本身写 KV 失败也要留痕");
		assert.match(reportFailed[1].message, /KV PUT failed/);
	} finally {
		console.error = originalError;
	}
});
