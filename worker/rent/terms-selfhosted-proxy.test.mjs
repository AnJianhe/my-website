import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const terms = read("../../src/pages/rent/terms.astro");
const changelog = read("../../src/pages/rent/changelog.astro");
const worker = read("./index.js");

test("服务协议：自用反向代理/安全隧道须事先书面审批，并写明范围和责任", () => {
	assert.match(terms, /const updated = "2026-12-24b"/);
	assert.match(terms, /const version = "2026-12-24b"/);
	assert.match(terms, /本人合法自用的应用/);
	assert.match(terms, /自备 VPS 或安全隧道服务、域名、协议和端口/);
	assert.match(terms, /微信、邮件等可以留存的文字记录中确认，属于书面同意/);
	assert.match(terms, /仅限批准的自用应用；不得转租、共享、转售/);
	assert.match(terms, /VPN \/ 代理出口、AI 账号共享、号池或批量分发/);
	assert.match(terms, /原则上不得向公网暴露 SSH、远程桌面、文件共享等管理端口/);
	assert.match(terms, /未取得事先书面同意.*仍属禁止/);
});

test("旧的一刀切禁止已改为附条件例外，不是整体放开", () => {
	assert.match(terms, /除本条另有规定外，以下行为一律禁止/);
	assert.doesNotMatch(terms, /禁止反向代理、号池、批量分发/);
	assert.match(terms, /存在紧急安全风险、违法情形或严重违约时，可先暂停或终止服务/);
});

test("更新日志与下单记录版本同步到 2026-12-24b", () => {
	assert.match(changelog, /const updated = "2026-12-24b"/);
	assert.match(changelog, /date: "2026-12-21"/);
	assert.match(changelog, /服务协议新增经事先书面同意的本人自用反向代理/);
	assert.match(worker, /const TERMS_VERSION = "2026-12-24b"/);
});
