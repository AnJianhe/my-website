import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { scheduled } from "./index.js";

const SCHEMA = readFileSync(new URL("./rent/schema.sql", import.meta.url), "utf8");

/* 只给 scheduled() 的集成测试用：真实 SQLite + D1 的 prepare/bind/run/first/all 接口。 */
function fakeD1(sqlite) {
	return {
		prepare(sql) {
			const stmt = {
				params: [],
				bind(...params) {
					stmt.params = params;
					return stmt;
				},
				async run() {
					const info = sqlite.prepare(sql).run(...stmt.params);
					return { success: true, meta: { changes: Number(info.changes) || 0 } };
				},
				async first() {
					return sqlite.prepare(sql).get(...stmt.params) ?? null;
				},
				async all() {
					return { results: sqlite.prepare(sql).all(...stmt.params) };
				},
			};
			return stmt;
		},
	};
}

function fixture() {
	const now = Date.now();
	const expired = JSON.stringify({ id: "expired", status: "paid", expiresAt: now - 1000 });
	const device = JSON.stringify({ orderId: "expired", assignments: [{ orderId: "expired" }] });
	const values = new Map([
		["ord:expired", expired],
		["dev:one", device],
		["ord:soon", JSON.stringify({ id: "soon", status: "paid", expiresAt: now + 3600000, name: "test", planName: "test" })],
		["ord:pending", JSON.stringify({ id: "pending", status: "pending", createdAt: now - 48 * 3600000, name: "test", planName: "test" })],
		["dev:index", JSON.stringify(["mac601"])],
		["dev:mac601", JSON.stringify({ orderId: "expired", assignments: [] })],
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
	assert.equal(await run(f, 4), 10); // 15 分钟档 3 个（定时交付邮件、告警升级、掉线巡夜）+ 4 小时档 7 个（同步、到期提醒、到期释放、催款、收款待确认、排队清理、快照/漂移）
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

test("quarter-hour cron 跑告警升级，并检查有单的机器有没有掉线", async () => {
	const f = fixture();
	// 三个任务：定时交付邮件（未绑 D1，安静空转）+ 告警升级 + 掉线巡夜
	assert.equal(await run(f, 4, 15), 3);
	// 掉线巡夜只读 dev:index / dev: / dly:，不用 KV list，也不会动订单和设备记录
	assert.deepEqual(f.lists, ["esc:"]);
	assert.equal(f.values.get("dev:one"), f.device);
	assert.equal(f.values.get("ord:expired"), f.expired);
	// fixture 里 dev:one 挂着订单却没心跳 → 应该打上「今天已告警」的标记
	assert.ok(
		f.writes.some((key) => key.startsWith("offline:mac601:")),
		"有单没心跳的设备要记一次告警标记：" + f.writes.join(","),
	);
});

test("10:00 北京时间（02:00 UTC）：quarter-hour cron 也会发已到期的定时交付邮件，且只发一次", async (t) => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	const now = Date.now();
	const orderId = "0123456789abcdef";
	const order = {
		id: orderId,
		name: "定时测试客户",
		email: "buyer@example.test",
		planName: "定时测试套餐",
		status: "paid",
		deliveryState: "done",
		deliveredAt: now - 3600000,
		expiresAt: now + 86400000,
		rustdeskId: "RD-SCHEDULE-TEST",
		rustdeskPassword: "SchedTestPass9",
		remoteProvider: "rustdesk",
	};
	const values = new Map([["ord:" + orderId, JSON.stringify(order)]]);
	const kv = {
		async get(key) { return values.get(key) ?? null; },
		async put(key, value) { values.set(key, value); },
		async delete(key) { values.delete(key); },
		async list() { return { keys: [], list_complete: true }; },
	};
	const mail = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		mail.push(JSON.parse(init.body));
		return new Response("{}", { status: 200 });
	});
	const logs = [];
	t.mock.method(console, "log", (...args) => logs.push(args.map(String).join(" ")));
	t.mock.method(console, "error", (...args) => logs.push(args.map(String).join(" ")));
	const env = {
		STATS: kv,
		RENT_DB: fakeD1(sqlite),
		RESEND_API_KEY: "re_scheduled_test",
		MAIL_FROM: "CatHe 租赁 <rent@mail.example.test>",
		EMAIL: { async send() {} },
	};
	sqlite
		.prepare("INSERT INTO scheduled_delivery_emails (id, order_id, due_at, note) VALUES (?, ?, ?, ?)")
		.run("sde-cron-test", orderId, now - 1000, "定时发送测试附言");

	// 2026-12-23T02:00:00Z = 北京 10:00；scheduledTime 不是 4 小时档，也必须运行。
	const promises = [];
	await scheduled({ scheduledTime: Date.UTC(2026, 11, 23, 2, 0) }, env, {
		waitUntil(promise) { promises.push(promise); },
	});
	assert.equal(promises.length, 3, "02:00 UTC 属于 15 分钟档，应有定时交付 + 告警升级 + 掉线巡夜");
	await Promise.all(promises);

	assert.equal(mail.length, 1, "到期行应只发一封交付邮件");
	assert.equal(mail[0].to[0], "buyer@example.test");
	assert.equal(mail[0].subject, "你的 Mac mini 交付信息 · 订单 " + orderId);
	assert.match(mail[0].text, /RustDesk ID：RD-SCHEDULE-TEST/);
	assert.match(mail[0].text, /验证码：SchedTestPass9/);
	assert.ok(mail[0].text.endsWith("— CatHe\n\n定时发送测试附言"));
	const row = sqlite.prepare("SELECT * FROM scheduled_delivery_emails WHERE id = ?").get("sde-cron-test");
	assert.equal(row.status, "sent");
	assert.equal(row.attempts, 1);
	assert.equal(row.sent_at > 0, true);
	const joined = logs.join("\n");
	assert.ok(joined.includes("scheduled delivery:"));
	for (const secret of ["buyer@example.test", "SchedTestPass9", "RD-SCHEDULE-TEST", "定时发送测试附言"]) {
		assert.equal(joined.includes(secret), false, "cron 日志不得泄露: " + secret);
	}

	// 下一轮 cron 不会重复发送。
	const again = [];
	await scheduled({ scheduledTime: Date.UTC(2026, 11, 23, 2, 15) }, env, {
		waitUntil(promise) { again.push(promise); },
	});
	await Promise.all(again);
	assert.equal(mail.length, 1, "sent 后下一轮 cron 不得重发");
});
