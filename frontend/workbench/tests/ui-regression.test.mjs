import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import * as core from '../dist/core.js';
const rules=JSON.parse(readFileSync(new URL('../dist/demo-rates.json',import.meta.url))).rules;
const text='目的国：德国，货名：塑料收纳盒，货物类别：普货，3CBM，400kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP';
const source=readFileSync(new URL('../dist/app.js',import.meta.url),'utf8').replace(/^import .*\n/,'').replace(/render\(\);\s*$/,'');
function harness(){
 const c=core.newCase('合成回归');c.text=text;c.fields=core.extract(text).fields;c.selected='海运';core.confirmClassification(c,'测试');
 const nodes={'#fields-form':{values:{...c.fields}},'#case-name':{value:c.name},'#inquiry':{value:c.text},'#toast':{style:{}}};
 let stored=JSON.stringify({schema:1,cases:[c],rules,training:[],actor:'测试'});
 const context=vm.createContext({...core,document:{querySelector:s=>nodes[s]??null},localStorage:{getItem:()=>stored,setItem(key,value){stored=value;}},FormData:class{constructor(form){return Object.entries(form.values)}},window:{setTimeout:()=>0},setTimeout:()=>0,clearTimeout(){}});
 vm.runInContext(source+'\nrender=()=>{globalThis.renderCount=(globalThis.renderCount||0)+1};globalThis.run=action;globalThis.getCase=current;',context);
 return {context,nodes};
}
test('UI-01 all visible fields, name and raw inquiry block stale approval without erasing edits',async()=>{
 for(const key of [...Object.keys(core.FIELDS),'name','text']){
  const {context,nodes}=harness();
  if(key==='name')nodes['#case-name'].value='新名称';else if(key==='text')nodes['#inquiry'].value+=' 新要求';else nodes['#fields-form'].values[key]='800';
  await assert.rejects(context.run('request'),/未保存修改/);
  assert.equal(context.getCase().approval,'未申请');assert.equal(context.getCase().locked,false);assert.equal(context.getCase().snapshot,undefined);assert.equal(context.renderCount,undefined);
  if(key==='weight')assert.equal(nodes['#fields-form'].values.weight,'800');
 }
});
test('UI-01 saving requires reclassification and then snapshots the new weight',async()=>{
 const {context,nodes}=harness();nodes['#fields-form'].values.weight='800';
 await context.run('save-fields');assert.equal(context.getCase().classification,'候选分类');
 await assert.rejects(context.run('request'),/先人工确认分类/);
 await context.run('confirm-class');await context.run('request');assert.equal(context.getCase().snapshot.fields.weight,'800');assert.equal(context.getCase().approval,'待审批');
});
test('UI-02 invalid original box tokens retain evidence and block extracted-form approval',async()=>{
 for(const token of ['1/2箱','1e3箱','1e-3箱','1／2箱','0x20箱','9007199254740993箱','1.5箱','-2箱','−2箱','1，5箱','1,5箱','1．5箱','.5箱','0箱','1.5 cartons','1-2箱','20箱、30箱']){
  const {context,nodes}=harness();nodes['#inquiry'].value=text.replace('20箱',token);await context.run('extract');
  const c=context.getCase();assert.equal(c.fields.boxes,'',token);assert(core.missing(c.fields).includes('boxes'));
  assert(c.evidence.boxes.includes(token),c.evidence.boxes);nodes['#fields-form'].values={...c.fields};
  await context.run('confirm-class');await assert.rejects(context.run('request'),/不能直接计算/);assert.equal(c.approval,'未申请');assert.equal(c.snapshot,undefined);
 }
});
test('UI-02 normal integer with punctuation remains valid and yields 1260 CNY',async()=>{
 for(const token of ['20箱',' 20 箱','20 cartons']){
  const {context,nodes}=harness();nodes['#inquiry'].value=text.replace('20箱',token);await context.run('extract');const c=context.getCase();assert.equal(c.fields.boxes,'20');nodes['#fields-form'].values={...c.fields};await context.run('confirm-class');await context.run('request');await context.run('approve');assert.equal(c.snapshot.row.total,1260);
 }
});

test('UI-02 manual box entries enforce the same positive safe decimal integer rule',async()=>{
 for(const value of ['9007199254740993','9007199254740992','1e3','1/2','0x20','1.0','-2','0']){
  const {context,nodes}=harness();nodes['#fields-form'].values.boxes=value;
  await context.run('save-fields');await context.run('confirm-class');
  assert(core.missing(context.getCase().fields).includes('boxes'),value);
  await assert.rejects(context.run('request'),/不能直接计算/);
  assert.equal(context.getCase().snapshot,undefined);assert.equal(context.getCase().locked,false);
 }
 for(const value of ['1','20','9007199254740991'])assert.equal(core.validBoxes(value),true);
});

test('backend export uses the current quote, version and matching approval',()=>{
 const {context}=harness(), c=context.getCase();
 c.serverDraft={version:3,input:{product_name:'收纳盒',volume_cbm:'3',weight_kg:'400',inquiry_text:c.text,transport_mode:'海运'},
  quote:{base_freight_usd:'2460.00',calculation:'3 × 820',source:{file:'rate-A-v1.xlsx',sheet:'海运',price_cell:'E5',sha256:'a'.repeat(64)},unresolved:['保险费待核定']},
  approval:{case:{id:c.id,version:3},scope:'internal_quote_review',state:'REJECTED',approval_id:'review-3'}};
 const report=()=>vm.runInContext("report(current(),'内部试算记录')",context);
 for(const expected of ['v3','2460.00 USD','海运!E5','保险费待核定','内部草稿审核：已拒绝','review-3'])assert.ok(report().includes(expected));
 c.serverDraft.version=4;c.serverDraft.quote=null;
 assert.match(report(),/本版尚无审批记录/);assert.doesNotMatch(report(),/2460|review-3|已拒绝/);
});

test('switching freight preserves prior estimates and requires a new approval before order',()=>{
 const {context}=harness(), c=context.getCase();
 const oldId=c.id,oldFields={...c.fields};
 core.requestApproval(c,rules,'测试');core.decide(c,true,'测试');
 const first=c.snapshot;
 core.reselectChannel(c,'测试');
 assert.equal(c.id,oldId);assert.deepEqual({...c.fields},oldFields);
 assert.equal(c.previousTrials[0],first);assert.equal(c.snapshot,null);
 assert.throws(()=>core.placeOrder(c,'测试',true));
 assert.throws(()=>core.requestApproval(c,rules,'测试'));
 c.selected='空运';core.requestApproval(c,rules,'测试');
 assert.equal(c.approval,'待审批');core.decide(c,true,'测试');
 assert.notEqual(c.snapshot.row.total,first.row.total);
 core.placeOrder(c,'测试',true);assert.throws(()=>core.reselectChannel(c,'测试'));
});

