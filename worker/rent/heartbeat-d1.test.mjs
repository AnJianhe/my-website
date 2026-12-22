import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";
import { handleRentConfig } from "./config-api.js";
import { preflight } from "./preflight.js";
import { watchOfflineDevices } from "./offline-watch.js";
import { escalateAlerts, scheduleEscalation } from "./alert.js";

// 心跳迁移到 D1 的回归：生产路径（绑定 RENT_DB）一次普通心跳不得写 KV；
// 后台设备列表、接单预检、离线巡夜、配置概览必须读到 D1 的新心跳/指标/风险。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const DEVICE = "meter-device01";
const ORDER_ID = "0123456789abcdef";
const TOKEN = "a".repeat(64);
const PASSWORD = "correct-horse-heartbeat-test";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const TOKEN_HASH = sha256(TOKEN);
const MIN = 60000;

function makeEnv({ kvSeed = {}, devices = [], heartbeats = [], failBatch = false } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	for (const device of devices) {
		sqlite
			.prepare("INSERT INTO devices (id, token_hash, order_id, deployment_status, updated_at) VALUES (?, ?, ?, ?, 0)")
			.run(device.id, device.tokenHash || "", device.orderId || "", device.deploymentStatus || "ready");
	}
	for (const hb of heartbeats) {
		sqlite
			.prepare(
				`INSERT INTO device_heartbeats (device_id, last_seen_at, agent_version, metrics_json, risk_json, cpu_streak, last_net_tx, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				hb.deviceId,
				hb.lastSeenAt || 0,
				hb.agentVersion || "",
				JSON.stringify(hb.metrics || {}),
				JSON.stringify(hb.risk || {}),
				hb.cpuStreak || 0,
				hb.lastNetTx || 0,
				hb.lastSeenAt || 0,
			);
	}
	const db = {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() {
					const info = sqlite.prepare(sql).run(...stmt.params);
					return { success: true, meta: { changes: Number(info.changes) } };
				},
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			if (failBatch) throw new Error("D1 unavailable");
			sqlite.exec("BEGIN");
			try {
				const out = [];
				for (const statement of statements) out.push(await statement.run());
				sqlite.exec("COMMIT");
				return out;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
	};
	const data = new Map(Object.entries(kvSeed));
	const kv = {
		data,
		putCalls: [],
		deleteCalls: [],
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value, options) { kv.putCalls.push(key); data.set(key, value); return options; },
		async delete(key) { kv.deleteCalls.push(key); data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
	return { env: { RENT_DB: db, KV: kv, STATS: kv }, kv, sqlite, db };
}

function deviceSeed(extra = {}) {
	return {
		["dev:" + DEVICE]: JSON.stringify({ tokenHash: TOKEN_HASH, orderId: "", ...extra }),
		["rent:inventory:" + DEVICE]: JSON.stringify({ deviceId: DEVICE, deploymentStatus: "ready", label: "mini" }),
	};
}

function report(env, body, token = TOKEN) {
	return handleRentApi(new Request("https://x.test/rent/api/device/report", {
		method: "POST",
		headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
		body: JSON.stringify({ deviceId: DEVICE, ...body }),
	}), env);
}

function adminRequest(env, path) {
	return handleRentAdmin(new Request("https://example.com/api/admin/rent/" + path, {
		headers: { cookie: "sid=test" },
	}), env);
}

async function adminEnv(env, kv) {
	kv.data.set("s:test", JSON.stringify({ user: "test", exp: Date.now() + 600000 }));
	kv.data.set("u:test", JSON.stringify({ name: "test", role: "admin" }));
	return env;
}

const heartbeatRow = (sqlite, deviceId = DEVICE) =>
	sqlite.prepare("SELECT * FROM device_heartbeats WHERE device_id = ?").get(deviceId) || null;
const dayRows = (sqlite, deviceId = DEVICE) =>
	sqlite.prepare("SELECT * FROM device_metric_days WHERE device_id = ? ORDER BY day").all(deviceId);

test("D1 正常心跳：KV 零写入，D1 保存完整指标与每日摘要，后台/预检/配置概览读到新值", async (t) => {
	t.mock.method(console, "log", () => {});
	const { env, kv, sqlite } = makeEnv({
		kvSeed: deviceSeed({ lastSeenAt: 1 }),
		devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }],
	});
	await adminEnv(env, kv);
	const before = Date.now();
	const metrics = {
		cpu: 12.5, mem: 34, diskUsed: 100, diskTotal: 500, netRx: 111, netTx: 222,
		connOut: 3, mailPorts: 0, procs: ["node", "NetEaseUURemote"],
	};
	const res = await report(env, { metrics, agentVersion: "5.2" });
	const body = await res.json();
	const after = Date.now();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.ok, true);
	assert.equal(body.risk.level, "ok");
	assert.equal(body.alert, null);
	assert.equal(kv.putCalls.length, 0, "普通心跳不得写 KV：" + kv.putCalls.join(","));
	assert.equal(kv.deleteCalls.length, 0);
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).lastSeenAt, 1, "KV dev: 旧记录不应被回写");
	assert.equal([...kv.data.keys()].some((key) => key.startsWith("met:")), false, "KV 不应再出现 met: 摘要");

	const hb = heartbeatRow(sqlite);
	assert.ok(hb, "D1 必须有心跳行");
	assert.ok(hb.last_seen_at >= before && hb.last_seen_at <= after);
	assert.equal(hb.agent_version, "5.2");
	const storedMetrics = JSON.parse(hb.metrics_json);
	assert.equal(storedMetrics.cpu, 12.5);
	assert.equal(storedMetrics.mem, 34);
	assert.equal(storedMetrics.diskUsed, 100);
	assert.equal(storedMetrics.diskTotal, 500);
	assert.equal(storedMetrics.netRx, 111);
	assert.equal(storedMetrics.netTx, 222);
	assert.equal(storedMetrics.connOut, 3);
	assert.equal(storedMetrics.mailPorts, 0);
	assert.equal(storedMetrics.at, hb.last_seen_at);
	assert.ok(storedMetrics.procs.includes("NetEaseUURemote") && storedMetrics.procs.includes("node"));
	assert.equal(JSON.parse(hb.risk_json).level, "ok");

	// 第二次正常心跳：每日摘要累计，仍不写 KV。
	const res2 = await report(env, { metrics: { ...metrics, cpu: 50, netTx: 300, procs: [] } });
	assert.equal(res2.status, 200);
	assert.equal(kv.putCalls.length, 0, "第二次心跳也不得写 KV");
	const days = dayRows(sqlite);
	assert.equal(days.length, 1);
	assert.equal(days[0].reports, 2);
	assert.equal(days[0].max_cpu, 50);
	assert.equal(days[0].total_tx, 300, "totalTx 按差值累计（222 → 300 只加 78）");
	const hb2 = heartbeatRow(sqlite);
	assert.equal(JSON.parse(hb2.metrics_json).cpu, 50);

	// 后台设备列表：D1 的新心跳覆盖 KV 里的旧 lastSeenAt=1。
	const listRes = await adminRequest(env, "devices");
	const list = await listRes.json();
	assert.equal(listRes.status, 200, JSON.stringify(list));
	const device = list.devices.find((d) => d.deviceId === DEVICE);
	assert.ok(device);
	assert.equal(device.online, "online");
	assert.equal(device.lastSeenAt, hb2.last_seen_at);
	assert.equal(device.lastHeartbeatAt, hb2.last_seen_at);
	assert.equal(device.agentVersion, "5.2");
	assert.equal(device.metrics.cpu, 50);
	assert.equal(device.metrics.mem, 34);
	assert.equal(device.risk.level, "ok");
	assert.equal("procs" in device.metrics, false, "后台响应继续不暴露进程名等原字段");
	assert.equal(JSON.stringify(list).includes(TOKEN_HASH), false);

	// 接单预检：D1 心跳新鲜 → ok。
	const check = await preflight(env, { now: Date.now() });
	assert.equal(check.ok, true);
	assert.equal(check.items.find((item) => item.key === "heartbeat").status, "ok");
	assert.equal(check.canTakeOrders, true);

	// 配置概览：heartbeatAt / agentVersion 来自 D1。
	const configEnv = {
		...env,
		RENT_CONFIG_PASSWORD_HASH: sha256(PASSWORD),
		RENT_CONFIG_SESSION_SECRET: "s".repeat(48),
	};
	const loginRes = await handleRentConfig(new Request("https://x.test/rent/api/config/session", {
		method: "POST",
		headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
		body: JSON.stringify({ password: PASSWORD, deviceId: DEVICE }),
	}), configEnv, "/config/session");
	const session = await loginRes.json();
	assert.equal(loginRes.status, 200, JSON.stringify(session));
	const overviewRes = await handleRentConfig(new Request("https://x.test/rent/api/config/overview?deviceId=" + DEVICE, {
		headers: { authorization: "Bearer " + session.token },
	}), configEnv, "/config/overview");
	const overview = await overviewRes.json();
	assert.equal(overviewRes.status, 200, JSON.stringify(overview));
	assert.equal(overview.device.heartbeatAt, hb2.last_seen_at);
	assert.equal(overview.device.heartbeatFresh, true);
	assert.equal(overview.device.agentVersion, "5.2");
	assert.equal(overview.device.hasActiveOrder, false);
	assert.equal(JSON.stringify(overview).includes("cpu"), false);
});

test("D1 风险告警：P0 不发 KV 写、D1 记录/去重生效、后台告警列表合并旧 KV 记录", async (t) => {
	t.mock.method(console, "log", () => {});
	const alertHosts = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		alertHosts.push(new URL(String(url)).host);
		return new Response(JSON.stringify({ RequestId: "req-test" }), { status: 200, headers: { "content-type": "application/json" } });
	});
	const legacyAt = 1;
	const { env, kv, sqlite } = makeEnv({
		kvSeed: {
			...deviceSeed({ lastSeenAt: 1 }),
			["alt:" + DEVICE + ":" + legacyAt]: JSON.stringify({ deviceId: DEVICE, level: "P2", codes: ["legacy"], detail: ["迁移前旧告警"], at: legacyAt }),
		},
		devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }],
	});
	await adminEnv(env, kv);
	Object.assign(env, {
		ALIYUN_ACCESS_KEY_ID: "test-id",
		ALIYUN_ACCESS_KEY_SECRET: "test-secret",
		ALIYUN_SMS_TEMPLATE_CODE: "SMS_001",
		ALIYUN_VOICE_TEMPLATE_CODE: "TTS_001",
		ALERT_PHONE: "13800000000",
	});

	const res = await report(env, { metrics: { cpu: 4, procs: ["xmrig", "node"] }, agentVersion: "5.2" });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.risk.level, "P0");
	assert.ok(body.risk.codes.includes("mining-process"));
	assert.equal(body.alert.sms, true);
	assert.equal(body.alert.voice, true);
	assert.ok(alertHosts.includes("dysmsapi.aliyuncs.com"));
	assert.ok(alertHosts.includes("dyvmsapi.aliyuncs.com"));
	assert.equal(kv.putCalls.length, 0, "P0 上报也不应写 KV：" + kv.putCalls.join(","));
	assert.equal(kv.deleteCalls.length, 0);

	const alerts = sqlite.prepare("SELECT * FROM device_alerts ORDER BY id").all();
	assert.equal(alerts.length, 1);
	assert.equal(alerts[0].device_id, DEVICE);
	assert.equal(alerts[0].level, "P0");
	assert.ok(alerts[0].at > legacyAt);
	assert.ok(JSON.parse(alerts[0].codes_json).includes("mining-process"));
	assert.ok(JSON.parse(alerts[0].detail_json).join("|").includes("挖矿程序"));
	const dedupe = sqlite.prepare("SELECT * FROM alert_dedupe WHERE key = ?").get("ald:" + DEVICE + ":mining-process");
	assert.ok(dedupe && dedupe.expires_at > Date.now());

	// 每日摘要保留规则命中与进程快照。
	const day = dayRows(sqlite)[0];
	assert.equal(day.rule_hits, 1);
	assert.ok(JSON.parse(day.codes_json).includes("mining-process"));
	assert.ok(JSON.parse(day.procs_json).includes("xmrig"));

	// 6 小时内同一告警码不重复发通知，也不重复写告警记录；KV 仍然零写入。
	const hostCount = alertHosts.length;
	const second = await report(env, { metrics: { cpu: 4, procs: ["xmrig", "node"] }, agentVersion: "5.2" });
	const secondBody = await second.json();
	assert.equal(second.status, 200);
	assert.equal(secondBody.risk.level, "P0");
	assert.equal(secondBody.alert, null, "重复 P0 应被去重");
	assert.equal(alertHosts.length, hostCount, "去重后不应再次调用告警通道");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_alerts").get().n, 1);
	assert.equal(kv.putCalls.length, 0);

	// 管理后台告警列表：D1 新告警 + KV 迁移前旧告警都能看到，按时间倒序，不泄露 token。
	const listRes = await adminRequest(env, "alerts");
	const list = await listRes.json();
	assert.equal(listRes.status, 200, JSON.stringify(list));
	assert.equal(list.alerts.length, 2);
	assert.equal(list.alerts[0].deviceId, DEVICE);
	assert.equal(list.alerts[0].level, "P0");
	assert.equal(list.alerts[1].level, "P2");
	assert.equal(JSON.stringify(list).includes(TOKEN_HASH), false);
});

test("D1 接手迁移前的 cpuStreak：连续高 CPU 第三次仍判 P1，升级待办写 D1 并由 cron 清理", async (t) => {
	t.mock.method(console, "log", () => {});
	let aliyunDown = false;
	t.mock.method(globalThis, "fetch", async (url) => {
		if (aliyunDown) throw new Error("network down");
		if (new URL(String(url)).host.includes("aliyuncs.com")) {
			return new Response(JSON.stringify({ RequestId: "req-test" }), { status: 200, headers: { "content-type": "application/json" } });
		}
		return new Response("{}", { status: 200 });
	});
	const { env, kv, sqlite } = makeEnv({
		kvSeed: deviceSeed({ lastSeenAt: 1797000000000, cpuStreak: 2, lastNetTx: 0, agentVersion: "5.1" }),
		devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }],
	});
	Object.assign(env, {
		ALIYUN_ACCESS_KEY_ID: "test-id",
		ALIYUN_ACCESS_KEY_SECRET: "test-secret",
		ALIYUN_SMS_TEMPLATE_CODE: "SMS_001",
		ALIYUN_VOICE_TEMPLATE_CODE: "TTS_001",
		ALERT_PHONE: "13800000000",
	});

	const res = await report(env, { metrics: { cpu: 95, mem: 10, netTx: 1000, procs: [] } });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.risk.level, "P1", "前两次 cpu>=90 的 streak 必须从 KV 旧记录延续");
	assert.ok(body.risk.codes.includes("high-cpu"));
	assert.equal(kv.putCalls.length, 0);

	const hb = heartbeatRow(sqlite);
	assert.equal(hb.cpu_streak, 3);
	assert.equal(hb.agent_version, "5.1", "未上报版本时应保留迁移前 KV 里的已知版本");
	const day = dayRows(sqlite)[0];
	assert.equal(day.rule_hits, 1);
	assert.equal(day.total_tx, 1000);
	assert.ok(JSON.parse(day.codes_json).includes("high-cpu"));

	const escalation = sqlite.prepare("SELECT * FROM alert_escalations").get();
	assert.ok(escalation, "P1 心跳应在 D1 登记升级待办");
	assert.equal(escalation.title, "[租机告警] " + DEVICE + " 未处理，已升级");
	assert.ok(escalation.due_at > Date.now());
	assert.ok(escalation.expires_at > escalation.due_at);

	// 未到点：不打电话、不删记录。
	let result = await escalateAlerts(env, kv);
	assert.equal(result.checked, 1);
	assert.equal(result.escalated, 0);
	assert.ok(sqlite.prepare("SELECT 1 AS x FROM alert_escalations").get());

	// 到点但短信/语音都失败：保留记录，等下个 cron 重试。
	sqlite.prepare("UPDATE alert_escalations SET due_at = ?").run(Date.now() - 1000);
	aliyunDown = true;
	result = await escalateAlerts(env, kv);
	assert.equal(result.checked, 1);
	assert.equal(result.escalated, 0);
	assert.ok(sqlite.prepare("SELECT 1 AS x FROM alert_escalations").get(), "全失败必须保留升级记录");

	// 恢复后送达：删除记录。
	aliyunDown = false;
	result = await escalateAlerts(env, kv);
	assert.equal(result.escalated, 1);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM alert_escalations").get().n, 0);
	assert.equal(kv.putCalls.length, 0, "D1 告警升级不应写 KV");
	assert.equal(kv.deleteCalls.length, 0);
});

test("D1 离线巡夜：心跳/占用以 D1 为准，确实掉线才告警且只写 D1 去重标记", async (t) => {
	t.mock.method(console, "log", () => {});
	const NOW = 1_800_000_000_000;
	const mails = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		mails.push({ url: String(url), body: init && init.body });
		return new Response("{}", { status: 200 });
	});
	const { env, kv, sqlite } = makeEnv({
		kvSeed: {
			...deviceSeed({ orderId: ORDER_ID, lastSeenAt: NOW - 60 * MIN }),
			"dev:index": JSON.stringify([DEVICE]),
		},
		devices: [{ id: DEVICE, tokenHash: TOKEN_HASH, orderId: ORDER_ID }],
		heartbeats: [{ deviceId: DEVICE, lastSeenAt: NOW - 2 * MIN }],
	});
	env.RESEND_API_KEY = "test";
	env.ALERT_EMAIL = "owner@example.test";

	// D1 心跳新鲜，即使 KV 旧 lastSeenAt 是 60 分钟前，也不应误报。
	let result = await watchOfflineDevices(env, { now: NOW });
	assert.equal(result.ok, true);
	assert.equal(result.checked, 1);
	assert.equal(result.alerted, 0);
	assert.equal(kv.putCalls.length, 0);

	// D1 心跳变旧（45 分钟前），即使 KV lastSeenAt 很新，也按 D1 判掉线。
	sqlite.prepare("UPDATE device_heartbeats SET last_seen_at = ? WHERE device_id = ?").run(NOW - 45 * MIN, DEVICE);
	kv.data.set("dev:" + DEVICE, JSON.stringify({ tokenHash: TOKEN_HASH, orderId: ORDER_ID, lastSeenAt: NOW - 1 * MIN }));
	result = await watchOfflineDevices(env, { now: NOW });
	assert.equal(result.alerted, 1);
	assert.equal(result.offline[0].deviceId, DEVICE);
	assert.equal(result.offline[0].orderId, ORDER_ID);
	assert.equal(result.offline[0].minutes, 45);
	assert.equal(mails.length, 1);
	assert.match(String(mails[0].url), /resend/);
	assert.equal(kv.putCalls.length, 0, "D1 路径的已告警标记应写 D1，不写 KV");
	const marker = sqlite.prepare("SELECT * FROM alert_dedupe WHERE key LIKE 'offline:%'").get();
	assert.ok(marker, "D1 必须有当天已告警标记");

	// 同一天同一台机器只提醒一次。
	result = await watchOfflineDevices(env, { now: NOW + 5 * MIN });
	assert.equal(result.alerted, 0);
	assert.equal(mails.length, 1);
	assert.equal(kv.putCalls.length, 0);
});

test("迁移过渡：D1 尚无心跳行时，后台/预检/配置概览继续读 KV 旧字段", async (t) => {
	t.mock.method(console, "log", () => {});
	const now = Date.now();
	const stale = now - 40 * MIN;
	const { env, kv, sqlite } = makeEnv({
		kvSeed: deviceSeed({
			lastSeenAt: stale,
			metrics: { at: stale, cpu: 23, mem: 42, netTx: 10 },
			risk: { level: "P1" },
			agentVersion: "5.0",
		}),
		devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }],
	});
	await adminEnv(env, kv);
	assert.equal(heartbeatRow(sqlite), null);

	const list = await (await adminRequest(env, "devices")).json();
	const device = list.devices.find((d) => d.deviceId === DEVICE);
	assert.equal(device.online, "offline");
	assert.equal(device.lastSeenAt, stale);
	assert.equal(device.metrics.cpu, 23);
	assert.equal(device.risk.level, "P1");
	assert.equal(device.agentVersion, "5.0");

	const check = await preflight(env, { now });
	const heartbeatItem = check.items.find((item) => item.key === "heartbeat");
	assert.equal(heartbeatItem.status, "warn");
	assert.match(heartbeatItem.detail, new RegExp(DEVICE));

	const configEnv = {
		...env,
		RENT_CONFIG_PASSWORD_HASH: sha256(PASSWORD),
		RENT_CONFIG_SESSION_SECRET: "s".repeat(48),
	};
	const loginRes = await handleRentConfig(new Request("https://x.test/rent/api/config/session", {
		method: "POST",
		headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
		body: JSON.stringify({ password: PASSWORD, deviceId: DEVICE }),
	}), configEnv, "/config/session");
	const session = await loginRes.json();
	const overview = await (await handleRentConfig(new Request("https://x.test/rent/api/config/overview?deviceId=" + DEVICE, {
		headers: { authorization: "Bearer " + session.token },
	}), configEnv, "/config/overview")).json();
	assert.equal(overview.device.heartbeatAt, stale);
	assert.equal(overview.device.heartbeatFresh, false);
	assert.equal(overview.device.agentVersion, "5.0");
});

test("D1 写失败时不回退写 KV（避免拆分脑），请求失败让代理下次重试", async (t) => {
	t.mock.method(console, "log", () => {});
	const { env, kv, sqlite } = makeEnv({
		kvSeed: deviceSeed({ lastSeenAt: 1 }),
		devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }],
		failBatch: true,
	});
	const res = await report(env, { metrics: { cpu: 9, procs: [] }, agentVersion: "5.2" });
	assert.equal(res.status, 503);
	assert.equal(kv.putCalls.length, 0, "D1 失败也不能回退写 KV");
	assert.equal(kv.deleteCalls.length, 0);
	assert.equal(heartbeatRow(sqlite), null);
	assert.equal(JSON.parse(kv.data.get("dev:" + DEVICE)).lastSeenAt, 1);
});

test("D1 鉴权：缺 token / 错 token 拒绝且不写存储；只有 D1 token_hash（KV 无设备记录）也能鉴权", async (t) => {
	t.mock.method(console, "log", () => {});
	const { env, kv, sqlite } = makeEnv({
		kvSeed: deviceSeed(),
		devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }],
	});
	assert.equal((await report(env, { metrics: { cpu: 1 } }, "")).status, 401);
	assert.equal((await report(env, { metrics: { cpu: 1 } }, "b".repeat(64))).status, 401);
	assert.equal(kv.putCalls.length, 0);
	assert.equal(heartbeatRow(sqlite), null);

	// 报名迁移后 D1 是 token 权威：只有 D1 token_hash、KV 没有设备记录（镜像写失败）时仍应能鉴权。
	// 这是 enroll.js 的 D1-only 报名路径；心跳本身仍然零 KV 写。
	const noKv = makeEnv({ devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }] });
	const okRes = await report(noKv.env, { metrics: { cpu: 1 } });
	assert.equal(okRes.status, 200, await okRes.clone().text());
	assert.ok(heartbeatRow(noKv.sqlite), "D1-only 设备心跳应正常写 D1");
	assert.equal(noKv.kv.putCalls.length, 0, "心跳仍零 KV 写");
});

test("D1 去重与 KV 迁移前 ald: 标记兼容：旧窗口内不重复告警", async (t) => {
	t.mock.method(console, "log", () => {});
	let fetchCalls = 0;
	t.mock.method(globalThis, "fetch", async () => { fetchCalls++; return new Response("{}", { status: 200 }); });
	const { env, kv, sqlite } = makeEnv({
		kvSeed: {
			...deviceSeed(),
			["ald:" + DEVICE + ":mining-process"]: "1",
		},
		devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }],
	});
	const res = await report(env, { metrics: { procs: ["xmrig"] } });
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.risk.level, "P0");
	assert.equal(body.alert, null, "迁移前 KV 6 小时窗口内仍应去重");
	assert.equal(fetchCalls, 0);
	assert.equal(kv.putCalls.length, 0);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM device_alerts").get().n, 0);
	assert.ok(sqlite.prepare("SELECT 1 AS x FROM alert_dedupe WHERE key = ?").get("ald:" + DEVICE + ":mining-process"));
});

test("D1 升级待办：scheduleEscalation 写 D1、未到期保留、全失败保留", async (t) => {
	t.mock.method(console, "log", () => {});
	let aliyunDown = true;
	t.mock.method(globalThis, "fetch", async () => {
		if (aliyunDown) throw new Error("network down");
		return new Response(JSON.stringify({ RequestId: "req-test" }), { status: 200, headers: { "content-type": "application/json" } });
	});
	const { env, kv, sqlite } = makeEnv({ devices: [{ id: DEVICE, tokenHash: TOKEN_HASH }] });
	Object.assign(env, {
		ALIYUN_ACCESS_KEY_ID: "test-id",
		ALIYUN_ACCESS_KEY_SECRET: "test-secret",
		ALIYUN_SMS_TEMPLATE_CODE: "SMS_001",
		ALIYUN_VOICE_TEMPLATE_CODE: "TTS_001",
		ALERT_PHONE: "13800000000",
	});
	await scheduleEscalation(env, kv, "[租机告警] " + DEVICE + " 未处理，已升级", ["CPU 连续 3 次上报高于 90%"]);
	assert.equal(kv.putCalls.length, 0, "D1 升级待办不得写 KV");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM alert_escalations").get().n, 1);
	sqlite.prepare("UPDATE alert_escalations SET due_at = ?").run(Date.now() - 1000);

	let result = await escalateAlerts(env, kv);
	assert.equal(result.checked, 1);
	assert.equal(result.escalated, 0);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM alert_escalations").get().n, 1, "短信/语音全失败必须保留");

	aliyunDown = false;
	result = await escalateAlerts(env, kv);
	assert.equal(result.escalated, 1);
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM alert_escalations").get().n, 0);
	assert.equal(kv.putCalls.length, 0);
});
