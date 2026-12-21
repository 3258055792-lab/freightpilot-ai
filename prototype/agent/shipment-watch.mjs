// 货箱监控：操作员确认货箱已发出后开始监控，后台定时查数据源。
// 每次查到的结果整理成「快照」，和上一次比：新到的节点写一条汇报，突发情况按规则预警，
// 每条预警带操作员建议和一份给客户的说明草稿（只给人看，不自动发出）。
// 监控记录存在本机 JSON 文件，默认 ~/FreightPilot-private/workbench/shipment-watch.json。
import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';

export const defaultWatchFile = join(homedir(), 'FreightPilot-private', 'workbench', 'shipment-watch.json');

// 节点顺序。数据源的箱动态 code 用这些名字；shipment 级的 atd/ata 也会换算成开船 / 到港。
export const STAGES = [
  ['EMPTY_PICKUP', '提空箱'], ['GATE_IN', '进港'], ['CUSTOMS_RELEASE', '海关放行'], ['LOADED', '装船'],
  ['DEPARTED', '开船'], ['TS_ARRIVED', '中转到港'], ['TS_DEPARTED', '中转开船'], ['ARRIVED', '到港'],
  ['DISCHARGED', '卸货'], ['AVAILABLE', '可提箱'], ['PICKED_UP', '提货'], ['EMPTY_RETURN', '还空箱'],
];
const STAGE_INDEX = Object.fromEntries(STAGES.map(([code], i) => [code, i]));
export const stageLabel = code => STAGES[STAGE_INDEX[code]]?.[1] || code;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

