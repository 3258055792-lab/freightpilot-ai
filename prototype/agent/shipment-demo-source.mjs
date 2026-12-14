// 合成的「会动」的提单，用来演示货箱监控：每过一段时间推进一步。数据全部虚构，不联网。
//   DEMO-WATCH-001  正常推进：提空箱 → … → 还空箱，中途到港时间推迟、到港后免费期临近
//   DEMO-WATCH-002  截关临近还没进港 → 船开了箱子没装上（甩柜）→ 换到下一班船
//   DEMO-WATCH-003  客户改箱（箱号变了）→ 海关查验 → 放行后正常开船
//   DEMO-WATCH-004/005  已经在海上航行的货（青岛→新加坡→桑托斯、盐田→纽约），首页地球上能看到船在大洋中间
// 步长默认 20 秒，可用 FREIGHT_DEMO_STEP_SECONDS 调整。从第一次查询这个提单号开始计时。
import {demoTrackingSource} from './tracking-demo-source.mjs';

const H = 3600 * 1000;
const iso = t => new Date(t).toISOString();
const ev = (code, t, place) => ({code, at: iso(t), place});

function normal(step, t0, now) {
  const boxes = ['FPDU1000001', 'FPDU1000002'];
  const codes = [['EMPTY_PICKUP', '宁波堆场（演示）'], ['GATE_IN', '宁波北仑码头（演示）'], ['CUSTOMS_RELEASE', '宁波海关（演示）'],
    ['LOADED', '宁波北仑码头（演示）'], null, ['TS_ARRIVED', '新加坡（演示）'], ['TS_DEPARTED', '新加坡（演示）'], null,
    ['DISCHARGED', '鹿特丹（演示）'], ['AVAILABLE', '鹿特丹（演示）'], ['PICKED_UP', '鹿特丹（演示）'], ['EMPTY_RETURN', '鹿特丹堆场（演示）']];
  const containers = boxes.map(number => ({number, type: '40HQ', events: []}));
  for (let i = 0; i <= Math.min(step, codes.length - 1); i++) {
    if (!codes[i]) continue;
    for (const box of containers) box.events.push(ev(codes[i][0], now - (step - i) * 60000, codes[i][1]));
  }
  const delayed = step >= 6;
  return {
    bill: 'DEMO-WATCH-001', carrier: '演示船司', vessel: '合成演示一号', voyage: 'W001',
    loadingPort: '宁波（演示）', dischargePort: '鹿特丹（演示）', equipment: '2 × 40HQ',
    cutoff: iso(t0 + 30 * H), etd: iso(t0 + 2 * 24 * H), eta: iso(t0 + (delayed ? 32 : 30) * 24 * H),
    ...(step >= 4 ? {atd: iso(now - (step - 4) * 60000)} : {}),
    ...(step >= 7 ? {ata: iso(now - (step - 7) * 60000), lastFreeDay: iso(t0 + 36 * H)} : {}),
    ...(step >= 10 ? {emptyReturnBy: iso(t0 + 5 * 24 * H)} : {}),
    transshipments: [{port: '新加坡（演示）', ...(step >= 5 ? {ata: iso(now)} : {}), ...(step >= 6 ? {atd: iso(now)} : {})}],
    containers,
  };
}

function rolled(step, t0, now, stepMs) {
  const box = {number: 'FPDU2000001', type: '40GP', events: [ev('EMPTY_PICKUP', t0, '上海洋山堆场（演示）')]};
  if (step >= 1) box.events.push(ev('GATE_IN', now, '上海洋山码头（演示）'));
  if (step >= 4) box.events.push(ev('LOADED', now, '上海洋山码头（演示）'));
  const nextVoyage = step >= 3;
  return {
    bill: 'DEMO-WATCH-002', carrier: '演示船司', vessel: nextVoyage ? '合成演示三号' : '合成演示二号', voyage: nextVoyage ? 'E118' : 'E117',
    loadingPort: '上海（演示）', dischargePort: '洛杉矶（演示）', equipment: '1 × 40GP',
    cutoff: iso(t0 + (nextVoyage ? 5 * 24 : 20) * H), etd: iso(t0 + (nextVoyage ? 7 * 24 : 26) * H), eta: iso(t0 + (nextVoyage ? 21 : 15) * 24 * H),
    // The sailing happened at the step boundary, not when the response was read.
    ...(step === 2 ? {atd: iso(t0 + 2 * stepMs)} : {}), ...(step >= 5 ? {atd: iso(t0 + 5 * stepMs)} : {}),
    containers: [box],
  };
}

