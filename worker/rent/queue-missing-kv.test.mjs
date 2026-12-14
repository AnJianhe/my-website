import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { enqueueOrder, pruneQueue, readQueue } from "./queue-d1.js";

test("缺失 KV 时不删除队列中的真实订单", async () => {
	const db = new DatabaseSync(":memory:");
	db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
	const env = { RENT_DB: { prepare(sql) { const statement = { args: [], bind(...args) { this.args = args; return this; }, async run() { const result = db.prepare(sql).run(...this.args); return { meta: { changes: Number(result.changes) } }; }, async first() { return db.prepare(sql).get(...this.args) ?? null; }, async all() { return { results: db.prepare(sql).all(...this.args) }; } }; return statement; } } };
	const id = "a".repeat(16);
	await enqueueOrder(env, { orderId: id, at: 1000 });
	const result = await pruneQueue(env);
	assert.equal(result.ok, false);
	assert.equal(result.pruned, 0);
	assert.deepEqual((await readQueue(env)).map((entry) => entry.orderId), [id]);
});
