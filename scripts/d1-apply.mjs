// 把 worker/rent/schema.sql 应用到 D1（走 Cloudflare API，不需要 wrangler 登录态）
//
// 用法：
//   node scripts/d1-apply.mjs            # 建表（幂等）
//   node scripts/d1-apply.mjs --dry-run  # 只打印将执行的语句
//
// 需要环境变量：CLOUDFLARE_API_TOKEN（用户级环境变量里已有）
// 账号与库 ID 默认取本站配置，可用 CF_ACCOUNT_ID / CF_D1_DATABASE_ID 覆盖。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const ACCOUNT = process.env.CF_ACCOUNT_ID || "a7e778c2ea02322d7cfac31f0cb73b5f";
const DATABASE = process.env.CF_D1_DATABASE_ID || "45dc6bd3-ec23-4c58-bc5d-0d2370505d54";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || "";

const dryRun = process.argv.includes("--dry-run");
if (!TOKEN && !dryRun) {
	console.error("缺少 CLOUDFLARE_API_TOKEN");
	process.exit(1);
}

const sql = readFileSync(join(HERE, "..", "worker", "rent", "schema.sql"), "utf8");
// 按分号切语句，去掉注释行与空行；用来逐条执行并打印结果。
const statements = sql
	.split("\n")
	.filter((line) => !line.trim().startsWith("--"))
	.join("\n")
	.split(";")
	.map((s) => s.trim())
	.filter(Boolean);

if (dryRun) {
	for (const s of statements) console.log("---\n" + s + ";");
	console.log(`\n共 ${statements.length} 条语句（dry-run，未执行）`);
	process.exit(0);
}

async function runOne(statement) {
	const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DATABASE}/query`, {
		method: "POST",
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify({ sql: statement + ";" }),
	});
	const data = await res.json().catch(() => null);
	if (!data || data.success !== true) {
		const detail = data && data.errors ? data.errors.map((e) => `${e.code}:${e.message}`).join("; ") : `HTTP ${res.status}`;
		throw new Error(detail);
	}
	return data;
}

let done = 0;
for (const statement of statements) {
	try {
		await runOne(statement);
		done++;
		const head = statement.split("\n")[0].slice(0, 60);
		console.log(`ok  ${head}`);
	} catch (error) {
		console.error(`失败：${error.message}\n语句：${statement.slice(0, 200)}`);
		process.exit(1);
	}
}
console.log(`\n完成：${done}/${statements.length} 条语句已应用`);
