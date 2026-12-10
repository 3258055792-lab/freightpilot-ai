import test from 'node:test';
import assert from 'node:assert/strict';
import {findPort, seaRoute, shipmentRoute, pointAt, progressOf, angle, D} from '../dist/globe-geo.js';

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
