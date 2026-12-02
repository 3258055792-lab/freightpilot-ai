const serviceLabels = {
  fumigation: ['熏蒸商检', '票'],
  hinges: ['合页', '件'],
  pallet_feet: ['卡脚', '件'],
};

export function estimateReceipt(quote) {
  if (quote?.status !== 'pending_review_estimate' || quote.classification_confirmed !== true || quote.base_freight_usd == null) return null;

  const source = `${quote.source.file} / ${quote.source.sheet}!`;
  const lines = ['基础运费：' + quote.calculation, '来源：' + source + quote.source.price_cell];
  for (const fee of quote.selected_fees) {
    const [name, unit] = serviceLabels[fee.code] ?? [fee.code, ''];
    const quantity = unit ? `${fee.quantity} ${unit}` : String(fee.quantity);
    const unitPrice = `${fee.unit_price} ${fee.currency}` + (unit ? '/' + unit : '');
    lines.push(`${name}：${quantity} × ${unitPrice} = ${fee.amount} ${fee.currency}（${source}${fee.source_cell}）`);
  }
  if (quote.selected_fees.length) {
    const currencies = new Set(['USD', ...quote.selected_fees.map(fee => fee.currency)]);
    const subtotals = [...currencies].map(currency => `${quote.known_subtotals[currency]} ${currency}`);
    lines.push('已列费用小计（分币种）：' + subtotals.join('，'));
  } else {
    lines.push('本次未选择附加服务。');
  }
  return [...lines, '最终应付：待核定', ...quote.unresolved].join('\n');
}
