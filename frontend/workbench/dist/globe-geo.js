// 首页地球用的地理计算：港口坐标、海上航道、航线和货箱当前位置。不依赖页面，可单独测试。
// 航道是手工挑的几十个海上节点（马六甲、苏伊士、巴拿马、好望角等），只求航线别穿过大陆，不是精确航海图。
import {LAND, LAKES, CHINA_BORDER, CHINA_COAST, CHINA_ISLANDS} from './world-land.js';

export const D = Math.PI / 180;

// 港口：名称（含常见别名）→ [经度, 纬度]
const PORT_LIST = [
  [['上海', '洋山', 'SHANGHAI'], 121.9, 30.6], [['宁波', '北仑', 'NINGBO'], 121.9, 29.9], [['深圳', '盐田', '蛇口', 'SHENZHEN', 'YANTIAN'], 114.3, 22.6],
  [['广州', '南沙', 'GUANGZHOU', 'NANSHA'], 113.6, 22.7], [['香港', 'HONG KONG'], 114.2, 22.3], [['青岛', 'QINGDAO'], 120.3, 36.0],
  [['天津', 'TIANJIN', 'XINGANG'], 117.8, 39.0], [['大连', 'DALIAN'], 121.6, 38.9], [['厦门', 'XIAMEN'], 118.1, 24.5], [['福州', 'FUZHOU'], 119.6, 26.0],
  [['连云港', 'LIANYUNGANG'], 119.4, 34.7], [['高雄', 'KAOHSIUNG'], 120.3, 22.6], [['基隆', 'KEELUNG'], 121.7, 25.1],
  [['釜山', 'BUSAN'], 129.0, 35.1], [['东京', 'TOKYO'], 139.8, 35.6], [['横滨', 'YOKOHAMA'], 139.6, 35.4], [['大阪', '神户', 'OSAKA', 'KOBE'], 135.2, 34.6],
  [['新加坡', 'SINGAPORE'], 103.8, 1.26], [['巴生', 'PORT KLANG', 'KLANG'], 101.4, 3.0], [['丹戎帕拉帕斯', 'TANJUNG PELEPAS'], 103.5, 1.36],
  [['胡志明', 'HO CHI MINH', 'CAT LAI'], 106.8, 10.7], [['海防', 'HAIPHONG'], 106.7, 20.8], [['林查班', '曼谷', 'LAEM CHABANG', 'BANGKOK'], 100.9, 13.1],
  [['雅加达', 'JAKARTA'], 106.9, -6.1], [['马尼拉', 'MANILA'], 120.9, 14.6], [['科伦坡', 'COLOMBO'], 79.8, 6.9],
  [['那瓦舍瓦', '孟买', 'NHAVA SHEVA', 'MUMBAI'], 72.9, 18.9], [['蒙德拉', 'MUNDRA'], 69.7, 22.8], [['卡拉奇', 'KARACHI'], 66.9, 24.8],
  [['杰贝阿里', '迪拜', 'JEBEL ALI', 'DUBAI'], 55.0, 25.0], [['达曼', 'DAMMAM'], 50.2, 26.5], [['吉达', 'JEDDAH'], 39.1, 21.5],
  [['塞得港', 'PORT SAID'], 32.3, 31.3], [['比雷埃夫斯', 'PIRAEUS'], 23.6, 37.9], [['伊斯坦布尔', 'ISTANBUL'], 28.9, 41.0],
  [['热那亚', 'GENOA'], 8.9, 44.4], [['焦亚陶罗', 'GIOIA TAURO'], 15.9, 38.4], [['巴塞罗那', 'BARCELONA'], 2.2, 41.3], [['瓦伦西亚', 'VALENCIA'], -0.3, 39.4],
  [['阿尔赫西拉斯', 'ALGECIRAS'], -5.4, 36.1], [['丹吉尔', 'TANGER'], -5.5, 35.9],
  [['鹿特丹', 'ROTTERDAM'], 4.0, 51.95], [['安特卫普', 'ANTWERP'], 4.3, 51.3], [['汉堡', 'HAMBURG'], 9.9, 53.5], [['不来梅', 'BREMERHAVEN', 'BREMEN'], 8.6, 53.5],
  [['费利克斯托', 'FELIXSTOWE'], 1.3, 51.95], [['南安普顿', 'SOUTHAMPTON'], -1.4, 50.9], [['勒阿弗尔', 'LE HAVRE'], 0.1, 49.5],
  [['格但斯克', 'GDANSK'], 18.7, 54.4], [['哥德堡', 'GOTHENBURG'], 11.9, 57.7], [['圣彼得堡', 'ST PETERSBURG'], 30.2, 59.9],
  [['洛杉矶', 'LOS ANGELES'], -118.3, 33.7], [['长滩', 'LONG BEACH'], -118.2, 33.75], [['奥克兰', 'OAKLAND'], -122.3, 37.8],
  [['西雅图', 'SEATTLE'], -122.4, 47.6], [['塔科马', 'TACOMA'], -122.4, 47.3], [['温哥华', 'VANCOUVER'], -123.1, 49.3], [['鲁珀特王子港', 'PRINCE RUPERT'], -130.3, 54.3],
  [['纽约', '纽瓦克', 'NEW YORK', 'NEWARK'], -74.1, 40.6], [['萨凡纳', 'SAVANNAH'], -81.1, 32.1], [['查尔斯顿', 'CHARLESTON'], -79.9, 32.8],
  [['诺福克', 'NORFOLK'], -76.3, 36.9], [['休斯顿', 'HOUSTON'], -95.0, 29.7], [['迈阿密', 'MIAMI'], -80.2, 25.8], [['蒙特利尔', 'MONTREAL'], -73.5, 45.5],
  [['曼萨尼约', 'MANZANILLO'], -104.3, 19.1], [['科隆', 'COLON', 'BALBOA', '巴拿马'], -79.9, 9.35], [['卡塔赫纳', 'CARTAGENA'], -75.5, 10.4],
  [['卡亚俄', 'CALLAO'], -77.2, -12.05], [['圣安东尼奥', 'SAN ANTONIO'], -71.6, -33.6], [['瓜亚基尔', 'GUAYAQUIL'], -79.9, -2.2],
  [['桑托斯', 'SANTOS'], -46.3, -23.95], [['巴拉那瓜', 'PARANAGUA'], -48.5, -25.5], [['里约', 'RIO DE JANEIRO'], -43.2, -22.9],
  [['布宜诺斯艾利斯', 'BUENOS AIRES'], -58.4, -34.6], [['蒙得维的亚', 'MONTEVIDEO'], -56.2, -34.9],
  [['德班', 'DURBAN'], 31.0, -29.9], [['开普敦', 'CAPE TOWN'], 18.4, -33.9], [['蒙巴萨', 'MOMBASA'], 39.7, -4.05], [['吉布提', 'DJIBOUTI'], 43.1, 11.6],
  [['拉各斯', 'LAGOS', 'APAPA'], 3.4, 6.4], [['特马', 'TEMA'], 0.0, 5.6], [['达喀尔', 'DAKAR'], -17.4, 14.7], [['卡萨布兰卡', 'CASABLANCA'], -7.6, 33.6],
  [['悉尼', 'SYDNEY'], 151.2, -33.95], [['墨尔本', 'MELBOURNE'], 144.9, -37.8], [['布里斯班', 'BRISBANE'], 153.2, -27.4], [['弗里曼特尔', 'FREMANTLE'], 115.7, -32.05],
  [['新西兰奥克兰', 'AUCKLAND'], 174.8, -36.8],
];
const PORTS = PORT_LIST.flatMap(([names, lon, lat]) => names.map(n => [n.toUpperCase(), [lon, lat], names[0]]))
  .sort((a, b) => b[0].length - a[0].length);   // 长名优先，避免「奥克兰」误配

