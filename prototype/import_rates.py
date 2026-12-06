#!/usr/bin/env python3
"""Excel rate import (P4-3): read a quote workbook through a mapping template into a rate book.

A person writes and confirms one mapping template per sheet layout: which
sheet, which rows and columns, the tier bounds, currencies and units. The
importer only follows the template. It never guesses: any cell it cannot
read exactly becomes an issue, and no rate book is written while issues
remain. Every number keeps the cell it came from. Imported cards are always
pending; `confirm` marks cards as checked by a named person.

Usage:
  python prototype/import_rates.py import QUOTES.xlsx TEMPLATE.json -o BOOK.json [--report REPORT.json]
  python prototype/import_rates.py confirm BOOK.json --card ID [--card ID ...] --by NAME [--at YYYY-MM-DD]

See docs/rate-import.md.
"""
import argparse
import copy
import datetime as dt
import hashlib
import json
import re
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.utils import column_index_from_string

import rate_model

TEMPLATE_SCHEMA = 'freightpilot.import-template/1'
BLOCK_TYPES = {'row_tiers', 'column_tiers', 'first_additional', 'zone_matrix'}
NUMBER = re.compile(r'^[+-]?(\d+(\.\d*)?|\.\d+)$')
RANGE = re.compile(r'^\s*(\d+(?:\.\d+)?)\s*(?:kg|KG|公斤|m3|m³|CBM|cbm|方)?\s*(?:-|~|～|–|—|至|到)\s*'
                   r'(\d+(?:\.\d+)?)\s*(?:kg|KG|公斤|m3|m³|CBM|cbm|方)?\s*$')
OPEN_RANGE = re.compile(r'^\s*(?:>|＞|≥|>=)?\s*(\d+(?:\.\d+)?)\s*(?:kg|KG|公斤|m3|m³|CBM|cbm|方)?\s*(?:\+|＋|以上|及以上)\s*$')
HEADER_NUMBER = re.compile(r'(\d+(?:\.\d+)?)')


class TemplateError(ValueError):
    """The mapping template itself is wrong."""


class Sheet:
    """One worksheet read twice: cached values, and raw cells to spot formulas."""

    def __init__(self, values, formulas, name):
        self.values, self.formulas, self.name = values, formulas, name

    def raw(self, column, row):
        return self.values.cell(row=row, column=column_index_from_string(column)).value

    def is_formula_without_value(self, column, row):
        formula = self.formulas.cell(row=row, column=column_index_from_string(column)).value
        return isinstance(formula, str) and formula.startswith('=') and self.raw(column, row) is None


class Reader:
    def __init__(self, path):
        self.path = Path(path)
        data = self.path.read_bytes()
        self.sha256 = hashlib.sha256(data).hexdigest()
        self.values = load_workbook(self.path, data_only=True, read_only=False)
        self.formulas = load_workbook(self.path, data_only=False, read_only=False)
        self.issues = []
        self.sheets = {}

    def sheet(self, name):
        if name not in self.sheets:
            if name not in self.values.sheetnames:
                raise TemplateError(f'工作簿里没有工作表 {name!r}；现有：{"、".join(self.values.sheetnames)}')
            self.sheets[name] = Sheet(self.values[name], self.formulas[name], name)
        return self.sheets[name]

    def issue(self, sheet, cell, message):
        self.issues.append({'sheet': sheet.name, 'cell': cell, 'problem': message})

    def text(self, sheet, column, row):
        value = sheet.raw(column, row)
        if value is None:
            return None
        if isinstance(value, float) and value.is_integer():
            value = int(value)
        return str(value).strip() or None

    def number(self, sheet, column, row, required=True):
        """Exact decimal string from a cell, or None with an issue recorded."""
        cell = f'{column}{row}'
        if sheet.is_formula_without_value(column, row):
            self.issue(sheet, cell, '公式没有缓存值：请在 Excel 中打开并保存后再导入')
            return None
        value = sheet.raw(column, row)
        if value is None or (isinstance(value, str) and not value.strip()):
            if required:
                self.issue(sheet, cell, '应有数字，但格子是空的')
            return None
        if isinstance(value, bool):
            self.issue(sheet, cell, f'不是数字：{value!r}')
            return None
        if isinstance(value, (int, float)):
            text = repr(value) if isinstance(value, float) else str(value)
            if isinstance(value, float) and ('e' in text or 'E' in text):
                text = format(Decimal(text), 'f')
        else:
            text = value.strip().replace(',', '').replace('，', '')
            if not NUMBER.match(text):
                self.issue(sheet, cell, f'不是纯数字：{value!r}。文字说明请写成人工核定条款，或在模板里改用其他列')
                return None
        try:
            parsed = Decimal(text)
        except InvalidOperation:
            self.issue(sheet, cell, f'不是数字：{value!r}')
            return None
        if parsed < 0:
            self.issue(sheet, cell, f'是负数：{value!r}')
            return None
        return format(parsed.normalize(), 'f') if parsed == parsed.to_integral() else format(parsed, 'f')

    def range(self, sheet, column, row):
        """(from, to) from a cell like "5-20kg" or "45kg+"; to is None for an open band."""
        text = self.text(sheet, column, row)
        if text is None:
            self.issue(sheet, f'{column}{row}', '应有档位区间，但格子是空的')
            return None
        match = RANGE.match(text)
        if match:
            return match.group(1), match.group(2)
        match = OPEN_RANGE.match(text)
        if match:
            return match.group(1), None
        self.issue(sheet, f'{column}{row}', f'读不出档位区间：{text!r}。支持「5-20」「5~20kg」「45kg+」「100以上」')
        return None


