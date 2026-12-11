// 工作台的本机账号：用户名 + 口令 + 角色。口令只存 scrypt 散列和盐，文件只给本机用户读写。
// 账号文件默认在 ~/FreightPilot-private/workbench/operators.json，不进仓库。
// 角色：管理员（全部功能，管账号和数据来源、模型设置）、操作员（询价、确认运价、报价、货箱监控）、只读（只能看）。
// 新账号凭管理员发的一次性邀请码在登录页注册，邀请码决定角色；还没有任何账号时，第一个注册的人不需要邀请码，成为管理员。
// 邀请码只存 SHA-256 散列，7 天内有效，用一次就作废。
//   npm run workbench:user -- add 名字 [admin|operator|viewer]   新建账号或改口令（终端里输入两次口令；不写角色时新账号为管理员，老账号角色不变）
//   npm run workbench:user -- list          列出账号
//   npm run workbench:user -- remove 名字   删除账号
import {createHash, randomBytes, randomInt, scryptSync, timingSafeEqual} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';

export const defaultOperatorsFile = join(homedir(), 'FreightPilot-private', 'workbench', 'operators.json');
const KEYLEN = 32;
const MIN_KEY = 6;
export const ROLES = {admin: '管理员', operator: '操作员', viewer: '只读'};
const INVITE_DAYS = 7;
const MAX_INVITES = 20;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 去掉容易看错的 0 O 1 I

export function cleanName(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value || value.length > 32 || /[\u0000-\u001f<>"'&]/.test(value)) throw Error('用户名需为 1-32 个字符，不能含 < > " \' &');
  return value;
}

function readData(file) {
  if (!existsSync(file)) return {users: {}, invites: {}};
  const data = JSON.parse(readFileSync(file, 'utf8')) || {};
  return {users: typeof data.users === 'object' && data.users ? data.users : {}, invites: typeof data.invites === 'object' && data.invites ? data.invites : {}};
}

export function readOperators(file) {
  return readData(file).users;
}

function writeData(file, data) {
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  const temp = file + '.tmp';
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
  renameSync(temp, file);
  try { chmodSync(file, 0o600); } catch {}
}

function cleanRole(role) {
  if (!Object.hasOwn(ROLES, role)) throw Error('角色只能是：管理员、操作员、只读');
  return role;
}
// 加角色之前在终端建的账号没有 role，都是机主自己建的，按管理员算
export function roleOf(record) {
  return record && Object.hasOwn(ROLES, record.role) ? record.role : 'admin';
}
const admins = users => Object.values(users).filter(r => roleOf(r) === 'admin').length;

function record(key, role) {
  if (typeof key !== 'string' || key.length < MIN_KEY || key.length > 256) throw Error('口令至少 ' + MIN_KEY + ' 个字符');
  const salt = randomBytes(16);
  return {salt: salt.toString('hex'), hash: scryptSync(key, salt, KEYLEN).toString('hex'), role: cleanRole(role), updated: new Date().toISOString().slice(0, 10)};
}

// 不给角色时：已有账号保持原角色（只改口令），新账号为管理员
export function addOperator(file, name, key, role) {
  const user = cleanName(name);
  const data = readData(file);
  data.users[user] = record(key, role || (Object.hasOwn(data.users, user) ? roleOf(data.users[user]) : 'admin'));
  writeData(file, data);
  return user;
}

// keepAdmin：从工作台里删账号时，不许删掉最后一个管理员（终端里不拦，留给机主收拾）
export function removeOperator(file, name, {keepAdmin = false} = {}) {
  const data = readData(file);
  if (!Object.hasOwn(data.users, name)) return false;
  if (keepAdmin && roleOf(data.users[name]) === 'admin' && admins(data.users) <= 1) throw Error('至少要留一个管理员');
  delete data.users[name];
  writeData(file, data);
  return true;
}

export function setRole(file, name, role) {
  const data = readData(file);
  if (!Object.hasOwn(data.users, name)) throw Error('没有这个账号');
  cleanRole(role);
  if (roleOf(data.users[name]) === 'admin' && role !== 'admin' && admins(data.users) <= 1) throw Error('至少要留一个管理员');
  data.users[name].role = role;
  writeData(file, data);
}