// 「宁波北仑码头（演示）」「Ningbo, CN」都能认出来；认不出来返回 null
export function findPort(text) {
  const s = String(text || '').replace(/[（(][^）)]*[）)]/g, '').trim().toUpperCase();
  if (!s) return null;
  for (const [name, at, label] of PORTS) if (s.includes(name)) return {name: label, lon: at[0], lat: at[1]};
  return null;
}

// 海上航道节点和连线
export const NODES = {
  ECS: [124, 30], YEL: [123, 36], SDE: [123, 37.6], BOH: [121.3, 38.6], BOW: [119.3, 38.6], KR: [128.5, 33.2], KYU: [130.5, 30.3], JP: [139, 33], NP1: [165, 40], NP2: [-165, 44], USW: [-126, 36], NWP: [-128, 48], JDF: [-124.9, 48.45],
  TWN: [119.5, 23.5], HKS: [114.5, 21.6], SCS: [114, 14], SG: [104.3, 1.2], SGW: [103, 1.2], MLC: [101.2, 2.3], MLN: [98.5, 4.5], MAL: [96.5, 6], BOB: [88, 8], SL: [80.5, 5],
  ARS: [63, 14], OMN: [61, 22.5], GOO: [58.5, 24.8], HOR: [56.5, 26.2], GULF: [53, 26.5],
  BAM: [43.4, 12.4], RED: [38.5, 20], SUEZ: [32.8, 29.8], GSZ: [34.2, 27.6], PSD: [32.5, 31.6], MEDE: [27, 34], MEDC: [15, 37], MEDW: [3, 38], ALB: [-2, 36.2], GIB: [-5.75, 35.9],
  CSV: [-9.8, 36.6], PTW: [-10.3, 39.5], FIN: [-10, 43], USH: [-6, 48.4], ENG: [-2, 49.8], DOV: [1.5, 51], NS: [3.5, 53], SKA: [8.8, 57.9], KAT: [11.3, 57.7],
  BAL: [11.9, 55.5], BAW: [14.5, 54.8], BAE: [19.5, 55.8], GOT: [20.5, 58], GOF: [24, 59.7], CAN: [-17, 28], WAF: [-20, 10], LIB: [-12, 4], GUI: [2, 3], SAT: [-28, -12], BRS: [-42, -26], PLA: [-54, -36],
  CAPE: [19, -36.5], AGU: [26, -35], DUR: [32, -30.5], MOZ: [38, -24], MCH: [41, -17], NMC: [44, -11], MDN: [50, -10.5], MDS: [45, -30], MDE: [55, -20],
  EAF: [45, -3], SOM: [52, 3], GUA: [52.5, 12.3], ATL: [-40, 40], USE: [-72, 36], FLO: [-79, 26], FKS: [-82, 24.2], GOM: [-90, 25], YUC: [-85.8, 21.2], ELB: [8.3, 54],
  BAH: [-75, 25], TRK: [-70.5, 21.3], MONA: [-67.6, 18.5], CAR: [-75, 15], CLN: [-79.9, 9.8], PAN: [-79.7, 9], PAC: [-80, 7], PACE: [-95, 10], MEXW: [-108, 18],
  GYE: [-81.5, -1], PERU: [-81.5, -9], CHL: [-74, -30], TRI: [-60, 12.5], BRN: [-47, 3], NEB: [-33, -5],
  MAK: [118.3, -4.5], FLS: [120, -7.5], JAV: [109, -5.2], SUN: [105.4, -6.2], JVS: [104.2, -8], TIM: [125, -11], TOR: [142, -10.5], CYK: [144, -10.2],
  COR: [155, -22], AUSE: [152, -36], BAS: [148.5, -39.6], BSW: [143, -39.5], PPH: [144.62, -39.05], AUSS: [138, -38], GAB: [128, -36], CLE: [115, -36], AUSW: [113, -30],
  TAS: [165, -38], PHL: [127.5, 10], BIS: [150, -2], SOL: [155, -8],
};
// 带 * 的是运河段（巴拿马、苏伊士），航线可以穿过陆地
const EDGES = 'YEL-SDE SDE-BOH BOH-BOW BAL-BAW BAW-BAE BAE-GOT GOT-GOF NWP-JDF BSW-PPH BAS-PPH ECS-YEL YEL-KR ECS-KR KR-KYU ECS-KYU KYU-JP JP-NP1 NP1-NP2 NP2-USW NP2-NWP NWP-USW ECS-TWN TWN-HKS HKS-SCS TWN-SCS SCS-SG SG-SGW SGW-MLC MLC-MLN MLN-MAL ' +
  'MAL-BOB BOB-SL SL-ARS ARS-OMN OMN-GOO GOO-HOR HOR-GULF ARS-BAM BAM-RED RED-GSZ GSZ-SUEZ SUEZ-PSD* PSD-MEDE MEDE-MEDC MEDC-MEDW MEDW-ALB ALB-GIB ' +
  'GIB-CSV CSV-PTW PTW-FIN FIN-USH USH-ENG ENG-DOV DOV-NS NS-SKA SKA-KAT KAT-BAL GIB-CAN CAN-WAF WAF-LIB LIB-GUI GUI-SAT WAF-SAT SAT-BRS BRS-PLA ' +
  'GUI-CAPE SAT-CAPE CAPE-AGU AGU-DUR DUR-MOZ MOZ-MCH MCH-NMC NMC-EAF NMC-MDN MDN-SL CAPE-MDS MDS-MDE MDE-SL MDE-MDN EAF-SOM SOM-GUA GUA-BAM EAF-ARS ' +
  'FIN-ATL ATL-USE USE-FLO FLO-FKS FKS-GOM GOM-YUC YUC-CAR NS-ELB FLO-BAH BAH-TRK TRK-MONA MONA-CAR CAR-CLN CLN-PAN* PAN-PAC* PAC-PACE PACE-MEXW MEXW-USW ' +
  'PAC-GYE GYE-PERU PERU-CHL CAR-TRI TRI-BRN BRN-NEB NEB-SAT CAN-ATL USE-USH SG-JAV JAV-SUN SUN-JVS JVS-AUSW JAV-TIM MAK-FLS FLS-TIM TIM-TOR TOR-CYK ' +
  'CYK-COR COR-AUSE AUSE-BAS BAS-BSW BSW-AUSS AUSS-GAB GAB-CLE CLE-AUSW AUSE-TAS TWN-PHL JP-PHL COR-TAS PHL-BIS BIS-SOL SOL-COR JAV-MAK';
