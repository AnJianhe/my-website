/**
 * Tests for scripts/ai-ops.mjs.
 *
 * Run: node --test scripts/ai-ops.test.mjs
 *
 * Every remote test talks to a throwaway local HTTP mock (127.0.0.1). The child
 * process gets a minimal environment, so developer/user credentials (if any)
 * are never inherited and no real API is touched.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "ai-ops.mjs");
const REPO_ROOT = path.resolve(HERE, "..");
const NODE = process.execPath;

const SESSION = "a".repeat(64);
const LOGIN_TOKEN = "b".repeat(64);
const EXPIRED_SESSION = "c".repeat(64);
const CATHE_KEY = "cathe_testkey_1234567890";
const ADMIN_TOKEN = "admin_test_token_1234567890";

const ORDERS = [
  {
    id: "0123456789abcdef",
    status: "paid",
    plan: "p1",
    planName: "月租",
    months: 1,
    amount: 399,
    createdAt: 3000,
    paidAt: 3100,
    deliveredAt: 3200,
    expiresAt: 4000,
    deviceId: "mini-01",
    isTest: false,
    name: "客户甲",
    contact: "13800000000",
    note: "私密备注",
    depositConfirmed: 100,
    balanceDue: 0,
    rustdeskId: "123456789",
    rustdeskConfigured: true,
  },
  {
    id: "fedcba9876543210",
    status: "pending",
    plan: "p2",
    planName: "季租",
    months: 3,
    amount: 999,
    createdAt: 2000,
    deviceId: "mini-02",
    name: "客户乙",
    contact: "secret@example.com",
    note: "另一个备注",
  },
  {
    id: "aaaaaaaaaaaaaaaa",
    status: "paid",
    plan: "p1",
    planName: "月租",
    months: 1,
    amount: 399,
    createdAt: 1500,
    deviceId: "mini-03",
    name: "客户丙",
    contact: "13900000000",
  },
];

function childEnv(extra = {}) {
  const env = {};
  for (const key of ["PATH", "Path", "SystemRoot", "windir", "TEMP", "TMP", "HOME", "USERPROFILE", "ComSpec", "PATHEXT", "LANG", "LC_ALL"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.NO_COLOR = "1";
  // Never let tests fall back to the developer's real Windows User environment.
  return { ...env, AI_OPS_NO_USER_ENV: "1", ...extra };
}

function runCli(args, { env = {}, cwd = REPO_ROOT, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [CLI, ...args], { cwd, env: childEnv(env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      let json = null;
      let errorJson = null;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        json = null;
      }
      try {
        errorJson = JSON.parse(stderr.trim());
      } catch {
        errorJson = null;
      }
      resolve({ code, signal, stdout, stderr, json, errorJson });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function makeTempRepo(t, posts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-ops-blog-"));
  const postsDir = path.join(dir, "src", "content", "posts");
  fs.mkdirSync(postsDir, { recursive: true });
  for (const [name, content] of Object.entries(posts)) {
    const target = path.join(postsDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function postText({ title, published = "2026-12-20", description = "", tags = [], category = "", draft = false, body = "正文" }) {
  return [
    "---",
    `title: ${JSON.stringify(title)}`,
    `published: ${published}`,
    `description: ${JSON.stringify(description)}`,
    `tags: [${tags.map((tag) => JSON.stringify(tag)).join(", ")}]`,
    `category: ${JSON.stringify(category)}`,
    `draft: ${draft}`,
    "---",
    "",
    body,
    "",
  ].join("\n");
}

function startMock(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body, raw };
    requests.push(record);
    let out;
    try {
      out = await handler(record);
    } catch (error) {
      out = { status: 500, body: { ok: false, error: String(error?.message || error) } };
    }
    if (!out) out = { status: 404, body: { ok: false, error: "not_found" } };
    res.writeHead(out.status ?? 200, {
      "content-type": "application/json; charset=utf-8",
      connection: "close",
      ...(out.headers ?? {}),
    });
    res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      t.after(
        () =>
          new Promise((resolveClose) => {
            server.closeAllConnections?.();
            server.close(() => resolveClose());
          }),
      );
      resolve({ base: `http://127.0.0.1:${port}`, requests, server });
    });
  });
}

function buildMockHandler() {
  return (rec) => {
    const url = new URL(rec.url, "http://mock.local");
    const pathname = url.pathname;
    const auth = rec.headers.authorization || "";
    const admin = rec.headers["x-admin-token"] || "";
    const rentOk = auth === `Bearer ${SESSION}` || auth === `Bearer ${LOGIN_TOKEN}`;
    const originOk = rec.headers.origin === `http://${rec.headers.host}`;

    if (pathname === "/api/auth/login" && rec.method === "POST") {
      if (!originOk) return { status: 403, body: { ok: false, error: "请求来源不合法" } };
      if (rec.body?.name === "admin" && rec.body?.password === "correct-password") {
        return { body: { ok: true, user: { name: "admin", role: "rent_admin" }, token: LOGIN_TOKEN } };
      }
      return { status: 401, body: { ok: false, error: "用户名或密码错误" } };
    }
    if (pathname === "/api/auth/me" && rec.method === "GET") {
      if (auth === `Bearer ${SESSION}`) return { body: { ok: true, user: { name: "tester", role: "rent_admin" } } };
      if (auth === `Bearer ${LOGIN_TOKEN}`) return { body: { ok: true, user: { name: "admin", role: "rent_admin" } } };
      return { status: 401, body: { ok: false, error: "请先登录" } };
    }
    if (pathname.startsWith("/api/admin/rent/")) {
      if (!rentOk) return { status: 401, body: { ok: false, error: "请先登录" } };
      if (rec.method === "POST" && !originOk) return { status: 403, body: { ok: false, error: "请求来源不合法" } };
      if (pathname === "/api/admin/rent/orders" && rec.method === "GET") {
        return { body: { ok: true, orders: ORDERS, notice: "KV 最终一致" } };
      }
      if (pathname === "/api/admin/rent/devices" && rec.method === "GET") {
        return {
          body: {
            ok: true,
            devices: [
              {
                deviceId: "mini-01",
                label: "Mac mini 01",
                model: "Macmini9,1",
                online: "online",
                lastSeenAt: 123,
                agentVersion: "v5.3",
                deploymentStatus: "verified",
                orderId: "0123456789abcdef",
                risk: { level: "ok" },
                metrics: { cpu: 1 },
                serial: "SERIAL",
                cost: 5000,
                note: "note",
              },
            ],
            notice: "KV 最终一致",
          },
        };
      }
      if (pathname === "/api/admin/rent/queue" && rec.method === "GET") {
        return { body: { ok: true, queue: [{ orderId: "0123456789abcdef", position: 1, createdAt: 1 }], notice: "n" } };
      }
      if (pathname === "/api/admin/rent/alerts" && rec.method === "GET") {
        const alerts = Array.from({ length: 5 }, (_, index) => ({ at: 100 - index, kind: "test", orderId: `order-${index}` }));
        return { body: { ok: true, alerts, notice: "n" } };
      }
      if (pathname === "/api/admin/rent/preflight" && rec.method === "POST") {
        return { body: { ok: true, ready: true, available: 2, notice: "KV 最终一致" } };
      }
      if (pathname === "/api/admin/rent/drift" && rec.method === "POST") {
        return { body: { ok: true, checked: 10, drift: [], notice: "KV 最终一致" } };
      }
      return { status: 404, body: { ok: false, error: "接口不存在" } };
    }

    if (pathname === "/health" && rec.method === "GET") {
      return { body: { ok: true, service: "cathe-api", time: "2026-12-22T00:00:00.000Z" } };
    }
    if (pathname === "/v1/models" && rec.method === "GET") {
      if (auth !== `Bearer ${CATHE_KEY}`) return { status: 401, body: { ok: false, error: "缺少 CatHe API key" } };
      return {
        body: {
          object: "list",
          data: [
            { id: "cathe-7.2-flash", object: "model", owned_by: "cathe" },
            { id: "cathe-7.1-pro", object: "model", owned_by: "cathe" },
          ],
        },
      };
    }
    if (pathname === "/chat/completions" && rec.method === "POST") {
      if (auth !== `Bearer ${CATHE_KEY}`) return { status: 401, body: { ok: false, error: "缺少 CatHe API key" } };
      const last = rec.body.messages.at(-1).content;
      return {
        body: {
          id: "chatcmpl-test",
          object: "chat.completion",
          model: rec.body.model,
          choices: [{ index: 0, message: { role: "assistant", content: `模拟回复：${last}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
        },
      };
    }
    if (pathname.startsWith("/admin/") && rec.method === "GET") {
      if (admin !== ADMIN_TOKEN) return { status: 403, body: { ok: false, error: "管理员口令不对" } };
      if (pathname === "/admin/summary") {
        return { body: { ok: true, keys: 3, total_balance_yuan: "12.5", usage_requests: 9, usage_cost_yuan: "0.3" } };
      }
      if (pathname === "/admin/keys") {
        return { body: { ok: true, keys: [{ id: "k1", label: "cathe-01", hint: "cathe_abc…1234", balance_yuan: "5", status: "active" }] } };
      }
      if (pathname === "/admin/usage") return { body: { ok: true, usage: [{ id: "u1", model: "cathe-7.2-flash", cost_nano: 1000 }] } };
      if (pathname === "/admin/ledger") return { body: { ok: true, ledger: [{ id: "l1", amount_nano: 1000 }] } };
      return { status: 404, body: { ok: false, error: "管理员接口不存在" } };
    }
    return null;
  };
}

/* ------------------------------------------------------------------ */
/* basics                                                              */
/* ------------------------------------------------------------------ */

