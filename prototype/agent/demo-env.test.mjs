import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {demoDirectory, demoEnvironment, prepareDemoStore} from './demo-env.mjs';

const python = process.env.FREIGHT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function syntheticStore(db) {
  execFileSync(python, ['-I', '-c', `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute('CREATE TABLE books(book_id, template, file)')
db.executemany('INSERT INTO books VALUES(?,?,?)', [
  ('DEMO-AIR-PREV', 'DEMO-TPL-PREV', '合成空运报价-上季.xlsx'),
  ('DEMO-CURR', 'DEMO-TPL-CURR', '合成报价-本季.xlsx'),
  ('DEMO-AIR-AGENT-B', 'DEMO-TPL-AGENT-B', '合成空运报价-代理B.xlsx')])
db.commit()
`, db]);
}

const keys = ['HOME', 'USERPROFILE', 'FP_WORKBENCH_DB', 'FREIGHT_MODEL_FILE', 'FREIGHT_MODEL_LOCAL_ONLY',
  'FREIGHT_MODEL_URL', 'FREIGHT_PORT'];

function sandbox(t) {
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const root = mkdtempSync(join(tmpdir(), 'fp-demo-env-'));
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, {recursive: true, force: true});
  });
  // The everyday settings point at a fake external endpoint; the marker must never be used or changed.
  const home = join(root, 'home');
  mkdirSync(join(home, '.freightpilot'), {recursive: true});
  const everyday = join(home, '.freightpilot', 'model.json');
  writeFileSync(everyday, JSON.stringify({mode: 'external', baseUrl: 'https://model.invalid/v1', model: 'marker', apiKey: 'k'}));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const digest = () => createHash('sha256').update(readFileSync(everyday)).digest('hex');
  return {root, everyday, digest, before: digest()};
}

test('the demo overrides outside approval and model paths with its own directory', t => {
  const {root} = sandbox(t);
  const env = {FP_WORKBENCH_DB: '/elsewhere/real-approvals.db', FREIGHT_MODEL_FILE: '/elsewhere/model.json'};
  const paths = demoEnvironment(join(root, 'demo'), env);
  assert.equal(env.FP_WORKBENCH_DB, join(root, 'demo', 'workbench-approvals.db'));
  assert.equal(env.FREIGHT_MODEL_FILE, join(root, 'demo', 'model.json'));
  assert.equal(env.FREIGHT_MODEL_LOCAL_ONLY, '1');
  assert.equal(paths.rateDb, join(root, 'demo', 'rates.db'));
  assert.equal(paths.trackingFile, join(root, 'demo', 'tracking.json'));
});

test('the demo directory may not be the private store or the everyday settings folder', () => {
  for (const bad of [join('/Users', 'x', 'FreightPilot-private', 'demo'), join('/Users', 'x', '.freightpilot')]) {
    assert.throws(() => demoDirectory({FREIGHT_DEMO_DIR: bad}), /不能放在/);
  }
  assert.match(demoDirectory({FREIGHT_DEMO_DIR: join(tmpdir(), 'fp-demo')}), /fp-demo$/);
});

test('a directory alias and an aliased private parent cannot evade the demo boundary', t => {
  const {root, before, digest} = sandbox(t);
  const alias = join(root, 'alias');
  symlinkSync(join(root, 'home', '.freightpilot'), alias, 'junction');
  assert.throws(() => demoDirectory({FREIGHT_DEMO_DIR: alias}), /链接|不能放在/);
  assert.throws(() => demoDirectory({FREIGHT_DEMO_DIR: join(alias, 'not-created')}), /不能放在/);
  assert.throws(() => demoDirectory({FREIGHT_DEMO_DIR: join(root, 'FREIGHTPILOT-PRIVATE')}), /不能放在/);
  assert.equal(existsSync(join(alias, 'not-created')), false);
  assert.equal(digest(), before);
});

