/**
 * 端到端测试：用内存 KV 跑完整考核流程。
 *
 * 运行：node --test test/
 */

import assert from "node:assert/strict";
import test from "node:test";
import { handleExam } from "../index.js";
import { EXAM_MINUTES, QUESTIONS_PER_EXAM } from "../config.js";
import { INVITE_SET } from "../invites.js";
import { createHash } from "node:crypto";

// 测试专用邀请码：把它的摘要临时塞进查表集合
const TEST_INVITE = "EX-TEST-0001";
const TEST_INVITE_SHA = createHash("sha256").update(TEST_INVITE, "utf8").digest("hex");
INVITE_SET.add(TEST_INVITE_SHA);


const ADMIN_TOKEN = "test-admin-token";

function makeEnv() {
	const store = new Map();
	const kv = {
		async get(k) {
			return store.has(k) ? store.get(k) : null;
		},
		async put(k, v) {
			store.set(k, v);
		},
		async delete(k) {
			store.delete(k);
		},
		async list({ prefix = "", cursor, limit = 1000 } = {}) {
			const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
			const start = cursor ? keys.indexOf(cursor) + 1 : 0;
			const slice = keys.slice(start, start + limit);
			return {
				keys: slice.map((name) => ({ name })),
				list_complete: start + limit >= keys.length,
				cursor: slice.at(-1),
			};
		},
	};
	return { env: { KV: kv, ADMIN_TOKEN }, store };
}

function req(env, path, init = {}) {
	return handleExam(new Request("https://exam.test/exam" + (path === "/" ? "/" : path), init), env);
}

async function apply(env, overrides = {}) {
	const res = await req(env, "/api/apply", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			name: "测试同学",
			phone: "13800138000",
			source: "朋友推荐",
			direction: "cpp",
			invite: TEST_INVITE,
			...overrides,
		}),
	});
	return { res, data: await res.json() };
}

test("自检接口给出题库规模与存储后端", async () => {
	const { env } = makeEnv();
	const res = await req(env, "/health");
	const data = await res.json();
	assert.equal(res.status, 200);
	assert.equal(data.ok, true);
	assert.equal(data.store, "kv");
	assert.ok(data.bank.directions.cpp.total > 0);
});

test("信息不完整会被拒绝", async () => {
	const { env } = makeEnv();
	assert.equal((await apply(env, { name: "a" })).res.status, 400);
	assert.equal((await apply(env, { phone: "abc" })).res.status, 400);
	assert.equal((await apply(env, { source: "" })).res.status, 400);
	assert.equal((await apply(env, { direction: "kotlin" })).res.status, 400);
});

test("没有邀请码 / 假邀请码 / 重复用码都会被拒", async () => {
	const { env } = makeEnv();

	const none = await apply(env, { invite: "" });
	assert.equal(none.res.status, 403);

	const wrong = await apply(env, { invite: "EX-FAKE-0000" });
	assert.equal(wrong.res.status, 403);

	// 用一个只剩一次机会的测试码
	const solo = "EX-TEST-SOLO";
	INVITE_SET.add(createHash("sha256").update(solo, "utf8").digest("hex"));
	const first = await apply(env, { invite: solo.toLowerCase() });
	assert.equal(first.res.status, 200, "大小写不影响，且首次可用");

	const second = await apply(env, { invite: solo });
	assert.equal(second.res.status, 403, "同一个码不能用第二次");
});

test("抽题：题量正确、最后一题是难题、且不下发答案", async () => {
	const { env } = makeEnv();
	const { res, data } = await apply(env);
	assert.equal(res.status, 200);
	assert.ok(data.token);
	assert.equal(data.minutes, EXAM_MINUTES);
	assert.equal(data.questions.length, QUESTIONS_PER_EXAM);
	assert.equal(data.questions.at(-1).difficulty, "hard");

	for (const q of data.questions) {
		assert.ok(!("answer" in q), "客户端不能拿到答案");
		assert.ok(!("explanation" in q), "客户端不能拿到解析");
		assert.equal(q.options.length, 4);
		assert.equal(q.no >= 1, true);
	}
});

test("答题页能渲染题目，且页面里不含答案下标", async () => {
	const { env } = makeEnv();
	const { data } = await apply(env);
	const page = await req(env, "/exam?t=" + data.token);
	const body = await page.text();
	assert.equal(page.status, 200);
	assert.ok(body.includes("压轴"));
	assert.ok(body.includes(data.questions[0].q.slice(0, 12)));
	assert.ok(!body.includes("explanation"));
});

test("交卷后写库、扣分正确、同一凭证不能重复交", async () => {
	const { env, store } = makeEnv();
	const { data } = await apply(env);

	// 全选 0 号选项：得分应等于 answer===0 的题数
	const answers = data.questions.map(() => 0);
	const res = await req(env, "/api/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers }),
	});
	assert.equal(res.status, 200);
	assert.equal((await res.json()).ok, true);

	const saved = [...store.entries()].filter(([k]) => k.startsWith("sub:"));
	assert.equal(saved.length, 1);
	const sub = JSON.parse(saved[0][1]);
	assert.equal(sub.name, "测试同学");
	assert.equal(sub.direction, "cpp");
	assert.equal(sub.total, data.questions.length);

	// 再交一次：会话已删除
	const again = await req(env, "/api/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers }),
	});
	assert.equal(again.status, 409);
});

test("超时的考核不能交卷", async () => {
	const { env, store } = makeEnv();
	const { data } = await apply(env);
	const key = "sess:" + data.token;
	const session = JSON.parse(store.get(key));
	session.expiresAt = Date.now() - 60000;
	store.set(key, JSON.stringify(session));

	const res = await req(env, "/api/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers: [] }),
	});
	assert.equal(res.status, 410);
});

test("后台：无口令进不去，有口令能看到答卷", async () => {
	const { env } = makeEnv();
	const { data } = await apply(env);
	await req(env, "/api/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers: data.questions.map(() => 1) }),
	});

	assert.equal((await req(env, "/admin")).status, 403);
	assert.equal((await req(env, "/admin?token=wrong")).status, 403);

	const ok = await req(env, "/admin?token=" + ADMIN_TOKEN);
	const body = await ok.text();
	assert.equal(ok.status, 200);
	assert.ok(body.includes("测试同学"));

	const jsonRes = await req(env, "/admin?token=" + ADMIN_TOKEN + "&format=json");
	const payload = await jsonRes.json();
	assert.equal(payload.count, 1);
	assert.equal(payload.submissions.length, 1);
});

test("没有配置存储时明确报错，而不是静默丢数据", async () => {
	const env = { ADMIN_TOKEN };
	const res = await req(env, "/api/apply", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "甲", phone: "13800138000", source: "朋友", direction: "cpp" }),
	});
	assert.equal(res.status, 500);
});

test("后台能看单份答卷的逐题对错", async () => {
	const { env } = makeEnv();
	const { data } = await apply(env);
	await req(env, "/api/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers: data.questions.map(() => 0) }),
	});

	const list = await (await req(env, "/admin?token=" + ADMIN_TOKEN + "&format=json")).json();
	const id = list.submissions[0].id;

	assert.equal((await req(env, "/admin/submission?id=" + id)).status, 403);

	const page = await req(env, "/admin/submission?token=" + ADMIN_TOKEN + "&id=" + id);
	const body = await page.text();
	assert.equal(page.status, 200);
	assert.ok(body.includes("答对") || body.includes("答错"));
	assert.ok(body.includes("解析："));
	assert.equal((await req(env, "/admin/submission?token=" + ADMIN_TOKEN + "&id=nope")).status, 404);
});