// 客户页 /rent/ 的内联脚本卫生检查。
//
// 这个页面是 <script is:inline>，不经过构建转译，所以：
//   · 必须保持 ES5 语法（可选链 / ?? / 模板字面量在旧手机上会直接语法报错）
//   · 所有拼进 innerHTML 的动态值都必须过 escape()，不再默认「服务端不会返回可控字符串」
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const PAGE = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
const inline = PAGE.match(/<script is:inline>([\s\S]*?)<\/script>/);
assert.ok(inline, "rent.astro 里应该有 <script is:inline> 客户脚本");
const SCRIPT = inline[1];

test("内联脚本能通过语法解析（node --check 之外的兜底）", () => {
	assert.doesNotThrow(() => new Function(SCRIPT));
});

test("内联脚本保持 ES5：没有箭头函数、可选链、??、模板字面量、let/const", () => {
	// 注释里允许出现 `>` 之类的反引号说明，这里只检查真正的代码
	const CODE = SCRIPT.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
	assert.equal((CODE.match(/=>/g) || []).length, 0, "不能出现箭头函数");
	assert.equal((CODE.match(/`/g) || []).length, 0, "不能出现模板字面量");
	assert.equal((CODE.match(/\?\./g) || []).length, 0, "不能出现可选链");
	assert.equal((CODE.match(/\?\?/g) || []).length, 0, "不能出现空值合并");
	assert.equal((CODE.match(/\b(?:let|const)\s+[\w$]/g) || []).length, 0, "保持 var 的 ES5 风格");
});

test("escape() 能转义 HTML 特殊字符，数字/null 也不会炸", () => {
	const match = SCRIPT.match(/function escape\(value\) \{([\s\S]*?)\n {12}\}/);
	assert.ok(match, "boot() 顶部应该有 escape() 实现");
	const escapeFn = new Function("return function escape(value) {" + match[1] + "\n}")();
	assert.equal(escapeFn('<img src=x onerror="alert(1)">'), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
	assert.equal(escapeFn("a&b"), "a&amp;b");
	assert.equal(escapeFn("'"), "&#39;");
	assert.equal(escapeFn("</script>"), "&lt;/script&gt;");
	// 数字也要能包（任务要求统一包裹，成本可忽略）
	assert.equal(escapeFn(0), "0");
	assert.equal(escapeFn(2024), "2024");
	assert.equal(escapeFn(null), "");
	assert.equal(escapeFn(undefined), "");
});

test("所有含动态值的 innerHTML 拼接都经过 escape()", () => {
	const statements = [...SCRIPT.matchAll(/\.innerHTML\s*=\s*([\s\S]*?);/g)].map((m) => m[1]);
	const markers = ["fmtBeijing(", "d.", "expireText", "freeAt", "depositAmt", "fullAmt", "stages[", "compensationDays"];
	const dynamic = statements.filter((rhs) => rhs.trim() !== '""' && markers.some((m) => rhs.includes(m)));
	assert.ok(dynamic.length >= 2, "至少应扫描到备份密码和下单结果两处动态 innerHTML");
	for (const rhs of dynamic) {
		assert.match(rhs, /escape\(/, "innerHTML 动态拼接必须经过 escape()：" + rhs.slice(0, 60));
	}
});

test("renderProgress 拼进 innerHTML 的每个动态值都经过 escape()", () => {
	const start = SCRIPT.indexOf("function renderProgress");
	const end = SCRIPT.indexOf("function startRenew", start);
	assert.ok(start >= 0 && end > start);
	const progress = SCRIPT.slice(start, end);
	assert.match(progress, /escape\(fmtBeijing\(d\.expiresAt\)\)/);
	assert.match(progress, /escape\(days\)/);
	assert.match(progress, /escape\(stages\[i\]\)/);
	assert.match(progress, /escape\(Number\(d\.compensationDays\)\)/);
});

test("下单结果的 qrArea 内联 HTML 也包了 escape()", () => {
	const at = SCRIPT.indexOf("var whenText =");
	assert.ok(at >= 0, "找不到下单结果的提示拼接");
	const block = SCRIPT.slice(at, SCRIPT.indexOf("renderQrInto(reservedQr", at));
	assert.match(block, /escape\(freeAt\)/);
	assert.match(block, /escape\(depositAmt\)/);
	assert.match(block, /escape\(fullAmt\.toLocaleString\("zh-CN"\)\)/);
});

test("自助服务面板用 createElement/textContent 组装，不拼 innerHTML", () => {
	const start = SCRIPT.indexOf("function renderService");
	const end = SCRIPT.indexOf("function renderBackup", start);
	assert.ok(start >= 0 && end > start);
	const service = SCRIPT.slice(start, end);
	assert.doesNotMatch(service, /innerHTML/);
	assert.match(service, /document\.createElement\("textarea"\)/);
	assert.match(service, /msg\.textContent = d\.message \|\|/);
});
