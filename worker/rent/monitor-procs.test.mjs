import test from "node:test";
import assert from "node:assert/strict";
import { recordMetrics } from "./monitor.js";

// 真机排查发现：代理上报 150 条进程并强制带上远程控制类进程，
// 但服务端记录时又 slice(0,80) 砍掉，于是「UU 在不在跑」从心跳里看不到。
function makeKv() {
	const data = new Map();
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
	};
}

test("进程表里的远程控制进程不会被 80 条上限截掉", async () => {
	const kv = makeKv();
	const padding = Array.from({ length: 120 }, (_, i) => `AaaProc${String(i).padStart(3, "0")}`);
	// NetEase（UU）排在字母后面，按前 80 截断必然丢掉
	const procs = [...padding, "NetEaseUURemote", "GameViewerService"];
	await recordMetrics(kv, "mac601", { cpu: 3, mem: 11, procs }, "4");
	const stored = JSON.parse(kv.data.get("dev:mac601"));
	const rec = stored.metrics;
	assert.ok(rec.procs.includes("NetEaseUURemote"), "UU 进程必须在记录里");
	assert.ok(rec.procs.includes("GameViewerService"));
	assert.ok(rec.procs.length <= 120, "总条数仍要有限制");
	assert.ok(JSON.parse(kv.data.get("dev:mac601")).metrics.procs.includes("NetEaseUURemote"));
});

test("没有远程控制进程时行为不变（前 80 条）", async () => {
	const kv = makeKv();
	const procs = Array.from({ length: 120 }, (_, i) => `Proc${String(i).padStart(3, "0")}`);
	await recordMetrics(kv, "mac602", { cpu: 3, mem: 11, procs }, "4");
	const rec = JSON.parse(kv.data.get("dev:mac602")).metrics;
	assert.equal(rec.procs.length, 80);
	assert.equal(rec.procs[0], "Proc000");
});
