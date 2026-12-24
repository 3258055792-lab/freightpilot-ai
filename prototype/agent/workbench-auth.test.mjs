import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {projectPython} from '../harness/freight-plugin.mjs';
import {ArchiveConflict, KEEP, readArchive, writeArchive} from './case-archive.mjs';
import {addOperator, createInvite, readOperators, register, roleOf, setPerms, verifyOperator} from './operators.mjs';
import {startWorkbench} from './workbench.mjs';

const python = process.env.FREIGHT_PYTHON || (existsSync(projectPython) ? projectPython : (process.platform === 'win32' ? 'python' : 'python3'));
const prototype = fileURLToPath(new URL('..', import.meta.url));
const template = fileURLToPath(new URL('../../data/sample/rate-model/import-template.json', import.meta.url));

async function start(t, {users = {'核对员甲': 'synthetic-key-1'}, roles = {}, rates = false} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-auth-'));
  const operatorsFile = join(dir, 'operators.json');
  for (const [name, key] of Object.entries(users)) addOperator(operatorsFile, name, key, roles[name]);
  let rateDb;
  if (rates) {
    rateDb = join(dir, 'rates.db');
    const xlsx = join(dir, 'synthetic-quotes.xlsx');
    const env = {...process.env, PYTHONUTF8: '1'};
    execFileSync(python, ['-c', 'import sys; from tests.synthetic_workbook import build; build(sys.argv[1])', xlsx], {cwd: prototype, env});
    let source = template;
    if (rates === 'current') {
      source = join(dir, 'synthetic-current.json');
      const data = JSON.parse(readFileSync(template, 'utf8'), (key, value) => key === 'until' ? '2099-12-31' : value);
      writeFileSync(source, JSON.stringify(data));
    }
    execFileSync(python, ['rate_store.py', 'import', xlsx, source, '--db', rateDb], {cwd: prototype, env, stdio: 'ignore'});
  }
  const server = startWorkbench({port: 0, operatorsFile, rateDb, archiveDir: join(dir, 'cases')});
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

test('customer sheets use the original trial, session and live card approval through print and export', async t => {
  const w = await start(t, {rates: 'current'});
  const post = (path, body) => w.request('/rate-books/1/' + path, {method:'POST', body});
  const sheet = {customer:'合成客户', markup_percent:'10', valid_until:new Date().toLocaleDateString('sv-SE')};
  const card = 'EXP-德国';
  const shipment = {destination_country:'德国', category:'普货', weight_kg:'12', volume_m3:'0.06'};
  const review = action => post('reviews', {action, cards:[card], note:'合成测试'});
  await w.login('核对员甲', 'synthetic-key-1');
  const session = w.cookie();
  assert.equal((await review('confirm')).status, 200);
  const quote = await (await post('quote', {card, shipment})).json();
  const trialId = quote.trial.id;
  const read = {trialId, inspect:true};
  const inspection = await post('quote-sheet', read);
  const remaining = Number(inspection.headers.get('X-Trial-Remaining-Ms'));
  assert.ok(remaining > 0 && remaining <= 30 * 60 * 1000);
  const source = await inspection.json();
  assert.deepEqual(source.shipment, shipment);
  assert.equal(source.review_id, quote.review_id);
  assert.equal((await post('quote-sheet', {card, shipment, sheet})).status, 409);
  assert.equal((await post('quote-sheet', {trialId, shipment:{weight_kg:'1'}, sheet})).status, 400);
  const preview = await (await post('quote-sheet', {trialId, sheet})).json();
  assert.equal(preview.internal.cost_totals.CNY, '901.88');
  assert.equal(preview.sheet.prepared_by, '核对员甲');
  const excel = {trialId, export:preview.sheet.number};
  const print = {...excel, validate_only:true};
  assert.equal((await post('quote-sheet', {...excel, approved:true})).status, 409);
  assert.equal((await post('quote-sheet', print)).status, 409);
  assert.equal((await post('quote-sheet', {...print,decision:'approve'})).status, 400);
  const approve = {...excel,decision:'approve',by:'模型声称的确认人'};
  const receipt = await (await post('quote-sheet', approve)).json();
  assert.equal(receipt.by, '核对员甲');
  assert.deepEqual(await (await post('quote-sheet', approve)).json(), receipt);
  assert.deepEqual((await (await post('quote-sheet', print)).json()).sheet, preview.sheet);
  assert.match((await post('quote-sheet', excel)).headers.get('content-type'), /spreadsheetml/);
  const changed = await (await post('quote-sheet', {trialId, sheet:{...sheet, markup_percent:'12'}})).json();
  const next = {trialId, export:changed.sheet.number};
  assert.notEqual(next.export, excel.export);
  assert.equal((await post('quote-sheet', next)).status, 409);
  assert.equal((await post('quote-sheet', {...next,decision:'reject'})).status, 200);
  assert.equal((await post('quote-sheet', {...next,decision:'approve'})).status, 409);
  assert.equal((await post('quote-sheet', {...next,validate_only:true})).status, 409);
  const other = await (await post('quote', {card, shipment})).json();
  assert.equal((await post('quote-sheet', {...print, trialId:other.trial.id})).status, 409);
  await w.login('核对员甲', 'synthetic-key-1');
  for (const request of [read, {trialId, sheet}, approve, print, excel]) {
    assert.equal((await post('quote-sheet', request)).status, 409, 'a new session cannot reuse a previous trial');
  }
  w.setCookie(session);
  assert.equal((await review('return')).status, 200);
  assert.equal((await review('confirm')).status, 200);
  for (const request of [{trialId, sheet}, print, excel]) {
    assert.equal((await post('quote-sheet', request)).status, 409, 'reconfirmation invalidates both source and preview');
  }
});

test('a customer trial stays private across account changes, permission withdrawal and logout', async t => {
  const users = {'管理员甲': 'synthetic-key-1', '报价员乙': 'synthetic-key-2'};
  const w = await start(t, {users, roles: {'报价员乙':'operator'}, rates:'current'});
  const post = (path, body) => w.request('/rate-books/1/' + path, {method:'POST', body});
  const card = 'EXP-德国';
  const shipment = {destination_country:'德国', category:'普货', weight_kg:'12', volume_m3:'0.06'};
  const sheet = {customer:'合成客户', valid_until:new Date().toLocaleDateString('sv-SE')};
  await w.login('报价员乙', users['报价员乙']);
  const operator = w.cookie();
  assert.equal((await post('reviews', {action:'confirm', cards:[card]})).status, 200);
  const trialId = (await (await post('quote', {card, shipment})).json()).trial.id;
  const preview = await (await post('quote-sheet', {trialId, sheet})).json();
  const excel = {trialId, export:preview.sheet.number};
  const approve = {...excel, decision:'approve'};
  const assertDenied = async status => {
    for (const body of [{trialId, inspect:true}, {trialId, sheet}, approve, {...excel, validate_only:true}, excel]) {
      const response = await post('quote-sheet', body);
      assert.equal(response.status, status);
      assert.deepEqual(Object.keys(await response.json()), ['error']);
    }
  };
  w.setCookie('');
  await w.login('管理员甲', users['管理员甲']);
  const admin = w.cookie();
  await assertDenied(409);
  w.setCookie(operator);
  assert.equal((await post('quote-sheet', approve)).status, 200);
  assert.equal((await post('quote-sheet', excel)).status, 200);
  w.setCookie(admin);
  await assertDenied(409);
  w.setCookie(operator);
  setPerms(w.operatorsFile, '管理员甲', '报价员乙', ['watch']);
  await assertDenied(403);
  setPerms(w.operatorsFile, '管理员甲', '报价员乙', ['quotes']);
  assert.equal((await w.request('/logout', {method:'POST', body:{}})).status, 200);
  await assertDenied(401);
  await w.login('报价员乙', users['报价员乙']);
  await assertDenied(409);
});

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
  const ticket = 'FP-20261214-A000BCDE22';
  const back = await w.request('/shipments.html?id=' + ticket + '&extra=not-forwarded');
  assert.equal(back.headers.get('location'), '/login#shipment=' + ticket);
  assert.equal((await w.request('/shipments.html?id=not-a-ticket')).headers.get('location'), '/login');
  for (const path of ['/rate-books', '/model-settings', '/app.js', '/nav.js', '/messages.js', '/shipments', '/shipments/' + ticket]) {
    assert.equal((await w.request(path)).status, 401, path);
  }
  assert.equal((await w.request('/inquiries', {method: 'POST', body: {prompt: 'x'}})).status, 401);
  for (const [asset, type] of [['/locale.js', 'text/javascript'], ['/preferences.css', 'text/css']]) {
    const res = await w.request(asset);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').startsWith(type));
    assert.equal((await w.request(asset, {method: 'POST', body: {}})).status, 401);
  }
  const page = await w.request('/login');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /输入你的账号/);
  for (const path of ['/login?demo=1', '/register']) {
    assert.doesNotMatch(await (await w.request(path)).text(), /<meta name="(?:local-mode|demo-admin)"|演示核对人/);
  }
  assert.equal((await w.request('/login.html')).status, 302);
});

