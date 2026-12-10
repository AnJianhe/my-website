import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { handleRegister, handleLogin, handleCreatePost, handleSetRole } from "./auth.js";
import { handleRentAdmin } from "./rent/admin.js";

globalThis.crypto ||= webcrypto;

function makeEnv(invites) {
	const data = new Map();
	return { STATS: {
		async get(key) { return data.get(key) ?? null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix }) { return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
	}, ASSETS: { async fetch() { return Response.json({ invites }); } } };
}
const request = (path, body, cookie) => new Request(`https://example.test${path}`, {
	method: body === undefined ? "GET" : "POST",
	headers: { ...(body === undefined ? {} : { "content-type": "application/json", origin: "https://example.test" }), ...(cookie ? { cookie } : {}) },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
async function digest(s) {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((v) => v.toString(16).padStart(2, "0")).join("");
}

test("admin assigns a registered user the rental-only role", async () => {
	const invites = await Promise.all(["rent_admin", "admin", "user", "unknown"].map(async (role) => ({ hash: await digest(`invite-${role}`), role })));
	const env = makeEnv(invites);
	const cookies = {};
	for (const role of ["rent_admin", "admin", "user", "unknown"]) {
		const name = `test-${role}`, password = "test-only-password";
		const registration = await handleRegister(request("/api/auth/register", { name, password, invite: `invite-${role}` }), env);
		assert.equal(registration.status, 200);
		assert.equal((await registration.json()).user.role, role === "unknown" || role === "rent_admin" ? "user" : role);
		const login = await handleLogin(request("/api/auth/login", { name, password }), env);
		assert.equal(login.status, 200);
		cookies[role] = login.headers.get("set-cookie").split(";")[0];
	}
	const promote = await handleSetRole(request("/api/admin/role", { name: "test-rent_admin", role: "rent_admin" }, cookies.admin), env);
	assert.equal(promote.status, 200);
	assert.equal((await promote.json()).user.role, "rent_admin");
	const crossOrigin = new Request("https://example.test/api/admin/role", { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.test", cookie: cookies.admin }, body: JSON.stringify({ name: "test-user", role: "admin" }) });
	assert.equal((await handleSetRole(crossOrigin, env)).status, 403);
	const rent = (role) => handleRentAdmin(request("/api/admin/rent/orders", undefined, cookies[role]), env);
	assert.equal((await rent("rent_admin")).status, 200);
	assert.equal((await rent("admin")).status, 200);
	assert.equal((await rent("user")).status, 403);
	assert.equal((await handleRentAdmin(request("/api/admin/rent/orders"), env)).status, 401);
	const roleChange = await handleSetRole(request("/api/admin/role", { name: "test-rent_admin", role: "admin" }, cookies.rent_admin), env);
	assert.equal(roleChange.status, 403);
	const post = { title: "Test title", body: "Test body content" };
	assert.equal((await handleCreatePost(request("/api/posts", post, cookies.rent_admin), env)).status, 403);
	assert.equal((await handleCreatePost(request("/api/posts", post, cookies.user), env)).status, 200);
	assert.equal((await handleCreatePost(request("/api/posts", post, cookies.admin), env)).status, 200);
	assert.equal((await handleRegister(request("/api/auth/register", { name: "another", password: "test-only-password", invite: "invite-rent_admin" }), env)).status, 403);
});