test("help, version and unknown commands follow the JSON/exit-code contract", async () => {
  const version = await runCli(["--version"]);
  assert.equal(version.code, 0);
  assert.match(version.stdout, /^ai-ops 0\.1\.0/);

  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  for (const needle of ["blog new", "blog save", "rent orders", "rent preflight", "cathe chat", "cathe admin summary", "doctor"]) {
    assert.ok(help.stdout.includes(needle), `help should mention ${needle}`);
  }

  const unknown = await runCli(["nope"]);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stdout, "");
  assert.equal(unknown.errorJson?.ok, false);
  assert.equal(unknown.errorJson?.error?.code, "USAGE");
});

/* ------------------------------------------------------------------ */
/* blog                                                                */
/* ------------------------------------------------------------------ */

test("blog list/search/read/validate work on a temp repo", async (t) => {
  const repo = makeTempRepo(t, {
    "alpha.md": postText({
      title: "Alpha 文章",
      published: "2026-12-20",
      description: "第一篇测试文章",
      tags: ["测试", "AI"],
      category: "测试",
      body: "# Alpha\n\n这是 alpha 正文，里面有 needle 关键词。",
    }),
    "beta.md": postText({ title: "Beta 草稿", published: "2026-12-21", tags: ["AI"], draft: true, body: "beta 正文，没有搜索词。" }),
    "series/gamma.md": postText({ title: "Gamma", published: "2026-12-19", tags: ["随笔"], body: "gamma 正文。" }),
  });

  const list = await runCli(["blog", "list", "--repo", repo]);
  assert.equal(list.code, 0, list.stderr);
  assert.equal(list.json.command, "blog.list");
  assert.equal(list.json.risk, "read");
  assert.equal(list.json.data.total, 3);
  assert.equal(list.json.data.posts[0].slug, "beta", "newest published date sorts first");
  assert.equal(list.json.data.posts[1].slug, "alpha");
  assert.equal(list.json.data.posts[2].slug, "series/gamma");

  const drafts = await runCli(["blog", "list", "--repo", repo, "--status", "draft"]);
  assert.equal(drafts.code, 0, drafts.stderr);
  assert.equal(drafts.json.data.total, 1);
  assert.equal(drafts.json.data.posts[0].slug, "beta");

  const tagged = await runCli(["blog", "list", "--repo", repo, "--tag", "ai"]);
  assert.equal(tagged.code, 0, tagged.stderr);
  assert.equal(tagged.json.data.total, 2);

  const limited = await runCli(["blog", "list", "--repo", repo, "--limit", "1"]);
  assert.equal(limited.json.data.count, 1);
  assert.equal(limited.json.data.truncated, true);

  const search = await runCli(["blog", "search", "needle", "--repo", repo]);
  assert.equal(search.code, 0, search.stderr);
  assert.equal(search.json.data.total, 1);
  assert.equal(search.json.data.matches[0].slug, "alpha");
  assert.match(search.json.data.matches[0].snippet, /needle/);

  const read = await runCli(["blog", "read", "alpha", "--repo", repo]);
  assert.equal(read.code, 0, read.stderr);
  assert.equal(read.json.data.meta.title, "Alpha 文章");
  assert.equal(read.json.data.meta.draft, false);
  assert.deepEqual(read.json.data.meta.tags, ["测试", "AI"]);
  assert.match(read.json.data.content, /needle/);
  assert.equal(read.json.data.file, "src/content/posts/alpha.md");

  const nested = await runCli(["blog", "read", "gamma", "--repo", repo]);
  assert.equal(nested.code, 0, nested.stderr);
  assert.equal(nested.json.data.slug, "series/gamma");

  const validate = await runCli(["blog", "validate", "--repo", repo]);
  assert.equal(validate.code, 0, validate.stderr);
  assert.equal(validate.json.data.valid, true);
  assert.equal(validate.json.data.checked, 3);
  assert.equal(validate.json.data.drafts, 1);

  const missing = await runCli(["blog", "read", "does-not-exist", "--repo", repo]);
  assert.equal(missing.code, 1);
  assert.equal(missing.errorJson.error.code, "POST_NOT_FOUND");

  const traversal = await runCli(["blog", "read", "../../package.json", "--repo", repo]);
  assert.equal(traversal.code, 1);
  assert.equal(traversal.errorJson.error.code, "POST_NOT_FOUND");
});

