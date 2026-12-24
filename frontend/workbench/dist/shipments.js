// No customer text in URLs, browser storage or HTML strings. The service owns
// every transition. A GET (including refresh or back) never places an order.
const root=document.querySelector('#ship-root');
const status=document.querySelector('#ship-status');
const refresh=document.querySelector('#ship-refresh');
const id=new URL(location.href).searchParams.get('id');
const api='/shipments'+(id?'/'+encodeURIComponent(id):'');
const demo=document.querySelector('meta[name="local-mode"]')?.content==='demo';
document.querySelector('#ship-home').hidden=!id;
let last,loading=false,ended=false,timer,search='';

function el(tag,text,cls){
  const node=document.createElement(tag);
  if(text!=null)node.textContent=text;
  if(cls)node.className=cls;
  return node;
}
function raw(node){node.translate=false;return node;}
function group(cls,...children){
  const div=el('div',null,cls);
  div.append(...children.filter(Boolean));
  return div;
}
function link(text,href,cls){
  const a=el('a',text,cls);
  a.href=href;
  return a;
}
const tiny=text=>el('p',text,'ship-note');
const badge=(text,tone='')=>el('span',text,'ship-pill '+tone);
const date=value=>value?new Date(value).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}):'待更新';
const join=values=>values.filter(Boolean).join(' · ');
// 人名、客户名、文件名按原样显示。它们和界面文字同在一行时各占一个节点，切换语言只翻译界面文字。
const asIs=text=>text&&raw(el('span',text));
function fill(node,...parts){
  parts.filter(Boolean).forEach((part,i)=>{if(i)node.append(' · ');node.append(part);});
  return node;
}
const totals=q=>Object.entries(q.totals).map(([currency,n])=>currency+' '+n).join('  ·  ');
const cargo=c=>join([c.pieces&&c.pieces+' 件',c.volume_m3&&c.volume_m3+' m³',c.weight_kg&&c.weight_kg+' kg']);
const route=r=>r?join([r.country,r.mode,r.transit]):'待确认线路';
const decision={approve:'已批准',reject:'已拒绝'};
function stage(item){
  if(item.tracking)return {active:'监控中',done:'监控完成',stopped:'监控停止'}[item.tracking.status];
  if(item.ordered)return '已下单';
  if(item.decision==='approve')return '待客户确认';
  if(item.decision==='reject')return '报价已拒绝';
  return item.number?'待审核':'待报价';
}

function list(data){
  const title=el('h1','同票跟进');
  const filter=el('input');
  filter.type='search';
  filter.placeholder='搜索业务编号、客户、报价单号或提单号';
  filter.setAttribute('aria-label',filter.placeholder);
  filter.value=search;
  const items=group('ship-list');
  function draw(){
    search=filter.value;
    const needle=search.trim().toLowerCase();
    const matches=data.items.filter(i=>[i.id,i.number,i.customer,i.tracking?.bill,i.route?.country].some(v=>v?.toLowerCase().includes(needle)));
    items.replaceChildren(...matches.map(i=>{
      const a=link('', 'shipments.html?id='+encodeURIComponent(i.id),'ship-row');
      a.append(group('',i.customer?raw(el('strong',i.customer)):el('strong','询价第 '+i.revision+' 版'),el('span',i.id,'ship-code')),
        group('',el('span',route(i.route)),tiny(join([i.number,i.tracking?.bill])||date(i.opened))),
        badge(stage(i),i.decision==='reject'?'warn':i.ordered?'ok':''),el('span','→'));
      return a;
    }));
    if(!matches.length)items.append(tiny(data.items.length?'没有匹配的记录。':'还没有模型询价。点击右上角「模型询价」开始，提交后会自动分配业务编号。'));
  }
  filter.addEventListener('input',draw);
  draw();
  root.replaceChildren(title,tiny('仅显示当前账号的模型询价。订单沿用业务编号，保留各版报价和客户确认。'),filter,items);
  if(data.warning)status.textContent=data.warning;
}

function steps(data,q){
  const labels=['询价','报价审核','客户确认与下单','提单跟踪'];
  const done=[!!q||data.inquiries[0].status==='done',q?.decision==='approve'&&!data.blocked,!!data.order,data.watch?.status==='done'];
  const next=done.findIndex(v=>!v);
  const bar=el('ol',null,'ship-steps');
  labels.forEach((label,i)=>{
    const li=el('li',null,done[i]?'complete':i===next?'current':'');
    if(i===next)li.setAttribute('aria-current','step');
    li.append(el('b',done[i]?'✓':i+1),el('span',label));
    bar.append(li);
  });
  return bar;
}

function provenance(s){
  return join(['运价确认 #'+s.reviewId,'原表 SHA-256 '+s.sha256]);
}

