import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/pages/rent/admin.astro', import.meta.url), 'utf8');
const section = (start, end) => {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `missing source section: ${start}`);
  return source.slice(a, b);
};

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.style = {}; this.listeners = {}; this.textContent = ''; this.parent = null; }
  append(...nodes) { nodes.forEach((node) => this.appendChild(node)); }
  appendChild(node) { node.parent = this; this.children.push(node); }
  contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  closest(selector) {
    for (let node = this; node; node = node.parent) {
      if (selector === 'div' && node.tag === 'div') return node;
      if (selector.includes('button[data-unpaid-pay]') && node.tag === 'button' && node.dataset.unpaidPay) return node;
    }
    return null;
  }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
  showModal() { this.open = true; }
  close() { this.open = false; this.listeners.close?.(); }
  async click() { for (let node = this; node; node = node.parent) await node.listeners.click?.({ target: this }); }
}

function setup(confirmed = true, apiError = null) {
  const root = new Element('main');
  const body = new Element('body');
  body.appendChild(root);
  const calls = [], prompts = [], toasts = [];
  let loads = 0;
  const document = {
    body,
    createElement: (tag) => new Element(tag),
    querySelector: (selector) => {
      const id = selector.match(/data-unpaid-pay="(.*)"/)?.[1];
      const find = (node) => (node.dataset.unpaidPay === id ? node : node.children.map(find).find(Boolean));
      return find(body);
    },
  };
  const context = vm.createContext({
    document, root, orders: [{ id: 'ORDER-1', amount: 1234, status: 'pending' }],
    confirm: (text) => { prompts.push(text); return confirmed; },
    api: async (...args) => { calls.push(args); if (apiError) throw apiError; },
    toast: (...args) => { toasts.push(args); return { remove() {} }; },
    load: async () => { loads++; },
  });
  vm.runInContext(section('        function showUnpaidDialog(list) {', '        /** 待收款汇总'), context);
  vm.runInContext(section("        root.addEventListener('click', async event => {", '        async function runOrderAction(button)'), context);
  vm.runInContext('showUnpaidDialog(orders)', context);
  const dialog = root.children[0] || body.children.find((node) => node.tag === 'dialog');
  const button = dialog.children[2].children[0].children[1];
  return { root, dialog, button, calls, prompts, toasts, get loads() { return loads; } };
}

test('弹窗按钮冒泡到 root，确认后仅发送一次付款并移除行', async () => {
  const state = setup();
  assert.equal(state.root.contains(state.dialog), true);
  assert.equal(state.dialog.open, true);
  await state.button.click();
  assert.match(state.prompts[0], /ORDER-1.*1,234.*收款账户核实/);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0][0], 'paid');
  assert.equal(JSON.stringify(state.calls[0][1]), JSON.stringify({ id: 'ORDER-1', status: 'paid' }));
  assert.equal(state.dialog.children[2].children.length, 0);
  assert.equal(state.loads, 1);
});

test('取消确认不付款，也不移除订单', async () => {
  const state = setup(false);
  await state.button.click();
  assert.equal(state.prompts.length, 1);
  assert.equal(state.calls.length, 0);
  assert.equal(state.loads, 0);
  assert.equal(state.dialog.children[2].children.length, 1);
  assert.equal(state.button.disabled, false);
});

test('付款失败保留订单并提示错误', async () => {
  const state = setup(true, new Error('网络错误'));
  await state.button.click();
  assert.equal(state.calls.length, 1);
  assert.equal(state.loads, 0);
  assert.equal(state.dialog.children[2].children.length, 1);
  assert.ok(state.toasts.some(([message, kind]) => kind === 'error' && message.includes('网络错误')));
  assert.equal(state.button.disabled, false);
});
