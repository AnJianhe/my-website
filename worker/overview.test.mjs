import assert from "node:assert/strict";
import test from "node:test";
import worker from "./index.js";

const request = () => new Request("https://example.test/api/admin/overview", { headers: { cookie: "sid=test" } });

test("overview bounds concurrent reads and preserves ordered results across four pages", async () => {
	const invites = Array.from({ length: 23 }, (_, i) => ({ hash: String(i), role: i % 2 ? "user" : "admin" }));
	let active = 0;
	let maxActive = 0;
	const lists = [];
	const kv = {
		async get(key) {
			if (key === "s:test") return JSON.stringify({ user: "admin", exp: Date.now() + 60000 });
			if (key === "u:admin") return JSON.stringify({ name: "admin", role: "admin" });
			active++;
			maxActive = Math.max(active, maxActive);
			await new Promise((resolve) => setTimeout(resolve, key.endsWith("0") ? 5 : 1));
			active--;
			if (key.startsWith("i:")) {
				const n = Number(key.slice(2));
				return n % 2 ? null : JSON.stringify({ user: `person${n}` });
			}
			const n = Number(key.slice(2));
			if (n === 2) return null;
			if (n === 3) return "bad json";
			return JSON.stringify({ name: `user${n}`, role: "user", createdAt: n, secret: "hidden" });
		},
		async list(options) {
			lists.push(options);
			const page = Number(options.cursor || 0);
			return { keys: Array.from({ length: 12 }, (_, i) => ({ name: `u:${page * 12 + i}` })), list_complete: false, cursor: String(page + 1) };
		},
	};
	const env = { STATS: kv, ASSETS: { fetch: async () => Response.json({ invites }) } };
	const response = await worker.fetch(request(), env, {});
	const body = await response.json();
	assert.equal(response.status, 200);
	assert.deepEqual(body.invites, invites.map((inv, i) => ({ role: inv.role, used: i % 2 === 0, usedBy: i % 2 === 0 ? `person${i}` : "" })));
	assert.deepEqual(body.users, Array.from({ length: 48 }, (_, i) => i).filter((i) => i !== 2 && i !== 3).map((i) => ({ name: `user${i}`, role: "user", createdAt: i })));
	assert.equal(lists.length, 4);
	assert.deepEqual(lists.map(({ cursor, limit, prefix }) => ({ cursor, limit, prefix })), Array.from({ length: 4 }, (_, i) => ({ cursor: i ? String(i) : undefined, limit: 100, prefix: "u:" })));
	assert.ok(maxActive > 1 && maxActive <= 10, `peak reads: ${maxActive}`);
});

test("overview retains malformed invite failure and KV failure propagation", async () => {
	let value = "{";
	const kv = { async get(key) {
		if (key === "s:test") return JSON.stringify({ user: "admin", exp: Date.now() + 60000 });
		if (key === "u:admin") return JSON.stringify({ name: "admin", role: "admin" });
		if (value instanceof Error) throw value;
		return value;
	} };
	const env = { STATS: kv, ASSETS: { fetch: async () => Response.json({ invites: [{ hash: "bad", role: "user" }] }) } };
	await assert.rejects(worker.fetch(request(), env, {}), SyntaxError);
	value = new Error("KV failed");
	await assert.rejects(worker.fetch(request(), env, {}), /KV failed/);
});
