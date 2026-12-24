import {handleShipment} from './shipment-orders.mjs';
import {lookupContainers,TrackingSourceError} from './container-tracking.mjs';
import {settings,publicSettings,formSettings,saveSettings,probe} from './model-settings.mjs';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {projectPython} from '../harness/freight-plugin.mjs';
import {demoTrackingSource} from './tracking-demo-source.mjs';
import {defaultTrackingFile,readTracking,publicTracking,formTracking,saveTracking,sourceFor,probeTracking} from './tracking-settings.mjs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {lookupSop} from './sop.mjs';
import {caseIntake} from './case-intake.mjs';
import {rateStore} from './rate-store-client.mjs';
import {runRateInquiry,rateQuoteReceipt} from './rate-inquiry.mjs';
import {PERMS,ROLES,createInvite,defaultOperatorsFile,listAccounts,permsOf,readOperators,register,removeManaged,revokeInvite,roleOf,setPerms,verifyOperator} from './operators.mjs';
import {ArchiveConflict,MAX_BYTES as ARCHIVE_MAX,defaultArchiveDir,readArchive,writeArchive} from './case-archive.mjs';
import {checkWatch,defaultWatchFile,newWatch,publicWatch,readWatchStore,reportsForView,writeWatchStore} from './shipment-watch.mjs';

