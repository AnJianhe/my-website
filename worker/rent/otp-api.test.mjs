import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";

const no = "beef1234cafe5678";
const request = (path, body) => new Request("https://x.test/rent/api" + path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.1" }, body: JSON.stringify(body) });

test("邮箱发码、校验及串行重放不泄露连接凭据", async () => {
	const store = new Map([["ord:" + no, JSON.stringify({ id: no, email: "buyer@example.test", amount: 899, uuCode: "PRIVATE", uuPass: "SECRET" })]]);
	const kv = { async get(k) { return store.get(k) ?? null; }, async put(k,v) { store.set(k,v); }, async delete(k) { store.delete(k); }, async list() { return { keys: [], list_complete: true }; } };
	const env = { KV: kv, RESEND_API_KEY: "test" };
	const previous = globalThis.fetch;
	let sent;
	globalThis.fetch = async (_url, init) => { sent = JSON.parse(init.body); return new Response("{}", { status: 200 }); };
	try {
		const start = await handleRentApi(request("/order/otp", { no, email: "buyer@example.test" }), env);
		assert.equal(start.status, 200);
		const code = /订单查询验证码：(\d{6})/.exec(sent.subject)[1];
		assert.ok(!store.get("otp:" + no).includes(code));
		const response = await handleRentApi(request("/order/otp-verify", { no, code }), env);
		const body = await response.json();
		assert.equal(response.status, 200);
		assert.equal(body.deposit, 179);
		assert.ok(body.ticket);
		assert.equal(body.uuCode, undefined);
		assert.equal(body.uuPass, undefined);
		const receipt = await handleRentApi(request('/receipt', { orderNo:no, stage:'deposit', ticket:body.ticket, dataUrl:'data:image/png;base64,aGVsbG8=' }), env);
		assert.equal(receipt.status, 200);
		assert.equal(JSON.parse(store.get('ord:' + no)).status, undefined);
		assert.equal((await handleRentApi(request('/receipt', { orderNo:no, stage:'deposit', ticket:body.ticket, dataUrl:'data:image/png;base64,aGVsbG8=' }), env)).status, 409);
		store.set('s:test', JSON.stringify({user:'test', exp:Date.now()+60000}));
		store.set('u:test', JSON.stringify({name:'test', role:'rent_admin'}));
		const review = await handleRentAdmin(new Request('https://x.test/api/admin/rent/deposit-confirm', {method:'POST', headers:{cookie:'sid=test', origin:'https://x.test', 'content-type':'application/json'}, body:JSON.stringify({id:no, receivedAmount:179, reference:'核对账单', estimatedDelivery:'预计人工核实后通知'})}), {STATS:kv});
		assert.equal(review.status, 200, await review.text());
		const rec = JSON.parse(store.get('deposit:' + no));
		assert.equal(rec.status, 'confirmed');
		assert.equal(JSON.parse(store.get('ord:' + no)).status, undefined);
		assert.equal(JSON.parse(store.get('ord:' + no)).deliveredAt, undefined);
		const again = await handleRentApi(request("/order/otp-verify", { no, code }), env);
		assert.equal(again.status, 400);
	} finally { globalThis.fetch = previous; }
});

test("已到账且已实际交付才返回连接凭据，未交付仍不返回", async () => {
	const deliveredNo = "beef1234cafe9999";
	const pendingNo = "beef1234cafe8888";
	const now = Date.now();
	const store = new Map([
		["ord:" + deliveredNo, JSON.stringify({ id: deliveredNo, email: "buyer@example.test", amount: 899, status: "paid", deliveredAt: now - 60000, uuCode: "ASSIST", uuPass: "PASS" })],
		["ord:" + pendingNo, JSON.stringify({ id: pendingNo, email: "buyer@example.test", amount: 899, status: "paid", deliveredAt: 0, uuCode: "ASSIST", uuPass: "PASS" })],
	]);
	const kv = { async get(k) { return store.get(k) ?? null; }, async put(k, v) { store.set(k, v); }, async delete(k) { store.delete(k); }, async list() { return { keys: [], list_complete: true }; } };
	const env = { KV: kv, RESEND_API_KEY: "test" };
	const previous = globalThis.fetch;
	let sent;
	globalThis.fetch = async (_url, init) => { sent = JSON.parse(init.body); return new Response("{}", { status: 200 }); };
	try {
		for (const [orderNo, expectCredential] of [[deliveredNo, true], [pendingNo, false]]) {
			assert.equal((await handleRentApi(request("/order/otp", { no: orderNo, email: "buyer@example.test" }), env)).status, 200);
			const code = /订单查询验证码：(\d{6})/.exec(sent.subject)[1];
			const body = await (await handleRentApi(request("/order/otp-verify", { no: orderNo, code }), env)).json();
			if (expectCredential) {
				assert.equal(body.uuCode, "ASSIST");
				assert.equal(body.uuPass, "PASS");
			} else {
				assert.equal(body.uuCode, undefined, "未交付不得返回设备码");
				assert.equal(body.uuPass, undefined, "未交付不得返回验证码");
			}
		}
	} finally { globalThis.fetch = previous; }
});
