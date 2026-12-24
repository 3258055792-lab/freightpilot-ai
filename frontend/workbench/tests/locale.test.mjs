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
  const change = value => listeners.click({target: {closest: () => ({dataset: {languageSet: value}})}});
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

test('the language and day/night switches are plain buttons that show the current choice', () => {
  const {locale, root, change, listeners, changes} = page('zh-CN');
  assert.doesNotMatch(locale.controls, /<select/);
  assert.ok(locale.controls.includes(locale.picker));
  const buttons = [...locale.controls.matchAll(/<button type="button" data-(language|theme)-set="([^"]+)"[^>]* aria-label="([^"]+)" title="([^"]+)">/g)];
  assert.deepEqual(buttons.map(([, group, value, label]) => [group, value, label]), [
    ['language', 'zh-CN', '简体中文'], ['language', 'zh-TW', '繁體中文'], ['language', 'en', 'English'],
    ['theme', 'day', '白天模式'], ['theme', 'night', '黑夜模式']
  ]);
  for (const [, , , label, title] of buttons) assert.equal(title, label);
  // 语言名始终写各自的文字，不能被翻译
  assert.equal(locale.picker.match(/<span class="(?:full|short)" translate="no">/g).length, 6);

  const node = (key, value) => ({...root, dataset: {[key]: value}, childNodes: [], hasAttribute: name => name === 'data-' + key.replace('Set', '-set'), setAttribute(name, text) { this[name] = text; }});
  const languages = ['zh-CN', 'zh-TW', 'en'].map(value => node('languageSet', value));
  root.childNodes.push(...languages);
  for (const current of ['en', 'zh-TW', 'zh-CN']) {
    change(current);
    assert.deepEqual(languages.map(el => el['aria-pressed']), languages.map(el => String(el.dataset.languageSet === current)));
  }
  changes.length = 0;
  listeners.click({target: {closest: () => ({dataset: {themeSet: 'night'}})}});
  assert.equal(root.dataset.theme, 'night');
  assert.equal(root.lang, 'zh-CN');
  listeners.click({target: {closest: () => null}});
  assert.deepEqual(changes, [['freightpilot-theme', 'night']]);
});