export const CANALS = new Set();
const ADJ = {};
for (const raw of EDGES.split(/\s+/).filter(Boolean)) {
  const pair = raw.replace('*', '');
  const [a, b] = pair.split('-');
  if (raw.endsWith('*')) CANALS.add(pair).add(`${b}-${a}`);
  (ADJ[a] ||= []).push(b); (ADJ[b] ||= []).push(a);
}

export function vec(lon, lat) {
  return [Math.cos(lat * D) * Math.sin(lon * D), Math.sin(lat * D), Math.cos(lat * D) * Math.cos(lon * D)];
}
export function angle(a, b) {   // 两点之间的球面角（弧度）
  const [x1, y1, z1] = vec(a[0], a[1]), [x2, y2, z2] = vec(b[0], b[1]);
  return Math.acos(Math.max(-1, Math.min(1, x1 * x2 + y1 * y2 + z1 * z2)));
}
function nearest(point) {
  let best = null, dist = Infinity;
  for (const [key, at] of Object.entries(NODES)) { const d = angle(point, at); if (d < dist) { dist = d; best = key; } }
  return best;
}

// 两港之间的海上航线（经纬度点列）。近海港口直接相连，远的走航道节点。
export function seaRoute(a, b) {
  const A = [a.lon, a.lat], B = [b.lon, b.lat];
  // 港口直连：一条不碰陆地的大圆线就直接用
  if (angle(A, B) < 30 * D && clear(A, B, true, true)) return [A, B];
  // 港口接入航道：只连那些从港口出发一路在海上的节点（港口本身在岸边，离港 1° 以内不算）
  const reach = P => {
    const list = Object.keys(NODES).filter(k => angle(P, NODES[k]) < 25 * D && clear(P, NODES[k], true, false));
    return list.length ? list : [nearest(P)];
  };
  const fromA = reach(A), toB = new Set(reach(B));
  const dist = {}, prev = {}, done = new Set();
  for (const k of fromA) dist[k] = angle(A, NODES[k]);
  let best = null, bestCost = Infinity;
  while (true) {
    let u = null;
    for (const k in dist) if (!done.has(k) && (u === null || dist[k] < dist[u])) u = k;
    if (u === null || dist[u] >= bestCost) break;
    done.add(u);
    if (toB.has(u)) { const c = dist[u] + angle(NODES[u], B); if (c < bestCost) { bestCost = c; best = u; } }
    for (const v of ADJ[u] || []) {
      const d = dist[u] + angle(NODES[u], NODES[v]);
      if (dist[v] === undefined || d < dist[v]) { dist[v] = d; prev[v] = u; }
    }
  }
  if (best === null) return [A, B];
  const path = [best];
  while (prev[path[0]] !== undefined) path.unshift(prev[path[0]]);
  return [A, ...path.map(k => NODES[k]), B];
}

