/**
 * 本地集成测试：用内存 KV + 假 ASSETS 跑完整链路。
 * 运行：node worker/_selftest.mjs
 */
import worker from "./index.js";

const store = new Map();
const kv = {
	async get(k) {
		return store.has(k) ? store.get(k) : null;
	},
	async put(k, v) {
		store.set(k, v);
	},
	async delete(k) {
		store.delete(k);
	},
	async list({ prefix = "", cursor, limit = 100 } = {}) {
		const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
		const start = cursor ? keys.indexOf(cursor) + 1 : 0;
		const slice = keys.slice(start, start + limit);
		return { keys: slice.map((name) => ({ name })), list_complete: start + limit >= keys.length, cursor: slice.at(-1) };
	},
};

const TEST_ADMIN_CODE = "TEST-ADMIN-A1";  // 测试专用，非真实邀请码
const TEST_USER_CODE = "TEST-USER-B2";

const invites = {
	generatedAt: "2026-12-05",
	algorithm: "sha256",
	invites: [
		{ id: 1, hash: "", role: "admin", status: "unused" }, // 测试用假码，见下方
		{ id: 2, hash: "", role: "user", status: "unused" },
	],
};

// 用 WebCrypto 算 sha256（Node 18+ 有 crypto.subtle）
async function sha256(str) {
	const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const env = {
	STATS: kv,
	ASSETS: {
		async fetch(req) {
			const u = new URL(typeof req === "string" ? req : req.url);
			if (u.pathname === "/auth/invites.json") {
				return new Response(JSON.stringify(invites), { headers: { "content-type": "application/json" } });
			}
			return new Response("static", { status: 200 });
		},
	},
};

const ctx = { waitUntil() {} };

let pass = 0;
let fail = 0;
function check(name, cond, detail = "") {
	if (cond) {
		pass++;
		console.log("PASS  " + name);
	} else {
		fail++;
		console.log("FAIL  " + name + (detail ? "  → " + detail : ""));
	}
}

async function req(path, opts = {}) {
	const headers = { "content-type": "application/json", ...(opts.headers || {}) };
	return worker.fetch(new Request("https://mycathe.com" + path, { ...opts, headers }), env, ctx);
}

// 先算好邀请码哈希再注入
async function main() {
	// 测试专用假码，与线上无关
	invites.invites[0].hash = await sha256(TEST_ADMIN_CODE);
	invites.invites[1].hash = await sha256(TEST_USER_CODE);

	// 1. 无效邀请码
	let r = await req("/api/auth/register", { method: "POST", body: JSON.stringify({ name: "alice", password: "password123", invite: "WRONG-CODE-000" }) });
	let d = await r.json();
	check("无效邀请码被拒", r.status === 403, r.status + " " + JSON.stringify(d));

	// 2. 官方邀请码注册 → admin
	r = await req("/api/auth/register", { method: "POST", body: JSON.stringify({ name: "cathe", password: "password123", invite: TEST_ADMIN_CODE }) });
	d = await r.json();
	check("官方邀请码注册成功且为 admin", r.status === 200 && d.user?.role === "admin", JSON.stringify(d));

	// 3. 邀请码不能重复用
	r = await req("/api/auth/register", { method: "POST", body: JSON.stringify({ name: "bob", password: "password123", invite: TEST_ADMIN_CODE }) });
	d = await r.json();
	check("邀请码只能用一次", r.status === 403, r.status + " " + JSON.stringify(d));

	// 4. 第二个用户
	r = await req("/api/auth/register", { method: "POST", body: JSON.stringify({ name: "bob", password: "password123", invite: TEST_USER_CODE }) });
	d = await r.json();
	check("普通邀请码注册为 user", r.status === 200 && d.user?.role === "user", JSON.stringify(d));

	// 5. 用户名重复
	r = await req("/api/auth/register", { method: "POST", body: JSON.stringify({ name: "bob", password: "password123", invite: TEST_USER_CODE }) });
	check("重复用户名被拒", r.status === 409);

	// 6. 密码太短
	r = await req("/api/auth/register", { method: "POST", body: JSON.stringify({ name: "carol", password: "123", invite: TEST_USER_CODE }) });
	check("密码太短被拒", r.status === 400);

	// 7. 登录：密码错
	r = await req("/api/auth/login", { method: "POST", body: JSON.stringify({ name: "bob", password: "wrongpass" }) });
	check("密码错误返回 401", r.status === 401);

	// 8. 登录：正确
	r = await req("/api/auth/login", { method: "POST", body: JSON.stringify({ name: "bob", password: "password123" }) });
	const setCookie = r.headers.get("set-cookie") || "";
	d = await r.json();
	check("登录成功并下发 cookie", r.status === 200 && setCookie.includes("sid=") && setCookie.includes("HttpOnly"), setCookie);
	const bobCookie = setCookie.split(";")[0];

	// 9. me
	r = await req("/api/auth/me", { headers: { cookie: bobCookie } });
	d = await r.json();
	check("会话可读出当前用户", d.ok && d.user.name === "bob", JSON.stringify(d));

	// 10. 未登录不能发文章
	r = await req("/api/posts", { method: "POST", body: JSON.stringify({ title: "你好世界", body: "这是一篇测试文章的正文内容。" }) });
	check("未登录发文章被拒", r.status === 401);

	// 11. 发文章
	r = await req("/api/posts", { method: "POST", headers: { cookie: bobCookie }, body: JSON.stringify({ title: "你好世界", body: "这是一篇测试文章的正文内容。" }) });
	d = await r.json();
	check("登录后可发文章", r.status === 200 && !!d.slug, JSON.stringify(d));
	const slug = d.slug;

	// 12. 文章页可访问
	r = await req("/p/" + slug + "/");
	const html = await r.text();
	check("文章页渲染正文", r.status === 200 && html.includes("你好世界") && html.includes("测试文章"), r.status + " len=" + html.length);

	// 13. 列表
	r = await req("/p/");
	const listHtml = await r.text();
	check("列表页含新文章", r.status === 200 && listHtml.includes(slug), r.status);

	// 14. sitemap
	r = await req("/sitemap-dynamic.xml");
	const xml = await r.text();
	check("sitemap 含动态文章", r.status === 200 && decodeURIComponent(xml).includes("/p/" + slug + "/"), r.status + " " + xml.slice(0, 120));

	// 15. 普通用户进不了管理页
	r = await req("/admin", { headers: { cookie: bobCookie } });
	check("普通用户进管理页 403", r.status === 403, r.status);

	// 16. 管理员登录 + 改角色
	r = await req("/api/auth/login", { method: "POST", body: JSON.stringify({ name: "cathe", password: "password123" }) });
	const adminCookie = (r.headers.get("set-cookie") || "").split(";")[0];
	r = await req("/admin", { headers: { cookie: adminCookie } });
	const adminHtml = await r.text();
	check("管理员可进管理页", r.status === 200 && adminHtml.includes("邀请码"), r.status);

	r = await req("/api/admin/role", { method: "POST", headers: { cookie: adminCookie }, body: JSON.stringify({ name: "bob", role: "admin" }) });
	d = await r.json();
	check("管理员可提权他人", r.status === 200 && d.user?.role === "admin", JSON.stringify(d));

	// 17. 普通用户不能改角色
	r = await req("/api/auth/login", { method: "POST", body: JSON.stringify({ name: "bob", password: "password123" }) });
	const bob2 = (r.headers.get("set-cookie") || "").split(";")[0];
	store.set("u:bob", JSON.stringify({ ...JSON.parse(store.get("u:bob")), role: "user" })); // 退回普通
	r = await req("/api/admin/role", { method: "POST", headers: { cookie: bob2 }, body: JSON.stringify({ name: "cathe", role: "user" }) });
	check("普通用户改角色被拒", r.status === 403, r.status);

	// 18. 退出登录
	r = await req("/api/auth/logout", { method: "POST", headers: { cookie: bobCookie } });
	check("退出后 cookie 被清", (r.headers.get("set-cookie") || "").includes("Max-Age=0"));

	// 19. 退出后会话失效
	r = await req("/api/auth/me", { headers: { cookie: bobCookie } });
	d = await r.json();
	check("退出后会话失效", d.ok === false);

	console.log("\n" + pass + " 通过 / " + fail + " 失败");
	if (fail) process.exitCode = 1;
}

main().catch((e) => {
	console.error("测试崩了:", e);
	process.exitCode = 1;
});
