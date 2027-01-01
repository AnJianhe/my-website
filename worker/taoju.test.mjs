import assert from "node:assert/strict";
import { test } from "node:test";
import { handleTaojuApi, normalizeTaojuUrl, parseTaojuPage } from "./taoju.js";
import { parseMasterPlaylist, parseMediaPlaylist } from "../public/taoju/hls-parse.js";

const player = {
	flag: "play",
	encrypt: 0,
	url: "https://v15.qqqrst.com/yyv15/202612/14/BxHdxc3rX923/video/index.m3u8",
	from: "sdm3u8",
	id: "109364",
};

test("把淘剧网播放页的标题和 m3u8 地址解析出来", () => {
	const html = [
		"<html><head><title>《她是龙的传人》短剧全集_淘剧网</title></head><body>",
		"<script>var vod_name = '她是龙的传人';",
		"var player_aaaa=" + JSON.stringify(player) + "</script>",
		"</body></html>",
	].join("");
	const parsed = parseTaojuPage(html);
	assert.equal(parsed.title, "她是龙的传人");
	assert.equal(parsed.url, player.url);
	assert.equal(parsed.encrypted, false);
});

test("没有 player_aaaa 的普通网页解析为 null", () => {
	assert.equal(parseTaojuPage("<html><title>hello</title></html>"), null);
});

test("只允许 taoju2026.com 的链接，并去掉 hash", () => {
	assert.equal(
		normalizeTaojuUrl("http://taoju2026.com/vodplay/109364-1-1.html#top"),
		"https://taoju2026.com/vodplay/109364-1-1.html",
	);
	assert.ok(normalizeTaojuUrl("https://www.taoju2026.com/vodplay/109364-1-1.html"));
	assert.equal(normalizeTaojuUrl("https://taoju2026.com.evil.example/vodplay/1.html"), null);
	assert.equal(normalizeTaojuUrl("https://example.com/"), null);
	assert.equal(normalizeTaojuUrl("javascript:alert(1)"), null);
});

test("master playlist 选带宽最高的那一档", () => {
	const master = [
		"#EXTM3U",
		"#EXT-X-STREAM-INF:BANDWIDTH=2000,RESOLUTION=1080x1920",
		"2000k_1080/hls/index.m3u8",
		"#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=720x1280",
		"low/index.m3u8",
	].join("\n");
	const picked = parseMasterPlaylist(master, "https://v15.qqqrst.com/a/video/index.m3u8");
	assert.equal(picked.url, "https://v15.qqqrst.com/a/video/2000k_1080/hls/index.m3u8");
	assert.equal(parseMasterPlaylist("#EXTM3U\n#EXTINF:2,\na.ts\n", "https://x/a.m3u8"), null);
});

test("media playlist 析出 2 秒分片、总时长和相对地址", () => {
	const media = [
		"#EXTM3U",
		"#EXT-X-VERSION:3",
		"#EXT-X-TARGETDURATION:2",
		"#EXTINF:2.000000,",
		"https://snv15.tscjzy.com/a/one.ts",
		"#EXTINF:1.500000,",
		"/a/two.ts",
		"#EXT-X-ENDLIST",
	].join("\n");
	const parsed = parseMediaPlaylist(media, "https://snv15.tscjzy.com/a/hls/index.m3u8");
	assert.equal(parsed.segments.length, 2);
	assert.equal(parsed.duration, 3.5);
	assert.equal(parsed.encrypted, false);
	assert.equal(parsed.segments[0].url, "https://snv15.tscjzy.com/a/one.ts");
	assert.equal(parsed.segments[1].url, "https://snv15.tscjzy.com/a/two.ts");
});

test("AES 加密的 media playlist 会被标记出来", () => {
	const media = [
		"#EXTM3U",
		'#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
		"#EXTINF:2,",
		"a.ts",
	].join("\n");
	assert.equal(parseMediaPlaylist(media, "https://x/i.m3u8").encrypted, true);
	assert.equal(parseMediaPlaylist("#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:2,\na.ts", "https://x/i.m3u8").encrypted, false);
});

test("非淘剧网链接的 resolve 请求直接报错，不会去 fetch", async () => {
	const response = await handleTaojuApi(
		new Request("https://mycathe.cn/api/taoju/resolve?url=" + encodeURIComponent("https://example.com/vodplay/1.html")),
	);
	assert.equal(response.status, 502);
	const body = await response.json();
	assert.equal(body.ok, false);
	assert.match(body.error, /taoju2026/);
});

test("resolve 返回标题与 playlistUrl，不替浏览器去读 CDN", async (t) => {
	const html = [
		"<html><head><title>《她是龙的传人》</title></head><body>",
		"<script>var vod_name = '她是龙的传人';",
		"var player_aaaa=" + JSON.stringify(player) + "</script>",
		"</body></html>",
	].join("");
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		calls.push(String(url));
		return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
	});
	const response = await handleTaojuApi(
		new Request("https://mycathe.cn/api/taoju/resolve?url=" + encodeURIComponent("https://taoju2026.com/vodplay/109364-1-1.html")),
	);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.title, "她是龙的传人");
	assert.equal(body.playlistUrl, player.url);
	assert.equal(calls.length, 1);
	assert.equal(calls[0], "https://taoju2026.com/vodplay/109364-1-1.html");
});
