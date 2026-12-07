/**
 * D1 存储路径测试（内存假 D1）。
 *
 * 验证：建表语句列名与绑定参数顺序对得上、D1 被自动选中、邀请码占用记录写对。
 * 运行：node --test test/exam.test.mjs test/d1.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { handleExamApi } from "../index.js";
import { INVITE_SET } from "../invites.js";

const ADMIN_TOKEN = "d1-admin-token";
const TEST_INVITE = "EX-TEST-0001";
INVITE_SET.add(createHash("sha256").update(TEST_INVITE, "utf8").digest("hex"));

const TABLES = ["sessions", "submissions", "invites_used", "phone_seen"];

function insertColumns(sql) {
	const m = sql.match(/INSERT\s+INTO\s+\w+\s*\(([^)]+)\)/is);
	if (!m) return null;
	return m[1].split(",").map((s) => s.trim());
}

function makeFakeD1() {
	const tables = { sessions: [], submissions: [], invites_used: [], phone_seen: [] };

	function prepare(sql) {
		const record = { sql, args: [] };
		const stmt = {
			bind(...args) {
				record.args = args;
				return stmt;
			},
			async run() {
				for (const name of TABLES) {
					if (new RegExp(`INSERT\\s+INTO\\s+${name}`, "i").test(sql)) {
						const cols = insertColumns(sql);
						const row = {};
						cols.forEach((c, i) => (row[c] = record.args[i]));
						tables[name].push(row);
						return { success: true };
					}
				}
				if (/INSERT\s+INTO\s+phone_seen/i.test(sql)) {
					const [phone, used_at] = record.args;
					const exist = tables.phone_seen.find((r) => r.phone === phone);
					if (exist) exist.used_at = used_at;
					else tables.phone_seen.push({ phone, used_at });
					return { success: true };
				}
				if (/DELETE\s+FROM\s+sessions/i.test(sql)) {
					tables.sessions = tables.sessions.filter((r) => r.id !== record.args[0]);
					return { success: true };
				}
				throw new Error("未覆盖的 run(): " + sql);
			},
			async first() {
				if (/FROM\s+phone_seen/i.test(sql)) {
					const row = tables.phone_seen.find((r) => r.phone === record.args[0]);
					return row ? { used_at: row.used_at } : null;
				}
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

	return { env: { DB: { prepare }, ADMIN_TOKEN }, tables };
}

function req(env, path, init) {
	return handleExamApi(new Request("https://exam.test/exam/api" + path, init), env);
}

async function apply(env, overrides = {}) {
	const res = await req(env, "/apply", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			name: "测试生甲",
			phone: "13900139000",
			source: "看到招人帖",
			direction: "cpp",
			invite: TEST_INVITE,
			...overrides,
		}),
	});
	return { res, data: await res.json() };
}

async function paperOf(env, token) {
	return (await req(env, "/paper?t=" + token)).json();
}

test("D1 会被自动选中，抽题写入 sessions，邀请码被占用", async () => {
	const { env, tables } = makeFakeD1();

	const health = await (await req(env, "/health")).json();
	assert.equal(health.store, "d1");

	const { res, data } = await apply(env);
	assert.equal(res.status, 200);
	assert.ok(data.token);
	assert.equal(data.minutes, 15);

	assert.equal(tables.sessions.length, 1);
	const row = tables.sessions[0];
	assert.equal(row.id, data.token);
	assert.equal(row.name, "测试生甲");
	assert.equal(row.phone, "13900139000");
	assert.equal(row.direction, "cpp");
	assert.ok(row.created_at > 0);
	assert.ok(row.expires_at > row.created_at);

	const questions = JSON.parse(row.questions);
	assert.ok(Array.isArray(questions) && questions.length > 0);
	assert.ok(questions[0].answer !== undefined, "库里要保留答案");

	assert.equal(tables.invites_used.length, 1);
	assert.equal(tables.invites_used[0].name, "测试生甲");
});

test("D1：同一邀请码不能开第二次", async () => {
	const { env } = makeFakeD1();
	assert.equal((await apply(env)).res.status, 200);
	assert.equal((await apply(env)).res.status, 403);
});

test("D1：交卷后写 submissions、清 session、重复交返回 409", async () => {
	const { env, tables } = makeFakeD1();
	const { data } = await apply(env);
	const paper = await paperOf(env, data.token);

	const submit = () =>
		req(env, "/submit", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: data.token, answers: paper.questions.map(() => 0) }),
		});

	assert.equal((await submit()).status, 200);
	assert.equal(tables.submissions.length, 1);

	const sub = tables.submissions[0];
	assert.equal(sub.name, "测试生甲");
	assert.equal(sub.total, paper.questions.length);
	assert.ok(sub.score >= 0 && sub.score <= sub.total);
	assert.ok(Array.isArray(JSON.parse(sub.answers)));

	assert.equal(tables.sessions.length, 0);
	assert.equal((await submit()).status, 409);
});

test("D1 后台：列表与单份详情", async () => {
	const { env } = makeFakeD1();
	const { data } = await apply(env);
	const paper = await paperOf(env, data.token);
	await req(env, "/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers: paper.questions.map(() => 1) }),
	});

	const list = await (await req(env, "/admin/list?token=" + ADMIN_TOKEN)).json();
	assert.equal(list.ok, true);
	assert.equal(list.store, "d1");
	assert.equal(list.count, 1);
	assert.equal(list.submissions.length, 1);

	const one = await (await req(env, "/admin/one?token=" + ADMIN_TOKEN + "&id=" + list.submissions[0].id)).json();
	assert.equal(one.ok, true);
	assert.equal(one.questions.length, paper.questions.length);
	assert.ok(one.questions[0].q, "详情要带上题干");
});

test("D1：会话过期后不能交卷", async () => {
	const { env, tables } = makeFakeD1();
	const { data } = await apply(env);
	tables.sessions[0].expires_at = Date.now() - 120000;

	const res = await req(env, "/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: data.token, answers: [] }),
	});
	assert.equal(res.status, 410);
});
