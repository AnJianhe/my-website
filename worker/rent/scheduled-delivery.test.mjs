import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
	DELIVERY_NOTE_MAX_LENGTH,
	sanitizeDeliveryNote,
	sendDeliveryCodeMail,
} from "./notify.js";
import {
	SCHEDULED_DELIVERY_GRACE_MS,
	SCHEDULED_DELIVERY_SCHEMA_STATEMENTS,
	ensureScheduledDeliverySchema,
	runScheduledDeliveryEmails,
} from "./scheduled-delivery.js";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
// 2026-12-23 10:00 Asia/Shanghai = 2026-12-23 02:00 UTC。
const DUE = Date.parse("2026-12-23T02:00:00.000Z");
const NOW = DUE + 5000;
const ORDER_ID = "0123456789abcdef";
const SCHEDULE_ID = "sde-test-20261223";
const TO = "buyer@example.test";
const OLD_PASSWORD = "OldPass12345";
const NEW_PASSWORD = "NewPass67890";
const NOTE = "这是一条纯文本附言：本邮件为定时发送，请以订单页当前信息为准。";
const FROM = "CatHe 租赁 <rent@mail.example.test>";
const RESEND_KEY = "re_synthetic_test";
const EXPIRES_AT = Date.parse("2027-01-23T02:00:00.000Z");

function makeOrder(overrides = {}) {
	return {
		id: ORDER_ID,
		name: "测试客户",
		email: TO,
		planName: "测试套餐",
		status: "paid",
		deliveryState: "done",
		deliveredAt: NOW - 3600000,
		expiresAt: EXPIRES_AT,
		rustdeskId: "RD-SYNTHETIC-01",
		rustdeskPassword: NEW_PASSWORD,
		rustdeskUpdatedAt: NOW - 60000,
		remoteProvider: "rustdesk",
		uuCode: "UU-SYNTHETIC-01",
		uuPass: "UuOldPass123",
		uuAssistId: "UU-SYNTHETIC-01",
		...overrides,
	};
}

function makeKv(orders = {}) {
	const data = new Map();
	for (const [key, value] of Object.entries(orders)) {
		data.set(key, typeof value === "string" ? value : JSON.stringify(value));
	}
	const puts = [];
	return {
		data,
		puts,
		async get(key) {
			return data.has(key) ? data.get(key) : null;
		},
		async put(key, value) {
			puts.push(key);
			data.set(key, value);
		},
		async delete(key) {
			data.delete(key);
		},
	};
}

/* 测试用 D1：真实 SQLite + D1 的 prepare/bind/run/first/all 接口。 */
function makeD1(sqlite, hooks = {}) {
	return {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) {
					stmt.params = params;
					return stmt;
				},
				async run() {
					if (hooks.run) await hooks.run(sql, stmt.params);
					const info = sqlite.prepare(sql).run(...stmt.params);
					return { success: true, meta: { changes: Number(info.changes) || 0 } };
				},
				async first() {
					return sqlite.prepare(sql).get(...stmt.params) ?? null;
				},
				async all() {
					if (hooks.all) await hooks.all(sql, stmt.params);
					return { results: sqlite.prepare(sql).all(...stmt.params) };
				},
			};
			return stmt;
		},
	};
}

function makeFixture({ orders = {}, withSchema = true, d1Hooks = {} } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	if (withSchema) sqlite.exec(SCHEMA);
	const db = makeD1(sqlite, d1Hooks);
	const kv = makeKv(orders);
	const env = { RENT_DB: db, STATS: kv, KV: kv, RESEND_API_KEY: RESEND_KEY, MAIL_FROM: FROM };
	return { env, sqlite, db, kv };
}

function insertSchedule(sqlite, row = {}) {
	const r = { id: SCHEDULE_ID, order_id: ORDER_ID, due_at: DUE, status: "pending", attempts: 0, note: null, ...row };
	sqlite
		.prepare("INSERT INTO scheduled_delivery_emails (id, order_id, due_at, status, attempts, note) VALUES (?, ?, ?, ?, ?, ?)")
		.run(r.id, r.order_id, r.due_at, r.status, r.attempts, r.note);
}

function readSchedule(sqlite, id = SCHEDULE_ID) {
	return sqlite.prepare("SELECT * FROM scheduled_delivery_emails WHERE id = ?").get(id) ?? null;
}

function quiet(t) {
	t.mock.method(console, "log", () => {});
	t.mock.method(console, "error", () => {});
}

