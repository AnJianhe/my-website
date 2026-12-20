import test from "node:test";
import assert from "node:assert/strict";
import { handleRentConfig, __configTest } from "./config-api.js";

const PASSWORD = "correct-horse-action-test";
const SESSION_SECRET = "y".repeat(48);
const DEVICE = "test-device";

class MemoryKV {
	constructor() { this.data = new Map(); }
	async get(key) { return this.data.has(key) ? this.data.get(key) : null; }
	async put(key, value, options) { this.data.set(key, String(value)); if (options?.expirationTtl) this.ttls = [...(this.ttls || []), [key, options.expirationTtl]]; }
	async delete(key) { this.data.delete(key); }
}

async function setup(extra = {}) {
	const kv = new MemoryKV();
	kv.data.set("dev:" + DEVICE, JSON.stringify({
		tokenHash: "super-secret-device-token-hash",
		orderId: "order-sensitive-123",
		metrics: { at: Date.now(), cpu: 12 },
		agentVersion: "5.1",
	}));
	const hash = await __configTest.sha256Hex(PASSWORD);
	const env = { KV: kv, RENT_CONFIG_PASSWORD_HASH: hash, RENT_CONFIG_SESSION_SECRET: SESSION_SECRET, ...extra };
	const res = await handleRentConfig(new Request("https://x.test/rent/api/config/session", {
		method: "POST",
		headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
		body: JSON.stringify({ password: PASSWORD, deviceId: DEVICE }),
	}), env, "/config/session");
	assert.equal(res.status, 200);
	const session = await res.json();
	return { kv, env, token: session.token };
}

function call(env, method, path, token, body) {
	const headers = {};
	if (token) headers.authorization = "Bearer " + token;
	if (body !== undefined) headers["content-type"] = "application/json";
	return handleRentConfig(new Request("https://x.test/rent/api" + path, {
		method,
		headers,
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	}), env, path.split("?")[0]);
}

async function create(env, token, type) {
	const res = await call(env, "POST", "/config/actions", token, { deviceId: DEVICE, type });
	return { res, body: await res.json() };
}

test("动作队列未登录不可读写，未知类型被拒绝", async () => {
	const { env } = await setup();
	assert.equal((await call(env, "GET", "/config/actions?deviceId=" + DEVICE, null)).status, 401);
	assert.equal((await call(env, "POST", "/config/actions", null, { deviceId: DEVICE, type: "refresh_report" })).status, 401);
	const { env: authedEnv, token } = await setup();
	const bad = await create(authedEnv, token, "shell_exec");
	assert.equal(bad.res.status, 400);
	assert.equal(bad.body.ok, false);
});

test("refresh_report 是安全动作：创建即排队，可回传成功结果，重复上报幂等", async () => {
	const { kv, env, token } = await setup();
	const { res, body } = await create(env, token, "refresh_report");
	assert.equal(res.status, 200);
	assert.equal(body.action.status, "queued");
	assert.equal(body.action.sensitive, false);
	assert.equal(body.action.confirmHint, undefined);
	const actionId = body.action.id;
	const list = await (await call(env, "GET", "/config/actions?deviceId=" + DEVICE, token)).json();
	assert.equal(list.actions.length, 1);
	assert.equal(list.actions[0].id, actionId);
	const dup = await create(env, token, "refresh_report");
	assert.equal(dup.res.status, 409);
	const done = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId, status: "succeeded", code: "report_ok", exitCode: 0 });
	assert.equal(done.status, 200);
	const doneBody = await done.json();
	assert.equal(doneBody.action.status, "succeeded");
	assert.equal(doneBody.action.result.code, "report_ok");
	// 重试同一结果：返回已有终态，不覆盖。
	const retry = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId, status: "failed", code: "report_failed", exitCode: 1 });
	assert.equal(retry.status, 200);
	const retryBody = await retry.json();
	assert.equal(retryBody.duplicate, true);
	assert.equal(retryBody.action.status, "succeeded");
	assert.equal(retryBody.action.result.code, "report_ok");
	const audits = [...kv.data.entries()].filter(([key]) => key.startsWith("cfg:audit:" + DEVICE + ":")).map(([, value]) => JSON.parse(value));
	assert.ok(audits.some((a) => a.event === "action_requested" && a.actionId === actionId));
	assert.ok(audits.some((a) => a.event === "action_finished" && a.status === "succeeded"));
	assert.ok(!JSON.stringify(audits).includes("super-secret-device-token-hash"));
	assert.ok(!JSON.stringify(audits).includes("order-sensitive-123"));
});