test("real repository posts pass frontmatter validation", async () => {
  const result = await runCli(["blog", "validate"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.data.valid, true);
  assert.ok(result.json.data.checked >= 30, `expected at least 30 real posts, got ${result.json.data.checked}`);
});

test("blog validate reports malformed posts as JSON with exit code 1", async (t) => {
  const repo = makeTempRepo(t, {
    "bad.md": ["---", 'title: ""', "published: not-a-date", "draft: maybe", "---", "", "body", ""].join("\n"),
    "no-frontmatter.md": "just text without frontmatter\n",
  });
  const result = await runCli(["blog", "validate", "--repo", repo]);
  assert.equal(result.code, 1);
  assert.equal(result.errorJson.error.code, "VALIDATION_FAILED");
  assert.equal(result.errorJson.error.details.checked, 2);
  assert.equal(result.errorJson.error.details.invalid, 2);
  const bad = result.errorJson.error.details.errors.find((item) => item.slug === "bad");
  assert.ok(bad.errors.some((line) => line.includes("title")));
  assert.ok(bad.errors.some((line) => line.includes("published")));
  assert.ok(bad.errors.some((line) => line.includes("draft")));
});

test("blog new requires --yes, supports --dry-run and never overwrites", async (t) => {
  const repo = makeTempRepo(t, {});
  const bodyFile = path.join(repo, "draft-body.md");
  fs.writeFileSync(bodyFile, "\uFEFF第一行\r\n\r\n第二行  \r\n", "utf8");
  const target = path.join(repo, "src", "content", "posts", "my-draft.md");
  const baseArgs = ["blog", "new", "--repo", repo, "--title", "测试标题", "--slug", "my-draft", "--description", "一句话简介", "--tags", "AI, 测试", "--category", "开发记录", "--body-file", bodyFile];

  const noYes = await runCli(baseArgs);
  assert.equal(noYes.code, 3);
  assert.equal(noYes.errorJson.error.code, "CONFIRM_REQUIRED");
  assert.equal(noYes.errorJson.error.details.requires, "--yes");
  assert.equal(fs.existsSync(target), false);

  const dry = await runCli([...baseArgs, "--dry-run"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.risk, "write-draft");
  assert.equal(dry.json.data.wouldCreate, true);
  assert.equal(dry.json.data.created, false);
  assert.equal(fs.existsSync(target), false);

  const created = await runCli([...baseArgs, "--yes"]);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(created.json.data.created, true);
  assert.equal(created.json.data.file, "src/content/posts/my-draft.md");
  const text = fs.readFileSync(target, "utf8");
  assert.match(text, /^---\n/);
  assert.match(text, /title: "测试标题"/);
  assert.match(text, /published: \d{4}-\d{2}-\d{2}/);
  assert.match(text, /tags: \["AI", "测试"\]/);
  assert.match(text, /draft: true/);
  assert.match(text, /第一行\n\n第二行\n$/);

  const again = await runCli([...baseArgs, "--yes"]);
  assert.equal(again.code, 2);
  assert.equal(again.errorJson.error.code, "ALREADY_EXISTS");
  assert.equal(fs.readFileSync(target, "utf8"), text, "existing draft must not be overwritten");

  const validate = await runCli(["blog", "validate", "--repo", repo]);
  assert.equal(validate.code, 0, validate.stderr);

  const badSlug = await runCli(["blog", "new", "--repo", repo, "--title", "x", "--slug", "../evil", "--yes"]);
  assert.equal(badSlug.code, 2);
  assert.equal(badSlug.errorJson.error.code, "USAGE");
});

test("blog save replaces only the body, is idempotent, and supports stdin", async (t) => {
  const repo = makeTempRepo(t, {
    "alpha.md": postText({ title: "Alpha 文章", published: "2026-12-20", tags: ["测试"], body: "old body line" }),
  });
  const file = path.join(repo, "src", "content", "posts", "alpha.md");
  const before = fs.readFileSync(file, "utf8");
  const newBody = path.join(repo, "new-body.md");
  fs.writeFileSync(newBody, "新的正文第一行\n\n新的正文第二行\n", "utf8");

  const noYes = await runCli(["blog", "save", "alpha", "--repo", repo, "--body-file", newBody]);
  assert.equal(noYes.code, 3);
  assert.equal(noYes.errorJson.error.code, "CONFIRM_REQUIRED");
  assert.equal(fs.readFileSync(file, "utf8"), before);

  const dry = await runCli(["blog", "save", "alpha", "--repo", repo, "--body-file", newBody, "--dry-run"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.data.changed, true);
  assert.equal(dry.json.data.written, false);
  assert.equal(fs.readFileSync(file, "utf8"), before);

  const saved = await runCli(["blog", "save", "alpha", "--repo", repo, "--body-file", newBody, "--yes"]);
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(saved.json.data.changed, true);
  assert.equal(saved.json.data.written, true);
  const after = fs.readFileSync(file, "utf8");
  assert.match(after, /^---\n[\s\S]*?\n---\n\n新的正文第一行\n\n新的正文第二行\n$/);
  assert.match(after, /title: "Alpha 文章"/);
  assert.match(after, /tags: \["测试"\]/);
  assert.equal(after.includes("old body line"), false);

  const second = await runCli(["blog", "save", "alpha", "--repo", repo, "--body-file", newBody, "--yes"]);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.json.data.changed, false);
  assert.equal(second.json.data.written, false);
  assert.equal(fs.readFileSync(file, "utf8"), after);

  const viaStdin = await runCli(["blog", "save", "alpha", "--repo", repo, "--body-file", "-", "--yes"], { input: "来自 stdin 的正文\n" });
  assert.equal(viaStdin.code, 0, viaStdin.stderr);
  assert.match(fs.readFileSync(file, "utf8"), /\n\n来自 stdin 的正文\n$/);

  const empty = path.join(repo, "empty.md");
  fs.writeFileSync(empty, "   \n", "utf8");
  const emptyResult = await runCli(["blog", "save", "alpha", "--repo", repo, "--body-file", empty, "--yes"]);
  assert.equal(emptyResult.code, 2);
  assert.equal(emptyResult.errorJson.error.code, "EMPTY_BODY");
});

/* ------------------------------------------------------------------ */
/* rent                                                                */
/* ------------------------------------------------------------------ */

test("rent whoami uses RENT_ADMIN_SESSION as bearer and never echoes it", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const result = await runCli(["rent", "whoami", "--base", mock.base], { env: { RENT_ADMIN_SESSION: SESSION } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.command, "rent.whoami");
  assert.equal(result.json.risk, "read");
  assert.equal(result.json.data.role, "rent_admin");
  assert.equal(result.json.data.canOperate, true);
  assert.equal(result.json.data.authMode, "session");
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].url, "/api/auth/me");
  assert.equal(mock.requests[0].headers.authorization, `Bearer ${SESSION}`);
  assert.equal(result.stdout.includes(SESSION), false);
  assert.equal(result.stderr.includes(SESSION), false);
});

