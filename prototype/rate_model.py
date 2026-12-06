#!/usr/bin/env python3
"""Standard rate model (P4-2): validate a rate book and calculate one shipment.

A rate book is JSON produced by an importer (P4-3 Excel, P4-4 PDF) from one
source file. Calculation is deterministic and uses Decimal only. Every amount
line carries the source location it came from. Cards that a person has not
confirmed are never priced. Currencies are never converted.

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
BASE_UNITS = {'kg', 'g', 'm3', 'piece', 'shipment', 'percent'}
PRICING = {'rate', 'tiers', 'first_additional', 'zone_tiers', 'percent'}
BOUNDS = {'lower_exclusive', 'lower_inclusive'}
FIELDS = {'category', 'weight_kg', 'volume_m3', 'pieces', 'zone', 'density_kg_per_m3', 'postcode'}
OPS = {'eq', 'ne', 'in', 'gt', 'gte', 'lt', 'lte'}
ROUNDING = {'up': ROUND_CEILING, 'down': ROUND_FLOOR, 'half_up': ROUND_HALF_UP}
CENT = Decimal('0.01')


class RateBookError(ValueError):
    """The rate book does not follow the model. Messages list every problem."""


def dec(value, where, problems, positive=False, allow_zero=True):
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
    if number < 0 or (positive and number == 0) or (not allow_zero and number == 0):
        problems.append(f'{where}: 应为{"正数" if positive or not allow_zero else "非负数"}')
        return None
    return number


def unit_ok(unit):
    if unit in BASE_UNITS:
        return True
    return isinstance(unit, str) and unit.startswith('container:') and len(unit) > len('container:')


def check_source(source, where, problems):
    if not isinstance(source, dict) or not any(source.get(k) for k in ('cell', 'range', 'page', 'note')):
        problems.append(f'{where}.source: 必须注明单元格(cell/range)、PDF 页码(page)或人工录入说明(note)')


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
    if (ptype == 'percent') != (unit == 'percent'):
        problems.append(f'{where}: 只有 percent 计价使用 percent 单位')
    if ptype != 'percent' and not (isinstance(charge.get('currency'), str) and len(charge['currency']) == 3
                                   and charge['currency'].isupper()):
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
        if ptype == 'zone_tiers' and p.get('zone_map') not in zone_maps:
            problems.append(f'{where}.pricing.zone_map: 找不到分区表 {p.get("zone_map")!r}')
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
    if 'minimum' in charge:
        dec(charge['minimum'], f'{where}.minimum', problems)
    rounding = charge.get('rounding')
    if rounding is not None:
        if not isinstance(rounding, dict) or rounding.get('mode') not in ROUNDING:
            problems.append(f'{where}.rounding.mode: 应为 {sorted(ROUNDING)} 之一')
        else:
            dec(rounding.get('step'), f'{where}.rounding.step', problems, positive=True)
    for i, cond in enumerate(charge.get('when') or []):
        check_condition(cond, f'{where}.when[{i}]', problems)
    check_source(charge.get('source'), where, problems)


def check_condition(cond, where, problems):
    if not isinstance(cond, dict) or cond.get('field') not in FIELDS or cond.get('op') not in OPS:
        problems.append(f'{where}: 条件需要 field（{sorted(FIELDS)}）和 op（{sorted(OPS)}）')
        return
    if cond['op'] == 'in' and not isinstance(cond.get('value'), list):
        problems.append(f'{where}.value: in 条件的值应为列表')
    if cond['op'] in {'gt', 'gte', 'lt', 'lte'}:
        dec(cond.get('value'), f'{where}.value', problems)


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


def zone_for(zmap, postcode):
    code = ''.join(ch for ch in str(postcode) if ch.isalnum()).upper()
    for r in zmap['ranges']:
        if len(code) == len(r['from']) and r['from'] <= code <= r['to']:
            return r['zone']
    return None


def condition_holds(cond, facts):
    value = facts.get(cond['field'])
    if value is None:
        return None
    target = cond.get('value')
    op = cond['op']
    if op in {'gt', 'gte', 'lt', 'lte'}:
        target = Decimal(str(target))
        return {'gt': value > target, 'gte': value >= target, 'lt': value < target, 'lte': value <= target}[op]
    if op == 'in':
        return value in target
    return (value == target) if op == 'eq' else (value != target)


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
    category = shipment.get('category')
    if category not in card['categories']:
        block('NOT_APPLICABLE', f'货类不符：本卡适用 {"、".join(card["categories"])}')

    facts = {'category': category}
    for key in ('weight_kg', 'volume_m3', 'pieces'):
        if shipment.get(key) is not None:
            problems = []
            number = dec(shipment[key], key, problems, positive=True)
            if problems:
                raise ValueError('；'.join(problems))
            facts[key] = number
    if facts.get('weight_kg') and facts.get('volume_m3'):
        facts['density_kg_per_m3'] = facts['weight_kg'] / facts['volume_m3']
    if shipment.get('postcode') is not None:
        facts['postcode'] = str(shipment['postcode'])
    zmap_id = card['destination'].get('zone_map')
    if zmap_id:
        if shipment.get('postcode') is None:
            block('MISSING_INPUT', '本卡按邮编分区计价，需要收件邮编')
        else:
            facts['zone'] = zone_for(zone_maps[zmap_id], shipment['postcode'])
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
        if facts.get('volume_m3') is None:
            block('MISSING_INPUT', '本卡按实重与体积重取大计费，需要总体积')
        else:
            factor = (Decimal(vol['kg_per_m3']) if 'kg_per_m3' in vol
                      else Decimal(1000000) / Decimal(vol['divisor_cm3_per_kg']))
            chargeable = max(facts['weight_kg'], facts['volume_m3'] * factor)
    limits = card.get('limits') or {}
    for key, fact, label in (('max_weight_kg', 'weight_kg', '重量'), ('max_volume_m3', 'volume_m3', '体积'),
                             ('max_kg_per_m3', 'density_kg_per_m3', '密度')):
        if key in limits and facts.get(fact) is not None and facts[fact] > Decimal(limits[key]):
            block('OUT_OF_LIMIT', f'{label}超过本卡上限 {limits[key]}')

    def quantity(unit):
        if unit == 'kg':
            return chargeable, ('需要毛重' if chargeable is None else None)
        if unit == 'g':
            return (None, '需要毛重') if chargeable is None else (chargeable * 1000, None)
        if unit == 'm3':
            return facts.get('volume_m3'), ('需要总体积' if facts.get('volume_m3') is None else None)
        if unit == 'piece':
            return facts.get('pieces'), ('需要件数' if facts.get('pieces') is None else None)
        if unit == 'shipment':
            return Decimal(1), None
        kind = unit.split(':', 1)[1]
        count = (shipment.get('containers') or {}).get(kind)
        return (None, f'需要 {kind} 柜数') if count is None else (Decimal(str(count)), None)

    charges = list(card.get('charges') or [])
    for set_id in card.get('charge_sets') or []:
        charges += sets[set_id].get('charges') or []
    chosen = set(shipment.get('optional_charges') or [])
    lines, amounts, failed = [], {}, set()
    percent_charges = []
    for charge in charges:
        if charge.get('optional') and charge['id'] not in chosen:
            continue
        results = [condition_holds(c, facts) for c in charge.get('when') or []]
        if False in results:
            continue
        if None in results:
            block('MISSING_INPUT', f'{charge["name"]}：适用条件需要的信息缺失')
            failed.add(charge['id'])
            continue
        pricing = charge['pricing']
        if pricing['type'] == 'percent':
            percent_charges.append(charge)
            continue
        qty, missing = quantity(charge['unit'])
        if missing:
            block('MISSING_INPUT', f'{charge["name"]}：{missing}')
            failed.add(charge['id'])
            continue
        rounding = charge.get('rounding')
        if rounding:
            step = Decimal(rounding['step'])
            qty = (qty / step).to_integral_value(rounding=ROUNDING[rounding['mode']]) * step
        per = Decimal(pricing.get('per', '1'))
        source = charge['source']
        if pricing['type'] == 'rate':
            amount = qty / per * Decimal(pricing['rate'])
            detail = f'{qty} {charge["unit"]} × {pricing["rate"]}' + (f' / 每 {pricing["per"]}' if 'per' in pricing else '')
        elif pricing['type'] in {'tiers', 'zone_tiers'}:
            if pricing['type'] == 'zone_tiers' and facts.get('zone') is None:
                failed.add(charge['id'])  # already blocked: no postcode or zone not found
                continue
            tier = find_tier(pricing['tiers'], qty, pricing['bounds'])
            if tier is None:
                block('MISSING_RATE', f'{charge["name"]}：计费量 {qty} {charge["unit"]} 不在任何档位内')
                failed.add(charge['id'])
                continue
            span = f'{tier["from"]}–{tier.get("to") or "以上"}'
            if pricing['type'] == 'zone_tiers':
                value = tier['values'].get(facts.get('zone'))
                if value is None:
                    block('MISSING_RATE', f'{charge["name"]}：{span} 档没有分区 {facts.get("zone")} 的价格')
                    failed.add(charge['id'])
                    continue
                mode, span = tier['mode'], f'分区 {facts.get("zone")} {span}'
            else:
                mode = 'rate' if 'rate' in tier else 'amount'
                value = tier[mode]
            if mode == 'rate':
                amount = qty / per * Decimal(value)
                detail = f'{span} 档：{qty} {charge["unit"]} × {value}'
            else:
                amount = Decimal(value)
                detail = f'{span} 档一口价 {value}'
            source = tier.get('source', source)
        else:  # first_additional
            first, step = Decimal(pricing['first']), Decimal(pricing['step'])
            if pricing.get('up_to') is not None and qty > Decimal(pricing['up_to']):
                block('OUT_OF_LIMIT', f'{charge["name"]}：超过首续重适用上限 {pricing["up_to"]}')
                failed.add(charge['id'])
                continue
            extra = max(Decimal(0), qty - first)
            steps = (extra / step).to_integral_value(rounding=ROUND_CEILING)
            amount = Decimal(pricing['first_amount']) + steps * Decimal(pricing['step_amount'])
            detail = f'首重 {pricing["first"]} 收 {pricing["first_amount"]}，续 {steps} × {pricing["step"]} 收 {pricing["step_amount"]}'
        if 'minimum' in charge and amount < Decimal(charge['minimum']):
            detail += f'，低于最低收费按 {charge["minimum"]}'
            amount = Decimal(charge['minimum'])
        amount = amount.quantize(CENT, rounding=ROUND_HALF_UP)
        amounts[charge['id']] = (amount, charge['currency'])
        lines.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'],
                      'currency': charge['currency'], 'amount': money(amount), 'detail': detail, 'source': source})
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
        currency = currencies.pop()
        lines.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'], 'currency': currency,
                      'amount': money(amount), 'detail': f'{money(total)} × {charge["pricing"]["percent"]}%',
                      'source': charge['source']})
    totals = {}
    for line in lines:
        totals[line['currency']] = totals.get(line['currency'], Decimal(0)) + Decimal(line['amount'])
    ok = not blocked
    return {
        'status': 'ok' if ok else 'blocked',
        'card': card_id,
        'chargeable_weight_kg': None if chargeable is None else money(chargeable),
        'lines': lines if ok else [],
        'totals': {k: money(v) for k, v in sorted(totals.items())} if ok else {},
        'blocked': blocked,
        'warnings': warnings,
        'source_file': book['book']['source']['file'],
        'source_sha256': book['book']['source']['sha256'],
        'notice': '按原币种分别合计，不做汇率换算。金额是内部试算，须经人工批准。',
    }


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
