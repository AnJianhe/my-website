#!/usr/bin/env node
/**
 * ai-ops — AI / automation friendly operations entry for the self-hosted software.
 *
 * Scope:
 *   blog  local Markdown posts under src/content/posts (list / search / read / validate / new draft / save body)
 *   rent  read-only rental admin API on mycathe.cn (orders / devices / queue / alerts / preflight / drift)
 *   cathe CatHe API health / models / chat (paid, requires --yes) / read-only admin views
 *
 * Contract:
 *   - success: one JSON object on stdout, exit code 0
 *   - failure: one JSON object on stderr, non-zero exit code
 *   - read-only commands never require confirmation; mutating commands need --yes (or --dry-run)
 *   - secrets are read from environment variables or files named by environment variables, never argv
 *   - no publish / deploy / delete / customer-money operation is implemented here
 *
 * Run `node scripts/ai-ops.mjs --help` or read docs/ai-ops.md.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const VERSION = "0.1.0";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(HERE, "..");
const RENT_BASE_DEFAULT = "https://mycathe.cn";
const CATHE_BASE_DEFAULT = "https://cathe-api.2789791910.workers.dev";
const POSTS_REL = "src/content/posts";
const MAX_BODY_CHARS = 200000;
const MAX_PROMPT_CHARS = 100000;
const USER_ENV_FALLBACK = [
  "AI_OPS_REPO",
  "RENT_API_BASE",
  "RENT_ADMIN_SESSION",
  "RENT_ADMIN_ACCOUNT",
  "RENT_ADMIN_PASSWORD",
  "CATHE_API_BASE",
  "CATHE_API_KEY",
  "CATHE_API_KEY_FILE",
  "CATHE_ADMIN_TOKEN",
  "CATHE_ADMIN_TOKEN_FILE",
];
const ENV_NAMES_BY_GROUP = {
  blog: ["AI_OPS_REPO"],
  rent: ["AI_OPS_REPO", "RENT_API_BASE", "RENT_ADMIN_SESSION", "RENT_ADMIN_ACCOUNT", "RENT_ADMIN_PASSWORD"],
  cathe: ["AI_OPS_REPO", "CATHE_API_BASE", "CATHE_API_KEY", "CATHE_API_KEY_FILE", "CATHE_ADMIN_TOKEN", "CATHE_ADMIN_TOKEN_FILE"],
  doctor: USER_ENV_FALLBACK,
};

const EXIT = { OK: 0, ERROR: 1, USAGE: 2, CONFIRM: 3, AUTH: 4 };
const RISK = { READ: "read", WRITE_DRAFT: "write-draft", SPEND: "spend" };

const BLOG_HINT = "可用: blog list / search / read / validate / new / save；查看 --help 或 docs/ai-ops.md";
const RENT_HINT = "可用: rent whoami / orders / devices / queue / alerts / preflight / drift；查看 --help 或 docs/ai-ops.md";
const CATHE_HINT = "可用: cathe health / models / chat / admin summary|keys|usage|ledger；查看 --help 或 docs/ai-ops.md";

const HELP = `ai-ops ${VERSION} — 给 AI / 自动化用的最小操作入口（博客 · 租赁 · CatHe API）

用法:
  pnpm ai <group> <command> [options]
  node scripts/ai-ops.mjs <group> <command> [options]

全局选项:
  --repo <dir>     博客仓库根目录（默认：本脚本所在仓库；也可用 AI_OPS_REPO）
  --help, -h       显示本帮助
  --version, -V    显示版本
  Windows 下若当前进程缺少下面的已知变量，会只读回退查用户级环境变量（HKCU\\Environment）；
  设 AI_OPS_NO_USER_ENV=1 可关闭回退（测试/隔离环境用）。

博客（本地文件，${POSTS_REL}；不提交、不推送、不部署）:
  blog list [--status draft|published|all] [--tag <tag>] [--limit N]
  blog search <关键词> [--status ...] [--limit N]
  blog read <slug>
  blog validate
  blog new --title <标题> --slug <slug> [--description <文本>] [--tags a,b]
           [--category <分类>] [--date YYYY-MM-DD] [--body-file <path|->]
           [--dry-run | --yes]
  blog save <slug> --body-file <path|-> [--dry-run | --yes]

租赁（远程只读；默认 ${RENT_BASE_DEFAULT}，可用 RENT_API_BASE 或 --base 覆盖）:
  凭据: RENT_ADMIN_SESSION（推荐）或 RENT_ADMIN_ACCOUNT + RENT_ADMIN_PASSWORD
  rent whoami
  rent orders [--status <状态>] [--order <订单号>] [--limit N] [--full]
  rent devices [--full]
  rent queue
  rent alerts [--limit N]
  rent preflight
  rent drift

CatHe API（默认 ${CATHE_BASE_DEFAULT}，可用 CATHE_API_BASE 或 --base 覆盖）:
  CATHE_API_KEY 用于 models / chat；CATHE_ADMIN_TOKEN 或 CATHE_ADMIN_TOKEN_FILE 用于 admin 只读视图
  cathe health
  cathe models
  cathe chat (--prompt <文本> | --prompt-file <path|-> | <位置参数>)
             [--system <文本>] [--model cathe-7.2-flash]
             [--reasoning none|low|high|max] [--max-tokens N] [--dry-run | --yes]
  cathe admin summary
  cathe admin keys
  cathe admin usage [--key-id <id>] [--limit N]
  cathe admin ledger [--key-id <id>] [--limit N]

诊断:
  doctor [--online]

输出与退出码:
  成功: stdout 一个 JSON 对象（含 ok/command/risk/dryRun/data）; 失败: stderr 一个 JSON 对象（含 error.code/message）
  0 成功（含 --dry-run）; 2 用法/输入错误; 3 需要显式 --yes 确认; 4 凭据缺失/被拒绝/无权限; 1 其他运行或上游错误

风险边界:
  只读命令无需确认；blog new/save 只写本地文件且需要 --yes（或 --dry-run）；cathe chat 会产生费用，必须 --yes。
  本 CLI 不提供发布、部署、删除、改价、退款、改订单、发邮件、改设备凭据等高风险动作。
  完整说明、认证方式与示例: docs/ai-ops.md
`;

class CliError extends Error {
  constructor(code, message, exitCode = EXIT.ERROR, details = undefined, hint = undefined) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
    this.hint = hint;
  }
}

const usageError = (message, hint, details) => new CliError("USAGE", message, EXIT.USAGE, details, hint);
const confirmError = (command, effect) =>
  new CliError(
    "CONFIRM_REQUIRED",
    `${command} ${effect}。请先加 --dry-run 查看计划；确认后加 --yes 重跑。`,
    EXIT.CONFIRM,
    { requires: "--yes" },
    "只读命令不需要确认；写操作与付费调用需要 --yes。",
  );

let activeCommand = "ai-ops";

function redact(text) {
  return String(text ?? "")
    .replace(/cathe_[A-Za-z0-9_-]{8,}/g, "cathe_<redacted>")
    .replace(/\b[0-9a-fA-F]{32,}\b/g, "<redacted-hex>")
    .replace(/(Bearer\s+)[^\s"']+/gi, "$1<redacted>")
    .replace(/((?:sid|token|password|passwd|secret|api[_-]?key)\s*[=:]\s*)[^\s&"']+/gi, "$1<redacted>");
}

function redactDeep(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item);
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* argv                                                                */
/* ------------------------------------------------------------------ */

