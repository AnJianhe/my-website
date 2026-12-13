import assert from "node:assert/strict";
import test from "node:test";
import { handleRentApi } from "./index.js";

// 付款截图只接受「邮箱验证过的票据」，订单号+邮箱不再是凭据；备份凭据签发仍然关闭。
function memoryKv(seed = {}) {
	const data = new Map(Object.entries(seed));
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list() { return { keys: [], list_complete: true, cursor: undefined }; },
	};
}

const ORDER = "feedface12345678";
const post = (path, body, env) => handleRentApi(new Request("https://x.test/rent/api" + path, {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(body),
}), env);

test("付款截图：订单号加邮箱不能绕过验证，也不签发任何凭据", async () => {
	const kv = memoryKv({ ["ord:" + ORDER]: JSON.stringify({ id: ORDER, status: "reserved", amount: 1460, email: "buyer@example.test" }) });
	for (const body of [
		{ orderNo: ORDER, email: "buyer@example.test", dataUrl: "data:image/png;base64,YQ==" },
		{ orderNo: ORDER, email: "buyer@example.test", stage: "deposit", dataUrl: "data:image/png;base64,YQ==" },
		{},
	]) {
		const res = await post("/receipt", body, { KV: kv });
		assert.ok(![200, 201].includes(res.status), "不接受无票据的截图提交");
		const result = await res.json();
		assert.equal(result.ok, false);
		assert.equal(result.password, undefined);
		assert.equal(result.downloadToken, undefined);
		assert.equal(result.uuCode, undefined);
		assert.equal(result.uuPass, undefined);
	}
	assert.equal(kv.data.has("deposit:" + ORDER), false);
});

test("付款截图：伪造票据被拒绝且不写定金台账", async () => {
	const kv = memoryKv({ ["ord:" + ORDER]: JSON.stringify({ id: ORDER, status: "reserved", amount: 1460, email: "buyer@example.test" }) });
	const res = await post("/receipt", { orderNo: ORDER, stage: "deposit", ticket: "ab".repeat(16), dataUrl: "data:image/png;base64,YQ==" }, { KV: kv });
	assert.equal(res.status, 401);
	assert.equal(kv.data.has("deposit:" + ORDER), false);
});

test("备份凭据签发要邮箱票据：没有票据时直接拒绝且不签发下载凭据", async () => {
	const kv = memoryKv({ ["ord:" + ORDER]: JSON.stringify({ id: ORDER, status: "paid", amount: 1460, email: "buyer@example.test" }) });
	const res = await post("/backup/create", { orderId: ORDER }, { KV: kv });
	assert.equal(res.status, 401);
	const result = await res.json();
	assert.equal(result.ok, false);
	assert.equal(result.downloadToken, undefined);
	assert.equal(result.password, undefined);
});

const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map(x => x.toString(16).padStart(2, "0")).join("");
test("全款截图只接受有效且绑定当前邮箱的 v2 票据，不改变订单或定金", async () => {
 const ticket = "ab".repeat(16), order = { id: ORDER, status: "reserved", amount: 1460, email: "buyer@example.test" };
 const ord = JSON.stringify(order), dep = JSON.stringify({ orderId: ORDER, status: "confirmed", receiptRef: "existing" });
 const kv = memoryKv({ ["ord:"+ORDER]:ord, ["deposit:"+ORDER]:dep, ["deposit-receipt:existing"]:"original", ["tkt-v2:"+ORDER]:JSON.stringify({hash:await sha(ticket),emailHash:await sha(order.email),exp:Date.now()+60000}) });
 const body = {orderNo:ORDER, stage:"full", ticket, dataUrl:"data:image/png;base64,YQ=="};
 for (const variant of [{...body,ticket:"ff".repeat(16)}, {...body,stage:"other"}, {...body,dataUrl:"data:text/html;base64,YQ=="}]) assert.notEqual((await post("/receipt",variant,{KV:kv})).status,200);
 const expired = JSON.parse(kv.data.get("tkt-v2:"+ORDER)); kv.data.set("tkt-v2:"+ORDER,JSON.stringify({...expired,exp:Date.now()-1}));
 assert.equal((await post("/receipt",body,{KV:kv})).status,401);
 kv.data.set("tkt-v2:"+ORDER,JSON.stringify({...expired,emailHash:await sha("other@example.test")}));
 assert.equal((await post("/receipt",body,{KV:kv})).status,401);
 kv.data.set("tkt-v2:"+ORDER,JSON.stringify(expired));
 assert.equal((await post("/receipt",body,{KV:kv})).status,200);
 assert.equal(JSON.parse(kv.data.get("rcpt:"+ORDER)).dataUrl,body.dataUrl);
 // 收图只允许记一个「客户声称已付全款」的时间戳（12/24 小时补偿规则的证据），
 // 订单状态、金额、邮箱、定金台账一律不动。
 const after = JSON.parse(kv.data.get("ord:"+ORDER));
 assert.ok(after.fullReceiptAt > 0, "要记下客户声称付全款的时间");
 assert.deepEqual({...after, fullReceiptAt: 0}, {...order, fullReceiptAt: 0});
 assert.equal(kv.data.get("deposit:"+ORDER),dep); assert.equal(kv.data.get("deposit-receipt:existing"),"original");
 assert.equal((await post("/receipt",body,{KV:kv})).status,409);
});
