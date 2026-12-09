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
  const result = await runRateInquiry({prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: stub.fetchImpl});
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
  const direct = await rateStore({op: 'quote', book: 1, card: 'AIR-美国-带电', shipment: {destination_country: '美国', category: '带电', weight_kg: '50', volume_m3: '0.3', pieces: 3}}, rateDb);
  assert.deepEqual(result.quote.result.totals, direct.body.totals);
  const receipt = rateQuoteReceipt(result.quote);
  assert.equal(receipt.ok, true);
  assert.match(receipt.text, /^运价卡：AIR 美国 带电（运价簿 1 · synthetic-quotes\.xlsx）\n线路：美国 · 空运/);
  assert.match(receipt.text, new RegExp('合计：' + Object.entries(direct.body.totals).map(([c, a]) => a + ' ' + c).join('，')));
});

test('a rejected review prices nothing', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const stub = model(call('rate_quote', quoteArgs, 'a'));
  const result = await runRateInquiry({prompt: inquiry, rateDb, approval: approve('denied'), baseUrl, fetchImpl: stub.fetchImpl});
  assert.equal(result.status, 'not_calculated');
  assert.match(result.reason, /操作员没有确认/);
  assert.equal(result.events.filter(e => e.type === 'tool_result')[0].result.result, undefined);
});

test('pending cards and other categories cannot be priced, even if the model names them', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  for (const args of [{...quoteArgs, card: 'AIR-美国-纺织', category: '纺织'}, {...quoteArgs, category: '普货'}]) {
    const approval = approve('allowed-once');
    const result = await runRateInquiry({prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', args, 'a')).fetchImpl});
    assert.equal(result.status, 'not_calculated');
    assert.match(result.reason, /不是该目的国、该货类的已确认运价卡/);
    assert.equal(approval.calls.length, 0);
  }
});

test('quantities must match the inquiry and an empty store stops before the model', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once');
  let result = await runRateInquiry({prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', {...quoteArgs, weight_kg: '120'}, 'a')).fetchImpl});
  assert.match(result.reason, /整票总毛重与客户原文不一致/);
  result = await runRateInquiry({prompt: '美国空运带电货，约一箱', rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.match(result.reason, /原文没有能直接对应的整票总毛重/);
  assert.equal(approval.calls.length, 0);

  const empty = store(t, []);
  result = await runRateInquiry({prompt: inquiry, rateDb: empty.rateDb, approval, baseUrl, fetchImpl: async () => assert.fail('model was called')});
  assert.match(result.reason, /还没有已确认的运价卡/);
});

test('a reply without a tool call becomes a follow-up, never a price', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  let result = await runRateInquiry({prompt: '美国空运', rateDb, baseUrl, fetchImpl: model({role: 'assistant', content: '请补充货类和整票总毛重。'}).fetchImpl});
  assert.deepEqual([result.status, result.reason], ['not_calculated', '本次未试算。请补充货类和整票总毛重。']);
  result = await runRateInquiry({prompt: '美国空运', rateDb, baseUrl, fetchImpl: model({role: 'assistant', content: '大约 300 美元。'}).fetchImpl});
  assert.doesNotMatch(result.reason, /300/);
});

test('a card whose tiers do not cover the shipment reports why instead of a total', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const prompt = '目的国：美国，空运，货名：蓝牙耳机，货物类别：带电，0.06CBM，12kg';
  const args = {...quoteArgs, weight_kg: '12', volume_m3: '0.06'};
  delete args.pieces;
  const result = await runRateInquiry({prompt, rateDb, approval: approve('allowed-once'), baseUrl, fetchImpl: model(call('rate_quote', args, 'a')).fetchImpl});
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
  const result = await runRateInquiry({prompt: inquiry, rateDb, approval: pick('2:AIR-美国-带电'), baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.deepEqual(calls[0].choices.map(c => c.key), ['1:AIR-美国-带电', '2:AIR-美国-带电']);
  assert.match(calls[0].reason, /同一线路、货类还有 1 张已确认的运价卡：\n- AIR 美国 带电（运价簿 2 · 时效 4-6 天）/);
  assert.match(calls[0].reason, /可以在下方改选其中一张/);
  assert.doesNotMatch(calls[0].reason, /CNY|\d+\.\d\d /);
  assert.equal(result.status, 'quoted');
  assert.equal(result.quote.card.book, 2);
  assert.equal(result.quote.chosen_by_operator, true);
  assert.match(rateQuoteReceipt(result.quote).text, /^运价卡：AIR 美国 带电（运价簿 2 · synthetic-quotes\.xlsx） · 操作员改选/);

  // A key that was never offered prices nothing
  const bad = await runRateInquiry({prompt: inquiry, rateDb, approval: pick('3:AIR-美国-带电'), baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(bad.status, 'not_calculated');
  assert.match(bad.reason, /不在候选里/);

  // Plain approval keeps the model's card
  const kept = await runRateInquiry({prompt: inquiry, rateDb, approval: approve('allowed-once'), baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(kept.quote.card.book, 1);
  assert.equal(kept.quote.chosen_by_operator, false);
});

test('a single fitting card offers no choice', async t => {
  const {rateDb, ready} = store(t);
  await ready;
  const approval = approve('allowed-once');
  await runRateInquiry({prompt: inquiry, rateDb, approval, baseUrl, fetchImpl: model(call('rate_quote', quoteArgs, 'a')).fetchImpl});
  assert.equal(approval.calls[0].choices.length, 1);
  assert.match(approval.calls[0].reason, /确认后按这张卡计算。$/);
});
