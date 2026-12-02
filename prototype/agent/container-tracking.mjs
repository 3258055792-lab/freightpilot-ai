const endpoint = 'http://service.nbtos.net:9091/api/Td/GetTdDataList';
const stages = [
  ['dczt', '订舱'], ['fczt', '放舱'], ['fxzt', '放箱'], ['ypzt', '预配'],
  ['vgmzt', 'VGM'], ['cdzt', '舱单'], ['ydzt', '运抵'], ['hgzt', '海关放行'],
  ['sldzt', '三联单'], ['mtzt', '码头放行'], ['zczt', '装船'],
];

const cell = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

export class TrackingSourceError extends Error {}

export async function lookupContainers(input, fetcher = fetch) {
  const bill = typeof input === 'string' ? input.trim().toUpperCase() : '';
  if (!/^[A-Z0-9][A-Z0-9./-]{3,63}$/.test(bill)) {
    throw Error('请输入完整提单号（4 至 64 位字母、数字或 . / -）。');
  }
  const url = new URL(endpoint);
  url.search = new URLSearchParams({tdh: bill, wybh: '', Page: '1'});
  let response;
  try {
    response = await fetcher(url, {redirect: 'error', signal: AbortSignal.timeout(20000)});
    if (!response.ok) throw Error();
  } catch {
    throw new TrackingSourceError('泛洋查询暂时不可用，请稍后重试或打开站方查询页。');
  }
  const data = await response.json().catch(() => null);
  if (data?.ErrMsg) throw new TrackingSourceError('泛洋查询暂时不可用，请稍后重试或打开站方查询页。');
  if (!Array.isArray(data?.Data) || data.Data.some(row => !cell(row?.tdh))) {
    throw new TrackingSourceError('来源响应异常，无法核对提单号，请稍后重试或打开站方查询页。');
  }
  const total = cell(data.Total);
  const morePages = /^\d+$/.test(total) ? Number(total) > 1 : null;
  // The public site returns additional parties and contact details. The workbench
  // receives only displayed tracking fields for exact matches on this page.
  const matches = data.Data.filter(row => cell(row?.tdh).toUpperCase() === bill);
  return {
    bill, checkedAt: new Date().toISOString(), morePages,
    orders: matches.map(row => ({
      bill, vessel: cell(row.cm), voyage: cell(row.hc), equipment: cell(row.xxxcs),
      loadingPort: cell(row.zhg), dischargePort: cell(row.xhg), destination: cell(row.jhdd),
      milestones: stages.map(([key, label]) => ({label, marked: String(row[key]) === '1'})),
      containers: (Array.isArray(row.XZXX) ? row.XZXX : []).filter(Boolean).map(box => ({
        number: cell(box.Xh), type: cell(box.Xxxc), gateIn: cell(box.zxjgsj), departure: cell(box.sjkhsj),
      })),
    })),
  };
}
