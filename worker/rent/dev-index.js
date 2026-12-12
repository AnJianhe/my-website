/**
 * 设备索引。
 *
 * 自动分配机器原本要 list("dev:")，而 KV 列表额度只有每天 1000 次，2026-12-12 就被
 * 下单页轮询打满了，结果「确认到账 → 自动分配」直接失败。这里改成维护一份设备号清单
 * （一条 KV），分配时读 1 个索引 + 每台设备 1 次 get，完全不碰 list。
 *
 * 边界：
 *   · 索引只是「有哪些设备」的加速表，权威数据仍然是每条 dev:<设备号>；
 *   · 索引丢了（老数据、误删）时回退到 list 重建一次，重建失败也不抛错，交给调用方处理；
 *   · 写入失败不影响业务，下次下发 token / 绑定时会再补。
 */
const INDEX_KEY = "dev:index";
const MAX_DEVICES = 200;

function normalize(list) {
	if (!Array.isArray(list)) return [];
	const out = [];
	for (const id of list) {
		if (typeof id !== "string") continue;
		if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) continue;
		if (!out.includes(id)) out.push(id);
	}
	return out.slice(0, MAX_DEVICES);
}

export async function readDeviceIndex(kv) {
	const raw = await kv.get(INDEX_KEY);
	if (!raw) return [];
	try {
		return normalize(JSON.parse(raw));
	} catch {
		return [];
	}
}

export async function rememberDevice(kv, deviceId) {
	if (!/^[A-Za-z0-9_-]{6,64}$/.test(deviceId)) return false;
	const index = await readDeviceIndex(kv);
	if (index.includes(deviceId)) return true;
	index.push(deviceId);
	try {
		await kv.put(INDEX_KEY, JSON.stringify(index.slice(0, MAX_DEVICES)));
		return true;
	} catch {
		return false;
	}
}

/**
 * 读出所有设备记录。优先走索引；索引为空时才回退到 list，并把结果写回索引。
 * fallbackList 由调用方提供（admin.js 里已有带日志来源的 list 封装）。
 */
export async function loadDevices(kv, fallbackList) {
	const ids = await readDeviceIndex(kv);
	if (ids.length) {
		const records = [];
		for (const id of ids) {
			const raw = await kv.get("dev:" + id);
			if (!raw) continue;
			let value;
			try {
				value = JSON.parse(raw);
			} catch {
				continue;
			}
			if (!value || typeof value !== "object") continue;
			records.push({ deviceId: id, value });
		}
		return records;
	}
	if (typeof fallbackList !== "function") return [];
	let rows;
	try {
		rows = await fallbackList();
	} catch {
		return [];
	}
	const rebuilt = [];
	for (const row of rows) {
		const deviceId = String(row?.key || "").slice("dev:".length);
		if (!deviceId) continue;
		rebuilt.push({ deviceId, value: row.value });
	}
	if (rebuilt.length) {
		try {
			await kv.put(INDEX_KEY, JSON.stringify(rebuilt.map((r) => r.deviceId).slice(0, MAX_DEVICES)));
		} catch {
			/* 索引写不进去也只影响下一次 */
		}
	}
	return rebuilt;
}
