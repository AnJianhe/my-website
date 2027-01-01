/**
 * 淘剧网（taoju2026.com）网页版一键下载：Worker 只做「播放页 → m3u8 地址」。
 *
 * GET /api/taoju/resolve?url=<播放页>
 *   返回 { ok, title, pageUrl, playlistUrl }
 *
 * 为什么不在这里读 m3u8：Cloudflare 的出口访问该站 CDN 的 m3u8 会 403，
 * 而 CDN 自身带 CORS（会按 Origin 返回 Access-Control-Allow-Origin），
 * 浏览器可以直接读 m3u8 和 .ts 分片，再把分片写进本地文件。
 * 这样每个视频只经过 Worker 一次（取播放页），下载流量不经过 Worker。
 */

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PAGE_HOST_SUFFIX = "taoju2026.com";

function jsonResponse(obj, status = 200) {
	return new Response(JSON.stringify(obj), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

/**
 * 只接受 taoju2026.com（含子域）的 http(s) 链接，并把 http 升成 https。
 * 返回规范化后的 URL 字符串；不合法返回 null。
 */
export function normalizeTaojuUrl(raw) {
	if (typeof raw !== "string" || raw.length > 2048) return null;
	let u;
	try {
		u = new URL(raw.trim());
	} catch {
		return null;
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") return null;
	const host = u.hostname.toLowerCase();
	if (host !== PAGE_HOST_SUFFIX && !host.endsWith("." + PAGE_HOST_SUFFIX)) return null;
	if (u.protocol === "http:") u.protocol = "https:";
	u.hash = "";
	return u.toString();
}

export function decodeHtmlEntities(value) {
	return String(value)
		.replace(/&amp;/gi, "&")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&#x27;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&nbsp;/gi, " ");
}

/**
 * 从播放页 HTML 里摸出 title 和 m3u8 地址。
 * 淘剧网用的是 MacCMS：var vod_name='…'; var player_aaaa={…};
 */
export function parseTaojuPage(html) {
	if (typeof html !== "string") return null;
	const m = html.match(/player_aaaa\s*=\s*(\{[\s\S]*?\})\s*(?:;|<\/script>)/i);
	if (!m) return null;
	let player;
	try {
		player = JSON.parse(m[1]);
	} catch {
		return null;
	}
	const url = String(player.url || "").trim();
	if (!url) return null;

	let title = "";
	const tm = html.match(/vod_name\s*=\s*'((?:[^'\\]|\\.)*)'/i) || html.match(/vod_name\s*=\s*"([^"]+)"/i);
	if (tm) title = tm[1];
	if (!title) {
		const tt = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
		if (tt) title = tt[1];
	}
	title = decodeHtmlEntities(title || "").replace(/\s+/g, " ").trim();
	const book = title.match(/《([^》]+)》/);
	if (book) title = book[1].trim();

	return { title, url, encrypted: Number(player.encrypt || 0) !== 0 };
}

async function handleResolve(requestUrl) {
	const raw = requestUrl.searchParams.get("url") || "";
	const pageUrl = normalizeTaojuUrl(raw);
	if (!pageUrl) throw new Error("只支持 taoju2026.com 的播放页链接");

	let pageResp;
	try {
		pageResp = await fetch(pageUrl, {
			redirect: "follow",
			signal: AbortSignal.timeout(15000),
			headers: {
				"user-agent": UA,
				accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
				"accept-language": "zh-CN,zh;q=0.9",
				referer: new URL(pageUrl).origin + "/",
			},
		});
	} catch {
		throw new Error("播放页打不开，稍后再试");
	}
	if (!pageResp.ok) throw new Error("播放页打不开（HTTP " + pageResp.status + "）");

	const html = await pageResp.text();
	const page = parseTaojuPage(html);
	if (!page) throw new Error("这个页面里没找到播放地址，确认是淘剧网的播放页");
	if (page.encrypted) throw new Error("这个视频是加密流，网页版暂时不支持");

	let playlistUrl;
	try {
		playlistUrl = new URL(page.url, pageUrl).toString();
	} catch {
		throw new Error("播放地址格式不对");
	}

	return jsonResponse({ ok: true, title: page.title || "未命名视频", pageUrl, playlistUrl });
}

export async function handleTaojuApi(request) {
	const requestUrl = new URL(request.url);
	try {
		if (requestUrl.pathname === "/api/taoju/resolve") {
			if (request.method !== "GET") return jsonResponse({ ok: false, error: "只支持 GET" }, 405);
			return await handleResolve(requestUrl);
		}
		return jsonResponse({ ok: false, error: "接口不存在" }, 404);
	} catch (error) {
		const message = error instanceof Error ? error.message : "服务暂时不可用";
		console.error("taoju api error:", message);
		return jsonResponse({ ok: false, error: message }, 502);
	}
}
