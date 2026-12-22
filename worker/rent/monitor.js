/**
 * 设备异常识别。
 *
 * 只看行为，不看内容：CPU/内存/磁盘/流量大小/进程名/连接数。
 * 不做「自动断机」——误伤正常客户的代价比风险大，一律先生成告警交给人看。
 */

/** 明显不该出现在租用机器上的进程名（小写比对） */
const DENY_PROCS = [
	"xmrig", "minerd", "cpuminer", "ethminer", "nbminer", "t-rex", "phoenixminer", "gminer", "lolminer",
	"nmap", "masscan", "zmap", "sqlmap", "hydra", "medusa", "gobuster", "dirbuster", "nikto",
	"sshpass", "smtp-sender", "sendmail-blast",
];

const GB = 1024 * 1024 * 1024;

/** 北京时间的日期字符串 YYYY-MM-DD */
export function beijingDay(ts) {
	return new Date(Number(ts) + 8 * 3600000).toISOString().slice(0, 10);
}

/**
 * 根据一次上报评估风险。
 * metrics 形如：
 *   { cpu: 0-100, mem: 0-100, diskUsed, diskTotal, netRx, netTx, connOut, mailPorts, procs: [] }
 * 返回 { level: "ok"|"P2"|"P1"|"P0", codes: [], detail: [] }
 */
export function evaluateMetrics(metrics, prev) {
	const codes = [];
	const detail = [];
	let level = "ok";
	const bump = (lv) => {
		const rank = { ok: 0, P2: 1, P1: 2, P0: 3 };
		if (rank[lv] > rank[level]) level = lv;
	};

	const cpu = Number(metrics.cpu);
	const procs = Array.isArray(metrics.procs) ? metrics.procs.map((p) => String(p).toLowerCase()) : [];
	const connOut = Number(metrics.connOut);
	const mailPorts = Number(metrics.mailPorts);
	const netTx = Number(metrics.netTx);

	// ① 挖矿进程 —— 直接 P0
	const miners = procs.filter((p) => /xmrig|minerd|cpuminer|ethminer|nbminer|t-rex|phoenixminer|gminer|lolminer/.test(p));
	if (miners.length) {
		codes.push("mining-process");
		detail.push("检测到挖矿程序：" + miners.slice(0, 3).join(", "));
		bump("P0");
	}

	// ② 攻击/扫描工具 —— P0
	const scanners = procs.filter((p) => /^(nmap|masscan|zmap|sqlmap|hydra|medusa|gobuster|dirbuster|nikto)$/.test(p));
	if (scanners.length) {
		codes.push("attack-tool");
		detail.push("检测到扫描/破解工具：" + scanners.join(", "));
		bump("P0");
	}

	// ③ 大量对外连接 —— P0（疑似扫描或发起攻击）
	if (Number.isFinite(connOut) && connOut >= 800) {
		codes.push("mass-outbound");
		detail.push("对外连接数异常：" + connOut + " 个");
		bump("P0");
	}

	// ④ 邮件端口出站 —— P0（疑似发垃圾邮件）
	if (Number.isFinite(mailPorts) && mailPorts > 20) {
		codes.push("smtp-outbound");
		detail.push("邮件端口出站连接：" + mailPorts + " 个");
		bump("P0");
	}

	// ⑤ CPU 持续高负载 —— P1（连续三次 >=90 才算，避免编译误报）
	const prevStreak = prev && Number.isFinite(prev.cpuStreak) ? prev.cpuStreak : 0;
	const streak = Number.isFinite(cpu) && cpu >= 90 ? prevStreak + 1 : 0;
	if (streak >= 3) {
		codes.push("high-cpu");
		detail.push("CPU 连续 " + streak + " 次上报高于 90%（当前 " + Math.round(cpu) + "%）");
		bump("P1");
	}

	// ⑥ 上行流量异常 —— P1（疑似批量上传/外发数据）
	if (Number.isFinite(netTx) && netTx > 20 * GB) {
		codes.push("high-upload");
		detail.push("上行流量 " + (netTx / GB).toFixed(1) + " GB，超过 20 GB 阈值");
		bump("P1");
	}

	return { level, codes, detail, cpuStreak: streak };
}

/** 生成一次上报要保存的运行指标快照（只保留白名单字段，进程名做远程控制优先裁剪）。 */
export function snapshotMetrics(metrics, now) {
	return {
		at: now,
		cpu: Number(metrics.cpu) || 0,
		mem: Number(metrics.mem) || 0,
		diskUsed: Number(metrics.diskUsed) || 0,
		diskTotal: Number(metrics.diskTotal) || 0,
		netRx: Number(metrics.netRx) || 0,
		netTx: Number(metrics.netTx) || 0,
		connOut: Number(metrics.connOut) || 0,
		mailPorts: Number(metrics.mailPorts) || 0,
		// 只留前 80 条会把排在前面的远程控制进程（UU/NetEase 之类）挤掉，
		// 于是「这台机器上 UU 到底在不在跑」从心跳里永远看不出来。
		// 这里先挑出远程控制类进程、再补前 80 条，去重后上限 120。
		procs: (() => {
			const list = Array.isArray(metrics.procs) ? metrics.procs.map((p) => String(p)) : [];
			const watch = list.filter((p) => /uu|netease|gameviewer|todesk|anydesk|teamviewer|sunlogin|rustdesk|parsec|vnc/i.test(p));
			const out = [];
			for (const p of [...watch, ...list.slice(0, 80)]) {
				if (out.length >= 120) break;
				if (!out.includes(p)) out.push(p);
			}
			return out;
		})(),
	};
}

