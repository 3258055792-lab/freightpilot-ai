import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source=readFileSync(new URL('../dist/inquiry-panel.js',import.meta.url),'utf8');
const pending={id:'first',status:'review',detail:'等待本次批准'};
const done={...pending,status:'done',detail:'本次试算已完成'};

function response(status,body){
  return {ok:status>=200 && status<300,status,json:async()=>body};
}

function node(){
  const children=new Map();
  return {style:{},dataset:{},children:[],replaceChildren(...nodes){this.children=nodes;this.value=nodes[0]?.value;},showModal(){this.open=true;},remove(){},querySelector(selector){
    if(!children.has(selector))children.set(selector,node());
    return children.get(selector);
  }};
}

function workbench(saved=new Map(),signedIn=false,extra={}){
  const dialogs=[],requests=[],responses=[],timers=new Map(),events={};
  let nextTimer=0;
  const listeners=[];
  const document={
    createElement:node,
    querySelector(q){return signedIn&&q.startsWith('meta')?{content:'demo'}:null;},
    addEventListener(type,callback){if(type==='click')listeners.push(callback);},
    body:{append(element){dialogs.push(element);}},
  };
  const location=signedIn?{href:'http://127.0.0.1/'}:{};
  vm.runInNewContext(source,{
    ...extra,document,location,URL,
    addEventListener(type,callback){events[type]=callback;},
    sessionStorage:{getItem:key=>saved.get(key)??null,setItem:(key,value)=>saved.set(key,value),removeItem:key=>saved.delete(key)},
    async fetch(path,options){
      requests.push({path,method:options?.method??'GET',body:options?.body?JSON.parse(options.body):undefined});
      assert.ok(responses.length,'unexpected request '+path);
      return responses.shift()();
    },
    setTimeout(callback){timers.set(++nextTimer,callback);return nextTimer;},
    clearTimeout(key){timers.delete(key);},
  });
  const el=selector=>dialogs[0].querySelector(selector);
  const button=name=>el('[data-'+name+']');
  async function poll(){
    assert.equal(timers.size,1);
    const [[key,callback]]=timers;
    timers.delete(key);
    await callback();
  }
  async function open(){
    for(const listener of listeners)await listener({target:{closest:selector=>selector==='#local-inquiry'}});
  }
  return {el,button,requests,responses,poll,timers,open,location,events};
}

test('only a completed priced inquiry passes its opaque trial to the customer sheet in this tab',async()=>{
  const storage=new Map(),w=workbench(storage);
  const trial={book:2,id:'synthetic-trial'};
  await w.open();
  w.el('textarea').value='合成询价';
  w.responses.push(()=>response(202,pending),()=>response(200,{...done,trial}));
  await w.button('send').onclick();
  assert.equal(w.button('sheet').hidden,true);
  await w.button('yes').onclick();
  assert.equal(w.button('sheet').hidden,false);
  w.responses.push(()=>response(200,{...done,trial,trialRemainingMs:5250}));
  await w.button('sheet').onclick();
  assert.equal(w.requests.at(-1).method,'GET');
  assert.equal(w.location.href,'quote-sheet.html');
  assert.deepEqual(JSON.parse(storage.get('freightpilot.quoteTrial')),trial);
  w.el('textarea').value='改过的合成询价';
  w.el('textarea').oninput();
  assert.equal(w.button('sheet').hidden,true);
  assert.match(w.el('pre').textContent,/重新试算/);
  w.responses.push(()=>response(200,{...done,status:'not_calculated',trial}));
  await w.button('send').onclick();
  assert.equal(w.button('sheet').hidden,true);
});

test('polling leaves the translated status alone until the inquiry has something new to say',async()=>{
  const w=workbench(new Map(),false,{FPLocale:{t:text=>text===pending.detail?'Waiting for approval':text}});
  let shown='',writes=0;
  Object.defineProperty(w.el('pre'),'textContent',{get:()=>shown,set(text){shown=text;writes++;}});
  w.responses.push(()=>response(202,pending),()=>response(200,pending),()=>response(200,done));
  await w.button('send').onclick();
  assert.equal(shown,pending.detail);
  shown='Waiting for approval';  // 页面译文由 locale.js 填入
  writes=0;
  await w.poll();
  assert.equal(writes,0,'the text a user may be selecting is not written again');
  await w.poll();
  assert.equal(shown,done.detail);
});

test('the follow-up question for the customer stays in the language of the customer',()=>{
  assert.match(source,/<p data-question translate="no"><\/p>/);
});

