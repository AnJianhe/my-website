import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const rent = readFileSync(new URL("../../src/pages/rent.astro", import.meta.url), "utf8");
const status = readFileSync(new URL("../../src/pages/rent/status.astro", import.meta.url), "utf8");
async function render(page, data, fail = false) {
 const nodes = new Map();
 const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, {textContent:"", innerHTML:"", classList:{add(){},remove(){}}}); return nodes.get(id); }, addEventListener() {} };
 const fetch = async () => { if (fail) throw Error("offline"); return {ok:true, json:async()=>data}; };
 let script;
 if (page === 'rent') {
  const start = rent.indexOf('            function fmtBeijing(ts)');
  // 精确切到「页面首次调用 loadStock 并开始轮询」那一行之前，别把轮询实现切进来。
  const stop = rent.indexOf('\n            loadStock();\n            startStockPolling();\n', start);
  assert.ok(stop > start, '找不到轮询启动处');
  const end = stop + 1;
  assert.ok(start > 0 && end > start);
  script = rent.slice(start, end) + '\nloadStock();';
 } else {
  script = status.slice(status.lastIndexOf('<script>') + 8, status.lastIndexOf('</script>'));
 }
 vm.runInNewContext(script, {document, fetch, rentFetch: (url, init) => fetch(url, init), AbortController, setTimeout, clearTimeout, Date, Number, String, Error});
 await new Promise(resolve => setImmediate(resolve));
 return nodes;
}
const data = { ok:true, cached:true, serverTime:Date.now()-1000, total:3, inUse:2, available:0, nextFreeAt:Date.now()+100000, pendingDeployment:1, nextDeploymentAt:Date.now()+200000 };
test('cached display is labelled, timestamped and hides present use and expiry', async () => {
 const a = await render('rent',data);
 assert.equal(a.get('stockTotal').textContent, '3');
 for(const id of ['stockInUse','stockNext','stockPending','stockDeployment']) assert.equal(a.get(id).textContent,'—');
 assert.match(a.get('stockUpdated').textContent,/缓存数据采集于/);
 assert.match(a.get('stockNote').textContent,/人工核实/);
 const b = (await render('status',data)).get('statusStock').innerHTML;
 assert.match(b,/缓存台账/); assert.match(b,/历史机器总数/); assert.match(b,/人工核实/);
 assert.doesNotMatch(b,/使用中|最近到期|剩余可租|待准备/);
});
test('stale takes precedence over cached and failure is different', async () => {
 for(const page of ['rent','status']) {
  const stale=await render(page,{...data,stale:true});
  const failed=await render(page,null,true);
  const text = page==='rent' ? stale.get('stockNote').textContent : stale.get('statusStock').innerHTML;
  const err = page==='rent' ? failed.get('stockNote').textContent : failed.get('statusStock').innerHTML;
  assert.match(text,/已过期/); assert.match(err,/暂时/); assert.doesNotMatch(text,/历史机器总数/);
 }
});
test('cache with unknown capture time does not invent a count', async () => {
 const malformed = {...data,serverTime:0,total:undefined};
 const a=await render('rent',malformed); assert.equal(a.get('stockTotal').textContent,'—'); assert.match(a.get('stockUpdated').textContent,/未知/);
 const b=(await render('status',malformed)).get('statusStock').innerHTML; assert.match(b,/未知/); assert.doesNotMatch(b,/>0</);
});

test('live inventory omits remaining rentable count but preserves stock-dependent ordering', async () => {
 assert.doesNotMatch(rent, /剩余可租|id="stockAvailable"/);
 for (const available of [0, 2]) {
  const live = {...data, cached:false, available};
  const a = await render('rent', live);
  assert.equal(a.get('stockTotal').textContent, 3);
  assert.equal(a.get('stockInUse').textContent, 2);
  assert.match(a.get('submitHint').textContent, available ? /付款码/ : /人工核验/);
  const b = (await render('status', live)).get('statusStock').innerHTML;
  assert.doesNotMatch(b, /剩余可租/);
  assert.match(b, /机器总数/);
  assert.match(b, /使用中/);
 }
});