test('channel comparison exports only completed snapshots with original amounts and transit estimates',()=>{
 const {context}=harness(), c=context.getCase();
 core.requestApproval(c,rules,'测试');core.decide(c,true,'测试');core.reselectChannel(c,'测试');
 const compareReport=()=>vm.runInContext("report(current(),'货运方案对比')",context);
 c.selected='空运';core.requestApproval(c,rules,'测试');
 assert.match(compareReport(),/历史方案 · v1 · 海运/);
 assert.doesNotMatch(compareReport(),/当前方案|空运/);
 core.decide(c,true,'测试');
 const output=compareReport();
 assert.match(output,/当前方案 · v2 · 空运/);
 assert.match(output,new RegExp('预计 '+c.snapshot.row.rule.transitDays+' 天'));
 assert.ok(output.indexOf('当前方案')<output.indexOf('历史方案'));
 assert.ok(output.includes(c.previousTrials[0].row.rule.cell));
});

test('main extraction button routes conversational inquiry to local intake and preserves customer instructions',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 const raw='你好，我们有一批塑料收纳盒，想从中国走海运到巴西。货物共 30 箱，整票总体积 3 立方米，总毛重 400 公斤。这次先不加保险，也不需要额外包装。麻烦帮我估一下这票货的基础海运费，用美元报价。另外，哪些费用还需要单独确认？';
 nodes['#inquiry'].value=raw;nodes['meta[name=local-inquiries]']={};
 context.fetch=async(url,opts)=>{
  assert.equal(url,'/case-intake');assert.equal(JSON.parse(opts.body).prompt,raw);
  const parsed=core.extract(raw);
  return {ok:true,json:async()=>({...parsed,fields:{...parsed.fields,goods:'塑料收纳盒',country:'巴西'},mode:'海运',status:'资料已齐'})};
 };
 const previousFields={...c.fields}, firstNewLog=c.logs.length, previousVersion=c.version;
 await context.run('extract');
 const added=c.logs.slice(firstNewLog);
 assert.equal(added.length,1);
 const [entry]=added;
 assert.equal(entry.action,'模型写入字段');
 assert.equal(entry.actor,'本地模型');
 assert.equal(entry.version,previousVersion+1);
 assert.deepEqual(JSON.parse(entry.details),{before:previousFields,after:{...c.fields},status:'资料已齐'});
 assert.deepEqual([c.fields.goods,c.fields.country,c.fields.boxes,c.fields.volume,c.fields.weight],['塑料收纳盒','巴西','30','3','400']);
 const notes=vm.runInContext('customerNotes(current())',context);
 for(const phrase of ['不加保险','不需要额外包装','用美元报价','哪些费用还需要单独确认'])assert.ok(notes.includes(phrase));
 assert.equal(c.fields.tax,'');
 nodes['#fields-form'].values={...c.fields,weight:'450'};
 await context.run('save-fields');
 const manual=c.logs.at(-1);
 assert.equal(manual.action,'人工修改');
 assert.equal(manual.actor,'测试');
 assert.equal(manual.version,entry.version+1);
 assert.equal(JSON.parse(manual.details).before.weight,'400');
 assert.equal(JSON.parse(manual.details).after.weight,'450');
});

test('customer followup asks only for missing or invalid fields and copies the edited message',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 assert.equal(core.customerFollowup(c.fields),'');
 c.fields.volume='';c.fields.delivery='';c.fields.boxes='1.5';
 const draft=core.customerFollowup(c.fields);
 assert.match(draft,/多少箱/);assert.match(draft,/总体积/);assert.match(draft,/自提还是送货上门/);
 assert.doesNotMatch(draft,/毛重|清关|税费|电池|哪个国家/);
 c.fields.volume='3';c.fields.boxes='20';
 assert.doesNotMatch(core.customerFollowup(c.fields),/多少箱|总体积/);
 assert.equal(core.customerFollowup(c.fields,'我们自行提货。'),'');
 assert.match(core.customerFollowup(c.fields,'需要送货上门吗？'),/自提还是送货上门/);
 nodes['#fields-form'].values={...c.fields};nodes['#customer-followup']={value:'您好，您希望送货上门吗？'};
 let copied;context.navigator={clipboard:{writeText:async value=>{copied=value}}};
 await context.run('copy-followup');assert.equal(copied,nodes['#customer-followup'].value);
});

test('Brazil sea base quote asks only for required quantities and preserves the full-service follow-up',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 c.text='从中国海运到巴西，塑料收纳盒30箱，总毛重400公斤，请试算基础运费。';
 c.intake={inquiry_text:c.text,mode:'海运'};
 c.fields={...core.emptyFields(),country:'巴西',goods:'塑料收纳盒',weight:'400',boxes:'30'};
 const initial=context.followupPanel(c);
 const primary=initial.split('<details>')[0];
 assert.match(primary,/总体积是多少立方米/);
 assert.doesNotMatch(primary,/清关|税费|自提|多久|毛重/);
 assert.match(initial,/id="service-followup"/);
 c.fields.volume='3';
 assert.match(context.followupPanel(c),/基础运费试算所需资料已齐/);
 assert.doesNotMatch(context.followupPanel(c),/id="customer-followup"/);
 nodes['#fields-form'].values={...c.fields};nodes['#inquiry'].value=c.text;
 nodes['#service-followup']={value:'请确认收货方是否自提。'};
 let copied;context.navigator={clipboard:{writeText:async value=>{copied=value}}};
 await context.run('copy-service-followup');assert.equal(copied,nodes['#service-followup'].value);
 c.text+=' 现在改走空运。';
 assert.doesNotMatch(context.followupPanel(c),/基础运费试算所需资料已齐/);
});

test('Brazil base estimate appears with current review while full service remains unmatched',()=>{
 const {context}=harness(),c=context.getCase();c.fields.country='巴西';
 c.serverDraft={rate_source:'A',version:2,quote:{calculation:'3 CBM × 820 = 2460 USD'},approval:{case:{id:c.id,version:2},scope:'internal_quote_review',state:'APPROVED'}};
 const html=()=>vm.runInContext('channels(current())',context);
 assert.match(html(),/2460 USD/);assert.match(html(),/内部草稿已批准/);
 assert.match(html(),/需人工询价/);assert.equal(c.trial,'未生成');
 c.serverDraft.approval.case.version=1;assert.doesNotMatch(html(),/内部草稿已批准/);
 c.serverDraft.quote=null;assert.doesNotMatch(html(),/2460 USD|查看试算记录/);
});

