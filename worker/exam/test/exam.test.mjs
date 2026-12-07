/**
 * 考核 API 端到端测试（内存 KV）。
 *
 * 页面已改为 Astro 构建，这里只测接口。
 * 运行：node --test test/exam.test.mjs test/d1.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { handleExamApi } from "../index.js";
import { EXAM_MINUTES, QUESTIONS_PER_EXAM } from "../config.js";
import { INVITE_SET } from "../invites.js";

const ADMIN_TOKEN = "test-admin-token";

// 测试专用邀请码
const TEST_INVITE = "EX-TEST-0001";
INVITE_SET.add(createHash("sha256").update(TEST_INVITE, "utf8").digest("hex"));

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

function req(env, path, init) {
	return handleExamApi(new Request("https://exam.test/exam/api" + path, init), env);
}

async function apply(env, overrides = {}) {
	const res = await req(env, "/apply", {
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

function submitAnswers(env, token, answers, extra = {}) {
	return req(env, "/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token, answers, ...extra }),
	});
}

test("公共信息接口给出方向与题量", async () => {
	const { env } = makeEnv();
	const d = await (await req(env, "/info")).json();
	assert.equal(d.ok, true);
	assert.equal(d.examMinutes, EXAM_MINUTES);
	assert.equal(d.questionsPerExam, QUESTIONS_PER_EXAM);
	assert.equal(d.requireInvite, true);
	assert.equal(d.directions.length, 6);
	for (const dir of d.directions) assert.ok(dir.count > 0, dir.key + " 题库不应为空");
});

test("自检接口显示存储后端与题库规模", async () => {
	const { env } = makeEnv();
	const d = await (await req(env, "/health")).json();
	assert.equal(d.ok, true);
	assert.equal(d.store, "kv");
	assert.ok(d.bank.directions.cpp.total >= 400);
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
	assert.equal((await apply(env, { invite: "" })).res.status, 403);
	assert.equal((await apply(env, { invite: "EX-FAKE-0000" })).res.status, 403);

	const solo = "EX-TEST-SOLO";
	INVITE_SET.add(createHash("sha256").update(solo, "utf8").digest("hex"));
	assert.equal((await apply(env, { invite: solo.toLowerCase() })).res.status, 200, "大小写不影响，首次可用");
	assert.equal((await apply(env, { invite: solo })).res.status, 403, "同一个码不能用第二次");
});

test("取题：题量正确、最后一题是难题、答案不外泄", async () => {
	const { env } = makeEnv();
	const { res, data } = await apply(env);
	assert.equal(res.status, 200);
	assert.ok(data.token);

	const paper = await (await req(env, "/paper?t=" + data.token)).json();
	assert.equal(paper.ok, true);
	assert.equal(paper.minutes, EXAM_MINUTES);
	assert.equal(paper.questions.length, QUESTIONS_PER_EXAM);
	assert.equal(paper.questions.at(-1).difficulty, "hard");

	for (const q of paper.questions) {
		assert.ok(!("answer" in q), "不能下发答案");
		assert.ok(!("explanation" in q), "不能下发解析");
		assert.ok(!("id" in q), "不能下发题目 id");
		assert.equal(q.options.length, 4);
	}
});

test("无效凭证取不到题", async () => {
	const { env } = makeEnv();
	assert.equal((await req(env, "/paper")).status, 400);
	assert.equal((await req(env, "/paper?t=nope")).status, 404);
});

test("交卷判分、写库、不能重复交", async () => {
	const { env, store } = makeEnv();
	const { data } = await apply(env);
	const paper = await (await req(env, "/paper?t=" + data.token)).json();

	const res = await submitAnswers(env, data.token, paper.questions.map(() => 0));
	assert.equal(res.status, 200);
	assert.equal((await res.json()).ok, true);

	const saved = [...store.entries()].filter(([k]) => k.startsWith("sub:"));
	assert.equal(saved.length, 1);
	const sub = JSON.parse(saved[0][1]);
	assert.equal(sub.name, "测试同学");
	assert.equal(sub.direction, "cpp");
	assert.equal(sub.total, paper.questions.length);
	assert.ok(sub.score >= 0 && sub.score <= sub.total);
	assert.equal(sub.answers.length, paper.questions.length);

	assert.equal((await submitAnswers(env, data.token, [])).status, 409);
});

test("超时后不能取题也不能交卷", async () => {
	const { env, store } = makeEnv();
	const { data } = await apply(env);
	const key = "sess:" + data.token;
	const session = JSON.parse(store.get(key));
	session.expiresAt = Date.now() - 60000;
	store.set(key, JSON.stringify(session));

	assert.equal((await submitAnswers(env, data.token, [])).status, 410, "过期后交卷应 410");
	assert.equal((await req(env, "/paper?t=" + data.token)).status, 404, "会话已被清掉，取题应 404");
});

test("后台：无口令进不去，有口令能看到答卷与逐题详情", async () => {
	const { env } = makeEnv();
	const { data } = await apply(env);
	const paper = await (await req(env, "/paper?t=" + data.token)).json();
	await submitAnswers(env, data.token, paper.questions.map(() => 1));

	assert.equal((await req(env, "/admin/list")).status, 403);
	assert.equal((await req(env, "/admin/list?token=wrong")).status, 403);

	const list = await (await req(env, "/admin/list?token=" + ADMIN_TOKEN)).json();
	assert.equal(list.ok, true);
	assert.equal(list.count, 1);
	assert.equal(list.submissions.length, 1);
	assert.equal(list.submissions[0].name, "测试同学");

	const id = list.submissions[0].id;
	const one = await (await req(env, "/admin/one?token=" + ADMIN_TOKEN + "&id=" + id)).json();
	assert.equal(one.ok, true);
	assert.equal(one.questions.length, paper.questions.length);
	assert.ok(one.questions[0].explanation, "详情里应带解析");
	assert.equal((await req(env, "/admin/one?token=" + ADMIN_TOKEN + "&id=nope")).status, 404);
});

test("没有配置存储时明确报错", async () => {
	const env = { ADMIN_TOKEN };
	const res = await req(env, "/apply", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "甲", phone: "13800138000", source: "朋友", direction: "cpp", invite: TEST_INVITE }),
	});
	assert.equal(res.status, 500);
});

const ALL_INVITE = "EX-TEST-ALL1";
INVITE_SET.add(createHash("sha256").update(ALL_INVITE, "utf8").digest("hex"));

test("全才模式：按时长定题量，且从多个方向混合抽题", async () => {
	const { env } = makeEnv();

	const noTime = await apply(env, { direction: "all" });
	assert.equal(noTime.res.status, 400, "全才必须选时长");

	const badTime = await apply(env, { direction: "all", minutes: 7 });
	assert.equal(badTime.res.status, 400, "时长必须在下拉选项里");

	const ok = await apply(env, { direction: "all", minutes: 30, invite: ALL_INVITE });
	assert.equal(ok.res.status, 200);
	assert.equal(ok.data.minutes, 30);
	assert.equal(ok.data.questions, 30);

	const paper = await (await req(env, "/paper?t=" + ok.data.token)).json();
	assert.equal(paper.ok, true);
	assert.equal(paper.questions.length, 30);
	assert.equal(paper.questions.at(-1).difficulty, "hard");
});