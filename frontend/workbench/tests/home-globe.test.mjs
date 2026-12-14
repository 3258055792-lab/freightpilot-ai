import test from 'node:test';
import assert from 'node:assert/strict';
import {placeLabels, findPort, seaRoute, shipmentRoute, pointAt, progressOf, angle, land, slerp, NODES, CANALS, D} from '../dist/globe-geo.js';

test('port names are recognised in Chinese, English and with demo suffixes', () => {
  assert.equal(findPort('宁波北仑码头（演示）').name, '宁波');
  assert.equal(findPort('Ningbo, CN').name, '宁波');
  assert.equal(findPort('ROTTERDAM').name, '鹿特丹');
  assert.equal(findPort('洋山').name, '上海');
  assert.equal(findPort('不认识的港'), null);
  assert.equal(findPort(''), null);
});

test('sea routes run through the expected straits instead of across land', () => {
  const lons = r => r.map(p => Math.round(p[0]));
  const suez = seaRoute(findPort('上海'), findPort('鹿特丹'));
  assert.ok(suez.some(([lon, lat]) => Math.abs(lon - 104.3) < 1 && Math.abs(lat - 1.2) < 1), 'Shanghai → Rotterdam passes Singapore');
  assert.ok(suez.some(([lon, lat]) => Math.abs(lon - 32.5) < 1 && Math.abs(lat - 30.5) < 1), 'and Suez');
  const pacific = seaRoute(findPort('宁波'), findPort('洛杉矶'));
  assert.ok(lons(pacific).some(lon => lon > 160 || lon < -160), 'Ningbo → Los Angeles crosses the Pacific');
  const panama = seaRoute(findPort('盐田'), findPort('纽约'));
  assert.ok(panama.some(([lon, lat]) => Math.abs(lon + 79.7) < 1 && Math.abs(lat - 9) < 1), 'Yantian → New York goes through Panama');
  const cape = seaRoute(findPort('青岛'), findPort('桑托斯'));
  assert.ok(cape.some(([lon, lat]) => Math.abs(lon - 19) < 1 && Math.abs(lat + 36.5) < 1), 'Qingdao → Santos rounds the Cape');
  // 近海两港直接相连
  assert.equal(seaRoute(findPort('上海'), findPort('宁波')).length, 2);
});

test('a shipment route chains the transshipment port and marks each leg', () => {
  const route = shipmentRoute({loadingPort: '青岛（演示）', dischargePort: '桑托斯（演示）', transshipments: [{port: '新加坡（演示）'}]});
  assert.deepEqual(route.stops.map(s => s.name), ['青岛', '新加坡', '桑托斯']);
  assert.equal(route.marks.length, 3);
  assert.ok(route.marks[1] > 0 && route.marks[1] < route.length);
  const ts = pointAt(route, route.marks[1]);
  assert.ok(angle(ts, [103.8, 1.26]) < 0.5 * D, 'the first leg ends at Singapore');
  assert.equal(shipmentRoute({loadingPort: '火星港', dischargePort: '鹿特丹'}), null);
});

