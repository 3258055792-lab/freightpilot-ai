import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const dist = new URL('../dist/', import.meta.url);
const read = file => readFileSync(new URL(file, dist), 'utf8');

function page(initial, denied = false) {
  const listeners = {};
  const changes = [];
  const root = {nodeType: 1, childNodes: [], dataset: {}, matches: () => false, hasAttribute: () => false};
  const on = (name, fn) => { listeners[name] = fn; };
  const context = {
    document: {documentElement: root, addEventListener: on, querySelectorAll: () => []},
    window: {addEventListener: on, dispatchEvent() {}}, Event,
    localStorage: {
      getItem() { if (denied) throw Error('unavailable'); return initial; },
      setItem(...args) { if (denied) throw Error('unavailable'); changes.push(args); }
    }
  };
  runInNewContext(read('locale.js'), context);
  runInNewContext(read('messages.js'), context);
  const change = value => listeners.change({target: {value, matches: () => true}});
  return {root, change, changes, listeners, locale: context.FPLocale};
}

test('each page loads preferences once, sign-in has no authenticated dependency', () => {
  for (const html of readdirSync(dist).filter(file => file.endsWith('.html'))) {
    const source = read(html);
    assert.equal(source.match(/src="locale\.js"/g)?.length, 1, html);
    assert.equal(source.match(/href="preferences\.css"/g)?.length, 1, html);
    if (html === 'login.html') {
      assert.match(source, /id="login-preferences"/);
      assert.doesNotMatch(source, /src="messages\.js"/);
    } else assert.ok(source.indexOf('src="messages.js"') > source.indexOf('src="locale.js"'), html);
  }
  assert.match(read('nav.js'), /FPLocale\?\.controls/);
  assert.match(read('quote-sheet.html'), /<article [^>]*translate="no"[^>]*id="qs-sheet"/);
});

test('three languages, invalid preferences and disabled storage', () => {
  const {locale, root, change, changes} = page('invalid');
  assert.equal(root.lang, 'zh-CN');
  assert.equal(locale.t('运价确认'), '运价确认');
  change('zh-TW');
  assert.equal(locale.t('运价确认'), '運價確認');
  assert.equal(locale.t('登录'), '登入');
  assert.equal(locale.t('注册账号'), '註冊帳號');
  assert.equal(locale.t('注销'), '註銷');
  assert.equal(locale.t('FreightPilot 标志'), 'FreightPilot 標誌');
  change('en');
  assert.equal(locale.t('工作台概览'), 'Overview');
  assert.equal(locale.t('外部模型（询价将发往所填地址）'), 'External model (sends enquiries to the specified endpoint)');
  assert.equal(locale.t('没有注册成功，请看卡片上的提示。'), 'Registration failed. Check the message on the form.');
  assert.deepEqual(changes, [['freightpilot-language', 'zh-TW'], ['freightpilot-language', 'en']]);
  change('zh-CN');
  assert.equal(root.lang, 'zh-CN');
  const blocked = page('en', true);
  assert.equal(blocked.locale.language, 'zh-CN');
  blocked.change('en');
  assert.equal(blocked.root.lang, 'en');
});

test('storage events isolate theme, language and unrelated values', () => {
  const {listeners, locale, root, changes} = page('en');
  listeners.storage({key: 'freightpilot-theme', newValue: 'night'});
  assert.equal(locale.language, 'en');
  assert.equal(root.dataset.theme, 'night');
  listeners.storage({key: 'freightpilot-language', newValue: 'bad'});
  assert.equal(root.lang, 'en');
  listeners.storage({key: 'freightpilot-language', newValue: 'zh-TW'});
  assert.equal(root.lang, 'zh-TW');
  assert.equal(root.dataset.theme, 'night');
  assert.equal(changes.length, 0);
});

test('only complete UI templates are translated, values and literal special characters survive', () => {
  const {locale} = page('en');
  assert.equal(locale.t('本机存档已更新至第 8 版'), 'Local archive updated to version 8');
  assert.equal(locale.t('显示 3 / 15 个案例。'), 'Showing 3 of 15 cases.');
  assert.equal(locale.t('已注销 A$&登录。'), 'Removed A$&登录.');
  for (const value of ['工具-123-A', '询价原文 120 元', 'ABC-$& 500.20', 'USD 214.00', '客户说登录失败']) {
    assert.equal(locale.t(value), value);
  }
});

test('repeated display changes preserve implicit option values and skip raw content', () => {
  const {root, change} = page('zh-CN');
  const option = {...root, tagName: 'OPTION', childNodes: [], setAttribute(attr, value) { this[attr] = value; }};
  const label = {nodeType: 3, data: ' 已下单 ', parentElement: option};
  Object.defineProperty(option, 'value', {
    get() { return this.saved ?? label.data.trim(); }, set(value) { this.saved = value; }
  });
  option.childNodes.push(label);
  const raw = {...option, matches: () => true, childNodes: [{nodeType: 3, data: '已下单'}]};
  root.childNodes.push(option, raw);
  for (const [lang, text] of [['en', ' Ordered '], ['zh-TW', ' 已下單 '], ['zh-CN', ' 已下单 ']]) {
    change(lang);
    assert.equal(label.data, text);
    assert.equal(option.value, '已下单');
    assert.equal(raw.childNodes[0].data, '已下单');
  }
});