const systemPython=process.platform==='win32'?'python':'python3';
const draftPython=process.env.FREIGHT_PYTHON || (existsSync(projectPython)?projectPython:systemPython);
const inquiryRetryMessage='本次未试算。请检查模型连接和工具调用后重试。';
const files=new Map(Object.entries({'index.html':'text/html','style.css':'text/css','app.js':'text/javascript','core.js':'text/javascript','inquiry-panel.js':'text/javascript','demo-rates.json':'application/json'}));
files.set('shipments.html','text/html');
files.set('shipments.js','text/javascript');
files.set('shipments.css','text/css');
files.set('tracking.html', 'text/html');
files.set('tracking.js', 'text/javascript');
files.set('tracking-watch.js', 'text/javascript');
files.set('home-globe.js', 'text/javascript');
files.set('globe-geo.js', 'text/javascript');
files.set('world-land.js', 'text/javascript');
files.set('fx.html', 'text/html');
files.set('fx.js', 'text/javascript');
files.set('rates.html', 'text/html');
files.set('rates.js', 'text/javascript');
files.set('quote-sheet.html', 'text/html');
files.set('quote-sheet.js', 'text/javascript');
files.set('rates-review.js', 'text/javascript');
files.set('nav.js', 'text/javascript');
files.set('messages.js', 'text/javascript');
// 登录和注册也需要偏好控件，登录前仅提供这两个静态文件。
const publicAssets=new Map([['/locale.js','text/javascript'],['/preferences.css','text/css']]);
files.set('login.html', 'text/html');
files.set('accounts.html', 'text/html');
files.set('accounts.js', 'text/javascript');
const SESSION_IDLE=12*60*60*1000;
const escapeAttr=v=>String(v).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function cookies(req){
  return Object.fromEntries((req.headers.cookie||'').split(';').map(c=>c.trim().split('=')).filter(c=>c.length===2));
}
// 登录会话只在内存里：服务重启后需要重新登录。
// 角色每次请求都从账号文件读：管理员改了角色或删了账号，马上生效。
function currentUser(req,auth){
  if(!auth)return undefined;
  const token=cookies(req)[auth.cookie];
  const session=token&&auth.sessions.get(token);
  if(!session||session.seen+SESSION_IDLE<Date.now()){if(session)auth.sessions.delete(token);return null;}
  const users=readOperators(auth.file);
  if(!Object.hasOwn(users,session.user)){auth.sessions.delete(token);return null;}
  session.seen=Date.now();
  return {name:session.user,role:roleOf(users[session.user]),perms:permsOf(users[session.user])};
}
function startSession(res,auth,name){
  const token=randomBytes(32).toString('hex');
  auth.sessions.set(token,{user:name,seen:Date.now()});
  res.setHeader('Set-Cookie',auth.cookie+'='+token+'; Path=/; HttpOnly; SameSite=Strict');
}
// 连续输错（登录口令或注册邀请码）5 次，锁 60 秒
function failed(auth,now,json,message){
  auth.failures++;
  if(auth.failures>=5){auth.failures=0;auth.lockedUntil=now+60*1000;return json(429,{error:'连续输错 5 次，请 60 秒后再试'});}
  return json(401,{error:message});
}
// 权限：管理员什么都能做。操作员不能管账号、不能改数据来源和模型设置；
// 其他会改数据的请求按管理员给的授权项放行，没列出的写操作一律不放行。查询类的请求谁都能用。
const ADMIN_ONLY=[/^\/accounts(\/|$)/,/^\/tracking-probe$/,/^\/model-probe$/];
const ADMIN_WRITE=[/^\/tracking-settings$/,/^\/model-settings$/];
const OPEN_READS=[/^\/container-tracking$/,/^\/sop-lookup$/,/^\/rate-books\/\d{1,9}\/quote$/];
const NEEDS=[[/^\/shipments(\/.*)?$/,'quotes'],[/^\/ocean-demo$/,'watch'],[/^\/(inquiries(\/.*)?|drafts|case-intake|case-archive)$/,'quotes'],[/^\/rate-books\/\d{1,9}\/quote-sheet$/,'quotes'],[/^\/rate-books\/\d{1,9}\/reviews$/,'rates'],[/^\/(watches(\/.*)?|reports\/read)$/,'watch']];
function forbidden(who,method,path){
  if(who.role==='admin')return null;
  if((path.startsWith('/inquiries/')||path==='/shipments'||path.startsWith('/shipments/'))&&!who.perms.includes('quotes'))return '请先取得询价报价权限。';
  if(ADMIN_ONLY.some(r=>r.test(path))||(method!=='GET'&&ADMIN_WRITE.some(r=>r.test(path))))return '只有管理员能做这个操作。';
  if(method==='GET'||OPEN_READS.some(r=>r.test(path)))return null;
  const need=NEEDS.find(([r])=>r.test(path));
  if(need&&who.perms.includes(need[1]))return null;
  return need?'管理员还没给你开「'+PERMS[need[1]]+'」的权限，现在只能查看。需要的话请找你的管理员。':'操作员不能做这个操作。';
}
async function handleLogin(req,res,{origin,auth},json){
  const path=new URL(req.url,origin).pathname;
  if(path==='/logout'&&req.method==='POST'){
    await payload(req,origin);
    const token=cookies(req)[auth.cookie];
    if(token)auth.sessions.delete(token);
    res.setHeader('Set-Cookie',auth.cookie+'=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    return json(200,{ok:true});
  }
  if(path==='/login'&&req.method==='POST'){
    const now=Date.now();
    if(auth.lockedUntil>now)return json(429,{error:'连续输错，请 '+Math.ceil((auth.lockedUntil-now)/1000)+' 秒后再试'});
    const {user,key,role:wanted}=await payload(req,origin,4000);
    if(!Object.keys(readOperators(auth.file)).length)return json(503,{error:'这台电脑上还没有账号，请点下方「注册账号」。',setup:true});
    const name=verifyOperator(auth.file,user,key);
    if(!name)return failed(auth,now,json,'账号或口令不对');
    auth.failures=0;
    const role=roleOf(readOperators(auth.file)[name]);
    // 登录卡片上选了管理员或操作员：要和账号的角色一致
    if(wanted!==undefined&&wanted!==role)return json(403,{error:'这个账号是'+ROLES[role]+'，请切换到「'+ROLES[role]+'」再登录。',role});
    startSession(res,auth,name);
    return json(200,{user:name,role,roleName:ROLES[role]});
  }
  if(path==='/register'&&req.method==='POST'){
    const now=Date.now();
    if(auth.lockedUntil>now)return json(429,{error:'连续输错，请 '+Math.ceil((auth.lockedUntil-now)/1000)+' 秒后再试'});
    const {code,user,key,role}=await payload(req,origin,4000);
    let made;
    try{made=register(auth.file,{code,name:user,key,role},now);}
    catch(error){return /邀请码不对/.test(error.message)?failed(auth,now,json,error.message):json(400,{error:error.message});}
    auth.failures=0;
    startSession(res,auth,made.user);
    return json(200,{user:made.user,role:made.role,roleName:ROLES[made.role]});
  }
  return json(405,{error:'请求无效'});
}
// 账号管理（只有管理员能进来，见 forbidden）：只管自己邀请来的操作员
async function handleAccounts(req,res,{origin,auth,me},path,json){
  const list=()=>({me,perms:PERMS,...listAccounts(auth.file,me)});
  if(path==='/accounts'&&req.method==='GET')return json(200,list());
  if(req.method!=='POST')return json(405,{error:'请求无效'});
  const input=await payload(req,origin);
  try{
    if(path==='/accounts/invites'){const invite=createInvite(auth.file,me);return json(200,{invite,...list()});}
    if(path==='/accounts/invites/revoke'){revokeInvite(auth.file,me,input.id);return json(200,list());}
    if(path==='/accounts/perms'){setPerms(auth.file,me,input.user,input.perms);return json(200,list());}
    if(path==='/accounts/remove'){removeManaged(auth.file,me,input.user);return json(200,list());}
  }catch(error){return json(400,{error:error.message});}
  return json(404,{error:'不存在'});
}
function snapshot(job) {
  const {id,status,detail,choices}=job;
  // Expose only counters from observed events, never model content, tool arguments or settings.
  const activity={...job.activity};
  if(status==='review')activity.remainingSeconds=Math.max(0,Math.ceil((job.reviewUntil-Date.now())/1000));
  const result={id,status,detail,activity};
  if(job.flow)result.flow=job.flow;
  if(job.trial){
    result.trial=job.trial;
    result.trialRemainingMs=Math.max(0,job.until-Date.now());
  }
  if(status==='not_calculated'&&job.question)result.question=job.question;
  if(status==='review'&&choices?.length>1)result.choices=choices;
  return result;
}
// 两个试算入口共用同一条出单路径。浏览器只携带本次试算编号，不能改写运价卡、货量或核对版本。
const trialLifetime=30*60*1000;
const reviewLifetime=3*60*1000;
// Laptop sleep can pause timers. Check wall time as well as the original
// monotonic timers, especially when the user returns to an old browser tab.
function expireReview(job) {
  if(job.status==='review'&&Date.now()>=job.reviewUntil)job.decide('timed-out');
}
function rememberTrial(trials,owner,{book,card,shipment,date},result,flow) {
  if(result.status!=='ok'||!result.lines?.length||result.pending_lines?.some(p=>p.kind==='freight'))return;
  const id=randomUUID();
  const source={book,card,shipment,date,review_id:result.review_id};
  if(flow)source.flow=flow;
  trials.set(id,{owner,source,previews:new Set(),until:Date.now()+trialLifetime});
  setTimeout(()=>trials.delete(id),trialLifetime).unref();
  return {id,book};
}
async function processInquiry(job,prompt,jobs,rateDb,trials,config) {
  const approval={request:({reason,signal,choices})=>new Promise(resolve=>{
    job.status='review';
    job.reviewUntil=Date.now()+reviewLifetime;
    job.detail=reason;
    job.choices=Array.isArray(choices)?choices:[];
    const finish=decision=>{
      const outcome=decision?.outcome??decision;
      job.activity.decision=outcome==='allowed-once'?'approved':outcome==='timed-out'?'expired':'rejected';
      signal.removeEventListener('abort',expire);
      delete job.decide;
      delete job.reviewUntil;
      delete job.choices;
      job.status='running';
      job.detail='正在处理决定';
      resolve(decision);
    };
    const expire=()=>finish('timed-out');
    job.decide=finish;
    if(signal.aborted) expire();
    else signal.addEventListener('abort',expire,{once:true});
  })};
  try {
    const r=await runRateInquiry({prompt,rateDb,approval,config,onEvent:({type,name,result})=>{
      if(job.status!=='running')return;
      if(type==='model_response')job.activity.responses++;
      if(type==='tool_call'&&name==='rate_cards_find')job.detail='正在查找已确认的运价卡…';
      if(type==='tool_result'&&name==='rate_cards_find'&&Array.isArray(result?.cards)){
        job.activity.searches++;
        job.activity.lastMatches=result.cards.length;
        job.detail='已查运价库，正在核对询价条件…';
      }
      if(type==='tool_call'&&name==='rate_quote'){
        job.activity.requests++;
        job.detail='正在核对运价卡与货量，尚未试算…';
      }
    }});
    const receipt=r.status==='quoted'?rateQuoteReceipt(r.quote):null;
    if(job.flow){
      const status=receipt?.ok?'done':receipt||r.status==='not_calculated'?'not_calculated':'error';
      let facts;
      if(receipt?.ok){
        const {card,shipment}=r.quote;
        const {weight_kg,volume_m3,pieces,destination_country,category}=shipment;
        facts={book:card.book,card:card.card,mode:card.mode_label,weight_kg,volume_m3,pieces,destination_country,category};
      }
      const saved=await rateStore({op:'shipment_result',flow:job.flow,by:job.by,status,activity:job.activity,facts},rateDb);
      if(saved.http_status!==200){job.status='error';job.detail=saved.body.error;return;}
    }
    if(receipt) {
      job.status=receipt.ok?'done':'not_calculated';
      job.detail=receipt.ok?receipt.text:'本次未试算。\n'+receipt.text;
      if(receipt.ok){
        const {card,shipment,date,result}=r.quote;
        job.trial=rememberTrial(trials,job.owner,{book:card.book,card:card.card,shipment,date},result,job.flow);
      }
    } else if(r.status==='not_calculated') {
      job.status='not_calculated';
      job.detail=r.reason;
      if(r.question)job.question=r.question;
    } else {
      job.status='error';
      job.detail=r.reason||inquiryRetryMessage;
    }
  } catch {
    job.status='error';
    job.detail=inquiryRetryMessage;
  }
  finally {
    job.until=trials.get(job.trial?.id)?.until??(Date.now()+trialLifetime);
    setTimeout(()=>jobs.delete(job.id),trialLifetime).unref();
  }
}
async function payload(req,origin,limit=40000) {
  if(req.headers.origin!==origin || req.headers['content-type']!=='application/json') throw Error('请求来源无效');
  let size=0;const chunks=[];
  for await (const chunk of req) {size+=chunk.length;if(size>limit)throw Error('请求过长');chunks.push(chunk);}
  return JSON.parse(Buffer.concat(chunks).toString());
}
// 货箱监控：读改写都排队，后台轮询和页面操作不会互相覆盖
function createWatcher(file,getSource){
  let chain=Promise.resolve();
  const run=fn=>{const next=chain.then(()=>fn(readWatchStore(file)));chain=next.catch(()=>{});return next;};
  return {
    file,run,
    async checkAll(){
      const source=getSource();
      if(!source)return 0;
      return run(async store=>{
        let added=0;
        for(const watch of store.watches.filter(w=>w.status==='active'))added+=await checkWatch(store,watch,source);
        writeWatchStore(file,store);
        return added;
      });
    },
  };
}
function watchView(store,quoteViewer){
  const reports=reportsForView(store.watches,store.reports.slice(-200).reverse());
  return {watches:store.watches.slice().reverse().map(w=>publicWatch(w,store.reports,quoteViewer)),reports,
    unread:store.reports.filter(r=>!r.read).length,alerts:store.reports.filter(r=>!r.read&&r.kind==='exception').length};
}
async function handleWatch(req,res,{origin,watcher,getSource,who},json){
  const user=who?.name;
  // Shared monitoring never exposes another operator's private quotation link.
  const view=store=>watchView(store,who?.role==='admin'||(who?.perms.includes('quotes')&&who.perms.includes('watch'))?user:null);
  const path=new URL(req.url,origin).pathname;
  // 读不排队：写入是整文件替换（先写临时文件再改名），读到的总是完整的一版，慢的数据源不会卡住页面
  if(path==='/watches/summary'&&req.method==='GET'){
    const store=readWatchStore(watcher.file);
    return json(200,{alerts:store.reports.filter(r=>!r.read&&r.kind==='exception').length,active:store.watches.filter(w=>w.status==='active').length});
  }
  if(path==='/watches'&&req.method==='GET'){
    const store=readWatchStore(watcher.file);
    return json(200,{enabled:Boolean(getSource()),...view(store)});
  }
  if(req.method!=='POST')return json(405,{error:'请求无效'});
  const input=await payload(req,origin);
  if(path==='/watches'){
    const source=getSource();
    if(!source)return json(503,{error:'箱货跟踪尚未接入数据来源，不能开始监控。'});
    const store=await watcher.run(async store=>{
      const watch=newWatch({...input,by:user||''});
      if(source.shipmentReplay&&/^DEMO-BR-[0-9A-F]{10}$/.test(watch.bill))
        throw Error('这是同票演示的专属提单，请在「同票跟进」中发起监控。');
      if(store.watches.some(w=>w.bill===watch.bill&&w.status==='active'))throw Error('这票已经在监控中');
      store.watches.push(watch);
      await checkWatch(store,watch,source);
      writeWatchStore(watcher.file,store);
      return store;
    });
    return json(201,view(store));
  }
  if(path==='/watches/check'){
    await watcher.checkAll();
    return json(200,view(await watcher.run(async s=>s)));
  }
  const stop=/^\/watches\/([0-9a-f-]{36})\/stop$/.exec(path);
  if(stop){
    const store=await watcher.run(async store=>{
      const watch=store.watches.find(w=>w.id===stop[1]);
      if(!watch)throw Error('没有这条监控');
      if(watch.status==='active')watch.status='stopped';
      writeWatchStore(watcher.file,store);
      return store;
    });
    return json(200,view(store));
  }
  if(path==='/reports/read'){
    const ids=Array.isArray(input.ids)?new Set(input.ids):null;
    const store=await watcher.run(async store=>{
      for(const r of store.reports)if(input.all===true||ids?.has(r.id))r.read=true;
      writeWatchStore(watcher.file,store);
      return store;
    });
    return json(200,view(store));
  }
  return json(404,{error:'不存在'});
}
async function handleRequest(req,res,{origin,trackingSource:fixedSource,trackingFile,jobs,trials,rateDb,auth,watcher,archiveDir,localMode,oceanDemo}) {
  if(localMode)res.setHeader('Content-Security-Policy',"connect-src 'self'; form-action 'self'; object-src 'none'; base-uri 'self'");
  const json=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  try {
    if('http://'+req.headers.host!==origin)return json(403,{error:'仅本机使用'});
    const url=new URL(req.url,origin);
    const path=url.pathname;
    if(req.method==='GET'&&publicAssets.has(path)){
      const body=await readFile(new URL('../../frontend/workbench/dist'+path,import.meta.url));
      res.writeHead(200,{'Content-Type':publicAssets.get(path)+'; charset=utf-8','Cache-Control':'no-store'});
      return res.end(body);
    }
    const who=currentUser(req,auth);
    const user=who?.name;
    const owner=auth?.sessions.get(cookies(req)[auth.cookie]);
    if(auth){
      if(path==='/auth-status'&&req.method==='GET')return json(200,{hasUsers:Object.keys(readOperators(auth.file)).length>0,signedIn:Boolean(who)});
      if(path==='/login'||path==='/logout'||path==='/register'){
        if(req.method==='POST')return await handleLogin(req,res,{origin,auth},json);
        if((path==='/login'||path==='/register')&&req.method==='GET'){
          if(user){res.writeHead(302,{Location:'/'});return res.end();}
          let page=await readFile(new URL('../../frontend/workbench/dist/login.html',import.meta.url),'utf8');
          if(localMode==='demo'&&auth.demoLogin){
            const preset=auth.demoLogin.admin?'<meta name="demo-admin" content="'+escapeAttr(auth.demoLogin.admin)+'">':'';
            page=page.replace('</head>','<meta name="local-mode" content="demo">'+preset+'</head>');
          }
          res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(page);
        }
        return json(405,{error:'请求无效'});
      }
      if(!user){
        const file=path==='/'?'index.html':path.slice(1);
        if(req.method==='GET'&&(file.endsWith('.html')||path==='/training')){
          // Remember only the opaque shipment number, never an arbitrary redirect URL or a form.
          const ticket=path==='/shipments.html'?url.searchParams.get('id'):null;
          const back=/^FP-\d{8}-[0-9A-F]{10}$/.test(ticket)?'#shipment='+ticket:'';
          res.writeHead(302,{Location:'/login'+back});
          return res.end();
        }
        return json(401,{error:'请先登录'});
      }
      if(path==='/accounts.html'&&who.role!=='admin'){res.writeHead(302,{Location:'/'});return res.end();}
      const denied=forbidden(who,req.method,path);
      if(denied)return json(403,{error:denied});
      if(path==='/me'&&req.method==='GET')return json(200,{user:who.name,role:who.role,roleName:ROLES[who.role],perms:who.perms});
      if(path==='/accounts'||path.startsWith('/accounts/'))return await handleAccounts(req,res,{origin,auth,me:who.name},path,json);
    }
    if(oceanDemo && (path==='/ocean-demo' || path==='/ocean-demo.html')){
      if(path==='/ocean-demo.html' && req.method==='GET'){
        const page=await oceanDemo.page({canWatch:who.role==='admin'||who.perms.includes('watch')});
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY'});
        return res.end(page);
      }
      if(path==='/ocean-demo' && req.method==='POST'){
        const action=await payload(req,origin,200);
        try{return json(200,await oceanDemo.query(action));}
        catch(error){return json(502,{error:error.message});}
      }
      return json(405,{error:'请求无效'});
    }
    // A source passed at startup wins; otherwise the one saved on the tracking page is read,
    // only by the tracking routes, so a damaged settings file cannot take down other pages.
    const currentTracking=()=>fixedSource ?? (trackingFile ? sourceFor(readTracking(trackingFile)) : undefined);
    const editableTracking=!fixedSource && Boolean(trackingFile);
    if(path==='/shipments'||path.startsWith('/shipments/')){
      const demo=localMode==='demo'&&fixedSource?.shipmentReplay===true?fixedSource:null;
      return await handleShipment(req,{path,user,who,origin,payload,rateDb,watcher,demo},json);
    }
    // 案例存档：页面每次保存后交一份，浏览器里没有记录时取回（见 case-archive.mjs）。一家公司共用一份。
    if(path==='/case-archive'){
      if(!archiveDir)return json(404,{error:'本次启动未开放案例存档'});
      if(req.method==='GET'){const saved=readArchive(archiveDir);return saved?json(200,saved):json(404,{error:'还没有存档'});}
      if(req.method==='POST'){
        const {text,base}=await payload(req,origin,ARCHIVE_MAX+1000);
        try{return json(200,writeArchive(archiveDir,text,base));}
        catch(error){if(error instanceof ArchiveConflict)return json(409,{error:error.message,version:error.version});throw error;}
      }
      return json(405,{error:'请求无效'});
    }
    if(path==='/watches'||path.startsWith('/watches/')||path==='/reports/read'){
      if(!watcher)return json(404,{error:'本次启动未开放货箱监控'});
      return await handleWatch(req,res,{origin,watcher,getSource:currentTracking,who},json);
    }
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
    const rateBook=/^\/rate-books(?:\/(\d{1,9})(?:\/(reviews|quote|quote-sheet))?)?$/.exec(path);
    if(rateBook){
      const [,number,action]=rateBook;
      let request,trial;
      if(req.method==='GET' && !number && !action)request={op:'list'};
      else if(req.method==='GET' && number && !action)request={op:'show',book:Number(number)};
      else if(req.method==='POST' && number && action==='reviews')request={...await payload(req,origin,200000),op:'review',book:Number(number),...(user?{by:user}:{})};
      else if(req.method==='POST' && number && action==='quote'){
        request={...await payload(req,origin),op:'quote',book:Number(number)};
        request.date ||= new Date().toLocaleDateString('sv-SE');
      }
      else if(req.method==='POST' && number && action==='quote-sheet'){
        const input=await payload(req,origin,20000);
        trial=trials.get(input.trialId);
        if(trial&&Date.now()>=trial.until){
          trials.delete(input.trialId);
          trial=undefined;
        }
        if(!trial||trial.owner!==owner||trial.source.book!==Number(number))
          return json(409,{error:'本次试算已失效，请用原登录会话重新试算。'});
        if(input.export){
          if(!trial.previews.has(input.export))return json(409,{error:'请核对当前试算并重新生成预览。'});
          if('decision' in input && 'validate_only' in input)return json(400,{error:'确认和导出需要分开操作。'});
          request={op:'quote_sheet',book:Number(number),export:input.export,by:user,
            ...('decision' in input?{decision:input.decision}:{validate_only:input.validate_only===true})};
        }else{
          if(input.inspect===true){
            // The client may show a countdown, but only this server can
            // decide whether a preview, decision or export is still valid.
            res.setHeader('X-Trial-Remaining-Ms',String(Math.max(0,trial.until-Date.now())));
            return json(200,trial.source);
          }
          if(Object.keys(input).some(k=>k!=='trialId'&&k!=='sheet'&&!(trial.source.flow&&k==='previousNumber')))
            return json(400,{error:'修改货物或运价卡后请重新试算。'});
          // A second window must not silently replace a newer or approved preview.
          if(trial.source.flow&&(input.previousNumber??null)!==trial.source.flow.number)
            return json(409,{error:'本票已有更新，请刷新并核对最新报价后再操作。'});
          request={...trial.source,sheet:input.sheet,op:'quote_sheet',require_decision:true,...(user?{by:user}:{})};
        }
      }
      else return json(405,{error:'请求无效'});
      const answer=await rateStore(request,rateDb);
      if(trial&&answer.http_status===200&&!request.export){
        trial.previews.add(answer.body.sheet.number);
        if(answer.body.flow)Object.assign(trial.source.flow,answer.body.flow);
      }
      if(action==='quote'&&answer.http_status===200){
        answer.body.trial=rememberTrial(trials,owner,request,answer.body);
      }
      if(action==='quote-sheet'&&answer.http_status===200&&answer.body.xlsx){
        res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="'+answer.body.sheet.number+'.xlsx"','Cache-Control':'no-store'});
        return res.end(Buffer.from(answer.body.xlsx,'base64'));
      }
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
      const config=settings();
      if(config.mode!=='local')return json(409,{code:'LOCAL_ONLY',error:'此入口只用本地模型。请手工填写或切换至本地模型。'});
      return json(200,await caseIntake(prompt,config));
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
      const {prompt,consentId,flow}=await payload(req,origin);
      if(typeof prompt!=='string'||!prompt.trim()||prompt.length>8000)return json(400,{error:'请输入有效询价'});
      for(const active of jobs.values())expireReview(active);
      if([...jobs.values()].some(j=>['running','review'].includes(j.status)))return json(409,{error:'请先完成当前询价'});
      // Pin the destination for the whole run. Only a digest and a one-use handle
      // survive between presenting the notice and the operator's explicit action.
      const config=settings();
      const pending=owner?.pendingConsent;
      if(owner)delete owner.pendingConsent;
      if(config.mode==='external'){
        if(!owner)return json(403,{error:'使用外部模型前请先登录。'});
        const digest=createHash('sha256').update(JSON.stringify([prompt,config])).digest('hex');
        if(!pending||pending.id!==consentId||pending.digest!==digest||pending.until<=Date.now()){
          const id=randomUUID();
          owner.pendingConsent={id,digest,until:Date.now()+180000};
          return json(428,{error:'请核对本次询价的外部接收方，尚未发送。',consentId:id,baseUrl:config.baseUrl,model:config.model});
        }
      }else if(consentId){
        return json(409,{error:'模型已切换为本地，请重新开始询价。'});
      }
      const job={id:randomUUID(),owner,prompt,status:'running',detail:'正在核对询价与运价库',
        activity:{responses:0,searches:0,requests:0,decision:'none'}};
      if(flow!==undefined){
        if(!user)return json(401,{error:'请先登录'});
        jobs.set(job.id,job);
        try{
          const open=await rateStore({op:'shipment_open',by:user,flow},rateDb);
          if(open.http_status!==200)return json(open.http_status,open.body);
          job.flow=open.body;
          job.by=user;
        }finally{
          if(!job.flow)jobs.delete(job.id);
        }
      }
      jobs.set(job.id,job);void processInquiry(job,prompt,jobs,rateDb,trials,config);return json(202,snapshot(job));
    }
    if(path.startsWith('/inquiries/')){
      const job=jobs.get(path.slice('/inquiries/'.length));
      if(job?.until&&Date.now()>=job.until){
        jobs.delete(job.id);
        return json(404,{error:'询价不存在或已过期'});
      }
      if(!job||job.owner!==owner)return json(404,{error:'询价不存在或已过期'});
      expireReview(job);
      if(req.method==='POST'){
        const {decision,card}=await payload(req,origin);
        expireReview(job);
        if(!job.decide||!['approve','reject'].includes(decision))return json(409,{error:'当前无法确认'});
        if(card!==undefined&&(decision!=='approve'||!job.choices?.some(c=>c.key===card)))return json(409,{error:'所选运价卡不在候选里'});
        job.decide(decision==='approve'?(card?{outcome:'allowed-once',choice:card}:'allowed-once'):'denied');
      }else if(req.method!=='GET')return json(405,{error:'请求无效'});
      const result=snapshot(job);
      if(req.method==='GET' && url.searchParams.get('include')==='prompt')result.prompt=job.prompt;
      return json(200,result);
    }
    const file=path==='/'?'index.html':path.slice(1);
    if(req.method!=='GET'||!files.has(file)||file==='login.html')return json(404,{error:'不存在'});
    let body=await readFile(new URL('../../frontend/workbench/dist/'+file,import.meta.url),'utf8');
    if(localMode&&file.endsWith('.html'))body=body.replace('</head>','<meta name="local-mode" content="'+localMode+'"></head>');
    const trackingSource=file==='tracking.html' ? currentTracking() : undefined;
    if(trackingSource) {
      const example=trackingSource.exampleBill&&(trackingSource===demoTrackingSource||trackingSource.watchBills) ? ' data-demo-bill="'+trackingSource.exampleBill+'"'+(trackingSource.watchBills?' data-watch-bills="'+trackingSource.watchBills.join(' ')+'"':'') : '';
      body=body.replace('</head>','<meta name="container-tracking" content="enabled"'+example+'></head>');
    }
    if(file==='tracking.html' && oceanDemo)body=body.replace('</h1>','</h1><p class="spaced"><a href="ocean-demo.html">上海 → 新加坡 → 那瓦舍瓦 · 箱货中转与延误演示</a>（合成回放 / HaulSense 测试）</p>');
    if(file==='tracking.html' && watcher)body=body.replace('</head>','<meta name="shipment-watch" content="enabled"></head>');
    if(file==='tracking.html' && editableTracking && (!who||who.role==='admin'))body=body.replace('</head>','<meta name="tracking-settings" content="enabled"></head>');
    if(who&&file.endsWith('.html'))body=body.replace('</head>','<meta name="workbench-user" content="'+escapeAttr(who.name)+'"><meta name="workbench-role" content="'+who.role+'"></head>');
    if(file==='index.html'&&who&&(who.role==='admin'||who.perms.includes('quotes')))
      body=body.replace('</head>','<meta name="shipment-register" content="enabled"></head>');
    if(file==='index.html')body=body.replace('</head>','<meta name="local-inquiries" content="enabled"><script type="module" src="inquiry-panel.js"></script></head>');
    res.writeHead(200,{'Content-Type':files.get(file)+'; charset=utf-8','Cache-Control':'no-store'});res.end(body);
  }catch(error){if(!res.destroyed)json(error instanceof TrackingSourceError ? 502 : 400,{error:error.message});}
}

// operatorsFile：给了就要求登录（命令行入口都会给）；不给只用于测试。
// archiveDir：给了就把页面交来的案例记录存到这个目录（命令行入口都会给）。
// watchFile：给了就开放货箱监控，并每隔 watchSeconds 秒查一遍监控中的提单。
export function startWorkbench({oceanDemo, trackingSource, trackingFile, rateDb, operatorsFile, demoLogin, watchFile, archiveDir, watchSeconds=Number(process.env.FREIGHT_WATCH_MINUTES || 30)*60, port=Number(process.env.FREIGHT_PORT || 4178)}={}) {
  if (trackingSource != null && typeof trackingSource.searchByBill !== 'function') {
    throw TypeError('箱货跟踪来源配置无效。');
  }
  const jobs=new Map();
  const trials=new Map();
  let origin;
  const auth=operatorsFile?{file:operatorsFile,demoLogin,sessions:new Map(),failures:0,lockedUntil:0,cookie:'fp_session'}:undefined;
  const getSource=()=>trackingSource ?? (trackingFile ? sourceFor(readTracking(trackingFile)) : undefined);
  const watcher=watchFile?createWatcher(watchFile,getSource):undefined;
  const localMode=process.env.FREIGHT_MODEL_LOCAL_ONLY==='1' && !trackingFile ? (trackingSource?'demo':'pilot') : '';
  if(oceanDemo && (localMode!=='demo'||!auth))throw Error('箱货演示仅限登录后的合成工作台。');
  const server=createServer((req,res)=>handleRequest(req,res,{origin,trackingSource,trackingFile,jobs,trials,rateDb,auth,watcher,archiveDir,localMode,oceanDemo}));
  if(watcher&&watchSeconds>0){
    const timer=setInterval(()=>watcher.checkAll().catch(()=>{}),watchSeconds*1000);
    timer.unref();
    server.once('close',()=>clearInterval(timer));
  }
  server.watcher=watcher;
  return server.listen(port,'127.0.0.1',()=>{
    origin='http://127.0.0.1:'+server.address().port;
    // 同一台机器上不同端口的工作台（真实 / 演示）各用各的登录
    if(auth)auth.cookie='fp_session_'+server.address().port;
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  // 仅替换跟踪来源会让合成监控读写日常工作台。演示必须由 demo.mjs 先隔离全部数据。
  if(process.argv.slice(2).some(arg=>arg==='--tracking-demo'||arg.startsWith('--tracking-demo='))){
    console.error('旧启动参数 --tracking-demo 已停用。请运行 npm run workbench:demo，使用独立的合成演示目录。');
    process.exit(2);
  }
  const pilot=process.argv.slice(2).includes('--local-pilot');
  if(pilot){
    process.env.FREIGHT_MODEL_LOCAL_ONLY='1';
    process.env.FREIGHT_MODEL_FILE=process.env.FREIGHT_PILOT_MODEL_FILE||join(homedir(),'.freightpilot','pilot-model.json');
    process.env.FREIGHT_PORT||='4189';
  }
  const server=startWorkbench({trackingFile:pilot?undefined:defaultTrackingFile,
    operatorsFile:process.env.FREIGHT_OPERATORS||defaultOperatorsFile,
    watchFile:pilot?undefined:process.env.FREIGHT_WATCH_FILE||defaultWatchFile,
    archiveDir:process.env.FREIGHT_CASE_ARCHIVE||defaultArchiveDir});
  server.once('listening',()=>console.log((pilot?'本机试点 · 已关闭外部模型、联网跟踪和汇率查询':'工作台')+' http://127.0.0.1:'+server.address().port));
}
