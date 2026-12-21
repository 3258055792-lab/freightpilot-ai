export const CHANNELS=['海运','空运','国际快递','专线','空派','海派'];
export const FIELDS={country:'目的国',goods:'货物名称',category:'货物类别',volume:'体积（m³）',weight:'重量（kg）',boxes:'箱数',days:'时效（天）',delivery:'派送需求',customs:'清关需求',tax:'税费需求'};
export const emptyFields=()=>Object.fromEntries(Object.keys(FIELDS).map(k=>[k,'']));
export const validBoxes=value=>typeof value==='string'&&/^\d+$/.test(value.trim())&&Number.isSafeInteger(Number(value))&&Number(value)>0;
// Reject a numeric suffix when its left context still belongs to the quantity.
function partialQuantity(prefix){
 return /(?:[0-9]\s*[,，~～至到]|[0-9]\s+|[0-9][eE]|[.．/／⁄×*^+＋\-−–—])\s*$/.test(prefix);
}
const englishGross=/(?:\bG\.?\s*W\.?|\bgross\s+(?:weight|wt\.?))\s*[:：=]?\s*$/i;
const totalLabel={
 weight:/(?:总毛重|总重量|总重|整票(?:毛重|重量)|\bpeso bruto(?: total)?)\s*(?:为|是|[:：])?\s*$/i,
 volume:/(?:总体积|整票体积|总方数|\bvolume total|\btotal volume)\s*(?:为|是|[:：])?\s*$/i,
 boxes:/(?:总箱数|共计|合计|总计|一共|共)\s*(?:为|是|[:：])?\s*$/,
 days:/(?:运输时效|时效|交期)\s*(?:为|是|[:：])?\s*$/,
};
const packageUnit=/(?:个)?(?:纸箱|木箱|包装箱|托盘|托|箱|件)/;
const englishPackage=/(?:ctns?|cartons?|boxes|box|pallets?|pieces?|pcs?)/i;
const perPackage=new RegExp('(?:每(?:\\s*(?:\\d+|[一二两三四五六七八九十百]+)\\s*)?|单)'+packageUnit.source);
const portuguesePackage=/\bpor\s+(?:cada\s+)?(?:\d+\s+)?(?:caixas?|paletes?|unidades?)\b/i;
const unitLabel=new RegExp(perPackage.source+'|[/／]\\s*'+packageUnit.source+'|(?:[/／]\\s*|\\bper\\s+)'+englishPackage.source+'\\b|'+portuguesePackage.source,'i');
const immediatelyPerPackage=new RegExp('^\\s*[（(]?\\s*(?:'+unitLabel.source+')','i');
const packageOwnTotal=new RegExp('(?:'+perPackage.source+')(?:的)?\\s*$');
const clauseBoundary=/[，,、；;。！？!?\n]|(?:但是|但|且|而|另外)(?=整票|总重|总毛重|总体积|合计|共计)/;
const otherWeight=/\bpeso\s+(?:total\s+)?l[íi]quido\b(?:\s*(?:\(\s*total\s*\)|total\b))?|净重(?:量)?|体积重(?:量)?|计费重(?:量)?|材积重|抛重|皮重|密度|(?:不含|未含)外?包装|\bN\.?\s*W\.?|\bnet\s+(?:weight|wt\.?)/i;
const otherWeightBefore=new RegExp('(?:'+otherWeight.source+')\\s*(?:(?:合计|共计|总计|约为|约|为|是|[:：])\\s*)*$','i');
const otherWeightAfter=new RegExp('^\\s*[（(]?\\s*(?:为|是|系)?(?:'+otherWeight.source+')(?=\\s*(?:[）)]|$))','i');
// A quoted estimate or bound is useful evidence, but is not a confirmed total.
const estimateBefore=/(?:预估|预计|估算|估计|先估|顶多|暂(?:估|按|记|定)|先按|可能|大约|约等于|约|上限|下限|最大|最小|最高|最低|最多|至少|不到|不足|未达(?:到)?|(?:不)?超过|(?:不)?高于|(?:不)?低于|[<>≤≥≈~～])\s*(?:整票)?(?:总体积|体积|总毛重|毛重|总重量|重量|总重)?\s*(?:为|是|[:：=])?\s*$/;
const estimateAfter=/^\s*[（(]?\s*(?:左右|上下|以内|以下|以上|封顶|起步|待确认|待复核|待核实|待实测|暂估|预估|估算值|未确认)/;
// English shipment documents place the qualifier before a label or after the unit.
const estimateBeforeEnglish=/\b(?:approx(?:imately)?\.?|est(?:imated|imate)?\.?|about|roughly|around|under|over|(?:less|more|fewer) than|up to|at (?:least|most)|(?:max|min)(?:imum)?\.?)\s*(?:(?:total|gross)\s+)?(?:(?:weight|volume|wt\.?)\s*)?[:=：]?\s*$/i;
const estimateAfterEnglish=/^\s*[(（]?\s*(?:est(?:imated|imate)?\.?|approx(?:imately)?\.?|(?:max|min)(?:imum)?\.?|unconfirmed|to be confirmed|or (?:less|more|fewer))\s*(?=[)）.]|$)/i;
const estimateBeforePortuguese=/\b(?:at[eé]|no m[áa]ximo|no m[íi]nimo|estimad[oa]|aproximadamente|aprox\.?)\s*(?:[:：=])?\s*$/i;
const estimateAfterPortuguese=/^\s*[(（]?\s*(?:estimad[oa]|aprox(?:imadamente)?\.?)\s*(?=[)）.]|$)/i;
const estimatesBeforeQuantity=[estimateBefore,estimateBeforeEnglish,estimateBeforePortuguese];
const estimatesAfterQuantity=[estimateAfter,estimateAfterEnglish,estimateAfterPortuguese];
function quantityScope(text,match,field){
 const prefix=text.slice(0,match.index);
 const before=prefix.split(clauseBoundary).at(-1);
 const after=text.slice(match.index+match[0].length).split(clauseBoundary,1)[0];
 const total=totalLabel[field].exec(before) || (field==='weight' && englishGross.exec(before));
 if(field==='weight'&&(otherWeightBefore.test(before)||otherWeightAfter.test(after)||/^\s*[/／]\s*(?:m[³3]|CBM|立方米|方)/i.test(after)))return 'otherWeight';
 if(field==='volume'||field==='weight'){
  if(estimatesBeforeQuantity.some(pattern=>pattern.test(before)) ||
     estimatesAfterQuantity.some(pattern=>pattern.test(after)))return 'provisional';
 }
 const firstUnit=unitLabel.exec(text);
 if(!firstUnit)return total || (field==='weight' && /毛重\s*(?:为|是|[:：])?\s*$/.test(before))?'total':'plain';
 if(immediatelyPerPackage.test(after) || (field==='boxes' && /每\s*$/.test(before)))return 'unit';
 if(unitLabel.test(before)){
  if(total&&!packageOwnTotal.test(before.slice(0,total.index)))return 'uncertain';
  return /[0-9]/.test(before.split(unitLabel).at(-1))?'uncertain':'unit';
 }
 if(unitLabel.test(after))return 'uncertain';
 if(total)return 'total';
 // Keep a separately stated carton count. Bare dimensions can describe a single item.
 if(field==='boxes'&&match.index<firstUnit.index)return 'plain';
 return 'uncertain';
}
export function extract(text){
 const f=emptyFields(), evidence={}, provisionalFields=[];
 const patterns={country:/(?:目的国|国家)\s*[:：]\s*([^\n，,；;]+)/,goods:/(?:货物名称|货名)\s*[:：]\s*([^\n，,；;]+)/,category:/货物类别\s*[:：]\s*(普货|敏感货|危险品|待核验)/,volume:/(\d+(?:\.\d+)?)\s*(?:m³|m3|立方米|CBM|方)/i,weight:/(\d+(?:\.\d+)?)\s*(?:kg|公斤|千克)/i,boxes:/([+＋\-−]?\s*(?:[.．]\d+|\d+)(?:(?:[.,，．/／⁄~～至到×*^]|[eE]\s*[+＋\-−]?)\s*\d+)*)\s*(?:箱|cartons)/i,days:/(\d+)\s*天/,delivery:/派送需求\s*[:：]\s*(到门|自提)/,customs:/清关需求\s*[:：]\s*(代理清关|自行清关)/,tax:/税费需求\s*[:：]\s*(DDP|DAP|双清包税|待核验)/i};
 for(const [key, pattern] of Object.entries(patterns)){
  const matches=[...text.matchAll(new RegExp(pattern.source,pattern.flags+'g'))];
  if(!matches.length)continue;
  const numeric=Object.hasOwn(totalLabel,key);
  const scoped=matches.map(match=>({match,scope:numeric?quantityScope(text,match,key):'plain'}));
  let selected=scoped[0];
  if(scoped.length>1){
   const candidates=scoped.filter(({scope})=>!['unit','otherWeight','provisional'].includes(scope));
   if(candidates.length!==1||candidates[0].scope!=='total'){
    evidence[key]='多处数值或描述，需要人工确认：'+(key==='boxes'?text:matches.map(m=>m[0]).join(' / '));
    continue;
   }
   selected=candidates[0];
  }
  const {match,scope}=selected;
  const prefix=text.slice(0,match.index);
  if(key==='boxes'&&(!validBoxes(match[1])||/[A-Za-z0-9/／⁄.^+＋\-−]\s*$/.test(prefix))){
   evidence[key]='无效箱数，须人工确认正整数：'+text;
  }else if(scope==='provisional'){
   provisionalFields.push(key);
   evidence[key]='原文为估算、界限或待确认数值，须核对整票实测总量：'+text;
  }else if(scope==='otherWeight'){
   evidence[key]='该数值不是整票毛重，须核对含包装的总毛重：'+text;
  }else if(numeric&&(scope==='unit'||scope==='uncertain'||(partialQuantity(prefix)&&!(key==='weight'&&englishGross.test(prefix))))){
   evidence[key]='数量范围、分隔符或单件数据，须人工确认总量：'+text;
  }else{
   f[key]=match[1].trim();
   evidence[key]=match[0];
  }
 }
 return {fields:f,evidence,provisionalFields};
}
export function missing(f){return Object.keys(FIELDS).filter(k=>!String(f[k]??'').trim() || f[k]==='待核验' || ['volume','weight','boxes','days'].includes(k)&&(!Number.isFinite(+f[k])||+f[k]<=0) || k==='boxes'&&!validBoxes(f[k]));}
export function customerFollowup(fields,text='',scope='full',askTransport=false){
 const gaps=new Set(missing(fields));
 if(scope==='base'){
  for(const key of gaps)if(!['goods','country','volume','weight'].includes(key))gaps.delete(key);
 }
 if(askTransport)gaps.add('mode');
 // An explicit preference can answer a customer question before it maps to a tariff field.
 const clauses=text.match(/[^。；;！？!?\n]+[？?]?/g)||[];
 const statements=clauses.filter(clause=>!/[？?]|是否|能否|可否|还是|吗|么|能不能|可不可以/.test(clause)).join('。');
 const answered={
  days:/时效不限|不赶时间|时间(?:比较)?灵活|到货时间不限/,
  delivery:/我们(?:自己|自行)提货|我们自提|请送货上门|需要送货上门/,
  customs:/我们(?:自己|自行)清关|清关由我们(?:自己|自行)?安排|请(?:你们|贵司)(?:协助|代理)清关/,
  tax:/进口税费(?:由我们承担|由收货人承担|请单列)|请把进口税费(?:列入|计入)报价/,
 };
 for(const [key,pattern] of Object.entries(answered)){
  if(pattern.test(statements))gaps.delete(key);
 }
 if(!gaps.size)return '';
 const questions=[];
 if(gaps.has('goods'))questions.push('这票货具体是什么产品？');
 if(gaps.has('country'))questions.push('货物准备发往哪个国家？');
 if(gaps.has('mode'))questions.push('这票货准备采用哪种运输方式？');
 const quantities=[['boxes','一共有多少箱'],['volume','整票货物的总体积是多少立方米'],['weight','含包装的总毛重是多少公斤']]
  .filter(([key])=>gaps.has(key)).map(([,question])=>question);
 if(quantities.length)questions.push(quantities.join('，')+'？');
 if(gaps.has('category'))questions.push('货物是否带电池，或含有液体、粉末等需要特别说明的成分？');
 if(gaps.has('days'))questions.push('您希望多久送到，还是时间比较灵活？');
 if(gaps.has('delivery'))questions.push('到目的地后，您希望自提还是送货上门？');
 if(gaps.has('customs') && gaps.has('tax'))questions.push('清关打算由您安排，还是需要我们协助？进口税费也需要列入报价吗？');
 else if(gaps.has('customs'))questions.push('清关打算由您安排，还是需要我们协助？');
 else if(gaps.has('tax'))questions.push('报价里需要列入目的地的进口税费吗？');
 return '您好，'+(fields.goods&&!gaps.has('goods')?'关于这票'+fields.goods+'，':'')+'想跟您确认一下：'+questions.join('')+'暂时没定的也可以先告诉我，谢谢！';
}
export function validateRule(r){
 const required=['id','country','category','channel','delivery','customs','tax','currency','basis','version','sheet','cell'];
 if(required.some(k=>!String(r[k]??'').trim()))throw Error('规则缺少标识、适用条件或来源字段');
 if(!CHANNELS.includes(r.channel)||!['kg','m3','shipment'].includes(r.basis)||!['CNY','USD','HKD','EUR'].includes(r.currency))throw Error('渠道、币种或计费单位不支持');
 for(const k of ['rate','min','maxWeight','maxVolume','transitDays'])if(!Number.isFinite(r[k])||r[k]<0)throw Error('价格和适用范围必须是非负数字');
 if(r.maxWeight===0||r.maxVolume===0||r.transitDays===0)throw Error('范围与时效必须大于零');
 if(!Array.isArray(r.surcharges)||r.surcharges.some(x=>!x.name||!Number.isFinite(x.amount)||x.amount<0))throw Error('附加费格式错误');
 if(!Array.isArray(r.pending)||r.pending.some(x=>typeof x!=='string'))throw Error('待确认项必须为文字数组');
 if(r.volumetricFactor!==undefined&&(!Number.isFinite(r.volumetricFactor)||r.volumetricFactor<=0))throw Error('体积计重系数必须大于零');
 return r;
}
export function compare(f,rules){return CHANNELS.map(channel=>{
 if(f.category==='危险品')return{channel,status:'不支持',reason:'当前工作台未配置危险品承运能力'};
 const gaps=missing(f);if(gaps.length)return{channel,status:'需人工询价',reason:'待补充 / 待核验：'+gaps.map(k=>FIELDS[k]).join('、')};
 const candidates=rules.filter(r=>r.channel===channel&&['country','category','delivery','customs','tax'].every(k=>r[k]===f[k])&&+f.weight<=r.maxWeight&&+f.volume<=r.maxVolume&&r.transitDays<=+f.days);
 if(!candidates.length)return{channel,status:'需人工询价',reason:'暂无匹配的运价规则'};
 const r=candidates.find(r=>r.verified&&r.pending.length===0);
 if(!r)return{channel,status:'需人工询价',reason:'来源待核验或存在待确认项',rule:candidates[0]};
 const quantity=r.basis==='kg'?Math.max(+f.weight,+f.volume*(r.volumetricFactor||0)):r.basis==='m3'?+f.volume:1;
 const base=Math.max(quantity*r.rate,r.min),extra=r.surcharges.reduce((s,x)=>s+x.amount,0);
 return{channel,status:'可直接计算',reason:r.demo?'演示规则 · 非真实运价':'已人工核验的导入规则',rule:r,quantity,base,extra,total:Math.round((base+extra)*100)/100};
 });}
// Plain HTTP on a trusted LAN may expose getRandomValues without randomUUID.
// Keep a standard UUID v4 for local workflow records, including cloned cases.
function caseId(){
 const source=globalThis.crypto;
 if(typeof source?.randomUUID==='function')return source.randomUUID();
 if(typeof source?.getRandomValues!=='function')throw Error('当前浏览器无法生成案例编号，请通过 HTTPS 打开工作台。');
 const bytes=source.getRandomValues(new Uint8Array(16));
 bytes[6]=(bytes[6]&0x0f)|0x40;
 bytes[8]=(bytes[8]&0x3f)|0x80;
 const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
 return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
export function newCase(name='新客户询价'){return{id:caseId(),name,created:new Date().toISOString(),version:1,text:'',fields:emptyFields(),evidence:{},classification:'候选分类',trial:'未生成',quote:'草稿',order:'未下单',exception:'无异常',approval:'未申请',logs:[],events:[],selected:'',locked:false};}
export function log(c,action,actor,details=''){c.logs.push({at:new Date().toISOString(),action,actor,details,version:c.version});}
export function edit(c,fields,actor,action='人工修改',status){
 if(c.locked)throw Error('版本已锁定，请复制为新案例');
 const before=c.fields;
 c.fields={...fields};
 c.classification='候选分类';
 c.version++;
 log(c,action,actor,JSON.stringify({before,after:c.fields,status}));
}
export function confirmClassification(c,actor){if(c.locked||c.approval!=='未申请'||c.classification==='已确认')throw Error('流程不可重复');if(!['普货','敏感货','危险品'].includes(c.fields.category))throw Error('请先确认货物类别');c.classification='已确认';log(c,'分类确认',actor,c.fields.category);}
export function requestApproval(c,rules,actor){if(c.locked||c.approval!=='未申请'||c.classification!=='已确认')throw Error('须先人工确认分类，且每版本仅允许一次审批');const row=compare(c.fields,rules).find(x=>x.channel===c.selected);if(!row||row.status!=='可直接计算')throw Error('所选渠道尚不能直接计算');c.snapshot=JSON.parse(JSON.stringify({fields:c.fields,row,version:c.version}));c.locked=true;c.approval='待审批';log(c,'申请试算审批',actor,'输入、规则、来源与版本已锁定');}
export function decide(c,approved,actor){if(c.approval!=='待审批')throw Error('审批已处理或尚未申请');c.approval=approved?'已确认':'已拒绝';if(!approved){c.classification='已拒绝';c.trial='已停止';c.quote='已拒绝';c.order='已停止';log(c,'拒绝并终止',actor);return;}c.trial='已生成';c.quote='试算待核验';log(c,'批准并生成试算',actor);}
export function reselectChannel(c,actor){
 if(!c.locked || c.approval!=='已确认' || c.trial!=='已生成' || c.order!=='未下单' || !c.snapshot)
  throw Error('仅可重选已完成试算且尚未下单的货运方式');
 (c.previousTrials??=[]).push(c.snapshot);
 c.version++;
 c.selected='';
 c.snapshot=null;
 c.locked=false;
 c.approval='未申请';
 c.trial='未生成';
 c.quote='草稿';
 log(c,'重选货运方式',actor,'上一版试算已保留，请选择渠道并重新试算');
}
export function canPlaceOrder(c){
 return !!(c.locked && c.snapshot?.row && c.approval==='已确认' && c.trial==='已生成' && c.order==='未下单');
}
export function placeOrder(c,actor,customerConfirmed){if(!customerConfirmed||!canPlaceOrder(c))throw Error('需已生成试算、人工记录客户确认且尚未下单');c.order='待订舱';c.quote='客户已确认';c.events.push({at:new Date().toISOString(),node:'客户下单',location:'待补充',note:'工作台登记；未向承运商下单'});log(c,'登记客户确认与订单',actor);}
export function cloneCase(c){const n=newCase(c.name+' · 副本');n.text=c.text;n.fields={...c.fields};n.evidence={...c.evidence};n.parentId=c.id;log(n,'复制案例','操作员',c.id);return n;}
export function addEvent(c,event,actor){
 if(['未下单','已停止'].includes(c.order))throw Error('请先登记订单');
 if(!event.node||!event.location)throw Error('节点和当前位置必填');
 c.events.push({...event,at:new Date().toISOString()});
 c.order=event.node;
 if(event.exception)c.exception='异常待处理';
 log(c,'物流节点更新',actor,JSON.stringify(event));
}

// Older versions cleared a pending exception whenever an ordinary checkpoint was saved.
export function restoreOpenException(c){
 if(c.exception!=='无异常' || !c.events.some(e=>e?.exception===true))return;
 for(let i=c.logs.length-1;i>=0;i--){
  const entry=c.logs[i];
  if(entry?.action==='人工确认异常已解决')return;
  if(entry?.action!=='物流节点更新')continue;
  let checkpoint;
  try{checkpoint=JSON.parse(entry.details);}catch{continue;}
  if(checkpoint?.exception===true){
   c.exception='异常待处理';
   return;
  }
 }
}