def row_numbers(reader, sheet, rows, key_column):
    """Rows of a block. last may be a number or "blank" (stop at the first empty key cell)."""
    first, last = rows.get('first'), rows.get('last')
    if not isinstance(first, int) or first < 1:
        raise TemplateError(f'{sheet.name}: rows.first 应为正整数行号')
    if isinstance(last, int):
        if last < first:
            raise TemplateError(f'{sheet.name}: rows.last 不能小于 rows.first')
        return list(range(first, last + 1))
    if last != 'blank':
        raise TemplateError(f'{sheet.name}: rows.last 应为行号，或 "blank"（读到关键列第一个空格为止）')
    result, row = [], first
    while reader.text(sheet, key_column, row) is not None and row < first + 5000:
        result.append(row)
        row += 1
    return result


def first_last(columns):
    ordered = sorted(columns, key=column_index_from_string)
    return ordered[0], ordered[-1]


def source(sheet, cell=None, cells=None):
    data = {'sheet': sheet.name}
    if cell:
        data['cell'] = cell
    if cells:
        data['range'] = cells
    return data


def column_values(reader, sheet, block, rows):
    """Text of every mapped text column per row, with fill_down for merged or blank cells."""
    fill = set(block.get('fill_down') or [])
    previous, table = {}, {}
    for row in rows:
        values = {}
        for field, column in (block.get('columns') or {}).items():
            if field in TEXT_COLUMNS:
                value = reader.text(sheet, column, row)
                if value is None and column in fill:
                    value = previous.get(field)
                values[field] = value
        previous = values
        table[row] = values
    return table


TEXT_COLUMNS = {'country', 'category', 'transit', 'channel', 'city'}


def card_from(block, key_values, extra_charges, freight, first_row, last_row, sheet):
    card = copy.deepcopy(block.get('card') or {})
    card['id'] = '-'.join([block['id']] + [v for v in key_values if v])
    country = key_values_dict(block, key_values).get('country') or (card.get('destination') or {}).get('country')
    card.setdefault('destination', {})
    if country:
        card['destination']['country'] = country
    channel = key_values_dict(block, key_values).get('channel')
    category = key_values_dict(block, key_values).get('category')
    card['name'] = card.get('name') or ' '.join(v for v in [block.get('name', block['id']), channel, country, category] if v)
    if category:
        card['categories'] = [category]
    card['charges'] = [freight] + extra_charges + copy.deepcopy(card.get('charges') or [])
    card['status'] = {'state': 'pending'}
    card['import'] = {'block': block['id'], 'sheet': sheet.name, 'rows': f'{first_row}-{last_row}'}
    return card


def key_values_dict(block, key_values):
    return dict(zip(block.get('key') or [], key_values))


def freight_charge(block, pricing, src):
    freight = {'id': 'freight', 'name': block.get('freight_name', '运费'), 'kind': 'freight',
               'currency': block['currency'], 'unit': block['unit'], 'pricing': pricing, 'source': src}
    for key in ('rounding', 'minimum', 'maximum', 'min_quantity'):
        if key in (block.get('freight') or {}):
            freight[key] = block['freight'][key]
    return freight


