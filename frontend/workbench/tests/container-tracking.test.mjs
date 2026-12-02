import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {lookupContainers} from '../../../prototype/agent/container-tracking.mjs';

const bill = 'DEMO-TEST-001';
const sourceRow = {
  tdh: bill, cm: '合成船名', hc: 'V001', zhg: '模拟起运港', xhg: '模拟卸货港', jhdd: '模拟目的港',
  xxxcs: '模拟箱型 × 1', dczt: '1', fczt: 0, czrydh: '模拟联系号码',
  XZXX: [{Xh: 'DEMOBOX', Xxxc: '模拟箱型', zxjgsj: '模拟进港时间', Fh: '模拟封号'}],
};
const json = data => new Response(JSON.stringify(data));
test('exact lookup only projects tracking fields and preserves multiple matching records', async () => {
  const result = await lookupContainers(bill.toLowerCase(), async (url, options) => {
    assert.equal(url.origin, 'http://service.nbtos.net:9091');
    assert.equal(url.searchParams.get('tdh'), bill);
    assert.equal(options.redirect, 'error');
    return json({Total: 2, Data: [sourceRow, {...sourceRow, tdh: bill + 'X'}, {...sourceRow, hc:'V002'}]});
  });
  assert.equal(result.morePages, true);
  assert.deepEqual(result.orders.map(o => o.voyage), ['V001', 'V002']);
  const order = result.orders[0];
  assert.equal(order.destination, '模拟目的港');
  assert.equal(order.containers[0].gateIn, '模拟进港时间');
  assert.deepEqual(order.milestones.slice(0,2), [{label: '订舱', marked: true}, {label: '放舱', marked: false}]);
  assert.doesNotMatch(JSON.stringify(result), /模拟封号|模拟联系号码/);
});
test('invalid input, upstream error, and no exact match are distinct', async () => {
  let calls = 0;
  for (const input of ['', null, 'A*', 'XX YY', 'DEMO%25']) {
    await assert.rejects(lookupContainers(input, () => calls++), /完整提单号/);
  }
  assert.equal(calls, 0);
  for (const response of [new Response('', {status: 503}), json({Data: null}), json({Data: [], ErrMsg:'error'})]) {
    await assert.rejects(lookupContainers(bill, async () => response), /暂时不可用/);
  }
  const none = await lookupContainers(bill, async () => json({Data:[{tdh:'UNRELATED'}]}));
  assert.deepEqual(none.orders, []);
});

function createUi() {
  class Node {
    handlers = {};
    children = [];
    addEventListener(event, handler) { this.handlers[event] = handler; }
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
  }
  const input = new Node();
  const form = new Node();
  form.elements = {bill: input};
  const status = new Node();
  const results = new Node();
  const nodes = {'#tracking-form': form, '#tracking-status': status, '#tracking-results': results,
    'meta[name="container-tracking"]': new Node(), '#static-mode': new Node()};
  const pending = [];
  const environment = {window: new Node(), AbortController, document: {
    querySelector: selector => nodes[selector], createElement: () => new Node(),
  }, fetch: () => new Promise(resolve => pending.push(resolve))};
  vm.runInNewContext(readFileSync(new URL('../dist/tracking.js', import.meta.url), 'utf8'), environment);
  return {input, form, status, results, pending, submit(number) {
    input.value = number;
    input.handlers.input();
    return form.handlers.submit({preventDefault() {}});
  }};
}
test('changing bills removes old results and ignores delayed replies, including late errors', async () => {
  const ui = createUi();
  const makeMatch = number => json({bill:number, checkedAt:new Date().toISOString(),
    orders:[{bill:number, milestones:[], containers:[]}]});
  const a = ui.submit('DEMO-A');
  const b = ui.submit('DEMO-B');
  ui.pending[1](makeMatch('DEMO-B'));
  await b;
  assert.equal(ui.results.children[0].children[0].textContent, 'DEMO-B');
  ui.pending[0](new Response('', {status:500}));
  await a;
  assert.equal(ui.results.children[0].children[0].textContent, 'DEMO-B');
  const c = ui.submit('DEMO-C');
  assert.equal(ui.results.children.length, 0);
  ui.pending[2](makeMatch('DEMO-A'));
  await c;
  assert.equal(ui.results.children.length, 0);
  assert.match(ui.status.textContent, /不符/);
});
