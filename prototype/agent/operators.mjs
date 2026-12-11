// 工作台的本机账号：用户名 + 口令 + 角色。口令只存 scrypt 散列和盐，文件只给本机用户读写。
// 账号文件默认在 ~/FreightPilot-private/workbench/operators.json，不进仓库。
// 角色只有两种：
//   管理员：全部功能；管自己邀请来的操作员（授权、注销）；改数据来源和模型设置。在登录页直接注册，不需要邀请码。
//   操作员：凭管理员发的一次性邀请码注册，归发码的管理员管。能做哪些事由管理员按项授权（PERMS），没授权的只能看。
// 邀请码只存 SHA-256 散列，7 天内有效，用一次就作废。
//   npm run workbench:user -- add 名字 [admin|operator]   新建账号或改口令（终端里输入两次口令；不写角色时新账号为管理员，老账号角色不变）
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
export const ROLES = {admin: '管理员', operator: '操作员'};
// 操作员可以被授权的事。没有授权的操作员只能查看和查询。
export const PERMS = {quotes: '询价报价', rates: '运价确认', watch: '货箱监控'};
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
  if (!Object.hasOwn(ROLES, role)) throw Error('角色只能是管理员或操作员');
  return role;
}
// 加角色之前在终端建的账号没有 role，都是机主自己建的，按管理员算
export function roleOf(record) {
  return record && record.role === 'operator' ? 'operator' : 'admin';
}
// 操作员的授权；终端建的操作员没有 perms，按全部授权算
export function permsOf(record) {
  if (roleOf(record) === 'admin') return Object.keys(PERMS);
  return Array.isArray(record.perms) ? record.perms.filter(p => Object.hasOwn(PERMS, p)) : Object.keys(PERMS);
}
const cleanPerms = perms => {
  if (!Array.isArray(perms) || perms.some(p => !Object.hasOwn(PERMS, p))) throw Error('授权项不对');
  return Object.keys(PERMS).filter(p => perms.includes(p));
};

function record(key, role, extra = {}) {
  if (typeof key !== 'string' || key.length < MIN_KEY || key.length > 256) throw Error('口令至少 ' + MIN_KEY + ' 个字符');
  const salt = randomBytes(16);
  return {salt: salt.toString('hex'), hash: scryptSync(key, salt, KEYLEN).toString('hex'), role: cleanRole(role), ...extra, updated: new Date().toISOString().slice(0, 10)};
}

// 不给角色时：已有账号保持原角色和归属（只改口令），新账号为管理员
export function addOperator(file, name, key, role) {
  const user = cleanName(name);
  const data = readData(file);
  const old = Object.hasOwn(data.users, user) ? data.users[user] : null;
  const keep = old && !role ? {...(old.owner ? {owner: old.owner} : {}), ...(old.perms ? {perms: old.perms} : {})} : {};
  data.users[user] = record(key, role || (old ? roleOf(old) : 'admin'), keep);
  writeData(file, data);
  return user;
}

// 终端里删账号，不看归属
export function removeOperator(file, name) {
  const data = readData(file);
  if (!Object.hasOwn(data.users, name)) return false;
  delete data.users[name];
  writeData(file, data);
  return true;
}

// 管理员只能管自己邀请来的操作员；终端建的、没有归属的操作员，每个管理员都能管
function managed(data, admin, name) {
  const r = Object.hasOwn(data.users, name) ? data.users[name] : null;
  if (!r || roleOf(r) !== 'operator' || (r.owner && r.owner !== admin)) throw Error('没有这个操作员，或者不是你邀请来的');
  return r;
}
export function setPerms(file, admin, name, perms) {
  const data = readData(file);
  managed(data, admin, name).perms = cleanPerms(perms);
  writeData(file, data);
}
export function removeManaged(file, admin, name) {
  const data = readData(file);
  managed(data, admin, name);
  delete data.users[name];
  writeData(file, data);
}

export function listAccounts(file, admin, now = Date.now()) {
  const {users, invites} = readData(file);
  return {
    operators: Object.entries(users).filter(([, r]) => roleOf(r) === 'operator' && (!r.owner || r.owner === admin))
      .map(([name, r]) => ({name, perms: permsOf(r), updated: r.updated, owned: r.owner === admin})),
    invites: Object.entries(invites).filter(([, v]) => v.by === admin && v.expires > now).map(([hash, v]) => ({id: hash.slice(0, 12), expires: v.expires})),
  };
}

const codeHash = code => createHash('sha256').update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');

// 管理员给操作员发邀请码。返回明文邀请码，只在这一次给出；文件里只存散列
export function createInvite(file, by, now = Date.now()) {
  const data = readData(file);
  for (const [h, v] of Object.entries(data.invites)) if (!(v.expires > now)) delete data.invites[h];
  if (Object.values(data.invites).filter(v => v.by === by).length >= MAX_INVITES) throw Error('你还没用的邀请码太多了，请先作废一些');
  let code = '';
  for (let i = 0; i < 12; i++) code += CODE_CHARS[randomInt(CODE_CHARS.length)];
  code = code.match(/.{4}/g).join('-');
  const expires = now + INVITE_DAYS * 86400000;
  data.invites[codeHash(code)] = {by, expires};
  writeData(file, data);
  return {code, expires};
}

export function revokeInvite(file, by, id) {
  const data = readData(file);
  const hash = typeof id === 'string' && id.length >= 12 ? Object.keys(data.invites).find(h => h.startsWith(id) && data.invites[h].by === by) : undefined;
  if (!hash) return false;
  delete data.invites[hash];
  writeData(file, data);
  return true;
}

// 注册：管理员不需要邀请码；操作员要一张有效的邀请码，注册后归发码的管理员管，默认全部授权
export function register(file, {code, name, key, role}, now = Date.now()) {
  cleanRole(role);
  const user = cleanName(name);
  const data = readData(file);
  let extra = {}, hash;
  if (role === 'operator') {
    hash = codeHash(code || '');
    const invite = Object.hasOwn(data.invites, hash) ? data.invites[hash] : null;
    const owner = invite && invite.expires > now && Object.hasOwn(data.users, invite.by) && roleOf(data.users[invite.by]) === 'admin' ? invite.by : null;
    if (!owner) throw Error('邀请码不对或已过期，请找你们公司的管理员重新发一个');
    extra = {owner, perms: Object.keys(PERMS)};
  }
  if (Object.hasOwn(data.users, user)) throw Error('这个用户名已经有人用了，换一个吧');
  data.users[user] = record(key, role, extra);
  if (hash) delete data.invites[hash];
  writeData(file, data);
  return {user, role, owner: extra.owner};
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
    console.log(names.length ? names.map(n => n + '（' + ROLES[roleOf(users[n])] + (users[n].owner ? '，归 ' + users[n].owner : '') + '，' + users[n].updated + ' 设置）').join('\n') : '还没有账号。');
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
  console.log('用法：npm run workbench:user -- add 名字 [admin|operator] | list | remove 名字');
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
