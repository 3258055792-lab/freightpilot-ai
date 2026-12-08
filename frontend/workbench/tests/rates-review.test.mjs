import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewPlan} from '../dist/rates-review.js';

// 合成卡，不含真实报价
const cards = [
  {id: 'SYN-A', import: {sheet: '表一'}},
  {id: 'SYN-B', import: {sheet: '表二'}},
  {id: 'SYN-C', import: {sheet: '表二'}},
];

test('确认框按工作表列出已选卡号，并写明有几张当前未显示', () => {
  const plan = reviewPlan({action: 'confirm', cards, selected: new Set(['SYN-A', 'SYN-B']), shown: new Set(['SYN-A', 'SYN-C']), by: '核对人甲'});
  assert.deepEqual(plan.ids, ['SYN-A', 'SYN-B']);
  assert.equal(plan.hidden, 1);
  assert.match(plan.text, /^确认 2 张运价卡（核对人 核对人甲）/);
  assert.match(plan.text, /表一：SYN-A\n表二：SYN-B/);
  assert.match(plan.text, /其中 1 张当前未显示.*\n表二：SYN-B/);
  assert.doesNotMatch(plan.text, /SYN-C/);
});

test('全部可见时不出现未显示提示；退回不写试算说明', () => {
  const plan = reviewPlan({action: 'return', cards, selected: new Set(['SYN-C']), shown: new Set(['SYN-A', 'SYN-B', 'SYN-C']), by: '乙'});
  assert.deepEqual(plan.ids, ['SYN-C']);
  assert.equal(plan.hidden, 0);
  assert.doesNotMatch(plan.text, /未显示|试算/);
});

test('卡太多时只列前 40 张，其余写成另有几张', () => {
  const many = Array.from({length: 45}, (_, i) => ({id: 'N' + i, import: {sheet: '表'}}));
  const plan = reviewPlan({action: 'confirm', cards: many, selected: new Set(many.map(c => c.id)), shown: new Set(), by: '甲'});
  assert.equal(plan.ids.length, 45);
  assert.match(plan.text, /N39\n……另有 5 张/);
  assert.doesNotMatch(plan.text, /N40/);
});
