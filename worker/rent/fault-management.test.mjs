import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRentAdmin } from './admin.js';
const id='test-device-602';
function setup() {
 const data=new Map([['s:test',JSON.stringify({user:'admin',exp:Date.now()+60000})],['u:admin',JSON.stringify({name:'admin',role:'admin'})],['rent:inventory:'+id,JSON.stringify({deviceId:id,deploymentStatus:'ready',faults:[{at:12345,note:'offline',resolved:false}]})]]);
 return {data,kv:{async get(k){return data.get(k)??null},async put(k,v){data.set(k,v)}}};
}
function post(kv,body,cookie='sid=test'){return handleRentAdmin(new Request('https://example.com/api/admin/rent/fault-update',{method:'POST',headers:{cookie,origin:'https://example.com','content-type':'application/json'},body:JSON.stringify(body)}),{STATS:kv});}
test('fault update edits description and resolves without altering device state',async()=>{
 const {data,kv}=setup(); const r=await post(kv,{deviceId:id,at:12345,originalNote:'offline',note:'network repaired',resolved:true});
 assert.equal(r.status,200); const rec=JSON.parse(data.get('rent:inventory:'+id)); assert.equal(rec.deploymentStatus,'ready'); assert.equal(rec.faults[0].note,'network repaired'); assert.equal(rec.faults[0].resolved,true);
});
test('fault update rejects stale records and unauthenticated requests',async()=>{
 const {data,kv}=setup(); const before=data.get('rent:inventory:'+id);
 let r=await post(kv,{deviceId:id,at:12345,originalNote:'stale',note:'edited',resolved:true}); assert.equal(r.status,409);
 r=await post(kv,{deviceId:id,at:12345,originalNote:'offline',note:'edited',resolved:true},''); assert.equal(r.status,401); assert.equal(data.get('rent:inventory:'+id),before);
});
