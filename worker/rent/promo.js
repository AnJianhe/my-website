import { listKv } from "../kv-list.js";
/**
 * 优惠码。
 *
 * 存在 KV：promo:<CODE> -> { code, kind, value, maxUses, used, expiresAt, note, createdAt, disabled }
 *
 * 注意 KV 是最终一致存储，`used` 计数在高并发下可能多算或少算一次。
 * 优惠码本来就是少量、发给特定客户的，所以这里接受这个误差；
 * 真要严格限制次数，得换成 D1 的条件更新。
 */

const PREFIX = "promo:";
// 去掉容易看错的字符（0/O、1/I/L），客户手输不容易错
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function normalizeCode(input) {
	if (typeof input !== "string") return "";
	return input.trim().toUpperCase().replace(/[\s-]/g, "");
}

function randomPart(len) {
	const bytes = new Uint8Array(len);
	crypto.getRandomValues(bytes);
	let out = "";
	for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
	return out;
}

/** 生成一个码，形如 XMAS7QK2（前缀 + 4 位随机） */
export function makeCode(prefix = "XMAS") {
	const clean = String(prefix).toUpperCase().replace(/[^A-Z]/g, "").slice(0, 6) || "CODE";
	return clean + randomPart(4);
}

export async function getPromo(kv, code) {
	const key = normalizeCode(code);
	if (!key) return null;
	const raw = await kv.get(PREFIX + key);
	if (!raw) return null;
	try {
		const p = JSON.parse(raw);
		return p && typeof p === "object" ? p : null;
	} catch {
		return null;
	}
}

/** 判断这个码现在能不能用，返回 { ok, reason, promo } */
export function checkPromo(promo, now = Date.now()) {
	if (!promo) return { ok: false, reason: "优惠码不存在" };
	if (promo.disabled) return { ok: false, reason: "优惠码已停用" };
	if (Number.isFinite(promo.expiresAt) && promo.expiresAt > 0 && promo.expiresAt < now) {
		return { ok: false, reason: "优惠码已过期" };
	}
	if (Number.isFinite(promo.maxUses) && promo.maxUses > 0 && (promo.used || 0) >= promo.maxUses) {
		return { ok: false, reason: "优惠码已被用完" };
	}
	return { ok: true, promo };
}

/** 算出优惠后的金额，最少收 1 元 */
export function applyPromo(promo, amount) {
	const value = Math.round(Number(promo.value) || 0);
	let discount = promo.kind === "percent" ? Math.round((amount * value) / 100) : value;
	if (discount < 0) discount = 0;
	if (discount > amount - 1) discount = amount - 1;
	return { amount: amount - discount, discount };
}

/** 核销：used+1。失败只记日志，不影响下单 */
export async function consumePromo(kv, promo) {
	try {
		const next = { ...promo, used: (promo.used || 0) + 1, lastUsedAt: Date.now() };
		await kv.put(PREFIX + promo.code, JSON.stringify(next));
	} catch (e) {
		console.log("promo: 核销失败");
	}
}

export async function listPromos(kv) {
	const out = [];
	let cursor;
	for (let i = 0; i < 5; i++) {
		const page = await listKv(kv, "http.rent.admin.promo", { prefix: PREFIX, cursor, limit: 100 });
		for (const k of page.keys) {
			const raw = await kv.get(k.name);
			if (!raw) continue;
			try {
				const p = JSON.parse(raw);
				if (p && typeof p === "object") out.push(p);
			} catch {
				/* 忽略损坏记录 */
			}
		}
		if (page.list_complete) break;
		cursor = page.cursor;
	}
	out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
	return out;
}

export async function savePromo(kv, promo) {
	await kv.put(PREFIX + promo.code, JSON.stringify(promo));
}
