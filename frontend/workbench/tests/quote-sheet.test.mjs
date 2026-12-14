import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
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
  assert.match(source, /form\.addEventListener\('submit', event => \{\s*event\.preventDefault\(\);\s*updateClock\(\);\s*if \(trial && previousNumber && !window\.confirm\([^\n]+\) return;\s*if \(trial\) flow\.preview\(\);/);
  assert.match(source, /form\.addEventListener\('input', \(\) => flow\.edit\(\)\)/);
  assert.match(source, /const last = flow\.last;/, 'Excel download reads the shown preview only');
});

function quotePage() {
  const pending = [], requests = [], nodes = new Map(), window = new EventTarget();
  let now = 0, tick;
  const session = new Map([['freightpilot.quoteTrial', JSON.stringify({book:1, id:'test'})]]);
  const node = () => Object.assign(new EventTarget(), {
    hidden:true, children:[], replaceChildren(...children){this.children=children;},
    append(){}, prepend(){}, createTHead:node, createTBody:node, createTFoot:node, insertRow:node,
  });
  const el = id => {
    if (!nodes.has(id)) nodes.set(id,node());
    return nodes.get(id);
  };
  const form = el('form');
  el('ticket').querySelector = () => el('shipmentLink');
  form.elements = {company:node(), valid_until:node(), accept_pending:node(), confirm_validity:node()};
  form.reset = () => {form.elements.company.value='';};
  const document = {querySelector:s=>el(s.slice(4)), createElement:node, body:{classList:{remove(){}}}};
  const source = readFileSync(new URL('../dist/quote-sheet.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/localStorage\.(getItem|setItem)/);
  runInNewContext(source.replace(/^export /gm,''), {
    Date: class extends Date { static now() { return now; } },
    setTimeout: fn => { tick = fn; return 1; }, clearTimeout: () => { tick = undefined; },
    window, document, FormData:class extends Map { constructor(){super();} },
    sessionStorage:{getItem:k=>session.get(k), removeItem:k=>session.delete(k)},
    fetch:(_url,options)=>{requests.push(JSON.parse(options.body));return new Promise(resolve=>pending.push(resolve));},
  });
  async function reply(body,status=200,ms=null) {
    pending.shift()({ok:status===200,status,json:async()=>body,headers:{get:key=>key==='X-Trial-Remaining-Ms' ? ms : null}});
    await new Promise(resolve=>setImmediate(resolve));
  }
  return {form, el, reply, session, window, pending, requests, advance: ms => { now += ms; tick?.(); }};
}

test('a trial expires even with an approved sheet open; editable inputs remain until logout', async () => {
  const {form, el, reply, session, window, advance, pending} = quotePage();
  await reply({shipment:{weight_kg:'7'},date:'2026-12-12'}, 200, '121000');
  assert.match(el('clock').textContent, /2:01/);
  form.elements.company.value = '合成抬头';
  form.dispatchEvent(new Event('submit'));
  await reply({sheet:{number:'Q-test',customer:'合成客户',route:{},lines:[],extra:[],terms:[],totals:{CNY:'10'}},
    internal:{cost_totals:{CNY:'8'},warnings:[],markup_percent:'25'}});
  el('approve').dispatchEvent(new Event('click'));
  await reply({decision:'approve',by:'合成审核人',at:'08:00'});
  assert.equal(el('export').hidden, false);
  advance(120000);
  assert.match(el('clock').textContent, /0:01/);
  advance(1000);
  assert.equal(el('export').hidden, true);
  assert.equal(el('sheet').children.length, 0);
  assert.equal(el('preview').disabled, true);
  assert.equal(session.size, 0);
  assert.match(el('status').textContent, /过期/);
  assert.equal(form.elements.company.value, '合成抬头');
  form.dispatchEvent(new Event('submit'));
  el('xlsx').dispatchEvent(new Event('click'));
  assert.equal(pending.length, 0);
  window.dispatchEvent(new Event('freightpilot:session-ended'));
  assert.equal(form.elements.company.value, '');
});

test('time spent waiting on inspection is not added back to the trial', async () => {
  const {el, reply, advance, session} = quotePage();
  advance(1500);
  await reply({shipment:{},date:'2026-12-12'}, 200, '1000');
  assert.equal(el('preview').disabled, true);
  assert.equal(session.size, 0);
});

test('session end clears the rendered sheet, and a revoked tab cannot revive a delayed preview',async()=>{
  const preview = {sheet:{number:'Q-test',customer:'合成客户',route:{},lines:[],extra:[],terms:[],totals:{CNY:'10'}},
    internal:{cost_totals:{CNY:'8'},warnings:[],markup_percent:'25'}};
  for (const ended of ['freightpilot:session-ended','freightpilot:quotes-revoked']) {
    const {form,el,window,reply,session}=quotePage();
    await reply({shipment:{weight_kg:'7'},date:'2026-12-12'});
    form.elements.company.value='合成抬头';
    form.dispatchEvent(new Event('submit'));
    if (ended==='freightpilot:session-ended') {
      await reply(preview);
      assert.equal(el('result').hidden,false);
      assert.ok(el('internal').children.length);
    }
    window.dispatchEvent(new Event(ended));
    if (ended==='freightpilot:quotes-revoked') await reply(preview);
    assert.equal(form.hidden,true);
    assert.equal(form.elements.company.value,'');
    assert.equal(el('result').hidden,true);
    assert.equal(el('sheet').children.length,0);
    assert.equal(el('internal').children.length,0);
    assert.equal(el('source').textContent,'');
    assert.equal(session.has('freightpilot.quoteTrial'),false);
  }
});

test('a history restore rechecks the trial before showing customer details again',async()=>{
  const {form,window,reply}=quotePage();
  await reply({shipment:{},date:'2026-12-12'});
  form.elements.company.value='原抬头';
  assert.equal(form.hidden,false);
  for (const type of ['pagehide','pageshow']) window.dispatchEvent(Object.assign(new Event(type),{persisted:true}));
  assert.equal(form.hidden,true);
  await reply({error:'已切换账号'},409);
  assert.equal(form.hidden,true);
  assert.equal(form.elements.company.value,'');
});


test('the order link requires approval and repricing must name the preview the operator saw', async () => {
  const {form, el, reply, window, requests} = quotePage();
  const flow = {id:'FP-20261214-0123456789',revision:2,number:null};
  await reply({shipment:{weight_kg:'400'},date:'2026-12-14',flow});
  assert.equal(el('shipmentLink').href,'shipments.html?id='+flow.id);
  form.dispatchEvent(new Event('submit'));
  assert.equal(requests.at(-1).previousNumber,null);
  await reply({flow:{...flow,number:'Q-demo'},sheet:{number:'Q-demo',customer:'合成客户',route:{},
    lines:[],extra:[],terms:[],totals:{USD:'396'}},internal:{cost_totals:{USD:'360'},warnings:[],markup_percent:'10'}});
  assert.equal(el('next').hidden,true);
  el('approve').dispatchEvent(new Event('click'));
  await reply({decision:'approve',by:'核对人',at:'08:00'});
  assert.equal(el('next').href,'shipments.html?id='+flow.id);
  assert.equal(el('next').hidden,false);
  const sent=requests.length;
  window.confirm=()=>false;
  form.dispatchEvent(new Event('submit'));
  assert.equal(requests.length,sent);
  assert.equal(el('export').hidden,false);
  window.confirm=()=>true;
  form.dispatchEvent(new Event('submit'));
  assert.equal(el('export').hidden,true);
  assert.equal(requests.at(-1).previousNumber,'Q-demo');
});
