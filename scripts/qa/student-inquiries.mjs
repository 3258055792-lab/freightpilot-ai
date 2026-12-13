// Optional local-model evaluation. Always rebuild a disposable synthetic
// store. Never connect the simulated reviewer to a user's rate database.
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {storePython} from '../../prototype/agent/rate-store-client.mjs';
import {rateQuoteReceipt, runRateInquiry} from '../../prototype/agent/rate-inquiry.mjs';

const samples = JSON.parse(readFileSync(new URL('./student-inquiries.json', import.meta.url), 'utf8'));
const config = {mode: 'local', baseUrl: 'http://127.0.0.1:1234/v1', model: process.env.FREIGHT_MODEL || 'qwen3.5-9b-mlx'};
process.env.FREIGHT_MODEL_LOCAL_ONLY = '1';

async function evaluate(sample, rateDb) {
  const tools = [], decisions = [];
  let responses = 0, warningSeen = false;
  const result = await runRateInquiry({
    rateDb, config, prompt: sample.prompt,
    onEvent(event) {
      if (event.type === 'model_response') responses++;
      if (event.type === 'tool_call') tools.push(event.name);
    },
    approval: {async request({choices, reason}) {
      // Book 2 is the current-season demo workbook. Only authorize
      // positive tests and explicit missing-rate checks in this fixture.
      const choice = choices.find(c => c.key.startsWith('2:'))?.key;
      if (sample.warning && reason.includes(sample.warning)) warningSeen = true;
      if (!choice || sample.reject || sample.status === 'not_calculated' || decisions.length) {
        decisions.push('denied');
        return 'denied';
      }
      decisions.push('allowed-once');
      return {outcome: 'allowed-once', choice};
    }},
  });
  const receipt = result.status === 'quoted' ? rateQuoteReceipt(result.quote) : null;
  const status = receipt ? (receipt.ok ? 'calculated' : 'no_price') : result.status;
  const check = {status: status === sample.status};
  if (sample.status === 'not_calculated') {
    check.noAmount = !result.quote && !/\d+\.\d{2} CNY/.test(result.reason ?? '');
    check.review = sample.reject ? decisions.join() === 'denied' : decisions.length === 0;
  } else {
    check.review = decisions.join() === 'allowed-once' && tools.includes('rate_quote');
  }
  if (sample.total) {
    check.total = receipt?.text.split('\n').includes('合计：' + sample.total) ?? false;
    check.cell = receipt?.text.split('\n').some(line => line.endsWith('!' + sample.cell)) ?? false;
  }
  if (sample.ask) check.question = Boolean(result.question?.includes(sample.ask));
  if (sample.warning) check.warning = warningSeen;
  if (sample.localStop) check.beforeModel = responses === 0 && tools.length === 0;
  const failures = Object.keys(check).filter(key => !check[key]);
  return {status, responses, tools, decisions, failures, pass: failures.length === 0};
}

const root = mkdtempSync(join(tmpdir(), 'freightpilot-eval-'));
try {
  const rateDb = join(root, 'demo', 'rates.db');
  const demo = fileURLToPath(new URL('../../prototype/demo_rates.py', import.meta.url));
  execFileSync(storePython, [demo, '--db', rateDb], {stdio: 'pipe', env: {...process.env, PYTHONUTF8: '1'}});
  for (const [index, sample] of samples.entries()) {
    const start = Date.now();
    const row = {n: index + 1, name: sample.name, at: new Date(start).toISOString()};
    try {
      Object.assign(row, await evaluate(sample, rateDb));
    } catch (error) {
      // Do not print model replies, private configuration or request bodies.
      Object.assign(row, {pass: false, status: 'error', failures: [error.name]});
    }
    if (!row.pass) process.exitCode = 1;
    console.log(JSON.stringify({...row, ms: Date.now() - start}));
  }
} finally {
  rmSync(root, {recursive: true, force: true});
}