const text = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, 200) : '';
const time = value => {
  const s = text(value);
  if (!s) return '';
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
};
const ms = iso => (iso ? Date.parse(iso) : NaN);
export function fmt(iso) {
  if (!iso) return '未提供';
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
const hoursText = h => (Math.abs(h) >= 48 ? Math.round(Math.abs(h) / 24) + ' 天' : Math.round(Math.abs(h)) + ' 小时');

// 数据源返回的一条提单记录 → 快照。字段都可缺，缺的就不参与判断。
export function snapshotOf(order) {
  const containers = (Array.isArray(order?.containers) ? order.containers : []).filter(Boolean).map(box => {
    // 只收实际发生的箱动态：数据源标成预计的（estimated: true / actual: false）不算，免得预计时间被当成已发生。
    // 事件可带船名航次（vessel / voyage），用来判断它是不是本航次的；没带就算「航次不明」。
    const events = (Array.isArray(box.events) ? box.events : [])
      .filter(e => STAGE_INDEX[text(e?.code)] !== undefined && e.estimated !== true && e.actual !== false)
      .map(e => ({code: text(e.code), at: time(e.at), place: text(e.place), vessel: text(e.vessel), voyage: text(e.voyage)}));
    // 旧格式只有 gateIn / departure 文本
    if (text(box.gateIn) && !events.some(e => e.code === 'GATE_IN')) events.push({code: 'GATE_IN', at: time(box.gateIn), place: ''});
    if (text(box.departure) && !events.some(e => e.code === 'DEPARTED')) events.push({code: 'DEPARTED', at: time(box.departure), place: ''});
    return {number: text(box.number).toUpperCase(), type: text(box.type), events};
  }).filter(box => box.number);
  const shipment = {
    bill: text(order?.bill).toUpperCase(), carrier: text(order?.carrier),
    vessel: text(order?.vessel), voyage: text(order?.voyage),
    loadingPort: text(order?.loadingPort), dischargePort: text(order?.dischargePort), destination: text(order?.destination),
    cutoff: time(order?.cutoff), etd: time(order?.etd), atd: time(order?.atd), eta: time(order?.eta), ata: time(order?.ata),
    lastFreeDay: time(order?.lastFreeDay), emptyReturnBy: time(order?.emptyReturnBy),
    transshipments: (Array.isArray(order?.transshipments) ? order.transshipments : []).map(t => ({port: text(t?.port), ata: time(t?.ata), atd: time(t?.atd)})).filter(t => t.port),
    holds: (Array.isArray(order?.holds) ? order.holds : []).map(h => ({type: text(h?.type), at: time(h?.at), note: text(h?.note), cleared: h?.cleared === true})).filter(h => h.type),
    containers,
  };
  // 船级的开船 / 到港时间补到每个箱子上（已装船的箱子才算开船）。
  // 补出来的节点标成 inferred：只用来显示进度，不能当作「箱子走的是本航次」的证据（Pachat #1415）。
  for (const box of containers) {
    const has = code => box.events.some(e => e.code === code);
    const own = {vessel: shipment.vessel, voyage: shipment.voyage, inferred: true};
    if (shipment.atd && loadedOn(box, shipment) && !has('DEPARTED')) box.events.push({code: 'DEPARTED', at: shipment.atd, place: shipment.loadingPort, ...own});
    // 船级的到港时间只补给跟着本船开出去的箱子；跟别的船走的不补，免得被当成本航次的证据
    if (shipment.ata && box.events.some(e => e.code === 'DEPARTED' && sameShip(e, shipment)) && !has('ARRIVED')) box.events.push({code: 'ARRIVED', at: shipment.ata, place: shipment.dischargePort, ...own});
    box.events.sort((a, b) => STAGE_INDEX[a.code] - STAGE_INDEX[b.code]);
    box.stage = box.events.length ? box.events[box.events.length - 1].code : '';
  }
  return shipment;
}

const has = (box, code) => box.events.some(e => e.code === code);
// 装上了这票的船：装船记录的船名、航次和这票不冲突（没写的不算冲突）。装的是别的船不算。
const sameShip = (e, snap) => (!e.voyage || !snap.voyage || e.voyage === snap.voyage) && (!e.vessel || !snap.vessel || e.vessel === snap.vessel);
function loadedOn(box, snap) {
  return box.events.some(e => e.code === 'LOADED' && sameShip(e, snap));
}
// 箱子缺了某个节点（比如没有进港、没有装船记录），后面却有别的实际动态时，看这些动态能不能证明它其实走过了这个节点：
//   'same'    有本航次（船名航次和这票一致）的后续动态：节点肯定走过了，只是记录缺了
//   'other'   后续动态属于别的船或航次（比如下一班船）：证明不了，反而像是被甩到了别的船
//   'unknown' 后续动态没写航次、只有系统按船级时间补出来的节点，或者是中转后的二程：说不准，要人核实
//   'none'    后面没有任何动态
// 下一班船的动态、预计时间都不能掩盖真实的甩柜（Pachat #1403）。
export function laterEvidence(box, code, snap) {
  const later = box.events.filter(e => STAGE_INDEX[e.code] > STAGE_INDEX[code]);
  if (!later.length) return 'none';
  let other = false;
  for (const e of later) {
    // 系统按船级时间补出来的节点不是箱子自己的动态，证明不了什么
    if (e.inferred || !e.voyage || !snap.voyage) continue;
    if (e.voyage === snap.voyage && (!e.vessel || !snap.vessel || e.vessel === snap.vessel)) return 'same';
    // 有中转时，二程的船名航次本来就和一程不同
    if (!(snap.transshipments.length && STAGE_INDEX[e.code] > STAGE_INDEX.TS_ARRIVED)) other = true;
  }
  return other ? 'other' : 'unknown';
}
// 整票进度按最慢的箱子算
export function shipmentStage(snap) {
  if (!snap?.containers.length) return '';
  let low = Infinity;
  for (const box of snap.containers) low = Math.min(low, box.stage ? STAGE_INDEX[box.stage] : -1);
  return low >= 0 ? STAGES[low][0] : '';
}

// ---------- 汇报文字 ----------
function report(level, kind, key, title, detail, actions = [], customerDraft = '') {
  return {level, kind, key, title, detail, actions, customerDraft};
}
const boxList = boxes => boxes.map(b => b.number).sort().join('、');
const shipLine = s => [s.vessel, s.voyage].filter(Boolean).join(' / ') || '船名航次未提供';
const holdKey = h => 'hold:' + h.type + ':' + h.at;
const pickupBlocked = snap => snap.holds.some(h => !h.cleared);
const collected = b => has(b, 'PICKED_UP') || has(b, 'EMPTY_RETURN');

// 一次可能补到多个旧节点。进展全部留档，给客户的草稿只描述本批箱子仍适用的最新节点。
function milestoneNotice(code, list, cur) {
  if (!['DEPARTED', 'ARRIVED', 'AVAILABLE'].includes(code)) return {};
  if (code === 'AVAILABLE' && pickupBlocked(cur)) return {review: '放行待核，查验或扣货尚未确认解除。请先联系报关行或船司。'};
  if (list.some(({box}) => box.stage !== code)) return {review: '含后续节点，请以各箱最新动态为准。'};
  if (list.some(({box}) => box.events.some(e => ['LOADED', 'DEPARTED', code].includes(e.code) && !sameShip(e, cur))
    || (!loadedOn(box, cur) && laterEvidence(box, 'LOADED', cur) !== 'same'))) {
    return {review: '所属航次待核实，请先向船司核对，暂不通知客户。'};
  }
  const scope = cur.containers.length > 1
    ? `箱号 ${boxList(list.map(x => x.box))}（本次更新 ${list.length}/${cur.containers.length} 箱）` : '货物';
  const departure = '已开船' + (cur.vessel || cur.voyage ? '（' + shipLine(cur) + '）' : '') + (cur.eta ? '，预计 ' + fmt(cur.eta) + ' 到港' : '');
  const status = code === 'DEPARTED' ? departure : code === 'ARRIVED' ? '已到达 ' + (cur.dischargePort || '目的港') : '已可提箱，请安排提货';
  return {draft: `您好，提单 ${cur.bill} 的${scope}${status}。我们会继续跟进，有变化第一时间通知您。`};
}

// 新到的节点：同一节点、同一次查询到的箱子合成一条
function milestoneReports(prev, cur) {
  const out = [];
  const before = new Map((prev?.containers || []).map(b => [b.number, new Set(b.events.map(e => e.code))]));
  const fresh = new Map();
  for (const box of cur.containers) {
    const seen = before.get(box.number);
    if (!seen) continue; // 新出现的箱子由改箱规则处理
    for (const e of box.events) if (!seen.has(e.code)) {
      seen.add(e.code);
      if (!fresh.has(e.code)) fresh.set(e.code, []);
      fresh.get(e.code).push({box, e});
    }
  }
  for (const [code, list] of [...fresh].sort((a, b) => STAGE_INDEX[a[0]] - STAGE_INDEX[b[0]])) {
    const label = stageLabel(code);
    const first = list[0].e;
    const where = first.place ? '，地点 ' + first.place : '';
    const at = first.at ? '，时间 ' + fmt(first.at) : '';
    const total = cur.containers.length;
    const done = cur.containers.filter(b => has(b, code)).length;
    const progress = total > 1 ? `（${done}/${total} 个箱子已${label}）` : '';
    const numbers = boxList(list.map(x => x.box));
    const {draft, review} = milestoneNotice(code, list, cur);
    let detail = `${numbers} 已${label}${where}${at}${progress}。`;
    if (review) detail = `${numbers} 收到「${label}」记录${where}${at}。${review}`;
    else if (code === 'DEPARTED') detail += ` 船名航次 ${shipLine(cur)}，预计到港 ${fmt(cur.eta)}。`;
    else if (code === 'ARRIVED') detail += cur.lastFreeDay ? ` 免费用箱期到 ${fmt(cur.lastFreeDay)}。` : ' 请留意目的港免费用箱期。';
    else if (code === 'AVAILABLE') detail += ' 可以安排提货。';
    const item = report('info', 'milestone', 'stage:' + code + ':' + numbers, `${cur.bill} ${label}${review ? '（待核对）' : ''}`, detail, [], draft);
    if (code === 'AVAILABLE') item.pickupBoxes = list.map(x => x.box.number);
    out.push(item);
  }
  return out;
}

// 突发情况。prev 可为空（第一次查询）；now 为毫秒时间；watch 里有操作员手填的截关时间
export function exceptionReports(prev, cur, now, watch = {}) {
  const out = [];
  const cutoff = cur.cutoff || watch.cutoff || '';
  // 没有进港记录的箱子：后面有本航次的实际动态就算进过港；后面的动态航次不明的，另列「待核实」，不说死
  // 后面的动态属于别的船或航次（比如只有下一航次的装船记录）：没赶上本船或已改配，单独报
  const noGateIn = cur.containers.filter(b => !has(b, 'GATE_IN') && !loadedOn(b, cur));
  const notIn = noGateIn.filter(b => laterEvidence(b, 'GATE_IN', cur) === 'none');
  const movedIn = noGateIn.filter(b => laterEvidence(b, 'GATE_IN', cur) === 'other');
  const unclearIn = noGateIn.filter(b => laterEvidence(b, 'GATE_IN', cur) === 'unknown');
  if (cutoff && movedIn.length && ms(cutoff) < now) {
    out.push(report('critical', 'exception', 'cutoff-moved:' + cutoff + ':' + boxList(movedIn), `${cur.bill} 已改配或未赶上本船，待核实：${movedIn.length} 个箱子`,
      `截关时间 ${fmt(cutoff)} 已过。${boxList(movedIn)} 没有本船（${shipLine(cur)}）的进港记录，之后的动态属于别的船名航次，可能没赶上本船，或已经改配到别的船。`,
      ['向船司或订舱代理核实这些箱子现在配的是哪班船、原因是什么', '确认新船期和费用后再通知客户']));
  }
  if (cutoff && unclearIn.length && ms(cutoff) < now) {
    out.push(report('warn', 'exception', 'cutoff-unclear:' + cutoff + ':' + boxList(unclearIn), `${cur.bill} 待核实是否进港：${unclearIn.length} 个箱子缺进港记录`,
      `截关时间 ${fmt(cutoff)} 已过。${boxList(unclearIn)} 没有进港记录，但之后有其他动态，动态里没有写明船名航次，可能只是缺了进港记录，也可能走的是别的船。`,
      ['向船司或码头核实这些箱子是否已进港、装的是哪一班船', '核实前先不要通知客户赶不上船']));
  }
  // 1. 截关临近 / 已过截关还没进港
  if (cutoff && notIn.length) {
    const left = (ms(cutoff) - now) / HOUR;
    if (left < 0) {
      out.push(report('critical', 'exception', 'cutoff-missed:' + cutoff, `${cur.bill} 已过截关，${notIn.length} 个箱子还没进港`,
        `截关时间 ${fmt(cutoff)} 已过 ${hoursText(left)}，${boxList(notIn)} 仍未进港，大概率赶不上本船（${shipLine(cur)}）。`,
        ['马上联系车队确认箱子位置和预计进港时间', '联系船司或订舱代理申请晚进港（加载），问清费用', '如果确定赶不上，和客户确认改配下一班船，并重新核对费用'],
        `您好，提单 ${cur.bill} 的货柜未能在截关时间 ${fmt(cutoff)} 前进港，可能赶不上原定船期。我们正在和船公司协调晚进港，若无法加载将为您改配最近一班船，具体方案和费用确认后马上告知您。`));
    } else if (left <= 24) {
      out.push(report('warn', 'exception', 'cutoff-near:' + cutoff, `${cur.bill} 距截关 ${hoursText(left)}，还有 ${notIn.length} 个箱子没进港`,
        `截关时间 ${fmt(cutoff)}，${boxList(notIn)} 还没有进港记录。`,
        ['联系车队确认箱子在路上，预计几点进港', '确认报关资料已提交，避免卡在放行', '赶不上就尽早和船司沟通加载或改船'],
        `您好，提单 ${cur.bill} 的截关时间是 ${fmt(cutoff)}，目前货柜尚未进港，我们正在催促车队，请您这边确认装货已完成。`));
    }
  }
  // 下面这些「变动」规则只在这次和上次确实不同时才触发，每次触发都是一次真变化，
  // 所以去重的 key 带上查询时间：A→B→A→B 会报三次，重复查询不变则一次都不报。
  if (prev) {
    // 2. 截关时间变动
    // 和「上次已报告的截关时间」比（没有就用上次查到的）：小幅变动累计满 1 小时才报，
    // 来回不到 1 小时的抖动不报。报过之后以这次的截关时间作为新基准（checkWatch 里更新）。
    const cutoffBase = watch.cutoffBase || prev.cutoff;
    const cutoffShift = cutoffBase && cur.cutoff ? (ms(cur.cutoff) - ms(cutoffBase)) / HOUR : 0;
    if (Math.abs(cutoffShift) >= 1) {
      const shift = cutoffShift;
      out.push(report(shift < 0 ? 'critical' : 'info', 'exception', 'cutoff-change:' + cur.cutoff + '@' + now,
        `${cur.bill} 截关时间${shift < 0 ? '提前' : '推迟'}了 ${hoursText(shift)}`,
        `截关时间由 ${fmt(cutoffBase)} 改为 ${fmt(cur.cutoff)}。`,
        shift < 0 ? ['马上通知车队和报关行按新的截关时间安排', '核对还没进港的箱子能否赶上'] : ['通知车队新的截关时间'],
        `您好，船公司通知提单 ${cur.bill} 的截关时间调整为 ${fmt(cur.cutoff)}${shift < 0 ? '（提前），请尽快完成装货' : ''}。`));
    }
    // 3. 换船 / 换航次（甩柜的典型表现）
    const vesselChanged = Boolean(prev.vessel && (prev.vessel !== cur.vessel || prev.voyage !== cur.voyage) && (cur.vessel || cur.voyage));
    if (vesselChanged) {
      out.push(report('critical', 'exception', 'vessel-change:' + cur.vessel + '/' + cur.voyage + '@' + now, `${cur.bill} 换船：${shipLine(prev)} → ${shipLine(cur)}`,
        `船名航次由 ${shipLine(prev)} 改为 ${shipLine(cur)}，新的预计开船 ${fmt(cur.etd)}，预计到港 ${fmt(cur.eta)}。常见原因是船司甩柜（舱位超订、超重、放行晚）或船期调整。`,
        ['向船司确认换船原因（甩柜还是船期调整）', '核对新船的截关时间和到港时间', '评估是否影响客户交期，必要时申请优先配载', '甩柜如果是船司原因，问清是否免收额外费用'],
        `您好，提单 ${cur.bill} 的货柜被船公司调整到 ${shipLine(cur)}，预计 ${fmt(cur.etd)} 开船、${fmt(cur.eta)} 到港。我们正在向船司确认原因并争取最早船期，给您带来不便深表歉意。`));
    }
    // 4. 开船 / 到港时间变动（换船时已在换船汇报里写明，不再单独报）
    for (const [field, name] of vesselChanged ? [] : [['etd', '开船'], ['eta', '到港']]) {
      if (prev[field] && cur[field] && prev[field] !== cur[field]) {
        const shift = (ms(cur[field]) - ms(prev[field])) / HOUR;
        if (Math.abs(shift) < 12) continue;
        const late = shift > 0;
        const level = late && shift >= 72 ? 'critical' : 'warn';
        out.push(report(level, 'exception', field + ':' + cur[field] + '@' + now, `${cur.bill} 预计${name}${late ? '推迟' : '提前'} ${hoursText(shift)}`,
          `预计${name}时间由 ${fmt(prev[field])} 改为 ${fmt(cur[field])}。`,
          field === 'etd' && !late ? ['提前开船可能让截关提前，马上核对截关时间和箱子进港情况'] :
            field === 'eta' ? ['通知客户新的到港时间', '如果影响交期，评估目的港提货、派送安排'] : ['确认新的截关时间', '通知客户新的开船时间'],
          `您好，船公司更新了提单 ${cur.bill} 的船期：预计${name}时间调整为 ${fmt(cur[field])}${late ? '（较原计划推迟 ' + hoursText(shift) + '）' : ''}。我们会持续跟进。`));
      }
    }
    // 5. 改箱：箱号有增减
    const before = new Set(prev.containers.map(b => b.number));
    const after = new Set(cur.containers.map(b => b.number));
    const gone = [...before].filter(n => !after.has(n));
    const added = [...after].filter(n => !before.has(n));
    if (gone.length || added.length) {
      out.push(report('warn', 'exception', 'boxes:' + [...after].sort().join(',') + '@' + now, `${cur.bill} 箱号变了`,
        `${gone.length ? '不再出现：' + gone.join('、') + '。' : ''}${added.length ? '新增：' + added.join('、') + '。' : ''}可能是客户临时改箱、换箱型，或者提空箱时换了柜子。`,
        ['和客户、车队确认是否换了箱子或箱型', '箱号变了要同步改舱单、VGM 和报关资料，避免截单后改单产生费用', '箱型变了要核对运价和费用是否变化'],
        `您好，我们看到提单 ${cur.bill} 的箱号有变动（${[...after].join('、')}），请帮忙确认是否为您这边安排的改箱，我们会同步更新舱单和报关资料。`));
    }
    // 6. 改港 / 中转港变动
    if (prev.dischargePort && cur.dischargePort && prev.dischargePort !== cur.dischargePort) {
      out.push(report('critical', 'exception', 'pod:' + cur.dischargePort + '@' + now, `${cur.bill} 卸货港变了：${prev.dischargePort} → ${cur.dischargePort}`,
        `卸货港由 ${prev.dischargePort} 改为 ${cur.dischargePort}。`,
        ['立即向船司核实是否为改港或数据错误', '改港会影响清关和派送，确认费用由谁承担'],
        `您好，船公司数据显示提单 ${cur.bill} 的卸货港调整为 ${cur.dischargePort}，我们正在核实，确认后马上通知您。`));
    }
    const ts = s => s.transshipments.map(t => t.port).join('→');
    if (ts(prev) !== ts(cur) && prev.transshipments.length + cur.transshipments.length) {
      out.push(report('warn', 'exception', 'ts:' + ts(cur) + '@' + now, `${cur.bill} 中转安排变了`,
        `中转港由 ${ts(prev) || '无'} 改为 ${ts(cur) || '无'}。`, ['确认新的中转港和预计到港时间', '告知客户可能的时效变化'],
        `您好，提单 ${cur.bill} 的中转安排有调整（${ts(cur) || '改为直达'}），我们会持续跟进到港时间。`));
    }
  }
  // 7. 查验 / 扣货（新出现、未解除的）
  const oldHolds = new Set((prev?.holds || []).filter(h => !h.cleared).map(holdKey));
  for (const hold of cur.holds.filter(h => !h.cleared && !oldHolds.has(holdKey(h)))) {
    out.push(report('critical', 'exception', holdKey(hold), `${cur.bill} ${hold.type}`,
      `${fmt(hold.at)} 出现「${hold.type}」${hold.note ? '：' + hold.note : ''}。`,
      ['联系报关行确认查验或扣货原因、需要补的资料', '告知客户可能延误，提醒查验和堆存费用', '放行前不要安排提货或装船'],
      `您好，提单 ${cur.bill} 的货物遇到${hold.type}，我们正在配合处理，可能会影响原定时效，处理进展会及时告知您。`));
  }
  // 8. 开船了但箱子没装船（甩柜）
  // 有实际开船时间，或者已经有实际到港时间（到港了肯定开过船），都算船已开
  const departed = (cur.atd && ms(cur.atd) <= now) || (cur.ata && ms(cur.ata) <= now);
  const sailed = cur.atd ? `${shipLine(cur)} 已于 ${fmt(cur.atd)} 开船` : `${shipLine(cur)} 已于 ${fmt(cur.ata)} 到港`;
  if (departed) {
    // 进了港、没有装船记录的箱子，按后面的动态分开看：
    //   本航次的后续动态（离港、卸船…）→ 已经装上了，只是缺装船记录，不报
    //   别的船或航次的动态 → 被甩到了别的船，报甩柜
    //   后面什么都没有 → 可能被甩柜，也可能只是装船记录还没更新：报警，但给客户的草稿用询问的语气
    //   后续动态航次不明 → 只提示「待核实是否装船」，不写客户草稿
    //   装船记录写的是别的船名、没写航次 → 船名不符，待核实
    const missing = cur.containers.filter(b => has(b, 'GATE_IN') && !loadedOn(b, cur));
    const kindOf = b => {
      const loads = b.events.filter(e => e.code === 'LOADED');
      if (loads.some(e => e.voyage && cur.voyage)) return 'other';
      if (loads.length) return 'mismatch';
      return laterEvidence(b, 'LOADED', cur);
    };
    const by = kind => missing.filter(b => kindOf(b) === kind);
    const moved = by('other'), silent = by('none'), unclear = by('unknown'), mismatch = by('mismatch');
    if (mismatch.length) {
      out.push(report('warn', 'exception', 'load-vessel:' + cur.vessel + '/' + cur.voyage + ':' + boxList(mismatch), `${cur.bill} 船名不符，待核实：${mismatch.length} 个箱子`,
        `${sailed}。${boxList(mismatch)} 的装船记录写的是别的船名（${[...new Set(mismatch.flatMap(b => b.events.filter(e => e.code === 'LOADED').map(e => e.vessel)))].join('、')}），没有航次号，说不准是装错了船、改配了，还是数据写错。`,
        ['向船司核实这些箱子实际装的是哪班船', '核实前先不要通知客户']));
    }
    if (moved.length) {
      out.push(report('critical', 'exception', 'rolled:other:' + cur.vessel + '/' + cur.voyage + ':' + boxList(moved), `${cur.bill} 疑似被甩柜：${moved.length} 个箱子出现在别的船上`,
        `${sailed}。${boxList(moved)} 没有装上本船的记录，之后的动态属于别的船名航次。`,
        ['向船司核实是否甩柜、原因（超订、超重、放行晚、危险品资料）', '核对新船的船期和截关、到港时间', '核实后通知客户新船期，确认是否接受'],
        `您好，我们看到提单 ${cur.bill} 的部分货柜（${boxList(moved)}）的动态显示在其他船次，正在向船公司核实是否已改配及原因，确认后马上告知您。`));
    }
    if (silent.length) {
      out.push(report('critical', 'exception', 'rolled:' + cur.vessel + '/' + cur.voyage + ':' + boxList(silent), `${cur.bill} 可能被甩柜：船已开，${silent.length} 个箱子没有装船记录`,
        `${sailed}，但 ${boxList(silent)} 只有进港记录、没有装船记录。可能被甩柜，也可能只是装船记录还没更新。`,
        ['向船司核实这些箱子是否已装船；没装上的话问清原因（超订、超重、放行晚、危险品资料）', '确认被甩的话，要求船司安排最近一班船并给出新船期', '核实之后再通知客户'],
        `您好，提单 ${cur.bill} 的船${cur.atd ? '已于 ' + fmt(cur.atd) + ' 开航' : '已经开航'}，目前部分货柜（${boxList(silent)}）暂时还没有装船记录，我们正在向船公司核实是否已经装船，有结果马上告知您。`));
    }
    if (unclear.length) {
      out.push(report('warn', 'exception', 'load-unclear:' + cur.vessel + '/' + cur.voyage + ':' + boxList(unclear), `${cur.bill} 待核实是否装船：${unclear.length} 个箱子缺装船记录`,
        `${sailed}。${boxList(unclear)} 没有装船记录，但之后有其他动态，动态里没有写明船名航次，说不准装的是不是这班船。`,
        ['向船司核实这些箱子装的是哪一班船', '核实前先不要通知客户']));
    }
  }
  // 9. 中转滞留
  for (const t of cur.transshipments) {
    if (t.ata && !t.atd && now - ms(t.ata) > 5 * DAY) {
      out.push(report('warn', 'exception', 'ts-stuck:' + t.port + ':' + t.ata, `${cur.bill} 在 ${t.port} 中转已停留 ${hoursText((now - ms(t.ata)) / HOUR)}`,
        `${fmt(t.ata)} 到达中转港 ${t.port}，至今没有二程开船记录。`, ['向船司确认二程船期', '告知客户可能的延误'],
        `您好，提单 ${cur.bill} 的货物目前在 ${t.port} 中转，我们正在向船司确认二程船期。`));
    }
  }
  // 10. 免费用箱期 / 还空箱期限
  const notPicked = cur.containers.filter(b => has(b, 'ARRIVED') || has(b, 'DISCHARGED') || has(b, 'AVAILABLE')).filter(b => !collected(b));
  if (cur.lastFreeDay && notPicked.length) {
    const left = (ms(cur.lastFreeDay) - now) / HOUR;
    if (left <= 48) {
      const over = left < 0;
      const blocked = pickupBlocked(cur);
      const item = report(over ? 'critical' : 'warn', 'exception', 'lfd:' + cur.lastFreeDay + (over ? ':over' : ''),
        over ? `${cur.bill} 已超免费用箱期，${notPicked.length} 个箱子还没提` : `${cur.bill} 免费用箱期还剩 ${hoursText(left)}`,
        `免费期到 ${fmt(cur.lastFreeDay)}，${boxList(notPicked)} 尚无提货记录。${blocked ? '放行待核。' : ''}${over ? '请核实是否产生滞箱费或堆存费。' : ''}`,
        [blocked ? '先核实查验或扣货进展，未确认放行前暂停提货' : '确认清关和放行后联系收货人尽快提货', over ? '向船司核实超期费用和减免条件' : '需要的话向船司申请延长免费期'],
        blocked ? '' : `您好，提单 ${cur.bill} 的货柜（${boxList(notPicked)}）免费用箱期到 ${fmt(cur.lastFreeDay)}${over ? '，目前已超期，费用待核实' : ''}，请在确认放行后尽快安排提货。`);
      item.pickupBoxes = notPicked.map(b => b.number);
      out.push(item);
    }
  }
  const notReturned = cur.containers.filter(b => has(b, 'PICKED_UP') && !has(b, 'EMPTY_RETURN'));
  if (cur.emptyReturnBy && notReturned.length) {
    const left = (ms(cur.emptyReturnBy) - now) / HOUR;
    if (left <= 48) {
      const over = left < 0;
      out.push(report(over ? 'critical' : 'warn', 'exception', 'return:' + cur.emptyReturnBy + (over ? ':over' : ''),
        over ? `${cur.bill} 还空箱已逾期` : `${cur.bill} 还空箱期限还剩 ${hoursText(left)}`,
        `还箱期限 ${fmt(cur.emptyReturnBy)}，${boxList(notReturned)} 还没还空箱。`,
        ['提醒收货人拆箱后尽快还空箱', over ? '核算超期用箱费' : '确认还箱堆场'],
        `您好，提单 ${cur.bill} 的空箱请在 ${fmt(cur.emptyReturnBy)} 前归还，避免产生超期用箱费。`));
    }
  }
  return out;
}

// ---------- 存储 ----------
export function readWatchStore(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return {watches: Array.isArray(data.watches) ? data.watches : [], reports: Array.isArray(data.reports) ? data.reports : []};
  } catch (error) {
    if (error.code === 'ENOENT') return {watches: [], reports: []};
    throw error;
  }
}
export function writeWatchStore(file, store) {
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  const temp = file + '.' + randomUUID();
  store.reports = store.reports.slice(-1000);
  writeFileSync(temp, JSON.stringify(store), {mode: 0o600});
  renameSync(temp, file);
  try { chmodSync(file, 0o600); } catch {}
}