def row_charges(reader, sheet, block, rows):
    """Per-row fee columns (e.g. registration fee). All rows of one card must agree."""
    charges = []
    for spec in block.get('row_charges') or []:
        values = {row: reader.number(sheet, spec['column'], row, required=spec.get('required', True)) for row in rows}
        found = {v for v in values.values() if v is not None}
        if len(found) > 1:
            reader.issue(sheet, f'{spec["column"]}{rows[0]}:{spec["column"]}{rows[-1]}',
                         f'{spec["name"]}在同一张运价卡的各行不一致：{sorted(found)}')
            continue
        if not found:
            continue
        row = next(r for r, v in values.items() if v is not None)
        charge = {k: v for k, v in spec.items() if k not in {'column', 'required'}}
        charge['pricing'] = {'type': 'rate', 'rate': found.pop()}
        charge['source'] = source(sheet, f'{spec["column"]}{row}')
        charges.append(charge)
    return charges


def group_rows(block, table, rows):
    """Group consecutive rows by the key columns into cards, keeping sheet order."""
    groups = []
    for row in rows:
        key = tuple(table[row].get(field) or '' for field in block.get('key') or [])
        if groups and groups[-1][0] == key:
            groups[-1][1].append(row)
        else:
            if any(g[0] == key for g in groups):
                return None, key
            groups.append((key, [row]))
    return groups, None


def import_row_tiers(reader, block, sheet):
    """① one row per band; consecutive rows with the same key form one card."""
    cols = block['columns']
    key_col = cols.get(block.get('key', ['country'])[0]) if block.get('key') else cols.get('range') or cols.get('from')
    rows = row_numbers(reader, sheet, block['rows'], key_col)
    table = column_values(reader, sheet, block, rows)
    groups, duplicate = group_rows(block, table, rows)
    if groups is None:
        reader.issue(sheet, f'{key_col}{rows[0]}', f'关键列的值 {"/".join(duplicate)} 不连续出现，分不清是不是同一张卡')
        return []
    cards = []
    for key, group in groups:
        tiers = []
        for row in group:
            if 'range' in cols:
                band = reader.range(sheet, cols['range'], row)
                if band is None:
                    continue
                low, high = band
            else:
                low = reader.number(sheet, cols['from'], row)
                high = reader.number(sheet, cols['to'], row, required=False) if cols.get('to') else None
            value = reader.number(sheet, cols['price'], row)
            if low is None or value is None:
                continue
            tiers.append({'from': low, 'to': high, block.get('price_mode', 'rate'): value,
                          'source': source(sheet, f'{cols["price"]}{row}')})
        pricing = {'type': 'tiers', 'bounds': block['bounds'], 'tiers': tiers}
        first, last = first_last(cols.values())
        src = source(sheet, cells=f'{first}{group[0]}:{last}{group[-1]}')
        card = card_from(block, list(key), row_charges(reader, sheet, block, group),
                         freight_charge(block, pricing, src), group[0], group[-1], sheet)
        transit = table[group[0]].get('transit')
        if transit:
            card['transit'] = {'text': transit}
        cards.append(card)
    return cards


def thresholds(reader, block, sheet):
    """② ③ thresholds of a horizontal table: explicit, or the first number in each header cell."""
    result = []
    for spec in block['thresholds']:
        if 'from' in spec:
            low = str(spec['from'])
        else:
            text = reader.text(sheet, spec['column'], block['header_row'])
            match = HEADER_NUMBER.search(text or '')
            if not match:
                reader.issue(sheet, f'{spec["column"]}{block["header_row"]}', f'表头读不出档位起点：{text!r}，请在模板里写明 from')
                continue
            low = match.group(1)
        result.append((spec['column'], low))
    lows = [Decimal(low) for _, low in result]
    if lows != sorted(lows) or len(set(lows)) != len(lows):
        reader.issue(sheet, f'{block["header_row"]}行', f'档位起点不是从小到大：{[low for _, low in result]}')
    return result