test("rent without credentials fails fast with exit code 4 and sends no request", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const result = await runCli(["rent", "whoami", "--base", mock.base], { env: {} });
  assert.equal(result.code, 4);
  assert.equal(result.errorJson.error.code, "AUTH_MISSING");
  assert.deepEqual(result.errorJson.error.details.checked, ["RENT_ADMIN_SESSION", "RENT_ADMIN_ACCOUNT", "RENT_ADMIN_PASSWORD"]);
  assert.equal(mock.requests.length, 0);
});

test("rent orders filters, limits, redacts PII by default and supports --full", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const env = { RENT_ADMIN_SESSION: SESSION };

  const byDefault = await runCli(["rent", "orders", "--base", mock.base], { env });
  assert.equal(byDefault.code, 0, byDefault.stderr);
  assert.equal(byDefault.json.command, "rent.orders");
  assert.equal(byDefault.json.risk, "read");
  assert.equal(byDefault.json.data.total, 3);
  assert.equal(byDefault.json.data.matched, 3);
  assert.equal(byDefault.json.data.count, 3);
  assert.equal(byDefault.json.data.full, false);
  assert.equal(byDefault.json.data.orders[0].id, "0123456789abcdef");
  const summary = byDefault.json.data.orders[0];
  for (const field of ["name", "contact", "note", "rustdeskId", "rustdeskPassword", "deviceTokenHash", "ip"]) {
    assert.equal(field in summary, false, `default summary must not include ${field}`);
  }
  assert.equal("rustdeskConfigured" in summary, false, "even public-ish rustdesk fields are omitted from the default summary");
  assert.equal(summary.status, "paid");
  assert.equal(summary.amount, 399);

  const limited = await runCli(["rent", "orders", "--base", mock.base, "--limit", "2"], { env });
  assert.equal(limited.code, 0, limited.stderr);
  assert.equal(limited.json.data.matched, 3);
  assert.equal(limited.json.data.count, 2);
  assert.equal(limited.json.data.truncated, true);

  const paid = await runCli(["rent", "orders", "--base", mock.base, "--status", "paid"], { env });
  assert.equal(paid.code, 0, paid.stderr);
  assert.equal(paid.json.data.total, 3);
  assert.equal(paid.json.data.matched, 2);
  assert.ok(paid.json.data.orders.every((order) => order.status === "paid"));

  const full = await runCli(["rent", "orders", "--base", mock.base, "--order", "0123456789abcdef", "--full"], { env });
  assert.equal(full.code, 0, full.stderr);
  assert.equal(full.json.data.count, 1);
  assert.equal(full.json.data.full, true);
  assert.equal(full.json.data.pii, true);
  assert.equal(full.json.data.orders[0].contact, "13800000000");
  assert.equal(full.json.data.orders[0].name, "客户甲");

  const missing = await runCli(["rent", "orders", "--base", mock.base, "--order", "0000000000000000"], { env });
  assert.equal(missing.code, 1);
  assert.equal(missing.errorJson.error.code, "ORDER_NOT_FOUND");

  const badId = await runCli(["rent", "orders", "--base", mock.base, "--order", "not-an-id"], { env });
  assert.equal(badId.code, 2);
  assert.equal(badId.errorJson.error.code, "USAGE");
});

