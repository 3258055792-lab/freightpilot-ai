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
const NODES = {
  ECS: [124, 30], YEL: [123, 36], KR: [129, 33.5], JP: [139, 33], NP1: [165, 40], NP2: [-165, 44], USW: [-126, 36], NWP: [-128, 48],
  TWN: [119.5, 23.5], SCS: [114, 14], SG: [104.3, 1.2], MAL: [97, 6], BOB: [88, 8], SL: [80.5, 5], ARS: [63, 14], HOR: [57, 25.5],
  BAM: [43.4, 12.4], RED: [38.5, 20], SUEZ: [32.5, 30.5], MEDE: [27, 34], MEDC: [15, 36.5], MEDW: [3, 38], GIB: [-6, 36], FIN: [-10, 43],
  ENG: [-2, 49.8], NS: [3.5, 53], BAL: [12, 56], CAN: [-17, 28], WAF: [-20, 10], GUI: [2, 3], SAT: [-28, -12], BRS: [-42, -26], PLA: [-54, -36],
  CAPE: [19, -36.5], MOZ: [38, -24], MDG: [52, -15], EAF: [45, -3], ATL: [-40, 40], USE: [-72, 36], FLO: [-79, 26], GOM: [-90, 25],
  CAR: [-75, 15], PAN: [-79.7, 9], PACE: [-95, 10], MEXW: [-108, 18], PERU: [-80, -8], CHL: [-74, -30],
  MAK: [118, -3], JAV: [110, -5], TIM: [125, -11], TOR: [142, -10.5], COR: [155, -22], AUSE: [152, -36], AUSS: [138, -38], AUSW: [113, -30],
  TAS: [165, -38], PHL: [127.5, 10],
};
const EDGES = 'ECS-YEL YEL-KR ECS-KR KR-JP ECS-JP JP-NP1 NP1-NP2 NP2-USW NP2-NWP NWP-USW ECS-TWN TWN-SCS SCS-SG SG-MAL MAL-BOB BOB-SL SL-ARS ARS-HOR ' +
  'ARS-BAM BAM-RED RED-SUEZ SUEZ-MEDE MEDE-MEDC MEDC-MEDW MEDW-GIB GIB-FIN FIN-ENG ENG-NS NS-BAL GIB-CAN CAN-WAF WAF-GUI GUI-SAT WAF-SAT SAT-BRS BRS-PLA ' +
  'GUI-CAPE SAT-CAPE CAPE-MOZ MOZ-MDG MDG-SL MDG-EAF EAF-BAM EAF-ARS FIN-ATL ATL-USE USE-FLO FLO-GOM FLO-CAR GOM-CAR CAR-PAN PAN-PACE PACE-MEXW MEXW-USW ' +
  'PAN-PERU PERU-CHL CAR-SAT CAN-ATL USE-ENG SG-JAV JAV-TIM PHL-MAK MAK-TIM TIM-TOR TOR-COR COR-AUSE AUSE-AUSS AUSS-AUSW AUSW-JAV AUSE-TAS ' +
  'JAV-AUSW TWN-PHL JP-PHL COR-TAS PHL-TOR';
const ADJ = {};
for (const pair of EDGES.split(/\s+/).filter(Boolean)) {
  const [a, b] = pair.split('-');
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
function shortest(from, to) {   // Dijkstra，节点不多，直接线性找最小
  const dist = {[from]: 0}, prev = {}, done = new Set();
  while (true) {
    let u = null;
    for (const k in dist) if (!done.has(k) && (u === null || dist[k] < dist[u])) u = k;
    if (u === null || u === to) break;
    done.add(u);
    for (const v of ADJ[u] || []) {
      const d = dist[u] + angle(NODES[u], NODES[v]);
      if (dist[v] === undefined || d < dist[v]) { dist[v] = d; prev[v] = u; }
    }
  }
  if (dist[to] === undefined) return [];
  const path = [to];
  while (path[0] !== from) path.unshift(prev[path[0]]);
  return path;
}

// 两港之间的海上航线（经纬度点列）。近海港口直接相连，远的走航道节点。
export function seaRoute(a, b) {
  const A = [a.lon, a.lat], B = [b.lon, b.lat];
  if (angle(A, B) < 6 * D) return [A, B];
  const na = nearest(A), nb = nearest(B);
  const mid = na === nb ? [na] : shortest(na, nb);
  const pts = [A, ...mid.map(k => NODES[k]), B];
  // 去掉让航线绕回头的第一个 / 最后一个节点（港口本身已经在节点前面）
  const tidy = pts.filter((p, i) => i === 0 || i === pts.length - 1 || angle(pts[i - 1], p) > 0.2 * D);
  return tidy;
}

// 整票航线：起运港 → 中转港… → 卸货港。返回 {points, legs:[{from,to,start,end}], length}；start/end 是航线上的长度位置
export function shipmentRoute(watch) {
  const stops = [findPort(watch.loadingPort), ...(watch.transshipments || []).map(t => findPort(t.port)), findPort(watch.dischargePort)];
  if (!stops[0] || !stops[stops.length - 1]) return null;
  const known = stops.filter(Boolean);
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
  return {points, stops: known, marks, length};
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

// 货箱现在走到航线上的哪里（0..1）。没开船在起运港；到港后在卸货港；
// 中转到港还没二程开船，停在中转港；航行中按 实际开船 → 预计到港 的时间比例估算。
export function progressOf(watch, route, now = Date.now()) {
  const stage = at(watch.stage);
  if (stage < at('DEPARTED')) return 0;
  if (stage >= at('ARRIVED')) return 1;
  const tsMark = route.marks.length > 2 ? route.marks[1] / route.length : null;
  if (tsMark !== null && stage === at('TS_ARRIVED')) return tsMark;
  const start = Date.parse(watch.atd), end = Date.parse(watch.eta);
  let f = Number.isFinite(start) && Number.isFinite(end) && end > start ? (now - start) / (end - start) : 0.5;
  f = Math.max(0.03, Math.min(0.97, f));
  if (tsMark !== null) f = stage >= at('TS_DEPARTED') ? Math.max(f, tsMark + 0.02) : Math.min(f, tsMark - 0.02);
  return Math.max(0, Math.min(1, f));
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

