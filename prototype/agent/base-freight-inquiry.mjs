import {extract} from '../../frontend/workbench/dist/core.js';

export function matchesBaseFreightProduct(modelName, {goods,args:{product_name:product}}) {
  if (typeof modelName !== 'string') return false;
  const name = modelName.trim();
  if (name === goods || name === product) return true;
  // Preserve real product qualifiers. Only collapse one identical suffix.
  if (/[()（）]/.test(product)) return false;
  return name === `${product}（${product}）` || name === `${product}(${product})`;
}

// An explicit service list has one selection verb and a quantity for each counted service.
// If any part needs interpretation, leave the whole inquiry to the normal model workflow.
const selectionPrefix = /^(?:另需|还需|需要|另选|加选|选用|选择)\s*[:：]?\s*/;
function selectedServices(clause) {
  const services = {};
  for (const text of clause.replace(selectionPrefix, '').split(/[、和及]/).map(value => value.trim())) {
    if (text === '熏蒸商检' && !services.fumigation) {
      services.fumigation = true;
      continue;
    }
    const item = /^(合页|卡脚)\s*([1-9]\d{0,5})\s*件$/.exec(text);
    if (!item || Number(item[2]) > 100000) return;
    const parameter = item[1] === '合页' ? 'hinge_count' : 'pallet_foot_count';
    if (Object.hasOwn(services, parameter)) return;
    services[parameter] = Number(item[2]);
  }
  return services;
}

export function parseBaseFreightInquiry(prompt) {
  // Advance only when every clause is accounted for. Other formats and
  // service quantities or free-form requests continue through the regular model flow.
  const clauses = prompt.trim().replace(/[.!！]$/, '').split(/[，,；;。\n]/).map(clause => clause.trim()).filter(Boolean);
  if (clauses.length < 5 || clauses.length > 8) return;
  const includeServices = clauses.length > 5;
  let services = {};
  if (includeServices) {
    const start = clauses.findIndex(clause => selectionPrefix.test(clause));
    if (start < 0) return;
    // Commas can separate services as well as the goods, route and shipment totals.
    const listLength = clauses.length - 5;
    services = selectedServices(clauses.splice(start, listLength).join('、'));
    if (!services || clauses.length !== 5) return;
  }
  const request = includeServices
    ? /^(?:请)?(?:试算|计算)(?:一下)?基础运费(?:及|和|与)(?:这些服务(?:的费用)?|所选服务费|附加服务费|服务费)$/
    : /^(?:请)?(?:试算|计算)(?:一下)?基础运费$/;
  const {fields:{volume,weight,boxes},evidence} = extract(prompt);
  if (!volume || !weight) return;
  const hasQuantity = (clause, quantity, label) => clause.endsWith(quantity) &&
    label.test(clause.slice(0, -quantity.length));
  const positions = [
    clauses.findIndex(clause => /^(?:(?:从)?中国\s*)?海运\s*(?:到|至|发往)\s*巴西$|^(?:发往\s*)?巴西\s*海运$/.test(clause)),
    clauses.findIndex(clause => hasQuantity(clause, evidence.volume, /^(?:整票)?(?:总)?体积\s*[:：]?\s*$/)),
    clauses.findIndex(clause => hasQuantity(clause, evidence.weight, /^(?:整票)?(?:总)?(?:毛重|重量)\s*[:：]?\s*$/)),
    clauses.findIndex(clause => request.test(clause)),
  ];
  const matched = new Set(positions);
  if (matched.has(-1) || matched.size !== positions.length) return;
  const goods = clauses.find((_, index) => !matched.has(index)).replace(/^(?:货名|货物名称)\s*[:：]\s*/, '');
  const product = boxes && goods.endsWith(evidence.boxes) ? goods.slice(0, -evidence.boxes.length).trim() : goods;
  if (product.length < 2 || product.length > 80) return;
  return {goods,args:{product_name:product,volume_cbm:volume,weight_kg:weight,...services}};
}
