// Competition demo (demo-v2): the workbench on the synthetic demo rate store, never the real one.
//   npm run workbench:demo            build ~/FreightPilot-demo/rates.db if missing, then start
//   npm run workbench:demo -- --reset  rebuild it first (dates are relative to today)
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {storePython} from './rate-store-client.mjs';

const directory = process.env.FREIGHT_DEMO_DIR || join(homedir(), 'FreightPilot-demo');
const rateDb = join(directory, 'rates.db');
process.env.FP_WORKBENCH_DB ||= join(directory, 'workbench-approvals.db');
process.env.FREIGHT_PORT ||= '4188';

execFileSync(storePython, [fileURLToPath(new URL('../demo_rates.py', import.meta.url)), '--db', rateDb,
  ...(process.argv.includes('--reset') ? ['--reset'] : [])], {stdio: 'inherit', env: {...process.env, PYTHONUTF8: '1'}});
const {startWorkbench} = await import('./workbench.mjs');
const server = startWorkbench({rateDb, trackingFile: join(directory, 'tracking.json')});
server.once('listening', () => console.log('演示工作台（合成运价） http://127.0.0.1:' + server.address().port));