test('the box sits at the origin before sailing, at the destination after arrival, and by schedule in between', () => {
  const now = Date.parse('2026-12-10T00:00:00Z'), day = 86400000;
  const watch = {loadingPort: '青岛', dischargePort: '桑托斯', transshipments: [{port: '新加坡'}]};
  const route = shipmentRoute(watch);
  assert.equal(progressOf({...watch, stage: 'GATE_IN'}, route, now), 0);
  assert.equal(progressOf({...watch, stage: 'DISCHARGED'}, route, now), 1);
  const sailing = {...watch, stage: 'TS_DEPARTED', atd: new Date(now - 18 * day).toISOString(), eta: new Date(now + 14 * day).toISOString()};
  assert.ok(Math.abs(progressOf(sailing, route, now) - 18 / 32) < 1e-9);
  // 中转港到了、二程还没开：停在中转港
  assert.equal(progressOf({...watch, stage: 'TS_ARRIVED', atd: sailing.atd, eta: sailing.eta}, route, now), route.marks[1] / route.length);
  // 还没到中转港时，不会按时间比例跑过中转港
  const early = progressOf({...watch, stage: 'DEPARTED', atd: new Date(now - 30 * day).toISOString(), eta: new Date(now + day).toISOString()}, route, now);
  assert.ok(early < route.marks[1] / route.length);
  // 缺开船或到港时间：不估算位置（FP-04 #1350 ②）
  const plain = {loadingPort: '上海', dischargePort: '洛杉矶'};
  assert.equal(progressOf({...plain, stage: 'DEPARTED'}, shipmentRoute(plain), now), null);
  assert.equal(progressOf({...plain, stage: 'DEPARTED', atd: sailing.atd}, shipmentRoute(plain), now), null);
  // 但已到中转港时，没有船期也能定在中转港
  assert.equal(progressOf({...watch, stage: 'TS_ARRIVED'}, route, now), route.marks[1] / route.length);
});

test('the hand-drawn coastline puts well-known places on the right side of the shore', () => {
  const onLand = {北京: [116, 40], 撒哈拉: [10, 22], 伦敦: [-0.1, 51.5], 东京: [139.7, 35.7], 马达加斯加: [47, -19], 巴西: [-50, -10], 澳洲: [134, -25], 莫斯科: [37.6, 55.7], 南极: [0, -80]};
  const atSea = {太平洋: [-150, 10], 大西洋: [-30, 30], 印度洋: [75, -10], 地中海: [18, 35], 黑海: [34, 43.5], 里海: [51, 41], 波斯湾: [51, 27], 红海: [38, 21],
    日本海: [135, 40], 南海: [114, 14], 墨西哥湾: [-90, 25], 哈德逊湾: [-85, 60], 新加坡海峡: [104, 1.15]};
  for (const [name, [lon, lat]] of Object.entries(onLand)) assert.equal(land(lon, lat), true, name);
  for (const [name, [lon, lat]] of Object.entries(atSea)) assert.equal(land(lon, lat), false, name);
});

test('every sea-lane waypoint between ports is at sea (the Panama canal excepted)', () => {
  for (const [a, b] of [['上海', '鹿特丹'], ['青岛', '桑托斯'], ['宁波', '悉尼'], ['釜山', '洛杉矶'], ['新加坡', '纽约'], ['天津', '德班'], ['高雄', '布里斯班']]) {
    const route = seaRoute(findPort(a), findPort(b));
    for (const [lon, lat] of route.slice(1, -1)) {
      if (Math.abs(lon + 79.7) < .1 && Math.abs(lat - 9) < .1) continue;
      assert.equal(land(lon, lat), false, `${a} → ${b} waypoint ${lon},${lat}`);
    }
  }
});


test('the China outline covers its cities, Taiwan, Hainan and the claimed border areas, and stops at its neighbours', async () => {
  const {inChina} = await import('../dist/globe-geo.js');
  const {CHINA_SEA_DASHES} = await import('../dist/world-land.js');
  const inside = {北京: [116.4, 39.9], 上海: [121.4, 31.2], 香港: [114.1, 22.4], 乌鲁木齐: [87.6, 43.8], 喀什: [76, 39.5], 拉萨: [91.1, 29.6], 漠河: [122.5, 53],
    哈尔滨: [126.6, 45.8], 西双版纳: [100.8, 22], 台北: [121.5, 25], 高雄: [120.3, 22.6], 海口: [110.3, 20], 三亚: [109.5, 18.3], 阿克赛钦: [79.5, 35], 藏南: [93, 27.6]};
  const outside = {乌兰巴托: [106.9, 47.9], 首尔: [127, 37.5], 平壤: [125.7, 39], 海参崴: [131.9, 43.1], 河内: [105.8, 21], 新德里: [77.2, 28.6], 加德满都: [85.3, 27.7],
    阿拉木图: [76.9, 43.2], 仰光: [96.2, 16.8], 黄海: [123, 36], 东京: [139.7, 35.7]};
  for (const [name, [lon, lat]] of Object.entries(inside)) assert.equal(inChina(lon, lat), true, name);
  for (const [name, [lon, lat]] of Object.entries(outside)) assert.equal(inChina(lon, lat), false, name);
  assert.equal(CHINA_SEA_DASHES.length, 10, 'ten sea dashes');
});

