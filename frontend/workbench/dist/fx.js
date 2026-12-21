const form = document.querySelector('#converter');
const base = document.querySelector('#base');
const quote = document.querySelector('#quote');
const amount = document.querySelector('#amount');
const result = document.querySelector('#result');
const details = document.querySelector('#details');
const currencies = ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'HKD', 'BRL', 'AUD', 'CAD', 'CHF', 'SGD'];
function nameCurrencies() {
  const names = new Intl.DisplayNames([document.documentElement.lang || 'zh-CN'], {type: 'currency'});
  for (const select of [base, quote]) {
    for (const option of select.options) option.textContent = option.value + ' · ' + names.of(option.value);
  }
}
for (const code of currencies) {
  for (const select of [base, quote]) select.add(new Option(code, code));
}
nameCurrencies();
window.addEventListener('freightpilot:language', nameCurrencies);
quote.value = 'CNY';
const offline=Boolean(document.querySelector('meta[name="local-mode"]'));
const manual=document.querySelector('#manual-rate');
document.querySelector('#rate-mode').textContent=offline
  ? '当前模式不联网查询。请手动输入汇率，仅供内部参考。'
  : '查询时仅将币种对发送到 Frankfurter，金额在本机换算。';
if(offline){
  document.querySelector('#manual-label').hidden=manual.disabled=false;
  form.querySelector('button[type="submit"]').textContent='按填写的汇率换算';
  for(const select of [base,quote])select.addEventListener('change',()=>{manual.value='';});
}

let pending;
function clearResult() {
  pending?.abort();
  pending = undefined;
  result.textContent = '';
  details.textContent = '';
}
form.addEventListener('input', clearResult);
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearResult();
  const from = base.value;
  const to = quote.value;
  const value = amount.valueAsNumber;
  if (!Number.isFinite(value) || value < 0) {
    details.textContent = '请输入有效的非负金额。';
    return;
  }
  if (from === to) {
    details.textContent = '请选择两种不同的货币。';
    return;
  }

  const format = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: to, currencyDisplay: 'code'});
  if(offline){
    const rate=manual.valueAsNumber;
    if(!(rate>0)||!Number.isFinite(value*rate)){
      details.textContent='请核对汇率和金额。';
      return;
    }
    result.textContent=format.format(value*rate);
    details.textContent='1 '+from+' = '+rate+' '+to+' · 手工汇率，仅供参考';
    return;
  }
  const controller = new AbortController();
  pending = controller;
  const timer = setTimeout(() => controller.abort(), 8000);
  details.textContent = '正在查询参考汇率…';
  try {
    const response = await fetch('https://api.frankfurter.dev/v2/rate/' + from + '/' + to, {
      signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer'
    });
    if (!response.ok) throw new Error('汇率服务返回 HTTP ' + response.status);
    const data = await response.json();
    if (data.base !== from || data.quote !== to || !/^\d{4}-\d{2}-\d{2}$/.test(data.date)
        || !Number.isFinite(data.rate) || data.rate <= 0) throw new Error('汇率数据无效');
    if (pending !== controller) return;
    const converted = value * data.rate;
    if (!Number.isFinite(converted)) throw new Error('金额超出换算范围');
    result.textContent = format.format(converted);
    details.textContent = '1 ' + from + ' = ' + data.rate + ' ' + to + ' · 汇率日期 ' + data.date + ' · 来源 Frankfurter';
  } catch (error) {
    if (pending !== controller) return;
    details.textContent = controller.signal.aborted ? '汇率查询超时，请重试。' : '汇率查询失败，请重试。' + error.message;
  } finally {
    clearTimeout(timer);
    if (pending === controller) pending = undefined;
  }
});
