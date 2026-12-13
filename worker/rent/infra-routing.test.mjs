import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker from "../index.js";
import { PUBLIC_RENT_PATHS } from "./public-paths.js";

globalThis.crypto ||= webcrypto;

const ORDER_ID = "fedcba9876543210";
const DEVICE_ID = "mac601lease";

/** 内存 KV：入口路由只用到 get/put/delete。 */
function memKv(entries = []) {
	const data = new Map(entries);
	return {
		data,
		async get(key) {
			return data.has(key) ? data.get(key) : null;
		},
		async put(key, value) {
			data.set(key, value);
		},
		async delete(key) {
			data.delete(key);
		},
	};
}

async function sha256Hex(text) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 包一层 KV，统计入口有没有偷偷读管理口令 config:token。 */
function withConfigTokenCounter(kv) {
	const counts = { configTokenReads: 0 };
	const originalGet = kv.get;
	kv.get = async (key) => {
		if (key === "config:token") counts.configTokenReads++;
		return originalGet(key);
	};
	return counts;
}

function leaseRequest(device, token) {
	return new Request("https://example.test/rent/api/lease?device=" + device, {
		headers: token ? { authorization: "Bearer " + token } : {},
	});
}

/* ---------------- P2-C：/rent/api/lease 必须在白名单里 ---------------- */

test("/rent/api/lease 经入口不再 404：有效设备 token 能拿到租约状态（P2-C）", async () => {
	// 注意：lease 是 worker/rent/index.js 里的完整现役实现，但不在
	// PUBLIC_RENT_PATHS 里时，入口会在白名单处直接 404「请使用博客管理后台」。
	assert.ok(PUBLIC_RENT_PATHS.includes("/rent/api/lease"), "白名单漏了 /rent/api/lease");

	const token = "b".repeat(64);
	const tokenHash = await sha256Hex(token);
	const now = Date.now();
	const kv = memKv([
		["dev:" + DEVICE_ID, JSON.stringify({ orderId: ORDER_ID, tokenHash })],
		[
			"ord:" + ORDER_ID,
			JSON.stringify({
				id: ORDER_ID,
				deviceId: DEVICE_ID,
				deviceTokenHash: tokenHash,
				status: "paid",
				deliveredAt: now - 60 * 1000,
				expiresAt: now + 3 * 86400000,
			}),
		],
	]);

	const res = await worker.fetch(leaseRequest(DEVICE_ID, token), { STATS: kv }, { waitUntil() {} });
	assert.notEqual(res.status, 404, "入口 404 说明白名单没放行，线上设备查不到租约");
	assert.equal(res.status, 200);
	const data = await res.json();
	assert.equal(data.ok, true);
	assert.equal(data.known, true);
	assert.equal(data.active, true);
});

test("/rent/api/lease 缺设备凭据时是 401（接口内部鉴权），不是入口 404（P2-C）", async () => {
	const kv = memKv();
	const res = await worker.fetch(leaseRequest(DEVICE_ID, ""), { STATS: kv }, { waitUntil() {} });
	assert.equal(res.status, 401);
	assert.equal((await res.json()).error, "设备认证失败");
});

/* ---------------- P2-D：公开请求不再多读一次 config:token ---------------- */

test("公开 /rent/api/* 不再为管理口令多读一次 config:token（P2-D）", async () => {
	const kv = memKv();
	const counts = withConfigTokenCounter(kv);
	// 线上没配 RENT_ADMIN_TOKEN / EXAM_ADMIN_TOKEN / STATS_TOKEN 时，入口以前会
	// 兜底读 KV 的 config:token —— stock/order/health 这类公开请求都白吃一次 KV 读。
	const res = await worker.fetch(new Request("https://example.test/rent/api/health"), { STATS: kv }, { waitUntil() {} });
	assert.equal(res.status, 200);
	const data = await res.json();
	assert.equal(data.ok, true);
	assert.equal(data.kvBound, true);
	assert.equal(counts.configTokenReads, 0, "公开接口不该去 KV 读 config:token");
});

test("白名单外的旧管理路径仍按约定 404，也不会先读 config:token（P2-D）", async () => {
	const kv = memKv();
	const counts = withConfigTokenCounter(kv);
	const res = await worker.fetch(new Request("https://example.test/rent/api/orders"), { STATS: kv }, { waitUntil() {} });
	assert.equal(res.status, 404);
	assert.equal((await res.json()).error, "请使用博客管理后台");
	assert.equal(counts.configTokenReads, 0, "旧口令接口已下线，不该再为它解析管理口令");
});
