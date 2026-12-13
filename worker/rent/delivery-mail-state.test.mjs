import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { handleRentApi } from "./index.js";

const DEVICE = "mini-mailstate";
const TOKEN = "b".repeat(64);
const ORDER = "ab12cd34ef56ab78";
const DELIVERY = "1234abcd5678ef90";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function makeKv() {
	// 交付前必须有过一次绑定本 deliveryId 的成功隔离重置，否则 completeDelivery 会 409。
	const at = Date.now();
	const store = new Map([
		["dev:" + DEVICE, JSON.stringify({ tokenHash: sha256(TOKEN), orderId: ORDER })],
		["dly:" + DEVICE, JSON.stringify({ id: DELIVERY, orderId: ORDER, deviceId: DEVICE, state: "pending", at, resetRequiredAt: at })],
		["rst:" + DEVICE, JSON.stringify({
			deviceId: DEVICE, deliveryId: DELIVERY, ok: true, at,
			items: ["~/.ssh", "~/Library/Keychains"], scriptVersion: "reset-macos-test", agentVersion: "3", reason: "",
		})],
		["ord:" + ORDER, JSON.stringify({
			id: ORDER, status: "paid", deviceId: DEVICE, email: "buyer@example.test", name: "客户",
			planName: "Claude Pro 1 个月", expiresAt: Date.now() + 86400000,
			deliveryId: DELIVERY, deliveryState: "pending", resetRequiredAt: at,
		})],
	]);
	return {
		store,
		async get(key) { return store.get(key) ?? null; },
		async put(key, value) { store.set(key, value); },
		async delete(key) { store.delete(key); },
		async list() { return { keys: [], list_complete: true }; },
	};
}

function deliver(kv) {
	return handleRentApi(new Request("https://x.test/rent/api/device/delivery", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN },
		body: JSON.stringify({ deviceId: DEVICE, deliveryId: DELIVERY, assistId: "ASSIST-9", code: "87654321" }),
	}), { KV: kv, RESEND_API_KEY: "re_test", MAIL_FROM: "CatHe <rent@mail.example.test>" });
}

test("交付成功后把发信结果写进订单，后台据此提示补发", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const kv = makeKv();
	const res = await deliver(kv);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.mailed, true);
	const order = JSON.parse(kv.store.get("ord:" + ORDER));
	assert.equal(order.deliveryState, "done");
	assert.equal(order.deliveryMailState, "sent");
	assert.ok(order.deliveryMailAt > 0);
	assert.ok(order.deliveredMailedAt > 0);
});

test("发信失败时交付仍算成功，但订单标成 failed 供人工补发", async (t) => {
	t.mock.method(console, "log", () => {});
	t.mock.method(globalThis, "fetch", async () => new Response("boom", { status: 500 }));
	const kv = makeKv();
	const res = await deliver(kv);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.mailed, false);
	const order = JSON.parse(kv.store.get("ord:" + ORDER));
	assert.equal(order.deliveryState, "done", "凭据已经写进订单，交付不应因发信失败而失败");
	assert.equal(order.deliveryMailState, "failed");
	assert.equal(order.deliveredMailedAt, undefined);
});
