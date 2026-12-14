import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeFileSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {storePython, rateStore} from './rate-store-client.mjs';
import {runRateInquiry, rateQuoteReceipt} from './rate-inquiry.mjs';

const prototype = fileURLToPath(new URL('..', import.meta.url));
const template = fileURLToPath(new URL('../../data/sample/rate-model/import-template.json', import.meta.url));
const baseUrl = 'http://127.0.0.1:9/v1';
const day = '2026-12-10';  // 合成卡的有效期截至 2027-03-31，测试固定报价日
const call = (name, args, id) => ({role: 'assistant', tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}]});
function model(...answers) {
  const requests = [];
  return {requests, fetchImpl: async (url, options) => {
    requests.push(JSON.parse(options.body));
    assert(answers.length, 'unexpected extra model request');
    return {ok: true, json: async () => ({choices: [{message: answers.shift(), finish_reason: 'stop'}]})};
  }};
}
const approve = decision => ({calls: [], request(input) { this.calls.push(input); return Promise.resolve(decision); }});

function store(t, confirm = ['AIR-美国-带电', 'AIR-美国-普货']) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-rate-inquiry-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const rateDb = join(dir, 'rates.db'), xlsx = join(dir, 'synthetic-quotes.xlsx');
  const env = {...process.env, PYTHONUTF8: '1'};
  execFileSync(storePython, ['-c', 'import sys; from tests.synthetic_workbook import build; build(sys.argv[1])', xlsx], {cwd: prototype, env});
  execFileSync(storePython, ['rate_store.py', 'import', xlsx, template, '--db', rateDb], {cwd: prototype, env, stdio: 'ignore'});
  return {rateDb, ready: confirm.length
    ? rateStore({op: 'review', book: 1, action: 'confirm', cards: confirm, by: '合成核对人'}, rateDb)
    : Promise.resolve()};
}

const inquiry = '目的国：美国，空运，货名：蓝牙耳机，货物类别：带电，0.3CBM，50kg，3箱';
const quoteArgs = {book: 1, card: 'AIR-美国-带电', destination_country: '美国', category: '带电', weight_kg: '50', volume_m3: '0.3', pieces: 3};

test('an inquiry finds a confirmed card, waits for the operator, then prices it from the store', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const stub = model(
    call('rate_cards_find', {destination_country: '美国', mode: 'air', category: '带电'}, 'a'),
    call('rate_quote', quoteArgs, 'b'));
  const approval = approve('allowed-once');
  const result = await runRateInquiry({date: day, prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: stub.fetchImpl});
  assert.equal(result.status, 'quoted');
  // The model was told which routes the confirmed cards cover, and only those.
  const system = stub.requests[0].messages[0].content;
  assert.match(system, /美国 · 空运（mode=air）· 货类：带电、普货|美国 · 空运（mode=air）· 货类：普货、带电/);
  assert.doesNotMatch(system, /德国|巴西/);
  // The finder returns cards without prices.
  const found = stub.requests[1].messages.at(-1);
  assert.equal(found.role, 'tool');
  assert.deepEqual(JSON.parse(found.content).cards.map(c => c.card), ['AIR-美国-带电']);
  assert.doesNotMatch(found.content, /amount|totals/);
  // The operator saw this card and these inputs before anything was priced.
  assert.equal(approval.calls.length, 1);
  assert.match(approval.calls[0].reason, /AIR 美国 带电（运价簿 1 · synthetic-quotes\.xlsx）/);
  assert.match(approval.calls[0].reason, /总重量：50 kg\n总体积：0\.3 m³\n件数：3/);
  const direct = await rateStore({op: 'quote', book: 1, card: 'AIR-美国-带电', date: day, shipment: {destination_country: '美国', category: '带电', weight_kg: '50', volume_m3: '0.3', pieces: 3}}, rateDb);
  assert.deepEqual(result.quote.result.totals, direct.body.totals);
  const receipt = rateQuoteReceipt(result.quote);
  assert.equal(receipt.ok, true);
  assert.match(receipt.text,/依据 横向重量档!D4/);
  assert.match(receipt.text, /^运价卡：AIR 美国 带电（运价簿 1 · synthetic-quotes\.xlsx）\n线路：美国 · 空运/);
  assert.match(receipt.text, new RegExp('合计：' + Object.entries(direct.body.totals).map(([c, a]) => a + ' ' + c).join('，')));
});

test('a missing base rate never leaves a zero or surcharge-only total in a model receipt',()=>{
  const card={name:'合成',country:'美国',mode_label:'空运'};
  for(const lines of [[],[{kind:'fee',name:'其他费用',amount:'20.00',currency:'CNY',source:{page:2}}]]){
    const result={status:'ok',lines,totals:lines.length?{CNY:'20.00'}:{},pending_lines:[
      {name:'运费',kind:'freight',note:'单询',source:{sheet:'合成表',range:'E4:F4'}}]};
    const receipt=rateQuoteReceipt({card,result});
    assert.equal(receipt.ok,false);
    assert.match(receipt.text,/基础运费尚未核定/);
    assert.match(receipt.text,/合成表!E4:F4/);
    if(lines.length)assert.match(receipt.text,/第 2 页/);
    assert.doesNotMatch(receipt.text,/合计：/);
  }
});

test('a rejected review prices nothing', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const stub = model(call('rate_quote', quoteArgs, 'a'));
  const result = await runRateInquiry({date: day, prompt: inquiry, rateDb, approval: approve('denied'), baseUrl, fetchImpl: stub.fetchImpl});
  assert.equal(result.status, 'not_calculated');
  assert.equal(result.reason, '本次未试算。操作员没有确认。');
  assert.equal(result.events.filter(e => e.type === 'tool_result')[0].result.result, undefined);
});

test('pending cards and other categories cannot be priced, even if the model names them', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const args of [{...quoteArgs, card: 'AIR-美国-纺织', category: '纺织'}, {...quoteArgs, category: '普货'}]) {
    const approval = approve('allowed-once');
    const result = await runRateInquiry({date: day, prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', args, 'a')).fetchImpl});
    assert.equal(result.status, 'not_calculated');
    assert.match(result.reason, /不是该目的国、该货类的已确认运价卡/);
    assert.equal(approval.calls.length, 0);
  }
});

