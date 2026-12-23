// 客户报价单（P4-6）。运价试算和模型询价只在当前标签页传递临时试算编号，货量和运价版本取自服务端。
// 这里只填客户、加价、有效期和条款；价格由服务端运价库重新算（/rate-books/N/quote-sheet），页面传的不算数。
// 报价单里的值一律用 textContent 写入。系统不发送报价单，由人核对后自己发。
export const REQUEST_KEY = 'freightpilot.quoteTrial';

export function addDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// 表单 → 发给服务端的 sheet
export function sheetInput(values) {
  const terms = String(values.terms || '').split('\n').map(t => t.trim()).filter(Boolean);
  const out = {
    customer: values.customer, company: values.company, contact: values.contact, note: values.note,
    markup_percent: values.markup_percent, valid_until: values.valid_until,
    accept_pending: values.accept_pending === true, confirm_validity: values.confirm_validity === true,
  };
  if (terms.length) out.terms = terms;
  return out;
}

// 预览只认最新的一次（Pachat #1436）：每次点预览记下表单修订号和请求序号，回包时两者都还是最新才显示。
// 回包前改了表单（比如客户 A 改成 B），或者后面又点了一次预览，这个回包就作废，不显示、也不给打印和下载。
export function createPreview({send, render, clear, say, refuse}) {
  let revision = 0, seq = 0, waiting = 0, last = null;
  const latest = ticket => ticket.revision === revision && ticket.seq === seq;
  return {
    get last() { return last; },
    edit() {
      revision++;
      if (!last && !waiting) return;
      last = null;
      clear();
      say('表单改过了，请重新生成预览后再打印或下载。');
    },
    async preview(input) {
      const ticket = {revision, seq: ++seq};
      waiting++;
      last = null;
      clear();
      say('正在生成…');
      let response, body;
      try {
        response = await send(input);
        body = await response.json();
      } catch (error) {
        if (latest(ticket)) say(error.message || '生成失败');
        return null;
      } finally {
        waiting--;
      }
      if (!latest(ticket)) return null;
      if (!response.ok) { say(refuse(body) || '生成失败'); return null; }
      last = body;
      render(body);
      say('已生成预览。请核对本版内容，再决定是否批准导出。');
      return body;
    },
  };
}

const CARGO = {weight_kg: ['实重', 'kg'], volume_m3: ['体积', 'm³'], pieces: ['件数', '件'], postcode: ['收件邮编', '']};

