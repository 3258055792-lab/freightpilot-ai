import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {lookupContainers} from '../../../prototype/agent/container-tracking.mjs';
import {nbtosTestSource} from './fixtures/nbtos-tracking-source.mjs';

const bill = 'DEMO-TEST-001';
const sourceRow = {
  tdh: bill, cm: '合成船名', hc: 'V001', zhg: '模拟起运港', xhg: '模拟卸货港', jhdd: '模拟目的港',
  xxxcs: '模拟箱型 × 1', dczt: '1', fczt: 0, czrydh: '模拟联系号码',
  XZXX: [{Xh: 'DEMOBOX', Xxxc: '模拟箱型', zxjgsj: '模拟进港时间', Fh: '模拟封号'}],
};
const json = data => new Response(JSON.stringify(data));
const websiteResponse = data => nbtosTestSource(async () => json(data));
test('exact lookup only projects tracking fields and preserves multiple matching records', async () => {
  const result = await lookupContainers(bill.toLowerCase(), nbtosTestSource(async (url, options) => {
    assert.equal(url.origin, 'http://service.nbtos.net:9091');
    assert.equal(url.searchParams.get('tdh'), bill);
    assert.equal(options.redirect, 'error');
    return json({Total: 2, Data: [sourceRow, {...sourceRow, tdh: bill + 'X'}, {...sourceRow, hc:'V002'}]});
  }));
  assert.equal(result.morePages, true);
  assert.deepEqual(result.orders.map(o => o.voyage), ['V001', 'V002']);
  const order = result.orders[0];
  assert.equal(order.destination, '模拟目的港');
  assert.equal(order.containers[0].gateIn, '模拟进港时间');
  assert.deepEqual(order.milestones.slice(0,2), [{label: '订舱', marked: true}, {label: '放舱', marked: false}]);
  assert.doesNotMatch(JSON.stringify(result), /模拟封号|模拟联系号码/);
});
test('terminal release and loaded on board follow their own source flags', async () => {
  for (const release of [0, 1]) {
    for (const loaded of [0, 1]) {
      const row = {...sourceRow, mtzt: release, zczt: String(loaded)};
      const result = await lookupContainers(bill, websiteResponse({Data: [row], Total: 1}));
      const stages = result.orders[0].milestones.filter(stage => ['码头放行', '装船'].includes(stage.label));
      assert.deepEqual(stages, [
        {label: '码头放行', marked: release === 1},
        {label: '装船', marked: loaded === 1},
      ]);
    }
  }
});

test('invalid input, upstream error, and no exact match are distinct', async () => {
  let calls = 0;
  const source = {searchByBill: () => calls++};
  for (const input of ['', null, 'A*', 'XX YY', 'DEMO%25']) {
    await assert.rejects(lookupContainers(input, source), /完整提单号/);
  }
  assert.equal(calls, 0);
  for (const response of [new Response('', {status: 503}), json({Data: [], ErrMsg:'error'})]) {
    await assert.rejects(lookupContainers(bill, nbtosTestSource(async () => response)), /暂时不可用/);
  }
  const none = await lookupContainers(bill, websiteResponse({Data:[{tdh:'UNRELATED'}]}));
  assert.deepEqual(none.orders, []);
});

