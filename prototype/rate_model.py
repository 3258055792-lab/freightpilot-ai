#!/usr/bin/env python3
"""Standard rate model (P4-2): validate a rate book and calculate one shipment.

A rate book is JSON produced by an importer (P4-3 Excel, P4-4 PDF) from one
source file. Calculation is deterministic and uses Decimal only. Every amount
line carries the source location it came from. Cards that a person has not
confirmed are never priced. Currencies are never converted. Charges settled
"at actual cost" are listed as pending and never estimated.

See docs/rate-model.md for the field reference.
"""
import argparse
import datetime as dt
import json
import sys
from decimal import Decimal, InvalidOperation, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP
from pathlib import Path

SCHEMA = 'freightpilot.rate-book/1'
MODES = {'sea', 'air', 'express', 'rail', 'truck', 'other'}
KINDS = {'freight', 'surcharge', 'fee'}
BASE_UNITS = {'kg', 'g', 'm3', 'piece', 'shipment', 'sku', 'product', 'percent'}
PRICING = {'rate', 'tiers', 'first_additional', 'zone_tiers', 'percent', 'value_percent', 'actual'}
PER_PIECE_PRICING = {'rate', 'tiers'}
VALUE_BASES = {'declared_value', 'cod_amount'}
BOUNDS = {'lower_exclusive', 'lower_inclusive'}
SHIPMENT_FIELDS = {'category', 'city', 'postcode', 'zone', 'weight_kg', 'volume_m3', 'pieces', 'density_kg_per_m3',
                   'declared_value', 'cod_amount', 'sku_count', 'product_count', 'longest_side_cm',
                   'heaviest_piece_kg'}