test('with two transshipments the box sits at the one it has reached and stays between the right ports (FP-04 #1350 ①)', () => {
  const now = Date.parse('2026-12-10T00:00:00Z'), day = 86400000, iso = t => new Date(t).toISOString();
  const base = {loadingPort: '上海', dischargePort: '鹿特丹', atd: iso(now - 20 * day), eta: iso(now + 10 * day)};
  const route = shipmentRoute({...base, transshipments: [{port: '新加坡'}, {port: '科伦坡'}]});
  assert.equal(route.tsMarks.length, 2);
  const sg = route.tsMarks[0] / route.length, cmb = route.tsMarks[1] / route.length;
  // 新加坡已开、科伦坡已到未开：在科伦坡
  const atColombo = {...base, stage: 'TS_ARRIVED', transshipments: [{port: '新加坡', ata: iso(now - 15 * day), atd: iso(now - 14 * day)}, {port: '科伦坡', ata: iso(now - day)}]};
  assert.equal(progressOf(atColombo, route, now), cmb);
  // 新加坡已开、科伦坡还没到：在两港之间
  const between = {...base, stage: 'TS_DEPARTED', transshipments: [{port: '新加坡', ata: iso(now - 15 * day), atd: iso(now - 14 * day)}, {port: '科伦坡'}]};
  const f = progressOf(between, route, now);
  assert.ok(f > sg && f < cmb, `${f} between ${sg} and ${cmb}`);
  // 认不出的中转港不参与定位，停在那里时位置待核
  const unknown = shipmentRoute({...base, transshipments: [{port: '火星港'}, {port: '科伦坡'}]});
  assert.deepEqual(unknown.tsMarks.map(m => m === null), [true, false]);
  assert.equal(progressOf({...base, stage: 'TS_ARRIVED', transshipments: [{port: '火星港', ata: iso(now)}, {port: '科伦坡'}]}, unknown, now), null);
});

// FP-04 #1354 / #1361 ②：按画线用的大圆插值整段逐点抽查（每 0.01°，约 1 公里），除运河段和港口附近 1° 以内，每个点都要在海上。
// 0.25° 抽一次会漏掉直布罗陀这样的窄海峡。
const PAIRS = [['釜山', '东京'], ['天津', '釜山'], ['深圳', '高雄'], ['巴塞罗那', '热那亚'], ['汉堡', '格但斯克'], ['勒阿弗尔', '鹿特丹'], ['德班', '那瓦舍瓦'],
  ['上海', '鹿特丹'], ['上海', '汉堡'], ['宁波', '费利克斯托'], ['深圳', '纽约'], ['青岛', '桑托斯'], ['宁波', '悉尼'], ['釜山', '洛杉矶'], ['天津', '德班'],
  ['高雄', '布里斯班'], ['上海', '杰贝阿里'], ['盐田', '吉达'], ['厦门', '那瓦舍瓦'], ['青岛', '卡亚俄'], ['上海', '休斯顿'], ['新加坡', '墨尔本'], ['香港', '热那亚'],
  ['大连', '温哥华'], ['广州', '拉各斯'], ['上海', '格但斯克'], ['宁波', '圣安东尼奥']];
