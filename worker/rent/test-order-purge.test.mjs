import test from "node:test";
import assert from "node:assert/strict";
import { handleRentAdmin } from "./admin.js";

const ORDER = "abcdef0123456789";
const DEVICE = "mac601";

function makeKv(entries) {
	const data = new Map(entries);
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

function env(kv) {
	return { STATS: kv, RESEND_API_KEY: "test" };
}

function sessionKv(entries) {
	const kv = makeKv(entries);
	kv.data.set("s:test", JSON.stringify({ user: "test", exp: Date.now() + 60000 }));
	kv.data.set("u:test", JSON.stringify({ name: "test", role: "rent_admin" }));
	return kv;
}

function post(kv, path, body) {
	return handleRentAdmin(new Request("https://x.test/api/admin/rent/" + path, {
		method: "POST",
		headers: { cookie: "sid=test", origin: "https://x.test", "content-type": "application/json" },
		body: JSON.stringify(body),
	}), env(kv));
}

function paidTestOrder(extra = {}) {
	return {
		id: ORDER, name: "测试客户", email: "buyer@example.test", status: "paid", paidAt: 1797000000000,
		amount: 899, plan: "none::1", months: 1, isTest: true, deviceId: DEVICE,
		deliveredAt: 1797000100000, expiresAt: 1797000000000 + 30 * 86400000, deviceTokenHash: "hash",
		...extra,
	};
}

test("清理测试单：未标记测试一律拒绝", async () => {
	const order = paidTestOrder({ isTest: false });
	const kv = sessionKv([["ord:" + ORDER, JSON.stringify(order)]]);
	const res = await post(kv, "purge-test", { id: ORDER, confirmOrderId: ORDER });
	assert.equal(res.status, 409);
	assert.ok(kv.data.has("ord:" + ORDER), "订单必须还在");
});

test("清理测试单：确认订单号不一致时拒绝且不改任何数据", async () => {
	const kv = sessionKv([["ord:" + ORDER, JSON.stringify(paidTestOrder())]]);
	const before = new Map(kv.data);
	const res = await post(kv, "purge-test", { id: ORDER, confirmOrderId: "ffffffffffffffff" });
	assert.equal(res.status, 409);
	assert.deepEqual([...kv.data], [...before]);
});

test("清理测试单：写审计快照、释放设备占用、清交付待办与定金，但保留设备 token", async () => {
	const kv = sessionKv([
		["ord:" + ORDER, JSON.stringify(paidTestOrder())],
		["dev:" + DEVICE, JSON.stringify({ tokenHash: "keep-me", orderId: ORDER, claimedAt: 1, assignments: [{ orderId: ORDER, at: 1 }] })],
		["dly:" + DEVICE, JSON.stringify({ orderId: ORDER, state: "done" })],
		["deposit:" + ORDER, JSON.stringify({ orderId: ORDER, amount: 179, status: "pending_review", receiptRef: "r1" })],
		["deposit-receipt:r1", JSON.stringify({ orderId: ORDER, dataUrl: "data:image/png;base64,YQ==" })],
	]);
	const res = await post(kv, "purge-test", { id: ORDER, confirmOrderId: ORDER });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.equal(body.deviceId, DEVICE);
	assert.equal(kv.data.has("ord:" + ORDER), false, "订单应被删除");
	assert.equal(kv.data.has("dly:" + DEVICE), false, "交付待办应被删除");
	assert.equal(kv.data.has("deposit:" + ORDER), false, "定金记录应被删除");
	assert.equal(kv.data.has("deposit-receipt:r1"), false, "定金截图应被删除");
	const dev = JSON.parse(kv.data.get("dev:" + DEVICE));
	assert.equal(dev.orderId, "", "设备占用应释放");
	assert.equal(dev.tokenHash, "keep-me", "设备 token 不能被重置");
	assert.equal(dev.assignments.length, 1, "分配历史要保留");
	const auditKeys = [...kv.data.keys()].filter((k) => k.startsWith("del:" + ORDER + ":"));
	assert.equal(auditKeys.length, 1, "必须留下一条审计快照");
	const audit = JSON.parse(kv.data.get(auditKeys[0]));
	assert.equal(audit.order.id, ORDER);
	assert.equal(audit.deviceId, DEVICE);
	assert.ok(audit.order.amount === 899);
});
