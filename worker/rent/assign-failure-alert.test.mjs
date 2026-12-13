import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentAdmin } from "./admin.js";

// 确认到账后自动分配失败（最常见原因：没有「已验收就绪」的空闲机器）时，
// 这一单已经收钱了、却没机器。以前只有页面响应里一句话，关掉页面就没人记得。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const DEVICE = "mac601";

function makeEnv(deploymentStatus) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, updated_at) VALUES (?, ?, '', 0)").run(DEVICE, deploymentStatus);
	const db = {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() { const info = sqlite.prepare(sql).run(...stmt.params); return { success: true, meta: { changes: Number(info.changes) } }; },
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try { const out = []; for (const s of statements) out.push(await s.run()); sqlite.exec("COMMIT"); return out; } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
		},
	};
	const data = new Map([
		["s:test", JSON.stringify({ user: "admin", exp: Date.now() + 600000 })],
		["u:admin", JSON.stringify({ name: "admin", role: "admin" })],
		["ord:" + ORDER, JSON.stringify({
			id: ORDER, name: "客户", contact: "微信", email: "buyer@example.test",
			status: "reserved", amount: 1460, months: 1, planName: "Claude Max · 1 个月",
		})],
		["dev:" + DEVICE, JSON.stringify({ tokenHash: "h", orderId: "" })],
	]);
	const kv = {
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
	return { env: { STATS: kv, KV: kv, RENT_DB: db, RESEND_API_KEY: "test", ALERT_EMAIL: "owner@example.test" }, kv };
}

const confirmPaid = (env) => handleRentAdmin(new Request("https://example.com/api/admin/rent/paid", {
	method: "POST",
	headers: { cookie: "sid=test", origin: "https://example.com", "content-type": "application/json" },
	body: JSON.stringify({ id: ORDER, status: "paid" }),
}), env);

test("没有已验收就绪的机器：记到账、退回人工，并主动告警", async (t) => {
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		sent.push(String(init && init.body));
		return new Response("{}", { status: 200 });
	});
	t.mock.method(console, "log", () => {});

	const { env, kv } = makeEnv("pending_deployment");
	const res = await confirmPaid(env);
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.autoDelivered, false);
	assert.equal(body.deliveryStarted, false);
	assert.equal(body.manualActionRequired, true);
	assert.match(body.message, /没能自动分配设备/);
	// 订单仍然是已到账（钱不能白收也不该退回），但没有设备
	const order = JSON.parse(kv.data.get("ord:" + ORDER));
	assert.equal(order.status, "paid");
	assert.equal(order.deviceId || "", "");
	// 告警必须发出去，且内容里带订单号与原因（这里还会有一封给客户的状态邮件，所以按内容挑）
	const alert = sent.find((payload) => /分配失败/.test(payload));
	assert.ok(alert, "应该发一封「分配失败」的告警邮件，实际发出：" + sent.length + " 封");
	assert.match(alert, new RegExp(ORDER));
	assert.match(alert, /已验收就绪/);
});

test("有已验收就绪的机器：正常自动分配，不告警", async (t) => {
	const sent = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		sent.push(String(init && init.body));
		return new Response("{}", { status: 200 });
	});
	t.mock.method(console, "log", () => {});

	const { env } = makeEnv("ready");
	const body = await (await confirmPaid(env)).json();
	assert.equal(body.ok, true);
	assert.equal(body.autoDelivered, true);
	assert.equal(body.deviceId, DEVICE);
	assert.equal(sent.some((payload) => /分配失败/.test(payload)), false, "分配成功不该发失败告警");
});