test('both start and reset refuse a non-demo directory before touching cases or an unknown SQLite file', t => {
  const {root} = sandbox(t);
  const directory = join(root, 'custom');
  const rates = join(directory, 'rates.db');
  const manual = join(directory, 'cases', 'manual.txt');
  const watch = join(directory, 'shipment-watch.json');
  mkdirSync(join(directory, 'cases'), {recursive: true});
  writeFileSync(manual, 'keep');
  writeFileSync(watch, 'keep');
  for (const reset of [false, true])
    assert.throws(() => prepareDemoStore(directory, python, reset, assert.fail), /无法确认/);
  assert.equal(existsSync(rates), false);
  execFileSync(python, ['-I', '-c', 'import sqlite3, sys; sqlite3.connect(sys.argv[1]).execute("CREATE TABLE marker(v)")', rates]);
  const before = readFileSync(rates);
  for (const reset of [false, true])
    assert.throws(() => prepareDemoStore(directory, python, reset, assert.fail), /无法确认/);
  assert.deepEqual(readFileSync(rates), before);
  assert.equal(readFileSync(manual, 'utf8'), 'keep');
  assert.equal(readFileSync(watch, 'utf8'), 'keep');
  assert.deepEqual(readdirSync(directory).sort(), ['cases', 'rates.db', 'shipment-watch.json']);
});

test('existing demo metadata cannot authorize a mixed rate store, linked settings or linked case history', t => {
  const {root, everyday, before, digest} = sandbox(t);
  const directory = join(root, 'demo');
  const rates = join(directory, 'rates.db');
  mkdirSync(join(directory, 'cases'), {recursive: true});
  syntheticStore(rates);
  linkSync(everyday, join(directory, 'model.json'));
  assert.throws(() => prepareDemoStore(directory, python, true, assert.fail), /链接/);
  rmSync(join(directory, 'model.json'));
  symlinkSync(join(root, 'home'), join(directory, 'cases', 'history'), 'junction');
  assert.throws(() => prepareDemoStore(directory, python, false, assert.fail), /链接/);
  rmSync(join(directory, 'cases', 'history'));
  execFileSync(python, ['-I', '-c', `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("INSERT INTO books VALUES('other', 'other', 'other.xlsx')")
db.commit()
`, rates]);
  assert.throws(() => prepareDemoStore(directory, python, true, assert.fail), /无法确认/);
  assert.equal(digest(), before);
});

test('a failed rebuild leaves the original store live; a valid reset keeps the previous rates, watch and cases together', t => {
  const {root} = sandbox(t);
  const directory = join(root, 'demo');
  const rates = join(directory, 'rates.db');
  const manual = join('cases', 'manual.txt');
  mkdirSync(directory);
  prepareDemoStore(directory, python, true, syntheticStore);
  mkdirSync(join(directory, 'cases'));
  writeFileSync(join(directory, manual), 'keep');
  writeFileSync(join(directory, 'shipment-watch.json'), 'watch');
  writeFileSync(join(directory, 'operators.json'), 'accounts');
  const before = readFileSync(rates);
  assert.throws(() => prepareDemoStore(directory, python, true, () => { throw Error('build failed'); }), /build failed/);
  assert.throws(() => prepareDemoStore(directory, python, true, () => {}), /校验/);
  assert.deepEqual(readFileSync(rates), before);
  assert.equal(readFileSync(join(directory, manual), 'utf8'), 'keep');
  const backup = prepareDemoStore(directory, python, true, syntheticStore);
  assert.deepEqual(readFileSync(join(backup, 'rates.db')), before);
  assert.equal(readFileSync(join(backup, manual), 'utf8'), 'keep');
  assert.equal(readFileSync(join(backup, 'shipment-watch.json'), 'utf8'), 'watch');
  assert.equal(existsSync(join(directory, 'cases')), false);
  assert.equal(existsSync(join(directory, 'shipment-watch.json')), false);
  assert.equal(readFileSync(join(directory, 'operators.json'), 'utf8'), 'accounts');
  prepareDemoStore(directory, python, false, db => assert.equal(db, rates));
});

