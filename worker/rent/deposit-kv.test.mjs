import test from "node:test";
import assert from "node:assert/strict";
import { depositAmount, submitDeposit, confirmDeposit, customerDeposit } from "./deposit-kv.js";
function fixture() { const data = new Map(); return { data, get: async (k) => data.get(k) ?? null, put: async (k, v) => data.set(k, v) }; }
const order = { id: "0123456789abcdef", amount: 899, status: "reserved" };
test("金额取自服务端且 zero 不回退到 199", () => {
	assert.equal(depositAmount(0), 0); assert.equal(depositAmount(200), 0);
	assert.equal(depositAmount(899), 179); assert.equal(depositAmount(2599), 199);
	assert.throws(() => depositAmount("899"));
});
test("人工核账独立于整单状态", async () => {
	const kv = fixture(); const receipt = await submitDeposit(kv, order, "receipt_ref");
	assert.equal(receipt.status, "pending_review"); assert.equal(receipt.amount, 179);
	await assert.rejects(confirmDeposit(kv, order, { receivedAmount: 199, reference: "bank", actor: "admin" }), /amount_mismatch/);
	const confirmed = await confirmDeposit(kv, order, { receivedAmount: 179, reference: "bank", actor: "admin", estimatedDelivery: "预计周五，具体另行确认" });
	assert.equal(confirmed.status, "confirmed"); assert.equal(order.status, "reserved"); assert.equal(kv.data.has("ord:" + order.id), false);
	assert.deepEqual(Object.keys(customerDeposit(confirmed)).sort(), ["amount", "estimatedDelivery", "status"]);
});
test("禁止未付款凭证确认、重复提交及订单金额变更", async () => {
	const kv = fixture();
	await assert.rejects(confirmDeposit(kv, order, { receivedAmount: 179, reference: "bank", actor: "admin" }), /invalid_state/);
	await submitDeposit(kv, order, "receipt_ref");
	await assert.rejects(submitDeposit(kv, order, "receipt_ref"), /already_submitted/);
	await assert.rejects(confirmDeposit(kv, { ...order, amount: 999 }, { receivedAmount: 179, reference: "bank", actor: "admin" }), /order_changed/);
	await assert.rejects(submitDeposit(fixture(), { ...order, amount: 0 }, "receipt_ref"), /deposit_unavailable/);
});