const BOOLEAN_FLAGS = new Set(["help", "version", "yes", "dry-run", "full", "online"]);
const SHORT_FLAGS = new Map([
  ["-h", "help"],
  ["-V", "version"],
  ["-y", "yes"],
]);

function parseArgv(argv) {
  const flags = new Map();
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      let name;
      let value;
      const eq = arg.indexOf("=");
      if (eq === -1) {
        name = arg.slice(2);
      } else {
        name = arg.slice(2, eq);
        value = arg.slice(eq + 1);
      }
      if (!/^[a-z][a-z0-9-]*$/.test(name)) throw usageError(`无法识别的选项: ${arg}`);
      if (BOOLEAN_FLAGS.has(name)) {
        if (value !== undefined) throw usageError(`选项 --${name} 不接受值`);
        flags.set(name, true);
      } else {
        if (value === undefined) {
          if (i + 1 >= argv.length) throw usageError(`选项 --${name} 缺少值`);
          value = argv[++i];
        }
        flags.set(name, value);
      }
      continue;
    }
    if (SHORT_FLAGS.has(arg)) {
      flags.set(SHORT_FLAGS.get(arg), true);
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) throw usageError(`无法识别的选项: ${arg}`);
    positionals.push(arg);
  }
  return { flags, positionals };
}

function flagString(flags, name) {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function hasFlag(flags, name) {
  return flags.get(name) === true;
}

function assertOnlyFlags(flags, allowed, command) {
  const allowedSet = new Set(["repo", ...allowed]);
  for (const key of flags.keys()) {
    if (!allowedSet.has(key)) {
      throw usageError(`${command}: 不支持选项 --${key}`, `可用选项: ${[...allowedSet].map((k) => `--${k}`).join(" ")}`);
    }
  }
}

function assertNoRest(rest, command) {
  if (rest.length) throw usageError(`${command}: 不接受位置参数 "${rest.join(" ")}"`);
}

function intFlag(flags, name, fallback, min, max, command) {
  const raw = flagString(flags, name);
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw usageError(`${command}: --${name} 需要 ${min}–${max} 的整数，收到 "${raw}"`);
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw usageError(`${command}: --${name} 需要 ${min}–${max} 的整数，收到 "${raw}"`);
  }
  return value;
}

function choiceFlag(flags, name, choices, fallback, command) {
  const raw = flagString(flags, name);
  if (raw === undefined) return fallback;
  if (!choices.includes(raw)) throw usageError(`${command}: --${name} 只能是 ${choices.join(" / ")}，收到 "${raw}"`);
  return raw;
}

function pickSingleRef(rest, flags, command, label = "文章 slug") {
  const positional = rest.join(" ").trim();
  const fromFlag = (flagString(flags, "slug") ?? "").trim();
  if (positional && fromFlag) throw usageError(`${command}: ${label}只能给一种（位置参数或 --slug）`);
  const ref = positional || fromFlag;
  if (!ref) throw usageError(`${command}: 缺少${label}`, `例: pnpm ai ${command.replace(/\./g, " ")} <slug>`);
  return ref;
}

/* ------------------------------------------------------------------ */
/* output                                                              */
/* ------------------------------------------------------------------ */

function emitSuccess(result) {
  const payload = {
    ok: true,
    command: result.command,
    risk: result.risk,
    dryRun: result.dryRun === true,
    data: result.data,
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function emitError(error) {
  const isCli = error instanceof CliError;
  const payload = {
    ok: false,
    command: activeCommand,
    error: {
      code: isCli ? error.code : "INTERNAL_ERROR",
      message: redact(isCli ? error.message : String(error?.message ?? error)),
    },
  };
  if (isCli && error.details !== undefined) payload.error.details = redactDeep(error.details);
  if (isCli && error.hint) payload.error.hint = redact(error.hint);
  if (process.env.AI_OPS_DEBUG === "1" && error?.stack) payload.error.stack = redact(error.stack);
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = isCli ? error.exitCode : EXIT.ERROR;
}

/* ------------------------------------------------------------------ */
/* shared helpers                                                      */
/* ------------------------------------------------------------------ */

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readTextArg(filePath) {
  if (filePath === "-") return await readStdinText();
  const abs = path.resolve(process.cwd(), filePath);
  try {
    return await fs.promises.readFile(abs, "utf8");
  } catch {
    throw new CliError("FILE_NOT_FOUND", `读不到文件: ${filePath}`, EXIT.USAGE);
  }
}

function normalizeBody(text, { allowEmpty = false } = {}) {
  const body = String(text ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!allowEmpty && !body) throw new CliError("EMPTY_BODY", "正文不能为空", EXIT.USAGE);
  if (body.length > MAX_BODY_CHARS) throw new CliError("BODY_TOO_LARGE", `正文超过 ${MAX_BODY_CHARS} 字符上限`, EXIT.USAGE);
  return body;
}

function normalizeBase(raw) {
  const text = String(raw ?? "").trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new CliError("INVALID_BASE", `API 基址不是合法 URL: ${redact(text)}`, EXIT.USAGE);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError("INVALID_BASE", "API 基址必须是 http(s) URL", EXIT.USAGE);
  }
  if (url.username || url.password) {
    throw new CliError("INVALID_BASE", "API 基址不能包含用户名或密码，请使用环境变量提供凭据", EXIT.USAGE);
  }
  if (url.search || url.hash) throw new CliError("INVALID_BASE", "API 基址不能带查询串或片段", EXIT.USAGE);
  return { url: `${url.origin}${url.pathname}`.replace(/\/+$/, ""), origin: url.origin };
}

function resolveBase(env, explicit, envName, fallback) {
  return normalizeBase(explicit ?? env[envName] ?? fallback);
}

function readSecret(env, name, fileVar) {
  const direct = String(env[name] ?? "").trim();
  if (direct) return { value: direct, source: name };
  const filePath = String(env[fileVar] ?? "").trim();
  if (filePath) {
    try {
      const text = fs.readFileSync(path.resolve(process.cwd(), filePath), "utf8").trim();
      if (text) return { value: text, source: fileVar };
    } catch {
      throw new CliError(
        "AUTH_MISSING",
        `无法读取环境变量 ${fileVar} 指向的凭据文件`,
        EXIT.AUTH,
        undefined,
        `检查 ${fileVar} 的路径与权限；不要把密钥写在命令行参数里。`,
      );
    }
  }
  throw new CliError(
    "AUTH_MISSING",
    `缺少 ${name} 凭据`,
    EXIT.AUTH,
    undefined,
    `请设置用户/进程环境变量 ${name}${fileVar ? `，或设置 ${fileVar} 指向密钥文件` : ""}；本 CLI 不接受命令行明文密钥。`,
  );
}

function secretStatus(env, name, fileVar) {
  if (String(env[name] ?? "").trim()) return { present: true, source: name };
  const filePath = String(env[fileVar] ?? "").trim();
  if (filePath) {
    let exists = false;
    try {
      exists = fs.statSync(path.resolve(process.cwd(), filePath)).isFile();
    } catch {
      exists = false;
    }
    if (exists) return { present: true, source: fileVar };
    return { present: false, source: "missing", note: `${fileVar} 指向的文件不存在` };
  }
  return { present: false, source: "missing" };
}

function windowsUserEnv(name) {
  if (process.platform !== "win32") return "";
  try {
    const output = execFileSync("reg.exe", ["query", "HKCU\\Environment", "/v", name], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const line = output.split(/\r?\n/).find((item) => item.trim().startsWith(name));
    if (!line) return "";
    const match = /^\s*\S+\s+REG_[A-Z_]+\s+([\s\S]*)$/.exec(line);
    return match ? match[1] : "";
  } catch {
    return "";
  }
}

/**
 * Process env first. On Windows, the DSH process may have started before the
 * user set a User-level variable, so fall back to a read-only HKCU\Environment
 * lookup for the known variable names. Values stay in memory and are never
 * printed. Tests / isolated runs can set AI_OPS_NO_USER_ENV=1 to disable this.
 */
function resolveEnv(env, group) {
  const out = { ...env };
  const fallbackNames = [];
  if (process.platform === "win32" && String(env.AI_OPS_NO_USER_ENV ?? "") !== "1") {
    for (const name of ENV_NAMES_BY_GROUP[group] ?? ["AI_OPS_REPO"]) {
      if (String(out[name] ?? "").trim()) continue;
      const value = windowsUserEnv(name);
      if (String(value ?? "").trim()) {
        out[name] = value;
        fallbackNames.push(name);
      }
    }
  }
  return { env: out, fallbackNames };
}

async function requestJson({ base, path: endpoint, method = "GET", query, body, token, authKind = "bearer", timeoutMs = 25000 }) {
  const url = new URL(base.url + endpoint);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
  }
  const headers = { accept: "application/json", "user-agent": `ai-ops/${VERSION}` };
  if (token) {
    if (authKind === "admin") headers["x-admin-token"] = token;
    else headers.authorization = `Bearer ${token}`;
  }
  let payload;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    headers.origin = base.origin;
    payload = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: payload,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = String(error?.name || "");
    if (name === "TimeoutError" || name === "AbortError") {
      throw new CliError("TIMEOUT", `请求超时（${timeoutMs}ms）: ${method} ${url.pathname}`, EXIT.ERROR);
    }
    throw new CliError("NETWORK_ERROR", `网络请求失败: ${method} ${url.origin}${url.pathname}: ${redact(error?.cause?.message || error?.message || error)}`, EXIT.ERROR);
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const serverMessage =
      data && typeof data === "object"
        ? typeof data.error === "string"
          ? data.error
          : typeof data.message === "string"
            ? data.message
            : ""
        : "";
    const message = redact(serverMessage || text.slice(0, 200) || response.statusText || "请求失败");
    if (response.status === 401 || response.status === 403) {
      throw new CliError(
        response.status === 401 ? "AUTH_FAILED" : "FORBIDDEN",
        `HTTP ${response.status}: ${message}`,
        EXIT.AUTH,
        { httpStatus: response.status },
      );
    }
    throw new CliError("HTTP_ERROR", `HTTP ${response.status}: ${message}`, EXIT.ERROR, { httpStatus: response.status });
  }
  if (data && typeof data === "object" && data.ok === false) {
    throw new CliError("UPSTREAM_ERROR", redact(String(data.error || data.message || "上游返回 ok:false")), EXIT.ERROR, { httpStatus: response.status });
  }
  if (data === null || typeof data !== "object") {
    const contentType = response.headers.get("content-type") || "unknown";
    throw new CliError(
      "UNEXPECTED_RESPONSE",
      `上游返回了非 JSON 响应（HTTP ${response.status}，content-type=${contentType}）`,
      EXIT.ERROR,
      { httpStatus: response.status },
      "检查 --base / 环境变量是否指向正确的 API 根地址。",
    );
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* blog: local Markdown posts                                          */
/* ------------------------------------------------------------------ */

function requirePostsDir(repo) {
  const dir = path.join(repo, POSTS_REL);
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    stat = null;
  }
  if (!stat?.isDirectory()) {
    throw new CliError(
      "REPO_NOT_FOUND",
      `找不到博客内容目录: ${dir}`,
      EXIT.USAGE,
      undefined,
      "在 my-website 仓库根目录运行，或用 --repo <my-website 根目录> / AI_OPS_REPO 指定。",
    );
  }
  return dir;
}

function listPostFiles(postsDir) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(md|mdx)$/i.test(entry.name)) files.push(full);
    }
  };
  walk(postsDir);
  return files;
}