test("rent devices and alerts return read-only summaries", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const env = { RENT_ADMIN_SESSION: SESSION };

  const devices = await runCli(["rent", "devices", "--base", mock.base], { env });
  assert.equal(devices.code, 0, devices.stderr);
  assert.equal(devices.json.data.count, 1);
  assert.equal(devices.json.data.devices[0].deviceId, "mini-01");
  assert.equal("serial" in devices.json.data.devices[0], false);
  assert.equal("metrics" in devices.json.data.devices[0], false);
  assert.equal("cost" in devices.json.data.devices[0], false);

  const devicesFull = await runCli(["rent", "devices", "--base", mock.base, "--full"], { env });
  assert.equal(devicesFull.code, 0, devicesFull.stderr);
  assert.equal(devicesFull.json.data.devices[0].serial, "SERIAL");
  assert.equal(devicesFull.json.data.devices[0].metrics.cpu, 1);

  const alerts = await runCli(["rent", "alerts", "--base", mock.base, "--limit", "2"], { env });
  assert.equal(alerts.code, 0, alerts.stderr);
  assert.equal(alerts.json.data.total, 5);
  assert.equal(alerts.json.data.count, 2);
  assert.equal(alerts.json.data.truncated, true);
  assert.equal(alerts.json.data.alerts.length, 2);
});

