// 侧边栏：一级是可折叠的分组，二级是页面。所有页面共用这一份。
// 首页（index.html）里的视图用按钮切换，其他页面用链接回到首页对应视图。
// 「规划中」的项目只占位，不跳转。
const GROUPS=[
  {name:'工作台概览',icon:'home',view:'overview'},
  {name:'询价报价',icon:'quote',items:[
    {name:'询价与案例',view:'cases',also:['detail','export']}]},
  {name:'运价管理',icon:'rate',items:[
    {name:'运价确认',page:'rates'},
    {name:'报价来源库',view:'sources'},
    {name:'参考汇率换算',page:'fx'}]},
  {name:'订单物流',icon:'ship',items:[
    {name:'同票跟进',page:'shipments',signed:true},
    {name:'订单与物流',view:'orders'},
    {name:'箱货跟踪',page:'tracking'}]},
  {name:'账号管理',icon:'users',page:'accounts',admin:true}
];
const ICONS={
  home:'<path d="M2.5 7.5 8 3l5.5 4.5V13h-11z"/><path d="M6.5 13V9.5h3V13"/>',
  quote:'<path d="M3 2.5h7l3 3V13.5H3z"/><path d="M5.5 7.5h5M5.5 10h5"/>',
  rate:'<path d="M2.5 13.5h11"/><path d="M4 11V8M7 11V4.5M10 11V6.5M13 11V3"/>',
  ship:'<path d="M2 10.5h12l-1.8 3H3.8z"/><path d="M4 10.5V6.5h8v4M7 6.5V3.5h2v3"/>',
  users:'<circle cx="6" cy="5.5" r="2.5"/><path d="M1.5 13.5c.4-2.6 2.2-4 4.5-4s4.1 1.4 4.5 4"/><path d="M10.5 3.2a2.4 2.4 0 0 1 0 4.6M12 9.8c1.4.5 2.3 1.8 2.5 3.7"/>',
  base:'<path d="M3 2.5h3v11H3zM7.5 2.5h2.5v11H7.5zM11.5 3.5l2 .5-2 9.5-2-.5"/>'
};
const KEY='freightpilot-nav-open';
let watchAlerts=0;   // 货箱监控未读的突发情况，登录后从服务端读
const icon=k=>'<svg class="nav-icon" viewBox="0 0 16 16" aria-hidden="true">'+ICONS[k]+'</svg>';
const chev='<svg class="nav-chev" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5"/></svg>';
const isOn=(it,here)=>it.view?(here.view===it.view||(it.also||[]).includes(here.view)):it.page?here.page===it.page:false;

function openGroups(){try{return JSON.parse(localStorage.getItem(KEY)||'[]')}catch{return []}}

// here: {view:'cases'} 在首页里；{page:'rates'} 在独立页面里
function link(it,here,cls){
  const on=isOn(it,here),c=[cls,on?'active':'',it.soon?'soon':''].filter(Boolean).join(' '),attr=c?' class="'+c+'"':'';
  const count=it.page==='tracking'&&watchAlerts>0?'<b class="nav-count" title="货箱监控有未读的突发情况">'+(watchAlerts>99?'99+':watchAlerts)+'</b>':'';
  const label=(it.icon?icon(it.icon):'')+'<span>'+it.name+'</span>'+count;
  const current=on?' aria-current="page"':'';
  if(it.soon)return '<a'+attr+' aria-disabled="true" title="规划中，还没开放">'+label+'<em>规划中</em></a>';
  if(it.view&&here.page===undefined)return '<button type="button" data-nav="'+it.view+'"'+attr+current+'>'+label+'</button>';
  const href=it.view?'index.html'+(it.view==='overview'?'':'#'+it.view):it.page+'.html';
  return '<a href="'+href+'"'+attr+current+'>'+label+'</a>';
}

