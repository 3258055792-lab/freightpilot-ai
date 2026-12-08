// 批量确认或退回之前要讲清楚：到底提交哪几张卡。
// 勾选可以跨工作表保留，所以被筛掉或所在工作表已收起的卡也可能在已选里；
// 确认框按工作表列出全部卡号，并单独写明其中哪些当前看不见。不读写页面，方便单独测试。
const LIST_LIMIT = 40;
const sheetOf = card => card.import?.sheet || '未注明工作表';

function listBySheet(cards, limit) {
  const groups = new Map();
  let listed = 0;
  for (const card of cards) {
    if (listed >= limit) break;
    if (!groups.has(sheetOf(card))) groups.set(sheetOf(card), []);
    groups.get(sheetOf(card)).push(card.id);
    listed++;
  }
  const lines = [...groups].map(([sheet, ids]) => sheet + '：' + ids.join('、'));
  if (cards.length > listed) lines.push('……另有 ' + (cards.length - listed) + ' 张');
  return lines;
}

// cards：运价簿里的全部卡（按簿内顺序）；selected：已勾选的卡号；shown：当前页面上看得见的卡号
export function reviewPlan({action, cards, selected, shown, by}) {
  const picked = cards.filter(card => selected.has(card.id));
  const hidden = picked.filter(card => !shown.has(card.id));
  const verb = action === 'confirm' ? '确认' : '退回';
  const parts = [verb + ' ' + picked.length + ' 张运价卡（核对人 ' + by + '）：', '', ...listBySheet(picked, LIST_LIMIT)];
  if (hidden.length) {
    parts.push('', '注意：其中 ' + hidden.length + ' 张当前未显示（被筛选掉，或所在工作表已收起），也会一起' + verb + '：',
      ...listBySheet(hidden, LIST_LIMIT));
  }
  if (action === 'confirm') parts.push('', '确认后这些卡可以用于试算。');
  return {ids: picked.map(card => card.id), hidden: hidden.length, text: parts.join('\n')};
}
