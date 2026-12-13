import test from "node:test";
import assert from "node:assert/strict";
import { dispatchAlert } from "./alert.js";
import { OWNER_EMAIL } from "./notify.js";

// 线上只配了 RESEND_API_KEY / MAIL_FROM / STATS_TOKEN，没有 ALERT_EMAIL。
// 如果 dispatchAlert 只在 env.ALERT_EMAIL 存在时才发信，那所有告警（掉线、分配失败、到期回收）
// 都是「写好了但没人收」——等于没告警。
test("没配 ALERT_EMAIL 时，告警邮件兜底发给老板邮箱", async (t) => {
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		sent.push({ url: String(url), body: JSON.parse(init.body) });
		return new Response("{}", { status: 200 });
	});
	const env = { RESEND_API_KEY: "test" };
	const result = await dispatchAlert(env, "P2", "[测试] 掉线告警", ["机器 mac601 没心跳"]);
	assert.equal(result.mail, true, "邮件通道应当真的发出去");
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].body.to, [OWNER_EMAIL]);
	assert.match(sent[0].body.subject, /掉线告警/);
	assert.equal(sent[0].body.reply_to, undefined, "告警邮件不需要 reply_to");
});

test("显式配了 ALERT_EMAIL 时用它，不被兜底覆盖", async (t) => {
	const sent = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		sent.push(JSON.parse(init.body));
		return new Response("{}", { status: 200 });
	});
	await dispatchAlert({ RESEND_API_KEY: "test", ALERT_EMAIL: "ops@example.test" }, "P1", "[测试] X", ["y"]);
	assert.deepEqual(sent[0].to, ["ops@example.test"]);
});

test("没有发信凭据时安静跳过，不抛错（告警失败不能影响主流程）", async (t) => {
	t.mock.method(globalThis, "fetch", async () => {
		throw new Error("不该发请求");
	});
	const result = await dispatchAlert({}, "P1", "[测试] X", ["y"]);
	assert.equal(result.mail, false);
});