export function navHTML(here){
  const saved=openGroups();
  return '<nav class="nav" aria-label="工作台导航">'+GROUPS.filter(g=>!g.admin||signedInRole==='admin').map(g=>{
    if(g.sep)return '<div class="nav-sep"></div>';
    if(!g.items)return link(g,here,'nav-one');
    const hasOn=g.items.some(it=>isOn(it,here)),open=hasOn||saved.includes(g.name);
    return '<div class="nav-group'+(open?' open':'')+(hasOn?' has-active':'')+'" data-group="'+g.name+'">'+
      '<button type="button" class="nav-head" aria-expanded="'+open+'">'+icon(g.icon)+'<span>'+g.name+'</span>'+chev+'</button>'+
      '<div class="nav-sub"><div>'+g.items.filter(it=>!it.signed||signedInUser).map(it=>link(it,here,'')).join('')+'</div></div></div>';
  }).join('')+'</nav>';
}

export function bindNav(root=document){
  bindDrawer(root);
  root.querySelectorAll('.nav-group>.nav-head').forEach(b=>b.onclick=()=>{
    const g=b.parentElement;g.classList.toggle('open');b.setAttribute('aria-expanded',g.classList.contains('open'));
    try{localStorage.setItem(KEY,JSON.stringify([...root.querySelectorAll('.nav-group.open')].map(x=>x.dataset.group)))}catch{}
  });
  root.querySelectorAll('.nav a.soon').forEach(a=>a.onclick=e=>e.preventDefault());
  bindTheme(root);
  root.querySelectorAll('[data-logout]').forEach(b=>b.onclick=async()=>{
    b.disabled=true;
    try{
      const response=await fetch('/logout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
      if(!response.ok||(await response.json()).ok!==true)throw Error();
    }catch{
      b.disabled=false;
      note('未能确认退出，请检查连接后重试。');
      return;
    }
    signedOut(true);
  });
}

// 手机上侧边栏收成顶栏：品牌在左，菜单按钮在右，点开后导航和账号区从上往下展开
function bindDrawer(root){
  const side=root.matches?.('aside.sidebar')?root:root.querySelector?.('aside.sidebar');
  if(!side||side.querySelector('.nav-toggle'))return;
  const btn=document.createElement('button');
  btn.type='button';btn.className='nav-toggle';btn.setAttribute('aria-label','打开菜单');btn.setAttribute('aria-expanded','false');
  btn.innerHTML='<i></i><i></i><i></i>';
  side.prepend(btn);
  const set=open=>{side.classList.toggle('menu-open',open);btn.setAttribute('aria-expanded',String(open));btn.setAttribute('aria-label',open?'收起菜单':'打开菜单')};
  btn.onclick=()=>set(!side.classList.contains('menu-open'));
  side.addEventListener('click',e=>{if(e.target.closest('.nav a[href],.nav button[data-nav]'))set(false)});
  side.addEventListener('keydown',e=>{if(e.key==='Escape'&&side.classList.contains('menu-open')){set(false);btn.focus()}});
}

const LOGO='<svg class="brand-icon" viewBox="0 0 160 160" aria-hidden="true"><rect class="ink" x="1" y="1" width="158" height="158" fill="none" stroke-width="4"/><path class="acc" d="M14 1H1V14M146 1H159V14M1 146V159H14M159 146V159H146" fill="none" stroke-width="7"/><path class="ink" d="M44 128V36H120M44 80H96" fill="none" stroke-width="16" stroke-linecap="square"/><path class="ink" d="M96 80 124 108" fill="none" stroke-width="5" stroke-dasharray="6 6"/><rect class="accf" x="115" y="99" width="22" height="22"/></svg>';
export const brandHTML='<div class="brand">'+LOGO+'<div><strong>FREIGHTPILOT</strong><small>RATE · QUOTE · TRACKING</small></div></div>';

// 白天 / 黑夜：和登录页共用 localStorage 里的 freightpilot-theme
const THEME_KEY='freightpilot-theme';
const SUN='<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6 13 13M3 13l1.4-1.4M11.6 4.4 13 3"/></svg>';
const MOON='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.5 10.2A5.5 5.5 0 0 1 5.8 3.5 5.5 5.5 0 1 0 12.5 10.2Z"/></svg>';
// 服务端登录后在页面里放 <meta name="workbench-user">；静态打开时没有，就不显示账号和退出
const esc=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const signedInUser=typeof document!=='undefined'&&document.querySelector('meta[name="workbench-user"]')?.content||'';
// 角色：admin 管理员 / operator 操作员，服务端登录后放在 <meta name="workbench-role">
export const signedInRole=typeof document!=='undefined'&&document.querySelector('meta[name="workbench-role"]')?.content||'';
const ROLE_NAMES={admin:'管理员',operator:'操作员'};
const userHTML=signedInUser?'<div class="signed-in"><span title="当前登录">'+esc(signedInUser)+(ROLE_NAMES[signedInRole]?'<em class="role">'+ROLE_NAMES[signedInRole]+'</em>':'')+'</span><button type="button" data-logout>退出</button></div>':'';
const localMode=typeof document!=='undefined'&&document.querySelector('meta[name="local-mode"]')?.content;
const scope=localMode==='pilot'?'本机试点 · 人工复核':localMode==='demo'?'合成演示 · 勿对外报价':'';
export const footHTML='<div class="sidebar-foot">'+(scope?'<small>'+scope+'</small>':'')+userHTML+'<div class="theme" role="group" aria-label="白天 / 黑夜">'+
  '<button type="button" data-theme-set="day" aria-pressed="false">'+SUN+'DAY</button>'+
  '<button type="button" data-theme-set="night" aria-pressed="false">'+MOON+'NIGHT</button></div></div>';
function paintTheme(root){
  const t=typeof document!=='undefined'?document.documentElement.dataset.theme||'day':'day';
  root.querySelectorAll('[data-theme-set]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.themeSet===t)));
}
function bindTheme(root){
  root.querySelectorAll('[data-theme-set]').forEach(b=>b.onclick=()=>{
    document.documentElement.dataset.theme=b.dataset.themeSet;
    try{localStorage.setItem(THEME_KEY,b.dataset.themeSet)}catch{}
    paintTheme(root);
  });
  paintTheme(root);
}

// 独立页面（运价确认、箱货跟踪、汇率换算）：把侧边栏填进 <aside data-page>
const aside=typeof document!=='undefined'&&document.querySelector('aside.sidebar[data-page]');
if(aside){aside.innerHTML=brandHTML+navHTML({page:aside.dataset.page})+footHTML;bindNav(aside)}
globalThis.FPNav={navHTML,bindNav,brandHTML,footHTML,signedInUser,signedInRole};

// 侧栏「箱货跟踪」上的未读突发数：登录后每分钟读一次。首页重绘侧栏时也会带上。
function paintAlerts(){
  if(typeof document==='undefined')return;
  document.querySelectorAll('.nav a[href="tracking.html"]').forEach(a=>{
    a.querySelector('.nav-count')?.remove();
    if(watchAlerts>0)a.insertAdjacentHTML('beforeend','<b class="nav-count" title="货箱监控有未读的突发情况">'+(watchAlerts>99?'99+':watchAlerts)+'</b>');
  });
}
async function readAlerts(){
  try{
    const r=await fetch('/watches/summary',{cache:'no-store'});
    if(!r.ok)return;
    const n=Number((await r.json()).alerts)||0;
    if(n!==watchAlerts){watchAlerts=n;paintAlerts();}
  }catch{}
}
if(signedInUser){readAlerts();setInterval(()=>{if(!document.hidden)readAlerts()},60000);}

// 授权和登录状态。页面开着的时候，管理员可能收回某项授权，或者注销这个账号：
// 每 30 秒、以及切回这个标签页时，向服务端读一次 /me。
// 没有授权的入口变灰，点了只提示，不打开；账号被注销（/me 返回 401）就回登录页。
// 这里只是让页面跟上，真正的拦截在服务端。
export const NEEDS={
  quotes:{name:'询价报价',sel:'[data-action="new"],[data-action="clone"],#local-inquiry,.inquiry-dialog [data-sheet],#make-quote-sheet,#qs-preview,#qs-approve,#qs-reject,#qs-print,#qs-xlsx,[href="shipments.html"]'},
  rates:{name:'运价确认',sel:'#confirm-selected,#return-selected,#pick-book'},
  watch:{name:'货箱监控',sel:'#watch-form button[type="submit"],#watch-check,#reports-read,[data-need="watch"]'}
};
let lacking=[];
function lackFor(el){
  for(const key of lacking){const hit=el.closest?.(NEEDS[key].sel);if(hit)return key;}
  return null;
}
function note(text){
  let box=document.getElementById('toast');
  if(!box){box=document.createElement('div');box.id='toast';box.setAttribute('role','status');box.setAttribute('aria-live','polite');document.body.append(box);}
  box.textContent=text;box.style.display='block';
  clearTimeout(note.timer);note.timer=setTimeout(()=>{box.style.display='none'},4000);
}
const lackText=key=>'需要管理员授权「'+NEEDS[key].name+'」，现在只能查看。';
function paintPerms(){
  let style=document.getElementById('perm-style');
  if(!style){style=document.createElement('style');style.id='perm-style';document.head.append(style);}
  style.textContent=lacking.map(key=>':is('+NEEDS[key].sel+'){opacity:.45;cursor:not-allowed}').join('\n');
}
const logoutNotice='freightpilot.session-ended';
let logoutChannel,sessionEnded=false;
function signedOut(announce=false){
  if(sessionEnded)return;
  sessionEnded=true;
  try{sessionStorage.removeItem('freightpilot.quoteTrial');}catch{}
  window.dispatchEvent(new Event('freightpilot:session-ended'));
  if(announce){
    // Only an acknowledged local logout sends a signal. Receivers never echo it.
    try{
      if(logoutChannel)logoutChannel.postMessage('logout');
      else {localStorage.setItem(logoutNotice,'1');localStorage.removeItem(logoutNotice);}
    }catch{/* /me also checks when a tab becomes visible again. */}
  }
  location.replace('/login');
}
async function readMe(){
  try{
    const r=await fetch('/me',{cache:'no-store'});
    if(r.status===401)return signedOut();
    if(!r.ok)return;
    const me=await r.json();
    if(typeof me.user==='string'&&me.user!==signedInUser)return signedOut();
    const perms=Array.isArray(me.perms)?me.perms:Object.keys(NEEDS);
    const next=Object.keys(NEEDS).filter(key=>!perms.includes(key));
    if(next.join()!==lacking.join()){
      if(next.includes('quotes')&&!lacking.includes('quotes'))window.dispatchEvent(new Event('freightpilot:quotes-revoked'));
      lacking=next;
      paintPerms();
    }
  }catch{}
}
if(signedInUser&&typeof document!=='undefined'){
  // Older versions remembered contact details and markup across all accounts on this browser.
  for(const key of ['freightpilot.quoteCompany','freightpilot.quoteContact','freightpilot.quoteMarkup']){
    try{localStorage.removeItem(key);}catch{}
  }
  try{
    logoutChannel=new BroadcastChannel(logoutNotice);
    logoutChannel.onmessage=event=>{if(event.data==='logout')signedOut();};
  }catch{/* Fall back to a short-lived storage event. */}
  window.addEventListener('storage',event=>{if(event.key===logoutNotice&&event.newValue==='1')signedOut();});
  window.addEventListener('pageshow',event=>{if(event.persisted)readMe();});
  document.addEventListener('click',event=>{
    const key=lackFor(event.target);
    if(!key)return;
    event.preventDefault();event.stopImmediatePropagation();note(lackText(key));
  },true);
  document.addEventListener('submit',event=>{
    if(event.target.id==='watch-form'&&lacking.includes('watch')){event.preventDefault();event.stopImmediatePropagation();note(lackText('watch'));}
  },true);
  // 任何一个请求被拒为「请先登录」，就再核对一次，确实退出了就回登录页
  const plainFetch=globalThis.fetch.bind(globalThis);
  globalThis.fetch=async(...args)=>{
    const response=await plainFetch(...args);
    if(response.status===401&&!String(args[0]).endsWith('/me'))readMe();
    return response;
  };
  readMe();
  setInterval(()=>{if(!document.hidden)readMe()},30000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)readMe()});
}