test('a missing inquiry after server restart unlocks the original text and allows a new request',async()=>{
  const w=workbench();
  const original='合成询价原文';
  w.el('textarea').value=original;
  w.responses.push(()=>response(202,pending),()=>response(404,{error:'询价不存在或已过期'}));
  await w.button('send').onclick();
  await w.poll();
  assert.equal(w.el('textarea').value,original);
  assert.equal(w.el('textarea').disabled,false);
  assert.equal(w.button('send').disabled,false);
  assert.equal(w.button('yes').hidden,true);
  assert.equal(w.button('no').hidden,true);
  assert.match(w.el('pre').textContent,/不存在或已过期/);
  assert.equal(w.timers.size,0);
  w.responses.push(()=>response(202,{id:'second',status:'running',detail:'正在处理'}));
  await w.button('send').onclick();
  assert.deepEqual(w.requests.map(x=>x.method),['POST','GET','POST']);
});

test('a lost decision response recovers the authoritative result without repeating the decision',async()=>{
  const w=workbench();
  w.responses.push(()=>response(202,pending),()=>{throw Error('连接中断');},
    ()=>{throw Error('读取失败');},()=>response(200,done));
  await w.button('send').onclick();
  await w.button('yes').onclick();
  assert.equal(w.button('yes').hidden,true);
  assert.equal(w.button('no').hidden,true);
  assert.equal(w.button('send').disabled,true);
  assert.equal(w.button('refresh').hidden,false);
  await w.button('refresh').onclick();
  assert.equal(w.el('pre').textContent,done.detail);
  assert.equal(w.button('send').disabled,false);
  assert.deepEqual(w.requests.map(x=>x.method),['POST','POST','GET','GET']);
});

test('a late poll cannot redisplay review controls after the operator responds',async()=>{
  const w=workbench();
  let finishPoll;
  w.responses.push(()=>response(202,pending),()=>new Promise(resolve=>{finishPoll=resolve;}),
    ()=>response(200,done));
  await w.button('send').onclick();
  const oldPoll=w.poll();
  await w.button('no').onclick();
  finishPoll(response(200,pending));
  await oldPoll;
  assert.equal(w.el('pre').textContent,done.detail);
  assert.equal(w.button('yes').hidden,true);
  assert.equal(w.timers.size,0);
});

test('a failed status read hides stale decisions until the same inquiry is read successfully',async()=>{
  const w=workbench();
  w.responses.push(()=>response(202,pending),()=>response(503,{error:'服务暂不可用'}),
    ()=>response(200,pending));
  await w.button('send').onclick();
  await w.poll();
  assert.equal(w.button('yes').hidden,true);
  assert.equal(w.button('no').hidden,true);
  assert.equal(w.button('send').disabled,true);
  assert.equal(w.button('refresh').hidden,false);
  await w.button('refresh').onclick();
  assert.equal(w.button('yes').hidden,false);
  assert.equal(w.button('no').hidden,false);
  assert.equal(w.button('refresh').hidden,true);
  assert.equal(w.timers.size,1);
  assert.deepEqual(w.requests.map(x=>x.path),['/inquiries','/inquiries/first','/inquiries/first']);
});

test('reopening the panel after a tab reload reads the original job without resending a decision or inquiry',async()=>{
  const saved=new Map();
  const before=workbench(saved);
  before.el('textarea').value='合成客户原文，仅本页保留';
  before.responses.push(()=>response(202,pending));
  await before.button('send').onclick();
  assert.deepEqual([...saved.values()],[pending.id]);

  const after=workbench(saved);
  after.responses.push(()=>response(200,{...pending,prompt:before.el('textarea').value}),()=>response(200,{...pending,status:'not_calculated',detail:'已拒绝，未试算'}));
  await after.open();
  assert.equal(after.el('pre').textContent,pending.detail);
  assert.equal(after.el('textarea').value,before.el('textarea').value);
  assert.equal(after.button('send').disabled,true);
  assert.equal(after.button('yes').hidden,false);
  await after.button('no').onclick();
  assert.equal(after.button('send').disabled,false);
  assert.deepEqual(after.requests,[{path:'/inquiries/first?include=prompt',method:'GET',body:undefined},{path:'/inquiries/first',method:'POST',body:{decision:'reject'}}]);
  assert.equal(saved.size,0);
  const again=workbench(saved);
  await again.open();
  assert.deepEqual(again.requests,[]);
});