PIECE_FIELDS = {'piece_weight_kg', 'length_cm', 'width_cm', 'height_cm', 'longest_side_cm', 'length_plus_girth_cm'}
TEXT_FIELDS = {'category', 'city', 'postcode', 'zone'}
OPS = {'eq', 'ne', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte'}
NUMERIC_OPS = {'gt', 'gte', 'lt', 'lte'}
ROUNDING = {'up': ROUND_CEILING, 'down': ROUND_FLOOR, 'half_up': ROUND_HALF_UP}
CENT = Decimal('0.01')


class RateBookError(ValueError):
    """The rate book does not follow the model. Messages list every problem."""


class Blocked(Exception):
    """One charge cannot be priced. The whole calculation then shows no amount."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------- validation

def dec(value, where, problems, positive=False):
    """Parse a decimal written as a string. Floats are refused to keep exact cents."""
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        problems.append(f'{where}: 应为字符串形式的数字，例如 "12.50"')
        return None
    try:
        number = Decimal(str(value).strip())
    except InvalidOperation:
        problems.append(f'{where}: 不是数字：{value!r}')
        return None
    if not number.is_finite():
        problems.append(f'{where}: 不是有限数字')
        return None
    if number < 0 or (positive and number == 0):
        problems.append(f'{where}: 应为{"正数" if positive else "非负数"}')
        return None
    return number


def unit_ok(unit):
    if unit in BASE_UNITS:
        return True
    return isinstance(unit, str) and unit.startswith('container:') and len(unit) > len('container:')


def check_source(source, where, problems):
    if not isinstance(source, dict) or not any(source.get(k) for k in ('cell', 'range', 'page', 'note')):
        problems.append(f'{where}.source: 必须注明单元格(cell/range)、PDF 页码(page)或人工录入说明(note)')


def check_condition(cond, where, problems, fields):
    if isinstance(cond, dict) and 'any' in cond:
        group = cond['any']
        if not isinstance(group, list) or len(group) < 2:
            problems.append(f'{where}.any: 「或」条件至少两项')
            return
        for i, inner in enumerate(group):
            check_condition(inner, f'{where}.any[{i}]', problems, fields)
        return
    if not isinstance(cond, dict) or cond.get('field') not in fields or cond.get('op') not in OPS:
        problems.append(f'{where}: 条件需要 field（{sorted(fields)}）和 op（{sorted(OPS)}），或写成 {{"any": [...]}}')
        return
    if cond['op'] in {'in', 'not_in'} and not isinstance(cond.get('value'), list):
        problems.append(f'{where}.value: {cond["op"]} 条件的值应为列表')
    if cond['field'] in VALUE_BASES and not (isinstance(cond.get('currency'), str) and len(cond['currency']) == 3):
        problems.append(f'{where}.currency: 按货值或代收额设门槛时，必须写明门槛的币种')
    if cond['op'] in NUMERIC_OPS:
        if cond['field'] in TEXT_FIELDS:
            problems.append(f'{where}: {cond["field"]} 是文字，不能比大小')
        dec(cond.get('value'), f'{where}.value', problems)


def check_tiers(tiers, where, problems, zone=False):
    if not isinstance(tiers, list) or not tiers:
        problems.append(f'{where}.tiers: 至少一档')
        return
    previous_to = None
    for i, tier in enumerate(tiers):
        here = f'{where}.tiers[{i}]'
        if not isinstance(tier, dict):
            problems.append(f'{here}: 应为对象')
            continue
        low = dec(tier.get('from'), f'{here}.from', problems)
        high = None if tier.get('to') is None else dec(tier.get('to'), f'{here}.to', problems, positive=True)
        if low is not None and high is not None and high <= low:
            problems.append(f'{here}: to 必须大于 from')
        if previous_to is None and i > 0:
            problems.append(f'{here}: 前一档没有上限，后面不能再有档位')
        if previous_to is not None and low is not None and low < previous_to:
            problems.append(f'{here}: 与前一档重叠')
        previous_to = high
        if zone:
            if tier.get('mode') not in {'rate', 'amount'}:
                problems.append(f'{here}.mode: 应为 rate 或 amount')
            values = tier.get('values')
            if not isinstance(values, dict) or not values:
                problems.append(f'{here}.values: 应为 分区→价格 的对象')
            else:
                for name, value in values.items():
                    dec(value, f'{here}.values.{name}', problems)
        else:
            has_rate, has_amount = 'rate' in tier, 'amount' in tier
            if has_rate == has_amount:
                problems.append(f'{here}: rate（按计费量）和 amount（整档一口价）必须且只能填一个')
            dec(tier['rate'] if has_rate else tier.get('amount'), f'{here}.{"rate" if has_rate else "amount"}', problems)
        if 'source' in tier:
            check_source(tier['source'], here, problems)


def check_charge(charge, where, problems, zone_maps):
    if not isinstance(charge, dict):
        problems.append(f'{where}: 应为对象')
        return
    for key in ('id', 'name'):
        if not isinstance(charge.get(key), str) or not charge.get(key).strip():
            problems.append(f'{where}.{key}: 必填')
    if charge.get('kind') not in KINDS:
        problems.append(f'{where}.kind: 应为 {sorted(KINDS)} 之一')
    unit = charge.get('unit')
    if not unit_ok(unit):
        problems.append(f'{where}.unit: 应为 {sorted(BASE_UNITS)} 或 container:<柜型>')
    pricing = charge.get('pricing')
    ptype = pricing.get('type') if isinstance(pricing, dict) else None
    if ptype not in PRICING:
        problems.append(f'{where}.pricing.type: 应为 {sorted(PRICING)} 之一')
        ptype = None
    if ptype and ptype != 'actual' and (ptype in {'percent', 'value_percent'}) != (unit == 'percent'):
        problems.append(f'{where}: 只有 percent 和 value_percent 计价使用 percent 单位')
    currency = charge.get('currency')
    needs_currency = ptype not in {'percent', 'actual'}
    if (needs_currency or currency is not None) and not (isinstance(currency, str) and len(currency) == 3
                                                         and currency.isupper()):
        problems.append(f'{where}.currency: 应为三位大写币种代码，例如 CNY；币种按费项记录')
    p = pricing or {}
    if ptype == 'rate':
        dec(p.get('rate'), f'{where}.pricing.rate', problems)
        if 'per' in p:
            dec(p['per'], f'{where}.pricing.per', problems, positive=True)
    elif ptype in {'tiers', 'zone_tiers'}:
        if p.get('bounds') not in BOUNDS:
            problems.append(f'{where}.pricing.bounds: 档位边界必须人工确认，应为 {sorted(BOUNDS)} 之一')
        if 'per' in p:
            dec(p['per'], f'{where}.pricing.per', problems, positive=True)
        check_tiers(p.get('tiers'), f'{where}.pricing', problems, zone=ptype == 'zone_tiers')
        if ptype == 'zone_tiers':
            if p.get('zone_map') not in zone_maps:
                problems.append(f'{where}.pricing.zone_map: 找不到分区表 {p.get("zone_map")!r}')
            beyond = p.get('beyond')
            if beyond is not None:
                last = (p.get('tiers') or [{}])[-1]
                if not isinstance(last, dict) or last.get('to') is None or last.get('mode') != 'amount':
                    problems.append(f'{where}.pricing.beyond: 末档必须有上限且为整档一口价(amount)，才能按步加价')
                if not isinstance(beyond, dict):
                    problems.append(f'{where}.pricing.beyond: 应为 {{"step": ..., "values": {{分区: 每步加价}}}}')
                else:
                    dec(beyond.get('step'), f'{where}.pricing.beyond.step', problems, positive=True)
                    values = beyond.get('values')
                    if not isinstance(values, dict) or not values:
                        problems.append(f'{where}.pricing.beyond.values: 应为 分区→每步加价')
                    else:
                        for name, value in values.items():
                            dec(value, f'{where}.pricing.beyond.values.{name}', problems)
    elif ptype == 'first_additional':
        for key in ('first', 'step'):
            dec(p.get(key), f'{where}.pricing.{key}', problems, positive=True)
        for key in ('first_amount', 'step_amount'):
            dec(p.get(key), f'{where}.pricing.{key}', problems)
        if p.get('up_to') is not None:
            dec(p.get('up_to'), f'{where}.pricing.up_to', problems, positive=True)
    elif ptype == 'percent':
        dec(p.get('percent'), f'{where}.pricing.percent', problems)
        if not isinstance(p.get('of'), list) or not p.get('of'):
            problems.append(f'{where}.pricing.of: 列出按比例计算的费项 id')
    elif ptype == 'value_percent':
        dec(p.get('percent'), f'{where}.pricing.percent', problems)
        if p.get('of') not in VALUE_BASES:
            problems.append(f'{where}.pricing.of: 应为 {sorted(VALUE_BASES)} 之一')
    if charge.get('per_piece'):
        if ptype not in PER_PIECE_PRICING:
            problems.append(f'{where}.per_piece: 逐件费项只支持 {sorted(PER_PIECE_PRICING)} 计价')
        if unit not in {'piece', 'kg'}:
            problems.append(f'{where}.per_piece: 逐件费项的单位应为 piece 或 kg')
    if 'contingent' in charge and not (isinstance(charge['contingent'], str) and charge['contingent'].strip()):
        problems.append(f'{where}.contingent: 写明在什么情况下收取，例如「拒签时」')
    for key in ('minimum', 'min_quantity'):
        if key in charge:
            dec(charge[key], f'{where}.{key}', problems, positive=key == 'min_quantity')
    rounding = charge.get('rounding')
    if rounding is not None:
        if not isinstance(rounding, dict) or rounding.get('mode') not in ROUNDING:
            problems.append(f'{where}.rounding.mode: 应为 {sorted(ROUNDING)} 之一')
        else:
            dec(rounding.get('step'), f'{where}.rounding.step', problems, positive=True)
    fields = SHIPMENT_FIELDS | PIECE_FIELDS if charge.get('per_piece') else SHIPMENT_FIELDS
    for i, cond in enumerate(charge.get('when') or []):
        check_condition(cond, f'{where}.when[{i}]', problems, fields)
    check_source(charge.get('source'), where, problems)


def validate(book):
    """Return the list of problems; empty means the book follows the model."""
    problems = []
    if not isinstance(book, dict) or book.get('schema') != SCHEMA:
        return [f'schema: 应为 {SCHEMA!r}']
    source = (book.get('book') or {}).get('source') or {}
    if not isinstance(source.get('file'), str) or not source.get('file'):
        problems.append('book.source.file: 必填，原始报价文件名')
    sha = source.get('sha256')
    if not (isinstance(sha, str) and len(sha) == 64 and all(c in '0123456789abcdef' for c in sha)):
        problems.append('book.source.sha256: 应为原始文件的 64 位小写 SHA-256')
    if source.get('kind') not in {'xlsx', 'pdf', 'manual'}:
        problems.append('book.source.kind: 应为 xlsx、pdf 或 manual')
    zone_maps = {}
    for i, zmap in enumerate(book.get('zone_maps') or []):
        where = f'zone_maps[{i}]'
        if not isinstance(zmap, dict) or not zmap.get('id'):
            problems.append(f'{where}.id: 必填')
            continue
        if zmap['id'] in zone_maps:
            problems.append(f'{where}.id: 重复 {zmap["id"]!r}')
        zone_maps[zmap['id']] = zmap
        if zmap.get('by') != 'postcode':
            problems.append(f'{where}.by: 目前只支持 postcode')
        ranges = zmap.get('ranges')
        if not isinstance(ranges, list) or not ranges:
            problems.append(f'{where}.ranges: 至少一段邮编区间')
        else:
            for j, r in enumerate(ranges):
                if not isinstance(r, dict) or not all(isinstance(r.get(k), str) and r.get(k) for k in ('from', 'to', 'zone')):
                    problems.append(f'{where}.ranges[{j}]: 需要字符串 from、to、zone')
                elif len(r['from']) != len(r['to']) or r['from'] > r['to']:
                    problems.append(f'{where}.ranges[{j}]: from、to 位数应相同且 from ≤ to')
        check_source(zmap.get('source'), where, problems)
    charge_sets = {}
    for i, cset in enumerate(book.get('charge_sets') or []):
        where = f'charge_sets[{i}]'
        if not isinstance(cset, dict) or not cset.get('id'):
            problems.append(f'{where}.id: 必填')
            continue
        if cset['id'] in charge_sets:
            problems.append(f'{where}.id: 重复 {cset["id"]!r}')
        charge_sets[cset['id']] = cset
        for j, charge in enumerate(cset.get('charges') or []):
            check_charge(charge, f'{where}.charges[{j}]', problems, zone_maps)
    cards = book.get('cards')
    if not isinstance(cards, list) or not cards:
        problems.append('cards: 至少一张运价卡')
        cards = []
    seen = set()
    for i, card in enumerate(cards):
        where = f'cards[{i}]'
        if not isinstance(card, dict):
            problems.append(f'{where}: 应为对象')
            continue
        if not card.get('id') or card['id'] in seen:
            problems.append(f'{where}.id: 必填且不能重复')
        seen.add(card.get('id'))
        if not card.get('name'):
            problems.append(f'{where}.name: 必填，渠道或产品名')
        if card.get('mode') not in MODES:
            problems.append(f'{where}.mode: 应为 {sorted(MODES)} 之一')
        dest = card.get('destination') or {}
        if not dest.get('country'):
            problems.append(f'{where}.destination.country: 必填；多个国家请拆成多张卡')
        if dest.get('zone_map') is not None and dest['zone_map'] not in zone_maps:
            problems.append(f'{where}.destination.zone_map: 找不到分区表 {dest["zone_map"]!r}')
        if not isinstance(card.get('categories'), list) or not card['categories']:
            problems.append(f'{where}.categories: 至少一个货类；表上没写时由人确认后填写')
        validity = card.get('validity') or {}
        for key in ('from', 'until'):
            if validity.get(key) is not None:
                try:
                    dt.date.fromisoformat(validity[key])
                except (TypeError, ValueError):
                    problems.append(f'{where}.validity.{key}: 应为 YYYY-MM-DD；表上没写就省略')
        vol = card.get('volumetric')
        if vol is not None:
            keys = [k for k in ('divisor_cm3_per_kg', 'kg_per_m3') if k in (vol or {})]
            if len(keys) != 1:
                problems.append(f'{where}.volumetric: divisor_cm3_per_kg 与 kg_per_m3 必须且只能填一个')
            else:
                dec(vol[keys[0]], f'{where}.volumetric.{keys[0]}', problems, positive=True)
            for j, cond in enumerate((vol or {}).get('when') or []):
                check_condition(cond, f'{where}.volumetric.when[{j}]', problems, SHIPMENT_FIELDS)
        for key in ('max_weight_kg', 'max_volume_m3', 'max_kg_per_m3'):
            if key in (card.get('limits') or {}):
                dec(card['limits'][key], f'{where}.limits.{key}', problems, positive=True)
        for set_id in card.get('charge_sets') or []:
            if set_id not in charge_sets:
                problems.append(f'{where}.charge_sets: 找不到费项组 {set_id!r}')
        charges = card.get('charges') or []
        for j, charge in enumerate(charges):
            check_charge(charge, f'{where}.charges[{j}]', problems, zone_maps)
        all_charges = list(charges) + [c for s in card.get('charge_sets') or [] if s in charge_sets
                                       for c in charge_sets[s].get('charges') or []]
        ids = [c.get('id') for c in all_charges if isinstance(c, dict)]
        if len(ids) != len(set(ids)):
            problems.append(f'{where}: 卡内费项（含引用的费项组）id 重复')
        if not any(isinstance(c, dict) and c.get('kind') == 'freight' for c in all_charges):
            problems.append(f'{where}: 至少要有一项 freight（运费）')
        for c in all_charges:
            if isinstance(c, dict) and (c.get('pricing') or {}).get('type') == 'percent':
                for ref in c['pricing'].get('of') or []:
                    if ref not in ids:
                        problems.append(f'{where}: 比例费项 {c.get("id")!r} 引用了不存在的费项 {ref!r}')
        status = card.get('status') or {}
        if status.get('state') not in {'pending', 'confirmed'}:
            problems.append(f'{where}.status.state: 应为 pending 或 confirmed')
        elif status['state'] == 'confirmed' and not (status.get('by') and status.get('at')):
            problems.append(f'{where}.status: 已确认的卡必须记录确认人(by)和时间(at)')
    return problems


def load(path):
    book = json.loads(Path(path).read_text(encoding='utf-8'))
    problems = validate(book)
    if problems:
        raise RateBookError('\n'.join(problems))
    return book


# ---------------------------------------------------------------- calculation

def number(value, name):
    problems = []
    parsed = dec(value, name, problems, positive=True)
    if problems:
        raise ValueError('；'.join(problems))
    return parsed


def money_input(value, name):
    if not isinstance(value, dict) or not isinstance(value.get('currency'), str):
        raise ValueError(f'{name}: 应为 {{"amount": "100", "currency": "EUR"}}')
    problems = []
    amount = dec(value.get('amount'), f'{name}.amount', problems)
    if problems:
        raise ValueError('；'.join(problems))
    return amount, value['currency']


def piece_facts(piece, index):
    if not isinstance(piece, dict):
        raise ValueError(f'pieces_detail[{index}]: 应为对象')
    facts = {}
    if piece.get('weight_kg') is not None:
        facts['piece_weight_kg'] = number(piece['weight_kg'], f'pieces_detail[{index}].weight_kg')
    sides = []
    for key in ('length_cm', 'width_cm', 'height_cm'):
        if piece.get(key) is not None:
            facts[key] = number(piece[key], f'pieces_detail[{index}].{key}')
            sides.append(facts[key])
    if len(sides) == 3:
        longest, *others = sorted(sides, reverse=True)
        facts['longest_side_cm'] = longest
        facts['length_plus_girth_cm'] = longest + 2 * sum(others)
    return facts


def shipment_facts(shipment):
    facts = {'category': shipment.get('category')}
    for key in ('city', 'postcode'):
        if shipment.get(key) is not None:
            facts[key] = str(shipment[key])
    for key in ('weight_kg', 'volume_m3', 'pieces', 'sku_count', 'product_count'):
        if shipment.get(key) is not None:
            facts[key] = number(shipment[key], key)
    for key in VALUE_BASES:
        if shipment.get(key) is not None:
            facts[key], facts[key + '_currency'] = money_input(shipment[key], key)
    if facts.get('weight_kg') and facts.get('volume_m3'):
        facts['density_kg_per_m3'] = facts['weight_kg'] / facts['volume_m3']
    detail = shipment.get('pieces_detail')
    if detail is not None:
        if not isinstance(detail, list) or not detail:
            raise ValueError('pieces_detail: 应为逐件列表')
        pieces = [piece_facts(p, i) for i, p in enumerate(detail)]
        facts['pieces_detail'] = pieces
        facts.setdefault('pieces', Decimal(len(pieces)))
        if all('longest_side_cm' in p for p in pieces):
            facts['longest_side_cm'] = max(p['longest_side_cm'] for p in pieces)
        if all('piece_weight_kg' in p for p in pieces):
            facts['heaviest_piece_kg'] = max(p['piece_weight_kg'] for p in pieces)
    return facts


def holds(cond, facts):
    """True, False, or None when a needed fact is missing."""
    if 'any' in cond:
        results = [holds(c, facts) for c in cond['any']]
        if True in results:
            return True
        return None if None in results else False
    value = facts.get(cond['field'])
    if value is None:
        return None
    target, op = cond.get('value'), cond['op']
    if op in NUMERIC_OPS:
        target = Decimal(str(target))
        return {'gt': value > target, 'gte': value >= target, 'lt': value < target, 'lte': value <= target}[op]
    if isinstance(value, Decimal):
        if op in {'in', 'not_in'}:
            found = value in [Decimal(str(t)) for t in target]
        else:
            found = value == Decimal(str(target))
    else:
        found = value in target if op in {'in', 'not_in'} else value == target
    return found if op in {'eq', 'in'} else not found


def value_conditions(conds):
    for cond in conds or []:
        if 'any' in cond:
            yield from value_conditions(cond['any'])
        elif cond['field'] in VALUE_BASES:
            yield cond


def all_hold(conds, facts):
    for cond in value_conditions(conds):
        have = facts.get(cond['field'] + '_currency')
        if have is not None and have != cond['currency']:
            label = '申报货值' if cond['field'] == 'declared_value' else '代收金额'
            raise Blocked('CURRENCY_MIX', f'门槛按 {cond["currency"]} 写，{label}是 {have}，不做汇率换算')
    results = [holds(c, facts) for c in conds or []]
    if False in results:
        return False
    return None if None in results else True


def zone_for(zmap, postcode):
    code = ''.join(ch for ch in str(postcode) if ch.isalnum()).upper()
    for r in zmap['ranges']:
        if len(code) == len(r['from']) and r['from'] <= code <= r['to']:
            return r['zone']
    return None


def find_tier(tiers, qty, bounds):
    for tier in tiers:
        low = Decimal(tier['from'])
        high = None if tier.get('to') is None else Decimal(tier['to'])
        if bounds == 'lower_exclusive':
            inside = qty > low and (high is None or qty <= high)
        else:
            inside = qty >= low and (high is None or qty < high)
        if inside:
            return tier
    return None


def money(value):
    return format(value.quantize(CENT, rounding=ROUND_HALF_UP), '.2f')


def price(charge, qty, facts):
    """Amount, explanation and source for one quantity. Raises Blocked."""
    name, unit, pricing = charge['name'], charge['unit'], charge['pricing']
    if charge.get('min_quantity') is not None and qty < Decimal(charge['min_quantity']):
        note = f'不足最低计费量 {charge["min_quantity"]} {unit}，按最低量计；'
        qty = Decimal(charge['min_quantity'])
    else:
        note = ''
    rounding = charge.get('rounding')
    if rounding:
        step = Decimal(rounding['step'])
        qty = (qty / step).to_integral_value(rounding=ROUNDING[rounding['mode']]) * step
    per = Decimal(pricing.get('per', '1'))
    source = charge['source']
    ptype = pricing['type']
    if ptype == 'rate':
        amount = qty / per * Decimal(pricing['rate'])
        detail = f'{qty} {unit} × {pricing["rate"]}' + (f' / 每 {pricing["per"]}' if 'per' in pricing else '')
    elif ptype in {'tiers', 'zone_tiers'}:
        zone = facts.get('zone')
        tiers = pricing['tiers']
        beyond = pricing.get('beyond') if ptype == 'zone_tiers' else None
        last_to = None if tiers[-1].get('to') is None else Decimal(tiers[-1]['to'])
        if beyond and last_to is not None and qty > last_to:
            base, step = tiers[-1]['values'].get(zone), beyond.get('values', {}).get(zone)
            if base is None or step is None:
                raise Blocked('MISSING_RATE', f'{name}：分区 {zone} 没有末档价或超档加价')
            steps = ((qty - last_to) / Decimal(beyond['step'])).to_integral_value(rounding=ROUND_CEILING)
            amount = Decimal(base) + steps * Decimal(step)
            detail = (f'分区 {zone} 末档 {tiers[-1]["from"]}–{tiers[-1]["to"]} 一口价 {base}，'
                      f'超出 {qty - last_to} {unit}，按每 {beyond["step"]} 加 {step} 计 {steps} 步')
            source = beyond.get('source', tiers[-1].get('source', source))
        else:
            tier = find_tier(tiers, qty, pricing['bounds'])
            if tier is None:
                raise Blocked('MISSING_RATE', f'{name}：计费量 {qty} {unit} 不在任何档位内')
            span = f'{tier["from"]}–{tier.get("to") or "以上"}'
            if ptype == 'zone_tiers':
                value = tier['values'].get(zone)
                if value is None:
                    raise Blocked('MISSING_RATE', f'{name}：{span} 档没有分区 {zone} 的价格')
                mode, span = tier['mode'], f'分区 {zone} {span}'
            else:
                mode = 'rate' if 'rate' in tier else 'amount'
                value = tier[mode]
            if mode == 'rate':
                amount = qty / per * Decimal(value)
                detail = f'{span} 档：{qty} {unit} × {value}'
            else:
                amount = Decimal(value)
                detail = f'{span} 档一口价 {value}'
            source = tier.get('source', source)
    elif ptype == 'first_additional':
        first, step = Decimal(pricing['first']), Decimal(pricing['step'])
        if pricing.get('up_to') is not None and qty > Decimal(pricing['up_to']):
            raise Blocked('OUT_OF_LIMIT', f'{name}：超过首续重适用上限 {pricing["up_to"]}')
        steps = (max(Decimal(0), qty - first) / step).to_integral_value(rounding=ROUND_CEILING)
        amount = Decimal(pricing['first_amount']) + steps * Decimal(pricing['step_amount'])
        detail = f'首重 {pricing["first"]} 收 {pricing["first_amount"]}，续 {steps} × {pricing["step"]} 收 {pricing["step_amount"]}'
    else:  # value_percent
        base = facts.get(pricing['of'])
        label = '申报货值' if pricing['of'] == 'declared_value' else '代收金额'
        if base is None:
            raise Blocked('MISSING_INPUT', f'{name}：需要{label}')
        if facts[pricing['of'] + '_currency'] != charge['currency']:
            raise Blocked('CURRENCY_MIX', f'{name}：{label}币种与费项币种 {charge["currency"]} 不同，不做汇率换算')
        amount = base * Decimal(pricing['percent']) / 100
        detail = f'{label} {money(base)} × {pricing["percent"]}%'
    detail = note + detail
    if 'minimum' in charge and amount < Decimal(charge['minimum']):
        detail += f'，低于最低收费按 {charge["minimum"]}'
        amount = Decimal(charge['minimum'])
    return amount.quantize(CENT, rounding=ROUND_HALF_UP), detail, source


def calculate(book, card_id, shipment, quote_date=None):
    """Price one shipment on one card. Returns a dict; status is ok or blocked."""
    cards = {c['id']: c for c in book['cards']}
    card = cards.get(card_id)
    if card is None:
        raise KeyError(f'没有运价卡 {card_id!r}')
    zone_maps = {z['id']: z for z in book.get('zone_maps') or []}
    sets = {s['id']: s for s in book.get('charge_sets') or []}
    blocked, warnings = [], []

    def block(code, message):
        blocked.append({'code': code, 'message': message})

    if card['status']['state'] != 'confirmed':
        block('UNCONFIRMED', '这张运价卡还没有人工确认，不能用于试算')
    if shipment.get('destination_country') != card['destination']['country']:
        block('NOT_APPLICABLE', f'目的国不符：本卡适用 {card["destination"]["country"]}')
    if shipment.get('category') not in card['categories']:
        block('NOT_APPLICABLE', f'货类不符：本卡适用 {"、".join(card["categories"])}')
    facts = shipment_facts(shipment)

    zmap_id = card['destination'].get('zone_map')
    if zmap_id:
        if facts.get('postcode') is None:
            block('MISSING_INPUT', '本卡按邮编分区计价，需要收件邮编')
        else:
            facts['zone'] = zone_for(zone_maps[zmap_id], facts['postcode'])
            if facts['zone'] is None:
                block('ZONE_NOT_FOUND', '邮编不在分区表内，请人工核对是否偏远或不派送')

    validity = card.get('validity') or {}
    day = dt.date.fromisoformat(quote_date) if quote_date else dt.date.today()
    if not validity.get('from') and not validity.get('until'):
        warnings.append('报价表没有写明有效期，请人工确认仍然有效')
    if validity.get('from') and day < dt.date.fromisoformat(validity['from']):
        block('NOT_YET_VALID', f'运价自 {validity["from"]} 起生效')
    if validity.get('until') and day > dt.date.fromisoformat(validity['until']):
        block('EXPIRED', f'运价已于 {validity["until"]} 到期')

    chargeable = facts.get('weight_kg')
    vol = card.get('volumetric')
    if vol and facts.get('weight_kg') is not None:
        try:
            enabled = all_hold(vol.get('when'), facts)
        except Blocked as stop:
            block(stop.code, f'体积重：{stop.message}')
            enabled = False
        if enabled is None:
            block('MISSING_INPUT', '本卡按条件启用体积重，判断需要的尺寸等信息缺失')
        elif enabled and facts.get('volume_m3') is None:
            block('MISSING_INPUT', '本卡按实重与体积重取大计费，需要总体积')
        elif enabled:
            factor = (Decimal(vol['kg_per_m3']) if 'kg_per_m3' in vol
                      else Decimal(1000000) / Decimal(vol['divisor_cm3_per_kg']))
            chargeable = max(facts['weight_kg'], facts['volume_m3'] * factor)
    limits = card.get('limits') or {}
    for key, fact, label in (('max_weight_kg', 'weight_kg', '重量'), ('max_volume_m3', 'volume_m3', '体积'),
                             ('max_kg_per_m3', 'density_kg_per_m3', '密度')):
        if key in limits and facts.get(fact) is not None and facts[fact] > Decimal(limits[key]):
            block('OUT_OF_LIMIT', f'{label}超过本卡上限 {limits[key]}')

    def quantity(unit):
        known = {'kg': (chargeable, '毛重'), 'm3': (facts.get('volume_m3'), '总体积'),
                 'piece': (facts.get('pieces'), '件数'), 'sku': (facts.get('sku_count'), 'SKU 数'),
                 'product': (facts.get('product_count'), '品名数'), 'shipment': (Decimal(1), '')}
        if unit == 'g':
            value, label = chargeable * 1000 if chargeable is not None else None, '毛重'
        elif unit in known:
            value, label = known[unit]
        else:
            kind = unit.split(':', 1)[1]
            count = (shipment.get('containers') or {}).get(kind)
            value, label = (None if count is None else number(count, f'containers.{kind}')), f'{kind} 柜数'
        if value is None:
            raise Blocked('MISSING_INPUT', f'需要{label}')
        return value

    charges = list(card.get('charges') or [])
    for set_id in card.get('charge_sets') or []:
        charges += sets[set_id].get('charges') or []
    chosen = set(shipment.get('optional_charges') or [])
    lines, contingent, pending, amounts, failed, percent_charges = [], [], [], {}, set(), []
    for charge in charges:
        if charge.get('optional') and charge['id'] not in chosen:
            continue
        try:
            if charge.get('per_piece'):
                result = per_piece_charge(charge, facts)
                if result is None:
                    continue
                amount, detail, source = result
            else:
                applies = all_hold(charge.get('when'), facts)
                if applies is False:
                    continue
                if applies is None:
                    raise Blocked('MISSING_INPUT', '适用条件需要的信息缺失')
                ptype = charge['pricing']['type']
                if ptype == 'percent':
                    percent_charges.append(charge)
                    continue
                if ptype == 'actual':
                    pending.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'],
                                    'note': charge['pricing'].get('note') or '按实结算，金额待核定',
                                    'source': charge['source']})
                    continue
                if ptype == 'zone_tiers' and facts.get('zone') is None:
                    failed.add(charge['id'])  # already blocked: no postcode, or postcode outside the zones
                    continue
                qty = Decimal(1) if ptype == 'value_percent' else quantity(charge['unit'])
                amount, detail, source = price(charge, qty, facts)
        except Blocked as stop:
            message = stop.message if stop.message.startswith(charge['name']) else f'{charge["name"]}：{stop.message}'
            block(stop.code, message)
            failed.add(charge['id'])
            continue
        line = {'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'],
                'currency': charge['currency'], 'amount': money(amount), 'detail': detail, 'source': source}
        if charge.get('contingent'):
            line['condition'] = charge['contingent']
            contingent.append(line)
        else:
            amounts[charge['id']] = (amount, charge['currency'])
            lines.append(line)
    for charge in percent_charges:
        refs = charge['pricing']['of']
        if any(ref in failed for ref in refs):
            continue  # the base charge is already reported as blocked
        base = [amounts[ref] for ref in refs if ref in amounts]
        if not base:
            continue  # none of its base charges applies to this shipment
        currencies = {b[1] for b in base}
        if len(currencies) != 1:
            block('CURRENCY_MIX', f'{charge["name"]}：基数涉及多个币种，不做汇率换算')
            continue
        total = sum(b[0] for b in base)
        amount = (total * Decimal(charge['pricing']['percent']) / 100).quantize(CENT, rounding=ROUND_HALF_UP)
        lines.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'],
                      'currency': currencies.pop(), 'amount': money(amount),
                      'detail': f'{money(total)} × {charge["pricing"]["percent"]}%', 'source': charge['source']})
    if not any(l['kind'] == 'freight' for l in lines) and not any(
            c['kind'] == 'freight' and c['id'] in failed for c in charges) and not any(
            p['kind'] == 'freight' for p in pending):
        block('MISSING_RATE', '没有适用于这票货的运费（例如城市不在表上）')
    totals = {}
    for line in lines:
        totals[line['currency']] = totals.get(line['currency'], Decimal(0)) + Decimal(line['amount'])
    if pending:
        warnings.append('含按实结算的费项，合计不包括这些费用，须人工核定后另行告知')
    if contingent:
        warnings.append('有只在特定情况下收取的费项，单独列出，不计入合计')
    ok = not blocked
    return {
        'status': 'ok' if ok else 'blocked',
        'card': card_id,
        'chargeable_weight_kg': None if chargeable is None else money(chargeable),
        'lines': lines if ok else [],
        'totals': {k: money(v) for k, v in sorted(totals.items())} if ok else {},
        'complete': ok and not pending,
        'pending_lines': pending if ok else [],
        'contingent_lines': contingent if ok else [],
        'blocked': blocked,
        'warnings': warnings,
        'source_file': book['book']['source']['file'],
        'source_sha256': book['book']['source']['sha256'],
        'notice': '按原币种分别合计，不做汇率换算。金额是内部试算，须经人工批准。',
    }


def per_piece_charge(charge, facts):
    """Sum a per-piece charge over the pieces it applies to; None if none applies."""
    pieces = facts.get('pieces_detail')
    if pieces is None:
        raise Blocked('MISSING_INPUT', '按单件尺寸或重量收费，需要逐件的长宽高和重量')
    total, hits, sources = Decimal(0), 0, []
    for index, piece in enumerate(pieces, 1):
        here = {**facts, **piece}
        applies = all_hold(charge.get('when'), here)
        if applies is None:
            raise Blocked('MISSING_INPUT', f'第 {index} 件缺少判断所需的尺寸或重量')
        if not applies:
            continue
        if charge['unit'] == 'kg':
            if 'piece_weight_kg' not in piece:
                raise Blocked('MISSING_INPUT', f'第 {index} 件缺少重量')
            qty = piece['piece_weight_kg']
        else:
            qty = Decimal(1)
        amount, _, source = price(charge, qty, here)
        total += amount
        hits += 1
        sources.append(source)
    if not hits:
        return None
    return total, f'{hits} 件符合条件，逐件计收', sources[0]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('book')
    parser.add_argument('--card')
    parser.add_argument('--shipment', help='JSON，例如 {"destination_country":"德国","category":"普货","weight_kg":"12"}')
    parser.add_argument('--date')
    args = parser.parse_args(argv)
    book = json.loads(Path(args.book).read_text(encoding='utf-8'))
    problems = validate(book)
    if problems or not args.card:
        print(json.dumps({'valid': not problems, 'problems': problems}, ensure_ascii=False, indent=2))
        return 1 if problems else 0
    result = calculate(book, args.card, json.loads(args.shipment or '{}'), args.date)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