function swapped(step, t0, now) {
  const number = step >= 1 ? 'FPDU3000002' : 'FPDU3000001';
  const box = {number, type: '20GP', events: [ev('EMPTY_PICKUP', t0, '深圳盐田堆场（演示）')]};
  if (step >= 2) box.events.push(ev('GATE_IN', now, '深圳盐田码头（演示）'));
  if (step >= 4) box.events.push(ev('CUSTOMS_RELEASE', now, '深圳海关（演示）'));
  if (step >= 5) box.events.push(ev('LOADED', now, '深圳盐田码头（演示）'));
  return {
    bill: 'DEMO-WATCH-003', carrier: '演示船司', vessel: '合成演示四号', voyage: 'S021',
    loadingPort: '深圳（演示）', dischargePort: '汉堡（演示）', equipment: '1 × 20GP',
    cutoff: iso(t0 + 3 * 24 * H), etd: iso(t0 + 4 * 24 * H), eta: iso(t0 + 32 * 24 * H),
    ...(step >= 6 ? {atd: iso(now)} : {}),
    holds: step >= 3 ? [{type: '海关查验', at: iso(t0 + 60000), note: '演示：抽中查验', cleared: step >= 4}] : [],
    containers: [box],
  };
}

// 已经在海上的货：开船若干天、还要若干天到港，用来在首页地球上看到大洋中间的船。不推进、不报突发。
function sailing({bill, vessel, voyage, from, to, via, box, type, sailedDays, leftDays}) {
  return (step, t0) => {
    const atd = t0 - sailedDays * 24 * H, eta = t0 + leftDays * 24 * H;
    const events = [ev('EMPTY_PICKUP', atd - 4 * 24 * H, from + '堆场（演示）'), ev('GATE_IN', atd - 3 * 24 * H, from + '码头（演示）'),
      ev('CUSTOMS_RELEASE', atd - 2 * 24 * H, from + '海关（演示）'), ev('LOADED', atd - 6 * H, from + '码头（演示）')];
    const ts = via ? [{port: via + '（演示）', ata: iso(atd + 7 * 24 * H), atd: iso(atd + 8 * 24 * H)}] : [];
    if (via) events.push(ev('TS_ARRIVED', atd + 7 * 24 * H, via + '（演示）'), ev('TS_DEPARTED', atd + 8 * 24 * H, via + '（演示）'));
    return {bill, carrier: '演示船司', vessel, voyage, loadingPort: from + '（演示）', dischargePort: to + '（演示）', equipment: '1 × ' + type,
      cutoff: iso(atd - 2 * 24 * H), etd: iso(atd), atd: iso(atd), eta: iso(eta), transshipments: ts,
      containers: [{number: box, type, events}]};
  };
}

const scenarios = {'DEMO-WATCH-001': [normal, 11], 'DEMO-WATCH-002': [rolled, 5], 'DEMO-WATCH-003': [swapped, 6],
  'DEMO-WATCH-004': [sailing({bill: 'DEMO-WATCH-004', vessel: '合成演示五号', voyage: 'A105', from: '青岛', to: '桑托斯', via: '新加坡',
    box: 'FPDU4000001', type: '40HQ', sailedDays: 18, leftDays: 14}), 0],
  'DEMO-WATCH-005': [sailing({bill: 'DEMO-WATCH-005', vessel: '合成演示六号', voyage: 'P206', from: '盐田', to: '纽约',
    box: 'FPDU5000001', type: '40GP', sailedDays: 22, leftDays: 9}), 0]};
