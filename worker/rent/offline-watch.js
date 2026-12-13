/**
 * 「机器该在线却掉线」的巡夜检查。
 *
 * 之前只有后台页面自己算 online/offline，没人被通知：mac 一关机，
 * 客户付了钱却一直收不到 UU 凭据，后台也不会响。这里在 cron 里补一条：
 * 只要一台机器**当前有单**（orderId 非空）或者**有待交付任务**（dly: 是 pending），
 * 而它已经超过阈值没有心跳，就发 P2 告警（每台设备每天最多一条，避免刷屏）。
 *
 * 空闲机器掉线是正常的（关机省电），不告警。
 */

import { dispatchAlert } from "./alert.js";

export const DEFAULT_OFFLINE_MS = 30 * 60 * 1000;

/** 设备号清单存在 dev:index（dev-index.js 维护），这里只读，不碰 KV list 额度。 */
async function readDeviceIds(kv) {
	const raw = await kv.get("dev:index").catch(() => null);
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((id) => typeof id === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(id)).slice(0, 200);
	} catch {
		return [];
	}
}

export async function watchOfflineDevices(env, { now = Date.now(), offlineMs = DEFAULT_OFFLINE_MS } = {}) {
	const kv = env.KV || env.STATS;
	if (!kv) return { ok: false, checked: 0, alerted: 0, reason: "no_kv" };

	const ids = await readDeviceIds(kv);
	if (!ids.length) return { ok: true, checked: 0, alerted: 0, offline: [] };

	let checked = 0;
	let alerted = 0;
	const offline = [];
	for (const deviceId of ids.slice(0, 200)) {
		checked++;
		let device = null;
		try {
			const raw = await kv.get("dev:" + deviceId);
			device = raw ? JSON.parse(raw) : null;
		} catch {
			continue;
		}
		if (!device || typeof device !== "object") continue;

		let hasPendingDelivery = false;
		try {
			const dlyRaw = await kv.get("dly:" + deviceId);
			const dly = dlyRaw ? JSON.parse(dlyRaw) : null;
			hasPendingDelivery = dly?.state === "pending";
		} catch {
			// 读不到待办就当没有
		}
		const shouldBeOnline = (typeof device.orderId === "string" && device.orderId !== "") || hasPendingDelivery;
		if (!shouldBeOnline) continue;

		const lastSeenAt = Number(device.lastSeenAt) || 0;
		const staleMs = lastSeenAt > 0 ? now - lastSeenAt : Number.POSITIVE_INFINITY;
		if (staleMs < offlineMs) continue;

		const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
		const marker = "offline:" + deviceId + ":" + day;
		if (await kv.get(marker).catch(() => null)) continue;
		await kv.put(marker, "1", { expirationTtl: 60 * 60 * 30 }).catch(() => null);
		offline.push({
			deviceId,
			orderId: device.orderId || "",
			pendingDelivery: hasPendingDelivery,
			minutes: Number.isFinite(staleMs) ? Math.round(staleMs / 60000) : null,
		});
	}

	if (offline.length) {
		try {
			await dispatchAlert(env, "P2", "[机器掉线] " + offline.length + " 台有单/有待交付的机器没心跳", [
				"这些机器现在有单或有待交付任务，但已经很久没有上报心跳：",
				...offline.slice(0, 10).map((d) =>
					"· " + d.deviceId + "　订单 " + (d.orderId || "（无）") +
					(d.pendingDelivery ? "　有待交付" : "") +
					(d.minutes === null ? "　从没心跳" : "　" + d.minutes + " 分钟没心跳")),
				"",
				"要先确认机器有没有开机/联网；客户那边可能正在等凭据。",
			]);
			alerted = offline.length;
		} catch {
			// 告警失败不影响别的 cron 任务
		}
	}

	return { ok: true, checked, alerted, offline };
}
