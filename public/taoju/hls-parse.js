/**
 * 浏览器端解析 m3u8（HLS）用的小工具。
 * 淘剧网的 CDN 带 CORS，m3u8 和 .ts 都能在页面里直接 fetch。
 */

/** master playlist → 取带宽最高的那个子播放列表；不是 master 返回 null。 */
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