test('explicit route conflicts stop before approval even when the wrong card and arguments agree', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const wrongCategory = {...quoteArgs, card: 'AIR-美国-普货', category: '普货'};
  const approval = approve('allowed-once');
  for (const [prompt, args, expected] of [
    [inquiry, wrongCategory, '货类'],
    ['美国空运带电货，0.3CBM，50kg，3箱', wrongCategory, '货类'],
    [inquiry.replace('美国', '德国'), quoteArgs, '目的国'],
    [inquiry.replace('目的国：美国', '从美国空运到德国'), quoteArgs, '目的国'],
    [inquiry.replace('目的国：美国', '这票从美国发德国'), quoteArgs, '目的国'],
    [inquiry.replace('目的国：美国', '目的国美国，目的国已改为巴西'), quoteArgs, '目的国'],
    [inquiry.replace('目的国：美国', '经美国中转，最终发往巴西'), quoteArgs, '目的国'],
    [inquiry.replace('空运', '海运'), quoteArgs, '运输方式'],
    [inquiry.replace('空运', '空运，改为海运'), quoteArgs, '运输方式'],
    ['从中国走海运到美国，带电，0.3CBM，50kg，3箱', quoteArgs, '运输方式'],
    ['Country of destination: Germany; Transport mode: air; 带电，0.3CBM，50kg，3箱', quoteArgs, '目的国'],
    ['País de destino: Estados Unidos; Modal: marítimo; 带电，0.3CBM，50kg，3箱', quoteArgs, '运输方式'],
  ]) {
    const result = await runRateInquiry({date: day, rateDb, prompt, approval, baseUrl, fetchImpl: model(call('rate_quote', args, 'a')).fetchImpl});
    assert.equal(result.status, 'not_calculated', prompt);
    assert.match(result.reason, new RegExp(expected + '与客户原文不一致'));
    assert.equal(result.quote, undefined);
    assert.equal(approval.calls.length, 0);
  }
});

test('a workbench reply can correct the route or category before operator review', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const original = '美国空运，带电，0.3CBM，3箱';
  const approval = approve('allowed-once');
  const submit = async prompt => {
    const stub = model(call('rate_quote', quoteArgs, 'a'));
    const result = await runRateInquiry({date: day, rateDb, prompt, approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(stub.requests[0].messages[1].content, prompt);
    return result;
  };
  for (const [update, field] of [
    ['改为海运', '运输方式'], ['运输方式改走海运', '运输方式'],
    ['目的国改为德国', '目的国'], ['货类改为普货', '货类'],
    ['请改成德国', '目的国'], ['改到德国', '目的国'], ['目的国换成德国', '目的国'],
    ['改走海运到美国', '运输方式'], ['改为海运到巴西', '目的国'],
    ['改为巴西海运', '目的国'], ['改为美国海运', '运输方式'],
    ['请改走海运', '运输方式'], ['这次改走海运', '运输方式'], ['改用海运', '运输方式'],
    ['改走海运到巴西圣保罗', '运输方式'],
  ]) {
    const result = await submit(original + '\n客户补充回复：' + update + '，总毛重50kg。');
    assert.equal(result.status, 'not_calculated', update);
    assert.match(result.reason, new RegExp(field + '与客户原文不一致'));
    assert.equal(result.quote, undefined);
  }
  assert.equal(approval.calls.length, 0);
  const corrected = await submit(original + '\n客户补充回复：改为海运到巴西。\n客户补充回复：改回空运到美国，总毛重50kg。');
  assert.equal(corrected.status, 'quoted', corrected.reason);
  assert.equal(approval.calls.length, 1);
  assert.doesNotMatch(approval.calls[0].reason, /未能从原文唯一核实/);
  const restored = await submit(inquiry + '\n客户补充回复：改为海运。\n客户补充回复：还是改为空运。');
  assert.equal(restored.status, 'quoted', restored.reason);
  assert.equal(approval.calls.length, 2);
  assert.doesNotMatch(approval.calls[1].reason, /未能从原文唯一核实/);
  const returned = await submit(inquiry + '\n客户补充回复：改到德国。\n客户补充回复：还是改回美国。');
  assert.equal(returned.status, 'quoted', returned.reason);
  assert.doesNotMatch(approval.calls[2].reason, /未能从原文唯一核实/);
});

test('an unresolved country correction asks for the country instead of using the previous destination', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const stub = model(call('rate_quote', quoteArgs, 'a'));
  const approval = approve('allowed-once');
  const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：目的国改为待定。',
    approval, baseUrl, fetchImpl: stub.fetchImpl});
  assert.equal(result.status, 'not_calculated');
  assert.match(result.reason, /核对.*最新目的国/);
  assert.equal(result.question, '您好，想跟您确认一下，这票货要发往哪个国家？谢谢！');
  assert.equal(stub.requests.length, 0);
  assert.equal(approval.calls.length, 0);
});

test('an amended weight cannot leave an older kg total in use when the new value needs verification', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const stub = model(call('rate_quote', quoteArgs, 'a'));
  const approval = approve('allowed-once');
  for (const update of ['重量改为0.08吨', '总毛重改成0.08 t', '改为0.08吨', '总毛重改成80',
    '总毛重改为８０公斤', '总毛重改为80㎏', '总毛重改为约80公斤', '以最新总毛重为准，约80公斤', '毛重改为80公斤']) {
    const prompt = inquiry.replace('50kg', '整票总毛重50kg') + '\n客户补充回复：' + update + '。';
    const result = await runRateInquiry({date: day, rateDb, prompt, approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(result.status, 'not_calculated', update);
    assert.match(result.reason, /核对.*保留确认/, update);
    assert.equal(result.question, '您好，想跟您确认一下，含包装在内，整票总毛重是多少公斤？谢谢！');
    assert.equal(result.quote, undefined);
  }
  assert.equal(stub.requests.length, 0);
  assert.equal(approval.calls.length, 0);
});

test('reweighing in non-kg units asks for confirmed kilograms before approval or a quote request', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const reply of [
    '复磅后总毛重是0.08吨', '过磅后毛重0.08吨', '仓库称重总毛重 0.08 吨',
    '複磅後總毛重是0.08噸', '過磅後毛重0.08噸', '倉庫稱重總毛重 0.08 噸',
    '货重0.08吨', '仓库实重160斤', '过秤后0.08吨', '過秤後0.08噸',
    '重量改为0.08吨', '复磅后是0.08 t左右', '倉庫過磅後為160斤', '重新称重约176磅',
    '实际测得 176 lb 是整票毛重', '仓库称重结果为176 LBS（含包装）', '仓库复称后为80000克',
  ]) {
    const approval = approve('allowed-once');
    const stale = model(call('rate_quote', quoteArgs, 'stale'));
    const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：' + reply + '。',
      approval, baseUrl, fetchImpl: stale.fetchImpl});
    assert.equal(result.status, 'not_calculated', reply);
    assert.match(result.question, /整票总毛重是多少公斤/, reply);
    assert.equal(stale.requests.length, 0, reply);
    assert.equal(approval.calls.length, 0, reply);
    assert.ok(!result.events.some(e => e.type === 'tool_call' && e.name === 'rate_quote'), reply);
    assert.equal(result.quote, undefined, reply);
  }
});

