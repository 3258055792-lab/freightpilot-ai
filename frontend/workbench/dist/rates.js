// Rate review page (P4-5a). Every value from the rate store is written with textContent: books hold real quote data.
import {reviewPlan, reviewList, submitReview, pendingInView, createTrial} from './rates-review.js';
const status = document.querySelector('#rates-status');
const booksBox = document.querySelector('#books');
const bookSection = document.querySelector('#book');
const sheetsBox = document.querySelector('#sheets');
const reviewer = document.querySelector('#reviewer');
const sheetFilter = document.querySelector('#sheet-filter');
const stateFilter = document.querySelector('#state-filter');
const selectedCount = document.querySelector('#selected-count');
const confirmButton = document.querySelector('#confirm-selected');
const returnButton = document.querySelector('#return-selected');
const returnNote = document.querySelector('#return-note');
const quoteForm = document.querySelector('#quote-form');
const quoteResult = document.querySelector('#quote-result');
const ops = document.querySelector('#ops');
const booksSection = document.querySelector('#books-section');
const reviewDialog = document.querySelector('#review-dialog');
const pickBook = document.querySelector('#pick-book');
const STATE_TEXT = {pending: '待确认', confirmed: '已确认', returned: '已退回'};
const STATE_BADGE = {pending: 'warn', confirmed: 'ok', returned: 'bad'};
let current;
let loadingBook = 0;  // 正在读取运价簿时为请求序号，读取期间不允许确认或退回
let bookRequests = 0;
const selected = new Set();
const closedSheets = new Set();

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

// 时间写法和其他页面一致：2026/12/24 09:56:20
const when = at => Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString('zh-CN', {hour12: false}) : at ?? '';
// 费项名、文件名、工作表、人名和备注来自原表或用户，切换语言时保持原样
function chargeName(tag, text) {
  const node = element(tag, text);
  node.translate = false;
  return node;
}
const asIs = text => text ? chargeName('span', text) : '';

function table(headers, rows) {
  const wrap = element('div', undefined, 'table-wrap');
  const t = element('table');
  const head = t.createTHead().insertRow();
  for (const h of headers) head.append(element('th', h));
  const body = t.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) {
      const td = tr.insertCell();
      if (value instanceof Node) td.append(value); else td.textContent = value ?? '';
    }
  }
  wrap.append(t);
  return wrap;
}

const cell = source => source ? asIs([source.sheet, source.cell || source.range].filter(Boolean).join(' ')) : '';
const band = tier => (tier.from ?? '') + ' – ' + (tier.to ?? '以上');
const STATE_WORD = {manual: '单询（待核）', refused: '拒运（不承运）'};
const stateText = state => STATE_WORD[state.state] + '：' + state.note;

export function describePricing(pricing, unit) {
  const box = element('div');
  if (pricing.type === 'tiers') {
    box.append(element('p', '按档位，边界：' + (pricing.bounds === 'lower_exclusive' ? '下限不含' : '下限含') + '，单位 ' + unit, 'tiny'));
    box.append(table(['档位', '单价', '每档一口价', '原单元格'],
      pricing.tiers.map(t => t.state ? [band(t), stateText(t), '', cell(t.source)]
        : [band(t), t.rate ?? '', t.amount ?? '', cell(t.source)])));
  } else if (pricing.type === 'zone_tiers') {
    const zones = [...new Set(pricing.tiers.flatMap(t => [...Object.keys(t.values || {}), ...Object.keys(t.states || {})]))];
    box.append(element('p', '分区档位，分区表 ' + pricing.zone_map + '，单位 ' + unit, 'tiny'));
    const rows = pricing.tiers.map(t => [band(t) + (t.mode === 'amount' ? '（一口价）' : '（单价）'),
      ...zones.map(z => t.values?.[z] ?? (t.states?.[z] ? stateText(t.states[z]) : '空档')), cell(t.source)]);
    if (pricing.beyond) rows.push(['超出末档每 ' + pricing.beyond.step + ' ' + unit, ...zones.map(z => pricing.beyond.values[z] ?? ''), cell(pricing.beyond.source)]);
    box.append(table(['档位', ...zones, '原单元格'], rows));
  } else if (pricing.type === 'first_additional') {
    box.append(element('p', '首重 ' + pricing.first + ' ' + unit + ' ' + pricing.first_amount + '，之后每 ' + pricing.step + ' ' + unit + ' 加 ' +
      pricing.step_amount + (pricing.up_to ? '，适用到 ' + pricing.up_to + ' ' + unit : '')));
  } else if (pricing.type === 'rate') {
    box.append(element('p', pricing.rate + ' / ' + unit));
  } else if (pricing.type === 'percent') {
    box.append(element('p', pricing.percent + '%，按 ' + (pricing.of || []).join('、') + ' 计'));
  } else if (pricing.type === 'manual' || pricing.type === 'actual') {
    box.append(element('p', (pricing.type === 'manual' ? '人工核定' : '按实际发生') + (pricing.note ? '：' + pricing.note : '')));
  } else {
    box.append(element('pre', JSON.stringify(pricing, null, 2)));
  }
  return box;
}

