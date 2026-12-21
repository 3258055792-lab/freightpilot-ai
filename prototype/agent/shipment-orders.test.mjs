import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {addOperator,createInvite,register,setPerms} from './operators.mjs';
import {storePython} from './rate-store-client.mjs';
import {shipmentDemoSource} from './shipment-demo-source.mjs';
import {checkWatch,newWatch,readWatchStore,reportsForView,writeWatchStore} from './shipment-watch.mjs';
import {currentAlert} from './shipment-orders.mjs';
import {startWorkbench} from './workbench.mjs';

const day=()=>new Date().toLocaleDateString('sv-SE');
const nativeFetch=globalThis.fetch;
const prompt='合成私密原文不应进入同票台账。宁波到巴西桑托斯，海运普货塑料收纳盒，30箱，整票400kg，3立方米。';
const args={book:4,card:'L3-SEA-LCL-BR',destination_country:'巴西',category:'普货',weight_kg:'400',volume_m3:'3',pieces:30};
const sheet={customer:'南星（合成）',markup_percent:'10',valid_until:day()};

async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'fp-ship-'));
  const rateDb=join(dir,'demo','rates.db'),watchFile=join(dir,'watch.json'),operatorsFile=join(dir,'accounts.json');
  const env={FREIGHT_MODEL_LOCAL_ONLY:'1',FREIGHT_MODEL_FILE:join(dir,'model.json')};
  const before={};
  for(const [key,value] of Object.entries(env)){before[key]=process.env[key];process.env[key]=value;}
  const stepSeconds=20;
  let server,origin,clock;
  async function stop(){
    if(server?.listening)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  }
  t.after(async()=>{
    await stop();
    for(const [key,value] of Object.entries(before)){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    rmSync(dir,{recursive:true,force:true});
  });
  writeFileSync(env.FREIGHT_MODEL_FILE,JSON.stringify({mode:'local',baseUrl:'http://127.0.0.1:9/v1',model:'synthetic'}));
  execFileSync(storePython,[fileURLToPath(new URL('../demo_rates.py',import.meta.url)),'--db',rateDb],
    {env:{...process.env,PYTHONUTF8:'1'},stdio:'pipe'});
  const key='synthetic-shipment-key';
  addOperator(operatorsFile,'合成主管',key);
  for(const name of ['合成甲','合成乙']){
    const {code}=createInvite(operatorsFile,'合成主管');
    register(operatorsFile,{role:'operator',name,key,code});
    setPerms(operatorsFile,'合成主管',name,['quotes','watch']);
  }
  // Only the workbench uses nativeFetch. No local model or provider is needed in CI.
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(String(url),'http://127.0.0.1:9/v1/chat/completions');
    const find=JSON.parse(options.body).messages.at(-1).role!=='tool';
    const name=find?'rate_cards_find':'rate_quote';
    const input=find?{destination_country:'巴西',mode:'sea',category:'普货'}:args;
    const message={role:'assistant',tool_calls:[{type:'function',id:name,function:{name,arguments:JSON.stringify(input)}}]};
    return Response.json({choices:[{message,finish_reason:'stop'}]});
  });
  async function boot(override){
    await stop();
    const startTimes=Object.fromEntries(readWatchStore(watchFile).watches.map(w=>[w.bill,Date.parse(w.createdAt)]));
    const trackingSource=override??shipmentDemoSource({stepSeconds,startTimes,clock:()=>clock??Date.now()});
    server=startWorkbench({operatorsFile,rateDb,watchFile,trackingSource,port:0,watchSeconds:3600});
    await once(server,'listening');
    origin='http://127.0.0.1:'+server.address().port;
  }
  await boot();
  async function request(path,cookie,body,expected=200){
    const response=await nativeFetch(origin+path,{method:body?'POST':'GET',redirect:'manual',
      headers:{origin,cookie,'content-type':'application/json'},body:body&&JSON.stringify(body)});
    const text=await response.text();
    assert.equal(response.status,expected,path+' '+text.slice(0,180));
    if(path==='/login')return response.headers.get('set-cookie').split(';')[0];
    return JSON.parse(text);
  }
  const login=(user='合成甲')=>request('/login','',{user,key});
  async function run(cookie,flow={},decision='approve'){
    const job=await request('/inquiries',cookie,{prompt,flow},202);
    async function wait(){
      const end=Date.now()+30000;
      while(Date.now()<end){
        const value=await request('/inquiries/'+job.id,cookie);
        if(value.status!=='running')return value;
        await delay(35);
      }
      assert.fail('inquiry timed out');
    }
    const review=await wait();
    assert.equal(review.status,'review',review.detail);
    assert.equal(review.trial,undefined);
    await request('/inquiries/'+job.id,cookie,{decision});
    return wait();
  }
  // The replay starts at dispatch, not when the fixture starts building the rate library.
  // Set exact boundaries relative to the persisted watch, independent of runner speed.
  function atStep(watch,step){
    clock=Date.parse(watch.createdAt)+step*stepSeconds*1000;
  }
  return {boot,request,run,login,operatorsFile,rateDb,watchFile,atStep};
}

