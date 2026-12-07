// Rate review page (P4-5a). Every value from the rate store is written with textContent: books hold real quote data.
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
const STATE_TEXT = {pending: '待确认', confirmed: '已确认', returned: '已退回'};
const STATE_BADGE = {pending: 'warn', confirmed: 'ok', returned: 'bad'};
let current;
const selected = new Set();

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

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

const cell = source => source ? [source.sheet, source.cell || source.range].filter(Boolean).join(' ') : '';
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
  const details = element('details', undefined, 'spaced');
  details.append(element('summary', '查看档位和费项'));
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
    block.append(element('h3', charge.name + '（' + (charge.currency || '') + '）'));
    const extras = [];
    if (charge.rounding) extras.push('计费量按 ' + charge.rounding.step + ' 进位');
    if (charge.minimum) extras.push('最低 ' + charge.minimum);
    if (charge.maximum) extras.push('最高 ' + charge.maximum);
    if (extras.length) block.append(element('p', extras.join('；'), 'tiny'));
    block.append(describePricing(charge.pricing, charge.unit));
    details.append(block);
  }
  return details;
}

function updateSelection() {
  selectedCount.textContent = '已选 ' + selected.size + ' 张';
  confirmButton.disabled = returnButton.disabled = selected.size === 0;
}

function visibleCards() {
  return current.cards.filter(c => (!sheetFilter.value || c.import?.sheet === sheetFilter.value) &&
    (!stateFilter.value || c.review.state === stateFilter.value));
}