test("cleanup_user_data 是破坏性动作：先 pending，未确认不能回传结果，口令错误不能批准", async () => {
	const { env, token } = await setup();
	const { res, body } = await create(env, token, "cleanup_user_data");
	assert.equal(res.status, 200);
	assert.equal(body.action.status, "pending");
	assert.equal(body.action.sensitive, true);
	assert.equal(body.action.confirmHint, "CLEANUP_USER_DATA");
	const id = body.action.id;
	const early = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: id, status: "succeeded", code: "cleanup_ok", exitCode: 0 });
	assert.equal(early.status, 409);
	const wrong = await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: id, confirmation: "cleanup_user_data" });
	assert.equal(wrong.status, 400);
	let list = await (await call(env, "GET", "/config/actions?deviceId=" + DEVICE, token)).json();
	assert.equal(list.actions[0].status, "pending");
	const ok = await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: id, confirmation: "CLEANUP_USER_DATA" });
	assert.equal(ok.status, 200);
	const confirmed = await ok.json();
	assert.equal(confirmed.action.status, "queued");
	assert.ok(confirmed.action.confirmedAt > 0);
	assert.equal(confirmed.action.confirmHint, undefined);
	list = await (await call(env, "GET", "/config/actions?deviceId=" + DEVICE, token)).json();
	assert.equal(list.actions[0].status, "queued");
	assert.equal(list.actions[0].confirmHint, undefined);
	const done = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: id, status: "succeeded", code: "cleanup_ok", exitCode: 0, count: 7 });
	assert.equal(done.status, 200);
	const doneBody = await done.json();
	assert.equal(doneBody.action.result.count, 7);
});

test("确认口令和明文不会写进 KV、列表或审计", async () => {
	const { kv, env, token } = await setup();
	const { body } = await create(env, token, "cleanup_user_data");
	await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: body.action.id, confirmation: "CLEANUP_USER_DATA" });
	await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: body.action.id, status: "failed", code: "cleanup_failed", exitCode: 1 });
	const stored = [...kv.data.entries()].filter(([key]) => key.startsWith("cfg:actions:") || key.startsWith("cfg:audit:")).map(([, value]) => value).join("\n");
	assert.ok(!stored.includes("CLEANUP_USER_DATA"));
	assert.ok(!stored.includes(PASSWORD));
	assert.ok(!stored.includes(token));
	assert.ok(!stored.includes("super-secret-device-token-hash"));
	const list = await (await call(env, "GET", "/config/actions?deviceId=" + DEVICE, token)).json();
	assert.ok(!JSON.stringify(list).includes("CLEANUP_USER_DATA"));
	assert.ok(!JSON.stringify(list).includes("super-secret-device-token-hash"));
	assert.ok(!JSON.stringify(list).includes("order-sensitive-123"));
});

test("reinstall_tools 走同一 pending → confirm → queued 闸门，并记录未接入的失败结果", async () => {
	const { env, token } = await setup();
	const { body } = await create(env, token, "reinstall_tools");
	assert.equal(body.action.status, "pending");
	assert.equal(body.action.confirmHint, "REINSTALL_TOOLS");
	const wrong = await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: body.action.id, confirmation: "CLEANUP_USER_DATA" });
	assert.equal(wrong.status, 400);
	const ok = await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: body.action.id, confirmation: "REINSTALL_TOOLS" });
	assert.equal(ok.status, 200);
	const done = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: body.action.id, status: "failed", code: "not_implemented" });
	assert.equal(done.status, 200);
	const doneBody = await done.json();
	assert.equal(doneBody.action.status, "failed");
	assert.equal(doneBody.action.result.code, "not_implemented");
});

test("取消动作：pending/queued 可取消，取消后不能再确认或执行；终态重复取消幂等", async () => {
	const { env, token } = await setup();
	const pending = await create(env, token, "cleanup_user_data");
	const cancel1 = await call(env, "POST", "/config/actions/cancel", token, { deviceId: DEVICE, actionId: pending.body.action.id });
	assert.equal(cancel1.status, 200);
	assert.equal((await cancel1.json()).action.status, "cancelled");
	assert.equal((await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: pending.body.action.id, confirmation: "CLEANUP_USER_DATA" })).status, 409);
	const lateResult = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: pending.body.action.id, status: "succeeded", code: "cleanup_ok" });
	assert.equal(lateResult.status, 200);
	const lateResultBody = await lateResult.json();
	assert.equal(lateResultBody.duplicate, true);
	assert.equal(lateResultBody.action.status, "cancelled");
	const cancelAgain = await call(env, "POST", "/config/actions/cancel", token, { deviceId: DEVICE, actionId: pending.body.action.id });
	assert.equal(cancelAgain.status, 200);
	assert.equal((await cancelAgain.json()).duplicate, true);
	// 取消后可以重新发起同类动作。
	const queued = await create(env, token, "cleanup_preview");
	assert.equal(queued.res.status, 200);
	assert.equal(queued.body.action.status, "queued");
	const cancel2 = await call(env, "POST", "/config/actions/cancel", token, { deviceId: DEVICE, actionId: queued.body.action.id });
	assert.equal((await cancel2.json()).action.status, "cancelled");
});

