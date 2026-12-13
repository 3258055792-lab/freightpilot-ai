import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {storePython} from './rate-store-client.mjs';

const prompt = '目的国：美国，空运，货物类别：带电，蓝牙耳机，50kg，0.3CBM，3箱';
const external = {mode: 'external', baseUrl: 'https://synthetic-model.invalid/v1',
  model: 'synthetic-model', apiKey: 'synthetic-secret-never-in-body'};
const rotatedKey = 'synthetic-replacement-secret';
const local = {mode: 'local', baseUrl: 'http://127.0.0.1:9/v1', model: 'synthetic-local'};

// Keep the native transport exclusively for requests to our ephemeral workbench.
// Even a local model request must hit the stub, not a service on this machine.
const localFetch = globalThis.fetch;
async function start(t, options) {
  const {startWorkbench} = await import('./workbench.mjs');
  const server = startWorkbench({...options, port: 0});
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return async (path, status, cookie = '', body) => {
    const response = await localFetch(origin + path, {
      method: body ? 'POST' : 'GET', redirect: 'manual',
      headers: {origin, cookie, 'content-type': 'application/json'},
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    assert.ok(!text.includes(external.apiKey) && !text.includes(rotatedKey), 'a browser response exposed the API key');
    assert.equal(response.status, status, path);
    if (path === '/login') return response.headers.get('set-cookie').split(';')[0];
    return JSON.parse(text);
  };
}

async function waitForResult(request, cookie, id) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const job = await request('/inquiries/' + id, 200, cookie);
    if (job.status !== 'running') return job;
    await delay(30);
  }
  assert.fail('timed out waiting for the synthetic inquiry');
}

