import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PUBLIC_RENT_PATHS } from "./public-paths.js";

const RENT_PAGE = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
const WORKER_ENTRY = readFileSync(new URL("../index.js", import.meta.url), "utf8");

/** 客户页里真实出现的 /rent/api/... 路径（去掉查询串） */
function pagePaths() {
	const found = new Set();
	const re = /\/rent\/api\/[A-Za-z0-9/_-]+/g;
	for (const m of RENT_PAGE.matchAll(re)) found.add(m[0].replace(/[/]+$/, ""));
	return [...found].sort();
}

test("客户页调用的每个接口都在公开白名单里", () => {
	const missing = pagePaths().filter((p) => !PUBLIC_RENT_PATHS.includes(p));
	assert.deepEqual(missing, [], "这些接口客户页会用，但入口白名单里没有（线上会 404）：" + missing.join(", "));
});

test("入口路由确实按这份白名单放行", () => {
	// 白名单被 import 进 worker/index.js，而不是继续内联一份，避免两份清单走散
	assert.match(WORKER_ENTRY, /from "\.\/rent\/public-paths\.js"/);
	assert.match(WORKER_ENTRY, /PUBLIC_RENT_PATHS\.includes\(path\)/);
	assert.doesNotMatch(WORKER_ENTRY, /"\/rent\/api\/order", "\/rent\/api\/order\/find"/, "不该再内联旧清单");
});

test("白名单本身没有重复、前缀正确", () => {
	assert.equal(new Set(PUBLIC_RENT_PATHS).size, PUBLIC_RENT_PATHS.length, "白名单有重复项");
	for (const p of PUBLIC_RENT_PATHS) {
		assert.ok(p.startsWith("/rent/api/"), "白名单里混进了非 /rent/api/ 路径: " + p);
		assert.ok(!p.includes("?"), "白名单只放路径，不能带查询串: " + p);
	}
});

test("设备回传接口仍然放行（机器人要靠它上报心跳/交付/重置结果）", () => {
	for (const p of ["/rent/api/device/report", "/rent/api/device/delivery", "/rent/api/device/reset"]) {
		assert.ok(PUBLIC_RENT_PATHS.includes(p), p + " 不在白名单里，机器人会调不通");
	}
});