test("过期动作不能再确认或被列出为待执行；已排队后迟到的结果仍会被记录", async () => {
	const { env, token } = await setup();
	const realNow = Date.now;
	let now = realNow();
	try {
		Date.now = () => now;
		const sensitive = await create(env, token, "cleanup_user_data");
		const stale = await create(env, token, "refresh_report");
		assert.equal(sensitive.res.status, 200);
		assert.equal(stale.res.status, 200);
		now += 6 * 60 * 1000; // 超过安全动作 5 分钟 TTL，未超过敏感动作 10 分钟 TTL
		const late = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: stale.body.action.id, status: "succeeded", code: "report_ok", exitCode: 0 });
		assert.equal(late.status, 200);
		assert.equal((await late.json()).action.status, "succeeded");
		now += 5 * 60 * 1000; // 敏感动作也过期
		const list = await (await call(env, "GET", "/config/actions?deviceId=" + DEVICE, token)).json();
		const expired = list.actions.find((a) => a.id === sensitive.body.action.id);
		assert.equal(expired.status, "expired");
		const confirmLate = await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: sensitive.body.action.id, confirmation: "CLEANUP_USER_DATA" });
		assert.equal(confirmLate.status, 409);
		const again = await create(env, token, "cleanup_user_data");
		assert.equal(again.res.status, 200);
		assert.notEqual(again.body.action.id, sensitive.body.action.id);
	} finally { Date.now = realNow; }
});

test("结果与取消请求的参数校验，以及动作存储上限", async () => {
	const { env, token } = await setup();
	const { body } = await create(env, token, "refresh_report");
	const id = body.action.id;
	for (const bad of [
		{ status: "queued", code: "x" },
		{ status: "succeeded", code: "Bad Code!" },
		{ status: "succeeded", code: "report_ok", exitCode: 999 },
		{ status: "succeeded", code: "report_ok", count: -1 },
	]) {
		const res = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: id, ...bad });
		assert.equal(res.status, 400);
	}
	assert.equal((await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: "00000000-0000-4000-8000-000000000000", status: "succeeded", code: "report_ok" })).status, 404);
	assert.equal((await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: "not-a-uuid", status: "succeeded", code: "report_ok" })).status, 400);
	// 结束最初那条动作，避免后续创建被同类活跃动作去重规则挡住。
	assert.equal((await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: id, status: "failed", code: "report_failed", exitCode: 1 })).status, 200);
	// 生成 24 个已结束动作，存储只保留最近 20 条；活跃动作不会被裁掉。
	for (let i = 0; i < 24; i++) {
		const made = await create(env, token, "refresh_report");
		assert.equal(made.res.status, 200);
		const done = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: made.body.action.id, status: "failed", code: "report_failed", exitCode: 1 });
		assert.equal(done.status, 200);
	}
	const active = await create(env, token, "cleanup_user_data");
	assert.equal(active.res.status, 200);
	const list = await (await call(env, "GET", "/config/actions?deviceId=" + DEVICE, token)).json();
	assert.ok(list.actions.length <= 20);
	assert.equal(list.actions.length, 20);
	assert.equal(list.actions[0].id, active.body.action.id);
	assert.equal(list.actions[0].status, "pending");
});

