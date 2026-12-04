// Phase 0 local acceptance driver: talks to a real workbench server over HTTP like the browser does.
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';

const [,, root, port, db, out] = process.argv;
const origin = 'http://127.0.0.1:' + port;
const results = [];
const record = (id, title, pass, detail) => { results.push({id, title, result: pass ? '通过' : '失败', detail}); console.log((pass ? 'PASS ' : 'FAIL ') + id + ' ' + title); };

function start(extra = []) {
  const env = {...process.env, FREIGHT_PORT: port, FP_WORKBENCH_DB: db, FREIGHT_PYTHON: root + '/.venv/bin/python'};
  const child = spawn('node', ['prototype/agent/workbench.mjs', ...extra], {cwd: root, env, stdio: ['ignore', 'pipe', 'pipe']});
  return new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('工作台')) resolve(child); });
    child.on('exit', c => reject(Error('server exited ' + c)));
  });
}
async function call(path, body, method = 'POST') {
  const r = await fetch(origin + path, {method, headers: {'Content-Type': 'application/json', Origin: origin}, body: body && JSON.stringify(body)});
  return {status: r.status, data: await r.json()};
}
const draft = (caseId, action, body = {}) => call('/drafts', {case: caseId, action, body});

const BASE = '中国海运至巴西，30 箱塑料收纳盒，整票总体积 3 m³，总毛重 400 kg。不加保险或额外包装，请用美元估算基础海运费。';
const input = (over = {}) => ({product_name: '塑料收纳盒', volume_cbm: '3', weight_kg: '400', destination_country: '巴西', transport_mode: '海运', inquiry_text: BASE, ...over});

async function save(c, values, source, expected) {
  const body = {expected_version: expected, input: values};
  if (source) body.rate_source = source;
  return draft(c, 'save', body);
}
async function approveTrial(c, d) {
  const a = d.approval;
  return draft(c, 'approve', {id: a.approval_id, revision: a.revision, hash: a.snapshot_hash, version: d.version});
}
async function fullQuote(c, d) {
  let r = await draft(c, 'request', {version: d.version, input: d.input});
  if (r.status !== 200) return {stage: 'request', r};
  r = await approveTrial(c, r.data);
  if (r.status !== 200) return {stage: 'approve', r};
  const a = r.data.approval;
  r = await draft(c, 'calculate', {id: a.approval_id, revision: a.revision, version: r.data.version, hash: a.snapshot_hash});
  return {stage: 'calculate', r};
}