test('signing in sets an HttpOnly cookie, shows the user in pages, and signing out ends the session', async t => {
  const w = await start(t);
  const wrong = await w.login('核对员甲', 'not-the-key');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get('set-cookie'), null);
  const res = await w.login('核对员甲', 'synthetic-key-1');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {user: '核对员甲', role: 'admin', roleName: '管理员'});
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

test('with no accounts the login points to registering; admins register without a code', async t => {
  const w = await start(t, {users: {}});
  assert.deepEqual(await (await w.request('/auth-status')).json(), {hasUsers: false, signedIn: false});
  const res = await w.login('谁', 'whatever-key');
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /注册账号/);
  const first = await w.request('/register', {method: 'POST', body: {role: 'admin', user: '甲公司管理员', key: 'synthetic-key-9'}});
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {user: '甲公司管理员', role: 'admin', roleName: '管理员'});
  w.setCookie(first.headers.get('set-cookie').split(';')[0]);
  assert.equal((await w.request('/index.html')).status, 200, 'registering signs you in');
  w.setCookie('');
  const second = await w.request('/register', {method: 'POST', body: {role: 'admin', user: '乙公司管理员', key: 'synthetic-key-8'}});
  assert.equal(second.status, 200, 'another company can register its own admin');
  const noCode = await w.request('/register', {method: 'POST', body: {role: 'operator', user: '路人', key: 'synthetic-key-7'}});
  assert.equal(noCode.status, 401, 'operators need an invite');
  assert.match((await noCode.json()).error, /邀请码/);
  assert.equal((await w.request('/register', {method: 'POST', body: {user: '没选角色', key: 'synthetic-key-6'}})).status, 400);
});