test('selecting the Brazil estimate binds the current version and exposes the selected price',()=>{
 const {context}=harness(),c=context.getCase();c.fields.country='巴西';
 c.serverDraft={rate_source:'A',version:2,quote:{calculation:'3 CBM × 820 = 2460 USD'}};
 const run=code=>vm.runInContext(code,context);
 run('selectChannel(current(),baseChannel)');
 assert.equal(run('selectedBase(current())'),true);
 assert.match(run('channels(current())'),/选择巴西海运基础运费[^>]+checked/);
 assert.match(run('caseDetail()'),/已选巴西海运基础运费/);
 assert.equal(c.approval,'未申请');
 c.serverDraft.version++;assert.equal(run('selectedBase(current())'),false);
 c.serverDraft.approval={case:{id:c.id,version:3},scope:'internal_quote_review',state:'REJECTED'};
 assert.throws(()=>run('selectChannel(current(),baseChannel)'));
});

test('home, library, detail and export agree on the server revision and unresolved destination',()=>{
 const {context}=harness(), c=context.getCase();
 c.text=''; // The field-only legacy case has no customer original.
 c.serverDraft={rate_source:'A',version:12,input:{product_name:'收纳盒',weight_kg:'400',volume_cbm:'3'},
  quote:{base_freight_usd:'2460.00',calculation:'3 × 820 = 2460 USD',source:{},unresolved:[]},
  approval:{case:{id:c.id,version:12},scope:'internal_quote_review',state:'REJECTED',approval_id:'review-12'}};
 for(const expression of ['overview()', 'caseList()', 'caseDetail()', 'backendReport(current())']){
  const output=vm.runInContext(expression,context);
  for(const value of ['v12','已拒绝','目的地待人工确认','2460 USD'])assert.ok(output.includes(value),expression+' '+value);
 }
});

test('home and library show the current backend route, pricing category and workbook fingerprint',()=>{
 const {context}=harness(),c=context.getCase();
 const view=expression=>vm.runInContext(expression,context);
 const sha='d5'.repeat(32);
 c.selected='空运';
 c.serverDraft={version:7,rate_source:'B',input:{destination_country:'巴西',transport_mode:'海运',inquiry_text:c.text},
  quote:{category:'普货一类',source:{sha256:sha},calculation:'3 × 820 = 2460 USD'}};
 for(const page of ['overview()','caseList()']){
  const row=view(page).split('<tbody>')[1].split('</tbody>')[0];
  for(const value of ['巴西','海运 · 运价表 B','计价分类 · 普货一类',sha,'2460 USD','v7'])assert.ok(row.includes(value),value);
  assert.doesNotMatch(row,/空运|候选分类/);
 }
 assert.match(view("filter={country:'巴西',channel:'海运'};caseList()"),/显示 1 \/ 1/);
 assert.match(view("filter={channel:'空运'};caseList()"),/显示 0 \/ 1/);
 c.serverDraft.review_issue='需重新核对';
 assert.doesNotMatch(view('overview()'),new RegExp(sha+'|普货一类'));
 c.serverDraft={version:8,rate_source:'A',input:{transport_mode:'海运',inquiry_text:c.text}};
 assert.doesNotMatch(view('overview()'),new RegExp(sha+'|普货一类|2460 USD'));
 delete c.serverDraft;
 assert.match(view('caseList()'),/显示 1 \/ 1/);
 assert.match(view('overview()'),/空运/);
});

test('saving a changed inquiry retires its route and keeps the prior amount in history only',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 const sea='中国海运到巴西，塑料收纳盒30箱，总体积3CBM，总毛重400kg。';
 const air=sea.replace('海运','空运');
 c.text=sea;c.fields.country='巴西';
 c.intake={inquiry_text:sea,mode:'海运',status:'资料已齐'};
 const values={product_name:c.fields.goods,volume_cbm:c.fields.volume,weight_kg:c.fields.weight,destination_country:'巴西'};
 c.serverDraft={version:2,rate_source:'A',input:{...values,inquiry_text:sea,transport_mode:'海运'},
  quote:{base_freight_usd:'2460.00',calculation:'2460.00 USD',source:{},unresolved:[]},
  approval:{case:{id:c.id,version:2},scope:'internal_quote_review',state:'APPROVED',approval_id:'review-sea'}};
 nodes['#inquiry'].value=air;nodes['#fields-form'].values={...c.fields};nodes['#draft-source']={value:'A'};
 nodes['#draft-mode']={value:'海运',confirmedText:sea};nodes['meta[name=local-inquiries]']={};
 const responses=[];
 context.fetch=async(url,options)=>{
  assert.equal(url,'/drafts');
  const {action,body}=JSON.parse(options.body);responses.push(action);
  if(action==='save')assert.deepEqual(body.input,{...values,inquiry_text:air,transport_mode:''});
  const updated={version:3,rate_source:'A',input:{...values,inquiry_text:air,transport_mode:''},quote:null,
   approval:{case:{id:c.id,version:2},scope:'internal_quote_review',state:'INVALIDATED'},
   review_issue:'请核对当前运输方式',quote_history:[{case_version:2,review_state:'INVALIDATED',decision:'APPROVE',
    calculation:'2460.00 USD',source:{file:'rate-A-v1.xlsx'},trial_state:'CONSUMED',review_id:'review-sea'}]};
  return {ok:true,json:async()=>updated};
 };
 await assert.rejects(context.run('export'),/未保存修改/);
 await assert.rejects(context.run('draft-read'),/未保存修改/);
 assert.deepEqual(responses,[]);
 await context.run('save-fields');
 assert.equal(c.text,air);assert.equal(c.intake,undefined);
 await context.run('draft-read');await context.run('export');
 assert.deepEqual(responses,['save','read','read']);
 const detail=vm.runInContext('draftCard(current())',context);
 assert.ok(detail.includes('请核对当前运输方式'));
 assert.doesNotMatch(detail,/data-action="draft-request"/);
 const [current,history]=vm.runInContext('backendReport(current())',context).split('历版试算与审核');
 assert.match(current,/空运到巴西/);assert.match(current,/本版尚未生成基础运费/);
 assert.doesNotMatch(current,/2460|review-sea|内部草稿审核：已批准/);
 assert.match(history,/2460.00 USD/);assert.match(history,/曾批准，现已失效/);
});

