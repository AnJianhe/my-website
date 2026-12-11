/**
 * 数据备份服务（后端）。
 *
 * 设计要点（见 docs/backup-service-design.md）：
 *   · 客户端加密：Mac 端打好包用客户密码 AES-256-GCM 加密后才上传，我们只存密文
 *   · 我们只保存密码的哈希（用于校验客户输入），不保存明文密码
 *   · 存 R2 私有桶，7 天后由生命周期规则自动删除
 *   · 没配 R2 绑定时全部返回「暂未开放」，不抛错
 *
 * KV 结构：
 *   bkp:<订单号> = {
 *     orderId, status, passwordHash, sizeBytes, r2Key,
 *     createdAt, uploadedAt, expiresAt, downloadTokenHash, paidAt, amount
 *   }
 */

const BACKUP_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB 上限

/** 去掉容易看错的字符（0/O/1/I/L） */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function makePassword(len = 16) {
	const bytes = crypto.getRandomValues(new Uint8Array(len));
	let out = "";
	for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
	return out;
}

async function sha256(text) {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(buf)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

function r2(env) {
	return env.BACKUPS || null;
}

function json(data, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

/** 创建备份任务：生成密码，返回给客户一次 */
export async function createBackup(env, kv, orderId) {
	const bucket = r2(env);
	if (!bucket) return json({ ok: false, error: "备份服务暂未开通" }, 503);

	const order = await kv.get("ord:" + orderId);
	if (!order) return json({ ok: false, error: "没有这个订单" }, 404);
	let o;
	try { o = JSON.parse(order); } catch { return json({ ok: false, error: "订单数据异常" }, 500); }
	if (!o || o.id !== orderId) return json({ ok: false, error: "没有这个订单" }, 404);

	const existingRaw = await kv.get("bkp:" + orderId);
	if (existingRaw) {
		let existing;
		try { existing = JSON.parse(existingRaw); } catch { existing = null; }
		if (existing && existing.status === "stored") {
			return json({ ok: false, error: "这个订单已经有备份了。重新备份会覆盖上一次。" }, 409);
		}
	}

	const password = makePassword(16);
	const downloadToken = makePassword(32);
	const now = Date.now();
	const record = {
		orderId,
		status: "created",
		passwordHash: await sha256(password),
		downloadTokenHash: await sha256(downloadToken),
		sizeBytes: 0,
		r2Key: "backups/" + orderId + "/backup.tgz.enc",
		createdAt: now,
		uploadedAt: 0,
		expiresAt: now + BACKUP_TTL_MS,
		paidAt: 0,
		amount: 1900,
	};
	await kv.put("bkp:" + orderId, JSON.stringify(record), { expirationTtl: 60 * 60 * 24 * 8 });

	// 密码和下载令牌只在这一次返回；服务端只留哈希
	return json({ ok: true, orderId, password, downloadToken, expiresAt: record.expiresAt });
}

/** Mac 端上传加密后的文件（用设备 token 认证，见 index.js 的调用方） */
export async function uploadBackup(env, kv, orderId, request) {
	const bucket = r2(env);
	if (!bucket) return json({ ok: false, error: "备份服务暂未开通" }, 503);

	const raw = await kv.get("bkp:" + orderId);
	if (!raw) return json({ ok: false, error: "没有这个备份任务" }, 404);
	let rec;
	try { rec = JSON.parse(raw); } catch { return json({ ok: false, error: "备份记录异常" }, 500); }

	const declared = Number(request.headers.get("content-length") || 0);
	if (declared > MAX_BYTES) return json({ ok: false, error: "文件超过 10 GB 上限" }, 413);

	rec.status = "uploading";
	await kv.put("bkp:" + orderId, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 8 });

	try {
		const obj = await bucket.put(rec.r2Key, request.body, {
			httpMetadata: { contentType: "application/octet-stream" },
			customMetadata: { orderId, encrypted: "aes-256-gcm" },
		});
		rec.status = "stored";
		rec.sizeBytes = obj.size;
		rec.uploadedAt = Date.now();
		rec.expiresAt = rec.uploadedAt + BACKUP_TTL_MS;
		await kv.put("bkp:" + orderId, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 8 });
		return json({ ok: true, sizeBytes: obj.size, expiresAt: rec.expiresAt });
	} catch (error) {
		rec.status = "failed";
		await kv.put("bkp:" + orderId, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 8 });
		console.log("backup: 上传失败", orderId, error instanceof Error ? error.message : String(error));
		return json({ ok: false, error: "上传失败，请重试" }, 500);
	}
}

/** 客户查看自己的备份状态（需要订单号 + 密码） */
export async function backupStatus(env, kv, orderId, password) {
	const raw = await kv.get("bkp:" + orderId);
	if (!raw) return json({ ok: false, error: "没有这个备份" }, 404);
	let rec;
	try { rec = JSON.parse(raw); } catch { return json({ ok: false, error: "备份记录异常" }, 500); }
	if (!password || (await sha256(password)) !== rec.passwordHash) {
		return json({ ok: false, error: "密码不对" }, 403);
	}
	return json({
		ok: true,
		status: rec.status,
		sizeBytes: rec.sizeBytes,
		uploadedAt: rec.uploadedAt,
		expiresAt: rec.expiresAt,
	});
}

/** 下载：校验密码，从 R2 流式回源 */
export async function downloadBackup(env, kv, orderId, password) {
	const bucket = r2(env);
	if (!bucket) return json({ ok: false, error: "备份服务暂未开通" }, 503);

	const raw = await kv.get("bkp:" + orderId);
	if (!raw) return json({ ok: false, error: "没有这个备份" }, 404);
	let rec;
	try { rec = JSON.parse(raw); } catch { return json({ ok: false, error: "备份记录异常" }, 500); }
	if (rec.status !== "stored") return json({ ok: false, error: "备份还没上传完成" }, 409);
	if (Date.now() > rec.expiresAt) return json({ ok: false, error: "备份已过期，文件已删除" }, 410);
	if (!password || (await sha256(password)) !== rec.passwordHash) {
		return json({ ok: false, error: "密码不对" }, 403);
	}

	const obj = await bucket.get(rec.r2Key);
	if (!obj) return json({ ok: false, error: "文件不存在，可能已过期" }, 404);

	return new Response(obj.body, {
		headers: {
			"content-type": "application/octet-stream",
			"content-disposition": `attachment; filename="backup-${orderId}.tgz.enc"`,
			"cache-control": "no-store",
			"content-length": String(obj.size),
		},
	});
}
