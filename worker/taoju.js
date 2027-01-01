/**
 * 淘剧网（taoju2026.com）网页版一键下载的 Worker 接口。
 *
 * GET /api/taoju/resolve?url=<播放页>
 *   服务端打开播放页 → player_aaaa → m3u8 → 分片清单（同源代理用 token 授权主机）。
 *
 * GET /api/taoju/seg?u=<分片地址>&t=<token>
 *   代理单个 .ts 分片。token 里带 HMAC，浏览器只能取解析结果里出现过的主机。
 */

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PAGE_HOST_SUFFIX = "taoju2026.com";
const SIGN_SECRET = "mycathe-taoju-segment-host-token-v1";

const encoder = new TextEncoder();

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

/** master playlist → 取带宽最高的那个子播放列表。不是 master 返回 null。 */
export function parseMasterPlaylist(text, baseUrl) {
	if (typeof text !== "string") return null;
	const lines = text.split(/\r?\n/).map((line) => line.trim());
	const variants = [];
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
		const bw = lines[i].match(/BANDWIDTH=(\d+)/i);
		let j = i + 1;
		while (j < lines.length && (!lines[j] || lines[j].startsWith("#"))) j++;
		if (j < lines.length) {
			try {
				variants.push({ url: new URL(lines[j], baseUrl).toString(), bandwidth: bw ? Number(bw[1]) : 0 });
			} catch {
				/* 忽略坏行 */
			}
		}
		i = j;
	}
	if (!variants.length) return null;
	variants.sort((a, b) => b.bandwidth - a.bandwidth);
	return variants[0];
}

/** media playlist → { segments: [{url, duration}], duration, encrypted } */
export function parseMediaPlaylist(text, baseUrl) {
	const result = { segments: [], duration: 0, encrypted: false };
	if (typeof text !== "string") return result;
	const lines = text.split(/\r?\n/).map((line) => line.trim());
	let pending = 0;

	for (const line of lines) {
		if (!line) continue;
		if (line.startsWith("#")) {
			if (/^#EXT-X-KEY:/i.test(line) && !/METHOD=NONE/i.test(line)) result.encrypted = true;
			if (line.startsWith("#EXTINF:")) pending = Number.parseFloat(line.slice(8).split(",")[0]) || 0;
			continue;
		}
		try {
			result.segments.push({ url: new URL(line, baseUrl).toString(), duration: pending });
			result.duration += pending;
		} catch {
			/* 忽略坏行 */
		}
		pending = 0;
	}

	return result;
}

function toBase64Url(bytes) {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
	const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
	const binary = atob(padded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

let signingKeyPromise;
function signingKey() {
	if (!signingKeyPromise) {
		signingKeyPromise = crypto.subtle.importKey(
			"raw",
			encoder.encode(SIGN_SECRET),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
	}
	return signingKeyPromise;
}

async function hmacBase64Url(payload) {
	const key = await signingKey();
	const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
	return toBase64Url(new Uint8Array(sig));
}

/** 把主机名清单签成 token。 */
export async function signHosts(hosts) {
	const sorted = [...new Set((hosts || []).map((h) => String(h).toLowerCase()).filter(Boolean))].sort();
	const payload = toBase64Url(encoder.encode(JSON.stringify(sorted)));
	return payload + "." + (await hmacBase64Url(payload));
}

/** 校验 token，成功返回主机名数组，失败返回 null。 */
export async function verifyHosts(token) {
	if (typeof token !== "string" || token.length > 8192) return null;
	const parts = token.split(".");
	if (parts.length !== 2) return null;
	try {
		const expected = await hmacBase64Url(parts[0]);
		if (expected !== parts[1]) return null;
		return JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0])));
	} catch {
		return null;
	}
}

