import {rateStore} from './rate-store-client.mjs';

// Tools for a customer inquiry against the local rate store.
// rate_cards_find lists confirmed cards (no prices). rate_quote prices one card, and only
// after the operator approves this exact card and these exact inputs through the approval provider.

const blocked = reason => ({status: 'blocked', reason});
const str = (description, extra = {}) => ({type: 'string', description, ...extra});
const MODE_ENUM = ['express', 'air', 'sea', 'truck', 'rail', 'other'];

const findTool = {
  name: 'rate_cards_find',
  description: '在本机运价库里查找已确认的运价卡。按目的国查找，可加运输方式和货类缩小范围。只返回卡的名称、运输方式、货类、时效和是否需要邮编，不返回价格。',
  parameters: {
    type: 'object',
    properties: {
      destination_country: str('目的国中文名，例如 美国、德国；必须与可报价线路列表中的写法一致'),
      mode: str('运输方式，可为空', {enum: MODE_ENUM}),
      category: str('货类，必须是可报价线路列表中该线路的货类之一；不确定时留空'),
    },
    required: ['destination_country'],
    additionalProperties: false,
  },
};

const quoteTool = {
  name: 'rate_quote',
  description: '用一张已确认的运价卡试算这票货。程序会先请操作员核对卡片和输入，操作员确认后才计算；未确认不返回金额。重量和体积必须是客户原文写明的整票总数。',
  parameters: {
    type: 'object',
    properties: {
      book: {type: 'integer', description: 'rate_cards_find 返回的运价簿编号'},
      card: str('rate_cards_find 返回的运价卡编号'),
      destination_country: str('目的国中文名'),
      category: str('货类，必须是这张卡的货类之一'),
      weight_kg: str('整票总毛重，单位 kg，十进制数字字符串'),
      volume_m3: str('整票总体积，单位 m³，十进制数字字符串；原文没有时省略'),
      pieces: {type: 'integer', description: '件数；原文没有时省略'},
      postcode: str('收件邮编；卡片需要邮编时必填，否则省略'),
    },
    required: ['book', 'card', 'destination_country', 'category', 'weight_kg'],
    additionalProperties: false,
  },
};

const cardKey = card => card.book + ':' + card.card;
// Expired or not-yet-valid cards are shown to the operator but can never be picked or priced.
const usable = card => card.validity_state === 'valid' || card.validity_state === 'unknown';
function validityText(card) {
  const {from, until} = card.validity || {};
  if (card.validity_state === 'expired') return `已于 ${until} 到期，不能选`;
  if (card.validity_state === 'not_yet') return `自 ${from} 起生效，不能选`;
  if (card.validity_state === 'unknown') return '有效期未写明，待核实，只给部分合计';
  return until ? `有效期至 ${until}` : `自 ${from} 起有效`;
}
const cardLabel = card => `${card.name}（运价簿 ${card.book}${card.transit ? ' · 时效 ' + card.transit : ''} · ${validityText(card)}${card.needs_postcode ? ' · 需邮编' : ''}）`;

function unknownKeys(args, definition) {
  return Object.keys(args).some(key => !Object.hasOwn(definition.parameters.properties, key));
}

async function store(request, rateDb, signal) {
  const answer = await rateStore(request, rateDb, signal);
  if (answer.http_status !== 200) throw Object.assign(Error(answer.body?.error || '运价库请求失败'), {status: answer.http_status});
  return answer.body;
}

