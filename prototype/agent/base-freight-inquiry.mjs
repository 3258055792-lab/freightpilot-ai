import {extract} from '../../frontend/workbench/dist/core.js';

import scope from '../brazil-sea-scope.json' with {type:'json'};

import {readDocumentRoute} from './document-route.mjs';

const mixedCargoPatterns=scope.patterns.map(pattern=>new RegExp(pattern,'u'));
export function mixedCargoFollowup(text){
  if(mixedCargoPatterns.some(pattern=>pattern.test(text)))return scope.followup;
}

const routeRules = scope.shipmentRoute;
const rule = name => new RegExp(routeRules[name]);
const routeSeparator = rule('split');
const historicalRoute = rule('historical');
const negatedRoute = rule('negated');
const chinaDestination = rule('china');
const confirmedBrazil = rule('confirmedBrazil');
const destinationPending = rule('destinationPending');
const modePending = rule('modePending');
const airMode = rule('air');
const confirmedSea = rule('confirmedSea');

export function shipmentRouteFollowup(text, document = readDocumentRoute(text)) {
  let destinationIssue, modeIssue, statedDestination = '', statedMode = '';
  for (const part of text.split(routeSeparator)) {
    const clause = part.trim();
    if (historicalRoute.test(clause) || negatedRoute.test(clause)) continue;
    if (destinationPending.test(clause)) {
      statedDestination = '';
      destinationIssue = routeRules.pendingDestinationMessage;
    } else if (chinaDestination.test(clause)) {
      statedDestination = '中国';
      const fromBrazil = /(?:从|自)\s*巴西|^(?:(?:运输)?路线\s*[:：]\s*)巴西|^巴西\s*(?:海运|空运|→|->|到|至|发往|运往)/.test(clause);
      destinationIssue = fromBrazil ? routeRules.reverseMessage : routeRules.chinaMessage;
    } else if (confirmedBrazil.test(clause)) {
      destinationIssue = undefined;
      statedDestination = '';
    }
    if (modePending.test(clause)) {
      modeIssue = routeRules.pendingModeMessage;
      statedMode = '';
    } else if (airMode.test(clause)) {
      modeIssue = routeRules.airMessage;
      statedMode = '空运';
    } else if (confirmedSea.test(clause)) {
      modeIssue = undefined;
      statedMode = '';
    }
  }
  if (document.country && document.country.value !== '巴西') {
    statedDestination = document.country.value;
    destinationIssue = statedDestination === '中国' ? routeRules.chinaMessage : routeRules.pendingDestinationMessage;
  }
  if (document.mode && document.mode.value !== '海运') {
    statedMode = document.mode.value;
    modeIssue = statedMode === '空运' ? routeRules.airMessage : routeRules.pendingModeMessage;
  }
  if (destinationIssue || modeIssue) {
    return {destinationIssue, modeIssue, statedDestination, statedMode,
      message: [destinationIssue, modeIssue].filter(Boolean).join(' ')};
  }
}

const shipmentDimensions = [
  {
    field: 'volume', label: '整票总体积', unit: 'CBM', request: '整票总体积（CBM）',
    mention: /体积|方数|立方|容积|CBM|m[³3]|volume|cubic|cu\.?\s*ft|ft[³3]|lit(?:er|re)|[0-9０-９一二两三四五六七八九十半]\s*(?:方|升|L\b)/i,
    explicit: /总体积|整票体积|total\s+volume/i,
  },
  {
    field: 'weight', label: '整票总毛重', unit: 'KG', request: '整票总毛重（含包装，KG）',
    mention: /重量|毛重|净重|总重|公斤|千克|吨|磅|weight|gross|G\.?\s*W\.?|kilos?|pounds?|tonnes?|[0-9０-９一二两三四五六七八九十半]\s*(?:克|斤|kgs?\b|lbs?\b|t\b|g\b)/i,
    explicit: /总毛重|总重|整票毛重|gross\s+weight|G\.\s*W\./i,
  },
];
const partialMeasurement = /每(?:个|一|\d+)?(?:纸箱|托盘|箱|托|件)|单(?:个|箱|托|件)|[/／]\s*(?:箱|托|件|ctn|carton|pallet)|\bper\s+(?:carton|box|pallet)|净重|不含包装|体积重|计费重|密度|peso l[íi]quido|\bpor\s+(?:cada\s+)?(?:\d+\s+)?(?:caixas?|paletes?|unidades?)\b|net\s+weight|N\.?\s*W\.?/i;
const notMeasured = /待(?:称|量|测|补|核|确认|过磅)|(?:仍|尚|还)(?:在(?:复核|核对|确认|测量|过磅)|没|未)|未(?:知|称|量|确认|提供|核定)|没有(?:称|量)|暂[无缺]|待定|不确定|不详/;

// SOP-01 §1 calls for shipment totals. An unparsed dimension may still be
// present in another format, in which case the operator checks the original.
export function shipmentQuantityFollowup(prompt, {fields, provisionalFields = []}, document = {}) {
  const documentSea = document.country?.value === '巴西' && document.mode?.value === '海运';
  if (!documentSea && !/海运\s*(?:发往|运往|到|至)\s*巴西|巴西[，,、\s]*(?:走|选|用|运输方式[：:])?\s*海运/.test(prompt)) return;
  const hasMeasurements = fields.boxes || shipmentDimensions.some(({mention}) => mention.test(prompt));
  if (!hasMeasurements && !/(?:试算|计算|估算)(?:一下)?(?:基础)?运费/.test(prompt)) return;
  const recorded = [];
  const ask = [];
  const check = [];
  const clauses = prompt.split(/[，,。；;、\n]/);
  for (const {field, label, unit, request, mention, explicit} of shipmentDimensions) {
    if (Number(fields[field]) > 0 && Number.isFinite(Number(fields[field]))) {
      recorded.push(label+' '+fields[field]+' '+unit);
      continue;
    }
    if (provisionalFields.includes(field)) {
      ask.push(request);
      continue;
    }
    const supplied = clauses.some(clause => mention.test(clause) && !notMeasured.test(clause)
      && (explicit.test(clause) || !partialMeasurement.test(clause)));
    if (supplied) check.push(request);
    else ask.push(request);
  }
  if (!ask.length && !check.length) return;
  if (fields.boxes) recorded.push('箱数 '+fields.boxes+' 箱');
  const response = ['本次未试算。'];
  if (recorded.length) response.push('已从原文记录'+recorded.join('、')+'。');
  if (check.length) response.push('请操作员先核对原文中'+check.join('、')+'的单位、数值或范围。');
  if (ask.length) response.push('请补充或确认'+ask.join('、')+'。');
  return {reason: response.join(''), needsCustomer: ask.length > 0};
}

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