test('operator can bind the current transport mode to the exact edited text',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 const sea='中国海运到巴西，塑料收纳盒。', revised=sea+' 总体积3CBM。';
 c.text=sea;c.fields.country='巴西';nodes['#fields-form'].values={...c.fields};
 c.serverDraft={version:3,rate_source:'A',input:{inquiry_text:sea,transport_mode:'空运'}};
 nodes['#inquiry'].value=revised;nodes['#draft-source']={value:'A'};
 nodes['#draft-mode']={value:'海运',confirmedText:revised};
 let saved;
 context.fetch=async(_url,options)=>{
  const {body}=JSON.parse(options.body);saved=body.input;
  return {ok:true,json:async()=>({version:4,input:saved,rate_source:'A',approval:null})};
 };
 await context.run('save-fields');
 assert.equal(saved.transport_mode,'海运');assert.equal(saved.inquiry_text,revised);
 nodes['#draft-mode']={value:'海运'};
 assert.equal(vm.runInContext('savedTransport(current(),current().text)',context),'海运');
 assert.equal(vm.runInContext("savedTransport(current(),current().text+'1')",context),'');
});

test('recognizing an edited draft saves the new route and leaves newly missing quantities empty',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 const revised='改为空运到巴西，塑料收纳盒，重量和总体积待补充。';
 c.intake={inquiry_text:c.text,mode:'海运'};
 c.serverDraft={version:2,rate_source:'A',input:{inquiry_text:c.text,transport_mode:'海运'}};
 nodes['#inquiry'].value=revised;nodes['#draft-source']={value:'A'};
 const recognized={fields:{...core.emptyFields(),country:'巴西',goods:'塑料收纳盒'},mode:'空运',
  evidence:{country:'巴西',goods:'塑料收纳盒'},status:'待补充总体积和总毛重'};
 const calls=[];
 context.fetch=async(url,options)=>{
  const payload=JSON.parse(options.body);calls.push(url);
  if(url==='/case-intake')return {ok:true,json:async()=>recognized};
  assert.equal(url,'/drafts');assert.equal(payload.action,'save');
  assert.deepEqual(payload.body.input,{product_name:'塑料收纳盒',destination_country:'巴西',
   volume_cbm:'',weight_kg:'',inquiry_text:revised,transport_mode:'空运'});
  return {ok:true,json:async()=>({version:3,rate_source:'A',input:payload.body.input,
   review_issue:'本版草稿待补充：总体积、总毛重',quote:null,approval:null})};
 };
 await context.run('case-intake');
 assert.deepEqual(calls,['/case-intake','/drafts']);
 assert.equal(c.text,revised);assert.equal(c.fields.weight,'');assert.equal(c.intake.mode,'空运');
 assert.equal(c.serverDraft.version,3);assert.equal(c.serverDraft.quote,null);
});

test('a field-only legacy approval cannot be used as the current approval of a populated inquiry',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 c.text='改为空运到巴西';nodes['#inquiry'].value=c.text;
 c.serverDraft={rate_source:'A',version:2,input:{product_name:'塑料收纳盒',volume_cbm:'3',weight_kg:'400'},
  quote:{base_freight_usd:'2460.00',calculation:'3 × 820 = 2460.00 USD',source:{},unresolved:[]},
  approval:{case:{id:c.id,version:2},state:'APPROVED',scope:'internal_quote_review',approval_id:'old-v2'}};
 nodes['meta[name=local-inquiries]']={};
 const view=expression=>vm.runInContext(expression,context);
 for(const fn of ['draftCard(current())','overview()','caseList()','channels(current())']){
  assert.doesNotMatch(view(fn),/内部草稿已批准|2460\.00|data-action="draft-request"/,fn);
 }
 const [current,historical]=view('backendReport(current())').split('历版试算与审核');
 assert.match(current,/旧版草稿未绑定当前客户原文/);
 assert.doesNotMatch(current,/已批准|2460\.00|old-v2/);
 assert.match(historical,/2460\.00 USD/);assert.match(historical,/old-v2/);
 await assert.rejects(context.run('draft-approve'),/未绑定/);
 assert.equal(view('brazilEstimate(current())'),null);
 c.text='';nodes['#inquiry'].value='';
 c.intake={mode:'海运'}; // An old recognition still shows that this once held an original.
 assert.match(view('backendReport(current())').split('历版试算与审核')[0],/未绑定当前客户原文/);
 delete c.intake;
 assert.match(view('backendReport(current())'),/内部草稿审核：已批准/);
});

test('textarea newline conversion retains the saved route and exact historical source at approval',async()=>{
 for(const eol of ['\r\n','\r','\n']){
  const {context,nodes}=harness(),c=context.getCase();
  const raw='中文询价：海运到巴西。'+eol+'总重400kg。';
  const dom=raw.replace(/\r\n?/g,'\n');
  c.text=raw;c.fields.country='巴西';nodes['#inquiry'].value=dom;nodes['#fields-form'].values={...c.fields};
  const input={product_name:c.fields.goods,volume_cbm:c.fields.volume,weight_kg:c.fields.weight,
   destination_country:'巴西',inquiry_text:raw,transport_mode:'海运'};
  c.serverDraft={version:3,input,rate_source:'A',approval:null};
  nodes['#draft-source']={value:'A'};
  context.fetch=async(url,options)=>{
   const {body,action}=JSON.parse(options.body);
   assert.equal(url,'/drafts');assert.equal(action,'request');assert.equal(body.input.inquiry_text,raw);
   return {ok:true,json:async()=>c.serverDraft};
  };
  assert.equal(vm.runInContext('savedTransport(current(),document.querySelector("#inquiry").value)',context),'海运');
  await context.run('draft-request');
 }
});

test('uncommitted A/B source changes survive reads and cannot export the saved rate',async()=>{
 const {context,nodes}=harness(), c=context.getCase();
 c.serverDraft={version:2,rate_source:'A',input:{inquiry_text:c.text,transport_mode:'海运'}};
 nodes['meta[name=local-inquiries]']={};
 const picker=nodes['#draft-source']={value:'B'};
 let reads=0;
 context.fetch=async()=>{reads++;return {ok:true,json:async()=>c.serverDraft}};
 for(const action of ['export','draft-read','clone','draft-review']){
  await assert.rejects(context.run(action),/保存所选运价表/,action);
  assert.equal(picker.value,'B');
  assert.equal(c.serverDraft.rate_source,'A');
  assert.equal(context.getCase().id,c.id);
 }
 assert.equal(reads,0);

 // A second click while the first read is pending must preserve the new selection too.
 picker.value='A';
 context.fetch=async()=>{reads++;picker.value='B';return {ok:true,json:async()=>({...c.serverDraft,version:3})}};
 await assert.rejects(context.run('export'),/保存所选运价表/);
 assert.equal(reads,1);
 assert.equal(picker.value,'B');
 assert.equal(c.serverDraft.version,2);
});

