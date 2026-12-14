import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {navHTML,NEEDS} from '../dist/nav.js';
import {PERMS} from '../../../prototype/agent/operators.mjs';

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
  for (const page of ['index','rates','tracking','fx','shipments']) {
    const html=readFileSync(new URL('../dist/'+page+'.html',import.meta.url),'utf8');
    const nav=html.indexOf('src="nav.js"'),own=html.indexOf(page==='index'?'src="app.js"':'src="'+page+'.js"');
    assert.ok(nav>0&&nav<own,page);
    if(page!=='index')assert.match(html,new RegExp('<aside class="sidebar" data-page="'+page+'">'));
  }
});

test('greyed-out entries cover every permission item and point at real controls', () => {
  // 页面上的授权项要和服务端的一致，不然收回授权后有入口没变灰
  assert.deepEqual(Object.keys(NEEDS).sort(),Object.keys(PERMS).sort());
  const pages=['app.js','index.html','rates.html','tracking.html','tracking-watch.js','quote-sheet.html'].map(f=>readFileSync(new URL('../dist/'+f,import.meta.url),'utf8')).join('\n');
  for (const {sel} of Object.values(NEEDS)) {
    for (const id of sel.match(/#[\w-]+/g)||[]) assert.match(pages,new RegExp('id="'+id.slice(1)+'"'),id);
    for (const [,action] of sel.matchAll(/data-action="([^"]+)"/g)) assert.match(pages,new RegExp("btn\\('[^']+','"+action+"'"),action);
    for (const [,need] of sel.matchAll(/data-need="([^"]+)"/g)) assert.match(pages,new RegExp("dataset.need = '"+need+"'"),need);
  }
});

function tab(channels, local, user='合成甲') {
  const logout={}, toast={style:{}}, redirects=[], events=[];
  const window=new EventTarget(), document=new EventTarget();
  const session=new Map([['freightpilot.quoteTrial','sample'],['keep','unrelated']]);
  const state={user,perms:['quotes','watch','rates'],logoutOK:false};
  for(const event of ['freightpilot:session-ended','freightpilot:quotes-revoked']){
    window.addEventListener(event,()=>events.push(event));
  }
  document.querySelector=sel=>sel==='meta[name="workbench-user"]'?{content:user}:null;
  document.querySelectorAll=sel=>sel==='[data-logout]'?[logout]:[];
  document.getElementById=id=>id==='toast'?toast:{};
  document.documentElement={dataset:{}};
  const context={
    window,document,Event,location:{replace:path=>redirects.push(path)},
    setInterval(){},setTimeout(){},clearTimeout(){},
    localStorage:{removeItem:k=>local.delete(k)},sessionStorage:{removeItem:k=>session.delete(k)},
    BroadcastChannel:class {
      constructor(){channels.push(this);}
      postMessage(data){for(const target of channels)if(target!==this)target.onmessage({data});}
    },
    fetch:async path=>path==='/logout'?{ok:state.logoutOK,json:async()=>({ok:state.logoutOK})}
      :{ok:true,json:async()=>path==='/me'?state:{alerts:0}},
  };
  const source=readFileSync(new URL('../dist/nav.js',import.meta.url),'utf8').replace(/^export /gm,'');
  runInNewContext(source+'\nbindNav();',context);
  return {logout,toast,redirects,events,state,session,readMe:context.readMe};
}

test('only a confirmed logout clears the trial and closes each signed-in tab once',async()=>{
  const channels=[], local=new Map(['quoteCompany','quoteContact','quoteMarkup','cases'].map(k=>['freightpilot.'+k,'old']));
  const a=tab(channels,local), b=tab(channels,local);
  assert.deepEqual([...local.keys()],['freightpilot.cases']);
  await a.logout.onclick();
  assert.equal(a.logout.disabled,false);
  assert.match(a.toast.textContent,/未能确认退出/);
  for(const page of [a,b]){
    assert.deepEqual(page.redirects,[]);
    assert.equal(page.session.get('freightpilot.quoteTrial'),'sample');
  }
  a.state.logoutOK=true;
  await a.logout.onclick();
  for(const page of [a,b]){
    assert.deepEqual(page.events,['freightpilot:session-ended']);
    assert.deepEqual(page.redirects,['/login']);
    assert.deepEqual([...page.session.keys()],['keep']);
  }
});

test('a page with changed identity or revoked permissions discards quotes without signing out the new account',async()=>{
  const channels=[],local=new Map(),a=tab(channels,local),b=tab(channels,local,'合成乙');
  a.state.perms=['watch'];
  await a.readMe();
  assert.deepEqual(a.events,['freightpilot:quotes-revoked']);
  assert.deepEqual(a.redirects,[]);
  a.state.user='合成乙';
  await a.readMe();
  await a.readMe();
  assert.deepEqual(a.redirects,['/login']);
  assert.deepEqual(b.redirects,[]);
});
