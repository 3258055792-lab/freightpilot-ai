import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {checkWatch, exceptionReports, newWatch, publicWatch, readWatchStore, snapshotOf, writeWatchStore} from './shipment-watch.mjs';
import {shipmentDemoSource} from './shipment-demo-source.mjs';
import {startWorkbench} from './workbench.mjs';

const H = 3600 * 1000;
const now = Date.parse('2026-12-10T08:00:00Z');
const iso = t => new Date(t).toISOString();
const box = (number, ...codes) => ({number, type: '40HQ', events: codes.map(code => ({code, at: iso(now - H), place: '港口'}))});
const order = extra => ({bill: 'TESTBILL01', vessel: '甲船', voyage: 'V1', loadingPort: '宁波', dischargePort: '鹿特丹',
  etd: iso(now + 48 * H), eta: iso(now + 30 * 24 * H), containers: [box('BOX0000001', 'EMPTY_PICKUP')], ...extra});
const kinds = list => list.map(r => r.key.split(':')[0]);

test('cutoff: warn inside 24 hours, critical once passed, silent after gate-in', () => {
  assert.deepEqual(kinds(exceptionReports(null, snapshotOf(order({cutoff: iso(now + 10 * H)})), now)), ['cutoff-near']);
  const missed = exceptionReports(null, snapshotOf(order({cutoff: iso(now - 2 * H)})), now);
  assert.equal(missed[0].level, 'critical');
  assert.match(missed[0].title, /已过截关/);
  assert.match(missed[0].customerDraft, /TESTBILL01/);
  assert.deepEqual(exceptionReports(null, snapshotOf(order({cutoff: iso(now + 10 * H), containers: [box('BOX0000001', 'EMPTY_PICKUP', 'GATE_IN')]})), now), []);
  // 操作员手填的截关时间在数据源没给时生效
  assert.deepEqual(kinds(exceptionReports(null, snapshotOf(order()), now, {cutoff: iso(now + 3 * H)})), ['cutoff-near']);
});

test('rolled: vessel departed while a gated-in box was not loaded', () => {
  const cur = snapshotOf(order({atd: iso(now - H), containers: [box('BOX0000001', 'GATE_IN'), box('BOX0000002', 'GATE_IN', 'LOADED')]}));
  const list = exceptionReports(snapshotOf(order()), cur, now);
  const rolled = list.find(r => r.key.startsWith('rolled'));
  assert.equal(rolled.level, 'critical');
  assert.match(rolled.detail, /BOX0000001/);
  assert.doesNotMatch(rolled.detail, /BOX0000002/);
});

// Pachat #1403：缺早期节点时，只有本航次的后续实际动态能证明走过了；下一班船、预计时间不算；说不准就标待核实
const ev = (code, extra = {}) => ({code, at: iso(now - H), place: '港口', ...extra});
const boxWith = (number, ...events) => ({number, type: '40HQ', events});
const V1 = {vessel: '甲船', voyage: 'V1'}, V2 = {vessel: '乙船', voyage: 'V2'};
const exceptionsFor = extra => exceptionReports(null, snapshotOf(order(extra)), now);

// 每次查询都重读、重写临时文件，模拟每次轮询之间工作台都可能重启。
function replay(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-watch-replay-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'watch.json');
  let clock = now;
  return async extra => {
    const store = readWatchStore(file);
    if (!store.watches.length) store.watches.push(newWatch(order(), clock));
    const [watch] = store.watches;
    const n = await checkWatch(store, watch, {async searchByBill() { return {orders: [order(extra)]}; }}, clock++);
    writeWatchStore(file, store);
    return {fresh: store.reports.slice(store.reports.length - n), history: store.reports, view: publicWatch(watch, store.reports)};
  };
}

