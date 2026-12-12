import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewPlan, reviewList, sameIds, submitReview, pendingInView, createTrial} from '../dist/rates-review.js';

function trialPage() {
  const page = {pending: [], amount: null, error: null};
  const trial = createTrial({
    send: () => new Promise((resolve, reject) => page.pending.push({resolve, reject})),
    clear: () => { page.amount = null; page.error = null; },
    render: result => { page.amount = result.total; },
    fail: error => { page.error = error.message; },
  });
  return {page, trial};
}

test('editing shipment weight clears the price and quote-sheet source immediately', async () => {
  const {page, trial} = trialPage();
  const run = trial.run({book: 2, weight_kg: 12});
  page.pending[0].resolve({status: 'ok', total: '901.88'});
  await run;
  assert.equal(trial.current.input.weight_kg, 12);
  trial.reset();
  assert.equal(page.amount, null);
  assert.equal(trial.current, null);
});

test('late 22 kg results and errors cannot replace the newer 32 kg quote', async () => {
  for (const error of [false, true]) {
    const {page, trial} = trialPage();
    const a = trial.run({book: 2, weight_kg: 22});
    const b = trial.run({book: 2, weight_kg: 32});
    page.pending[1].resolve({status: 'ok', total: '1959.16'});
    await b;
    if (error) page.pending[0].reject(Error('旧请求失败'));
    else page.pending[0].resolve({status: 'ok', total: '1410.36'});
    await a;
    assert.equal(page.amount, '1959.16');
    assert.equal(page.error, null);
    assert.equal(trial.current.input.weight_kg, 32);
  }
});

test('opening another book invalidates even a pending quote before the book loads', async () => {
  const {page, trial} = trialPage();
  const old = trial.run({book: 2});
  trial.reset();
  page.pending[0].resolve({status: 'ok', total: '1959.16'});
  await old;
  assert.equal(page.amount, null);
  assert.equal(trial.current, null);
  const next = trial.run({book: 1});
  page.pending[1].resolve({status: 'blocked'});
  await next;
  assert.equal(trial.current, null);
});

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

// 两本合成运价簿，卡号完全相同：后台不能靠卡号分辨，只能靠前端锁住簿编号和原表 SHA
const bookA = {number: 1, id: 'SYN-A', sha: 'a'.repeat(64)};
const bookB = {number: 2, id: 'SYN-B', sha: 'b'.repeat(64)};
function scenario({switchTo, loadingAtStart = false, loadingAtClose = false, answer = 'listed'} = {}) {
  const cards = synth(41);
  const p = reviewPlan({action: 'confirm', cards, selected: new Set(cards.map(c => c.id)), shown: new Set(), by: '核对人甲', book: bookA});
  let page = {number: bookA.number, sha: bookA.sha, loading: loadingAtStart};
  const posts = [];
  let asked = 0;
  const run = submitReview({
    plan: p,
    state: () => page,
    ask: async plan => {
      asked++;
      // 确认框开着的时候，之前点的「打开」读完了，页面换成了另一本
      if (switchTo) page = {number: switchTo.number, sha: switchTo.sha, loading: false};
      if (loadingAtClose) page = {...page, loading: true};
      if (answer === 'cancel') return null;
      const ids = listed(reviewList(fakeDocument(), plan));
      return answer === 'short' ? ids.slice(1) : ids;
    },
    post: async (number, ids) => { posts.push({number, ids}); return {changed: ids.length}; },
  });
  return {p, posts, run, asked: () => asked};
}

test('稳定时只向锁住的运价簿 A 提交一次，名单与确认框一致', async () => {
  const {p, posts, run} = scenario();
  assert.deepEqual(p.book, bookA);
  assert.deepEqual(await run, {sent: true, result: {changed: 41}});
  assert.deepEqual(posts, [{number: 1, ids: p.ids}]);
});

test('确认框打开期间切到另一本运价簿：0 次提交，两本都不改', async () => {
  for (const other of [bookB, {...bookA, sha: 'c'.repeat(64)}]) {  // 另一本，或同编号但原表换了
    const {posts, run} = scenario({switchTo: other});
    assert.deepEqual(await run, {sent: false, reason: 'book-changed'});
    assert.equal(posts.length, 0);
  }
});

test('运价簿读取中不开确认框；关框时又开始读取也不提交', async () => {
  let s = scenario({loadingAtStart: true});
  assert.deepEqual(await s.run, {sent: false, reason: 'loading'});
  assert.equal(s.asked(), 0);
  assert.equal(s.posts.length, 0);
  s = scenario({loadingAtClose: true});
  assert.deepEqual(await s.run, {sent: false, reason: 'book-changed'});
  assert.equal(s.posts.length, 0);
});

test('取消或名单对不上时不提交', async () => {
  for (const [answer, reason] of [['cancel', 'cancelled'], ['short', 'mismatch']]) {
    const {posts, run} = scenario({answer});
    assert.deepEqual(await run, {sent: false, reason});
    assert.equal(posts.length, 0);
  }
});

test('全选待确认：只选待确认，不选已确认和已退回；111 张全部进确认框', () => {
  const cards = synth(111).map((c, i) => ({...c, review: {state: i % 37 === 0 ? 'confirmed' : i % 41 === 0 ? 'returned' : 'pending'}}));
  const ids = pendingInView(cards);
  assert.equal(ids.length, 111 - 3 - 2);
  assert(ids.every(id => cards.find(c => c.id === id).review.state === 'pending'));
  const p = plan(cards, ids, ids);
  assert.equal(p.title, '确认 106 张运价卡');
  assert.deepEqual(listed(reviewList(fakeDocument(), p)).sort(), [...ids].sort());
  assert.deepEqual(pendingInView([]), []);
});