function addReports(store, watch, list, at) {
  for (const r of list) {
    if (watch.alerted.includes(r.key)) continue;
    watch.alerted.push(r.key);
    store.reports.push({id: randomUUID(), watchId: watch.id, bill: watch.bill, at, read: false, ...r});
  }
  watch.alerted = watch.alerted.slice(-300);
}

// 数据源漏回一条查验记录不能当成放行。只认同一事项（类型、发生时间）的明确解除。
// 保留历史原稿和已读状态，标注后续变化，页面不再提供失效建议的复制入口。
// 读取时判断一条汇报的建议和客户草稿是否已过期。订单页和货箱监控共用，旧记录也适用；
// 只在返回给页面的数据上标记，监控文件里的原文和已读状态不变。
export function staleReason(watch, r) {
  if (r.superseded) return r.superseded;
  if (!watch || r.watchId !== watch.id || r.kind !== 'exception' || (!r.actions?.length && !r.customerDraft)) return '';
  const snap = watch.snapshot;
  if (!snap) return '';
  for (const [field, actual, done, label] of [['eta', 'ata', '已实际到港', '到港'], ['etd', 'atd', '已实际开船', '开船']]) {
    if (!r.key.startsWith(field + ':')) continue;
    if (snap[actual]) return done + '，这条预计' + label + '提醒已失效。';
    if (snap[field] && !r.key.startsWith(field + ':' + snap[field] + '@')) return '预计' + label + '时间已再次更新，以最新记录为准。';
  }
  if (watch.status === 'done') return '本票已完结，仅保留历史记录。';
  // 以下三种只是暂时看不清现状：读取时撤下建议和草稿，恢复查询且仍在途时自动重新显示。
  if (watch.status !== 'active') return '监控已停止，这条建议暂不作为当前操作。';
  if (watch.missingSince) return '数据源暂时查不到这票，恢复后再核对这条建议。';
  if (watch.failures) return '最近一次查询失败，恢复后再核对这条建议。';
  return '';
}

