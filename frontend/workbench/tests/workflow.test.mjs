import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {extract,missing,compare,newCase,edit,confirmClassification,requestApproval,decide,placeOrder,cloneCase,addEvent,validateRule} from '../dist/core.js';
const rules=JSON.parse(await readFile(new URL('../dist/demo-rates.json',import.meta.url))).rules;
const text='目的国：德国，货名：收纳盒，货物类别：普货，2方，320kg，20箱，40天，派送需求：到门，清关需求：代理清关，税费需求：DAP';
function ready(){const c=newCase();c.fields=extract(text).fields;c.selected='海运';confirmClassification(c,'测试人员');return c}
test('missing fields remain blank and ambiguous quantities are not guessed',()=>{const a=extract('配件发德国 10箱');assert.equal(a.fields.country,'');assert.equal(a.fields.category,'');assert.equal(a.fields.boxes,'10');assert(missing(a.fields).includes('weight'));assert.equal(extract('实重 100kg，体积重 200kg').fields.weight,'');assert.equal(extract('时效 10天 或 15天').fields.days,'')});
test('all explicit fields extracted; invalid positive quantities block',()=>{const f=extract(text).fields;assert.equal(missing(f).length,0);for(const v of ['-1','0','no','Infinity'])assert(missing({...f,weight:v}).includes('weight'));assert(missing({...f,boxes:'1.5'}).includes('boxes'))});
test('service, dimensions, transit and verification all participate in matching',()=>{const f=extract(text).fields;assert.equal(compare(f,rules).find(r=>r.channel==='海运').status,'可直接计算');for(const override of [{country:'美国'},{tax:'DDP'},{customs:'自行清关'},{volume:'100'},{weight:'9000'},{days:'1'},{delivery:'自提'}])assert(compare({...f,...override},rules).every(r=>r.status==='需人工询价'));assert(compare(f,rules.map(r=>({...r,verified:false}))).every(r=>r.status==='需人工询价'));assert(compare({...f,category:'危险品'},rules).every(r=>r.status==='不支持'));assert.equal(compare(f,rules).find(r=>r.channel==='专线').status,'需人工询价')});
test('request needs classification and locks a precomputed amount without approving or displaying it',()=>{const c=newCase();c.fields=extract(text).fields;c.selected='海运';assert.throws(()=>requestApproval(c,rules,'人'));confirmClassification(c,'人');requestApproval(c,rules,'人');assert.equal(c.approval,'待审批');assert.equal(c.trial,'未生成');assert.equal(c.order,'未下单');assert.throws(()=>requestApproval(c,rules,'人'))});
test('reject is terminal across edit, approve, retry and order paths',()=>{const c=ready();requestApproval(c,rules,'人');decide(c,false,'人');assert.equal(c.trial,'已停止');assert.throws(()=>decide(c,true,'人'));assert.throws(()=>requestApproval(c,rules,'人'));assert.throws(()=>edit(c,c.fields,'人'));assert.throws(()=>placeOrder(c,'人',true));const fresh=cloneCase(c);assert.equal(fresh.approval,'未申请');assert.equal(fresh.locked,false);assert.equal(fresh.classification,'候选分类')});
test('snapshot survives source changes; approval and customer order are each once',()=>{const c=ready(),rs=structuredClone(rules);requestApproval(c,rs,'人');rs[0].rate=99999;assert.equal(c.snapshot.row.rule.rate,380);decide(c,true,'人');assert.equal(c.snapshot.row.total,880);assert.throws(()=>decide(c,true,'人'));assert.throws(()=>placeOrder(c,'人',false));placeOrder(c,'人',true);assert.equal(c.order,'待订舱');assert.throws(()=>placeOrder(c,'人',true));addEvent(c,{node:'运输中',location:'上海港',note:'测试',exception:true},'人');assert.equal(c.exception,'异常待处理')});
test('weight billing honors volumetric factor and per-currency charges',()=>{const r=compare(extract(text).fields,rules).find(r=>r.channel==='空运');assert.equal(r.quantity,334);assert.equal(r.total,9806);assert.equal(r.rule.currency,'CNY')});
test('restart retains locked workflow and duplicate protection',()=>{const c=ready();requestApproval(c,rules,'人');decide(c,true,'人');const restored=JSON.parse(JSON.stringify(c));assert.equal(restored.locked,true);assert.throws(()=>decide(restored,true,'人'));assert.throws(()=>edit(restored,restored.fields,'人'))});
test('invalid source definitions are refused',()=>{rules.forEach(validateRule);assert.throws(()=>validateRule({...rules[0],rate:-1}));assert.throws(()=>validateRule({...rules[0],cell:''}));assert.throws(()=>validateRule({...rules[0],surcharges:[{name:'bad',amount:NaN}]}))});
test('ranges, thousands separators and per-box quantities require a human',()=>{for(const t of ['重量 100-200kg','重量 2,320kg','每箱 20kg，共20箱','重量 -20kg'])assert.equal(extract(t).fields.weight,'');assert.equal(extract('体积 1～2方').fields.volume,'')});

