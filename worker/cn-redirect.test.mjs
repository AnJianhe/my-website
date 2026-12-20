import test from "node:test";
import assert from "node:assert/strict";
import { redirectMycatheComToCn } from "./cn-redirect.js";

function req(url, method = "GET") {
	return new Request(url, { method });
}

function assertRedirect(response, location) {
	assert.ok(response);
	assert.equal(response.status, 301);
	assert.equal(response.headers.get("location"), location);
}

test("旧 apex 的页面访问跳到新 apex，保留路径与查询字符串", () => {
	const res = redirectMycatheComToCn(req("https://mycathe.com/rent/?renew=abc&from=old"));
	assertRedirect(res, "https://mycathe.cn/rent/?renew=abc&from=old");
});

test("www 保持 www 并跳到 .cn；根路径和 HEAD 同样生效", () => {
	assertRedirect(redirectMycatheComToCn(req("https://www.mycathe.com/blog/")), "https://www.mycathe.cn/blog/");
	assertRedirect(redirectMycatheComToCn(req("http://www.mycathe.com/")), "https://www.mycathe.cn/");
	assertRedirect(redirectMycatheComToCn(req("https://mycathe.com/", "HEAD")), "https://mycathe.cn/");
});

test(".cn 域名本身与无关域名不跳，防止循环或开放重定向", () => {
	assert.equal(redirectMycatheComToCn(req("https://mycathe.cn/rent/")), null);
	assert.equal(redirectMycatheComToCn(req("https://www.mycathe.cn/")), null);
	assert.equal(redirectMycatheComToCn(req("https://mycathe.com.evil.example/")), null);
	assert.equal(redirectMycatheComToCn(req("https://evil.example/mycathe.com/")), null);
});

test("API、设备上报和所有方法都跳到 .cn；非 GET/HEAD 用 308 保留方法", () => {
	for (const path of ["/api/auth/me", "/api", "/rent/api/health", "/rent/api/device/report", "/exam/api/anything", "/rent/api"]) {
		assertRedirect(redirectMycatheComToCn(req("https://mycathe.com" + path)), "https://mycathe.cn" + path);
		assertRedirect(redirectMycatheComToCn(req("https://www.mycathe.com" + path)), "https://www.mycathe.cn" + path);
	}
	for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
		const res = redirectMycatheComToCn(req("https://mycathe.com/rent/", method));
		assert.ok(res, method);
		assert.equal(res.status, 308, method);
		assert.equal(res.headers.get("location"), "https://mycathe.cn/rent/", method);
	}
});

test("其他 *.mycathe.com 子域同样换成对应 *.mycathe.cn", () => {
	assertRedirect(redirectMycatheComToCn(req("https://dl.mycathe.com/files/a.docx?v=1")), "https://dl.mycathe.cn/files/a.docx?v=1");
	assertRedirect(redirectMycatheComToCn(req("https://sub.example.mycathe.com/path")), "https://sub.example.mycathe.cn/path");
});

test("查询字符串原样保留，可疑双斜杠路径不会逃到外部主机", () => {
	assertRedirect(
		redirectMycatheComToCn(req("https://mycathe.com/rent/?q=a%20b&tag=1&tag=2")),
		"https://mycathe.cn/rent/?q=a%20b&tag=1&tag=2",
	);
	const res = redirectMycatheComToCn(req("https://mycathe.com//evil.example/path"));
	assert.ok(res);
	const target = new URL(res.headers.get("location"));
	assert.equal(target.hostname, "mycathe.cn");
	assert.equal(target.pathname, "//evil.example/path");
});