/** 拦截 Resend 请求，绝不发真实网络请求。 */
function captureMail(t, respond = () => new Response("{}", { status: 200 })) {
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		sent.push({ url: String(url), body: JSON.parse(init.body) });
		return await respond(sent.length);
	});
	return sent;
}

test("幂等 DDL：空库自动建表、可重复执行、列与索引齐全", async () => {
	const sqlite = new DatabaseSync(":memory:");
	const env = { RENT_DB: makeD1(sqlite), STATS: makeKv() };
	await ensureScheduledDeliverySchema(env);
	await ensureScheduledDeliverySchema(env);
	// 另一个 isolate（新绑定对象）再次执行 CREATE ... IF NOT EXISTS 也不报错。
	await ensureScheduledDeliverySchema({ RENT_DB: makeD1(sqlite) });
	const cols = sqlite.prepare("PRAGMA table_info(scheduled_delivery_emails)").all().map((c) => c.name);
	assert.deepEqual(cols, ["id", "order_id", "due_at", "status", "attempts", "claimed_at", "sent_at", "last_error", "note"]);
	const indexes = sqlite
		.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'scheduled_delivery_emails'")
		.all()
		.map((r) => r.name);
	assert.ok(indexes.includes("idx_scheduled_delivery_emails_due"));
	assert.equal(SCHEDULED_DELIVERY_SCHEMA_STATEMENTS.length, 2);
});

test("未绑定 D1 时安静空转：不读 KV、不发信", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const r = await runScheduledDeliveryEmails({ STATS: makeKv() });
	assert.deepEqual(r, { checked: 0, claimed: 0, sent: 0, failed: 0, expired: 0, stateErrors: 0 });
	assert.equal(sent.length, 0);
});

test("到期行：按当前订单的最新 RustDesk 凭据发送并附 note，标记 sent，不改订单", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const order = makeOrder({ rustdeskPassword: NEW_PASSWORD });
	const { env, sqlite, kv } = makeFixture({ orders: { ["ord:" + ORDER_ID]: order } });
	insertSchedule(sqlite, { note: NOTE });
	const before = kv.data.get("ord:" + ORDER_ID);

	const r = await runScheduledDeliveryEmails(env, { now: NOW });
	assert.deepEqual(r, { checked: 1, claimed: 1, sent: 1, failed: 0, expired: 0, stateErrors: 0 });
	assert.equal(sent.length, 1);
	assert.equal(sent[0].url, "https://api.resend.com/emails");
	const mail = sent[0].body;
	assert.deepEqual(mail.to, [TO]);
	assert.equal(mail.from, FROM);
	assert.equal(mail.reply_to, "2789791910@qq.com");
	assert.equal(mail.subject, "你的 Mac mini 交付信息 · 订单 " + ORDER_ID);
	assert.equal(mail.html, undefined, "交付邮件应保持纯文本，不产生 HTML 部分");
	assert.match(mail.text, /你的 Mac mini 已经准备好交付了/);
	assert.match(mail.text, /RustDesk ID：RD-SYNTHETIC-01/);
	assert.ok(mail.text.includes("验证码：" + NEW_PASSWORD));
	assert.ok(mail.text.endsWith("— CatHe\n\n" + NOTE), "note 应作为纯文本附在正文末尾");
	assert.equal(mail.text.includes("备用连接方式"), false, "RustDesk 订单沿用正常自动交付邮件文案，不附旧 UU 段");

	const row = readSchedule(sqlite);
	assert.equal(row.status, "sent");
	assert.equal(row.attempts, 1);
	assert.equal(row.claimed_at, NOW);
	assert.equal(row.sent_at, NOW);
	assert.equal(row.last_error, null);
	assert.equal(kv.data.get("ord:" + ORDER_ID), before, "定时发信不得改写订单");
	assert.deepEqual(kv.puts, [], "定时发信不得写 KV");
});

test("轮换后发送：使用发送时 KV 里的最新 RustDesk 验证码，不用排期时的旧值", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const oldOrder = makeOrder({ rustdeskPassword: OLD_PASSWORD });
	const { env, sqlite, kv } = makeFixture({ orders: { ["ord:" + ORDER_ID]: oldOrder } });
	insertSchedule(sqlite, { note: NOTE });
	// 排期之后、到点之前管理员轮换了验证码。
	const rotated = makeOrder({ rustdeskPassword: NEW_PASSWORD, rustdeskUpdatedAt: NOW - 1000 });
	kv.data.set("ord:" + ORDER_ID, JSON.stringify(rotated));

	const r = await runScheduledDeliveryEmails(env, { now: NOW });
	assert.equal(r.sent, 1);
	assert.equal(sent.length, 1);
	const text = sent[0].body.text;
	assert.ok(text.includes("验证码：" + NEW_PASSWORD), "应发送轮换后的新验证码");
	assert.equal(text.includes(OLD_PASSWORD), false, "不得发送旧验证码");
});