// 两点之间的大圆线是否都在海上。港口在岸边，手绘海岸线又粗，港口那一端 1° 以内不查
const CLEAR = new Map();
function clear(P, Q, portP, portQ) {
  const key = P.join() + '|' + Q.join() + portP + portQ;
  if (CLEAR.has(key)) return CLEAR.get(key);
  const n = Math.max(2, Math.ceil(angle(P, Q) / (.02 * D)));   // 每 0.02° 查一个点，窄海峡也漏不掉
  let ok = true;
  for (let k = 1; k < n && ok; k++) {
    const p = slerp(P, Q, k / n);
    if ((portP && angle(p, P) < D) || (portQ && angle(p, Q) < D)) continue;
    if (land(p[0], p[1])) ok = false;
  }
  CLEAR.set(key, ok);
  return ok;
}

// 整票航线：起运港 → 中转港… → 卸货港。返回 {points, stops, marks, tsMarks, length}：
// marks 是每个港口在航线上的长度位置；tsMarks 和 watch.transshipments 一一对应，认不出的中转港是 null
export function shipmentRoute(watch) {
  const ts = (watch.transshipments || []).map(t => findPort(t.port));
  const first = findPort(watch.loadingPort), last = findPort(watch.dischargePort);
  if (!first || !last) return null;
  const known = [first, ...ts.filter(Boolean), last];
  const points = [];
  const marks = [0];
  let length = 0;
  for (let i = 0; i + 1 < known.length; i++) {
    const leg = seaRoute(known[i], known[i + 1]);
    for (let j = i ? 1 : 0; j < leg.length; j++) {
      if (points.length) length += angle(points[points.length - 1], leg[j]);
      points.push(leg[j]);
    }
    marks.push(length);
  }
  let k = 0;
  const tsMarks = ts.map(p => (p ? marks[++k] : null));
  return {points, stops: known, marks, tsMarks, length};
}

