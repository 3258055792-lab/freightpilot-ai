import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import {createServer} from 'node:http';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nbtosTestSource} from '../../frontend/workbench/tests/fixtures/nbtos-tracking-source.mjs';
import {demoTrackingSource} from './tracking-demo-source.mjs';
import {startWorkbench} from './workbench.mjs';

const request = globalThis.fetch;
const bill = 'DEMO-TEST-001';

async function start(t, trackingSource, trackingFile) {
  const server = startWorkbench({trackingSource, trackingFile, port: 0});
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    page: async () => (await request(origin + '/tracking.html')).text(),
    home: () => request(origin + '/'),
    post: (path, input) => request(origin + path, {
      method: 'POST', headers: {origin, 'content-type': 'application/json'}, body: JSON.stringify(input),
    }),
    settings: async () => (await request(origin + '/tracking-settings')).json(),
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

test('the tracking page saves a data interface and queries it with the saved key', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'fp-tracking-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const file = join(directory, 'tracking.json');
  const seen = [];
  const api = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push({bill: url.searchParams.get('bill'), auth: req.headers.authorization});
    if (req.headers.authorization !== 'Bearer demo-key') { res.writeHead(401); return res.end(); }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({morePages: false, orders: [{bill: url.searchParams.get('bill'), vessel: '合成接口船'}]}));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => new Promise(resolve => api.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + api.address().port + '/search';
  const workbench = await start(t, undefined, file);

  assert.match(await workbench.page(), /name="tracking-settings" content="enabled"/);
  assert.deepEqual(await workbench.settings(), {mode: 'off'});
  assert.equal((await workbench.query({bill})).status, 503);

  const external = await workbench.post('/tracking-settings', {mode: 'api', url: 'http://tracking.invalid/search'});
  assert.equal(external.status, 400);
  assert.match((await external.json()).error, /HTTPS/);

  const wrongKey = await workbench.post('/tracking-probe', {mode: 'api', url: endpoint, apiKey: 'wrong'});
  assert.equal(wrongKey.status, 502);
  const probe = await workbench.post('/tracking-probe', {mode: 'api', url: endpoint, apiKey: 'demo-key'});
  assert.deepEqual(await probe.json(), {connected: true, bill: 'FPTEST0000', orders: 1});

  const saved = await workbench.post('/tracking-settings', {mode: 'api', url: endpoint, apiKey: 'demo-key'});
  assert.deepEqual(await saved.json(), {mode: 'api', url: endpoint, hasKey: true});
  // Windows has no POSIX file modes; elsewhere the key file is readable by its owner only.
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(await workbench.settings()), /demo-key/);
  // A blank key on the same address keeps the saved one.
  await workbench.post('/tracking-settings', {mode: 'api', url: endpoint, apiKey: ''});
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).apiKey, 'demo-key');

  const html = await workbench.page();
  assert.match(html, /name="container-tracking" content="enabled">/);
  const response = await workbench.query({bill: bill.toLowerCase()});
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.deepEqual(receipt.orders.map(order => [order.bill, order.vessel]), [[bill, '合成接口船']]);
  assert.deepEqual(seen.at(-1), {bill, auth: 'Bearer demo-key'});

  await workbench.post('/tracking-settings', {mode: 'demo'});
  assert.ok((await workbench.page()).includes('data-demo-bill="' + demoTrackingSource.exampleBill + '"'));
  await workbench.post('/tracking-settings', {mode: 'off'});
  assert.equal((await workbench.query({bill})).status, 503);
});

test('a source fixed at startup cannot be changed from the page', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'fp-tracking-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const workbench = await start(t, demoTrackingSource, join(directory, 'tracking.json'));
  assert.doesNotMatch(await workbench.page(), /name="tracking-settings"/);
  assert.equal((await workbench.post('/tracking-settings', {mode: 'off'})).status, 404);
});

test('a damaged tracking settings file only affects the tracking page and is repaired by saving', async t => {
  const outgoing = t.mock.method(globalThis, 'fetch', () => assert.fail('damaged settings must not reach any source'));
  const directory = mkdtempSync(join(tmpdir(), 'fp-tracking-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const file = join(directory, 'tracking.json');
  const workbench = await start(t, undefined, file);
  for (const damaged of ['{not json', JSON.stringify({mode: 'unknown'}),
    JSON.stringify({mode: 'api', url: 'http://tracking.invalid/search', apiKey: 'demo-key'})]) {
    writeFileSync(file, damaged);
    const html = await workbench.page();
    assert.match(html, /name="tracking-settings" content="enabled"/);
    assert.doesNotMatch(html, /name="container-tracking"/);
    assert.deepEqual(await workbench.settings(), {mode: 'off', broken: true});
    assert.equal((await workbench.query({bill})).status, 503);
    assert.equal((await workbench.home()).status, 200);
  }
  const saved = await workbench.post('/tracking-settings', {mode: 'off'});
  assert.equal(saved.status, 200);
  assert.deepEqual(await workbench.settings(), {mode: 'off'});
  writeFileSync(file, '{not json');
  const demo = await workbench.post('/tracking-settings', {mode: 'demo'});
  assert.deepEqual(await demo.json(), {mode: 'demo'});
  assert.equal((await workbench.query({bill: demoTrackingSource.exampleBill})).status, 200);
  assert.equal(outgoing.mock.callCount(), 0);
});
