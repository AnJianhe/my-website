/**
 * 抽题与判分。
 *
 * 关键点：
 *   - 题库整体打进 Worker，不联网、不查表，抽题很快。
 *   - 发给考生的是「去掉答案」的题目，判分只在服务端做，答案永不出站。
 *   - 最后一道固定从 hard 池里抽。
 */

import { BANK } from "./bank.js";
import {
	ALL_DIRECTION,
	EXAM_MINUTES,
	GRACE_SECONDS,
	HARD_LAST,
	QUESTIONS_PER_EXAM,
	questionsForMinutes,
} from "./config.js";

/** 密码学随机整数 [0, max) */
function randInt(max) {
	if (max <= 0) return 0;
	const buf = new Uint32Array(1);
	crypto.getRandomValues(buf);
	return buf[0] % max;
}

/** Fisher–Yates 洗牌，返回新数组 */
function shuffle(list) {
	const arr = list.slice();
	for (let i = arr.length - 1; i > 0; i--) {
		const j = randInt(i + 1);
		[arr[i], arr[j]] = [arr[j], arr[i]];
	}
	return arr;
}

/** 从数组里不重复地抽 n 个 */
function pick(list, n) {
	if (n >= list.length) return shuffle(list);
	return shuffle(list).slice(0, n);
}

export function getPool(direction) {
	if (direction === ALL_DIRECTION) {
		const all = Object.values(BANK?.directions || {}).flat();
		return all.length ? all : null;
	}
	const pool = BANK?.directions?.[direction];
	return Array.isArray(pool) ? pool : null;
}

/** 全才模式：按方向轮转取题，保证每个方向都抽到 */
function drawMixed(count) {
	const lists = Object.entries(BANK?.directions || {}).filter(([, list]) => Array.isArray(list) && list.length);
	if (!lists.length) return null;

	const buckets = lists.map(([, list]) => shuffle(list));
	const picked = [];
	let round = 0;
	while (picked.length < count && round < 200) {
		let added = false;
		for (const b of buckets) {
			if (picked.length >= count) break;
			const q = b[round];
			if (q) {
				picked.push(q);
				added = true;
			}
		}
		if (!added) break;
		round++;
	}
	return picked.slice(0, count);
}

export function bankStats() {
	const out = {};
	for (const [key, list] of Object.entries(BANK?.directions || {})) {
		out[key] = {
			total: list.length,
			easy: list.filter((q) => q.difficulty === "easy").length,
			medium: list.filter((q) => q.difficulty === "medium").length,
			hard: list.filter((q) => q.difficulty === "hard").length,
		};
	}
	return { generatedAt: BANK?.generatedAt || null, directions: out };
}

/** 打乱一道题的选项，并把 answer 重映射到新位置（防止考生之间传「选 B」） */
function shuffleOptions(q) {
	const order = shuffle(q.options.map((_, i) => i));
	return {
		...q,
		options: order.map((i) => q.options[i]),
		answer: order.indexOf(q.answer),
	};
}

/**
 * 抽一套题。
 * 结构：count-1 道常规题（easy/medium 混合）+ 最后 1 道 hard。
 */
export function drawExam(direction, count = QUESTIONS_PER_EXAM) {
	if (direction === ALL_DIRECTION) {
		const mixed = drawMixed(count);
		if (!mixed || !mixed.length) return null;
		const hardPart = mixed.filter((q) => q.difficulty === "hard");
		const last = (hardPart.length ? pick(hardPart, 1)[0] : null) || mixed[mixed.length - 1];
		const body = mixed.filter((q) => q !== last).slice(0, Math.max(0, count - 1));
		return [...body.map(shuffleOptions), shuffleOptions(last)];
	}

	const pool = getPool(direction);
	if (!pool || pool.length === 0) return null;

	const total = Math.max(1, Math.min(count, pool.length));

	if (!HARD_LAST) return pick(pool, total);

	const hard = pool.filter((q) => q.difficulty === "hard");
	const easy = pool.filter((q) => q.difficulty === "easy");
	const medium = pool.filter((q) => q.difficulty === "medium");

	// 最后一道难题
	const lastPool = hard.length ? hard : pool;
	const last = pick(lastPool, 1)[0];

	// 剩下的按 4:6 从 easy/medium 里取
	const restCount = total - 1;
	const easyTake = Math.min(easy.length, Math.round(restCount * 0.4));
	const mediumTake = Math.min(medium.length, restCount - easyTake);
	const rest = [...pick(easy, easyTake), ...pick(medium, mediumTake)];

	// 题库不够时用剩下的补齐（排除已选中的最后一道）
	if (rest.length < restCount) {
		const chosen = new Set([last.id, ...rest.map((q) => q.id)]);
		const filler = pool.filter((q) => !chosen.has(q.id));
		rest.push(...pick(filler, restCount - rest.length));
	}

	return [...shuffle(rest).slice(0, restCount), last];
}

/** 去掉答案，只给客户端能看的部分（连题目 id 也不给，避免被拿去对题库） */
export function publicQuestions(questions) {
	return questions.map((q, index) => ({
		no: index + 1,
		q: q.q,
		options: q.options,
		difficulty: q.difficulty,
	}));
}

/** 服务端判分 */
export function grade(questions, answers) {
	let score = 0;
	const detail = questions.map((q, index) => {
		const raw = answers?.[index];
		const picked = raw === null || raw === undefined || raw === "" ? -1 : Number(raw);
		const valid = Number.isInteger(picked) && picked >= 0 && picked <= 3 ? picked : -1;
		const ok = valid === q.answer;
		if (ok) score++;
		return { id: q.id, picked: valid, answer: q.answer, ok, difficulty: q.difficulty };
	});
	return { score, total: questions.length, detail };
}

/** 生成一次考核会话 */
export function newSession({ name, phone, source, direction, count, minutes }) {
	const total = minutes ? questionsForMinutes(minutes) : count;
	const questions = drawExam(direction, total);
	if (!questions) return null;

	const now = Date.now();
	const mins = minutes || EXAM_MINUTES;
	const mixed = questions.map(shuffleOptions);
	return {
		id: randomId(),
		name,
		phone,
		source,
		direction,
		questions: mixed,
		minutes: mins,
		createdAt: now,
		expiresAt: now + mins * 60 * 1000 + GRACE_SECONDS * 1000,
	};
}

export function randomId(bytes = 16) {
	const b = new Uint8Array(bytes);
	crypto.getRandomValues(b);
	return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** 简单的输入校验，返回错误文案或 null */
export function validateApplicant({ name, phone, source }) {
	const n = String(name || "").trim();
	const p = String(phone || "").replace(/[\s-]/g, "");
	const s = String(source || "").trim();

	if (n.length < 2 || n.length > 20) return "姓名请填 2–20 个字";
	if (!/^[\u4e00-\u9fa5a-zA-Z·.\s]+$/.test(n)) return "姓名只能包含中文、字母";
	if (!/^\+?\d{6,20}$/.test(p)) return "请填写有效的联系电话";
	if (s.length < 2) return "请填写你是怎么得到这个工作室的";
	if (s.length > 300) return "这一栏太长了，请精简到 300 字以内";

	return null;
}

/** 按 id 找题（后台看答卷详情时用），懒建索引 */
let index = null;
export function findQuestion(id) {
	if (!index) {
		index = new Map();
		for (const list of Object.values(BANK?.directions || {})) {
			for (const q of list) index.set(q.id, q);
		}
	}
	return index.get(id) || null;
}