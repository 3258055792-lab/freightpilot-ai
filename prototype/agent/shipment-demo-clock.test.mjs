import assert from 'node:assert/strict';
import test from 'node:test';
import {shipmentDemoSource} from './shipment-demo-source.mjs';
import {checkWatch, newWatch} from './shipment-watch.mjs';

for (const latency of [0, 1, 250]) {
  test('demo sailing time is stable across reads with ' + latency + ' ms of latency', async () => {
    const t0 = Date.UTC(2026, 11, 13);
    const bill = 'DEMO-WATCH-002';
    let now = t0;
    const source = shipmentDemoSource({stepSeconds:20, startTimes:{[bill]: t0}, clock: () => now + latency});
    const watch = newWatch({bill, by:'demo'}, t0);
    const store = {watches:[watch], reports:[]};
    for(const elapsed of [0, 21000, 41000, 43000]) {
      now = t0 + elapsed;
      await checkWatch(store, watch, source, now);
    }
    assert.equal(store.reports.filter(r=>r.title.includes('可能被甩柜')).length, 1);
    const {orders} = await source.searchByBill(bill);
    assert.equal(orders[0].atd, new Date(t0 + 40000).toISOString());
    now = t0 + 61000;
    await checkWatch(store, watch, source, now);
    assert.equal(store.reports.filter(r=>r.title.includes('换船')).length, 1);
  });
}
