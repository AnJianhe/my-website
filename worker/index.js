/**
 * Worker 入口。
 *
 * 1. 根路径用真正的 301 跳到 /blog/（静态构建发不出 301，只能生成 meta 刷新页）。
 * 2. /_stats 提供访问统计后台（需 ?token= 且 Worker 里配了 STATS_TOKEN）。
 * 3. 其余请求先记一笔访问，再交给静态资源。
 *
 * 统计未配置 KV 时不记录、不影响任何请求。
 */
import { handleStats, trackVisit } from "./stats.js";

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		if (url.pathname === "/_stats") {
			return handleStats(request, env);
		}

		if (url.pathname === "/") {
			return Response.redirect(url.origin + "/blog/", 301);
		}

		trackVisit(request, env, ctx);

		return env.ASSETS.fetch(request);
	},
};