function splitFrontmatter(raw) {
  const text = String(raw ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { ok: false, error: "缺少开头的 --- frontmatter", lines, end: -1, text, body: text, prefix: "" };
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) {
    return { ok: false, error: "frontmatter 缺少结尾的 ---", lines, end: -1, text, body: text, prefix: "" };
  }
  const prefix = lines.slice(0, end + 1).join("\n");
  const body = lines.slice(end + 1).join("\n").replace(/^\n+/, "");
  return { ok: true, lines, end, text, body, prefix };
}

function parseScalar(raw) {
  const value = String(raw ?? "").trim();
  if (value === "") return "";
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* fall through: tolerate a non-JSON quoted value */
    }
    return value.slice(1, -1);
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}

function parseInlineArray(raw) {
  const text = raw.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  const inner = text.slice(1, -1);
  if (!inner.trim()) return [];
  const items = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        current += inner[++i];
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      items.push(parseScalar(current));
      current = "";
    } else {
      current += ch;
    }
  }
  if (quote) throw new Error("数组引号未闭合");
  items.push(parseScalar(current));
  if (items.some((item) => item === "")) throw new Error("数组含空元素");
  return items;
}

function isValidDateValue(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(text)) return false;
  return Number.isFinite(Date.parse(text.replace(" ", "T")));
}

function isValidDateOnly(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function shanghaiToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function parsePost(raw) {
  const split = splitFrontmatter(raw);
  const errors = [];
  const fields = new Map();
  const emptyMeta = { title: "", published: "", description: "", tags: [], category: "", draft: false };
  if (!split.ok) return { ok: false, errors: [split.error], meta: emptyMeta, body: split.body, prefix: split.prefix, bodyStart: split.end };

  let i = 1;
  while (i < split.end) {
    const line = split.lines[i];
    if (!line.trim() || line.trim().startsWith("#")) {
      i++;
      continue;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]*(.*))?$/.exec(line);
    if (!match) {
      errors.push(`第 ${i + 2} 行不是合法的 key: value`);
      i++;
      continue;
    }
    const key = match[1];
    const rawValue = (match[2] ?? "").trim();
    let kind = "scalar";
    let value;
    if (rawValue === "|" || rawValue === ">") {
      const block = [];
      let j = i + 1;
      while (j < split.end && (split.lines[j].trim() === "" || /^\s+/.test(split.lines[j]))) {
        block.push(split.lines[j]);
        j++;
      }
      while (block.length && block[block.length - 1].trim() === "") block.pop();
      const indents = block.filter((item) => item.trim()).map((item) => /^\s*/.exec(item)[0].length);
      const dedent = indents.length ? Math.min(...indents) : 0;
      const contentLines = block.map((item) => item.slice(dedent));
      value = rawValue === "|" ? contentLines.join("\n") : contentLines.join(" ").trim();
      i = j;
    } else if (rawValue === "") {
      const items = [];
      let j = i + 1;
      while (j < split.end && /^\s*-\s+/.test(split.lines[j])) {
        items.push(parseScalar(split.lines[j].replace(/^\s*-\s+/, "")));
        j++;
      }
      if (items.length) {
        kind = "array";
        value = items;
        i = j;
      } else {
        value = "";
        i++;
      }
    } else if (rawValue.startsWith("[")) {
      kind = "array";
      try {
        value = parseInlineArray(rawValue);
      } catch (error) {
        errors.push(`第 ${i + 2} 行字段 ${key} 的数组无法解析: ${error.message}`);
        value = [];
      }
      i++;
    } else {
      value = parseScalar(rawValue);
      i++;
    }
    if (fields.has(key)) errors.push(`字段 ${key} 重复出现`);
    fields.set(key, { kind, value });
  }

  const scalarString = (key) => {
    const field = fields.get(key);
    if (!field) return "";
    if (field.kind !== "scalar" || typeof field.value !== "string") {
      errors.push(`字段 ${key} 应为字符串`);
      return "";
    }
    return field.value;
  };

  const title = scalarString("title");
  if (!title.trim()) errors.push("缺少 title（必填）");
  const published = scalarString("published");
  if (!published.trim()) errors.push("缺少 published（必填）");
  else if (!isValidDateValue(published)) errors.push(`published 不是合法日期: ${published}`);

  let draft = false;
  const draftField = fields.get("draft");
  if (draftField) {
    if (draftField.kind === "scalar" && typeof draftField.value === "boolean") draft = draftField.value;
    else if (draftField.kind === "scalar" && (draftField.value === "true" || draftField.value === "false")) draft = draftField.value === "true";
    else errors.push("draft 必须是 true 或 false");
  }

  let tags = [];
  const tagsField = fields.get("tags");
  if (tagsField) {
    if (tagsField.kind !== "array") errors.push("tags 应为数组，例如 [AI, 开发记录]");
    else tags = tagsField.value.map((item) => String(item)).filter((item) => item !== "");
  }

  const description = scalarString("description");
  const category = scalarString("category");

  return {
    ok: errors.length === 0,
    errors,
    meta: { title, published, description, tags, category, draft },
    body: split.body,
    prefix: split.prefix,
    bodyStart: split.end,
  };
}

