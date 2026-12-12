import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {addDays, createPreview, sheetInput} from '../dist/quote-sheet.js';

test('validity defaults count calendar days across month ends', () => {
  assert.equal(addDays('2026-12-28', 7), '2027-01-04');
  assert.equal(addDays('2026-12-10', 0), '2026-12-10');
});

test('terms are one per line, empty means the default terms, and checkboxes are strict booleans', () => {
  const out = sheetInput({customer: '合成客户', terms: ' 条款一 \n\n条款二\n', accept_pending: 'on', confirm_validity: true});
  assert.deepEqual(out.terms, ['条款一', '条款二']);
  assert.equal(out.accept_pending, false, 'only a real true acknowledges');
  assert.equal(out.confirm_validity, true);
  assert.equal('terms' in sheetInput({terms: '  \n '}), false);
  assert.equal('number' in sheetInput({number: 'Q20261210-ABC123'}), false, 'the page never picks the quote number');
});

test('the sheet is written with textContent and never sent anywhere but the local quote route', () => {
  const source = readFileSync(new URL('../dist/quote-sheet.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML/);
  assert.deepEqual([...source.matchAll(/fetch\('([^']+)'/g)].map(m => m[1]), ['/rate-books/']);
});

// 假的服务端：每次请求都挂起，由测试决定什么时候、按什么顺序回包
function harness() {
  const pending = [], shown = [], said = [];
  let cleared = 0;
  const flow = createPreview({
    send: input => new Promise(resolve => pending.push({input, resolve})),
    render: body => shown.push(body.sheet.customer),
    clear: () => { cleared++; },
    say: text => said.push(text),
    refuse: body => body.error,
  });
  const reply = (i, customer) => pending[i].resolve({ok: true, json: async () => ({sheet: {customer, number: 'Q-' + customer}})});
  return {flow, pending, shown, said, reply, cleared: () => cleared};
}

test('a reply that comes back after the form was edited is dropped (customer A changed to B before the reply)', async () => {
  const h = harness();
  const a = h.flow.preview({customer: '合成客户A'});
  h.flow.edit();                                   // 回包前把客户改成 B
  h.reply(0, '合成客户A');
  assert.equal(await a, null);
  assert.deepEqual(h.shown, [], 'the old A sheet is not shown');
  assert.equal(h.flow.last, null, 'so it cannot be printed or downloaded');
  assert.match(h.said.at(-1), /表单改过了/);
  const b = h.flow.preview({customer: '合成客户B'});
  h.reply(1, '合成客户B');
  assert.equal((await b).sheet.customer, '合成客户B');
  assert.deepEqual(h.shown, ['合成客户B']);
  assert.equal(h.flow.last.sheet.number, 'Q-合成客户B');
});

test('two previews in a row: the later one wins even when the earlier reply arrives last', async () => {
  const h = harness();
  const b = h.flow.preview({customer: '合成客户B'});
  const c = h.flow.preview({customer: '合成客户C'});
  h.reply(1, '合成客户C');                         // 后发的 C 先回
  assert.equal((await c).sheet.customer, '合成客户C');
  h.reply(0, '合成客户B');                         // 旧的 B 后回
  assert.equal(await b, null);
  assert.deepEqual(h.shown, ['合成客户C'], 'the late B reply does not overwrite C');
  assert.equal(h.flow.last.sheet.number, 'Q-合成客户C', 'print and download stay on C');
  assert.match(h.said.at(-1), /已生成预览/);
});

test('editing after a shown preview hides it, and a failed stale reply does not overwrite the status', async () => {
  const h = harness();
  const a = h.flow.preview({});
  h.reply(0, '合成客户A');
  await a;
  h.flow.edit();
  assert.equal(h.flow.last, null);
  assert.match(h.said.at(-1), /表单改过了/);
  const before = h.said.length;
  const d = h.flow.preview({});
  h.flow.edit();
  h.pending[1].resolve({ok: false, json: async () => ({error: '旧请求的错误'})});
  assert.equal(await d, null);
  assert.equal(h.said.slice(before).includes('旧请求的错误'), false);
});

test('the page wires the form through the latest-only preview flow', () => {
  const source = readFileSync(new URL('../dist/quote-sheet.js', import.meta.url), 'utf8');
  assert.match(source, /form\.addEventListener\('submit', event => \{ event\.preventDefault\(\); flow\.preview\(\); \}\)/);
  assert.match(source, /form\.addEventListener\('input', \(\) => flow\.edit\(\)\)/);
  assert.match(source, /const last = flow\.last;/, 'Excel download reads the shown preview only');
});
