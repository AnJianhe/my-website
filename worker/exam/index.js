/**
 * 工作室考核 · API（挂在主站 Worker 的 /exam/api 下）
 *
 * 页面由 Astro 构建（/exam/、/exam/apply/、/exam/take/…），这里只做接口：
 *   POST /exam/api/apply        校验邀请码与信息 → 抽题 → 建会话
 *   GET  /exam/api/paper?t=     取题（答题页用）
 *   POST /exam/api/submit       交卷判分
 *   GET  /exam/api/admin/list   答卷列表（需口令）
 *   GET  /exam/api/admin/one    单份答卷详情（需口令）
 *   GET  /exam/api/health       自检
 */

import {
	ADMIN_TOKEN_ENV,
	ALL_DIRECTION,
	DIRECTION_BY_KEY,
	DIRECTIONS,
	EXAM_MINUTES,
	QUESTIONS_PER_EXAM,
	REQUIRE_INVITE,
	TIME_OPTIONS,
} from "./config.js";
import { bankStats, findQuestion, grade, newSession, publicQuestions, validateApplicant } from "./exam.js";
import { INVITE_HASHES, INVITE_SET } from "./invites.js";
import { createStore } from "./store.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(data, status = 200) {
	return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

async function readJson(request) {
	if (!(request.headers.get("content-type") || "").includes("application/json")) return null;
	try {
		return await request.json();
	} catch {
		return null;
	}
}

