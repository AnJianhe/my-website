import { listKv } from "./kv-list.js";
/**
 * 极简访问统计：Worker 侧直接记录，不依赖前端脚本。
 *
 * 存储：KV（绑定名 STATS），每条访问一个 key，30 天自动过期。
 * 查看：GET /_stats?token=<STATS_TOKEN>
 *
 * 未配置 KV 绑定时静默跳过，绝不影响正常访问。
 */

const TTL = 60 * 60 * 24 * 30; // 30 天
const RECENT_LIMIT = 300;

/* ---------- UA 解析（够用就行，不引依赖） ---------- */

function parseUA(ua) {
	const u = ua || "";
	let browser = "未知";
	if (/Edg\//.test(u)) browser = "Edge";
	else if (/OPR\/|Opera/.test(u)) browser = "Opera";
	else if (/Firefox\//.test(u)) browser = "Firefox";
	else if (/MicroMessenger/.test(u)) browser = "微信";
	else if (/Chrome\//.test(u)) browser = "Chrome";
	else if (/Safari\//.test(u)) browser = "Safari";
	else if (/curl|Wget|python-requests|Go-http|okhttp/.test(u)) browser = "程序";

	let os = "未知";
	if (/Windows NT 10/.test(u)) os = "Windows 10/11";
	else if (/Windows/.test(u)) os = "Windows";
	else if (/iPhone|iPad|iPod/.test(u)) os = "iOS";
	else if (/Android/.test(u)) os = "Android";
	else if (/Mac OS X/.test(u)) os = "macOS";
	else if (/Linux/.test(u)) os = "Linux";

	let device = "桌面";
	if (/iPad|Tablet/.test(u)) device = "平板";
	else if (/Mobile|iPhone|Android.*Mobile/.test(u)) device = "手机";
	if (/bot|crawler|spider|slurp|bingpreview/i.test(u)) device = "爬虫";

	return { browser, os, device };
}

function ipKind(ip) {
	if (!ip) return "unknown";
	if (ip.includes(":")) return "IPv6";
	return "IPv4";
}

/* ---------- 是否记录 ---------- */

/* 扫描器常用路径：命中直接不记 */
const SCANNER_PATHS = [
	"/.env", "/.git", "/.aws", "/.svn", "/.ssh", "/.well-known/pki-validation",
	"/wp-admin", "/wp-login", "/wp-content", "/wp-includes", "/xmlrpc.php",
	"/phpmyadmin", "/pma", "/myadmin", "/cgi-bin", "/vendor/", "/config",
	"/admin", "/administrator", "/login", "/manager", "/hudson", "/actuator",
	"/solr", "/console", "/owa", "/autodiscover", "/ecp", "/rpc", "/api/",
	"/boaform", "/hnap1", "/GponForm", "/SDK/", "/favicon.ico",
];

function isBotUA(ua) {
	return /bot|crawler|spider|slurp|bingpreview|facebookexternalhit|curl|wget|python-requests|go-http-client|okhttp|java\/|libwww|scrapy|headlesschrome|lighthouse|monitor|uptime|pingdom|ahrefs|semrush|mj12|dotbot|petalbot|yandex|bytespider|gptbot|claude-web|ccbot/i.test(
		ua || "",
	);
}

/* 机房 / 云厂商：命中就不记（这些 IP 上不会有真读者） */
const DC_ORG = /tencent|digitalocean|google llc|google cloud|ovh|hostpapa|web2objects|biterika|mullvad|komi llc|amazon|microsoft corporation|azure|hetzner|linode|akamai|vultr|oracle|contabo|colo ?crossing|choopa|leaseweb|psychz|zenlayer|ucloud|alibaba|aliyun|huawei cloud|cloudflare|collier quay|collyer quay|customer pool|selectel|timeweb|aeza|melbicom|serverius|hostkey|itldc|ihor|first byte|chang way|the constant company|private customer/i;

const DC_ASN = new Set([
	"15169", "396982", "16509", "14618", "8075", "14061", "16276", "24940", "63949",
	"20473", "13335", "45102", "45090", "132203", "132591", "45030", "40065", "36352",
	"40676", "30633", "199524", "200651", "212238", "49505", "208091", "216139", "61138",
	"9009", "49447", "214961", "200373", "210644", "398324", "397630", "60068", "212317",
]);

function isDatacenter(cf) {
	if (!cf) return false;
	const org = cf.asOrganization || "";
	const asn = String(cf.asn || "");
	if (DC_ASN.has(asn)) return true;
	if (org && DC_ORG.test(org)) return true;
	return false;
}

// 返回 "ok" 或过滤原因；datacenter 会被单独留一条精简记录，便于判断“有没有人来过”。
function trackVerdict(request, url) {
	if (request.method !== "GET") return "method";

	const p = url.pathname.toLowerCase();
	if (p.startsWith("/_astro/") || p.startsWith("/assets/") || p.startsWith("/pio/")) return "asset";
	if (p === "/_stats" || p === "/_hit") return "self";

	// 扫描器路径
	if (SCANNER_PATHS.some((s) => p.startsWith(s.toLowerCase()))) return "scanner";

	// 只记「页面」，且必须是带斜杠的规范地址
	// （不带斜杠的会被 308 跳到带斜杠，记两遍就是重复）
	const last = p.split("/").pop() || "";
	if (last.includes(".")) return "asset";
	if (!p.endsWith("/")) return "noslash";

	// 机房 / 云厂商直接排除
	if (isDatacenter(request.cf)) return "datacenter";

	// 爬虫 / 脚本 UA
	const ua = request.headers.get("user-agent") || "";
	if (!ua || isBotUA(ua)) return "bot";

	if (request.headers.get("dnt") === "1") return "dnt";

	// 真实浏览器导航：现代浏览器都会带 sec-fetch-mode: navigate
	const mode = request.headers.get("sec-fetch-mode");
	if (mode) {
		if (mode !== "navigate") return "mode";
	} else {
		// 老浏览器没有该头时，退回看 Accept
		const accept = request.headers.get("accept") || "";
		if (!accept.includes("text/html")) return "accept";
	}

	return "ok";
}

/**
 * 被机房/VPN 过滤的访问：只记时间、路径、国家、ASN，不存 IP，保留 24 小时。
 *
 * KV 免费版每天只有 1000 次写入，和登录会话、设备心跳共用。这里只是留个“有没有人来过”的痕迹，
 * 不需要每个 IP 每分钟一条：按「ASN + 路径 + 北京日期」每天只写一条，先读后写，读不占写入额度。
 */
async function recordFilteredVisit(request, env, url) {
	try {
		const cf = request.cf || {};
		const asn = Number.isFinite(cf.asn) ? String(cf.asn) : "";
		const sig = "x|" + asn + "|" + url.pathname;
		let h = 0;
		for (let i = 0; i < sig.length; i++) h = (h * 31 + sig.charCodeAt(i)) | 0;
		const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
		const key = "vx:" + (h >>> 0).toString(36) + ":" + day;
		if (await env.STATS.get(key)) return;
		const rec = {
			t: Date.now(),
			p: url.pathname,
			c: typeof cf.country === "string" ? cf.country : "",
			asn,
			asorg: typeof cf.asOrganization === "string" ? cf.asOrganization.slice(0, 60) : "",
			why: "datacenter",
		};
		await env.STATS.put(key, JSON.stringify(rec), { expirationTtl: 86400 });
	} catch { /* 统计失败绝不影响页面 */ }
}

/* ---------- 记录 ---------- */

export async function trackVisit(request, env, ctx) {
	if (!env.STATS) return;
	const url = new URL(request.url);
	const verdict = trackVerdict(request, url);
	if (verdict !== "ok") {
		// 机房/VPN 出口不算真实访客，但留一条精简记录（不存 IP），
		// 这样“今天有没有人打开过”还能判断出来。
		if (verdict === "datacenter") ctx.waitUntil(recordFilteredVisit(request, env, url));
		return;
	}

	const ip = request.headers.get("cf-connecting-ip") || "";
	const cf = request.cf || {};
	const ua = request.headers.get("user-agent") || "";
	const { browser, os, device } = parseUA(ua);

	const rec = {
		t: Date.now(),
		p: url.pathname,
		ip,
		ipk: ipKind(ip),
		br: browser,
		os,
		dev: device,
		c: cf.country || "",
		city: cf.city || "",
		reg: cf.region || "",
		asn: cf.asn || "",
		asorg: cf.asOrganization || "",
		ref: (request.headers.get("referer") || "").slice(0, 200),
		ua: ua.slice(0, 180),
	};

	// 同 IP 同页面同一分钟内只记一条：key 直接按分钟分桶，天然去重，一次访问只写 1 次 KV。
	// 之前先写 60 秒去重键、再写记录（2 次写入），会把每天 1000 次的 KV 写入额度耗在统计上。
	let h = 0;
	const sig = ip + "|" + rec.p;
	for (let i = 0; i < sig.length; i++) h = (h * 31 + sig.charCodeAt(i)) | 0;
	const minute = Math.floor(Date.now() / 60000);
	// key 仍以时间开头，保持和旧格式一样按时间排序（管理端只 list 前 1000 个，不能打乱顺序）。
	const key = "v:" + minute.toString(36) + ":" + (h >>> 0).toString(36);
	const job = (async () => {
		// 这一分钟已经记过就跳过（读不占 KV 写入额度）；key 带分钟桶，并发漏读也只会覆盖同一条。
		if (await env.STATS.get(key)) return;
		await env.STATS.put(key, JSON.stringify(rec), { expirationTtl: TTL });
	})();
	const p = job.catch(() => {});
	if (ctx && ctx.waitUntil) ctx.waitUntil(p);
	return p;
}

/* ---------- 常量时间比较 ---------- */

function safeEqual(a, b) {
	if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
	let out = 0;
	for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return out === 0;
}

/* ---------- 管理员聚合 ---------- */

/**
 * 不执行鉴权：只能由已验证管理员会话的路由调用，响应应设置 no-store。
 * 与旧 /_stats 接口独立；不返回访问明细、IP、UA 或完整 Referer。
 * KV 只列出 v: 前缀的首批最多 1000 个 key（按 key 排序，不保证最近），
 * 且访问记录写入后 30 天过期；所有数字均仅代表该样本，非全站累计。
 */
export async function getStatsSummary(env) {
	if (!env.STATS) throw new Error("STATS KV not bound");
	const limit = 1000;
	const list = await listKv(env.STATS, "http.admin.stats", { prefix: "v:", limit });
	const records = [];
	for (let i = 0; i < list.keys.length; i += 40) {
		const vals = await Promise.all(list.keys.slice(i, i + 40).map((key) => env.STATS.get(key.name)));
		for (const value of vals) {
			if (!value) continue;
			try {
				const record = JSON.parse(value);
				if (record && typeof record === "object" && Number.isFinite(record.t) && !Number.isNaN(new Date(record.t + 8 * 3600000).getTime())) records.push(record);
			} catch {}
		}
	}
	const countBy = (fn, max) => {
		const counts = new Map();
		for (const r of records) {
			const key = fn(r);
			if (typeof key === "string" && key) counts.set(key, (counts.get(key) || 0) + 1);
		}
		return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, max);
	};
	// 路径和来源是访客可控字符串，剔除看似 IP 的值，避免通过聚合维度间接泄露。
	const hasIp = (s) => /(?:\d{1,3}\.){3}\d{1,3}|(?:[a-f\d]{0,4}:){2,}[a-f\d]{0,4}/i.test(s);
	const refHost = (r) => {
		try {
			const url = new URL(r.ref);
			if (!["http:", "https:"].includes(url.protocol) || /(^|\.)mycathe\.com$/i.test(url.hostname) || hasIp(url.hostname)) return "";
			return url.host;
		} catch { return ""; }
	};
	const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
	return {
		ok: true,
		generatedAt: new Date().toISOString(),
		total: records.length,
		today,
		todayCount: records.filter((r) => new Date(r.t + 8 * 3600000).toISOString().slice(0, 10) === today).length,
		uniqIps: new Set(records.map((r) => r.ip).filter((ip) => typeof ip === "string" && ip)).size,
		v6: records.filter((r) => r.ipk === "IPv6").length,
		pages: countBy((r) => typeof r.p === "string" && r.p.startsWith("/") && !hasIp(r.p) ? r.p.split(/[?#]/, 1)[0] : "", 30),
		browsers: countBy((r) => ["Edge", "Opera", "Firefox", "微信", "Chrome", "Safari", "程序", "未知"].includes(r.br) ? r.br : "", 10),
		oses: countBy((r) => ["Windows 10/11", "Windows", "iOS", "Android", "macOS", "Linux", "未知"].includes(r.os) ? r.os : "", 10),
		devices: countBy((r) => ["桌面", "平板", "手机", "爬虫"].includes(r.dev) ? r.dev : "", 10),
		countries: countBy((r) => typeof r.c === "string" && /^[A-Z]{2}$/.test(r.c) ? r.c : "", 10),
		refs: countBy(refHost, 10),
		limits: { retentionDays: 30, maxKeys: limit, listedKeys: list.keys.length, listComplete: list.list_complete === true, ordering: "kv-key", recentLimit: false },
	};
}

/* ---------- 后台 ---------- */

export async function handleStats(request, env) {
	if (!env.STATS) return json({ ok: false, error: "KV 未绑定：请在 Cloudflare 控制台给 Worker 绑定 KV，变量名 STATS" }, 500);

	const url = new URL(request.url);

	// 诊断：?diag=1 只看配置是否就位，不返回任何数据
	if (url.searchParams.get("diag") === "1") {
		return json({
			ok: true,
			kvBound: !!env.STATS,
			tokenConfigured: !!env.STATS_TOKEN,
			kvTokenConfigured: env.STATS ? !!(await env.STATS.get("config:token")) : false,
			worker: "my-website",
		});
	}

	const token = url.searchParams.get("token") || request.headers.get("x-stats-token") || "";

	// 期望的密码：优先用运行时 Secret，没有就退到 KV 里的 config:token
	let expected = env.STATS_TOKEN || "";
	if (!expected) {
		try {
			expected = (await env.STATS.get("config:token")) || "";
		} catch {}
	}

	if (!expected || !safeEqual(token, expected)) {
		return new Response("Not Found", { status: 404 });
	}

	const list = await listKv(env.STATS, "http.stats", { prefix: "v:", limit: 1000 });
	const keys = list.keys.map((k) => k.name);

	// 分批并发取值
	const records = [];
	for (let i = 0; i < keys.length; i += 40) {
		const batch = keys.slice(i, i + 40);
		const vals = await Promise.all(batch.map((k) => env.STATS.get(k)));
		vals.forEach((v) => {
			if (!v) return;
			try {
				records.push(JSON.parse(v));
			} catch {}
		});
	}

	records.sort((a, b) => b.t - a.t);

	const total = records.length;
	const uniqIps = new Set(records.map((r) => r.ip)).size;
	const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
	const todayCount = records.filter((r) => new Date(r.t + 8 * 3600 * 1000).toISOString().slice(0, 10) === today).length;

	const countBy = (fn) => {
		const m = new Map();
		records.forEach((r) => {
			const k = fn(r);
			if (!k) return;
			m.set(k, (m.get(k) || 0) + 1);
		});
		return [...m.entries()].sort((a, b) => b[1] - a[1]);
	};

	const data = {
		ok: true,
		generatedAt: new Date().toISOString(),
		total,
		today,
		todayCount,
		uniqIps,
		v6: records.filter((r) => r.ipk === "IPv6").length,
		pages: countBy((r) => r.p).slice(0, 30),
		browsers: countBy((r) => r.br).slice(0, 10),
		oses: countBy((r) => r.os).slice(0, 10),
		devices: countBy((r) => r.dev).slice(0, 10),
		countries: countBy((r) => r.c).slice(0, 10),
		refs: countBy((r) => r.ref && !r.ref.includes("mycathe.com") ? new URL(r.ref).host : "").slice(0, 10),
		recent: records.slice(0, RECENT_LIMIT),
	};

	if (url.searchParams.get("format") === "json") return json(data);

	return new Response(renderHTML(data), {
		headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
	});
}

function json(obj, status = 200) {
	return new Response(JSON.stringify(obj, null, 2), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

function esc(s) {
	return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function fmtTime(ts) {
	const d = new Date(ts + 8 * 3600 * 1000);
	return d.toISOString().replace("T", " ").slice(0, 19);
}

function table(rows, head) {
	return `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
}

function renderHTML(d) {
	const stat = (label, val) => `<div class="card"><div class="k">${label}</div><div class="v">${val}</div></div>`;
	const listRows = (arr) =>
		arr.map(([k, n]) => `<tr><td>${esc(k)}</td><td class="n">${n}</td></tr>`).join("") || `<tr><td colspan="2" class="muted">暂无</td></tr>`;

	const recentRows = d.recent
		.map(
			(r) => `<tr>
	<td class="mono">${fmtTime(r.t)}</td>
	<td class="mono">${esc(r.ip)} <span class="tag ${r.ipk === "IPv6" ? "v6" : ""}">${esc(r.ipk)}</span></td>
	<td>${esc([r.c, r.city].filter(Boolean).join(" · ") || "-")}</td>
	<td>${esc(r.br)} / ${esc(r.os)} / ${esc(r.dev)}</td>
	<td class="mono">${esc(r.p)}</td>
	<td class="mono small">${esc(r.asorg || r.ref || "")}</td>
</tr>`,
		)
		.join("") || `<tr><td colspan="6" class="muted">还没有记录</td></tr>`;

	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>访问统计</title>
<style>
:root{color-scheme:dark}
body{margin:0;padding:28px;background:#0b1019;color:#e7eef6;font:14px/1.6 "Microsoft YaHei",system-ui,sans-serif}
h1{font-size:22px;margin:0 0 4px}
.sub{color:#7f93a6;font-size:12px;margin-bottom:22px}
.cards{display:flex;flex-wrap:wrap;gap:12px;margin-bottom:26px}
.card{background:#121a26;border:1px solid #1e2a3a;border-radius:12px;padding:14px 18px;min-width:120px}
.card .k{color:#7f93a6;font-size:12px}
.card .v{font-size:24px;font-weight:700;margin-top:2px;color:#a8f2d7}
h2{font-size:15px;margin:26px 0 10px;color:#9bc8ff;font-weight:600}
table{width:100%;border-collapse:collapse;background:#121a26;border:1px solid #1e2a3a;border-radius:10px;overflow:hidden}
th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #1a2432;font-size:13px;vertical-align:top}
th{background:#0f1723;color:#8ea3b6;font-weight:600;font-size:12px}
tr:last-child td{border-bottom:none}
.n{text-align:right;font-variant-numeric:tabular-nums}
.mono{font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
.small{font-size:11.5px;color:#7f93a6}
.muted{color:#5d6b7a}
.tag{padding:1px 6px;border-radius:99px;background:#1b2836;color:#8ea3b6;font-size:10.5px}
.tag.v6{background:#1f3a2f;color:#8ff0c8}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:20px}
@media(max-width:820px){.grid2{grid-template-columns:1fr}}
</style></head><body>
<h1>访问统计</h1>
<div class="sub">生成于 ${esc(fmtTime(Date.now()))} · 保留最近 30 天 · 最多读取 1000 条</div>
<div class="cards">
  ${stat("总访问 (PV)", d.total)}
  ${stat("独立 IP", d.uniqIps)}
  ${stat("今日", d.todayCount)}
  ${stat("IPv6 访问", d.v6)}
</div>
<div class="grid2">
  <div><h2>热门页面</h2>${table(listRows(d.pages), ["路径", "次数"])}</div>
  <div><h2>来源站点</h2>${table(listRows(d.refs), ["来源", "次数"])}</div>
</div>
<div class="grid2">
  <div><h2>浏览器</h2>${table(listRows(d.browsers), ["浏览器", "次数"])}</div>
  <div><h2>系统 / 设备</h2>${table(listRows(d.oses.concat(d.devices)), ["项", "次数"])}</div>
</div>
<h2>地区</h2>${table(listRows(d.countries), ["国家/地区", "次数"])}
<h2>最近访问（最多 300 条）</h2>
${table(recentRows, ["时间", "IP", "地区", "浏览器 / 系统 / 设备", "页面", "ASN / 来源"])}
</body></html>`;
}