test('one shipment through model tools, approval, customer, order, watch and restart',async t=>{
  const h=await fixture(t);
  const {request,login,run}=h;
  const a=await login(),b=await login('合成乙');
  const path='/rate-books/4/quote-sheet';
  const denied=await run(a,{},'reject');
  assert.equal(denied.trial,undefined);
  assert.equal((await request('/shipments/'+denied.flow.id,a)).quotes.length,0);
  const priced=await run(a,denied.flow);
  assert.equal(priced.status,'done',priced.detail);
  assert.equal(priced.flow.id,denied.flow.id);
  assert.equal(priced.flow.revision,2);
  const target='/shipments/'+priced.flow.id;
  const trialId=priced.trial.id;
  await request('/shipments','',undefined,401);
  await request(target,b,undefined,404);
  await request(path,b,{trialId,sheet},409);
  await request(path,a,{trialId,sheet,flow:{}},400);
  const firstPreview=await request(path,a,{trialId,sheet});
  await request(path,a,{trialId,sheet,previousNumber:null},409);
  const preview=await request(path,a,{trialId,sheet,previousNumber:firstPreview.sheet.number});
  await request(path,a,{trialId,export:firstPreview.sheet.number,decision:'approve'},409);
  assert.deepEqual(preview.sheet.totals,{CNY:'38.50',USD:'396.00'});
  const number=preview.sheet.number;
  const order={number,confirmed:true,confirmation:'SIM-ABC'};
  const buy=(body,code)=>request(target+'/order',a,body,code);
  const review={trialId,export:number,decision:'approve'};
  await request(path,a,{trialId,export:number},409);
  await buy(order,409);
  await request(target+'/watch',a,{number,shipped:true,bill:'TEST-1'},409);
  await request(path,a,review);
  await buy({...order,confirmed:false},400);
  await buy({...order,confirmation:'   '},400);
  await buy({...order,amount:1,by:'合成主管'},400);
  await request(target+'/order',b,order,404);
  const [first,again]=await Promise.all([buy(order),buy(order)]);
  assert.deepEqual(first.order,again.order);
  assert.equal(first.order.by,'合成甲');
  assert.equal(first.number,number);
  assert.equal(first.inquiries[0].activity.decision,'approved');
  assert.equal(first.inquiries[1].activity.decision,'rejected');
  assert.equal(first.inquiries[0].facts.pieces,30);
  assert.ok(!JSON.stringify(first).includes('合成私密原文'));
  assert.ok(!readFileSync(h.rateDb).includes(Buffer.from('合成私密原文')));
  await request('/inquiries',a,{prompt,flow:preview.flow},409);
  await request(path,a,{trialId,sheet,previousNumber:number},409);
  const watch={shipped:true,number,bill:first.demoBill};
  const bind=(body,code)=>request(target+'/watch',a,body,code);
  await bind({...watch,shipped:false},409);
  await bind({...watch,bill:'DEMO-WATCH-001'},409);
  await bind({...watch,number:'wrong'},409);
  setPerms(h.operatorsFile,'合成主管','合成甲',['quotes']);
  await bind(watch,403);
  setPerms(h.operatorsFile,'合成主管','合成甲',['quotes','watch']);
  const [w1,w2]=await Promise.all([bind(watch),bind(watch)]);
  assert.equal(w1.watch.id,w2.watch.id);
  assert.equal(w1.watch.shipmentId,priced.flow.id);
  assert.equal((await request('/watches',a)).watches[0].shipmentId,priced.flow.id);
  assert.equal((await request('/watches',b)).watches[0].shipmentId,undefined);
  await request(target,b,undefined,404);
  assert.equal(readWatchStore(h.watchFile).watches.length,1);
  assert.equal(w1.watch.dischargePort,'桑托斯（演示）');
  setPerms(h.operatorsFile,'合成主管','合成甲',['watch']);
  await request(target,a,undefined,403);
  assert.equal((await request('/watches',a)).watches[0].shipmentId,undefined);
  setPerms(h.operatorsFile,'合成主管','合成甲',['quotes','watch']);
  await h.boot();
  await request(target,a,undefined,401);
  const resumed=await login();
  h.atStep(w1.watch,5);
  await request('/watches/check',resumed,{});
  const prior=await request(target,resumed);
  assert.equal(prior.reports.some(r=>r.key.startsWith('eta:')),false);
  h.atStep(w1.watch,6);
  await request('/watches/check',resumed,{});
  const read=await request(target,resumed);
  assert.deepEqual(read.order,first.order);
  assert.equal(read.watch.id,w1.watch.id);
  assert.equal(read.quotes[0].source.reviewId,first.quotes[0].source.reviewId);
  assert.ok(read.reports.some(r=>r.current&&r.title.includes('推迟 2 天')&&r.customerDraft));
  assert.equal((await request('/shipments',resumed)).items[0].tracking.bill,watch.bill);
  assert.equal((await request('/shipments',await login('合成乙'))).items.length,0);
});