/**
 * 纯计算：根据上一次状态评估风险，并得出本次上报拥有的字段（metrics/risk/lastSeenAt/
 * cpuStreak/lastNetTx/agentVersion）。KV 路径与 D1 路径共用，避免两套口径漂移。
 * prev 可以是 KV 设备记录，也可以是 D1 心跳行（只需 cpuStreak/lastNetTx/agentVersion）。
 */
export function computeHeartbeatUpdate(prev, metrics, agentVersion, now) {
	const base = prev && typeof prev === "object" ? prev : {};
	const verdict = evaluateMetrics(metrics, base);
	const next = {
		metrics: snapshotMetrics(metrics, now),
		cpuStreak: verdict.cpuStreak,
		risk: { level: verdict.level, codes: verdict.codes, detail: verdict.detail, at: now },
		lastSeenAt: now,
		lastNetTx: Number(metrics.netTx) || 0,
	};
	const version = typeof agentVersion === "string" ? agentVersion : "";
	if (version) next.agentVersion = version;
	else if (typeof base.agentVersion === "string" && base.agentVersion) next.agentVersion = base.agentVersion;
	return { verdict, next, prevTx: Number(base.lastNetTx) || 0, curTx: next.lastNetTx };
}

/**
 * 把一次上报合并进每日摘要（字段与 KV 的 met:<设备>:<北京日期> 完全一致）。
 * 传入 day 为 null 时初始化当天记录；修改并返回该对象。
 */
export function updateMetricDay(day, deviceId, metrics, verdict, prevTx, curTx, now) {
	const out = day && typeof day === "object" && !Array.isArray(day)
		? day
		: { deviceId, day: beijingDay(now), maxCpu: 0, totalTx: 0, reports: 0, ruleHits: 0, codes: [], procs: [] };
	if (!Array.isArray(out.codes)) out.codes = [];
	if (!Array.isArray(out.procs)) out.procs = [];
	if (!out.deviceId) out.deviceId = deviceId;
	if (!out.day) out.day = beijingDay(now);
	if (curTx > prevTx) out.totalTx = (Number(out.totalTx) || 0) + (curTx - prevTx);
	out.reports = (Number(out.reports) || 0) + 1;
	out.maxCpu = Math.max(Number(out.maxCpu) || 0, Number(metrics.cpu) || 0);
	if (verdict.level !== "ok") {
		out.ruleHits = (Number(out.ruleHits) || 0) + 1;
		for (const code of verdict.codes) if (!out.codes.includes(code)) out.codes.push(code);
		// 只有命中规则时才记进程名快照，平时不记，省空间
		if (Array.isArray(metrics.procs) && out.procs.length < 80) {
			out.procs = [...new Set([...out.procs, ...metrics.procs.slice(0, 40)])].slice(0, 80);
		}
	}
	out.updatedAt = now;
	return out;
}

/**
 * 把一次上报写入设备记录，并判断要不要告警（未绑定 RENT_DB 时使用；D1 路径见 heartbeat-d1.js）。
 * 返回 { risk, alert } —— alert 为 null 表示不用报警。
 */
export async function recordMetrics(kv, deviceId, metrics, agentVersion) {
	const key = "dev:" + deviceId;
	const raw = await kv.get(key);
	let rec = {};
	try {
		rec = raw ? JSON.parse(raw) : {};
	} catch {
		rec = {};
	}
	if (!rec || typeof rec !== "object") rec = {};
	const now = Date.now();
	const { verdict, next, prevTx, curTx } = computeHeartbeatUpdate(rec, metrics, agentVersion, now);
	Object.assign(rec, next);

	// —— 每日摘要（留存 200 天，用于事后追溯，满足《网络安全法》6 个月要求）——
	const dayKey = "met:" + deviceId + ":" + beijingDay(now);
	let day = null;
	try {
		const rawDay = await kv.get(dayKey);
		day = rawDay ? JSON.parse(rawDay) : null;
	} catch {
		day = null;
	}
	day = updateMetricDay(day, deviceId, metrics, verdict, prevTx, curTx, now);
	await kv.put(dayKey, JSON.stringify(day), { expirationTtl: 60 * 60 * 24 * 200 });
	await kv.put(key, JSON.stringify(rec));

	if (verdict.level === "ok") return { risk: rec.risk, alert: null };
	return { risk: rec.risk, alert: { deviceId, level: verdict.level, codes: verdict.codes, detail: verdict.detail } };
}
