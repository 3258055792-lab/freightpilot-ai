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
  return {style:{},querySelector(selector){
    if(!children.has(selector))children.set(selector,node());
    return children.get(selector);
  }};
}

function workbench(){
  const dialogs=[],requests=[],responses=[],timers=new Map();
  let nextTimer=0;
  const document={
    createElement:node,
    addEventListener(){},
    body:{append(element){dialogs.push(element);}},
  };
  vm.runInNewContext(source,{
    document,
    async fetch(path,options){
      requests.push({path,method:options?.method??'GET'});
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
  return {el,button,requests,responses,poll,timers};
}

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
