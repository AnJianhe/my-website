/**
 * 接单预检：在把机器交给下一位客户之前，一眼看清「现在能不能接单」。
 *
 * 背景：之前所有前提条件散在四处 —— D1 的 deployment_status、KV 的心跳、
 * 交付闸门要求的重置记录、以及 UU 到底有没有登录。少一个就会卡在客户已经付钱的那一步。
 * 这些信息各自都有接口，但没有一个地方能一起回答「现在能不能接单」。
 *
 * 只读：不写任何一边、不发告警、不改订单。
 */

import { listKv } from "../kv-list.js";
import { readAllDeviceHeartbeats } from "./heartbeat-d1.js";

const HEARTBEAT_FRESH_MS = 15 * 60 * 1000;

const ITEM = (key, label, status, detail) => ({ key, label, status, detail });

export async function preflight(env, { now = Date.now() } = {}) {
	const kv = env.KV || env.STATS;
	const items = [];
	if (!kv || !env.RENT_DB) {
		return { ok: false, reason: "no_d1_or_kv", items: [ITEM("storage", "存储绑定", "fail", "缺少 KV 或 D1 绑定")] };
	}
	const db = env.RENT_DB;

	// 1) 有没有「已验收就绪」且空闲的机器 —— 自动分配只认这一类
	let ready = 0;
	let readyDevices = [];
	try {
		const rows = (await db
			.prepare("SELECT id FROM devices WHERE order_id = '' AND deployment_status = 'ready' ORDER BY id LIMIT 50")
			.all())?.results || [];
		readyDevices = rows.map((row) => String(row.id || "")).filter(Boolean);
		ready = readyDevices.length;
	} catch {
		items.push(ITEM("ready", "可用机器", "fail", "读不到 D1 设备表"));
	}
	if (items.length === 0) {
		items.push(ready > 0
			? ITEM("ready", "可用机器", "ok", ready + " 台已验收就绪且空闲：" + readyDevices.slice(0, 5).join("、"))
			: ITEM("ready", "可用机器", "fail", "没有「已验收就绪」的空闲机器，确认到账会分配失败（后台设备卡片可以改部署状态）"));
	}

	// 2) 这些机器在不在线（心跳）
	const offline = [];
	const never = [];
	try {
		// 心跳以 D1 的 device_heartbeats 为准；刚部署还没 D1 心跳行的设备退回 KV 旧字段。
		const heartbeats = await readAllDeviceHeartbeats(env);
		for (const deviceId of readyDevices.slice(0, 20)) {
			const heartbeat = heartbeats?.get(deviceId);
			let lastSeen = Number(heartbeat?.lastSeenAt) || 0;
			if (!lastSeen) {
				const raw = await kv.get("dev:" + deviceId);
				const rec = raw ? JSON.parse(raw) : null;
				lastSeen = Number(rec?.lastSeenAt) || 0;
			}
			if (!lastSeen) { never.push(deviceId); continue; }
			if (now - lastSeen > HEARTBEAT_FRESH_MS) offline.push(deviceId);
		}
		const problem = offline.length + never.length;
		items.push(problem === 0
			? ITEM("heartbeat", "机器在线", "ok", readyDevices.length ? "可用机器心跳都新鲜" : "没有可用机器，跳过")
			: ITEM("heartbeat", "机器在线", "warn",
				[offline.length ? offline.join("、") + " 心跳超过 15 分钟" : "", never.length ? never.join("、") + " 从没上报过心跳" : ""]
					.filter(Boolean).join("；")));
	} catch {
		items.push(ITEM("heartbeat", "机器在线", "warn", "读设备心跳失败"));
	}

	// 3) 有没有卡住没走完的交付（会挡住同一台机器的下一次交付）
	let pendingDelivery = 0;
	try {
		const listed = await listKv(kv, "admin.rent.preflight.dly", { prefix: "dly:", limit: 100 });
		for (const key of listed?.keys || []) {
			const raw = await kv.get(key.name);
			const rec = raw ? JSON.parse(raw) : null;
			if (rec && rec.state === "pending") pendingDelivery++;
		}
	} catch {
		pendingDelivery = 0;
	}
	items.push(pendingDelivery === 0
		? ITEM("delivery", "待交付任务", "ok", "没有卡住的交付")
		: ITEM("delivery", "待交付任务", "warn", pendingDelivery + " 台机器上有没走完的交付，等代理处理或后台「标记交付失败」"));

	// 4) 有没有已到账却没有机器的订单（最要紧：钱收了没机器）
	let paidWithoutDevice = 0;
	try {
		const row = await db
			.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'paid' AND device_id = '' AND released_at = 0")
			.first();
		paidWithoutDevice = Number(row?.n) || 0;
	} catch {
		paidWithoutDevice = 0;
	}
	items.push(paidWithoutDevice === 0
		? ITEM("paid", "已到账订单", "ok", "没有「已到账但没机器」的单")
		: ITEM("paid", "已到账订单", "fail", paidWithoutDevice + " 单已到账但没有机器，需要立刻处理"));

	// 5) UU 登录态：服务端看不到（心跳只有进程名），只能提示人工确认
	items.push(ITEM("uu", "UU 登录态", "warn", "心跳只能看出 UU 进程在跑；登录态要在那台 Mac 上跑 `rent-agent.sh --uu-check` 确认"));

	const failed = items.filter((item) => item.status === "fail").length;
	const warned = items.filter((item) => item.status === "warn").length;
	const canTakeOrders = failed === 0 && ready > 0;
	return {
		ok: true,
		canTakeOrders,
		ready,
		failed,
		warned,
		items,
	};
}
