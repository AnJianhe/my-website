-- 工作室考核 · D1 建表语句
-- 用法：wrangler d1 execute studio-exam --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS sessions (
	id         TEXT PRIMARY KEY,
	name       TEXT NOT NULL,
	phone      TEXT NOT NULL,
	source     TEXT NOT NULL,
	direction  TEXT NOT NULL,
	questions  TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS submissions (
	id          TEXT PRIMARY KEY,
	name        TEXT NOT NULL,
	phone       TEXT NOT NULL,
	source      TEXT NOT NULL,
	direction   TEXT NOT NULL,
	score       INTEGER NOT NULL,
	total       INTEGER NOT NULL,
	duration_ms INTEGER NOT NULL DEFAULT 0,
	answers     TEXT NOT NULL,
	questions   TEXT,          -- 考生实际看到的题目快照（选项已打乱）
	created_at  INTEGER NOT NULL,
	ip          TEXT
);

CREATE INDEX IF NOT EXISTS idx_submissions_created ON submissions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_submissions_direction ON submissions (direction);

CREATE TABLE IF NOT EXISTS invites_used (
	hash    TEXT PRIMARY KEY,
	name    TEXT,
	phone   TEXT,
	used_at INTEGER NOT NULL
);
-- 同一手机号 30 天内不能重复考
CREATE TABLE IF NOT EXISTS phone_seen (
	phone   TEXT PRIMARY KEY,
	used_at INTEGER NOT NULL
);