test('arrival keeps free-time alerts current until pickup without reviving the delay',async()=>{
  let clock=Date.UTC(2026,11,14);
  const start=clock;
  const w=newWatch({bill:'DEMO-BR-012345ABCD',by:'合成甲'},clock);
  const source=shipmentDemoSource({stepSeconds:20,clock:()=>clock});
  const store={watches:[w],reports:[]};
  const current=()=>store.reports.filter(r=>currentAlert(w,r));
  for(let i=0;i<=11;i++){
    await checkWatch(store,w,source,clock);
    assert.equal(Date.parse(w.snapshot.containers[0].events[0].at),start);
    if(i===7)assert.equal(Date.parse(w.snapshot.ata)-start,50*86400000);
    if(i===6)assert.ok(current().some(r=>r.key.startsWith('eta:')));
    if(i>=7&&i<10){
      assert.ok(current().some(r=>r.key.startsWith('lfd:')));
      assert.ok(!current().some(r=>r.key.startsWith('eta:')));
    }
    if(i>=10)assert.ok(!current().some(r=>r.key.startsWith('lfd:')));
    clock+=20000;
  }
  assert.equal(w.status,'done');
  assert.equal(current().length,0);
  assert.equal(store.reports.filter(r=>r.key.startsWith('eta:')).length,1);
});

test('ordinary binding uses an existing successful own watch and never calls a provider',async t=>{
  const h=await fixture(t);
  const {request,login,run}=h;
  // A provider-shaped fixture without the shipment replay flag. There is no network access.
  const synthetic=shipmentDemoSource();
  let lookups=0;
  await h.boot({async searchByBill(bill,options){
    lookups++;
    return synthetic.searchByBill(bill,options);
  }});
  const a=await login(),b=await login('合成乙');
  const priced=await run(a);
  const target='/shipments/'+priced.flow.id;
  const path='/rate-books/4/quote-sheet';
  const trialId=priced.trial.id;
  const {number}=(await request(path,a,{trialId,sheet})).sheet;
  await request(path,a,{trialId,export:number,decision:'approve'});
  const order=await request(target+'/order',a,{number,confirmed:true,confirmation:'TEST-02'});
  assert.equal(order.demoBill,null);
  const bind=(bill,code)=>request(target+'/watch',a,{number,shipped:true,bill},code);
  await bind('DEMO-WATCH-004',409);
  assert.equal(lookups,0);
  await request('/watches',b,{customer:sheet.customer,bill:'DEMO-WATCH-001'},201);
  await request('/watches',a,{customer:'另一合成客户',bill:'DEMO-WATCH-002'},201);
  const created=await request('/watches',a,{customer:sheet.customer,bill:'DEMO-WATCH-004'},201);
  assert.equal(lookups,3);
  await bind('DEMO-WATCH-001',409);
  await bind('DEMO-WATCH-002',409);
  const linked=await bind('demo-watch-004');
  assert.equal(linked.watch.id,created.watches[0].id);
  assert.equal(linked.watch.shipmentId,priced.flow.id);
  assert.equal(linked.synthetic,false);
  assert.equal((await bind('DEMO-WATCH-004')).watch.id,linked.watch.id);
  assert.equal(lookups,3);
  assert.equal(readWatchStore(h.watchFile).watches.length,3);
});