test('whole drawn routes stay at sea except through canals and right at the ports', () => {
  const canal = (p, q) => [...CANALS].some(pair => { const [a, b] = pair.split('-'); return angle(p, NODES[a]) < 1e-6 && angle(q, NODES[b]) < 1e-6; });
  for (const [a, b] of PAIRS) {
    const A = findPort(a), B = findPort(b);
    assert.ok(A && B, `${a} / ${b} known`);
    const pts = seaRoute(A, B);
    for (let i = 0; i + 1 < pts.length; i++) {
      if (canal(pts[i], pts[i + 1])) continue;
      const n = Math.ceil(angle(pts[i], pts[i + 1]) / (.01 * D));
      for (let k = 0; k <= n; k++) {
        const p = slerp(pts[i], pts[i + 1], k / n);
        if (angle(p, [A.lon, A.lat]) < D || angle(p, [B.lon, B.lat]) < D) continue;
        assert.equal(land(p[0], p[1]), false, `${a} → ${b} crosses land at ${p.map(v => v.toFixed(1))}`);
      }
    }
  }
});


test('coastal ports are on land and highlighted, the water next to them is sea and not highlighted (FP-04 #1357)', async () => {
  const {inChina} = await import('../dist/globe-geo.js');
  const pairs = [
    ['香港中环', [114.158, 22.282], '维多利亚港', [114.17, 22.295]], ['舟山定海', [122.107, 30.02], '舟山港外', [122.6, 30.1]],
    ['青岛', [120.38, 36.07], '青岛外海', [120.6, 35.9]], ['厦门', [118.09, 24.48], '厦门外海', [118.3, 24.3]],
    ['深圳盐田', [114.27, 22.58], '香港以南', [114.4, 22.2]], ['天津港', [117.75, 38.98], '渤海', [118.6, 38.8]],
    ['大连', [121.65, 38.92], '大连外海', [121.9, 38.7]], ['宁波北仑', [121.85, 29.9], '宁波外海', [122.2, 29.7]],
  ];
  for (const [onShore, [a, b], offShore, [c, d]] of pairs) {
    assert.equal(land(a, b), true, `${onShore} is land`);
    assert.equal(inChina(a, b), true, `${onShore} is highlighted`);
    assert.equal(land(c, d), false, `${offShore} is sea`);
    assert.equal(inChina(c, d), false, `${offShore} is not highlighted`);
  }
});

test('between two close transshipment ports the box never passes the next one (FP-04 #1361 ①)', () => {
  const now = Date.parse('2026-12-10T00:00:00Z'), day = 86400000, iso = t => new Date(t).toISOString();
  const base = {loadingPort: '上海', dischargePort: '鹿特丹', atd: iso(now - 20 * day), eta: iso(now + 10 * day)};
  const route = shipmentRoute({...base, transshipments: [{port: '新加坡'}, {port: '巴生'}]});
  const sg = route.tsMarks[0] / route.length, klang = route.tsMarks[1] / route.length;
  assert.ok(klang - sg < .04, 'Singapore and Port Klang are close on the route');
  for (const sailed of [0, 5, 12, 20, 29]) {
    const watch = {...base, atd: iso(now - sailed * day), eta: iso(now + (30 - sailed) * day), stage: 'TS_DEPARTED',
      transshipments: [{port: '新加坡', ata: iso(now - 15 * day), atd: iso(now - 14 * day)}, {port: '巴生'}]};
    const f = progressOf(watch, route, now);
    assert.ok(f > sg && f < klang, `${sailed} days sailed: ${f} must stay between ${sg} and ${klang}`);
  }
});