// 沿航线走到 s（0..length）处的经纬度
export function pointAt(route, s) {
  const pts = route.points;
  let left = Math.max(0, Math.min(route.length, s));
  for (let i = 0; i + 1 < pts.length; i++) {
    const seg = angle(pts[i], pts[i + 1]);
    if (left <= seg || i + 2 === pts.length) return slerp(pts[i], pts[i + 1], seg ? Math.min(1, left / seg) : 0);
    left -= seg;
  }
  return pts[0];
}
export function slerp(a, b, t) {
  const va = vec(a[0], a[1]), vb = vec(b[0], b[1]);
  const w = Math.acos(Math.max(-1, Math.min(1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2])));
  if (w < 1e-9) return a;
  const s = Math.sin(w), k1 = Math.sin((1 - t) * w) / s, k2 = Math.sin(t * w) / s;
  const v = [va[0] * k1 + vb[0] * k2, va[1] * k1 + vb[1] * k2, va[2] * k1 + vb[2] * k2];
  return [Math.atan2(v[0], v[2]) / D, Math.asin(Math.max(-1, Math.min(1, v[1]))) / D];
}

const ORDER = ['EMPTY_PICKUP', 'GATE_IN', 'CUSTOMS_RELEASE', 'LOADED', 'DEPARTED', 'TS_ARRIVED', 'TS_DEPARTED', 'ARRIVED', 'DISCHARGED', 'AVAILABLE', 'PICKED_UP', 'EMPTY_RETURN'];
const at = code => ORDER.indexOf(code);

