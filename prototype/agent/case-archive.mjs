// 工作台案例存档。
// 询价案例、订单和规则平时存在浏览器的本地存储里（app.js 的 freightpilot-workbench-v1）。
// 浏览器存储会丢：清缓存、换浏览器、Safari 清理长期没访问的网站数据。
// 所以每次保存后，页面再交一份给工作台服务，存到本机磁盘：
//   latest.json：最新一份
//   history/：之前的版本，保留最近 KEEP 份，存错了可以手工找回
// 打开工作台时，如果浏览器里没有记录，就从 latest.json 恢复。
// 文件内容就是工作台记录本身，和「导出备份」一样，可以直接在首页「本机数据」里导入。
// 默认目录在 ~/FreightPilot-private/workbench/cases，不进仓库。
import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

export const defaultArchiveDir = join(homedir(), 'FreightPilot-private', 'workbench', 'cases');
export const KEEP = 30;
// 一份存档的上限。localStorage 本身一般只有 5 MB 左右。
export const MAX_BYTES = 8 * 1024 * 1024;

const latestFile = dir => join(dir, 'latest.json');

export function readArchive(dir) {
  let text, savedAt;
  try {text = readFileSync(latestFile(dir), 'utf8'); savedAt = statSync(latestFile(dir)).mtime.toISOString();}
  catch (error) {if (error.code === 'ENOENT') return null; throw Error('本机存档读不出来：' + error.message);}
  return {savedAt, text};
}

export function writeArchive(dir, text, now = Date.now()) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw Error('存档内容无效或过大');
  let state;
  try {state = JSON.parse(text);} catch {throw Error('存档内容不是有效的工作台记录');}
  if (state?.schema !== 1 || !Array.isArray(state.cases)) throw Error('存档内容不是有效的工作台记录');
  const latest = latestFile(dir), history = join(dir, 'history');
  mkdirSync(history, {recursive: true, mode: 0o700});
  const savedAt = new Date(now).toISOString();
  if (existsSync(latest)) {
    const before = readArchive(dir);
    if (before.text === JSON.stringify(state)) return {savedAt: before.savedAt, unchanged: true};
    renameSync(latest, join(history, before.savedAt.replace(/[:.]/g, '-') + '.json'));
    const old = readdirSync(history).filter(name => name.endsWith('.json')).sort();
    for (const name of old.slice(0, Math.max(0, old.length - KEEP))) rmSync(join(history, name));
  }
  const temp = latest + '.' + process.pid + '.tmp';
  writeFileSync(temp, JSON.stringify(state), {mode: 0o600});
  utimesSync(temp, new Date(now), new Date(now));
  renameSync(temp, latest);
  return {savedAt};
}