function renderSheets() {
  const groups = new Map();
  for (const card of visibleCards()) {
    const sheet = card.import?.sheet || '未注明工作表';
    if (!groups.has(sheet)) groups.set(sheet, []);
    groups.get(sheet).push(card);
  }
  const sections = [];
  for (const [sheet, cards] of groups) {
    const section = element('section', undefined, 'card card-body spaced');
    const head = element('div', undefined, 'actions');
    head.append(element('h2', sheet + ' · ' + cards.length + ' 张'));
    const pendingIds = cards.filter(c => c.review.state !== 'confirmed').map(c => c.id);
    const all = element('button', '选中本表未确认的 ' + pendingIds.length + ' 张', 'quiet');
    all.type = 'button';
    all.disabled = !pendingIds.length;
    all.addEventListener('click', () => { pendingIds.forEach(id => selected.add(id)); renderSheets(); });
    head.append(all);
    section.append(head);
    const rows = cards.map(card => {
      const box = element('input');
      box.type = 'checkbox';
      box.checked = selected.has(card.id);
      box.setAttribute('aria-label', '选择 ' + card.id);
      box.addEventListener('change', () => { box.checked ? selected.add(card.id) : selected.delete(card.id); updateSelection(); });
      const name = element('div');
      name.append(element('b', card.id), element('div', card.name, 'tiny'), cardDetails(card));
      const state = element('div');
      state.append(element('span', STATE_TEXT[card.review.state], 'badge ' + STATE_BADGE[card.review.state]));
      if (card.review.by) state.append(element('div', card.review.by + ' · ' + card.review.at, 'tiny'));
      if (card.review.note) state.append(element('div', card.review.note, 'tiny'));
      return [box, name, card.import?.rows || '', state];
    });
    section.append(table(['选择', '运价卡', '原表行', '状态'], rows));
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
  const sheets = [...new Set(data.cards.map(c => c.import?.sheet).filter(Boolean))];
  const keep = sheetFilter.value;
  sheetFilter.replaceChildren(element('option', '全部'), ...sheets.map(s => element('option', s)));
  sheetFilter.options[0].value = '';
  sheetFilter.value = sheets.includes(keep) ? keep : '';
  renderSheets();
  const specials = [
    ...data.special.map(s => [s.sheet + ' ' + s.cell, s.outcome, s.text, s.what || '']),
    ...data.unpriced_rows.map(r => [r.sheet + ' ' + (r.cells || ''), r.note || '整行无价，待人工核实', '', r.key || ''])];
  document.querySelector('#specials').replaceChildren(specials.length
    ? table(['位置', '处理', '原文', '内容'], specials) : element('p', '没有。', 'empty'));
  const select = quoteForm.elements.card;
  const confirmed = data.cards.filter(c => c.review.state === 'confirmed');
  select.replaceChildren(...confirmed.map(c => { const o = element('option', c.id + ' · ' + c.name); o.value = c.id; return o; }));
  quoteForm.querySelector('button').disabled = !confirmed.length;
  document.querySelector('#events').replaceChildren(data.events.length
    ? table(['时间', '操作', '运价卡', '核对人', '备注'], data.events.map(e =>
      [e.at, {import: '导入', confirm: '确认', return: '退回'}[e.action] || e.action, e.card_id || '整簿', e.by, e.note || '']))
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
  status.textContent = '正在读取运价簿…';
  try {
    if (current?.number !== number) selected.clear();
    renderBook(await call('/rate-books/' + number));
    status.textContent = '';
  } catch (error) {
    status.textContent = error.message;
  }
}

async function loadBooks() {
  try {
    const data = await call('/rate-books');
    if (!data.books.length) {
      booksBox.replaceChildren(element('p', '本机运价库里还没有运价簿。用 python prototype/rate_store.py import 原表 模板 导入。', 'empty'));
      return;
    }
    booksBox.replaceChildren(table(['编号', '原表', '模板', '导入时间', '待确认', '已确认', '已退回', '需人工', ''],
      data.books.map(b => {
        const open = element('button', '打开', 'link-button');
        open.type = 'button';
        open.addEventListener('click', () => openBook(b.number));
        return [b.number, b.file, b.template, b.imported_at, b.counts.pending, b.counts.confirmed, b.counts.returned,
          b.special + b.unpriced_rows, open];
      })));
  } catch (error) {
    booksBox.replaceChildren(element('p', '本机运价库暂不可用：' + error.message + '。请用 npm run workbench 启动工作台。', 'empty'));
  }
}

async function decide(action) {
  const by = reviewer.value.trim();
  if (!by) { status.textContent = '请先填写核对人。'; reviewer.focus(); return; }
  const note = returnNote.value.trim();
  if (action === 'return' && !note) { status.textContent = '退回要写明原因。'; returnNote.focus(); return; }
  const ids = [...selected];
  const verb = action === 'confirm' ? '确认' : '退回';
  if (!window.confirm(verb + ' ' + ids.length + ' 张运价卡，核对人 ' + by + '。' + (action === 'confirm' ? '确认后这些卡可以用于试算。' : ''))) return;
  confirmButton.disabled = returnButton.disabled = true;
  try {
    const result = await call('/rate-books/' + current.number + '/reviews', {action, cards: ids, by, note: note || undefined});
    localStorage.setItem('freightpilot.reviewer', by);
    selected.clear();
    if (action === 'return') returnNote.value = '';
    await openBook(current.number);
    await loadBooks();
    status.textContent = '已' + verb + ' ' + result.changed + ' 张。';
  } catch (error) {
    status.textContent = error.message;
    updateSelection();
  }
}

function money(lines) {
  return table(['费项', '金额', '币种', '说明'], lines.map(l => [l.name, l.amount ?? '', l.currency ?? '', l.detail ?? l.note ?? '']));
}

quoteForm.addEventListener('submit', async event => {
  event.preventDefault();
  const card = current.cards.find(c => c.id === quoteForm.elements.card.value);
  if (!card) return;
  const shipment = {destination_country: card.destination?.country, category: (card.categories || [])[0]};
  for (const name of ['weight_kg', 'volume_m3', 'pieces', 'postcode']) {
    const value = quoteForm.elements[name].value.trim();
    if (value) shipment[name] = value;
  }
  const date = quoteForm.elements.date.value || undefined;
  quoteResult.replaceChildren(element('p', '正在试算…'));
  try {
    const result = await call('/rate-books/' + current.number + '/quote', {card: card.id, shipment, date});
    const parts = [];
    const totals = Object.entries(result.totals || {}).map(([c, a]) => a + ' ' + c).join(' + ');
    parts.push(element('p', (result.complete ? '合计 ' : '已计部分合计 ') + (totals || '无'), 'price'));
    if (result.lines?.length) parts.push(money(result.lines));
    for (const line of result.pending_lines || []) parts.push(element('p', '待核：' + line.name + (line.note ? '，' + line.note : ''), 'notice'));
    for (const block of result.blocked || []) parts.push(element('p', '未能计算：' + block.message, 'notice'));
    for (const warning of result.warnings || []) parts.push(element('p', warning, 'tiny'));
    quoteResult.replaceChildren(...parts);
  } catch (error) {
    quoteResult.replaceChildren(element('p', error.message, 'notice'));
  }
});

sheetFilter.addEventListener('change', renderSheets);
stateFilter.addEventListener('change', renderSheets);
confirmButton.addEventListener('click', () => decide('confirm'));
returnButton.addEventListener('click', () => decide('return'));
reviewer.value = localStorage.getItem('freightpilot.reviewer') || '';
loadBooks();
