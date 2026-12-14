// Fixed test container only. Keep provider responses, account data and tokens off the page.
import {readFile} from 'node:fs/promises';
import {makeTestClient,isTestKey} from './haulsense-client.mjs';
import {replayTracking} from './haulsense-replay.mjs';
import {exceptionReports, snapshotOf} from './shipment-watch.mjs';

const sample = 'TSTU1234568';
const ports = {CNSHA: '上海', SGSIN: '新加坡', INNSA: '那瓦舍瓦'};
const labels = {
  gate_in:'重箱进场', loaded:'装船', vessel_departed:'开航', vessel_arrived:'抵港',
  transshipment_discharged:'中转卸船', transshipment_loaded:'中转装船', discharged:'卸船',
  customs_released:'海关放行', gate_out:'出闸', empty_returned:'还空箱', delivered:'交付',
  empty_pickup:'提空箱', transshipment_delay:'中转延误', customs_hold:'海关查验',
};
const text = s => typeof s === 'string' ? s.slice(0, 75) : '';
const time = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT.+(Z|[+-]\d\d:\d\d)$/.test(s) &&
  Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : '';
const port = p => ({name: Object.hasOwn(ports, p?.unlocode) ? ports[p.unlocode] : text(p?.name), code:text(p?.unlocode)});
const format = s => new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', month:'long', day:'numeric',
  hour:'2-digit', minute:'2-digit', hourCycle:'h23'}).format(new Date(s));

export function oceanSnapshot(t) {
  const state = t?.lifecycle?.state;
  if (t?.livemode !== false || t.mode !== 'ocean' || t.identifier?.number !== sample ||
      t.identifier.type !== 'container' || !['pending','active','completed','expired','stopped','not_found'].includes(state))
    throw Error('测试航程标识或状态不符合预期。');
  const base = {state, number:sample, asOf:time(t.updated_at)};
  if (!['active','completed'].includes(state)) return base;
  const origin = port(t.route?.port_of_loading?.location);
  const dest = port(t.route?.port_of_discharge?.location);
  const stops = Array.isArray(t.route?.transshipments) ? t.route.transshipments.map(p=>port(p?.location)) : [];
  const box = t.containers?.find?.(c=>c?.number===sample);
  const events = [];
  for (const e of Array.isArray(t.events) ? t.events : []) {
    if (!e || (e.tracking_id && e.tracking_id !== t.id) || (e.container_number && e.container_number !== sample)
        || !['actual','estimated','predicted','planned'].includes(e.classifier) || !time(e.occurred_at)) continue;
    events.push({code:text(e.code), label:Object.hasOwn(labels,e.code)?labels[e.code]:text(e.code), place:port(e.location),
      at:time(e.occurred_at), actual:e.classifier === 'actual', vessel:text(e.transport?.vessel?.name), voyage:text(e.transport?.voyage)});
  }
  if (!events.length) {
    for (const [code,m] of Object.entries(box?.milestones ?? {})) {
      if (Object.hasOwn(labels,code) && time(m?.actual))
        events.push({code,label:labels[code], at:time(m.actual), place:port(null), actual:true});
    }
  }
  events.sort((a,b)=>a.at.localeCompare(b.at));
  const eta = t.eta?.target === 'port_of_discharge' ? t.eta : {};
  const first = time(eta.initial);
  const best = time(eta.best) || time(eta.estimated) || time(eta.predicted);
  const actual = time(t.route?.port_of_discharge?.arrival?.actual) || time(eta.actual)
    || events.find(e=>e.actual && e.code==='vessel_arrived' && dest.code && e.place.code===dest.code)?.at || '';
  const last = events.filter(e=>e.actual).at(-1);
  const isTerminal = e => ['gate_out','empty_returned','delivered'].includes(e?.code);
  const postArrival = dest.code && events.findLast(e => e.actual && isTerminal(e) && e.place.code === dest.code);
  const portCheck = !postArrival && isTerminal(last)
    ? '“'+last.label+'”记录的港口归属待核实，尚不能据此确认目的港提箱或交付。' : '';
  const unresolved = !actual && last?.code==='vessel_arrived' && !(last.place.code && dest.code);
  const finished = postArrival || state==='completed';
  // Compare the same discharge port against the provider's initial ETA. Do not compare
  // vessel names across legs: a scheduled transshipment is not a roll-over.
  const snap = value => snapshotOf({bill:sample,eta:value});
  const rule = first && best && !actual && !finished && !unresolved ?
    exceptionReports(snap(first),snap(best),Date.now()).find(r=>r.key.startsWith('eta:')) : null;
  const deltaMinutes = first && best ? Math.round((Date.parse(best)-Date.parse(first))/60000) : null;
  const flagged = Array.isArray(t.flags) && t.flags.includes('delayed');
  const risk = !actual && !finished && !unresolved &&
    (deltaMinutes===null ? flagged : deltaMinutes>0 && (Boolean(rule)||flagged));
  const destination = dest.name || '目的港';
  const note = postArrival ? '目的港已有“'+postArrival.label+'”实际记录，请核对后续单据。'
    : finished ? '来源已结束跟踪，请核实最终状态。'
    : unresolved ? '有抵港记录，港口待核实，暂不能确认已到目的港。' : portCheck;
  const arrivalInfo = actual ? '已于北京时间'+format(actual)+'抵达'+destination+'，提货与交付状态请另行核实。'
    : best ? '预计于北京时间'+format(best)+'抵达'+destination+'。' : '预计到港时间仍待确认。';
  const info = portCheck && !finished ? arrivalInfo + portCheck : note || arrivalInfo;
  const draft = '【模拟】您好，箱号 '+sample+'，'+(risk?'船期有延误提示，':'')+info+
    (risk?'我们会核实后续安排，有变化再通知您。':'');
  return {...base, origin, dest, stops, first, best, actual, deltaMinutes, events, risk, draft, note,
    vessel:text(box?.current_vessel?.name), level:rule?.level || 'info', actions:rule?.actions || []};
}

export function makeOceanDemo({key,fetchImpl}={}) {
  const client = makeTestClient({key,fetchImpl});
  return {
    async page({canWatch=true, back=true}={}) {
      const html = await readFile(new URL('../../frontend/workbench/dist/ocean-demo.html',import.meta.url),'utf8');
      const boot = {enabled:canWatch && isTestKey(key), canWatch, back,
        frames:[0,1,2,3,4].map(i=>oceanSnapshot(replayTracking(i)))};
      return html.replace('<!--OCEAN_BOOT-->',()=>JSON.stringify(boot).replaceAll('<','\\u003c'));
    },
    async query(body) {
      if (!body || Object.keys(body).length!==1 || !['start','read'].includes(body.action))
        throw Error('仅允许启动或读取固定测试航程。');
      const raw = await client[body.action]();
      try {return oceanSnapshot(raw);} catch {throw Error('无法核验测试航程，未更新。');}
    },
  };
}
