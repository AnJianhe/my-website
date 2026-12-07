/**
 * D1 存储路径测试。
 *
 * 用内存假 D1 验证：建表语句里写的列名和代码里绑定的参数顺序真的对得上。
 * 这类错误在真 D1 上会直接 500，本地提前抓出来更省事。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { handleExam } from "../index.js";
import { INVITE_SET } from "../invites.js";
import { createHash } from "node:crypto";

// 测试专用邀请码：把它的摘要临时塞进查表集合
const TEST_INVITE = "EX-TEST-0001";
const TEST_INVITE_SHA = createHash("sha256").update(TEST_INVITE, "utf8").digest("hex");
INVITE_SET.add(TEST_INVITE_SHA);


const ADMIN_TOKEN = "d1-admin-token";

/** 解析 INSERT INTO t (a, b, c) VALUES (?, ?, ?) 里的列名 */
function insertColumns(sql) {
	const m = sql.match(/INSERT\s+INTO\s+\w+\s*\(([^)]+)\)/is);
	if (!m) return null;
	return m[1].split(",").map((s) => s.trim());
}

function makeFakeD1() {
	const tables = { sessions: [], submissions: [], invites_used: [] };
	const log = [];

	function prepare(sql) {
		const record = { sql, args: [] };
		const stmt = {
			bind(...args) {
				record.args = args;
				return stmt;
			},
			async run() {
				log.push(record);
				if (/INSERT\s+INTO\s+sessions/i.test(sql)) {
					const cols = insertColumns(sql);
					const row = {};
					cols.forEach((c, i) => (row[c] = record.args[i]));
					tables.sessions.push(row);
					return { success: true };
				}
				if (/INSERT\s+INTO\s+invites_used/i.test(sql)) {
					const cols = insertColumns(sql);
					const row = {};
					cols.forEach((c, i) => (row[c] = record.args[i]));
					tables.invites_used.push(row);
					return { success: true };
				}
				if (/INSERT\s+INTO\s+submissions/i.test(sql)) {
					const cols = insertColumns(sql);
					const row = {};
					cols.forEach((c, i) => (row[c] = record.args[i]));
					tables.submissions.push(row);
					return { success: true };
				}
				if (/DELETE\s+FROM\s+sessions/i.test(sql)) {
					const id = record.args[0];
					tables.sessions = tables.sessions.filter((r) => r.id !== id);
					return { success: true };
				}
				throw new Error("未覆盖的 run(): " + sql);
			},
			async first() {
				log.push(record);
				if (/FROM\s+invites_used/i.test(sql)) {
					return tables.invites_used.find((r) => r.hash === record.args[0]) || null;
				}
				if (/FROM\s+sessions\s+WHERE\s+id/i.test(sql)) {
					return tables.sessions.find((r) => r.id === record.args[0]) || null;
				}
				if (/COUNT\(\*\)/i.test(sql)) {
					return { n: tables.submissions.length };
				}
				if (/FROM\s+submissions\s+WHERE\s+id/i.test(sql)) {
					return tables.submissions.find((r) => r.id === record.args[0]) || null;
				}
				throw new Error("未覆盖的 first(): " + sql);
			},
			async all() {
				log.push(record);
				if (/FROM\s+submissions/i.test(sql)) {
					const limit = Number(record.args[0]) || 100;
					const sorted = [...tables.submissions].sort((a, b) => b.created_at - a.created_at);
					return { results: sorted.slice(0, limit) };
				}
				throw new Error("未覆盖的 all(): " + sql);
			},
		};
		return stmt;
	}

	return { env: { DB: { prepare }, ADMIN_TOKEN }, tables, log };
}

function req(env, path, init) {
	return handleExam(new Request("https://exam.test/exam" + (path === "/" ? "/" : path), init), env);
}

async function apply(env, direction = "cpp") {
	const res = await req(env, "/api/apply", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			name: "测试生甲",
			phone: "13900139000",
			source: "看到招人帖",
			direction,
			invite: TEST_INVITE,
		}),
	});
	return { res, data: await res.json() };
}

test("D1 后端会被自动选中，且抽题写入 sessions", async () => {
	const { env, tables } = makeFakeD1();

	const health = await (await req(env, "/health")).json();
	assert.equal(health.store, "d1");

	const { res, data } = await apply(env);
	assert.equal(res.status, 200);
	assert.ok(data.token);
	assert.equal(tables.sessions.length, 1);

	const row = tables.sessions[0];
	assert.equal(row.id, data.token);
	assert.equal(row.name, "测试生甲");
	assert.equal(row.phone, "13900139000");
	assert.equal(row.direction, "cpp");
	assert.ok(row.created_at > 0);
	assert.ok(row.expires_at > row.created_at);
	// 题目以 JSON 存进去，能被读回来
	assert.equal(JSON.parse(row.questions).length, data.questions.length);
});

test("D1：完整交卷流程与重复交卷拦截", async () => {
	const { env, tables } = makeFakeD1();
	const { data } = await apply(env, "python");

	const submit = () =>
		req(env, "/api/submit", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				token: data.token,
				answers: data.questions.map(() => 0),
			}),
		});

	const first = await submit();
	assert.equal(first.status, 200);

	assert.equal(tables.submissions.length, 1);
	const sub = tables.submissions[0];
	assert.equal(sub.name, "测试生甲");
	assert.equal(sub.direction, "python");
	assert.equal(sub.total, data.questions.length);
	assert.ok(sub.score >= 0 && sub.score <= sub.total);
	assert.ok(Array.isArray(JSON.parse(sub.answers)));

	// session 被删掉 → 再交返回 409
	assert.equal(tables.sessions.length, 0);
	assert.equal((await submit()).status, 409);
});

test("D1 后台能列出答卷并导出 JSON", async () => {
	const { env, tables } = makeFakeD1();
	const { data } = await apply(env, "cpp");
	await req(env, "/api/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers: data.questions.map(() => 1) }),
	});

	assert.equal(tables.submissions.length, 1);

	const page = await req(env, "/admin?token=" + ADMIN_TOKEN);
	const body = await page.text();
	assert.equal(page.status, 200);
	assert.ok(body.includes("测试生甲"));
	assert.ok(body.includes("D1")); // 存储后端标在页面上

	const payload = await (await req(env, "/admin?token=" + ADMIN_TOKEN + "&format=json")).json();
	assert.equal(payload.store, "d1");
	assert.equal(payload.count, 1);
	assert.equal(payload.submissions[0].name, "测试生甲");
});

test("D1：会话过期后不能交卷", async () => {
	const { env, tables } = makeFakeD1();
	const { data } = await apply(env);
	tables.sessions[0].expires_at = Date.now() - 120000;

	const res = await req(env, "/api/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers: [] }),
	});
	assert.equal(res.status, 410);
});