// 货箱现在走到航线上的哪里（0..1）；定不了位置时返回 null（界面上标「位置待核」）。
// 没开船在起运港；到港后在卸货港；停在某个中转港（已到、还没开）就画在那个港；
// 航行中按 实际开船 → 预计到港 的时间比例估算，但不越过下一个还没到的中转港，也不退回最后一个已开的中转港之前。
// 缺开船或到港时间时不估算。
export function progressOf(watch, route, now = Date.now()) {
  const stage = at(watch.stage);
  if (stage < at('DEPARTED')) return 0;
  if (stage >= at('ARRIVED')) return 1;
  const ts = (watch.transshipments || []).map((t, i) => ({ata: t.ata, atd: t.atd, mark: route.tsMarks?.[i] ?? null}));
  // 二程已开、但中转记录没写开船时间：把第一个没开的中转港当作已开
  if (stage >= at('TS_DEPARTED') && ts.length && !ts.some(t => t.atd)) ts[0] = {...ts[0], ata: ts[0].ata || 'x', atd: 'x'};
  let here = null;
  for (const t of ts) if (t.ata && !t.atd) here = t;
  if (!here && stage === at('TS_ARRIVED')) here = ts.find(t => !t.atd) || null;
  if (here) return here.mark === null ? null : here.mark / route.length;
  let lo = 0, hi = 1;
  for (const t of ts) {
    if (t.mark === null) continue;
    if (t.atd) lo = Math.max(lo, t.mark / route.length); else hi = Math.min(hi, t.mark / route.length);
  }
  const start = Date.parse(watch.atd), end = Date.parse(watch.eta);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const f = Math.max(.03, Math.min(.97, (now - start) / (end - start)));
  // 离两端港口各留一点边距，两港很近时边距按间距缩小，货箱始终落在两港之间（FP-04 #1361 ①）
  const pad = Math.min(.02, (hi - lo) / 4);
  return Math.max(lo + pad, Math.min(hi - pad, f));
}

// 陆地判断：落在手绘海岸线多边形里、又不在黑海 / 里海里；南纬 68° 以南算南极洲
const box = poly => { let a = 180, b = -180, c = 90, d = -90; for (const [x, y] of poly) { a = Math.min(a, x); b = Math.max(b, x); c = Math.min(c, y); d = Math.max(d, y); } return [a, b, c, d]; };
const LAND_BOX = LAND.map(p => [p, box(p)]), LAKE_BOX = LAKES.map(p => [p, box(p)]);
function inside(poly, lon, lat) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}
const within = (list, lon, lat) => list.some(([p, [a, b, c, d]]) => lon >= a && lon <= b && lat >= c && lat <= d && inside(p, lon, lat));
export function land(lon, lat) {
  if (lat < -68) return true;
  lon = ((lon + 540) % 360) - 180;
  return within(LAND_BOX, lon, lat) && !within(LAKE_BOX, lon, lat);
}

