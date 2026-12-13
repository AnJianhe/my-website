import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../src/pages/rent.astro", import.meta.url), "utf8");
const start = source.indexOf("            function fmtBeijing(ts) {");
const stop = source.indexOf("\n            loadStock();\n            startStockPolling();\n", start);
if (stop < 0) throw new Error("找不到轮询启动处");
const end = stop + 1;
assert.ok(start >= 0 && end > start, "库存代码存在");
const stockScript = source.slice(start, end);// 页面已去掉「剩余可租」这一项，脚本不再写 stockAvailable。
const fields = ["stockTotal", "stockInUse", "stockNext", "stockPending", "stockDeployment"];

for (const [name, failure] of [
	["HTTP 503 合法 JSON", () => Promise.resolve({ ok: false, json: async () => ({ ok: true, total: 99 }) })],
	["业务 ok:false", () => Promise.resolve({ ok: true, json: async () => ({ ok: false }) })],
	["网络错误", () => Promise.reject(new Error("offline"))],
]) {
	test(`库存成功后${name}清空旧数据`, async () => {
		const ids = [...fields, "stockNote", "stockUpdated", "startDate", "startDateHint", "soldOutBar", "soldOutText", "submitHint"];
		const elements = Object.fromEntries(ids.map((id) => [id, {
			textContent: "", value: "", min: "", classList: {
				values: new Set(), add(value) { this.values.add(value); }, remove(value) { this.values.delete(value); },
			},
		}]));
		let request = 0;
		const doFetch = () => ++request === 1
			? Promise.resolve({ ok: true, json: async () => ({ ok: true, total: 8, inUse: 8, available: 0, nextFreeAt: 1800000000000, pendingDeployment: 2, nextDeploymentAt: 1800100000000 }) })
			: failure();
		const context = vm.createContext({
			document: { getElementById: (id) => elements[id], addEventListener() {} },
			fetch: doFetch,
			// 页面里的接口调用已经统一走 rentFetch（带超时封装），这里直接转发给桩 fetch
			rentFetch: () => doFetch(),
			AbortController,
			setTimeout,
			clearTimeout,
		});
		vm.runInContext(stockScript, context);
		context.loadStock();
		await new Promise(setImmediate);
		assert.equal(elements.stockTotal.textContent, 8);
		assert.equal(elements.stockPending.textContent, 2);
		assert.notEqual(elements.stockNext.textContent, "—");
		assert.notEqual(elements.stockDeployment.textContent, "—");
		assert.equal(elements.soldOutBar.classList.values.has("hidden"), false);
		context.loadStock();
		await new Promise(setImmediate);
		for (const id of fields) assert.equal(elements[id].textContent, "—", id);
		assert.match(elements.stockNote.textContent, /无法读取.*人工核验/);
		assert.equal(elements.stockUpdated.textContent, "");
		assert.match(elements.startDateHint.textContent, /人工核验/);
		assert.equal(elements.soldOutBar.classList.values.has("hidden"), true);
		assert.match(elements.submitHint.textContent, /核验库存/);
	});
}

test("public pages use preparation wording without deployment details", () => {
 const status = readFileSync(new URL("../src/pages/rent/status.astro", import.meta.url), "utf8");
 for (const page of [source, status]) {
  assert.doesNotMatch(page, /待部署/);
  assert.match(page, /待准备/);
  assert.match(page, /人工验收/);
 }
});