const server = await start();
try {
  // Q3: A -> B -> A, each version separately approved and reviewed.
  {
    const c = randomUUID(); const amounts = []; const trials = new Set(); let version = 1; let ok = true;
    for (const src of ['A', 'B', 'A']) {
      let r = await save(c, input(), src, version);
      version = r.data.version;
      const q = await fullQuote(c, r.data);
      const quote = q.r.data.quote;
      amounts.push(quote?.calculation ?? null);
      trials.add(q.r.data.approval?.approval_id);
      r = await draft(c, 'review', {version, input: r.data.input});
      const rev = r.data.approval;
      r = await draft(c, 'approve', {id: rev.approval_id, revision: rev.revision, hash: rev.snapshot_hash, version, reason: 'Q3 审核 ' + src});
      ok &&= r.status === 200 && r.data.approval.state === 'APPROVED' && r.data.approval.scope === 'internal_quote_review';
    }
    const read = (await draft(c, 'read')).data;
    const hist = read.quote_history.map(h => ({v: h.case_version, file: h.source.file, calc: h.calculation, review: h.review_state, sha: h.source.sha256.slice(0, 12)}));
    const text = amounts.join(' | ');
    const pass = ok && /2,?460/.test(amounts[0]) && /2,?280/.test(amounts[1]) && /2,?460/.test(amounts[2]) && hist.length === 3 && trials.size === 3;
    record('Q3', '换表 A→B→A 各版独立许可与审核', pass, {amounts, history: hist, distinct_trial_approvals: trials.size});
  }
  // Q4: stale tab approves after another tab changed weight to 550 and switched to B.
  {
    const c = randomUUID();
    let r = await save(c, input(), 'A', 1);
    const q = await fullQuote(c, r.data);
    r = await draft(c, 'review', {version: q.r.data.version, input: q.r.data.input});
    const staleView = r.data; // old tab holds pending review of v2
    const w = await save(c, input({weight_kg: '550', inquiry_text: BASE.replace('400 kg', '550 kg')}), 'B', staleView.version);
    const stale = await draft(c, 'approve', {id: staleView.approval.approval_id, revision: staleView.approval.revision, hash: staleView.approval.snapshot_hash, version: staleView.version});
    const now = (await draft(c, 'read')).data;
    const oldApproval = now.quote_history.find(h => h.case_version === staleView.version);
    const fresh = await fullQuote(c, now);
    const after = (await draft(c, 'read')).data;
    // Reject the new draft review with a note; no second calculation should appear.
    let rr = await draft(c, 'review', {version: after.version, input: after.input});
    const rv = rr.data.approval;
    rr = await draft(c, 'reject', {id: rv.approval_id, revision: rv.revision, hash: rv.snapshot_hash, version: after.version, reason: 'Q4 拒绝草稿：请复核 550 kg'});
    const final = (await draft(c, 'read')).data;
    const calcsV3 = final.quote_history.filter(h => h.case_version === after.version).length;
    const pass = w.data.version === staleView.version + 1 && stale.status === 409 && now.quote === null &&
      oldApproval?.review_state === 'INVALIDATED' && fresh.r.status === 200 && /2,?280|B/.test(JSON.stringify(fresh.r.data.quote?.source?.file)) &&
      rr.status === 200 && final.quote_history.at(-1).review_reason === 'Q4 拒绝草稿：请复核 550 kg' && calcsV3 === 1;
    record('Q4', '并行改重后旧窗口批准被拒，新版需新许可', pass,
      {stale_approve_status: stale.status, stale_error: stale.data.error, quote_after_edit: now.quote, old_review_state: oldApproval?.review_state,
       new_calc: fresh.r.data.quote?.calculation, new_source: fresh.r.data.quote?.source?.file, review_reject_status: rr.status, calculations_for_new_version: calcsV3});
  }
  // Q5 (persistent path): reject trial -> no amount, duplicate / late decisions refused.
  {
    const c = randomUUID();
    let r = await save(c, input(), 'A', 1);
    r = await draft(c, 'request', {version: r.data.version, input: r.data.input});
    const a = r.data.approval;
    const rej = await draft(c, 'reject', {id: a.approval_id, revision: a.revision, hash: a.snapshot_hash, version: r.data.version, reason: 'Q5 拒绝试算'});
    const dup = await draft(c, 'reject', {id: a.approval_id, revision: a.revision, hash: a.snapshot_hash, version: r.data.version});
    const late = await draft(c, 'approve', {id: a.approval_id, revision: rej.data.approval.revision, hash: a.snapshot_hash, version: r.data.version});
    const calc = await draft(c, 'calculate', {id: a.approval_id, revision: rej.data.approval.revision, version: r.data.version, hash: a.snapshot_hash});
    const fin = (await draft(c, 'read')).data;
    const pass = rej.status === 200 && rej.data.approval.state === 'REJECTED' && dup.status === 409 && late.status === 409 && calc.status === 409 && fin.quote === null && fin.quote_history.length === 0;
    record('Q5', '拒绝试算后无金额，重复及迟到决定被拒', pass, {reject: rej.data.approval.state, duplicate_status: dup.status, late_approve_status: late.status, late_calculate_status: calc.status, quote: fin.quote, calculations: fin.quote_history.length});
  }
  // Q6: missing price band (8 m3) and over-density are blocked; back to baseline works with sources.
  {
    const c = randomUUID(); const out6 = {};
    let r = await save(c, input({volume_cbm: '8', inquiry_text: BASE.replace('3 m³', '8 m³')}), 'A', 1);
    let q = await fullQuote(c, r.data);
    out6.band = {status: q.r.status, quote: q.r.data.quote ?? null, issue: q.r.data.trial_issue};
    r = await save(c, input({weight_kg: '2000', inquiry_text: BASE.replace('400 kg', '2000 kg')}), 'A', q.r.data.version);
    q = await fullQuote(c, r.data);
    out6.density = {status: q.r.status, quote: q.r.data.quote ?? null, issue: q.r.data.trial_issue};
    r = await save(c, input(), 'A', q.r.data.version);
    q = await fullQuote(c, r.data);
    const qq = q.r.data.quote;
    out6.baseline = {calc: qq?.calculation, source: qq?.source?.file, sheet: qq?.source?.sheet, sha: qq?.source?.sha256, intake: qq?.intake_reference, pending_fees: qq?.pending ?? qq?.pending_fees ?? qq?.unverified ?? null};
    const wb = qq && await fetch(origin + '/sample-rates/' + qq.source.sha256 + '/' + qq.source.file);
    out6.workbook_download = wb?.status;
    const pass = !out6.band.quote && !!out6.band.issue && !out6.density.quote && !!out6.density.issue && /2,?460/.test(qq?.calculation) && wb?.status === 200 && !!qq?.intake_reference;
    record('Q6', '缺单价档与超密度阻塞，正例列明来源与 SOP', pass, out6);
  }
  // Q2 backend gate: reverse / air / pending destination tickets can't get a Brazil sea trial approval.
  {
    const variants = {
      positive: 'País de destino\tBrasil\nModal de transporte\tmarítimo\n30 箱塑料收纳盒，整票总体积 3 m³，总毛重 400 kg。',
      china: 'País de destino\tChina\nModal de transporte\tmarítimo\n30 箱塑料收纳盒，整票总体积 3 m³，总毛重 400 kg。',
      air: 'País de destino\tBrasil\nModal de transporte\taéreo\n30 箱塑料收纳盒，整票总体积 3 m³，总毛重 400 kg。',
      pending: '目的国：待定\n运输方式：海运\n30 箱塑料收纳盒，整票总体积 3 m³，总毛重 400 kg。',
    };
    const out2 = {}; let pass = true;
    for (const [name, text] of Object.entries(variants)) {
      const c = randomUUID();
      const r = await save(c, input({inquiry_text: text}), 'A', 1);
      const req = await draft(c, 'request', {version: r.data.version, input: r.data.input});
      out2[name] = {save: r.status, review_issue: r.data.review_issue, request_status: req.status, request_error: req.data.error ?? null};
      pass &&= name === 'positive' ? req.status === 200 && !r.data.review_issue : req.status === 409 && !!r.data.review_issue;
    }
    record('Q2-后端', '两列葡语单据正例可申请，反向/空运/待定不能取得许可', pass, out2);
  }
} finally {
  server.kill();
}
writeFileSync(out, JSON.stringify({origin, results}, null, 2));
