// 工作台的本机账号：用户名 + 口令。口令只存 scrypt 散列和盐，文件只给本机用户读写。
// 账号文件默认在 ~/FreightPilot-private/workbench/operators.json，不进仓库。
//   npm run workbench:user -- add 名字      新建账号或改口令（终端里输入两次口令）
//   npm run workbench:user -- list          列出账号
//   npm run workbench:user -- remove 名字   删除账号
import {randomBytes, scryptSync, timingSafeEqual} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';

export const defaultOperatorsFile = join(homedir(), 'FreightPilot-private', 'workbench', 'operators.json');
const KEYLEN = 32;
const MIN_KEY = 6;

export function cleanName(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value || value.length > 32 || /[\u0000-\u001f<>"'&]/.test(value)) throw Error('用户名需为 1-32 个字符，不能含 < > " \' &');
  return value;
}

export function readOperators(file) {
  if (!existsSync(file)) return {};
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return data && typeof data.users === 'object' ? data.users : {};
}

function writeOperators(file, users) {
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  const temp = file + '.tmp';
  writeFileSync(temp, JSON.stringify({users}, null, 2) + '\n', {mode: 0o600});
  renameSync(temp, file);
  try { chmodSync(file, 0o600); } catch {}
}

export function addOperator(file, name, key) {
  const user = cleanName(name);
  if (typeof key !== 'string' || key.length < MIN_KEY || key.length > 256) throw Error('口令至少 ' + MIN_KEY + ' 个字符');
  const salt = randomBytes(16);
  const users = readOperators(file);
  users[user] = {salt: salt.toString('hex'), hash: scryptSync(key, salt, KEYLEN).toString('hex'), updated: new Date().toISOString().slice(0, 10)};
  writeOperators(file, users);
  return user;
}

export function removeOperator(file, name) {
  const users = readOperators(file);
  if (!users[name]) return false;
  delete users[name];
  writeOperators(file, users);
  return true;
}

// 用户不存在时也算一次散列，避免从耗时看出哪个用户名存在
const decoy = {salt: '00'.repeat(16), hash: '00'.repeat(KEYLEN)};
export function verifyOperator(file, name, key) {
  if (typeof name !== 'string' || typeof key !== 'string' || key.length > 256) return null;
  const users = readOperators(file);
  const user = name.trim();
  const record = Object.hasOwn(users, user) ? users[user] : decoy;
  const actual = scryptSync(key, Buffer.from(record.salt, 'hex'), KEYLEN);
  const ok = timingSafeEqual(actual, Buffer.from(record.hash, 'hex'));
  return ok && record !== decoy ? user : null;
}

function ask(question, hidden) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stdout.write(question);
    if (!input.isTTY) {
      let text = '';
      input.setEncoding('utf8');
      input.on('data', chunk => { text += chunk; });
      input.on('end', () => resolve(text.split(/\r?\n/)[0]));
      input.on('error', reject);
      return;
    }
    let text = '';
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\u0003') { input.setRawMode(false); process.stdout.write('\n'); process.exit(130); }
        if (ch === '\r' || ch === '\n') {
          input.setRawMode(false); input.pause(); input.off('data', onData);
          process.stdout.write('\n');
          return resolve(text);
        }
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else text += ch;
      }
      if (!hidden) process.stdout.write(chunk);
    };
    input.on('data', onData);
  });
}

async function main([command, name]) {
  const file = process.env.FREIGHT_OPERATORS || defaultOperatorsFile;
  if (command === 'list') {
    const users = readOperators(file);
    const names = Object.keys(users);
    console.log(names.length ? names.map(n => n + '（' + users[n].updated + ' 设置）').join('\n') : '还没有账号。');
    return;
  }
  if (command === 'remove' && name) {
    console.log(removeOperator(file, name) ? '已删除 ' + name : '没有这个账号：' + name);
    return;
  }
  if (command === 'add' && name) {
    const user = cleanName(name);
    const key = await ask('为 ' + user + ' 设置口令：', true);
    if (process.stdin.isTTY) {
      const again = await ask('再输入一次：', true);
      if (again !== key) throw Error('两次输入不一致，未保存。');
    }
    addOperator(file, user, key);
    console.log('已保存账号 ' + user + '，账号文件 ' + file);
    return;
  }
  console.log('用法：npm run workbench:user -- add 名字 | list | remove 名字');
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