export function reportsForView(watches, reports) {
  const byId = new Map(watches.map(w => [w.id, w]));
  return reports.map(r => {
    const reason = staleReason(byId.get(r.watchId), r);
    return reason && !r.superseded ? {...r, superseded: reason} : r;
  });
}

function followUp(store, watch, snap, list) {
  const active = new Set(snap.holds.filter(h => !h.cleared).map(holdKey));
  const cleared = new Set(snap.holds.filter(h => h.cleared).map(holdKey));
  // 同一种查验有时没有时间戳。明确解除后可再次告警，重复轮询不能重复报。
  const reset = new Set([...active].map(key => 'release:' + key));
  for (const hold of watch.snapshot?.holds || []) {
    const key = holdKey(hold);
    if (hold.cleared || active.has(key)) continue;
    if (!cleared.has(key)) {
      snap.holds.push(hold);
      continue;
    }
    reset.add(key);
    list.push(report('info', 'milestone', 'release:' + key, `${watch.bill} ${hold.type}已解除`,
      '数据源已标记这项记录解除。请核对其他查验、船司放行和各箱状态后，再决定是否安排提货。'));
  }
  if (reset.size) watch.alerted = watch.alerted.filter(key => !reset.has(key));
  const blocked = pickupBlocked(snap);
  const picked = new Set(snap.containers.filter(collected).map(b => b.number));
  for (const r of store.reports) {
    if (r.watchId !== watch.id || r.superseded) continue;
    if (reset.has(r.key)) r.superseded = r.key.startsWith('release:') ? '该项再次出现，请核实。' : '该项已解除，详见后续记录。';
    if (r.key.startsWith('stage:AVAILABLE:') || r.key.startsWith('lfd:')) {
      if (picked.size && (!r.pickupBoxes || r.pickupBoxes.some(number => picked.has(number)))) r.superseded = '已有箱子提货或还空箱，请核对余箱。';
      else if (blocked && r.customerDraft) r.superseded = '后续出现查验或扣货，放行待核。';
      else if (!blocked && watch.snapshot && pickupBlocked(watch.snapshot)) r.superseded = '放行状态有更新，请核对余箱和免费期。';
    }
  }
}