function loadPostFile(repo, file) {
  const postsDir = path.join(repo, POSTS_REL);
  const raw = fs.readFileSync(file, "utf8");
  const parsed = parsePost(raw);
  const relative = path.relative(postsDir, file).split(path.sep).join("/");
  return {
    file,
    relative,
    rel: `${POSTS_REL}/${relative}`,
    slug: relative.replace(/\.(md|mdx)$/i, ""),
    raw,
    ...parsed,
  };
}

function postTime(post) {
  const time = Date.parse(String(post.meta.published ?? "").replace(" ", "T"));
  return Number.isFinite(time) ? time : 0;
}

function resolvePostPath(repo, ref) {
  const postsDir = requirePostsDir(repo);
  const files = listPostFiles(postsDir);
  const wantedRaw = String(ref ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^src\/content\/posts\//i, "")
    .replace(/^\.\//, "");
  const wantedSlug = wantedRaw.replace(/\.(md|mdx)$/i, "").toLowerCase();
  if (!wantedSlug) throw usageError("文章 slug 不能为空");
  const entries = files.map((file) => {
    const relative = path.relative(postsDir, file).split(path.sep).join("/");
    const slug = relative.replace(/\.(md|mdx)$/i, "");
    return { file, relative, slug, slugLower: slug.toLowerCase(), baseLower: path.basename(slug).toLowerCase() };
  });
  const exact = entries.filter((entry) => entry.slugLower === wantedSlug);
  if (exact.length === 1) return exact[0].file;
  if (exact.length > 1) throw new CliError("AMBIGUOUS_SLUG", `文章引用不唯一: ${ref}`, EXIT.USAGE, { matches: exact.map((e) => e.relative) });
  const wantedBase = wantedSlug.split("/").pop();
  const byBase = entries.filter((entry) => entry.baseLower === wantedBase);
  if (byBase.length === 1) return byBase[0].file;
  if (byBase.length > 1) throw new CliError("AMBIGUOUS_SLUG", `文章引用不唯一: ${ref}`, EXIT.USAGE, { matches: byBase.map((e) => e.relative) });
  throw new CliError("POST_NOT_FOUND", `找不到文章: ${ref}`, EXIT.ERROR, undefined, "用 `pnpm ai blog list` 查看可用 slug。");
}

function postSummary(post) {
  const summary = {
    slug: post.slug,
    file: post.rel,
    title: post.meta.title,
    published: post.meta.published,
    draft: post.meta.draft,
    tags: post.meta.tags,
    category: post.meta.category,
    description: post.meta.description,
    bodyChars: post.body.length,
  };
  if (post.errors.length) summary.errors = post.errors;
  return summary;
}

function snippetAround(text, needle, radius = 60) {
  const lower = text.toLowerCase();
  const index = lower.indexOf(needle.toLowerCase());
  if (index < 0) return "";
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + needle.length + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

function blogList(ctx, rest) {
  const { flags, repo } = ctx;
  assertOnlyFlags(flags, ["status", "tag", "limit"], "blog list");
  assertNoRest(rest, "blog list");
  const status = choiceFlag(flags, "status", ["all", "draft", "published"], "all", "blog list");
  const limit = intFlag(flags, "limit", 50, 1, 500, "blog list");
  const tag = flagString(flags, "tag");
  const postsDir = requirePostsDir(repo);
  let posts = listPostFiles(postsDir).map((file) => loadPostFile(repo, file));
  if (status !== "all") posts = posts.filter((post) => post.meta.draft === (status === "draft"));
  if (tag !== undefined) {
    const wanted = tag.trim().toLowerCase();
    if (!wanted) throw usageError("blog list: --tag 不能为空");
    posts = posts.filter((post) => post.meta.tags.some((item) => item.toLowerCase() === wanted));
  }
  posts.sort((a, b) => postTime(b) - postTime(a) || a.slug.localeCompare(b.slug));
  const total = posts.length;
  const page = posts.slice(0, limit).map(postSummary);
  return {
    command: "blog.list",
    risk: RISK.READ,
    data: { total, count: page.length, truncated: total > page.length, status, tag: tag ?? null, posts: page },
  };
}

function blogSearch(ctx, rest) {
  const { flags, repo } = ctx;
  assertOnlyFlags(flags, ["query", "status", "limit"], "blog search");
  const positional = rest.join(" ").trim();
  const fromFlag = (flagString(flags, "query") ?? "").trim();
  if (positional && fromFlag) throw usageError("blog search: 关键词只能给一种（位置参数或 --query）");
  const query = positional || fromFlag;
  if (!query) throw usageError("blog search: 缺少搜索关键词", '例: pnpm ai blog search "租赁"');
  if (query.length > 200) throw usageError("blog search: 关键词过长（上限 200 字符）");
  const status = choiceFlag(flags, "status", ["all", "draft", "published"], "all", "blog search");
  const limit = intFlag(flags, "limit", 10, 1, 100, "blog search");
  const postsDir = requirePostsDir(repo);
  let posts = listPostFiles(postsDir).map((file) => loadPostFile(repo, file));
  if (status !== "all") posts = posts.filter((post) => post.meta.draft === (status === "draft"));
  const needle = query.toLowerCase();
  const matches = [];
  for (const post of posts) {
    const haystacks = {
      title: post.meta.title,
      tags: post.meta.tags.join(" "),
      description: post.meta.description,
      slug: post.slug,
      body: post.body,
    };
    let score = 0;
    let firstField = "";
    for (const [field, text] of Object.entries(haystacks)) {
      if (!text.toLowerCase().includes(needle)) continue;
      firstField ||= field;
      if (field === "title") score += 20;
      else if (field === "tags") score += 12;
      else if (field === "description") score += 8;
      else if (field === "slug") score += 5;
      else score += 1 + Math.min(5, text.toLowerCase().split(needle).length - 1);
    }
    if (!score) continue;
    const snippet = snippetAround(post.body, query) || snippetAround(post.meta.description, query) || snippetAround(post.meta.title, query) || "";
    matches.push({ ...postSummary(post), score, firstField, snippet });
  }
  matches.sort((a, b) => b.score - a.score || postTime(b) - postTime(a) || a.slug.localeCompare(b.slug));
  const page = matches.slice(0, limit);
  return {
    command: "blog.search",
    risk: RISK.READ,
    data: { query, total: matches.length, count: page.length, truncated: matches.length > page.length, matches: page },
  };
}

function blogRead(ctx, rest) {
  const { flags, repo } = ctx;
  assertOnlyFlags(flags, ["slug"], "blog read");
  const ref = pickSingleRef(rest, flags, "blog read");
  const file = resolvePostPath(repo, ref);
  const post = loadPostFile(repo, file);
  return {
    command: "blog.read",
    risk: RISK.READ,
    data: {
      slug: post.slug,
      file: post.rel,
      path: post.file,
      meta: post.meta,
      errors: post.errors,
      content: post.body,
      bytes: Buffer.byteLength(post.raw, "utf8"),
    },
  };
}

function blogValidate(ctx, rest) {
  const { flags, repo } = ctx;
  assertOnlyFlags(flags, [], "blog validate");
  assertNoRest(rest, "blog validate");
  const postsDir = requirePostsDir(repo);
  const posts = listPostFiles(postsDir).map((file) => loadPostFile(repo, file));
  const errors = posts
    .filter((post) => post.errors.length)
    .map((post) => ({ file: post.rel, slug: post.slug, errors: post.errors }));
  if (errors.length) {
    throw new CliError("VALIDATION_FAILED", `发现 ${errors.length} 篇文章的 frontmatter 有问题（共检查 ${posts.length} 篇）`, EXIT.ERROR, {
      checked: posts.length,
      invalid: errors.length,
      errors,
    });
  }
  return {
    command: "blog.validate",
    risk: RISK.READ,
    data: { valid: true, checked: posts.length, drafts: posts.filter((post) => post.meta.draft).length },
  };
}

async function blogNew(ctx, rest) {
  const { flags, repo } = ctx;
  assertOnlyFlags(flags, ["title", "slug", "description", "tags", "category", "date", "body-file", "yes", "dry-run"], "blog new");
  assertNoRest(rest, "blog new");
  const dryRun = hasFlag(flags, "dry-run");
  const yes = hasFlag(flags, "yes");
  const postsDir = requirePostsDir(repo);

  const title = (flagString(flags, "title") ?? "").trim();
  if (!title) throw usageError("blog new: 缺少 --title", '例: pnpm ai blog new --title "标题" --slug my-draft --body-file draft.md --yes');
  if (title.length > 200) throw usageError("blog new: --title 过长（上限 200 字符）");
  if (/[\r\n\t]/.test(title)) throw usageError("blog new: --title 不能包含换行或制表符");

  const slug = (flagString(flags, "slug") ?? "").trim();
  if (!slug) throw usageError("blog new: 缺少 --slug", "slug 只用小写字母、数字和单个连字符，例如 my-new-draft");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) {
    throw usageError("blog new: --slug 只能用 1–80 位小写字母/数字/单个连字符（如 my-new-draft）");
  }

  const description = flagString(flags, "description") ?? "";
  const category = flagString(flags, "category") ?? "";
  if (/[\r\n]/.test(description)) throw usageError("blog new: --description 不能包含换行");
  if (description.length > 500) throw usageError("blog new: --description 过长（上限 500 字符）");
  if (/[\r\n]/.test(category)) throw usageError("blog new: --category 不能包含换行");
  if (category.length > 40) throw usageError("blog new: --category 过长（上限 40 字符）");

  const date = (flagString(flags, "date") ?? shanghaiToday()).trim();
  if (!isValidDateOnly(date)) throw usageError("blog new: --date 需要合法的 YYYY-MM-DD 日期（默认按 Asia/Shanghai 的今天）");

  const rawTags = flagString(flags, "tags");
  const tags = rawTags
    ? [...new Set(rawTags.split(/[,，]/).map((item) => item.trim()).filter(Boolean))]
    : [];
  if (tags.length > 12) throw usageError("blog new: 标签最多 12 个");
  for (const tag of tags) {
    if (tag.length > 30 || /[\r\n\t]/.test(tag)) throw usageError(`blog new: 标签不合法（每个 1–30 字符、不能换行）: ${JSON.stringify(tag)}`);
  }

  const bodyFile = flagString(flags, "body-file");
  const body = bodyFile === undefined ? "" : normalizeBody(await readTextArg(bodyFile), { allowEmpty: true });

  const target = path.join(postsDir, `${slug}.md`);
  const alternative = path.join(postsDir, `${slug}.mdx`);
  const existing = [target, alternative].find((candidate) => fs.existsSync(candidate));
  if (existing) {
    throw new CliError("ALREADY_EXISTS", `文章已存在: ${path.relative(repo, existing).split(path.sep).join("/")}`, EXIT.USAGE, undefined, "换一个 --slug；已有文章请直接编辑或用 blog save（只改正文），CLI 不会覆盖已有文件。");
  }

  const frontmatter = [
    "---",
    `title: ${JSON.stringify(title)}`,
    `published: ${date}`,
    `description: ${JSON.stringify(description)}`,
    `tags: [${tags.map((tag) => JSON.stringify(tag)).join(", ")}]`,
    `category: ${JSON.stringify(category)}`,
    "draft: true",
    "---",
  ].join("\n");
  const content = `${frontmatter}\n\n${body ? `${body}\n` : ""}`;
  const rel = `${POSTS_REL}/${slug}.md`;
  const data = {
    slug,
    file: rel,
    path: target,
    title,
    published: date,
    draft: true,
    tags,
    category,
    description,
    bodyChars: body.length,
    bytes: Buffer.byteLength(content, "utf8"),
  };
  if (dryRun) {
    return { command: "blog.new", risk: RISK.WRITE_DRAFT, dryRun: true, data: { ...data, created: false, wouldCreate: true } };
  }
  if (!yes) throw confirmError("blog new", "会在本地新建一篇草稿（不提交、不推送、不部署）");
  try {
    fs.writeFileSync(target, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (error?.code === "EEXIST") throw new CliError("ALREADY_EXISTS", `文章已存在: ${rel}`, EXIT.USAGE);
    throw new CliError("WRITE_FAILED", `写入失败: ${redact(error?.message || error)}`, EXIT.ERROR);
  }
  return { command: "blog.new", risk: RISK.WRITE_DRAFT, data: { ...data, created: true } };
}

async function blogSave(ctx, rest) {
  const { flags, repo } = ctx;
  assertOnlyFlags(flags, ["slug", "body-file", "yes", "dry-run"], "blog save");
  const dryRun = hasFlag(flags, "dry-run");
  const yes = hasFlag(flags, "yes");
  const ref = pickSingleRef(rest, flags, "blog save");
  const bodyFile = flagString(flags, "body-file");
  if (bodyFile === undefined) throw usageError("blog save: 需要 --body-file <path|->（新正文；frontmatter 不会被修改）", "例: pnpm ai blog save my-draft --body-file new-body.md --yes");
  const body = normalizeBody(await readTextArg(bodyFile));
  const file = resolvePostPath(repo, ref);
  const post = loadPostFile(repo, file);
  if (!post.ok) {
    throw new CliError("POST_INVALID", `文章 frontmatter 无效，先修复再保存: ${post.errors.join("; ")}`, EXIT.USAGE, {
      file: post.rel,
      errors: post.errors,
    });
  }
  const before = post.body.trim();
  const changed = before !== body;
  const rel = post.rel;
  const data = {
    slug: post.slug,
    file: rel,
    path: post.file,
    changed,
    beforeChars: before.length,
    afterChars: body.length,
    bytes: Buffer.byteLength(`${post.prefix}\n\n${body}\n`, "utf8"),
  };
  if (dryRun) return { command: "blog.save", risk: RISK.WRITE_DRAFT, dryRun: true, data: { ...data, written: false, wouldWrite: changed } };
  if (!yes) throw confirmError("blog save", "会覆盖这篇本地文章的正文（frontmatter 保持不变；不提交、不推送、不部署）");
  if (changed) {
    try {
      fs.writeFileSync(post.file, `${post.prefix}\n\n${body}\n`, "utf8");
    } catch (error) {
      throw new CliError("WRITE_FAILED", `写入失败: ${redact(error?.message || error)}`, EXIT.ERROR);
    }
  }
  return { command: "blog.save", risk: RISK.WRITE_DRAFT, data: { ...data, written: changed } };
}

async function runBlog(ctx) {
  const sub = ctx.positionals[1];
  const rest = ctx.positionals.slice(2);
  switch (sub) {
    case "list":
      return blogList(ctx, rest);
    case "search":
      return blogSearch(ctx, rest);
    case "read":
      return blogRead(ctx, rest);
    case "validate":
      return blogValidate(ctx, rest);
    case "new":
      return await blogNew(ctx, rest);
    case "save":
      return await blogSave(ctx, rest);
    default:
      throw usageError(sub ? `未知 blog 子命令 "${sub}"` : "缺少 blog 子命令", BLOG_HINT);
  }
}

/* ------------------------------------------------------------------ */
/* rent: read-only rental admin API                                    */
/* ------------------------------------------------------------------ */

function rentBase(ctx) {
  return resolveBase(ctx.env, flagString(ctx.flags, "base"), "RENT_API_BASE", RENT_BASE_DEFAULT);
}

async function rentAuth(ctx, base) {
  const env = ctx.env;
  const session = String(env.RENT_ADMIN_SESSION ?? "").trim();
  if (session) return { token: session, mode: "session" };
  const account = String(env.RENT_ADMIN_ACCOUNT ?? "").trim();
  const password = String(env.RENT_ADMIN_PASSWORD ?? "");
  if (account && password) {
    const data = await requestJson({
      base,
      path: "/api/auth/login",
      method: "POST",
      body: { name: account, password },
      timeoutMs: 20000,
    });
    if (typeof data.token !== "string" || !data.token) {
      throw new CliError("AUTH_FAILED", "登录响应里没有 token", EXIT.AUTH);
    }
    return { token: data.token, mode: "password" };
  }
  throw new CliError(
    "AUTH_MISSING",
    "缺少租赁后台凭据：请设置用户/进程环境变量 RENT_ADMIN_SESSION（推荐），或同时设置 RENT_ADMIN_ACCOUNT 与 RENT_ADMIN_PASSWORD",
    EXIT.AUTH,
    { checked: ["RENT_ADMIN_SESSION", "RENT_ADMIN_ACCOUNT", "RENT_ADMIN_PASSWORD"] },
    "凭据只从环境变量读取；本 CLI 不会把凭据写进 argv、文件或输出。",
  );
}

function pickDefined(source, fields) {
  const out = {};
  for (const field of fields) if (source[field] !== undefined) out[field] = source[field];
  return out;
}

const ORDER_SUMMARY_FIELDS = [
  "id",
  "status",
  "plan",
  "planName",
  "months",
  "amount",
  "createdAt",
  "paidAt",
  "deliveredAt",
  "expiresAt",
  "deviceId",
  "isTest",
  "depositConfirmed",
  "balanceDue",
  "updatedAt",
];
const DEVICE_SUMMARY_FIELDS = ["deviceId", "label", "model", "online", "lastSeenAt", "agentVersion", "deploymentStatus", "orderId", "risk"];

async function runRent(ctx) {
  const sub = ctx.positionals[1];
  const rest = ctx.positionals.slice(2);
  const flags = ctx.flags;
  const base = rentBase(ctx);
  if (sub === "whoami") {
    assertOnlyFlags(flags, ["base"], "rent whoami");
    assertNoRest(rest, "rent whoami");
    const auth = await rentAuth(ctx, base);
    const me = await requestJson({ base, path: "/api/auth/me", token: auth.token, timeoutMs: 20000 });
    const role = me.user?.role ?? null;
    return {
      command: "rent.whoami",
      risk: RISK.READ,
      data: { name: me.user?.name ?? null, role, canOperate: role === "admin" || role === "rent_admin", authMode: auth.mode, base: base.url },
    };
  }
  if (sub === "orders") {
    assertOnlyFlags(flags, ["base", "status", "order", "limit", "full"], "rent orders");
    assertNoRest(rest, "rent orders");
    const status = flagString(flags, "status");
    if (status !== undefined && !/^[A-Za-z0-9_-]{1,32}$/.test(status)) throw usageError("rent orders: --status 格式不合法");
    const orderId = flagString(flags, "order");
    if (orderId !== undefined && !/^[a-f0-9]{16}$/.test(orderId)) throw usageError("rent orders: --order 需要 16 位小写十六进制订单号");
    const limit = intFlag(flags, "limit", 20, 1, 200, "rent orders");
    const full = hasFlag(flags, "full");
    const auth = await rentAuth(ctx, base);
    const data = await requestJson({ base, path: "/api/admin/rent/orders", token: auth.token, timeoutMs: 30000 });
    const all = Array.isArray(data.orders) ? data.orders : [];
    let orders = all;
    if (status !== undefined) orders = orders.filter((order) => order?.status === status);
    if (orderId !== undefined) {
      orders = orders.filter((order) => order?.id === orderId);
      if (!orders.length) throw new CliError("ORDER_NOT_FOUND", `没有找到订单 ${orderId}`, EXIT.ERROR);
    }
    const matched = orders.length;
    const page = orders.slice(0, limit);
    const projected = full ? page : page.map((order) => pickDefined(order, ORDER_SUMMARY_FIELDS));
    return {
      command: "rent.orders",
      risk: RISK.READ,
      data: {
        total: all.length,
        matched,
        count: projected.length,
        truncated: matched > projected.length,
        full,
        ...(full ? { pii: true, piiWarning: "--full 含客户联系信息，请勿写入日志/公开回复。" } : {}),
        orders: projected,
        notice: data.notice ?? null,
      },
    };
  }
  if (sub === "devices") {
    assertOnlyFlags(flags, ["base", "full"], "rent devices");
    assertNoRest(rest, "rent devices");
    const full = hasFlag(flags, "full");
    const auth = await rentAuth(ctx, base);
    const data = await requestJson({ base, path: "/api/admin/rent/devices", token: auth.token, timeoutMs: 30000 });
    const devices = Array.isArray(data.devices) ? data.devices : [];
    const projected = full ? devices : devices.map((device) => pickDefined(device, DEVICE_SUMMARY_FIELDS));
    return { command: "rent.devices", risk: RISK.READ, data: { total: devices.length, count: projected.length, full, devices: projected, notice: data.notice ?? null } };
  }
  if (sub === "queue") {
    assertOnlyFlags(flags, ["base"], "rent queue");
    assertNoRest(rest, "rent queue");
    const auth = await rentAuth(ctx, base);
    const data = await requestJson({ base, path: "/api/admin/rent/queue", token: auth.token, timeoutMs: 25000 });
    const queue = Array.isArray(data.queue) ? data.queue : [];
    return { command: "rent.queue", risk: RISK.READ, data: { count: queue.length, queue, notice: data.notice ?? null } };
  }
  if (sub === "alerts") {
    assertOnlyFlags(flags, ["base", "limit"], "rent alerts");
    assertNoRest(rest, "rent alerts");
    const limit = intFlag(flags, "limit", 20, 1, 100, "rent alerts");
    const auth = await rentAuth(ctx, base);
    const data = await requestJson({ base, path: "/api/admin/rent/alerts", token: auth.token, timeoutMs: 25000 });
    const alerts = Array.isArray(data.alerts) ? data.alerts : [];
    return {
      command: "rent.alerts",
      risk: RISK.READ,
      data: { total: alerts.length, count: Math.min(limit, alerts.length), truncated: alerts.length > limit, alerts: alerts.slice(0, limit), notice: data.notice ?? null },
    };
  }
  if (sub === "preflight" || sub === "drift") {
    const command = `rent ${sub}`;
    assertOnlyFlags(flags, ["base"], command);
    assertNoRest(rest, command);
    const auth = await rentAuth(ctx, base);
    const data = await requestJson({
      base,
      path: `/api/admin/rent/${sub}`,
      method: "POST",
      body: {},
      token: auth.token,
      timeoutMs: sub === "drift" ? 60000 : 35000,
    });
    const { ok: _ok, ...payload } = data;
    return { command: `rent.${sub}`, risk: RISK.READ, data: { ...payload, readOnly: true } };
  }
  throw usageError(sub ? `未知 rent 子命令 "${sub}"` : "缺少 rent 子命令", RENT_HINT);
}

/* ------------------------------------------------------------------ */
/* cathe: CatHe API                                                    */
/* ------------------------------------------------------------------ */

function catheBase(ctx) {
  return resolveBase(ctx.env, flagString(ctx.flags, "base"), "CATHE_API_BASE", CATHE_BASE_DEFAULT);
}

function catheKey(env) {
  return readSecret(env, "CATHE_API_KEY", "CATHE_API_KEY_FILE");
}

function extractChatText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }
  return "";
}

async function runCathe(ctx) {
  const sub = ctx.positionals[1];
  const rest = ctx.positionals.slice(2);
  const flags = ctx.flags;
  const base = catheBase(ctx);
  if (sub === "health") {
    assertOnlyFlags(flags, ["base"], "cathe health");
    assertNoRest(rest, "cathe health");
    const data = await requestJson({ base, path: "/health", timeoutMs: 20000 });
    return { command: "cathe.health", risk: RISK.READ, data: { ok: true, service: data.service ?? null, time: data.time ?? null, base: base.url } };
  }
  if (sub === "models") {
    assertOnlyFlags(flags, ["base"], "cathe models");
    assertNoRest(rest, "cathe models");
    const key = catheKey(ctx.env);
    const data = await requestJson({ base, path: "/v1/models", token: key.value, timeoutMs: 20000 });
    const models = Array.isArray(data.data) ? data.data : [];
    return {
      command: "cathe.models",
      risk: RISK.READ,
      data: { count: models.length, object: data.object ?? null, models, authSource: key.source, base: base.url },
    };
  }
  if (sub === "chat") {
    assertOnlyFlags(flags, ["base", "prompt", "prompt-file", "system", "model", "reasoning", "max-tokens", "yes", "dry-run"], "cathe chat");
    const dryRun = hasFlag(flags, "dry-run");
    const yes = hasFlag(flags, "yes");
    const positionalPrompt = rest.join(" ").trim();
    const promptFlag = flagString(flags, "prompt");
    const promptFile = flagString(flags, "prompt-file");
    const sources = [positionalPrompt ? "位置参数" : "", promptFlag !== undefined ? "--prompt" : "", promptFile !== undefined ? "--prompt-file" : ""].filter(Boolean);
    if (!sources.length) throw usageError('cathe chat: 缺少提示词（位置参数 / --prompt / --prompt-file <path|-> 三选一）', '例: pnpm ai cathe chat --prompt "你好" --dry-run');
    if (sources.length > 1) throw usageError(`cathe chat: 提示词只能给一种来源（当前同时给了 ${sources.join("、")}）`);
    let prompt = promptFile !== undefined ? await readTextArg(promptFile) : promptFlag !== undefined ? promptFlag : positionalPrompt;
    prompt = String(prompt ?? "").replace(/\r\n/g, "\n").trim();
    if (!prompt) throw usageError("cathe chat: 提示词不能为空");
    if (prompt.length > MAX_PROMPT_CHARS) throw usageError(`cathe chat: 提示词过长（上限 ${MAX_PROMPT_CHARS} 字符）`);

    const systemRaw = flagString(flags, "system");
    const system = systemRaw === undefined ? "" : systemRaw.trim();
    if (system.length > 20000) throw usageError("cathe chat: --system 过长（上限 20000 字符）");
    const model = (flagString(flags, "model") ?? "cathe-7.2-flash").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(model)) throw usageError("cathe chat: --model 格式不合法");
    const reasoning = flagString(flags, "reasoning");
    if (reasoning !== undefined && !["none", "low", "high", "max"].includes(reasoning)) {
      throw usageError("cathe chat: --reasoning 只能是 none / low / high / max");
    }
    const maxTokens = intFlag(flags, "max-tokens", 256, 1, 8192, "cathe chat");
    const authConfigured = Boolean(String(ctx.env.CATHE_API_KEY ?? "").trim() || String(ctx.env.CATHE_API_KEY_FILE ?? "").trim());
    const plan = {
      base: base.url,
      model,
      maxTokens,
      reasoningEffort: reasoning ?? null,
      promptChars: prompt.length,
      systemChars: system.length,
      wouldSpend: true,
      authConfigured,
      messages: system ? ["system", "user"] : ["user"],
    };
    if (dryRun) return { command: "cathe.chat", risk: RISK.SPEND, dryRun: true, data: plan };
    if (!yes) throw confirmError("cathe chat", "会真实调用 CatHe API 并按 token 从对应 Key 的余额扣费");
    const key = catheKey(ctx.env);
    const messages = [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: prompt }];
    const body = { model, messages, max_tokens: maxTokens, stream: false };
    if (reasoning !== undefined) body.reasoning_effort = reasoning;
    const data = await requestJson({ base, path: "/chat/completions", method: "POST", body, token: key.value, timeoutMs: 120000 });
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    if (!choice) throw new CliError("UNEXPECTED_RESPONSE", "CatHe API 响应里没有 choices", EXIT.ERROR);
    return {
      command: "cathe.chat",
      risk: RISK.SPEND,
      data: {
        model: data.model ?? model,
        text: extractChatText(choice.message),
        reasoning: typeof choice.message?.reasoning_content === "string" ? choice.message.reasoning_content : null,
        finishReason: choice.finish_reason ?? null,
        usage: data.usage ?? null,
        id: data.id ?? null,
        base: base.url,
      },
    };
  }
  if (sub === "admin") {
    const action = rest[0];
    const allowed = { summary: ["base"], keys: ["base"], usage: ["base", "key-id", "limit"], ledger: ["base", "key-id", "limit"] };
    if (!action || !Object.prototype.hasOwnProperty.call(allowed, action)) {
      throw usageError(`cathe admin: 未知或缺少子命令 "${action ?? ""}"`, "可用: cathe admin summary / keys / usage / ledger（只读）");
    }
    assertOnlyFlags(flags, allowed[action], `cathe admin ${action}`);
    if (rest.length > 1) throw usageError(`cathe admin ${action}: 不接受位置参数 "${rest.slice(1).join(" ")}"`);
    const keyId = flagString(flags, "key-id");
    if (keyId !== undefined && !/^[A-Za-z0-9_-]{1,80}$/.test(keyId)) throw usageError("cathe admin: --key-id 格式不合法");
    const limit = intFlag(flags, "limit", 50, 1, 200, `cathe admin ${action}`);
    const admin = readSecret(ctx.env, "CATHE_ADMIN_TOKEN", "CATHE_ADMIN_TOKEN_FILE");
    const query = action === "usage" || action === "ledger" ? { keyId: keyId ?? undefined, limit: String(limit) } : undefined;
    const data = await requestJson({
      base,
      path: `/admin/${action}`,
      query,
      token: admin.value,
      authKind: "admin",
      timeoutMs: 25000,
    });
    if (action === "summary") {
      return {
        command: "cathe.admin.summary",
        risk: RISK.READ,
        data: {
          keys: data.keys ?? null,
          totalBalanceYuan: data.total_balance_yuan ?? null,
          usageRequests: data.usage_requests ?? null,
          usageCostYuan: data.usage_cost_yuan ?? null,
          base: base.url,
        },
      };
    }
    if (action === "keys") {
      const keys = Array.isArray(data.keys) ? data.keys : [];
      return { command: "cathe.admin.keys", risk: RISK.READ, data: { count: keys.length, keys, base: base.url } };
    }
    const rows = Array.isArray(data[action]) ? data[action] : [];
    return {
      command: `cathe.admin.${action}`,
      risk: RISK.READ,
      data: { count: rows.length, keyId: keyId ?? null, limit, [action]: rows, base: base.url },
    };
  }
  throw usageError(sub ? `未知 cathe 子命令 "${sub}"` : "缺少 cathe 子命令", CATHE_HINT);
}

