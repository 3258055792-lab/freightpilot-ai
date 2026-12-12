// 批量确认或退回之前要讲清楚：到底提交哪几张卡。
// 勾选可以跨工作表保留，所以被筛掉或所在工作表已收起的卡也可能在已选里。
// 确认框按工作表列出全部卡号（不设上限，可滚动），看不见的卡逐张标出；
// 提交的卡号从确认框里实际列出的条目读回，和计划对不上就一张都不提交。
const sheetOf = card => card.import?.sheet || '未注明工作表';

// cards：运价簿里的全部卡（按簿内顺序）；selected：已勾选的卡号；shown：当前页面上看得见的卡号
// book：当前运价簿 {number, id, sha}，和卡号一起锁进计划，提交时只认这本
export function reviewPlan({action, cards, selected, shown, by, book}) {
  const picked = cards.filter(card => selected.has(card.id));
  const groups = new Map();
  for (const card of picked) {
    if (!groups.has(sheetOf(card))) groups.set(sheetOf(card), []);
    groups.get(sheetOf(card)).push({id: card.id, hidden: !shown.has(card.id)});
  }
  const verb = action === 'confirm' ? '确认' : '退回';
  const hidden = picked.filter(card => !shown.has(card.id)).length;
  const grouped = [...groups].map(([sheet, items]) => ({sheet, items}));
  return {
    action, verb, by, hidden, book,
    ids: grouped.flatMap(group => group.items.map(item => item.id)),  // 和确认框列出的顺序一致
    groups: grouped,
    title: verb + ' ' + picked.length + ' 张运价卡',
    warning: hidden ? '其中 ' + hidden + ' 张当前未显示（被筛选掉，或所在工作表已收起），下面已标出，也会一起' + verb + '。' : '',
    footer: '核对人 ' + by + (action === 'confirm' ? '。确认后这些卡可以用于试算。' : '。'),
  };
}

// 把计划画成确认框里的清单：每张卡一个带 data-id 的条目。只用 textContent，卡号来自真实运价簿。
export function reviewList(doc, plan) {
  const make = (tag, text, cls) => {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const root = make('div', undefined, 'review-list');
  for (const group of plan.groups) {
    const section = make('section');
    section.append(make('h3', group.sheet + ' · ' + group.items.length + ' 张'));
    const list = make('ul');
    for (const item of group.items) {
      const row = make('li', item.id, item.hidden ? 'hidden-card' : undefined);
      row.dataset.id = item.id;
      if (item.hidden) row.append(make('span', '未显示', 'badge warn'));
      list.append(row);
    }
    section.append(list);
    root.append(section);
  }
  return root;
}

// 确认框里实际列出的卡号必须和计划逐张一致，否则不提交
export function sameIds(listed, planned) {
  return listed.length === planned.length && listed.every((id, i) => id === planned[i]);
}

// 提交一次确认或退回。顺序固定：
// 1. 运价簿正在读取时不开确认框；
// 2. 确认框取消就不提交；框里列出的卡号和计划不一致也不提交；
// 3. 关框后再核对一次：当前仍是计划里那本运价簿（编号和原表 SHA 都相同）且没有在读取，否则不提交；
// 4. 只向计划里锁住的运价簿编号提交，不读当前页面上的编号。
// state() 返回 {number, sha, loading}；ask(plan) 返回框里列出的卡号或 null；post(number, ids) 发请求。
export async function submitReview({plan, state, ask, post}) {
  if (state().loading) return {sent: false, reason: 'loading'};
  const listed = await ask(plan);
  if (!listed) return {sent: false, reason: 'cancelled'};
  if (!sameIds(listed, plan.ids)) return {sent: false, reason: 'mismatch'};
  const now = state();
  if (now.loading || now.number !== plan.book.number || now.sha !== plan.book.sha) return {sent: false, reason: 'book-changed'};
  return {sent: true, result: await post(plan.book.number, listed)};
}

// 「全选待确认」：当前筛选下所有工作表里状态为待确认的卡（已退回的不选，要逐张重新看过）
export function pendingInView(cards) {
  return cards.filter(card => card.review.state === 'pending').map(card => card.id);
}
// 每次编辑、切换运价簿或重新试算都使在途请求失效。只允许从当前回执生成客户单。
export function createTrial({send, clear, render, fail}) {
  let revision = 0, current = null;
  function reset() {
    revision++;
    current = null;
    clear();
  }
  return {
    reset,
    get current() { return current; },
    async run(input) {
      reset();
      const ticket = revision;
      try {
        const result = await send(input);
        if (ticket !== revision) return;
        if (result.status === 'ok') current = {input, result};
        render(result);
      } catch (error) {
        if (ticket !== revision) return;
        current = null;
        fail(error);
      }
    },
  };
}