def import_column_tiers(reader, block, sheet):
    """② ③ one row per card, one column per threshold; a band runs to the next threshold."""
    cols = block['columns']
    key_col = cols[block['key'][0]]
    rows = row_numbers(reader, sheet, block['rows'], key_col)
    table = column_values(reader, sheet, block, rows)
    bands = thresholds(reader, block, sheet)
    cards = []
    for row in rows:
        tiers = []
        for i, (column, low) in enumerate(bands):
            high = bands[i + 1][1] if i + 1 < len(bands) else block.get('last_to')
            value = reader.number(sheet, column, row, required=False)
            if value is None:
                continue  # an empty cell is a gap: the model then refuses that band, it is never priced
            tiers.append({'from': low, 'to': high, block.get('price_mode', 'rate'): value,
                          'source': source(sheet, f'{column}{row}')})
        if not tiers:
            reader.issue(sheet, f'{bands[0][0] if bands else "?"}{row}', '这一行没有任何档位价格')
            continue
        pricing = {'type': 'tiers', 'bounds': block['bounds'], 'tiers': tiers}
        freight = freight_charge(block, pricing, source(sheet, cells=f'{bands[0][0]}{row}:{bands[-1][0]}{row}'))
        if cols.get('minimum'):
            minimum = reader.number(sheet, cols['minimum'], row, required=False)
            if minimum is not None:
                freight['minimum'] = minimum
        key = [table[row].get(field) or '' for field in block['key']]
        card = card_from(block, key, row_charges(reader, sheet, block, [row]), freight, row, row, sheet)
        if table[row].get('transit'):
            card['transit'] = {'text': table[row]['transit']}
        cards.append(card)
    return cards


def import_first_additional(reader, block, sheet):
    """④ one row per card: first weight and price, step and step price."""
    cols = block['columns']
    rows = row_numbers(reader, sheet, block['rows'], cols[block['key'][0]])
    table = column_values(reader, sheet, block, rows)
    cards = []
    for row in rows:
        values = {k: reader.number(sheet, cols[k], row) for k in ('first', 'first_amount', 'step', 'step_amount')}
        if cols.get('up_to'):
            values['up_to'] = reader.number(sheet, cols['up_to'], row, required=False)
        if any(values[k] is None for k in ('first', 'first_amount', 'step', 'step_amount')):
            continue
        pricing = {'type': 'first_additional', **{k: v for k, v in values.items() if v is not None}}
        first, last = first_last(cols[k] for k in ('first', 'first_amount', 'step', 'step_amount'))
        freight = freight_charge(block, pricing, source(sheet, cells=f'{first}{row}:{last}{row}'))
        key = [table[row].get(field) or '' for field in block['key']]
        card = card_from(block, key, row_charges(reader, sheet, block, [row]), freight, row, row, sheet)
        if table[row].get('transit'):
            card['transit'] = {'text': table[row]['transit']}
        cards.append(card)
    return cards


def import_zone_matrix(reader, block, sheet):
    """⑤ rows are bands, columns are zones; the whole block is one card."""
    cols = block['columns']
    rows = row_numbers(reader, sheet, block['rows'], cols.get('range') or cols['from'])
    tiers = []
    for row in rows:
        if 'range' in cols:
            band = reader.range(sheet, cols['range'], row)
            if band is None:
                continue
            low, high = band
        else:
            low = reader.number(sheet, cols['from'], row)
            high = reader.number(sheet, cols['to'], row, required=False) if cols.get('to') else None
        values = {}
        for zone, column in block['zones'].items():
            value = reader.number(sheet, column, row, required=False)
            if value is not None:
                values[zone] = value
        if low is None or not values:
            continue
        first, last = first_last(block['zones'].values())
        tiers.append({'from': low, 'to': high, 'mode': block.get('price_mode', 'rate'), 'values': values,
                      'source': source(sheet, cells=f'{first}{row}:{last}{row}')})
    pricing = {'type': 'zone_tiers', 'zone_map': block['zone_map'], 'bounds': block['bounds'], 'tiers': tiers}
    if block.get('beyond_row'):
        row = block['beyond_row']
        step = reader.number(sheet, cols['beyond_step'], row) if cols.get('beyond_step') else str(block.get('beyond_step', ''))
        values = {zone: reader.number(sheet, column, row) for zone, column in block['zones'].items()}
        if step and all(v is not None for v in values.values()):
            first, last = first_last(block['zones'].values())
            pricing['beyond'] = {'step': step, 'values': values, 'source': source(sheet, cells=f'{first}{row}:{last}{row}')}
    first, last = first_last([cols.get('range') or cols['from'], *block['zones'].values()])
    freight = freight_charge(block, pricing, source(sheet, cells=f'{first}{rows[0]}:{last}{rows[-1]}'))
    card = card_from(block, [], [], freight, rows[0], rows[-1], sheet)
    card['destination']['zone_map'] = block['zone_map']
    return [card]