test("旧 UU 订单：定时发送仍用正常 UU 模板与当前 uuAssistId/uuPass", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const order = makeOrder({
		rustdeskId: "",
		rustdeskPassword: "",
		remoteProvider: "uu",
		uuCode: "UU-CURRENT-9",
		uuAssistId: "UU-CURRENT-9",
		uuPass: "uuPassCurrent9",
	});
	const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: order } });
	insertSchedule(sqlite, { note: NOTE });
	const r = await runScheduledDeliveryEmails(env, { now: NOW });
	assert.equal(r.sent, 1);
	const text = sent[0].body.text;
	assert.match(text, /协助 ID：UU-CURRENT-9/);
	assert.match(text, /验证码：uuPassCurrent9/);
	assert.match(text, /怎么连：打开 UU 远程/);
	assert.equal(/RustDesk|rustdesk|undefined/.test(text), false);
	assert.ok(text.endsWith("— CatHe\n\n" + NOTE));
});

test("未到 due_at 不发、不改行；等于 due_at 才发", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: makeOrder() } });
	insertSchedule(sqlite, { note: NOTE });

	const early = await runScheduledDeliveryEmails(env, { now: DUE - 1 });
	assert.equal(early.checked, 0);
	assert.equal(early.sent, 0);
	assert.equal(sent.length, 0);
	let row = readSchedule(sqlite);
	assert.equal(row.status, "pending");
	assert.equal(row.attempts, 0);
	assert.equal(row.claimed_at, null);
	assert.equal(row.sent_at, null);

	const due = await runScheduledDeliveryEmails(env, { now: DUE });
	assert.equal(due.checked, 1);
	assert.equal(due.sent, 1);
	assert.equal(sent.length, 1);
	row = readSchedule(sqlite);
	assert.equal(row.status, "sent");
	assert.equal(row.attempts, 1);
});

test("sent 后再次 cron 不第二次发送", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: makeOrder() } });
	insertSchedule(sqlite, { note: NOTE });
	const first = await runScheduledDeliveryEmails(env, { now: DUE + 1000 });
	assert.equal(first.sent, 1);
	const second = await runScheduledDeliveryEmails(env, { now: DUE + 60000 });
	const third = await runScheduledDeliveryEmails(env, { now: DUE + 10 * 60000 });
	assert.equal(sent.length, 1, "sent 的行绝不能再次发送");
	assert.equal(second.checked, 0);
	assert.equal(third.checked, 0);
	const row = readSchedule(sqlite);
	assert.equal(row.status, "sent");
	assert.equal(row.attempts, 1);
	assert.equal(row.sent_at, DUE + 1000);
});

test("并发抢占 at-most-once：两个 cron 同时读到 pending，只有一个发送", async (t) => {
	quiet(t);
	const sent = captureMail(t, async () => {
		await new Promise((resolve) => setTimeout(resolve, 25));
		return new Response("{}", { status: 200 });
	});
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	// 让两个 runner 都先完成 SELECT 再一起抢：没有条件 UPDATE 的话两边都会发。
	let selects = 0;
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const db = makeD1(sqlite, {
		async all(sql) {
			if (/^SELECT\b/i.test(sql.trim()) && sql.includes("FROM scheduled_delivery_emails")) {
				selects++;
				if (selects >= 2) release();
				await gate;
			}
		},
	});
	const kv = makeKv({ ["ord:" + ORDER_ID]: makeOrder() });
	const env = { RENT_DB: db, STATS: kv, KV: kv, RESEND_API_KEY: RESEND_KEY, MAIL_FROM: FROM };
	insertSchedule(sqlite, { note: NOTE });

	const [a, b] = await Promise.all([
		runScheduledDeliveryEmails(env, { now: NOW }),
		runScheduledDeliveryEmails(env, { now: NOW }),
	]);
	assert.equal(sent.length, 1, "同一排期只能发一封");
	assert.equal(a.claimed + b.claimed, 1, "只有一个调用抢到行");
	assert.equal(a.sent + b.sent, 1);
	const row = readSchedule(sqlite);
	assert.equal(row.status, "sent");
	assert.equal(row.attempts, 1);
	assert.equal(row.claimed_at, NOW);
});

