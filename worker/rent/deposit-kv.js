// 独立 KV 定金台账：不修改 ord:、整单 paid 或库存。KV 最终一致、无 CAS；
// 同一订单必须线下由单一管理员串行处理，跨地区并发或陈旧读取仍会丢失写入。
// 客户身份验证和凭证安全存储由调用者负责；禁止信任客户端金额。
export function depositAmount(amount) {
	if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("invalid_order_amount");
	const amountDue = Math.min(199, Math.floor(amount / 5));
	return amountDue >= 50 ? amountDue : 0;
}
const idOk = (s) => typeof s === "string" && /^[a-f0-9]{16}$/.test(s);
const textOk = (s, n) => typeof s === "string" && s.trim().length > 0 && s.length <= n;
export async function readDeposit(kv, id) {
	if (!idOk(id)) throw new Error("invalid_order");
	const raw = await kv.get("deposit:" + id);
	if (!raw) return null;
	const record = JSON.parse(raw);
	if (!record || record.orderId !== id || !["pending_review", "confirmed", "applied", "refunded"].includes(record.status)) throw new Error("invalid_record");
	return record;
}
// 客户提交仅使用经邮箱验证的版本化票据；证据另存，禁止覆盖其他付款截图。
export async function handleDepositReceipt(request, kv, verifyTicket) {
	let body;
	try { body = await request.json(); } catch { return Response.json({ ok: false, error: "请求格式错误" }, { status: 400 }); }
	if (!idOk(body?.orderNo) || body.stage !== "deposit") return Response.json({ ok: false, error: "请求格式错误" }, { status: 400 });
	const raw = await kv.get("ord:" + body.orderNo);
	let order; try { order = JSON.parse(raw); } catch { order = null; }
	if (!order || order.id !== body.orderNo || !await verifyTicket(kv, order, body.ticket)) return Response.json({ ok: false, error: "验证失败，请重新登录并查询订单" }, { status: 401 });
	if (typeof body.dataUrl !== "string" || body.dataUrl.length > 1800000 || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(body.dataUrl)) return Response.json({ ok: false, error: "截图格式或大小不正确" }, { status: 400 });
	if (await readDeposit(kv, order.id)) return Response.json({ ok: false, error: "已提交，请联系客服核对，勿重复付款" }, { status: 409 });
	const ref = crypto.randomUUID();
	await kv.put("deposit-receipt:" + ref, JSON.stringify({ orderId: order.id, dataUrl: body.dataUrl, at: Date.now() }));
	try { await submitDeposit(kv, order, ref); } catch { return Response.json({ ok: false, error: "提交未完成，请联系客服核对" }, { status: 409 }); }
	return Response.json({ ok: true, message: "已提交，待人工核对；请勿重复付款" }, { headers: { "cache-control": "no-store" } });
}
// 仅供受认证保护的 Worker 调用；order 必须从服务端读取。
export async function submitDeposit(kv, order, receiptRef) {
	if (!order || !idOk(order.id) || !textOk(receiptRef, 200)) throw new Error("invalid_request");
	if (order.status === "paid" || order.status === "cancelled" || order.status === "refunded") throw new Error("invalid_order_state");
	const amount = depositAmount(order.amount);
	if (!amount) throw new Error("deposit_unavailable");
	if (await readDeposit(kv, order.id)) throw new Error("already_submitted");
	const record = { orderId: order.id, amount, orderAmount: order.amount, status: "pending_review", receiptRef, submittedAt: Date.now(), estimatedDelivery: null };
	await kv.put("deposit:" + order.id, JSON.stringify(record));
	return record;
}
// 管理员必须先人工核实实际到账金额及凭证，再串行调用。
export async function confirmDeposit(kv, order, { receivedAmount, reference, actor, estimatedDelivery }) {
	if (!order || !idOk(order.id) || !textOk(reference, 200) || !textOk(actor, 100)) throw new Error("invalid_request");
	if (estimatedDelivery != null && !textOk(estimatedDelivery, 200)) throw new Error("invalid_estimate");
	const record = await readDeposit(kv, order.id);
	if (!record || record.status !== "pending_review") throw new Error("invalid_state");
	if (order.status === "paid" || order.status === "cancelled" || order.amount !== record.orderAmount) throw new Error("order_changed");
	if (!Number.isSafeInteger(receivedAmount) || receivedAmount !== record.amount) throw new Error("amount_mismatch");
	const confirmed = { ...record, status: "confirmed", confirmedAt: Date.now(), confirmedBy: actor, reference: reference.trim(), estimatedDelivery: estimatedDelivery?.trim() || null };
	await kv.put("deposit:" + order.id, JSON.stringify(confirmed));
	return confirmed;
}
export function customerDeposit(record) {
	return record ? { amount: record.amount, status: record.status, estimatedDelivery: record.estimatedDelivery } : null;
}

/**
 * 定金抵扣：整单确认到账时调用，把「已确认的定金」标成「已抵扣」，留下时间与操作人。
 * 只在 confirmed → applied 这一条边上动；重复调用是幂等的（alreadyApplied）。
 * 不碰订单金额、不改整单状态（那是 paid 分支自己的事）。
 */
export async function applyDeposit(kv, order, { actor = "" } = {}) {
	if (!order || !idOk(order.id)) throw new Error("invalid_request");
	const record = await readDeposit(kv, order.id);
	if (!record) return { ok: false, reason: "no_deposit" };
	if (record.status === "applied") return { ok: true, applied: false, record };
	if (record.status === "refunded") return { ok: false, reason: "refunded" };
	if (record.status !== "confirmed") return { ok: false, reason: "not_confirmed" };
	const applied = { ...record, status: "applied", appliedAt: Date.now(), appliedBy: String(actor || "").slice(0, 100) };
	await kv.put("deposit:" + order.id, JSON.stringify(applied));
	return { ok: true, applied: true, record: applied };
}

/**
 * 定金退还（只记账，不自动转账）：客户不租了、定金又已经确认收到时用。
 * 只允许 confirmed → refunded；已抵扣（applied）的不能再退 —— 钱已经在整单里抵掉了。
 */
export async function refundDeposit(kv, order, { actor = "", reference = "" } = {}) {
	if (!order || !idOk(order.id)) throw new Error("invalid_request");
	const record = await readDeposit(kv, order.id);
	if (!record) throw new Error("no_deposit");
	if (record.status === "refunded") return { ok: true, duplicate: true, record };
	if (record.status === "applied") throw new Error("already_applied");
	if (record.status !== "confirmed") throw new Error("not_confirmed");
	const refunded = {
		...record,
		status: "refunded",
		refundedAt: Date.now(),
		refundedBy: String(actor || "").slice(0, 100),
		refundReference: String(reference || "").trim().slice(0, 200),
	};
	await kv.put("deposit:" + order.id, JSON.stringify(refunded));
	return { ok: true, duplicate: false, record: refunded };
}