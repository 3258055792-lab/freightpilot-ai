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
const cardLabel = card => `${card.name}（运价簿 ${card.book}${card.transit ? ' · 时效 ' + card.transit : ''}${card.needs_postcode ? ' · 需邮编' : ''}）`;

function unknownKeys(args, definition) {
  return Object.keys(args).some(key => !Object.hasOwn(definition.parameters.properties, key));
}

async function store(request, rateDb, signal) {
  const answer = await rateStore(request, rateDb, signal);
  if (answer.http_status !== 200) throw Object.assign(Error(answer.body?.error || '运价库请求失败'), {status: answer.http_status});
  return answer.body;
}

export function rateToolRegistry({approval, rateDb} = {}) {
  const registry = new Map();
  registry.set(findTool.name, {
    ...findTool,
    async execute(args, exec = {}) {
      if (unknownKeys(args, findTool)) return JSON.stringify(blocked('包含未支持的参数。'));
      const request = {op: 'match', destination_country: args.destination_country};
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
      const {cards} = await store({op: 'match', destination_country: args.destination_country, category: args.category}, rateDb, exec.signal);
      const proposed = cards.find(c => c.book === args.book && c.card === args.card);
      if (!proposed) return JSON.stringify(blocked('这张卡不是该目的国、该货类的已确认运价卡。'));
      if (proposed.needs_postcode && !args.postcode) return JSON.stringify(blocked('这张卡按邮编分区计价，需要客户提供收件邮编。'));
      // Every other confirmed card for the same destination, category and mode is shown to the
      // operator, who may pick one of them instead. Names and transit only, never prices.
      const choices = [proposed, ...cards.filter(c => c !== proposed && c.mode === proposed.mode)];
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
            `运价卡：${proposed.name}（运价簿 ${proposed.book} · ${proposed.file}）`,
            `线路：${proposed.country} · ${proposed.mode_label}${proposed.transit ? ' · 时效 ' + proposed.transit : ''}`,
            `货类：${args.category}`,
            `总重量：${args.weight_kg} kg`,
            ...(shipment.volume_m3 ? [`总体积：${shipment.volume_m3} m³`] : []),
            ...(shipment.pieces ? [`件数：${shipment.pieces}`] : []),
            ...(shipment.postcode ? [`邮编：${shipment.postcode}`] : []),
            ...(others.length ? ['', `同一线路、货类还有 ${others.length} 张已确认的运价卡：`, ...others.map(c => '- ' + cardLabel(c))] : []),
            '',
            others.length ? '可以在下方改选其中一张，确认后按所选的卡计算。' : '确认后按这张卡计算。',
          ].join('\n'),
          choices: choices.map(c => ({key: cardKey(c), label: cardLabel(c)})),
        });
      } catch {
        if (!exec.signal.aborted) return JSON.stringify(blocked('操作员确认通道不可用，停止试算。'));
      }
      if (exec.signal.aborted && exec.signal.reason?.name === 'TimeoutError') return JSON.stringify(blocked('等待操作员确认已超时，本次未试算。'));
      const decision = typeof outcome === 'object' && outcome ? outcome.outcome : outcome;
      if (decision !== 'allowed-once' || exec.signal.aborted) return JSON.stringify(blocked('操作员没有确认，本次未试算。'));
      const chosenKey = typeof outcome === 'object' && outcome.choice ? outcome.choice : cardKey(proposed);
      const card = choices.find(c => cardKey(c) === chosenKey);
      if (!card) return JSON.stringify(blocked('操作员选的运价卡不在候选里，本次未试算。'));
      if (card.needs_postcode && !shipment.postcode) return JSON.stringify(blocked('所选的卡按邮编分区计价，需要客户提供收件邮编。'));
      const result = await store({op: 'quote', book: card.book, card: card.card, shipment}, rateDb);
      return JSON.stringify({status: 'quoted', card, chosen_by_operator: card !== proposed, shipment, result});
    },
  });
  return registry;
}
