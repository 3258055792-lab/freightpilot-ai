import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {makeOceanDemo, oceanSnapshot} from './haulsense-demo.mjs';
import {replayTracking} from './haulsense-replay.mjs';
import {addOperator, setPerms} from './operators.mjs';
import {demoTrackingSource} from './tracking-demo-source.mjs';
import {startWorkbench} from './workbench.mjs';

test('five synthetic snapshots separate the planned transfer, ETA slip and actual arrival', () => {
  for (const step of [-1, 1.5, 5, '1', null]) assert.throws(() => replayTracking(step), RangeError);
  const frames = [0, 1, 2, 3, 4].map(i => oceanSnapshot(replayTracking(i)));
  assert.deepEqual(frames.map(f => f.events.filter(e => e.actual).length), [2, 3, 4, 6, 7]);
  assert.deepEqual(frames.map(f => f.deltaMinutes), [0, 0, 2520, 2520, 2520]);
  assert.deepEqual(frames.map(f => f.risk), [false, false, true, true, false]);
  assert.deepEqual(frames.map(f => f.level), ['info', 'info', 'warn', 'warn', 'info']);
  const [, first, transfer, second, arrival] = frames;
  assert.notEqual(first.vessel, second.vessel);
  assert.deepEqual([transfer.origin.code, transfer.stops[0].code, transfer.dest.code], ['CNSHA', 'SGSIN', 'INNSA']);
  assert.ok(transfer.actions.length);
  assert.match(transfer.draft, /模拟.*TSTU1234568.*延误/);
  assert.doesNotMatch(second.draft, /甩柜|已抵达/);
  assert.equal(second.actual, '');
  assert.equal(arrival.actual, '2026-12-21T00:00:00.000Z');
  assert.match(arrival.draft, /抵达.*提货与交付状态请另行核实/);
  assert.doesNotMatch(arrival.draft, /延误|已交付/);
});

test('actual discharge time takes precedence over estimates, other containers and intermediate arrivals', () => {
  const t = replayTracking(2);
  const arrival = t.events.at(-1);
  const actual = {...arrival, classifier: 'actual'};
  t.events.push({...actual, container_number: 'TSTU1000003'}, {...actual, tracking_id: 'trk_other'},
    {...actual, location: t.route.transshipments[0].location}, {...arrival, classifier: 'predicted'},
    {...arrival, classifier: 'planned'});
  const snap = oceanSnapshot(t);
  assert.equal(snap.actual, '');
  assert.equal(snap.events.filter(e => e.label === '抵港' && e.actual).length, 1);
  assert.equal(snap.risk, true);
  t.events.push(actual);
  assert.equal(oceanSnapshot(t).actual, new Date(actual.occurred_at).toISOString());
  t.eta.actual = '2026-12-21T01:00:00Z';
  assert.equal(oceanSnapshot(t).actual, '2026-12-21T01:00:00.000Z');
  t.route.port_of_discharge.arrival.actual = '2026-12-21T02:00:00Z';
  const confirmed = oceanSnapshot(t);
  assert.equal(confirmed.actual, '2026-12-21T02:00:00.000Z');
  assert.equal(confirmed.risk, false);
  assert.deepEqual(confirmed.actions, []);
});

test('ETA alerts compare the original discharge ETA in UTC with a 12-hour and 72-hour threshold', () => {
  const t = replayTracking(1);
  for (const [hours, level] of [[11, 'info'], [12, 'warn'], [72, 'critical']]) {
    t.eta.best = new Date(Date.parse(t.eta.initial) + hours * 3600000).toISOString();
    assert.equal(oceanSnapshot(t).level, level);
  }
  t.eta.initial = '2026-12-19T14:00:00+08:00';
  t.eta.best = '2026-12-19T06:00:00Z';
  assert.equal(oceanSnapshot(t).deltaMinutes, 0);
  t.eta.target = 'destination';
  assert.equal(oceanSnapshot(t).deltaMinutes, null);
});

test('missing baseline and non-active states never invent a delay duration or retain a stale draft', () => {
  const t = replayTracking(2);
  t.eta.initial = null;
  const snap = oceanSnapshot(t);
  assert.equal(snap.deltaMinutes, null);
  assert.equal(snap.risk, true);
  assert.equal(snap.level, 'info');
  for (const state of ['pending', 'not_found', 'expired', 'stopped']) {
    const waiting = oceanSnapshot({...t, lifecycle: {state}});
    assert.equal(waiting.state, state);
    for (const field of ['draft', 'events', 'risk', 'best', 'actual']) assert.ok(!(field in waiting));
  }
  assert.throws(() => oceanSnapshot({...t, livemode: true}));
  assert.throws(() => oceanSnapshot({...t, identifier: {number:'TSTU1000003', type:'container'}}));
});

