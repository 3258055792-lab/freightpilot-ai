const billPattern = /^[A-Z0-9][A-Z0-9./-]{3,63}$/;
const cell = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

export class TrackingSourceError extends Error {
  constructor(kind) {
    super(kind === 'invalid-response' ? '来源响应异常，无法核对提单号，请稍后重试。' :
      '箱货跟踪来源暂时不可用，请稍后重试。');
  }
}

export async function lookupContainers(input, source, requestSignal) {
  const bill = typeof input === 'string' ? input.trim().toUpperCase() : '';
  if (!billPattern.test(bill)) {
    throw Error('请输入完整提单号（4 至 64 位字母、数字或 . / -）。');
  }
  let result;
  try {
    const timeout = AbortSignal.timeout(20000);
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
    result = await source.searchByBill(bill, {signal});
  } catch (error) {
    if (error instanceof TrackingSourceError) throw error;
    throw new TrackingSourceError();
  }
  if (!Array.isArray(result?.orders) || ![false, true, null].includes(result.morePages) ||
      result.orders.some(order => !billPattern.test(cell(order?.bill).toUpperCase()))) {
    throw new TrackingSourceError('invalid-response');
  }
  const matches = result.orders.filter(order => cell(order.bill).toUpperCase() === bill);
  return {
    bill, checkedAt: new Date().toISOString(), morePages: result.morePages,
    orders: matches.map(order => ({
      bill, vessel: cell(order.vessel), voyage: cell(order.voyage), equipment: cell(order.equipment),
      loadingPort: cell(order.loadingPort), dischargePort: cell(order.dischargePort), destination: cell(order.destination),
      milestones: (Array.isArray(order.milestones) ? order.milestones : [])
        .filter(stage => cell(stage?.label)).map(stage => ({label: cell(stage.label), marked: stage.marked === true})),
      containers: (Array.isArray(order.containers) ? order.containers : []).filter(Boolean).map(box => ({
        number: cell(box.number), type: cell(box.type), gateIn: cell(box.gateIn), departure: cell(box.departure),
      })),
    })),
  };
}
