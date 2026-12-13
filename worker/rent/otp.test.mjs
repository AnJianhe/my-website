import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

const ORDER = "beef1234cafe5678";
test("缺少邮件配置时失败封闭，不读取 KV 或签发票据", async () => {
	const kv = new Proxy({}, { get(_target, prop) { throw new Error(`unexpected KV access: ${String(prop)}`); } });
	for (const path of ["/order/otp", "/order/otp-verify"]) {
		const responses = await Promise.all(Array.from({ length: 20 }, () => handleRentApi(
			new Request("https://x.test/rent/api" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ no: ORDER, code: "123456" }) }), { KV: kv },
		)));
		for (const res of responses) {
			assert.equal(res.status, 503);
			const body = await res.json();
			assert.match(body.error, /暂不可用/);
			assert.equal(body.ticket, undefined);
			assert.equal(body.uuCode, undefined);
			assert.equal(body.uuPass, undefined);
		}
	}
});

test("OTP 模块保留原功能单元覆盖（不代表 API 可用或并发安全）", async () => {
	const { issueCode, verifyCode, verifyTicket, normalizeCode, checkSendLimit, OTP_LIMITS } = await import("./otp.js");
	assert.equal(normalizeCode(" 12 34 56 "), "123456");
	assert.equal(normalizeCode("abcdef"), "");
	assert.equal(normalizeCode("12345"), "");
	const store = new Map();
	const kv = { async get(k) { return store.get(k) ?? null; }, async put(k, v) { store.set(k, v); }, async delete(k) { store.delete(k); } };
	const order = { id: ORDER, email: "buyer@example.test" };
	const now = Date.now();
	const issued = await issueCode(kv, order, { now });
	const wrongCode = issued.code === "000000" ? "000001" : "000000";
	assert.equal((await verifyCode(kv, order, wrongCode, { now })).ok, false);
	const checked = await verifyCode(kv, order, issued.code, { now });
	assert.equal(checked.ok, true);
	assert.equal(store.has("otp:" + ORDER), false);
	assert.equal(await verifyTicket(kv, order, checked.ticket, { now }), true);
	assert.equal(await verifyTicket(kv, { ...order, email: "other@example.test" }, checked.ticket, { now }), false);
	assert.equal(await verifyTicket(kv, { ...order, email: " BUYER@example.test " }, checked.ticket, { now }), true);
	const v2 = store.get("tkt-v2:" + ORDER);
	store.delete("tkt-v2:" + ORDER);
	store.set("tkt:" + ORDER, v2);
	assert.equal(await verifyTicket(kv, order, checked.ticket, { now }), false, "旧前缀票据不可接受");
	store.set("tkt-v2:" + ORDER, v2);
	assert.equal(await verifyTicket(kv, order, "00".repeat(16), { now }), false);
	assert.equal(await verifyTicket(kv, order, checked.ticket, { now: now + OTP_LIMITS.TICKET_TTL_MS + 1 }), false);
	assert.equal((await checkSendLimit(kv, order, { now })).ok, false);
});