/* ------------------------------------------------------------------ */
/* doctor                                                              */
/* ------------------------------------------------------------------ */

async function runDoctor(ctx) {
  const { flags, env, repo, positionals } = ctx;
  assertOnlyFlags(flags, ["online"], "doctor");
  if (positionals.length > 1) throw usageError("doctor 不接受位置参数");
  const postsDir = path.join(repo, POSTS_REL);
  let repoOk = false;
  let posts = 0;
  try {
    repoOk = fs.statSync(postsDir).isDirectory();
    if (repoOk) posts = listPostFiles(postsDir).length;
  } catch {
    repoOk = false;
  }
  const present = (name) => Boolean(String(env[name] ?? "").trim());
  const catheApiKey = secretStatus(env, "CATHE_API_KEY", "CATHE_API_KEY_FILE");
  const catheAdmin = secretStatus(env, "CATHE_ADMIN_TOKEN", "CATHE_ADMIN_TOKEN_FILE");
  const rentBaseInfo = normalizeBase(flagString(flags, "base") ?? env.RENT_API_BASE ?? RENT_BASE_DEFAULT);
  const catheBaseInfo = normalizeBase(env.CATHE_API_BASE ?? CATHE_BASE_DEFAULT);
  let rentMode = "none";
  if (present("RENT_ADMIN_SESSION")) rentMode = "session";
  else if (present("RENT_ADMIN_ACCOUNT") && present("RENT_ADMIN_PASSWORD")) rentMode = "password";
  const data = {
    version: VERSION,
    node: process.version,
    repoRoot: repo,
    postsDir,
    repoOk,
    posts,
    env: {
      RENT_ADMIN_SESSION: present("RENT_ADMIN_SESSION"),
      RENT_ADMIN_ACCOUNT: present("RENT_ADMIN_ACCOUNT"),
      RENT_ADMIN_PASSWORD: present("RENT_ADMIN_PASSWORD"),
      CATHE_API_KEY: present("CATHE_API_KEY"),
      CATHE_API_KEY_FILE: present("CATHE_API_KEY_FILE"),
      CATHE_ADMIN_TOKEN: present("CATHE_ADMIN_TOKEN"),
      CATHE_ADMIN_TOKEN_FILE: present("CATHE_ADMIN_TOKEN_FILE"),
    },
    auth: {
      rentMode,
      rentReady: rentMode !== "none",
      catheApiKey,
      catheAdmin,
    },
    envFallback: ctx.envFallback ?? [],
    bases: { rent: rentBaseInfo.url, cathe: catheBaseInfo.url },
    online: null,
  };
  if (hasFlag(flags, "online")) {
    const online = {};
    try {
      const auth = await rentAuth(ctx, rentBaseInfo);
      const me = await requestJson({ base: rentBaseInfo, path: "/api/auth/me", token: auth.token, timeoutMs: 15000 });
      online.rent = { ok: true, role: me.user?.role ?? null, authMode: auth.mode };
    } catch (error) {
      online.rent = { ok: false, code: error?.code ?? "ERROR", httpStatus: error?.details?.httpStatus, message: redact(error?.message ?? error) };
    }
    try {
      const health = await requestJson({ base: catheBaseInfo, path: "/health", timeoutMs: 15000 });
      online.cathe = { ok: true, service: health.service ?? null, time: health.time ?? null };
    } catch (error) {
      online.cathe = { ok: false, code: error?.code ?? "ERROR", httpStatus: error?.details?.httpStatus, message: redact(error?.message ?? error) };
    }
    data.online = online;
  }
  return { command: "doctor", risk: RISK.READ, data };
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

async function main(argv) {
  const { flags, positionals } = parseArgv(argv);
  if (hasFlag(flags, "version")) {
    process.stdout.write(`ai-ops ${VERSION}\n`);
    return;
  }
  if (hasFlag(flags, "help") || positionals.length === 0 || positionals[0] === "help") {
    process.stdout.write(HELP);
    return;
  }
  const group = positionals[0];
  const sub = positionals[1] ?? "";
  activeCommand = group === "doctor" ? "doctor" : `${group}${sub ? `.${sub}` : ""}`;
  const repoArg = flagString(flags, "repo");
  const { env, fallbackNames } = resolveEnv(process.env, group);
  const repo = path.resolve(process.cwd(), repoArg || env.AI_OPS_REPO || DEFAULT_REPO);
  const ctx = { positionals, flags, env, envFallback: fallbackNames, repo };
  let result;
  if (group === "doctor") result = await runDoctor(ctx);
  else if (group === "blog") result = await runBlog(ctx);
  else if (group === "rent") result = await runRent(ctx);
  else if (group === "cathe") result = await runCathe(ctx);
  else throw usageError(`未知命令组 "${group}"`, "可用: blog / rent / cathe / doctor；查看 --help");
  emitSuccess(result);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  emitError(error);
}
