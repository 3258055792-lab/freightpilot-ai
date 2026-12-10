// Competition demo (demo-v2): the workbench on the synthetic demo rate store, never the real one.
//   npm run workbench:demo            build ~/FreightPilot-demo/rates.db if missing, then start
//   npm run workbench:demo -- --reset  rebuild it first (dates are relative to today)
// Sign-in uses the demo's own account file. The first start creates 演示核对人 with the key in
// FREIGHT_DEMO_KEY, or a random one, and saves the key next to the demo store (synthetic data only).
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {storePython} from './rate-store-client.mjs';
import {addOperator, readOperators} from './operators.mjs';

const directory = process.env.FREIGHT_DEMO_DIR || join(homedir(), 'FreightPilot-demo');
const rateDb = join(directory, 'rates.db');
process.env.FP_WORKBENCH_DB ||= join(directory, 'workbench-approvals.db');
process.env.FREIGHT_PORT ||= '4188';

execFileSync(storePython, [fileURLToPath(new URL('../demo_rates.py', import.meta.url)), '--db', rateDb,
  ...(process.argv.includes('--reset') ? ['--reset'] : [])], {stdio: 'inherit', env: {...process.env, PYTHONUTF8: '1'}});
const operatorsFile = join(directory, 'operators.json');
const keyFile = join(directory, 'demo-login.txt');
const demoUser = '演示核对人';
if (!Object.keys(readOperators(operatorsFile)).length || process.env.FREIGHT_DEMO_KEY) {
  const key = process.env.FREIGHT_DEMO_KEY || randomBytes(4).toString('hex');
  addOperator(operatorsFile, demoUser, key);
  writeFileSync(keyFile, demoUser + '\n' + key + '\n', {mode: 0o600});
}
const {startWorkbench} = await import('./workbench.mjs');
const server = startWorkbench({rateDb, trackingFile: join(directory, 'tracking.json'), operatorsFile});
server.once('listening', () => {
  console.log('演示工作台（合成运价） http://127.0.0.1:' + server.address().port);
  if (existsSync(keyFile)) {
    const [user, key] = readFileSync(keyFile, 'utf8').split('\n');
    console.log('演示账号：' + user + '　口令：' + key);
  }
});