test('external inquiry consent is specific to one session, inquiry and model configuration', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-consent-'));
  const saved = {FREIGHT_MODEL_FILE: process.env.FREIGHT_MODEL_FILE,
    FREIGHT_MODEL_LOCAL_ONLY: process.env.FREIGHT_MODEL_LOCAL_ONLY};
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, {recursive: true, force: true});
  });
  process.env.FREIGHT_MODEL_FILE = join(dir, 'model.json');
  delete process.env.FREIGHT_MODEL_LOCAL_ONLY;
  const configure = config => writeFileSync(process.env.FREIGHT_MODEL_FILE, JSON.stringify(config), {mode: 0o600});
  configure(external);

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({url: String(url), body});
    const message = body.messages.at(-1).role === 'tool'
      ? {role: 'assistant', content: '请操作员核对。'}
      : {role: 'assistant', tool_calls: [{type: 'function', id: 'find', function: {
          name: 'rate_cards_find', arguments: JSON.stringify({destination_country: '美国', category: '带电', mode: 'air'}),
        }}]};
    return Response.json({choices: [{message, finish_reason: 'stop'}]});
  });

  const rateDb = join(dir, 'demo', 'rates.db');
  execFileSync(storePython, [fileURLToPath(new URL('../demo_rates.py', import.meta.url)), '--db', rateDb],
    {env: {...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1'}, stdio: 'pipe'});
  const operatorsFile = join(dir, 'operators.json');
  const {addOperator} = await import('./operators.mjs');
  const key = 'synthetic-login-key';
  for (const user of ['合成甲', '合成乙']) addOperator(operatorsFile, user, key, 'operator');
  const request = await start(t, {operatorsFile, rateDb});
  const login = user => request('/login', 200, '', {user, key});
  const alice = await login('合成甲');
  const anotherSession = await login('合成甲');
  const bob = await login('合成乙');

  async function challenge(cookie = alice, input = {prompt}, config = external) {
    const reply = await request('/inquiries', 428, cookie, input);
    assert.ok(typeof reply.error === 'string' && reply.error);
    assert.ok(typeof reply.consentId === 'string' && reply.consentId);
    assert.notEqual(reply.consentId, input.consentId);
    assert.equal(reply.baseUrl, config.baseUrl);
    assert.equal(reply.model, config.model);
    assert.ok(!Object.hasOwn(reply, 'apiKey'));
    return reply.consentId;
  }

  await t.test('no anonymous, unguarded, case intake or legacy CLI path sends the prompt', async t => {
    await request('/inquiries', 401, '', {prompt});
    const unguarded = await start(t, {rateDb});
    await unguarded('/inquiries', 403, '', {prompt});
    await request('/case-intake', 409, alice, {prompt});
    const {runAgent} = await import('./run.mjs');
    await assert.rejects(runAgent({prompt}), /本地模型/);
    assert.equal(calls.length, 0);
  });

  await t.test('a copied, invalid or edited challenge cannot authorize another inquiry', async () => {
    await challenge(alice, {prompt, consentId: 'not-a-valid-consent'});
    for (const other of [bob, anotherSession]) {
      await challenge(other, {prompt, consentId: await challenge()});
    }
    await challenge(alice, {prompt: prompt.replace('50kg', '60kg'), consentId: await challenge()});
    for (const change of [{baseUrl: 'https://other-model.invalid/v1'}, {model: 'another-model'}, {apiKey: rotatedKey}]) {
      const consentId = await challenge();
      const next = {...external, ...change};
      configure(next);
      try { await challenge(alice, {prompt, consentId}, next); }
      finally { configure(external); }
    }
    assert.equal(calls.length, 0);
  });

  await t.test('one consent covers the chosen inquiry rounds, not a second job or private card fields', async () => {
    const consentId = await challenge();
    assert.equal(calls.length, 0);
    const job = await request('/inquiries', 202, alice, {prompt, consentId});
    const result = await waitForResult(request, alice, job.id);
    assert.equal(result.status, 'not_calculated');
    assert.deepEqual(result.activity,{responses:2,searches:1,requests:0,decision:'none',
      lastMatches:JSON.parse(calls[1].body.messages.at(-1).content).cards.length});
    await request('/inquiries/'+job.id,404,anotherSession);
    await request('/inquiries/'+job.id,404,bob);
    assert.equal(calls.length, 2);
    for (const {url, body} of calls) {
      assert.equal(url, external.baseUrl + '/chat/completions');
      assert.equal(body.model, external.model);
      assert.equal(body.messages.find(m => m.role === 'user').content, prompt);
      const text = JSON.stringify(body);
      assert.ok(!text.includes(external.apiKey) && !text.includes(consentId));
      assert.doesNotMatch(text, /\.xlsx|合成报价-本季|AIR 美国 带电|1850\.00/);
    }
    const tool = calls[1].body.messages.at(-1);
    assert.equal(tool.role, 'tool');
    assert.ok(JSON.parse(tool.content).cards.length > 0);
    assert.doesNotMatch(tool.content, /"(?:file|name|review_id|price|rate|unit_price|amount|currency|totals|lines|apiKey)"\s*:/);
    await challenge(alice, {prompt, consentId});
    assert.equal(calls.length, 2);
  });

  await t.test('a local inquiry still starts without an external consent step', async () => {
    const consentId = await challenge();
    configure(local);
    const before = calls.length;
    await request('/inquiries', 409, alice, {prompt, consentId});
    assert.equal(calls.length, before);
    const job = await request('/inquiries', 202, alice, {prompt});
    assert.equal((await waitForResult(request, alice, job.id)).status, 'not_calculated');
    assert.equal(calls.length, before + 2);
    for (const call of calls.slice(before)) assert.equal(call.url, local.baseUrl + '/chat/completions');
  });

  await t.test('a suspended process cannot extend pending reviews, completed jobs or quotation links', async sub => {
    configure(local);
    // Only the wall clock advances. Simulate sleep without waiting for Node timers.
    let wall = Date.now();
    sub.mock.method(Date, 'now', () => wall);
    const args = {book:2, card:'AIR-美国-带电', destination_country:'美国', category:'带电',
      weight_kg:'50', volume_m3:'0.3', pieces:3};
    const message = {role:'assistant', tool_calls:[{type:'function', id:'quote', function:{
      name:'rate_quote', arguments:JSON.stringify(args),
    }}]};
    sub.mock.method(globalThis, 'fetch', async () => Response.json({choices:[{message, finish_reason:'stop'}]}));
    const begin = async () => {
      const {id} = await request('/inquiries', 202, alice, {prompt});
      assert.equal((await waitForResult(request, alice, id)).status, 'review');
      return id;
    };
    const late = await begin();
    assert.deepEqual((await request('/inquiries/'+late,200,alice)).activity,
      {responses:1,searches:0,requests:1,decision:'none',remainingSeconds:180});
    wall += 180000;
    await request('/inquiries/' + late, 409, alice, {decision:'approve'});
    const expired = await request('/inquiries/' + late, 200, alice);
    assert.equal(expired.status, 'not_calculated');
    assert.match(expired.detail, /已超时/);
    assert.equal(expired.activity.decision,'expired');
    assert(!('remainingSeconds' in expired.activity));
    assert(!expired.trial);

    const declined=await begin();
    await request('/inquiries/'+declined,200,alice,{decision:'reject'});
    const stopped=await waitForResult(request,alice,declined);
    assert.equal(stopped.activity.decision,'rejected');
    assert.equal(stopped.status,'not_calculated');
    assert(!stopped.trial);

    const next = await begin();
    wall += 179999;
    assert.equal((await request('/inquiries/'+next,200,alice)).activity.remainingSeconds,1);
    await request('/inquiries/' + next, 200, alice, {decision:'approve'});
    const done = await waitForResult(request, alice, next);
    assert.equal(done.status, 'done', done.detail);
    assert.equal(done.trialRemainingMs,30*60000);
    assert.deepEqual(done.activity,{responses:1,searches:0,requests:1,decision:'approved'});
    const inspect = {trialId:done.trial.id, inspect:true};
    const sheet = '/rate-books/2/quote-sheet';
    wall += 30 * 60000 - 1;
    await request(sheet, 200, alice, inspect);
    assert.equal((await request('/inquiries/'+next,200,alice)).trialRemainingMs,1);
    wall += 1;
    await request(sheet, 409, alice, inspect);
    await request('/inquiries/' + next + '?include=prompt', 404, alice);
  });
});