// 查一票：返回新写入的汇报条数。source.searchByBill 的结果按提单号精确匹配。
export async function checkWatch(store, watch, source, now = Date.now(), {signal} = {}) {
  const at = new Date(now).toISOString();
  watch.lastCheckAt = at;
  const before = store.reports.length;
  let order, eventTime = now;
  try {
    const result = await source.searchByBill(watch.bill, {signal: signal || AbortSignal.timeout(20000)});
    // Destination deadlines use the demo voyage clock. Poll and audit times remain wall time.
    if (source.shipmentReplay === true && Number.isFinite(result?.voyageNow)) eventTime = result.voyageNow;
    order = (Array.isArray(result?.orders) ? result.orders : []).find(o => text(o?.bill).toUpperCase() === watch.bill);
  } catch {
    watch.failures = (watch.failures || 0) + 1;
    if (watch.failures === 3) addReports(store, watch, [report('warn', 'source', 'source-fail:' + at, `${watch.bill} 连续 3 次查询失败`,
      '数据源连续 3 次没有返回结果，监控暂时看不到这票的新动态。', ['检查「数据来源」设置和网络', '必要时到船司网站人工核对'])], at);
    return store.reports.length - before;
  }
  watch.failures = 0;
  if (!order) {
    addReports(store, watch, [report('warn', 'source', 'missing:' + (watch.missingSince || at), `${watch.bill} 在数据源里查不到了`,
      '这票之前能查到，现在数据源找不到这个提单号。可能是提单号变更、拆单或数据源问题。', ['向船司或订舱代理核实提单号是否变更'])], at);
    watch.missingSince ||= at;
    return store.reports.length - before;
  }
  watch.missingSince = undefined;
  const snap = snapshotOf(order);
  const prev = watch.snapshot;
  const list = [];
  followUp(store, watch, snap, list);
  if (!prev) {
    const stage = shipmentStage(snap);
    list.push(report('info', 'start', 'start', `${watch.bill} 开始监控`,
      `当前 ${snap.containers.length} 个箱子，整票进度：${stage ? stageLabel(stage) : '还没有箱动态'}。船名航次 ${shipLine(snap)}，预计开船 ${fmt(snap.etd)}，预计到港 ${fmt(snap.eta)}。之后每到一个节点都会汇报。`));
  } else {
    list.push(...milestoneReports(prev, snap));
  }
  list.push(...exceptionReports(prev, snap, eventTime, watch));
  if (!watch.cutoffBase || list.some(r => r.key.startsWith('cutoff-change:'))) watch.cutoffBase = snap.cutoff || watch.cutoffBase;
  const changed = !prev || JSON.stringify(prev) !== JSON.stringify(snap);
  if (changed) watch.lastChangeAt = at;
  // 11. 数据长时间不更新（还没到港时才提醒）
  const stage = shipmentStage(snap);
  if (!changed && watch.lastChangeAt && now - ms(watch.lastChangeAt) > 3 * DAY && (STAGE_INDEX[stage] ?? -1) < STAGE_INDEX.ARRIVED) {
    list.push(report('warn', 'exception', 'stale:' + watch.lastChangeAt, `${watch.bill} 已 ${hoursText((now - ms(watch.lastChangeAt)) / HOUR)} 没有新动态`,
      `最后一次变化在 ${fmt(watch.lastChangeAt)}，当前进度 ${stage ? stageLabel(stage) : '无箱动态'}。`, ['到船司网站人工核对一次', '确认数据源是否还在更新这票']));
  }
  watch.snapshot = snap;
  watch.stage = stage;
  if (stage === 'EMPTY_RETURN' && watch.status === 'active') {
    watch.status = 'done';
    list.push(report('info', 'done', 'done', `${watch.bill} 全部完成`, '所有箱子都已还空箱，监控自动结束。'));
  }
  addReports(store, watch, list, at);
  return store.reports.length - before;
}