test('order alerts and the watch report page agree as one synthetic box arrives, is picked up and returned', async () => {
  const {reportForDisplay,visibleReports}=await import('../../frontend/workbench/dist/tracking-watch.js');
  let clock=Date.UTC(2026,11,21,5,57,15);
  const demo=shipmentDemoSource({stepSeconds:20,clock:()=>clock});
  const watch=Object.assign(newWatch({bill:'DEMO-BR-5A1E000001',by:'合成甲'},clock),{synthetic:true});
  demo.startShipment(watch.bill,watch.createdAt);
  const store={watches:[watch],reports:[]};
  const dir=mkdtempSync(join(tmpdir(),'fp-stale-'));
  const watchFile=join(dir,'watch.json');
  const server=startWorkbench({port:0,watchFile,watchSeconds:0,trackingSource:demo});
  try{
    await once(server,'listening');
    const url='http://127.0.0.1:'+server.address().port+'/watches';
    const served=async input=>{
      writeWatchStore(watchFile,input);
      const page=await (await nativeFetch(url)).json();
      return visibleReports(page.reports,true);
    };
    const shown=(list,r)=>reportForDisplay(list.find(x=>x.id===r.id),new Set([r.id]));
    const seen={};
    for(let step=0;step<=11;step++){
      await checkWatch(store,watch,demo,clock);
      const list=await served(store);
      for(const r of store.reports.filter(r=>/^(eta|lfd):/.test(r.key))){
        const current=currentAlert(watch,r),ui=shown(list,r);
        assert.ok(ui,'history stays listed');
        assert.equal(Boolean(ui.actions.length||ui.customerDraft||ui.open),current,step+' '+r.key);
        (seen[r.key.slice(0,3)]||=[]).push(step+':'+current);
      }
      clock+=20000;
    }
    assert.equal(watch.status,'done');
    // In transit the delay draft stays; arrival retires it; free time holds until pickup.
    assert.deepEqual(seen.eta,['6:true','7:false','8:false','9:false','10:false','11:false']);
    assert.deepEqual(seen.lfd,['7:true','8:true','9:true','10:false','11:false']);
    // A finished record written before this fix, already read, still hides the draft and keeps its text.
    const old=structuredClone(store);
    const eta=old.reports.find(r=>r.key.startsWith('eta:'));
    delete eta.superseded;
    eta.read=true;
    const ui=shown(await served(old),eta);
    assert.equal(ui.customerDraft,'');
    assert.deepEqual(ui.actions,[]);
    assert.equal(ui.read,true);
    assert.ok(ui.superseded);
    const kept=readWatchStore(watchFile).reports.find(r=>r.id===eta.id);
    assert.ok(kept.customerDraft&&!kept.superseded,'stored original is untouched');
    assert.equal(reportsForView([watch],old.reports).length,old.reports.length);
  }finally{
    await new Promise(r=>{server.close(r);server.closeAllConnections();});
    rmSync(dir,{recursive:true,force:true});
  }
});

test('a stopped, missing or failing watch hides the in-transit delay draft until tracking resumes', async () => {
  const {reportForDisplay}=await import('../../frontend/workbench/dist/tracking-watch.js');
  let clock=Date.UTC(2026,11,21,5,57,15);
  const demo=shipmentDemoSource({stepSeconds:20,clock:()=>clock});
  const watch=Object.assign(newWatch({bill:'DEMO-BR-5A1E000002',by:'合成甲'},clock),{synthetic:true});
  demo.startShipment(watch.bill,watch.createdAt);
  const store={watches:[watch],reports:[]};
  for(let step=0;step<=6;step++){await checkWatch(store,watch,demo,clock);clock+=20000;}
  const eta=store.reports.find(r=>r.key.startsWith('eta:'));
  assert.ok(eta?.customerDraft,'delay draft exists after the transshipment departure');
  const shown=()=>reportForDisplay(reportsForView([watch],store.reports).find(r=>r.id===eta.id),new Set([eta.id]));
  assert.equal(currentAlert(watch,eta),true);
  assert.ok(shown().customerDraft);
  for(const [field,value] of [['status','stopped'],['missingSince','2026-12-21T06:00:00Z'],['failures',1]]){
    const before=watch[field];
    watch[field]=value;
    const ui=shown();
    assert.equal(currentAlert(watch,eta),false,field);
    assert.equal(ui.customerDraft,'',field);
    assert.deepEqual(ui.actions,[],field);
    assert.equal(ui.open,false,field);
    assert.ok(ui.superseded,field);
    watch[field]=before;
    assert.ok(shown().customerDraft,field+' restored');
    assert.equal(currentAlert(watch,eta),true,field+' restored');
  }
  assert.ok(eta.customerDraft&&!eta.superseded,'stored original is untouched');
});