test('an operator invite registers one operator under the admin who made it, once, and is stored only as a hash', async t => {
  const w = await start(t);
  await w.login('核对员甲', 'synthetic-key-1');
  const made = await w.request('/accounts/invites', {method: 'POST', body: {}});
  assert.equal(made.status, 200);
  const {invite, invites} = await made.json();
  assert.match(invite.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(invites.length, 1);
  assert.doesNotMatch(readFileSync(w.operatorsFile, 'utf8'), new RegExp(invite.code.replace(/-/g, '-?')));
  w.setCookie('');
  const used = await w.request('/register', {method: 'POST', body: {role: 'operator', code: invite.code.toLowerCase().replace(/-/g, ' '), user: '操作员乙', key: 'synthetic-key-2'}});
  assert.equal(used.status, 200, 'codes are read case- and separator-insensitively');
  assert.deepEqual(await used.json(), {user: '操作员乙', role: 'operator', roleName: '操作员'});
  const saved = readOperators(w.operatorsFile)['操作员乙'];
  assert.equal(saved.owner, '核对员甲');
  assert.deepEqual(saved.perms, ['quotes', 'rates', 'watch'], 'new operators start with every permission');
  const again = await w.request('/register', {method: 'POST', body: {role: 'operator', code: invite.code, user: '操作员丙', key: 'synthetic-key-3'}});
  assert.equal(again.status, 401, 'a code works only once');
  const taken = createInvite(w.operatorsFile, '核对员甲');
  const clash = await w.request('/register', {method: 'POST', body: {role: 'operator', code: taken.code, user: '核对员甲', key: 'synthetic-key-4'}});
  assert.equal(clash.status, 400, 'an existing name cannot be taken over');
  assert.equal(verifyOperator(w.operatorsFile, '核对员甲', 'synthetic-key-1'), '核对员甲');
  const expired = createInvite(w.operatorsFile, '核对员甲', Date.now() - 8 * 86400000);
  assert.equal((await w.request('/register', {method: 'POST', body: {role: 'operator', code: expired.code, user: '迟到的人', key: 'synthetic-key-5'}})).status, 401, 'codes expire after 7 days');
});

test('the role picked on the sign-in card must match the account', async t => {
  const users = {'管理员甲': 'synthetic-key-1', '操作员乙': 'synthetic-key-2'};
  const w = await start(t, {users, roles: {'操作员乙': 'operator'}});
  const post = body => w.request('/login', {method: 'POST', body});
  const wrong = await post({user: '操作员乙', key: 'synthetic-key-2', role: 'admin'});
  assert.equal(wrong.status, 403);
  assert.match((await wrong.json()).error, /这个账号是操作员，请切换到「操作员」/);
  assert.equal(wrong.headers.get('set-cookie'), null, 'no session for the wrong role');
  const right = await post({user: '操作员乙', key: 'synthetic-key-2', role: 'operator'});
  assert.deepEqual(await right.json(), {user: '操作员乙', role: 'operator', roleName: '操作员'});
  assert.equal((await post({user: '管理员甲', key: 'synthetic-key-1', role: 'admin'})).status, 200);
});

test('wrong invite codes count toward the five-try lock', async t => {
  const w = await start(t);
  for (let i = 0; i < 4; i++) assert.equal((await w.request('/register', {method: 'POST', body: {role: 'operator', code: 'AAAA-AAAA-AAA' + i, user: '猜码' + i, key: 'synthetic-key-1'}})).status, 401);
  assert.equal((await w.request('/register', {method: 'POST', body: {role: 'operator', code: 'AAAA-AAAA-AAAA', user: '猜码', key: 'synthetic-key-1'}})).status, 429);
  assert.equal((await w.login('核对员甲', 'synthetic-key-1')).status, 429, 'login waits out the same lock');
});

test('operators do what their admin allows; only admins manage accounts and settings', async t => {
  const users = {'管理员甲': 'synthetic-key-1', '操作员乙': 'synthetic-key-2'};
  const w = await start(t, {users, roles: {'操作员乙': 'operator'}});
  const as = async name => { w.setCookie(''); await w.login(name, users[name]); };
  await as('操作员乙');
  assert.match(await (await w.request('/index.html')).text(), /name="workbench-role" content="operator"/);
  assert.notEqual((await w.request('/drafts', {method: 'POST', body: {}})).status, 403, 'terminal-made operators have every permission');
  assert.equal((await w.request('/accounts')).status, 403);
  assert.equal((await w.request('/accounts.html')).status, 302, 'the account page sends operators home');
  assert.equal((await w.request('/model-settings', {method: 'POST', body: {}})).status, 403);
  assert.equal((await w.request('/accounts/invites', {method: 'POST', body: {}})).status, 403, 'operators cannot mint invites');
  await as('管理员甲');
  assert.equal((await w.request('/accounts/perms', {method: 'POST', body: {user: '操作员乙', perms: ['watch']}})).status, 200);
  await as('操作员乙');
  const blocked = await w.request('/drafts', {method: 'POST', body: {}});
  assert.equal(blocked.status, 403, 'the change applies without signing in again');
  assert.match((await blocked.json()).error, /询价报价/);
  assert.equal((await w.request('/rate-books/1/reviews', {method: 'POST', body: {}})).status, 403);
  assert.notEqual((await w.request('/sop-lookup', {method: 'POST', body: {question: '巴西'}})).status, 403, 'lookups stay open');
  assert.notEqual((await w.request('/watches', {method: 'POST', body: {}})).status, 403, 'the granted item still works');
  assert.deepEqual((await (await w.request('/me')).json()).perms, ['watch']);
});

test('an admin manages only the operators from their own invites', async t => {
  const users = {'甲公司管理员': 'synthetic-key-1', '乙公司管理员': 'synthetic-key-2'};
  const w = await start(t, {users});
  const as = async name => { w.setCookie(''); await w.login(name, users[name]); };
  for (const [admin, op] of [['甲公司管理员', '甲的操作员'], ['乙公司管理员', '乙的操作员']]) {
    const {code} = createInvite(w.operatorsFile, admin);
    w.setCookie('');
    assert.equal((await w.request('/register', {method: 'POST', body: {role: 'operator', code, user: op, key: 'synthetic-key-3'}})).status, 200);
  }
  await as('甲公司管理员');
  const list = await (await w.request('/accounts')).json();
  assert.deepEqual(list.operators.map(o => o.name), ['甲的操作员']);
  assert.ok(list.operators.every(o => !('hash' in o) && !('salt' in o)), 'no hashes leave the server');
  assert.equal((await w.request('/accounts/perms', {method: 'POST', body: {user: '乙的操作员', perms: []}})).status, 400, "another admin's operator is off limits");
  assert.equal((await w.request('/accounts/remove', {method: 'POST', body: {user: '乙的操作员'}})).status, 400);
  assert.equal((await w.request('/accounts/remove', {method: 'POST', body: {user: '乙公司管理员'}})).status, 400, 'admins are not removable here');
  const opCookie = await (async () => { w.setCookie(''); await w.login('甲的操作员', 'synthetic-key-3'); return w.cookie(); })();
  await as('甲公司管理员');
  assert.equal((await w.request('/accounts/remove', {method: 'POST', body: {user: '甲的操作员'}})).status, 200);
  w.setCookie(opCookie);
  assert.equal((await w.request('/index.html')).status, 302, 'a removed operator is signed out at once');
  await as('乙公司管理员');
  assert.deepEqual((await (await w.request('/accounts')).json()).operators.map(o => o.name), ['乙的操作员']);
});

test('accounts made before roles count as admins, and changing a key from the terminal keeps role and owner', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-ops-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'operators.json');
  addOperator(file, '老账号', 'synthetic-key-1');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  delete data.users['老账号'].role;
  writeFileSync(file, JSON.stringify(data));
  assert.equal(roleOf(readOperators(file)['老账号']), 'admin');
  const {code} = createInvite(file, '老账号');
  register(file, {role: 'operator', code, name: '操作员乙', key: 'synthetic-key-2'});
  addOperator(file, '操作员乙', 'synthetic-key-3');
  assert.equal(readOperators(file)['操作员乙'].role, 'operator');
  assert.equal(readOperators(file)['操作员乙'].owner, '老账号');
  assert.equal(verifyOperator(file, '操作员乙', 'synthetic-key-3'), '操作员乙');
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

const record = name => JSON.stringify({schema: 1, cases: [{id: name, name}], rules: [], actor: '合成操作员'});

test('case archive keeps the latest copy and a bounded history, named by version', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-archive-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  assert.equal(readArchive(dir), null);
  assert.throws(() => writeArchive(dir, '{"cases":[]}', 0), /不是有效的工作台记录/);
  assert.throws(() => writeArchive(dir, 'not json', 0), /不是有效的工作台记录/);
  assert.throws(() => writeArchive(dir, record('甲'), undefined), /缺少存档版本/);
  const start = Date.UTC(2026, 11, 11);
  for (let i = 0; i < KEEP + 5; i++) assert.equal(writeArchive(dir, record('案例' + i), i, start).version, i + 1, 'same-millisecond saves still get their own version');
  const latest = readArchive(dir);
  assert.equal(latest.version, KEEP + 5);
  assert.equal(JSON.parse(latest.text).cases[0].name, '案例' + (KEEP + 4));
  assert.doesNotMatch(latest.text, /archiveVersion/);
  const history = readdirSync(join(dir, 'history')).sort();
  assert.equal(history.length, KEEP, 'older copies are pruned');
  assert.equal(JSON.parse(readFileSync(join(dir, 'history', history[0]), 'utf8')).cases[0].name, '案例4', 'history files are plain records, importable as backups');
  assert.equal(writeArchive(dir, record('案例' + (KEEP + 4)), KEEP + 5).unchanged, true, 'an identical save adds no version');
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'latest.json')).mode & 0o777, 0o600);
});

