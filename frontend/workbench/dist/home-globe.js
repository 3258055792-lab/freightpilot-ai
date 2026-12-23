// 首页「在途货箱」地球：画出每票监控中的货箱航线和当前位置，可拖动旋转、点货箱看详情。
// 数据来自货箱监控（/watches）。位置是按 实际开船 → 预计到港 的时间比例估算的，不是船舶 AIS 实时坐标。
import {D, vec, slerp, angle, land, inChina, shipmentRoute, pointAt, progressOf, placeLabels} from './globe-geo.js';
import {CHINA_BORDER, CHINA_COAST, CHINA_ISLANDS, CHINA_SEA_DASHES} from './world-land.js';

const REFRESH_MS = 20000;
const reduceMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const portName = s => String(s || '').replace(/[（(][^）)]*[）)]/g, '').trim();
const fmtDay = iso => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toLocaleDateString('zh-CN', {month: 'numeric', day: 'numeric'}) : '—'; };

// 粒子：斐波那契球面均匀取点。陆地点全留，海面只留少量做底纹。
// 每个点带一个随机相位（浮动、闪烁）和一个入场起点（第一次打开时从四周飞回地球）。
let DOTS = null;
function dots() {
  if (DOTS) return DOTS;
  const N = 30000, ga = Math.PI * (3 - Math.sqrt(5)), out = [];
  for (let i = 0; i < N; i++) {
    const y = 1 - 2 * (i + .5) / N, r = Math.sqrt(1 - y * y), t = ga * i;
    const x = Math.cos(t) * r, z = Math.sin(t) * r;
    const lat = Math.asin(y) / D, lon = Math.atan2(x, z) / D;
    const isLand = land(lon, lat) && lat > -64;
    if (!isLand && (i % 13 || lat < -64)) continue;
    const far = 2.2 + Math.random() * 1.8, a = Math.random() * 7, b = Math.acos(2 * Math.random() - 1);
    out.push({v: [x, y, z], lon, land: isLand, cn: isLand && inChina(lon, lat), phase: Math.random() * 7, seed: Math.random(),
      from: [far * Math.sin(b) * Math.cos(a), far * Math.cos(b), far * Math.sin(b) * Math.sin(a)], delay: Math.random() * .45});
  }
  return (DOTS = out);
}
// 绕地球的一圈微尘
const ORBIT = Array.from({length: 260}, () => ({a: Math.random() * 7, r: 1.12 + Math.random() ** 2 * .45, h: (Math.random() - .5) * .08, speed: .00004 + Math.random() * .00008, s: Math.random()}));
// 发光贴图：中心亮、边缘透明
const SPRITES = new Map();
function sprite(color) {
  if (SPRITES.has(color)) return SPRITES.get(color);
  const c = document.createElement('canvas'); c.width = c.height = 32;
  const g = c.getContext('2d'), gr = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(.18, hexA(color, .95)); gr.addColorStop(.45, hexA(color, .25)); gr.addColorStop(1, hexA(color, 0));
  g.fillStyle = gr; g.fillRect(0, 0, 32, 32);
  SPRITES.set(color, c); return c;
}

// 航线加密：每 1.5° 一个点，画出来是顺滑的大圆弧
function densify(points, step = 1.5) {
  const out = [points[0]];
  for (let i = 0; i + 1 < points.length; i++) {
    const n = Math.max(1, Math.ceil(angle(points[i], points[i + 1]) / (step * D)));
    for (let k = 1; k <= n; k++) out.push(slerp(points[i], points[i + 1], k / n));
  }
  return out;
}

export function describeWatch(watch, now = Date.now()) {
  const route = shipmentRoute(watch);
  if (!route) return {watch, route: null};
  const progress = progressOf(watch, route, now);
  const dense = densify(route.points);
  // 每个加密点在航线上的累计长度，用来把航线分成「已走」和「未走」
  const along = [0];
  for (let i = 1; i < dense.length; i++) along.push(along[i - 1] + angle(dense[i - 1], dense[i]));
  // progress 为 null：缺开船或到港时间，不估算位置，只画航线
  return {watch, route, progress, dense, along, at: progress === null ? null : pointAt(route, progress * route.length), phase: Math.random()};
}

const savedView = {lon: 115, lat: 22, vLon: 0, vLat: 0, zoom: 1, fly: null, lastInput: 0, flown: false, intro: null};

