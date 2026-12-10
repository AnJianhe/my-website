/*
 * /rent/sw.js —— 租赁管理后台（/rent/admin/）的 Service Worker
 *
 * 设计原则（重要）：
 * 1. 只预缓存纯静态资源：manifest 和两个图标。这些文件带版本号（CACHE_NAME），
 *    更新后 activate 会清理旧缓存，不会出现「图标换不掉」的问题。
 * 2. 绝不缓存 /api/ 请求。管理数据（设备/订单/转化）必须实时，任何缓存都可能
 *    让管理员看到过期的到账状态、交付信息，进而做出错误操作（例如重复确认到账、
 *    把订单绑到错误的设备上）。所以 /api/ 请求在这里直接 return，不 respondWith，
 *    完全交给浏览器网络层处理。
 * 3. 页面 HTML（导航请求）也不缓存：否则升级部署后可能一直打开旧的管理界面。
 * 4. 其余静态资源（JS/CSS/字体等）不接管，交给浏览器 HTTP 缓存，避免缓存层层叠加。
 *
 * 本 SW 的作用范围是 scope=/rent/（注册时显式指定），/api/ 本来就在 scope 之外；
 * 下面的排除判断是双重保险，防止以后有人把 scope 改大。
 */

const CACHE_NAME = "rent-static-v1";

/** 允许缓存的白名单：只有这些路径会经过缓存逻辑 */
const STATIC_ASSETS = [
	"/rent/manifest.webmanifest",
	"/rent/icon-192.png",
	"/rent/icon-512.png",
];

self.addEventListener("install", (event) => {
	event.waitUntil(
		caches
			.open(CACHE_NAME)
			// 预缓存失败（例如临时断网）不能卡住安装，用 allSettled 兜底；
			// 未命中的资源会在下次 fetch 时按需补进缓存。
			.then((cache) =>
				Promise.allSettled(
					STATIC_ASSETS.map((url) => cache.add(new Request(url, { cache: "reload" }))),
				),
			)
			.then(() => self.skipWaiting()),
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			const keys = await caches.keys();
			await Promise.all(
				keys
					.filter((key) => key.startsWith("rent-static-") && key !== CACHE_NAME)
					.map((key) => caches.delete(key)),
			);
			await self.clients.claim();
		})(),
	);
});

self.addEventListener("fetch", (event) => {
	const request = event.request;

	// 只处理 GET；写操作（确认到账、绑定、续期等）永远直连网络，绝不经过缓存。
	if (request.method !== "GET") return;

	const url = new URL(request.url);

	// 跨域请求不插手。
	if (url.origin !== self.location.origin) return;

	// 🔴 管理数据必须实时：/api/ 一律不缓存、不拦截。
	if (url.pathname.startsWith("/api/")) return;

	// 页面导航不缓存，避免打开旧版管理界面。
	if (request.mode === "navigate") return;

	// SW 自身也不缓存，保证浏览器能及时拿到新版本。
	if (url.pathname.endsWith("/sw.js")) return;

	// 白名单之外的静态资源不接管，交给浏览器 HTTP 缓存。
	if (!STATIC_ASSETS.includes(url.pathname)) return;

	event.respondWith(
		caches.match(request, { ignoreSearch: true }).then((cached) => {
			if (cached) return cached;
			return fetch(request).then((response) => {
				// 只缓存本源的正常响应；opaque / 错误响应不写入缓存。
				if (response.ok && response.type === "basic") {
					const copy = response.clone();
					caches
						.open(CACHE_NAME)
						.then((cache) => cache.put(request, copy))
						.catch(() => {
							/* 缓存写入失败不影响页面 */
						});
				}
				return response;
			});
		}),
	);
});