function cardDetails(card) {
  const details = element('details', undefined, 'card-more');
  details.append(element('summary', '档位和费项'));
  const facts = element('dl', undefined, 'tracking-fields');
  const fact = (name, value) => value && facts.append(element('dt', name), element('dd', value));
  fact('目的地', [card.destination?.country, card.destination?.zone_map && '分区表 ' + card.destination.zone_map].filter(Boolean).join(' · '));
  fact('货类', (card.categories || []).join('、'));
  fact('运输方式', card.mode);
  fact('时效', card.transit?.text);
  fact('有效期', card.validity && [card.validity.from, card.validity.until].filter(Boolean).join(' 至 '));
  fact('来源行', card.import && card.import.sheet + ' 第 ' + card.import.rows + ' 行');
  fact('引用费项组', card.charge_sets.join('、'));
  details.append(facts);
  for (const charge of card.charges) {
    const block = element('div', undefined, 'spaced');
    block.append(chargeName('h3', charge.name + '（' + (charge.currency || '') + '）'));
    const extras = [];
    if (charge.rounding) extras.push('计费量按 ' + charge.rounding.step + ' 进位');
    if (charge.minimum) extras.push('最低 ' + charge.minimum);
    if (charge.maximum) extras.push('最高 ' + charge.maximum);
    if (extras.length) {
      const summary = element('p', undefined, 'tiny');
      extras.forEach((text, i) => summary.append(i ? ' · ' : '', element('span', text)));
      block.append(summary);
    }
    block.append(describePricing(charge.pricing, charge.unit));
    details.append(block);
  }
  return details;
}

// 当前页面上看得见的卡：符合筛选，并且所在工作表没有收起
function shownIds() {
  return new Set(visibleCards().filter(c => !closedSheets.has(c.import?.sheet || '未注明工作表')).map(c => c.id));
}

function updateSelection() {
  const shown = shownIds();
  const hidden = [...selected].filter(id => !shown.has(id)).length;
  selectedCount.textContent = '已选 ' + selected.size + ' 张' + (hidden ? ' · 其中 ' + hidden + ' 张未显示' : '');
  confirmButton.disabled = returnButton.disabled = selected.size === 0 || Boolean(loadingBook);
  ops.classList.toggle('show', selected.size > 0);
  for (const row of sheetsBox.querySelectorAll('.crow')) row.classList.toggle('picked', selected.has(row.dataset.id));
}

function visibleCards() {
  return current.cards.filter(c => (!sheetFilter.value || c.import?.sheet === sheetFilter.value) &&
    (!stateFilter.value || c.review.state === stateFilter.value));
}

