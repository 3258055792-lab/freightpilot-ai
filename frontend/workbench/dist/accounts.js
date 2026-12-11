// 账号管理页：生成邀请码、改角色、删账号、作废邀请码。权限由服务端核对（只有管理员能调 /accounts）。
const $ = s => document.querySelector(s);
const esc = v => String(v).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const when = t => new Date(t).toLocaleString('zh-CN', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
const status = $('#status');
let roles = {admin: '管理员', operator: '操作员', viewer: '只读'};

async function call(path, body) {
  const res = await fetch(path, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {cache: 'no-store'});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Error(data.error || '没有成功，请再试一次。');
  return data;
}

function render(data) {
  roles = data.roles || roles;
  $('#count').textContent = data.accounts.length + ' 个';
  $('#accounts').innerHTML = data.accounts.map(a => {
    const me = a.name === data.me;
    const options = Object.entries(roles).map(([k, v]) => `<option value="${k}"${k === a.role ? ' selected' : ''}>${v}</option>`).join('');
    return `<tr><td><b>${esc(a.name)}</b>${me ? '<small>你自己</small>' : ''}</td>` +
      `<td><select data-role="${esc(a.name)}" aria-label="${esc(a.name)} 的角色">${options}</select></td>` +
      `<td>${esc(a.updated || '')}</td>` +
      `<td>${me ? '' : `<button class="danger" data-remove="${esc(a.name)}">删除</button>`}</td></tr>`;
  }).join('');
  $('#invites').innerHTML = data.invites.length ? data.invites.map(i =>
    `<tr><td>${esc(roles[i.role] || i.role)}</td><td>${esc(i.by || '')}</td><td>${when(i.expires)}</td><td><button data-revoke="${esc(i.id)}">作废</button></td></tr>`).join('') :
    '<tr><td colspan="4" class="muted">没有还没用的邀请码。</td></tr>';
}

async function run(task, done) {
  status.textContent = '';
  try { const data = await task(); render(data); if (done) status.textContent = done; return data; }
  catch (error) { status.textContent = error.message; }
}

$('#invite-form').addEventListener('submit', async event => {
  event.preventDefault();
  const data = await run(() => call('/accounts/invites', {role: $('#invite-role').value}));
  if (!data) return;
  $('#invite-code').textContent = data.invite.code;
  $('#invite-note').textContent = `角色：${roles[data.invite.role]}。${when(data.invite.expires)} 前有效，只能用一次。邀请码只显示这一次，关掉页面就看不到了；请当面或用内部渠道发给同事，让对方在登录页点「注册账号」，选「${roles[data.invite.role]}」再填邀请码。`;
  $('#invite-result').hidden = false;
});
$('#invite-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#invite-code').textContent); status.textContent = '已复制邀请码。'; }
  catch { status.textContent = '没能自动复制，请手动选中复制。'; }
});
$('#accounts').addEventListener('change', event => {
  const name = event.target.dataset.role;
  if (name) run(() => call('/accounts/role', {user: name, role: event.target.value}), `已把 ${name} 改为${roles[event.target.value]}。`).then(d => { if (!d) load(); });
});
$('#accounts').addEventListener('click', event => {
  const name = event.target.dataset.remove;
  if (name && confirm(`删除账号「${name}」？对方会马上被退出登录，之后要重新发邀请码才能注册。`)) run(() => call('/accounts/remove', {user: name}), `已删除 ${name}。`);
});
$('#invites').addEventListener('click', event => {
  const id = event.target.dataset.revoke;
  if (id) run(() => call('/accounts/invites/revoke', {id}), '已作废这个邀请码。');
});

const load = () => run(() => call('/accounts'));
load();