// 报价单正文（打印的就是这一块）：只有给客户看的内容，没有成本、加价和来源
export function renderSheet(doc, sheet) {
  const el = (tag, text, cls) => { const e = doc.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
  const parts = [];
  parts.push(el('h2', sheet.company || '报价单'));
  parts.push(el('p', sheet.notice || '报价单 Quotation', 'quote-sub'));
  const meta = el('dl', undefined, 'quote-meta');
  const pairs = [['报价单号', sheet.number], ['客户', sheet.customer], ['报价日', sheet.issued], ['有效期至', sheet.valid_until]];
  if (sheet.prepared_by) pairs.push(['报价人', sheet.prepared_by]);
  if (sheet.contact) pairs.push(['联系方式', sheet.contact]);
  const route = [sheet.route.country, sheet.route.mode, sheet.route.transit ? '时效 ' + sheet.route.transit : ''].filter(Boolean).join(' · ');
  pairs.push(['线路', route]);
  for (const [key, value] of Object.entries(sheet.cargo || {})) pairs.push([CARGO[key][0], value + ' ' + CARGO[key][1]]);
  if (sheet.chargeable_weight_kg) pairs.push(['计费重', sheet.chargeable_weight_kg + ' kg']);
  for (const [k, v] of pairs) meta.append(el('dt', k), el('dd', v));
  parts.push(meta);
  const table = el('table');
  const head = table.createTHead().insertRow();
  for (const h of ['费用', '金额', '币种']) head.append(el('th', h, h === '金额' ? 'num' : ''));
  const body = table.createTBody();
  for (const line of sheet.lines) {
    const r = body.insertRow();
    r.append(el('td', line.name), el('td', line.amount, 'num'), el('td', line.currency));
  }
  const foot = table.createTFoot();
  for (const [currency, amount] of Object.entries(sheet.totals)) {
    const r = foot.insertRow();
    r.append(el('th', '合计'), el('th', amount, 'num'), el('th', currency));
  }
  parts.push(table);
  if (sheet.extra.length) {
    parts.push(el('p', '以下费用不含在合计内，按实际发生另计：', 'quote-extra'));
    const ul = el('ul');
    for (const item of sheet.extra) ul.append(el('li', item.name));
    parts.push(ul);
  }
  if (sheet.terms.length) {
    parts.push(el('h3', '条款'));
    const ol = el('ol');
    for (const term of sheet.terms) ol.append(el('li', term));
    parts.push(ol);
  }
  if (sheet.note) parts.push(el('p', '备注：' + sheet.note));
  return parts;
}

if (typeof document !== 'undefined' && document.querySelector('#qs-form')) {
  const el = (tag, text) => { const e = document.createElement(tag); e.textContent = text; return e; };
  const form = document.querySelector('#qs-form');
  const status = document.querySelector('#qs-status');
  const result = document.querySelector('#qs-result');
  const decision = document.querySelector('#qs-decision');
  const actions = document.querySelector('#qs-review-actions');
  const exports = document.querySelector('#qs-export');
  let approved = null;
  const missing = document.querySelector('#qs-missing');
  const clock = document.querySelector('#qs-clock');
  let expiresAt, timer;
  let trial, previousNumber, inspection = 0;
  try { trial = JSON.parse(sessionStorage.getItem(REQUEST_KEY)); } catch {}
  form.autocomplete = form.elements.company.autocomplete = 'off';
  form.reset();

  const values = () => {
    const v = Object.fromEntries(new FormData(form));
    v.accept_pending = form.elements.accept_pending.checked;
    v.confirm_validity = form.elements.confirm_validity.checked;
    return v;
  };
  async function post(body) {
    const response = await fetch('/rate-books/' + trial.book + '/quote-sheet', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, cache: 'no-store', body: JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403) discard();
    return response;
  }
  async function loadTrial(restored = false) {
    if (!Number.isSafeInteger(trial?.book) || !trial.id) { missing.hidden = false; return; }
    const ticket = ++inspection;
    const started = Date.now();
    try {
      const response = await post({trialId: trial.id, inspect: true});
      const request = await response.json();
      if (!trial || ticket !== inspection) return;
      if (!response.ok) {
        if (response.status === 409) discard();
        missing.prepend((request.error || '无法读取试算，请重新试算。') + ' ');
        missing.hidden = false;
        return;
      }
      if (request.flow) {
        previousNumber = request.flow.number;
        const ticket = document.querySelector('#qs-ticket');
        const link = ticket.querySelector('a');
        link.href = 'shipments.html?id=' + encodeURIComponent(request.flow.id);
        link.textContent = request.flow.id + ' · 询价第 ' + request.flow.revision + ' 版';
        ticket.hidden = false;
      }
      const source = document.querySelector('#qs-source');
      source.textContent = '运价簿 ' + request.book + ' · 运价卡 ' + request.card + ' · 报价日 ' + request.date;
      for (const [key, value] of Object.entries(request.shipment)) {
        if (!Object.hasOwn(CARGO, key)) continue;
        const [label, unit] = CARGO[key];
        source.append(' · ', el('span', label), ' ' + value);
        if (unit) source.append(' ', el('span', unit));
      }
      if (!restored) form.elements.valid_until.value = addDays(request.date, 7);
      form.hidden = false;
      result.hidden = !flow.last;
      missing.hidden = true;
      // Use the request's start time to avoid extending the server's TTL
      // by the duration of a slow response. Never persist a browser deadline.
      const ms = response.headers?.get('X-Trial-Remaining-Ms');
      if (ms != null && Number.isFinite(Number(ms))) {
        expiresAt = Math.min(expiresAt ?? Infinity, started + Number(ms));
        updateClock();
      }
    } catch (error) {
      if (!trial || ticket !== inspection) return;
      missing.prepend(error.message + ' ');
      missing.hidden = false;
    }
  }

  // 预览之后表单有任何改动，旧预览连同打印、下载一起收起来，必须重新预览（Pachat #1419）；还在等的回包也作废（#1436）
  const flow = createPreview({
    send: () => post({trialId: trial.id, previousNumber, sheet: sheetInput(values())}),
    clear: () => {
      approved = null;
      actions.hidden = false;
      exports.hidden = true;
      decision.textContent = '';
      result.hidden = true;
      document.body.classList.remove('qs-print-ready');
      document.querySelector('#qs-sheet').replaceChildren();
      document.querySelector('#qs-internal').replaceChildren();
    },
    say: text => { status.textContent = text; },
    // 系统算不了的费项、没写有效期的运价：要人勾选确认后才能生成
    refuse: body => {
      const error = String(body?.error || '');
      if (/另计/.test(error)) {
        document.querySelector('#qs-pending-row').hidden = false;
        document.querySelector('#qs-pending-text').textContent = error.replace(/，请确认.*$/, '') + '：我确认在报价单上写成「另计」';
      }
      if (/人工确认运价仍然有效/.test(error)) document.querySelector('#qs-validity-row').hidden = false;
      return error;
    },
    render: body => {
      if (body.flow) previousNumber = body.flow.number;
      document.querySelector('#qs-sheet').replaceChildren(...renderSheet(document, body.sheet));
      const internal = body.internal;
      document.querySelector('#qs-internal').replaceChildren(
        el('h2', '内部核对（不打印、不导出）'),
        el('p', '成本合计 ' + Object.entries(internal.cost_totals).map(([c, a]) => a + ' ' + c).join(' + ') + '，加价 ' + internal.markup_percent + '%，报价合计 ' + Object.entries(body.sheet.totals).map(([c, a]) => a + ' ' + c).join(' + ') + '。'),
        el('p', '来源：' + internal.file + ' · 运价卡 ' + internal.card + ' · 运价簿 ' + internal.book),
        ...internal.warnings.map(w => el('p', w)));
      const totals = Object.entries(body.sheet.totals).map(([c,a]) => a + ' ' + c).join(' + ');
      decision.textContent = '待核对 · ' + body.sheet.customer + ' · ' + totals + ' · 有效期至 ' + body.sheet.valid_until + ' · ' + body.sheet.number;
      result.hidden = form.hidden;
    },
  });
  function updateClock() {
    if (timer !== undefined) clearTimeout(timer);
    if (!trial || expiresAt === undefined) return;
    const seconds = Math.ceil((expiresAt - Date.now()) / 1000);
    if (seconds <= 0) {
      // Keep unsaved input available to copy, but retire even an approved
      // preview, and ignore a late response from a preview or an export.
      forgetTrial();
      document.querySelector('#qs-preview').disabled = true;
      clock.hidden = true;
      missing.hidden = false;
      status.textContent = '试算已过期，预览和导出已停止。可先复制表单内容，再返回重新试算。';
      return;
    }
    clock.textContent = '本次操作剩余 ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
      + ' · 请在倒计时结束前完成审核和导出。客户报价有效期另计。';
    clock.className = seconds <= 120 ? 'notice' : 'tiny';
    clock.hidden = false;
    timer = setTimeout(updateClock, 1000);
  }
  window.addEventListener('focus', updateClock);
  function forgetTrial() {
    if (timer !== undefined) clearTimeout(timer);
    expiresAt = undefined;
    inspection++;
    if (!trial) return;
    try {
      if (JSON.parse(sessionStorage.getItem(REQUEST_KEY))?.id === trial.id) sessionStorage.removeItem(REQUEST_KEY);
    } catch {}
    trial = null;
    flow.edit(); // Ignore late previews, decisions and downloads.
  }
  function discard() {
    forgetTrial();
    const ticket = document.querySelector('#qs-ticket');
    if (ticket) ticket.hidden = true;
    clock.hidden = true;
    form.reset();
    form.hidden = result.hidden = true;
    status.textContent = document.querySelector('#qs-source').textContent = '';
    document.querySelector('#qs-pending-text').textContent = '';
    missing.hidden = false;
  }
  window.addEventListener('freightpilot:session-ended', discard);
  window.addEventListener('freightpilot:quotes-revoked', discard);
  // A restored history entry can contain the previous operator's entire rendered quote.
  window.addEventListener('pagehide', event => {
    if (event.persisted) {
      inspection++;
      form.hidden = result.hidden = true;
    }
  });
  window.addEventListener('pageshow', event => { if (event.persisted && trial) loadTrial(true); });
  loadTrial();
  form.addEventListener('input', () => flow.edit());
  form.addEventListener('change', () => flow.edit());
  form.elements.valid_until.addEventListener('input', () => { form.elements.confirm_validity.checked = false; });
  form.addEventListener('submit', event => {
    event.preventDefault();
    updateClock();
    if (trial && previousNumber && !window.confirm((globalThis.FPLocale?.t || (v => v))('生成新版将使 ' + previousNumber + ' 停止导出和下单。是否继续？'))) return;
    if (trial) flow.preview();
  });

  async function decide(action) {
    const preview = flow.last;
    if (!preview || actions.hidden || actions.inert) return;
    const number = preview.sheet.number;
    actions.inert = form.inert = true;
    try {
      const response = await post({trialId: trial.id, export: number, decision: action});
      const receipt = await response.json();
      if (flow.last !== preview) return;
      if (!response.ok) {
        flow.edit();
        status.textContent = receipt.error || '本次确认未成功，请重新预览。';
        return;
      }
      if (receipt.decision !== action) throw Error('回执不匹配');
      actions.hidden = true;
      approved = action === 'approve' ? preview : null;
      exports.hidden = !approved;
      if (preview.flow && approved) {
        const next = document.querySelector('#qs-next');
        next.href = 'shipments.html?id=' + encodeURIComponent(preview.flow.id);
        next.hidden = false;
      }
      decision.textContent = number + (approved ? ' 已批准导出' : ' 已拒绝，无法导出') + ' · ' + receipt.by + ' · ' + receipt.at;
      status.textContent = approved ? '本版已批准。打印或下载前系统会再次核验。' : '本版已停止。若需修改，请核对内容并重新生成预览。';
    } catch {
      if (flow.last === preview) decision.textContent = '未收到确认回执。请检查连接，再对 ' + number + ' 重试原决定。';
    } finally {
      actions.inert = form.inert = false;
    }
  }
  document.querySelector('#qs-approve').addEventListener('click', () => decide('approve'));
  document.querySelector('#qs-reject').addEventListener('click', () => decide('reject'));
  window.addEventListener('afterprint', () => document.body.classList.remove('qs-print-ready'));
  async function exportSheet(print) {
    const last = flow.last;
    if (!last || approved !== last) return;
    status.textContent = '正在核验预览、运价与有效期…';
    try {
      const response = await post({trialId: trial.id, export: last.sheet.number, validate_only: print});
      if (!response.ok) {
        const {error} = await response.json();
        if (flow.last !== last) return;
        flow.edit();
        status.textContent = error || '核验失败，请重新试算。';
        return;
      }
      const data = print ? await response.json() : await response.blob();
      if (flow.last !== last || form.hidden) return;
      if (print) {
        if (data.sheet?.number !== last.sheet.number) throw Error('报价单号不符，请重新预览。');
        document.querySelector('#qs-sheet').replaceChildren(...renderSheet(document, data.sheet));
        document.body.classList.add('qs-print-ready');
        status.textContent = '报价单核验通过。请在打印前核对客户信息。';
        window.print();
        return;
      }
      const url = URL.createObjectURL(data);
      const a = document.createElement('a');
      a.href = url; a.download = last.sheet.number + '.xlsx'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = '已请求下载 Excel，请核对后再发送。';
    } catch (error) {
      if (flow.last === last) {
        document.body.classList.remove('qs-print-ready');
        status.textContent = error.message;
      }
    }
  }
  document.querySelector('#qs-print').addEventListener('click', () => exportSheet(true));
  document.querySelector('#qs-xlsx').addEventListener('click', () => exportSheet(false));
}
