/**
 * 租赁价目表 —— 前端页面和后端接口共用这一份，避免两边各算各的对不上。
 *
 * 价格 = 机器租金（按时长）+ 账号月费 × 月数，然后把尾数收到 99 / 59 / 29。
 * 1 个月和 1 年的若干档是对外公布过的固定价，锁在 OVERRIDE 里，不再随公式变化。
 *
 * 注意：Claude Pro 官网有年付折扣（$200/年），12 个月按 ¥1,320 计，不是 132×12。
 * 其余档位官网只卖月付，年费一律按 12 个月算。
 */

/** 只会出租的机器租金，按租期月数 */
export const MACHINE = { 1: 899, 3: 2599, 6: 5099, 12: 9699, 36: 27499 };

/** 可选平台与档位；platform=none 表示只租机器不要账号 */
export const PLATFORMS = [
	{ key: "none", name: "不需要代订阅", tiers: [{ key: "", name: "纯机器" }] },
	{
		key: "claude",
		name: "Claude",
		tiers: [
			{ key: "pro", name: "Pro", official: "$20/月" },
			{ key: "max", name: "Max", official: "$100/月" },
			{ key: "ultra", name: "Ultra", official: "$200/月" },
		],
	},
	{
		key: "codex",
		name: "Codex",
		tiers: [
			{ key: "go", name: "Go", official: "$8/月" },
			{ key: "plus", name: "Plus", official: "$20/月" },
			{ key: "pro100", name: "Pro 100", official: "$100/月" },
			{ key: "pro200", name: "Pro 200", official: "$200/月" },
			{ key: "pro500", name: "Pro 500", official: "$500/月" },
		],
	},
];

/** 可选租期 */
export const DURATIONS = [
	{ months: 1, name: "1 个月" },
	{ months: 3, name: "3 个月" },
	{ months: 6, name: "半年" },
	{ months: 12, name: "1 年" },
	{ months: 36, name: "3 年" },
];

/** 全部 45 个组合的最终售价（人民币元） */
const PRICES = {
	"none::1": 899,
	"none::3": 2599,
	"none::6": 5099,
	"none::12": 9699,
	"none::36": 27499,
	"claude:pro:1": 999,
	"claude:pro:3": 2959,
	"claude:pro:6": 5859,
	"claude:pro:12": 10999,
	"claude:pro:36": 31459,
	"claude:max:1": 1559,
	"claude:max:3": 4559,
	"claude:max:6": 9059,
	"claude:max:12": 17599,
	"claude:max:36": 51259,
	"claude:ultra:1": 2229,
	"claude:ultra:3": 6559,
	"claude:ultra:6": 12999,
	"claude:ultra:12": 25499,
	"claude:ultra:36": 74999,
	"codex:go:1": 959,
	"codex:go:3": 2729,
	"codex:go:6": 5399,
	"codex:go:12": 10329,
	"codex:go:36": 29399,
	"codex:plus:1": 999,
	"codex:plus:3": 2959,
	"codex:plus:6": 5859,
	"codex:plus:12": 11299,
	"codex:plus:36": 32229,
	"codex:pro100:1": 1559,
	"codex:pro100:3": 4559,
	"codex:pro100:6": 9059,
	"codex:pro100:12": 17599,
	"codex:pro100:36": 51259,
	"codex:pro200:1": 2229,
	"codex:pro200:3": 6559,
	"codex:pro200:6": 12999,
	"codex:pro200:12": 25499,
	"codex:pro200:36": 74999,
	"codex:pro500:1": 4199,
	"codex:pro500:3": 12499,
	"codex:pro500:6": 24899,
	"codex:pro500:12": 49299,
	"codex:pro500:36": 146299,
};

/** 取某平台某档位的名称，用于订单展示 */
export function tierName(platform, tier) {
	const p = PLATFORMS.find((x) => x.key === platform);
	if (!p) return "";
	const t = p.tiers.find((x) => x.key === tier);
	return t ? t.name : "";
}

/** 订单里显示的套餐名，例如「Claude Pro · 1 个月」「纯机器 · 半年」 */
export function planLabel(platform, tier, months) {
	const p = PLATFORMS.find((x) => x.key === platform);
	const d = DURATIONS.find((x) => x.months === months);
	const tn = tierName(platform, tier);
	if (!p || !d) return "";
	return platform === "none" ? `纯机器 · ${d.name}` : `${p.name} ${tn} · ${d.name}`;
}

/** 校验三元组是否合法 */
export function validCombo(platform, tier, months) {
	const p = PLATFORMS.find((x) => x.key === platform);
	if (!p) return false;
	if (!p.tiers.some((x) => x.key === tier)) return false;
	return DURATIONS.some((x) => x.months === months);
}

/** 取售价；非法组合返回 null */
export function priceFor(platform, tier, months) {
	if (!validCombo(platform, tier, months)) return null;
	return PRICES[`${platform}:${tier}:${months}`] ?? null;
}

/** 全部组合 [{ platform, tier, months, price }]，给页面渲染和自检用 */
export function allPrices() {
	const rows = [];
	for (const p of PLATFORMS) {
		for (const t of p.tiers) {
			for (const d of DURATIONS) {
				const price = PRICES[`${p.key}:${t.key}:${d.months}`];
				if (price === undefined) throw new Error("价目表缺项: " + `${p.key}:${t.key}:${d.months}`);
				rows.push({ platform: p.key, tier: t.key, months: d.months, price });
			}
		}
	}
	return rows;
}