test('split bill: notify only the boxes that sailed, escalate evidence of a different voyage once', async t => {
  const poll = replay(t);
  const first = box('BOX0000001', 'GATE_IN'), second = box('BOX0000002', 'GATE_IN');
  const input = {containers: [first, second]};
  await poll(input);
  input.atd = iso(now - H);
  first.events.push(ev('LOADED', V1));
  const partial = await poll(input);
  assert.equal(partial.view.stage, 'GATE_IN');
  const draft = partial.fresh.find(r => r.key.startsWith('stage:DEPARTED:')).customerDraft;
  assert.match(draft, /BOX0000001/);
  assert.match(draft, /1\/2/);
  assert.doesNotMatch(draft, /BOX0000002/);
  assert.ok(partial.fresh.some(r => /可能被甩柜/.test(r.title)));
  second.events.push(ev('DEPARTED', V2));
  const moved = await poll(input);
  assert.ok(moved.fresh.some(r => /疑似被甩柜/.test(r.title)));
  assert.ok(moved.fresh.every(r => !r.customerDraft.includes('已开船')));
  const notice = moved.fresh.find(r => r.kind === 'milestone');
  assert.match(notice.detail, /待核实/);
  assert.doesNotMatch(notice.detail, /甲船/);
  input.containers.reverse();
  assert.deepEqual((await poll(input)).fresh, []);
});

test('a late batch never invites pickup of a box already picked up or returned', async t => {
  const poll = replay(t);
  const input = {containers: [box('BOX0000001', 'GATE_IN', 'LOADED')]};
  await poll(input);
  input.containers[0].events.push(ev('DEPARTED', V1), ev('ARRIVED', V1), ev('AVAILABLE'), ev('EMPTY_RETURN'));
  const {fresh, view} = await poll({...input, lastFreeDay: iso(now - H)});
  assert.equal(view.status, 'done');
  assert.ok(fresh.every(r => !r.customerDraft && !r.key.startsWith('lfd:')));
});

test('an active hold blocks pickup and fee instructions until an explicit clearance, even across missing data', async t => {
  const poll = replay(t);
  const input = {containers: [box('BOX0000001', 'GATE_IN', 'LOADED', 'DEPARTED', 'ARRIVED')]};
  const hold = {type: '海关查验', at: iso(now - H)};
  await poll({...input, holds: [hold]});
  input.containers[0].events.push(ev('AVAILABLE'));
  input.lastFreeDay = iso(now - H);
  const blocked = await poll(input);
  assert.deepEqual(blocked.view.pendingHolds, ['海关查验']);
  assert.deepEqual(kinds(blocked.fresh).sort(), ['lfd', 'stage']);
  for (const r of blocked.fresh) {
    assert.equal(r.customerDraft, '');
    assert.match(r.detail, /放行待核/);
    assert.doesNotMatch(r.detail + r.actions.join(''), /催收货人|已产生|可以安排提货/);
  }
  assert.deepEqual((await poll({...input, holds: []})).fresh, []);
  input.holds = [{...hold, cleared: true}];
  const cleared = await poll(input);
  assert.deepEqual(cleared.view.pendingHolds, []);
  assert.equal(cleared.fresh.length, 1);
  assert.match(cleared.fresh[0].title, /海关查验已解除/);
  assert.equal(cleared.fresh[0].customerDraft, '');
  assert.match(cleared.history.find(r => r.key.startsWith('hold:')).superseded, /解除/);
  assert.deepEqual((await poll(input)).fresh, []);
});

test('a later hold makes old pickup drafts historical, without deleting the original text or marking it read', async t => {
  const poll = replay(t);
  const input = {containers: [box('BOX0000001', 'GATE_IN', 'LOADED', 'DEPARTED', 'ARRIVED')]};
  await poll(input);
  input.containers[0].events.push(ev('AVAILABLE'));
  input.lastFreeDay = iso(now + H);
  const ready = await poll(input);
  assert.equal(ready.fresh.filter(r => r.customerDraft).length, 2);
  input.holds = [{type: '船司扣货', at: iso(now)}];
  await poll(input);
  const {history, fresh} = await poll(input);
  assert.deepEqual(fresh, []);
  for (const original of ready.fresh) {
    const r = history.find(item => item.id === original.id);
    assert.match(r.superseded, /放行/);
    assert.equal(r.customerDraft, original.customerDraft);
    assert.equal(r.read, false);
  }
});

