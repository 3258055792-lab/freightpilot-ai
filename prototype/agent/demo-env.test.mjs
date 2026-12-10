import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoDirectory, demoEnvironment} from './demo-env.mjs';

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