test('explicit confirmed 50 kg and 80 kg totals still reach approval and price the matching shipment', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const [kg, unit, total] of [['50', 'kg', '1850.00'], ['80', 'kg', '2960.00'], ['80', '公斤', '2960.00']]) {
    const prompt = inquiry.replace('50kg', '复磅后确认整票总毛重为' + kg + ' ' + unit);
    const approval = approve('allowed-once');
    const stub = model(call('rate_quote', {...quoteArgs, weight_kg: kg}, 'confirmed'));
    const result = await runRateInquiry({date: day, rateDb, prompt, approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(result.status, 'quoted', result.reason);
    assert.equal(approval.calls.length, 1);
    assert.equal(result.quote.shipment.weight_kg, kg);
    assert.equal(result.quote.result.totals.CNY, total);
  }
});

function quantityConversation(t) {
  const {rateDb, ready} = store(t);
  const reply = (prompt, text) => prompt + '\n客户补充回复：' + text;
  const reweighed = reply(inquiry, '复磅后总毛重是0.08吨。');
  async function submit(prompt, args) {
    await ready;
    const stub = model(call('rate_quote', args, 'quote'));
    const approval = approve('allowed-once');
    const result = await runRateInquiry({date: day, rateDb, prompt, approval, baseUrl, fetchImpl: stub.fetchImpl});
    return {result, approval, requests: stub.requests};
  }
  async function pending(prompt, question = /整票总毛重是多少公斤/) {
    const {result, approval, requests} = await submit(prompt, {...quoteArgs, weight_kg: '80'});
    assert.equal(result.status, 'not_calculated', prompt);
    assert.match(result.question, question, prompt);
    assert.equal(requests.length, 0, prompt);
    assert.equal(approval.calls.length, 0, prompt);
    assert.equal(result.events.length, 0, prompt);
    assert.equal(result.quote, undefined);
    return result.question;
  }
  async function priced(prompt, kg, total) {
    const {result, approval, requests} = await submit(prompt, {...quoteArgs, weight_kg: kg});
    assert.equal(result.status, 'quoted', prompt + ' ' + result.reason);
    assert.equal(requests[0].messages[1].content, prompt);
    assert.equal(approval.calls.length, 1);
    assert.ok(approval.calls[0].reason.includes('总重量：' + kg + ' kg'));
    assert.equal(result.quote.shipment.weight_kg, kg);
    assert.equal(result.quote.result.totals.CNY, total);
  }
  return {reply, reweighed, submit, pending, priced};
}

test('a later confirmed shipment total resolves only the pending field across customer replies', async t => {
  const {reply, reweighed, submit, pending, priced} = quantityConversation(t);
  const confirmed = reply(reweighed, '整票总毛重：80公斤。');
  await pending(reweighed, /公斤/);
  await priced(confirmed, '80', '2960.00');
  await priced(reply(reply(confirmed, '过秤后0.08吨'), '最新确认的整票总毛重80 kg'), '80', '2960.00');
  const stale = await submit(confirmed, quoteArgs);
  assert.equal(stale.result.status, 'not_calculated');
  assert.equal(stale.approval.calls.length, 0);
  for (const text of ['每箱80 kg', '每箱总毛重80公斤', '整票总毛重约80kg', '预计整票总毛重80公斤',
    '整票总毛重80公斤左右', '整票总毛重80kg，约90kg', '整票总毛重80kg，总毛重90kg', '整票总毛重80公斤，过秤后0.09吨']) {
    await pending(reply(reweighed, text), /公斤/);
  }
  for (const text of ['货重改为0.09吨', '0.09吨', '整票总毛重90kg', '实重约90kg']) {
    await pending(reply(confirmed, text), /公斤/);
  }

  const changes = reply(inquiry, '总体积改为800升，箱数改为约6箱');
  await pending(changes, /立方米.*多少件/);
  const volume = reply(changes, '整票总体积：0.8立方米');
  await pending(volume, /多少件/);
  await pending(reply(volume, '总箱数：6箱左右'), /多少件/);
  await pending(reply(changes, '整票总体积约0.8方，总箱数6箱'), /立方米/);
  await pending(reply(volume, '总箱数6箱，总件数7件'), /多少件/);
  const revised = await submit(reply(volume, '整票总箱数：6箱'), {...quoteArgs, pieces: 6, volume_m3: '0.8'});
  assert.equal(revised.result.status, 'quoted', revised.result.reason);
  assert.equal(revised.result.quote.shipment.volume_m3, '0.8');
  assert.equal(revised.result.quote.shipment.pieces, 6);
});

test('a bare kg answer resolves a gross-weight question only as a single exact reply', async t => {
  const {reply, reweighed, pending, priced} = quantityConversation(t);
  await pending(reweighed);
  for (const text of ['80公斤', '80kg', '80 kg。']) {
    await priced(reply(reweighed, text), '80', '2960.00');
  }
  for (const text of ['80', '每箱80公斤', '约80公斤', '80kg左右', '80kg，90kg', '80公斤，0.08吨', '80kg，3箱']) {
    await pending(reply(reweighed, text));
  }
  const volume = reply(inquiry, '总体积改为800升');
  assert.doesNotMatch(await pending(volume, /立方米/), /公斤/);
  await pending(reply(volume, '80公斤'), /立方米/);
  const packageInfo = reply('美国空运，带电，整票总毛重50kg，整票总体积0.3方，共3箱', '每箱毛重10kg，总体积改为800升');
  assert.doesNotMatch(await pending(packageInfo, /立方米/), /公斤/);
  await pending(reply(reply(packageInfo, '80公斤'), '整票总体积0.3方'));
  const afterWeight = reply(reply(reweighed, '整票总毛重80公斤'), '总体积改为800升');
  assert.doesNotMatch(await pending(afterWeight, /立方米/), /公斤/);
  await pending(reply(reply(afterWeight, '90kg'), '整票总体积0.3方'));
});

test('a second weight revision needs a new confirmation and never approves the stale weight', async t => {
  const {reply, reweighed, submit, pending, priced} = quantityConversation(t);
  const confirmed = reply(reweighed, '整票总毛重：80公斤');
  await priced(confirmed, '80', '2960.00');
  const changed = reply(confirmed, '整票总毛重改为90kg');
  await pending(changed);
  const latest = reply(changed, '整票总毛重：90公斤');
  await priced(latest, '90', '3330.00');
  const stale = await submit(latest, {...quoteArgs, weight_kg: '80'});
  assert.equal(stale.result.status, 'not_calculated');
  assert.match(stale.result.reason, /总毛重与客户原文不一致/);
  assert.equal(stale.approval.calls.length, 0);
  assert.equal(stale.result.quote, undefined);
  await pending(reply(changed, '整票总毛重90公斤，整票总毛重80公斤'));
  await pending(reply(changed, '整票总毛重：80公斤'));
  await pending(reply(latest, '过秤后0.1吨'));
  const changedAgain = reply(changed, '整票总毛重改为95kg');
  await pending(changedAgain);
  await priced(reply(changedAgain, '95公斤'), '95', '3515.00');
});