// date: quote day YYYY-MM-DD; omitted means today on this machine.
export function rateToolRegistry({approval, rateDb, date: quoteDate, checkRoute} = {}) {
  const registry = new Map();
  registry.set(findTool.name, {
    ...findTool,
    async execute(args, exec = {}) {
      if (unknownKeys(args, findTool)) return JSON.stringify(blocked('包含未支持的参数。'));
      const request = {op: 'match', destination_country: args.destination_country, ...(quoteDate ? {date: quoteDate} : {})};
      if (args.mode) request.mode = args.mode;
      if (args.category) request.category = args.category;
      const {cards} = await store(request, rateDb, exec.signal);
      return JSON.stringify({status: cards.length ? 'cards_found' : 'no_cards', cards});
    },
  });
  registry.set(quoteTool.name, {
    ...quoteTool,
    async execute(args, exec = {}) {
      if (unknownKeys(args, quoteTool)) return JSON.stringify(blocked('包含未支持的参数；模型提供的确认标记不能代替操作员确认。'));
      if (!Number.isInteger(args.book) || typeof args.card !== 'string' || !args.card) return JSON.stringify(blocked('没有指定运价簿和运价卡。'));
      // Re-resolve the card from the store: the model may only price a card that is confirmed
      // for this destination and goods category right now.
      const {cards, date} = await store({op: 'match', destination_country: args.destination_country, category: args.category, ...(quoteDate ? {date: quoteDate} : {})}, rateDb, exec.signal);
      const modelPick = cards.find(c => c.book === args.book && c.card === args.card);
      if (!modelPick) return JSON.stringify(blocked('这张卡不是该目的国、该货类的已确认运价卡。'));
      // Compare the inquiry with the actual card, not a mode inferred from a model-supplied ID.
      const routeCheck = checkRoute?.(modelPick, args);
      if (routeCheck?.issue) return JSON.stringify(blocked(routeCheck.issue));
      // Every confirmed card for the same destination, category and mode is shown to the operator.
      // Only cards valid on the quote day (or with no dates on the sheet) can be picked; the
      // default is the model's card unless it is out of date. Names, transit and validity only, never prices.
      const route = [modelPick, ...cards.filter(c => c !== modelPick && c.mode === modelPick.mode)];
      const outdated = route.filter(c => !usable(c));
      // Keep the model's card while it is usable. Otherwise default to a card known to be valid,
      // and only when there is none, to one whose validity is unknown.
      const proposed = usable(modelPick) ? modelPick
        : route.find(c => c.validity_state === 'valid') ?? route.find(c => c.validity_state === 'unknown');
      const choices = proposed ? [proposed, ...route.filter(c => c !== proposed && usable(c))] : [];
      if (!proposed) return JSON.stringify(blocked(`这条线路已确认的运价卡在报价日 ${date} 都不在有效期内，请先更新运价。`));
      if (proposed.needs_postcode && !args.postcode) return JSON.stringify({...blocked('这张卡按邮编分区计价，需要客户提供收件邮编。'), missing:'postcode'});
      const others = choices.slice(1);
      if (!approval || typeof approval.request !== 'function' || !exec.signal || exec.signal.aborted) {
        return JSON.stringify(blocked('当前没有可用的操作员确认通道，停止试算。'));
      }
      const shipment = {destination_country: args.destination_country, category: args.category, weight_kg: args.weight_kg};
      for (const key of ['volume_m3', 'pieces', 'postcode']) if (args[key] !== undefined && args[key] !== '') shipment[key] = args[key];
      let outcome;
      try {
        outcome = await approval.request({
          toolName: quoteTool.name, callId: exec.callId, signal: exec.signal,
          reason: [
            '请核对本次试算：',
            ...(routeCheck?.warning ? [routeCheck.warning] : []),
            `运价卡：${proposed.name}（运价簿 ${proposed.book} · ${proposed.file}）`,
            `线路：${proposed.country} · ${proposed.mode_label}${proposed.transit ? ' · 时效 ' + proposed.transit : ''}`,
            `有效期：${validityText(proposed)}（报价日 ${date}）`,
            ...(proposed !== modelPick ? [`模型选的卡 ${modelPick.name}（运价簿 ${modelPick.book}）${validityText(modelPick)}，已改为上面这张。`] : []),
            `货类：${args.category}`,
            `总重量：${args.weight_kg} kg`,
            ...(shipment.volume_m3 ? [`总体积：${shipment.volume_m3} m³`] : []),
            ...(shipment.pieces ? [`件数：${shipment.pieces}`] : []),
            ...(shipment.postcode ? [`邮编：${shipment.postcode}`] : []),
            ...(others.length ? ['', `同一线路、货类还有 ${others.length} 张可选的已确认运价卡：`, ...others.map(c => '- ' + cardLabel(c))] : []),
            ...(outdated.length ? ['', `另有 ${outdated.length} 张已确认的卡不在有效期内，不能选：`, ...outdated.map(c => '- ' + cardLabel(c))] : []),
            '',
            others.length ? '可以在下方改选其中一张，确认后按所选的卡计算。' : '确认后按这张卡计算。',
          ].join('\n'),
          choices: choices.map(c => ({key: cardKey(c), label: cardLabel(c)})),
        });
      } catch {
        if (!exec.signal.aborted) return JSON.stringify(blocked('操作员确认通道不可用，停止试算。'));
      }
      if (outcome === 'timed-out' || (exec.signal.aborted && exec.signal.reason?.name === 'TimeoutError')) {
        return JSON.stringify(blocked('等待操作员确认已超时，本次未试算。'));
      }
      const decision = typeof outcome === 'object' && outcome ? outcome.outcome : outcome;
      if (decision !== 'allowed-once' || exec.signal.aborted) return JSON.stringify(blocked('操作员没有确认。'));
      const chosenKey = typeof outcome === 'object' && outcome.choice ? outcome.choice : cardKey(proposed);
      const card = choices.find(c => cardKey(c) === chosenKey);
      if (!card) return JSON.stringify(blocked('操作员选的运价卡不在候选里，本次未试算。'));
      if (card.needs_postcode && !shipment.postcode) return JSON.stringify({...blocked('所选的卡按邮编分区计价，需要客户提供收件邮编。'), missing:'postcode'});
      const result = await store({op: 'quote', book: card.book, card: card.card, shipment, date, review_id: card.review_id}, rateDb);
      return JSON.stringify({status: 'quoted', card, chosen_by_operator: card !== proposed, replaced_outdated: proposed !== modelPick && card === proposed, date, shipment, result});
    },
  });
  return registry;
}
