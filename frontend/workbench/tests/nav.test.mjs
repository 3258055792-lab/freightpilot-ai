import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {navHTML} from '../dist/nav.js';

const groups=html=>[...html.matchAll(/class="nav-group([^"]*)" data-group="([^"]+)"/g)].map(m=>({name:m[2],open:m[1].includes('open')}));

test('home page views are buttons and the active one opens its group', () => {
  const html=navHTML({view:'orders'});
  assert.match(html,/<button type="button" data-nav="orders" class="active" aria-current="page">/);
  assert.deepEqual(groups(html).filter(g=>g.open).map(g=>g.name),['订单物流']);
  assert.match(html,/<a href="rates.html"/);
});

test('case detail and export keep 询价与案例 highlighted', () => {
  for (const view of ['detail','export']) assert.match(navHTML({view}),/data-nav="cases" class="active"/);
});

test('standalone pages link back to home views by hash', () => {
  const html=navHTML({page:'rates'});
  assert.doesNotMatch(html,/data-nav=/);
  assert.match(html,/<a href="index.html" class="nav-one">/);
  assert.match(html,/<a href="index.html#sources"/);
  assert.match(html,/<a href="rates.html" class="active" aria-current="page">/);
  assert.deepEqual(groups(html).filter(g=>g.open).map(g=>g.name),['运价管理']);
});

test('the sidebar lists only pages that work, no placeholders', () => {
  const html=navHTML({view:'overview'});
  assert.doesNotMatch(html,/class="soon"|规划中/);
  assert.deepEqual(groups(html).map(g=>g.name),['询价报价','运价管理','订单物流']);
});

test('every page loads the shared sidebar before its own script', () => {
  for (const page of ['index','rates','tracking','fx']) {
    const html=readFileSync(new URL('../dist/'+page+'.html',import.meta.url),'utf8');
    const nav=html.indexOf('src="nav.js"'),own=html.indexOf(page==='index'?'src="app.js"':'src="'+page+'.js"');
    assert.ok(nav>0&&nav<own,page);
    if(page!=='index')assert.match(html,new RegExp('<aside class="sidebar" data-page="'+page+'">'));
  }
});
