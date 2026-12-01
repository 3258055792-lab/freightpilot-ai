import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as core from '../dist/core.js';

const app=readFileSync(new URL('../dist/app.js',import.meta.url),'utf8').replace(/^import .*\n/,'');
const rules=JSON.parse(readFileSync(new URL('../dist/demo-rates.json',import.meta.url))).rules;
const emptyDraft={version:1,input:null,approval:null};
function backup(cases){
 return {schema:1,actor:'合成操作员',training:[{topic:'旧版训练记录'}],cases,rules};
}
function backendCase(){
 const c=core.newCase('合成后端审批');
 c.fields={...c.fields,country:'巴西',goods:'塑料收纳盒',volume:'3',weight:'400'};
 c.serverDraft={version:3,input:{destination_country:'巴西',product_name:'塑料收纳盒',volume_cbm:'3',weight_kg:'400'},
  rate_source:'A',quote:{base_freight_usd:'2460.00',calculation:'3 × 820 = 2460 USD',unresolved:['保险待核定'],
   source:{file:'synthetic-demo.xlsx',sheet:'巴西',price_cell:'E5',sha256:'a'.repeat(64)}},
  approval:{case:{id:c.id,version:3},scope:'internal_quote_review',state:'APPROVED',approval_id:'archive-review-3'}};
 return c;
}
function page(store={},readDraft){
 let html='',fields={};
 const appNode={set innerHTML(value){html=value;fields={};}};
 const toast={style:{}};
 const requests=[];
 const document={
  querySelector(selector){
   if(selector==='#app')return appNode;
   if(selector==='#toast')return toast;
   if(selector==='meta[name=local-inquiries]')return readDraft?{}:null;
   if(!selector.startsWith('#') || !html.includes('id="'+selector.slice(1)+'"'))return null;
   if(!fields[selector]){
    const c=vm.runInContext('current()',context);
    if(selector==='#fields-form')fields[selector]={values:{...c.fields}};
    else if(selector==='#inquiry')fields[selector]={value:c.text};
    else if(selector==='#case-name')fields[selector]={value:c.name};
    else fields[selector]={};
   }
   return fields[selector];
  },
  querySelectorAll(){return [];},
 };
 const context=vm.createContext({...core,document,FormData:class {constructor(form){return Object.entries(form.values);}},window:{},clearTimeout(){},setTimeout(){},localStorage:{
  getItem:()=>store.value??null,
  setItem(k,value){if(store.full)throw Error('QuotaExceededError');store.value=value;},
 },fetch:async(url,options)=>{
  assert.equal(url,'/drafts');
  const request=JSON.parse(options.body);
  requests.push(request);
  return {ok:true,json:async()=>readDraft(request)};
 }});
 vm.runInContext(app,context);
 const run=code=>vm.runInContext(code,context);
 return {requests,html:()=>html,toast:()=>toast.textContent,run,
  action:name=>run('action('+JSON.stringify(name)+')'),
  async select(data,name='合成旧备份.json'){
   const handler=document.querySelector('#restore')?.onchange;
   assert.equal(typeof handler,'function','the visible file input is bound');
   const text=JSON.stringify(data);
   await handler({target:{files:[{name,size:Buffer.byteLength(text),text:async()=>text}]}});
  },
  state:()=>JSON.parse(run('JSON.stringify(state)')),
 };
}
test('empty workbench stages an old backup, then cancel or confirm preserves the intended data on reload',async()=>{
 const c=core.newCase('旧版浏览器案例');
 c.text='目的国：德国，货名：塑料收纳盒，货物类别：普货，3CBM，400kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP';
 c.fields=core.extract(c.text).fields;c.selected='海运';
 core.confirmClassification(c,'合成操作员');core.requestApproval(c,rules,'合成操作员');core.decide(c,true,'合成操作员');
 const legacy=backup([c]),store={},ui=page(store);
 assert.match(ui.html(),/id="restore"/);
 await ui.select(legacy);
 assert.match(ui.html(),/合成旧备份\.json，包含 1 个案例、6 条规则/);
 assert.equal(ui.state().cases.length,0);assert.equal(store.value,undefined);
 await ui.action('cancel-restore');
 assert.doesNotMatch(ui.html(),/data-action="confirm-restore"/);assert.equal(store.value,undefined);
 await ui.select(legacy);await ui.action('confirm-restore');
 assert.deepEqual(page(store).state(),legacy);
 const reload=page(store);await reload.action('detail');
 assert.match(reload.html(),/版本已锁定/);
 assert.equal(reload.state().cases[0].snapshot.row.total,1260);
});
test('a failed persistence or invalid file leaves the previous case, active ID and storage intact',async()=>{
 const before=core.newCase('当前案例'),next=core.newCase('待恢复案例');
 const store={value:JSON.stringify(backup([before])),full:true},saved=store.value;
 const ui=page(store);
 await ui.select(backup([next]));await ui.action('confirm-restore');
 assert.match(ui.toast(),/恢复失败.*存储已满/);assert.equal(ui.run('active'),before.id);
 assert.equal(ui.state().cases[0].id,before.id);assert.equal(store.value,saved);
 assert.match(ui.html(),/确认替换并导入/);
 await ui.select({schema:1,cases:'invalid',rules:[]});
 assert.match(ui.toast(),/备份格式错误/);assert.doesNotMatch(ui.html(),/确认替换并导入/);
 assert.equal(store.value,saved);
 await ui.select(backup([next]));store.full=false;await ui.action('confirm-restore');
 assert.equal(ui.run('active'),next.id);assert.equal(page(store).state().cases[0].id,next.id);
});
test('a backend backup on a fresh database stays a labeled read-only archive across export and reload',async()=>{
 const c=backendCase(),store={},ui=page(store,()=>emptyDraft);
 await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('detail');
 assert.match(ui.html(),/查看归档材料/);
 assert.doesNotMatch(ui.html(),/data-action="draft-(approve|calculate|save)"/);
 assert.deepEqual(ui.requests,[]);
 await ui.action('export');assert.equal(ui.requests.length,1);assert.equal(ui.requests[0].action,'read');
 assert.match(ui.html(),/归档来源：导入的浏览器备份/);assert.match(ui.html(),/2460\.00 USD/);assert.match(ui.html(),/archive-review-3/);
 await ui.action('cases');
 const reload=page(store,()=>emptyDraft);
 const restored=reload.state().cases[0];
 assert.deepEqual(restored.archivedDrafts[0].draft,c.serverDraft);assert.equal(restored.serverDraft.input,null);
 await assert.rejects(reload.action('draft-calculate'),/归档审批仅供查阅/);
 await reload.action('export-archive');assert.deepEqual(reload.requests,[]);
});
test('same-database reads show the current revision separately from the archival report and survive another backup',async()=>{
 const c=backendCase(),latest={...c.serverDraft,version:4,quote:null,approval:null};
 const store={},ui=page(store,()=>latest);
 await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('export');
 assert.ok(ui.html().includes('后端版本 v4'));
 assert.doesNotMatch(ui.html(),/2460\.00 USD|archive-review-3/);
 assert.match(ui.html(),/后端草稿归档（只读）/);
 await ui.action('export-archive');
 assert.match(ui.run("$('#report').value"),/后端版本 v3/);assert.match(ui.run("$('#report').value"),/archive-review-3/);
 const another=page({},()=>latest);
 await another.select(ui.state());await another.action('confirm-restore');await another.action('export');
 const snapshots=another.state().cases[0].archivedDrafts;
 assert.deepEqual(snapshots.map(entry=>entry.draft.version),[3,4]);
});
test('empty backend reads archive an existing cached draft before updating state, including after the report was opened',async()=>{
 const c=backendCase(),store={value:JSON.stringify(backup([c]))};
 let response=c.serverDraft;
 const ui=page(store,()=>response);
 await ui.action('export');response=emptyDraft;
 ui.run("$('#report-type').value=liveReportType");
 await assert.rejects(ui.action('copy-report'),/请核对归档后重新导出/);
 const reload=page(store,()=>emptyDraft);
 await reload.action('draft-read');await reload.action('export');
 const restored=reload.state().cases[0];
 assert.equal(restored.archivedDrafts.length,1);
 assert.deepEqual(restored.archivedDrafts[0].draft,c.serverDraft);
 assert.match(reload.html(),/归档来源：本机上次读取的后端记录/);
});
test('imported archival reports remain readable when the service is offline',async()=>{
 const c=backendCase(),store={},ui=page(store,()=>{throw Error('offline');});
 await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('export');
 assert.match(ui.toast(),/后端暂不可用/);assert.match(ui.html(),/归档来源：导入的浏览器备份/);
 assert.equal(ui.requests.length,1);
 await ui.action('export-archive');assert.equal(ui.requests.length,1);
 assert.match(ui.run("$('#report').value"),/2460\.00 USD/);
});
test('a selected historical base estimate reattaches only to the matching live estimate',async()=>{
 const c=backendCase();
 c.baseSelectionVersion=c.serverDraft.version;
 for(const same of [true,false]){
  const live=structuredClone(c.serverDraft);
  live.input=Object.fromEntries(Object.entries(live.input).reverse());
  if(!same){
   live.rate_source='B';live.quote.source.price_cell='E8';live.quote.base_freight_usd='2210.00';
  }
  const ui=page({},()=>live);
  await ui.select(backup([c]));await ui.action('confirm-restore');
  assert.equal(ui.run('selectedBase(current())'),false);
  await ui.action('draft-read');
  assert.equal(ui.run('selectedBase(current())'),same);
 }
});

test('opening a restored report preserves unsaved inquiry edits and never labels them a backend outage',async()=>{
 const c=backendCase(),ui=page({},()=>emptyDraft);
 await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('detail');
 ui.run("$('#inquiry').value='客户刚刚改为空运'");
 for(const name of ['export','export-archive','draft-read']){
  await assert.rejects(ui.action(name),/未保存修改/);
  assert.equal(ui.run("$('#inquiry').value"),'客户刚刚改为空运');
  assert.deepEqual(ui.requests,[]);
 }
});