test('the marker has a place for every choice, and the sign-in page keeps room for its bottom bar', () => {
  const css = read('preferences.css');
  // 标记的位置由 html 的 lang 和 data-theme 决定，首项在原位，其余各移一格
  assert.match(css, /\.fp-language::before\{width:33\.3333%\}/);
  assert.match(css, /html\[lang=zh-TW\] \.fp-language::before,html\[data-theme=night\] \.fp-theme::before\{transform:translateX\(100%\)\}/);
  assert.match(css, /html\[lang=en\] \.fp-language::before\{transform:translateX\(200%\)\}/);
  const bar = css.match(/#login-preferences\{[^}]*height:calc\((\d+)px \+ env\(safe-area-inset-bottom\)\)/)[1];
  const kept = [...read('login.html').matchAll(/100d?vh - (\d+)px/g)].map(match => match[1]);
  assert.deepEqual(kept, [bar, bar]);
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

test('status badges bind units, separators and class numbers after full sentence translation', () => {
  const {root, change} = page('en');
  const badge = {...root, matches: selector => selector === '.status-grid .badge', childNodes: []};
  const category = {nodeType: 3, data: '已确认 · 普货一类', parentElement: badge};
  const trial = {nodeType: 3, data: '基础运费已生成 · 3 CBM × 820 USD/CBM = 2460.00 USD', parentElement: badge};
  const plain = {...trial, parentElement: root};
  badge.childNodes.push(category, trial);
  root.childNodes.push(badge, plain);
  const formula = '3\u00a0CBM × 820\u00a0USD/CBM = 2460.00\u00a0USD';
  for (const [lang, label, prefix] of [
    ['zh-CN', '已确认\u00a0· 普货一类', '基础运费已生成'],
    ['zh-TW', '已確認\u00a0· 普貨一類', '基礎運費已生成'],
    ['en', 'Confirmed\u00a0· General cargo class\u00a01', 'Base freight calculated'],
    ['zh-CN', '已确认\u00a0· 普货一类', '基础运费已生成'],
  ]) {
    change(lang);
    assert.equal(category.data, label);
    assert.equal(trial.data, prefix + '\u00a0· ' + formula);
    assert.equal(plain.data, trial.data.replaceAll('\u00a0', ' '));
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

test('all 154 backend messages render in English and Traditional Chinese', () => {
  const {locale: en} = page('en');
  const {locale: tw} = page('zh-TW');
  const {locale: cn} = page('zh-CN');
  const cases = [
    // 运价与试算
    ["没有这个运价簿", "沒有這個運價簿"],
    ["核对人必须填写，且不超过 64 个字", "核對人必須填寫，且不超過 64 個字"],
    ["运价簿里没有这些卡：QA-1、QA-2", "運價簿裡沒有這些卡：QA-1、QA-2"],
    ["这些卡已经是已退回：QA-2", "這些卡已經是已退回：QA-2"],
    ["确认后的运价簿没有通过校验：", "確認後的運價簿沒有通過校驗："],
    ["这张卡的确认记录已变化，请刷新运价卡后重新试算", "這張卡的確認記錄已變化，請重新整理運價卡後重新試算"],
    ["运价簿里没有这张卡", "運價簿裡沒有這張卡"],
    ["这张卡还没有确认，不能试算", "這張卡還沒有確認，不能試算"],
    ["货物信息有误：weight_kg: 不是数字：'abc'", "貨物資訊有誤：weight_kg: 不是數字：'abc'"],
    ["报价还有待核费用，请核实并重新报价后再下单", "報價還有待核費用，請核實並重新報價後再下單"],
    ["件数: 不是数字：'abc'", "件數: 不是數字：'abc'"],
    ["QA：1–5 档不承运（N/A）", "QA：1–5 檔不承運（N/A）"],
    ["件数应为正整数", "件數應為正整數"],
    ["品名数", "品名數"],
    ["件数与逐件明细数量不一致，请核对", "件數與逐件明細數量不一致，請核對"],
    ["门槛按 CNY 写，申报货值是 USD，不做汇率换算", "門檻按 CNY 寫，申報貨值是 USD，不做匯率換算"],
    ["不足最低计费量 10 kg，按最低量计；", "不足最低計費量 10 kg，按最低量計；"],
    ["分区 A 超出末档", "分區 A 超出末檔"],
    ["QA：分区 A 没有末档价或超档加价", "QA：分區 A 沒有末檔價或超檔加價"],
    ["分区 A 末档 1–10 一口价 50，超出 2 kg，按每 1 加 5 计 2 步", "分區 A 末檔 1–10 一口價 50，超出 2 kg，按每 1 加 5 計 2 步"],
    ["QA：计费量 4 kg 不在任何档位内", "QA：計費量 4 kg 不在任何檔位內"],
    ["QA：1–5 档没有分区 A 的价格", "QA：1–5 檔沒有分區 A 的價格"],
    ["QA：超过首续重适用上限 20", "QA：超過首續重適用上限 20"],
    ["QA：代收金额币种与费项币种 USD 不同，不做汇率换算", "QA：代收金額幣別與費項幣別 USD 不同，不做匯率換算"],
    ["没有运价卡 QA-1", "沒有運價卡 QA-1"],
    ["这张运价卡还没有人工确认，不能用于试算", "這張運價卡還沒有人工確認，不能用於試算"],
    ["目的国不符：本卡适用 巴西", "目的國不符：本卡適用 巴西"],
    ["货类不符：本卡适用 普货", "貨類不符：本卡適用 普貨"],
    ["本卡按邮编分区计价，需要收件邮编", "本卡按郵遞區號分區計價，需要收件郵遞區號"],
    ["邮编不在分区表内，请人工核对是否偏远或不派送", "郵遞區號不在分區表內，請人工核對是否偏遠或不派送"],
    ["运价自 2027-01-01 起生效", "運價自 2027-01-01 起生效"],
    ["体积重：适用条件需要的信息缺失", "體積重：適用條件需要的資訊缺失"],
    ["本卡按逐件尺寸算体积重，需要每件的长宽高", "本卡按逐件尺寸算體積重，需要每件的長寬高"],
    ["本卡按条件启用体积重，判断需要的尺寸等信息缺失", "本卡按條件啟用體積重，判斷需要的尺寸等資訊缺失"],
    ["本卡按实重与体积重取大计费，需要总体积", "本卡按實重與體積重取大計費，需要總體積"],
    ["总毛重和总体积", "總毛重和總體積"],
    ["核对密度上限需要总毛重和总体积", "核對密度上限需要總毛重和總體積"],
    ["重量超过本卡上限 100", "重量超過本卡上限 100"],
    ["按三边之和计价只适用于单件，需要这一件的长宽高", "按三邊之和計價只適用於單件，需要這一件的長寬高"],
    ["三边之和", "三邊之和"],
    ["按实结算，金额待核定", "按實結算，金額待核定"],
    ["税费待核定", "稅費待核定"],
    ["（是否适用待核）", "（是否適用待核）"],
    ["适用条件需要的信息缺失", "適用條件需要的資訊缺失"],
    ["取较高者。", "取較高者。"],
    ["按QA的 3% 计，基数待核", "按QA的 3% 計，基數待核"],
    ["QA：基数涉及多个币种，不做汇率换算", "QA：基數涉及多個幣別，不做匯率換算"],
    ["没有适用于这票货的运费（例如城市不在表上）", "沒有適用於這票貨的運費（例如城市不在表上）"],
    ["含待人工核定的费项（按实结算、人工核定条款或税费），合计不包括这些费用，处理完之前报价不算完成", "含待人工核定的費項（按實結算、人工核定條款或稅費），合計不包括這些費用，處理完之前報價不算完成"],
    ["税费不由系统计算，须人工核定", "稅費不由系統計算，須人工核定"],
    ["按原币种分别合计，不做汇率换算。金额是内部试算，须经人工批准。", "按原幣別分別合計，不做匯率換算。金額是內部試算，須經人工批准。"],
    ["按单件尺寸或重量收费，需要逐件的长宽高和重量", "按單件尺寸或重量收費，需要逐件的長寬高和重量"],
    ["第 2 件缺少判断所需的尺寸或重量", "第 2 件缺少判斷所需的尺寸或重量"],
    ["第 2 件缺少重量", "第 2 件缺少重量"],
    ["5 件符合条件，整票只收一次", "5 件符合條件，整票只收一次"],
    ["3 件符合条件，逐件计收", "3 件符合條件，逐件計收"],
    // 客户报价单
    ["请填写客户名称", "請填寫客戶名稱"],
    ["报价方抬头不能超过 100 个字", "報價方抬頭不能超過 100 個字"],
    ["加价比例应为数字", "加價比例應為數字"],
    ["加价比例应在 0 到 200% 之间", "加價比例應在 0 到 200% 之間"],
    ["基础运费尚未核定，请先人工询价或改选有运费的运价卡，再生成客户报价单", "基礎運費尚未核定，請先人工詢價或改選有運費的運價卡，再生成客戶報價單"],
    ["另计费用含有 Excel 无法保存的字符，请清除特殊控制符后重新预览", "另計費用含有 Excel 無法儲存的字元，請清除特殊控制符後重新預覽"],
    ["试算没有通过", "試算沒有通過"],
    ["这次试算没有通过，不能出报价单：", "這次試算沒有通過，不能出報價單："],
    ["有费项系统算不了（", "有費項系統算不了（"],
    ["），请确认它们在报价单上写成「另计」后再生成", "），請確認它們在報價單上寫成「另計」後再生成"],
    ["这张运价卡的报价表没有写明有效期，请先人工确认运价仍然有效，再生成报价单", "這張運價卡的報價表沒有寫明有效期，請先人工確認運價仍然有效，再生成報價單"],
    ["请填写报价有效期（YYYY-MM-DD）", "請填寫報價有效期（YYYY-MM-DD）"],
    ["报价有效期不能早于报价日", "報價有效期不能早於報價日"],
    ["报价有效期最长 90 天", "報價有效期最長 90 天"],
    ["条款应为不超过 20 条的列表", "條款應為不超過 20 條的清單"],
    ["尚未到报价日，请按今天的日期重新试算并预览", "尚未到報價日，請按今天的日期重新試算並預覽"],
    ["预览后运价卡已被退回，请用已确认的运价重新预览", "預覽後運價卡已被退回，請用已確認的運價重新預覽"],
    ["预览后运价或货物信息失效，请重新试算并重新预览", "預覽後運價或貨物資訊失效，請重新試算並重新預覽"],
    ["预览之后运价有变化，请重新预览", "預覽之後運價有變化，請重新預覽"],
    ["报价单号无效", "報價單號無效"],
    ["没有这张报价单，请重新预览", "沒有這張報價單，請重新預覽"],
    ["这张报价单已有最终决定，不能更改，请重新预览", "這張報價單已有最終決定，不能更改，請重新預覽"],
    ["报价单尚未人工批准，不能打印或导出", "報價單尚未人工批准，不能列印或匯出"],
    ["报价单已拒绝，不能打印或导出，请重新预览", "報價單已拒絕，不能列印或匯出，請重新預覽"],
    ["这张旧报价单未启用人工确认，请重新预览", "這張舊報價單未啟用人工確認，請重新預覽"],
    ["同票报价必须登录并启用人工审批", "同票報價必須登入並啟用人工審批"],
    ["报价单号重复，请重试", "報價單號重複，請重試"],
    // 订单与物流
    ["请提供有效的业务编号", "請提供有效的業務編號"],
    ["找不到这票询价", "找不到這票詢價"],
    ["缺少询价版本，请刷新后重试", "缺少詢價版本，請重新整理後重試"],
    ["这票已下单，不能改写订单或报价", "這票已下單，不能改寫訂單或報價"],
    ["这票已有新版询价或报价，请刷新后核对最新版本", "這票已有新版詢價或報價，請重新整理後核對最新版本"],
    ["这张报价已被新版本替代，不能再审批或导出", "這張報價已被新版本替代，不能再審批或匯出"],
    ["请先核实客户确认并填写确认凭据编号（最多 120 字）", "請先核實客戶確認並填寫確認憑證編號（最多 120 字）"],
    ["必须按这票当前版本的报价单下单", "必須按這票目前版本的報價單下單"],
    ["这票已登记客户确认，不能覆盖原凭据", "這票已登記客戶確認，不能覆蓋原憑證"],
    ["当前报价单尚未获人工批准，不能下单", "目前報價單尚未獲人工批准，不能下單"],
    // 草稿与审批
    ["请先保存草稿", "請先儲存草稿"],
    ["请将询价原文保存在本版草稿中", "請將詢價原文儲存在本版草稿中"],
    ["草稿已更新", "草稿已更新"],
    ["审批已变化，请重新读取", "審批已變化，請重新讀取"],
    ["本版草稿待补充：", "本版草稿待補充："],
    ["本版仅保存为待核对草稿。请核对当前原文的目的国和运输方式，巴西海运确认后可申请试算。", "本版僅儲存為待核對草稿。請核對目前原文的目的國和運輸方式，巴西海運確認後可申請試算。"],
    ["本版目的国不适用巴西海运样例。", "本版目的國不適用巴西海運樣例。"],
    ["询价原文最多 8000 字", "詢價原文最多 8000 字"],
    ["选择合成来源 A 或 B", "選擇合成來源 A 或 B"],
    ["请刷新工作台，读取并保存本版询价原文和运输方式", "請重新整理工作台，讀取並儲存本版詢價原文和運輸方式"],
    ["旧页面没有提交询价原文。请刷新工作台，核对后重新保存。", "舊頁面沒有提交詢價原文。請重新整理工作台，核對後重新儲存。"],
    ["本版已经申请该类审批", "本版已經申請該類審批"],
    ["请先完成当前版本的试算", "請先完成目前版本的試算"],
    ["运价原件与审批快照不一致", "運價原件與審批快照不一致"],
    ["已生成合成内部报价草稿，等待另行审核。", "已生成合成內部報價草稿，等待另行審核。"],
    ["此版本没有巴西海运工作表", "此版本沒有巴西海運工作表"],
    ["缺少本来源版本的边界/整票/最低收费人工确认，不能计算", "缺少本來源版本的邊界/整票/最低收費人工確認，不能計算"],
    ["请提供原表中的一个准确货物类别；混装和自动商品分类尚不支持", "請提供原表中的一個準確貨物類別；混裝和自動商品分類尚不支援"],
    ["未评估所有附加费，试算不代表最终应付总价。", "未評估所有附加費，試算不代表最終應付總價。"],
    ["运价仍未审核，未确认当前有效期。", "運價仍未審核，未確認目前有效期。"],
    ["仅巴西海运单一明确类别；整票基础运费及明确选择的服务费。", "僅巴西海運單一明確類別；整票基礎運費及明確選擇的服務費。"],
    ["计价依据是公式，缓存值未经核实，请人工核对。", "計價依據是公式，快取值未經核實，請人工核對。"],
    ["该类别需单独询价或不可承运，请人工核对。", "該類別需單獨詢價或不可承運，請人工核對。"],
    ["5-10CBM 档未列单价，请人工询价。", "5-10CBM 檔未列單價，請人工詢價。"],
    ["请向运价负责人核实本票档位单价，或选用覆盖该档的运价来源后重新审批。", "請向運價負責人核實本票檔位單價，或選用覆蓋該檔的運價來源後重新審批。"],
    ["该类别缺少首档基础资料，请人工核对。", "該類別缺少首檔基礎資料，請人工核對。"],
    ["该档单价不是数值单元格，请人工核对。", "該檔單價不是數值儲存格，請人工核對。"],
    ["该类别体积重规则与当前支持规则不一致。", "該類別體積重規則與目前支援規則不一致。"],
    ["实际密度超过300KG/CBM；表内未明确超限换算，不能推测重量/300作为计费方数。", "實際密度超過300KG/CBM；表內未明確超限換算，不能推測重量/300作為計費方數。"],
    ["请核对整票总毛重及总体积。资料有误时更正并重新审批。资料无误时请运价负责人核定超限计费。", "請核對整票總毛重及總體積。資料有誤時更正並重新審批。資料無誤時請運價負責人核定超限計費。"],
    ["档位表头发生变化，请人工核对档位、币种和单位。", "檔位表頭發生變化，請人工核對檔位、幣別和單位。"],
    ["熏蒸商检费用原文未匹配已支持的单价和单位，请人工核对。", "燻蒸商檢費用原文未匹配已支援的單價與單位，請人工核對。"],
    ["付款、品名、单件规格、包装、派送和保险等条件性费用待核定。", "付款、品名、單件規格、包裝、派送和保險等條件性費用待核定。"],
    // 设置和存档，含 Node 与 Python 各自返回的“找不到这票询价”
    ["历史存档已有同名文件，请先核对并移走该文件", "歷史存檔已有同名檔案，請先核對並移走該檔案"],
    ["存档内容不是有效的工作台记录", "存檔內容不是有效的工作台記錄"],
    ["本机存档读不出来：存档内容无效或过大", "本機存檔讀不出來：存檔內容無效或過大"],
    ["存档内容无效或过大", "存檔內容無效或過大"],
    ["缺少存档版本", "缺少存檔版本"],
    ["存档写入失败，本机存档仍是上一版：EACCES", "存檔寫入失敗，本機存檔仍是上一版：EACCES"],
    ["案例提取只用本地模型，请手工填写或切换模型。", "案例提取只用本機模型，請手工填寫或切換模型。"],
    ["请输入客户询价原文（最多 8000 字）", "請輸入客戶詢價原文（最多 8000 字）"],
    ["本地模型暂时无法识别询价", "本機模型暫時無法辨識詢價"],
    ["模型未返回完整摘录，请重新识别或手工填写", "模型未返回完整摘錄，請重新辨識或手工填寫"],
    ["API 地址格式无效", "API 位址格式無效"],
    ["当前模式只允许本机模型地址（127.0.0.1、localhost 或 [::1]）", "目前模式只允許本機模型位址（127.0.0.1、localhost 或 [::1]）"],
    ["外部模型需要 HTTPS 地址", "外部模型需要 HTTPS 位址"],
    ["请填写模型 ID 和不含身份信息或查询参数的 API 地址", "請填寫模型 ID 和不含身分資訊或查詢參數的 API 位址"],
    ["模型连接失败 HTTP 503", "模型連線失敗 HTTP 503"],
    ["模型响应格式无效", "模型回應格式無效"],
    ["请选择数据来源", "請選擇資料來源"],
    ["接口地址格式无效", "介面位址格式無效"],
    ["外部接口需要 HTTPS 地址，本机接口可用 http://127.0.0.1", "外部介面需要 HTTPS 位址，本機介面可用 http://127.0.0.1"],
    ["接口地址不能含身份信息、查询参数或 #", "介面位址不能含身分資訊、查詢參數或 #"],
    ["未接入数据来源，无需测试", "未接入資料來源，無需測試"],
    ["外部模型需要在工作台逐票确认。", "外部模型需要在工作台逐票確認。"],
    ["本机运价库暂不可用", "本機運價庫暫不可用"],
    ["本机运价库返回了无效数据", "本機運價庫返回了無效資料"],
    ["找不到这票询价", "找不到這票詢價"],
    ["请先取得箱货监控权限。", "請先取得箱貨監控權限。"],
    ["请仅提交本步的确认信息，不能改写金额、身份或审批。", "請僅提交本步的確認資訊，不能改寫金額、身分或審批。"],
    ["当前浏览器无法生成案例编号，请通过 HTTPS 打开工作台。", "目前瀏覽器無法生成案例編號，請通過 HTTPS 開啟工作台。"],
  ];
  assert.equal(cases.length, 154);
  for (const [source, traditional] of cases) {
    assert.equal(cn.t(source), source);
    assert.equal(tw.t(source), traditional, source);
    const translated = en.t(source);
    assert.match(translated, /[a-z]/i, source);
    assert.doesNotMatch(translated, /\p{Script=Han}|\{\d+\}/u, source);
    const numbers = translated.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/\d+/g);
    assert.deepEqual(numbers?.sort(), source.match(/\d+/g)?.sort(), source);
  }
});

test('nested errors localize fields but preserve original inputs, fee names and unrelated counts', () => {
  const {locale, change} = page('en');
  const t = locale.t;
  assert.equal(t("货物信息有误：weight_kg: 不是数字：'abc'"), "Invalid cargo details: weight_kg: invalid number: 'abc'");
  assert.equal(t('货物信息有误：件数应为正整数'), 'Invalid cargo details: Pieces must be a positive integer');
  assert.equal(t('报价有效期最长 90 天'), 'The quote is valid for at most 90 days');
  assert.equal(t('请填写客户名称'), 'Required field: Customer name');
  assert.equal(t('文件费：需要件数'), '文件费: required: Pieces');
  assert.equal(t("件数: 不是数字：'登录$&'"), "Pieces: invalid number: '登录$&'");
  assert.equal(t("货物信息有误：件数: 不是数字：'A；登录'"), "Invalid cargo details: Pieces: invalid number: 'A；登录'");
  assert.equal(t('90 天'), '90 days');
  assert.equal(t('45-55 天'), '45-55 days');
  assert.equal(t('1.5 天'), '1.5 days');
  assert.equal(t('1.5 – 2.5 天'), '1.5 – 2.5 days');
  assert.equal(t('3~5 天'), '3~5 days');
  assert.equal(t('30 件'), '30 pcs');
  for (const unit of '条个本张项天处件月') {
    assert.doesNotMatch(t('预计 45-55 ' + unit), /\p{Script=Han}/u);
    for (const prefix of ['合成示例 5', 'abc', '1x', '-2', '1.2.3', '1-', '1-2-3', '合成示例 45-55']) {
      const line = prefix + ' ' + unit;
      assert.equal(t(line), line);
    }
  }
  for (const text of [
    '本版草稿待补充：具体品名、总体积、总毛重',
    '这次试算没有通过，不能出报价单：核对体积上限需要总体积；件数应为正整数',
    '货物信息有误：SKU 数应为正整数', '货物信息有误：品名数应为正整数',
    '货物信息有误：件数: 应为正数', '这些卡已经是已确认：QA-1',
    '税费待核定（是否适用待核）', '不足最低计费量 2 kg，按最低量计；0–5 档：2 kg × 3',
    '取较高者。按计费重量：2 kg × 3 = 6.00；按体积：3 m3 × 4 = 12.00',
    '本机运价库暂不可用：本机运价库返回了无效数据。请用 npm run workbench 启动工作台。',
  ]) assert.doesNotMatch(t(text), /\p{Script=Han}/u, text);
  const pending = '有费项系统算不了（文件费、海运费），请确认它们在报价单上写成「另计」后再生成';
  assert.match(t(pending), /^[^一-鿿]+文件费、海运费[^一-鿿]+$/u);
  change('zh-TW');
  assert.equal(t('货物信息有误：件数应为正整数'), '貨物資訊有誤：件數應為正整數');
  assert.equal(t('客户名称不能超过 100 个字'), '客戶名稱不能超過 100 個字');
  assert.equal(t('本版草稿待补充：具体品名、总体积、总毛重'), '本版草稿待補充：具體品名、總體積、總毛重');
  assert.equal(t('客户要求 5 条'), '客户要求 5 条');
  assert.ok(t(pending).includes('文件费、海运费'));
});

test('sentences that pages join from parts are translated part by part', () => {
  const {locale, change} = page('en');
  const {t} = locale;
  const both = (text, english, traditional) => {
    change('en');
    assert.equal(t(text), english);
    change('zh-TW');
    assert.equal(t(text), traditional);
  };
  both('巴西 · 海运 · 45-55 天 · 普货 · 30 件 · 3 m³', 'Brazil · Ocean · 45-55 days · General cargo · 30 pcs · 3 m³', '巴西 · 海運 · 45-55 天 · 普貨 · 30 件 · 3 m³');
  both('宁波 → 桑托斯', 'Ningbo → Santos', '寧波 → 桑托斯');
  both('已下单 →', 'Ordered →', '已下單 →');
  both('普货、带电', 'General cargo, With batteries', '普貨、帶電');
  both('本次未试算。请补充目的国、货类和整票总毛重。',
    'No calculation. Details needed: Destination country, Cargo type and Total gross weight.', '本次未試算。請補充目的國、貨類和整票總毛重。');
  // 认不出的几段保持原样，不会把整行都改掉
  both('南星贸易 · 海运', '南星贸易 · Ocean', '南星贸易 · 海運');
  both('普货、南星贸易', '普货、南星贸易', '普货、南星贸易');
  both('备注：上海 · 宁波', 'Notes: 上海 · 宁波', '備註：上海 · 宁波');
  // 一串单号或箱号，英文用逗号分隔
  both('DEMO-WATCH-001、DEMO-WATCH-002', 'DEMO-WATCH-001, DEMO-WATCH-002', 'DEMO-WATCH-001、DEMO-WATCH-002');
  change('en');
  assert.equal(locale.watchText('FPDU1000001、FPDU1000002 已装船，时间 12月23日 17:59（2/2 个箱子已装船）。'),
    'FPDU1000001, FPDU1000002 · Loaded, Time 12/23 17:59 (2/2 containers: Loaded).');
  change('zh-CN');
  assert.equal(t('巴西 · 海运'), '巴西 · 海运');
});

test('a count of one reads as singular in English', () => {
  const {locale: {t}} = page('en');
  for (const [text, english] of [['货箱监控 · 1 票监控中', 'Monitoring · 1 shipment'], ['货箱监控 · 12 票监控中', 'Monitoring · 12 shipments'],
    ['1 档单询', '1 tier on request'], ['3 张 · 1 张未确认', '3 cards · 1 pending'], ['确认 1 张运价卡', 'Confirm 1 rate card'],
    ['查卡 1 次（最近 1 张）', 'Rate lookups: 1 (last: 1 card)'], ['监控记录 1 条 · 含 0 条预警', 'Monitoring log: 1 entry · Alerts: 0'],
    ['1 天', '1 day'], ['45-55 天', '45-55 days']]) assert.equal(t(text), english);
});

test('the approval text and the receipt are translated line by line, names and amounts stay', () => {
  const {locale: {t}, change} = page('en');
  const approval = ['请核对本次试算：', '未能从原文唯一核实目的国、运输方式。请人工核对，不确定时先向客户补问。', '运价卡：合成拼箱 甲（运价簿 4 · 合成海运.xlsx）',
    '线路：巴西 · 海运 · 时效 45-55 天', '有效期：有效期至 2027-04-22（报价日 2026-12-23）', '货类：普货', '总重量：400 kg', '',
    '同一线路、货类还有 1 张可选的已确认运价卡：', '- 合成拼箱 乙（运价簿 5 · 时效 30-35 天 · 自 2026-12-01 起有效 · 需邮编）', '',
    '可以在下方改选其中一张，确认后按所选的卡计算。'].join('\n');
  assert.deepEqual(t(approval).split('\n'), ['Check this calculation:',
    'Not clearly stated in the message: Destination country, Transport mode. Check it yourself, and ask the customer if unsure.',
    'Rate card: 合成拼箱 甲 (Book 4 · 合成海运.xlsx)', 'Route: Brazil · Ocean · Transit 45-55 days', 'Valid until 2027-04-22 (quote date 2026-12-23)',
    'Cargo type: General cargo', 'Total weight: 400 kg', '', 'Other confirmed cards for this route and cargo type (1):',
    '- 合成拼箱 乙 (Book 5 · Transit 30-35 days · Valid from 2026-12-01 · Postcode required)', '',
    'You can pick another card below. The chosen card is used once you confirm.']);
  const receipt = ['计费重：400.00 kg', '海运费：0–5 档：3 m3 × 120 = 360.00 USD · 依据 合成-体积档!E5', '文件费：35.00 CNY · 依据 第 3 页',
    '待核：燃油附加费（按实结算） · 依据 表1!H5', '合计：35.00 CNY，360.00 USD'].join('\n');
  assert.deepEqual(t(receipt).split('\n').slice(0, 3), ['Chargeable weight: 400.00 kg',
    '海运费: Tier 0–5: 3 m3 × 120 = 360.00 USD · Source: 合成-体积档!E5', '文件费: 35.00 CNY · Source: page 3']);
  assert.match(t(receipt), /\nTo check: 燃油附加费 \([^\n]+\) · Source: 表1!H5\nTotal: 35\.00 CNY, 360\.00 USD$/);
  assert.equal(t('运费：取较高者。按计费重量：0–5 档：3 kg × 40 = 120.00；按三边之和：0–90 档一口价 150 = 150.00 = 150.00 CNY · 依据 第 2 页'),
    '运费: The higher amount applies. Chargeable weight: Tier 0–5: 3 kg × 40 = 120.00; Sum of dimensions: Tier 0–90: flat rate 150 = 150.00 = 150.00 CNY · Source: page 2');
  assert.equal(t('操作费：2 件符合条件，整票只收一次 = 200.00 CNY'), '操作费: Qualifying pieces: 2. Charged once per shipment = 200.00 CNY');
  change('zh-TW');
  assert.deepEqual(t(receipt).split('\n').slice(0, 3), ['計費重：400.00 kg',
    '海运费：0–5 檔：3 m3 × 120 = 360.00 USD · 依據 合成-体积档!E5', '文件费：35.00 CNY · 依據 第 3 頁']);
});

test('messages from the local service leave no Chinese behind in English', () => {
  const {locale: {t}} = page('en');
  // 会显示在页面上的提示，直接取自服务端源码；提示词、命令行和给客户的草稿不在此列
  const service = file => readFileSync(new URL('../../../prototype/agent/' + file, import.meta.url), 'utf8');
  const quoted = (source, pattern) => [...source.matchAll(pattern)].map(found => found[1]);
  const messages = [
    ...quoted(service('rate-tools.mjs'), /blocked\('([^']+)'\)/g),
    ...quoted(service('rate-inquiry.mjs'), /(?:reason|issue): '([^']+。)'[,}]/g),
    ...quoted(service('shipment-orders.mjs'), /(?:return |unavailable:|warning=|error:)'([^']+)'/g),
    ...quoted(service('haulsense-client.mjs'), /'([^']+。)'/g),
    ...quoted(service('container-tracking.mjs'), /'([^']+。)'/g),
  ];
  assert.ok(messages.length >= 50, String(messages.length));
  // 「请补充…」「无法确定唯一的…」由缺的几项拼成，单独一项和几项一起都要能译
  const list = items => new Intl.ListFormat('zh-CN').format(items);
  const missing = [...new Set(quoted(service('rate-inquiry.mjs'), /ask\.push\('([^']+)'\)/g))];
  assert.ok(missing.length >= 7, String(missing));
  for (const items of [...missing.map(item => [item]), missing.slice(0, 2), missing]) messages.push('本次未试算。请补充' + list(items) + '。');
  for (const items of [['整票总毛重'], ['整票总体积', '件数'], ['整票总毛重', '整票总体积', '件数']]) {
    messages.push('本次未试算。原文中无法确定唯一的' + list(items) + '。整票件数须为明确的正整数。请用公斤（kg）写明最新实测总毛重。' +
      '核对后请在询价原文中保留确认的整票数值，再点「开始询价」。');
  }
  for (const message of messages) assert.doesNotMatch(t(message), /\p{Script=Han}/u, message);
});

test('every sentence the calculation and the importer write has a translation', () => {
  const {locale: {t}} = page('en');
  const python = file => readFileSync(new URL('../../../prototype/' + file, import.meta.url), 'utf8');
  const chinese = /[\p{Script=Han}，。：；（）「」、]/u;
  const leaves = text => chinese.test(t(text));
  // 从计价源码取出句子模板，占位符换成数字；分成几行写的句子先接起来
  const calculation = python('rate_model.py').split('\ndef holds(')[1].split('\ndef main(')[0]
    .replaceAll('{TIER_STATES["manual"]}', '单询，金额待人工核定').replaceAll('{span}', '2.5–10').replace(/'\s*\n\s*f?'/g, '');
  const sentences = [...calculation.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)].map(found => found[1])
    .filter(text => /\p{Script=Han}/u.test(text)).map(text => text.replace(/\{[^{}]*\}/g, '7'));
  assert.ok(sentences.length >= 60, String(sentences.length));
  sentences.forEach((text, i) => {
    // 「，低于最低收费按 …」「，场景「…」」这类后半句跟在别的句子后面，「分区 … …」写在档位前面
    const whole = [text, '2.0 kg × 45' + text, sentences[i - 1] + text, text + ' 档：2.0 kg × 45'];
    assert.ok(whole.some(sentence => !leaves(sentence)), text + '  =>  ' + t(text));
  });
  const importer = python('import_rates.py');
  const notes = [/note_special\([^\n]*, f?'([^'\n]+)'\)/g, /'note': f?'([^'\n]+)'/g, /'(?:manual|refused)': '([^'\n]+)'/g]
    .flatMap(pattern => [...importer.matchAll(pattern)].map(found => found[1].replace(/\{[^{}]*\}/g, '7')));
  assert.ok(notes.length >= 8, String(notes.length));
  for (const note of notes) assert.doesNotMatch(t(note), chinese, note);
  const modes = python('rate_store.py').match(/^MODES = \{(.+)\}$/m)[1];
  for (const [, mode] of modes.matchAll(/: '([^']+)'/g)) assert.doesNotMatch(t(mode), chinese, mode);

  // 档位、分区和状态可以任意组合
  for (const span of ['0–2', '100–以上', '分区 Z2 2.5–10', '分区 Z2 100–以上']) {
    for (const text of [`${span} 档：12.0 kg × 3.5`, `${span} 档一口价 8`, `FEE：${span} 档不承运（原表 D3 写「ASK」）`,
      `${span} 档单询，金额待人工核定（原表 D3 写「ASK」）`]) assert.doesNotMatch(t(text), chinese, text + '  =>  ' + t(text));
  }
  for (const [text, english] of [
    ['运费：分区 Z2 2.5–10 档不承运（原表 C5 写「拒运」）', '运费: cargo not accepted in zone Z2, tier 2.5–10 (source sheet C5: “拒运”)'],
    ['分区 Z2 超出末档 档单询，金额待人工核定（原表 C5 写「单询」）',
      'Zone Z2 above the last tier is priced on request. Set the amount manually (source sheet C5: “单询”)'],
    ['申报货值 4000.00 × 2%，超过封顶按 60', 'Declared value 4000.00 × 2%, capped at 60'],
    ['2 件符合条件，逐件计收，超过封顶按 75', 'Qualifying pieces: 2. Charged per piece, capped at 75'],
    ['取较高者。按计费重量：不足最低计费量 1 kg，按最低量计；0–5 档：1 kg × 40 = 40.00；按三边之和：0–90 档一口价 150 = 150.00',
      'The higher amount applies. Chargeable weight: Below the minimum billable quantity of 1 kg. Minimum applied. Tier 0–5: 1 kg × 40 = 40.00; ' +
      'Sum of dimensions: Tier 0–90: flat rate 150 = 150.00'],
    ['海运费：需要40HQ 柜数', '海运费: required: Container count (40HQ)'],
    ['关税：门槛按 EUR 写，申报货值是 USD，不做汇率换算', '关税: the threshold is in EUR but “Declared value” is in USD. No currency conversion is applied.'],
    ['单询（待核）：原表 D4 写「单询」', 'On request (check). Source sheet D4: “单询”'], ['这一档燃油附加费', '燃油附加费 for this tier'],
    ['7-10 个工作日', '7-10 working days'], ['1 个工作日', '1 working day'],
    ['rate-A.xlsx / 巴西海运双清包税!F5：5-10CBM 档未列单价，请人工询价。 请向运价负责人核实本票档位单价，或选用覆盖该档的运价来源后重新审批。',
      'rate-A.xlsx / 巴西海运双清包税!F5: No unit rate listed for tier 5-10CBM. Request a rate manually. ' +
      'Confirm the unit rate for this tier with the rate manager or choose a source covering the tier and request approval again.'],
    ['rate-B.xlsx / 巴西海运双清包税!H5：实际密度超过300KG/CBM；表内未明确超限换算，不能推测重量/300作为计费方数。 ' +
      '请核对整票总毛重及总体积。资料有误时更正并重新审批。资料无误时请运价负责人核定超限计费。',
      'rate-B.xlsx / 巴西海运双清包税!H5: Density exceeds 300 kg/CBM. The sheet provides no conversion rule above this limit. ' +
      'Do not infer billable volume by dividing weight by 300. ' + t('请核对整票总毛重及总体积。资料有误时更正并重新审批。资料无误时请运价负责人核定超限计费。')],
    ['demo.xlsx / 巴西海运双清包税!B23：熏蒸商检费用原文未匹配已支持的单价和单位，请人工核对。',
      'demo.xlsx / 巴西海运双清包税!B23: The source fee for Fumigation and inspection does not match the supported rate and unit. Check manually.'],
    ['2026-12-01 至 2026-12-31', '2026-12-01 to 2026-12-31'], ['，', ', ']]) assert.equal(t(text), english);
});

test('every port name the globe can draw has a translation', () => {
  const list = read('globe-geo.js').split('const PORT_LIST = [')[1].split('\n];')[0];
  // 别名也算：旁边的列表直接显示船司给的港名，例如「盐田」
  const names = [...list.matchAll(/'([^']*\p{Script=Han}[^']*)'/gu)].map(found => found[1]);
  assert.ok(names.length >= 90, String(names.length));
  const {locale} = page('en');
  for (const name of names) assert.doesNotMatch(locale.t(name), /\p{Script=Han}/u, name);
  assert.match(read('home-globe.js'), /text: FPLocale\.t\(p\.name\)/);
});

test('every place, ship and step the tracking sources name has a translation', async () => {
  const {shipmentDemoSource} = await import('../../../prototype/agent/shipment-demo-source.mjs');
  const shown = new Set();
  const collect = value => {
    if (typeof value === 'string') { if (/\p{Script=Han}/u.test(value)) shown.add(value); }
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  // 把每条演示航程从头走到尾
  let now = Date.parse('2026-12-24T00:00:00Z');
  const source = shipmentDemoSource({stepSeconds: 20, clock: () => now});
  for (let step = 0; step < 14; step++, now += 20000) {
    for (const bill of [...source.watchBills, source.exampleBill, 'DEMO-BR-0123456789']) collect(await source.searchByBill(bill));
  }
  assert.ok(shown.size >= 40, String(shown.size));
  // 港口数据源的节点名，页面上写成「放舱 · 已标记」
  const port = readFileSync(new URL('fixtures/nbtos-tracking-source.mjs', import.meta.url), 'utf8');
  const stages = [...port.matchAll(/\['\w+', '([^']+)'\]/g)].map(found => found[1]);
  assert.equal(stages.length, 11);
  for (const stage of stages) shown.add(stage + ' · 已标记');
  const {t} = page('en').locale;
  for (const text of shown) assert.doesNotMatch(t(text), /\p{Script=Han}/u, text);
});

test('pending changes can be translated at once, before a page restores its scroll position', () => {
  const listeners = {};
  let pending = [];
  const text = data => ({nodeType: 3, data, isConnected: true, parentElement: {tagName: 'P', closest: () => null}});
  const root = {nodeType: 1, childNodes: [], dataset: {}, matches: () => false, hasAttribute: () => false};
  const context = {
    document: {documentElement: root, addEventListener: (name, fn) => { listeners[name] = fn; }, querySelectorAll: () => [], getElementById: () => null},
    window: {addEventListener() {}, dispatchEvent() {}}, Event,
    localStorage: {getItem: () => 'en', setItem() {}},
    MutationObserver: class { observe() {} takeRecords() { const records = pending; pending = []; return records; } }
  };
  runInNewContext(read('locale.js'), context);
  runInNewContext(read('messages.js'), context);
  listeners.DOMContentLoaded();
  const node = text('工作台概览');
  pending.push({type: 'childList', target: {isConnected: true, parentElement: null, matches: () => false}, addedNodes: [node]});
  context.FPLocale.flush();
  assert.equal(node.data, 'Overview');
  assert.equal(pending.length, 0);
  context.FPLocale.flush();
  assert.equal(node.data, 'Overview', 'nothing pending, nothing changes');
});
