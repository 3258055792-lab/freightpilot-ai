import {readFileSync, mkdirSync, writeFileSync, renameSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {lookupContainers, TrackingSourceError} from './container-tracking.mjs';
import {demoTrackingSource} from './tracking-demo-source.mjs';

// Tracking source chosen in the workbench: off (default), demo (synthetic, offline) or api.
// The key stays in this file on the operator's machine and is only used by the server.
export const defaultTrackingFile = join(homedir(), '.freightpilot', 'tracking.json');
const probeBill = 'FPTEST0000';

export function validateTracking(config) {
  if (!['off', 'demo', 'api'].includes(config?.mode)) throw Error('请选择数据来源');
  if (config.mode !== 'api') return {mode: config.mode};
  let url;
  try {url = new URL(config.url);} catch {throw Error('接口地址格式无效');}
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
    throw Error('外部接口需要 HTTPS 地址，本机接口可用 http://127.0.0.1');
  if (url.username || url.password || url.search || url.hash)
    throw Error('接口地址不能含身份信息、查询参数或 #');
  return {mode: 'api', url: url.href, apiKey: typeof config.apiKey === 'string' ? config.apiKey.trim() : ''};
}
export function trackingSettings(file = defaultTrackingFile) {
  try {return validateTracking(JSON.parse(readFileSync(file, 'utf8')));}
  catch (error) {if (error.code !== 'ENOENT') throw error;}
  return {mode: 'off'};
}
// Never throws: a damaged or unreadable file counts as 未接入 and is reported as broken,
// so only the tracking page is affected and saving a new choice repairs it.
export function readTracking(file = defaultTrackingFile) {
  try {return trackingSettings(file);}
  catch {return {mode: 'off', broken: true};}
}
export function publicTracking({mode, url, apiKey, broken}) {
  const shown = mode === 'api' ? {mode, url, hasKey: Boolean(apiKey)} : {mode};
  return broken ? {...shown, broken: true} : shown;
}
// A blank key keeps the saved one for the same address unless the form asks to clear it.
export function formTracking({mode, url, apiKey = '', clearKey = false}, file = defaultTrackingFile) {
  const config = validateTracking({mode, url, apiKey});
  if (config.mode === 'api' && !config.apiKey && !clearKey) {
    const previous = readTracking(file);
    if (previous.mode === 'api' && previous.url === config.url) config.apiKey = previous.apiKey;
  }
  return config;
}
export function saveTracking(input, file = defaultTrackingFile) {
  const config = formTracking(input, file);
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  const temporary = file + '.' + randomUUID();
  writeFileSync(temporary, JSON.stringify(config), {mode: 0o600, flag: 'wx'});
  renameSync(temporary, file);
  return publicTracking(config);
}

// API contract: GET <url>?bill=<提单号>, optional Authorization: Bearer <key>,
// answers JSON {orders, morePages} in the adapter format of README「箱货跟踪来源」.
export function apiTrackingSource({url, apiKey}, fetchImpl = (...args) => fetch(...args)) {
  return {
    async searchByBill(bill, {signal} = {}) {
      const target = new URL(url);
      target.searchParams.set('bill', bill);
      const response = await fetchImpl(target, {
        method: 'GET', redirect: 'error', signal,
        headers: {Accept: 'application/json', ...(apiKey ? {Authorization: 'Bearer ' + apiKey} : {})},
      });
      if (!response.ok) throw new TrackingSourceError();
      try {return await response.json();}
      catch {throw new TrackingSourceError('invalid-response');}
    },
  };
}
export function sourceFor(config, fetchImpl) {
  if (config.mode === 'demo') return demoTrackingSource;
  if (config.mode === 'api') return apiTrackingSource(config, fetchImpl);
  return undefined;
}
// Sends one synthetic bill number and checks that the answer has the expected shape.
export async function probeTracking(config, fetchImpl) {
  const source = sourceFor(config, fetchImpl);
  if (!source) throw Error('未接入数据来源，无需测试');
  const result = await lookupContainers(config.mode === 'demo' ? demoTrackingSource.exampleBill : probeBill, source);
  return {connected: true, bill: result.bill, orders: result.orders.length};
}
