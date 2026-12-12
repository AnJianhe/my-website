import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

test("付款截图和备份凭据签发关闭：邮箱、旧票据均不可绕过且不访问 KV", async () => {
	const kv = new Proxy({}, { get(_target, prop) { throw new Error(`unexpected KV access: ${String(prop)}`); } });
	for (const [path, body] of [
		["/receipt", { orderNo: "feedface12345678", email: "buyer@example.test", ticket: "ab".repeat(16), dataUrl: "data:image/png;base64,YQ==" }],
		["/receipt", {}],
		["/backup/create", { orderId: "feedface12345678" }],
	]) {
		const res = await handleRentApi(new Request("https://x.test/rent/api" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { KV: kv });
		assert.equal(res.status, 503);
		const result = await res.json();
		assert.match(result.error, /联系客服/);
		assert.equal(result.password, undefined);
		assert.equal(result.downloadToken, undefined);
	}
});
