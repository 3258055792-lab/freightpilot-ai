import {extract} from '../../frontend/workbench/dist/core.js';

export function matchesBaseFreightProduct(modelName, {goods,args:{product_name:product}}) {
  if (typeof modelName !== 'string') return false;
  const name = modelName.trim();
  if (name === goods || name === product) return true;
  // Preserve real product qualifiers. Only collapse one identical suffix.
  if (/[()（）]/.test(product)) return false;
  return name === `${product}（${product}）` || name === `${product}(${product})`;
}

export function parseBaseFreightInquiry(prompt) {
  // Advance only when every clause is accounted for. Other formats and
  // additional service requests continue through the regular model flow.
  const clauses = prompt.trim().replace(/[.!！]$/, '').split(/[，,；;。\n]/).map(clause => clause.trim()).filter(Boolean);
  if (clauses.length !== 5) return;
  const {fields:{volume,weight,boxes},evidence} = extract(prompt);
  if (!volume || !weight) return;
  const hasQuantity = (clause, quantity, label) => clause.endsWith(quantity) &&
    label.test(clause.slice(0, -quantity.length));
  const positions = [
    clauses.findIndex(clause => /^(?:(?:从)?中国\s*)?海运\s*(?:到|至|发往)\s*巴西$|^(?:发往\s*)?巴西\s*海运$/.test(clause)),
    clauses.findIndex(clause => hasQuantity(clause, evidence.volume, /^(?:整票)?(?:总)?体积\s*[:：]?\s*$/)),
    clauses.findIndex(clause => hasQuantity(clause, evidence.weight, /^(?:整票)?(?:总)?(?:毛重|重量)\s*[:：]?\s*$/)),
    clauses.findIndex(clause => /^(?:请)?(?:试算|计算)(?:一下)?基础运费$/.test(clause)),
  ];
  const matched = new Set(positions);
  if (matched.has(-1) || matched.size !== positions.length) return;
  const goods = clauses.find((_, index) => !matched.has(index)).replace(/^(?:货名|货物名称)\s*[:：]\s*/, '');
  const product = boxes && goods.endsWith(evidence.boxes) ? goods.slice(0, -evidence.boxes.length).trim() : goods;
  if (product.length < 2 || product.length > 80) return;
  return {goods,args:{product_name:product,volume_cbm:volume,weight_kg:weight}};
}