test('the narrow-strait sea lanes are at sea at 0.01° spacing (FP-04 #1361 ②)', () => {
  // 窄海峡逐段点名：直布罗陀、马六甲、新加坡、霍尔木兹、曼德、朝鲜海峡、九州以南、尤卡坦、多佛尔、卡特加特
  const straits = [['ALB', 'GIB'], ['SGW', 'MLC'], ['MLC', 'MLN'], ['SG', 'SGW'], ['GOO', 'HOR'], ['HOR', 'GULF'], ['GUA', 'BAM'], ['YEL', 'KR'], ['KR', 'KYU'],
    ['YUC', 'CAR'], ['GOM', 'YUC'], ['ENG', 'DOV'], ['SKA', 'KAT'], ['KAT', 'BAL'], ['BAL', 'BAW'], ['MEDC', 'MEDW']];
  for (const [a, b] of straits) {
    const P = NODES[a], Q = NODES[b];
    assert.ok(P && Q, `${a}-${b} exist`);
    const n = Math.ceil(angle(P, Q) / (.01 * D));
    for (let k = 0; k <= n; k++) {
      const p = slerp(P, Q, k / n);
      assert.equal(land(p[0], p[1]), false, `${a}-${b} touches land at ${p.map(v => v.toFixed(2))}`);
    }
  }
});

// FP-04 #1371：近港时港名和货箱编号叠在一起
const overlap = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
const boxRect = (at, w) => [at.x, at.y - 11, w, 14];
const portRect = (at, w) => [at.x, at.y - 10, w, 12];

test('port names never cover a box, its number, or each other (FP-04 #1371)', () => {
  // 新加坡和巴生在默认缩放下只隔十几像素，货箱夹在中间
  const boxes = [{x: 400, y: 300, w: 92}];
  const ports = [{x: 392, y: 306, w: 33, key: '新加坡', important: true}, {x: 410, y: 292, w: 22, key: '巴生', important: true},
    {x: 600, y: 200, w: 22, key: '上海', important: true}, {x: 393, y: 305, w: 33, key: '新加坡', important: false}];
  const {box, port} = placeLabels(boxes, ports);
  const rects = [boxRect(box[0], 92)];
  for (const b of boxes) rects.push([b.x - 8, b.y - 8, 16, 16]);
  assert.ok(port[2], 'a port far from everything keeps its name');
  assert.equal(port.filter((p, i) => p && ports[i].key === '新加坡').length, 1, 'a shared port is labelled once');
  ports.forEach((p, i) => {
    if (!port[i]) return;
    const r = portRect(port[i], p.w);
    for (const o of rects) assert.ok(!overlap(r, o), `${p.key} covers something`);
    rects.push(r);
  });
});

test('box numbers stay apart when boxes crowd together', () => {
  const boxes = [0, 1, 2, 3].map(k => ({x: 300 + k * 6, y: 200 + k * 4, w: 104}));
  const {box} = placeLabels(boxes, []);
  const rects = box.map((at, i) => boxRect(at, boxes[i].w));
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) assert.ok(!overlap(rects[i], rects[j]), `box ${i} and ${j} labels overlap`);
  assert.ok(box.every((at, i) => Math.abs(at.y - boxes[i].y) <= 70), 'labels stay near their boxes');
});


test('box numbers and port names stay inside a narrow phone canvas', () => {
  // 375 宽手机上，同航线两票货箱靠近画布左右两边时，编号不能被截断（PR #69 复验）
  const width = 340;
  const boxes = [{x: 330, y: 200, w: 124}, {x: 12, y: 210, w: 124}, {x: 320, y: 205, w: 124}];
  const ports = [{x: 335, y: 260, w: 33, key: '新加坡', important: true}];
  const {box, port} = placeLabels(boxes, ports, width);
  box.forEach((at, i) => assert.ok(at.x >= 0 && at.x + boxes[i].w <= width, `box ${i} label leaves the canvas`));
  const rects = box.map((at, i) => boxRect(at, boxes[i].w));
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) assert.ok(!overlap(rects[i], rects[j]), `box ${i} and ${j} labels overlap`);
  if (port[0]) assert.ok(port[0].x >= 0 && port[0].x + ports[0].w <= width, 'port name leaves the canvas');
});
