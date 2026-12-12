import { test } from "node:test";
import assert from "node:assert/strict";
import { sendCustomerMail, sendCustomerStatus, sendCustomerExpiryReminder } from "./notify.js";

test("客户邮件回复地址可用，退款文案不声称已打款", async () => {
	const original = globalThis.fetch;
	const sent = [];
	globalThis.fetch = async (_url, options) => {
		sent.push(JSON.parse(options.body));
		return new Response("{}", { status: 200 });
	};
	try {
		const env = { RESEND_API_KEY: "test", MAIL_FROM: "rent@mail.mycathe.com" };
		const order = { id: "test", email: "test@example.com", amount: 100, expiresAt: Date.now() };
		await sendCustomerMail(env, order);
		await sendCustomerStatus(env, order, "refunded");
		await sendCustomerExpiryReminder(env, order);
		assert.equal(sent.length, 3);
		for (const mail of sent) assert.equal(mail.reply_to, "2789791910@qq.com");
		assert.match(sent[1].text, /已登记/);
		assert.doesNotMatch(sent[1].subject, /已退款/);
	} finally { globalThis.fetch = original; }
});