export const demoWatchBills = Object.keys(scenarios);
// A compressed voyage needs one consistent calendar: a gate-in or a
// departure must not change its timestamp each time the screen refreshes.
const voyageHours = [0, 12, 24, 36, 48, 14*24, 15*24, 50*24, 50*24+6, 50*24+12, 51*24, 52*24];
function santos(bill, step, t0) {
  const at = i => iso(t0 + voyageHours[i] * H);
  const events = [
    ['EMPTY_PICKUP', '宁波堆场'], ['GATE_IN', '宁波北仑码头'], ['CUSTOMS_RELEASE', '宁波海关'],
    ['LOADED', '宁波北仑码头'], ['DEPARTED', '宁波'], ['TS_ARRIVED', '新加坡'],
    ['TS_DEPARTED', '新加坡'], ['ARRIVED', '桑托斯'], ['DISCHARGED', '桑托斯'],
    ['AVAILABLE', '桑托斯'], ['PICKED_UP', '桑托斯'], ['EMPTY_RETURN', '桑托斯堆场'],
  ].slice(0, step+1).map(([code, place], i) => ev(code, t0 + voyageHours[i] * H, place + '（演示）'));
  const number = 'FPDU' + String(parseInt(bill.slice(-10), 16) % 10000000).padStart(7, '0');
  return {
    bill, carrier: '演示船司', vessel: '合成远航号', voyage: 'BR01',
    loadingPort: '宁波（演示）', dischargePort: '桑托斯（演示）', equipment: '拼箱 · 1 × 40HQ',
    cutoff: iso(t0 + 30*H), etd: at(4), eta: iso(t0 + (step >= 6 ? 50 : 48) * 24 * H),
    ...(step >= 4 ? {atd: at(4)} : {}),
    ...(step >= 7 ? {ata: at(7), lastFreeDay: iso(t0 + (voyageHours[7]+36)*H)} : {}),
    ...(step >= 10 ? {emptyReturnBy: iso(t0 + 55*24*H)} : {}),
    transshipments: [{port: '新加坡（演示）', ...(step >= 5 ? {ata: at(5)} : {}), ...(step >= 6 ? {atd: at(6)} : {})}],
    containers: [{number, type: '40HQ', events}],
  };
}

function scenarioFor(bill) {
  if (/^DEMO-BR-[0-9A-F]{10}$/.test(bill))
    return [(step, t0) => santos(bill, step, t0), 11];
  return Object.hasOwn(scenarios, bill) ? scenarios[bill] : null;
}

// startTimes：演示服务重启时，按已有监控的创建时间接着推进，不从头再演一遍（否则会「换回」旧船名）
export function shipmentDemoSource({stepSeconds = Number(process.env.FREIGHT_DEMO_STEP_SECONDS) || 20, clock = () => Date.now(), startTimes = {}} = {}) {
  const started = new Map(Object.entries(startTimes).filter(([bill, t]) => scenarioFor(bill) && Number.isFinite(t)));
  return {
    exampleBill: demoTrackingSource.exampleBill,
    watchBills: demoWatchBills,
    shipmentReplay: true,
    startShipment(bill, createdAt) {
      // A preview lookup before dispatch cannot advance this new order.
      if (/^DEMO-BR-[0-9A-F]{10}$/.test(bill)) started.set(bill, Date.parse(createdAt));
    },
    async searchByBill(bill, options) {
      const scenario = scenarioFor(bill);
      if (!scenario) return demoTrackingSource.searchByBill(bill, options);
      const now = clock();
      if (!started.has(bill)) started.set(bill, now);
      const t0 = started.get(bill);
      const step = Math.max(0, Math.min(scenario[1], Math.floor((now - t0) / (stepSeconds * 1000))));
      const order = scenario[0](step, t0, now, stepSeconds * 1000);
      // 旧版查询页仍按里程碑和进港 / 离港显示
      order.milestones = [];
      for (const box of order.containers) {
        box.gateIn = box.events.find(e => e.code === 'GATE_IN')?.at || '';
        box.departure = order.atd && box.events.some(e => e.code === 'LOADED') ? order.atd : '';
      }
      const replay = bill.startsWith('DEMO-BR-') ? {voyageNow: t0 + voyageHours[step]*H} : {};
      return {orders: [order], morePages: false, ...replay};
    },
  };
}
