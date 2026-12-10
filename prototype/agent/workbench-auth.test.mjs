import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {projectPython} from '../harness/freight-plugin.mjs';
import {addOperator, readOperators, verifyOperator} from './operators.mjs';
import {startWorkbench} from './workbench.mjs';

const python = process.env.FREIGHT_PYTHON || (existsSync(projectPython) ? projectPython : (process.platform === 'win32' ? 'python' : 'python3'));
const prototype = fileURLToPath(new URL('..', import.meta.url));
const template = fileURLToPath(new URL('../../data/sample/rate-model/import-template.json', import.meta.url));

async function start(t, {users = {'核对员甲': 'synthetic-key-1'}, rates = false} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-auth-'));
  const operatorsFile = join(dir, 'operators.json');
  for (const [name, key] of Object.entries(users)) addOperator(operatorsFile, name, key);
  let rateDb;
  if (rates) {
    rateDb = join(dir, 'rates.db');
    const xlsx = join(dir, 'synthetic-quotes.xlsx');
    const env = {...process.env, PYTHONUTF8: '1'};
    execFileSync(python, ['-c', 'import sys; from tests.synthetic_workbook import build; build(sys.argv[1])', xlsx], {cwd: prototype, env});
    execFileSync(python, ['rate_store.py', 'import', xlsx, template, '--db', rateDb], {cwd: prototype, env, stdio: 'ignore'});
  }
  const server = startWorkbench({port: 0, operatorsFile, rateDb});
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
    rmSync(dir, {recursive: true, force: true});
  }));
  await once(server, 'listening');
  const port = server.address().port;
  const origin = 'http://127.0.0.1:' + port;
  let cookie = '';
  const request = (path, {method = 'GET', body} = {}) => fetch(origin + path, {
    method, redirect: 'manual',
    headers: {...(cookie ? {cookie} : {}), ...(body ? {origin, 'content-type': 'application/json'} : {})},
    body: body && JSON.stringify(body),
  });
  const login = async (user, key) => {
    const res = await request('/login', {method: 'POST', body: {user, key}});
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  return {dir, operatorsFile, port, request, login, setCookie: c => { cookie = c; }, cookie: () => cookie};
}

test('operator file keeps only a salted scrypt hash, readable by the owner only', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-ops-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'nested', 'operators.json');
  addOperator(file, '核对员甲', 'synthetic-key-1');
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /synthetic-key-1/);
  assert.match(readOperators(file)['核对员甲'].hash, /^[0-9a-f]{64}$/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(verifyOperator(file, '核对员甲', 'synthetic-key-1'), '核对员甲');
  assert.equal(verifyOperator(file, '核对员甲', 'wrong-key'), null);
  assert.equal(verifyOperator(file, '没有这个人', 'synthetic-key-1'), null);
  assert.throws(() => addOperator(file, '核对员乙', '123'), /至少/);
  assert.throws(() => addOperator(file, '<b>', 'synthetic-key-1'), /用户名/);
});

test('without a session pages redirect to the login page and data routes answer 401', async t => {
  const w = await start(t);
  for (const path of ['/', '/index.html', '/rates.html']) {
    const res = await w.request(path);
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get('location'), '/login');
  }
  for (const path of ['/rate-books', '/model-settings', '/app.js', '/nav.js']) {
    assert.equal((await w.request(path)).status, 401, path);
  }
  assert.equal((await w.request('/inquiries', {method: 'POST', body: {prompt: 'x'}})).status, 401);
  const page = await w.request('/login');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /口令 · ACCESS KEY/);
  assert.equal((await w.request('/login.html')).status, 302);
});

test('signing in sets an HttpOnly cookie, shows the user in pages, and signing out ends the session', async t => {
  const w = await start(t);
  const wrong = await w.login('核对员甲', 'not-the-key');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get('set-cookie'), null);
  const res = await w.login('核对员甲', 'synthetic-key-1');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {user: '核对员甲'});
  const set = res.headers.get('set-cookie');
  assert.match(set, new RegExp('^fp_session_' + w.port + '=[0-9a-f]{64}; Path=/; HttpOnly; SameSite=Strict$'));
  const home = await w.request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<meta name="workbench-user" content="核对员甲">/);
  assert.equal((await w.request('/login')).status, 302, 'signed in users skip the login page');
  assert.equal((await w.request('/logout', {method: 'POST', body: {}})).status, 200);
  assert.equal((await w.request('/')).status, 302);
});

test('a forged or foreign cookie is not a session', async t => {
  const w = await start(t);
  w.setCookie('fp_session_' + w.port + '=' + 'a'.repeat(64));
  assert.equal((await w.request('/')).status, 302);
  await w.login('核对员甲', 'synthetic-key-1');
  w.setCookie(w.cookie().replace(/^fp_session_\d+/, 'fp_session_1'));
  assert.equal((await w.request('/')).status, 302);
});

test('login needs the same origin and locks for a minute after five wrong keys', async t => {
  const w = await start(t);
  const port = w.port;
  const crossSite = await fetch('http://127.0.0.1:' + port + '/login', {method: 'POST',
    headers: {origin: 'http://evil.test', 'content-type': 'application/json'}, body: JSON.stringify({user: '核对员甲', key: 'synthetic-key-1'})});
  assert.equal(crossSite.status, 400);
  for (let i = 0; i < 4; i++) assert.equal((await w.login('核对员甲', 'wrong-' + i)).status, 401);
  const fifth = await w.login('核对员甲', 'wrong-4');
  assert.equal(fifth.status, 429);
  const locked = await w.login('核对员甲', 'synthetic-key-1');
  assert.equal(locked.status, 429, 'even the right key waits out the lock');
  assert.match((await locked.json()).error, /秒后再试/);
});

test('with no accounts yet the login explains how to create one', async t => {
  const w = await start(t, {users: {}});
  const res = await w.login('谁', 'whatever-key');
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /npm run workbench:user -- add/);
});

test('rate reviews are recorded under the signed-in account, not the name the page sends', async t => {
  const w = await start(t, {rates: true});
  await w.login('核对员甲', 'synthetic-key-1');
  const res = await w.request('/rate-books/1/reviews', {method: 'POST', body: {action: 'confirm', cards: ['EXP-德国'], by: '冒名的人'}});
  assert.equal(res.status, 200);
  assert.equal((await res.json()).by, '核对员甲');
  const page = await (await w.request('/rates.html')).text();
  assert.match(page, /name="workbench-user" content="核对员甲"/);
});
