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

test("设备回传接口仍然放行（机器人要靠它上报心跳/交付/重置结果/换新凭据结果）", () => {
	for (const p of ["/rent/api/device/report", "/rent/api/device/delivery", "/rent/api/device/reset", "/rent/api/device/rotate"]) {
		assert.ok(PUBLIC_RENT_PATHS.includes(p), p + " 不在白名单里，机器人会调不通");
	}
});

test("设备侧租约接口 /rent/api/lease 放行（客户页不 fetch 它，客户页比对覆盖不到）", () => {
	// lease 是完整的现役实现（worker/rent/index.js 的 GET /lease），设备/代理用
	// ?device= + Bearer 设备 token 自鉴权。客户页里没有它的 fetch，所以上面
	// 「客户页比对」不会自动发现漏加；漏了线上就是 404「请使用博客管理后台」。
	// 白名单只控制「入口是否 404」，不代表接口不需要鉴权 —— 鉴权在 lease 内部做。
	assert.ok(PUBLIC_RENT_PATHS.includes("/rent/api/lease"), "/rent/api/lease 不在白名单里，设备侧查租约状态会 404");
});

test("GUI 配置鉴权与受控动作路由经过入口白名单，仍由配置模块自己鉴权", () => {
	const paths = [
		"/rent/api/config/session",
		"/rent/api/config/overview",
		"/rent/api/config/settings",
		"/rent/api/config/actions",
		"/rent/api/config/actions/confirm",
		"/rent/api/config/actions/result",
		"/rent/api/config/actions/cancel",
	];
	for (const p of paths) assert.ok(PUBLIC_RENT_PATHS.includes(p), p + " 不在入口白名单，线上会在进入配置模块前被挡成 404");
});