test("过期排期不补发：now > due+宽限 标 failed/expired_grace；宽限边界仍可发", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: makeOrder() } });
	insertSchedule(sqlite, { id: "missed", due_at: DUE, note: NOTE });

	const missed = await runScheduledDeliveryEmails(env, { now: DUE + SCHEDULED_DELIVERY_GRACE_MS + 1 });
	assert.equal(missed.sent, 0);
	assert.equal(missed.failed, 1);
	assert.equal(missed.expired, 1);
	assert.equal(sent.length, 0, "超过宽限期绝不能补发");
	let row = readSchedule(sqlite, "missed");
	assert.equal(row.status, "failed");
	assert.equal(row.last_error, "expired_grace");
	assert.equal(row.attempts, 1);
	assert.equal(row.sent_at, null);

	// 恰好落在 due+60min：仍在允许窗口内。
	insertSchedule(sqlite, { id: "edge", due_at: DUE + 1000, note: NOTE });
	const edge = await runScheduledDeliveryEmails(env, { now: DUE + 1000 + SCHEDULED_DELIVERY_GRACE_MS });
	assert.equal(edge.sent, 1);
	assert.equal(sent.length, 1);
	assert.equal(readSchedule(sqlite, "edge").status, "sent");

	// 几天后才被 cron 看到：同样只标 expired，不发送。
	insertSchedule(sqlite, { id: "days-later", due_at: DUE + 2000, note: NOTE });
	const late = await runScheduledDeliveryEmails(env, { now: DUE + 3 * 86400000 });
	assert.equal(late.sent, 0);
	assert.equal(late.expired, 1);
	assert.equal(sent.length, 1);
	row = readSchedule(sqlite, "days-later");
	assert.equal(row.status, "failed");
	assert.equal(row.last_error, "expired_grace");
});

test("订单不存在：failed/order_missing，不发信、不自动重试", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const { env, sqlite } = makeFixture({ orders: {} });
	insertSchedule(sqlite, { note: NOTE });

	const first = await runScheduledDeliveryEmails(env, { now: NOW });
	assert.equal(first.sent, 0);
	assert.equal(first.failed, 1);
	assert.equal(sent.length, 0);
	let row = readSchedule(sqlite);
	assert.equal(row.status, "failed");
	assert.equal(row.last_error, "order_missing");
	assert.equal(row.attempts, 1);
	assert.equal(row.sent_at, null);

	const second = await runScheduledDeliveryEmails(env, { now: NOW + 60000 });
	assert.equal(second.checked, 0);
	assert.equal(sent.length, 0);
	row = readSchedule(sqlite);
	assert.equal(row.attempts, 1);
});

test("订单存在但未付款/已终结/未交付/过期/缺邮箱/缺凭据：一律不发并写明短码", async (t) => {
	quiet(t);
	const sent = captureMail(t);
	const cases = [
		["unpaid", { status: "pending" }, "order_not_paid"],
		["refunded", { status: "refunded", refundedAt: NOW - 1000 }, "order_not_paid"],
		["terminated", { finishedAt: NOW - 1000 }, "order_terminated"],
		["credentials-revoked", { credentialsRevokedAt: NOW - 1000 }, "order_terminated"],
		["released", { releasedAt: NOW - 1000 }, "order_terminated"],
		["not-delivered", { deliveryState: "pending" }, "order_not_delivered"],
		["expired", { expiresAt: NOW - 1 }, "order_expired"],
		["bad-expiry", { expiresAt: undefined }, "order_expired"],
		["no-email", { email: "" }, "order_no_email"],
		[
			"no-creds",
			{ rustdeskId: "", rustdeskPassword: "", uuCode: "", uuAssistId: "", uuPass: "", remoteProvider: "uu" },
			"order_missing_credentials",
		],
	];
	for (const [name, overrides, expected] of cases) {
		const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: makeOrder(overrides) } });
		insertSchedule(sqlite, { id: "case-" + name, order_id: ORDER_ID, due_at: DUE, note: NOTE });
		const r = await runScheduledDeliveryEmails(env, { now: NOW });
		assert.equal(r.sent, 0, name + " 不应发信");
		assert.equal(r.failed, 1, name + " 应标失败");
		const row = readSchedule(sqlite, "case-" + name);
		assert.equal(row.status, "failed", name);
		assert.equal(row.last_error, expected, name);
		assert.equal(row.attempts, 1, name);
		assert.equal(row.sent_at, null, name);
	}
	assert.equal(sent.length, 0, "无效订单不得调用发信接口");
});

