import { test } from "node:test";
import assert from "node:assert/strict";
import { scheduled } from "./index.js";

function fixture() {
	const now = Date.now();
	const expired = JSON.stringify({ id: "expired", status: "paid", expiresAt: now - 1000 });
	const device = JSON.stringify({ orderId: "expired", assignments: [{ orderId: "expired" }] });
	const values = new Map([
		["ord:expired", expired],
		["dev:one", device],
		["ord:soon", JSON.stringify({ id: "soon", status: "paid", expiresAt: now + 3600000, name: "test", planName: "test" })],
		["ord:pending", JSON.stringify({ id: "pending", status: "pending", createdAt: now - 48 * 3600000, name: "test", planName: "test" })],
	]);
	const lists = [];
	const writes = [];
	const mails = [];
	const kv = {
		async get(key) { return values.get(key) ?? null; },
		async put(key, value) { writes.push(key); values.set(key, value); },
		async delete(key) { writes.push(key); values.delete(key); },
		async list({ prefix }) {
			lists.push(prefix);
			return { keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
		},
	};
	return { env: { STATS: kv, GH_TOKEN: "test", EMAIL: { async send(mail) { mails.push(mail); } } }, values, lists, writes, mails, expired, device };
}

async function run(f, hour, minute = 0) {
	const promises = [];
	await scheduled({ scheduledTime: Date.UTC(2026, 11, 12, hour, minute) }, f.env, { waitUntil(promise) { promises.push(promise); } });
	await Promise.all(promises);
	return promises.length;
}

test("four-hour cron 发提醒、跑到期释放，其余任务照旧", async () => {
	const f = fixture();
	// 现在是 6 个任务：同步文章、到期提醒、到期释放、催款、快照、告警升级之外的四个…
	assert.equal(await run(f, 4), 6);
	// 没有绑定 D1 时到期释放是空转：这里断言它确实没动任何订单或设备
	assert.equal(f.values.get("dev:one"), f.device, "没有 D1 时不得释放设备");
	assert.equal(f.values.get("dev:one"), f.device);
	assert.equal(f.values.get("ord:expired"), f.expired, "没有 D1 时不得改订单");
	assert.ok(!f.writes.some((key) => key.startsWith("dev:") || key.startsWith("ord:")));
	assert.ok(f.lists.includes("esc:"));
	assert.ok(f.lists.includes("p:"));
	assert.ok(f.lists.filter((prefix) => prefix === "ord:").length >= 3); // expiry, pending, snapshot
	assert.ok(f.writes.includes("bak:index"));
	assert.ok(f.mails.some((mail) => mail.subject.includes("到期")));
	assert.ok(f.mails.some((mail) => mail.subject.includes("催款")));
	assert.ok(f.mails.find((mail) => mail.subject.includes("到期")).text.includes("不得自动删除数据"));
});

test("quarter-hour cron only runs alert escalation", async () => {
	const f = fixture();
	assert.equal(await run(f, 4, 15), 1);
	assert.deepEqual(f.lists, ["esc:"]);
	assert.deepEqual(f.writes, []);
	assert.equal(f.values.get("dev:one"), f.device);
	assert.equal(f.values.get("ord:expired"), f.expired);
});