test('25 customer corrections cannot send a stale amount, route or category to approval', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const stub = model(call('rate_quote', quoteArgs, 'a'));
  const approval = approve('allowed-once');
  const groups = [
    [/公斤/, ['修正为80公斤', '改成80斤', '总毛重改为0.08吨', '重量变成80公斤', '亲，重量改为0.08吨',
      '最终重量是0.08 吨', '请注意重量改成80kg', '刚刚称过，实际0.08吨', '请按最新的重量0.08t',
      '更正一下，是80kg', '重量不是50kg，是80公斤']],
    [/立方米/, ['总体积改为约0.8方', '总体积改为0.8', '体积换成0.8立方米', '0.3方错了，应为0.9方', '总体积改为0.8CBM']],
    [/多少件/, ['件数改为10件', '箱数改为10', '总箱数改为8箱', '箱数改为约4箱']],
    [/国家/, ['收货地址变成德国柏林']],
  ];
  for (const [question, replies] of groups) {
    for (const reply of replies) {
      const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：' + reply + '。',
        approval, baseUrl, fetchImpl: stub.fetchImpl});
      assert.equal(result.status, 'not_calculated', reply);
      assert.match(result.question, question, reply);
    }
  }
  assert.equal(stub.requests.length, 0);
  for (const reply of ['换个货物，货类改为普货', '客户改成发法国', '目的地改成新加坡', '改到德国']) {
    const stale = model(call('rate_quote', quoteArgs, 'stale'));
    const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：' + reply + '。',
      approval, baseUrl, fetchImpl: stale.fetchImpl});
    assert.equal(result.status, 'not_calculated', reply);
    assert.match(result.reason, /与客户原文不一致/);
  }
  assert.equal(approval.calls.length, 0);
});

test('updates in tonnes and traditional characters cannot leave the prior price in force', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once'), stub = model();
  for (const weight of ['50kg', '总毛重50']) {
    const original = inquiry.replace('50kg', weight);
    for (const reply of ['毛重更新到0.08吨', '毛重调整至0.08吨', '總毛重調整到0.08噸', '毛重修正：0.08吨',
      '总毛重变更到0.08吨', '更正一下重量，0.08吨', '现在是0.08吨', '实际称重是80斤']) {
      const result = await runRateInquiry({date: day, rateDb, prompt: original + '\n客户补充回复：' + reply,
        approval, baseUrl, fetchImpl: stub.fetchImpl});
      assert.equal(result.status, 'not_calculated', reply);
      assert.match(result.question, /公斤/);
    }
  }
  for (const [reply, question] of [['件數改爲10件', /多少件/], ['總體積更新至0.8方', /立方米/],
    ['改为800升', /立方米/], ['总体积改为0.8，箱数改成5', /立方米.*多少件/]]) {
    const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：' + reply,
      approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(result.status, 'not_calculated', reply);
    assert.match(result.question, question);
  }
  assert.equal(stub.requests.length, 0);
  assert.equal(approval.calls.length, 0);
});

test('postal changes invalidate the earlier zone without re-asking a clearly supplied code', async t => {
  const {rateDb, ready} = store(t, ['TRUCK']);
  await ready;
  const prompt = '美国卡派，普货，总毛重10kg，3箱，收件邮编10001\n客户补充回复：';
  const approval = approve('allowed-once');
  const stub = model();
  for (const reply of ['收件邮编改为90001', '请将邮编更正为90001', '收件郵編更新至90001', '收件人邮编改为待定']) {
    const result = await runRateInquiry({date: day, rateDb, prompt: prompt + reply,
      approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(result.status, 'not_calculated', reply);
    assert.match(result.reason, /只保留最新的收件邮编/);
    assert.equal(Boolean(result.question), reply.includes('待定'));
  }
  assert.equal(stub.requests.length, 0);
  assert.equal(approval.calls.length, 0);
});

test('a confirmed gross weight or a correction to a different field remains usable', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const original = '美国空运，带电，整票总体积0.3CBM，整票总毛重50kg，共3箱';
  for (const [before, reply] of [
    [inquiry.replace('50kg，', ''), '总毛重50kg'],
    [original, '补价改为80元，改为送货上门'],
    [original, '每箱毛重改为约16公斤，净重改成0.045吨'],
    [original, '不要把重量改为0.08吨，目的国不要换成德国'],
  ]) {
    const approval = approve('allowed-once');
    const result = await runRateInquiry({date: day, rateDb, prompt: before + '\n客户补充回复：' + reply + '。',
      approval, baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
    assert.equal(result.status, 'quoted', reply + ' ' + result.reason);
    assert.equal(approval.calls.length, 1);
    assert.equal(result.quote.shipment.weight_kg, '50');
  }
});

test('a cancelled service needs a replacement before the model can propose a card', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once');
  const stub = model(call('rate_quote', quoteArgs, 'a'));
  for (const update of ['取消空运', '不要空运了', '不走空运了', '空运取消', '取消空运吧']) {
    const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：' + update + '。',
      approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(result.status, 'not_calculated', update);
    assert.match(result.reason, /取消/);
    assert.equal(result.question, '您好，想跟您确认一下，您希望走哪种运输方式？谢谢！');
    assert.equal(result.quote, undefined);
  }
  assert.equal(stub.requests.length, 0);
  assert.equal(approval.calls.length, 0);
  const changed = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：取消空运，改为海运。',
    approval, baseUrl, fetchImpl: stub.fetchImpl});
  assert.equal(changed.status, 'not_calculated');
  assert.match(changed.reason, /取消/);
  assert.equal(changed.question, undefined);
  assert.equal(approval.calls.length, 0);
  for (const update of ['不要取消空运', '请不要取消空运', '上次取消空运', '如果取消空运', '取消空运险',
    '请不要改走海运', '如果这次改走海运', '取消空运，改回空运']) {
    const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：' + update + '。',
      approval, baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
    assert.equal(result.status, 'quoted', update);
  }
});