function quoteSummary(q){
  const source=q.source;
  const card=group('ship-block',group('ship-line',el('h2','客户报价'),badge(decision[q.decision]||'待审核',q.decision==='approve'?'ok':'warn')),
    el('strong',totals(q),'ship-amount'),tiny(join([q.number,'有效至 '+q.validUntil,q.notice])));
  for(const line of q.lines)card.append(group('ship-line ship-fee',raw(el('span',line.name)),el('b',line.currency+' '+line.amount)));
  if(q.pending.length)card.append(fill(tiny(),'待核费用',asIs(q.pending.map(p=>p.name).join('、'))));
  const details=el('details');
  details.append(el('summary','查看运价依据与条款'),tiny('运价簿 '+source.book+' · '+source.card),
    raw(tiny(join([source.file,...source.cells.map(c=>c.sheet+'!'+c.cell)]))),tiny(provenance(source)),...q.terms.map(term=>raw(tiny(term))));
  card.append(details);
  if(q.reviewedAt)card.append(fill(tiny(),asIs(q.reviewedBy),date(q.reviewedAt),decision[q.decision]));
  return card;
}

function check(label){
  const line=el('label',null,'ship-check');
  const input=el('input');
  input.type='checkbox';
  input.required=true;
  line.append(input,el('span',label));
  return line;
}

function actionForm(buttonText,action,number,field,checkText){
  const form=el('form',null,'ship-form');
  const checkbox=check(checkText);
  const submit=el('button',buttonText,'primary');
  submit.type='submit';
  const input=field.querySelector('input');
  const error=el('span','','ship-error');
  error.setAttribute('role','alert');
  form.append(field,checkbox,submit,error);
  form.addEventListener('submit',async e=>{
    e.preventDefault();
    if(loading||ended||!form.isConnected)return;
    if(!input.value.trim()){error.textContent='请先填写'+input.getAttribute('aria-label')+'。';input.focus();return;}
    const confirmed=checkbox.querySelector('input').checked;
    const payload=action==='order'?{number,confirmed,confirmation:input.value.trim()}:{number,shipped:confirmed,bill:input.value.trim()};
    error.textContent='';
    submit.disabled=true;
    await load(action,payload,error);
    submit.disabled=false;
  });
  return form;
}

function inputField(label,name,placeholder,size){
  const field=el('label',label);
  const input=el('input');
  input.name=name;
  input.autocomplete='off';
  input.setAttribute('autocorrect','off');
  input.setAttribute('autocapitalize','none');
  input.spellcheck=false;
  input.required=true;
  input.placeholder=placeholder;
  input.maxLength=size;
  input.setAttribute('aria-label',label);
  field.append(input);
  return field;
}

function nextAction(data,q){
  const box=group('ship-block ship-next');
  const revise=link('用同一编号重新询价 →','index.html?revise='+encodeURIComponent(data.id));
  if(!data.order){
    if(q?.decision==='approve'&&!data.blocked){
      const field=inputField('客户确认凭据编号','confirmation',demo?'例如 DEMO-ACK-01':'仅填回执编号，请勿粘贴客户原文',120);
      box.append(el('h2','登记客户确认'),tiny('内部批准后仍需客户确认。登记只生成本机订单，不会订舱或外发。'),
        actionForm('确认并创建订单','order',q.number,field,'我已核实客户同意 '+q.number+' 的金额、货量与条款。'));
    }else{
      box.append(el('h2',data.blocked?'暂不能下单':q?.decision==='reject'?'本版已拒绝':q?'等待人工审核':'等待生成报价'),
        tiny(data.blocked||(q?'请在报价单页面核对或重新生成预览。':'请在原询价窗口完成试算，再生成客户报价单。')));
      let trial;
      try{trial=JSON.parse(sessionStorage.getItem('freightpilot.quoteTrial'));}catch{}
      if(trial?.shipmentId===data.id&&trial.revision===data.revision)box.append(link('返回本次报价单 →','quote-sheet.html'));
    }
    box.append(revise);
    return box;
  }
  const o=data.order;
  box.append(group('ship-line',el('h2','订单已创建'),badge('已锁定','ok')),
    fill(tiny(),'客户确认凭据',asIs(o.confirmation)),fill(tiny(),asIs(o.by),date(o.at),o.number));
  if(data.unavailable)box.append(tiny(data.unavailable));
  else if(!data.watch){
    const field=inputField('提单号','bill','已在箱货跟踪中监控的提单号',64);
    if(data.demoBill){
      const input=field.querySelector('input');
      input.value=data.demoBill;
      input.readOnly=true;
      box.append(tiny('本票专用合成提单，宁波经新加坡至桑托斯。仅在本机回放，不会联系船公司。'));
    }else box.append(tiny('关联本人名下已查到、客户同名的海运提单。不会新建外部查询。'));
    box.append(actionForm(data.demoBill?'启动本票物流回放':'关联提单监控','watch',o.number,field,
      data.demoBill?'模拟已发货，开始跟踪本票。':'已核对发货记录、线路、客户及提单号，确认关联。'));
  }else box.append(tiny(join(['提单 '+data.watch.bill,data.watch.stageLabel])));
  return box;
}

