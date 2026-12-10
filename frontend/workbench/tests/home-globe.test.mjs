import test from 'node:test';
import assert from 'node:assert/strict';
import {findPort, seaRoute, shipmentRoute, pointAt, progressOf, angle, land, D} from '../dist/globe-geo.js';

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
  // 没有船期时放在中间，不报错
  assert.equal(progressOf({loadingPort: '上海', dischargePort: '洛杉矶', stage: 'DEPARTED'}, shipmentRoute({loadingPort: '上海', dischargePort: '洛杉矶'}), now), 0.5);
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