def import_zone_map(reader, spec):
    sheet = reader.sheet(spec['sheet'])
    cols = spec['columns']
    rows = row_numbers(reader, sheet, spec['rows'], cols['from'])
    ranges = []
    for row in rows:
        values = [reader.text(sheet, cols[k], row) for k in ('from', 'to', 'zone')]
        if any(v is None for v in values):
            reader.issue(sheet, f'{cols["from"]}{row}', '邮编区间的起、止或分区有空格')
            continue
        low, high, zone = values
        width = spec.get('pad')
        if width:
            low, high = low.zfill(width), high.zfill(width)
        if len(low) != len(high) or low > high:
            reader.issue(sheet, f'{cols["from"]}{row}', f'邮编区间不对：{low}–{high}')
            continue
        ranges.append({'from': low, 'to': high, 'zone': zone})
    return {'id': spec['id'], 'by': 'postcode', 'country': spec.get('country'), 'ranges': ranges,
            'source': source(sheet, cells=f'{cols["from"]}{rows[0]}:{cols["zone"]}{rows[-1]}' if rows else None)}


def import_fee_rows(reader, spec):
    """⑥ one fee per row: name, amount, and a unit text the template maps to a model unit."""
    sheet = reader.sheet(spec['sheet'])
    cols = spec['columns']
    rows = row_numbers(reader, sheet, spec['rows'], cols['name'])
    charges = []
    for row in rows:
        name = reader.text(sheet, cols['name'], row)
        unit_text = reader.text(sheet, cols['unit'], row) if cols.get('unit') else spec.get('unit')
        unit = (spec.get('unit_map') or {}).get(unit_text, unit_text)
        if not rate_model.unit_ok(unit):
            reader.issue(sheet, f'{cols.get("unit", "?")}{row}', f'计费单位 {unit_text!r} 不在模板的 unit_map 里')
            continue
        amount = reader.number(sheet, cols['amount'], row)
        if amount is None:
            continue
        charge = {'id': f'{spec["id"]}-{row}', 'name': name, 'kind': spec.get('kind', 'fee'), 'unit': unit,
                  'source': source(sheet, f'{cols["amount"]}{row}')}
        if unit == 'percent':
            charge['pricing'] = {'type': 'percent', 'percent': amount, 'of': spec.get('percent_of', ['freight'])}
        else:
            charge['currency'] = spec['currency']
            charge['pricing'] = {'type': 'rate', 'rate': amount}
        charges.append(charge)
    return {'id': spec['id'], 'name': spec.get('name', spec['id']), 'charges': charges}


IMPORTERS = {'row_tiers': import_row_tiers, 'column_tiers': import_column_tiers,
             'first_additional': import_first_additional, 'zone_matrix': import_zone_matrix}


def check_template(template):
    if not isinstance(template, dict) or template.get('schema') != TEMPLATE_SCHEMA:
        raise TemplateError(f'模板 schema 应为 {TEMPLATE_SCHEMA!r}')
    problems = []
    ids = set()
    for i, block in enumerate(template.get('blocks') or []):
        where = f'blocks[{i}]'
        if block.get('type') not in BLOCK_TYPES:
            problems.append(f'{where}.type: 应为 {sorted(BLOCK_TYPES)} 之一')
            continue
        if not block.get('id') or block['id'] in ids:
            problems.append(f'{where}.id: 必填且不能重复')
        ids.add(block.get('id'))
        for key in ('sheet', 'rows', 'columns', 'currency', 'unit'):
            if key not in block:
                problems.append(f'{where}.{key}: 必填')
        if block['type'] in {'row_tiers', 'column_tiers', 'zone_matrix'} and block.get('bounds') not in rate_model.BOUNDS:
            problems.append(f'{where}.bounds: 档位边界由人确认后写在模板里，应为 {sorted(rate_model.BOUNDS)} 之一')
        if block['type'] in {'column_tiers', 'first_additional'} and not block.get('key'):
            problems.append(f'{where}.key: 写明哪一列区分不同的运价卡，例如 ["country"]')
        if block['type'] == 'column_tiers' and (not block.get('thresholds') or not block.get('header_row')):
            problems.append(f'{where}: 横向档位要写 header_row 和 thresholds')
        if block['type'] == 'zone_matrix' and (not block.get('zones') or not block.get('zone_map')):
            problems.append(f'{where}: 分区矩阵要写 zones 和 zone_map')
        for field in block.get('key') or []:
            if field not in (block.get('columns') or {}):
                problems.append(f'{where}.key: {field} 没有在 columns 里指定列')
    if not template.get('blocks'):
        problems.append('blocks: 至少一个区块')
    if problems:
        raise TemplateError('\n'.join(problems))


