import test from "node:test";
import assert from "node:assert/strict";
import worker from "../index.js";
import { handleRentApi } from "./index.js";

const id = "0123456789abcdef";
const ticket = "cd".repeat(16);

async function sha(text) {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
		.map((v) => v.toString(16).padStart(2, "0")).join("");
}

function setup() {
	const order = { id, status: "paid", paidAt: 12345, email: "customer@example.com" };
	const data = new Map([["ord:" + id, JSON.stringify(order)]]);
	const writes = [];
	const kv = {
		async get(key) { return data.get(key) ?? null; },
		async put(key, value) { writes.push(key); data.set(key, value); },
		async delete(key) { writes.push(key); data.delete(key); },
		async list() { return { keys: [], list_complete: true }; },
	};
	return { kv, data, writes, order };
}

async function withTicket(kv, order) {
	await kv.put("tkt-v2:" + id, JSON.stringify({ hash: await sha(ticket), emailHash: await sha(order.email), exp: Date.now() + 600000 }));
}

test("自助请求：没有有效票据时不写入任何 KV", async () => {
	const { kv, data, writes } = setup();
	const payloads = [
		{ orderNo: id, kind: "invoice", detail: "抬头改成某某公司", ticket: "ef".repeat(16) },
		{ orderNo: id, kind: "invoice", detail: "抬头改成某某公司" },
		{ orderNo: id, kind: "fault", detail: "连不上" },
		{ orderNo: "ffffffffffffffff", kind: "fault", detail: "连不上", ticket },
		{ orderNo: id, kind: "other", detail: "乱填", ticket },
		{ orderNo: id, kind: "fault", detail: "", ticket },
	];
	const before = [...data];
	for (const payload of payloads) {
		for (const via of ["route", "handler"]) {
			const req = new Request("https://example.test/rent/api/order/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
			const res = via === "route" ? await worker.fetch(req, { STATS: kv, RENT_ADMIN_TOKEN: "test" }, { waitUntil() {} }) : await handleRentApi(req, { KV: kv });
			assert.ok(res.status === 400 || res.status === 401, "应当拒绝，实际 " + res.status);
			assert.equal((await res.json()).ok, false);
		}
	}
	assert.deepEqual(writes, [], "拒绝时不应写 KV");
	assert.deepEqual([...data], before);
});

test("自助请求：票据有效时只追加请求记录，不改订单本体", async () => {
	const { kv, data, order } = setup();
	await withTicket(kv, order);
	const before = data.get("ord:" + id);
	const res = await handleRentApi(new Request("https://example.test/rent/api/order/request", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ orderNo: id, kind: "invoice", detail: "抬头改成某某公司", ticket }),
	}), { KV: kv });
	assert.equal(res.status, 200);
	assert.equal((await res.json()).ok, true);
	assert.equal(data.get("ord:" + id), before, "订单本体不应被改写");
	const reqKeys = [...data.keys()].filter((k) => k.startsWith("req:" + id + ":"));
	assert.equal(reqKeys.length, 1);
	const record = JSON.parse(data.get(reqKeys[0]));
	assert.equal(record.kind, "invoice");
	assert.equal(record.detail, "抬头改成某某公司");
});