test('current and historical quote buttons address their own verified workbook',async()=>{
 const {context}=harness();
 const receipts=['A','B'].map(letter=>{
  const file='rate-'+letter+'-v1.xlsx';
  const sha256=new Map(readFileSync(new URL('../../../data/sample/fp01/SHA256SUMS',import.meta.url),'utf8').trim().split(/\r?\n/).map(line=>line.split('  ').reverse())).get(file);
  return {file,sha256};
 });
 const files=[];
 context.sent=[];
 vm.runInContext('download=(name,bytes)=>sent.push({name,bytes})',context);
 context.sha=async bytes=>context.digestOf(bytes);
 const {createHash}=await import('node:crypto');
 context.digestOf=bytes=>createHash('sha256').update(bytes).digest('hex');
 for(const receipt of receipts){
  const bytes=readFileSync(new URL('../../../data/sample/fp01/'+receipt.file,import.meta.url));
  const binding={dataset:{workbook:receipt.file,sha:receipt.sha256}};
  const markup=context.workbookButton(receipt);
  assert.ok(markup.includes('data-workbook="'+receipt.file+'"')&&markup.includes('data-sha="'+receipt.sha256+'"'));
  context.fetch=async path=>{files.push(path);return {ok:true,arrayBuffer:async()=>bytes}};
  await context.downloadWorkbook(binding);
  context.fetch=async()=>({ok:true,arrayBuffer:async()=>Buffer.from('different workbook')});
  await assert.rejects(context.downloadWorkbook(binding),/摘要不符/);
 }
 assert.deepEqual(files,receipts.map(r=>'/sample-rates/'+r.sha256+'/'+r.file));
 assert.deepEqual(context.sent.map(item=>item.name),receipts.map(r=>r.file));
 assert.equal(context.workbookButton({file:'unrecognized.xlsx',sha256:receipts[0].sha256}),'');
});

test('case filters use local calendar dates on both sides of midnight',()=>{
 const {context}=harness();
 const night=new Date(2026,11,1,23,59,59).toISOString();
 const morning=new Date(2026,11,2,0,0,1).toISOString();
 assert.equal(context.localDateKey(night),'2026-12-01');
 assert.equal(context.localDateKey(morning),'2026-12-02');
 assert.ok(context.inCreationRange(morning,'2026-12-02','2026-12-02'));
 assert.ok(!context.inCreationRange(night,'2026-12-02',''));
 assert.ok(!context.inCreationRange(morning,'','2026-12-01'));
 assert.ok(context.inCreationRange('unavailable','',''));
 assert.ok(!context.inCreationRange('unavailable','','2026-12-01'));
});

test('a blocked draft shows its source and next step; an amended version can request a fresh trial',()=>{
 const {context,nodes}=harness(),c=context.getCase();
 nodes['meta[name=local-inquiries]']={};
 const issue={code:'MISSING_RATE',reason:'5-10CBM 档未列单价。',next_step:'请向运价负责人询价。',
  source:{file:'rate-A-v1.xlsx',sheet:'巴西海运双清包税',cell:'F5',sha256:'a'.repeat(64)}};
 const draft={version:2,rate_source:'A',input:{product_name:'塑料收纳盒',volume_cbm:'8',weight_kg:'400',inquiry_text:c.text},
  trial_issue:issue,approval:{case:{id:c.id,version:2},approval_id:'trial-2',scope:'classification_trial',state:'APPROVED'}};
 c.serverDraft=draft;
 const card=()=>vm.runInContext('draftCard(current())',context);
 const report=()=>vm.runInContext('backendReport(current())',context);
 for(const output of [card(),report()]){
  assert.match(output,/本版试算受阻/);assert.match(output,/rate-A-v1.xlsx \/ 巴西海运双清包税!F5/);assert.match(output,/请向运价负责人询价/);
 }
 assert.doesNotMatch(card(),/data-action="draft-calculate"/);
 assert.match(card(),/data-workbook="rate-A-v1.xlsx"/);
 c.serverDraft={...draft,version:3,rate_source:'B',trial_issue:null,past_trial_issues:[{case_version:2,...issue}]};
 assert.match(card(),/data-action="draft-request"/);
 const [current,previous]=report().split('历史受阻版本');
 assert.doesNotMatch(current,/F5|本版试算受阻/);assert.match(previous,/v2.*F5/);
});

test('a previous refused trial stays read-only on the case and report as the next rate version advances',()=>{
 const {context,nodes}=harness(),c=context.getCase();
 nodes['meta[name=local-inquiries]']={};
 c.serverDraft={version:3,rate_source:'B',input:{product_name:'塑料收纳盒',volume_cbm:'3',weight_kg:'400',inquiry_text:c.text},
  quote:null,approval:null,past_trial_rejections:[{case_version:2,source_ref:'A',trial_id:'rejected-A-id'}]};
 const card=()=>vm.runInContext('draftCard(current())',context);
 const report=()=>vm.runInContext('backendReport(current())',context);
 assert.match(card(),/data-action="draft-request"/);
 for(const output of [card(),report()]){
  assert.match(output,/历史拒绝的试算许可/);assert.match(output,/v2 · 运价表 A · 试算许可已拒绝/);
  assert.match(output,/此许可未执行试算、未生成报价/);assert.match(output,/rejected-A-id/);
  assert.doesNotMatch(output,/2460|data-action="draft-calculate"/);
 }
 const [now,past]=report().split('历史拒绝的试算许可');
 assert.match(now,/本版尚无审批记录/);assert.doesNotMatch(now,/已拒绝/);assert.doesNotMatch(past,/B 表|运价表 B/);
});

test('changing a visible selection during model recognition leaves the current draft alone',async()=>{
 for(const [id,initial,next] of [['#draft-source','A','B'],['#draft-mode','海运','空运'],['#case-name','旧案例名','新案例名']]){
  const {context,nodes}=harness(),c=context.getCase();
  nodes[id]={value:initial};
  const draft={version:2,rate_source:'A',input:{inquiry_text:c.text}};
  c.serverDraft=draft;
  context.fetch=async url=>{
   assert.equal(url,'/case-intake');
   nodes[id].value=next;
   return {ok:true,json:async()=>({fields:c.fields,mode:'海运',evidence:{},status:'已识别'})};
  };
  await assert.rejects(context.run('case-intake'),/案例已变化/);
  assert.equal(c.serverDraft,draft);
  assert.equal(nodes[id].value,next);
  assert.equal(context.renderCount,undefined);
 }
});