test('incomplete quantity tokens retain evidence and prevent approval',()=>{
 for(const [key,original,invalid] of [
  ['weight','320kg','1/2kg'],['volume','2方','1e3方'],['days','40天','1.5天'],
  ['weight','320kg','1 200kg'],['volume','2方','−3方'],['days','40天','1～3天']
 ]){
  const input=text.replace(original,invalid);
  const {fields,evidence}=extract(input);
  assert.equal(fields[key],'',invalid);
  assert.ok(evidence[key].includes(invalid));
  assert.ok(missing(fields).includes(key));
  const c=newCase();c.fields=fields;c.selected='海运';confirmClassification(c,'测试');
  assert.throws(()=>requestApproval(c,rules,'测试'),/不能直接计算/);
  assert.equal(c.snapshot,undefined);
 }
 const valid=extract(text.replace('320kg','320.5kg').replace('2方','2.75方')).fields;
 assert.equal(valid.weight,'320.5');assert.equal(valid.volume,'2.75');assert.equal(valid.days,'40');
});

test('per-item measurements keep independently stated shipment totals',()=>{
 const examples=[
  ['30箱塑料收纳盒从中国海运到巴西，单箱体积0.1立方米，整票总体积还在复核，总毛重400公斤，请先登记。','30','','400'],
  ['整票总体积3立方米；每箱重量10公斤，整票总重还未确认。','','3',''],
  ['单件重量12kg，总毛重为400公斤，整票体积是3方。','','3','400'],
  ['每箱体积0.1方、总体积3方，总毛重400公斤。','','3','400'],
  ['15公斤/箱，共30箱，总体积：3 CBM。','30','3',''],
  ['单箱规格为0.1方，15公斤，共30箱。','30','',''],
  ['每箱重量10至12公斤，整票总体积3方，总重300至400公斤。','','3',''],
  ['每箱重10公斤，整票总重400公斤或500公斤，总体积3方。','','3',''],
  ['30箱，体积0.1方、毛重10kg，以上为每箱数据。','30','',''],
  ['单箱体积0.1方但整票毛重400公斤。','','','400'],
  ['单箱体积待核且总重400公斤，总毛重500公斤。','','',''],
  ['单箱0.1方 总毛重400公斤，总毛重500公斤。','','',''],
  ['总毛重400公斤，每件总体积0.1方。','','','400'],
 ];
 for(const [original,boxes,volume,weight] of examples){
  const result=extract(original);
  assert.deepEqual([result.fields.boxes,result.fields.volume,result.fields.weight],[boxes,volume,weight],original);
 }
});

test('only shipment gross weight and volume can fill the quotation fields',()=>{
 const examples=[
  ['净重400公斤，含包装毛重待过磅。','',''],
  ['货物净重合计400公斤，木架还没打，含包装毛重待称。','',''],
  ['货重400公斤（不含包装），总体积3方。','','3'],
  ['每5箱重100公斤，共20箱，总体积3方。','','3'],
  ['每个纸箱的体积0.1方，共30箱，总毛重400kg。','400',''],
  ['400公斤（含包装），总体积3方。','400','3'],
  ['N.W. 380 KG，G.W. 400 KG，体积3 CBM。','400','3'],
  ['Net weight 380 kg, volume 3 CBM.','','3'],
  ['毛重标为20 kg/CTN，共30箱，整票总体积3方。','','3'],
  ['12kg per carton，整票总毛重360kg，总体积3方。','360','3'],
  ['G.W. -400 kg, volume 3 CBM.','','3'],
  ['净重合计380公斤，含包装总毛重400公斤。','400',''],
  ['400kg（净重），总体积3CBM。','','3'],
  ['体积重500kg，实际总毛重待复核。','',''],
  ['计费重量500kg，总体积3立方米。','','3'],
  ['货物密度约150kg/m³，总体积3CBM。','','3'],
  ['每托盘体积1.5立方米，每托盘毛重200公斤。','',''],
  ['净重380kg，总毛重400kg，总体积3方。','400','3'],
  ['毛重400kg（净重380kg），总体积3方。','400','3'],
  ['30箱，每托盘毛重200kg，整票总毛重400kg，总体积3方。','400','3'],
  ['200kg/托盘，共30箱，整票总体积3方。','','3'],
 ];
 for(const [text,weight,volume] of examples){
  const result=extract(text);
  assert.equal(result.fields.weight,weight,text);
  assert.equal(result.fields.volume,volume,text);
  if(!weight)assert.ok(result.evidence.weight,text);
 }
});

