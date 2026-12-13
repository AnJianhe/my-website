import test from "node:test";
import assert from "node:assert/strict";

import { depositFor, handleRentApi } from "./index.js";
import { evaluateMetrics, recordMetrics } from "./monitor.js";

// ---------- 极简 KV 模拟 ----------
function mockKv(entries = []) {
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
			return {
				keys: keys.slice(start, end).map((name) => ({ name })),
				list_complete: end === keys.length,
				cursor: String(end),
			};
		},
	};
}

function req(env, path, init) {
	return handleRentApi(new Request("https://x.test/rent/api" + path, init), env);
}
function post(env, path, body) {
	return req(env, path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

const BASE_ORDER = {
	name: "测试客户",
	contact: "13800138000",
	email: "test@example.com",
	platform: "none",
	tier: "",
	months: 1,
	startDate: "2026-12-20",
};

// ---------- 下单校验 ----------

test("下单必须带邮箱，不带或格式不对都返回 400", async () => {
	const env = { KV: mockKv() };
	const noEmail = { ...BASE_ORDER };
	delete noEmail.email;
	assert.equal((await post(env, "/order", noEmail)).status, 400);

	const badEmail = { ...BASE_ORDER, email: "not-an-email" };
	assert.equal((await post(env, "/order", badEmail)).status, 400);

	const ok = await post(env, "/order", BASE_ORDER);
	assert.equal(ok.status, 200);
	const data = await ok.json();
	assert.match(data.orderNo, /^[a-f0-9]{16}$/);
});

test("下单会写入条款版本与同意时间，作为已同意的留痕", async () => {
	const kv = mockKv();
	const env = { KV: kv };
	const res = await post(env, "/order", BASE_ORDER);
	const { orderNo } = await res.json();
	const order = JSON.parse(kv.data.get("ord:" + orderNo));
	assert.ok(order.termsVersion, "应记录 termsVersion");
	assert.ok(Number(order.agreedAt) > 0, "应记录 agreedAt");
});

// ---------- 定金上限 ----------

test("定金按订单金额 20% 封顶，小单用 20%、大单取 199 上限", () => {
	assert.equal(depositFor(899), 179, "899 × 20% = 179.8，取 179");
	assert.equal(depositFor(2599), 199, "2599 的 20% 远超 199，取上限");
	assert.equal(depositFor(9999), 199);
	assert.equal(depositFor(300), 60, "小额按 20%");
	assert.equal(depositFor(200), 0, "低于 50 不收定金");
	assert.equal(depositFor(0), 0);
});

test("订单查询接口返回的定金不超过订单金额的 20%", async () => {
	const kv = mockKv();
	const env = { KV: kv };
	const res = await post(env, "/order", { ...BASE_ORDER, months: 1 });
	const { orderNo } = await res.json();
	const detail = await (await req(env, "/order?no=" + orderNo)).json();
	assert.ok(detail.deposit <= Math.floor(detail.amount * 0.2) + 0, "定金不能超过 20%");
});

// ---------- 订单查询与凭据 ----------

test("订单查询返回进度条需要的字段，但邮箱不对不返回连接凭据", async () => {
	const kv = mockKv();
	const env = { KV: kv };
	const res = await post(env, "/order", BASE_ORDER);
	const { orderNo } = await res.json();

	// 模拟已交付并上报了 UU 凭据
	const order = JSON.parse(kv.data.get("ord:" + orderNo));
	order.status = "paid";
	order.paidAt = Date.now();
	order.deliveredAt = Date.now();
	order.expiresAt = Date.now() + 30 * 86400000;
	order.deviceId = "mini-01";
	order.uuCode = "CODE123";
	order.uuPass = "PASS456";
	kv.data.set("ord:" + orderNo, JSON.stringify(order));

	const wrong = await (await req(env, "/order?no=" + orderNo + "&email=someone@else.com")).json();
	assert.equal(wrong.ok, true);
	assert.equal(wrong.uuCode, undefined, "邮箱不匹配不能看到凭据");
	assert.equal(wrong.hasCredential, true, "应提示凭据已生成");
	assert.ok(wrong.expiresAt > 0, "应返回到期时间给倒计时用");
	assert.ok(wrong.deliveredAt > 0);

	const right = await (await req(env, "/order?no=" + orderNo + "&email=test@example.com")).json();
	assert.equal(right.uuCode, undefined, "邮箱匹配也不能证明邮箱所有权，不应返回设备码");
	assert.equal(right.uuPass, undefined, "公开接口不应返回验证码");
});

test("邮箱找回只发信不返数据：接口不回订单号，非法邮箱被拒", async () => {
	const order = { ...BASE_ORDER, id: "abcdefabcdefabcd", email: "test@example.com", status: "reserved" };
	const kv = mockKv([["ord:" + order.id, JSON.stringify(order)]]);
	const res = await post({ KV: kv }, "/order/find", { email: "test@example.com" });
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.ok, true);
	assert.match(body.message, /已发到该邮箱/);
	assert.equal(body.orders, undefined, "接口不应回订单列表");
	assert.equal(body.orderNo, undefined);
	const none = await post({ KV: kv }, "/order/find", { email: "nobody@example.test" });
	assert.equal(none.status, 200);
	assert.equal((await none.json()).orders, undefined);
	for (const email of ["", "not-an-email", "a@b"]) {
		assert.equal((await post({ KV: kv }, "/order/find", { email })).status, 400);
	}
});

// ---------- 备份服务降级 ----------

test("备份创建：没有邮箱票据一律 401，不签发凭据", async () => {
	const order = { ...BASE_ORDER, id: "0123456789abcdef", email: "test@example.com", status: "paid" };
	const env = { KV: mockKv([["ord:" + order.id, JSON.stringify(order)]]) };
	for (const body of [{ orderId: order.id }, { orderId: order.id, ticket: "ab".repeat(16) }]) {
		const res = await post(env, "/backup/create", body);
		assert.equal(res.status, 401);
		const data = await res.json();
		assert.equal(data.ok, false);
		assert.equal(data.password, undefined);
		assert.equal(data.downloadToken, undefined);
	}
});

test("备份创建：票据有效但没绑定 R2 时返回 503，不抛错", async () => {
	const order = { ...BASE_ORDER, id: "0123456789abcdef", email: "test@example.com", status: "paid" };
	const ticket = "ab".repeat(16);
	const sha = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((v) => v.toString(16).padStart(2, "0")).join("");
	const env = { KV: mockKv([
		["ord:" + order.id, JSON.stringify(order)],
		["tkt-v2:" + order.id, JSON.stringify({ hash: await sha(ticket), emailHash: await sha(order.email), exp: Date.now() + 600000 })],
	]) };
	const res = await post(env, "/backup/create", { orderId: order.id, ticket });
	assert.equal(res.status, 503);
	const data = await res.json();
	assert.equal(data.ok, false);
	assert.match(data.error, /暂未开通|联系客服/);
});

// ---------- 异常识别规则 ----------

test("挖矿进程直接判定 P0", () => {
	const v = evaluateMetrics({ cpu: 20, procs: ["xmrig"] }, null);
	assert.equal(v.level, "P0");
	assert.ok(v.codes.includes("mining-process"));
});

test("扫描工具与大量对外连接判定 P0", () => {
	assert.equal(evaluateMetrics({ connOut: 5, procs: ["nmap"] }, null).level, "P0");
	const mass = evaluateMetrics({ connOut: 900, procs: [] }, null);
	assert.equal(mass.level, "P0");
	assert.ok(mass.codes.includes("mass-outbound"));
});

test("CPU 连续三次高于 90% 才判 P1，避免编译误报", () => {
	let prev = null;
	const seq = [];
	for (let i = 0; i < 3; i++) {
		const v = evaluateMetrics({ cpu: 95, procs: [] }, prev);
		seq.push(v.level);
		prev = { cpuStreak: v.cpuStreak };
	}
	assert.deepEqual(seq, ["ok", "ok", "P1"]);
});

test("上行流量超 20GB 判 P1，正常使用不报", () => {
	const GB = 1024 * 1024 * 1024;
	assert.equal(evaluateMetrics({ netTx: 25 * GB, procs: [] }, null).level, "P1");
	assert.equal(evaluateMetrics({ netTx: 3 * GB, cpu: 30, procs: [] }, null).level, "ok");
});

test("recordMetrics 把指标与风险写进设备记录", async () => {
	const kv = mockKv([["dev:mini-01", JSON.stringify({ tokenHash: "x", orderId: "" })]]);
	const out = await recordMetrics(kv, "mini-01", { cpu: 10, procs: ["xmrig"] });
	assert.equal(out.alert.level, "P0");
	const rec = JSON.parse(kv.data.get("dev:mini-01"));
	assert.equal(rec.risk.level, "P0");
	assert.equal(rec.metrics.cpu, 10);
});

test("recordMetrics 同时写每日摘要，供事后追溯", async () => {
	const kv = mockKv([["dev:mini-01", JSON.stringify({ tokenHash: "x", orderId: "" })]]);
	await recordMetrics(kv, "mini-01", { cpu: 50, netTx: 1000, procs: ["node"] });
	await recordMetrics(kv, "mini-01", { cpu: 95, netTx: 4000, procs: ["node"] });

	const dayKeys = [...kv.data.keys()].filter((k) => k.startsWith("met:mini-01:"));
	assert.equal(dayKeys.length, 1, "每天只写一条摘要");
	const day = JSON.parse(kv.data.get(dayKeys[0]));
	assert.equal(day.reports, 2);
	assert.equal(day.maxCpu, 95, "取当日最高 CPU");
	assert.equal(day.totalTx, 4000, "累计上行取差值");
	assert.deepEqual(day.codes, [], "没触发规则时不记进程快照");
});

test("触发规则时每日摘要记录命中的规则码", async () => {
	const kv = mockKv([["dev:mini-01", JSON.stringify({ tokenHash: "x", orderId: "" })]]);
	await recordMetrics(kv, "mini-01", { cpu: 10, procs: ["nmap"] });
	const dayKey = [...kv.data.keys()].find((k) => k.startsWith("met:mini-01:"));
	const day = JSON.parse(kv.data.get(dayKey));
	assert.equal(day.ruleHits, 1);
	assert.ok(day.codes.includes("attack-tool"));
	assert.ok(day.procs.includes("nmap"), "命中规则时记进程名");
});
