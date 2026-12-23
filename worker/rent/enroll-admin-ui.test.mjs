import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync('src/pages/rent/admin.astro','utf8');
const start=source.indexOf("        const enrollButton = document.getElementById('enroll-issue');");
const end=source.indexOf('        // ---- 交付绑定对话框 ----',start);
assert.ok(start>=0 && end>start);
function setup(handler) {
 const ids=['enroll-issue','enroll-result','enroll-code','enroll-status','enroll-expiry','enroll-dismiss','enroll-ttl'];
 const els=Object.fromEntries(ids.map(id=>[id,{value:'',textContent:'',disabled:false,hidden:true,handlers:{},addEventListener(k,f){this.handlers[k]=f},classList:{add(){els[id].hidden=true},remove(){els[id].hidden=false}}}]));
 els['enroll-ttl'].value='30'; const win={handlers:{},addEventListener(k,f){this.handlers[k]=f}}; let calls=[];
 const ctx={document:{getElementById:id=>els[id]},window:win,authHeaders:x=>x,fetch:async(...a)=>{calls.push(a);return handler(...a)},AbortController,setTimeout,clearTimeout,Number,Date,Array,JSON};
 vm.runInNewContext(source.slice(start,end),ctx);return {els,win,calls};
}
test('签发后显示一次且关闭清空，不依赖响应 ok 字段',async()=>{let x=setup(async()=>({ok:true,json:async()=>({codes:['cathe-code'],expiresAt:Date.now()+1800000})})); await x.els['enroll-issue'].handlers.click(); assert.equal(x.calls.length,1);assert.equal(x.els['enroll-code'].value,'cathe-code');assert.equal(x.els['enroll-result'].hidden,false);assert.equal(x.els['enroll-issue'].disabled,true);assert.deepEqual(JSON.parse(x.calls[0][1].body),{limit:1,ttlMinutes:30});x.els['enroll-dismiss'].handlers.click();assert.equal(x.els['enroll-code'].value,'');assert.equal(x.els['enroll-result'].hidden,true);assert.equal(x.els['enroll-issue'].disabled,false)});
test('无效有效期不发请求',async()=>{let x=setup(async()=>{throw Error('unexpected')});x.els['enroll-ttl'].value='121';await x.els['enroll-issue'].handlers.click();assert.equal(x.calls.length,0);assert.match(x.els['enroll-status'].textContent,/5–120/)});
test('响应丢失不自动重试',async()=>{let x=setup(async()=>{throw Error('lost')});await x.els['enroll-issue'].handlers.click();assert.equal(x.calls.length,1);assert.match(x.els['enroll-status'].textContent,/无法找回/);assert.equal(x.els['enroll-issue'].disabled,false)});
test('页面隐藏清空明文',async()=>{let x=setup(async()=>({ok:true,json:async()=>({codes:['secret'],expiresAt:Date.now()+1000})}));await x.els['enroll-issue'].handlers.click();x.win.handlers.pagehide();assert.equal(x.els['enroll-code'].value,'');assert.equal(x.els['enroll-result'].hidden,true)});