function createUi(exampleBill) {
  class Node {
    dataset = {};
    handlers = {};
    children = [];
    child() { const node = new Node(); this.append(node); return node; }
    createTHead() { return this.child(); }
    createTBody() { return this.child(); }
    insertRow() { return this.child(); }
    insertCell() { return this.child(); }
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
  const modeNotice = nodes['#static-mode'];
  const sourceMeta = nodes['meta[name="container-tracking"]'];
  if (exampleBill) sourceMeta.dataset.demoBill = exampleBill;
  const pending = [];
  const environment = {window: new Node(), AbortController, document: {
    querySelector: selector => nodes[selector], createElement: () => new Node(),
  }, fetch: () => new Promise(resolve => pending.push(resolve))};
  vm.runInNewContext(readFileSync(new URL('../dist/tracking.js', import.meta.url), 'utf8'), environment);
  return {input, form, status, results, pending, modeNotice, submit(number) {
    input.value = number;
    input.handlers.input();
    return form.handlers.submit({preventDefault() {}});
  }};
}
test('the demo opens with its example bill and a visible synthetic-data notice', () => {
  const demo = createUi('DEMO-SAMPLE');
  assert.equal(demo.input.value, 'DEMO-SAMPLE');
  assert.notEqual(demo.modeNotice.hidden, true);
  assert.match(demo.modeNotice.textContent, /本地合成数据.*DEMO-SAMPLE/);
  const configured = createUi();
  assert.equal(configured.modeNotice.hidden, true);
  assert.equal(configured.input.value, undefined);
});

test('gate-in and departure use local query time only for complete zoned timestamps', async () => {
  const ui = createUi();
  const checkedAt = '2026-11-28T13:44:00.000Z';
  const local = new Date(checkedAt).toLocaleString('zh-CN', {hour12:false});
  const containers = [
    {number: checkedAt, type:'20GP', gateIn:checkedAt, departure:'2026-11-28T21:44:00+08:00'},
    {gateIn:'演示第 1 天', departure:'2026-11-28T13:44:00'},
    {gateIn:'2026-02-30T13:44:00Z', departure:null},
  ];
  const request = ui.submit(bill);
  ui.pending[0](json({bill, checkedAt, orders:[{bill, milestones:[], containers}]}));
  await request;
  assert.ok(ui.status.textContent.endsWith('查询时间 ' + local));
  const table = ui.results.children[0].children.at(-1).children[0];
  const rows = table.children[1].children.map(row => row.children.map(cell => cell.textContent));
  assert.deepEqual(rows[0], [checkedAt, '20GP', local, local]);
  assert.deepEqual(rows[1].slice(2), ['演示第 1 天', '2026-11-28T13:44:00']);
  assert.deepEqual(rows[2].slice(2), ['2026-02-30T13:44:00Z', '来源未提供']);
});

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

test('H07 rejects an unidentifiable row, even alongside a match', async () => {
  for (const data of [null, [{}], [null], [{tdh:'  '}], [sourceRow, {}]]) {
    await assert.rejects(lookupContainers(bill, websiteResponse({Data:data})), /来源响应异常/);
  }
});

test('empty, partial, unknown and malformed responses each clear previous details', async () => {
  const cases = [
    [{Data:[], Total:0}, false, /未找到完全匹配的提单/],
    [{Data:[{tdh:'OTHER'}], Total:'1'}, false, /未找到完全匹配的提单/],
    [{Data:[{tdh:'OTHER'}], Total:2}, true, /本页未匹配，后续页待核对/],
    [{Data:[]}, null, /本页未匹配，来源未确认总页数/],
    [{Data:[{}]}, undefined, /来源响应异常/],
  ];
  for (const [data, expectedPages, message] of cases) {
    const ui = createUi();
    const previous = ui.submit('DEMO-OLD');
    ui.pending[0](json({bill:'DEMO-OLD', checkedAt:new Date().toISOString(),
      orders:[{bill:'DEMO-OLD', milestones:[], containers:[]}]}));
    await previous;
    assert.equal(ui.results.children.length, 1);
    const current = ui.submit(bill);
    assert.equal(ui.results.children.length, 0);
    let response;
    try {
      const result = await lookupContainers(bill, websiteResponse(data));
      assert.equal(result.morePages, expectedPages);
      response = json(result);
    } catch (error) {
      if (expectedPages !== undefined) throw error;
      response = Response.json({error:error.message}, {status:502});
    }
    ui.pending[1](response);
    await current;
    assert.match(ui.status.textContent, message);
    assert.equal(ui.results.children.length, 0);
  }
});

test('a matching record keeps the pagination status for the current page', async () => {
  for (const [morePages, expected] of [
    [false, '本页找到 1 条同号记录，点开查看详情。'],
    [true, '本页找到 1 条同号记录，点开查看详情。 后续页待核对。'],
    [null, '本页找到 1 条同号记录，点开查看详情。 来源未确认总页数。'],
  ]) {
    const ui = createUi();
    const current = ui.submit(bill);
    ui.pending[0](json({bill, morePages, checkedAt: new Date().toISOString(),
      orders: [{bill, milestones: [], containers: []}]}));
    await current;
    assert.equal(ui.results.children.length, 1);
    assert.equal(ui.status.textContent.split(' 查询时间 ')[0], expected);
  }
});
