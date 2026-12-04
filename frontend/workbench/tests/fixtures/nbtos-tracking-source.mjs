import {TrackingSourceError} from '../../../../prototype/agent/container-tracking.mjs';

const endpoint = 'http://service.nbtos.net:9091/api/Td/GetTdDataList';
const stages = [
  ['dczt', '订舱'], ['fczt', '放舱'], ['fxzt', '放箱'], ['ypzt', '预配'],
  ['vgmzt', 'VGM'], ['cdzt', '舱单'], ['ydzt', '运抵'], ['hgzt', '海关放行'],
  ['sldzt', '三联单'], ['mtzt', '码头放行'], ['zczt', '装船'],
];

// The caller explicitly supplies transport so ordinary tests use a fixture.
export function nbtosTestSource(fetcher) {
  return {
    async searchByBill(bill, {signal}) {
      const url = new URL(endpoint);
      url.search = new URLSearchParams({tdh: bill, wybh: '', Page: '1'});
      const response = await fetcher(url, {redirect: 'error', signal});
      if (!response.ok) throw new TrackingSourceError();
      const data = await response.json().catch(() => null);
      if (data?.ErrMsg) throw new TrackingSourceError();
      if (!Array.isArray(data?.Data)) throw new TrackingSourceError('invalid-response');
      const total = String(data.Total ?? '').trim();
      return {
        morePages: /^\d+$/.test(total) ? Number(total) > 1 : null,
        orders: data.Data.map(row => ({
          bill: row?.tdh, vessel: row?.cm, voyage: row?.hc, equipment: row?.xxxcs,
          loadingPort: row?.zhg, dischargePort: row?.xhg, destination: row?.jhdd,
          milestones: stages.map(([key, label]) => ({label, marked: String(row?.[key]) === '1'})),
          containers: (Array.isArray(row?.XZXX) ? row.XZXX : []).filter(Boolean).map(box => ({
            number: box.Xh, type: box.Xxxc, gateIn: box.zxjgsj, departure: box.sjkhsj,
          })),
        })),
      };
    },
  };
}