test("格式/一致性校验：非法 order_id、坏 JSON、id 不一致、KV 读异常都只标短码", async (t) => {
	quiet(t);
	const sent = captureMail(t);

	// 1) order_id 不是 16 位十六进制：不读该 KV 键、不发信。
	{
		const { env, sqlite } = makeFixture({ orders: {} });
		insertSchedule(sqlite, { id: "bad-id", order_id: "not-an-order", due_at: DUE });
		const r = await runScheduledDeliveryEmails(env, { now: NOW });
		assert.equal(r.failed, 1);
		assert.equal(readSchedule(sqlite, "bad-id").last_error, "order_id_invalid");
	}
	// 2) KV 里不是合法 JSON。
	{
		const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: "{not-json" } });
		insertSchedule(sqlite, { id: "bad-json", due_at: DUE });
		await runScheduledDeliveryEmails(env, { now: NOW });
		assert.equal(readSchedule(sqlite, "bad-json").last_error, "order_invalid");
	}
	// 3) JSON 合法但 id 与排期行不一致。
	{
		const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: makeOrder({ id: "ffffffffffffffff" }) } });
		insertSchedule(sqlite, { id: "mismatch", due_at: DUE });
		await runScheduledDeliveryEmails(env, { now: NOW });
		assert.equal(readSchedule(sqlite, "mismatch").last_error, "order_mismatch");
	}
	// 4) KV 读取抛错。
	{
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec(SCHEMA);
		const db = makeD1(sqlite);
		const env = {
			RENT_DB: db,
			STATS: { async get() { throw new Error("kv down"); } },
			RESEND_API_KEY: RESEND_KEY,
			MAIL_FROM: FROM,
		};
		insertSchedule(sqlite, { id: "kv-error", due_at: DUE });
		await runScheduledDeliveryEmails(env, { now: NOW });
		assert.equal(readSchedule(sqlite, "kv-error").last_error, "order_read_failed");
	}
	assert.equal(sent.length, 0);
});

test("上游失败：标 failed 且不重试；日志不含收件人/凭据/正文/上游响应", async (t) => {
	const logs = [];
	t.mock.method(console, "log", (...args) => logs.push(args.map(String).join(" ")));
	t.mock.method(console, "error", (...args) => logs.push(args.map(String).join(" ")));
	const rawProviderBody = "provider raw body should never be logged: detail-12345";
	const sent = captureMail(t, () => new Response(rawProviderBody, { status: 503 }));
	const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: makeOrder() } });
	insertSchedule(sqlite, { note: NOTE });

	const first = await runScheduledDeliveryEmails(env, { now: NOW });
	assert.equal(first.sent, 0);
	assert.equal(first.failed, 1);
	assert.equal(sent.length, 1);
	let row = readSchedule(sqlite);
	assert.equal(row.status, "failed");
	assert.equal(row.last_error, "mail_http_503");
	assert.equal(row.sent_at, null);
	assert.equal(row.attempts, 1);

	// 之后同宽限内再多跑几轮 cron 也不会重试（发送可能已到达上游）。
	const later = await runScheduledDeliveryEmails(env, { now: NOW + 15 * 60000 });
	const later2 = await runScheduledDeliveryEmails(env, { now: NOW + 30 * 60000 });
	assert.equal(sent.length, 1, "上游失败后不得自动重试");
	assert.equal(later.checked + later2.checked, 0);
	row = readSchedule(sqlite);
	assert.equal(row.attempts, 1);
	assert.equal(row.status, "failed");
	assert.equal(row.last_error, "mail_http_503");

	const joined = logs.join("\n");
	for (const secret of [TO, NEW_PASSWORD, "RD-SYNTHETIC-01", "UU-SYNTHETIC-01", NOTE, rawProviderBody]) {
		assert.equal(joined.includes(secret), false, "日志泄露敏感内容: " + secret);
	}
});

