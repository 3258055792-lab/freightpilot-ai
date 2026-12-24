const form = document.querySelector('#tracking-form');
const input = form.elements.bill;
const status = document.querySelector('#tracking-status');
const results = document.querySelector('#tracking-results');
let request;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function trackingTime(value) {
  // 只转换带时区的完整时间，保留来源说明和没有时区的本地时间。
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  // Date 可能会把不存在的日期自动顺延到下个月。
  const day = value.slice(0, 10);
  if (new Date(day).toISOString().slice(0, 10) !== day) return value;
  return date.toLocaleString('zh-CN', {hour12:false});
}

function orderDetails(order) {
  const details = element('details', undefined, 'card card-body spaced');
  const title = [order.bill, order.vessel, order.voyage, order.equipment].filter(Boolean).join(' · ');
  details.append(element('summary', title));
  const fields = element('dl', undefined, 'tracking-fields');
  for (const [name, value] of [['船名', order.vessel], ['航次', order.voyage],
    ['起运港', order.loadingPort], ['卸货港', order.dischargePort], ['目的港', order.destination],
    ['箱型箱量', order.equipment]]) {
    fields.append(element('dt', name), element('dd', value || '来源未提供'));
  }
  details.append(fields, element('h3', '物流节点'));
  const milestones = element('ul', undefined, 'tracking-stages');
  for (const stage of order.milestones) {
    milestones.append(element('li', stage.label + (stage.marked ? ' · 已标记' : ' · 未标记'),
      'badge ' + (stage.marked ? 'ok' : 'neutral')));
  }
  details.append(milestones, element('h3', '箱动态'));
  if (!order.containers.length) {
    details.append(element('p', '来源未提供箱动态。'));
    return details;
  }
  const wrap = element('div', undefined, 'tracking-scroll');
  const table = element('table');
  const header = table.createTHead().insertRow();
  for (const name of ['箱号', '箱型', '进港时间', '离港时间']) header.append(element('th', name));
  const body = table.createTBody();
  for (const box of order.containers) {
    const row = body.insertRow();
    for (const value of [box.number, box.type, trackingTime(box.gateIn), trackingTime(box.departure)]) {
      row.insertCell().textContent = value || '来源未提供';
    }
  }
  wrap.append(table);
  details.append(wrap);
  return details;
}

function reset() {
  request?.abort();
  request = undefined;
  status.textContent = '';
  results.replaceChildren();
}
input.addEventListener('input', reset);
window.addEventListener('pagehide', reset);
const sourceMeta = document.querySelector('meta[name="container-tracking"]');
if (sourceMeta) {
  form.hidden = false;
  const notice = document.querySelector('#static-mode');
  const example = sourceMeta.dataset.demoBill;
  if (example) {
    notice.textContent = '本页使用本地合成数据。示例提单号为 ' + example + '。';
    input.value = example;
  } else {
    notice.hidden = true;
  }
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  reset();
  const current = new AbortController();
  request = current;
  const bill = input.value.trim().toUpperCase();
  status.textContent = '正在查询箱货跟踪…';
  try {
    const response = await fetch('/container-tracking', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, signal: current.signal,
      body: JSON.stringify({bill}), cache: 'no-store',
    });
    const result = await response.json();
    if (request !== current) return;
    if (!response.ok) throw Error(result.error || '查询失败，请重试。');
    if (result.bill !== bill || !Array.isArray(result.orders) || result.orders.some(order => order.bill !== bill)) {
      throw Error('返回提单号与当前查询不符，请重新查询。');
    }
    const time = trackingTime(result.checkedAt);
    let message;
    if (result.orders.length) {
      message = '本页找到 ' + result.orders.length + ' 条同号记录，点开查看详情。';
      if (result.morePages === true) message += ' 后续页待核对。';
      if (result.morePages === null) message += ' 来源未确认总页数。';
    } else if (result.morePages === false) {
      message = '未找到完全匹配的提单。';
    } else {
      message = result.morePages ? '本页未匹配，后续页待核对。' : '本页未匹配，来源未确认总页数。';
    }
    status.textContent = message + ' 查询时间 ' + time;
    results.replaceChildren(...result.orders.map(orderDetails));
  } catch (error) {
    if (request === current) {
      results.replaceChildren();
      status.textContent = error.message || '查询失败，请重试。';
    }
  }
});

const settingsForm = document.querySelector('#tracking-settings');
if (document.querySelector('meta[name="tracking-settings"]')) {
  const fields = settingsForm.elements;
  const settingsStatus = document.querySelector('#settings-status');
  const showMode = () => {
    for (const node of settingsForm.querySelectorAll('[data-api]')) node.hidden = fields.mode.value !== 'api';
  };
  const values = () => ({mode: fields.mode.value, url: fields.url.value.trim(), apiKey: fields.apiKey.value,
    clearKey: fields.clearKey.checked});
  const send = async (path, body) => {
    const response = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body), cache: 'no-store'});
    const result = await response.json();
    if (!response.ok) throw Error(result.error || '请求失败，请重试。');
    return result;
  };
  fields.mode.addEventListener('change', showMode);
  settingsForm.hidden = false;
  showMode();
  fetch('/tracking-settings', {cache: 'no-store'}).then(response => response.json()).then(saved => {
    fields.mode.value = saved.mode === 'api' ? 'api' : 'off';
    fields.url.value = saved.url || '';
    fields.apiKey.placeholder = saved.hasKey ? '已保存，留空则沿用' : '';
    showMode();
    if (saved.broken) settingsStatus.textContent = '数据来源配置文件损坏或无法读取，已按「未接入」处理。请重新选择来源并保存。';
  }).catch(() => { settingsStatus.textContent = '读取数据来源设置失败。'; });
  document.querySelector('#tracking-probe').addEventListener('click', async () => {
    settingsStatus.textContent = '正在用测试提单号查询…';
    try {
      const result = await send('/tracking-probe', values());
      settingsStatus.textContent = '连接成功，返回格式有效（测试提单号 ' + result.bill + '，匹配 ' + result.orders + ' 条）。';
    } catch (error) {
      settingsStatus.textContent = '测试未通过：' + error.message;
    }
  });
  settingsForm.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await send('/tracking-settings', values());
      settingsStatus.textContent = '已保存，正在刷新本页…';
      location.reload();
    } catch (error) {
      settingsStatus.textContent = '保存失败：' + error.message;
    }
  });
}