test('a restored job that expired during a reload can be cleared for the next inquiry',async()=>{
  const saved=new Map();
  const first=workbench(saved);
  first.responses.push(()=>response(202,pending));
  await first.button('send').onclick();
  const reopened=workbench(saved);
  reopened.responses.push(()=>response(404,{error:'询价不存在或已过期'}));
  await reopened.open();
  assert.equal(reopened.button('send').disabled,false);
  assert.equal(reopened.button('yes').hidden,true);
  assert.equal(saved.size,0);
});

test('several fitting cards: the operator picks one and only that key is sent',async()=>{
  const wb=workbench();
  await wb.open();
  const choices=[{key:'9:A',label:'卡 A（运价簿 9 · 时效 3-5 天）'},{key:'9:B',label:'卡 B（运价簿 9 · 时效 5-7 天）'}];
  wb.el('textarea').value='询价';
  wb.responses.push(()=>response(202,{...pending,choices}));
  await wb.button('send').onclick();
  assert.equal(wb.button('choice-label').hidden,false);
  assert.deepEqual(wb.button('choice').children.map(o=>[o.value,o.textContent]),[['9:A',choices[0].label],['9:B',choices[1].label]]);
  // A poll with the same choices keeps the operator's pick
  wb.button('choice').value='9:B';
  wb.responses.push(()=>response(200,{...pending,choices}));
  await wb.poll();
  assert.equal(wb.button('choice').value,'9:B');
  wb.responses.push(()=>response(200,done));
  await wb.button('yes').onclick();
  assert.deepEqual(wb.requests.at(-1).body,{decision:'approve',card:'9:B'});
  assert.equal(wb.button('choice-label').hidden,true);
});

test('one card or a rejection sends no card key',async()=>{
  const wb=workbench();
  await wb.open();
  wb.el('textarea').value='询价';
  wb.responses.push(()=>response(202,pending));
  await wb.button('send').onclick();
  assert.equal(wb.button('choice-label').hidden,true);
  wb.responses.push(()=>response(200,done));
  await wb.button('yes').onclick();
  assert.deepEqual(wb.requests.at(-1).body,{decision:'approve'});
  const other=workbench();
  await other.open();
  other.el('textarea').value='询价';
  other.responses.push(()=>response(202,{...pending,choices:[{key:'1:A',label:'A'},{key:'1:B',label:'B'}]}));
  await other.button('send').onclick();
  other.responses.push(()=>response(200,done));
  await other.button('no').onclick();
  assert.deepEqual(other.requests.at(-1).body,{decision:'reject'});
});

test('elements toggled with the hidden attribute carry no inline display that would override it',()=>{
  assert.doesNotMatch(source,/\shidden\s[^>]*style="[^"]*display/);
  assert.doesNotMatch(source,/style="[^"]*display[^"]*"[^>]*\shidden[\s>]/);
});

test('follow-up appends only the reply and requires a fresh explicit request and approval',async()=>{
  const storage=new Map(),w=workbench(storage);
  const field=w.el('textarea'),reply=w.button('reply'),question='整票总毛重是多少公斤？';
  field.value='美国空运，带电，3箱';
  w.responses.push(()=>response(202,{id:'one',status:'not_calculated',detail:'请补充总毛重',question}));
  await w.button('send').onclick();
  assert.equal(w.button('followup').hidden,false);
  assert.equal(w.button('question').textContent,question);
  await w.button('copy').onclick();
  assert.match(w.button('feedback').textContent,/手动复制/);
  reply.value='  整票总重50kg。  ';
  reply.oninput();
  await w.button('send').onclick();
  assert.match(w.button('feedback').textContent,/尚未追加/);
  w.button('append').onclick();
  assert.equal(field.value,'美国空运，带电，3箱\n客户补充回复：整票总重50kg。');
  assert.equal(reply.value,'');
  assert.equal(w.button('followup').hidden,true);
  assert.equal(w.requests.length,1);
  assert.equal(storage.size,0);
  w.responses.push(()=>response(202,pending));
  await w.button('send').onclick();
  assert.equal(w.requests[1].body.prompt,field.value);
  assert.equal(w.button('yes').hidden,false);
  assert.equal(w.button('sheet').hidden,true);
});

