import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {shipmentDemoSource} from '../../../prototype/agent/shipment-demo-source.mjs';
import {checkWatch, newWatch, publicWatch} from '../../../prototype/agent/shipment-watch.mjs';
import {pickupReview, reportForDisplay, STAGES, stageIndex, visibleReports, when} from '../dist/tracking-watch.js';

const source = readFileSync(new URL('../dist/tracking-watch.js', import.meta.url), 'utf8');
const page = readFileSync(new URL('../dist/tracking.html', import.meta.url), 'utf8');

test('the stage list matches the server order and the filter keeps only alerts', () => {
  assert.equal(STAGES.length, 12);
  assert.equal(STAGES[stageIndex('LOADED')], '装船');
  assert.equal(STAGES[stageIndex('EMPTY_RETURN')], '还空箱');
  assert.equal(stageIndex(''), -1);
  const reports = [{kind: 'milestone'}, {kind: 'exception'}, {kind: 'source'}, {kind: 'start'}];
  assert.deepEqual(visibleReports(reports, true).map(r => r.kind), ['exception', 'source']);
  assert.equal(visibleReports(reports, false).length, 4);
  assert.equal(when(''), '未提供');
});

test('report text from the data source is never written as HTML', () => {
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML/);
});

test('DEMO-WATCH-003 keeps the current box under review through a missed hold, until the source explicitly clears it', async () => {
  let clock = Date.parse('2026-12-13T08:00:00Z');
  const demo = shipmentDemoSource({clock: () => clock, stepSeconds: 20});
  const watch = newWatch({bill: 'DEMO-WATCH-003'}, clock);
  const store = {watches: [watch], reports: []};
  const poll = async (seconds, source = demo) => {
    clock += seconds * 1000;
    await checkWatch(store, watch, source, clock);
    return pickupReview(publicWatch(watch, store.reports));
  };
  assert.equal(await poll(0), null);
  const review = await poll(60);
  assert.match(review.reason, /海关查验.*暂停生成催提草稿/);
  assert.match(review.scope, /FPDU3000002/);
  assert.doesNotMatch(review.scope, /FPDU3000001/);
  assert.match(review.verify, /报关行或船司.*漏报.*数据源逐项明确解除.*立即检查/);
  for (const r of store.reports) r.read = true;
  const missing = {async searchByBill(bill) {
    const result = await demo.searchByBill(bill);
    delete result.orders[0].holds;
    return result;
  }};
  assert.deepEqual(await poll(5, missing), review);
  assert.equal(await poll(15), null);
  assert.ok(store.reports.some(r => r.key.startsWith('release:')));
});

test('the bill-level hold lists only boxes without collection records and never offers a manual override', () => {
  const watch = {status: 'stopped', pendingHolds: ['海关查验', '船司扣货'], containers: [
    {number: 'BOX001', stage: 'AVAILABLE'}, {number: 'BOX002', stage: 'PICKED_UP'}, {number: 'BOX003', stage: 'EMPTY_RETURN'},
  ]};
  const review = pickupReview(watch);
  assert.match(review.reason, /海关查验、船司扣货/);
  assert.match(review.scope, /BOX001/);
  assert.doesNotMatch(review.scope, /BOX002|BOX003/);
  assert.doesNotMatch(review.verify, /立即检查|手动放行/);
  assert.match(pickupReview({...watch, containers: []}).scope, /暂无箱号/);
  assert.match(pickupReview({...watch, containers: watch.containers.slice(1)}).scope, /已有提货或还箱记录/);
  assert.equal(pickupReview({...watch, pendingHolds: []}), null);
});

test('polling keeps only the reviewed draft open and retires obsolete advice without changing history', () => {
  const expanded = new Set(['old']);
  const item = {id: 'old', customerDraft: '请安排提货', actions: ['提醒提箱']};
  assert.equal(reportForDisplay({...item, read: true}, expanded).open, true);
  assert.equal(reportForDisplay({...item, id: 'other'}, expanded).open, false);
  const history = {...item, superseded: '放行待核'};
  const display = reportForDisplay(history, expanded);
  assert.equal(display.open, false);
  assert.equal(display.customerDraft, '');
  assert.deepEqual(display.actions, []);
  assert.equal(history.customerDraft, '请安排提货');
  assert.deepEqual(history.actions, ['提醒提箱']);
});

test('the tracking page carries the monitoring panel, hidden until the server enables it', () => {
  assert.match(page, /<section id="watch-panel" class="card card-body spaced" hidden>/);
  assert.match(page, /<section id="report-panel" class="card card-body spaced" hidden>/);
  assert.match(page, /确认已发出，开始监控/);
  assert.match(page, /<script type="module" src="tracking-watch.js"><\/script>/);
  assert.match(source, /系统不会自动发/);
});
