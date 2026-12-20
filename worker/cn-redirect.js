/**
 * 旧 .com 域名到 .cn 的入口跳转。
 *
 * 所有路径、所有方法都跳，保留路径与查询参数。
 * GET/HEAD 用 301；其他方法用 308（永久重定向且保留方法与请求体），
 * 不能对 POST 用 301，否则客户端可能把它变成 GET 并丢 body。
 * 邮件地址、MX/TXT 记录不经过 HTTP，不在这里处理。
 */

function isOldDomain(host) {
	return host === "mycathe.com" || host.endsWith(".mycathe.com");
}

export function redirectMycatheComToCn(request, url = new URL(request.url)) {
	const host = url.hostname.toLowerCase();
	if (!isOldDomain(host)) return null;
	const targetHost = host.slice(0, -"mycathe.com".length) + "mycathe.cn";
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	const status = request.method === "GET" || request.method === "HEAD" ? 301 : 308;

	// Prefix with a literal destination origin: a path beginning with // must never
	// become a protocol-relative redirect to another host.
	const target = new URL("https://" + targetHost + url.pathname + url.search);
	if (target.hostname !== targetHost) return null;
	return new Response(null, {
		status,
		headers: {
			location: target.toString(),
			"cache-control": "public, max-age=300",
		},
	});
}