test('too long or edited replies never truncate the original or keep a stale question',async()=>{
  const w=workbench(),field=w.el('textarea'),reply=w.button('reply');
  field.value='合'.repeat(7998);
  w.responses.push(()=>response(202,{id:'one',status:'not_calculated',detail:'请补充',question:'请问总重？'}));
  await w.button('send').onclick();
  reply.value='50kg';
  w.button('append').onclick();
  assert.equal(field.value.length,7998);
  assert.equal(reply.value,'50kg');
  assert.match(w.button('feedback').textContent,/8000/);
  field.value='美国空运';field.oninput();
  assert.equal(w.button('copy').hidden,true);
  assert.equal(w.button('question').textContent,'');
  w.button('append').onclick();
  assert.equal(field.value,'美国空运\n客户补充回复：50kg');
});

test('external transfer requires a separate per-request action and editing or cancelling clears it',async()=>{
  const w=workbench();
  await w.open();
  const warning=()=>response(428,{consentId:'one',model:'model A',baseUrl:'https://example.invalid/v1',error:'尚未发送'});
  w.responses.push(warning,warning,warning,()=>response(202,pending));
  const field=w.el('textarea');
  field.value='合成 10kg';
  await w.button('send').onclick();
  assert.match(w.button('target').textContent,/example.invalid.*model A/);
  assert.equal(w.button('external').hidden,false);
  assert.equal(w.requests.length,1);
  w.button('cancel').onclick();
  await w.button('consent').onclick();
  assert.equal(w.requests.length,1);
  await w.button('send').onclick();
  field.value='合成 50kg';field.oninput();
  assert.equal(w.button('external').hidden,true);
  await w.button('consent').onclick();
  assert.equal(w.requests.length,2);
  await w.button('send').onclick();
  await w.button('consent').onclick();
  assert.equal(w.requests[3].body.consentId,'one');
  assert.equal(w.requests[3].body.prompt,'合成 50kg');
  assert.equal(w.button('yes').hidden,false);
  assert.equal(w.button('sheet').hidden,true);
});
test('late replies after logout or quotes permission removal cannot show prior results',async()=>{
  for(const event of ['freightpilot:session-ended','freightpilot:quotes-revoked']){
    const w=workbench();
    let finish;
    w.el('textarea').value='合成原文';
    w.responses.push(()=>new Promise(resolve=>{finish=resolve;}));
    const request=w.button('send').onclick();
    w.events[event]();
    finish(response(202,{...done,trial:{id:'old'}}));
    await request;
    assert.equal(w.el('textarea').value,'');
    assert.equal(w.el('pre').textContent,'');
    assert.equal(w.button('sheet').hidden,true);
  }
});

test('activity uses observed counts, and an edited request or ended session clears the old result',async()=>{
  const w=workbench();
  const activity={responses:2,searches:1,lastMatches:3,requests:1,decision:'none',remainingSeconds:125};
  w.responses.push(()=>response(202,{...pending,activity}),
    ()=>response(200,{...pending,activity:{...activity,remainingSeconds:9}}),
    ()=>response(200,{...pending,status:'not_calculated',activity:{...activity,decision:'rejected'}}));
  await w.button('send').onclick();
  assert.equal(w.button('activity').hidden,false);
  assert.match(w.button('gate').textContent,/2:05/);
  assert.match(w.button('find-count').textContent,/1 次.*3 张/);
  await w.poll();
  assert.match(w.button('gate').textContent,/0:09/);
  await w.button('no').onclick();
  await w.button('no').onclick();
  assert.equal(w.requests.length,3);
  assert.match(w.button('stage').textContent,/已拒绝/);
  assert.match(w.button('gate').textContent,/未试算/);
  assert.equal(w.button('sheet').hidden,true);
  w.events['freightpilot:session-ended']();
  assert.equal(w.button('activity').hidden,true);
  assert.equal(w.button('revise').hidden,true);
});

test('a new request after a price retains the customer text but cannot reuse the trial',async()=>{
  const w=workbench(),field=w.el('textarea');
  field.value='美国空运，普货，3箱，50kg，0.3CBM';
  w.responses.push(()=>response(202,pending),()=>response(200,{...done,trial:{book:2,id:'old'}}));
  await w.button('send').onclick();
  await w.button('yes').onclick();
  assert.equal(w.button('sheet').hidden,false);
  assert.equal(w.button('revise').hidden,false);
  w.button('revise').onclick();
  assert.equal(w.button('followup').hidden,false);
  assert.equal(w.button('sheet').hidden,true);
  assert.equal(w.button('copy').hidden,true);
  w.button('sheet').onclick();
  assert.equal(w.location.href,undefined);
  w.button('reply').value='改为海运。';
  w.button('reply').oninput();
  w.button('append').onclick();
  assert.equal(field.value,'美国空运，普货，3箱，50kg，0.3CBM\n客户补充回复：改为海运。');
  assert.equal(w.requests.length,2);
  w.responses.push(()=>response(202,{...pending,id:'new'}));
  await w.button('send').onclick();
  assert.deepEqual(w.requests.at(-1).body,{prompt:field.value});
  assert.equal(w.button('yes').hidden,false);
  assert.equal(w.button('sheet').hidden,true);
});