test("rent preflight/drift POST with same-origin JSON and auth; output is marked readOnly", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const env = { RENT_ADMIN_SESSION: SESSION };

  const preflight = await runCli(["rent", "preflight", "--base", mock.base], { env });
  assert.equal(preflight.code, 0, preflight.stderr);
  assert.equal(preflight.json.command, "rent.preflight");
  assert.equal(preflight.json.risk, "read");
  assert.equal(preflight.json.data.readOnly, true);
  assert.equal(preflight.json.data.ready, true);
  assert.equal(preflight.json.data.available, 2);
  assert.equal("ok" in preflight.json.data, false);
  const preReq = mock.requests.at(-1);
  assert.equal(preReq.method, "POST");
  assert.equal(preReq.url, "/api/admin/rent/preflight");
  assert.equal(preReq.headers.origin, mock.base, "worker POST routes require a same-origin Origin header");
  assert.match(preReq.headers["content-type"], /^application\/json/);
  assert.equal(preReq.headers.authorization, `Bearer ${SESSION}`);
  assert.deepEqual(preReq.body, {});

  const drift = await runCli(["rent", "drift", "--base", mock.base], { env });
  assert.equal(drift.code, 0, drift.stderr);
  assert.equal(drift.json.command, "rent.drift");
  assert.equal(drift.json.data.readOnly, true);
  assert.equal(drift.json.data.checked, 10);
  assert.equal(mock.requests.at(-1).url, "/api/admin/rent/drift");
  assert.equal(mock.requests.at(-1).method, "POST");
});

test("rent falls back to in-memory login with account/password and never prints the token", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const password = "correct-password";
  const result = await runCli(["rent", "queue", "--base", mock.base], {
    env: { RENT_ADMIN_ACCOUNT: "admin", RENT_ADMIN_PASSWORD: password },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.data.count, 1);
  const login = mock.requests.find((request) => request.url === "/api/auth/login");
  assert.ok(login, "should call /api/auth/login");
  assert.equal(login.headers.origin, mock.base);
  assert.match(login.headers["content-type"], /^application\/json/);
  assert.deepEqual(login.body, { name: "admin", password });
  const queue = mock.requests.find((request) => request.url === "/api/admin/rent/queue");
  assert.ok(queue);
  assert.equal(queue.headers.authorization, `Bearer ${LOGIN_TOKEN}`);
  for (const output of [result.stdout, result.stderr]) {
    assert.equal(output.includes(LOGIN_TOKEN), false);
    assert.equal(output.includes(password), false);
  }
});

test("rent rejects a bad session with exit code 4 and redacts nothing into output", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const result = await runCli(["rent", "orders", "--base", mock.base], { env: { RENT_ADMIN_SESSION: EXPIRED_SESSION } });
  assert.equal(result.code, 4);
  assert.equal(result.errorJson.error.code, "AUTH_FAILED");
  assert.equal(result.errorJson.error.details.httpStatus, 401);
  assert.equal(result.stderr.includes(EXPIRED_SESSION), false);
});

/* ------------------------------------------------------------------ */
/* cathe                                                               */
/* ------------------------------------------------------------------ */

