// Everything the demo writes or reads stays in its own directory (Pachat #1279, #1292):
// approvals, model settings, tracking settings and sign-in accounts. Outside values for the
// approval database or model file are overridden, not reused, and the model must be on this machine.
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve, sep} from 'node:path';

function checkLocation(path) {
  if (path.toLowerCase().split(sep).some(part => ['freightpilot-private', '.freightpilot'].includes(part)))
    throw Error('演示目录不能放在 FreightPilot-private 或 .freightpilot 里：' + path);
}

export function demoDirectory(env = process.env) {
  const directory = resolve(env.FREIGHT_DEMO_DIR || join(homedir(), 'FreightPilot-demo'));
  checkLocation(directory);
  // The destination may not exist yet, but a parent can already point into the private store.
  let parent = directory;
  while (!lstatSync(parent, {throwIfNoEntry: false}) && parent !== dirname(parent)) parent = dirname(parent);
  if (parent === directory && lstatSync(directory).isSymbolicLink()) throw Error('演示目录不能是链接：' + directory);
  checkLocation(realpathSync(parent));
  return directory;
}

const demoBooks = [
  ['DEMO-AIR-AGENT-B', 'DEMO-TPL-AGENT-B', '合成空运报价-代理B.xlsx'],
  ['DEMO-AIR-PREV', 'DEMO-TPL-PREV', '合成空运报价-上季.xlsx'],
  ['DEMO-CURR', 'DEMO-TPL-CURR', '合成报价-本季.xlsx'],
];

function checkLinks(directory) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const entry = lstatSync(path);
    if (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1))
      throw Error('演示数据不能使用链接或特殊文件：' + path);
    if (entry.isDirectory() && ['cases', 'history'].includes(name.toLowerCase())) checkLinks(path);
  }
}

function hasDemoStore(directory, python) {
  if (!existsSync(directory)) return false;
  const files = readdirSync(directory).filter(name => !['.DS_Store', 'Thumbs.db'].includes(name));
  if (!files.length) return false;
  const unknown = Error('无法确认是合成演示库，已停止。请将 FREIGHT_DEMO_DIR 指向一个空目录或已有的演示目录。');
  if (!files.includes('rates.db')) throw unknown;
  checkLinks(directory);
  if (files.some(name => /^rates\.db-(journal|wal|shm)$/i.test(name)))
    throw Error('演示运价库仍有日志文件，请先退出工作台并检查数据库。');
  // Recognize legacy demo stores by their actual books, never by the folder or database name.
  // Read-only immutable mode prevents SQLite from creating journals or recovering unknown files.
  try {
    const books = execFileSync(python, ['-I', '-c', `
import json, pathlib, sqlite3, sys
uri = pathlib.Path(sys.argv[1]).as_uri() + '?mode=ro&immutable=1'
db = sqlite3.connect(uri, uri=True)
print(json.dumps(db.execute('SELECT DISTINCT book_id, template, file FROM books ORDER BY book_id').fetchall()))
`, join(directory, 'rates.db')], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
    const currentBooks = [...demoBooks, ['DEMO-SEA', 'DEMO-TPL-SEA', '合成宁波桑托斯拼箱.xlsx']];
    const actual = JSON.stringify(JSON.parse(books));
    if (![demoBooks, currentBooks].some(set => actual === JSON.stringify(set))) throw unknown;
  } catch (error) {
    if (error.code === 'ENOENT') throw error;
    throw unknown;
  }
  return true;
}

export function prepareDemoStore(directory, python, reset, build) {
  // Check ordinary starts too. Bootstrapping a user folder would make the next reset look safe.
  if (!hasDemoStore(directory, python) || !reset) {
    build(join(directory, 'rates.db'));
    return;
  }
  // Build in isolation first. Never pass a destructive reset flag to the generator.
  const backup = mkdtempSync(join(directory, '.before-reset-'));
  const fresh = mkdtempSync(join(backup, '.new-'));
  build(join(fresh, 'rates.db'));
  if (!hasDemoStore(fresh, python) || !hasDemoStore(directory, python))
    throw Error('新旧演示库校验未通过，已停止重置。');
  const files = readdirSync(fresh);
  const moves = [];
  function move(from, to) {
    renameSync(from, to);
    moves.push([from, to]);
  }
  try {
    for (const name of [...files, 'cases', 'shipment-watch.json']) {
      const old = join(directory, name);
      if (existsSync(old)) move(old, join(backup, name));
    }
    for (const name of files) move(join(fresh, name), join(directory, name));
  } catch (error) {
    for (const [from, to] of moves.reverse()) renameSync(to, from);
    throw error;
  }
  rmdirSync(fresh);
  return backup;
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
