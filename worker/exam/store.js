import { listKv } from "../kv-list.js";
/**
 * 存储层：优先 D1，没有 D1 就退回 KV。
 *
 * 两个后端暴露同一组方法，业务代码不关心底下是哪一种。
 *   wrangler.jsonc 里同时配了 d1_databases 和 kv_namespaces，
 *   实际存在的那个会被自动选中。
 */

const SESSION_PREFIX = "sess:";
const SUBMISSION_PREFIX = "sub:";
const INVITE_PREFIX = "ei:"; // 考核邀请码占用记录
const PHONE_PREFIX = "ph:"; // 手机号冷却

/** D1 后端 */
class D1Store {
	constructor(db) {
		this.db = db;
		this.kind = "d1";
	}

	async createSession(session) {
		await this.db
			.prepare(
				`INSERT INTO sessions (id, name, phone, source, direction, questions, created_at, expires_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				session.id,
				session.name,
				session.phone,
				session.source,
				session.direction,
				JSON.stringify(session.questions),
				session.createdAt,
				session.expiresAt,
			)
			.run();
	}

	async getSession(id) {
		const row = await this.db.prepare("SELECT * FROM sessions WHERE id = ?").bind(id).first();
		if (!row) return null;
		let questions = [];
		try {
			questions = JSON.parse(row.questions);
		} catch {}
		return {
			id: row.id,
			name: row.name,
			phone: row.phone,
			source: row.source,
			direction: row.direction,
			questions,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
		};
	}

	async deleteSession(id) {
		await this.db.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
	}

	async saveSubmission(sub) {
		await this.db
			.prepare(
				`INSERT INTO submissions
				 (id, name, phone, source, direction, score, total, duration_ms, answers, questions, created_at, ip)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				sub.id,
				sub.name,
				sub.phone,
				sub.source,
				sub.direction,
				sub.score,
				sub.total,
				sub.durationMs,
				JSON.stringify(sub.answers),
				JSON.stringify(sub.questions || []),
				sub.createdAt,
				sub.ip,
			)
			.run();
	}

	async deleteSubmission(id) {
		await this.db.prepare("DELETE FROM submissions WHERE id = ?").bind(id).run();
	}

	async getSubmissionById(id) {
		const row = await this.db.prepare("SELECT * FROM submissions WHERE id = ?").bind(id).first();
		if (!row) return null;
		return row;
	}

	async listSubmissions(limit = 100) {
		const { results } = await this.db
			.prepare(
				`SELECT id, name, phone, source, direction, score, total, duration_ms, created_at
				 FROM submissions ORDER BY created_at DESC LIMIT ?`,
			)
			.bind(limit)
			.all();
		return (results || []).map(rowToSubmission);
	}

	async countSubmissions() {
		const row = await this.db.prepare("SELECT COUNT(*) AS n FROM submissions").first();
		return row ? row.n : 0;
	}

	async getPhoneCooldown(phone) {
		const row = await this.db.prepare("SELECT used_at FROM phone_seen WHERE phone = ?").bind(phone).first();
		return row ? row.used_at : 0;
	}

	async setPhoneCooldown(phone, days) {
		await this.db
			.prepare(
				"INSERT INTO phone_seen (phone, used_at) VALUES (?, ?) ON CONFLICT(phone) DO UPDATE SET used_at = excluded.used_at",
			)
			.bind(phone, Date.now())
			.run();
		return days;
	}

	async getInvite(hash) {
		const row = await this.db.prepare("SELECT * FROM invites_used WHERE hash = ?").bind(hash).first();
		return row || null;
	}

	async markInvite(hash, info) {
		await this.db
			.prepare("INSERT INTO invites_used (hash, name, phone, used_at) VALUES (?, ?, ?, ?)")
			.bind(hash, info.name || "", info.phone || "", Date.now())
			.run();
	}