function boot(html) {
  const script = html.match(/<script\b[^>]*\bid=["']boot["'][^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(script, 'missing initial data');
  return JSON.parse(script[1]);
}

test('offline page is playable without a key and never contacts a provider', async t => {
  const fetchImpl = t.mock.fn();
  const demo = makeOceanDemo({fetchImpl});
  const data = boot(await demo.page());
  assert.equal(data.enabled, false);
  assert.equal(data.frames.length, 5);
  assert.equal(data.frames[2].deltaMinutes, 2520);
  await assert.rejects(demo.query({action:'start'}), /测试密钥/);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

function withLocalMode(value, options) {
  const previous = process.env.FREIGHT_MODEL_LOCAL_ONLY;
  try {
    process.env.FREIGHT_MODEL_LOCAL_ONLY = value;
    return startWorkbench({port:0, ...options});
  } finally {
    if (previous === undefined) delete process.env.FREIGHT_MODEL_LOCAL_ONLY;
    else process.env.FREIGHT_MODEL_LOCAL_ONLY = previous;
  }
}

async function workbench(t, mode, options) {
  const server = withLocalMode(mode, options);
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  const request = (path, body, source = origin) => fetch(origin + path, {
    method:body ? 'POST' : 'GET', redirect:'manual',
    headers:{cookie, origin:source, 'content-type':'application/json'},
    body:body && JSON.stringify(body),
  });
  return {
    request,
    login:async (user, key) => {
      const r = await request('/login', {user, key});
      assert.equal(r.status, 200);
      cookie = r.headers.get('set-cookie').split(';')[0];
    },
  };
}

test('normal and local pilot workbenches do not expose or accept the test integration', async t => {
  const oceanDemo = makeOceanDemo();
  const operatorsFile = 'unused.json';
  const trackingSource = demoTrackingSource;
  for (const mode of ['0', '1']) {
    const w = await workbench(t, mode, {});
    assert.doesNotMatch(await (await w.request('/tracking.html')).text(), /ocean-demo/);
    assert.equal((await w.request('/ocean-demo.html')).status, 404);
    assert.equal((await w.request('/ocean-demo', {action:'start'})).status, 404);
    assert.throws(() => withLocalMode(mode, {operatorsFile, oceanDemo}), /合成工作台/);
  }
  assert.throws(() => withLocalMode('0', {operatorsFile, trackingSource, oceanDemo}), /合成工作台/);
  assert.throws(() => withLocalMode('1', {trackingSource, oceanDemo}), /合成工作台/);
});

test('only signed-in admins and watch operators may make same-origin fixed sample queries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-ocean-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const operatorsFile = join(dir, 'operators.json');
  addOperator(operatorsFile, '演示管理员', 'synthetic-admin', 'admin');
  addOperator(operatorsFile, '演示操作员', 'synthetic-user', 'operator');
  setPerms(operatorsFile, '演示管理员', '演示操作员', []);
  const methods = [];
  const oceanDemo = makeOceanDemo({key:'hs_test_never_expose', fetchImpl:async (_, {method}) => {
    methods.push(method);
    return Response.json({...replayTracking(2), metadata:{private:'hidden-metadata'}}, {status:method === 'POST' ? 201 : 200});
  }});
  const {request, login} = await workbench(t, '1', {operatorsFile, trackingSource:demoTrackingSource, oceanDemo});
  const start = {action:'start'};
  assert.equal((await request('/ocean-demo.html')).status, 302);
  assert.equal((await request('/ocean-demo', start)).status, 401);
  await login('演示操作员', 'synthetic-user');
  assert.equal(boot(await (await request('/ocean-demo.html')).text()).enabled, false);
  assert.equal((await request('/ocean-demo', start)).status, 403);
  await login('演示管理员', 'synthetic-admin');
  assert.match(await (await request('/tracking.html')).text(), /href="ocean-demo.html"/);
  const page = await request('/ocean-demo.html');
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  const html = await page.text();
  assert.equal(boot(html).enabled, true);
  assert.doesNotMatch(html, /hs_test_never_expose/);
  assert.equal((await request('/ocean-demo', start, 'https://example.invalid')).status, 400);
  assert.ok((await request('/ocean-demo', {...start, number:'TSTU1000003'})).status >= 400);
  assert.deepEqual(methods, []);
  const res = await request('/ocean-demo', start);
  assert.equal(res.status, 200);
  const result = await res.text();
  assert.doesNotMatch(result, /hs_test_never_expose|hidden-metadata|trk_fp_replay_001/);
  assert.equal(JSON.parse(result).deltaMinutes, 2520);
  setPerms(operatorsFile, '演示管理员', '演示操作员', ['watch']);
  await login('演示操作员', 'synthetic-user');
  assert.equal(boot(await (await request('/ocean-demo.html')).text()).enabled, true);
  assert.equal((await request('/ocean-demo', {action:'read'})).status, 200);
  setPerms(operatorsFile, '演示管理员', '演示操作员', []);
  assert.equal((await request('/ocean-demo', {action:'read'})).status, 403);
  assert.deepEqual(methods, ['POST', 'GET', 'GET']);
});

test('small schedule changes are visible without an alert unless the source flags one', () => {
  const s = replayTracking(0);
  s.eta.best = new Date(Date.parse(s.eta.initial) + 60000).toISOString();
  assert.equal(oceanSnapshot(s).deltaMinutes, 1);
  assert.equal(oceanSnapshot(s).risk, false);
  assert.doesNotMatch(oceanSnapshot(s).draft, /延误/);
  s.flags = ['delayed'];
  assert.equal(oceanSnapshot(s).risk, true);
});

test('unknown arrival port and confirmed gate-out supersede stale arrival guidance', () => {
  const s = replayTracking(2);
  s.events = [];
  s.containers[0].milestones.vessel_arrived = {actual:'2026-12-20T16:00:00Z'};
  const unresolved = oceanSnapshot(s);
  assert.equal(unresolved.actual, '');
  assert.match(unresolved.note, /港口待核实/);
  assert.doesNotMatch(unresolved.draft, /预计于|延误/);
  for (const code of ['gate_out','empty_returned','delivered']) {
    const end = replayTracking(4);
    end.events.push({...end.events.at(-1),code,occurred_at:'2026-12-22T16:00:00Z'});
    const result = oceanSnapshot(end);
    assert.ok(result.note);
    assert.doesNotMatch(result.draft, /提货与交付|延误/);
  }
});

function terminalEvent(t, code, location, occurred_at = '2026-12-22T00:00:00Z') {
  return {...t.events.at(-1), code, location, classifier:'actual', occurred_at};
}

test('a transfer gate-out or missing port code keeps the destination delay and reschedule draft', () => {
  for (const code of ['gate_out', 'empty_returned', 'delivered']) {
    for (const place of ['transfer', 'unknown', 'unknown destination', 'both missing']) {
      const t = replayTracking(2);
      const dest = t.route.port_of_discharge.location;
      const location = place === 'transfer' ? t.route.transshipments[0].location
        : place === 'unknown destination' ? {...dest} : {name:dest.name};
      if (place === 'unknown destination' || place === 'both missing') delete dest.unlocode;
      t.events.push(terminalEvent(t, code, location));
      const result = oceanSnapshot(t);
      assert.equal(result.actual, '');
      assert.equal(result.deltaMinutes, 42 * 60);
      assert.equal(result.level, 'warn');
      assert.equal(result.risk, true);
      assert.ok(result.actions.length);
      assert.match(result.note, /待核/);
      assert.match(result.draft, /延误/);
      assert.match(result.draft, /预计于北京时间12月21日 08:00抵达/);
    }
  }
});

test('confirmed destination pickup stops pickup reminders even without a vessel arrival timestamp', () => {
  for (const code of ['gate_out', 'empty_returned', 'delivered']) {
    const t = replayTracking(2);
    t.events.push(terminalEvent(t, code, t.route.port_of_discharge.location));
    t.events.push(terminalEvent(t, 'customs_released', t.route.port_of_discharge.location, '2026-12-22T01:00:00Z'));
    const result = oceanSnapshot(t);
    assert.equal(result.actual, '');
    assert.equal(result.level, 'info');
    assert.equal(result.risk, false);
    assert.deepEqual(result.actions, []);
    assert.match(result.note, /目的港.*(出闸|还空箱|交付)/);
    assert.doesNotMatch(result.draft, /延误|预计.*抵达|提货/);
  }
});
