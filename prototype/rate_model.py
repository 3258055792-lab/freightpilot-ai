#!/usr/bin/env python3
"""Standard rate model (P4-2): validate a rate book and calculate one shipment.

A rate book is JSON produced by an importer (P4-3 Excel, P4-4 PDF) from one
source file. Calculation is deterministic and uses Decimal only. Every amount
line carries the source location it came from. Cards that a person has not
confirmed are never priced. Currencies are never converted. Charges settled
"at actual cost", clauses the model cannot compute and taxes are listed as
pending for a person and never estimated.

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
KINDS = {'freight', 'surcharge', 'fee', 'tax'}
BASE_UNITS = {'kg', 'g', 'm3', 'piece', 'shipment', 'sku', 'product', 'sides_cm', 'percent'}
UNIT_LABELS = {'kg': '计费重量', 'g': '计费重量', 'm3': '体积', 'piece': '件数', 'shipment': '票',
               'sku': 'SKU 数', 'product': '品名数', 'sides_cm': '三边之和'}
PRICING = {'rate', 'tiers', 'first_additional', 'zone_tiers', 'percent', 'value_percent', 'actual', 'manual', 'max_of'}
PENDING = {'actual', 'manual'}
MAX_OF_PRICING = {'rate', 'tiers', 'first_additional'}
PER_PIECE_PRICING = {'rate', 'tiers'}
VALUE_BASES = {'declared_value', 'cod_amount', 'insured_amount'}
VALUE_LABELS = {'declared_value': '申报货值', 'cod_amount': '代收金额', 'insured_amount': '投保金额'}
BOUNDS = {'lower_exclusive', 'lower_inclusive'}
SHIPMENT_FIELDS = {'category', 'city', 'postcode', 'zone', 'weight_kg', 'volume_m3', 'pieces', 'density_kg_per_m3',
                   'declared_value', 'cod_amount', 'insured_amount', 'sku_count', 'product_count', 'longest_side_cm',
                   'heaviest_piece_kg'}
PIECE_FIELDS = {'piece_weight_kg', 'length_cm', 'width_cm', 'height_cm', 'longest_side_cm', 'length_plus_girth_cm'}
TEXT_FIELDS = {'category', 'city', 'postcode', 'zone'}
OPS = {'eq', 'ne', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte'}
NUMERIC_OPS = {'gt', 'gte', 'lt', 'lte'}
ROUNDING = {'up': ROUND_CEILING, 'down': ROUND_FLOOR, 'half_up': ROUND_HALF_UP}
CENT = Decimal('0.01')


class RateBookError(ValueError):
    """The rate book does not follow the model. Messages list every problem."""


TIER_STATES = {'manual': '单询，金额待人工核定', 'refused': '不承运'}


class PendingBand(Exception):
    """The band the shipment falls in has no price yet (e.g. 单询): the line is pending, never a complete quote."""

    def __init__(self, note):
        super().__init__(note)
        self.note = note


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
            values, states = tier.get('values', {}), tier.get('states', {})
            if not isinstance(values, dict) or not isinstance(states, dict) or not (values or states):
                problems.append(f'{here}.values: 应为 分区→价格 的对象（单询、拒运的分区写在 states 里）')
            else:
                for name, value in values.items():
                    dec(value, f'{here}.values.{name}', problems)
                for name, state in states.items():
                    if name in values:
                        problems.append(f'{here}.states.{name}: 这个分区已经有价格')
                    check_tier_state(state, f'{here}.states.{name}', problems)
        elif 'state' in tier:
            check_tier_state(tier, here, problems)
            if 'rate' in tier or 'amount' in tier:
                problems.append(f'{here}: 写了 state 的档位不能再填 rate 或 amount')
        else:
            has_rate, has_amount = 'rate' in tier, 'amount' in tier
            if has_rate == has_amount:
                problems.append(f'{here}: rate（按计费量）和 amount（整档一口价）必须且只能填一个')
            dec(tier['rate'] if has_rate else tier.get('amount'), f'{here}.{"rate" if has_rate else "amount"}', problems)
        if 'source' in tier:
            check_source(tier['source'], here, problems)


def check_tier_state(state, where, problems):
    if not isinstance(state, dict) or state.get('state') not in TIER_STATES:
        problems.append(f'{where}.state: 应为 {sorted(TIER_STATES)} 之一（manual 单询待核，refused 不承运）')
    elif not isinstance(state.get('note'), str) or not state['note'].strip():
        problems.append(f'{where}.note: 写明原表怎么写的，例如「原表 D4 写「单询」」')


def band_state(state, name, span):
    """Stop at a band the source marks 单询 (pending) or 拒运 (refused)."""
    if state['state'] == 'refused':
        raise Blocked('REFUSED', f'{name}：{span} 档不承运（{state["note"]}）')
    raise PendingBand(f'{span} 档{TIER_STATES["manual"]}（{state["note"]}）')


def check_pricing(p, ptype, where, problems, zone_maps):
    if ptype == 'rate':
        dec(p.get('rate'), f'{where}.rate', problems)
        if 'per' in p:
            dec(p['per'], f'{where}.per', problems, positive=True)
    elif ptype in {'tiers', 'zone_tiers'}:
        if p.get('bounds') not in BOUNDS:
            problems.append(f'{where}.bounds: 档位边界必须人工确认，应为 {sorted(BOUNDS)} 之一')
        if 'per' in p:
            dec(p['per'], f'{where}.per', problems, positive=True)
        check_tiers(p.get('tiers'), where, problems, zone=ptype == 'zone_tiers')
        if ptype == 'zone_tiers':
            if p.get('zone_map') not in zone_maps:
                problems.append(f'{where}.zone_map: 找不到分区表 {p.get("zone_map")!r}')
            beyond = p.get('beyond')
            if beyond is not None:
                last = (p.get('tiers') or [{}])[-1]
                if not isinstance(last, dict) or last.get('to') is None or last.get('mode') != 'amount':
                    problems.append(f'{where}.beyond: 末档必须有上限且为整档一口价(amount)，才能按步加价')
                if not isinstance(beyond, dict):
                    problems.append(f'{where}.beyond: 应为 {{"step": ..., "values": {{分区: 每步加价}}}}')
                else:
                    dec(beyond.get('step'), f'{where}.beyond.step', problems, positive=True)
                    values = beyond.get('values')
                    if not isinstance(values, dict) or not values:
                        problems.append(f'{where}.beyond.values: 应为 分区→每步加价')
                    else:
                        for name, value in values.items():
                            dec(value, f'{where}.beyond.values.{name}', problems)
    elif ptype == 'first_additional':
        for key in ('first', 'step'):
            dec(p.get(key), f'{where}.{key}', problems, positive=True)
        for key in ('first_amount', 'step_amount'):
            dec(p.get(key), f'{where}.{key}', problems)
        if p.get('up_to') is not None:
            dec(p.get('up_to'), f'{where}.up_to', problems, positive=True)
    elif ptype == 'percent':
        dec(p.get('percent'), f'{where}.percent', problems)
        if not isinstance(p.get('of'), list) or not p.get('of'):
            problems.append(f'{where}.of: 列出按比例计算的费项 id')
    elif ptype == 'value_percent':
        dec(p.get('percent'), f'{where}.percent', problems)
        if p.get('of') not in VALUE_BASES:
            problems.append(f'{where}.of: 应为 {sorted(VALUE_BASES)} 之一')
    elif ptype in PENDING:
        if 'note' in p and not (isinstance(p['note'], str) and p['note'].strip()):
            problems.append(f'{where}.note: 写明待核定的内容')
        if ptype == 'manual' and not p.get('note'):
            problems.append(f'{where}.note: 人工核定条款必须写明条款内容')
    elif ptype == 'max_of':
        options = p.get('options')
        if not isinstance(options, list) or len(options) < 2:
            problems.append(f'{where}.options: 至少两种算法')
            return
        for i, option in enumerate(options):
            here = f'{where}.options[{i}]'
            if not isinstance(option, dict):
                problems.append(f'{here}: 应为对象')
                continue
            if not unit_ok(option.get('unit')) or option.get('unit') == 'percent':
                problems.append(f'{here}.unit: 应为计费单位')
            inner = option.get('pricing') if isinstance(option.get('pricing'), dict) else {}
            if inner.get('type') not in MAX_OF_PRICING:
                problems.append(f'{here}.pricing.type: 应为 {sorted(MAX_OF_PRICING)} 之一')
            else:
                check_pricing(inner, inner['type'], f'{here}.pricing', problems, zone_maps)
            check_extras(option, here, problems)


def check_extras(item, where, problems):
    """min_quantity and rounding, shared by charges and max_of options."""
    if 'min_quantity' in item:
        dec(item['min_quantity'], f'{where}.min_quantity', problems, positive=True)
    rounding = item.get('rounding')
    if rounding is not None:
        if not isinstance(rounding, dict) or rounding.get('mode') not in ROUNDING:
            problems.append(f'{where}.rounding.mode: 应为 {sorted(ROUNDING)} 之一')
        else:
            dec(rounding.get('step'), f'{where}.rounding.step', problems, positive=True)


def check_charge(charge, where, problems, zone_maps):
    if not isinstance(charge, dict):
        problems.append(f'{where}: 应为对象')
        return
    for key in ('id', 'name'):
        if not isinstance(charge.get(key), str) or not charge.get(key).strip():
            problems.append(f'{where}.{key}: 必填')
    if charge.get('kind') not in KINDS:
        problems.append(f'{where}.kind: 应为 {sorted(KINDS)} 之一')
    pricing = charge.get('pricing')
    ptype = pricing.get('type') if isinstance(pricing, dict) else None
    if ptype not in PRICING:
        problems.append(f'{where}.pricing.type: 应为 {sorted(PRICING)} 之一')
        ptype = None
    if charge.get('kind') == 'tax' and ptype not in PENDING:
        problems.append(f'{where}: 税费暂不由系统计算（所有者 2026-12-06 决定），计价方式应为 manual 或 actual')
    unit = charge.get('unit')
    if ptype in PENDING or ptype == 'max_of':
        if unit is not None and not unit_ok(unit):
            problems.append(f'{where}.unit: 应为 {sorted(BASE_UNITS)} 或 container:<柜型>')
    elif not unit_ok(unit):
        problems.append(f'{where}.unit: 应为 {sorted(BASE_UNITS)} 或 container:<柜型>')
    elif ptype and (ptype in {'percent', 'value_percent'}) != (unit == 'percent'):
        problems.append(f'{where}: 只有 percent 和 value_percent 计价使用 percent 单位')
    currency = charge.get('currency')
    needs_currency = ptype not in {'percent'} | PENDING
    if (needs_currency or currency is not None) and not (isinstance(currency, str) and len(currency) == 3
                                                         and currency.isupper()):
        problems.append(f'{where}.currency: 应为三位大写币种代码，例如 CNY；币种按费项记录')
    if ptype:
        check_pricing(pricing, ptype, f'{where}.pricing', problems, zone_maps)
    if charge.get('per_piece'):
        if ptype not in PER_PIECE_PRICING:
            problems.append(f'{where}.per_piece: 逐件费项只支持 {sorted(PER_PIECE_PRICING)} 计价')
        allowed = {'piece', 'shipment'} if charge.get('charge_once') else {'piece', 'kg'}
        if unit not in allowed:
            problems.append(f'{where}.per_piece: 单位应为 {"、".join(sorted(allowed))}'
                            + ('（整票只收一次）' if charge.get('charge_once') else ''))
    elif charge.get('charge_once'):
        problems.append(f'{where}.charge_once: 只用于逐件判断的费项（per_piece）')
    if 'contingent' in charge:
        problems.append(f'{where}.contingent: 已改为 scenarios，请写在适用的结果场景里')
    minimum = dec(charge['minimum'], f'{where}.minimum', problems) if 'minimum' in charge else None
    maximum = dec(charge['maximum'], f'{where}.maximum', problems, positive=True) if 'maximum' in charge else None
    if minimum is not None and maximum is not None and minimum > maximum:
        problems.append(f'{where}: 最低收费不能高于封顶')
    check_extras(charge, where, problems)
    scenarios = charge.get('scenarios')
    if scenarios is not None and (not isinstance(scenarios, list) or not scenarios
                                  or not all(isinstance(s, str) and s for s in scenarios)):
        problems.append(f'{where}.scenarios: 应为结果场景名称的列表')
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
    if source.get('kind') not in {'xlsx', 'xls', 'pdf', 'manual'}:
        problems.append('book.source.kind: 应为 xlsx、xls、pdf 或 manual')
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
            side = (vol or {}).get('side_rounding')
            if side is not None:
                if not (vol or {}).get('from_pieces'):
                    problems.append(f'{where}.volumetric.side_rounding: 只在按逐件尺寸算体积(from_pieces)时使用')
                check_extras({'rounding': side}, f'{where}.volumetric.side', problems)
        for key in ('max_weight_kg', 'max_volume_m3', 'max_kg_per_m3'):
            if key in (card.get('limits') or {}):
                dec(card['limits'][key], f'{where}.limits.{key}', problems, positive=True)
        for set_id in card.get('charge_sets') or []:
            if set_id not in charge_sets:
                problems.append(f'{where}.charge_sets: 找不到费项组 {set_id!r}')
        scenarios = card.get('scenarios')
        if scenarios is not None and (not isinstance(scenarios, list) or len(scenarios) < 2
                                      or len(set(scenarios)) != len(scenarios)):
            problems.append(f'{where}.scenarios: 至少两个不重复的结果场景，第一个是默认场景，例如 ["签收", "拒签"]')
            scenarios = None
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
            if not isinstance(c, dict):
                continue
            if (c.get('pricing') or {}).get('type') == 'percent':
                for ref in c['pricing'].get('of') or []:
                    if ref not in ids:
                        problems.append(f'{where}: 比例费项 {c.get("id")!r} 引用了不存在的费项 {ref!r}')
            for name in c.get('scenarios') or []:
                if not scenarios or name not in scenarios:
                    problems.append(f'{where}: 费项 {c.get("id")!r} 的场景 {name!r} 不在本卡的 scenarios 里')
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


def whole_count(value, name):
    count = number(value, name)
    if count != count.to_integral_value():
        raise ValueError(f'{name}应为正整数')
    return count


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
        facts['sides'] = sides
        longest, *others = sorted(sides, reverse=True)
        facts['longest_side_cm'] = longest
        facts['length_plus_girth_cm'] = longest + 2 * sum(others)
    return facts


def shipment_facts(shipment):
    facts = {'category': shipment.get('category')}
    for key in ('city', 'postcode'):
        if shipment.get(key) is not None:
            facts[key] = str(shipment[key])
    for key in ('weight_kg', 'volume_m3'):
        if shipment.get(key) is not None:
            facts[key] = number(shipment[key], key)
    for key, label in (('pieces', '件数'), ('sku_count', 'SKU 数'), ('product_count', '品名数')):
        if shipment.get(key) is not None:
            facts[key] = whole_count(shipment[key], label)
    for key in VALUE_BASES:
        if shipment.get(key) is not None:
            facts[key], facts[key + '_currency'] = money_input(shipment[key], key)
    if facts.get('weight_kg') and facts.get('volume_m3'):
        facts['density_kg_per_m3'] = facts['weight_kg'] / facts['volume_m3']
    detail = shipment.get('pieces_detail')
    if detail is not None:
        if not isinstance(detail, list) or not detail:
            raise ValueError('pieces_detail: 应为逐件列表')
        if 'pieces' in facts and facts['pieces'] != len(detail):
            raise ValueError('件数与逐件明细数量不一致，请核对')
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
            label = VALUE_LABELS[cond['field']]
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
    """Raw amount, explanation and source for one quantity, before minimum and cap. Raises Blocked."""
    name, unit, pricing = charge['name'], charge.get('unit'), charge['pricing']
    note = ''
    if charge.get('min_quantity') is not None and qty < Decimal(charge['min_quantity']):
        note = f'不足最低计费量 {charge["min_quantity"]} {unit}，按最低量计；'
        qty = Decimal(charge['min_quantity'])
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
            if zone in tiers[-1].get('states', {}):
                band_state(tiers[-1]['states'][zone], name, f'分区 {zone} 超出末档')
            base, step = tiers[-1]['values'].get(zone), beyond.get('values', {}).get(zone)
            if base is None or step is None:
                raise Blocked('MISSING_RATE', f'{name}：分区 {zone} 没有末档价或超档加价')
            steps = ((qty - last_to) / Decimal(beyond['step'])).to_integral_value(rounding=ROUND_CEILING)
            amount = Decimal(base) + steps * Decimal(step)
            detail = (f'分区 {zone} 末档 {tiers[-1]["from"]}–{tiers[-1]["to"]} 一口价 {base}，'
                      f'超出 {qty - last_to} {unit}，按每 {beyond["step"]} 加 {step} 计 {steps:f} 步')
            source = beyond.get('source', tiers[-1].get('source', source))
        else:
            tier = find_tier(tiers, qty, pricing['bounds'])
            if tier is None:
                raise Blocked('MISSING_RATE', f'{name}：计费量 {qty} {unit} 不在任何档位内')
            span = f'{tier["from"]}–{tier.get("to") or "以上"}'
            if ptype == 'zone_tiers' and zone in tier.get('states', {}):
                band_state(tier['states'][zone], name, f'分区 {zone} {span}')
            if ptype == 'tiers' and 'state' in tier:
                band_state(tier, name, span)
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
        detail = f'首重 {pricing["first"]} 收 {pricing["first_amount"]}，续 {steps:f} × {pricing["step"]} 收 {pricing["step_amount"]}'
    else:  # value_percent
        base = facts.get(pricing['of'])
        label = VALUE_LABELS[pricing['of']]
        if base is None:
            raise Blocked('MISSING_INPUT', f'{name}：需要{label}')
        if facts[pricing['of'] + '_currency'] != charge['currency']:
            raise Blocked('CURRENCY_MIX', f'{name}：{label}币种与费项币种 {charge["currency"]} 不同，不做汇率换算')
        amount = base * Decimal(pricing['percent']) / 100
        detail = f'{label} {money(base)} × {pricing["percent"]}%'
    return amount, note + detail, source


def apply_minimum(charge, amount, detail):
    if 'minimum' in charge and amount < Decimal(charge['minimum']):
        return Decimal(charge['minimum']), f'{detail}，低于最低收费按 {charge["minimum"]}'
    return amount, detail


def apply_maximum(charge, amount, detail):
    if 'maximum' in charge and amount > Decimal(charge['maximum']):
        return Decimal(charge['maximum']), f'{detail}，超过封顶按 {charge["maximum"]}'
    return amount, detail


def cents(amount):
    return amount.quantize(CENT, rounding=ROUND_HALF_UP)


def validity_state(validity, day):
    """'valid', 'unknown' (the sheet gives no dates), 'expired' or 'not_yet' on the quote day."""
    validity = validity or {}
    if not validity.get('from') and not validity.get('until'):
        return 'unknown'
    if validity.get('from') and day < dt.date.fromisoformat(validity['from']):
        return 'not_yet'
    if validity.get('until') and day > dt.date.fromisoformat(validity['until']):
        return 'expired'
    return 'valid'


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
        if not any(b['code'] == code and b['message'] == message for b in blocked):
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
    validity_unknown = validity_state(validity, day) == 'unknown'
    if validity_unknown:
        warnings.append('报价表没有写明有效期，合计不算完成报价，请人工确认仍然有效')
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
        volume = facts.get('volume_m3')
        if enabled and vol.get('from_pieces'):
            volume = pieces_volume(facts.get('pieces_detail'), vol.get('side_rounding'))
            if volume is None:
                block('MISSING_INPUT', '本卡按逐件尺寸算体积重，需要每件的长宽高')
        if enabled is None:
            block('MISSING_INPUT', '本卡按条件启用体积重，判断需要的尺寸等信息缺失')
        elif enabled and volume is None and not vol.get('from_pieces'):
            block('MISSING_INPUT', '本卡按实重与体积重取大计费，需要总体积')
        elif enabled and volume is not None:
            # Multiply before dividing: 1000000/6000 is a repeating decimal, and rounding that factor
            # first left 0.18 m³ at 30.000…06 kg, which a step-up rule billed as the next band.
            volumetric = (volume * Decimal(vol['kg_per_m3']) if 'kg_per_m3' in vol
                          else volume * Decimal(1000000) / Decimal(vol['divisor_cm3_per_kg']))
            chargeable = max(facts['weight_kg'], volumetric)
    limits = card.get('limits') or {}
    for key, fact, label, needed in (('max_weight_kg', 'weight_kg', '重量', '总毛重'),
                                     ('max_volume_m3', 'volume_m3', '体积', '总体积'),
                                     ('max_kg_per_m3', 'density_kg_per_m3', '密度', '总毛重和总体积')):
        if key not in limits:
            continue
        if facts.get(fact) is None:
            block('MISSING_INPUT', f'核对{label}上限需要{needed}')
        elif facts[fact] > Decimal(limits[key]):
            block('OUT_OF_LIMIT', f'{label}超过本卡上限 {limits[key]}')

    def quantity(unit):
        known = {'kg': (chargeable, '毛重'), 'm3': (facts.get('volume_m3'), '总体积'),
                 'piece': (facts.get('pieces'), '件数'), 'sku': (facts.get('sku_count'), 'SKU 数'),
                 'product': (facts.get('product_count'), '品名数'), 'shipment': (Decimal(1), '')}
        if unit == 'g':
            value, label = chargeable * 1000 if chargeable is not None else None, '毛重'
        elif unit == 'sides_cm':
            pieces = facts.get('pieces_detail') or []
            if len(pieces) != 1 or 'sides' not in pieces[0]:
                raise Blocked('MISSING_INPUT', '按三边之和计价只适用于单件，需要这一件的长宽高')
            value, label = sum(pieces[0]['sides']), '三边之和'
        elif unit in known:
            value, label = known[unit]
        else:
            kind = unit.split(':', 1)[1]
            count = (shipment.get('containers') or {}).get(kind)
            label = f'{kind} 柜数'
            value = None if count is None else whole_count(count, label)
        if value is None:
            raise Blocked('MISSING_INPUT', f'需要{label}')
        return value

    def one_charge(charge):
        """('line', amount, detail, source), ('pending', note), ('percent',) or None when it does not apply."""
        ptype = charge['pricing']['type']
        if charge.get('per_piece'):
            result = per_piece_charge(charge, facts)
            return None if result is None else ('line', *result)
        applies = all_hold(charge.get('when'), facts)
        if applies is False:
            return None
        if ptype in PENDING:
            note = charge['pricing'].get('note') or ('税费待核定' if charge['kind'] == 'tax' else '按实结算，金额待核定')
            return 'pending', note + ('（是否适用待核）' if applies is None else '')
        if applies is None:
            raise Blocked('MISSING_INPUT', '适用条件需要的信息缺失')
        if ptype == 'percent':
            return ('percent',)
        if ptype == 'zone_tiers' and facts.get('zone') is None:
            return ('skip',)  # already blocked: no postcode, or postcode outside the zones
        if ptype == 'max_of':
            best = None
            parts = []
            for option in charge['pricing']['options']:
                sub = {'name': charge['name'], 'unit': option['unit'], 'pricing': option['pricing'],
                       'source': option.get('source', charge['source']), 'rounding': option.get('rounding'),
                       'min_quantity': option.get('min_quantity')}
                amount, detail, source = price(sub, quantity(option['unit']), facts)
                parts.append(f'按{UNIT_LABELS.get(option["unit"], option["unit"])}：{detail} = {money(amount)}')
                if best is None or amount > best[0]:
                    best = (amount, source)
            amount, detail, source = best[0], '取较高者。' + '；'.join(parts), best[1]
        else:
            qty = Decimal(1) if ptype == 'value_percent' else quantity(charge['unit'])
            amount, detail, source = price(charge, qty, facts)
        amount, detail = apply_minimum(charge, amount, detail)
        amount, detail = apply_maximum(charge, amount, detail)
        return 'line', cents(amount), detail, source

    charges = list(card.get('charges') or [])
    for set_id in card.get('charge_sets') or []:
        charges += sets[set_id].get('charges') or []
    chosen = set(shipment.get('optional_charges') or [])
    charges = [c for c in charges if not c.get('optional') or c['id'] in chosen]

    def run(scenario):
        lines, pending, amounts, failed, percent_charges = [], [], {}, set(), []
        for charge in charges:
            if scenario is not None and charge.get('scenarios') is not None and scenario not in charge['scenarios']:
                continue
            try:
                result = one_charge(charge)
            except Blocked as stop:
                message = stop.message if stop.message.startswith(charge['name']) else f'{charge["name"]}：{stop.message}'
                block(stop.code, message)
                failed.add(charge['id'])
                continue
            except PendingBand as wait:
                pending.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'],
                                'type': 'manual', 'note': wait.note, 'source': charge['source']})
                continue
            if result is None:
                continue
            if result[0] == 'skip':
                failed.add(charge['id'])
            elif result[0] == 'percent':
                percent_charges.append(charge)
            elif result[0] == 'pending':
                pending.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'],
                                'type': charge['pricing']['type'], 'note': result[1], 'source': charge['source']})
            else:
                _, amount, detail, source = result
                amounts[charge['id']] = (amount, charge['currency'])
                lines.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'],
                              'currency': charge['currency'], 'amount': money(amount), 'detail': detail,
                              'source': source})
        for charge in percent_charges:
            refs = charge['pricing']['of']
            if any(ref in failed for ref in refs):
                continue  # the base charge is already reported as blocked
            waiting = [p['name'] for p in pending if p['charge'] in refs]
            if waiting:
                pending.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'], 'type': 'percent',
                                'note': f'按{"、".join(waiting)}的 {charge["pricing"]["percent"]}% 计，基数待核',
                                'source': charge['source']})
                continue
            base = [amounts[ref] for ref in refs if ref in amounts]
            if not base:
                continue  # none of its base charges applies to this shipment
            currencies = {b[1] for b in base}
            if len(currencies) != 1:
                block('CURRENCY_MIX', f'{charge["name"]}：基数涉及多个币种，不做汇率换算')
                continue
            total = sum(b[0] for b in base)
            amount = cents(total * Decimal(charge['pricing']['percent']) / 100)
            lines.append({'charge': charge['id'], 'name': charge['name'], 'kind': charge['kind'],
                          'currency': currencies.pop(), 'amount': money(amount),
                          'detail': f'{money(total)} × {charge["pricing"]["percent"]}%', 'source': charge['source']})
        if not any(l['kind'] == 'freight' for l in lines) and not any(
                c['kind'] == 'freight' and c['id'] in failed for c in charges) and not any(
                p['kind'] == 'freight' for p in pending):
            block('MISSING_RATE', '没有适用于这票货的运费（例如城市不在表上）'
                  + (f'，场景「{scenario}」' if scenario else ''))
        totals = {}
        for line in lines:
            totals[line['currency']] = totals.get(line['currency'], Decimal(0)) + Decimal(line['amount'])
        return {'lines': lines, 'totals': {k: money(v) for k, v in sorted(totals.items())}, 'pending_lines': pending,
                'complete': not pending}

    names = card.get('scenarios') or [None]
    results = {name: run(name) for name in names}
    main = results[names[0]]
    if main['pending_lines']:
        warnings.append('含待人工核定的费项（按实结算、人工核定条款或税费），合计不包括这些费用，处理完之前报价不算完成')
    if any(p['kind'] == 'tax' for p in main['pending_lines']):
        warnings.append('税费不由系统计算，须人工核定')
    ok = not blocked
    result = {
        'status': 'ok' if ok else 'blocked',
        'card': card_id,
        'chargeable_weight_kg': None if chargeable is None else money(chargeable),
        'lines': main['lines'] if ok else [],
        'totals': main['totals'] if ok else {},
        'complete': ok and main['complete'] and not validity_unknown,
        'pending_lines': main['pending_lines'] if ok else [],
        'blocked': blocked,
        'warnings': warnings,
        'source_file': book['book']['source']['file'],
        'source_sha256': book['book']['source']['sha256'],
        'notice': '按原币种分别合计，不做汇率换算。金额是内部试算，须经人工批准。',
    }
    if names[0] is not None:
        result['scenario'] = names[0]
        result['other_scenarios'] = {name: results[name] for name in names[1:]} if ok else {}
    return result


def pieces_volume(pieces, side_rounding):
    """Total m³ from each piece's sides, optionally rounding every side first; None if any side is missing."""
    if not pieces or not all('sides' in p for p in pieces):
        return None
    total = Decimal(0)
    for piece in pieces:
        product = Decimal(1)
        for side in piece['sides']:
            if side_rounding:
                step = Decimal(side_rounding['step'])
                side = (side / step).to_integral_value(rounding=ROUNDING[side_rounding['mode']]) * step
            product *= side
        total += product
    return total / Decimal(1000000)