test('provisional quantities remain evidence until a shipment total is confirmed',()=>{
 const cases=[
  ['总体积3CBM（待确认），总毛重400kg。','','400'],
  ['预计总体积为3CBM，总毛重400kg。','','400'],
  ['总体积未达到3CBM，总毛重至少400kg。','',''],
  ['总体积上限为3CBM，总毛重不高于400kg。','',''],
  ['总体积暂按3CBM，总毛重400kg。','','400'],
  ['总体积3CBM封顶，总毛重400kg。','','400'],
  ['体积待确认，暂记3CBM，总毛重400kg。','','400'],
  ['总体积可能是3CBM，总毛重400kg。','','400'],
  ['总体积为3CBM（实测已确认），总毛重400kg。','3','400'],
  ['总体积3方，总毛重400kg左右。','3',''],
  ['原预估总体积3CBM，实测总体积4CBM，总毛重400kg。','4','400'],
  ['总体积3CBM，总毛重400kg，清关费待确认。','3','400'],
 ];
 for(const [text,volume,weight] of cases){
  const result=extract(text);
  assert.equal(result.fields.volume,volume,text);
  assert.equal(result.fields.weight,weight,text);
  for(const key of ['volume','weight'])if(!result.fields[key])assert.match(result.evidence[key],/须核对/);
 }
});

test('English estimate labels and bounds keep the confirmed dimension and prefer a later measured total',()=>{
 const cases=[
  ['总体积3CBM，Gross weight: max 400 kg','3',''],
  ['3 CBM (estimated)，总毛重400kg','','400'],
  ['Volume: approx. 3 CBM，总毛重400kg','','400'],
  ['总体积顶多3方，总毛重400kg','','400'],
  ['先估总体积3方，最终实测总体积4方，总毛重400kg','4','400'],
  ['Estimated volume 3 CBM，最终实测总体积4方，G.W. 400 kg','4','400'],
  ['总体积3CBM，总毛重400kg，estimated arrival in 10 days','3','400'],
 ];
 for(const [text,volume,weight] of cases){
  const result=extract(text);
  assert.equal(result.fields.volume,volume,text);
  assert.equal(result.fields.weight,weight,text);
  for(const key of ['volume','weight'])if(!result.fields[key])assert.ok(result.provisionalFields.includes(key),text);
 }
});

test('approximate signs and comparative bounds leave just the affected shipment total open', () => {
  for (const weight of ['总毛重≈400公斤', '总毛重不足400公斤', 'Gross weight: less than 400 kg',
    'Gross weight: over 400 kg', 'Gross weight: no more than 400 kg']) {
    const result = extract(weight + '，总体积3方');
    assert.equal(result.fields.weight, '', weight);
    assert.equal(result.fields.volume, '3', weight);
    assert.deepEqual(result.provisionalFields, ['weight'], weight);
  }
  for (const volume of ['总体积约等于3方', '总体积超过3方', 'Volume: roughly 3 CBM',
    'Volume: 3 CBM or less', 'Volume: ~3 CBM']) {
    const result = extract('总毛重400公斤，' + volume);
    assert.equal(result.fields.weight, '400', volume);
    assert.equal(result.fields.volume, '', volume);
    assert.deepEqual(result.provisionalFields, ['volume'], volume);
  }
  const final = extract('总毛重不足400公斤，最终实测总毛重398公斤，总体积3方，运输时效不超过30天');
  assert.equal(final.fields.weight, '398');
  assert.equal(final.fields.volume, '3');
});

test('Brazil packing-list rows separate net, unit and estimated figures from stated shipment totals', () => {
  const rows = [
    ['Peso líquido: 400 kg，Volume total: 3 CBM', '', '3'],
    ['Peso líquido total: 400 kg，Volume total: 3 CBM', '', '3'],
    ['Peso líquido (total): 400 kg，Volume total: 3 CBM', '', '3'],
    ['Peso bruto: 400 kg por 2 caixas，Volume total: 3 CBM', '', '3'],
    ['Peso bruto total: 400 kg，Volume por cada 2 paletes: 3 CBM', '400', ''],
    ['Peso liquido: 350 kg，Peso bruto total: 400 kg，Volume total: 3 CBM', '400', '3'],
    ['Peso bruto: até 400 kg，Volume total: 3 CBM', '', '3'],
    ['Peso bruto total: 400 kg，Volume: no máximo 3 CBM', '400', ''],
    ['Peso bruto total: 400 kg，Volume: 3 CBM (estimado)', '400', ''],
    ['Peso bruto total: 400 kg，Volume estimado: 3 CBM，实测总体积3.5方', '400', '3.5'],
    ['Peso bruto: 20 kg por caixa，Volume total: 3 CBM', '', '3'],
    ['Peso bruto total: 400 kg，Volume por palete: 0.15 CBM', '400', ''],
    ['Peso bruto por caixa: 20 kg，Peso bruto total: 400 kg，Volume total: 3 CBM', '400', '3'],
    ['Peso bruto total: 400.5 kg，Volume total: 3.5 CBM', '400.5', '3.5'],
    ['Peso bruto total: 400 kg，Volume total: 3,5 CBM', '400', ''],
  ];
  for (const [text, weight, volume] of rows) {
    const result = extract(text);
    assert.deepEqual([result.fields.weight, result.fields.volume], [weight, volume], text);
  }
});