test('one collected box retires the earlier pickup notice, but the remaining box can get its own notice', async t => {
  const poll = replay(t);
  const boxes = ['BOX0000001', 'BOX0000002'].map(n => box(n, 'GATE_IN', 'LOADED', 'DEPARTED', 'ARRIVED'));
  const input = {containers: boxes};
  await poll(input);
  boxes[0].events.push(ev('AVAILABLE'));
  const ready = await poll(input);
  boxes[1].events.push(ev('AVAILABLE'));
  const next = await poll(input);
  const second = next.fresh.find(r => r.key.startsWith('stage:AVAILABLE:'));
  assert.match(second.customerDraft, /BOX0000002/);
  boxes[0].events.push(ev('PICKED_UP'));
  const {history} = await poll(input);
  assert.match(history.find(r => r.id === ready.fresh[0].id).superseded, /提货/);
  assert.equal(history.find(r => r.id === second.id).superseded, undefined);
});

test('a hold can recur after explicit release even when the source supplies no timestamp', async t => {
  const poll = replay(t);
  const hold = {type: '船司扣货'};
  await poll({});
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(kinds((await poll({holds: [hold]})).fresh), ['hold']);
    assert.deepEqual((await poll({holds: [hold]})).fresh, []);
    assert.deepEqual(kinds((await poll({holds: [{...hold, cleared: true}]})).fresh), ['release']);
  }
});

test('cutoff: a later actual event of this voyage proves the box was in port', () => {
  assert.deepEqual(exceptionsFor({cutoff: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('DISCHARGED', V1))]}), [], 'only an actual discharge on this voyage');
  assert.deepEqual(exceptionsFor({cutoff: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('DEPARTED', V1))]}), [], 'only a departure on this voyage');
  assert.deepEqual(exceptionsFor({cutoff: iso(now + 3 * H), containers: [boxWith('BOX0000001', ev('LOADED'))]}), [], 'loaded counts as in port');
});

test('cutoff: a later event without a voyage is flagged for checking, not reported as missed', () => {
  const list = exceptionsFor({cutoff: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('DISCHARGED'))]});
  assert.deepEqual(kinds(list), ['cutoff-unclear']);
  assert.equal(list[0].level, 'warn');
  assert.match(list[0].title, /待核实是否进港/);
  assert.equal(list[0].customerDraft, '', 'no customer message before it is checked');
});

test('cutoff: events of the next vessel or estimated events do not hide a missed cutoff', () => {
  assert.deepEqual(kinds(exceptionsFor({cutoff: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('DEPARTED', V2))]})), ['cutoff-moved'], 'the next vessel is reported as a possible re-booking, not hidden');
  assert.deepEqual(kinds(exceptionsFor({cutoff: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('DEPARTED', {...V1, estimated: true}))]})), ['cutoff-missed']);
  assert.deepEqual(kinds(exceptionsFor({cutoff: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('ARRIVED', {...V1, actual: false}))]})), ['cutoff-missed']);
});

test('rolled: gate-in plus a same-voyage discharge means the load record is only missing', () => {
  const list = exceptionsFor({atd: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('DISCHARGED', V1))]});
  assert.deepEqual(list, []);
});

test('rolled: gate-in plus a later event without a voyage asks to check, without a customer draft', () => {
  const list = exceptionsFor({atd: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('DISCHARGED'))]});
  assert.deepEqual(kinds(list), ['load-unclear']);
  assert.equal(list[0].level, 'warn');
  assert.match(list[0].title, /待核实是否装船/);
  assert.equal(list[0].customerDraft, '');
});

