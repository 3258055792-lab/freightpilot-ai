import assert from 'node:assert/strict';
import test from 'node:test';
import {makeTestClient} from './haulsense-client.mjs';

const key = 'hs_test_local_mock';
const endpoint = 'https://track.haulsense.com/v1/trackings';
const sample = {
  id: 'trk_sample', object: 'tracking', mode: 'ocean', livemode: false,
  identifier: {type: 'container', number: 'TSTU1234568'}, lifecycle: {state: 'pending'},
};
const detail = {...sample, lifecycle: {state: 'active'}, events: []};

test('test client coalesces concurrent reads and creates only the fixed sample once', async () => {
  const calls = [];
  const client = makeTestClient({key, fetchImpl: async (url, options) => {
    calls.push([url, options]);
    return options.method === 'POST' ? Response.json(sample, {status: 201}) : Response.json(detail);
  }});
  await assert.rejects(client.read(), /请先启动/);
  assert.deepEqual(await Promise.all([client.start(), client.start(), client.read()]), [detail, detail, detail]);
  await Promise.all([client.read(), client.start()]);
  const lookup = endpoint + '/' + sample.id + '?expand=events';
  assert.deepEqual(calls.map(([url, o]) => [o.method, url]), [['POST', endpoint], ['GET', lookup], ['GET', lookup]]);
  assert.equal(calls[0][1].headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0][1].body), sample.identifier);
  for (const [, options] of calls) {
    assert.equal(options.headers.Authorization, 'Bearer ' + key);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (options.method === 'GET') assert.ok(!options.body);
  }
});

test('missing, live or malformed keys never leave the machine', async () => {
  let calls = 0;
  for (const bad of [undefined, '', 'hs_live_invalid', 'hs_test_', key + '\nextra', ' ' + key]) {
    const client = makeTestClient({key: bad, fetchImpl: () => { calls++; }});
    await assert.rejects(client.start(), /测试密钥/);
  }
  assert.equal(calls, 0);
});

test('rejects production, mixed-up and unsafe identities before following an ID', async () => {
  for (const field of [{livemode: true}, {livemode: null}, {object: 'list'}, {mode: 'air'}, {id: 'trk_a/../b'},
    {identifier: {...sample.identifier, type: 'booking'}}, {identifier: {type: 'container', number: 'TSTU1000003'}}]) {
    let calls = 0;
    const client = makeTestClient({key, fetchImpl: () => {
      calls++;
      return Response.json({...sample, ...field});
    }});
    await assert.rejects(client.start(), /核实/);
    assert.equal(calls, 1);
  }
});

test('an existing tracking ID survives corrupt or mismatched detail responses without another POST', async () => {
  const queue = [sample, {...detail, id: 'trk_other'}, {...detail, livemode: true}, detail];
  const methods = [];
  const client = makeTestClient({key, fetchImpl: (_, {method}) => {
    methods.push(method);
    return Response.json(queue.shift());
  }});
  await assert.rejects(client.start(), /核实/);
  await assert.rejects(client.start(), /核实/);
  assert.deepEqual(await client.read(), detail);
  assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET']);
});

test('transport errors, redirects, auth failures and invalid JSON never expose secrets', async () => {
  for (const send of [() => { throw Error(key); }, () => new Response(key),
    () => new Response(key, {status: 403}), () => new Response(key, {status: 302})]) {
    const client = makeTestClient({key, fetchImpl: send});
    await assert.rejects(client.start(), error => error.message.includes('HaulSense') && !error.stack.includes(key));
  }
});

test('429 honors Retry-After and never loops', async t => {
  let now = 1_000_000, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const client = makeTestClient({key, fetchImpl: () => {
    if (++calls === 1) return new Response(null, {status: 429, headers: {'Retry-After': '10'}});
    return Response.json(sample);
  }});
  await assert.rejects(client.start(), /限流/);
  now += 9999;
  await assert.rejects(client.start(), /限流/);
  assert.equal(calls, 1);
  now++;
  assert.deepEqual(await client.start(), sample);
  assert.equal(calls, 3);
});

test('timeout reports only safe text and a new start can retry', async t => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 10000);
    return controller.signal;
  });
  let blocked = true;
  const client = makeTestClient({key, fetchImpl: (_, {signal}) => {
    if (!blocked) return Response.json(sample);
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Error(key)), {once: true}));
  }});
  const attempt = client.start();
  controller.abort();
  await assert.rejects(attempt, error => error.message.includes('超时') && !error.stack.includes(key));
  timeout.mock.restore();
  blocked = false;
  assert.deepEqual(await client.start(), sample);
});
