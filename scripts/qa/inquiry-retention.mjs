// Optional real-time rehearsal (~31 min). Only model responses are simulated.
// Uses the project demo rate books, a random local session and a disposable directory.
// Run from repo root with FREIGHT_PYTHON set to the project's Python interpreter.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {storePython} from '../../prototype/agent/rate-store-client.mjs';
import {addOperator} from '../../prototype/agent/operators.mjs';
import {startWorkbench} from '../../prototype/agent/workbench.mjs';

const directory = mkdtempSync(join(tmpdir(), 'freightpilot-retention-'));
const rateDb = join(directory, 'demo', 'rates.db');
const operatorsFile = join(directory, 'operators.json');
const user = '合成核对人';
const key = randomBytes(18).toString('hex');
const transport = globalThis.fetch;
const prompt = '目的国：美国，空运，货物类别：带电，蓝牙耳机，50kg，0.3CBM，3箱';
let server, origin, cookie = '';
function record(event, start, data) {
  console.log(JSON.stringify({event, at:new Date().toISOString(), elapsedMs:Date.now()-start, ...data}));
}
async function call(path, body, expected=200) {
  const response = await transport(origin+path, {
    method:body?'POST':'GET', headers:{origin,cookie,'content-type':'application/json'},
    redirect:'error', signal:AbortSignal.timeout(15000), body:body&&JSON.stringify(body),
  });
  assert.equal(response.status, expected, 'unexpected response for '+path.split('/')[1]);
  if (path==='/login') cookie=response.headers.get('set-cookie').split(';')[0];
  return response.json();
}
async function settled(path) {
  for(let i=0;i<200;i++){
    const job=await call(path);
    if(job.status!=='running')return job;
    await sleep(100);
  }
  throw Error('Review did not settle in time');
}
async function begin() {
  const {id}=await call('/inquiries',{prompt},202);
  const path='/inquiries/'+id;
  const job=await settled(path);
  assert.equal(job.status,'review');
  assert(!job.trial);
  return path;
}

try {
  process.env.FREIGHT_MODEL_FILE=join(directory,'stub.json');
  process.env.FREIGHT_MODEL_LOCAL_ONLY='1';
  process.env.FREIGHT_MODEL_URL='http://127.0.0.1:9/v1';
  const args={book:2,card:'AIR-美国-带电',destination_country:'美国',category:'带电',weight_kg:'50',volume_m3:'0.3',pieces:3};
  globalThis.fetch=async url=>{
    assert.equal(String(url),'http://127.0.0.1:9/v1/chat/completions');
    const message={role:'assistant',tool_calls:[{type:'function',id:'quote',function:{name:'rate_quote',arguments:JSON.stringify(args)}}]};
    return Response.json({choices:[{message,finish_reason:'stop'}]});
  };
  execFileSync(storePython,[fileURLToPath(new URL('../../prototype/demo_rates.py',import.meta.url)),'--db',rateDb],{stdio:'pipe'});
  addOperator(operatorsFile,user,key,'operator');
  server=startWorkbench({rateDb,operatorsFile,port:0});
  await once(server,'listening');
  origin='http://127.0.0.1:'+server.address().port;
  await call('/login',{user,key});
  const priced=await begin();
  await call(priced,{decision:'approve'});
  const done=await settled(priced), start=Date.now();
  assert.equal(done.status,'done');
  assert.match(done.detail,/1850\.00 CNY/);
  const trialId=done.trial.id;
  const sheet='/rate-books/2/quote-sheet';
  const inspect=async expected=>call(sheet,{trialId,inspect:true},expected);
  const initial=await inspect(200);
  record('trial-ready',start,{status:done.status});
  const late=await begin(), pending=Date.now();
  const until=async (t,seconds)=>sleep(Math.max(0,t+seconds*1000-Date.now()));
  await until(pending,165);
  const waiting=await call(late);
  record('review-before-expiry',pending,{status:waiting.status,seconds:waiting.activity.remainingSeconds});
  assert.equal(waiting.status,'review');
  await until(pending,182);
  await call(late,{decision:'approve'},409);
  const expired=await settled(late);
  record('review-after-expiry',pending,{status:expired.status,decision:expired.activity.decision,trial:!!expired.trial});
  assert.equal(expired.activity.decision,'expired');
  assert.equal(expired.status,'not_calculated');
  assert(!expired.trial);
  for(const minute of [5,15,28,29]){
    await until(start,minute*60);
    assert.deepEqual(await inspect(200),initial);
    assert.equal((await call(priced)).trial.id,trialId);
    record('trial-still-valid',start,{minute});
  }
  await until(start,31*60);
  await inspect(409);
  await call(priced,undefined,404);
  record('trial-expired',start,{inspect:409,inquiry:404});
} finally {
  globalThis.fetch=transport;
  server?.closeAllConnections();
  server?.close();
  rmSync(directory,{recursive:true,force:true});
}