// 是否在中国境内（大陆国境线 + 海岸线围成的范围，加台湾、海南）
const CHINA = [...CHINA_BORDER, ...CHINA_COAST.slice(1, -1)];
const CHINA_BOX = [[CHINA, box(CHINA)], ...CHINA_ISLANDS.map(p => [p, box(p)])];
export function inChina(lon, lat) {
  return within(CHINA_BOX, ((lon + 540) % 360) - 180, lat);
}


// 屏幕上的标签排布（FP-04 #1371：近港时港名和货箱编号叠在一起）
// boxes：货箱 [{x, y, w}]，w 是编号文字宽度；ports：港口 [{x, y, w, key, important}]。
// 货箱编号一定画：先试右侧、左侧，再往下错开（用引线连回货箱），都挡住时退回右侧。
// 港名只在不挡货箱点、货箱编号和别的港名时画：依次试右上、左上、右下、左下，都不行就不画，点开货箱详情里仍能看到。
// 同一个港口出现在几条航线上时只画一次。返回的 y 是文字基线，x 是文字左端。
// width：画布宽度。给了就不把文字摆到画布左右边外（手机上画布窄，编号会被截断）；货箱编号实在摆不下时贴着边缘画。
export function placeLabels(boxes, ports, width = Infinity) {
  const fits = (x, w) => x >= 2 && x + w <= width - 2;
  const clampX = (x, w) => Math.max(2, Math.min(x, width - 2 - w));
  const taken = [];
  const hit = r => taken.some(t => r[0] < t[0] + t[2] && t[0] < r[0] + r[2] && r[1] < t[1] + t[3] && t[1] < r[1] + r[3]);
  for (const b of boxes) taken.push([b.x - 9, b.y - 9, 18, 18]);
  for (const p of ports) taken.push([p.x - 4, p.y - 4, 8, 8]);
  const box = boxes.map(b => {
    const tries = [[b.x + 10, b.y + 4], [b.x - 10 - b.w, b.y + 4]];
    for (let k = 1; k <= 4; k++) tries.push([b.x + 10, b.y + 4 + 15 * k], [b.x - 10 - b.w, b.y + 4 + 15 * k]);
    const at = tries.find(([x, y]) => fits(x, b.w) && !hit([x - 2, y - 11, b.w + 4, 15]))
      || tries.map(([x, y]) => [clampX(x, b.w), y]).find(([x, y]) => !hit([x - 2, y - 11, b.w + 4, 15]))
      || [clampX(tries[0][0], b.w), tries[0][1]];
    taken.push([at[0] - 2, at[1] - 11, b.w + 4, 15]);
    return {x: at[0], y: at[1], leader: at[1] !== b.y + 4};
  });
  const seen = new Set();
  const order = ports.map((p, i) => i).sort((a, b) => (ports[b].important ? 1 : 0) - (ports[a].important ? 1 : 0));
  const port = ports.map(() => null);
  for (const i of order) {
    const p = ports[i];
    if (seen.has(p.key)) continue;
    const at = [[p.x + 7, p.y - 6], [p.x - 7 - p.w, p.y - 6], [p.x + 7, p.y + 14], [p.x - 7 - p.w, p.y + 14]]
      .find(([x, y]) => fits(x, p.w) && !hit([x - 2, y - 10, p.w + 4, 13]));
    if (!at) continue;
    seen.add(p.key);
    taken.push([at[0] - 2, at[1] - 10, p.w + 4, 13]);
    port[i] = {x: at[0], y: at[1]};
  }
  return {box, port};
}
