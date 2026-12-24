// 账号管理页（只有管理员能打开）：给操作员发邀请码，按项授权、注销凭自己邀请码注册的操作员。权限由服务端核对。
const $ = s => document.querySelector(s);
const esc = v => String(v).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const when = t => new Date(t).toLocaleString('zh-CN', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
const status = $('#status');
let perms = {quotes: '询价报价', rates: '运价确认', watch: '货箱监控'};

async function call(path, body) {
  const res = await fetch(path, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {cache: 'no-store'});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Error(data.error || '没有成功，请再试一次。');
  return data;
}

function render(data) {
  perms = data.perms || perms;
  $('#count').textContent = data.operators.length + ' 个';
  $('#operators').innerHTML = data.operators.length ? data.operators.map(o =>
    `<tr><td><b translate="no">${esc(o.name)}</b>${o.owned ? '' : '<small>终端里建的，没有归属</small>'}</td>` +
    `<td class="perm-cell">${Object.entries(perms).map(([k, v]) =>
      `<label class="perm"><input type="checkbox" data-user="${esc(o.name)}" value="${k}"${o.perms.includes(k) ? ' checked' : ''}> ${v}</label>`).join('')}` +
    `${o.perms.length ? '' : '<small>只能查看</small>'}</td>` +
    `<td>${esc(o.updated || '')}</td>` +
    `<td><button class="danger" data-remove="${esc(o.name)}">注销</button></td></tr>`).join('') :
    '<tr><td colspan="4" class="muted">还没有操作员。生成邀请码发给同事，对方在登录页点「注册账号」→「注册操作员」填上就行。</td></tr>';
  $('#invites').innerHTML = data.invites.length ? data.invites.map(i =>
    `<tr><td>${when(i.expires)}</td><td><button data-revoke="${esc(i.id)}">作废</button></td></tr>`).join('') :
    '<tr><td colspan="2" class="muted">没有还没用的邀请码。</td></tr>';
}

async function run(task, done) {
  status.textContent = '';
  try { const data = await task(); render(data); if (done) status.textContent = done; return data; }
  catch (error) { status.textContent = error.message; load(); }
}

$('#invite-form').addEventListener('submit', async event => {
  event.preventDefault();
  const data = await run(() => call('/accounts/invites', {}));
  if (!data) return;
  $('#invite-code').textContent = data.invite.code;
  $('#invite-note').textContent = `${when(data.invite.expires)} 前有效，只能用一次。邀请码只显示这一次，关掉页面就看不到了；请当面或用内部渠道发给同事，让对方在登录页点「注册账号」，选「注册操作员」再填上。`;
  $('#invite-result').hidden = false;
});
$('#invite-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#invite-code').textContent); status.textContent = '已复制邀请码。'; }
  catch { status.textContent = '没能自动复制，请手动选中复制。'; }
});
$('#operators').addEventListener('change', event => {
  const name = event.target.dataset.user;
  if (!name) return;
  const chosen = [...document.querySelectorAll('input[type=checkbox]')].filter(c => c.dataset.user === name && c.checked).map(c => c.value);
  run(() => call('/accounts/perms', {user: name, perms: chosen}), `已更新 ${name} 的授权。`);
});
$('#operators').addEventListener('click', event => {
  const name = event.target.dataset.remove;
  if (name && confirm((globalThis.FPLocale?.t || (v => v))(`注销操作员「${name}」？对方会马上被退出登录，账号删除后不能恢复，要重新发邀请码才能再注册。`))) run(() => call('/accounts/remove', {user: name}), `已注销 ${name}。`);
});
$('#invites').addEventListener('click', event => {
  const id = event.target.dataset.revoke;
  if (id) run(() => call('/accounts/invites/revoke', {id}), '已作废这个邀请码。');
});

const load = () => call('/accounts').then(render).catch(error => { status.textContent = error.message; });
load();