test('an older or out-of-order save cannot overwrite a newer archive', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-archive-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeArchive(dir, record('A1'), 0);
  // 浏览器 A 和 B 都从第 1 版开始；B 先存成功，A 晚到的保存被拒
  assert.equal(writeArchive(dir, record('B2'), 1).version, 2);
  assert.throws(() => writeArchive(dir, record('A2'), 1), err => err instanceof ArchiveConflict && err.version === 2);
  // 同一页面的两次保存乱序到达：第二次（base 2）先到，第一次（base 1）晚到被拒
  assert.equal(writeArchive(dir, record('B3'), 2).version, 3);
  assert.throws(() => writeArchive(dir, record('B2-late'), 1), ArchiveConflict);
  assert.equal(JSON.parse(readArchive(dir).text).cases[0].name, 'B3');
});

test('archive rotation only expires program snapshots and preserves manual backups', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-archive-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeArchive(dir, record('初始版本'), 0);
  const history = join(dir, 'history');
  const manual = join(history, '000-人工备份.json');
  writeFileSync(manual, record('转存副本'));
  mkdirSync(join(history, '000-旧记录.json'));
  for (let i = 1; i <= KEEP; i++) writeArchive(dir, record('案例' + i), i);
  assert.equal(readFileSync(manual, 'utf8'), record('转存副本'));
  assert.equal(existsSync(join(history, '00000001.json')), true);
  // A manually replaced file with the same numeric name no longer belongs to the rotation.
  const replaced = join(history, '00000001.json');
  writeFileSync(replaced, record('单独留存'));
  writeArchive(dir, record('后一版'), KEEP + 1);
  writeArchive(dir, record('新一版'), KEEP + 2);
  assert.equal(readFileSync(replaced, 'utf8'), record('单独留存'));
  assert.equal(existsSync(join(history, '00000002.json')), false);
});