function timeoutFetch(target, headers, timeoutMs) {
	return fetch(target, { headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
}

async function fetchPlaylistText(target, pageUrl) {
	let resp;
	try {
		resp = await timeoutFetch(target, { "user-agent": UA, referer: pageUrl, accept: "*/*" }, 20000);
	} catch {
		throw new Error("读取播放列表超时了，稍后再试");
	}
	if (!resp.ok) throw new Error("播放列表打不开（HTTP " + resp.status + "）");
	return resp.text();
}

async function handleResolve(requestUrl) {
	const raw = requestUrl.searchParams.get("url") || "";
	const pageUrl = normalizeTaojuUrl(raw);
	if (!pageUrl) throw new Error("只支持 taoju2026.com 的播放页链接");

	let pageResp;
	try {
		pageResp = await timeoutFetch(
			pageUrl,
			{
				"user-agent": UA,
				accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
				"accept-language": "zh-CN,zh;q=0.9",
				referer: new URL(pageUrl).origin + "/",
			},
			15000,
		);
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

	let playlistText = await fetchPlaylistText(playlistUrl, pageUrl);
	const master = parseMasterPlaylist(playlistText, playlistUrl);
	if (master) {
		playlistUrl = master.url;
		playlistText = await fetchPlaylistText(playlistUrl, pageUrl);
	}

	const media = parseMediaPlaylist(playlistText, playlistUrl);
	if (media.encrypted) throw new Error("这个视频是加密流，网页版暂时不支持");
	if (!media.segments.length) throw new Error("播放列表是空的");

	const hosts = new Set();
	for (const seg of media.segments) {
		try {
			hosts.add(new URL(seg.url).hostname.toLowerCase());
		} catch {
			/* ignore */
		}
	}

	return jsonResponse({
		ok: true,
		title: page.title || "未命名视频",
		pageUrl,
		duration: Math.round(media.duration * 10) / 10,
		count: media.segments.length,
		segments: media.segments.map((seg) => seg.url),
		token: await signHosts([...hosts]),
	});
}

async function handleSegment(requestUrl) {
	const raw = requestUrl.searchParams.get("u") || "";
	const token = requestUrl.searchParams.get("t") || "";
	const hosts = await verifyHosts(token);
	if (!hosts || !hosts.length) return jsonResponse({ ok: false, error: "下载令牌无效，请重新粘贴链接" }, 403);

	let segUrl;
	try {
		segUrl = new URL(raw);
	} catch {
		return jsonResponse({ ok: false, error: "分片地址不对" }, 400);
	}
	if (segUrl.protocol !== "https:" && segUrl.protocol !== "http:") {
		return jsonResponse({ ok: false, error: "分片地址不对" }, 400);
	}
	if (!hosts.includes(segUrl.hostname.toLowerCase())) {
		return jsonResponse({ ok: false, error: "不在允许的主机里" }, 403);
	}

	let upstream;
	try {
		upstream = await timeoutFetch(segUrl.toString(), { "user-agent": UA, referer: "https://taoju2026.com/", accept: "*/*" }, 20000);
	} catch {
		return jsonResponse({ ok: false, error: "分片读取超时" }, 504);
	}
	if (!upstream.ok || !upstream.body) {
		return jsonResponse({ ok: false, error: "分片读取失败（HTTP " + upstream.status + "）" }, 502);
	}

	const headers = new Headers();
	headers.set("content-type", "video/mp2t");
	headers.set("cache-control", "private, max-age=600");
	const length = upstream.headers.get("content-length");
	if (length) headers.set("content-length", length);
	return new Response(upstream.body, { status: 200, headers });
}

export async function handleTaojuApi(request) {
	const requestUrl = new URL(request.url);
	try {
		if (requestUrl.pathname === "/api/taoju/resolve") {
			if (request.method !== "GET") return jsonResponse({ ok: false, error: "只支持 GET" }, 405);
			return await handleResolve(requestUrl);
		}
		if (requestUrl.pathname === "/api/taoju/seg") {
			if (request.method !== "GET") return jsonResponse({ ok: false, error: "只支持 GET" }, 405);
			return await handleSegment(requestUrl);
		}
		return jsonResponse({ ok: false, error: "接口不存在" }, 404);
	} catch (error) {
		const message = error instanceof Error ? error.message : "服务暂时不可用";
		console.error("taoju api error:", message);
		return jsonResponse({ ok: false, error: message }, 502);
	}
}