test('in the demo the model stays on this machine and everyday settings are untouched', async t => {
  const {root, digest, before} = sandbox(t);
  const directory = join(root, 'demo');
  demoEnvironment(directory);
  const {settings, saveSettings, requestModel} = await import('./model-settings.mjs?demo-env');

  // No demo file yet: the default is the local endpoint, not the everyday external one.
  assert.equal(settings().baseUrl, 'http://127.0.0.1:1234/v1');
  assert.throws(() => saveSettings({mode: 'external', baseUrl: 'https://model.invalid/v1', model: 'm'}), /只允许本机/);
  assert.throws(() => saveSettings({mode: 'local', baseUrl: 'http://192.0.2.1:1234/v1', model: 'm'}), /只允许本机/);
  assert.equal(existsSync(join(directory, 'model.json')), false);

  saveSettings({mode: 'local', baseUrl: 'http://127.0.0.1:1234/v1', model: 'demo-model'});
  assert.equal(JSON.parse(readFileSync(join(directory, 'model.json'), 'utf8')).model, 'demo-model');

  // A request built from an external setting is refused before anything is sent.
  let calls = 0;
  await assert.rejects(requestModel({mode: 'external', baseUrl: 'https://model.invalid/v1', model: 'm'}, {},
    async () => { calls += 1; }), /只允许本机/);
  assert.equal(calls, 0);
  process.env.FREIGHT_MODEL_URL = 'https://model.invalid/v1';
  rmSync(join(directory, 'model.json'));
  assert.throws(() => settings(), /只允许本机/);

  assert.equal(digest(), before);
});

test('the old tracking flag stops before starting a daily workbench', t => {
  const {root} = sandbox(t);
  const script = fileURLToPath(new URL('./workbench.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--tracking-demo'], {
    timeout: 10000, encoding: 'utf8', env: {...process.env, FREIGHT_PORT: '0',
      FREIGHT_DEMO_DIR: join(root, 'demo'), FREIGHT_WATCH_FILE: join(root, 'watch.json'),
      FREIGHT_OPERATORS: join(root, 'operators.json'), FREIGHT_CASE_ARCHIVE: join(root, 'cases'),
      FREIGHT_RATE_DB: join(root, 'rates.db'), FP_WORKBENCH_DB: join(root, 'approvals.db')},
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /npm run workbench:demo/);
  assert.doesNotMatch(result.stdout, /http:\/\//);
  assert.deepEqual(readdirSync(root), ['home']);
});

test('both npm demo commands isolate login and watches and still serve the legacy shipment', async t => {
  const {root, everyday, digest, before} = sandbox(t);
  const {scripts} = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url)));
  assert.equal(scripts['workbench:tracking-demo'], scripts['workbench:demo']);
  assert.equal(scripts['workbench:demo'], 'node prototype/agent/demo.mjs');
  const demo = join(root, 'demo'), daily = join(root, 'daily');
  const script = fileURLToPath(new URL('./demo.mjs', import.meta.url));
  const env = {...process.env, FREIGHT_PORT: '0', FREIGHT_DEMO_DIR: demo, FREIGHT_DEMO_KEY: '',
    FREIGHT_DEMO_WATCH_SECONDS: '60', FREIGHT_WATCH_FILE: join(daily, 'watch.json'),
    FREIGHT_OPERATORS: join(daily, 'operators.json'), FREIGHT_CASE_ARCHIVE: join(daily, 'cases'),
    FREIGHT_RATE_DB: join(daily, 'rates.db'), FP_WORKBENCH_DB: join(daily, 'approvals.db'),
    FREIGHT_MODEL_FILE: everyday};
  async function run(check) {
    const child = spawn(process.execPath, [script], {env, timeout: 60000, stdio: ['ignore', 'pipe', 'inherit']});
    try {
      for await (const line of createInterface({input: child.stdout})) {
        const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (origin) return await check(origin);
      }
      assert.fail('demo failed to start');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'exit');
        child.kill();
        await closed;
      }
    }
  }
  const keyFile = join(demo, 'demo-login.txt');
  await run(async origin => {
    const [user, key] = readFileSync(keyFile, 'utf8').split('\n');
    assert.equal(user, '演示核对人');
    assert.ok(key);
    let cookie = '';
    const request = (path, body) => fetch(origin + path, {
      method: body ? 'POST' : 'GET', headers: {origin, cookie, 'Content-Type': 'application/json'},
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const path of ['/login', '/register']) {
      const html = await (await request(path)).text();
      assert.match(html, /<meta name="local-mode" content="demo">/);
      assert.match(html, /<meta name="demo-admin" content="演示核对人">/);
      assert.ok(!html.includes(key), 'a login page cannot contain the generated key');
    }
    const login = await request('/login', {user, key, role: 'admin'});
    assert.equal(login.status, 200);
    cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await login.json()).role, 'admin');
    const tracking = await (await request('/tracking.html')).text();
    assert.match(tracking, /data-demo-bill="DEMO-FP03-001"/);
    assert.match(tracking, /DEMO-WATCH-005/);
    const legacy = await (await request('/container-tracking', {bill: 'DEMO-FP03-001'})).json();
    assert.deepEqual(legacy.orders[0].milestones.at(-1), {label: '装船', marked: false});
    assert.equal((await request('/watches', {bill: 'DEMO-WATCH-003'})).status, 201);
    assert.ok(existsSync(join(demo, 'shipment-watch.json')));
  });
  // An old key file must not trigger an unusable preset or change the saved role.
  writeFileSync(keyFile, '演示核对人\nstale-demo-key\n');
  await run(async origin => {
    const html = await (await fetch(origin + '/login')).text();
    assert.match(html, /<meta name="local-mode" content="demo">/);
    assert.doesNotMatch(html, /<meta name="demo-admin"|stale-demo-key/);
  });
  assert.equal(existsSync(daily), false);
  assert.equal(digest(), before);
});

