import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import {nbtosTestSource} from '../../frontend/workbench/tests/fixtures/nbtos-tracking-source.mjs';
import {demoTrackingSource} from './tracking-demo-source.mjs';
import {startWorkbench} from './workbench.mjs';

const request = globalThis.fetch;
const bill = 'DEMO-TEST-001';

async function start(t, trackingSource) {
  const server = startWorkbench({trackingSource, port: 0});
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    page: async () => (await request(origin + '/tracking.html')).text(),
    query: (input, signal) => request(origin + '/container-tracking', {
      signal,
      method: 'POST', headers: {origin, 'content-type': 'application/json'},
      body: JSON.stringify(input),
    }),
  };
}

test('default workbench startup leaves tracking unavailable with no outgoing call', async t => {
  const outgoing = t.mock.method(globalThis, 'fetch', () => assert.fail('测试禁止候选直接请求外网'));
  const workbench = await start(t);
  const html = await workbench.page();
  assert.match(html, /尚未接入数据来源/);
  assert.match(html, /id="tracking-form" hidden/);
  assert.doesNotMatch(html, /name="container-tracking"|泛洋|nbtos/i);
  const response = await workbench.query({bill, url: 'https://source.invalid'});
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /尚未接入数据来源/);
  assert.equal(outgoing.mock.callCount(), 0);
});

test('opt-in demo advertises one synthetic bill and serves its fixed milestones offline', async t => {
  const outgoing = t.mock.method(globalThis, 'fetch', () => assert.fail('demo attempted an external call'));
  const workbench = await start(t, demoTrackingSource);
  const html = await workbench.page();
  assert.ok(html.includes('data-demo-bill="' + demoTrackingSource.exampleBill + '"'));
  const match = await workbench.query({bill: demoTrackingSource.exampleBill});
  assert.equal(match.status, 200);
  const data = await match.json();
  assert.equal(data.orders.length, 1);
  assert.deepEqual(data.orders[0].milestones.slice(-2), [
    {label: '码头放行', marked: true}, {label: '装船', marked: false},
  ]);
  const miss = await workbench.query({bill: 'DEMO-NOT-FOUND'});
  assert.deepEqual((await miss.json()).orders, []);
  assert.equal(outgoing.mock.callCount(), 0);
});

test('website and API fixtures share the normal route and display model', async t => {
  const outgoing = t.mock.method(globalThis, 'fetch', () => assert.fail('测试禁止候选直接请求外网'));
  const calls = [];
  const website = nbtosTestSource(async (url, {signal}) => {
    calls.push('website');
    assert.ok(signal instanceof AbortSignal);
    assert.equal(url.searchParams.get('tdh'), bill);
    return Response.json({Total:1, Data:[{tdh:bill, hc:'F01', czrydh:'PRIVATE',
      XZXX:[{Xh:'DEMO-BOX', Fh:'PRIVATE'}]}, {tdh:'DEMO-OTHER'}]});
  });
  const api = {
    async searchByBill(number, {signal}) {
      calls.push('api');
      assert.ok(signal instanceof AbortSignal);
      assert.equal(number, bill);
      const response = {hasNext: false, items: [{reference: bill, trip: 'F01',
        packages: [{id:'DEMO-BOX', internal:'PRIVATE'}]}, {reference:'DEMO-OTHER'}]};
      return {morePages:response.hasNext, orders:response.items.map(item => ({
        bill:item.reference, voyage:item.trip, internal:'PRIVATE',
        containers:item.packages?.map(box => ({number:box.id, internal:box.internal})),
      }))};
    },
  };
  const receipts = [];
  for (const source of [website, api]) {
    const workbench = await start(t, source);
    assert.match(await workbench.page(), /name="container-tracking" content="enabled"/);
    const response = await workbench.query({bill:bill.toLowerCase(), url:'https://source.invalid'});
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.bill, bill);
    assert.equal(receipt.morePages, false);
    assert.deepEqual(receipt.orders.map(order => order.bill), [bill]);
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|DEMO-OTHER/);
    const [{milestones, ...order}] = receipt.orders;
    receipts.push(order);
  }
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal(receipts[0].containers[0].number, 'DEMO-BOX');
  assert.deepEqual(calls, ['website', 'api']);
  assert.equal(outgoing.mock.callCount(), 0);
});

test('the same HTTP route distinguishes missing identity and source failure', async t => {
  const outgoing = t.mock.method(globalThis, 'fetch', () => assert.fail('测试禁止候选直接请求外网'));
  const workbench = await start(t, {async searchByBill(number) {
    if (number === 'DEMO-ERROR') throw Error('测试专用内部信息');
    return {orders:[{}], morePages:false};
  }});
  const malformed = await workbench.query({bill});
  assert.equal(malformed.status, 502);
  assert.match((await malformed.json()).error, /来源响应异常/);
  const unavailable = await workbench.query({bill:'DEMO-ERROR'});
  assert.equal(unavailable.status, 502);
  const {error} = await unavailable.json();
  assert.match(error, /暂时不可用/);
  assert.doesNotMatch(error, /测试专用内部信息/);
  assert.equal(outgoing.mock.callCount(), 0);
});

test('switching bills cancels the old source lookup while the new lookup succeeds', async t => {
  let began, observedAbort, release;
  const waiting = new Promise(resolve => { began = resolve; });
  const aborted = new Promise(resolve => { observedAbort = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const workbench = await start(t, {async searchByBill(number, {signal}) {
    if (number === 'DEMO-OLD') {
      signal.addEventListener('abort', () => { observedAbort(); release(); }, {once: true});
      began();
      await held;
    }
    return {orders: [{bill: number}], morePages: false};
  }});
  const controller = new AbortController();
  const first = workbench.query({bill: 'DEMO-OLD'}, controller.signal);
  try {
    await waiting;
    controller.abort();
    await assert.rejects(first, {name: 'AbortError'});
    const response = await workbench.query({bill: 'DEMO-NEW'});
    assert.equal((await response.json()).orders[0].bill, 'DEMO-NEW');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('source still waiting for the old bill')), 2000);
      aborted.then(() => { clearTimeout(timer); resolve(); });
    });
  } finally {
    release();
  }
});