test('a draft save receipt records the recognized version while retaining later form edits',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 const revised=c.text+' 补充说明。';
 nodes['#inquiry'].value=revised;
 nodes['#draft-source']={value:'A'};
 c.serverDraft={version:2,rate_source:'A',input:{inquiry_text:c.text}};
 context.fetch=async(url,options)=>{
  if(url==='/case-intake')return {ok:true,json:async()=>({fields:c.fields,mode:'海运',evidence:{},status:'已识别'})};
  const {input}=JSON.parse(options.body).body;
  nodes['#inquiry'].value='操作员继续输入的内容';
  nodes['#case-name'].value='操作员尚未保存的新名称';
  return {ok:true,json:async()=>({version:3,rate_source:'A',input})};
 };
 await context.run('case-intake');
 assert.equal(c.serverDraft.version,3);
 assert.equal(c.text,revised);
 assert.notEqual(c.name,nodes['#case-name'].value);
 assert.equal(nodes['#inquiry'].value,'操作员继续输入的内容');
 assert.equal(context.renderCount,undefined);
});

test('the customer-facing question asks for pending transport or destination before service details',()=>{
 const {context}=harness(), c=context.getCase();
 c.text='中国发货到巴西，运输方式待确认。';
 c.intake={inquiry_text:c.text,mode:''};
 c.fields={...core.emptyFields(),country:'巴西',goods:'塑料收纳盒',weight:'400',volume:'3'};
 let panel=context.followupPanel(c);
 assert.match(panel.split('<details>')[0],/哪种运输方式/);
 assert.doesNotMatch(panel.split('<details>')[0],/多久|清关|多少箱|总毛重|总体积/);
 assert.match(panel,/service-followup/);
 c.fields.volume='';
 const primary=context.followupPanel(c).split('<details>')[0];
 assert.match(primary,/哪种运输方式/);assert.match(primary,/总体积是多少立方米/);
 c.text='从中国海运，目的国待确认。';c.intake={inquiry_text:c.text,mode:'海运'};
 c.fields.country='';c.fields.volume='3';
 panel=context.followupPanel(c);
 assert.match(panel.split('<details>')[0],/发往哪个国家/);
 assert.doesNotMatch(panel.split('<details>')[0],/哪种运输方式|清关/);
 c.text='从中国发货，目的国和运输方式待确认。';c.intake={inquiry_text:c.text,mode:''};
 panel=context.followupPanel(c).split('<details>')[0];
 assert.match(panel,/发往哪个国家/);assert.match(panel,/哪种运输方式/);assert.doesNotMatch(panel,/清关/);
 c.text='中国空运到德国。';c.intake={inquiry_text:c.text,mode:'空运'};c.fields.country='德国';
 assert.match(context.followupPanel(c),/清关/);assert.doesNotMatch(context.followupPanel(c),/哪种运输方式|基础运费试算补问/);
});

test('a historical quote with an outstanding route issue stays in history and can be declined',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 nodes['meta[name=local-inquiries]']={};
 const input=context.draftValues(c.fields,c.text,'海运');
 const approval={approval_id:'old-review',case:{id:c.id,version:2},scope:'internal_quote_review',state:'PENDING',revision:1,snapshot_hash:'a'.repeat(64)};
 const source={file:'rate-A-v1.xlsx',sheet:'合成',price_cell:'E5',sha256:'b'.repeat(64)};
 c.serverDraft={input,approval,version:2,rate_source:'A',review_issue:'原文已指定空运',
  quote:{base_freight_usd:'2460.00',calculation:'2460.00 USD',source,unresolved:[]},
  quote_history:[{case_version:2,calculation:'2460.00 USD',source,trial_state:'CONSUMED',review_state:'PENDING'}]};
 nodes['#draft-source']={value:'A'};nodes['#draft-review-note']={value:'客户已确认空运'};
 const card=context.draftCard(c);
 assert.match(card,/data-action="draft-reject"/);assert.doesNotMatch(card,/data-action="draft-approve"/);
 assert.equal(context.brazilEstimate(c),null);
 const [current,history]=context.backendReport(c).split('历版试算与审核');
 assert.doesNotMatch(current,/2460/);assert.match(history,/2460.00 USD/);
 c.serverDraft.approval={...approval,state:'APPROVED',scope:'classification_trial'};
 assert.doesNotMatch(context.draftCard(c),/data-action="draft-calculate"/);
 c.serverDraft.approval=approval;
 await assert.rejects(context.run('draft-approve'),/原文已指定空运/);
 context.fetch=async(url,opts)=>{
  const {action,body}=JSON.parse(opts.body);
  assert.equal(action,'reject');assert.equal(body.reason,'客户已确认空运');
  return {ok:true,json:async()=>({...c.serverDraft,approval:{...approval,state:'REJECTED'}})};
 };
 await context.run('draft-reject');
 assert.equal(c.serverDraft.approval.state,'REJECTED');
});

test('P2-1 saving without changes keeps the version and logs nothing',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 const version=c.version,logs=c.logs.length,classification=c.classification;
 await context.run('save-fields');
 assert.equal(c.version,version);assert.equal(c.logs.length,logs);assert.equal(c.classification,classification);
 nodes['#fields-form'].values={...c.fields,weight:String(Number(c.fields.weight)+1)};
 await context.run('save-fields');
 assert.equal(c.version,version+1);assert.equal(c.logs.at(-1).action,'人工修改');
});

test('P2-1 approved states read as OK, the list shows a short workbook hash, detail shows the confirmed or rejected category',()=>{
 const {context}=harness(),c=context.getCase();
 const view=expression=>vm.runInContext(expression,context);
 assert.match(view("badge('内部草稿已批准')"),/badge ok/);
 assert.match(view("badge('基础运费已生成 · 3 × 820 = 2460 USD')"),/badge ok/);
 assert.match(view("badge('内部草稿已拒绝')"),/badge bad/);
 assert.match(view("badge('内部草稿待审核')"),/badge warn/);
 const sha='ab'.repeat(32);
 c.serverDraft={version:2,rate_source:'A',input:{destination_country:'巴西',transport_mode:'海运',inquiry_text:c.text},
  quote:{category:'普货一类',source:{sha256:sha},calculation:'3 × 820 = 2460 USD'},
  approval:{case:{id:c.id,version:2},scope:'classification_trial',state:'APPROVED'}};
 const row=view('overview()').split('<tbody>')[1].split('</tbody>')[0];
 assert.ok(row.includes(sha.slice(0,12)+'…'));assert.ok(row.includes('<code>'+sha+'</code>'));
 assert.match(view('caseDetail()'),/已确认 · 普货一类/);
 c.serverDraft.approval.state='REJECTED';
 assert.match(view('caseDetail()'),/分类状态<\/div><span class="badge bad">已拒绝/);
});