export function listAccounts(file, now = Date.now()) {
  const {users, invites} = readData(file);
  return {
    accounts: Object.entries(users).map(([name, r]) => ({name, role: roleOf(r), updated: r.updated})),
    invites: Object.entries(invites).filter(([, v]) => v.expires > now).map(([hash, v]) => ({id: hash.slice(0, 12), role: v.role, by: v.by, expires: v.expires})),
  };
}

const codeHash = code => createHash('sha256').update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');

// 返回明文邀请码，只在这一次给出；文件里只存散列
export function createInvite(file, role, by, now = Date.now()) {
  cleanRole(role);
  const data = readData(file);
  for (const [h, v] of Object.entries(data.invites)) if (!(v.expires > now)) delete data.invites[h];
  if (Object.keys(data.invites).length >= MAX_INVITES) throw Error('未使用的邀请码太多了，请先作废一些');
  let code = '';
  for (let i = 0; i < 12; i++) code += CODE_CHARS[randomInt(CODE_CHARS.length)];
  code = code.match(/.{4}/g).join('-');
  const expires = now + INVITE_DAYS * 86400000;
  data.invites[codeHash(code)] = {role, by, expires};
  writeData(file, data);
  return {code, role, expires};
}

export function revokeInvite(file, id) {
  const data = readData(file);
  const hash = typeof id === 'string' && id.length >= 12 ? Object.keys(data.invites).find(h => h.startsWith(id)) : undefined;
  if (!hash) return false;
  delete data.invites[hash];
  writeData(file, data);
  return true;
}

// 注册：还没有任何账号时不需要邀请码，成为管理员；之后要一张有效的邀请码。
// 注册页上选的角色（role）要和邀请码的角色一致：管理员的码只能注册管理员，操作员的码只能注册操作员。
export function register(file, {code, name, key, role: wanted}, now = Date.now()) {
  const user = cleanName(name);
  const data = readData(file);
  if (wanted !== undefined) cleanRole(wanted);
  let role = 'admin', hash;
  if (Object.keys(data.users).length) {
    hash = codeHash(code || '');
    const invite = Object.hasOwn(data.invites, hash) ? data.invites[hash] : null;
    if (!invite || !(invite.expires > now)) throw Error('邀请码不对或已过期，请找管理员重新发一个');
    role = cleanRole(invite.role);
    if (wanted !== undefined && wanted !== role) throw Error('这个邀请码是注册「' + ROLES[role] + '」用的，不能注册「' + ROLES[wanted] + '」。请改选「' + ROLES[role] + '」，或找管理员要对应角色的邀请码');
  } else if (wanted !== undefined && wanted !== 'admin') {
    throw Error('还没有任何账号，第一个账号只能是管理员');
  }
  if (Object.hasOwn(data.users, user)) throw Error('这个用户名已经有人用了，换一个吧');
  data.users[user] = record(key, role);
  if (hash) delete data.invites[hash];
  writeData(file, data);
  return {user, role};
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

async function main([command, name, roleArg]) {
  const file = process.env.FREIGHT_OPERATORS || defaultOperatorsFile;
  if (command === 'list') {
    const users = readOperators(file);
    const names = Object.keys(users);
    console.log(names.length ? names.map(n => n + '（' + ROLES[roleOf(users[n])] + '，' + users[n].updated + ' 设置）').join('\n') : '还没有账号。');
    return;
  }
  if (command === 'remove' && name) {
    console.log(removeOperator(file, name) ? '已删除 ' + name : '没有这个账号：' + name);
    return;
  }
  if (command === 'add' && name) {
    const user = cleanName(name);
    const role = roleArg ? cleanRole(roleArg) : undefined;
    const key = await ask('为 ' + user + ' 设置口令：', true);
    if (process.stdin.isTTY) {
      const again = await ask('再输入一次：', true);
      if (again !== key) throw Error('两次输入不一致，未保存。');
    }
    addOperator(file, user, key, role);
    console.log('已保存账号 ' + user + '（' + ROLES[roleOf(readOperators(file)[user])] + '），账号文件 ' + file);
    return;
  }
  console.log('用法：npm run workbench:user -- add 名字 [admin|operator|viewer] | list | remove 名字');
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