test('textarea placeholders change language without replacing original or unsaved text', () => {
  const {root, change} = page('zh-CN');
  const note = {nodeType: 3, data: '工作台概览'};
  const input = {
    ...root, tagName: 'TEXTAREA', value: '管理员', childNodes: [note], placeholder: '待补充',
    hasAttribute: key => key === 'placeholder',
    getAttribute(key) { return this[key]; },
    setAttribute(key, value) { this[key] = value; }
  };
  root.childNodes.push(input);
  for (const [lang, hint] of [['en', 'Missing details'], ['zh-TW', '待補充'], ['zh-CN', '待补充']]) {
    change(lang);
    assert.equal(input.placeholder, hint);
    assert.equal(note.data, '工作台概览');
    assert.equal(input.value, '管理员');
  }
});

test('monitoring replay translates the actual reports, including changed and expired alerts', async () => {
  const {shipmentDemoSource, demoWatchBills} = await import('../../../prototype/agent/shipment-demo-source.mjs');
  const {newWatch, checkWatch, reportsForView} = await import('../../../prototype/agent/shipment-watch.mjs');
  const {locale, change} = page('en');
  const reports = [];
  let now = Date.UTC(2026, 11, 1);
  const source = shipmentDemoSource({clock: () => now});
  const watches = [...demoWatchBills, 'DEMO-BR-1234567890'].map(bill => newWatch({bill}, now));
  for (let step = 0; step < 12; step++) {
    for (const w of watches) await checkWatch({reports}, w, source, now);
    now += 20000;
  }
  const items = reportsForView(watches, reports);
  assert.ok(items.some(r => r.superseded && r.key.startsWith('eta:')));
  assert.ok(items.some(r => r.key.startsWith('cutoff-near:') && r.customerDraft));
  assert.ok(items.some(r => r.key.startsWith('rolled:')));
  const original = JSON.stringify(items);
  const lines = items.flatMap(r => [r.title, r.detail, ...r.actions, r.superseded && '历史记录 · ' + r.superseded]).filter(Boolean);
  for (const line of lines) assert.doesNotMatch(locale.watchText(line), /\p{Script=Han}/u, line + ' → ' + locale.watchText(line));
  assert.match(locale.watchText('DEMO-WATCH-002 距截关 20 小时，还有 1 个箱子没进港'), /DEMO-WATCH-002 .*20 h.*1/);
  assert.equal(locale.watchText('预计 12月22日 17:30'), 'Estimated 12/22 17:30');
  assert.equal(locale.watchText('备注：登录 20 小时'), 'Notes: 登录 20 小时');
  change('zh-TW');
  for (const line of lines) assert.doesNotMatch(locale.watchText(line), /[柜关装进时预计货还转发运余]/u, line);
  change('zh-CN');
  for (const line of lines) assert.equal(locale.watchText(line), line);
  assert.equal(JSON.stringify(items), original);
});

test('dynamic counts, demo hints, rate bands and quote validation use complete messages', () => {
  const {locale, change} = page('en');
  assert.equal(locale.t('3 条未读，其中突发 1 条'), '3 unread · Alerts: 1');
  assert.equal(locale.t('3 条未读'), '3 unread');
  assert.equal(locale.t('0–5 档：1.5 m3 × 120，低于最低收费按 240'), 'Tier 0–5: 1.5 m3 × 120, minimum charge applied: 240');
  assert.equal(locale.t('最低 240'), 'Minimum 240');
  assert.equal(locale.t('15 – 以上'), '15 and above');
  assert.equal(locale.t('合计 35.00 CNY + 360.00 USD'), 'Total 35.00 CNY + 360.00 USD');
  assert.equal(locale.t('0–5 档：3 m3 × 120'), 'Tier 0–5: 3 m3 × 120');
  for (const text of [
    '演示提单（合成数据，开始监控后每 20 秒推进一步）：DEMO-WATCH-001、DEMO-WATCH-002。001 正常走完全程，002 演示截关临近和甩柜，003 演示改箱和海关查验。',
    '已开始监控 DEMO-WATCH-002。', '按档位，边界：下限不含，单位 m3', '运价已于 2026-12-06 到期',
    '报价有效期不能晚于运价本身的有效期（2026-12-06）', '报价单已过期，请重新试算并预览'
  ]) assert.doesNotMatch(locale.t(text), /\p{Script=Han}/u);
  change('zh-TW');
  assert.equal(locale.t('体积计重系数必须大于零'), '體積計重係數必須大於零');
  let dict;
  runInNewContext(read('messages.js'), {FPLocale: {add: messages => { dict = messages; }}});
  for (const [key, [tw]] of Object.entries(dict)) assert.doesNotMatch(tw, /[于余范柜采]|注明|備注|系數/, key);
});