test('names and customer wording keep their original language, reminders from the program do not',()=>{
 const {context}=harness(), view=code=>vm.runInContext(code,context), raw=words=>'<bdi translate="no">'+words+'</bdi>';
 assert.equal(view("evidenceHtml('2方，或者3方')"),'原文：'+raw('2方，或者3方'));
 assert.equal(view("evidenceHtml('多处数值或描述，需要人工确认：2方，或者3方')"),'原文：<span>多处数值或描述，需要人工确认：</span>'+raw('2方，或者3方'));
 assert.equal(view("evidenceHtml('巴西 · 请确认本票的目的国。')"),'原文：'+raw('巴西')+'<span> · 请确认本票的目的国。</span>');
 assert.equal(view("evidenceHtml('<b>海运</b>')"),'原文：'+raw('&lt;b&gt;海运&lt;/b&gt;'));
 const c=context.getCase();c.name='海运 · 巴西';
 assert.match(view('caseTable(state.cases)'),/<button class="link-button" translate="no" data-open="[^"]+">海运 · 巴西<\/button>/);
 c.text=text+'，运输方式：海运';
 assert.match(view('customerNotes(current())'),/<ul translate="no"><li>[^<]*海运/);
});

test('a long status wraps inside its box, so the case page never gets wider than the window',()=>{
 const css=readFileSync(new URL('../dist/style.css',import.meta.url),'utf8');
 // 宽屏按内容分宽。写死比例时，Mac 的字母更宽，算式末尾的 USD 会被挤到第二行
 assert.match(css,/\.status-grid\{display:flex;/);
 assert.match(css,/\.status-box\{flex:1 \.8 auto;/);
 assert.match(css,/\.case-status>:nth-child\(n\+4\)\{flex-shrink:0\}/);
 const grids=[...css.matchAll(/\.(?:status-grid|case-status)\{(?:display:grid;)?grid-template-columns:([^;}]+)/g)].map(found=>found[1]);
 assert.deepEqual(grids,['repeat(6,minmax(0,1fr))','repeat(4,minmax(0,1fr))','repeat(4,minmax(0,1fr))']);
 assert.match(css,/@media\(max-width:720px\)\{\.status-grid\{[^}]*\}\.status-grid:not\(\.case-status\)>\.status-box:last-child\{grid-column:1\/-1\}/);
 // 五格的排法只给案例页，订单页只有报价、订单、异常三格
 const app=readFileSync(new URL('../dist/app.js',import.meta.url),'utf8');
 assert.equal(app.split('class="status-grid case-status"').length,2);
 assert.match(app,/class="spaced status-grid">\$\{\[\['报价',/);
 assert.match(css,/\.status-box \.badge\{display:inline-block;max-width:100%;white-space:normal;overflow-wrap:break-word;/);
 // 手机上英文标题和标签一行放不下时，标签换到标题下面，不被卡片裁掉
 assert.match(css,/\.card-head:has\(>h2\+\.badge:last-child\)\{flex-wrap:wrap;/);
});

test('the rate book list keeps its open button in reach and shows times like the other pages',()=>{
 const css=readFileSync(new URL('../dist/style.css',import.meta.url),'utf8'), source=readFileSync(new URL('../dist/rates.js',import.meta.url),'utf8');
 assert.match(css,/#books tr>:last-child\{--edge:var\(--surface\);position:sticky;right:0;background:var\(--edge\);background-clip:padding-box\}/);
 const when=vm.runInNewContext(/^const when = (.+);$/m.exec(source)[1]);
 assert.match(when('2026-12-24T09:56:20+08:00'),/^2026\/12\/2[34] \d{2}:\d{2}:20$/);
 assert.equal(when('时间待补'),'时间待补');assert.equal(when(undefined),'');
 assert.equal(source.match(/when\((?:b\.imported_at|e\.at|card\.review\.at)\)/g).length,3);
 assert.doesNotMatch(source.replace(/when\([\w.]+\)/g,''),/\b(?:imported_at|e\.at|review\.at)\b/);
});

test('P2-1b switching only the rate table or transport mode still saves the backend draft',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 const sea='中国海运到巴西，塑料收纳盒30箱，总体积3CBM，总毛重400kg。';
 c.text=sea;c.fields.country='巴西';
 const values={product_name:c.fields.goods,volume_cbm:c.fields.volume,weight_kg:c.fields.weight,destination_country:'巴西'};
 c.serverDraft={version:2,rate_source:'A',input:{...values,inquiry_text:sea,transport_mode:'海运'}};
 nodes['#inquiry'].value=sea;nodes['#fields-form'].values={...c.fields};nodes['#draft-source']={value:'A'};
 nodes['#draft-mode']={value:'海运',confirmedText:sea};
 const saved=[];
 context.fetch=async(url,options)=>{
  const {action,body}=JSON.parse(options.body);
  if(action==='save')saved.push([body.rate_source,body.input.transport_mode]);
  const updated={version:c.serverDraft.version+1,rate_source:body.rate_source,input:{...c.serverDraft.input,...body.input}};
  return {ok:true,json:async()=>updated};
 };
 const version=c.version,logs=c.logs.length;
 await context.run('save-fields');
 assert.deepEqual(saved,[]);assert.equal(c.version,version);assert.equal(c.logs.length,logs);
 nodes['#draft-source'].value='B';
 await context.run('save-fields');
 assert.deepEqual(saved,[['B','海运']]);assert.equal(c.serverDraft.rate_source,'B');assert.equal(c.serverDraft.version,3);
 assert.equal(c.version,version+1);assert.equal(c.logs.at(-1).action,'人工修改');
 nodes['#draft-mode'].value='空运';
 await context.run('save-fields');
 assert.deepEqual(saved,[['B','海运'],['B','空运']]);assert.equal(c.version,version+2);
 await context.run('save-fields');
 assert.equal(saved.length,2);assert.equal(c.version,version+2);
});

test('automatic intake falls back to local rules if settings select an external model',async()=>{
 const {context,nodes}=harness(),c=context.getCase();
 const raw='想从中国走海运到巴西。货物共30箱，整票总毛重400公斤。';
 nodes['#inquiry'].value=raw;
 nodes['meta[name=local-inquiries]']={};
 let calls=0;
 context.fetch=async url=>{
  assert.equal(url,'/case-intake');
  calls++;
  return {ok:false,status:409,json:async()=>({code:'LOCAL_ONLY',error:'只用本地模型'})};
 };
 await context.run('extract');
 assert.equal(calls,1);
 assert.equal(c.text,raw);
 assert.equal(c.fields.weight,'400');
 assert.equal(c.logs.at(-1).actor,'规则提取器');
 await assert.rejects(context.run('case-intake'),/只用本地模型/);
});

test('the connected workbench leads with the model and keeps workflow examples separate',()=>{
 const {context,nodes}=harness();
 const actions=()=>vm.runInContext('inquiryActions()',context);
 assert.match(actions(),/新建询价/);
 assert.doesNotMatch(actions(),/local-inquiry/);
 nodes['meta[name=local-inquiries]']={};
 assert.match(actions(),/class="primary" id="local-inquiry".*模型询价/);
 assert.match(actions(),/data-action="new".*新建流程案例/);
 assert.doesNotMatch(actions(),/新建询价/);
});

test('switching pages or copying a case opens the new page at the top even under a sticky top bar, and returning from a case restores the list position',()=>{
 const c=core.newCase('合成滚动');
 let stored=JSON.stringify({schema:1,cases:[c],rules,training:[],actor:'测试'});
 const calls=[];
 const page={scrollY:0};
 // The top bar is position:sticky, so once scrolled its box always reports top 0.
 const context=vm.createContext({...core,document:{querySelector:s=>s==='.topbar'?{getBoundingClientRect:()=>({top:0})}:null},
  localStorage:{getItem:()=>stored,setItem(k,v){stored=v;}},window:{setTimeout:()=>0},setTimeout:()=>0,clearTimeout(){},
  scrollTo:(x,y)=>{calls.push(y);page.scrollY=y;}});
 Object.defineProperty(context,'scrollY',{get:()=>page.scrollY});
 vm.runInContext(source+'\npaint=()=>{};globalThis.go=(v,id)=>{view=v;if(id)active=id;render()};',context);
 page.scrollY=900;context.go('overview');
 assert.deepEqual(calls,[],'same-page redraw keeps the scroll position');
 context.go('cases');
 assert.deepEqual(calls,[0],'the all-inquiries page opens at the top');
 page.scrollY=740;context.go('detail');
 assert.equal(calls.at(-1),0,'a case opens at the top');
 page.scrollY=60;context.go('cases');
 assert.equal(calls.at(-1),740,'back from the case returns to the list position');
 page.scrollY=300;context.go('orders');
 assert.equal(calls.at(-1),0);
 page.scrollY=0;context.go('detail','合成甲');
 page.scrollY=650;context.go('detail','合成乙');
 assert.equal(calls.at(-1),0,'copying a case opens the copy at the top');
 const n=calls.length;page.scrollY=650;context.go('detail','合成乙');
 assert.equal(calls.length,n,'redrawing the same case keeps the position');
});

test('returning from a case holds the space of late blocks before restoring the list position',async()=>{
 const c=core.newCase('合成滚动');
 let stored=JSON.stringify({schema:1,cases:[c],rules,training:[],actor:'测试'});
 const calls=[],page={scrollY:0};let slot=null,stats=null,answer;
 const context=vm.createContext({...core,document:{querySelector:s=>s==='#shipment-summary'?slot:s==='.stats'?stats:null},innerWidth:402,
  localStorage:{getItem:()=>stored,setItem(k,v){stored=v;}},window:{setTimeout:()=>0},setTimeout:()=>0,clearTimeout(){},
  fetch:()=>new Promise(resolve=>{answer=items=>resolve({ok:!!items,json:async()=>({items})});}),
  FPLocale:{flush:()=>calls.push('translated')},
  scrollTo:(x,y)=>{calls.push([y,slot&&!slot.hidden?slot.style.minHeight:'']);page.scrollY=y;}});
 Object.defineProperty(context,'scrollY',{get:()=>page.scrollY});
 context.newSlot=()=>{stats={style:{},offsetHeight:292};slot={hidden:true,innerHTML:'',style:{},isConnected:true,offsetHeight:174};};
 vm.runInContext(source+"\npaint=()=>{newSlot();if(view!=='detail')globalThis.loading=lateLoads=Promise.allSettled([loadShipments()]);};globalThis.go=v=>{view=v;render()};",context);
 const items=[{id:'SYN-1',customer:'合成客户',ordered:true}];
 const leaveAndReturn=()=>{page.scrollY=892;context.go('detail');context.go('cases');};
 context.go('cases');
 leaveAndReturn();
 assert.deepEqual(calls.at(-1),[892,''],'nothing is held when the summary was not on screen');
 assert.equal(calls.at(-2),'translated','the list is translated before its position is restored');
 assert.equal(calls.filter(x=>x==='translated').length,1,'opening a page at the top does not need it');
 answer(items);await context.loading;
 assert.equal(slot.hidden,false);
 leaveAndReturn();
 assert.deepEqual(calls.at(-1),[892,'174px'],'the space is held before the position is restored');
 assert.equal(stats.style.minHeight,'292px','blocks that only grow are held too');
 assert.equal(slot.style.visibility,'hidden','an empty card is not shown while loading');
 answer(items);await context.loading;
 assert.equal(slot.hidden,false);assert.equal(slot.style.minHeight,'');assert.equal(slot.style.visibility,'');
 assert.match(slot.innerHTML,/合成客户/);assert.equal(stats.style.minHeight,'');
 page.scrollY=892;context.go('detail');context.innerWidth=874;context.go('cases');
 assert.deepEqual(calls.at(-1),[892,''],'old heights are dropped after the screen is rotated');
 answer(items);await context.loading;
 leaveAndReturn();answer(null);await context.loading;
 assert.equal(slot.hidden,true,'a failed load leaves no blank space');
});

test('iOS date and date-time fields keep the native picker and fit the form width',()=>{
 const css=readFileSync(new URL('../dist/style.css',import.meta.url),'utf8');
 const ios=css.slice(css.indexOf('@supports (-webkit-touch-callout:none)'));
 assert.ok(ios.length<css.length,'iOS-only rule present');
 const block=ios.slice(0,ios.indexOf('\n}\n'));
 assert.match(block,/input\[type=date\],input\[type=datetime-local\]\{width:calc\(100% - 24px\)/);
 assert.doesNotMatch(block,/appearance/,'native appearance stays so Safari still opens its picker');
 assert.match(css,/input,select,textarea\{width:100%;border:1px solid var\(--line\);border-radius:8px;background:var\(--surface\);padding:9px 11px/,'24px = 11px padding and 1px border on each side');
});
