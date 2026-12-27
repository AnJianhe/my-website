import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";

const email = "tenant@example.test";
const password = "a-long-test-password";
const endpoint = "https://mycathe.com/rent/api";
function fixture() {
	const sql = new DatabaseSync(":memory:");
	for (const name of ["schema.sql", "account-schema.sql"]) sql.exec(readFileSync(new URL(name, import.meta.url), "utf8"));
	const db = {
		prepare(query) {
			return { bind: (...args) => ({
				first: async () => sql.prepare(query).get(...args) ?? null,
				all: async () => ({ results: sql.prepare(query).all(...args) }),
				exec() {
					const st = sql.prepare(query);
					if (query.endsWith("RETURNING hits")) return { results: st.all(...args) };
					return { meta: { changes: Number(st.run(...args).changes) } };
				},
				async run() { return this.exec(); },
			}) };
		},
		async batch(stmts) {
			sql.exec("BEGIN");
			try { const result = stmts.map((st) => st.exec()); sql.exec("COMMIT"); return result; }
			catch (err) { sql.exec("ROLLBACK"); throw err; }
		},
	};
	const data = new Map();
	const kv = { async get(k) { return data.get(k) ?? null; }, async put(k, v) { data.set(k, v); }, async list() { return { keys: [], list_complete: true }; } };
	const env = { RENT_DB: db, RENT_ACCOUNTS_V1: "1", KV: kv, RESEND_API_KEY: "mock" };
	const request = (path, body, token) => handleRentApi(new Request(endpoint + path, {
		method: body ? "POST" : "GET",
		headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.1", ...(token ? { authorization: "Bearer " + token } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	}), env);
	return { sql, data, request };
}

const checkout = { name: "Test Tenant", contact: "tenant", email, password, startDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10), platform: "none", tier: "", months: 1 };

const f = fixture();
const resp = await f.request("/order", checkout);
if (resp.status !== 200) throw new Error("fixture checkout failed: " + resp.status);
const {orderNo} = await resp.json();
const order = JSON.parse(f.data.get("ord:" + orderNo));
const now = Date.now();
Object.assign(order, { status: "paid", deviceId: "isolated-device", deliveredAt: now - 1000, expiresAt: now + 3600000, rustdeskId: "123456789", rustdeskPassword: "FakeDesk123" });
f.data.set("ord:" + orderNo, JSON.stringify(order));
f.sql.prepare("UPDATE orders SET status = ? WHERE id = ?").run("paid", orderNo);
f.sql.prepare("INSERT INTO devices (id, order_id, updated_at) VALUES (?, ?, ?)").run(order.deviceId, orderNo, now);
const { createServer } = await import("node:http");
const server = createServer(async (req, res) => {
 if (req.url === "/test/expire") { f.data.set("ord:" + orderNo, JSON.stringify({...order, expiresAt: Date.now() - 1000})); res.writeHead(204); res.end(); return; }
 try { let raw=""; for await (const chunk of req) raw += chunk; const body=raw ? JSON.parse(raw) : undefined; const route=req.url.replace("/rent/api", ""); const token=(req.headers.authorization || "").replace(/^Bearer /, ""); const result=await f.request(route, body, token); res.writeHead(result.status, Object.fromEntries(result.headers)); res.end(await result.text()); } catch(e) {res.writeHead(500); res.end("fixture error");}
});
await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
const {writeFileSync} = await import("node:fs");
if (!process.env.CATHE_FIXTURE_OUTPUT) throw new Error("CATHE_FIXTURE_OUTPUT is required");
writeFileSync(process.env.CATHE_FIXTURE_OUTPUT, JSON.stringify({port:server.address().port,orderNo}));