test('rolled: a load on the next vessel is a real roll, even with the next ship already sailing', () => {
  const loadedElsewhere = exceptionsFor({atd: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('LOADED', V2))]});
  assert.deepEqual(kinds(loadedElsewhere), ['rolled'], 'loaded onto the next vessel is not loaded onto this one');
  const moved = exceptionsFor({atd: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('DEPARTED', V2), ev('ARRIVED', V2))]});
  assert.deepEqual(kinds(moved), ['rolled']);
  assert.match(moved[0].title, /被甩柜.*别的船/);
});

test('rolled: gate-in with nothing after it warns, and the customer draft asks rather than asserts', () => {
  const [rolled] = exceptionsFor({atd: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'))]});
  assert.equal(rolled.level, 'critical');
  assert.match(rolled.detail, /也可能只是装船记录还没更新/);
  assert.doesNotMatch(rolled.customerDraft, /未能装上/);
  assert.match(rolled.customerDraft, /正在向船公司核实/);
});

test('second-leg events after a transshipment are not mistaken for another vessel', () => {
  const list = exceptionsFor({atd: iso(now - 2 * H), transshipments: [{port: '新加坡', ata: iso(now - H)}],
    containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('ARRIVED', {vessel: '丙船', voyage: 'V9'}))]});
  assert.deepEqual(kinds(list), ['load-unclear']);
});

// Pachat #1408：Codex 的 13 组里漏报的 3 组。下一航次的动态证明不了走过本船的节点，但它本身就是异常证据
test('cutoff: no gate-in here and only a load on the next voyage reports a possible re-booking', () => {
  const list = exceptionsFor({cutoff: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('LOADED', V2))]});
  assert.deepEqual(kinds(list), ['cutoff-moved']);
  assert.equal(list[0].level, 'critical');
  assert.match(list[0].title, /已改配或未赶上本船，待核实/);
  assert.equal(list[0].customerDraft, '');
});

test('rolled: a ship-level arrival counts as sailed, so a box that left on the next voyage is still reported', () => {
  const [rolled, ...rest] = exceptionsFor({ata: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('DEPARTED', V2))]});
  assert.deepEqual(rest, []);
  assert.equal(rolled.key.split(':')[0], 'rolled');
  assert.match(rolled.title, /疑似被甩柜/);
  assert.match(rolled.detail, /已于 .* 到港/);
  assert.match(rolled.customerDraft, /正在向船公司核实/);
  assert.doesNotMatch(rolled.customerDraft, /未提供/);
});

test('rolled: a load record naming another vessel without a voyage asks to check the vessel', () => {
  const list = exceptionsFor({atd: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('LOADED', {vessel: '乙船'}))]});
  assert.deepEqual(kinds(list), ['load-vessel']);
  assert.equal(list[0].level, 'warn');
  assert.match(list[0].title, /船名不符，待核实/);
  assert.match(list[0].detail, /乙船/);
  assert.equal(list[0].customerDraft, '');
  assert.deepEqual(exceptionsFor({atd: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('LOADED', {vessel: '甲船'}))]}), [], 'the same vessel without a voyage is fine');
});

// Pachat #1415：船级到港时间补出来的节点不能把「归属不明」变成「已证实是本船」
test('rolled: a ship-level arrival filled in after an unlabelled departure does not prove the box was on this ship', () => {
  const unclear = exceptionsFor({ata: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('DEPARTED'))]});
  assert.deepEqual(kinds(unclear), ['load-unclear']);
  assert.equal(unclear[0].customerDraft, '');
  const snap = snapshotOf(order({ata: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('DEPARTED'))]}));
  assert.equal(snap.containers[0].events.find(e => e.code === 'ARRIVED')?.inferred, true, 'the arrival is still shown, marked as inferred');
  const next = exceptionsFor({ata: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('DEPARTED', V2))]});
  assert.deepEqual(kinds(next), ['rolled']);
  assert.deepEqual(exceptionsFor({ata: iso(now - 2 * H), containers: [boxWith('BOX0000001', ev('GATE_IN'), ev('DEPARTED', V1))]}), []);
});

