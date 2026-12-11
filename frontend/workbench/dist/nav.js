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
      '<div class="nav-sub"><div>'+g.items.map(it=>link(it,here,'')).join('')+'</div></div></div>';
  }).join('')+'</nav>';
}

export function bindNav(root=document){
  root.querySelectorAll('.nav-group>.nav-head').forEach(b=>b.onclick=()=>{
    const g=b.parentElement;g.classList.toggle('open');b.setAttribute('aria-expanded',g.classList.contains('open'));
    try{localStorage.setItem(KEY,JSON.stringify([...root.querySelectorAll('.nav-group.open')].map(x=>x.dataset.group)))}catch{}
  });
  root.querySelectorAll('.nav a.soon').forEach(a=>a.onclick=e=>e.preventDefault());
  bindTheme(root);
  root.querySelectorAll('[data-logout]').forEach(b=>b.onclick=async()=>{
    b.disabled=true;
    try{await fetch('/logout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})}catch{}
    location.replace('/login');
  });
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
// 角色：admin 管理员 / operator 操作员 / viewer 只读，服务端登录后放在 <meta name="workbench-role">
export const signedInRole=typeof document!=='undefined'&&document.querySelector('meta[name="workbench-role"]')?.content||'';
const ROLE_NAMES={admin:'管理员',operator:'操作员',viewer:'只读'};
const userHTML=signedInUser?'<div class="signed-in"><span title="当前登录">'+esc(signedInUser)+(ROLE_NAMES[signedInRole]?'<em class="role">'+ROLE_NAMES[signedInRole]+'</em>':'')+'</span><button type="button" data-logout>退出</button></div>':'';
export const footHTML='<div class="sidebar-foot">'+userHTML+'<div class="theme" role="group" aria-label="白天 / 黑夜">'+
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
