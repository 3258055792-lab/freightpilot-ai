import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {projectPython} from '../harness/freight-plugin.mjs';
import {startWorkbench} from './workbench.mjs';
import {reviewPlan, sameIds} from '../../frontend/workbench/dist/rates-review.js';

const python = process.env.FREIGHT_PYTHON || (existsSync(projectPython) ? projectPython : (process.platform === 'win32' ? 'python' : 'python3'));
const prototype = fileURLToPath(new URL('..', import.meta.url));
const template = fileURLToPath(new URL('../../data/sample/rate-model/import-template.json', import.meta.url));

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-rates-'));
  const rateDb = join(dir, 'rates.db');
  const xlsx = join(dir, 'synthetic-quotes.xlsx');
  const env = {...process.env, PYTHONUTF8: '1'};
  execFileSync(python, ['-c', 'import sys; from tests.synthetic_workbook import build; build(sys.argv[1])', xlsx], {cwd: prototype, env});
  execFileSync(python, ['rate_store.py', 'import', xlsx, template, '--db', rateDb], {cwd: prototype, env, stdio: 'ignore'});
  const server = startWorkbench({port: 0, rateDb});
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
    rmSync(dir, {recursive: true, force: true});
  }));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, headers = {origin, 'content-type': 'application/json'}) =>
    fetch(origin + path, {method: 'POST', headers, body: JSON.stringify(body)});
  return {origin, get: path => fetch(origin + path), post};
}

test('rate review page lists the local book, confirms a batch and quotes only confirmed cards', async t => {
  const workbench = await start(t);
  const page = await (await workbench.get('/rates.html')).text();
  assert.match(page, /运价确认/);
  assert.match(await (await workbench.get('/rates.js')).text(), /textContent/);
  const list = await (await workbench.get('/rate-books')).json();
  assert.equal(list.books.length, 1);
  const number = list.books[0].number;
  assert.equal(list.books[0].counts.pending, 11);
  const book = await (await workbench.get('/rate-books/' + number)).json();
  assert.ok(book.cards.some(card => card.id === 'EXP-德国'));
  const shipment = {destination_country: '德国', category: '普货', weight_kg: '12', volume_m3: '0.06'};
  const early = await workbench.post('/rate-books/' + number + '/quote', {card: 'EXP-德国', shipment, date: '2026-12-10'});
  assert.equal(early.status, 409);
  const review = await workbench.post('/rate-books/' + number + '/reviews', {action: 'confirm', cards: ['EXP-德国'], by: '核对人甲'});
  assert.equal(review.status, 200);
  assert.equal((await review.json()).changed, 1);
  const quote = await workbench.post('/rate-books/' + number + '/quote', {card: 'EXP-德国', shipment, date: '2026-12-10'});
  assert.equal(quote.status, 200);
  assert.deepEqual((await quote.json()).totals, {CNY: '901.88'});
});

test('rate routes refuse other origins, bad methods and attempts to override the book', async t => {
  const workbench = await start(t);
  const foreign = await workbench.post('/rate-books/1/reviews', {action: 'confirm', cards: ['EXP-德国'], by: '甲'},
    {origin: 'http://evil.invalid', 'content-type': 'application/json'});
  assert.equal(foreign.status, 400);
  assert.equal((await workbench.post('/rate-books', {})).status, 405);
  const other = await workbench.post('/rate-books/1/reviews', {action: 'confirm', cards: ['EXP-德国'], by: '甲', book: 99, op: 'list'});
  assert.equal(other.status, 200);  // the path decides the book and the operation, not the body
  assert.equal((await (await workbench.get('/rate-books/999')).json()).error, '没有这个运价簿');
});

test('batch confirm writes only the cards the dialog lists, including one hidden by a filter', async t => {
  const workbench = await start(t);
  const number = (await (await workbench.get('/rate-books')).json()).books[0].number;
  const before = (await (await workbench.get('/rate-books/' + number)).json()).cards;
  const [a, b, c] = before.filter(card => card.review.state === 'pending');
  const selected = new Set([a.id, b.id]);
  const plan = reviewPlan({action: 'confirm', cards: before, selected, shown: new Set([a.id, c.id]), by: '核对人甲'});
  assert.deepEqual(plan.ids, [a.id, b.id]);
  assert.equal(plan.hidden, 1);
  const listed = plan.groups.flatMap(group => group.items.map(item => item.id));
  assert.ok(sameIds(listed, plan.ids) && !listed.includes(c.id));
  assert.deepEqual(plan.groups.flatMap(group => group.items).filter(item => item.hidden).map(item => item.id), [b.id]);
  const review = await workbench.post('/rate-books/' + number + '/reviews', {action: 'confirm', cards: plan.ids, by: '核对人甲'});
  assert.equal((await review.json()).changed, 2);
  const after = new Map((await (await workbench.get('/rate-books/' + number)).json()).cards.map(card => [card.id, card]));
  assert.equal(after.get(a.id).review.state, 'confirmed');
  assert.equal(after.get(b.id).review.state, 'confirmed');
  assert.deepEqual(after.get(c.id).review, c.review);
  for (const card of before) if (!selected.has(card.id)) assert.deepEqual(after.get(card.id).review, card.review);
});