test('complete events of this voyage raise nothing', () => {
  assert.deepEqual(exceptionsFor({cutoff: iso(now - 30 * H), atd: iso(now - 2 * H),
    containers: [boxWith('BOX0000001', ev('EMPTY_PICKUP'), ev('GATE_IN'), ev('LOADED', V1), ev('DEPARTED', V1))]}), []);
  assert.deepEqual(exceptionsFor({cutoff: iso(now - 30 * H), etd: iso(now - 2 * H),
    containers: [boxWith('BOX0000001', ev('GATE_IN'))]}), [], 'only an estimated departure (ETD) passed, no actual ATD');
});

test('vessel change is one critical report that already covers the new dates', () => {
  const prev = snapshotOf(order());
  const cur = snapshotOf(order({vessel: '乙船', voyage: 'V2', etd: iso(now + 9 * 24 * H), eta: iso(now + 40 * 24 * H)}));
  const list = exceptionReports(prev, cur, now);
  assert.deepEqual(kinds(list), ['vessel-change']);
  assert.match(list[0].title, /甲船 \/ V1 → 乙船 \/ V2/);
});

test('schedule, cutoff, container, port and transshipment changes', () => {
  const prev = snapshotOf(order({cutoff: iso(now + 72 * H), transshipments: [{port: '新加坡'}]}));
  const cur = snapshotOf(order({cutoff: iso(now + 48 * H), eta: iso(now + 34 * 24 * H), dischargePort: '安特卫普',
    transshipments: [{port: '巴生'}], containers: [box('BOX0000009', 'EMPTY_PICKUP')]}));
  const list = exceptionReports(prev, cur, now);
  assert.deepEqual(kinds(list).sort(), ['boxes', 'cutoff-change', 'eta', 'pod', 'ts']);
  assert.equal(list.find(r => r.key.startsWith('cutoff-change')).level, 'critical', 'an earlier cutoff is critical');
  assert.equal(list.find(r => r.key.startsWith('eta')).level, 'critical', '4 days late is critical');
  assert.match(list.find(r => r.key.startsWith('boxes')).detail, /不再出现：BOX0000001。新增：BOX0000009/);
  // 截关变动不到 1 小时、船期变动不到 12 小时，都当作数据抖动不报
  assert.deepEqual(exceptionReports(snapshotOf(order({cutoff: iso(now + 72 * H)})), snapshotOf(order({cutoff: iso(now + 72 * H + 20 * 60000)})), now), []);
  assert.deepEqual(exceptionReports(prev, snapshotOf(order({cutoff: iso(now + 72 * H), transshipments: [{port: '新加坡'}], eta: iso(now + 30 * 24 * H + 3 * H)})), now), []);
});

test('holds, transshipment dwell, free time and empty return', () => {
  const hold = exceptionReports(null, snapshotOf(order({holds: [{type: '海关查验', at: iso(now)}, {type: '船司扣货', at: iso(now), cleared: true}]})), now);
  assert.deepEqual(hold.map(r => r.title), ['TESTBILL01 海关查验']);
  const stuck = exceptionReports(null, snapshotOf(order({transshipments: [{port: '新加坡', ata: iso(now - 6 * 24 * H)}]})), now);
  assert.deepEqual(kinds(stuck), ['ts-stuck']);
  const arrived = [box('BOX0000001', 'GATE_IN', 'LOADED', 'DEPARTED', 'ARRIVED', 'DISCHARGED')];
  assert.equal(exceptionReports(null, snapshotOf(order({containers: arrived, lastFreeDay: iso(now + 30 * H)})), now)[0].level, 'warn');
  assert.equal(exceptionReports(null, snapshotOf(order({containers: arrived, lastFreeDay: iso(now - H)})), now)[0].level, 'critical');
  assert.deepEqual(exceptionReports(null, snapshotOf(order({containers: arrived, lastFreeDay: iso(now + 5 * 24 * H)})), now), []);
  const picked = [box('BOX0000001', 'ARRIVED', 'PICKED_UP')];
  assert.deepEqual(kinds(exceptionReports(null, snapshotOf(order({containers: picked, emptyReturnBy: iso(now + 10 * H)})), now)), ['return']);
});