test('a colliding manual file is not overwritten when creating history', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-archive-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeArchive(dir, record('上一版'), 0);
  const collision = join(dir, 'history', '00000001.json');
  writeFileSync(collision, record('人工留存'));
  assert.throws(() => writeArchive(dir, record('下一版'), 1), /仍是上一版/);
  assert.equal(readFileSync(collision, 'utf8'), record('人工留存'));
  assert.equal(readArchive(dir).text, record('上一版'));
  // A previous attempt may have finished the history copy but failed before the atomic rename.
  writeFileSync(collision, readFileSync(join(dir, 'latest.json')));
  assert.equal(writeArchive(dir, record('下一版'), 1).version, 2);
});

test('a failed write leaves the previous archive readable', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-archive-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeArchive(dir, record('上一版'), 0);
  // 临时文件的位置被一个目录占住，写盘必然失败
  const blocked = join(dir, 'latest.json.' + process.pid + '.tmp');
  mkdirSync(blocked);
  writeFileSync(join(blocked, 'x'), '手工备份');
  assert.throws(() => writeArchive(dir, record('写不进去'), 1), /仍是上一版/);
  const saved = readArchive(dir);
  assert.equal(saved.version, 1);
  assert.equal(JSON.parse(saved.text).cases[0].name, '上一版');
  assert.equal(readFileSync(join(blocked, 'x'), 'utf8'), '手工备份');
  rmSync(blocked, {recursive: true});
  assert.equal(writeArchive(dir, record('下一版'), 1).version, 2, 'the next save works again');
});

