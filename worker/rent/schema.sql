-- 租赁业务的权威存储（Cloudflare D1 / SQLite）
--
-- 为什么从 KV 搬过来：KV 没有事务、写入要几十秒才全球可见、list 每天只有 1000 次。
-- 结果就是「抢最后两台机器」时两个订单可能都判定成功（超卖）、到期释放可能误伤有效订单。
-- D1 是单主库 + 真事务，这些操作可以写成原子语句。
--
-- 约定：
--   · 时间一律存 UTC 毫秒整数；
--   · 金额存「分」还是「元」：保持和现有接口一致，用 REAL 存元（order.amount 就是元）；
--   · 状态字段用短字符串，取值在下面注释里列清楚，不用 ENUM（SQLite 无枚举）。

CREATE TABLE IF NOT EXISTS devices (
	id TEXT PRIMARY KEY,
	token_hash TEXT NOT NULL DEFAULT '',
	order_id TEXT NOT NULL DEFAULT '',           -- 当前占用它的订单号，空串表示空闲
	claimed_at INTEGER NOT NULL DEFAULT 0,
	label TEXT NOT NULL DEFAULT '',
	model TEXT NOT NULL DEFAULT '',
	serial TEXT NOT NULL DEFAULT '',
	note TEXT NOT NULL DEFAULT '',
	cost REAL,                                    -- 采购成本（元），NULL = 未设置
	acquired_at INTEGER,
	deployment_status TEXT NOT NULL DEFAULT 'pending_deployment', -- pending_deployment | ready
	expected_available_at INTEGER,
	last_seen_at INTEGER,
	agent_version TEXT NOT NULL DEFAULT '',
	updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_devices_free ON devices(order_id, deployment_status);

-- 设备历史：谁什么时候用过这台机器，换客户后仍然保留，用于追责
CREATE TABLE IF NOT EXISTS device_assignments (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	device_id TEXT NOT NULL,
	order_id TEXT NOT NULL,
	assigned_at INTEGER NOT NULL,
	released_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_assignments_device ON device_assignments(device_id, assigned_at);
-- 同一台设备同时只能有一条未释放的分配记录：这是防「一机两单」的最后一道约束。
CREATE UNIQUE INDEX IF NOT EXISTS idx_assignments_active ON device_assignments(device_id) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS orders (
	id TEXT PRIMARY KEY,                          -- 16 位十六进制
	status TEXT NOT NULL,                         -- pending | reserved | paid | refunded | cancelled
	name TEXT NOT NULL DEFAULT '',
	contact TEXT NOT NULL DEFAULT '',
	email TEXT NOT NULL DEFAULT '',
	platform TEXT NOT NULL DEFAULT '',
	tier TEXT NOT NULL DEFAULT '',
	months INTEGER NOT NULL DEFAULT 1,
	plan TEXT NOT NULL DEFAULT '',
	plan_name TEXT NOT NULL DEFAULT '',
	amount REAL NOT NULL DEFAULT 0,
	base_amount REAL NOT NULL DEFAULT 0,
	discount REAL NOT NULL DEFAULT 0,
	promo_code TEXT NOT NULL DEFAULT '',
	start_date TEXT NOT NULL DEFAULT '',
	note TEXT NOT NULL DEFAULT '',
	terms_version TEXT NOT NULL DEFAULT '',
	agreed_at INTEGER,
	created_at INTEGER NOT NULL,
	paid_at INTEGER NOT NULL DEFAULT 0,
	delivered_at INTEGER NOT NULL DEFAULT 0,
	expires_at INTEGER NOT NULL DEFAULT 0,
	released_at INTEGER NOT NULL DEFAULT 0,
	device_id TEXT NOT NULL DEFAULT '',
	delivery_id TEXT NOT NULL DEFAULT '',
	delivery_state TEXT NOT NULL DEFAULT '',      -- pending | done | failed
	uu_assist_id TEXT NOT NULL DEFAULT '',
	uu_code TEXT NOT NULL DEFAULT '',
	uu_pass TEXT NOT NULL DEFAULT '',
	uu_updated_at INTEGER NOT NULL DEFAULT 0,
	credential_mail_state TEXT NOT NULL DEFAULT '',
	is_test INTEGER NOT NULL DEFAULT 0,
	archived INTEGER NOT NULL DEFAULT 0,
	archived_at INTEGER NOT NULL DEFAULT 0,
	reset_required_at INTEGER NOT NULL DEFAULT 0,
	stock_unverified INTEGER NOT NULL DEFAULT 0,
	refund_amount REAL,
	refund_reason TEXT NOT NULL DEFAULT '',
	admin_note TEXT NOT NULL DEFAULT '',
	tags_json TEXT NOT NULL DEFAULT '[]',
	ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_device ON orders(device_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(email);

-- 交付任务：管理员发起一次交付就是一行
CREATE TABLE IF NOT EXISTS deliveries (
	id TEXT PRIMARY KEY,                          -- 16 位十六进制
	device_id TEXT NOT NULL,
	order_id TEXT NOT NULL,
	state TEXT NOT NULL,                          -- pending | done | failed
	created_at INTEGER NOT NULL,
	completed_at INTEGER NOT NULL DEFAULT 0,
	reset_required_at INTEGER NOT NULL DEFAULT 0,
	fail_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_deliveries_device ON deliveries(device_id, created_at);

-- 隔离重置：设备每次交付前必须上报一次
CREATE TABLE IF NOT EXISTS resets (
	device_id TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	ok INTEGER NOT NULL DEFAULT 0,
	items_json TEXT NOT NULL DEFAULT '[]',
	agent_version TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL DEFAULT ''
);

-- 定金台账：独立于整单支付状态
CREATE TABLE IF NOT EXISTS deposits (
	order_id TEXT PRIMARY KEY,
	amount REAL NOT NULL,
	order_amount REAL NOT NULL,
	status TEXT NOT NULL,                          -- pending_review | confirmed
	receipt_ref TEXT NOT NULL DEFAULT '',
	submitted_at INTEGER,
	confirmed_at INTEGER,
	confirmed_by TEXT NOT NULL DEFAULT '',
	reference TEXT NOT NULL DEFAULT '',
	estimated_delivery TEXT
);

-- 排队：无货时的先后顺序，position 越小越靠前
CREATE TABLE IF NOT EXISTS queue (
	order_id TEXT PRIMARY KEY,
	position INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_queue_position ON queue(position);

-- 审计：删除测试单、手动改价之类不可逆操作留痕
CREATE TABLE IF NOT EXISTS audit (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	at INTEGER NOT NULL,
	actor TEXT NOT NULL DEFAULT '',
	action TEXT NOT NULL,
	order_id TEXT NOT NULL DEFAULT '',
	device_id TEXT NOT NULL DEFAULT '',
	detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);
CREATE INDEX IF NOT EXISTS idx_audit_order ON audit(order_id);

-- 一键装机：一次性装机码。hash = SHA-256(code)，明文只在管理员签发响应里出现一次。
-- 核销权威是这里的单条条件 UPDATE（used_at=0 → now）；KV 的 enroll:<hash> 只是镜像。
CREATE TABLE IF NOT EXISTS enroll_codes (
	hash TEXT PRIMARY KEY,
	created_at INTEGER NOT NULL DEFAULT 0,
	expires_at INTEGER NOT NULL,
	used_at INTEGER NOT NULL DEFAULT 0,
	created_by TEXT NOT NULL DEFAULT '',
	device_id TEXT NOT NULL DEFAULT '',
	serial_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_enroll_codes_expires ON enroll_codes(expires_at);

-- 一键装机：规范化 SN → deviceId 的永久绑定。
-- serial_hash 主键保证一个 SN 只绑定一个 deviceId；device_id 唯一防止另一 SN 抢已绑定设备。
-- 运行时 enroll.js 也会幂等 CREATE TABLE IF NOT EXISTS，兼容尚未重新执行 schema.sql 的 D1。
CREATE TABLE IF NOT EXISTS enroll_serials (
	serial_hash TEXT PRIMARY KEY,
	serial TEXT NOT NULL,
	device_id TEXT NOT NULL UNIQUE,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

-- 一键装机：报名专属元数据（device-auth.js）。设备 token / 占用 / 台账主字段在既有
-- `devices` 表；这里只放 hardwareUuidHash、报名时间与 token 时间戳。
-- token_updated_at 用于 D1/KV token 新旧判定：迁移后的写方都同时写 D1，旧 KV 记录
-- 只有在它比这个时间新时才临时生效（滚动发布 / 迁移前轮换兼容）。
CREATE TABLE IF NOT EXISTS device_enroll_meta (
	device_id TEXT PRIMARY KEY,
	hardware_uuid_hash TEXT NOT NULL DEFAULT '',
	enrolled_at INTEGER NOT NULL DEFAULT 0,
	token_updated_at INTEGER NOT NULL DEFAULT 0,
	token_reset_at INTEGER NOT NULL DEFAULT 0,
	token_issued_at INTEGER NOT NULL DEFAULT 0
);

-- 一键装机：管理员初始密码的 AES-256-GCM 信封（JSON：v/alg/iv/ct/createdAt/updatedAt）。
-- 不存明文、不存密钥；D1 有行时不再读 KV `sec:device-admin:<id>`（只读兼容旧记录）。
CREATE TABLE IF NOT EXISTS device_admin_credentials (
	device_id TEXT PRIMARY KEY,
	envelope_json TEXT NOT NULL,
	created_at INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL DEFAULT 0
);

-- 站点登录（auth.js）：KV 写入额度耗尽时的会话/限流兜底。
-- 运行时 auth.js 也会幂等 CREATE TABLE IF NOT EXISTS，兼容尚未重新执行 schema.sql 的 D1。
-- 会话只存 token 的 SHA-256，限流只存 IP 的 SHA-256，均不存明文。
CREATE TABLE IF NOT EXISTS auth_sessions (
	token_hash TEXT PRIMARY KEY,
	user TEXT NOT NULL,
	exp INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_login_attempts (
	ip_hash TEXT PRIMARY KEY,
	count INTEGER NOT NULL,
	exp INTEGER NOT NULL
);

-- 设备心跳 / 指标 / 风险（heartbeat-d1.js）：绑定 RENT_DB 时由 /device/report 写入。
-- 这些字段以前写在 KV `dev:<设备号>`（每次心跳整条回写，每天约 576 次写）；现在 KV
-- 只保留 tokenHash / orderId / assignments / uuRotatePending 等鉴权与占用字段。
-- 运行时 heartbeat-d1.js 也会幂等 CREATE TABLE IF NOT EXISTS，兼容尚未重新执行 schema.sql 的 D1。
CREATE TABLE IF NOT EXISTS device_heartbeats (
	device_id TEXT PRIMARY KEY,
	last_seen_at INTEGER NOT NULL DEFAULT 0,
	agent_version TEXT NOT NULL DEFAULT '',
	metrics_json TEXT NOT NULL DEFAULT '{}',
	risk_json TEXT NOT NULL DEFAULT '{}',
	cpu_streak INTEGER NOT NULL DEFAULT 0,
	last_net_tx REAL NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL DEFAULT 0
);

-- 设备每日运行摘要（替代 KV `met:<设备号>:<北京日期>`，200 天留存）。
CREATE TABLE IF NOT EXISTS device_metric_days (
	device_id TEXT NOT NULL,
	day TEXT NOT NULL,
	max_cpu REAL NOT NULL DEFAULT 0,
	total_tx REAL NOT NULL DEFAULT 0,
	reports INTEGER NOT NULL DEFAULT 0,
	rule_hits INTEGER NOT NULL DEFAULT 0,
	codes_json TEXT NOT NULL DEFAULT '[]',
	procs_json TEXT NOT NULL DEFAULT '[]',
	updated_at INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (device_id, day)
);
CREATE INDEX IF NOT EXISTS idx_device_metric_days_day ON device_metric_days(day);

-- 设备风险告警记录（替代 KV `alt:<设备号>:<时间>`，200 天留存）。
CREATE TABLE IF NOT EXISTS device_alerts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	device_id TEXT NOT NULL,
	at INTEGER NOT NULL,
	level TEXT NOT NULL,
	codes_json TEXT NOT NULL DEFAULT '[]',
	detail_json TEXT NOT NULL DEFAULT '[]',
	created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_device_alerts_at ON device_alerts(at);

-- 告警去重窗口（替代 KV `ald:<设备号>:<规则码>` 与 `offline:<设备号>:<日期>`）。
CREATE TABLE IF NOT EXISTS alert_dedupe (
	key TEXT PRIMARY KEY,
	expires_at INTEGER NOT NULL
);

-- P1 未处理升级待办（替代 KV `esc:*`，3 小时 TTL；送达后删除）。
CREATE TABLE IF NOT EXISTS alert_escalations (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	lines_json TEXT NOT NULL DEFAULT '[]',
	due_at INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_escalations_due ON alert_escalations(due_at);

-- 一次性定时交付邮件（scheduled-delivery.js）：owner 手工插入一行，cron 每 15 分钟检查。
-- 到点后先原子抢占（pending → sending，attempts+1），再从 KV 读当前订单发正常的交付邮件；
-- 每行只尝试一次（at-most-once），结果写 sent / failed。due_at / claimed_at / sent_at 为毫秒时间戳。
-- 运行时 scheduled-delivery.js 也会幂等 CREATE TABLE IF NOT EXISTS，兼容尚未重新执行 schema.sql 的 D1。
-- 详见 docs/scheduled-delivery-email.md；不要通过公开接口写入本表。
CREATE TABLE IF NOT EXISTS scheduled_delivery_emails (
	id TEXT PRIMARY KEY,
	order_id TEXT NOT NULL,
	due_at INTEGER NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
	attempts INTEGER NOT NULL DEFAULT 0,
	claimed_at INTEGER,
	sent_at INTEGER,
	last_error TEXT,
	note TEXT
);
CREATE INDEX IF NOT EXISTS idx_scheduled_delivery_emails_due ON scheduled_delivery_emails(status, due_at);
