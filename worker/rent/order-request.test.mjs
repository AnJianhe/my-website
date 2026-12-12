import test from "node:test";
import assert from "node:assert/strict";
import worker from "../index.js";
import { handleRentApi } from "./index.js";

const id = "0123456789abcdef";

test("关闭自助请求：未授权和已付款订单的重复申请均不能写入任何 KV", async () => {
    const order = { id, status: "paid", paidAt: 12345, email: "customer@example.com", invoiceTitle: "原抬头", issues: [{ at: 100, text: "原问题" }] };
    const data = new Map([[`ord:${id}`, JSON.stringify(order)], ["other", "unchanged"]]);
    const before = [...data];
    let writes = 0;
    const kv = {
        async get(key) { return data.get(key) ?? null; },
        async put(key, value) { writes++; data.set(key, value); },
        async delete(key) { writes++; data.delete(key); },
    };
    const payloads = [
        { no: id, email: "attacker@example.com", type: "invoice", invoiceTitle: "篡改" },
        { no: id, email: order.email, type: "invoice", invoiceTitle: "篡改" },
        { no: id, email: order.email, type: "issue", text: "重复问题" },
        { no: id, email: order.email, type: "issue", text: "重复问题" },
    ];
    for (const payload of payloads) {
        for (const via of ["route", "handler"]) {
            const req = new Request("https://example.test/rent/api/order/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
            const res = via === "route" ? await worker.fetch(req, { STATS: kv, RENT_ADMIN_TOKEN: "test" }, { waitUntil() {} }) : await handleRentApi(req, { KV: kv });
            assert.equal(res.status, 503);
            const body = await res.json();
            assert.equal(body.ok, false);
            assert.match(body.error, /联系客服/);
            assert.equal(writes, 0);
            assert.deepEqual([...data], before);
        }
    }
});