// 一张卡里有几档写着单询、拒运，或整项要人工核定：不打开明细也能看到
export function issues(card) {
  const count = {manual: 0, refused: 0, review: 0};
  for (const charge of card.charges || []) {
    const pricing = charge.pricing || {};
    if (pricing.type === 'manual') count.review++;
    const states = pricing.type === 'tiers' ? (pricing.tiers || []).map(t => t.state)
      : pricing.type === 'zone_tiers' ? (pricing.tiers || []).flatMap(t => Object.values(t.states || {}).map(x => x.state)) : [];
    for (const state of states) if (state in count) count[state]++;
  }
  return [count.manual && count.manual + ' 档单询', count.refused && count.refused + ' 档拒运',
    count.review && count.review + ' 项人工核定'].filter(Boolean);
}

function cardRow(card) {
  const row = element('div', undefined, 'crow');
  row.dataset.id = card.id;
  const box = element('input');
  box.type = 'checkbox';
  box.checked = selected.has(card.id);
  box.setAttribute('aria-label', '选择 ' + card.id);
  box.addEventListener('change', () => { box.checked ? selected.add(card.id) : selected.delete(card.id); updateSelection(); });
  const name = element('div', undefined, 'crow-name');
  name.translate = false;
  name.append(element('b', card.id), element('span', card.name, 'tiny'));
  const flags = element('div', undefined, 'crow-flags');
  for (const text of issues(card)) flags.append(element('span', text, text.includes('拒运') ? 'flag bad' : 'flag'));
  if (card.import?.rows) flags.append(element('span', '原表第 ' + card.import.rows + ' 行', 'tiny reveal'));
  const state = element('div', undefined, 'crow-state');
  if (card.review.state !== 'pending') state.append(element('span', STATE_TEXT[card.review.state], 'badge ' + STATE_BADGE[card.review.state]));
  const who = [card.review.by && card.review.by + ' · ' + when(card.review.at), card.review.note].filter(Boolean).join(' · ');
  if (who) {
    const line = element('div', who, 'tiny' + (card.review.state === 'returned' ? '' : ' reveal'));
    line.translate = false;
    state.append(line);
  }
  row.append(box, name, flags, state, cardDetails(card));
  row.addEventListener('click', event => {
    const hit = event.target.closest('input,button,a,details,summary,label');
    if (hit && row.contains(hit)) return;
    box.checked = !box.checked;
    box.dispatchEvent(new Event('change'));
  });
  return row;
}

function renderSheets() {
  const pending = pendingInView(visibleCards());
  pickBook.textContent = pending.length ? '全选待确认（' + pending.length + ' 张）' : '全选待确认';
  pickBook.disabled = !pending.length;
  const groups = new Map();
  for (const card of visibleCards()) {
    const sheet = card.import?.sheet || '未注明工作表';
    if (!groups.has(sheet)) groups.set(sheet, []);
    groups.get(sheet).push(card);
  }
  const sections = [];
  for (const [sheet, cards] of groups) {
    const section = element('details', undefined, 'fold sheet');
    section.open = !closedSheets.has(sheet);
    section.addEventListener('toggle', () => { section.open ? closedSheets.delete(sheet) : closedSheets.add(sheet); updateSelection(); });
    const head = element('summary');
    const pendingIds = cards.filter(c => c.review.state !== 'confirmed').map(c => c.id);
    const title = element('h2', sheet);
    if (sheet !== '未注明工作表') title.translate = false;
    head.append(title, element('span', cards.length + ' 张' + (pendingIds.length ? ' · ' + pendingIds.length + ' 张未确认' : ' · 全部已确认'), 'fold-meta'));
    const all = element('button', '选中本表未确认', 'quiet pick-all');
    all.type = 'button';
    all.disabled = !pendingIds.length;
    all.addEventListener('click', event => { event.preventDefault(); pendingIds.forEach(id => selected.add(id)); renderSheets(); });
    head.append(all);
    const list = element('div', undefined, 'fold-body crows');
    list.append(...cards.map(cardRow));
    section.append(head, list);
    sections.push(section);
  }
  if (!sections.length) sections.push(element('p', '没有符合筛选条件的运价卡。', 'empty'));
  sheetsBox.replaceChildren(...sections);
  updateSelection();
}

