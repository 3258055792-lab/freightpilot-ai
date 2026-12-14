// Competition demo (demo-v2): the workbench on the synthetic demo rate store, never the real one.
//   npm run workbench:demo            build ~/FreightPilot-demo/rates.db if missing, then start
//   npm run workbench:demo -- --reset  rebuild it first (dates are relative to today)
// Sign-in uses the demo's own account file. The first start creates 演示核对人 with the key in
// FREIGHT_DEMO_KEY, or a random one, and saves the key next to the demo store (synthetic data only).
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {storePython} from './rate-store-client.mjs';
import {addOperator, readOperators, roleOf, verifyOperator} from './operators.mjs';
import {demoDirectory, demoEnvironment, prepareDemoStore} from './demo-env.mjs';
import {shipmentDemoSource} from './shipment-demo-source.mjs';
import {readWatchStore} from './shipment-watch.mjs';

// Never pass the test key to Python or a model subprocess. The ordinary demo stays offline.
const oceanEnabled = process.argv.includes('--ocean');
const testKey = oceanEnabled ? process.env.HAULSENSE_TEST_KEY : undefined;
delete process.env.HAULSENSE_TEST_KEY;
const oceanDemo = oceanEnabled ? (await import('./haulsense-demo.mjs')).makeOceanDemo({key:testKey}) : undefined;
// New competition run: do not reset an older three-book demo or use its login.
const shipmentMode = process.argv.includes('--shipment');
if (shipmentMode) {
  process.env.FREIGHT_DEMO_DIR ||= join(homedir(), 'FreightPilot-shipment-demo');
  process.env.FREIGHT_DEMO_STEP_SECONDS ||= '5';
  process.env.FREIGHT_DEMO_WATCH_SECONDS ||= '2';
  process.env.FREIGHT_PORT ||= '4196';
}
const directory = demoDirectory();
const {rateDb, operatorsFile, keyFile} = demoEnvironment(directory);

const backup = prepareDemoStore(directory, storePython, process.argv.includes('--reset'), db => {
  execFileSync(storePython, [fileURLToPath(new URL('../demo_rates.py', import.meta.url)), '--db', db],
    {stdio: 'inherit', env: {...process.env, PYTHONUTF8: '1'}});
});
if (backup) console.log('重置前的合成运价、案例和监控记录已移至：' + backup);
const demoUser = '演示核对人';
if (!Object.keys(readOperators(operatorsFile)).length || process.env.FREIGHT_DEMO_KEY) {
  const key = process.env.FREIGHT_DEMO_KEY || randomBytes(4).toString('hex');
  addOperator(operatorsFile, demoUser, key);
  writeFileSync(keyFile, demoUser + '\n' + key + '\n', {mode: 0o600});
}
// 已有目录可能修改过账号或口令。只提示仍能使用的默认管理员，不改动已有角色。
const [savedUser, savedKey] = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').split(/\r?\n/) : [];
const demoAdmin = savedUser === demoUser && verifyOperator(operatorsFile, demoUser, savedKey)
  && roleOf(readOperators(operatorsFile)[demoUser]) === 'admin' ? demoUser : undefined;
const {startWorkbench} = await import('./workbench.mjs');
// 箱货跟踪含原始合成样例及 DEMO-WATCH-001…005，监控每 10 秒查一次。
const watchFile = join(directory, 'shipment-watch.json');
const startTimes = {};
for (const watch of readWatchStore(watchFile).watches) {
  const created = Date.parse(watch.createdAt);
  if ((watch.status === 'active' || watch.synthetic) && !(watch.bill in startTimes)) startTimes[watch.bill] = created;
}
// 重置时旧案例和监控记录已随原运价一起备份。
const archiveDir = join(directory, 'cases');
const server = startWorkbench({oceanDemo, rateDb, operatorsFile, demoLogin: {admin: demoAdmin}, trackingSource: shipmentDemoSource({startTimes}), watchFile, archiveDir,
  watchSeconds: Number(process.env.FREIGHT_DEMO_WATCH_SECONDS) || 10});
server.once('listening', () => {
  console.log('演示工作台（合成运价） http://127.0.0.1:' + server.address().port);
  if (demoAdmin) console.log('演示账号：' + demoAdmin + '（管理员）　口令：' + savedKey);
  else console.log('请使用此演示目录已有的合成账号及对应角色登录。');
});
