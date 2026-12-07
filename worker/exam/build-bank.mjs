/**
 * 校验 + 合并题库。
 *
 * 输入：data/<direction>/01.json ... 05.json（每个 100 题）
 * 输出：bank.json（Worker 直接 import）
 *
 * 用法：node scripts/build-bank.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const OUT = path.join(ROOT, "bank.json");

const DIRECTIONS = ["editing", "python", "cpp", "java", "directing", "filming", "audio", "cover", "growth"];
const DIFFICULTIES = new Set(["easy", "medium", "hard"]);

const problems = [];
const warnings = [];

/** 归一化题干，用于查重 */
function norm(text) {
	return String(text)
		.toLowerCase()
		.replace(/[\s，。、？?！!：:；;“”"'（）()【】\[\]]/g, "")
		.trim();
}

function checkQuestion(q, where) {
	if (!q || typeof q !== "object") {
		problems.push(`${where} 不是对象`);
		return false;
	}
	if (typeof q.q !== "string" || q.q.trim().length < 4) {
		problems.push(`${where} 题干过短或缺失`);
		return false;
	}
	if (!Array.isArray(q.options) || q.options.length !== 4) {
		problems.push(`${where} 选项不是 4 个`);
		return false;
	}
	if (q.options.some((o) => typeof o !== "string" || !o.trim())) {
		problems.push(`${where} 有空选项`);
		return false;
	}
	if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer > 3) {
		problems.push(`${where} answer 不是 0–3 的整数`);
		return false;
	}
	if (!DIFFICULTIES.has(q.difficulty)) {
		problems.push(`${where} difficulty 非法`);
		return false;
	}
	if (typeof q.explanation !== "string" || q.explanation.trim().length < 2) {
		problems.push(`${where} 缺少 explanation`);
		return false;
	}
	if (new Set(q.options.map((o) => o.trim())).size !== 4) {
		warnings.push(`${where} 选项有完全重复项`);
	}
	return true;
}

const bank = {};
const globalSeen = new Map();
const report = {};

for (const dir of DIRECTIONS) {
	const folder = path.join(DATA, dir);
	if (!fs.existsSync(folder)) {
		problems.push(`缺少目录 data/${dir}/`);
		continue;
	}

	const files = fs
		.readdirSync(folder)
		.filter((f) => f.endsWith(".json"))
		.sort();

	if (files.length === 0) {
		problems.push(`data/${dir}/ 里没有 json 文件`);
		continue;
	}

	const questions = [];
	const answerCount = [0, 0, 0, 0];
	const diffCount = { easy: 0, medium: 0, hard: 0 };

	for (const file of files) {
		const full = path.join(folder, file);
		let raw;
		try {
			raw = JSON.parse(fs.readFileSync(full, "utf8"));
		} catch (e) {
			problems.push(`${dir}/${file} 不是合法 JSON：${e.message}`);
			continue;
		}
		if (!Array.isArray(raw)) {
			problems.push(`${dir}/${file} 顶层不是数组`);
			continue;
		}
		if (raw.length !== 100) {
			warnings.push(`${dir}/${file} 有 ${raw.length} 题（期望 100）`);
		}

		raw.forEach((item, i) => {
			const where = `${dir}/${file}#${i + 1}`;
			if (!checkQuestion(item, where)) return;

			const key = norm(item.q);
			if (globalSeen.has(key)) {
				warnings.push(`${where} 与 ${globalSeen.get(key)} 题干重复，已跳过`);
				return;
			}
			globalSeen.set(key, where);

			answerCount[item.answer]++;
			diffCount[item.difficulty]++;
			questions.push({
				id: `${dir}-${String(questions.length + 1).padStart(4, "0")}`,
				direction: dir,
				difficulty: item.difficulty,
				q: item.q.trim(),
				options: item.options.map((o) => String(o).trim()),
				answer: item.answer,
				explanation: String(item.explanation).trim(),
			});
		});
	}

	bank[dir] = questions;
	report[dir] = { total: questions.length, ...diffCount, answerCount };
}

// ---- 分布体检 ----
for (const [dir, r] of Object.entries(report)) {
	const total = r.total;
	if (total === 0) continue;
	const share = r.answerCount.map((n) => n / total);
	const max = Math.max(...share);
	if (max > 0.4) warnings.push(`${dir} 正确答案偏向某一位置（最高 ${(max * 100).toFixed(0)}%），建议打散`);
	if (r.hard === 0) problems.push(`${dir} 没有 hard 题，最后一题会退化成普通题`);
	else if (r.hard < 20) warnings.push(`${dir} 只有 ${r.hard} 道 hard 题，压轴题重复率会偏高`);
}

if (problems.length) {
	console.error("❌ 校验失败：");
	for (const p of problems) console.error("   " + p);
	process.exit(1);
}

const payload = {
	generatedAt: new Date().toISOString().slice(0, 10),
	directions: bank,
	stats: Object.fromEntries(
		Object.entries(report).map(([k, v]) => [
			k,
			{
				total: v.total,
				easy: v.easy,
				medium: v.medium,
				hard: v.hard,
				answerDistribution: v.answerCount,
			},
		]),
	),
};

fs.writeFileSync(OUT, JSON.stringify(payload, null, 0), "utf8");

// Worker 直接 import 的 JS 模块（避免 JSON 导入在不同运行时行为不一致）
const SITE = path.resolve(ROOT, "..", "my-website");
const MODULE_OUT = path.join(SITE, "worker", "exam", "bank.js");
const jsonText = JSON.stringify(payload);
const moduleSource = `// 由 scripts/build-bank.mjs 自动生成，请勿手改。
export const BANK = JSON.parse(${JSON.stringify(jsonText)});
`;
fs.writeFileSync(MODULE_OUT, moduleSource, "utf8");

// ---- 报告 ----
const size = (fs.statSync(MODULE_OUT).size / 1024 / 1024).toFixed(2);
console.log(`✅ 已生成 my-website/worker/exam/bank.js（${size} MB）与 studio-exam/bank.json\n`);
console.log("方向        总题数  easy  medium  hard   答案分布");
for (const [dir, r] of Object.entries(report)) {
	const pad = (s, n) => String(s).padEnd(n);
	console.log(
		`${pad(dir, 10)} ${pad(r.total, 6)} ${pad(r.easy, 5)} ${pad(r.medium, 7)} ${pad(r.hard, 6)} ${r.answerCount.join("/")}`,
	);
}
const totalAll = Object.values(report).reduce((n, r) => n + r.total, 0);
console.log(`\n合计 ${totalAll} 题`);

if (warnings.length) {
	console.log(`\n⚠️  ${warnings.length} 条提醒：`);
	for (const w of warnings.slice(0, 40)) console.log("   " + w);
	if (warnings.length > 40) console.log(`   …还有 ${warnings.length - 40} 条`);
}