export function newWatch({bill, customer, note, cutoff, by}, now = Date.now()) {
  const value = text(bill).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9./-]{3,63}$/.test(value)) throw Error('请输入完整提单号（4 至 64 位字母、数字或 . / -）。');
  const cut = cutoff ? time(cutoff) : '';
  if (cutoff && !cut) throw Error('截关时间格式无效');
  return {id: randomUUID(), bill: value, customer: text(customer).slice(0, 60), note: text(note).slice(0, 200), cutoff: cut,
    by: text(by), createdAt: new Date(now).toISOString(), status: 'active', alerted: [], failures: 0};
}

// 给页面的精简视图
export function publicWatch(watch, reports, quoteViewer) {
  const snap = watch.snapshot;
  const mine = reports.filter(r => r.watchId === watch.id);
  return {
    ...(quoteViewer && watch.by === quoteViewer && watch.shipmentId ? {shipmentId: watch.shipmentId} : {}),
    id: watch.id, bill: watch.bill, customer: watch.customer, note: watch.note, cutoff: snap?.cutoff || watch.cutoff,
    status: watch.status, createdAt: watch.createdAt, by: watch.by, lastCheckAt: watch.lastCheckAt, lastChangeAt: watch.lastChangeAt,
    stage: watch.stage || '', stageLabel: watch.stage ? stageLabel(watch.stage) : '',
    pendingHolds: (snap?.holds || []).filter(h => !h.cleared).map(h => h.type),
    vessel: snap?.vessel || '', voyage: snap?.voyage || '', loadingPort: snap?.loadingPort || '', dischargePort: snap?.dischargePort || '',
    transshipments: (snap?.transshipments || []).map(t => ({port: t.port, ata: t.ata, atd: t.atd})),
    etd: snap?.etd || '', eta: snap?.eta || '', atd: snap?.atd || '', ata: snap?.ata || '',
    containers: (snap?.containers || []).map(b => ({number: b.number, type: b.type, stage: b.stage, stageLabel: b.stage ? stageLabel(b.stage) : '',
      events: b.events.map(e => ({...e, label: stageLabel(e.code)}))})),
    alerts: mine.filter(r => r.kind === 'exception' && !r.read).length,
  };
}