test('a customer cancelling the whole inquiry stops before model and review without a follow-up', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once');
  const stub = model(call('rate_quote', quoteArgs, 'a'));
  for (const update of ['取消本次询价', '这票取消，不用报价了', '不用报价了', '这票取消']) {
    const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：' + update + '。',
      approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(result.status, 'not_calculated', update);
    assert.match(result.reason, /停止本次询价/);
    assert.equal(result.question, undefined);
    assert.equal(result.quote, undefined);
    assert.deepEqual(result.events, []);
  }
  assert.equal(stub.requests.length, 0);
  assert.equal(approval.calls.length, 0);
  for (const update of ['请不要取消本次询价', '如果取消本次询价', '如果取消', '上次不用报价了']) {
    const result = await runRateInquiry({date: day, rateDb, prompt: inquiry + '\n客户补充回复：' + update + '。',
      approval, baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
    assert.equal(result.status, 'quoted', update);
  }
});

test('changing a previously declared battery shipment to general cargo flags it at review', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const args = {...quoteArgs, category: '普货', card: 'AIR-美国-普货'};
  for (const [prompt, warning] of [
    [inquiry + '\n客户补充回复：货类改为普货。', true],
    [inquiry.replace('带电', '普货') + '\n客户补充回复：不带电。', false],
  ]) {
    const approval = approve('denied');
    const result = await runRateInquiry({date: day, rateDb, prompt, approval, baseUrl,
      fetchImpl: model(call('rate_quote', args, 'a')).fetchImpl});
    assert.equal(approval.calls.length, 1, prompt);
    assert.equal(/带电.*普货.*核实/.test(approval.calls[0].reason), warning);
    assert.equal(result.status, 'not_calculated');
    assert.equal(result.quote, undefined);
  }
});

test('origin, transit, old and negated statements do not overrule a current request; uncertainty goes to the operator', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const [route, warning] of [
    ['从德国空运到美国，带电', false],
    ['发件国：德国，经英国中转，目的国：美国，空运，带电', false],
    ['上一票海运到德国，不是普货，不走海运，本票从中国空运到美国，带电', false],
    ['以前发往德国，不需要送到德国，改发美国，空运，带电', false],
    ['先发货到德国，中转后发美国，空运，带电', false],
    ['始发德国，空运，带电', true],
    ['发往德国，目的国已经改为美国，空运，带电', false],
    ['País de origem: Brasil; País de destino: Estados Unidos; Modal: aéreo; 带电', false],
    ['From Germany via Brazil to USA; Mode of transport: air freight; 带电', false],
    ['发件地：德国，经巴西中转，海运或空运，货类待核实', true],
    ['目的国：美国，空运，海运，带电', true],
    ['发往美国，海运，改为空运，带电', false],
    ['发往美国纽约，空运，带电', true],
  ]) {
    const approval = approve('allowed-once');
    const result = await runRateInquiry({date: day, rateDb, prompt: route + '，0.3CBM，50kg，3箱', approval, baseUrl,
      fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
    assert.equal(result.status, 'quoted', route);
    assert.equal(approval.calls.length, 1);
    assert.equal(approval.calls[0].reason.includes('请人工核对'), warning, route);
    assert.deepEqual(result.quote.result.totals, {CNY: '1850.00'});
  }
});

test('returning and reconfirming the card during operator review invalidates the original approval', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = {async request() {
    for (const action of ['return', 'confirm']) {
      const review = await rateStore({op: 'review', book: 1, action, cards: [quoteArgs.card], by: '合成核对人', note: '重新核对'}, rateDb);
      assert.equal(review.http_status, 200);
    }
    return 'allowed-once';
  }};
  const run = approval => runRateInquiry({date: day, rateDb, prompt: inquiry, approval, baseUrl,
    fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  const stale = await run(approval);
  assert.match(stale.reason, /确认记录已变化/);
  assert.equal(stale.quote, undefined);
  const fresh = await run(approve('allowed-once'));
  assert.deepEqual(fresh.quote.result.totals, {CNY: '1850.00'});
});

test('quantities must match the inquiry and an empty store stops before the model', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once');
  let result = await runRateInquiry({date: day, prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', {...quoteArgs, weight_kg: '120'}, 'a')).fetchImpl});
  assert.match(result.reason, /整票总毛重与客户原文不一致/);
  result = await runRateInquiry({date: day, prompt: '美国空运带电货，约一箱', rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.match(result.reason, /原文没有能直接对应的整票总毛重/);
  assert.equal(approval.calls.length, 0);

  const empty = store(t, []);
  result = await runRateInquiry({date: day, prompt: inquiry, rateDb: empty.rateDb, approval, baseUrl, fetchImpl: async () => assert.fail('model was called')});
  assert.match(result.reason, /还没有已确认的运价卡/);
});

test('a reply without a tool call becomes a follow-up, never a price', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  let result = await runRateInquiry({date: day, prompt: '美国空运', rateDb, baseUrl, fetchImpl: model({role: 'assistant', content: '请补充货类和整票总毛重。'}).fetchImpl});
  assert.deepEqual([result.status, result.reason], ['not_calculated', '本次未试算。请补充货类和整票总毛重。']);
  assert.match(result.question,/具体是什么货物.*整票总毛重/);
  result = await runRateInquiry({date: day, prompt: '美国空运', rateDb, baseUrl, fetchImpl: model({role: 'assistant', content: '大约 300 美元。'}).fetchImpl});
  assert.doesNotMatch(result.reason, /300/);
});

test('a model reply alone cannot announce a price or a completed action', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const content of ['运费为 USD 300。', '约 ¥1,850.00。', '已下单，运费一千八百元。', '已经发给客户了。',
    '目的国美国，货类带电，件数3箱，运输方式空运，请补充总毛重和邮编。']) {
    const result = await runRateInquiry({date: day, prompt: '美国空运，蓝牙耳机，带电，3箱，请报价', rateDb,
      baseUrl, fetchImpl: model({role: 'assistant', content}).fetchImpl});
    assert.equal(result.status, 'not_calculated');
    assert.match(result.reason, /整票总毛重/);
    assert.doesNotMatch(result.reason, /300|1,850|下单|一千|发给客户|目的国|货类|箱数|件数|运输方式/);
    assert.equal(result.question,'您好，想跟您确认一下，含包装在内，整票总毛重是多少公斤？谢谢！');
  }
});

test('an unsupported route with complete quantities does not produce a customer question or repeat the model reply', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const result=await runRateInquiry({date:day,prompt:'美国空运，带电，整票总毛重50kg，总体积0.3CBM，3箱收件邮编10001',rateDb,
    baseUrl,fetchImpl:model({role:'assistant',content:'货类、件数、总体积、目的地、邮编、运输方式，已报价 USD 500'}).fetchImpl});
  assert.equal(result.status,'not_calculated');
  assert.equal(result.question,undefined);
  assert.match(result.reason,/操作员核对/);
  assert.doesNotMatch(result.reason,/USD/);
});

test('a known destination or service outside the confirmed routes needs an operator, not another customer question', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const route of ['想从中国走海运到巴西', '目的国：巴西，运输方式：空运', '发往美国，海运',
    'Destination country: Brazil; transport mode: sea', 'País de destino: Brasil; modal: marítimo']) {
    const result = await runRateInquiry({date: day, rateDb, baseUrl,
      prompt: '你好，我们有一批塑料收纳盒，' + route + '。货物共 30 箱，整票总体积 3 立方米，总毛重 400 公斤。',
      fetchImpl: model({role: 'assistant', content: '请补充目的国、货类和运输方式、邮编。报价 USD 300。'}).fetchImpl});
    assert.equal(result.status, 'not_calculated', route);
    assert.equal(result.question, undefined, route);
    assert.match(result.reason, /未匹配到已确认的运价卡.*人工询价/, route);
    assert.doesNotMatch(result.reason, /USD|300|无法承运/);
  }
});

