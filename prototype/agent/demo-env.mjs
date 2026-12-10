// Everything the demo writes or reads stays in its own directory (Pachat #1279, #1292):
// approvals, model settings, tracking settings and sign-in accounts. Outside values for the
// approval database or model file are overridden, not reused, and the model must be on this machine.
import {homedir} from 'node:os';
import {join, resolve, sep} from 'node:path';

export function demoDirectory(env = process.env) {
  const directory = resolve(env.FREIGHT_DEMO_DIR || join(homedir(), 'FreightPilot-demo'));
  const parts = directory.split(sep);
  if (parts.includes('FreightPilot-private') || parts.includes('.freightpilot'))
    throw Error('演示目录不能放在 FreightPilot-private 或 .freightpilot 里：' + directory);
  return directory;
}

export function demoEnvironment(directory, env = process.env) {
  env.FP_WORKBENCH_DB = join(directory, 'workbench-approvals.db');
  env.FREIGHT_MODEL_FILE = join(directory, 'model.json');
  env.FREIGHT_MODEL_LOCAL_ONLY = '1';
  env.FREIGHT_PORT ||= '4188';
  return {
    rateDb: join(directory, 'rates.db'),
    trackingFile: join(directory, 'tracking.json'),
    operatorsFile: join(directory, 'operators.json'),
    keyFile: join(directory, 'demo-login.txt'),
  };
}
