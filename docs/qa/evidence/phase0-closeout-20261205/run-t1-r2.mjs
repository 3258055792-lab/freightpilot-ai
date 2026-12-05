import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const [,,R,db,out]=process.argv;
const res={};
function start(port,extra=[]){const env={...process.env,FREIGHT_PORT:String(port),FP_WORKBENCH_DB:db,FREIGHT_PYTHON:R+'/.venv/bin/python'};
 const c=spawn('node',['prototype/agent/workbench.mjs',...extra],{cwd:R,env});return new Promise(ok=>c.stdout.on('data',d=>String(d).includes('工作台')&&ok(c)));}
const call=async(port,path,body,method='POST')=>{const o='http://127.0.0.1:'+port;const r=await fetch(o+path,{method,headers:{'Content-Type':'application/json',Origin:o},body:body&&JSON.stringify(body)});const t=await r.text();let d;try{d=JSON.parse(t)}catch{d=t.slice(0,0)};return {status:r.status,data:d,html:t};};
// T1
let a=await start(4192), b=await start(4193,['--tracking-demo']);
const def=await call(4192,'/container-tracking',{bill:'DEMO-FP03-001'});
const demo=await call(4193,'/container-tracking',{bill:'DEMO-FP03-001'});
const other=await call(4193,'/container-tracking',{bill:'DEMO-FP03-999'});
const page=await call(4193,'/tracking.html',null,'GET');
res.T1={default:{status:def.status,error:def.data.error},demo:{status:demo.status,body:demo.data},other_bill:{status:other.status,body:other.data},demo_page_prefill:/data-demo-bill="DEMO-FP03-001"/.test(page.html)};
a.kill();b.kill();
// R2: approval survives a process restart; calculation in the new process uses the stored permission once.
const BASE='中国海运至巴西，30 箱塑料收纳盒，整票总体积 3 m³，总毛重 400 kg。不加保险或额外包装，请用美元估算基础海运费。';
const input={product_name:'塑料收纳盒',volume_cbm:'3',weight_kg:'400',destination_country:'巴西',transport_mode:'海运',inquiry_text:BASE};
const c=randomUUID(); const d=(p,action,body={})=>call(p,'/drafts',{case:c,action,body});
let s=await start(4194);
let r=await d(4194,'save',{expected_version:1,input,rate_source:'A'});
r=await d(4194,'request',{version:r.data.version,input:r.data.input});
let ap=r.data.approval;
r=await d(4194,'approve',{id:ap.approval_id,revision:ap.revision,hash:ap.snapshot_hash,version:r.data.version});
ap=r.data.approval; const v=r.data.version;
s.kill(); await new Promise(x=>setTimeout(x,300));
s=await start(4195);
const before=(await d(4195,'read')).data;
const calc=await d(4195,'calculate',{id:ap.approval_id,revision:ap.revision,version:v,hash:ap.snapshot_hash});
const replay=await d(4195,'calculate',{id:ap.approval_id,revision:ap.revision,version:v,hash:ap.snapshot_hash});
const after=(await d(4195,'read')).data;
s.kill();
res.R2={approval_state_after_restart:before.approval?.state,calc_status:calc.status,calc:calc.data.quote?.calculation,replay_status:replay.status,replay_error:replay.data.error??null,calculations:after.quote_history.length};
writeFileSync(out,JSON.stringify(res,null,1));console.log(JSON.stringify(res,null,1));