def per_piece_charge(charge, facts):
    """Per-piece charge: each matching piece pays (minimum per piece), or once per shipment; cap on the total."""
    pieces = facts.get('pieces_detail')
    if pieces is None:
        raise Blocked('MISSING_INPUT', '按单件尺寸或重量收费，需要逐件的长宽高和重量')
    total, hits, source = Decimal(0), 0, charge['source']
    for index, piece in enumerate(pieces, 1):
        here = {**facts, **piece}
        applies = all_hold(charge.get('when'), here)
        if applies is None:
            raise Blocked('MISSING_INPUT', f'第 {index} 件缺少判断所需的尺寸或重量')
        if not applies:
            continue
        hits += 1
        if charge.get('charge_once'):
            continue
        if charge['unit'] == 'kg':
            if 'piece_weight_kg' not in piece:
                raise Blocked('MISSING_INPUT', f'第 {index} 件缺少重量')
            qty = piece['piece_weight_kg']
        else:
            qty = Decimal(1)
        amount, _, source = price(charge, qty, here)
        amount, _ = apply_minimum(charge, amount, '')
        total += cents(amount)
    if not hits:
        return None
    if charge.get('charge_once'):
        amount, _, source = price(charge, Decimal(1), facts)
        amount, _ = apply_minimum(charge, amount, '')
        total, detail = cents(amount), f'{hits} 件符合条件，整票只收一次'
    else:
        detail = f'{hits} 件符合条件，逐件计收'
    total, detail = apply_maximum(charge, total, detail)
    return cents(total), detail, source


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
