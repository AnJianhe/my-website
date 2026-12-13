import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 仓库是公开的：这里守住「别把真实凭据提交进来」这条底线。
// 只扫源码/脚本文本，不扫 node_modules、构建产物、博客里的示例。
const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".astro", ".tmp", "pagefind", "coverage"]);
const SCAN_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".astro", ".svelte", ".json", ".jsonc", ".toml", ".yml", ".yaml", ".md", ".sh", ".txt", ".example"]);

// 这些是「像真凭据」的形状；命中就失败。占位符/示例值不匹配（长度或字符不够）。
const RULES = [
	// Cloudflare token 是 40 位 [A-Za-z0-9_-]；但 GitHub Actions 的 action 版本钉也是 40 位十六进制，
	// 所以要求「至少含一个非十六进制字符」且上下文里出现 token 字样，避免把 SHA 当成密钥。
	{ name: "Cloudflare API token", re: /(?<=token["'` :=]{1,8})[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])/i, mustMatch: /[g-zG-Z_-]/ },
	{ name: "GitHub token", re: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
	{ name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
	{ name: "OpenAI/Anthropic key", re: /\b(sk-[A-Za-z0-9]{32,}|sk-ant-[A-Za-z0-9-]{32,})\b/ },
	{ name: "Resend key", re: /\bre_[A-Za-z0-9]{20,}\b/ },
	{ name: "私钥", re: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
	{ name: "Bearer 后跟 64 位十六进制", re: /Bearer\s+[0-9a-f]{64}\b/i, allowIf: /(\$\{|\$[A-Z_]|test|example|TOKEN|placeholder|<)/i },
];

function* walk(dir) {
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		let info;
		try { info = statSync(full); } catch { continue; }
		if (info.isDirectory()) {
			if (SKIP_DIRS.has(entry)) continue;
			yield* walk(full);
			continue;
		}
		if (!SCAN_EXT.has(path.extname(entry).toLowerCase())) continue;
		if (info.size > 400_000) continue;
		yield full;
	}
}

test("仓库里没有提交真实凭据（仓库是公开的）", () => {
	const hits = [];
	for (const file of walk(ROOT)) {
		let text;
		try { text = readFileSync(file, "utf8"); } catch { continue; }
		if (text.includes("\u0000")) continue;
		for (const rule of RULES) {
			const match = text.match(rule.re);
			if (!match) continue;
			const line = text.slice(0, match.index).split("\n").length;
			const context = text.slice(Math.max(0, match.index - 60), match.index + match[0].length + 20);
			if (rule.allowIf && rule.allowIf.test(context)) continue;
			if (rule.mustMatch && !rule.mustMatch.test(match[0])) continue;
			hits.push(`${path.relative(ROOT, file)}:${line} 命中「${rule.name}」`);
		}
	}
	assert.deepEqual(hits, [], `发现疑似真实凭据，请立刻移除并轮换：\n${hits.join("\n")}`);
});