function monitoring(data){
  const w=data.watch;
  const section=group('ship-block ship-monitor',group('ship-line',el('h2','提单跟踪'),
    badge(join([data.synthetic?'合成回放':'',stage({tracking:w})]),w.status==='stopped'?'warn':'ok')),
    el('strong',w.bill,'ship-code'),data.synthetic&&tiny('已加速回放。船期使用模拟日期，检查时间按本机记录。'),el('h3',join([w.loadingPort,...w.transshipments.map(t=>t.port),w.dischargePort]).replaceAll(' · ',' → ')),
    tiny(join([w.vessel,w.voyage,...w.containers.map(c=>c.number)])),
    group('ship-line ship-position',el('b',w.stageLabel||'待查询'),el('span',(w.ata?'实际到港 ':'预计到港 ')+date(w.ata||w.eta))));
  if(data.interrupted)section.append(el('p','当前查询中断，下方保留上次成功快照。','notice'));
  const alerts=data.reports.filter(r=>r.kind==='exception');
  const alert=alerts.find(r=>r.current)||alerts[0];
  if(alert){
    const current=alert.current;
    const block=group('ship-alert',el('b',(current?'异常预警 · ':'历史预警 · ')+alert.title),el('p',alert.detail));
    if(current){
      for(const action of alert.actions)block.append(tiny(action));
      if(alert.customerDraft)block.append(el('strong','给客户的说明草稿 · 未发送'),raw(el('p',alert.customerDraft)));
    }
    section.append(block);
  }
  const feed=el('details');
  feed.append(el('summary','监控记录 '+data.reports.length+' 条 · 含 '+alerts.length+' 条预警'));
  for(const r of data.reports){
    feed.append(group('ship-event',el('time',date(r.at)),group('',el('b',r.title),tiny(r.detail),r.superseded&&tiny('后续变化 · '+r.superseded))));
  }
  section.append(feed,group('ship-line',tiny('上次检查 '+date(w.lastCheckAt)),link('查看全部箱动态 ↗','tracking.html#watch-'+encodeURIComponent(w.id))));
  return section;
}

function audit(data){
  const details=el('details',null,'ship-block ship-audit');
  details.append(el('summary','询价与报价记录 · '+data.inquiries.length+' 版询价 / '+data.quotes.length+' 张报价单'));
  for(const i of data.inquiries){
    const a=i.activity,f=i.facts;
    const event=group('ship-log',el('strong','询价第 '+i.revision+' 版 · '+date(i.opened)));
    if(a.decision)event.append(tiny(join(['查卡 '+a.searches+' 次','申请试算 '+a.requests+' 次',
      {approved:'试算已确认',rejected:'试算被拒绝',expired:'确认到期',none:'未批准试算'}[a.decision],f.category,cargo(f)])));
    else event.append(tiny('暂无试算回执'));
    for(const q of data.quotes.filter(q=>q.revision===i.revision)){
      event.append(fill(el('p'),q.number,asIs(q.customer),totals(q),decision[q.decision]||'未审核',q.number===data.number?'当前版':'历史版'),
        fill(tiny(),asIs(q.source.card),provenance(q.source),asIs(join([q.source.file,...q.source.cells.map(c=>c.cell)])),asIs(q.reviewedBy),q.reviewedAt&&date(q.reviewedAt)));
    }
    details.append(event);
  }
  return details;
}

function detail(data){
  const q=data.number?data.quotes[0]:null;
  const facts=data.inquiries[0].facts;
  const restore=[...root.querySelectorAll('details')].map(d=>d.open);
  root.replaceChildren(group('ship-line',el('span',data.id,'ship-code'),badge('询价第 '+data.revision+' 版')),
    q?.customer?raw(el('h1',q.customer)):el('h1','同票跟进'),tiny(join([q?route(q.route):facts.destination_country,facts.category,cargo(q?.cargo||facts)])),
    steps(data,q),group('ship-grid',q?quoteSummary(q):group('ship-block',el('h2','模型询价'),tiny(join([date(data.opened),facts.card]))),nextAction(data,q)));
  if(data.watch)root.append(monitoring(data));
  root.append(audit(data));
  root.querySelectorAll('details').forEach((node,i)=>{node.open=!!restore[i];});
}

function clear(){
  ended=true;
  clearTimeout(timer);
  last=null;
  root.replaceChildren();
  status.textContent='登录或权限已变化，请重新登录。';
}

async function load(action,payload,error){
  if(ended||loading)return;
  loading=refresh.disabled=true;
  clearTimeout(timer);
  try{
    const reply=await fetch(api+(action?'/'+action:''),action?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}:{cache:'no-store'});
    if(ended)return;
    if([401,403].includes(reply.status)&&action!=='watch')return clear();
    const data=await reply.json();
    if(ended)return;
    if(!reply.ok)throw Error(data.error||'读取失败。');
    status.textContent='';
    if(JSON.stringify(last)!==JSON.stringify(data)||!id){
      if(id)detail(data);else list(data);
      last=data;
    }
  }catch(e){
    if(!ended)(error||status).textContent=e.message+' 请刷新核对。';
  }finally{
    loading=refresh.disabled=false;
    if(!ended&&last?.watch?.status==='active')timer=setTimeout(()=>load(),4000);
  }
}

for(const event of ['freightpilot:session-ended','freightpilot:quotes-revoked'])window.addEventListener(event,clear);
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
refresh.onclick=()=>load();
load();
