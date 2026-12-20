import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const rent = readFileSync(new URL('../../src/pages/rent.astro', import.meta.url), 'utf8');
const admin = readFileSync(new URL('../../src/pages/rent/admin.astro', import.meta.url), 'utf8');
function section(source, start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, `missing section ${start}`);
  return source.slice(i, j);
}
const progress = section(rent, '            function renderProgress(d) {', '            /** 把查到的订单套餐');
const lookup = section(rent, '                            lkOrder = d;', '                        })\n                        .catch(function () {');
const card = section(admin, '        function orderCard(o) {', '        function orderTimeline(o) {');
function harness() {
  const els = new Map();
  function element(id) {
    if (!els.has(id)) els.set(id, { textContent:'', innerHTML:'', style:{}, classList:{add(){},remove(){}}, scrollIntoView(){}, addEventListener(){} });
    return els.get(id);
  }
  const ctx = { document:{getElementById:element}, escape:String, fmtBeijing:()=> '日期', renderCredential(){}, renderService(){}, lkMsg(){}, codeEl:null, Number, Date, Math, Event:class {}, startRenew(){}, selected:new Set(), queuePositions:new Map(), STATUS_LABEL:{pending:'待付款',paid:'已到账',refunded:'已退款',cancelled:'已取消'}, date:()=> '日期', rentUnconfirmedHours:()=>null, orderTimeline:()=>'' };
  vm.createContext(ctx);
  vm.runInContext(progress + '\n' + card + '\nfunction applyLookup(d) {\n' + lookup + '\n}', ctx);
  return { ctx, element };
}
const base = { orderNo:'TEST', id:'TEST', planName:'套餐', amount:1000, deposit:100, depositConfirmed:100, balanceDue:900, depositRecord:{status:'confirmed',amount:100}, status:'pending', paid:false };

test('客户查单终态不显示尾款或付款按钮，活跃未付款订单先显示「付尾款」主按钮、上传按钮初始隐藏', () => {
  for (const status of ['refunded','cancelled','pending']) {
    const {ctx,element} = harness(); ctx.applyLookup({...base,status});
    assert.equal(element('lkInfo').textContent.includes('尾款：¥900'), status === 'pending');
    // 已确认定金且未到账：初始只给「付尾款」主按钮；「上传尾款截图」要等点过付尾款后才出现
    assert.equal(element('payTail').style.display === 'none', status !== 'pending');
    assert.equal(element('uploadFull').style.display, 'none');
  }
});
test('后台卡片终态不显示尾款，未付款保留', () => {
  const {ctx} = harness();
  for (const status of ['refunded','cancelled','pending','paid']) {
    const html=ctx.orderCard({...base,status});
    assert.equal(html.includes('<dt>尾款</dt>'), status === 'pending');
  }
});
test('退租订单重新查单不显示使用中、续费、付款和退租按钮', () => {
  const {ctx,element} = harness();
  ctx.applyLookup({...base, status:'paid',paid:true,finishedAt:100,deliveredAt:100,expiresAt:Date.now()+86400000});
  assert.match(element('lkInfo').textContent,/已退租/);
  assert.match(element('lkProgress').textContent,/已提交退租，设备回收状态以后台核对为准/);
  assert.doesNotMatch(element('lkProgress').textContent,/已释放回池子/);
  assert.doesNotMatch(element('lkProgress').innerHTML,/使用中|续费/);
  for (const id of ['payTail','payDeposit','uploadDeposit','uploadFull','finishRent']) assert.equal(element(id).style.display,'none');
});
test('正常使用的临期订单仍能续费', () => {
  const {ctx,element} = harness();
  ctx.applyLookup({...base,status:'paid',paid:true,deliveredAt:100,expiresAt:Date.now()+86400000});
  assert.match(element('lkProgress').innerHTML,/使用中/);
  assert.match(element('lkProgress').innerHTML,/续费这台机器/);
});

test('定金退还需人工输入订单号，提交时带后端确认字段', async () => {
  const branch = section(admin, "            } else if (button.dataset.action === 'deposit-refund') {", "            } else if (button.dataset.action === 'edit-email') {");
  const body = branch.slice(branch.indexOf('{') + 1);
  async function run(typed) {
    const calls=[]; const answers=[typed,' 测试备注 '];
    const context={id:'TEST-001',path:'',body:null,status:{textContent:''},encodeURIComponent,
      prompt:()=>answers.shift(),toast(){}, api:async (path,body)=>{ calls.push({path,body}); return {deposit:{status:'confirmed',amount:100}}; }};
    vm.createContext(context);
    await vm.runInContext('(async()=>{' + body + "\nif(path) await api(path,body); })()",context);
    return calls;
  }
  const confirmed=await run('TEST-001');
  assert.equal(confirmed.length,2);
  assert.equal(confirmed[1].path,'deposit-refund');
  assert.equal(confirmed[1].body.confirmOrderId,'TEST-001');
  assert.equal(confirmed[1].body.id,'TEST-001');
  assert.equal(confirmed[1].body.reference,'测试备注');
  assert.equal((await run('wrong')).length,1);
});