test('signed-in pages share one company archive; stale saves get 409; operators need 询价报价 to save', async t => {
  const w = await start(t, {users: {'管理员甲': 'synthetic-key-1', '操作员乙': 'synthetic-key-2'}, roles: {'操作员乙': 'operator'}});
  assert.equal((await w.request('/case-archive')).status, 401, 'signed-out requests are refused');
  await w.login('管理员甲', 'synthetic-key-1');
  assert.equal((await w.request('/case-archive')).status, 404, 'nothing archived yet');
  const first = await w.request('/case-archive', {method: 'POST', body: {base: 0, text: record('合成案例一')}});
  assert.deepEqual([first.status, (await first.json()).version], [200, 1]);
  const saved = await (await w.request('/case-archive')).json();
  assert.equal(JSON.parse(saved.text).cases[0].name, '合成案例一');
  assert.equal(saved.version, 1);
  assert.ok(Date.parse(saved.savedAt));
  assert.equal((await w.request('/case-archive', {method: 'POST', body: {base: 1, text: '{"schema":2}'}})).status, 400);
  const stale = await w.request('/case-archive', {method: 'POST', body: {base: 0, text: record('旧的')}});
  assert.deepEqual([stale.status, (await stale.json()).version], [409, 1]);

  await w.request('/logout', {method: 'POST', body: {}});
  await w.login('操作员乙', 'synthetic-key-2');
  assert.equal(JSON.parse((await (await w.request('/case-archive')).json()).text).cases[0].name, '合成案例一', 'one archive for the whole company');
  assert.equal((await w.request('/case-archive', {method: 'POST', body: {base: 1, text: record('合成案例二')}})).status, 200);
  setPerms(w.operatorsFile, '管理员甲', '操作员乙', ['watch']);
  assert.equal((await w.request('/case-archive', {method: 'POST', body: {base: 2, text: record('合成案例三')}})).status, 403);
  assert.equal(JSON.parse((await (await w.request('/case-archive')).json()).text).cases[0].name, '合成案例二', 'reading stays open');
});
