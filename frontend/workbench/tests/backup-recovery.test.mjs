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
function page(store={},readDraft,locks,archiveRequest){
 let html='',fields={};
 const appNode={set innerHTML(value){html=value;fields={};}};
 const toast={style:{}};
 const requests=[];
 const document={
  querySelector(selector){
   if(selector==='#app')return appNode;
   if(selector==='#toast')return toast;
   if(selector==='meta[name="workbench-user"]')return archiveRequest?{}:null;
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
 const context=vm.createContext({...core,document,navigator:{locks},FormData:class {constructor(form){return Object.entries(form.values);}},window:{},clearTimeout(){},setTimeout(){},localStorage:{
  getItem:k=>k==='freightpilot-archive-version'?store.version??null:store.value??null,
  setItem(k,value){
   if(store.full)throw Error('QuotaExceededError');
   if(k==='freightpilot-archive-version')store.version=value;else store.value=value;
  },
 },confirm:()=>true,fetch:async(url,options)=>{
  if(url==='/case-archive')return archiveRequest(options.body?JSON.parse(options.body):null);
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

// Mirror the service's version check, while controlling when each tab receives its response.
function archiveService(text,version){
 const saved={text,version};
 const writes=[];
 function request(update){
  if(!update)return {ok:true,json:async()=>({...saved})};
  writes.push(update.base);
  if(update.base!==saved.version)return {ok:false,status:409,json:async()=>({version:saved.version})};
  saved.text=update.text;
  const result={version:++saved.version};
  return {ok:true,json:async()=>result};
 }
 return {saved,writes,request};
}

test('an old tab waiting for startup cannot borrow another tab’s version to overwrite its newer case',async()=>{
 const store={value:JSON.stringify(backup([])),version:'1'};
 const disk=archiveService(store.value,1);
 const startup=Promise.withResolvers();
 const old=page(store,null,null,update=>update?disk.request(update):startup.promise);
 await old.action('new');
 const fresh=page(store,null,null,disk.request);
 await fresh.run('restoring');
 await fresh.action('new');
 await fresh.run('archiveQueue');
 assert.equal(JSON.parse(disk.saved.text).cases.length,2);
 startup.resolve(disk.request(null));
 await old.run('archiveQueue');
 assert.deepEqual(disk.writes,[1]);
 assert.equal(disk.saved.text,store.value);
});

test('an overwrite only replaces the conflicting version the operator actually saw',async()=>{
 const store={value:JSON.stringify(backup([])),version:'1'};
 const disk=archiveService(JSON.stringify(backup([core.newCase('旧存档')])),2);
 const ui=page(store,null,null,disk.request);
 await ui.run('restoring');
 assert.match(ui.html(),/用本浏览器记录覆盖存档/);
 const newer=JSON.stringify(backup([core.newCase('新存档')]));
 disk.request({base:2,text:newer});
 await ui.action('overwrite-archive');
 await ui.run('archiveQueue');
 assert.equal(disk.saved.text,newer);
 assert.equal(store.version,'1');
 assert.match(ui.html(),/用本浏览器记录覆盖存档/);
 await ui.action('overwrite-archive');
 await ui.run('archiveQueue');
 assert.equal(disk.saved.text,store.value);
 assert.equal(store.version,'4');
 assert.doesNotMatch(ui.html(),/用本浏览器记录覆盖存档/);
});

test('a late archive conflict preserves the new inquiry being typed',async()=>{
 const store={value:JSON.stringify(backup([])),version:'1'};
 const disk=archiveService(store.value,1);
 const response=Promise.withResolvers();
 const ui=page(store,null,null,update=>update?response.promise:disk.request(null));
 await ui.run('restoring');
 await ui.action('new');
 ui.run("$('#inquiry').value='客户临时改空运，原文待保存'");
 response.resolve({ok:false,status:409,json:async()=>({version:2})});
 await ui.run('archiveQueue');
 assert.equal(ui.run("$('#inquiry').value"),'客户临时改空运，原文待保存');
 await ui.action('overview');
 assert.match(ui.html(),/用本浏览器记录覆盖存档/);
});

test('a late save receipt cannot promote a manually restored older snapshot',async()=>{
 const store={value:JSON.stringify(backup([])),version:'1'};
 const disk=archiveService(store.value,1);
 const response=Promise.withResolvers();
 let pending;
 const ui=page(store,null,null,update=>{
  if(!update)return disk.request(null);
  if(pending)return disk.request(update);
  pending=update;
  return response.promise;
 });
 await ui.run('restoring');
 await ui.action('new');
 await ui.action('load-archive');
 await ui.action('confirm-restore');
 assert.equal(ui.state().cases.length,0);
 response.resolve(disk.request(pending));
 await ui.run('archiveQueue');
 assert.equal(store.version,'1');
 await ui.action('new');
 await ui.run('archiveQueue');
 assert.equal(disk.saved.text,pending.text);
 assert.equal(disk.saved.version,2);
});

test('a clean tab restores once without writing and saves each subsequent revision in order',async()=>{
 const disk=archiveService(JSON.stringify(backup([core.newCase('原案例')])),4);
 const store={};
 const ui=page(store,null,null,disk.request);
 await ui.run('restoring');
 assert.deepEqual(disk.writes,[]);
 assert.equal(store.version,'4');
 assert.equal(ui.state().cases[0].name,'原案例');
 await Promise.all([ui.action('new'),ui.action('new')]);
 await ui.run('archiveQueue');
 assert.deepEqual(disk.writes,[4,5]);
 assert.equal(store.version,'6');
 assert.equal(disk.saved.text,store.value);
 assert.equal(JSON.parse(store.value).cases.length,3);
});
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

test('restoring v2 against v5 fills the editable form from v5 and copies exactly the selected report',async()=>{
 const c=backendCase();
 c.text='海运到巴西，3 方，400 公斤。';c.fields.boxes='20';c.baseSelectionVersion=2;
 c.evidence={country:'旧证据',boxes:'旧原文 20 箱'};c.classification='已确认';
 c.intake={inquiry_text:c.text,mode:'海运',status:'旧识别'};
 const historical={...c.serverDraft,version:2,approval:{...c.serverDraft.approval,case:{id:c.id,version:2}}};
 c.serverDraft=historical;
 const live={...historical,version:5,quote:null,approval:null,input:{...historical.input,
  volume_cbm:'5',weight_kg:'560',destination_country:'德国',transport_mode:'空运',inquiry_text:'改走德国空运，5 方、560 公斤。'}};
 const store={},ui=page(store,request=>{
  if(request.action==='save')assert.deepEqual(request.body.input,live.input);
  return live;
 });
 await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('detail');await ui.action('draft-read');
 const current=ui.state().cases[0];
 assert.deepEqual([current.text,current.fields.country,current.fields.volume,current.fields.weight,current.fields.boxes],
  [live.input.inquiry_text,'德国','5','560','20']);
 assert.deepEqual(current.evidence,{});assert.equal(current.intake,undefined);assert.equal(current.classification,'候选分类');
 assert.deepEqual(current.archivedDrafts[0].draft,historical);assert.equal(current.archivedDrafts[0].form.text,c.text);
 ui.run("$('#draft-source').value='A'");await ui.action('save-fields');
 await ui.action('export');ui.run("$('#report-type').value=liveReportType");await ui.action('clone');
 const latestCopy=ui.state().cases[0];
 assert.equal(latestCopy.text,live.input.inquiry_text);assert.equal(latestCopy.fields.country,'德国');
 assert.equal(latestCopy.copiedTransport.mode,'空运');assert.equal(latestCopy.serverDraft,undefined);
 assert.equal(latestCopy.archivedDrafts,undefined);assert.equal(latestCopy.approval,'未申请');
 assert.match(latestCopy.logs.at(-1).details,/当前后端 v5/);
 ui.run('active='+JSON.stringify(c.id));await ui.action('detail');await ui.action('export-archive');await ui.action('clone');
 const oldCopy=ui.state().cases[0];
 assert.deepEqual([oldCopy.text,oldCopy.fields.country,oldCopy.fields.volume],[c.text,'巴西','3']);
 assert.equal(oldCopy.approval,'未申请');assert.equal(oldCopy.serverDraft,undefined);
 assert.match(oldCopy.logs.at(-1).details,/导入的浏览器备份（只读归档） v2/);
});
test('a read completing after an operator edit preserves that edit on the current form',async()=>{
 const c=backendCase();let finish,started;
 const readStarted=new Promise(resolve=>{started=resolve;});
 const ui=page({},()=>{started();return new Promise(resolve=>{finish=resolve;});});
 await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('detail');
 const reading=ui.action('export');await readStarted;
 ui.run("$('#inquiry').value='录入中的新客户原文'");
 finish({...c.serverDraft,version:5,input:{...c.serverDraft.input,inquiry_text:'另一台已保存的原文'}});
 await assert.rejects(reading,/未保存修改/);
 assert.equal(ui.run('view'),'detail');assert.equal(ui.run("$('#inquiry').value"),'录入中的新客户原文');
 assert.equal(ui.state().cases[0].serverDraft,undefined);
});
test('multiple archives require an explicit copy source and older archives never borrow a newer raw inquiry',async()=>{
 const c=backendCase();c.text='另一个版本的客户原文';
 const first={...c.serverDraft,version:2,input:{...c.serverDraft.input,destination_country:'德国'}};
 const second={...c.serverDraft,version:3,input:{...c.serverDraft.input,destination_country:'墨西哥',inquiry_text:'发往墨西哥',transport_mode:'空运'}};
 c.archivedDrafts=[{source:'旧备份 A',draft:first},{source:'旧备份 B',draft:second}];delete c.serverDraft;
 const ui=page({});await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('export-archive');
 await assert.rejects(ui.action('clone'),/请选择要复制的归档版本/);
 ui.run("$('#archive-copy-version').value='0'");await ui.action('clone');
 assert.equal(ui.state().cases[0].text,'');assert.equal(ui.state().cases[0].fields.country,'德国');
 ui.run('active='+JSON.stringify(c.id));await ui.action('detail');await ui.action('export-archive');
 ui.run("$('#archive-copy-version').value='1'");await ui.action('clone');
 const copy=ui.state().cases[0];assert.equal(copy.text,'发往墨西哥');assert.equal(copy.fields.country,'墨西哥');assert.equal(copy.copiedTransport.mode,'空运');
});
test('a locked browser snapshot keeps its own fields when refreshing an archived backend case',async()=>{
 const c=backendCase(),old=c.serverDraft;
 c.text='旧合成海运原文';c.archivedDrafts=[{source:'早期归档',draft:old}];delete c.serverDraft;
 c.fields={...c.fields,category:'普货',country:'德国',delivery:'到门',customs:'代理清关',tax:'DAP',boxes:'20',days:'40'};
 c.selected='海运';core.confirmClassification(c,'合成操作员');core.requestApproval(c,rules,'合成操作员');core.decide(c,true,'合成操作员');
 const snapshot=structuredClone(c.snapshot);
 const live={...old,version:5,input:{...old.input,destination_country:'巴西',inquiry_text:'后端新原文',transport_mode:'海运'}};
 const ui=page({},()=>live);await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('export');
 const stored=ui.state().cases[0];assert.equal(stored.text,c.text);assert.equal(stored.fields.country,'德国');
 assert.deepEqual(stored.snapshot,snapshot);assert.equal(stored.locked,true);assert.equal(stored.serverDraft.version,5);
});
test('opening an earlier restored session repairs its stale cached form before a direct save',async()=>{
 const c=backendCase(),earlier=structuredClone(c.serverDraft);
 c.text='旧版浏览器原文';c.archivedDrafts=[{source:'早期归档',draft:earlier}];
 const live={...earlier,version:5,input:{...earlier.input,destination_country:'德国',weight_kg:'560',volume_cbm:'5',
  inquiry_text:'已改为德国空运',transport_mode:'空运'},quote:null,approval:null};
 c.serverDraft=live;const store={value:JSON.stringify(backup([c]))};
 const ui=page(store,request=>{
  assert.equal(request.action,'save');assert.deepEqual(request.body.input,live.input);
  assert.equal(request.body.expected_version,5);return live;
 });
 assert.equal(ui.state().cases[0].archivedDrafts[0].form.text,c.text);
 await ui.action('detail');ui.run("$('#draft-source').value='A'");await ui.action('save-fields');
 const persisted=page(store).state().cases[0];
 assert.equal(persisted.text,live.input.inquiry_text);assert.equal(persisted.serverDraft.version,5);
 assert.equal(persisted.archivedDrafts[0].form.text,c.text);
});

test('an old tab cannot undo a confirmed restore by opening the case list',async()=>{
 const before=core.newCase('替换前案例'), restored=core.newCase('恢复后的唯一案例');
 const store={value:JSON.stringify(backup([before]))};
 const oldTab=page(store), importTab=page(store);
 await importTab.select(backup([restored]));await importTab.action('confirm-restore');
 assert.equal(page(store).state().cases[0].id,restored.id);
 await assert.rejects(oldTab.action('cases'),/刷新读取最新记录/);
 assert.equal(page(store).state().cases[0].id,restored.id);
});

test('confirming a staged backup never overwrites another tab’s new case without a new preview',async()=>{
 const before=core.newCase('当前案例'), incoming=core.newCase('早先备份');
 const store={value:JSON.stringify(backup([before]))};
 const importTab=page(store), editTab=page(store);
 await importTab.select(backup([incoming]));await editTab.action('new');
 const fresh=JSON.parse(store.value);
 await importTab.action('confirm-restore');
 assert.deepEqual(JSON.parse(store.value),fresh);
 assert.doesNotMatch(importTab.html(),/确认替换并导入/);
});

test('overlapping local writes use the latest same-tab revision and reject a competing tab',async()=>{
 let previous=Promise.resolve();
 const locks={request(key,write){
  assert.equal(key,'freightpilot-workbench-v1');
  const pending=previous.then(write);
  previous=pending.catch(()=>{});
  return pending;
 }};
 const store={},first=page(store,undefined,locks),second=page(store,undefined,locks);
 const attempts=await Promise.allSettled([first.action('new'),first.action('new'),second.action('new')]);
 assert.deepEqual(attempts.map(result=>result.status),['fulfilled','fulfilled','rejected']);
 assert.match(attempts[2].reason.message,/刷新读取最新记录/);
 const saved=JSON.parse(store.value);
 assert.equal(saved.cases.length,2);assert.deepEqual(saved,first.state());
 const refreshed=page(store,undefined,locks);await refreshed.action('new');
 assert.equal(JSON.parse(store.value).cases.length,3);
});

test('a stale case form retains typed edits and sends no backend save',async()=>{
 const c=backendCase();
 const store={value:JSON.stringify(backup([c]))};
 const edit=page(store,()=>emptyDraft),restore=page(store);
 await edit.action('detail');
 edit.run("$('#inquiry').value='客户的新原文，应保留在输入框'");
 await restore.select(backup([core.newCase('另一票合成案例')]));await restore.action('confirm-restore');
 await assert.rejects(edit.action('save-fields'),/刷新读取最新记录/);
 assert.equal(edit.run("$('#inquiry').value"),'客户的新原文，应保留在输入框');
 assert.deepEqual(edit.requests,[]);
 assert.equal(JSON.parse(store.value).cases[0].name,'另一票合成案例');
});

test('restoring a confirmed browser order keeps its locked currency, address and approvals distinct from the live draft',async()=>{
 const local=backendCase(),live=structuredClone(local.serverDraft);
 local.text='目的国：德国，货名：塑料收纳盒，货物类别：普货，3CBM，400kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP';
 local.fields=core.extract(local.text).fields;local.selected='海运';
 core.confirmClassification(local,'合成操作员');core.requestApproval(local,rules,'合成操作员');core.decide(local,true,'合成操作员');
 core.placeOrder(local,'合成操作员',true);
 live.version=5;live.approval.case.version=5;live.input.inquiry_text='例行复测，改走巴西海运';live.input.transport_mode='海运';
 const ui=page({},()=>live);
 await ui.select(backup([local]));await ui.action('confirm-restore');await ui.action('export');
 const types=ui.run('Array.from(reportTypes(current()))');
 assert.ok(types.includes('正式报价说明'));assert.ok(types.includes('内部试算记录（合成）'));
 const summary=ui.run('draftSummary(current())');
 assert.equal(summary.country,'德国');assert.equal(summary.version,local.snapshot.version);
 assert.equal(summary.review,'客户已确认');assert.equal(summary.trial,'已生成');
 const localReport=ui.run("report(current(),'流程复盘')");
 assert.match(localReport,/德国/);assert.match(localReport,/1,260\.00/);assert.match(localReport,/登记客户确认与订单/);
 assert.doesNotMatch(localReport,/2460\.00 USD|巴西/);
 const liveReport=ui.run('report(current(),liveReportType)');
 assert.match(liveReport,/2460\.00 USD/);assert.match(liveReport,/巴西/);assert.doesNotMatch(liveReport,/1,260\.00|德国/);
});

test('offline export keeps a pending local snapshot private and archives the last backend read for later lookup',async()=>{
 const c=backendCase();
 c.text='目的国：德国，货名：塑料收纳盒，货物类别：普货，3CBM，400kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP';
 c.fields=core.extract(c.text).fields;c.selected='海运';
 core.confirmClassification(c,'合成操作员');core.requestApproval(c,rules,'合成操作员');
 const store={value:JSON.stringify(backup([c]))};
 let online=false;
 const ui=page(store,()=>{if(!online)throw Error('offline');return c.serverDraft;});
 await ui.action('export');
 assert.match(ui.toast(),/显示浏览器锁定记录/);assert.equal(ui.requests.length,1);
 assert.deepEqual([...ui.run('reportTypes(current())')],['正式报价说明','流程复盘','后端草稿归档（只读）']);
 assert.equal(ui.run('draftSummary(current()).pending'),true);
 ui.run("$('#report-type').value='正式报价说明';navigator.clipboard={writeText:text=>globalThis.copied=text}");
 await ui.action('copy-report');assert.equal(ui.requests.length,1);
 assert.match(ui.run('copied'),/报价尚未生成/);assert.doesNotMatch(ui.run('copied'),/1,260|2460|巴西/);
 const restored=page(store,()=>c.serverDraft);
 await restored.action('export-archive');
 assert.match(restored.run("$('#report').value"),/2460\.00 USD/);
 online=true;await ui.action('export');
 assert.ok(ui.run('reportTypes(current()).includes(liveReportType)'));
});

test('a revised inquiry restores the latest explicit carton count and service terms without changing the archive',async()=>{
 const c=backendCase();
 c.text='20箱，时效40天，派送需求：到门，税费需求：DAP';
 Object.assign(c.fields,{boxes:'20',days:'40',delivery:'到门',tax:'DAP',customs:'代理清关'});
 c.evidence={boxes:'20箱',tax:'税费需求：DAP'};
 const oldRaw=c.text,old=structuredClone(c.serverDraft);
 c.serverDraft.input.inquiry_text=oldRaw;
 const raw='德国空运，4箱，时效7天，派送需求：自提，税费需求：DDP。总重560公斤，总体积5方。';
 const live={...old,version:5,quote:null,approval:null,input:{...old.input,inquiry_text:raw,transport_mode:'空运',destination_country:'德国',volume_cbm:'5',weight_kg:'560'}};
 const ui=page({},()=>live);
 await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('export');
 const synced=ui.state().cases[0];
 assert.deepEqual([synced.fields.boxes,synced.fields.days,synced.fields.delivery,synced.fields.tax],['4','7','自提','DDP']);
 assert.equal(synced.fields.customs,'代理清关');assert.equal(synced.evidence.boxes,'4箱');
 ui.run("$('#report-type').value=liveReportType");await ui.action('clone');
 const copy=ui.state().cases[0];assert.equal(copy.text,raw);assert.equal(copy.fields.boxes,'4');assert.equal(copy.fields.tax,'DDP');
 ui.run('active='+JSON.stringify(c.id));await ui.action('detail');await ui.action('export-archive');await ui.action('clone');
 const archiveCopy=ui.state().cases[0];assert.equal(archiveCopy.text,oldRaw);assert.equal(archiveCopy.fields.boxes,'20');assert.equal(archiveCopy.fields.tax,'DAP');
});

test('newly uncertain or conflicting terms clear the old answer and keep evidence for the operator',async()=>{
 const c=backendCase();
 c.text='20箱，时效40天，派送需求：到门，税费需求：DAP';
 Object.assign(c.fields,{boxes:'20',days:'40',delivery:'到门',tax:'DAP',customs:'代理清关'});
 c.serverDraft.input.inquiry_text=c.text;
 const cases=[
  ['原来20箱，新箱数还没核实，时效待定，派送需求：到门还是自提，税费需求：DAP 或 DDP。', ['boxes','days','delivery','tax']],
  ['本次4箱，也有资料写8箱，时效7天；另一个资料是12天。清关方式已改为自行清关。', ['boxes','days']],
  ['原报价的税费需求：DAP，新的税费条款尚未确定；总体积还在核实。', ['tax']],
  ['箱数暂无、税费待定、清关待定、派送待定。', ['boxes','tax','customs','delivery']],
 ];
 for(const [text,unknown] of cases){
  const live={...c.serverDraft,version:5,input:{...c.serverDraft.input,inquiry_text:text}};
  const ui=page({},()=>live);
  await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('export');
  const restored=ui.state().cases[0];
  for(const field of unknown){assert.equal(restored.fields[field],'',field);assert.ok(restored.evidence[field],field);}
  if(text.startsWith('原报价'))assert.equal(restored.fields.boxes,'20');
 }
});

test('upgrade repairs a previous automatic restore but keeps later manual edits and unrelated deadlines',async()=>{
 const c=backendCase();
 const old=structuredClone(c.serverDraft),raw='改为4箱。2天后再确认报价，派送方式沿用原安排，税费条款不要用DDP。';
 c.text=raw;Object.assign(c.fields,{boxes:'20',days:'40',delivery:'到门',tax:'DAP'});
 c.serverDraft.input.inquiry_text=raw;
 c.archivedDrafts=[{source:'旧版测试归档',draft:old,form:{text:'原先20箱',fields:{...c.fields}}}];
 core.log(c,'同步服务端草稿','工作台','采用后端原文');
 const before=c.version;
 const auto=page({value:JSON.stringify(backup([c]))}).state().cases[0];
 assert.equal(auto.version,before+1);assert.equal(auto.fields.boxes,'4');assert.equal(auto.fields.days,'40');
 assert.equal(auto.fields.delivery,'到门');assert.equal(auto.fields.tax,'');
 c.fields.boxes='6';core.log(c,'人工修改','合成操作员','电话核实修正');
 const manual=page({value:JSON.stringify(backup([c]))}).state().cases[0];
 assert.equal(manual.fields.boxes,'6');assert.equal(manual.version,before);
});

test('a report opened during a manual refresh accepts the same read and rejects an outdated response',async()=>{
 const c=backendCase(),current={...c.serverDraft,approval:{...c.serverDraft.approval,state:'REJECTED'}};
 for(const stale of [false,true]){
  const finish=[];
  const ui=page({value:JSON.stringify(backup([c]))},()=>new Promise(resolve=>finish.push(resolve)));
  await ui.action('detail');
  const manual=ui.action('draft-read');
  const opening=ui.action('export');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(finish.length,2);
  finish[0](structuredClone(current));
  await manual;
  finish[1](structuredClone(stale?c.serverDraft:current));
  if(stale){
   await assert.rejects(opening,/案例已切换或更新/);
   assert.equal(ui.run('view'),'detail');
  }else{
   await opening;
   assert.equal(ui.run('view'),'export');
   assert.match(ui.html(),/内部草稿审核：已拒绝/);
  }
  assert.equal(ui.state().cases[0].serverDraft.approval.state,'REJECTED');
 }
});

test('an order exception survives ordinary checkpoints, legacy restore and reload until explicitly resolved',async()=>{
 const c=core.newCase('合成订单延误');
 c.fields=core.extract('目的国：德国，货名：收纳盒，货物类别：普货，2方，320kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP').fields;
 c.selected='海运';
 core.confirmClassification(c,'测试');core.requestApproval(c,rules,'测试');
 core.decide(c,true,'测试');core.placeOrder(c,'测试',true);
 const checkpoint=(node,exception)=>({node,exception,location:'合成港',note:'合成节点'});
 core.addEvent(c,checkpoint('已订舱',true),'测试');
 core.addEvent(c,checkpoint('运输中',false),'测试');
 assert.equal(c.exception,'异常待处理');

 // Older writers stored the last checkpoint flag while preserving every action in order.
 c.exception='无异常';
 const legacy=backup([c]),store={value:JSON.stringify(legacy)};
 assert.equal(page(store).state().cases[0].exception,'异常待处理');
 const ui=page({});
 await ui.select(legacy);await ui.action('confirm-restore');await ui.action('orders');
 assert.equal(ui.state().cases[0].exception,'异常待处理');
 assert.match(ui.html(),/节点曾报异常/);
 await ui.action('resolve-exception');
 await assert.rejects(ui.action('resolve-exception'),/没有待处理异常/);
 const resolved=ui.state().cases[0];
 assert.equal(resolved.exception,'无异常');
 assert.equal(resolved.logs.filter(log=>log.action==='人工确认异常已解决').length,1);
 core.addEvent(resolved,checkpoint('目的港到达',false),'测试');
 assert.equal(page({value:JSON.stringify(backup([resolved]))}).state().cases[0].exception,'无异常');

 core.addEvent(resolved,checkpoint('清关中',true),'测试');
 core.addEvent(resolved,checkpoint('派送中',false),'测试');
 resolved.exception='无异常';
 assert.equal(page({value:JSON.stringify(backup([resolved]))}).state().cases[0].exception,'异常待处理');
});

test('order registration shows the last read internal review and keeps confirmation unavailable across revisions and restore',async()=>{
 const c=backendCase(),store={};let live=structuredClone(c.serverDraft);
 const ui=page(store,()=>live);
 await ui.select(backup([c]));await ui.action('confirm-restore');await ui.action('orders');
 const blocked=()=>{
  assert.match(ui.html(),/id="customer-confirmed" disabled/);
  assert.match(ui.html(),/data-action="place-order"[^>]* disabled/);
 };
 blocked();assert.match(ui.html(),/后端记录已归档/);
 assert.doesNotMatch(ui.html(),/2460\.00/);
 for(const [state,label] of [['PENDING','内部草稿待审核'],['APPROVED','内部草稿已批准'],['REJECTED','内部草稿已拒绝']]){
  live.approval.state=state;
  await ui.action('draft-read');blocked();
  assert.match(ui.html(),new RegExp(label));
  assert.match(ui.html(),/内部草稿 v3 · 运价表 A/);assert.match(ui.html(),/2460\.00 USD/);
  assert.match(ui.html(),/最终应付待核定/);
  assert.throws(()=>core.placeOrder(ui.state().cases[0],'测试',true));
 }
 live={...live,rate_source:'B',version:4,quote:null,approval:null};
 await ui.action('draft-read');blocked();assert.match(ui.html(),/内部草稿 v4 · 运价表 B/);
 assert.match(ui.html(),/本版尚未生成基础运费/);assert.doesNotMatch(ui.html(),/2460\.00|内部草稿已批准/);
 const reload=page(store,()=>live);await reload.action('orders');
 assert.match(reload.html(),/id="customer-confirmed" disabled/);
 assert.match(reload.html(),/内部草稿 v4 · 运价表 B/);assert.equal(reload.state().cases[0].events.length,0);
});

test('only a generated browser quote can register a customer order when the same case has another internal review',async()=>{
 const c=backendCase();
 c.text='目的国：德国，货名：收纳盒，货物类别：普货，3CBM，400kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP';
 c.fields=core.extract(c.text).fields;c.selected='海运';
 core.confirmClassification(c,'测试');core.requestApproval(c,rules,'测试');
 const pending=page({value:JSON.stringify(backup([c]))});await pending.action('orders');
 assert.match(pending.html(),/id="customer-confirmed" disabled/);
 assert.doesNotMatch(pending.html(),/1,260\.00|2460\.00|内部草稿已批准/);
 core.decide(c,true,'测试');
 const store={value:JSON.stringify(backup([c]))},ui=page(store);await ui.action('orders');
 assert.match(ui.html(),/浏览器锁定试算 v1 · 德国 · 海运/);assert.match(ui.html(),/1,260\.00/);
 assert.doesNotMatch(ui.html(),/id="customer-confirmed" disabled|2460\.00|内部草稿已批准/);
 await assert.rejects(ui.action('place-order'),/记录客户确认/);
 ui.run("$('#customer-confirmed').checked=true");await ui.action('place-order');
 assert.match(ui.html(),/id="customer-confirmed" disabled/);assert.match(ui.html(),/客户已确认/);
 const reload=page(store);await reload.action('orders');
 assert.equal(reload.state().cases[0].events.length,1);assert.equal(reload.state().cases[0].order,'待订舱');
 assert.match(reload.html(),/1,260\.00/);assert.doesNotMatch(reload.html(),/2460\.00/);
});

