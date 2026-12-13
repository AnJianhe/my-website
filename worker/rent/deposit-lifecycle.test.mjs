import test from "node:test";
import assert from "node:assert/strict";
import { applyDeposit, confirmDeposit, readDeposit, refundDeposit, submitDeposit } from "./deposit-kv.js";

// 定金台账原来只有 pending_review / confirmed 两种状态：
//   · 整单确认到账后，那 ¥199 有没有被抵掉？没人记。
//   · 客户不租了要退定金？也没状态可标，只能靠脑子记。
const ORDER = "abcdef0123456789";
const ORDER_AMOUNT = 1460; // 定金按 199 封顶
const DEPOSIT = 199;

function makeKv(seed = {}) {
	const data = new Map(Object.entries(seed));
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
	};
}

const order = { id: ORDER, status: "reserved", amount: ORDER_AMOUNT, email: "buyer@example.test" };

async function kvWithConfirmedDeposit() {
	const kv = makeKv();
	const record = await submitDeposit(kv, order, "ref-1");
	await confirmDeposit(kv, order, { receivedAmount: record.amount, reference: "支付宝 2026", actor: "CatHe" });
	return kv;
}

test("整单确认到账后，已确认的定金被标成「已抵扣」并留下时间与操作人", async () => {
	const kv = await kvWithConfirmedDeposit();
	const result = await applyDeposit(kv, order, { actor: "CatHe" });
	assert.equal(result.ok, true);
	assert.equal(result.applied, true);
	const stored = await readDeposit(kv, ORDER);
	assert.equal(stored.status, "applied");
	assert.ok(stored.appliedAt > 0);
	assert.equal(stored.appliedBy, "CatHe");
	assert.equal(stored.amount, DEPOSIT, "金额不能被记账动作改掉");
});

test("重复抵扣是幂等的，不会把时间改来改去", async () => {
	const kv = await kvWithConfirmedDeposit();
	const first = await applyDeposit(kv, order, { actor: "CatHe" });
	const second = await applyDeposit(kv, order, { actor: "别人" });
	assert.equal(second.ok, true);
	assert.equal(second.applied, false);
	const stored = await readDeposit(kv, ORDER);
	assert.equal(stored.appliedAt, first.record.appliedAt);
	assert.equal(stored.appliedBy, "CatHe");
});

test("定金还没人工确认 / 没有定金 / 已退还：不抵扣", async () => {
	const kvNoDeposit = makeKv();
	assert.equal((await applyDeposit(kvNoDeposit, order, { actor: "x" })).reason, "no_deposit");

	const kvPending = makeKv();
	await submitDeposit(kvPending, order, "ref-2");
	const pendingResult = await applyDeposit(kvPending, order, { actor: "x" });
	assert.equal(pendingResult.ok, false);
	assert.equal(pendingResult.reason, "not_confirmed");

	const kvRefunded = await kvWithConfirmedDeposit();
	await refundDeposit(kvRefunded, order, { actor: "CatHe", reference: "原路退回" });
	const refundedResult = await applyDeposit(kvRefunded, order, { actor: "x" });
	assert.equal(refundedResult.ok, false);
	assert.equal(refundedResult.reason, "refunded");
});

test("客户不租了：已确认的定金可以标「已退还」，带备注且幂等", async () => {
	const kv = await kvWithConfirmedDeposit();
	const result = await refundDeposit(kv, order, { actor: "CatHe", reference: "微信原路退回" });
	assert.equal(result.ok, true);
	assert.equal(result.duplicate, false);
	const stored = await readDeposit(kv, ORDER);
	assert.equal(stored.status, "refunded");
	assert.ok(stored.refundedAt > 0);
	assert.equal(stored.refundedBy, "CatHe");
	assert.equal(stored.refundReference, "微信原路退回");
	assert.equal(stored.amount, DEPOSIT);

	const again = await refundDeposit(kv, order, { actor: "别人" });
	assert.equal(again.duplicate, true);
	assert.equal((await readDeposit(kv, ORDER)).refundedBy, "CatHe");
});

test("已经抵扣的定金不能再标退还；没确认的也不行", async () => {
	const kvApplied = await kvWithConfirmedDeposit();
	await applyDeposit(kvApplied, order, { actor: "CatHe" });
	await assert.rejects(() => refundDeposit(kvApplied, order, { actor: "x" }), /already_applied/);

	const kvPending = makeKv();
	await submitDeposit(kvPending, order, "ref-3");
	await assert.rejects(() => refundDeposit(kvPending, order, { actor: "x" }), /not_confirmed/);

	const kvEmpty = makeKv();
	await assert.rejects(() => refundDeposit(kvEmpty, order, { actor: "x" }), /no_deposit/);
});