async function sha256Hex(text) {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function checkInvite(store, code) {
	const normalized = String(code || "").trim().toUpperCase();
	if (!normalized) return { ok: false, error: "请填写邀请码" };
	const hash = await sha256Hex(normalized);
	if (!INVITE_SET.has(hash)) return { ok: false, error: "邀请码无效，请找工作室确认" };
	const used = await store.getInvite(hash);
	if (used) return { ok: false, error: "这个邀请码已经被用掉了" };
	return { ok: true, hash };
}

function adminOk(env, url) {
	const expected = env[ADMIN_TOKEN_ENV];
	if (!expected) return false;
	const given = url.searchParams.get("token") || "";
	if (given.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}

const APPLY_LIMIT = 8;

/** 同一手机号多少天内不能重复考（0 = 不限制） */
const PHONE_COOLDOWN_DAYS = 30;

async function rateLimited(env, request) {
	if (!env.KV) return false;
	const ip = request.headers.get("cf-connecting-ip") || "unknown";
	const key = `rl:apply:${ip}:${Math.floor(Date.now() / 3600000)}`;
	const n = Number((await env.KV.get(key)) || 0);
	if (n >= APPLY_LIMIT) return true;
	await env.KV.put(key, String(n + 1), { expirationTtl: 3700 });
	return false;
}

/** 把 /exam/api/xxx 变成 /xxx */
function innerPath(pathname) {
	const base = "/exam/api";
	if (pathname === base) return "/";
	return pathname.startsWith(base + "/") ? pathname.slice(base.length) : pathname;
}

export async function handleExamApi(request, env) {
	const url = new URL(request.url);
	const path = innerPath(url.pathname);
	const store = createStore(env);

	// ---------- 公共信息 ----------
	if (path === "/info") {
		return json({
			ok: true,
			examMinutes: EXAM_MINUTES,
			questionsPerExam: QUESTIONS_PER_EXAM,
			requireInvite: REQUIRE_INVITE,
			allDirection: ALL_DIRECTION,
			timeOptions: TIME_OPTIONS,
			directions: DIRECTIONS.map((d) => ({ ...d, count: bankStats().directions[d.key]?.total || 0 })),
		});
	}

	if (path === "/health") {
		return json({
			ok: true,
			store: store ? store.kind : null,
			examMinutes: EXAM_MINUTES,
			questionsPerExam: QUESTIONS_PER_EXAM,
			bank: bankStats(),
		});
	}

	// ---------- 抽题 ----------
	if (path === "/apply" && request.method === "POST") {
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);
		if (await rateLimited(env, request)) return json({ ok: false, error: "请求太频繁，请稍后再试" }, 429);

		const body = await readJson(request);
		if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

		const invalid = validateApplicant(body);
		if (invalid) return json({ ok: false, error: invalid }, 400);

		const direction = String(body.direction || "");
		const isAll = direction === ALL_DIRECTION;
		if (!isAll && !DIRECTION_BY_KEY.has(direction)) {
			return json({ ok: false, error: "请选择一个有效方向" }, 400);
		}

		let minutes = EXAM_MINUTES;
		if (isAll) {
			const picked = Number(body.minutes);
			if (!TIME_OPTIONS.includes(picked)) {
				return json({ ok: false, error: "全才模式请选择考核时长（" + TIME_OPTIONS.join(" / ") + " 分钟）" }, 400);
			}
			minutes = picked;
		}

		const phone = String(body.phone).replace(/[\s-]/g, "");
		if (PHONE_COOLDOWN_DAYS > 0) {
			const last = await store.getPhoneCooldown(phone);
			if (last) {
				const hours = Math.floor((Date.now() - last) / 3600000);
				const ago = hours < 1 ? "刚才" : hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`;
				return json(
					{ ok: false, error: `这个手机号${ago}已经考过一次了，同一号码 ${PHONE_COOLDOWN_DAYS} 天内只能考一次` },
					429,
				);
			}
		}

		let inviteHash = "";
		if (REQUIRE_INVITE) {
			const invite = await checkInvite(store, body.invite);
			if (!invite.ok) return json({ ok: false, error: invite.error }, 403);
			inviteHash = invite.hash;
		}

		const session = newSession({
			name: String(body.name).trim(),
			phone: String(body.phone).replace(/[\s-]/g, ""),
			source: String(body.source).trim(),
			direction,
			count: QUESTIONS_PER_EXAM,
			minutes: isAll ? minutes : undefined,
		});
		if (!session) return json({ ok: false, error: "这个方向的题库暂时为空" }, 503);

		await store.createSession(session);
		if (inviteHash) await store.markInvite(inviteHash, { name: session.name, phone: session.phone });

		return json({ ok: true, token: session.id, minutes: session.minutes, questions: session.questions.length });
	}

	// ---------- 取题 ----------
	if (path === "/paper") {
		const token = url.searchParams.get("t") || "";
		if (!token) return json({ ok: false, error: "缺少考核凭证" }, 400);
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const session = await store.getSession(token);
		if (!session) return json({ ok: false, error: "这次考核已失效或已交卷" }, 404);
		if (session.expiresAt < Date.now()) {
			await store.deleteSession(token);
			return json({ ok: false, error: "这次考核已经超时" }, 410);
		}

		const dir = DIRECTION_BY_KEY.get(session.direction);
		return json({
			ok: true,
			minutes: session.minutes || EXAM_MINUTES,
			expiresAt: session.expiresAt,
			direction: dir ? dir.name : session.direction,
			name: session.name,
			questions: publicQuestions(session.questions),
		});
	}

	// ---------- 交卷 ----------
	if (path === "/submit" && request.method === "POST") {
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const body = await readJson(request);
		if (!body) return json({ ok: false, error: "请求格式错误" }, 400);

		const token = String(body.token || "");
		const session = token ? await store.getSession(token) : null;
		if (!session) return json({ ok: false, error: "这次考核已失效或已交卷" }, 409);

		if (session.expiresAt + 5000 < Date.now()) {
			await store.deleteSession(token);
			return json({ ok: false, error: "已超过答题时间" }, 410);
		}

		const { score, total, detail } = grade(session.questions, Array.isArray(body.answers) ? body.answers : []);

		await store.saveSubmission({
			id: session.id,
			name: session.name,
			phone: session.phone,
			source: session.source,
			direction: session.direction,
			score,
			total,
			durationMs: Math.max(0, Date.now() - session.createdAt),
			answers: detail,
			questions: session.questions,
			createdAt: Date.now(),
			ip: request.headers.get("cf-connecting-ip") || "",
		});

		await store.deleteSession(token);
		if (PHONE_COOLDOWN_DAYS > 0) await store.setPhoneCooldown(session.phone, PHONE_COOLDOWN_DAYS);
		return json({ ok: true, submitted: true });
	}

	// ---------- 后台 ----------
	if (path === "/admin/list") {
		if (!env[ADMIN_TOKEN_ENV]) return json({ ok: false, error: "后台未启用" }, 404);
		if (!adminOk(env, url)) return json({ ok: false, error: "口令不对" }, 403);
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const subs = await store.listSubmissions(200);
		const count = await store.countSubmissions();
		return json({ ok: true, count, store: store.kind, submissions: subs });
	}

	if (path === "/admin/invites") {
		if (!env[ADMIN_TOKEN_ENV]) return json({ ok: false, error: "后台未启用" }, 404);
		if (!adminOk(env, url)) return json({ ok: false, error: "口令不对" }, 403);
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const list = [];
		for (let i = 0; i < INVITE_HASHES.length; i++) {
			const hash = INVITE_HASHES[i];
			const used = await store.getInvite(hash);
			list.push({
				no: i + 1,
				fingerprint: hash.slice(0, 8),
				used: !!used,
				name: used?.name || "",
				phone: used?.phone || "",
				usedAt: used?.usedAt || used?.at || 0,
			});
		}
		return json({
			ok: true,
			total: INVITE_HASHES.length,
			usedCount: list.filter((x) => x.used).length,
			invites: list,
		});
	}

	if (path === "/admin/delete" && request.method === "POST") {
		if (!env[ADMIN_TOKEN_ENV]) return json({ ok: false, error: "后台未启用" }, 404);
		if (!adminOk(env, url)) return json({ ok: false, error: "口令不对" }, 403);
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const body = await readJson(request);
		const id = String(body?.id || url.searchParams.get("id") || "");
		if (!id) return json({ ok: false, error: "缺少 id" }, 400);
		await store.deleteSubmission(id);
		return json({ ok: true, deleted: id });
	}

	if (path === "/admin/csv") {
		if (!env[ADMIN_TOKEN_ENV]) return json({ ok: false, error: "后台未启用" }, 404);
		if (!adminOk(env, url)) return json({ ok: false, error: "口令不对" }, 403);
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const subs = await store.listSubmissions(500);
		const head = "时间,姓名,电话,方向,得分,总分,正确率,用时分钟,来源";
		const rows = subs.map((s) => {
			const when = new Date(s.createdAt + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
			const pct = s.total ? Math.round((s.score / s.total) * 100) + "%" : "";
			const mins = (Math.round(((s.durationMs || 0) / 60000) * 10) / 10).toString();
			const cell = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
			return [when, s.name, s.phone, s.direction, s.score, s.total, pct, mins, s.source].map(cell).join(",");
		});
		const csv = "\ufeff" + [head, ...rows].join("\r\n");
		return new Response(csv, {
			headers: {
				"content-type": "text/csv; charset=utf-8",
				"content-disposition": 'attachment; filename="studio-exam.csv"',
				"cache-control": "no-store",
			},
		});
	}

	if (path === "/admin/one") {
		if (!env[ADMIN_TOKEN_ENV]) return json({ ok: false, error: "后台未启用" }, 404);
		if (!adminOk(env, url)) return json({ ok: false, error: "口令不对" }, 403);
		if (!store) return json({ ok: false, error: "服务端未配置存储" }, 500);

		const id = url.searchParams.get("id") || "";
		const sub = id ? await store.getSubmission(id) : null;
		if (!sub) return json({ ok: false, error: "没有这份答卷" }, 404);

		const snapshot = Array.isArray(sub.questions) ? sub.questions : [];
		return json({
			ok: true,
			submission: sub,
			questions: (sub.answers || []).map((a, i) => snapshot[i] || findQuestion(a.id)),
		});
	}

	return json({ ok: false, error: "接口不存在" }, 404);
}
