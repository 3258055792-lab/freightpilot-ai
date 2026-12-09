import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {projectPython} from '../harness/freight-plugin.mjs';

const systemPython = process.platform === 'win32' ? 'python' : 'python3';
export const storePython = process.env.FREIGHT_PYTHON || (existsSync(projectPython) ? projectPython : systemPython);

// The local rate store answers one JSON request on stdin; real prices never leave this machine.
// Resolves to {http_status, body}.
export function rateStore(request, rateDb, signal) {
  const args = [fileURLToPath(new URL('../rate_store.py', import.meta.url)), 'api'];
  if (rateDb) args.push('--db', rateDb);
  return new Promise((resolve, reject) => {
    const child = execFile(storePython, args,
      {timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: {...process.env, PYTHONUTF8: '1'}, ...(signal ? {signal} : {})},
      (err, out) => {
        if (err) return reject(Error('本机运价库暂不可用'));
        try { resolve(JSON.parse(out)); } catch { reject(Error('本机运价库返回了无效数据')); }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}