function renderBook(data) {
  current = data;
  for (const id of [...selected]) if (!data.cards.some(c => c.id === id)) selected.delete(id);
  bookSection.hidden = false;
  document.querySelector('#book-title').textContent = '运价簿 ' + data.number + ' · ' + data.book.id;
  document.querySelector('#book-source').textContent = '原表 ' + data.book.source.file + ' · SHA-256 ' +
    data.book.source.sha256.slice(0, 16) + '… · 模板 ' + data.book.template;
  const done = data.cards.filter(c => c.review.state === 'confirmed').length;
  const returned = data.cards.filter(c => c.review.state === 'returned').length;
  document.querySelector('#book-progress').style.width = (data.cards.length ? done / data.cards.length * 100 : 0) + '%';
  document.querySelector('#book-counts').replaceChildren(element('b', done), element('span', ' / ' + data.cards.length +
    ' 张已确认' + (returned ? ' · ' + returned + ' 张已退回' : '')));
  booksSection.open = false;
  document.querySelector('#books-meta').textContent = '当前：运价簿 ' + data.number;
  const sheets = [...new Set(data.cards.map(c => c.import?.sheet).filter(Boolean))];
  const keep = sheetFilter.value;
  sheetFilter.replaceChildren(element('option', '全部'), ...sheets.map(s => {
    const item = element('option', s);
    item.translate = false;
    return item;
  }));
  sheetFilter.options[0].value = '';
  sheetFilter.value = sheets.includes(keep) ? keep : '';
  renderSheets();
  const specials = [
    ...data.special.map(s => [asIs(s.sheet + ' ' + s.cell), s.outcome, asIs(s.text), s.what || '']),
    ...data.unpriced_rows.map(r => [asIs(r.sheet + ' ' + (r.cells || '')), r.note || '整行无价，待人工核实', '', asIs(r.key)])];
  document.querySelector('#specials-meta').textContent = specials.length ? specials.length + ' 处' : '没有';
  document.querySelector('#specials').replaceChildren(specials.length
    ? table(['位置', '处理', '原文', '内容'], specials) : element('p', '没有。', 'empty'));
  const select = quoteForm.elements.card;
  const confirmed = data.cards.filter(c => c.review.state === 'confirmed');
  select.replaceChildren(...confirmed.map(c => { const o = element('option', c.id + ' · ' + c.name); o.translate = false; o.value = c.id; return o; }));
  quoteForm.querySelector('button').disabled = !confirmed.length;
  document.querySelector('#events-meta').textContent = data.events.length + ' 条';
  document.querySelector('#events').replaceChildren(data.events.length
    ? table(['时间', '操作', '运价卡', '核对人', '备注'], data.events.map(e => {
      // 导入记录由程序写入，确认和退回的备注由核对人填写
      const said = e.action === 'import' ? text => text || '' : asIs;
      return [when(e.at), {import: '导入', confirm: '确认', return: '退回'}[e.action] || e.action, e.card_id || '整簿', said(e.by), said(e.note)];
    }))
    : element('p', '还没有操作。', 'empty'));
}

async function call(path, body) {
  const response = await fetch(path, body ? {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body), cache: 'no-store'} : {cache: 'no-store'});
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '请求失败');
  return data;
}

async function openBook(number) {
  trial.reset();
  const request = ++bookRequests;
  loadingBook = request;
  confirmButton.disabled = returnButton.disabled = true;
  if (reviewDialog.open) reviewDialog.close();  // 确认框里的名单属于旧的运价簿，直接作废
  status.textContent = '正在读取运价簿…';
  try {
    const data = await call('/rate-books/' + number);
    if (request !== bookRequests) return;  // 之后又点了别的运价簿，这次的结果不用
    if (current?.number !== number) selected.clear();
    renderBook(data);
    status.textContent = '';
  } catch (error) {
    if (request === bookRequests) status.textContent = error.message;
  } finally {
    if (loadingBook === request) {
      loadingBook = 0;
      if (current) updateSelection();
    }
  }
}