def import_workbook(xlsx, template):
    """Return (book or None, report). The book is None while any issue remains."""
    check_template(template)
    reader = Reader(xlsx)
    book = {
        'schema': rate_model.SCHEMA,
        'book': {'id': template.get('book_id', template.get('id', 'BOOK')), 'name': template.get('name', ''),
                 'source': {'file': reader.path.name, 'sha256': reader.sha256, 'kind': 'xlsx'},
                 'template': template.get('id'),
                 'imported_at': dt.date.today().isoformat()},
        'zone_maps': [import_zone_map(reader, spec) for spec in template.get('zone_maps') or []],
        'charge_sets': [import_fee_rows(reader, spec) for spec in template.get('charge_sets') or []],
        'cards': [],
    }
    for block in template['blocks']:
        book['cards'] += IMPORTERS[block['type']](reader, block, reader.sheet(block['sheet']))
    if not book['zone_maps']:
        del book['zone_maps']
    if not book['charge_sets']:
        del book['charge_sets']
    problems = [] if reader.issues else rate_model.validate(book)
    report = {
        'file': reader.path.name,
        'sha256': reader.sha256,
        'template': template.get('id'),
        'cards': [{'id': c['id'], 'name': c['name'], **c['import'],
                   'tiers': len((c['charges'][0]['pricing'].get('tiers') or [])) or None} for c in book['cards']],
        'issues': reader.issues,
        'model_problems': problems,
        'ok': not reader.issues and not problems,
    }
    return (book if report['ok'] else None), report


def confirm(book, card_ids, by, at=None):
    """Mark cards as checked by a named person. Unknown ids are an error, nothing is changed then."""
    if not by or not by.strip():
        raise ValueError('确认人不能为空')
    cards = {c['id']: c for c in book['cards']}
    missing = [c for c in card_ids if c not in cards]
    if missing:
        raise KeyError(f'没有这些运价卡：{"、".join(missing)}')
    at = at or dt.date.today().isoformat()
    dt.date.fromisoformat(at)
    for card_id in card_ids:
        cards[card_id]['status'] = {'state': 'confirmed', 'by': by.strip(), 'at': at}
    return book


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest='command', required=True)
    imp = sub.add_parser('import', help='按模板导入 Excel 报价')
    imp.add_argument('xlsx')
    imp.add_argument('template')
    imp.add_argument('-o', '--output', required=True)
    imp.add_argument('--report')
    con = sub.add_parser('confirm', help='把核对过的运价卡标为已确认')
    con.add_argument('book')
    con.add_argument('--card', action='append', required=True)
    con.add_argument('--by', required=True)
    con.add_argument('--at')
    args = parser.parse_args(argv)
    if args.command == 'import':
        template = json.loads(Path(args.template).read_text(encoding='utf-8'))
        try:
            book, report = import_workbook(args.xlsx, template)
        except TemplateError as error:
            print(f'模板有问题：\n{error}', file=sys.stderr)
            return 2
        text = json.dumps(report, ensure_ascii=False, indent=2)
        if args.report:
            Path(args.report).write_text(text + '\n', encoding='utf-8')
        print(text)
        if book is None:
            print('有问题未解决，没有写出运价簿。', file=sys.stderr)
            return 1
        Path(args.output).write_text(json.dumps(book, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        return 0
    book = json.loads(Path(args.book).read_text(encoding='utf-8'))
    confirm(book, args.card, args.by, args.at)
    problems = rate_model.validate(book)
    if problems:
        print('\n'.join(problems), file=sys.stderr)
        return 1
    Path(args.book).write_text(json.dumps(book, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'已确认 {len(args.card)} 张运价卡，确认人 {args.by}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