test('checkWatch reports each milestone once, keeps alerts deduplicated and closes when boxes are returned', async () => {
  let clock = now;
  const source = shipmentDemoSource({stepSeconds: 20, clock: () => clock});
  const store = {watches: [], reports: []};
  const watch = newWatch({bill: 'demo-watch-001'}, clock);
  store.watches.push(watch);
  for (let i = 0; i < 16; i++) { await checkWatch(store, watch, source, clock); clock += 20000; }
  const titles = store.reports.map(r => r.title.replace('DEMO-WATCH-001 ', ''));
  assert.deepEqual(titles.filter(t => !/推迟|免费/.test(t)), ['开始监控', '进港', '海关放行', '装船', '开船', '中转到港', '中转开船',
    '到港', '卸货', '可提箱', '提货', '还空箱', '全部完成']);
  assert.equal(titles.filter(t => /免费用箱期/.test(t)).length, 1);
  assert.equal(titles.filter(t => /预计到港推迟/.test(t)).length, 1);
  assert.equal(watch.status, 'done');
  assert.match(store.reports.find(r => r.title.endsWith('开船')).customerDraft, /已开船/);
});

test('rolled and swapped demo bills raise their exceptions once each', async () => {
  for (const [bill, expected] of [['DEMO-WATCH-002', ['cutoff-near', 'rolled', 'cutoff-change', 'vessel-change']], ['DEMO-WATCH-003', ['boxes', 'hold']]]) {
    let clock = now;
    const source = shipmentDemoSource({stepSeconds: 20, clock: () => clock});
    const store = {watches: [], reports: []};
    const watch = newWatch({bill}, clock);
    store.watches.push(watch);
    for (let i = 0; i < 10; i++) { await checkWatch(store, watch, source, clock); clock += 20000; }
    assert.deepEqual(store.reports.filter(r => r.kind === 'exception').map(r => r.key.split(':')[0]), expected, bill);
  }
});

test('source failures and a vanished bill are reported, not thrown', async () => {
  const store = {watches: [], reports: []};
  const watch = newWatch({bill: 'TESTBILL01'}, now);
  store.watches.push(watch);
  const broken = {async searchByBill() { throw Error('down'); }};
  for (let i = 0; i < 4; i++) await checkWatch(store, watch, broken, now + i);
  assert.deepEqual(store.reports.map(r => r.key.split(':')[0]), ['source-fail']);
  await checkWatch(store, watch, {async searchByBill() { return {orders: [], morePages: false}; }}, now + 10);
  assert.equal(store.reports.at(-1).key.split(':')[0], 'missing');
  assert.throws(() => newWatch({bill: 'x'}), /完整提单号/);
  assert.throws(() => newWatch({bill: 'TESTBILL01', cutoff: 'not a date'}), /截关时间/);
});

async function start(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-watch-'));
  const watchFile = join(dir, 'shipment-watch.json');
  const server = startWorkbench({port: 0, watchFile, watchSeconds: 0, ...options});
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); rmSync(dir, {recursive: true, force: true}); }));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body) => fetch(origin + path, {method: 'POST', headers: {origin, 'content-type': 'application/json'}, body: JSON.stringify(body || {})});
  return {watchFile, origin, post, get: path => fetch(origin + path)};
}