test('an unsupported previous route does not hide missing details for the current shipment', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const text of ['上一票海运到巴西', '发件国：巴西', '不要发到巴西', '经巴西中转']) {
    const result = await runRateInquiry({date: day, rateDb, baseUrl, prompt: text + '。这次美国空运，带电，3箱。',
      fetchImpl: model({role: 'assistant', content: '请补充目的国、运输方式和毛重。'}).fetchImpl});
    assert.match(result.question, /总毛重/, text);
    assert.doesNotMatch(result.question, /哪个国家|运输方式/, text);
  }
});

test('a supported destination alias keeps the weight question without re-asking the route', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const route of ['Destination country: United States; transport mode: air', '目的国：美国', 'País de destino: Estados Unidos; modal: aéreo']) {
    const result = await runRateInquiry({date: day, rateDb, baseUrl, prompt: route + '，带电，3箱。',
      fetchImpl: model({role: 'assistant', content: '请补充目的国、货类和毛重。'}).fetchImpl});
    assert.match(result.question, /总毛重/, route);
    assert.doesNotMatch(result.question, /哪个国家|具体是什么货物/, route);
  }
});

test('manual routing still asks for missing quantities, and a city suffix never confirms the country', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const [route,expected] of [['海运到巴西', /未匹配/], ['海运到巴西圣保罗', /线路待核实/],
    ['发往美国，海运，改为空运', /请补充整票总毛重/]]) {
    const result = await runRateInquiry({date: day, rateDb, baseUrl, prompt: route + '，普货，30箱。',
      fetchImpl: model({role: 'assistant', content: '请补充目的地、运输方式、总毛重和邮编。'}).fetchImpl});
    assert.match(result.reason, expected, route);
    assert.equal(result.question, '您好，想跟您确认一下，含包装在内，整票总毛重是多少公斤？谢谢！', route);
  }
});

test('only routes requiring a delivery zone ask the customer for a postcode',async t=>{
  const {rateDb,ready}=store(t,['TRUCK']);
  await ready;
  const prompt='美国卡派，普货，总毛重10kg，3箱';
  const result=await runRateInquiry({date:day,prompt,rateDb,baseUrl,
    fetchImpl:model({role:'assistant',content:'请补充邮编和重量'}).fetchImpl});
  assert.match(result.question,/邮编/);
  assert.doesNotMatch(result.question,/毛重/);
});

test('postcode follow-ups depend on the current route after the workbench appends a reply', async t => {
  const {rateDb, ready} = store(t, ['AIR-美国-普货', 'TRUCK']);
  await ready;
  const follow = (mode, update) => runRateInquiry({date: day, rateDb, baseUrl,
    prompt: '美国' + mode + '，普货，3箱\n客户补充回复：' + update + '，总毛重10kg。',
    fetchImpl: model({role: 'assistant', content: '请补充邮编、货类、运输方式和毛重。'}).fetchImpl});
  assert.equal((await follow('空运', '改为卡派')).question, '您好，想跟您确认一下，收件地的邮编是多少？谢谢！');
  assert.equal((await follow('卡派', '改为空运')).question, undefined);
  assert.equal((await follow('空运', '卡派')).question, undefined); // Contradiction without an explicit correction.
  const unsupported = await follow('空运', '改为海运');
  assert.equal(unsupported.question, undefined);
  assert.match(unsupported.reason, /未匹配到已确认的运价卡/);
});

