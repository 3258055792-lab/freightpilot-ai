// Test-mode only. The workbench cannot supply a URL, customer identifier or tracking ID.
// https://track.haulsense.com/docs#test-mode
const endpoint = 'https://track.haulsense.com/v1/trackings';
const sample = {type: 'container', number: 'TSTU1234568'};

export const isTestKey = key => typeof key === 'string' && /^hs_test_[A-Za-z0-9_-]+$/.test(key);

export function makeTestClient({key, fetchImpl = globalThis.fetch} = {}) {
  let id, pending, retryAt = 0;

  async function request(create) {
    if (!isTestKey(key))
      throw Error('请在本机配置 HaulSense 测试密钥，仅接受 hs_test_ 开头的密钥。');
    if (Date.now() < retryAt) throw Error('HaulSense 正在限流，请稍后再试。');

    const signal = AbortSignal.timeout(10000);
    const headers = {Authorization: 'Bearer ' + key, Accept: 'application/json'};
    if (create) headers['Content-Type'] = 'application/json';
    let response, tracking;
    try {
      response = await fetchImpl(create ? endpoint : endpoint + '/' + id + '?expand=events', {
        method: create ? 'POST' : 'GET', headers, signal, redirect: 'error',
        ...(create ? {body: JSON.stringify(sample)} : {}),
      });
      if (!response.redirected && (response.status === 200 || (create && response.status === 201))) {
        tracking = await response.json();
      } else {
        await response.body?.cancel();
      }
    } catch {
      // Neither transport errors nor external response bodies are safe to display.
      throw Error(signal.aborted ? 'HaulSense 查询超时，请稍后重试。' : 'HaulSense 请求失败，请检查网络或稍后重试。');
    }
    if (response.status === 429) {
      const seconds = Number(response.headers?.get('Retry-After'));
      retryAt = Date.now() + 1000 * (Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 1);
      throw Error('HaulSense 正在限流，请稍后再试。');
    }
    if (response.status === 401 || response.status === 403)
      throw Error('HaulSense 认证失败，请核对测试密钥及创建跟踪的权限。');
    if (tracking?.object !== 'tracking' || tracking.mode !== 'ocean' || tracking.livemode !== false ||
        tracking.identifier?.type !== sample.type || tracking.identifier.number !== sample.number ||
        typeof tracking.id !== 'string' || !/^trk_[A-Za-z0-9_-]{1,96}$/.test(tracking.id) ||
        (!create && tracking.id !== id))
      throw Error('未能核实 HaulSense 测试箱的响应，请稍后重试。');
    return tracking;
  }

  // Save the ID before the first GET so a failed detail request never restarts a voyage.
  async function load(start) {
    if (!id) {
      if (!start) throw Error('请先启动 HaulSense 测试航程。');
      id = (await request(true)).id;
    }
    return request(false);
  }
  function run(start) {
    return pending ??= load(start).finally(() => { pending = undefined; });
  }
  return {start: () => run(true), read: () => run(false)};
}
