import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Run the actual inline renderer, without a browser, Worker, network, or real data.
const page = readFileSync(new URL('../../src/pages/rent/admin.astro', import.meta.url), 'utf8');
const start = page.indexOf('        function renderFinance() {');
const end = page.indexOf('        /** 数据快照列表 */', start);
assert.ok(start >= 0 && end > start, 'finance renderer not found');
const renderer = page.slice(start, end);
const at = (y, m, d) => new Date(y, m - 1, d, 12).getTime();
const now = at(2026, 3, 15);
class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
}
function render(orders, expenses = []) {
    const box = { innerHTML: '' };
    runInNewContext(renderer + '\nrenderFinance();', {
        orders, expenses, Date: FixedDate, document: { getElementById: () => box },
        escape: String, date: (value) => String(value),
    });
    return box.innerHTML;
}
function row(html, label) {
    const match = html.match(new RegExp('<tr><td>' + label + '</td>(.*?)</tr>'));
    assert.ok(match, 'missing row: ' + label);
    return [...match[1].matchAll(/¥(-?[\d,]+)/g)].map((m) => Number(m[1].replaceAll(',', '')));
}

test('full and partial refunds retain gross income and deduct once in refund month', () => {
    const html = render([
        { status: 'refunded', paidAt: at(2026, 1, 3), refundedAt: at(2026, 2, 3), amount: 1000, refundAmount: 400, payProvider: 'A' },
        { status: 'refunded', paidAt: at(2026, 2, 4), refundedAt: at(2026, 2, 5), amount: 500, refundAmount: 500 },
        { status: 'paid', paidAt: at(2026, 2, 8), amount: 200 },
        { status: 'pending', paidAt: at(2026, 2, 8), amount: 9000 },
        { status: 'refunded', paidAt: at(2026, 2, 8), refundedAt: at(2026, 2, 9), amount: 9000, refundAmount: 9000, isTest: true },
    ], [{ at: at(2026, 2, 10), amount: 50 }]);
    assert.deepEqual(row(html, '2026-01'), [1000, 0, 0, 1000]);
    assert.deepEqual(row(html, '2026-02'), [700, 900, 50, -250]);
    assert.deepEqual(row(html, '2026 年应税收入'), [800]);
    assert.deepEqual(row(html, '估算利润'), [750]);
    assert.deepEqual(row(html, '支付宝 A'), [1000]);
    assert.deepEqual(row(html, '人工确认（未接支付渠道）'), [700]);
});

test('cross-year refund belongs to refund year, not original payment year', () => {
    const html = render([{ status: 'refunded', paidAt: at(2025, 12, 12), refundedAt: at(2026, 1, 2), amount: 1200, refundAmount: 300 }]);
    assert.deepEqual(row(html, '2025-12'), [1200, 0, 0, 1200]);
    assert.deepEqual(row(html, '2026-01'), [0, 300, 0, -300]);
    assert.deepEqual(row(html, '2026 年应税收入'), [0]);
    assert.deepEqual(row(html, '人工确认（未接支付渠道）'), [1200]);
});

test('legacy missing refund amount falls back to full amount; missing paidAt is not invented', () => {
    const html = render([{ status: 'refunded', refundedAt: at(2026, 3, 2), amount: 600 }]);
    assert.deepEqual(row(html, '2026-03'), [0, 600, 0, -600]);
    assert.deepEqual(row(html, '2026 年应税收入'), [0]);
    assert.match(html, /还没有到账记录/);
});
