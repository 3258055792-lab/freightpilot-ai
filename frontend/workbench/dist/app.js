import {CHANNELS,FIELDS,extract,missing,customerFollowup,validateRule,compare,newCase,edit,confirmClassification,requestApproval,decide,reselectChannel,canPlaceOrder,placeOrder,cloneCase,addEvent,restoreOpenException,log} from './core.js';
const KEY='freightpilot-workbench-v1';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const $=s=>document.querySelector(s), money=(n,c='CNY')=>new Intl.NumberFormat('zh-CN',{style:'currency',currency:c}).format(n), date=t=>new Date(t).toLocaleString('zh-CN',{hour12:false});
let storedText=null,saved;
try{storedText=localStorage.getItem(KEY);saved=JSON.parse(storedText);}catch{}
let state=saved?.schema===1?saved:{schema:1,cases:[],rules:[],actor:'本机操作员',demoLoaded:false};
let view='overview',active=state.cases[0]?.id,filter={},demoStep=0;
let pendingRestore=null,restoreSelection=0;
const unsentReviewNotes=new Map();
function readReviewNote(id){
 if(unsentReviewNotes.has(id))return unsentReviewNotes.get(id);
 try{return sessionStorage.getItem('freightpilot.reviewNote.'+id);}
 catch{return '';}
}
function writeReviewNote(id,text){
 if(text)unsentReviewNotes.set(id,text);else unsentReviewNotes.delete(id);
 try{
  const key='freightpilot.reviewNote.'+id;
  if(text)sessionStorage.setItem(key,text);else sessionStorage.removeItem(key);
 }catch{unsentReviewNotes.set(id,text);}
}
const current=()=>state.cases.find(c=>c.id===active);
class StorageConflict extends Error {
 constructor(){super('工作台记录已更新。请先复制未保存的输入，再刷新读取最新记录。');}
}
function requireCurrentStorage(expected=storedText,allowUnavailable=false){
 let latest;
 try{latest=localStorage.getItem(KEY);}
 catch{if(allowUnavailable)return;throw Error('无法读取浏览器存储，请立即导出备份');}
 if(latest!==expected)throw new StorageConflict();
}
async function persist(next=state,expected){
 const source=state,text=JSON.stringify(next);
 const write=()=>{
  if(state!==source)throw new StorageConflict();
  requireCurrentStorage(expected);
  if(text===storedText)return;
  try{localStorage.setItem(KEY,text);}
  catch{throw Error('浏览器存储已满或被禁用，请立即导出备份');}
  storedText=text;
 };
 if(globalThis.navigator?.locks)await navigator.locks.request(KEY,write);
 else write();
}
const toast=t=>{$('#toast').textContent=t;$('#toast').style.display='block';clearTimeout(window.toastTimer);window.toastTimer=setTimeout(()=>$('#toast').style.display='none',4500)};
const badge=s=>`<span class="badge ${/^无异常$/.test(s)?'ok':/拒绝|异常|不支持|停止/.test(s)?'bad':/已批准|已生成/.test(s)?'ok':/待|人工询价|候选|草稿|未/.test(s)?'warn':/确认|已生成|可直接/.test(s)?'ok':'neutral'}">${esc(s)}</span>`;
const heading=(title,sub,buttons='')=>`<div class="heading"><div><div class="eyebrow">FREIGHT AGENT WORKSPACE</div><h1>${title}</h1><p>${sub}</p></div><div class="actions">${buttons}</div></div>`;
const btn=(text,action,primary=false,attrs='')=>`<button data-action="${action}" class="${primary?'primary':''}" ${attrs}>${text}</button>`;
const card=(title,body,right='')=>`<section class="card"><div class="card-head"><h2>${title}</h2>${right}</div><div class="card-body">${body}</div></section>`;
const selectOptions=(items,value,blank='待补充')=>`<option value="">${blank}</option>`+items.map(x=>`<option ${x===value?'selected':''} value="${esc(x)}">${esc(x)}</option>`).join('');
const legacyInquiryIssue='旧版草稿未绑定当前客户原文。此前的审批和金额仅供历史核对，请核实原文与运输方式并保存，再申请试算。';
function sameInquiry(left,right){
 const normalize=text=>text.replace(/\r\n?/g,'\n');
 return typeof left==='string' && typeof right==='string' && normalize(left)===normalize(right);
}
function currentDraft(c){
 const d=c?.serverDraft;
 if(!d?.input || d.input.inquiry_text!==undefined || (!c.text?.trim() && !c.intake))return d;
 return {...d,quote:null,approval:null,trial_issue:null,review_issue:legacyInquiryIssue,unbound_inquiry:true};
}
function brazilEstimate(c){
 const d=currentDraft(c);
 if(!d?.quote || d.review_issue || !['A','B'].includes(d.rate_source))return null;
 return d;
}
const baseChannel='巴西海运（基础运费）';
function selectedBase(c){
 const d=brazilEstimate(c);
 return !!d && c.baseSelectionVersion===d.version && internalReview(c)!=='内部草稿已拒绝';
}
function selectChannel(c,value){
 if(c.locked)throw Error('当前渠道已锁定');
 if(value===baseChannel){
  const d=brazilEstimate(c);
  if(!d || internalReview(c)==='内部草稿已拒绝')throw Error('当前版本没有可选的基础试算');
  c.selected='';
  c.baseSelectionVersion=d.version;
 }else{
  delete c.baseSelectionVersion;
  c.selected=value;
 }
}
function internalReview(c){
 const d=currentDraft(c),a=d.approval;
 if(d.review_issue)return '草稿待核对';
 if(d.trial_issue)return '试算受阻';
 if(a?.scope!=='internal_quote_review' || a.case?.id!==c.id || a.case.version!==d.version)return '内部草稿待送审';
 return ({PENDING:'内部草稿待审核',APPROVED:'内部草稿已批准',REJECTED:'内部草稿已拒绝'})[a.state]||'内部草稿待核对';
}
function hasLockedSnapshot(c){return !!(c?.locked && c.snapshot);}
function draftSummary(c){
 const d=hasLockedSnapshot(c)?null:currentDraft(c);
 if(!d?.input && !d?.quote){
  const archived=c.archivedDrafts?.length && !c.snapshot;
  return {version:c.version,country:c.fields.country||'待补充',channel:c.selected||'',classification:c.classification,classificationState:c.classification,
   review:archived?'后端记录已归档':c.quote,trial:archived?'历史草稿可只读查看':c.trial,pending:!archived && c.approval==='待审批'};
 }
 const a=d.approval;
 const currentApproval=a?.case?.id===c.id && a.case.version===d.version;
 const trialStates={PENDING:'试算许可待审批',APPROVED:'试算许可已批准',REJECTED:'试算许可已拒绝'};
 const trial=d.review_issue && d.quote?'旧版试算仅供历史核对':d.quote?'基础运费已生成 · '+d.quote.calculation:(currentApproval && trialStates[a.state])||'本版尚未生成基础运费';
 const rateSource=['A','B'].includes(d.rate_source)?d.rate_source:'';
 const quote=rateSource && !d.review_issue && !d.trial_issue?d.quote:null;
 return {version:d.version,review:internalReview(c),trial:d.trial_issue?.reason||trial,
  channel:d.input?.transport_mode||(quote?'海运':''),rateSource,
  classification:quote?.category?'计价分类 · '+quote.category:'计价分类待核对',workbookSha:quote?.source?.sha256,
  classificationState:(currentApproval && a.state==='REJECTED')?'已拒绝':quote?.category?'已确认 · '+quote.category:'计价分类待核对',
  country:d.input?.destination_country||'目的地待人工确认',pending:currentApproval && a.state==='PENDING'};
}
function steps(c){const labels=['客户询价','需求识别','渠道推荐','报价审批','生成试算','客户下单','物流跟踪'];const n=!c?0:c.events.length>1?6:c.order==='待订舱'?5:(c.trial==='已生成'||brazilEstimate(c))?4:c.approval==='待审批'?3:c.classification==='已确认'?2:c.text?1:0;return `<div class="steps">${labels.map((s,i)=>`<div class="step ${i<=n?'on':''}"><i>${i+1}</i>${s}</div>`).join('')}</div>`}
function caseTable(cases){return cases.length?`<div class="table-wrap"><table><thead><tr><th>案例 / 客户</th><th>目的国 · 渠道</th><th>分类</th><th>试算 / 报价</th><th>订单</th><th></th></tr></thead><tbody>${cases.map(c=>{const summary=draftSummary(c);return `<tr><td><button class="link-button" data-open="${c.id}">${esc(c.name)}</button><small>${c.demo?'演示案例 · ':''}${esc(c.id.slice(0,8))} · v${summary.version}</small></td><td>${esc(summary.country)}<small>${esc(summary.channel||'渠道待选择')}${summary.rateSource?' · 运价表 '+esc(summary.rateSource):''}</small></td><td>${badge(summary.classification)}</td><td>${badge(summary.review)}<small>${esc(summary.trial)}</small>${summary.workbookSha?`<details class="sha"><summary>运价表 SHA-256 · ${esc(summary.workbookSha.slice(0,12))}…</summary><code>${esc(summary.workbookSha)}</code></details>`:''}</td><td>${badge(c.order)}</td><td><button class="quiet" data-clone="${c.id}" title="复制为新案例">↗ 复制</button></td></tr>`}).join('')}</tbody></table></div>`:`<div class="empty">还没有案例。新建询价，或载入一组明确标注的演示数据。</div>`}
function restoreControls(){
 const file='<label class="file-label">导入备份<input id="restore" type="file" accept=".json,application/json"></label>';
 if(!pendingRestore)return file;
 const {name,data}=pendingRestore;
 return file+`<section class="notice" aria-label="确认导入备份"><strong>核对后替换本浏览器数据</strong><p>已读取 ${esc(name)}，包含 ${data.cases.length} 个案例、${data.rules.length} 条规则。当前浏览器有 ${state.cases.length} 个案例、${state.rules.length} 条规则。</p><p>确认后将替换当前浏览器的工作台记录。需要保留原数据时，请先导出备份。</p><div class="actions">${btn('取消导入','cancel-restore')}${btn('确认替换并导入','confirm-restore',true)}</div></section>`;
}
function overview(){const cases=state.cases, pending=cases.filter(c=>draftSummary(c).pending).length;return heading('让每一次报价，都有据可循。','从一句客户询价，到一条可解释、可追踪、由人掌控的业务链路。',btn('＋ 新建询价','new',true)+(document.querySelector('meta[name=local-inquiries]')?'<button id="model-settings">模型设置</button> <button id="local-inquiry">本地模型询价</button>':''))+`<div class="hero"><div><span class="hero-tag">BUILT FOR YOUR NEXT DEMO</span><h2>货代全流程 Agent，准备就绪</h2><p>需求识别、渠道试算与物流跟踪集中管理。让不确定性可见，让每个关键判断可回溯。</p></div>${btn('进入比赛演示 ↗','demo')}</div><div class="stats">${[['询价案例',cases.length,'当前浏览器内的所有案例','▤'],['等待人工审批',pending,'每个版本仅允许一次审批','◷'],['已登记订单',cases.filter(c=>!['未下单','已停止'].includes(c.order)).length,'本地登记，不向承运商发送','⇢'],['异常待处理',cases.filter(c=>c.exception!=='无异常').length,'物流节点中人工标记的异常','⚑']].map(([t,n,h,i])=>`<div class="stat"><div class="stat-label">${t}<span>${i}</span></div><div class="stat-value">${n.toString().padStart(2,'0')}</div><div class="stat-foot">${h}</div></div>`).join('')}</div><div class="grid"><div><section class="card"><div class="card-head"><h2>最近的询价与订单</h2>${btn('查看全部 →','cases')}</div>${caseTable(cases.slice(0,5))}</section>${card('从识别到交付，关键节点由人掌控',steps(cases[0])+`<div class="notice green">分类确认 → 锁定版本 → 一次审批 → 生成试算。拒绝立即终止，已锁定内容通过复制新案例继续。</div>`)}</div><div>${card('工作台状态',`<div class="mini-route"><div class="route-icon">⌁</div><div class="grow"><h3>报价来源库</h3><div class="tiny">${state.rules.length} 条规则 · ${state.rules.filter(r=>!r.demo&&r.verified).length} 条真实来源已核验</div></div>${btn('管理','sources')}</div><div class="mini-route"><div class="route-icon">◎</div><div class="grow"><h3>人工控制点</h3><div class="tiny">分类确认 / 试算审批 / 客户确认记录</div></div>${badge('已启用')}</div><div class="mini-route"><div class="route-icon">↥</div><div class="grow"><h3>本机数据</h3><div class="tiny">保存在当前浏览器，可导出备份</div></div>${btn('导出','backup')}</div><div class="actions spaced">${restoreControls()}</div>`)}${card('先用演示案例走一遍',`<p>一票发往德国的普货，包含完整询价与六种渠道的示例规则。每个批准动作都需要你亲自点击。</p><div class="actions spaced">${btn(demoCase()?'打开演示询价':'载入演示数据','load-demo',true)}</div>`)}<div class="tiny">当前版本：浏览器本地工作台。未连接真实运价系统、承运商或定位服务。审批日志为本地操作记录，不是身份认证或不可篡改审计。</div></div></div>`;}
function localDateKey(value){
 const day=new Date(value);
 if(!Number.isFinite(day.getTime()))return '';
 return [day.getFullYear(),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0')].join('-');
}
function inCreationRange(created,from,to){
 if(!from && !to)return true;
 const day=localDateKey(created);
 return !!day && (!from || day>=from) && (!to || day<=to);
}
function caseList(){
 const summaries=state.cases.map(c=>({c,summary:draftSummary(c)}));
 const countries=[...new Set(summaries.map(({summary})=>summary.country).filter(Boolean))];
 const channels=[...new Set([...CHANNELS,...summaries.map(({summary})=>summary.channel).filter(Boolean)])];
 const list=summaries.filter(({c,summary})=>
  (!filter.q||c.name.includes(filter.q)||c.text.includes(filter.q)) &&
  (!filter.country||summary.country===filter.country) && (!filter.order||c.order===filter.order) &&
  (!filter.channel||summary.channel===filter.channel) && inCreationRange(c.created,filter.from,filter.to)
 ).map(({c})=>c);
 return heading('询价与案例库','按客户、国家、订单状态、渠道和时间筛选。锁定版本可复制为新案例。',btn('＋ 新建询价','new',true)+(document.querySelector('meta[name=local-inquiries]')?'<button id="model-settings">模型设置</button> <button id="local-inquiry">本地模型询价</button>':''))+`<div class="filters"><input aria-label="搜索客户询价" data-filter="q" placeholder="搜索客户或询价文本" value="${esc(filter.q||'')}"><select aria-label="国家筛选" data-filter="country">${selectOptions(countries,filter.country,'所有国家')}</select><select aria-label="订单状态筛选" data-filter="order">${selectOptions([...new Set(state.cases.map(c=>c.order))],filter.order,'所有订单状态')}</select><select aria-label="渠道筛选" data-filter="channel">${selectOptions(channels,filter.channel,'所有渠道')}</select><input aria-label="开始日期" type="date" data-filter="from" value="${esc(filter.from||'')}"><input aria-label="结束日期" type="date" data-filter="to" value="${esc(filter.to||'')}">${btn('清除筛选','clear-filters')}</div><section class="card">${caseTable(list)}</section><p>显示 ${list.length} / ${state.cases.length} 个案例。报价单、订单和演示案例都通过「复制」建立独立的新流程。</p>`}
function followupMessage(id,draft,label,action){
 return '<div class="spaced"><label>'+label+'<textarea id="'+id+'" rows="4">'+esc(draft)+'</textarea></label><div class="actions">'+btn('复制补问给客户',action)+'</div></div>';
}
function followupPanel(c){
 if(!c.text?.trim()||c.locked)return '';
 const intake=sameInquiry(c.intake?.inquiry_text,c.text)?c.intake:null;
 const country=c.fields.country,mode=savedTransport(c,c.text);
 const askTransport=Boolean(intake && !mode);
 const full=customerFollowup(c.fields,c.text,'full',askTransport);
 if(!full)return '<p>目前没有需要向客户补问的事项。</p>';
 const possibleBaseDestination=country==='巴西' || (intake && !country);
 if(!possibleBaseDestination || (mode!=='海运' && !askTransport))return followupMessage('customer-followup',full,'给客户的补充询问','copy-followup');
 const base=intake?.followup || customerFollowup(c.fields,c.text,'base',askTransport);
 const primary=base?followupMessage('customer-followup',base,'基础运费试算补问','copy-followup'):'<p>基础运费试算所需资料已齐。</p>';
 if(base===full)return primary;
 return primary+'<details><summary>完整运输方案补问</summary>'+followupMessage('service-followup',full,'给客户的补充询问','copy-service-followup')+'</details>';
}
function customerNotes(c){
 const clauses=(c.text||'').split(/[，,。；;！？!?\n]+/).map(part=>part.trim()).filter(Boolean);
 const notes=clauses.filter(part=>/海运|空运|保险|包装|报[价價]|美元|欧元|人民币|费用/.test(part));
 return notes.length?'<details open><summary>运输与报价要求（客户原话）</summary><ul>'+notes.map(note=>'<li>'+esc(note)+'</li>').join('')+'</ul></details>':'';
}
function fieldInput(c,k){const value=c.fields[k],disabled=c.locked?'disabled':'';const opts={category:['普货','敏感货','危险品','待核验'],delivery:['到门','自提'],customs:['代理清关','自行清关'],tax:['DAP','DDP','双清包税','待核验']};return `<label>${FIELDS[k]}${opts[k]?`<select name="${k}" ${disabled}>${selectOptions(opts[k],value)}</select>`:`<input name="${k}" value="${esc(value)}" placeholder="待补充" ${['volume','weight','boxes','days'].includes(k)?'type="number" min="0.001" step="any"':''} ${disabled}>`}<span class="form-help">${c.evidence[k]?'原文：'+esc(c.evidence[k]):!value?'待补充':'人工填写 · 需核验'}</span></label>`}
function previousTrials(c){
 if(!c.previousTrials?.length)return '';
 const rows=c.previousTrials.map(({row,version})=>'<li>v'+esc(version)+' · '+esc(row.channel)+' · '+esc(money(row.total,row.rule.currency))+' '+esc(row.rule.currency)+'</li>');
 return '<div class="notice"><strong>之前的试算</strong><ul>'+rows.join('')+'</ul></div>';
}
function channels(c){const rows=compare(c.fields,state.rules);
 const estimate=brazilEstimate(c);
 const baseRow=estimate?`<tr><td><b>巴西海运</b><small>基础运费 · 模拟</small></td><td>${badge('已试算')}</td><td>${esc(estimate.quote.calculation)}<small>${esc(draftSummary(c).country)} · ${esc(internalReview(c))} · 到门时效、派送及清关费用待核</small></td><td><label><input type="radio" aria-label="选择巴西海运基础运费" name="channel" value="${baseChannel}" ${selectedBase(c)?'checked':''} ${c.locked||internalReview(c)==='内部草稿已拒绝'?'disabled':''}>选择基础运费</label>${btn('查看试算记录','export')}</td></tr>`:'';
 return `<div class="table-wrap"><table><thead><tr><th>渠道</th><th>可计算性</th><th>规则覆盖 / 说明</th><th>选择</th></tr></thead><tbody>${baseRow}${rows.map(r=>`<tr><td><b>${r.channel}</b>${r.rule?`<small>${r.rule.transitDays} 天 · ${r.rule.currency}</small>`:''}</td><td>${badge(r.status)}</td><td><span class="tiny">${esc(r.reason)}</span>${r.rule?`<small>${esc(r.rule.file)} · ${esc(r.rule.sheet)}!${esc(r.rule.cell)}</small>`:''}</td><td><input type="radio" aria-label="选择${r.channel}" name="channel" value="${r.channel}" ${c.selected===r.channel?'checked':''} ${c.locked||r.status!=='可直接计算'?'disabled':''}></td></tr>`).join('')}</tbody></table></div><p class="tiny">比较目的国、货类、体积、重量、时效及派送/清关/税费需求。无法匹配时交由人工询价；不同币种不做未声明汇率的排名。</p>`}
function sourceTrace(c){const s=c.snapshot;if(!s)return `<div class="empty">申请审批后，输入、来源与计算规则会锁定到当前版本。</div>`;const r=s.row.rule;return `<dl class="sources"><dt>来源文件 · 工作表 · 单元格</dt><dd>${esc(r.file)} · ${esc(r.sheet)}!${esc(r.cell)}</dd><dt>来源版本 · SHA-256</dt><dd>${esc(r.version)}<br>${esc(r.sha)}</dd><dt>原始报价文件 · 原始 SHA-256</dt><dd>${esc(r.originalFile||r.file)}<br>${esc(r.originalSha||r.sha)}</dd><dt>规则 · 币种 · 附加费</dt><dd>计费量 × ${r.rate} ${r.currency}/${r.basis}；最低 ${r.min} ${r.currency}${r.basis==='kg'?`；计费重量=max(实重, 体积×${r.volumetricFactor||0})`:''}<br>${r.surcharges.map(x=>`${esc(x.name)} ${money(x.amount,r.currency)}`).join('；')||'无附加费'}</dd><dt>待确认项</dt><dd>${r.pending.length?r.pending.map(esc).join('；'):'无已登记项；实际业务仍需核验来源适用性'}</dd></dl><details><summary>查看锁定输入快照 · v${s.version}</summary><pre>${esc(JSON.stringify(s.fields,null,2))}</pre></details>`}
const localDrafts=()=>!!document.querySelector('meta[name=local-inquiries]');
function savedTransport(c,text){
 const input=c.serverDraft?.input;
 if(sameInquiry(input?.inquiry_text,text))return input.transport_mode||'';
 if(sameInquiry(c.intake?.inquiry_text,text))return c.intake.mode||'';
 return sameInquiry(c.copiedTransport?.text,text)?c.copiedTransport.mode:'';
}
function selectedTransport(c,text){
 const picker=$('#draft-mode');
 return sameInquiry(picker?.confirmedText,text)?picker.value:savedTransport(c,text);
}
function draftValues(fields,text,mode){
 const values={product_name:fields.goods,volume_cbm:fields.volume,weight_kg:fields.weight};
 if(fields.country?.trim())values.destination_country=fields.country.trim();
 if(text!==undefined)Object.assign(values,{inquiry_text:text,transport_mode:mode});
 return values;
}
const liveReportType='内部试算记录（合成）';
const archiveReportType='后端草稿归档（只读）';
const browserReportTypes=['正式报价说明','流程复盘','参赛展示材料'];
function recordKey(value){
 return JSON.stringify(value,(_,part)=>{
  if(!part || typeof part!=='object' || Array.isArray(part))return part;
  return Object.fromEntries(Object.keys(part).sort().map(name=>[name,part[name]]));
 });
}
const draftFields={goods:'product_name',volume:'volume_cbm',weight:'weight_kg',country:'destination_country'};
function matchesDraftInput(form,input){
 return Object.entries(draftFields).every(([field,key])=>String(form?.fields?.[field]??'')===String(input[key]??''));
}
function snapshotForm(c){
 return {text:c.text,fields:{...c.fields},evidence:{...c.evidence}};
}
const browserTerms={
 boxes:{label:/箱数|箱量|(?:\d+|[一二两三四五六七八九十百千]+)\s*(?:箱|cartons)/i},
 days:{label:/时效|交期|运输天数|到货时间|\d+\s*天(?:内|左右)?(?:到货|送达|抵达|到港)|^\s*\d+\s*天\s*$/},
 delivery:{label:/派送需求|派送方式|送货方式|提货方式|派送(?=\s*[：:尚仍暂还待未没不])|^(?:我们|客户)?(?:这次|本次)?(?:改为|改成|选择|需要)?(?:到门|自提)[？?]?$/,options:/到门|自提/g},
 customs:{label:/清关需求|清关方式|清关安排|清关(?=\s*[：:尚仍暂还待未没不])|^(?:我们|客户)?(?:改为|改成|选择)?(?:代理清关|自行清关)[？?]?$/,options:/代理清关|自行清关/g},
 tax:{label:/税费需求|税费条款|税费安排|贸易术语|税费(?=\s*[：:尚仍暂还待未没不])|^(?:改用|改为|改按|采用|按)?(?:DAP|DDP|双清包税)(?:报价|交付)?[？?]?$/i,options:/DAP|DDP|双清包税/gi},
 category:{label:/货物类别|货物分类|货类|类别(?=\s*[：:尚仍暂还待未没不])/,options:/普货|敏感货|危险品/g},
};
function applyRevisedTerms(text,fields,evidence){
 const parsed=extract(text);
 const clauses=(text.match(/[^，,。；;！？!?\n]+[？?]?/g)||[]).flatMap(clause=>clause.split(/但是|不过|但|、/).map(part=>part.trim()));
 const unknown=/待(?:定|补充|核实|核对|核验|复核|确认|提供|商定)|(?:未|没)(?:有)?(?:定|决定|确定|明确|核实|核对|确认|提供)|未知|暂缺|暂无|不详|不确定|不清楚|还在(?:复核|确认|核实)/;
 for(const [field,{label,options}] of Object.entries(browserTerms)){
  const mentions=clauses.filter(clause=>label.test(clause));
  if(!mentions.length)continue;
  const choices=options?[...new Set(mentions.flatMap(clause=>(clause.match(options)||[]).map(value=>value.toUpperCase())))]:[];
  const uncertain=mentions.find(clause=>unknown.test(clause) || /[？?]|是否|能否|还是|不(?:要|用|是|接受|采用|选择)/.test(clause) ||
   (field==='boxes' && /(?:每|单)(?:托盘|托|包|组)\s*\d+\s*箱/.test(clause)));
  if(uncertain || choices.length>1){
   fields[field]='';evidence[field]='修订原文待核对：'+(uncertain || mentions.join(' / '));
  }else if(parsed.evidence[field]){
   fields[field]=parsed.fields[field];evidence[field]=parsed.evidence[field];
  }else if(choices.length || !mentions.every(clause=>/不变|沿用|照旧|同上|同前/.test(clause))){
   fields[field]=choices.length===1?choices[0]:'';
   evidence[field]=mentions.join(' / ');
  }
 }
}
function formFromDraft(draft,form,checkEarlierSync=false){
 const input=draft.input;
 const fields=Object.fromEntries(Object.keys(FIELDS).map(field=>[field,form?.fields?.[field]??'']));
 const text=input.inquiry_text??(matchesDraftInput(form,input)?form?.text??'':'');
 const sameText=sameInquiry(text,form?.text);
 const evidence=sameText?{...form.evidence}:{};
 if(typeof text==='string' && text && (!sameText || checkEarlierSync))applyRevisedTerms(text,fields,evidence);
 for(const [field,key] of Object.entries(draftFields)){
  const value=String(input[key]??'');
  if(fields[field]!==value)delete evidence[field];
  fields[field]=value;
 }
 return {text,fields,evidence};
}
function rememberLegacyForm(c){
 const matches=(c.archivedDrafts||[]).filter(({draft})=>matchesDraftInput(c,draft.input) &&
  (draft.input.inquiry_text===undefined || sameInquiry(draft.input.inquiry_text,c.text)));
 if(matches.length===1 && !matches[0].form)matches[0].form=snapshotForm(c);
}
function syncRestoredForm(c,draft){
 if(c.locked || !c.archivedDrafts?.length || !draft?.input)return;
 rememberLegacyForm(c);
 // Earlier restores synchronized backend-owned fields while carrying every service term forward.
 const earlierSync=c.logs.at(-1)?.action==='同步服务端草稿';
 const next=formFromDraft(draft,c,earlierSync);
 const changed=!sameInquiry(c.text,next.text) || !matchesDraftInput(c,draft.input) ||
  Object.keys(browserTerms).some(field=>next.fields[field]!==c.fields[field]);
 if(changed){
  Object.assign(c,next);
  c.version++;c.classification='候选分类';c.selected='';
  delete c.baseSelectionVersion;delete c.copiedTransport;delete c.intake;
  log(c,'同步服务端草稿','工作台','采用后端 v'+draft.version+' 的原文和报价字段，其他浏览器字段请重新核对');
 }else if(c.intake && draft.input.transport_mode!==undefined && c.intake.mode!==draft.input.transport_mode)delete c.intake;
}
function archiveDraft(c,draft,source){
 if(!draft?.input)return;
 const archives=c.archivedDrafts??=[];
 const encoded=recordKey(draft);
 const existing=archives.find(entry=>recordKey(entry.draft)===encoded);
 if(!existing)archives.push({source,draft,form:snapshotForm(c)});
 else if(!existing.form)existing.form=snapshotForm(c);
}
async function draftCall(c,action,body={}){
 const previous=c.serverDraft;
 const response=await fetch('/drafts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({case:c.id,action,body})});
 const result=await response.json();
 if(!response.ok)throw Error(result.error || '草稿服务暂不可用');
 if(action==='read'){
  const updated=c.serverDraft!==previous;
  if(current()!==c || (updated && recordKey(c.serverDraft)!==recordKey(result)))throw Error('案例已切换或更新，请重新读取草稿');
  assertSavedInputs(c);
  if(updated)return;
 }
 if(action==='read' && !result.input && c.serverDraft?.input)archiveDraft(c,c.serverDraft,'本机上次读取的后端记录');
 if(action==='read' && result.input && !c.serverDraft?.input && c.archivedDrafts?.length && c.baseSelectionVersion===result.version){
  const sameEstimate=c.archivedDrafts.some(({draft})=>draft.version===result.version && draft.rate_source===result.rate_source &&
   draft.quote && result.quote && recordKey(draft.input)===recordKey(result.input) && recordKey(draft.quote)===recordKey(result.quote));
  if(!sameEstimate)delete c.baseSelectionVersion;
 }
 if(action==='read')syncRestoredForm(c,result);
 c.serverDraft=result;
}
function workbookButton(source){
 if(!/^rate-[AB]-v1\.xlsx$/.test(source?.file) || !/^[a-f0-9]{64}$/.test(source.sha256))return '';
 return '<button type="button" data-workbook="'+source.file+'" data-sha="'+source.sha256+'">下载引用原表 '+source.file+'</button>';
}
async function downloadWorkbook(button){
 const {workbook,sha:digest}=button.dataset;
 const response=await fetch('/sample-rates/'+digest+'/'+workbook);
 if(!response.ok)throw Error('无法取得与此报价引用匹配的运价表，请核对版本。');
 const bytes=await response.arrayBuffer();
 if(await sha(bytes)!==digest)throw Error('文件与报价引用的摘要不符。');
 download(workbook,bytes,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}
function trialIssueText(issue){
 const source=issue.source;
 return source.file+' / '+source.sheet+'!'+source.cell+'：'+issue.reason+' '+issue.next_step;
}
function pastTrialIssues(draft){
 return (draft.past_trial_issues||[]).map(issue=>'v'+issue.case_version+' · '+trialIssueText(issue));
}
function pastTrialRejections(draft){
 return (draft.past_trial_rejections||[]).map(({case_version,source_ref,trial_id})=>{
  const source=['A','B'].includes(source_ref)?'运价表 '+source_ref:'来源 '+source_ref;
  return 'v'+case_version+' · '+source+' · 试算许可已拒绝。此许可未执行试算、未生成报价。\n许可记录 '+trial_id;
 });
}
function intakeReferenceLine(reference){
 return '资料核对规范：'+reference.file+' · '+reference.section+' · SHA-256 '+reference.sha256;
}
function quoteHistoryLines(draft){
 const labels={PENDING:'待审核',APPROVED:'已批准',CONSUMED:'已使用',REJECTED:'已拒绝',INVALIDATED:'已失效'};
 return (draft.quote_history||[]).map(record=>{
  const source=record.source;
  const reviewed=record.decision==='APPROVE' && record.review_state==='INVALIDATED'?'曾批准，现已失效':labels[record.review_state]||'未申请';
  const note=record.review_reason?['审核意见：'+record.review_reason]:[];
  return ['v'+record.case_version+' · '+source.file+' · '+record.calculation,
   source.sheet+'!'+source.band_cell+' / '+source.price_cell+' · SHA-256 '+source.sha256,
   '试算许可：'+labels[record.trial_state]+' · '+record.trial_id,
   '草稿审核：'+reviewed+(record.review_id?' · '+record.review_id:''),...note,
   ...(record.intake_reference?[intakeReferenceLine(record.intake_reference)]:[])].join('\n');
 });
}
function draftCard(c){
 const hasArchive=!!c.archivedDrafts?.length;
 const archive=hasArchive?card('后端草稿归档',`<p>已保留 ${c.archivedDrafts.length} 份只读记录，其中的审批仅供历史核对。当前后端的许可须从服务端读取。</p><div class="actions">${btn('查看归档材料','export-archive')}</div>`):'';
 if(!localDrafts() || c.locked)return archive;
 const d=currentDraft(c),a=d?.approval;
 if(hasArchive && !d?.input)return archive+card('当前后端草稿','<p>可读取当前服务中的同一案例。另建草稿可先复制案例。</p>'+btn('读取服务端状态','draft-read'));
 const activeApproval=a?.case?.id===c.id && a.case.version===d.version?a:null;
 const statuses={APPROVED:'已批准',REJECTED:'已拒绝',PENDING:'待审批',INVALIDATED:'旧批准或申请已失效',CONSUMED:'已使用'};
 const info=d?.input ? '服务端版本 '+d.version+' · '+esc(d.input.product_name)+' · '+esc(d.input.volume_cbm)+' CBM · '+esc(d.input.weight_kg)+' kg' : '请先填写货物名称、体积和重量，保存为后端草稿。';
 const controls=[btn('读取服务端状态','draft-read')];
 const selected=['A','B'].includes(d?.rate_source)?d.rate_source:'';
 const picker='<label>合成巴西海运运价<select id="draft-source"><option value="">仅分类演示</option>'+['A','B'].map(k=>'<option value="'+k+'" '+(k===selected?'selected':'')+'>运价表 '+k+' · v1</option>').join('')+'</select></label>';
 controls.push(btn('用本地模型识别客户原文','case-intake'));
 if(!d?.input)controls.push(btn('保存为后端草稿','draft-save'));
 else if(!d.review_issue && (!a || a.case.version!==d.version))controls.push(btn('申请本版审批','draft-request'));
 else if(!d.review_issue && selected && !d.trial_issue && activeApproval?.state==='APPROVED' && activeApproval.scope==='classification_trial')controls.push(btn('生成内部报价草稿','draft-calculate'));
 else if(!d.review_issue && selected && activeApproval?.state==='CONSUMED' && d.quote)controls.push(btn('申请内部草稿审核','draft-review'));
 else if(activeApproval?.state==='PENDING'){
  if(activeApproval.scope==='internal_quote_review')controls.push('<label>审核意见（选填）<textarea id="draft-review-note" maxlength="500" rows="2">'+esc(readReviewNote(activeApproval.approval_id))+'</textarea></label>');
  if(!d.review_issue)controls.push(btn('批准本版','draft-approve'));
  controls.push(btn('拒绝本版','draft-reject'));
 }
 const intake=sameInquiry(c.intake?.inquiry_text,c.text)?c.intake:null;
 const mode=savedTransport(c,c.text);
 const modes=[...new Set([...CHANNELS,'其他',...(mode?[mode]:[])])];
 const modeEvidence=intake?.evidence?.mode;
 const routePicker='<label>按当前原文核对运输方式（目的国：'+esc(c.fields.country||'待补充')+'）<select id="draft-mode">'+selectOptions(modes,mode,'待核对')+'</select>'+
  (modeEvidence?'<small>运输方式原文字段：'+esc(modeEvidence)+'</small>':'')+'</label>';
 const history=quoteHistoryLines(d||{});
 const issue=d?.trial_issue;
 const issueCard=issue?'<div class="notice"><strong>本版试算受阻</strong><p>'+esc(trialIssueText(issue))+'</p>'+workbookButton(issue.source)+'</div>':'';
 const rejections=pastTrialRejections(d||{});
 const rejectedCard=rejections.length?'<details><summary>历史拒绝的试算许可（'+rejections.length+'）</summary>'+rejections.map(line=>'<pre>'+esc(line)+'</pre>').join('')+'</details>':'';
 const pastIssues=pastTrialIssues(d||{});
 const pastCard=pastIssues.length?'<details><summary>历史受阻版本（'+pastIssues.length+'）</summary>'+pastIssues.map(line=>'<p>'+esc(line)+'</p>').join('')+'</details>':'';
 return archive+card('后端分类试算审批（合成）',(intake?'<p>'+esc(intake.status)+'</p><details><summary>依据：SOP-01 §1</summary>'+esc(intake.sop)+'<p>'+esc(intake.file)+' · '+esc(intake.sha)+'</p></details>':'')+picker+routePicker+'<p>'+info+'</p>'+(d?.review_issue?'<p>'+esc(d.review_issue)+'</p>':'')+issueCard+(d?.quote && !d.review_issue?'<p>基础运费 '+esc(d.quote.calculation)+' · '+esc(d.quote.source.file)+' / '+esc(d.quote.source.price_cell)+'</p><p>来源 SHA-256：'+esc(d.quote.source.sha256)+'</p>'+workbookButton(d.quote.source)+'<p>'+d.quote.unresolved.map(esc).join(' ')+'</p>':'')+'<p>'+ (a && a.case.version===d?.version?(a.scope==='internal_quote_review'?'内部草稿审核 · ':'试算许可 · '):'')+esc(statuses[activeApproval?.state] || '本版尚未申请')+'</p><div class="actions">'+controls.join('')+'</div>'+(history.length?'<details><summary>历版试算与审核（'+history.length+'）</summary>'+history.map((line,index)=>'<pre>'+esc(line)+'</pre>'+workbookButton(d.quote_history[index].source)).join('')+'</details>':'')+pastCard+rejectedCard+'<small>修改客户原文或试算资料后，请保存人工修改。请按当前原文核对目的国和运输方式。</small>');
}
async function saveBackend(c,fields,text,mode=selectedTransport(c,text)){
 const rate=$('#draft-source')?.value;
 if(!rate && ['A','B'].includes(c.serverDraft?.rate_source))throw Error('请选择运价表 A 或 B');
 const bindText=text!=='' || mode!=='' || c.text!=='' || !!c.intake || c.serverDraft?.input?.inquiry_text!==undefined;
 const input=draftValues(fields,bindText?text:undefined,mode);
 await draftCall(c,'save',{...(rate?{rate_source:rate}:{}),expected_version:c.serverDraft?.version || 1,input,...(bindText?{}:{form_inquiry_text:text})});
 if(c.intake && (!sameInquiry(c.intake.inquiry_text,text) || c.intake.mode!==mode))delete c.intake;
}
function caseDetail(){const c=current();if(!c)return heading('请选择一个案例','从案例库打开询价。',btn('返回案例库','cases'));const summary=draftSummary(c),stopped=c.approval==='已拒绝',gaps=missing(c.fields);return heading(esc(c.name),`${c.demo?'演示案例 · ':''}${esc(c.id.slice(0,8))} · v${summary.version} · ${c.locked?'版本已锁定':'可编辑'}`,`${btn('← 案例库','cases')}${btn('复制新案例','clone')}${btn('导出材料','export')}`)+steps(c)+draftCard(c)+`<div class="status-grid">${[['分类',summary.classificationState||summary.classification],['试算',summary.trial],['报价',summary.review],['订单',c.order],['异常',c.exception]].map(([k,v])=>`<div class="status-box"><div class="tiny">${k}状态</div>${badge(v)}</div>`).join('')}</div>${stopped?'<div class="notice">已拒绝：当前流程已停止，不能再次审批、生成试算或登记订单。可复制为新案例重新识别。</div>':''}<div class="grid"><div>${card('01 / 客户询价',`<label>客户 / 案例名称<input id="case-name" value="${esc(c.name)}" ${c.locked?'disabled':''}></label><label class="spaced">粘贴客户询价<textarea id="inquiry" ${c.locked?'disabled':''} placeholder="例如：目的国：德国，货名：收纳盒，货物类别：普货，2方，320kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP">${esc(c.text)}</textarea></label><div class="actions spaced">${btn('提取需求','extract',true,c.locked?'disabled':'')}<span class="tiny">${localDrafts()?'自然语言询价可调用本地模型；数量按原文核对。':'规则提取 · 未明确表达的字段保留待补充'}</span></div>`)}${card('02 / 需求识别与人工确认',`<div class="notice ${gaps.length?'':'green'}">${gaps.length?'完整运输方案待核对：'+gaps.map(k=>FIELDS[k]).join('、'):'字段已填齐。请核对原文和货物类别后进行人工确认。'}</div>${customerNotes(c)}${followupPanel(c)}<form id="fields-form"><div class="form-grid">${Object.keys(FIELDS).map(k=>fieldInput(c,k)).join('')}</div><div class="actions spaced">${btn('保存人工修改','save-fields',false,c.locked?'disabled':'')}${btn('确认分类','confirm-class',true,c.locked||c.classification==='已确认'?'disabled':'')}</div></form>`)}${card('03 / 渠道匹配',previousTrials(c)+channels(c),badge(selectedBase(c)?baseChannel:c.selected||(brazilEstimate(c)?'已有基础试算':'待选择')))}${selectedBase(c)?card('04 / 已选巴西海运基础运费','<p>'+esc(c.serverDraft.quote.calculation)+'</p><p>'+esc(internalReview(c))+' · 到门派送、清关及到货日期待核。</p>'+btn('查看试算记录','export')):card('04 / 一次审批与试算',`<p>分类确认后，锁定选定渠道、全部输入和来源规则。批准将生成试算；拒绝立即结束当前流程。</p><div class="actions spaced">${btn('锁定版本并申请审批','request',true,c.locked||c.classification!=='已确认'?'disabled':'')}${badge(c.approval)}</div>${c.approval==='待审批'?`<div class="notice spaced">审批只由当前操作人员点击作出；系统不会自动批准。请核对右侧来源及输入快照。</div><div class="actions">${btn('人工批准 · 生成试算','approve',true)}<button class="danger" data-action="reject">拒绝并停止</button></div>`:''}${c.trial==='已生成'?`<div class="divider"></div><span class="tiny">${c.snapshot.row.rule.demo?'演示试算 · 非真实报价':'报价试算 · 需核验实际适用性'}</span><div class="price">${money(c.snapshot.row.total,c.snapshot.row.rule.currency)} <small>${c.snapshot.row.rule.currency}</small></div><p>基础费用 ${money(c.snapshot.row.base,c.snapshot.row.rule.currency)} + 附加费用 ${money(c.snapshot.row.extra,c.snapshot.row.rule.currency)}；计费量 ${c.snapshot.row.quantity.toFixed(2)} ${c.snapshot.row.rule.basis}</p><p class="tiny">DAP 演示规则不含目的地进口税费。其他规则依照来源说明，不推断未列费用已包含。</p><div class="actions spaced">${c.order==='未下单'?btn('重选货运方式','reselect-channel'):''}${btn('报价说明 / 复盘','export')}${btn('进入订单跟踪','orders',true)}</div>`:''}`)}</div><div>${card('版本与审批控制',`<label>操作人（本地记录，非认证身份）<input id="actor" value="${esc(state.actor)}" maxlength="60"></label><p class="tiny spaced">修改已锁定输入不会覆盖原报价。每次审批绑定一个不可在界面编辑的快照；复制后重新确认。</p><div class="actions spaced">${badge(c.locked?'版本已锁定':'版本可编辑')}${badge('单次审批')}</div>`)}${card('来源追踪',sourceTrace(c))}${card('人工修改与审批日志',c.logs.length?c.logs.slice().reverse().map(l=>`<div class="log"><strong>${esc(l.action)}</strong><small>${esc(l.actor)} · v${l.version} · ${date(l.at)}</small>${l.details?`<details><summary>详情</summary><pre>${esc(l.details)}</pre></details>`:''}</div>`).join(''):'<p>尚无操作记录。</p>')}</div></div>`}
function sopSearch(){
 if(!document.querySelector('meta[name="local-inquiries"]'))return '';
 return card('巴西海运 · 合成操作规范', `<form id="sop-search"><label>查询问题<input name="question" required maxlength="500" placeholder="巴西海运试算需要哪些资料？"></label><button>查询依据</button></form><p id="sop-result" role="status"></p>`);
}
async function submitSop(event){
 event.preventDefault();
 const form=event.currentTarget, output=$('#sop-result'), button=form.querySelector('button');
 button.disabled=true;
 output.textContent='正在核对规范…';
 try{
  const response=await fetch('/sop-lookup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question:form.elements.question.value})});
  const data=await response.json();
  if(!response.ok)throw Error(data.error || '查询失败');
  output.textContent=data.source ? [data.source.sop,data.source.file,data.source.title,'SHA-256 '+data.source.sha].join(' · ') : data.message;
 }catch(error){output.textContent=error.message;}finally{button.disabled=false;}
}
function sources(){return heading('报价来源库','导入结构化规则，保留文件哈希和单元格定位。未经人工核验的规则不允许计算。',btn('下载规则模板','template'))+sopSearch()+`<div class="notice">请从实际报价表整理 JSON 规则并填写原始文件名、原文件 SHA、工作表、单元格及版本。本页面记录导入 JSON 的 SHA；原始文件可另行上传核对 SHA。导入不会自动标记为已核验。</div>${card('导入与核验',`<div class="actions"><label class="file-label">导入规则 JSON<input type="file" id="import-rules" accept=".json,application/json"></label><label class="file-label">计算原始报价文件 SHA<input type="file" id="hash-file"></label>${btn('载入演示规则与案例','load-demo')}</div><p id="file-hash" class="sources spaced">所有文件均在浏览器本地处理。</p>`)}<section class="card"><div class="card-head"><h2>来源规则 · ${state.rules.length}</h2>${badge('保留版本快照')}</div><div class="table-wrap"><table><thead><tr><th>规则 / 渠道</th><th>适用范围</th><th>来源与版本</th><th>核验</th><th></th></tr></thead><tbody>${state.rules.map((r,i)=>`<tr><td><b>${esc(r.channel)}</b><small>${esc(r.id)}${r.demo?' · 演示':''}</small></td><td>${esc(r.country)} / ${esc(r.category)}<small>${r.maxWeight}kg · ${r.maxVolume}m³ · ${r.transitDays}天</small><small>${esc(r.delivery)} / ${esc(r.customs)} / ${esc(r.tax)}</small></td><td><details><summary>${esc(r.file)} · ${esc(r.version)}</summary><div class="sources">${esc(r.sheet)}!${esc(r.cell)}<br>导入 SHA: ${esc(r.sha)}<br>原文件: ${esc(r.originalFile||'演示 / 未提供')}<br>原 SHA: ${esc(r.originalSha||'未提供')}<br>规则: ${r.rate} ${r.currency}/${r.basis}，最低${r.min}<br>待确认：${esc(r.pending.join('；')||'无')}</div></details></td><td>${badge(r.verified?'已确认':'待核验')}</td><td>${!r.verified?`<button data-verify="${i}">人工核验</button>`:'<span class="tiny">核验人：'+esc(r.verifiedBy||'演示数据')+'</span>'}</td></tr>`).join('')||'<tr><td colspan="5" class="empty">暂无来源。导入规则或载入演示数据开始。</td></tr>'}</tbody></table></div></section>${card('规则模板说明',`<p>每条规则包含目的国、货类、渠道、服务需求、体积/重量上限、时效、币种、计价单位、最低价和附加费。单位支持 kg、m3、shipment；kg 规则可使用明确的体积计重系数。缺少适用范围、未确认费用或未核验来源时不生成报价。</p><p>源 Excel、PDF 不会被自动解读为有效运价。可用「下载规则模板」整理本机 AI 报价系统的输出后导入。</p>`)}`}
function orderQuoteBasis(c){
 if(hasLockedSnapshot(c)){
  const {version,fields,row}=c.snapshot;
  const amount=c.trial==='已生成' && c.approval==='已确认'?' · '+esc(money(row.total,row.rule.currency))+' '+esc(row.rule.currency):'';
  return '<p>浏览器锁定试算 v'+esc(version)+' · '+esc(fields.country)+' · '+esc(row.channel)+amount+'</p>';
 }
 const d=currentDraft(c);
 if(d?.input){
  const source=['A','B'].includes(d.rate_source)?' · 运价表 '+d.rate_source:'';
  const quote=!d.review_issue && brazilEstimate(c)?.quote;
  const amount=quote?'基础运费 '+esc(quote.base_freight_usd)+' USD · '+esc(quote.source.file)+' / '+esc(quote.source.price_cell)+'。':esc(d.review_issue || draftSummary(c).trial)+'。';
  return '<p>上次读取的内部草稿 v'+esc(d.version)+source+'</p><p>'+amount+'最终应付待核定。订单登记需使用已批准的浏览器锁定试算。</p>';
 }
 if(c.archivedDrafts?.length)return '<p>导入的后端记录仅供查阅。可在案例详情核对当前草稿。</p>';
 return '<p>请在案例详情选择渠道、锁定版本并完成人工试算审批。</p>';
}
function orderRegistration(c){
 const disabled=canPlaceOrder(c)?'':'disabled';
 return card('客户确认与订单登记',`<h3>${esc(c.name)}</h3>${orderQuoteBasis(c)}
 <label class="check spaced"><input type="checkbox" id="customer-confirmed" ${disabled}>我已取得客户对该锁定版本的确认。订单仅在本机登记，演示案例使用模拟确认。</label>
 <div class="actions spaced">${btn('登记客户下单','place-order',true,disabled)}${btn('查看报价版本','detail')}</div>`);
}
function orderPage(){const c=current();return heading('订单与物流跟踪','登记客户下单、订舱、报关、提舱、运输节点和异常。当前位置来自人工记录。','<a href="tracking.html">箱货跟踪 ↗</a> '+btn('查看全部订单','cases'))+`<select class="select-case" id="active-case" aria-label="选择订单案例">${selectOptions(state.cases.map(x=>x.id),active,'选择案例').replace(/>([a-f\d-]{36})</g,(m,id)=>'>'+esc(state.cases.find(x=>x.id===id)?.name||id)+'<')}</select>${!c?'<div class="empty">请先新建询价案例。</div>':`<div class="spaced status-grid">${[['报价',draftSummary(c).review],['订单',c.order],['异常',c.exception]].map(([t,s])=>`<div class="status-box"><div class="tiny">${t}</div>${badge(s)}</div>`).join('')}</div><div class="grid"><div>${orderRegistration(c)}${card('新增物流节点',`<div class="form-grid"><label>节点<select id="event-node">${['已订舱','已报关','已提舱','运输中','目的港到达','清关中','派送中','已签收'].map(x=>`<option>${x}</option>`).join('')}</select></label><label>货物当前位置<input id="event-location" placeholder="城市 / 港口 / 仓库"></label><label>说明<input id="event-note" placeholder="提单号、节点说明等"></label></div><label class="check spaced"><input type="checkbox" id="event-exception">本节点存在异常，需要跟进</label><div class="actions spaced">${btn('保存节点','add-event',true,['未下单','已停止'].includes(c.order)?'disabled':'')}${btn('标记异常已解决','resolve-exception',false,c.exception==='无异常'?'disabled':'')}</div>`)}${card('运输节点时间线',c.events.length?c.events.slice().reverse().map(e=>`<div class="log"><strong>${esc(e.node)} · ${esc(e.location)}</strong>${e.exception?' '+badge('节点曾报异常'):''}<small>${date(e.at)}</small><p>${esc(e.note)}</p></div>`).join(''):'<div class="empty">尚未登记订单或物流节点。</div>')}</div><div>${card('当前货物位置',`<div class="route-icon">⌖</div><h2 class="spaced">${esc(c.events.at(-1)?.location||'待补充')}</h2><p>${c.events.length?'最后更新：'+date(c.events.at(-1).at):'尚无定位记录'}</p><p class="tiny">仅显示人工登记，不代表实时 GPS 或承运商返回。</p>`)}${hasLockedSnapshot(c)?card('锁定版本来源',sourceTrace(c)):''}</div></div>`}`}
const demoStages=[['客户询价','把客户的自然语言询价变为可核对的业务输入。','打开演示询价，检查原文。未写明的需求保持空白。'],['需求识别','让缺失信息和分类不确定性显式出现。','提取字段，核对证据，再亲自点击「确认分类」。'],['渠道推荐','比较多渠道，不把无数据误当作可报价。','检查每种渠道的适用条件与来源，选择可直接计算的渠道。'],['报价','建立一份有来源、版本和规则的报价快照。','点击「锁定版本并申请审批」，查看右侧输入和 SHA。'],['人工审批','人有最终决定权，拒绝立即停止。','本人点击批准或拒绝。拒绝后只能复制新案例，不能重试原审批。'],['下单','将客户确认与报价版本绑定。','批准生成试算后，在订单页记录客户对该版本的确认。'],['物流跟踪','用可追溯节点闭合服务链路。','记录订舱、报关、位置与异常；导出复盘用于参赛展示。']];
function demoPage(){const d=demoStages[demoStep];return heading('一票货的旅程，一次可解释的演示。','比赛演示模式 · 所有价格与案例均明确标记为演示，不触发真实业务。',btn('载入 / 打开演示案例','load-demo',true))+`<div class="demo-layout"><div class="demo-side">${demoStages.map((x,i)=>`<button data-demo="${i}" class="${i===demoStep?'active':''}">${String(i+1).padStart(2,'0')}　${x[0]}</button>`).join('')}</div><div>${card(d[0],`<div class="big-number">${String(demoStep+1).padStart(2,'0')}</div><h2>${d[1]}</h2><p class="spaced">${d[2]}</p><div class="notice green spaced">演示导航只切换讲解，不会替人批准。实际状态通过案例页的人工操作推进。</div><div class="actions spaced">${btn('打开实际操作','demo-operate',true)}${btn('上一步','demo-prev',false,demoStep===0?'disabled':'')}${btn('下一步 →','demo-next',false,demoStep===6?'disabled':'')}</div>`)}<div class="stats" style="grid-template-columns:repeat(3,1fr)">${[['可解释','原文证据 + 来源 SHA'],['人工可控','一次审批 + 拒绝终止'],['不确定性可见','待补充 + 待核验 + 人工询价']].map(([a,b])=>`<div class="stat"><h3>${a}</h3><p class="tiny">${b}</p></div>`).join('')}</div>${card('展示材料与证据',`<p>可以从实际案例导出报价说明、流程复盘和参赛讲稿。真实业务效果、节省时间和报价准确率尚未测量，材料不会填入虚构指标。</p><div class="actions spaced">${btn('导出当前案例展示材料','export',false,current()?'':'disabled')}${btn('复制演示案例','demo-clone',false,demoCase()?'':'disabled')}</div>`)}</div></div>`}
function backendReport(c,d=currentDraft(c)){
 const q=d.quote, a=d.approval;
 const lines=['# 内部试算记录（合成）',c.name,'案例 '+c.id+' · 后端版本 v'+d.version,
  '目的国：'+(d.input.destination_country||'目的地待人工确认'),'品名：'+d.input.product_name,'总体积：'+d.input.volume_cbm+' CBM','总毛重：'+d.input.weight_kg+' kg'];
 if(d.input.inquiry_text!==undefined){
  lines.push('运输方式：'+(d.input.transport_mode||'待核对'),'客户原文：'+(d.input.inquiry_text||'未填写'));
 }
 if(d.review_issue)lines.push(d.review_issue);
 if(d.review_issue && q){
  lines.push('旧版试算仅供历史核对。');
 }else if(q){
  lines.push('基础运费：'+q.base_freight_usd+' USD',q.calculation,'最终应付：待核定',
   '运价来源：'+q.source.file+' / '+q.source.sheet+'!'+q.source.price_cell,
   'SHA-256：'+q.source.sha256,...q.unresolved);
  if(q.intake_reference)lines.push(intakeReferenceLine(q.intake_reference),q.intake_reference.text);
  else lines.push('本版未留存资料核对规范的引用。');
 }else if(d.trial_issue)lines.push('本版试算受阻，未生成基础运费。',trialIssueText(d.trial_issue));
 else lines.push(d.unbound_inquiry?'当前原文尚无已核对的基础运费。':'本版尚未生成基础运费。');
 const states={PENDING:'待审批',APPROVED:'已批准',REJECTED:'已拒绝',CONSUMED:'已使用',INVALIDATED:'已失效'};
 if(a?.case.version===d.version && a.case.id===c.id){
  lines.push((a.scope==='internal_quote_review'?'内部草稿审核':'试算许可')+'：'+states[a.state],
   '审批记录：'+a.approval_id);
  if(a.scope!=='internal_quote_review')lines.push('本版内部草稿尚未送审。');
 }else lines.push(d.unbound_inquiry?'当前原文尚无对应审批。':'本版尚无审批记录。');
 const history=quoteHistoryLines(d);
 if(d.unbound_inquiry && !history.length){
  const prior=c.serverDraft;
  if(prior.quote)history.push('旧版字段试算：'+prior.quote.calculation);
  if(prior.approval)history.push('旧版审批：'+prior.approval.approval_id+' · '+(states[prior.approval.state]||prior.approval.state));
 }
 if(history.length)lines.push('','历版试算与审核',...history);
 const rejections=pastTrialRejections(d);
 if(rejections.length)lines.push('','历史拒绝的试算许可',...rejections);
 const pastIssues=pastTrialIssues(d);
 if(pastIssues.length)lines.push('','历史受阻版本',...pastIssues);
 lines.push('本记录仅供团队复核模拟业务。');
 return lines.join('\n');
}
async function refreshReport(c){
 if(localDrafts() && (c?.serverDraft?.input || c?.archivedDrafts?.length))await draftCall(c,'read');
}
function archiveReport(c){
 const parts=['# 后端草稿归档（只读）','以下记录来自浏览器保存的历史快照。当前服务中的审批另行核对。'];
 for(const entry of c.archivedDrafts){
  parts.push('', '归档来源：'+entry.source);
  try{parts.push(backendReport(c,entry.draft));}
  catch{parts.push('旧版草稿原始记录：',JSON.stringify(entry.draft,null,2));}
  if(entry.draft.input.inquiry_text===undefined && entry.form?.text)parts.push('同案浏览器记录的客户原文（旧版后端未绑定）：'+entry.form.text);
 }
 return parts.join('\n');
}
function channelComparison(c){
 const lines=['# 货运方案对比',c.name,'案例 '+c.id,'金额按各版试算时的资料和原币种列示，时效为运价规则中的预计天数。'];
 function append(snapshot,label){
  const {row,fields,version}=snapshot,rule=row.rule;
  lines.push('',label+' · v'+version+' · '+row.channel+(rule.demo?'（演示运价）':''),
   '货物：'+fields.goods+' · '+fields.weight+' kg · '+fields.volume+' m³',
   '试算金额：'+money(row.total,rule.currency)+' '+rule.currency+' · 预计 '+rule.transitDays+' 天',
   '基础费用：'+money(row.base,rule.currency)+' · 附加费：'+money(row.extra,rule.currency),
   '来源：'+rule.file+' / '+rule.sheet+'!'+rule.cell+' · '+rule.version);
 }
 if(c.trial==='已生成' && c.snapshot)append(c.snapshot,'当前方案');
 else lines.push('当前版本尚无已完成的试算。');
 for(const previous of [...(c.previousTrials||[])].reverse())append(previous,'历史方案');
 return lines.join('\n');
}
function report(c,type){if(!c)return '请先选择案例';if(type===archiveReportType)return archiveReport(c);if(type==='货运方案对比')return channelComparison(c);if(c.serverDraft?.input && !(hasLockedSnapshot(c) && browserReportTypes.includes(type)))return backendReport(c);const r=c.snapshot?.row;const head=`# ${type}｜${c.name}\n\n案例 ${c.id} · v${c.version}\n${c.demo||r?.rule.demo?'【演示材料，不是真实报价或业务承诺】':'【工作台试算材料，需业务核验】'}\n\n`;const fields=Object.entries(FIELDS).map(([k,l])=>`- ${l}：${c.fields[k]||'待补充'}`).join('\n');const quotation=r&&c.trial==='已生成'?`\n\n## 报价试算\n渠道：${r.channel}\n总额：${money(r.total,r.rule.currency)}\n基础：${money(r.base,r.rule.currency)}；附加费：${money(r.extra,r.rule.currency)}\n计费量：${r.quantity} ${r.rule.basis}；单价：${r.rule.rate}；最低价：${r.rule.min}\n来源：${r.rule.file} / ${r.rule.sheet}!${r.rule.cell}\n版本：${r.rule.version}\nSHA-256：${r.rule.sha}\n原文件：${r.rule.originalFile||'未提供'} / ${r.rule.originalSha||'未提供'}\n附加费明细：${r.rule.surcharges.map(x=>x.name+' '+money(x.amount,r.rule.currency)).join('；')}\n待确认项：${r.rule.pending.join('；')||'无已登记项；实际适用性需核验'}\n规则：计费量×单价，与最低价取大，再加附加费。按原币种列示，未转换汇率。\n\n输入快照：\n${JSON.stringify(c.snapshot.fields,null,2)}`:'\n\n报价尚未生成，不应作为正式报价发送。';const audit=`\n\n## 流程与记录\n分类：${c.classification}；试算：${c.trial}；报价：${c.quote}；订单：${c.order}；异常：${c.exception}\n${c.logs.map(l=>`- ${date(l.at)} ${l.actor} ${l.action} v${l.version} ${l.details}`).join('\n')}\n\n## 物流\n${c.events.map(e=>`- ${date(e.at)} ${e.node} / ${e.location} / ${e.note}`).join('\n')||'暂无记录'}`;const pitch=type==='参赛展示材料'?'\n\n## 演示主线\n客户询价 → 需求识别 → 渠道推荐 → 报价快照 → 人工审批 → 客户下单登记 → 物流跟踪。\n创新点：来源追踪、可见的不确定性、版本锁定与单次审批。\n实测商业指标：尚未测量。真实运价、认证审批和承运商连接：尚未接入。':'';return head+fields+quotation+(type==='正式报价说明'?'':audit)+pitch+'\n\n说明：数据来自当前浏览器本地工作台；非认证审计。实际服务、费用范围与客户承诺须另行核验。';}
function reportTypes(c){
 const types=hasLockedSnapshot(c)?[...browserReportTypes]:[];
 if(c.serverDraft?.input)types.push(liveReportType);
 if(c.archivedDrafts?.length)types.push(archiveReportType);
 if(!types.length)types.push(...browserReportTypes);
 if(c.previousTrials?.length)types.push('货运方案对比');
 return types;
}
function showReport(c,type){
 $('#report').value=report(c,type);
 const picker=$('#archive-copy-picker');
 if(picker)picker.hidden=type!==archiveReportType;
}
function copySourceCase(c){
 const type=view==='export'?$('#report-type')?.value:null;
 let draft,form=c,source;
 if(type===archiveReportType){
  rememberLegacyForm(c);
  const archives=c.archivedDrafts;
  const selected=archives.length===1?'0':$('#archive-copy-version')?.value;
  if(!/^\d+$/.test(selected??'') || !archives[Number(selected)])throw Error('请选择要复制的归档版本');
  const entry=archives[Number(selected)];
  draft=entry.draft;form=entry.form;source=entry.source+'（只读归档）';
 }else if(type===liveReportType){
  draft=c.serverDraft;
  if(!draft?.input)throw Error('请重新读取要复制的服务端版本');
  source='当前后端';
 }
 const copy=cloneCase(c);
 if(draft){
  Object.assign(copy,formFromDraft(draft,form));
  if(draft.input.transport_mode)copy.copiedTransport={text:copy.text,mode:draft.input.transport_mode};
  log(copy,'复制资料来源','工作台',source+' v'+draft.version+' · '+c.id);
 }else{
  const mode=savedTransport(c,c.text);
  if(mode)copy.copiedTransport={text:copy.text,mode};
 }
 return copy;
}
function exportPage(){
 const c=current();
 const title=heading('让过程可复盘，让成果可展示。','从当前案例生成报价说明、流程复盘或参赛材料。保留来源与真实状态。',btn('返回当前案例','detail'));
 if(!c)return title+'<div class="empty">请先选择一个案例。</div>';
 const types=reportTypes(c);
 const chooser=c.archivedDrafts?.length>1?`<span id="archive-copy-picker" ${types[0]===archiveReportType?'':'hidden'}><label>复制哪份归档<select id="archive-copy-version"><option value="">选择归档记录</option>${c.archivedDrafts.map(({draft,source},i)=>`<option value="${i}">${i+1} · v${esc(draft.version)} · ${esc(source)}</option>`).join('')}</select></label></span>`:'';
 return title+card('材料类型',`<div class="actions"><select id="report-type" style="width:auto">${types.map(x=>`<option>${x}</option>`).join('')}</select>${btn('复制文字','copy-report',true)}${btn('下载 Markdown','download-report')}${btn('打印 / PDF','print')}${chooser}${btn('按所选材料复制案例','clone')}</div><textarea id="report" class="spaced" style="min-height:460px" readonly>${esc(report(c,types[0]))}</textarea>`)+card('数据备份与迁移',`<p>浏览器备份包含案例、规则、快照和本地记录。后端草稿以只读归档保留，当前服务的审批状态需重新读取。</p><div class="actions spaced">${btn('下载完整备份','backup')}${restoreControls()}</div>`);
}
function render(){const nav=[['overview','◫','工作台概览'],['cases','▤','询价与案例'],['sources','▦','报价来源库'],['orders','⇢','订单与物流'],['demo','▷','比赛演示']];$('#app').innerHTML=`<div class="shell"><aside class="sidebar"><div class="brand"><div class="brand-icon">↗</div><div><strong>FreightPilot</strong><small>AGENT WORKSPACE</small></div></div><div class="nav-label">WORKSPACE</div><nav class="nav">${nav.map(([id,icon,t])=>`<button data-nav="${id}" class="${view===id||view==='detail'&&id==='cases'?'active':''}"><span>${icon}</span>${t}</button>`).join('')}<a href="rates.html"><span>☑</span>运价确认</a><a href="tracking.html"><span>▣</span>箱货跟踪</a><a href="fx.html"><span>⇄</span>参考汇率换算</a></nav><div class="sidebar-foot"><span class="dot"></span>本机工作台<br>可解释 · 可追溯 · 人工可控<div style="margin-top:14px;color:var(--faint)">VERSION 1.0 / DEMO READY</div></div></aside><main class="main"><header class="topbar"><div>工作空间 <span style="margin:0 12px;color:var(--faint)">/</span> <b>${nav.find(x=>x[0]===view)?.[2]||'案例详情'}</b></div><div class="top-actions"><span class="pill">仅本地存储 · 未连接实盘</span><span>${esc(state.actor)}</span><div class="avatar">FP</div></div></header><div class="content">${({overview, cases:caseList,detail:caseDetail,sources,orders:orderPage,demo:demoPage,export:exportPage}[view]||overview)()}<footer class="footer"><span>FREIGHTPILOT · 货代 Agent 参赛与报价工作台</span><span>所有自动化，都有清晰的人类控制点。</span></footer></div></main></div>`;bind();}
async function sha(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('')}
function demoCase(){
 return current()?.demo ? current() : state.cases.find(c=>c.demo);
}
async function addDemoCase(){
 const expected=storedText;
 const response=await fetch('demo-rates.json');
 if(!response.ok)throw Error('演示来源载入失败');
 const bytes=await response.arrayBuffer();
 const hash=await sha(bytes);
 const {rules}=JSON.parse(new TextDecoder().decode(bytes));
 const newRules=rules.filter(rule=>!state.rules.some(existing=>existing.demo && existing.id===rule.id && existing.sha===hash))
  .map(rule=>({...validateRule(rule),file:'demo-rates.json',sha:hash,verified:true,demo:true}));
 const demo=newCase('北辰家居 · 德国普货演示');
 demo.demo=true;
 demo.text='目的国：德国，货名：塑料收纳盒，货物类别：普货，2方，320kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP';
 const parsed=extract(demo.text);
 demo.fields=parsed.fields;
 demo.evidence=parsed.evidence;
 log(demo,'载入演示询价','系统','未执行分类确认或人工批准');
 const next={...state,cases:[demo,...state.cases],rules:[...state.rules,...newRules],demoLoaded:true};
 await persist(next,expected);
 state=next;
 return demo;
}
let loadingDemo;
async function selectDemo(){
 let demo=demoCase();
 if(!demo){
  loadingDemo??=addDemoCase().finally(()=>{loadingDemo=undefined;});
  demo=await loadingDemo;
 }
 active=demo.id;
}
function download(name,text,type='application/json'){const url=URL.createObjectURL(new Blob([text],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
function fieldsFromForm(){return Object.fromEntries(new FormData($('#fields-form')))}
function assertSavedInputs(c){
 if(!c||c.locked||!$('#fields-form'))return;
 const fields=fieldsFromForm();
 const source=$('#draft-source');
 const savedSource=['A','B'].includes(c.serverDraft?.rate_source)?c.serverDraft.rate_source:'';
 if(typeof source?.value==='string' && source.value!==savedSource)throw Error('请先保存所选运价表');
 const pick=$('#draft-mode');
 if(sameInquiry(pick?.confirmedText,c.text) && pick.value!==savedTransport(c,c.text))throw Error('请先保存所选运输方式');
 if(Object.keys(FIELDS).some(k=>String(fields[k]??'')!==String(c.fields[k]??''))||$('#case-name').value!==c.name||!sameInquiry($('#inquiry').value,c.text))throw Error('存在未保存修改，请先保存人工修改，再重新确认分类；尚未申请审批');
}
async function action(a){
 if(a!=='confirm-restore' && a!=='cancel-restore')requireCurrentStorage(storedText,a==='backup');
 const c=current();if(a==='request'||a==='confirm-class')assertSavedInputs(c);switch(a){
 case 'copy-followup':case 'copy-service-followup':{
  assertSavedInputs(c);
  const field=a==='copy-followup'?'#customer-followup':'#service-followup';
  await navigator.clipboard.writeText($(field).value);toast('补问已复制');return;
 }
 case 'case-intake':{
  if(c.locked)throw Error('版本已锁定');
  const editor=$('#fields-form'), text=$('#inquiry').value, name=$('#case-name').value;
  const snapshot=()=>JSON.stringify([fieldsFromForm(),$('#draft-source')?.value,$('#draft-mode')?.value]);
  const inputsBefore=snapshot(), beforeDraft=c.serverDraft;
  const sameEditor=()=>current()===c && $('#fields-form')===editor && $('#inquiry')?.value===text &&
   $('#case-name')?.value===name && snapshot()===inputsBefore;
  toast('本地模型正在识别询价');
  const res=await fetch('/case-intake',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:text})});
  const recognized=await res.json();
  if(!res.ok)throw Error(recognized.error || '识别失败');
  if(!sameEditor() || c.serverDraft!==beforeDraft)throw Error('案例已变化，请核对当前表单后重新识别。');
  if(beforeDraft?.input)await saveBackend(c,recognized.fields,text,recognized.mode);
  c.text=text;c.name=name.trim()||c.name;
  edit(c,recognized.fields,'本地模型','模型写入字段',recognized.status);
  c.evidence=recognized.evidence;c.intake={...recognized,inquiry_text:text};
  await persist();
  // Saving an existing draft is asynchronous too. Its receipt belongs to the
  // original case; keep any later edits or navigation visible in the browser.
  if(sameEditor())render();
  else if(current()===c && $('#fields-form')===editor)toast('已记录上次识别结果，请核对并保存当前修改。');
  return;
 }
 case 'draft-read':
  assertSavedInputs(c);
  await draftCall(c,'read');
  if(!c.serverDraft.input && c.archivedDrafts?.length)toast('当前后端没有这份草稿，归档可继续查看');
  break;
 case 'draft-save':{
  const fields=fieldsFromForm(),text=$('#inquiry').value,name=$('#case-name').value.trim();
  await saveBackend(c,fields,text);
  edit(c,fields,state.actor);c.text=text;c.name=name||c.name;break;
 }
 case 'draft-calculate':case 'draft-review':case 'draft-request':case 'draft-approve':case 'draft-reject':{
  assertSavedInputs(c);const d=c.serverDraft;
  if(!d?.input)throw Error('请先读取当前后端草稿，归档审批仅供查阅');
  const current=currentDraft(c);
  if(current.review_issue){
   const pending=current.approval;
   const canReject=a==='draft-reject' && pending?.state==='PENDING' &&
    pending.case?.id===c.id && pending.case.version===current.version;
   if(!canReject)throw Error(current.review_issue);
  }
  const text=sameInquiry(c.text,d.input.inquiry_text)?d.input.inquiry_text:c.text;
  const values=draftValues(c.fields,d.input.inquiry_text===undefined?undefined:text,savedTransport(c,c.text));
  if(Object.keys({...values,...d.input}).some(k=>values[k]!==d.input[k]))throw Error('页面和后台草稿不同，请先核对并保存字段');
  if(($('#draft-source')?.value||'')!==(['A','B'].includes(d.rate_source)?d.rate_source:''))throw Error('请先保存所选运价表');
  if(a==='draft-request'||a==='draft-review')await draftCall(c,a.slice(6),{input:values,version:d.version});
  else {
   const body={id:d.approval.approval_id,version:d.version,revision:d.approval.revision,hash:d.approval.snapshot_hash};
   const reason=$('#draft-review-note')?.value?.trim();
   if(reason && d.approval.scope==='internal_quote_review' && (a==='draft-approve'||a==='draft-reject'))body.reason=reason;
   await draftCall(c,a.slice(6),body);
   if(a==='draft-approve'||a==='draft-reject')writeReviewNote(body.id,'');
  }
  break;
 }
 case 'new':{const n=newCase();state.cases.unshift(n);active=n.id;view='detail';break;}
 case 'overview':case 'cases':case 'sources':case 'orders':case 'demo':case 'detail':view=a;render();return;
 case 'export':{
  assertSavedInputs(c);
  const previous=c?.serverDraft;
  try{await refreshReport(c);}
  catch(error){
   if(current()!==c || c.serverDraft!==previous)throw error;
   assertSavedInputs(c);
   if(hasLockedSnapshot(c)){
    archiveDraft(c,previous,'本机上次读取的后端记录');
    delete c.serverDraft;
    toast('当前后端暂不可用，显示浏览器锁定记录');
   }else{
    if(previous?.input || !c.archivedDrafts?.length)throw error;
    toast('当前后端暂不可用，显示只读归档');
   }
  }
  view=a;break;
 }
 case 'export-archive':{
  assertSavedInputs(c);
  view='export';render();
  $('#report-type').value=archiveReportType;showReport(c,archiveReportType);return;
 }
 case 'cancel-restore':pendingRestore=null;restoreSelection++;render();return;
 case 'confirm-restore':{
  if(!pendingRestore)return;
  const {data:next,expected}=pendingRestore;
  try{await persist(next,expected);}
  catch(error){
   if(error instanceof StorageConflict){pendingRestore=null;restoreSelection++;render();}
   toast('恢复失败：'+error.message);return;
  }
  state=next;active=next.cases[0]?.id;pendingRestore=null;restoreSelection++;filter={};view='overview';
  render();toast('备份已恢复');return;
 }
 case 'load-demo':await selectDemo();view='detail';render();return;
 case 'extract':{if(c.locked)throw Error('版本已锁定');const text=$('#inquiry').value,parsed=extract(text);
  if(localDrafts() && (!parsed.fields.goods || !parsed.fields.country) && text.trim()){
   return action('case-intake');
  }
  if(c.serverDraft?.input)await saveBackend(c,parsed.fields,text);c.name=$('#case-name').value.trim()||'未命名询价';c.text=text;edit(c,parsed.fields,state.actor);c.evidence=parsed.evidence;log(c,'提取需求','规则提取器','仅提取明确字段，缺失项留空');break;}
 case 'save-fields':{
  const fields=fieldsFromForm(),text=$('#inquiry').value,name=$('#case-name').value.trim();
  const same=(x,y)=>[...new Set([...Object.keys(x||{}),...Object.keys(y||{})])].every(k=>String(x?.[k]??'')===String(y?.[k]??''));
  // A changed rate table or transport mode is a change to the backend draft even when the form fields match.
  const d=c.serverDraft,picked=$('#draft-source')?.value;
  const draftChanged=!!d?.input && ((picked!==undefined && (picked||'')!==(['A','B'].includes(d.rate_source)?d.rate_source:'')) ||
   selectedTransport(c,text)!==savedTransport(c,text));
  if(same(fields,c.fields) && text===c.text && (name||c.name)===c.name && !draftChanged){toast('没有改动，无需保存');return;}
  if(c.serverDraft?.input)await saveBackend(c,fields,text);
  edit(c,fields,state.actor);c.name=name||c.name;c.text=text;toast('人工修改已保存，分类需要重新确认');break;
 }
 case 'confirm-class':{if(JSON.stringify(fieldsFromForm())!==JSON.stringify(c.fields))throw Error('请先保存字段修改再确认分类');confirmClassification(c,state.actor);break;}
 case 'reselect-channel':{
  reselectChannel(c,state.actor);await persist();render();
  const first=$('[name=channel]:not(:disabled)');
  first?.closest('section')?.scrollIntoView({block:'start'});first?.focus({preventScroll:true});return;
 }
 case 'request':requestApproval(c,state.rules,state.actor);break;
 case 'approve':decide(c,true,state.actor);break;
 case 'reject':decide(c,false,state.actor);break;
 case 'clone':{if(!c)throw Error('请先选择案例');assertSavedInputs(c);const n=copySourceCase(c);n.demo=c.demo;state.cases.unshift(n);active=n.id;view='detail';break;}
 case 'place-order':placeOrder(c,state.actor,$('#customer-confirmed').checked);break;
 case 'add-event':addEvent(c,{node:$('#event-node').value,location:$('#event-location').value.trim(),note:$('#event-note').value.trim(),exception:$('#event-exception').checked},state.actor);break;
 case 'resolve-exception':
  if(c.exception!=='异常待处理')throw Error('当前没有待处理异常');
  c.exception='无异常';log(c,'人工确认异常已解决',state.actor);break;
 case 'clear-filters':filter={};break;
 case 'demo-next':demoStep=Math.min(6,demoStep+1);break;
 case 'demo-prev':demoStep=Math.max(0,demoStep-1);break;
 case 'demo-operate':await selectDemo();view=demoStep>=5?'orders':'detail';render();return;
 case 'demo-clone':await selectDemo();return action('clone');
 case 'print':case 'copy-report':case 'download-report':{
  const type=$('#report-type').value;
  if(type!==archiveReportType && type!=='货运方案对比' && !(hasLockedSnapshot(c) && browserReportTypes.includes(type)))await refreshReport(c);
  if(type===liveReportType && !c.serverDraft?.input){
   await persist();render();throw Error('当前服务中没有这份草稿，请核对归档后重新导出');
  }
  $('#report').value=report(c,type);
  if(a==='print'){window.print();return;}
  if(a==='copy-report'){await navigator.clipboard.writeText($('#report').value);toast('材料已复制');return;}
  download('freightpilot-'+c.id.slice(0,8)+'.md',$('#report').value,'text/markdown');return;
 }
 case 'backup':download('freightpilot-backup-'+localDateKey(new Date())+'.json',JSON.stringify(state,null,2));return;
 case 'template':{const response=await fetch('demo-rates.json');const d=await response.json();const r=d.rules[0];delete r.demo;delete r.verified;r.id='YOUR-RULE-ID';r.originalFile='请填写真实报价表.xlsx';r.originalSha='请用原文件 SHA 功能生成64位哈希';r.version='请填写版本';r.pending=['请核验所有价格、服务范围和费用后清空'];download('freightpilot-rule-template.json',JSON.stringify({rules:[r]},null,2));return;}
 }await persist();render();}
function bind(){
 const reviewNote=$('#draft-review-note');
 if(reviewNote){
  const id=current().serverDraft.approval.approval_id;
  reviewNote.oninput=()=>writeReviewNote(id,reviewNote.value);
 }
 const inquiry=$('#inquiry'), mode=$('#draft-mode');
 if(inquiry && mode){
  mode.onchange=()=>{mode.confirmedText=inquiry.value;};
  inquiry.oninput=()=>{delete mode.confirmedText;mode.value=savedTransport(current(),inquiry.value);};
 }
 document.querySelectorAll('[data-workbook]').forEach(button=>button.onclick=()=>downloadWorkbook(button).catch(err=>toast(err.message)));
 if($('#sop-search'))$('#sop-search').onsubmit=submitSop;document.querySelectorAll('[data-nav]').forEach(b=>b.onclick=()=>action(b.dataset.nav).catch(err=>toast(err.message)));document.querySelectorAll('[data-action]').forEach(b=>b.onclick=e=>{e.preventDefault();Promise.resolve(action(b.dataset.action)).catch(err=>toast(err.message))});document.querySelectorAll('[data-open]').forEach(b=>b.onclick=()=>{try{requireCurrentStorage();active=b.dataset.open;view='detail';render();}catch(err){toast(err.message);}});document.querySelectorAll('[data-clone]').forEach(b=>b.onclick=()=>{active=b.dataset.clone;action('clone').catch(e=>toast(e.message))});document.querySelectorAll('[data-filter]').forEach(e=>e.onchange=()=>{filter[e.dataset.filter]=e.value;render()});document.querySelectorAll('[name="channel"]').forEach(e=>e.onchange=async()=>{
 const c=current(),wasBase=selectedBase(c);
 try{
  requireCurrentStorage();
  if(e.value===baseChannel||wasBase)assertSavedInputs(c);
  selectChannel(c,e.value);await persist();
  if(e.value===baseChannel||wasBase)render();
 }catch(error){
  document.querySelectorAll('[name="channel"]').forEach(r=>r.checked=r.value===(wasBase?baseChannel:c.selected));
  toast(error.message);
 }
});document.querySelectorAll('[data-demo]').forEach(e=>e.onclick=()=>{demoStep=+e.dataset.demo;render()});if($('#actor'))$('#actor').onchange=async e=>{try{requireCurrentStorage();state.actor=e.target.value.trim()||'本机操作员';await persist();}catch(err){toast(err.message);}};if($('#active-case'))$('#active-case').onchange=e=>{active=e.target.value;render()};if($('#report-type'))$('#report-type').onchange=e=>showReport(current(),e.target.value);if($('#fields-form'))$('#fields-form').onsubmit=e=>e.preventDefault();
 if($('#hash-file'))$('#hash-file').onchange=async e=>{try{const f=e.target.files[0];if(!f)return;$('#file-hash').textContent=`${f.name} · SHA-256：${await sha(await f.arrayBuffer())}`}catch(err){toast(err.message)}};
 if($('#import-rules'))$('#import-rules').onchange=async e=>{try{const f=e.target.files[0];if(!f)return;if(f.size>5*1024*1024)throw Error('规则文件上限 5 MB');const bytes=await f.arrayBuffer(),d=JSON.parse(new TextDecoder().decode(bytes));if(!Array.isArray(d.rules)||!d.rules.length||d.rules.length>1000)throw Error('需要 1–1000 条 rules');const hash=await sha(bytes);const rules=d.rules.map(r=>({...validateRule(r),file:f.name,sha:hash,verified:false,demo:false,verifiedBy:null}));if(rules.some(r=>!r.originalFile||!/^[a-f0-9]{64}$/i.test(r.originalSha||'')))throw Error('真实规则须填写原文件名 originalFile 和64位 originalSha');const ids=new Set(state.rules.map(r=>r.id+'@'+r.version));for(const r of rules){const id=r.id+'@'+r.version;if(ids.has(id))throw Error('规则 ID 与版本重复，请更新版本后导入');ids.add(id)}requireCurrentStorage();state.rules.push(...rules);await persist();render();toast('已导入，待逐条人工核验')}catch(err){toast('导入失败：'+err.message)}};
 document.querySelectorAll('[data-verify]').forEach(e=>e.onclick=async()=>{try{requireCurrentStorage();const r=state.rules[+e.dataset.verify];if(!confirm('请确认已核对原文件 SHA、单元格、计价规则、服务范围和附加费。此操作只记录本机人工核验。'))return;r.verified=true;r.verifiedBy=state.actor;r.verifiedAt=new Date().toISOString();await persist();render();}catch(err){toast(err.message);}});
 if($('#restore'))$('#restore').onchange=readBackup;

}
async function readBackup(event){
 const file=event.target.files[0];
 if(!file)return;
 const selection=++restoreSelection,originView=view,expected=storedText;
 pendingRestore=null;event.target.value='';
 try{
  if(file.size>10*1024*1024)throw Error('备份上限 10 MB');
  const data=JSON.parse(await file.text());
  if(data?.schema!==1 || !Array.isArray(data.cases) || !Array.isArray(data.rules) || typeof data.actor!=='string')throw Error('备份格式错误');
  data.rules.forEach(validateRule);
  for(const c of data.cases){
   if(typeof c?.id!=='string' || !c.id || !c.fields || !Array.isArray(c.logs) || !Array.isArray(c.events) || !['未申请','待审批','已确认','已拒绝'].includes(c.approval))throw Error('案例结构错误');
   if(c.approval!=='未申请' && (!c.locked || !c.snapshot))throw Error('锁定版本缺少快照');
   if(c.archivedDrafts!==undefined && (!Array.isArray(c.archivedDrafts) || c.archivedDrafts.some(entry=>typeof entry?.source!=='string' || !entry.draft?.input)))throw Error('草稿归档结构错误');
   if(c.serverDraft){
    archiveDraft(c,c.serverDraft,'导入的浏览器备份');
    delete c.serverDraft;
   }
   restoreOpenException(c);
   if(c.archivedDrafts?.length)rememberLegacyForm(c);
  }
  if(selection!==restoreSelection || view!==originView)return;
  requireCurrentStorage(expected);
  pendingRestore={name:file.name,data,expected};render();
 }catch(error){
  if(selection===restoreSelection && view===originView){render();toast('恢复失败：'+error.message);}
 }
}
// Earlier restored sessions may already cache a newer backend revision beside an older form.
for(const c of state.cases){
 restoreOpenException(c);
 syncRestoredForm(c,c.serverDraft);
}
render();