test('watch routes start, check, read and stop a watch, and keep the file private', async t => {
  // 路由按真实时间判断截关，合成数据源也要从真实的现在开始，不能用固定日期（否则过了那天就会误判「已过截关」）
  let clock = Date.now();
  const w = await start(t, {trackingSource: shipmentDemoSource({stepSeconds: 20, clock: () => clock})});
  const page = await (await w.get('/tracking.html')).text();
  assert.match(page, /<meta name="shipment-watch" content="enabled">/);
  assert.match(page, /data-watch-bills="DEMO-WATCH-001 DEMO-WATCH-002 DEMO-WATCH-003 DEMO-WATCH-004 DEMO-WATCH-005"/);
  const created = await w.post('/watches', {bill: 'DEMO-WATCH-002', customer: '客户甲', cutoff: ''});
  assert.equal(created.status, 201);
  const view = await created.json();
  assert.equal(view.watches[0].customer, '客户甲');
  assert.deepEqual(view.reports.map(r => r.key.split(':')[0]).sort(), ['cutoff-near', 'start']);
  assert.equal((await w.post('/watches', {bill: 'DEMO-WATCH-002'})).status, 400, 'no second active watch for the same bill');
  clock += 25000;
  const checked = await (await w.post('/watches/check')).json();
  assert.equal(checked.reports[0].title, 'DEMO-WATCH-002 进港');
  assert.equal(checked.unread, 3);
  assert.deepEqual(await (await w.get('/watches/summary')).json(), {alerts: 1, active: 1});
  const read = await (await w.post('/reports/read', {ids: [checked.reports[0].id]})).json();
  assert.equal(read.unread, 2);
  assert.equal((await (await w.post('/reports/read', {all: true})).json()).unread, 0);
  const stopped = await (await w.post('/watches/' + view.watches[0].id + '/stop')).json();
  assert.equal(stopped.watches[0].status, 'stopped');
  assert.equal(readWatchStore(w.watchFile).watches[0].status, 'stopped');
  if (process.platform !== 'win32') assert.equal(statSync(w.watchFile).mode & 0o777, 0o600);
});

test('without a tracking source monitoring cannot start; without a watch file the routes are closed', async t => {
  const w = await start(t);
  assert.equal((await w.post('/watches', {bill: 'TESTBILL01'})).status, 503);
  assert.equal((await (await w.get('/watches')).json()).enabled, false);
  const closed = startWorkbench({port: 0});
  t.after(() => new Promise(resolve => closed.close(resolve)));
  await once(closed, 'listening');
  assert.equal((await fetch('http://127.0.0.1:' + closed.address().port + '/watches')).status, 404);
});

test('page reads do not wait behind a slow data source', async t => {
  let release;
  const slow = {exampleBill: 'X', watchBills: [], async searchByBill(bill) {
    await new Promise(resolve => { release = resolve; });
    return {orders: [{bill, containers: []}], morePages: false};
  }};
  const w = await start(t, {trackingSource: slow});
  const creating = w.post('/watches', {bill: 'TESTBILL01'});
  while (!release) await new Promise(resolve => setTimeout(resolve, 10));
  const started = Date.now();
  assert.equal((await w.get('/watches/summary')).status, 200);
  assert.equal((await w.get('/watches')).status, 200);
  assert.ok(Date.now() - started < 1000, 'reads answered while the source is still pending');
  release();
  assert.equal((await creating).status, 201);
});

test('every real vessel change is reported, repeated polls are not (FP-04 #1330)', async () => {
  const store = {watches: [], reports: []};
  const watch = newWatch({bill: 'TESTBILL01'}, now);
  store.watches.push(watch);
  let vessel = '甲船';
  const source = {async searchByBill() { return {orders: [order({vessel})], morePages: false}; }};
  let clock = now;
  for (const name of ['甲船', '乙船', '甲船', '乙船', '乙船']) {
    vessel = name;
    await checkWatch(store, watch, source, clock);
    clock += 60000;
  }
  assert.deepEqual(store.reports.filter(r => r.key.startsWith('vessel-change')).map(r => r.title.split('换船：')[1]),
    ['甲船 / V1 → 乙船 / V1', '乙船 / V1 → 甲船 / V1', '甲船 / V1 → 乙船 / V1']);
});

