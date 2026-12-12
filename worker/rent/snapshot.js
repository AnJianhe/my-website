import { listKv } from "../kv-list.js";
/**
 * 数据快照。
 *
 * 目的：KV 没有时间点恢复，一次手滑就把数据写坏了。
 * 这里每天把关键前缀的数据打包成一份 JSON 存回 KV，保留 30 天。
 *
 * 注意边界：
 *   · 这只能防「单条数据被误改/误删」，不能防整个 KV 命名空间丢失
 *   · 真正的异地备份要推到 R2 或私有仓库（需要额外配置，见 docs/incident-response.md）
 *   · 快照里含客户个人信息，**不要提交到公开仓库**
 */

const PREFIXES = ["ord:", "dev:", "fleet:", "promo:", "rent:inventory:"];
const MAX_PAGES = 8;
const KEEP_DAYS = 30;

function beijingDay(ts) {
	return new Date(Number(ts) + 8 * 3600000).toISOString().slice(0, 10);
}

async function dumpPrefix(kv, prefix, source) {
	const out = [];
	let cursor;
	const seenCursors = new Set();
	for (let i = 0; i < MAX_PAGES; i++) {
		const page = await listKv(kv, source, { prefix, cursor, limit: 100 });
		for (const key of page.keys) {
			const raw = await kv.get(key.name);
			if (raw === null) continue;
			out.push({ key: key.name, value: raw });
		}
		if (page.list_complete === true) return { ok: true, rows: out };
		if (!page.cursor || seenCursors.has(page.cursor)) {
			return { ok: false, reason: `前缀 ${prefix} 的分页游标无效，未写入` };
		}
		seenCursors.add(page.cursor);
		cursor = page.cursor;
	}
	return { ok: false, reason: `前缀 ${prefix} 超过 ${MAX_PAGES} 页上限，未写入` };
}

/**
 * 生成一份快照。同一天重复调用会覆盖当天那份（幂等）。
 * 返回 { day, keys, bytes }。
 */
export async function makeSnapshot(env, source = "cron.rent.snapshot") {
	const kv = env.KV || env.STATS;
	if (!kv) return { ok: false, reason: "没有 KV" };

	const day = beijingDay(Date.now());
	const entries = [];
	for (const prefix of PREFIXES) {
		const result = await dumpPrefix(kv, prefix, source);
		if (!result.ok) return result;
		entries.push(...result.rows);
	}

	const payload = JSON.stringify({
		day,
		createdAt: Date.now(),
		prefixes: PREFIXES,
		count: entries.length,
		entries,
	});
	const bytes = new TextEncoder().encode(payload).length;

	// 单条值上限 25MB，这里留足余量
	if (bytes > 20 * 1024 * 1024) {
		console.log("snapshot: 数据过大，跳过", bytes);
		return { ok: false, reason: "数据超过 20MB，未写入" };
	}

	await kv.put("bak:" + day, payload, { expirationTtl: 60 * 60 * 24 * (KEEP_DAYS + 2) });
	// 顺手记一份索引，方便列出有哪些快照
	const indexRaw = await kv.get("bak:index");
	let index = [];
	try { index = indexRaw ? JSON.parse(indexRaw) : []; } catch { index = []; }
	index = index.filter((x) => x && x.day !== day);
	index.unshift({ day, count: entries.length, bytes, createdAt: Date.now() });
	index = index.slice(0, KEEP_DAYS);
	await kv.put("bak:index", JSON.stringify(index), { expirationTtl: 60 * 60 * 24 * (KEEP_DAYS + 2) });

	console.log("snapshot: 已生成", entries.length, "条", bytes, "字节");
	return { ok: true, day, keys: entries.length, bytes };
}

/** 列出已有快照 */
export async function listSnapshots(env) {
	const kv = env.KV || env.STATS;
	if (!kv) return [];
	try {
		const raw = await kv.get("bak:index");
		return raw ? JSON.parse(raw) : [];
	} catch {
		return [];
	}
}

/** 取某一天的快照内容 */
export async function getSnapshot(env, day) {
	const kv = env.KV || env.STATS;
	if (!kv) return null;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
	const raw = await kv.get("bak:" + day);
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}