export function mountGlobe(root, {load = loadWatches, now = () => Date.now()} = {}) {
  root.replaceChildren();
  const stage = el('div', 'globe-stage');
  const canvas = el('canvas', 'globe-canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '在途货箱地球：拖动可旋转，点货箱看详情');
  const tip = el('div', 'globe-tip'); tip.hidden = true;
  const hint = el('div', 'globe-hint'); hint.hidden = true;
  const legend = el('div', 'globe-legend');
  legend.append(el('span', 'globe-key done', '已走航段'), el('span', 'globe-key todo', '待走航段'), el('span', 'globe-key alert', '有未读突发'));
  stage.append(canvas, tip, hint, legend);
  const side = el('div', 'globe-side');
  const sideHead = el('div', 'globe-side-head');
  sideHead.append(el('strong', '', '在途货箱'), el('span', 'tiny', '位置按船期估算'));
  const list = el('ol', 'globe-list');
  side.append(sideHead, list);
  root.append(stage, side);

  const ctx = canvas.getContext('2d');
  // 首页会整页重绘：视角存在模块里，重绘后地球停在原来的角度
  const view = savedView;
  view.fly = null; view.vLon = view.vLat = 0;
  let dirty = true;
  const touch = () => { dirty = true; };
  let items = [], selected = null, hover = null, colors = readColors(), W = 0, H = 0, R = 0, dpr = 1, drag = null, raf = 0, last = 0, timer = 0;

  function readColors() {
    const cs = getComputedStyle(document.documentElement), v = n => cs.getPropertyValue(n).trim();
    const night = document.documentElement.dataset.theme === 'night';
    return {night, clay: v('--clay') || '#c6613f', red: v('--red') || '#a8443b', ink: v('--ink') || '#1f1e1b', muted: v('--muted') || '#77756d',
      line: v('--line') || '#e6e3d9', paper: v('--paper') || '#faf9f5', surface: v('--surface') || '#fff'};
  }
  // 换主题重取颜色，换语言重画港名
  const themeWatch = new MutationObserver(() => { colors = readColors(); dirty = true; });
  themeWatch.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme', 'lang']});

  function resize() {
    const box = stage.getBoundingClientRect();
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = Math.max(280, box.width); H = Math.max(300, box.height);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    dirty = true;
  }
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  ro?.observe(stage);
  resize();

  // 经纬度 → 屏幕坐标；z>0 是朝向我们的一面
  let cosL = 1, sinL = 0, cosT = 1, sinT = 0;
  function projectV(vx, vy, vz) {
    const x = vx * cosL - vz * sinL, z = vz * cosL + vx * sinL;
    const y2 = vy * cosT - z * sinT, z2 = vy * sinT + z * cosT;
    return [W / 2 + x * R, H / 2 - y2 * R, z2];
  }
  function project(lon, lat, r = 1) {
    const [x, y, z] = vec(lon, lat);
    return projectV(x * r, y * r, z * r);
  }

  function draw(time) {
    const c = colors;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    R = Math.min(W, H) * .42 * view.zoom;
    const cx = W / 2, cy = H / 2;
    cosL = Math.cos(view.lon * D); sinL = Math.sin(view.lon * D); cosT = Math.cos(view.lat * D); sinT = Math.sin(view.lat * D);
    const glow = c.night ? 'lighter' : 'source-over', calm = reduceMotion();
    // 入场：第一次打开时，粒子从四周飞回地球，约 2.2 秒
    if (!view.intro) view.intro = calm ? -1e9 : time;
    const k = Math.min(1, (time - view.intro) / 2200);
    // 外层大气光晕
    const halo = ctx.createRadialGradient(cx, cy, R * .85, cx, cy, R * 1.45);
    halo.addColorStop(0, hexA(c.clay, (c.night ? .42 : .2) * k)); halo.addColorStop(.35, hexA(c.clay, (c.night ? .12 : .06) * k)); halo.addColorStop(1, hexA(c.clay, 0));
    ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(cx, cy, R * 1.45, 0, 7); ctx.fill();
    orbit(time, false);
    const body = ctx.createRadialGradient(cx - R * .35, cy - R * .4, R * .1, cx, cy, R);
    body.addColorStop(0, c.night ? '#2a1d15' : '#fffdf8'); body.addColorStop(1, c.night ? '#0d0a08' : '#ebe3d4');
    ctx.globalAlpha = k; ctx.fillStyle = body; ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.fill(); ctx.globalAlpha = 1;
    // 边缘的一圈亮边，左上方向迎光
    const rim = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
    rim.addColorStop(0, hexA(c.night ? '#ffb48a' : c.clay, c.night ? .85 : .55)); rim.addColorStop(.5, hexA(c.clay, .15)); rim.addColorStop(1, hexA(c.clay, c.night ? .5 : .3));
    ctx.strokeStyle = rim; ctx.lineWidth = 1.4; ctx.globalAlpha = k; ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.stroke(); ctx.globalAlpha = 1;
    // 经纬网
    ctx.strokeStyle = hexA(c.night ? '#f1ebe0' : c.ink, .06 * k); ctx.lineWidth = .7;
    for (let lon = -180; lon < 180; lon += 30) line(Array.from({length: 61}, (_, i) => [lon, -90 + i * 3]));
    for (let lat = -60; lat <= 60; lat += 30) line(Array.from({length: 121}, (_, i) => [-180 + i * 3, lat]));
    // 粒子：轻轻上下浮动、闪烁；一道扫描光沿经度转过去；少数粒子会从陆地上升起、淡出
    const dot = Math.max(1.2, R / 150), sweep = ((time * .018) % 360) - 180;
    const cnColor = c.night ? '#ffd27a' : '#b4232a', landColor = c.night ? '#f0b48a' : '#a5522f', seaColor = c.night ? '#9c8270' : '#8a7a68', hot = c.night ? '#ffe2c8' : '#c6613f';
    ctx.globalCompositeOperation = glow;
    ctx.fillStyle = landColor;
    const hotDots = [], seaDots = [], cnDots = [];
    for (const d of dots()) {
      let [vx, vy, vz] = d.v;
      const bob = calm ? 1 : 1 + .011 * Math.sin(time * .0011 + d.phase);
      let rise = 0;
      if (d.land && d.seed < .035 && !calm) rise = ((time * .00022 + d.seed * 29) % 1);
      const r = bob + rise * .09;
      vx *= r; vy *= r; vz *= r;
      if (k < 1) {
        const e = easeOut(Math.max(0, Math.min(1, (k - d.delay) / (1 - d.delay))));
        vx = d.from[0] + (vx - d.from[0]) * e; vy = d.from[1] + (vy - d.from[1]) * e; vz = d.from[2] + (vz - d.from[2]) * e;
      }
      const [x, y, z] = projectV(vx, vy, vz);
      const inFront = z > .02 || (k < 1 && Math.hypot(x - cx, y - cy) > R);
      if (!inFront) continue;
      const depth = Math.max(0, Math.min(1, z));
      let dl = Math.abs(d.lon - sweep); if (dl > 180) dl = 360 - dl;
      const lit = !calm && dl < 10 ? (1 - dl / 10) : 0;
      const twinkle = calm ? 1 : .72 + .28 * Math.sin(time * .0028 + d.phase * 5);
      if (d.land) {
        let a = .2 + .7 * depth * twinkle;
        if (rise) a *= (1 - rise);
        a = Math.min(1, a + lit * .55);
        const size = dot * (1 + lit * .6);
        if (lit > .5 || rise > .2) { hotDots.push(x - size / 2, y - size / 2, size, a); continue; }
        if (d.cn) { cnDots.push(x, y, size * 1.25, Math.min(1, a + .15)); continue; }
        ctx.globalAlpha = a; ctx.fillRect(x - size / 2, y - size / 2, size, size);
      } else {
        seaDots.push(x - dot * .4, y - dot * .4, (.1 + .25 * depth) * twinkle + lit * .15);
      }
    }
    // 颜色按组设一次，只改透明度：一万多个点每帧逐个换颜色太慢
    ctx.fillStyle = seaColor;
    for (let i = 0; i < seaDots.length; i += 3) { ctx.globalAlpha = seaDots[i + 2]; ctx.fillRect(seaDots[i], seaDots[i + 1], dot * .8, dot * .8); }
    // 中国境内的粒子：换颜色、略大、做成圆点
    ctx.fillStyle = cnColor;
    for (let i = 0; i < cnDots.length; i += 4) {
      ctx.globalAlpha = cnDots[i + 3]; ctx.beginPath(); ctx.arc(cnDots[i], cnDots[i + 1], cnDots[i + 2] * .55, 0, 7); ctx.fill();
    }
    ctx.fillStyle = hot;
    for (let i = 0; i < hotDots.length; i += 4) { ctx.globalAlpha = hotDots[i + 3]; ctx.fillRect(hotDots[i], hotDots[i + 1], hotDots[i + 2], hotDots[i + 2]); }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    if (k < 1) { orbit(time, true); return; }
    china(time, cnColor, glow);
    // 航线
    const portMarks = [];
    const dash = calm ? 0 : (time / 60) % 20;
    for (const it of items) {
      if (!it.route) continue;
      const alert = it.watch.alerts > 0, base = alert ? c.red : c.clay, picked = it === selected || it === hover;
      const split = (it.progress ?? 0) * it.route.length;
      const done = [], todo = [];
      for (let i = 0; i < it.dense.length; i++) (it.along[i] <= split ? done : todo).push(it.dense[i]);
      if (done.length && it.at) todo.unshift(it.at), done.push(it.at);
      ctx.setLineDash([]);
      ctx.globalCompositeOperation = glow; ctx.lineWidth = picked ? 9 : 6; ctx.strokeStyle = hexA(base, c.night ? .18 : .1); line(done);
      ctx.globalCompositeOperation = 'source-over'; ctx.lineWidth = picked ? 3 : 2; ctx.strokeStyle = hexA(base, .95); line(done);
      ctx.setLineDash([5, 5]); ctx.lineDashOffset = -dash; ctx.lineWidth = picked ? 2 : 1.4; ctx.strokeStyle = hexA(base, picked ? .85 : .55); line(todo);
      ctx.setLineDash([]);
      // 光点从起运港沿已走航段流向货箱
      if (!calm && it.progress > 0 && it.at) {
        const img = sprite(alert ? c.red : (c.night ? '#ff9a66' : c.clay));
        ctx.globalCompositeOperation = glow;
        for (let n = 0; n < 3; n++) {
          const f = ((time * .00018 + n / 3 + it.phase) % 1);
          const [lon, lat] = pointAt(it.route, f * split);
          const [x, y, z] = project(lon, lat);
          if (z <= 0) continue;
          const s2 = 14 + 6 * Math.sin(f * Math.PI);
          ctx.globalAlpha = Math.sin(f * Math.PI); ctx.drawImage(img, x - s2 / 2, y - s2 / 2, s2, s2);
        }
        ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      }
      // 港口
      it.route.stops.forEach((p, i) => {
        const [x, y, z] = project(p.lon, p.lat);
        if (z <= 0) return;
        ctx.fillStyle = c.night ? '#1b1511' : c.surface; ctx.strokeStyle = hexA(base, .9); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(x, y, i === 0 || i === it.route.stops.length - 1 ? 4 : 3, 0, 7); ctx.fill(); ctx.stroke();
        if (picked || items.length <= 4) portMarks.push({x, y, z, text: FPLocale.t(p.name), key: p.name, important: picked || i === 0 || i === it.route.stops.length - 1});
      });
    }
    // 货箱位置：脉冲圆点。货箱编号先排，港名避开货箱和编号，排不下的港名不画
    const pulse = reduceMotion() ? .5 : (time / 1600) % 1;
    const boxMarks = [];
    for (const it of items) {
      if (!it.route || !it.at) { it.screen = null; continue; }
      const [x, y, z] = project(it.at[0], it.at[1]);
      it.screen = z > 0 ? [x, y] : null;
      if (z <= 0) continue;
      const base = it.watch.alerts > 0 ? c.red : c.clay, picked = it === selected || it === hover;
      // 从海面竖起的一道光柱
      const [tx, ty] = project(it.at[0], it.at[1], picked ? 1.2 : 1.13);
      const beam = ctx.createLinearGradient(x, y, tx, ty);
      beam.addColorStop(0, hexA(base, .9)); beam.addColorStop(1, hexA(base, 0));
      ctx.globalCompositeOperation = glow; ctx.strokeStyle = beam; ctx.lineWidth = picked ? 3 : 2;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(tx, ty); ctx.stroke();
      const g = picked ? 46 : 34; ctx.drawImage(sprite(base), x - g / 2, y - g / 2, g, g);
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = hexA(base, .6 * (1 - pulse)); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, 6 + pulse * 16, 0, 7); ctx.stroke();
      ctx.fillStyle = base; ctx.beginPath(); ctx.arc(x, y, picked ? 7 : 5.5, 0, 7); ctx.fill();
      ctx.strokeStyle = c.night ? '#fff6ec' : '#fff'; ctx.lineWidth = 2; ctx.stroke();
      boxMarks.push({x, y, z, base, text: it.watch.bill, picked});
    }
    // 选中、悬停的货箱先排，编号不被别的货箱挤开
    boxMarks.sort((a, b) => b.picked - a.picked);
    setFont(12, true); for (const b of boxMarks) b.w = ctx.measureText(b.text).width;
    setFont(11, false); for (const p of portMarks) p.w = ctx.measureText(p.text).width;
    const spots = placeLabels(boxMarks, portMarks, W);
    portMarks.forEach((p, i) => { const at = spots.port[i]; if (at) label(p.text, at.x, at.y, hexA(c.night ? '#f1ebe0' : c.ink, .8), 11, false, p.z); });
    boxMarks.forEach((b, i) => {
      const at = spots.box[i];
      if (at.leader) {
        const ex = at.x > b.x ? at.x - 1 : at.x + b.w + 1;
        ctx.strokeStyle = hexA(b.base, .5); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(b.x + (at.x > b.x ? 5 : -5), b.y); ctx.lineTo(ex, at.y - 4); ctx.stroke();
      }
      label(b.text, at.x, at.y, hexA(c.night ? '#fff6ec' : c.ink, .95), 12, true, b.z);
    });
    orbit(time, true);
  }
  // 微尘：背面的一半先画（被地球挡住的不画），正面的一半最后画
  function orbit(time, front) {
    const c = colors, cx = W / 2, cy = H / 2, img = sprite(c.night ? '#ffb48a' : c.clay);
    ctx.globalCompositeOperation = c.night ? 'lighter' : 'source-over';
    for (const o of ORBIT) {
      const a = o.a + (reduceMotion() ? 0 : time * o.speed);
      // 轨道面倾斜 20°
      const ox = Math.cos(a) * o.r, oz = Math.sin(a) * o.r, oy = o.h + oz * .34;
      const z = oz * .94;
      const x = cx + ox * R, y = cy - oy * R;
      if ((z > 0) !== front) continue;
      if (!front && Math.hypot(x - cx, y - cy) < R) continue;
      const s2 = 3 + o.s * 5;
      ctx.globalAlpha = (c.night ? .35 : .25) * (.4 + .6 * o.s) * (reduceMotion() ? .8 : .6 + .4 * Math.sin(time * .002 + o.a * 9));
      ctx.drawImage(img, x - s2 / 2, y - s2 / 2, s2, s2);
    }
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  }
  // 中国国境线：陆地国境线用发光虚线，海岸线和台湾、海南用细点线，南海断续线用细短线段
  const CN = {border: densify(CHINA_BORDER, .6), coast: densify(CHINA_COAST, .6), islands: CHINA_ISLANDS.map(p => densify([...p, p[0]], .4)),
    dashes: CHINA_SEA_DASHES.map(d => densify(d, .3))};
  function china(time, color, glow) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.globalCompositeOperation = glow;
    ctx.setLineDash([]); ctx.lineWidth = 6; ctx.strokeStyle = hexA(color, colors.night ? .14 : .1); line(CN.border);
    ctx.globalCompositeOperation = 'source-over';
    ctx.setLineDash([6, 4]); ctx.lineDashOffset = reduceMotion() ? 0 : -(time / 90) % 10; ctx.lineWidth = 1.8; ctx.strokeStyle = hexA(color, .95); line(CN.border);
    ctx.setLineDash([1.5, 3.5]); ctx.lineDashOffset = 0; ctx.lineWidth = 1.4; ctx.strokeStyle = hexA(color, .8);
    line(CN.coast); for (const p of CN.islands) line(p);
    ctx.setLineDash([]); ctx.lineWidth = 1.3; ctx.strokeStyle = hexA(color, .75);
    for (const d of CN.dashes) line(d);
    ctx.restore();
  }
  function line(pts) {
    let open = false;
    ctx.beginPath();
    for (const [lon, lat] of pts) {
      const [x, y, z] = project(lon, lat);
      if (z <= 0) { open = false; continue; }
      if (open) ctx.lineTo(x, y); else { ctx.moveTo(x, y); open = true; }
    }
    ctx.stroke();
  }
  function setFont(size, bold) { ctx.font = `${bold ? 600 : 400} ${size}px ui-sans-serif, system-ui, -apple-system, "PingFang SC", sans-serif`; }
  // 转到地球边缘时，文字和描边一起淡出
  function label(text, x, y, color, size, bold, z) {
    setFont(size, bold); ctx.globalAlpha = Math.min(1, z * 3);
    ctx.lineWidth = 3; ctx.strokeStyle = colors.night ? 'rgba(17,13,10,.8)' : 'rgba(250,249,245,.85)';
    ctx.strokeText(text, x, y); ctx.fillStyle = color; ctx.fillText(text, x, y); ctx.globalAlpha = 1;
  }

  function frame(time) {
    if (!root.isConnected) { stop(); return; }
    const dt = Math.min(64, last ? time - last : 16); last = time;
    if (view.fly) {
      const f = view.fly, k = Math.min(1, (time - f.start) / 900), e = 1 - Math.pow(1 - k, 3);
      view.lon = f.lon0 + f.dLon * e; view.lat = f.lat0 + (f.lat1 - f.lat0) * e;
      if (k >= 1) view.fly = null;
    } else if (!drag) {
      view.lon += view.vLon * dt / 16; view.lat = clampLat(view.lat + view.vLat * dt / 16);
      view.vLon *= Math.pow(.93, dt / 16); view.vLat *= Math.pow(.93, dt / 16);
      // 一段时间没操作、也没选中货箱时，慢慢自转
      if (!selected && !hover && time - view.lastInput > 4000 && !reduceMotion()) view.lon += dt * .004;
    }
    // 系统开了「减少动态效果」：静止时不重绘，只在拖动、惯性旋转、飞向货箱和数据、主题、尺寸变化时画
    const moving = drag || view.fly || Math.abs(view.vLon) + Math.abs(view.vLat) > 1e-3;
    if (!reduceMotion() || dirty || moving) { dirty = false; draw(time); }
    raf = requestAnimationFrame(frame);
  }
  const clampLat = v => Math.max(-60, Math.min(70, v));

  function flyTo(lon, lat) {
    const dLon = ((lon - view.lon) % 360 + 540) % 360 - 180;
    view.fly = {start: performance.now(), lon0: view.lon, dLon, lat0: view.lat, lat1: clampLat(lat * .8)};
    view.vLon = view.vLat = 0;
  }

  function pick(x, y) {
    let best = null, dist = 16;
    for (const it of items) if (it.screen) { const d = Math.hypot(it.screen[0] - x, it.screen[1] - y); if (d < dist) { dist = d; best = it; } }
    return best;
  }
  function local(e) { const b = canvas.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; }

  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointerleave', 'dblclick']) canvas.addEventListener(type, touch);
  canvas.addEventListener('pointerdown', e => {
    drag = {x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY};
    view.fly = null; view.lastInput = performance.now();
    canvas.setPointerCapture?.(e.pointerId); canvas.classList.add('dragging');
  });
  canvas.addEventListener('pointermove', e => {
    view.lastInput = performance.now();
    if (drag) {
      const k = 57.3 / Math.max(80, R) * .9;
      const dLon = -(e.clientX - drag.x) * k, dLat = (e.clientY - drag.y) * k;
      view.lon += dLon; view.lat = clampLat(view.lat + dLat); view.vLon = dLon; view.vLat = dLat;
      drag.x = e.clientX; drag.y = e.clientY;
      return;
    }
    const [x, y] = local(e);
    hover = pick(x, y);
    canvas.style.cursor = hover ? 'pointer' : 'grab';
    if (!selected) showTip(hover);
  });
  canvas.addEventListener('pointerleave', () => { if (!drag) { hover = null; if (!selected) showTip(null); } });
  const release = e => {
    if (!drag) return;
    const moved = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy);
    drag = null; canvas.classList.remove('dragging');
    if (moved < 4) { const [x, y] = local(e); select(pick(x, y)); }
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('dblclick', () => { view.zoom = view.zoom > 1 ? 1 : 1.45; });

  function select(it) {
    selected = it;
    for (const li of list.children) li.classList.toggle('active', li.dataset.id === it?.watch.id);
    showTip(it);
    if (it?.route) { const p = it.at || it.route.points[0]; flyTo(p[0], p[1]); }
  }

  function showTip(it) {
    if (!it) { tip.hidden = true; return; }
    const w = it.watch;
    tip.replaceChildren();
    const head = el('div', 'globe-tip-head');
    head.append(el('strong', '', w.bill), el('span', 'badge' + (w.alerts ? ' bad' : ''), w.alerts ? `${w.alerts} 条突发未读` : (w.stageLabel || '待查询')));
    tip.append(head);
    const rows = [['航线', [w.loadingPort, ...(w.transshipments || []).map(t => t.port), w.dischargePort].map(portName).filter(Boolean).join(' → ')],
      ['船名航次', [w.vessel, w.voyage].filter(Boolean).join(' / ') || '—'], ['当前节点', w.stageLabel || '—'],
      ['开船', w.atd ? fmtDay(w.atd) + '（实际）' : fmtDay(w.etd)], ['到港', w.ata ? fmtDay(w.ata) + '（实际）' : fmtDay(w.eta) + '（预计）']];
    if (w.customer) rows.unshift(['客户', w.customer]);
    const dl = el('dl');
    for (const [k, v] of rows) {
      const detail = el('dd', '', v);
      if (k === '客户') detail.translate = false;
      dl.append(el('dt', '', k), detail);
    }
    tip.append(dl);
    if (it.route) tip.append(el('div', 'globe-progress', it.progress === null ? '位置待核：缺开船或预计到港时间，地球上没有画货箱点' : `航程约 ${Math.round(it.progress * 100)}%`));
    const a = el('a', 'link-button', '打开监控详情 →'); a.href = 'tracking.html';
    tip.append(a);
    tip.hidden = false;
  }

  function renderList() {
    list.replaceChildren();
    for (const it of items) {
      const w = it.watch, li = el('li');
      li.dataset.id = w.id;
      if (it === selected) li.classList.add('active');
      const top = el('div', 'globe-row');
      top.append(el('strong', '', w.bill), el('span', 'badge' + (w.alerts ? ' bad' : ''), w.alerts ? `突发 ${w.alerts}` : (w.stageLabel || '待查询')));
      const route = [w.loadingPort, w.dischargePort].map(portName).filter(Boolean).join(' → ') || '港口待查询';
      li.append(top, el('div', 'tiny', !it.route ? route + ' · 港口未识别，没画到地球上' : it.progress === null ? route + ' · 位置待核' : route));
      if (it.route && it.progress !== null) {
        const bar = el('div', 'globe-bar'), fill = el('i');
        fill.style.width = Math.round(it.progress * 100) + '%';
        bar.append(fill); li.append(bar);
      }
      li.tabIndex = 0;
      li.addEventListener('click', () => select(it));
      li.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(it); } });
      list.append(li);
    }
  }

  async function refresh() {
    let data;
    try { data = await load(); } catch { data = null; }
    if (!root.isConnected) return;
    if (!data) {
      items = []; hint.hidden = false;
      hint.textContent = '货箱监控要通过本机工作台服务打开才能显示。';
      renderList(); return;
    }
    const keep = selected?.watch.id, t = now();
    items = data.watches.filter(w => w.status === 'active').map(w => describeWatch(w, t));
    selected = items.find(it => it.watch.id === keep) || null;
    hint.hidden = items.length > 0;
    if (!items.length) {
      hint.replaceChildren(el('span', '', '还没有在途货箱。'), Object.assign(el('a', '', '去箱货跟踪开始监控 →'), {href: 'tracking.html'}));
    }
    renderList();
    dirty = true;
    if (selected) showTip(selected);
    if (!view.flown && items.some(it => it.route)) {   // 第一次加载时转到第一票货箱附近
      view.flown = true;
      const first = items.find(it => it.route), p = first.at || first.route.points[0];
      flyTo(p[0], p[1]);
    }
  }

  function stop() {
    cancelAnimationFrame(raf); clearInterval(timer); ro?.disconnect(); themeWatch.disconnect();
  }

  raf = requestAnimationFrame(frame);
  const ready = refresh();
  timer = setInterval(refresh, REFRESH_MS);
  return {stop, refresh, ready, select: id => select(items.find(it => it.watch.id === id) || null), get items() { return items; }};
}

async function loadWatches() {
  const response = await fetch('/watches', {cache: 'no-store'});
  if (!response.ok) return null;
  return response.json();
}

const easeOut = t => 1 - Math.pow(1 - t, 3);

function hexA(color, a) {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return color;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