test('a box with no events at all still gets one stale-data reminder after 3 days (FP-04 #1330)', async () => {
  const store = {watches: [], reports: []};
  const watch = newWatch({bill: 'TESTBILL01'}, now);
  store.watches.push(watch);
  const source = {async searchByBill() { return {orders: [order({containers: [{number: 'BOX0000001', events: []}]})], morePages: false}; }};
  for (let day = 0; day <= 5; day++) await checkWatch(store, watch, source, now + day * 24 * H);
  assert.equal(store.reports.filter(r => r.key.startsWith('stale')).length, 1);
  assert.match(store.reports.find(r => r.key.startsWith('stale')).detail, /无箱动态/);
});

test('a restarted demo source resumes from the watch start instead of replaying the scenario', async () => {
  const startedAt = now;
  const later = now + 5 * 20000;
  const fresh = shipmentDemoSource({stepSeconds: 20, clock: () => later});
  const resumed = shipmentDemoSource({stepSeconds: 20, clock: () => later, startTimes: {'DEMO-WATCH-002': startedAt, 'NOT-A-DEMO': startedAt}});
  const voyage = async source => (await source.searchByBill('DEMO-WATCH-002')).orders[0].voyage;
  assert.equal(await voyage(fresh), 'E117', 'a fresh source starts at step 0');
  assert.equal(await voyage(resumed), 'E118', 'a resumed source is already past the vessel change');
});

test('small cut-off moves add up against the last reported cut-off (FP-04 #1336)', async () => {
  const run = async moves => {
    const store = {watches: [], reports: []};
    const watch = newWatch({bill: 'TESTBILL01'}, now);
    store.watches.push(watch);
    let cutoff = now + 72 * H;
    const source = {async searchByBill() { return {orders: [order({cutoff: iso(cutoff)})], morePages: false}; }};
    await checkWatch(store, watch, source, now);
    const counts = [];
    for (const minutes of moves) {
      cutoff += minutes * 60000;
      const before = store.reports.filter(r => r.key.startsWith('cutoff-change')).length;
      await checkWatch(store, watch, source, now + counts.length * 60000 + 60000);
      counts.push(store.reports.filter(r => r.key.startsWith('cutoff-change')).length - before);
    }
    return counts;
  };
  assert.deepEqual(await run([-50, -50, -50]), [0, 1, 0], 'the second -50 makes -100 and is reported; the third starts a new base');
  assert.deepEqual(await run([-59, 59, -59, 59]), [0, 0, 0, 0], 'jitter back and forth under an hour is never reported');
  assert.deepEqual(await run([-50, -50, -50, -50]), [0, 1, 0, 1]);
});


test('the sailing demo bills are already at sea, raise no exceptions and expose their transshipment port', async () => {
  const source = shipmentDemoSource({stepSeconds: 20, clock: () => now});
  for (const [bill, stage, ts] of [['DEMO-WATCH-004', 'TS_DEPARTED', ['新加坡（演示）']], ['DEMO-WATCH-005', 'DEPARTED', []]]) {
    const store = {watches: [], reports: []};
    const watch = newWatch({bill}, now);
    store.watches.push(watch);
    await checkWatch(store, watch, source, now);
    await checkWatch(store, watch, source, now + 60000);
    assert.equal(watch.stage, stage);
    assert.deepEqual(store.reports.filter(r => r.kind === 'exception').map(r => r.title), []);
    const view = publicWatch(watch, store.reports);
    assert.deepEqual(view.transshipments.map(t => t.port), ts);
    assert.ok(Date.parse(view.atd) < now && Date.parse(view.eta) > now);
  }
});
