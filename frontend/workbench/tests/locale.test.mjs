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
