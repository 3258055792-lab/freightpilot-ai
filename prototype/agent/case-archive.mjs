// 工作台案例存档（一家公司共用一套：登录的人都能读，管理员和有「询价报价」授权的操作员能存）。
// 询价案例、订单和规则平时存在浏览器的本地存储里（app.js 的 freightpilot-workbench-v1）。
// 浏览器存储会丢：清缓存、换浏览器、Safari 清理长期没访问的网站数据。
// 所以每次保存后，页面再交一份给工作台服务，存到本机磁盘：
//   latest.json：最新一份
//   history/：之前的版本，按版本号命名，保留最近 KEEP 份，存错了可以手工找回
// 打开工作台时，如果浏览器里没有记录，就从 latest.json 恢复（只读，不回写）。
// 文件内容就是工作台记录本身，多一个 archiveVersion 字段，可以直接在首页「本机数据」里导入。
//
// 版本号防止旧的覆盖新的：页面保存时带上它上次看到的版本（base），
// 和存档当前版本不一致就拒绝（ArchiveConflict），不管是请求乱序到达，还是另一个浏览器先存了。
// 写入顺序：先写好临时文件，再把旧的最新一份复制进历史，最后原子替换；任何一步失败，latest.json 都还是上一版。
// 默认目录在 ~/FreightPilot-private/workbench/cases，不进仓库。
import {closeSync, constants, copyFileSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

export const defaultArchiveDir = join(homedir(), 'FreightPilot-private', 'workbench', 'cases');
export const KEEP = 30;
// 一份存档的上限。localStorage 本身一般只有 5 MB 左右。
export const MAX_BYTES = 8 * 1024 * 1024;

export class ArchiveConflict extends Error {
  constructor(version) {
    super('存档已经被另一处更新（现在是第 ' + version + ' 版），这次保存没有存进去。');
    this.version = version;
  }
}

const latestFile = dir => join(dir, 'latest.json');
const versionFile = version => String(version).padStart(8, '0') + '.json';

function saveHistory(latest, destination) {
  try {
    copyFileSync(latest, destination, constants.COPYFILE_EXCL);
  } catch (error) {
    // 上次可能已复制成功，但在替换 latest 前中断。只有同一份快照能复用。
    if (error.code !== 'EEXIST') throw error;
    if (!readFileSync(latest).equals(readFileSync(destination))) {
      throw Error('历史存档已有同名文件，请先核对并移走该文件');
    }
  }
}

function pruneHistory(history, current) {
  if (current <= KEEP) return;
  for (const entry of readdirSync(history, {withFileTypes: true})) {
    if (!entry.isFile()) continue;
    const version = Number.parseInt(entry.name, 10);
    if (entry.name !== versionFile(version) || version < 1 || version > current - KEEP) continue;
    const path = join(history, entry.name);
    // 手工备份即使恰好使用数字文件名，也不应计入轮替。
    try {
      const snapshot = parseRecord(readFileSync(path, 'utf8'));
      if (snapshot.archiveVersion === version) rmSync(path);
    } catch {
      // 无法确认内容或无法清理时保留文件，下一次保存再检查。
    }
  }
}

function parseRecord(text) {
  let state;
  try {state = JSON.parse(text);} catch {throw Error('存档内容不是有效的工作台记录');}
  if (state?.schema !== 1 || !Array.isArray(state.cases)) throw Error('存档内容不是有效的工作台记录');
  return state;
}

// 返回 {version, savedAt, text}；text 不含 archiveVersion。还没有存档时返回 null。
export function readArchive(dir) {
  let raw, savedAt;
  try {raw = readFileSync(latestFile(dir), 'utf8'); savedAt = statSync(latestFile(dir)).mtime.toISOString();}
  catch (error) {if (error.code === 'ENOENT') return null; throw Error('本机存档读不出来：' + error.message);}
  const {archiveVersion, ...state} = JSON.parse(raw);
  return {version: Number(archiveVersion) || 0, savedAt, text: JSON.stringify(state)};
}

// 同一个服务进程里的写入都是同步的，不会交错；不同进程不应共用一个目录。
export function writeArchive(dir, text, base, now = Date.now()) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw Error('存档内容无效或过大');
  if (!Number.isInteger(base) || base < 0) throw Error('缺少存档版本');
  const {archiveVersion: ignored, ...state} = parseRecord(text);
  const before = readArchive(dir);
  const current = before?.version || 0;
  if (base !== current) throw new ArchiveConflict(current);
  if (before && before.text === JSON.stringify(state)) return {version: current, savedAt: before.savedAt, unchanged: true};
  const latest = latestFile(dir), history = join(dir, 'history');
  mkdirSync(history, {recursive: true, mode: 0o700});
  const version = current + 1;
  const temp = latest + '.' + process.pid + '.tmp';
  let created = false;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify({...state, archiveVersion: version}));
    } finally {
      closeSync(fd);
    }
    utimesSync(temp, new Date(now), new Date(now));
    if (before) saveHistory(latest, join(history, versionFile(current)));
    renameSync(temp, latest);
  } catch (error) {
    if (created) rmSync(temp, {force: true});
    throw Error('存档写入失败，本机存档仍是上一版：' + error.message);
  }
  // 原子替换已完成。清理历史失败不应让客户端把已保存的版本当成写入失败。
  try {pruneHistory(history, current);} catch {}
  return {version, savedAt: new Date(now).toISOString()};
}