test("网络异常 / 未配置发信服务：标 failed 且不重试", async (t) => {
	quiet(t);
	const { env, sqlite } = makeFixture({ orders: { ["ord:" + ORDER_ID]: makeOrder() } });
	t.mock.method(globalThis, "fetch", async () => {
		throw new Error("synthetic network down");
	});
	insertSchedule(sqlite, { id: "net", due_at: DUE, note: NOTE });
	let r = await runScheduledDeliveryEmails(env, { now: NOW });
	assert.equal(r.failed, 1);
	assert.equal(readSchedule(sqlite, "net").last_error, "mail_network_error");

	// 没配 RESEND_API_KEY：不发 HTTP 请求，直接标 mail_not_configured。
	const noKey = makeFixture({ orders: { ["ord:" + ORDER_ID]: makeOrder() } });
	delete noKey.env.RESEND_API_KEY;
	insertSchedule(noKey.sqlite, { id: "nokey", due_at: DUE, note: NOTE });
	r = await runScheduledDeliveryEmails(noKey.env, { now: NOW });
	assert.equal(r.failed, 1);
	assert.equal(r.sent, 0);
	assert.equal(readSchedule(noKey.sqlite, "nokey").last_error, "mail_not_configured");
	assert.equal(readSchedule(noKey.sqlite, "nokey").sent_at, null);
});

test("附言：不传/空白时交付邮件正文与旧版逐字一致；传入时只作为纯文本清洗后追加", async (t) => {
	quiet(t);
	const sent = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		sent.push(JSON.parse(init.body));
		return new Response("{}", { status: 200 });
	});
	const env = { RESEND_API_KEY: RESEND_KEY, MAIL_FROM: FROM };
	const order = makeOrder({ expiresAt: EXPIRES_AT });
	const baseline = [
		"测试客户 你好，",
		"",
		"你的 Mac mini 已经准备好交付了，按下面的信息就能连上。",
		"",
		"订单号：" + ORDER_ID,
		"套餐：测试套餐",
		"到期时间：2027-01-23 10:00 (北京时间)",
		"",
		"RustDesk 远程连接（推荐）",
		"1. 下载并安装 RustDesk 远程工具：https://dl.mycathe.cn/rustdesk/",
		"2. 安装后打开 RustDesk，输入下面的 ID 和验证码，发起连接。",
		"",
		"RustDesk ID：RD-SYNTHETIC-01",
		"验证码：" + NEW_PASSWORD,
		"",
		"也可以打开订单页 https://mycathe.cn/rent/ ，输入订单号并完成邮箱验证后，点「打开 RustDesk」唤起客户端。",
		"",
		"有问题直接回复这封邮件，或者微信找我。",
		"",
		"— CatHe",
	].join("\n");

	assert.deepEqual(await sendDeliveryCodeMail(env, order, {}), { sent: true });
	assert.equal(sent.at(-1).text, baseline, "无第 4 参数时正文必须与旧版逐字一致");
	assert.equal(sent.at(-1).html, undefined);

	for (const blank of ["", " \r\n\t ", null, undefined, 123]) {
		await sendDeliveryCodeMail(env, order, {}, { note: blank });
		assert.equal(sent.at(-1).text, baseline, "空/非文本附言不得改变正文");
	}
	await sendDeliveryCodeMail(env, order, {}, {});
	assert.equal(sent.at(-1).text, baseline);

	const dirty = "  <b>仅文本</b>\r\n\r\n\r\n第二行\u0000\u0007  " + "字".repeat(DELIVERY_NOTE_MAX_LENGTH + 50);
	const clean = sanitizeDeliveryNote(dirty);
	assert.equal(clean.length, DELIVERY_NOTE_MAX_LENGTH, "超长附言应截断到 500 字符");
	assert.equal(clean.includes("\r"), false);
	assert.equal(clean.includes("\u0000"), false);
	assert.equal(clean.includes("\u0007"), false);
	assert.ok(clean.startsWith("<b>仅文本</b>\n\n第二行"), "HTML 标签只作为普通文本保留，不解释为标记");

	await sendDeliveryCodeMail(env, order, {}, { note: dirty });
	assert.equal(sent.at(-1).text, baseline + "\n\n" + clean);
	assert.equal(sent.at(-1).html, undefined, "附言也不得生成 HTML 部分");
	assert.equal((await sendDeliveryCodeMail(env, order, { assistId: "UU-1", code: "uupass123" }, { note: NOTE })).sent, true);
	assert.ok(sent.at(-1).text.endsWith("— CatHe\n\n" + NOTE), "旧 UU 模板同样只在末尾追加附言");
});
