import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../src/pages/rent.astro", import.meta.url), "utf8");

function setup(response = { ok: true, message: "已通知" }) {
    const beforeBoot = source.slice(source.indexOf("        var currentOrderNo"), source.indexOf("        function boot()"));
    const init = source.slice(source.indexOf("        function boot()"), source.indexOf("        // 「我已付款」：")).match(/(?:var )?currentOrderNo = "";\s*(?:var )?currentOrderEmail = "";/);
    assert.ok(init, "订单状态初始化必须存在");
    const assignment = source.match(/currentOrderNo = d\.orderNo;\s*currentOrderEmail = [^;]+;/);
    assert.ok(assignment, "订单成功后必须保存订单与邮箱");
    const start = source.indexOf('        // 「我已付款」：');
    const end = source.indexOf('\n        });', start);
    assert.ok(start >= 0 && end > start, "必须存在付款事件处理器");
    const listener = source.slice(start, end + '\n        });'.length);
    const elements = {
        email: { value: ' User@Example.com ' },
        paidClaimMsg: { textContent: '', className: '' },
    };
    const button = { disabled: false, closest: () => button };
    let handler;
    const requests = [];
    const context = {
        document: {
            getElementById: id => elements[id] || null,
            addEventListener: (type, fn) => { if (type === 'click') handler = fn; },
        },
        fetch: async (url, options) => { requests.push({ url, options }); return { json: async () => response }; },
        rentFetch: async (url, options) => { requests.push({ url, options }); return { json: async () => response }; },
    };
    vm.runInNewContext(`${beforeBoot}\nfunction boot(d) { ${init[0]}\n${assignment[0]} }\n${listener}\nglobalThis.startOrder = boot;`, context);
    return { context, button, elements, requests, click: () => handler({ target: button }) };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('无订单时提示，不请求服务端', () => {
    const app = setup();
    app.click();
    assert.match(app.elements.paidClaimMsg.textContent, /请先下单/);
    assert.equal(app.requests.length, 0);
});

test('成功下单后付款按钮发送当前订单和邮箱', async () => {
    const app = setup();
    app.context.startOrder({ orderNo: 'ABCDEF0123456789' });
    app.click();
    await tick();
    assert.equal(app.requests.length, 1);
    assert.equal(app.requests[0].url, '/rent/api/order/paid-claim');
    assert.deepEqual(JSON.parse(app.requests[0].options.body), { no: 'abcdef0123456789', email: 'user@example.com' });
    assert.equal(app.elements.paidClaimMsg.textContent, '已通知');
    assert.equal(app.button.disabled, true);
});

test('服务端拒绝后可重试', async () => {
    const app = setup({ ok: false, error: '暂不可用' });
    app.context.startOrder({ orderNo: 'abcdef0123456789' });
    app.click();
    await tick();
    assert.equal(app.elements.paidClaimMsg.textContent, '暂不可用');
    assert.equal(app.button.disabled, false);
});
