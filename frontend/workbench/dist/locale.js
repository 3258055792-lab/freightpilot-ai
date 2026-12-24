// 所有页面共用。界面用简体中文原文作键，翻译只写入显示文本，不改业务数据。
(() => {
  'use strict';
  const languages = ['zh-CN', 'zh-TW', 'en'];
  const defaultLanguage = 'zh-CN'; // 首次打开或清除偏好时的语言
  const languageKey = 'freightpilot-language';
  const themeKey = 'freightpilot-theme';
  const labels = new Map();
  const formats = [];
  // 运输时效可为小数或区间（45-55 天），不能把整句当作数量。
  const quantity = /^\d+(?:\.\d+)?(?:\s*[-–~]\s*\d+(?:\.\d+)?)? (?:[条个本张项天处件月]|个工作日)$/;
  // 英文里数量是 1 时用单数
  const plural = /(\{\d+\}) ((?:rate |manual |excluded |working )?)(card|case|rule|record|book|item|day|place|shipment|tier|check|month|hour|second|container|entrie)s\b/g;
  const originals = new WeakMap();
  const attrs = ['aria-label', 'title', 'placeholder', 'alt', 'content'];
  const exclude = 'script,style,pre:not([data-fp-status]),code,[translate="no"],[contenteditable="true"]';
  function stored(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, value); } catch { /* 禁用存储时仍可在当前页面切换 */ }
  }
  const initial = stored(languageKey);
  let language = languages.includes(initial) ? initial : defaultLanguage;
  const add = dict => {
    for (const [key, pair] of Object.entries(dict)) {
      if (!key.includes('{')) labels.set(key, pair);
      else {
        // 默认原样回填。词典第三列仅标记后台字段、状态或嵌套提示所在的占位符。
        const parts = key.split(/\{\d+\}/);
        const slots = key.match(/\{\d+\}/g);
        if (!slots || parts.slice(1, -1).includes('')) throw Error('Invalid message: ' + key);
        const count = quantity.test(key.replace('{0}', '1'));
        formats.push({parts, slots, pair, count});
      }
    }
    // 优先匹配完整句式，避免「运价簿 {0}」吞掉后面的计数或版本提示。
    formats.sort((a, b) => b.parts.join('').length - a.parts.join('').length);
  };
  function t(text, formatValue) {
    if (language === 'zh-CN' || typeof text !== 'string') return text;
    const column = language === 'en' ? 1 : 0;
    if (labels.has(text)) return labels.get(text)[column];
    if (!/[\u3400-\u9fff]/.test(text)) {
      // 一串单号、箱号或费项组，英文用逗号分隔
      return column && /^[\w-]+(?:、[\w-]+)+$/.test(text) ? text.replaceAll('、', ', ') : text;
    }
    // 试算回执一行一件事，逐行翻译；「- 」是列表符号。
    if (text.includes('\n')) return text.replace(/^(\s*(?:- )?)(.*\S)/gm, (_, mark, line) => mark + t(line, formatValue));
    if (text.length > 2048) return text;
    for (const prefix of ['完整运输方案待核对：', '待补充 / 待核验：', '本版草稿待补充：']) {
      if (text.startsWith(prefix) && text.length > prefix.length) {
        const fields = text.slice(prefix.length).split('、');
        if (fields.every(field => labels.has(field)))
          return t(prefix).replace(/[:：]$/, '') + (language === 'en' ? ': ' : '：') + fields.map(field => t(field)).join(language === 'en' ? ', ' : '、');
      }
    }
    // 试算回执的算式行：说明里也可能有等号，金额在最后一个等号后面。
    const sum = text.match(/^([^：]+)：(.+) = ([\d.]+ [A-Z]{3})(?: · (依据 .+))?$/);
    if (sum) return sum[1] + (column ? ': ' : '：') + t(sum[2]).replace(/\.$/, '') + ' = ' + sum[3] + (sum[4] ? ' · ' + t(sum[4]) : '');
    // 「文件 / 工作表!单元格：原因」的出处照抄，只翻译原因。
    const place = text.match(/^([^：]+ \/ [^：]+![A-Z]+\d+)：(.+)$/);
    if (place) return place[1] + (column ? ': ' : '：') + t(place[2]);
    // 外层错误先拆开，避免内层“件数应为正整数”等句式把前缀当成字段名。
    const message = text.match(/^(货物信息有误：|体积重：|确认后的运价簿没有通过校验：|这次试算没有通过，不能出报价单：|本机存档读不出来：|存档写入失败，本机存档仍是上一版：|取较高者。)(.+)$/);
    if (message) {
      const [, prefix, detail] = message;
      const multiple = ['确认后的运价簿没有通过校验：', '这次试算没有通过，不能出报价单：', '取较高者。'].includes(prefix);
      // 每种算法以「按」开头，算法自己的说明里也可能有分号
      const reasons = prefix === '取较高者。' ? detail.split(/；(?=按)/) : multiple ? detail.split('；') : [detail];
      return t(prefix) + (column ? ' ' : '') + reasons.map(reason => t(reason)).join(column ? '; ' : '；');
    }
    // 计价说明可在档位公式后再附加最低或封顶金额。
    const limit = text.match(/^(.+)，(低于最低收费按|超过封顶按) ([0-9.]+)$/);
    if (limit) return t(limit[1]).replace(/\.$/, '') + (language === 'en' ? ', ' : '，') + t(limit[2] + ' ' + limit[3]);
    for (const {parts, slots, pair, count} of formats) {
      if (parts[1] === '月' && !/^\d+月\d+日 /.test(text)) continue;
      if (!text.startsWith(parts[0]) || !text.endsWith(parts.at(-1))) continue;
      let pos = parts[0].length;
      const values = {};
      for (let i = 0; i < slots.length; i++) {
        const next = parts[i + 1];
        const end = i === slots.length - 1 ? text.length - next.length : text.indexOf(next, pos);
        if (end <= pos) { pos = -1; break; }
        values[slots[i]] = text.slice(pos, end);
        pos = end + next.length;
      }
      if (pos !== text.length || (count && !quantity.test(text))) continue;
      const shape = column ? pair[1].replace(plural, (many, key, word, noun) =>
        values[key] === '1' ? key + ' ' + word + noun.replace('entrie', 'entry') : many) : pair[0];
      return shape.replace(/\{\d+\}/g, key => {
        const value = values[key];
        if (parts[0] === '预计 ' && quantity.test(value)) return t(value);
        if (pair[2]?.includes(key)) {
          const shown = t(value);
          return shown === value ? value.split('、').map(part => t(part)).join(column ? ', ' : '、') : shown;
        }
        return typeof formatValue === 'function' ? formatValue(value) : value;
      });
    }
    // 整段没有词条时先逐句、再按「 · 」「 / 」「 → 」逐段翻译。段里的客户资料由页面标成不翻译。
    const sentences = text.split(/(?<=。)\s*(?=\S)/);
    if (sentences.length > 1) {
      const shown = [];
      while (sentences.length) {
        // 连着的几句若有整段词条，就用整段
        let run = sentences.length;
        while (run > 1 && !labels.has(sentences.slice(0, run).join(''))) run--;
        shown.push(t(sentences.splice(0, run).join(''), formatValue));
      }
      return shown.join(column ? ' ' : '');
    }
    const pieces = text.split(/( · | \/ | → | [→↗]$)/);
    if (pieces.length > 1) return pieces.map((piece, i) => {
      if (i % 2) return piece;
      const shown = t(piece, formatValue);
      return shown === piece && typeof formatValue === 'function' ? formatValue(piece) : shown;
    }).join('');
    const names = text.split(/([、和])/);
    if (names.length > 1 && names.every((name, i) => i % 2 || labels.has(name)))
      return names.map((name, i) => i % 2 ? (column ? (name === '和' ? ' and ' : ', ') : name) : t(name)).join('');
    return text;
  }

  // 状态格保留整句查词，译完才绑定分隔点、计量单位和分类编号。
  function statusText(value) {
    return t(value.replaceAll('\u00a0', ' '))
      .replace(/ ·/g, '\u00a0·')
      .replace(/(\d) (?=(?:CBM|USD)\b)/g, '$1\u00a0')
      .replace(/\bclass (?=\d+\b)/g, 'class\u00a0');
  }

  // 页面会异步刷新、重新生成导航。保留每个节点的原文，允许来回切换且不重建表单。
  function render(node, attr) {
    const current = attr ? node.getAttribute(attr) : node.data;
    if (!current?.trim()) return;
    const status = !attr && node.parentElement?.matches?.('.status-grid .badge');
    if (language === 'zh-CN' && !status && !originals.has(node)) return;
    let fields = originals.get(node);
    const previous = fields?.get(attr);
    const source = previous?.display === current ? previous.source : current;
    const value = source.trim();
    const watch = !attr && node.parentElement?.closest?.('#report-list, #watch-list, .ship-monitor');
    const translate = status ? statusText : watch ? FPLocale.watchText : t;
    const display = source.replace(value, () => translate(value));
    if (display === current) return;
    if (!fields) originals.set(node, fields = new Map());
    fields.set(attr, {source, display});
    if (attr) node.setAttribute(attr, display);
    else {
      const el = node.parentElement;
      // 没有显式 value 的 option 默认把显示文字用作提交值。
      if (el.tagName === 'OPTION' && !el.hasAttribute('value')) el.setAttribute('value', el.value);
      node.data = display;
    }
  }
  function paint(node) {
    if (node.nodeType === 3) { render(node); return; }
    if (node.nodeType !== 1 || node.matches(exclude)) return;
    if (node.hasAttribute('data-fp-day')) {
      node.textContent = new Date(Number(node.dataset.fpDay)).toLocaleDateString(language, {month:'long', day:'numeric', weekday:'long'});
      return;
    }
    if (node.hasAttribute('data-language-set'))
      node.setAttribute('aria-pressed', String(node.dataset.languageSet === language));
    if (node.hasAttribute('data-theme-set'))
      node.setAttribute('aria-pressed', String(node.dataset.themeSet === document.documentElement.dataset.theme));
    for (const attr of attrs) {
      if (node.hasAttribute(attr) && (attr !== 'content' || node.matches('meta[name="description"]'))) render(node, attr);
    }
    // 多行输入框的提示和标签属于界面，文本节点则是用户的默认值。
    if (node.tagName !== 'TEXTAREA') for (const child of node.childNodes) paint(child);
  }
  function setLanguage(next) {
    if (!languages.includes(next) || next === language) return;
    language = next;
    document.documentElement.lang = next;
    paint(document.documentElement);
    window.dispatchEvent(new Event('freightpilot:language'));
  }
  function setTheme(theme) {
    if (!['day', 'night'].includes(theme) || document.documentElement.dataset.theme === theme) return;
    document.documentElement.dataset.theme = theme;
    document.querySelectorAll('[data-theme-set]').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.themeSet === theme)));
    window.dispatchEvent(new Event('freightpilot:theme'));
  }

  // 语言名写各自的文字，不随界面翻译。宽处显示全称，侧栏里显示简称，见 preferences.css。
  const picker = '<div class="fp-switch fp-language" role="group" aria-label="界面语言">' +
    [['zh-CN', '简体中文', '简'], ['zh-TW', '繁體中文', '繁'], ['en', 'English', 'EN']].map(([code, name, short]) =>
      '<button type="button" data-language-set="' + code + '" lang="' + code + '" aria-label="' + name + '" title="' + name + '">' +
      '<span class="full" translate="no">' + name + '</span><span class="short" translate="no">' + short + '</span></button>').join('') + '</div>';
  const controls = '<div class="fp-preferences">' + picker + '<div class="fp-switch fp-theme" role="group" aria-label="白天 / 黑夜">' +
    '<button type="button" data-theme-set="day" aria-label="白天模式" title="白天模式"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6 13 13M3 13l1.4-1.4M11.6 4.4 13 3"/></svg></button>' +
    '<button type="button" data-theme-set="night" aria-label="黑夜模式" title="黑夜模式"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.5 10.2A5.5 5.5 0 0 1 5.8 3.5 5.5 5.5 0 1 0 12.5 10.2Z"/></svg></button></div></div>';
  globalThis.FPLocale = {add, t, hasLabel: key => labels.has(key), controls, picker, get language() { return language; }};
  add({
  "白天 / 黑夜": ["白天 / 黑夜", "Day / night"],
  "FreightPilot 标志": ["FreightPilot 標誌", "FreightPilot logo"],
  "选择角色": ["選擇角色", "Choose your role"],
  "管理员给的邀请码": ["管理員提供的邀請碼", "Invite code from your admin"],
  "邀请码": ["邀請碼", "Invite code"],
  "输入你的账号": ["輸入你的帳號", "Enter your username"],
  "账号": ["帳號", "Username"],
  "口令": ["密碼", "Access key"],
  "再输入一次": ["再輸入一次", "Repeat key"],
  "再输入一次口令": ["再輸入一次密碼", "Confirm access key"],
  "登录 · FreightPilot": ["登入 · FreightPilot", "Sign in · FreightPilot"],
  "口令不对 · 请再试一次": ["密碼不對 · 請再試一次", "Wrong access key · Try again"],
  "ACCESS GRANTED · 权限通过": ["ACCESS GRANTED · 權限通過", "ACCESS GRANTED"],
  "FREIGHTPILOT · 运价与报价工作台": ["FREIGHTPILOT · 運價與報價工作台", "FREIGHTPILOT · Rates and quotes"],
  "登录": ["登入", "Sign in"],
  "管理员": ["管理員", "Admin"],
  "操作员": ["操作員", "Operator"],
  "运价确认 · 报价": ["運價確認 · 報價", "Rate review · Quotes"],
  "口令 · ACCESS KEY": ["密碼 · ACCESS KEY", "Access key"],
  "还没有账号？": ["還沒有帳號？", "New here?"],
  "注册账号": ["註冊帳號", "Create an account"],
  "Access granted · 权限通过": ["Access granted · 權限通過", "Access granted"],
  "欢迎回来": ["歡迎回來", "Welcome back"],
  "正在打开工作台": ["正在開啟工作台", "Opening the workbench"],
  "核对人，请出示口令。": ["核對人，請出示密碼。", "Enter your access key."],
  "全部功能 · 管理操作员": ["全部功能 · 管理操作員", "All features · Manage operators"],
  "按管理员授权 · 询价 · 运价 · 货箱": ["按管理員授權 · 詢價 · 運價 · 貨櫃", "Enquiries, rates and tracking by permission"],
  "直接注册 · 之后给同事发邀请码": ["直接註冊 · 之後給同事發邀請碼", "Register directly and invite colleagues"],
  "凭同公司管理员的邀请码注册": ["憑同公司管理員的邀請碼註冊", "Use an invite from your company admin"],
  "设置口令 · NEW KEY": ["設定密碼 · NEW KEY", "New access key"],
  "口令请查看启动终端": ["密碼請查看啟動終端機", "See the launch terminal for the key"],
  "注册管理员账号。": ["註冊管理員帳號。", "Create an admin account."],
  "凭邀请码注册操作员账号。": ["憑邀請碼註冊操作員帳號。", "Register with your company invite code."],
  "注册": ["註冊", "Register"],
  "合成演示 ·": ["合成演示 ·", "Demo ·"],
  "至少 6 个字符": ["至少 6 個字元", "6+ characters"],
  "已经有账号？": ["已經有帳號？", "Already registered?"],
  "返回登录": ["返回登入", "Back to sign in"],
  "这台电脑上还没有账号，请点下方「注册账号」。": ["這台電腦上還沒有帳號，請點下方「註冊帳號」。", "There are no accounts on this computer. Select “Create an account” below."],
  "没有通过，请看卡片上的提示。": ["沒有通過，請看卡片上的提示。", "Sign-in failed. Check the message on the form."],
  "没有注册成功，请看卡片上的提示。": ["沒有註冊成功，請看卡片上的提示。", "Registration failed. Check the message on the form."],
  "没有注册成功 · 请看卡片上的提示": ["沒有註冊成功 · 請看卡片上的提示", "Registration failed · Check the form"],
  "请填写同公司管理员给你的邀请码。": ["請填寫同公司管理員給你的邀請碼。", "Enter the invite code from your company admin."],
  "请输入你的账号。": ["請輸入你的帳號。", "Enter your username."],
  "请输入口令。": ["請輸入密碼。", "Enter your access key."],
  "口令至少 6 个字符。": ["密碼至少 6 個字元。", "Use at least 6 characters for the access key."],
  "两次输入的口令不一致。": ["兩次輸入的密碼不一致。", "The access keys do not match."],
  "连不上本机工作台服务，请确认它还在运行。": ["連不上本機工作台服務，請確認它還在運行。", "Cannot reach the local workbench. Check that it is running."],
  "没有成功，请再试一次。": ["沒有成功，請再試一次。", "Something went wrong. Please try again."],
  "欢迎加入，": ["歡迎加入，", "Welcome, "],
  "欢迎回来，": ["歡迎回來，", "Welcome back, "],
  "用户名需为 1-32 个字符，不能含 < > \" ' &": ["使用者名需為 1-32 個字元，不能含 < > \" ' &", "Use 1–32 characters. These symbols are not allowed: < > \" ' &"],
  "角色只能是管理员或操作员": ["角色只能是管理員或操作員", "Choose Admin or Operator"],
  "授权项不对": ["授權項不對", "Invalid permission"],
  "没有这个操作员，或者不是你邀请来的": ["沒有這個操作員，或者不是你邀請來的", "Operator unknown or invited by someone else"],
  "你还没用的邀请码太多了，请先作废一些": ["你還沒用的邀請碼太多了，請先作廢一些", "Revoke some unused invitations first"],
  "邀请码不对或已过期，请找你们公司的管理员重新发一个": ["邀請碼不對或已過期，請找你們公司的管理員重新發一個", "Invalid or expired invite. Ask your admin for a new code."],
  "这个用户名已经有人用了，换一个吧": ["這個使用者名已經有人用了，換一個吧", "Username taken. Try another."],
  "连续输错 5 次，请 60 秒后再试": ["連續輸錯 5 次，請 60 秒後再試", "5 failed attempts. Try again in 60 seconds."],
  "账号或口令不对": ["帳號或密碼不對", "Incorrect username or access key"],
  "请求无效": ["請求無效", "Invalid request"],
  "请求来源无效": ["請求來源無效", "Invalid request origin"],
  "请求过长": ["請求過長", "Request too long"],
  "界面语言": ["介面語言", "Language"],
  "白天模式": ["白天模式", "Day mode"],
  "黑夜模式": ["黑夜模式", "Night mode"],
  "注册管理员": ["註冊管理員", "Admin"],
  "注册操作员": ["註冊操作員", "Operator"],
  "管理员，请出示口令。": ["管理員，請出示密碼。", "Admin, enter your access key."],
  "操作员，请出示口令。": ["操作員，請出示密碼。", "Operator, enter your access key."],
  "注册账号 · FreightPilot": ["註冊帳號 · FreightPilot", "Create an account · FreightPilot"],
  "合成演示 · 登录": ["合成演示 · 登入", "Demo · Sign in"],
  "合成演示 · 注册账号": ["合成演示 · 註冊帳號", "Demo · Create an account"],
  "合成演示 · 登录 · FreightPilot": ["合成演示 · 登入 · FreightPilot", "Demo · Sign in · FreightPilot"],
  "合成演示 · 注册账号 · FreightPilot": ["合成演示 · 註冊帳號 · FreightPilot", "Demo · Create an account · FreightPilot"],
  "这个账号是管理员，请切换到「管理员」再登录。": ["這個帳號是管理員，請切換到「管理員」再登入。", "This account is an admin. Choose Admin and sign in again."],
  "这个账号是操作员，请切换到「操作员」再登录。": ["這個帳號是操作員，請切換到「操作員」再登入。", "This account is an operator. Choose Operator and sign in again."],
  "连续输错，请 {0} 秒后再试": ["連續輸錯，請 {0} 秒後再試", "Too many attempts. Try again in {0} seconds."],
  "口令至少 {0} 个字符": ["密碼至少 {0} 個字元", "Use at least {0} characters for your access key."],
  "欢迎加入，{0}": ["歡迎加入，{0}", "Welcome, {0}"],
  "欢迎回来，{0}": ["歡迎回來，{0}", "Welcome back, {0}"],
  "{0} · 正在打开工作台": ["{0} · 正在開啟工作台", "{0} · Opening the workbench"],
  "欢迎回来，管理员": ["歡迎回來，管理員", "Welcome back, Admin"],
  "权限通过，欢迎回来，管理员。": ["權限通過，歡迎回來，管理員。", "Access granted. Welcome back, Admin."],
  "欢迎加入，管理员": ["歡迎加入，管理員", "Welcome, Admin"],
  "权限通过，欢迎加入，管理员。": ["權限通過，歡迎加入，管理員。", "Access granted. Welcome, Admin."],
  "欢迎回来，操作员": ["歡迎回來，操作員", "Welcome back, Operator"],
  "权限通过，欢迎回来，操作员。": ["權限通過，歡迎回來，操作員。", "Access granted. Welcome back, Operator."],
  "欢迎加入，操作员": ["歡迎加入，操作員", "Welcome, Operator"],
  "权限通过，欢迎加入，操作员。": ["權限通過，歡迎加入，操作員。", "Access granted. Welcome, Operator."]
});
  document.documentElement.lang = language;
  if (!['day', 'night'].includes(document.documentElement.dataset.theme))
    document.documentElement.dataset.theme = globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'night' : 'day';
  document.addEventListener('DOMContentLoaded', () => {
    const slot = document.getElementById('login-preferences');
    if (slot) slot.innerHTML = controls;
    const standalone = document.getElementById('page-language');
    if (standalone) standalone.innerHTML = picker;
    paint(document.documentElement);
    const translate = records => {
      for (const {type, target, addedNodes, attributeName} of records) {
        if (!target.isConnected || (target.parentElement?.closest(exclude)) || target.matches?.(exclude)) continue;
        if (type !== 'attributes' && (target.tagName === 'TEXTAREA' || target.parentElement?.tagName === 'TEXTAREA')) continue;
        if (type === 'childList') for (const node of addedNodes) { if (node.isConnected) paint(node); }
        else if (type === 'characterData') render(target);
        else render(target, attributeName);
      }
    };
    const observer = new MutationObserver(translate);
    observer.observe(document.documentElement, {subtree: true, childList: true, characterData: true, attributeFilter: attrs.slice(0, 4)});
    // 译文的高度可能和原文不同。重画后要马上恢复滚动位置的页面，先把攒下的改动翻译完。
    FPLocale.flush = () => translate(observer.takeRecords());
  });
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-language-set], [data-theme-set]');
    if (!button) return;
    const {languageSet, themeSet} = button.dataset;
    if (languageSet) { setLanguage(languageSet); save(languageKey, language); }
    else { setTheme(themeSet); save(themeKey, themeSet); }
  });
  window.addEventListener('storage', event => {
    if (event.key === languageKey) setLanguage(event.newValue ?? defaultLanguage);
    if (event.key === themeKey) setTheme(event.newValue);
  });
})();