test("reinstall_tools 支持最小 selection：缺省全部 AI 工具，自定义去重排序，非法选择 400", async () => {
	const { kv, env, token } = await setup();
	const def = await create(env, token, "reinstall_tools");
	assert.equal(def.res.status, 200);
	assert.deepEqual(def.body.action.selection, ["dsh", "codex", "claude", "antigravity"]);
	// 结束默认动作，避免同类去重。
	assert.equal((await call(env, "POST", "/config/actions/cancel", token, { deviceId: DEVICE, actionId: def.body.action.id })).status, 200);

	const pick = await call(env, "POST", "/config/actions", token, { deviceId: DEVICE, type: "reinstall_tools", selection: ["codex", "dsh", "codex"] });
	assert.equal(pick.status, 200);
	const picked = await pick.json();
	assert.deepEqual(picked.action.selection, ["dsh", "codex"]);
	assert.equal(picked.action.status, "pending");
	const confirm = await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: picked.action.id, confirmation: "REINSTALL_TOOLS" });
	assert.equal(confirm.status, 200);
	const list = await (await call(env, "GET", "/config/actions?deviceId=" + DEVICE, token)).json();
	const listed = list.actions.find((a) => a.id === picked.action.id);
	assert.deepEqual(listed.selection, ["dsh", "codex"]);

	for (const bad of [[], ["shell"], ["dsh", 1], "dsh", ["dsh", "dsh", "codex", "claude", "antigravity"]]) {
		const res = await call(env, "POST", "/config/actions", token, { deviceId: DEVICE, type: "reinstall_tools", selection: bad });
		assert.equal(res.status, 400, JSON.stringify(bad));
	}
	// 同类活跃动作去重优先于其它校验之外的创建；先用一个未结束的 refresh_report 验证 selection 不被其它类型接受。
	const refresh = await create(env, token, "refresh_report");
	assert.equal(refresh.res.status, 200);
	const wrongType = await call(env, "POST", "/config/actions", token, { deviceId: DEVICE, type: "refresh_report", selection: ["dsh"] });
	assert.equal(wrongType.status, 400);
	// 审计只记录 selection 元数据，不含口令/密码/token。
	const audits = [...kv.data.entries()].filter(([key]) => key.startsWith("cfg:audit:" + DEVICE + ":")).map(([, value]) => JSON.parse(value));
	const requested = audits.find((a) => a.event === "action_requested" && a.actionId === picked.action.id);
	assert.deepEqual(requested.selection, ["dsh", "codex"]);
	assert.ok(!JSON.stringify(audits).includes(PASSWORD));
	assert.ok(!JSON.stringify(audits).includes(token));
	assert.ok(!JSON.stringify(audits).includes("super-secret-device-token-hash"));
});

test("旧 reinstall_tools 动作（无 selection 字段）仍可读取并默认全部 AI 工具", async () => {
	const { kv, env, token } = await setup();
	const id = "11111111-1111-4111-8111-111111111111";
	kv.data.set("cfg:actions:" + DEVICE, JSON.stringify({ items: [{
		id, type: "reinstall_tools", status: "pending", createdAt: Date.now(), expiresAt: Date.now() + 600000,
	}] }));
	const list = await (await call(env, "GET", "/config/actions?deviceId=" + DEVICE, token)).json();
	assert.equal(list.actions.length, 1);
	assert.equal(list.actions[0].id, id);
	assert.deepEqual(list.actions[0].selection, ["dsh", "codex", "claude", "antigravity"]);
});

test("factory_reset 是独立破坏性动作：需 FACTORY_RESET_FROM_ZERO 口令，pending 不可执行，结果只记元数据", async () => {
	const { kv, env, token } = await setup();
	const { res, body } = await create(env, token, "factory_reset");
	assert.equal(res.status, 200);
	assert.equal(body.action.type, "factory_reset");
	assert.equal(body.action.status, "pending");
	assert.equal(body.action.sensitive, true);
	assert.equal(body.action.confirmHint, "FACTORY_RESET_FROM_ZERO");
	const id = body.action.id;
	const early = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: id, status: "succeeded", code: "factory_reset_ok" });
	assert.equal(early.status, 409);
	const wrong = await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: id, confirmation: "CLEANUP_USER_DATA" });
	assert.equal(wrong.status, 400);
	const ok = await call(env, "POST", "/config/actions/confirm", token, { deviceId: DEVICE, actionId: id, confirmation: "FACTORY_RESET_FROM_ZERO" });
	assert.equal(ok.status, 200);
	assert.equal((await ok.json()).action.status, "queued");
	const dup = await create(env, token, "factory_reset");
	assert.equal(dup.res.status, 409);
	const done = await call(env, "POST", "/config/actions/result", token, { deviceId: DEVICE, actionId: id, status: "succeeded", code: "factory_reset_ok", count: 3 });
	assert.equal(done.status, 200);
	const doneBody = await done.json();
	assert.equal(doneBody.action.status, "succeeded");
	assert.equal(doneBody.action.result.code, "factory_reset_ok");
	assert.equal(doneBody.action.result.count, 3);
	const audits = [...kv.data.entries()].filter(([key]) => key.startsWith("cfg:audit:" + DEVICE + ":")).map(([, value]) => value).join("\n");
	assert.ok(audits.includes("factory_reset"));
	assert.ok(!audits.includes("FACTORY_RESET_FROM_ZERO"));
	assert.ok(!audits.includes(PASSWORD));
	assert.ok(!audits.includes("super-secret-device-token-hash"));
});
