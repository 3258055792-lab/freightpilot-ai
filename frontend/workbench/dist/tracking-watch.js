// 货箱监控：开始监控、监控列表、主动汇报。只在服务端开放监控时显示（<meta name="shipment-watch">）。
// 页面开着时每 8 秒刷新一次；开启桌面通知后，新的汇报会弹系统通知。
export const STAGES = ['提空箱', '进港', '海关放行', '装船', '开船', '中转到港', '中转开船', '到港', '卸货', '可提箱', '提货', '还空箱'];
const STAGE_CODES = ['EMPTY_PICKUP', 'GATE_IN', 'CUSTOMS_RELEASE', 'LOADED', 'DEPARTED', 'TS_ARRIVED', 'TS_DEPARTED', 'ARRIVED', 'DISCHARGED', 'AVAILABLE', 'PICKED_UP', 'EMPTY_RETURN'];
const LEVEL = {critical: '紧急', warn: '注意', info: '进展'};
const STATUS = {active: '监控中', stopped: '已停止', done: '已完成'};

export function when(iso) {
  if (!iso) return '未提供';
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
// 只显示提醒用得上的报告：突发情况、来源问题，或全部
export function visibleReports(reports, onlyAlerts) {
  return onlyAlerts ? reports.filter(r => r.kind === 'exception' || r.kind === 'source') : reports;
}
export function stageIndex(code) { return STAGE_CODES.indexOf(code); }

// 查验是提单级记录。只列需要逐箱核对的范围，不能据此断定每只箱都被扣。
export function pickupReview(w) {
  if (!w.pendingHolds?.length) return null;
  const pending = w.containers.filter(box => !['PICKED_UP', 'EMPTY_RETURN'].includes(box.stage));
  const reason = [...new Set(w.pendingHolds)].join('、') + '尚未确认解除，暂停生成催提草稿。';
  const scope = pending.length ? '待核箱号（尚无提货记录） ' + pending.map(box => box.number).join('、')
    : w.containers.length ? '各箱已有提货或还箱记录，请核对提单上的未结事项。' : '暂无箱号，请凭提单号核实。';
  const verify = '请向报关行或船司核实这票涉及哪些箱及其放行状态。数据源漏报或标为已读都不算放行，须由数据源逐项明确解除。';
  return {reason, scope, verify: verify + (w.status === 'active' ? '更新后点「立即检查」复核。' : '')};
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function progress(code, review) {
  const at = stageIndex(code);
  const list = el('ol', undefined, 'watch-steps');
  STAGES.forEach((label, i) => {
    const held = review && i === at && code === 'AVAILABLE';
    list.append(el('li', held ? '可提箱（放行待核）' : label, i < at ? 'done' : i === at ? 'now' : ''));
  });
  return list;
}

function watchCard(w, onStop) {
  const card = el('article', undefined, 'watch-card' + (w.alerts ? ' has-alerts' : ''));
  const head = el('div', undefined, 'watch-head');
  card.id = 'watch-' + w.id;
  const title = el('h3', w.bill);
  title.translate = false;
  if (w.customer) title.append(el('small', ' · ' + w.customer));
  head.append(title, el('span', STATUS[w.status] || w.status, 'badge ' + (w.status === 'active' ? 'ok' : 'neutral')));
  if (w.alerts) head.append(el('span', w.alerts + ' 条突发情况未读', 'badge warn'));
  card.append(head);
  if (w.shipmentId) {
    const back = el('a', '回看订单与报价 · ' + w.shipmentId);
    back.href = 'shipments.html?id=' + encodeURIComponent(w.shipmentId);
    card.append(back);
  }
  const review = pickupReview(w);
  if (review) {
    const notice = el('section', undefined, 'notice spaced sources');
    notice.setAttribute('aria-label', '放行待核');
    notice.append(el('span', '放行待核', 'badge danger'), el('strong', ' ' + review.reason),
      el('div', review.scope), el('div', review.verify));
    card.append(notice);
  }
  const facts = el('dl', undefined, 'tracking-fields');
  for (const [name, value] of [['船名航次', [w.vessel, w.voyage].filter(Boolean).join(' / ')], ['航线', [w.loadingPort, w.dischargePort].filter(Boolean).join(' → ')],
    ['截关', w.cutoff && when(w.cutoff)], ['开船', w.atd ? '已开 ' + when(w.atd) : w.etd && '预计 ' + when(w.etd)],
    ['到港', w.ata ? '已到 ' + when(w.ata) : w.eta && '预计 ' + when(w.eta)], ['最近查询', w.lastCheckAt && when(w.lastCheckAt)]]) {
    facts.append(el('dt', name), el('dd', value || '未提供'));
  }
  card.append(facts, progress(w.stage, review));
  if (w.containers.length) {
    const table = el('table', undefined, 'watch-boxes');
    const row = table.createTHead().insertRow();
    for (const name of ['箱号', '箱型', '当前节点', '时间']) row.append(el('th', name));
    const body = table.createTBody();
    for (const box of w.containers) {
      const last = box.events[box.events.length - 1];
      const r = body.insertRow();
      const stage = review && box.stage === 'AVAILABLE' ? '可提箱（放行待核）' : box.stageLabel || '无动态';
      for (const value of [box.number, box.type, stage, last ? when(last.at) + (last.place ? ' · ' + last.place : '') : '']) r.insertCell().textContent = value;
    }
    card.append(table);
  }
  if (w.note) card.append(el('p', '备注：' + w.note, 'tiny'));
  if (w.status === 'active') {
    const stop = el('button', '停止监控');
    stop.dataset.need = 'watch';
    stop.type = 'button';
    stop.onclick = () => onStop(w);
    card.append(stop);
  }
  return card;
}

// 历史原文保留在监控记录里，已失效的建议和草稿不再作为当前操作展示。
export function reportForDisplay(r, expanded) {
  if (r.superseded) return {...r, actions: [], customerDraft: '', open: false};
  return {...r, open: Boolean(r.customerDraft && expanded.has(r.id))};
}

function reportItem(r, onRead) {
  const li = el('li', undefined, 'report ' + r.level + (r.read ? '' : ' unread'));
  const head = el('div', undefined, 'report-head');
  head.append(el('span', LEVEL[r.level] || r.level, 'badge ' + ({critical: 'danger', warn: 'warn', info: 'ok'}[r.level] || 'neutral')),
    el('b', r.title), el('time', when(r.at)));
  li.append(head);
  if (r.superseded) li.append(el('p', '历史记录 · ' + r.superseded, 'badge neutral'));
  else li.append(el('p', r.detail));
  if (r.actions?.length) {
    const list = el('ul', undefined, 'report-actions');
    for (const a of r.actions) list.append(el('li', a));
    li.append(el('p', '建议操作', 'tiny'), list);
  }
  if (r.customerDraft) {
    const box = el('details', undefined, 'report-draft');
    box.dataset.report = r.id;
    box.open = r.open;
    const draft = el('p', r.customerDraft);
    draft.translate = false;
    box.append(el('summary', '给客户的说明草稿（核对后自己发送，系统不会自动发）'), draft);
    const copy = el('button', '复制草稿');
    copy.type = 'button';
    copy.onclick = async () => { try { await navigator.clipboard.writeText(r.customerDraft); copy.textContent = '已复制'; } catch { copy.textContent = '复制失败，请手动选中'; } };
    box.append(copy);
    li.append(box);
  }
  if (!r.read) {
    const read = el('button', '标为已读', 'link');
    read.dataset.need = 'watch';
    read.type = 'button';
    read.onclick = () => onRead([r.id]);
    li.append(read);
  }
  return li;
}

if (typeof document !== 'undefined' && document.querySelector('meta[name="shipment-watch"]')) {
  const panel = document.querySelector('#watch-panel');
  const reportsPanel = document.querySelector('#report-panel');
  const form = document.querySelector('#watch-form');
  const status = document.querySelector('#watch-status');
  const list = document.querySelector('#watch-list');
  const feed = document.querySelector('#report-list');
  const unread = document.querySelector('#report-unread');
  const onlyAlerts = document.querySelector('#only-alerts');
  const notifyButton = document.querySelector('#notify-on');
  panel.hidden = false;
  reportsPanel.hidden = false;
  const demoBills = document.querySelector('meta[name="container-tracking"]')?.dataset.watchBills;
  if (demoBills) {
    const hint = document.querySelector('#watch-demo');
    hint.hidden = false;
    hint.textContent = '演示提单（合成数据，开始监控后每 20 秒推进一步）：' + demoBills.split(' ').join('、') +
      '。001 正常走完全程，002 演示截关临近和甩柜，003 演示改箱和海关查验。';
    form.elements.bill.value = demoBills.split(' ')[0];
  }
  let seen = null;
  let last;
  let lastFeed;
  const send = async (path, body) => {
    const response = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {}), cache: 'no-store'});
    const data = await response.json();
    if (!response.ok) throw Error(data.error || '请求失败，请重试。');
    return data;
  };
  const markRead = async ids => { try { render(await send('/reports/read', ids === 'all' ? {all: true} : {ids})); } catch (e) { status.textContent = e.message; } };
  const stop = async w => {
    if (!confirm((globalThis.FPLocale?.t || (v => v))('停止监控 ' + w.bill + '？停止后不再查询和汇报。'))) return;
    try { render(await send('/watches/' + w.id + '/stop')); } catch (e) { status.textContent = e.message; }
  };
  function notify(data) {
    const ids = new Set(data.reports.map(r => r.id));
    if (seen && 'Notification' in window && Notification.permission === 'granted') {
      for (const r of data.reports.filter(r => !r.read && !r.superseded && !seen.has(r.id)).slice(0, 5).reverse()) {
        const display = globalThis.FPLocale?.watchText || (text => text);
        new Notification(display(LEVEL[r.level] || '') + '｜' + display(r.title), {body: display(r.detail), tag: r.id});
      }
    }
    seen = ids;
  }
  let jumpToWatch = true;
  function render(data) {
    last = data;
    notify(data);
    unread.textContent = data.unread ? data.unread + ' 条未读' + (data.alerts ? '，其中突发 ' + data.alerts + ' 条' : '') : '没有未读';
    list.replaceChildren(...(data.watches.length ? data.watches.map(w => watchCard(w, stop)) : [el('p', '还没有监控中的货物。', 'tiny')]));
    if (jumpToWatch && globalThis.location?.hash?.startsWith('#watch-')) {
      document.getElementById(location.hash.slice(1))?.scrollIntoView({block: 'center'});
      jumpToWatch = false;
    }
    const shown = visibleReports(data.reports, onlyAlerts.checked);
    // 常规轮询不重建未变化的汇报，避免打断选中文字。新增汇报或标已读时按 ID 恢复核稿位置。
    const signature = JSON.stringify(shown);
    if (signature !== lastFeed) {
      const expanded = new Set([...feed.querySelectorAll('details[open]')].map(node => node.dataset.report));
      feed.replaceChildren(...(shown.length ? shown.map(r => reportItem(reportForDisplay(r, expanded), markRead)) : [el('li', '暂无汇报。', 'tiny')]));
      lastFeed = signature;
    }
    const paused = '箱货跟踪尚未接入数据来源，监控暂停。';
    if (data.enabled === false) status.textContent = paused;
    else if (data.enabled && status.textContent === (globalThis.FPLocale?.t(paused) ?? paused)) status.textContent = '';
  }
  async function refresh() {
    const previous = last;
    try {
      const response = await fetch('/watches', {cache: 'no-store'});
      if (!response.ok) return;
      const data = await response.json();
      if (last === previous) render(data); // 查询期间已有更新的操作结果，丢弃迟到的旧快照
    } catch {}
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const f = form.elements;
    status.textContent = '正在查询并开始监控…';
    try {
      const cutoff = f.cutoff.value ? new Date(f.cutoff.value).toISOString() : '';
      render(await send('/watches', {bill: f.bill.value.trim().toUpperCase(), customer: f.customer.value, note: f.note.value, cutoff}));
      status.textContent = '已开始监控 ' + f.bill.value.trim().toUpperCase() + '。';
      form.reset();
    } catch (e) { status.textContent = e.message; }
  });
  document.querySelector('#watch-check').onclick = async () => {
    status.textContent = '正在检查全部监控中的货物…';
    try { render(await send('/watches/check')); status.textContent = '检查完成。'; } catch (e) { status.textContent = e.message; }
  };
  document.querySelector('#reports-read').onclick = () => markRead('all');
  onlyAlerts.onchange = () => last && render(last);
  if ('Notification' in window && Notification.permission !== 'granted') {
    notifyButton.hidden = false;
    notifyButton.onclick = async () => { const p = await Notification.requestPermission(); notifyButton.hidden = p === 'granted'; };
  }
  // 查询框查到的提单号顺手填进监控表单
  document.querySelector('#tracking-form')?.addEventListener('submit', () => {
    const bill = document.querySelector('#tracking-form').elements.bill.value.trim().toUpperCase();
    if (bill) form.elements.bill.value = bill;
  });
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 8000);
}
