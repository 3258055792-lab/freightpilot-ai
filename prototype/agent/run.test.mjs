import test from 'node:test';
import assert from 'node:assert/strict';
import {runAgent,toolRegistry} from './run.mjs';
const call=(name,args,id='1')=>({role:'assistant',tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
function model(...answers){let requests=[];return {requests,fetchImpl:async(url,options)=>{requests.push(JSON.parse(options.body));assert(answers.length,'unexpected extra model request');return {ok:true,json:async()=>({choices:[{message:answers.shift(),finish_reason:'stop'}]})}}}}
test('model calls real Python classification; exact evidence is returned into next model round',async()=>{
 const m=model(call('freight_classify',{product_name:'塑料收纳盒'}),{content:'候选待人工核验'});
 const r=await runAgent({prompt:'测试商品分类',...m});assert.equal(r.status,'completed');
 for (const {function:{parameters}} of m.requests[0].tools) assert.ok(Object.hasOwn(parameters.properties, 'source_sha256'));
 const e=r.events.find(e=>e.type==='tool_result');assert.equal(e.result.candidates[0].category,'普货一类');assert.equal(e.result.classification_confirmed,false);
 assert.equal(JSON.parse(m.requests[1].messages.at(-1).content).source.sha256,e.result.source.sha256);
});
test('model supplied approval marker fails closed and does not get another round',async()=>{
 const m=model(call('freight_calculate',{product_name:'塑料收纳盒',category:'普货一类',volume_cbm:'3',weight_kg:'400',confirmed:true}));
 const r=await runAgent({prompt:'测试',...m});assert.equal(r.status,'blocked');assert.equal(m.requests.length,1);
});
test('calculation without a human approval channel blocks and stops the loop',async()=>{
 const m=model(call('freight_calculate',{product_name:'塑料收纳盒',category:'普货一类',volume_cbm:'3',weight_kg:'400'}));
 const r=await runAgent({prompt:'测试',...m});assert.equal(r.status,'blocked');assert.match(r.reason,/确认通道/);assert.equal(r.events.at(-1).result.base_freight_usd,undefined);
});
test('unknown tools and malformed arguments never execute',async()=>{
 for(const message of [call('exec',{command:'anything'}),{tool_calls:[{id:'1',type:'function',function:{name:'freight_lookup',arguments:'not json'}}]}])await assert.rejects(runAgent({prompt:'测试',...model(message)}));
});
test('bounded model loop and no-tool reply are not reported as tool execution',async()=>{
 const m=model(call('freight_lookup',{}));assert.equal((await runAgent({prompt:'测试',maxRounds:1,...m})).status,'budget_exhausted');
 assert.equal((await runAgent({prompt:'测试',...model({content:'我已经完成'})})).status,'no_tool_call');
});

test('customer inquiry discards model-generated prices without a calculation, even after classification', async () => {
  const fabricated = {content:'基础运费为 999999 USD'};
  for (const replies of [[fabricated], [call('freight_classify', {product_name:'塑料收纳盒'}), fabricated]]) {
    let approvalRequested = false;
    const registry = toolRegistry({request: async () => {
      approvalRequested = true;
      return 'denied';
    }});
    const result = await runAgent({prompt:'合成询价', customerInquiry:true, registry, ...model(...replies)});
    assert.equal(result.status, 'not_calculated');
    assert.match(result.reason, /未试算/);
    assert.equal(result.estimate, undefined);
    assert.equal(result.text, undefined);
    assert.equal(approvalRequested, false);
  }
});

test('external endpoint is refused before sending inquiry',async()=>{
 await assert.rejects(runAgent({prompt:'测试',baseUrl:'https://example.com/v1',fetchImpl:()=>assert.fail()}),/local model/);
});

test('local model redirect stops before a second request or tool execution', async () => {
 const events = [];
 let requests = 0;
 const fetchImpl = async (_url, options) => {
  requests++;
  assert.equal(options.redirect, 'error');
  throw new TypeError('Redirect rejected');
 };
 await assert.rejects(runAgent({prompt:'合成询价', fetchImpl, onEvent:event=>events.push(event)}), /Redirect rejected/);
 assert.equal(requests, 1);
 assert.deepEqual(events, []);
});

test('customer inquiry returns the authoritative calculation immediately after a simulated one-use review', async () => {
  let approvals = 0;
  const registry = toolRegistry({request: async ({reason}) => {
    approvals++;
    assert.match(reason, /塑料收纳盒/);
    assert.match(reason, /400 KG/);
    return 'allowed-once';
  }});
  const args = {product_name:'塑料收纳盒', category:'普货一类', volume_cbm:'3', weight_kg:'400'};
  const reply = await runAgent({prompt:'合成询价', customerInquiry:true, registry, ...model(call('freight_calculate', args))});
  assert.equal(reply.estimate.base_freight_usd, '2460.00');
  assert.equal(reply.estimate.total_payable, null);
  assert.equal(reply.estimate.source.price_cell, 'E5');
  assert.equal(approvals, 1);
});

test('customer inquiry pins both classification and calculation to the backend source', async () => {
  const registry = toolRegistry({request: async () => 'allowed-once'});
  const product_name = '塑料收纳盒';
  const args = {product_name, category:'普货一类', volume_cbm:'3', weight_kg:'400'};
  const stub = model(
    call('freight_classify', {product_name, source_sha256:'invented-by-model'}, 'classify'),
    call('freight_calculate', {...args, source_sha256:'f'.repeat(64)}, 'calculate'),
  );
  const result = await runAgent({prompt:'发往巴西海运，塑料收纳盒，3 CBM，400 KG', customerInquiry:true, registry, ...stub});
  assert.equal(result.status, 'pending_review_estimate');
  assert.equal(result.estimate.base_freight_usd, '2460.00');
  assert.equal(result.estimate.total_payable, null);
  const source = result.estimate.source;
  assert.equal(source.price_cell, 'E5');
  assert.match(source.sha256, /^[0-9a-f]{64}$/);
  const calls = result.events.filter(event => event.type === 'tool_call');
  assert.deepEqual(calls.map(event => [event.name, event.args.source_sha256]), [
    ['freight_classify', source.sha256],
    ['freight_calculate', source.sha256],
  ]);
  assert.equal(stub.requests.length, 2);
  for (const {tools} of stub.requests) {
    assert.deepEqual(tools.map(tool => tool.function.name).sort(), ['freight_calculate', 'freight_classify', 'freight_lookup']);
    for (const {function:{name, parameters}} of tools) {
      assert.equal(Object.hasOwn(parameters.properties, 'source_sha256'), false, name);
      const expected = structuredClone(registry.get(name).parameters);
      assert.ok(Object.hasOwn(expected.properties, 'source_sha256'), name);
      delete expected.properties.source_sha256;
      assert.deepEqual(parameters, expected, name);
    }
  }
});

const completeInquiry = '中国海运到巴西，塑料收纳盒30箱，总体积3CBM，总毛重400kg，请试算基础运费。';

test('a complete base-freight inquiry enters review after one classification response', async () => {
  for (const [product_name, allowed] of [
    ['塑料收纳盒30箱', true],
    ['塑料收纳盒', false],
    ['塑料收纳盒（塑料收纳盒）', true],
    ['塑料收纳盒（塑料收纳盒）', false],
    ['塑料收纳盒(塑料收纳盒)', true],
  ]) {
    const stub = model(call('freight_classify', {product_name}));
    const events = [];
    let approvals = 0;
    const registry = toolRegistry({request:async ({reason}) => {
      approvals++;
      assert.match(reason, /塑料收纳盒/);
      assert.match(reason, /3 CBM/);
      assert.match(reason, /400 KG/);
      assert.doesNotMatch(reason, /2460/);
      assert.ok(events.every(event => !event.result?.base_freight_usd));
      return allowed ? 'allowed-once' : 'denied';
    }});
    const result = await runAgent({prompt:completeInquiry, customerInquiry:true, registry, onEvent:event=>events.push(event), ...stub});
    assert.equal(stub.requests.length, 1);
    assert.equal(approvals, 1);
    const [classified, calculated] = events.filter(event => event.type === 'tool_result');
    assert.equal(classified.name, 'freight_classify');
    assert.equal(classified.result.product_name, '塑料收纳盒');
    assert.equal(calculated.name, 'freight_calculate');
    if (allowed) {
      assert.equal(result.estimate.base_freight_usd, '2460.00');
      assert.equal(result.estimate.source.price_cell, 'E5');
      assert.equal(result.estimate.source.sha256, classified.result.source.sha256);
      assert.equal(result.estimate.total_payable, null);
    } else {
      assert.equal(result.status, 'blocked');
      assert.equal(calculated.result.base_freight_usd, undefined);
    }
  }
});

test('a complete inquiry still requires a tool result before review', async () => {
  const stub = model({content:'基础运费为 999999 USD'});
  const registry = toolRegistry({request:async () => assert.fail('unexpected approval request')});
  const result = await runAgent({prompt:completeInquiry, customerInquiry:true, registry, ...stub});
  assert.equal(result.status, 'not_calculated');
  assert.equal(result.text, undefined);
  assert.ok(!result.events.some(event => event.type === 'tool_call'));
});

test('incomplete or ambiguous inquiries and requests with extra services do not advance automatically', async () => {
  const cases = [
    [completeInquiry, '塑料收纳盒（塑料泳池）'],
    [completeInquiry, '塑料泳池（塑料泳池）'],
    [completeInquiry, '塑料收纳盒（塑料收纳盒(塑料收纳盒)）'],
    [completeInquiry, '塑料收纳盒（塑料收纳盒)'],
    [completeInquiry.replace('塑料收纳盒', '电子秤（无蓝牙）'), '电子秤（电子秤）'],
    [completeInquiry.replace('3CBM', '3到4CBM'), '塑料收纳盒（塑料收纳盒）'],
    [completeInquiry.replace('30箱', '30箱加泳镜'), '塑料收纳盒（塑料收纳盒）'],
    [completeInquiry.replace('，请试算', '，需熏蒸，试算'), '塑料收纳盒（塑料收纳盒）'],
    [completeInquiry.replace('3CBM', '3到4CBM'), '塑料收纳盒'],
    [completeInquiry.replace('到巴西', '到巴西或墨西哥'), '塑料收纳盒'],
    [completeInquiry.replace('30箱', '30箱加泳镜'), '塑料收纳盒'],
    [completeInquiry.replace('塑料收纳盒', '泳镜'), '泳镜'],
    [completeInquiry.replace('，请试算', '，需熏蒸，试算'), '塑料收纳盒'],
  ];
  for (const [prompt, product_name] of cases) {
    const stub = model(call('freight_classify', {product_name}), {content:'请核对资料'});
    const registry = toolRegistry({request:async () => assert.fail('unexpected approval request')});
    const result = await runAgent({prompt, customerInquiry:true, registry, ...stub});
    assert.equal(stub.requests.length, 2, prompt);
    assert.equal(result.status, 'not_calculated', prompt);
    assert.ok(!result.events.some(event => event.name === 'freight_calculate'), prompt);
    assert.equal(result.events.find(event => event.name === 'freight_classify').args.product_name, product_name);
  }
});

test('SOP lookup cites the synthetic intake section only for covered questions', async () => {
  const {lookupSop}=await import('./sop.mjs');
  for(const question of ['巴西海运试算需要哪些资料？','询价资料不全怎么办','箱数可以替代总体积吗？']){
    const {source}=await lookupSop(question);
    assert.equal(source.title,'§1 基础运费试算资料');
    assert.match(source.sop,/箱数不能替代总体积/);
    assert.match(source.sha,/^[0-9a-f]{64}$/);
  }
  for(const question of ['巴西港口免堆期几天？','询价需要哪些资料，还要多少税？','美国海运试算需要哪些资料？'])
    assert.equal((await lookupSop(question)).status,'insufficient');
  await assert.rejects(lookupSop(' '));
});

test('external mode sends the configured model and credential only to the selected HTTPS endpoint',async()=>{
 const {requestModel,publicSettings}=await import('./model-settings.mjs');
 const config={mode:'external',baseUrl:'https://example.invalid/v1',model:'synthetic-model',apiKey:'synthetic-key'};
 let calls=0;
 await requestModel(config,{messages:[]},async(url,options)=>{
  calls++;
  assert.equal(url.href,'https://example.invalid/v1/chat/completions');
  assert.equal(JSON.parse(options.body).model,config.model);
  assert.equal(options.headers.Authorization,'Bearer synthetic-key');
  assert.equal(options.redirect,'error');
 });
 assert.equal(calls,1);
 assert.deepEqual(publicSettings(config),{mode:'external',baseUrl:config.baseUrl,model:config.model,hasKey:true});
 for(const bad of [{...config,mode:'local'},{...config,baseUrl:'http://example.invalid/v1'}]){
  await assert.rejects(requestModel(bad,{},()=>assert.fail('unexpected request')));
 }
});

test('calculation arguments must match unambiguous shipment quantities in the inquiry',async()=>{
 const base={product_name:'塑料收纳盒',category:'普货一类',volume_cbm:'3',weight_kg:'400'};
 for(const [quantities,proposed,label] of [
  ['总体积3方，净重400kg，含包装毛重待称。',base,'整票总毛重'],
  ['总体积3方，货重400kg（不含包装）。',base,'整票总毛重'],
  ['总体积3方，单据写 Net weight 400kg。',base,'整票总毛重'],
  ['总体积3方，装箱单标示 20kg/CTN。',{...base,weight_kg:'20'},'整票总毛重'],
  ['总体积3方，每5箱重100公斤，共20箱，整票毛重待过磅。',{...base,weight_kg:'100'},'整票总毛重'],
  ['每个纸箱的体积0.1方，共30箱，总毛重400kg。',{...base,volume_cbm:'0.1'},'整票总体积'],
  ['总体积3方，净重380kg，总毛重400kg。',{...base,weight_kg:'380'},'整票总毛重'],
  ['单箱体积3方，总毛重400kg。',base,'整票总体积'],
  ['总体积3CBM（待确认），总毛重400kg。',base,'整票总体积'],
  ['总体积3CBM，总毛重预估400kg。',base,'整票总毛重'],
 ]){
  const registry=toolRegistry({request:async()=>assert.fail('ambiguous or contradictory quantities reached approval')});
  const reply=await runAgent({prompt:'塑料收纳盒从中国海运到巴西，'+quantities,customerInquiry:true,registry,
   ...model(call('freight_calculate',proposed))});
  assert.equal(reply.status,'not_calculated');
  assert.ok(reply.reason.includes(label));
  assert.ok(!reply.events.some(e=>e.type==='tool_call'&&e.name==='freight_calculate'));
 }
});

test('explicit freight and service requests preserve quantities, currencies and their source after review',async()=>{
 const prompt=completeInquiry.replace('请试算基础运费','另需熏蒸商检、合页2件、卡脚4件，请试算基础运费及这些服务');
 for (const decision of ['allowed-once','denied']) {
  const stub=model(call('freight_classify',{product_name:'塑料收纳盒30箱'}));
  let reviewed=0;
  const registry=toolRegistry({request:async({reason})=>{
   reviewed++;
   assert.match(reason,/熏蒸商检已选择；合页 2 件；卡脚 4 件/);
   assert.doesNotMatch(reason,/2460|1240/);
   return decision;
  }});
  const result=await runAgent({prompt,customerInquiry:true,registry,...stub});
  assert.equal(reviewed,1);
  assert.equal(stub.requests.length,1);
  if (decision==='denied') {
   assert.equal(result.status,'blocked');
   assert.equal(result.estimate,undefined);
  } else {
   assert.equal(result.estimate.base_freight_usd,'2460.00');
   assert.deepEqual(result.estimate.known_subtotals,{USD:'2460.00',CNY:'1240.00'});
   assert.deepEqual(result.estimate.selected_fees.map(f=>[f.code,f.quantity,f.source_cell]),[
    ['fumigation',1,'B23'],['hinges',2,'B23'],['pallet_feet',4,'B23']]);
   assert.equal(result.estimate.total_payable,null);
  }
 }
});

test('an incomplete, conflicting or open-ended service selection cannot use the explicit-list shortcut',async()=>{
 const {parseBaseFreightInquiry}=await import('./base-freight-inquiry.mjs');
 const inquiry=services=>completeInquiry.replace('请试算基础运费',services+'，请试算基础运费及这些服务');
 for(const services of ['另需合页','另需合页2至4件','另需合页2件、合页3件','另需熏蒸商检、另询保险',
    '暂不选择合页2件','另需卡脚100001件','另需熏蒸商检、','另需合页2件，但先不要算费用']) {
  assert.equal(parseBaseFreightInquiry(inquiry(services)),undefined,services);
 }
 assert.equal(parseBaseFreightInquiry(inquiry('选用卡脚3件')).args.pallet_foot_count,3);
 const normalized=parseBaseFreightInquiry(inquiry('另需熏蒸商检、合页2件、卡脚4件'));
 for(const list of ['另需熏蒸商检，合页2件，卡脚4件','另需熏蒸商检、合页2件，卡脚4件']) {
  assert.deepEqual(parseBaseFreightInquiry(inquiry(list)),normalized);
 }
 for(const list of ['另需合页2件，是否需要熏蒸尚未决定','另需合页2件，合页5件','另需熏蒸商检，保险']) {
  assert.equal(parseBaseFreightInquiry(inquiry(list)),undefined);
 }
});

test('a direct calculation must match the services in a fully recognized customer inquiry',async()=>{
 const standard={product_name:'塑料收纳盒',category:'普货一类',volume_cbm:'3',weight_kg:'400'};
 for(const [prompt,projected] of [
  [completeInquiry,{...standard,fumigation:true}],
  [completeInquiry.replace('请试算基础运费','另需合页2件，请试算基础运费及服务费'),standard],
  [completeInquiry.replace('请试算基础运费','另需合页2件，请试算基础运费及服务费'),{...standard,hinge_count:3}],
 ]) {
  const registry=toolRegistry({request:async()=>assert.fail('service mismatch reached review')});
  const result=await runAgent({prompt,customerInquiry:true,registry,...model(call('freight_calculate',projected))});
  assert.equal(result.status,'not_calculated');
  assert.match(result.reason,/附加服务与客户原文不一致/);
 }
});

test('incomplete Brazil sea inquiries ask for the unconfirmed shipment total and preserve known values',async()=>{
 const base='中国海运到巴西，塑料收纳盒30箱，';
 for(const [text,known,question] of [
  ['总体积3CBM，净重380公斤，含包装毛重待称。','整票总体积 3 CBM','整票总毛重（含包装，KG）'],
  ['整票总体积3CBM（待确认），总毛重400kg。','整票总毛重 400 KG','整票总体积（CBM）'],
  ['单箱体积0.1方，总毛重400公斤，总体积还在核对。','整票总毛重 400 KG','整票总体积（CBM）'],
  ['总毛重400公斤，请试算基础运费。','箱数 30 箱','整票总体积（CBM）'],
  ['请试算基础运费。','箱数 30 箱','整票总体积（CBM）、整票总毛重（含包装，KG）'],
 ]){
  const result=await runAgent({prompt:base+text,customerInquiry:true,
   fetchImpl:async()=>assert.fail('explicitly missing totals need no model request'),
   registry:toolRegistry({request:async()=>assert.fail('unconfirmed total reached approval')})});
  assert.equal(result.status,'not_calculated');assert.equal(result.estimate,undefined);
  assert.ok(result.reason.includes(known),result.reason);
  assert.equal(result.reason.split('请补充或确认')[1],question+'。');
  assert.doesNotMatch(result.reason,/具体商品|模型支持/);
  assert.deepEqual(result.events,[]);
 }
});

test('nonstandard units and ambiguous totals are routed to the operator using the original inquiry',async()=>{
 for(const text of ['总毛重0.4吨','净重380公斤，总毛重0.4吨','总毛重四百公斤','总毛重为 350–400 kg','gross weight four hundred pounds']){
  const prompt='塑料收纳盒从中国海运到巴西，总体积3CBM，'+text;
  const result=await runAgent({prompt,customerInquiry:true,...model({content:'重新报一遍重量体积，报价 999 USD'})});
  assert.equal(result.status,'not_calculated',text);
  assert.match(result.reason,/请操作员先核对原文中整票总毛重/,text);
  assert.match(result.reason,/整票总体积 3 CBM/,text);
  assert.doesNotMatch(result.reason,/请补充|999/,text);
 }
});

test('a shipment without totals does not interrupt a catalog lookup unrelated to calculating an estimate',async()=>{
 const stub=model(call('freight_lookup',{}),{content:'本地目录查询完成'});
 const result=await runAgent({prompt:'请查询巴西海运报价来源目录。',customerInquiry:true,...stub});
 assert.equal(stub.requests.length,2);
 assert.ok(result.events.some(e=>e.type==='tool_result'&&e.name==='freight_lookup'));
 assert.doesNotMatch(result.reason,/请补充/);
});


test('an alternate-unit original takes precedence over a truncated reply or unsupported calculation',async()=>{
 const prompt='中国海运到巴西，塑料收纳盒，总体积3CBM，总毛重0.4吨。';
 const calculation=call('freight_calculate',{product_name:'塑料收纳盒',category:'普货一类',volume_cbm:'3',weight_kg:'400'});
 const truncated=async()=>({ok:true,json:async()=>({choices:[{finish_reason:'length',message:{content:'999 USD'}}]})});
 for(const fetchImpl of [truncated,model(calculation).fetchImpl]){
  const result=await runAgent({prompt,customerInquiry:true,fetchImpl,
   registry:toolRegistry({request:async()=>assert.fail('the original needs operator verification')})});
  assert.equal(result.status,'not_calculated');
  assert.match(result.reason,/操作员先核对原文中整票总毛重/);assert.doesNotMatch(result.reason,/请补充|999/);
  assert.equal(result.estimate,undefined);assert.equal(result.events.filter(e=>e.type==='tool_call').length,0);
 }
});

test('an explicitly mixed shipment keeps its totals out of a single-product estimate',async()=>{
 const {mixedCargoFollowup}=await import('./base-freight-inquiry.mjs');
 for(const detail of ['混装塑料收纳盒和不锈钢水杯','本票两种不同商品一起混装','塑料收纳盒和不锈钢水杯两种商品混装','两种货物合装，品名分别为塑料收纳盒和不锈钢水杯','本票含两种不同品名：塑料收纳盒、不锈钢水杯']){
  const prompt='中国海运到巴西，'+detail+'，总体积3CBM，总毛重400kg，请试算基础运费。';
  const result=await runAgent({prompt,customerInquiry:true,fetchImpl:async()=>assert.fail('mixed cargo reached model')});
  assert.equal(result.status,'not_calculated');
  assert.match(result.reason,/按每个品名分别提供总体积/);
  assert.deepEqual(result.events,[]);
 }
 for(const text of ['同款收纳盒红蓝两种颜色混装','不混装塑料杯和其他品名','禁止两种不同商品混装','塑料收纳盒两种规格合装','禁止塑料收纳盒和不锈钢水杯两种商品混装']){
  assert.equal(mixedCargoFollowup(text),undefined);
 }
});

test('current transport evidence separates confirmed air from an undecided route', async () => {
 const {shipmentRouteFollowup}=await import('./base-freight-inquiry.mjs');
 const air=shipmentRouteFollowup('从中国发货到巴西，本票运输方式改为空运');
 assert.equal(air.statedMode,'空运');
 assert.match(air.message,/已指定空运/);
 const pending=shipmentRouteFollowup('目的国和运输方式待确认');
 assert.match(pending.destinationIssue,/目的国/);
 assert.match(pending.modeIssue,/是否走海运/);
 assert.equal(shipmentRouteFollowup('运输方式：空运或海运').statedMode,'');
 assert.equal(shipmentRouteFollowup('目的国为巴西但税费待确认，运输方式已确认为海运'),undefined);
 assert.equal(shipmentRouteFollowup('上一票运输方式为空运，本票确认从中国海运到巴西'),undefined);
});

test('explicit reverse routes and unresolved destinations or modes prompt clarification',async()=>{
 const {shipmentRouteFollowup}=await import('./base-freight-inquiry.mjs');
 const tail='，塑料收纳盒，总体积3CBM，总毛重400kg，请试算基础运费。';
 for(const [route,expected] of [
  ['从巴西海运到中国',/从巴西运往中国/],
  ['从巴西桑托斯海运到中国宁波',/从巴西运往中国/],
  ['起运国：巴西；目的国：中国；运输方式：海运',/目的地为中国/],
  ['运输路线：巴西（桑托斯）→中国（宁波）',/从巴西运往中国/],
  ['从中国海运，巴西和秘鲁还未决定',/确认本票的目的国/],
  ['中国发货到巴西，运输方式尚未确认',/是否走海运/],
  ['中国发海运，目的国待补充',/确认本票的目的国/],
 ]){
  const result=await runAgent({prompt:route+tail,customerInquiry:true,fetchImpl:()=>assert.fail('unresolved route reached model')});
  assert.equal(result.status,'not_calculated');
  assert.match(result.reason,expected);
  assert.deepEqual(result.events,[]);
 }
 assert.equal(shipmentRouteFollowup('之前从巴西海运到中国，本票确认从中国海运到巴西'+tail),undefined);
 assert.equal(shipmentRouteFollowup('运输方式尚未确认，最终确认走海运'+tail),undefined);
 assert.equal(shipmentRouteFollowup('不是从巴西海运到中国，而是从中国海运到巴西'+tail),undefined);
 assert.equal(shipmentRouteFollowup('目的国：中国，现确认从中国海运到巴西'+tail),undefined);
});

test('packing-list route fields retain source evidence and require consistent explicit values', async()=>{
 const {readDocumentRoute}=await import('./document-route.mjs');
 const {shipmentRouteFollowup,shipmentQuantityFollowup}=await import('./base-freight-inquiry.mjs');
 const {extract}=await import('../../frontend/workbench/dist/core.js');
 const text='País de destino: Brasil; Destination country: BR; Modal: marítimo';
 const doc=readDocumentRoute(text);
 assert.equal(doc.country.value,'巴西');assert.equal(doc.mode.value,'海运');
 assert.deepEqual(doc.country.lines,['País de destino: Brasil','Destination country: BR']);
 assert.equal(shipmentRouteFollowup(text),undefined);
 const incomplete=text+'；货名：塑料收纳盒；Volume total: 3 CBM；Peso líquido: 400 kg';
 assert.match(shipmentQuantityFollowup(incomplete,extract(incomplete),doc).reason,/总毛重/);
 for(const bad of ['Destination country: China','目的国：中国','Country of destination: a confirmar']){
  const conflict=readDocumentRoute(text+'; '+bad);
  assert.equal(conflict.country.value,'');assert.equal(conflict.mode.value,'海运');
  assert.match(shipmentRouteFollowup(text+'; '+bad).message,/确认本票的目的国/);
 }
 assert.match(shipmentRouteFollowup('País de destino: China; Modal: marítimo').message,/目的地为中国/);
 assert.equal(shipmentRouteFollowup('Country of destination: Brazil; Mode of transport: air freight').statedMode,'空运');
 assert.deepEqual(readDocumentRoute('巴西公司发货；品牌：Ocean；运输方式：海运'),{});
 assert.equal(readDocumentRoute('País de origem: Brasil; Modal: marítimo').country,undefined);
});

test('preserve copied source text when recognizing decomposed accents and worksheet whitespace',async()=>{
 const {readDocumentRoute}=await import('./document-route.mjs');
 const printed='País\u00a0de\u00a0destino：Brasil'.normalize('NFD');
 const mode='Modal  de  transporte\tmarítimo'.normalize('NFD');
 const doc=readDocumentRoute(printed+'\r\n'+mode);
 assert.equal(doc.country.value,'巴西');assert.deepEqual(doc.country.lines,[printed]);
 assert.equal(doc.mode.value,'海运');assert.deepEqual(doc.mode.lines,[mode]);
 assert.equal(readDocumentRoute('Transport mode: Ocean\u202fFreight.').mode.value,'海运');
 assert.equal(readDocumentRoute('País de destino: Brasil ou China').country.value,'');
});