async function loadBooks() {
  try {
    const data = await call('/rate-books');
    if (!data.books.length) {
      booksBox.replaceChildren(element('p', '本机运价库里还没有运价簿。用 python prototype/rate_store.py import 原表 模板 导入。', 'empty'));
      return;
    }
    document.querySelector('#books-meta').textContent ||= data.books.length + ' 本';
    booksBox.replaceChildren(table(['编号', '原表', '模板', '导入时间', '待确认', '已确认', '已退回', '需人工', ''],
      data.books.map(b => {
        const open = element('button', '打开', 'link-button');
        open.type = 'button';
        open.addEventListener('click', () => openBook(b.number));
        return [b.number, asIs(b.file), asIs(b.template), when(b.imported_at), b.counts.pending, b.counts.confirmed, b.counts.returned,
          b.special + b.unpriced_rows, open];
      })));
  } catch (error) {
    booksBox.replaceChildren(element('p', '本机运价库暂不可用：' + error.message + '。请用 npm run workbench 启动工作台。', 'empty'));
  }
}

// 页面内确认框：列出全部卡号；点确认后返回框里实际列出的卡号，取消返回 null
function askReview(plan) {
  document.querySelector('#review-title').textContent = plan.title;
  const warning = document.querySelector('#review-warning');
  warning.textContent = plan.warning;
  warning.hidden = !plan.warning;
  document.querySelector('#review-body').replaceChildren(reviewList(document, plan));
  document.querySelector('#review-footer').textContent = plan.footer;
  document.querySelector('#review-ok').textContent = plan.verb + '这 ' + plan.ids.length + ' 张';
  document.querySelector('#review-ok').className = plan.action === 'confirm' ? 'primary' : 'danger';
  reviewDialog.returnValue = '';
  reviewDialog.showModal();
  reviewDialog.querySelector('.review-list').scrollTop = 0;
  return new Promise(resolve => reviewDialog.addEventListener('close', () => resolve(reviewDialog.returnValue === 'ok'
    ? [...reviewDialog.querySelectorAll('#review-body li[data-id]')].map(li => li.dataset.id) : null), {once: true}));
}

async function decide(action) {
  const by = reviewer.value.trim();
  if (!by) { status.textContent = '请先填写核对人。'; reviewer.focus(); return; }
  const note = returnNote.value.trim();
  if (action === 'return' && !note) { status.textContent = '退回要写明原因。'; returnNote.focus(); return; }
  if (loadingBook) { status.textContent = '运价簿正在读取，读完再确认或退回。'; return; }
  const book = {number: current.number, id: current.book.id, sha: current.book.source.sha256};
  const plan = reviewPlan({action, cards: current.cards, selected, shown: shownIds(), by, book});
  const verb = plan.verb;
  if (!plan.ids.length) return;
  try {
    const outcome = await submitReview({
      plan, ask: askReview,
      state: () => ({number: current?.number, sha: current?.book.source.sha256, loading: Boolean(loadingBook)}),
      post: (number, ids) => {
        confirmButton.disabled = returnButton.disabled = true;
        return call('/rate-books/' + number + '/reviews', {action, cards: ids, by, note: note || undefined});
      },
    });
    if (!outcome.sent) {
      if (outcome.reason === 'mismatch') status.textContent = '确认框列出的卡号和已选不一致，没有提交。请刷新后重试。';
      if (outcome.reason === 'book-changed') status.textContent = '确认期间运价簿换了，没有提交。请在当前运价簿上重新勾选。';
      if (outcome.reason === 'loading') status.textContent = '运价簿正在读取，读完再确认或退回。';
      return;
    }
    const result = outcome.result;
    localStorage.setItem('freightpilot.reviewer', by);
    selected.clear();
    if (action === 'return') returnNote.value = '';
    await openBook(plan.book.number);
    await loadBooks();
    status.textContent = '已' + verb + ' ' + result.changed + ' 张。';
  } catch (error) {
    status.textContent = error.message;
    updateSelection();
  }
}

function money(lines) {
  return table(['费项', '金额', '币种', '说明', '计价依据'], lines.map(l => [
    chargeName('span', l.name), l.amount ?? '', l.currency ?? '', l.detail ?? l.note ?? '',
    cell(l.source) || (l.source?.page ? '第 '+l.source.page+' 页' : asIs(l.source?.note) || '待核'),
  ]));
}

quoteForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!current || loadingBook) return;
  const card = current.cards.find(c => c.id === quoteForm.elements.card.value);
  if (!card || card.review.state !== 'confirmed') return;
  const shipment = {destination_country: card.destination?.country, category: (card.categories || [])[0]};
  for (const name of ['weight_kg', 'volume_m3', 'pieces', 'postcode']) {
    const value = quoteForm.elements[name].value.trim();
    if (value) shipment[name] = value;
  }
  const date = quoteForm.elements.date.value || new Date().toLocaleDateString('sv-SE');
  trial.run({book: current.number, card: card.id, shipment, date, review_id: card.review.review_id});
});

const makeSheet = document.querySelector('#make-quote-sheet');
const trial = createTrial({
  clear() {
    quoteResult.replaceChildren();
    makeSheet.hidden = true;
  },
  send({book, card, shipment, date, review_id}) {
    quoteResult.replaceChildren(element('p', '正在试算…'));
    return call('/rate-books/' + book + '/quote', {card, shipment, date, review_id});
  },
  render(result) {
    makeSheet.hidden = !trial.current?.result.trial;
    const parts = [];
    const totals = Object.entries(result.totals || {}).map(([c, a]) => a + ' ' + c).join(' + ');
    if(result.status==='ok'&&(!result.lines?.some(l=>l.kind==='freight')||result.pending_lines?.some(l=>l.kind==='freight'))){
      parts.push(element('p', '基础运费尚未核定，请人工询价或改选运价卡。下列已计费用不能作为整票报价。', 'notice'));
    }else if(result.status==='ok'&&totals){
      parts.push(element('p', (result.complete ? '合计 ' : '已计部分合计 ') + totals, 'price'));
    }
    if (result.lines?.length) parts.push(money(result.lines));
    for (const line of result.pending_lines || []) {
      const notice = element('p', '待核：', 'notice');
      notice.append(chargeName('span', line.name));
      if (line.note) notice.append('，', element('span', line.note));
      parts.push(notice);
    }
    for (const block of result.blocked || []) {
      const notice = element('p', '未能计算： ', 'notice');
      notice.append(element('span', block.message));
      parts.push(notice);
    }
    for (const warning of result.warnings || []) parts.push(element('p', warning, 'tiny'));
    quoteResult.replaceChildren(...parts);
  },
  fail(error) {
    makeSheet.hidden = true;
    quoteResult.replaceChildren(element('p', error.message, 'notice'));
  },
});
quoteForm.addEventListener('input', trial.reset);
quoteForm.addEventListener('change', trial.reset);
window.addEventListener('pageshow', event => { if (event.persisted) trial.reset(); });
makeSheet.addEventListener('click', () => {
  if (!trial.current?.result.trial || loadingBook) return;
  try { sessionStorage.setItem('freightpilot.quoteTrial', JSON.stringify(trial.current.result.trial)); }
  catch { status.textContent = '无法保存试算编号，请允许本标签页使用浏览器存储。'; return; }
  location.href = 'quote-sheet.html';
});

sheetFilter.addEventListener('change', renderSheets);
stateFilter.addEventListener('change', renderSheets);
confirmButton.addEventListener('click', () => decide('confirm'));
returnButton.addEventListener('click', () => decide('return'));
document.querySelector('#clear-selected').addEventListener('click', () => { selected.clear(); renderSheets(); });
pickBook.addEventListener('click', () => { pendingInView(visibleCards()).forEach(id => selected.add(id)); renderSheets(); });
// 登录后核对人就是登录账号，服务端也按登录账号记审计，这里只显示不能改
const signedIn = document.querySelector('meta[name="workbench-user"]')?.content;
reviewer.value = signedIn || localStorage.getItem('freightpilot.reviewer') || '';
if (signedIn) { reviewer.readOnly = true; reviewer.title = '按登录账号记录'; }
loadBooks();