test('invalid shipment counts get a targeted question without asking the model to coerce them', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const stub = model();
  const approval = approve('allowed-once');
  for (const token of ['1.5箱', '1/2箱', '0箱', '3至5箱', '1.5 CTNS', '2箱、4箱']) {
    const result = await runRateInquiry({date: day, prompt: inquiry.replace('3箱', token), rateDb, approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(result.status, 'not_calculated', token);
    assert.match(result.reason, /整票件数须为明确的正整数/);
    assert.match(result.question, /一共多少件/);
    assert.doesNotMatch(result.question, /公斤|体积/);
  }
  assert.equal(stub.requests.length, 0);
  assert.equal(approval.calls.length, 0);
});

test('ambiguous totals get a single local follow-up, while a distinct gross total remains usable', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const stub = model();
  const approval = approve('allowed-once');
  for (const weight of ['31kg，整票总毛重另写为45kg', '25-30kg', '约50kg', '0kg', '净重50kg']) {
    const result = await runRateInquiry({date: day, prompt: inquiry.replace('50kg', weight), rateDb, approval, baseUrl, fetchImpl: stub.fetchImpl});
    assert.equal(result.status, 'not_calculated', weight);
    assert.match(result.reason, /无法确定唯一的整票总毛重/);
    assert.match(result.question, /整票总毛重/);
    assert.doesNotMatch(result.question, /立方米|多少件|运价|kg/);
  }
  const mixed = await runRateInquiry({date: day, prompt: '空运，约20kg，0.2方或0.4方，1.5箱', rateDb, approval, baseUrl, fetchImpl: stub.fetchImpl});
  assert.match(mixed.question, /总毛重.*总体积.*多少件/);
  assert.equal(stub.requests.length, 0);
  assert.equal(approval.calls.length, 0);
  const good = await runRateInquiry({date: day, prompt: inquiry.replace('50kg','净重40kg，整票总毛重50kg'), rateDb, approval, baseUrl,
    fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(good.status, 'quoted', good.reason);
  assert.deepEqual(good.quote.result.totals, {CNY: '1850.00'});
});

test('customer totals omitted by the model are visible at approval and determine chargeable weight', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once');
  const submit = prompt => runRateInquiry({date: day, prompt, rateDb, approval, baseUrl,
    fetchImpl: model(call('rate_quote', {...quoteArgs, pieces: undefined, volume_m3: ''}, 'a')).fetchImpl});
  const result = await submit(inquiry.replace('0.3CBM', '整票总体积0.48CBM'));
  assert.equal(result.status, 'quoted', result.reason);
  assert.match(approval.calls[0].reason, /总体积：0.48 m³/);
  assert.match(approval.calls[0].reason, /件数：3/);
  assert.deepEqual(result.quote.result.totals, {CNY: '2960.00'});
  for (const q of ['单件体积0.48方', '0.48方，0.3方']) {
    const blocked = await submit(inquiry.replace('0.3CBM，50kg，3箱', q + '，总毛重50kg，共3箱'));
    assert.equal(blocked.status, 'not_calculated');
    assert.match(blocked.reason, /整票总体积/);
  }
  assert.equal(approval.calls.length, 1);
});

test('a wrong zone, changed quantities or missing gross weight stop before operator review', async t => {
  const {rateDb, ready} = store(t, ['TRUCK']);
  await ready;
  const args = {book: 1, card: 'TRUCK', destination_country: '美国', category: '普货', weight_kg: '10', pieces: 3, postcode: '10001'};
  const prompt = '美国卡派，普货，总毛重10kg，3箱，收件邮编10001';
  const approval = approve('allowed-once');
  for (const [text, change, expected] of [
    [prompt, {postcode: '90001'}, /邮编/],
    [prompt.replace('收件邮编10001', '单号10001，收件邮编待定'), {}, /邮编/],
    [prompt.replace('收件邮编10001', '发件人邮编10001，收件邮编待定'), {}, /邮编/],
    [prompt + '，邮编90001', {}, /邮编/],
    [prompt, {pieces: 30}, /件数/],
    [prompt.replace('3箱', '3.5箱'), {}, /件数/],
    [prompt.replace('3箱', '每箱3件'), {}, /件数/],
    [prompt.replace('3箱，', ''), {}, /件数/],
    [prompt, {weight_kg: undefined}, /总毛重/],
    [prompt, {weight_kg: '10.0000000000000001'}, /总毛重/],
    [prompt + '，总体积0.3方', {volume_m3: '0.30000000000000001'}, /总体积/],
  ]) {
    const result = await runRateInquiry({date: day, prompt: text, rateDb, approval, baseUrl,
      fetchImpl: model(call('rate_quote', {...args, ...change}, 'a')).fetchImpl});
    assert.equal(result.status, 'not_calculated', text);
    assert.match(result.reason, expected);
    assert.equal(result.quote, undefined);
    assert.equal(approval.calls.length, 0);
  }
});

test('equivalent decimals, shipping units and formatted postcodes keep the correct zone and tier', async t => {
  const {rateDb, ready} = store(t, ['TRUCK', 'BR']);
  await ready;
  for (const [prompt, card, country, postcode, weight, totals] of [
    ['美国卡派，普货，10.00kg，3件，收件邮编10001', 'TRUCK', '美国', '10001', '10', {USD:'18.00'}],
    ['美国卡派，普货，10kg，3 CTNS，sender ZIP 90001，ZIP code is 10001', 'TRUCK', '美国', '10001', '10.0', {USD:'18.00'}],
    ['巴西快递，普货，3 caixas，peso bruto total 2 kg，CEP 01310-100', 'BR', '巴西', '01310100', '2', {BRL:'24.80'}],
  ]) {
    const args = {book: 1, card, destination_country: country, category: '普货', weight_kg: weight, pieces: 3, postcode};
    const approval = approve('allowed-once');
    const result = await runRateInquiry({date: day, prompt, rateDb, approval, baseUrl,
      fetchImpl: model(call('rate_quote', args, 'a')).fetchImpl});
    assert.equal(result.status, 'quoted', result.reason);
    assert.equal(approval.calls.length, 1);
    assert.deepEqual(result.quote.result.totals, totals);
  }
});

test('a card whose tiers do not cover the shipment reports why instead of a total', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const prompt = '目的国：美国，空运，货名：蓝牙耳机，货物类别：带电，0.06CBM，12kg';
  const args = {...quoteArgs, weight_kg: '12', volume_m3: '0.06'};
  delete args.pieces;
  const result = await runRateInquiry({date: day, prompt, rateDb, approval: approve('allowed-once'), baseUrl, fetchImpl: model(call('rate_quote', args, 'a')).fetchImpl});
  const receipt = rateQuoteReceipt(result.quote);
  assert.equal(receipt.ok, false);
  assert.match(receipt.text, /不能试算：\n- 运费：计费量 12 kg 不在任何档位内/);
  assert.doesNotMatch(receipt.text, /合计/);
});

// Two books imported from the same synthetic workbook: the same card is confirmed in both,
// so two confirmed cards fit the same destination, category and mode.
async function twoBooks(t) {
  const {rateDb, ready} = store(t, []);
  await ready;
  const second = join(rateDb, '..', 'template-2.json');
  writeFileSync(second, JSON.stringify({...JSON.parse(readFileSync(template, 'utf8')), id: 'SYN-TPL-2'}));
  const xlsx = join(rateDb, '..', 'synthetic-quotes.xlsx');
  execFileSync(storePython, ['rate_store.py', 'import', xlsx, second, '--db', rateDb], {cwd: prototype, env: {...process.env, PYTHONUTF8: '1'}, stdio: 'ignore'});
  for (const book of [1, 2]) await rateStore({op: 'review', book, action: 'confirm', cards: ['AIR-美国-带电'], by: '合成核对人'}, rateDb);
  return rateDb;
}