test('after reload the previously selected alternate cannot silently become the first card',async()=>{
  const saved=new Map(),a=workbench(saved), b=workbench(saved);
  const review={...pending,choices:[{key:'1:A',label:'本季'},{key:'3:B',label:'代理'}]};
  a.responses.push(()=>response(202,review));
  await a.button('send').onclick();
  a.button('choice').value='3:B';
  a.button('choice').onchange();
  b.responses.push(()=>response(200,{...review,prompt:'合成询价'}),()=>response(200,review),()=>response(200,done));
  await b.open();
  assert.equal(b.button('choice').value,'');
  assert.equal(b.button('yes').disabled,true);
  await b.button('yes').onclick();
  assert.equal(b.requests.length,1);
  b.button('choice').value='3:B';
  b.button('choice').onchange();
  await b.poll();
  assert.equal(b.button('choice').value,'3:B');
  await b.button('yes').onclick();
  assert.deepEqual(b.requests.at(-1).body,{decision:'approve',card:'3:B'});
});

test('an expired or lost trial cannot be sent to a customer sheet from a stale dialog',async()=>{
  for(const cause of ['timer','reopen','lost','mismatch','edit','logout']){
    const saved=new Map(),w=workbench(saved);
    const job={...done,trial:{id:'trial1',book:2},trialRemainingMs:100};
    await w.open();
    w.el('textarea').value='合成客户';
    w.responses.push(()=>response(202,pending),()=>response(200,job));
    await w.button('send').onclick();
    await w.button('yes').onclick();
    if(cause==='timer')await w.poll();
    else if(cause==='reopen'){
      w.responses.push(()=>response(404,{}));
      await w.open();
    }else{
      let finish;
      w.responses.push(()=>new Promise(resolve=>{finish=resolve;}));
      const click=w.button('sheet').onclick();
      if(cause==='edit')w.el('textarea').oninput();
      if(cause==='logout')w.events['freightpilot:session-ended']();
      finish(cause==='lost'?response(503,{}):response(200,cause==='mismatch'?{...job,trial:{id:'other',book:2}}:job));
      await click;
    }
    assert.equal(w.button('sheet').hidden,true,cause);
    assert.equal(w.location.href,undefined,cause);
    assert.equal(saved.has('freightpilot.quoteTrial'),false,cause);
    assert.notEqual(w.el('pre').textContent,job.detail,cause);
    if(cause!=='logout')assert.equal(w.el('textarea').value,'合成客户');
  }
});


test('signed-in inquiries retain their shipment when revised and start clean on another ticket',async()=>{
  const storage=new Map(),w=workbench(storage,true);
  const ref={id:'FP-20261214-ABCD123456',revision:1,number:null};
  await w.open();
  w.el('textarea').value='';
  w.button('example').onclick();
  assert.match(w.el('textarea').value,/海运到巴西/);
  w.responses.push(()=>response(202,{...done,flow:ref,status:'not_calculated',question:'需要补充吗？'}));
  await w.button('send').onclick();
  assert.deepEqual(w.requests[0].body.flow,{});
  assert.match(w.button('shipment').href,/ABCD123456/);
  const trial={book:4,id:'opaque-local-trial'};
  const priced={...done,trial,flow:{...ref,revision:2}};
  w.responses.push(()=>response(202,priced),()=>response(200,priced));
  await w.button('send').onclick();
  assert.deepEqual(w.requests[1].body.flow,ref);
  await w.button('sheet').onclick();
  const handoff=JSON.parse(storage.get('freightpilot.quoteTrial'));
  assert.deepEqual(handoff,{...trial,shipmentId:ref.id,revision:2});
  assert.ok(!JSON.stringify([...storage.values()]).includes('塑料收纳盒'));
  w.button('fresh').onclick();
  assert.equal(w.el('textarea').value,'');
  assert.equal(w.button('shipment').href,'shipments.html');
  assert.equal(storage.has('freightpilot.quoteTrial'),false);
});