test("cathe health is public; models requires CATHE_API_KEY and uses bearer auth", async (t) => {
  const mock = await startMock(t, buildMockHandler());

  const health = await runCli(["cathe", "health", "--base", mock.base], { env: {} });
  assert.equal(health.code, 0, health.stderr);
  assert.equal(health.json.command, "cathe.health");
  assert.equal(health.json.risk, "read");
  assert.equal(health.json.data.service, "cathe-api");
  assert.equal(mock.requests[0].headers.authorization, undefined);

  const noKey = await runCli(["cathe", "models", "--base", mock.base], { env: {} });
  assert.equal(noKey.code, 4);
  assert.equal(noKey.errorJson.error.code, "AUTH_MISSING");
  assert.equal(mock.requests.length, 1, "no request should be sent without a key");

  const models = await runCli(["cathe", "models", "--base", mock.base], { env: { CATHE_API_KEY: CATHE_KEY } });
  assert.equal(models.code, 0, models.stderr);
  assert.equal(models.json.data.count, 2);
  assert.equal(models.json.data.models[0].id, "cathe-7.2-flash");
  assert.equal(mock.requests.at(-1).url, "/v1/models");
  assert.equal(mock.requests.at(-1).headers.authorization, `Bearer ${CATHE_KEY}`);
  assert.equal(models.stdout.includes(CATHE_KEY), false);
  assert.equal(models.stderr.includes(CATHE_KEY), false);
});

test("cathe chat is gated by --yes, supports --dry-run and parses the answer", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const env = { CATHE_API_KEY: CATHE_KEY };

  const noYes = await runCli(["cathe", "chat", "--base", mock.base, "--prompt", "你好"], { env });
  assert.equal(noYes.code, 3);
  assert.equal(noYes.errorJson.error.code, "CONFIRM_REQUIRED");
  assert.equal(mock.requests.length, 0);

  const dry = await runCli(["cathe", "chat", "--base", mock.base, "--prompt", "你好", "--dry-run"], { env });
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.risk, "spend");
  assert.equal(dry.json.data.wouldSpend, true);
  assert.equal(dry.json.data.authConfigured, true);
  assert.equal(dry.json.data.promptChars, 2);
  assert.equal(mock.requests.length, 0);

  const chat = await runCli(
    [
      "cathe",
      "chat",
      "--base",
      mock.base,
      "--prompt",
      "你好",
      "--model",
      "cathe-7.1-pro",
      "--reasoning",
      "low",
      "--max-tokens",
      "64",
      "--system",
      "你是测试助手",
      "--yes",
    ],
    { env },
  );
  assert.equal(chat.code, 0, chat.stderr);
  assert.equal(chat.json.command, "cathe.chat");
  assert.equal(chat.json.risk, "spend");
  const request = mock.requests.at(-1);
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/chat/completions");
  assert.equal(request.headers.authorization, `Bearer ${CATHE_KEY}`);
  assert.deepEqual(request.body, {
    model: "cathe-7.1-pro",
    messages: [
      { role: "system", content: "你是测试助手" },
      { role: "user", content: "你好" },
    ],
    max_tokens: 64,
    stream: false,
    reasoning_effort: "low",
  });
  assert.equal(chat.json.data.text, "模拟回复：你好");
  assert.equal(chat.json.data.finishReason, "stop");
  assert.equal(chat.json.data.usage.total_tokens, 12);
  for (const output of [chat.stdout, chat.stderr]) {
    assert.equal(output.includes(CATHE_KEY), false);
  }

  const fromStdin = await runCli(["cathe", "chat", "--base", mock.base, "--prompt-file", "-", "--yes"], { env, input: "来自管道的提示\n" });
  assert.equal(fromStdin.code, 0, fromStdin.stderr);
  assert.equal(mock.requests.at(-1).body.messages.at(-1).content, "来自管道的提示");
  assert.equal("reasoning_effort" in mock.requests.at(-1).body, false, "omitted --reasoning lets the server default apply");

  const badReasoning = await runCli(["cathe", "chat", "--base", mock.base, "--prompt", "x", "--reasoning", "extreme", "--yes"], { env });
  assert.equal(badReasoning.code, 2);
  assert.equal(badReasoning.errorJson.error.code, "USAGE");
});