	async getSubmission(id) {
		const row = await this.db.prepare("SELECT * FROM submissions WHERE id = ?").bind(id).first();
		if (!row) return null;
		let answers = [];
		let questions = [];
		try {
			answers = JSON.parse(row.answers);
		} catch {}
		try {
			questions = row.questions ? JSON.parse(row.questions) : [];
		} catch {}
		return { ...rowToSubmission(row), answers, questions };
	}
}

/** KV 后端（没有 D1 时兜底） */
class KVStore {
	constructor(kv) {
		this.kv = kv;
		this.kind = "kv";
	}

	async createSession(session) {
		const ttl = Math.max(60, Math.ceil((session.expiresAt - Date.now()) / 1000) + 300);
		await this.kv.put(SESSION_PREFIX + session.id, JSON.stringify(session), { expirationTtl: ttl });
	}

	async getSession(id) {
		const raw = await this.kv.get(SESSION_PREFIX + id);
		if (!raw) return null;
		try {
			return JSON.parse(raw);
		} catch {
			return null;
		}
	}

	async deleteSession(id) {
		await this.kv.delete(SESSION_PREFIX + id);
	}

	async saveSubmission(sub) {
		await this.kv.put(SUBMISSION_PREFIX + sub.id, JSON.stringify(sub));
	}

	async listSubmissions(limit = 100) {
		const out = [];
		let cursor;
		for (let i = 0; i < 5; i++) {
			const page = await listKv(this.kv, "http.exam.admin.submissions", { prefix: SUBMISSION_PREFIX, cursor, limit: 100 });
			for (const k of page.keys) {
				const raw = await this.kv.get(k.name);
				if (!raw) continue;
				try {
					const sub = JSON.parse(raw);
					out.push(rowToSubmission(sub));
				} catch {}
			}
			if (page.list_complete || out.length >= limit) break;
			cursor = page.cursor;
		}
		out.sort((a, b) => b.createdAt - a.createdAt);
		return out.slice(0, limit);
	}

	async getInvite(hash) {
		const raw = await this.kv.get(INVITE_PREFIX + hash);
		return raw ? JSON.parse(raw) : null;
	}

	async markInvite(hash, info) {
		await this.kv.put(INVITE_PREFIX + hash, JSON.stringify({ ...info, usedAt: Date.now() }));
	}

	async getSubmission(id) {
		const raw = await this.kv.get(SUBMISSION_PREFIX + id);
		if (!raw) return null;
		try {
			const sub = JSON.parse(raw);
			return { ...sub, questions: sub.questions || [] };
		} catch {
			return null;
		}
	}

	async deleteSubmission(id) {
		await this.kv.delete(SUBMISSION_PREFIX + id);
	}

	/** 手机号冷却：记录某号码最近一次考核时间 */
	async getPhoneCooldown(phone) {
		const raw = await this.kv.get(PHONE_PREFIX + phone);
		return raw ? Number(raw) : 0;
	}

	async setPhoneCooldown(phone, days) {
		await this.kv.put(PHONE_PREFIX + phone, String(Date.now()), { expirationTtl: days * 86400 });
	}

	async countSubmissions() {
		let n = 0;
		let cursor;
		for (let i = 0; i < 20; i++) {
			const page = await listKv(this.kv, "http.exam.admin.count", { prefix: SUBMISSION_PREFIX, cursor, limit: 1000 });
			n += page.keys.length;
			if (page.list_complete) break;
			cursor = page.cursor;
		}
		return n;
	}
}

function rowToSubmission(row) {
	return {
		id: row.id,
		name: row.name,
		phone: row.phone,
		source: row.source,
		direction: row.direction,
		score: row.score,
		total: row.total,
		durationMs: row.duration_ms ?? row.durationMs ?? 0,
		createdAt: row.created_at ?? row.createdAt ?? 0,
	};
}

/** 按绑定情况挑后端 */
export function createStore(env) {
	if (env.DB) return new D1Store(env.DB);
	if (env.KV) return new KVStore(env.KV);
	return null;
}
