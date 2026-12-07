/**
 * 生成考核邀请码。
 *
 * 做两件事：
 *   1. 明文写到本机指定目录（给你自己看、发给考生）
 *   2. 只把 SHA-256 摘要写进 my-website/worker/exam/invites.js（进仓库，不可反推）
 *
 * 用法：
 *   node scripts/gen-invites.mjs            # 默认 15 个，写到 J:\考核邀请码\
 *   node scripts/gen-invites.mjs 20         # 生成 20 个
 *   node scripts/gen-invites.mjs 20 D:\x    # 指定明文输出目录
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = path.resolve(ROOT, "..", "my-website");
const INVITES_JS = path.join(SITE, "worker", "exam", "invites.js");

const count = Number(process.argv[2] || 15);
const outDir = process.argv[3] || "J:\\考核邀请码";

// 去掉容易看错的 0/O/1/I
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomChunk(n) {
	let s = "";
	for (let i = 0; i < n; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
	return s;
}

function makeCode() {
	return `EX-${randomChunk(4)}-${randomChunk(4)}`;
}

function sha256(text) {
	return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

const codes = [];
const seen = new Set();
while (codes.length < count) {
	const c = makeCode();
	if (seen.has(c)) continue;
	seen.add(c);
	codes.push(c);
}

// 1) 明文
fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().slice(0, 10);
const txtPath = path.join(outDir, `考核邀请码-${stamp}.txt`);
const csvPath = path.join(outDir, `考核邀请码-${stamp}.csv`);

const lines = [
	"# 工作室考核邀请码（一人一码，用掉即失效）",
	`# 生成时间: ${new Date().toLocaleString("zh-CN")}`,
	`# 数量: ${count}`,
	"",
];
codes.forEach((c, i) => lines.push(`${String(i + 1).padStart(2, "0")}.  ${c}`));
fs.writeFileSync(txtPath, lines.join("\r\n") + "\r\n", "utf8");

const csv = ["序号,邀请码,SHA256,状态"];
codes.forEach((c, i) => csv.push(`${i + 1},${c},${sha256(c)},unused`));
fs.writeFileSync(csvPath, "\ufeff" + csv.join("\r\n") + "\r\n", "utf8");

// 2) 只写哈希
const hashes = codes.map((c) => sha256(c));
const source = `/**
 * 考核邀请码（只存 SHA-256 摘要，明文不落仓库）
 *
 * 由 scripts/gen-invites.mjs 生成于 ${stamp}，共 ${hashes.length} 个。
 * 明文在生成目录里，不要提交。
 */

export const INVITE_HASHES = [
${hashes.map((h) => `\t"${h}",`).join("\n")}
];

/** 快速查表 */
export const INVITE_SET = new Set(INVITE_HASHES);
`;
fs.writeFileSync(INVITES_JS, source, "utf8");

console.log(`✅ 已生成 ${count} 个邀请码`);
console.log(`   明文：${txtPath}`);
console.log(`   清单：${csvPath}`);
console.log(`   哈希：${path.relative(SITE, INVITES_JS)}`);
console.log("");
codes.forEach((c, i) => console.log(`   ${String(i + 1).padStart(2, "0")}.  ${c}`));