test('other fitting cards are listed for the operator, who may price one of them instead', async t => {
  const rateDb = await twoBooks(t);
  const calls = [];
  const pick = choice => ({request(input) { calls.push(input); return Promise.resolve({outcome: 'allowed-once', choice}); }});
  const result = await runRateInquiry({date: day, prompt: inquiry, rateDb, approval: pick('2:AIR-美国-带电'), baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.deepEqual(calls[0].choices.map(c => c.key), ['1:AIR-美国-带电', '2:AIR-美国-带电']);
  assert.match(calls[0].reason, /同一线路、货类还有 1 张可选的已确认运价卡：\n- AIR 美国 带电（运价簿 2 · 时效 4-6 天 · 有效期至 2027-03-31）/);
  assert.match(calls[0].reason, /可以在下方改选其中一张/);
  assert.doesNotMatch(calls[0].reason, /CNY|\d+\.\d\d /);
  assert.equal(result.status, 'quoted');
  assert.equal(result.quote.card.book, 2);
  assert.equal(result.quote.chosen_by_operator, true);
  assert.match(rateQuoteReceipt(result.quote).text, /^运价卡：AIR 美国 带电（运价簿 2 · synthetic-quotes\.xlsx） · 操作员改选/);

  // A key that was never offered prices nothing
  const bad = await runRateInquiry({date: day, prompt: inquiry, rateDb, approval: pick('3:AIR-美国-带电'), baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(bad.status, 'not_calculated');
  assert.match(bad.reason, /不在候选里/);

  // Plain approval keeps the model's card
  const kept = await runRateInquiry({date: day, prompt: inquiry, rateDb, approval: approve('allowed-once'), baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(kept.quote.card.book, 1);
  assert.equal(kept.quote.chosen_by_operator, false);
});

test('a single fitting card offers no choice', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once');
  await runRateInquiry({date: day, prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(approval.calls[0].choices.length, 1);
  assert.match(approval.calls[0].reason, /确认后按这张卡计算。$/);
});

// 在合成库里把某本运价簿的卡改成没写有效期（只改测试用的临时库）
function dropValidity(rateDb, book) {
  execFileSync(storePython, ['-c', `import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1]); row = c.execute('SELECT book_json FROM books WHERE id = ?', (int(sys.argv[2]),)).fetchone()
b = json.loads(row[0])
for card in b['cards']: card.pop('validity', None)
c.execute('UPDATE books SET book_json = ? WHERE id = ?', (json.dumps(b, ensure_ascii=False), int(sys.argv[2]))); c.commit()`, rateDb, String(book)]);
}

test('expired cards are listed but cannot be picked; an expired model pick is replaced', async t => {
  const rateDb = await twoBooks(t);
  dropValidity(rateDb, 2);  // 簿 2：没写有效期；簿 1：截至 2027-03-31
  const calls = [];
  const pick = choice => ({request(input) { calls.push(input); return Promise.resolve(choice ? {outcome: 'allowed-once', choice} : 'allowed-once'); }});
  // 2027-05-01：簿 1 已过期，簿 2 有效期未知 → 模型选了簿 1，默认换成簿 2
  const result = await runRateInquiry({date: '2027-05-01', prompt: inquiry, rateDb, approval: pick(), baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.deepEqual(calls[0].choices.map(c => c.key), ['2:AIR-美国-带电']);
  assert.match(calls[0].reason, /有效期：有效期未写明，待核实，只给部分合计（报价日 2027-05-01）/);
  assert.match(calls[0].reason, /模型选的卡 AIR 美国 带电（运价簿 1）已于 2027-03-31 到期，不能选，已改为上面这张。/);
  assert.match(calls[0].reason, /另有 1 张已确认的卡不在有效期内，不能选：\n- AIR 美国 带电（运价簿 1 · 时效 4-6 天 · 已于 2027-03-31 到期，不能选）/);
  assert.equal(result.quote.card.book, 2);
  assert.equal(result.quote.result.complete, false);  // 有效期未知：只给部分合计
  const receipt = rateQuoteReceipt(result.quote).text;
  assert.match(receipt, /模型所选的卡不在有效期内，已换成这张/);
  assert.match(receipt, /报价日：2027-05-01/);
  assert.match(receipt, /已计部分合计：/);
  assert.doesNotMatch(receipt, /操作员改选/);

  // 过期的卡即使被提交也不算
  const forced = await runRateInquiry({date: '2027-05-01', prompt: inquiry, rateDb, approval: pick('1:AIR-美国-带电'), baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(forced.status, 'not_calculated');
  assert.match(forced.reason, /不在候选里/);
});

test('when every fitting card is out of date nothing is offered or priced', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once');
  const result = await runRateInquiry({date: '2027-05-01', prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(result.status, 'not_calculated');
  assert.match(result.reason, /报价日 2027-05-01 都不在有效期内/);
  assert.equal(approval.calls.length, 0);
});

// 在合成库里改某本运价簿全部卡的有效期；validity 为 null 时删掉（只改测试用的临时库）
function setValidity(rateDb, book, validity) {
  execFileSync(storePython, ['-c', `import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1]); v = json.loads(sys.argv[3])
row = c.execute('SELECT book_json FROM books WHERE id = ?', (int(sys.argv[2]),)).fetchone(); b = json.loads(row[0])
for card in b['cards']:
    card.pop('validity', None)
    if v: card['validity'] = v
c.execute('UPDATE books SET book_json = ? WHERE id = ?', (json.dumps(b, ensure_ascii=False), int(sys.argv[2]))); c.commit()`, rateDb, String(book), JSON.stringify(validity)]);
}

test('an expired model pick is replaced by a card known to be valid before one whose validity is unknown', async t => {
  const rateDb = await twoBooks(t);
  const third = join(rateDb, '..', 'template-3.json');
  writeFileSync(third, JSON.stringify({...JSON.parse(readFileSync(template, 'utf8')), id: 'SYN-TPL-3'}));
  execFileSync(storePython, ['rate_store.py', 'import', join(rateDb, '..', 'synthetic-quotes.xlsx'), third, '--db', rateDb], {cwd: prototype, env: {...process.env, PYTHONUTF8: '1'}, stdio: 'ignore'});
  await rateStore({op: 'review', book: 3, action: 'confirm', cards: ['AIR-美国-带电'], by: '合成核对人'}, rateDb);
  setValidity(rateDb, 1, {until: '2026-12-01'});  // A：已过期
  setValidity(rateDb, 2, {until: '2027-03-31'});  // C：较早导入，仍有效
  setValidity(rateDb, 3, null);                     // B：最新导入，有效期未写，排在最前
  const calls = [];
  const approval = {request(input) { calls.push(input); return Promise.resolve('allowed-once'); }};
  const run = card => runRateInquiry({date: day, prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', {...quoteArgs, book: card}, 'a')).fetchImpl});

  // 模型选 A（过期）：默认换成 C（有效），B 仍可改选
  let result = await run(1);
  assert.deepEqual(calls[0].choices.map(c => c.key), ['2:AIR-美国-带电', '3:AIR-美国-带电']);
  assert.match(calls[0].reason, /运价卡：AIR 美国 带电（运价簿 2 /);
  assert.match(calls[0].reason, /- AIR 美国 带电（运价簿 3 · 时效 4-6 天 · 有效期未写明，待核实，只给部分合计）/);
  assert.match(calls[0].reason, /- AIR 美国 带电（运价簿 1 · 时效 4-6 天 · 已于 2026-12-01 到期，不能选）/);
  assert.equal(result.quote.card.book, 2);
  assert.equal(result.quote.result.complete, true);
  assert.match(rateQuoteReceipt(result.quote).text, /已换成这张有效的卡/);
  assert.match(rateQuoteReceipt(result.quote).text, /\n合计：/);

  // 模型选 C 或 B：保留模型的卡，不算换卡
  result = await run(2);
  assert.equal(result.quote.card.book, 2);
  assert.equal(result.quote.replaced_outdated, false);
  result = await run(3);
  assert.deepEqual(calls[2].choices.map(c => c.key), ['3:AIR-美国-带电', '2:AIR-美国-带电']);
  assert.equal(result.quote.card.book, 3);
  assert.equal(result.quote.result.complete, false);
  assert.match(rateQuoteReceipt(result.quote).text, /已计部分合计：/);

  // 两个页面同一规则：运价确认页的试算（直接调运价库）给出同样的合计标签
  for (const [book, complete] of [[2, true], [3, false]]) {
    const direct = await rateStore({op: 'quote', book, card: 'AIR-美国-带电', date: day, shipment: {destination_country: '美国', category: '带电', weight_kg: '50', volume_m3: '0.3', pieces: 3}}, rateDb);
    assert.equal(direct.body.complete, complete);
  }
});
