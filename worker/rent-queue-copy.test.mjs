import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/pages/rent.astro', import.meta.url), 'utf8');

test('预定及定金文案不承诺锁位或排队保障', () => {
  assert.doesNotMatch(source, /位置已为你保留|定金锁定位置|定金锁位|保证排队|排队保证|确保排队|锁定排队位置/);
  const start = source.indexOf('if (d.reserved) {', source.indexOf('var receiptBox ='));
  const end = source.indexOf('} else {', start);
  assert.ok(start !== -1 && end > start, '找到订单提交后的预定分支');
  const reserved = source.slice(start, end);
  assert.match(reserved, /订单已提交，具体安排待确认/);
  assert.match(reserved, /定金后需人工核实，不保证锁位/);
  assert.match(reserved, /交付时间及顺序待确认/);
  assert.match(reserved, /id="reservedDeposit"/);
  assert.match(reserved, /id="reservedFull"/);
  assert.match(reserved, /renderQrInto\(reservedQr, depositAmt \|\| fullAmt\)/);
  assert.match(reserved, /depBtn\.addEventListener\("click"/);
  assert.match(reserved, /fullBtn\.addEventListener\("click"/);
});

test('订单查询与截图提交说明人工核实', () => {
  assert.match(source, /id="payDeposit"[^>]*>付定金/);
  assert.match(source, /付款截图提交后需人工核账，不代表到账或锁位/);
  assert.match(source, /已收到截图，等待人工核对；交付时间及顺序待确认/);
  assert.doesNotMatch(source, /截图自助上传暂不可用|截图上传暂时关闭/);
});

test('预定金额仅接受服务端正安全整数，其他情况默认全款', () => {
  const start = source.indexOf('if (d.reserved) {', source.indexOf('var receiptBox ='));
  const end = source.indexOf('} else {', start);
  assert.ok(start >= 0 && end > start);
  const branch = source.slice(start, end) + '}';
  for (const deposit of [undefined, null, 0, -1, 1.5, '199', Number.MAX_SAFE_INTEGER + 1, 199, 500]) {
    const elements = new Map();
    const qrArea = { innerHTML: '' };
    const calls = [];
    const document = { getElementById(id) {
      if (id === 'reservedDeposit' && !qrArea.innerHTML.includes('id="reservedDeposit"')) return null;
      if (!elements.has(id)) elements.set(id, { addEventListener(type, fn) { this[type] = fn; } });
      return elements.get(id);
    } };
    vm.runInNewContext(branch, {
      d: { reserved: true, deposit, amount: 1200 }, msg: {}, qrArea, document,
      renderQrInto: (_el, amount) => calls.push(amount), fmtBeijing: () => '', receiptBox: null, payHints: null,
    });
    const valid = Number.isSafeInteger(deposit) && deposit > 0;
    assert.equal(qrArea.innerHTML.includes('id="reservedDeposit"'), valid, `deposit=${deposit}`);
    assert.equal(calls[0], valid ? deposit : 1200, `default QR: deposit=${deposit}`);
    elements.get('reservedFull').click();
    assert.equal(calls.at(-1), 1200);
    if (valid) {
      elements.get('reservedDeposit').click();
      assert.equal(calls.at(-1), deposit);
    }
  }
});