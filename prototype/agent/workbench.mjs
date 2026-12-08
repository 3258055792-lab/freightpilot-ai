import {lookupContainers,TrackingSourceError} from './container-tracking.mjs';
import {estimateReceipt} from './estimate-receipt.mjs';
import {settings,publicSettings,formSettings,saveSettings,probe} from './model-settings.mjs';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {projectPython} from '../harness/freight-plugin.mjs';
import {demoTrackingSource} from './tracking-demo-source.mjs';
import {defaultTrackingFile,readTracking,publicTracking,formTracking,saveTracking,sourceFor,probeTracking} from './tracking-settings.mjs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {lookupSop} from './sop.mjs';
import {caseIntake} from './case-intake.mjs';
import {runAgent,toolRegistry} from './run.mjs';

const systemPython=process.platform==='win32'?'python':'python3';
const draftPython=process.env.FREIGHT_PYTHON || (existsSync(projectPython)?projectPython:systemPython);
const inquiryRetryMessage='本次未试算。请检查模型连接和工具调用后重试。';
const files=new Map(Object.entries({'index.html':'text/html','style.css':'text/css','app.js':'text/javascript','core.js':'text/javascript','inquiry-panel.js':'text/javascript','demo-rates.json':'application/json'}));
files.set('tracking.html', 'text/html');
files.set('tracking.js', 'text/javascript');
files.set('fx.html', 'text/html');
files.set('fx.js', 'text/javascript');
files.set('rates.html', 'text/html');
files.set('rates.js', 'text/javascript');
files.set('rates-review.js', 'text/javascript');
files.set('nav.js', 'text/javascript');
function rateStore(request,rateDb) {
  // The local rate store answers one JSON request on stdin; real prices never leave this machine.
  const args=[fileURLToPath(new URL('../rate_store.py',import.meta.url)),'api'];
  if(rateDb)args.push('--db',rateDb);
  return new Promise((resolve,reject)=>{
    const child=execFile(draftPython,args,{timeout:30000,maxBuffer:64*1024*1024,env:{...process.env,PYTHONUTF8:'1'}},
      (err,out)=>err?reject(Error('本机运价库暂不可用')):resolve(JSON.parse(out)));
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(request));
  });
}
function snapshot(job) {
  const {id,status,detail}=job;
  return {id,status,detail};
}
async function processInquiry(job,prompt,jobs) {
  const registry=toolRegistry({request:({reason,signal})=>new Promise(resolve=>{
    job.status='review';
    job.detail=reason;
    const finish=decision=>{
      signal.removeEventListener('abort',expire);
      delete job.decide;
      job.status='running';
      job.detail='正在处理决定';
      resolve(decision);
    };
    const expire=()=>finish('denied');
    job.decide=finish;
    if(signal.aborted) expire();
    else signal.addEventListener('abort',expire,{once:true});
  })});
  try {
    const r=await runAgent({prompt,customerInquiry:true,registry});
    const receipt=estimateReceipt(r.estimate);
    if(receipt) {
      job.detail=receipt;
      job.status='done';
    } else if(r.status==='not_calculated') {
      job.status='not_calculated';
      job.detail=r.reason;
    } else {
      job.status=r.status==='error'?'error':'not_calculated';
      job.detail=r.status==='blocked' && r.reason
        ? '本次未试算。'+r.reason
        : inquiryRetryMessage;
    }
  } catch {
    job.status='error';
    job.detail=inquiryRetryMessage;
  }
  finally {setTimeout(()=>jobs.delete(job.id),30*60*1000).unref();}
}
async function payload(req,origin,limit=40000) {
  if(req.headers.origin!==origin || req.headers['content-type']!=='application/json') throw Error('请求来源无效');
  let size=0;const chunks=[];
  for await (const chunk of req) {size+=chunk.length;if(size>limit)throw Error('请求过长');chunks.push(chunk);}
  return JSON.parse(Buffer.concat(chunks).toString());
}
async function handleRequest(req,res,{origin,trackingSource:fixedSource,trackingFile,jobs,rateDb}) {
  const json=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  try {
    if('http://'+req.headers.host!==origin)return json(403,{error:'仅本机使用'});
    const url=new URL(req.url,origin);
    const path=url.pathname;
    // A source passed at startup wins; otherwise the one saved on the tracking page is read,
    // only by the tracking routes, so a damaged settings file cannot take down other pages.
    const currentTracking=()=>fixedSource ?? (trackingFile ? sourceFor(readTracking(trackingFile)) : undefined);
    const editableTracking=!fixedSource && Boolean(trackingFile);
    if(path==='/tracking-settings' || path==='/tracking-probe'){
      if(!editableTracking)return json(404,{error:'本次启动未开放数据来源设置'});
      if(path==='/tracking-settings' && req.method==='GET')return json(200,publicTracking(readTracking(trackingFile)));
      if(path==='/tracking-settings' && req.method==='POST')return json(200,saveTracking(await payload(req,origin),trackingFile));
      if(path==='/tracking-probe' && req.method==='POST')return json(200,await probeTracking(formTracking(await payload(req,origin),trackingFile)));
      return json(405,{error:'请求无效'});
    }
    if(path==='/container-tracking' && req.method==='POST'){
      const {bill}=await payload(req,origin);
      const trackingSource=currentTracking();
      if(!trackingSource)return json(503,{error:'箱货跟踪尚未接入数据来源。'});
      if(res.destroyed)return;
      const client=new AbortController();
      const cancelLookup=()=>client.abort();
      res.once('close',cancelLookup);
      try {
        const result=await lookupContainers(bill,trackingSource,client.signal);
        if(!res.destroyed)json(200,result);
      } finally {
        res.off('close',cancelLookup);
      }
      return;
    }
    const rateBook=/^\/rate-books(?:\/(\d{1,9})(?:\/(reviews|quote))?)?$/.exec(path);
    if(rateBook){
      const [,number,action]=rateBook;
      let request;
      if(req.method==='GET' && !number && !action)request={op:'list'};
      else if(req.method==='GET' && number && !action)request={op:'show',book:Number(number)};
      else if(req.method==='POST' && number && action==='reviews')request={...await payload(req,origin,200000),op:'review',book:Number(number)};
      else if(req.method==='POST' && number && action==='quote')request={...await payload(req,origin),op:'quote',book:Number(number)};
      else return json(405,{error:'请求无效'});
      const answer=await rateStore(request,rateDb);
      return json(answer.http_status,answer.body);
    }
    if(path==='/model-settings' && req.method==='GET')return json(200,publicSettings(settings()));
    if(path==='/model-settings' && req.method==='POST')return json(200,saveSettings(await payload(req,origin)));
    if(path==='/model-probe' && req.method==='POST')return json(200,await probe(formSettings(await payload(req,origin))));
    const workbook=req.method==='GET' && /^\/sample-rates\/([a-f0-9]{64})\/(rate-[AB]-v1\.xlsx)$/.exec(path);
    if(workbook){
      const [,digest,name]=workbook;
      const samples=new URL('../../data/sample/fp01/',import.meta.url);
      const manifest=await readFile(new URL('SHA256SUMS',samples),'utf8');
      if(!manifest.split(/\r?\n/).includes(digest+'  '+name))return json(404,{error:'此处没有与该引用匹配的合成运价原表。'});
      const bytes=await readFile(new URL(name,samples));
      if(createHash('sha256').update(bytes).digest('hex')!==digest)return json(409,{error:'运价原表与报价记录的摘要不符。'});
      res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition':'attachment; filename="'+name+'"','Cache-Control':'no-store'});
      return res.end(bytes);
    }
    if(req.method==='GET' && (path==='/training' || path==='/training/')){
      res.writeHead(302,{Location:'/'});
      return res.end();
    }
    if(req.method==='POST' && path==='/sop-lookup'){
      const {question}=await payload(req,origin);
      return json(200,await lookupSop(question));
    }
    if(req.method==='POST' && path==='/case-intake'){
      const {prompt}=await payload(req,origin);
      return json(200,await caseIntake(prompt));
    }
    if(req.method==='POST' && path==='/drafts'){
      const input=await payload(req,origin);
      const result=await new Promise((resolve,reject)=>{
        const child=execFile(draftPython,
          [fileURLToPath(new URL('../workbench_draft.py',import.meta.url)),'--browser-form'],{timeout:15000},
          (err,out)=>err?reject(Error('审批服务暂不可用')):resolve(out));
        child.stdin.on('error',()=>{});
        child.stdin.end(JSON.stringify(input));
      });
      const data=JSON.parse(result);
      return json(data.status || 200,data);
    }
    if(req.method==='POST' && path==='/inquiries'){
      const {prompt}=await payload(req,origin);
      if(typeof prompt!=='string'||!prompt.trim()||prompt.length>8000)return json(400,{error:'请输入有效询价'});
      if([...jobs.values()].some(j=>['running','review'].includes(j.status)))return json(409,{error:'请先完成当前询价'});
      const job={id:randomUUID(),prompt,status:'running',detail:'本地模型正在读取客户询价'};
      jobs.set(job.id,job);void processInquiry(job,prompt,jobs);return json(202,snapshot(job));
    }
    if(path.startsWith('/inquiries/')){
      const job=jobs.get(path.slice('/inquiries/'.length));
      if(!job)return json(404,{error:'询价不存在或已过期'});
      if(req.method==='POST'){
        const {decision}=await payload(req,origin);
        if(!job.decide||!['approve','reject'].includes(decision))return json(409,{error:'当前无法确认'});
        job.decide(decision==='approve'?'allowed-once':'denied');
      }else if(req.method!=='GET')return json(405,{error:'请求无效'});
      const result=snapshot(job);
      if(req.method==='GET' && url.searchParams.get('include')==='prompt')result.prompt=job.prompt;
      return json(200,result);
    }
    const file=path==='/'?'index.html':path.slice(1);
    if(req.method!=='GET'||!files.has(file))return json(404,{error:'不存在'});
    let body=await readFile(new URL('../../frontend/workbench/dist/'+file,import.meta.url),'utf8');
    const trackingSource=file==='tracking.html' ? currentTracking() : undefined;
    if(trackingSource) {
      const example=trackingSource===demoTrackingSource ? ' data-demo-bill="'+demoTrackingSource.exampleBill+'"' : '';
      body=body.replace('</head>','<meta name="container-tracking" content="enabled"'+example+'></head>');
    }
    if(file==='tracking.html' && editableTracking)body=body.replace('</head>','<meta name="tracking-settings" content="enabled"></head>');
    if(file==='index.html')body=body.replace('</head>','<meta name="local-inquiries" content="enabled"><script type="module" src="inquiry-panel.js"></script></head>');
    res.writeHead(200,{'Content-Type':files.get(file)+'; charset=utf-8','Cache-Control':'no-store'});res.end(body);
  }catch(error){if(!res.destroyed)json(error instanceof TrackingSourceError ? 502 : 400,{error:error.message});}
}

export function startWorkbench({trackingSource, trackingFile, rateDb, port=Number(process.env.FREIGHT_PORT || 4178)}={}) {
  if (trackingSource != null && typeof trackingSource.searchByBill !== 'function') {
    throw TypeError('箱货跟踪来源配置无效。');
  }
  const jobs=new Map();
  let origin;
  const server=createServer((req,res)=>handleRequest(req,res,{origin,trackingSource,trackingFile,jobs,rateDb}));
  return server.listen(port,'127.0.0.1',()=>{
    origin='http://127.0.0.1:'+server.address().port;
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const trackingSource=process.argv.slice(2).includes('--tracking-demo') ? demoTrackingSource : undefined;
  const server=startWorkbench({trackingSource,trackingFile:defaultTrackingFile});
  server.once('listening',()=>console.log('工作台 http://127.0.0.1:'+server.address().port));
}
