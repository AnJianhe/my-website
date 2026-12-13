import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * Mac 上用 GitHub raw 下载脚本在国内经常被连接重置，所以站点也公开托管一份：
 *   https://mycathe.com/rent/agent/rent-agent.sh
 *   https://mycathe.com/rent/agent/reset-macos.sh
 * 两份必须和 scripts/rent-agent 里的源文件完全一致，否则客户/自己会装上旧脚本。
 * 这里用测试守住，合并前就会失败。
 */
const source = new URL("../../scripts/rent-agent/rent-agent.sh", import.meta.url);
const hosted = new URL("../../public/rent/agent/rent-agent.sh", import.meta.url);
const resetSource = new URL("../../scripts/rent-agent/reset-macos.sh", import.meta.url);
const resetHosted = new URL("../../public/rent/agent/reset-macos.sh", import.meta.url);

test("站点托管的代理脚本与 scripts/rent-agent 完全一致", () => {
	const a = readFileSync(source);
	const b = readFileSync(hosted);
	assert.equal(b.length, a.length, "两个文件长度不同，重新复制一次");
	assert.equal(b.toString("base64"), a.toString("base64"), "内容不一致：复制 scripts/rent-agent/rent-agent.sh 覆盖 public/rent/agent/rent-agent.sh");
});

test("站点托管的隔离重置脚本与 scripts/rent-agent 完全一致", () => {
	const a = readFileSync(resetSource);
	const b = readFileSync(resetHosted);
	assert.equal(b.length, a.length, "两个文件长度不同，重新复制一次");
	assert.equal(b.toString("base64"), a.toString("base64"), "内容不一致：复制 scripts/rent-agent/reset-macos.sh 覆盖 public/rent/agent/reset-macos.sh");
});

test("托管副本带着最新版本标记与交付/重置逻辑", () => {
	const text = readFileSync(hosted, "utf8");
	assert.match(text, /AGENT_VERSION="3"/);
	assert.match(text, /\/rent\/api\/device\/delivery/);
	assert.match(text, /\/rent\/api\/device\/reset/);
	const reset = readFileSync(resetHosted, "utf8");
	assert.match(reset, /--apply/);
	assert.match(reset, /dry-run/);
});