test("cathe admin read-only views accept env or file token and never echo it", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-ops-secret-"));
  const tokenFile = path.join(tokenDir, "admin-token");
  fs.writeFileSync(tokenFile, `${ADMIN_TOKEN}\n`, { encoding: "utf8", mode: 0o600 });
  t.after(() => fs.rmSync(tokenDir, { recursive: true, force: true }));

  const summary = await runCli(["cathe", "admin", "summary", "--base", mock.base], { env: { CATHE_ADMIN_TOKEN: ADMIN_TOKEN } });
  assert.equal(summary.code, 0, summary.stderr);
  assert.equal(summary.json.command, "cathe.admin.summary");
  assert.equal(summary.json.risk, "read");
  assert.equal(summary.json.data.totalBalanceYuan, "12.5");
  assert.equal(summary.json.data.usageRequests, 9);
  assert.equal(mock.requests.at(-1).headers["x-admin-token"], ADMIN_TOKEN);
  assert.equal(mock.requests.at(-1).headers.authorization, undefined);
  assert.equal(summary.stdout.includes(ADMIN_TOKEN), false);

  const keys = await runCli(["cathe", "admin", "keys", "--base", mock.base], { env: { CATHE_ADMIN_TOKEN_FILE: tokenFile } });
  assert.equal(keys.code, 0, keys.stderr);
  assert.equal(keys.json.data.count, 1);
  assert.equal(keys.json.data.keys[0].hint, "cathe_abc…1234");
  assert.equal(mock.requests.at(-1).headers["x-admin-token"], ADMIN_TOKEN);
  assert.equal(keys.stdout.includes(ADMIN_TOKEN), false);

  const usage = await runCli(["cathe", "admin", "usage", "--base", mock.base, "--key-id", "k1", "--limit", "5"], {
    env: { CATHE_ADMIN_TOKEN: ADMIN_TOKEN },
  });
  assert.equal(usage.code, 0, usage.stderr);
  assert.equal(mock.requests.at(-1).url, "/admin/usage?keyId=k1&limit=5");
  assert.equal(usage.json.data.count, 1);
  assert.equal(usage.json.data.keyId, "k1");
  assert.equal(usage.json.data.usage[0].id, "u1");

  const ledger = await runCli(["cathe", "admin", "ledger", "--base", mock.base, "--key-id", "k1", "--limit", "5"], {
    env: { CATHE_ADMIN_TOKEN: ADMIN_TOKEN },
  });
  assert.equal(ledger.code, 0, ledger.stderr);
  assert.equal(ledger.json.data.ledger[0].id, "l1");

  const denied = await runCli(["cathe", "admin", "summary", "--base", mock.base], { env: { CATHE_ADMIN_TOKEN: "wrong-token" } });
  assert.equal(denied.code, 4);
  assert.equal(denied.errorJson.error.code, "FORBIDDEN");
  assert.equal(denied.errorJson.error.details.httpStatus, 403);

  const missing = await runCli(["cathe", "admin", "summary", "--base", mock.base], { env: {} });
  assert.equal(missing.code, 4);
  assert.equal(missing.errorJson.error.code, "AUTH_MISSING");
});

/* ------------------------------------------------------------------ */
/* doctor                                                              */
/* ------------------------------------------------------------------ */

test("doctor reports credential presence without values; --online probes configured bases", async (t) => {
  const mock = await startMock(t, buildMockHandler());
  const fakeKey = "cathe_doctor_secret_1234567890";
  const local = await runCli(["doctor"], { env: { CATHE_API_KEY: fakeKey, RENT_ADMIN_SESSION: SESSION } });
  assert.equal(local.code, 0, local.stderr);
  assert.equal(local.json.command, "doctor");
  assert.equal(local.json.risk, "read");
  assert.equal(local.json.data.auth.rentMode, "session");
  assert.equal(local.json.data.auth.catheApiKey.present, true);
  assert.equal(local.json.data.auth.catheAdmin.present, false);
  assert.equal(local.json.data.repoOk, true);
  assert.ok(local.json.data.posts >= 30);
  assert.equal(local.stdout.includes(fakeKey), false);
  assert.equal(local.stdout.includes(SESSION), false);
  assert.equal(local.stdout.includes("RENT_ADMIN_SESSION\": \"a"), false);

  const online = await runCli(["doctor", "--online"], {
    env: { RENT_ADMIN_SESSION: SESSION, RENT_API_BASE: mock.base, CATHE_API_BASE: mock.base },
  });
  assert.equal(online.code, 0, online.stderr);
  assert.equal(online.json.data.online.rent.ok, true);
  assert.equal(online.json.data.online.rent.role, "rent_admin");
  assert.equal(online.json.data.online.cathe.ok, true);
  assert.equal(online.json.data.online.cathe.service, "cathe-api");

  const noCreds = await runCli(["doctor", "--online"], { env: { RENT_API_BASE: mock.base, CATHE_API_BASE: mock.base } });
  assert.equal(noCreds.code, 0, noCreds.stderr);
  assert.equal(noCreds.json.data.online.rent.ok, false);
  assert.equal(noCreds.json.data.online.rent.code, "AUTH_MISSING");
  assert.equal(noCreds.json.data.online.cathe.ok, true);
});

test("base URLs with embedded credentials or non-http schemes are rejected", async () => {
  const embedded = await runCli(["rent", "whoami", "--base", "http://user:pass@127.0.0.1:1"], { env: { RENT_ADMIN_SESSION: SESSION } });
  assert.equal(embedded.code, 2);
  assert.equal(embedded.errorJson.error.code, "INVALID_BASE");
  assert.equal(embedded.stderr.includes("pass@"), false);

  const badScheme = await runCli(["cathe", "health", "--base", "file:///etc/passwd"], { env: {} });
  assert.equal(badScheme.code, 2);
  assert.equal(badScheme.errorJson.error.code, "INVALID_BASE");
});
