import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {reportForDisplay, STAGES, stageIndex, visibleReports, when} from '../dist/tracking-watch.js';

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
