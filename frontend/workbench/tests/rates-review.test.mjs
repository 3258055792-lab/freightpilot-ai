import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewPlan, reviewList, sameIds} from '../dist/rates-review.js';

// 最小的假 document：只够 reviewList 建节点、按 data-id 读回条目
function fakeDocument() {
  const node = tag => ({
    tag, children: [], dataset: {}, className: '', _text: '',
    set textContent(v) { this._text = v; }, get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
    append(...nodes) { this.children.push(...nodes); },
    items() { return [...(this.dataset.id !== undefined ? [this] : []), ...this.children.flatMap(c => c.items())]; },
  });
  return {createElement: node};
}
const listed = root => root.items().map(item => item.dataset.id);
const synth = (n, sheets = ['表一', '表二', '表三']) => Array.from({length: n}, (_, i) => ({id: 'SYN-' + i, import: {sheet: sheets[i % sheets.length]}}));
const plan = (cards, selectedIds, shownIds, action = 'confirm') =>
  reviewPlan({action, cards, selected: new Set(selectedIds), shown: new Set(shownIds), by: '核对人甲'});

test('确认框按工作表列出已选卡号，看不见的卡逐张标出', () => {
  const cards = synth(3, ['表一', '表二', '表二']);
  const p = plan(cards, ['SYN-0', 'SYN-1'], ['SYN-0', 'SYN-2']);
  assert.deepEqual(p.ids, ['SYN-0', 'SYN-1']);
  assert.equal(p.title, '确认 2 张运价卡');
  assert.match(p.warning, /其中 1 张当前未显示/);
  assert.deepEqual(p.groups, [{sheet: '表一', items: [{id: 'SYN-0', hidden: false}]}, {sheet: '表二', items: [{id: 'SYN-1', hidden: true}]}]);
  const root = reviewList(fakeDocument(), p);
  assert.deepEqual(listed(root), ['SYN-0', 'SYN-1']);
  assert.match(root.textContent, /表二 · 1 张SYN-1未显示/);
  assert.doesNotMatch(root.textContent, /SYN-2/);
});

test('全部可见时没有未显示提示；退回不写试算说明', () => {
  const p = plan(synth(3), ['SYN-2'], ['SYN-0', 'SYN-1', 'SYN-2'], 'return');
  assert.equal(p.hidden, 0);
  assert.equal(p.warning, '');
  assert.doesNotMatch(p.footer, /试算/);
});

for (const n of [40, 41, 111]) {
  test(n + ' 张全选：确认框逐张列全，读回的名单和提交名单完全一致', () => {
    const cards = synth(n + 5);
    const ids = cards.slice(0, n).map(c => c.id);
    const p = plan(cards, ids, ids.slice(0, 7));
    assert.equal(p.ids.length, n);
    assert.equal(p.hidden, n - 7);
    const shown = listed(reviewList(fakeDocument(), p));
    assert.equal(shown.length, n);
    assert.deepEqual([...shown].sort(), [...ids].sort());
    assert.ok(sameIds(shown, p.ids));
    assert.ok(shown.includes('SYN-' + (n - 1)), '最后一张也要列出来');
    assert.doesNotMatch(reviewList(fakeDocument(), p).textContent, /另有/);
  });
}

test('框里列出的和计划差一张、多一张或顺序不同都算不一致，不提交', () => {
  const ids = ['A', 'B', 'C'];
  assert.ok(sameIds(['A', 'B', 'C'], ids));
  assert.ok(!sameIds(['A', 'B'], ids));
  assert.ok(!sameIds(['A', 'B', 'C', 'D'], ids));
  assert.ok(!sameIds(['A', 'C', 'B'], ids));
});