test('local pilot isolates model settings and disables remote tracking and browser connections',async t=>{
  const {addOperator}=await import('./operators.mjs');
  const dir=mkdtempSync(join(tmpdir(),'fp-local-pilot-'));
  const operators=join(dir,'operators.json'),everyday=join(dir,'model.json'),pilot=join(dir,'pilot.json');
  const marker='unreadable everyday configuration';
  writeFileSync(everyday,marker);
  addOperator(operators,'试用员','synthetic-key-1','admin');
  const child=spawn(process.execPath,[fileURLToPath(new URL('./workbench.mjs',import.meta.url)),'--local-pilot'],{
    env:{...process.env,FREIGHT_OPERATORS:operators,FREIGHT_PORT:'0',FREIGHT_MODEL_FILE:everyday,
      FREIGHT_PILOT_MODEL_FILE:pilot,FREIGHT_MODEL_URL:'http://127.0.0.1:9/v1',FREIGHT_RATE_DB:join(dir,'rates.db'),
      FREIGHT_CASE_ARCHIVE:join(dir,'cases'),FREIGHT_WATCH_FILE:join(dir,'watch.json')},
    stdio:['ignore','pipe','inherit'],
  });
  t.after(async()=>{
    if(child.exitCode===null && child.signalCode===null){
      const closed=once(child,'exit'); child.kill(); await closed;
    }
    rmSync(dir,{recursive:true,force:true});
  });
  const lines=createInterface({input:child.stdout});
  const first=await lines[Symbol.asyncIterator]().next();
  const origin=first.value.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  let cookie='';
  const request=(path,body)=>fetch(origin+path,{
    method:body?'POST':'GET',headers:{origin,cookie,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined,
  });
  for(const path of ['/login?demo=1','/register']){
    assert.doesNotMatch(await (await request(path)).text(), /<meta name="(?:local-mode|demo-admin)"|演示核对人/);
  }
  const login=await request('/login',{user:'试用员',key:'synthetic-key-1'});
  assert.equal(login.status,200);
  cookie=login.headers.get('set-cookie').split(';')[0];
  const page=await request('/fx.html');
  assert.match(page.headers.get('content-security-policy'),/connect-src 'self'/);
  assert.match(await page.text(),/name="local-mode" content="pilot"/);
  assert.equal((await (await request('/model-settings')).json()).mode,'local');
  const outside={mode:'external',baseUrl:'https://example.invalid/v1',model:'marker'};
  assert.equal((await request('/model-settings',outside)).status,400);
  assert.equal((await request('/model-probe',outside)).status,400);
  assert.equal((await request('/tracking-settings')).status,404);
  assert.equal((await request('/tracking-probe',{})).status,404);
  assert.equal((await request('/watches')).status,404);
  assert.equal((await request('/container-tracking',{bill:'DEMO-WATCH-001'})).status,503);
  assert.equal(readFileSync(everyday,'utf8'),marker);
  assert.equal(existsSync(pilot),false);
  assert.equal(existsSync(join(dir,'watch.json')),false);
});
