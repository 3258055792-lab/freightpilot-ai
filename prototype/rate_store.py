#!/usr/bin/env python3
"""Local rate store (P4-5a): imported rate books, per-card review and quoting from confirmed cards.

Everything stays in one SQLite file on this machine. The default lives outside
the repository in ~/FreightPilot-private/workbench/rates.db because imported
books carry the company's real prices; FREIGHT_RATE_DB overrides it.

A person reviews each imported card against the original sheet and either
confirms it or returns it with a reason. Only confirmed cards are quoted.
Every review is written to an append-only event table.

Usage:
  python prototype/rate_store.py import QUOTES.xlsx TEMPLATE.json [--db PATH]
  python prototype/rate_store.py api [--db PATH] < request.json     (used by the workbench server)

See docs/rate-review.md.
"""
import argparse
import datetime as dt
import json
import os
import sqlite3
import sys
from pathlib import Path

import base64

import import_rates
import quote_sheet
import rate_model
import shipment_flow

DEFAULT_DB = Path.home() / 'FreightPilot-private' / 'workbench' / 'rates.db'
STATES = {'pending', 'confirmed', 'returned'}
MAX_BATCH = 500


class StoreError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


def db_path(value=None):
    return Path(value or os.environ.get('FREIGHT_RATE_DB') or DEFAULT_DB).expanduser()


def connect(path):
    path = db_path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    connection.execute('PRAGMA foreign_keys = ON')
    connection.executescript('''
        CREATE TABLE IF NOT EXISTS books (
            id INTEGER PRIMARY KEY,
            book_id TEXT NOT NULL,
            file TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            template TEXT NOT NULL,
            imported_at TEXT NOT NULL,
            book_json TEXT NOT NULL,
            report_json TEXT NOT NULL,
            UNIQUE (sha256, template)
        );
        CREATE TABLE IF NOT EXISTS cards (
            book INTEGER NOT NULL REFERENCES books(id),
            card_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'returned')),
            by TEXT,
            at TEXT,
            note TEXT,
            PRIMARY KEY (book, card_id)
        );
        CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY,
            book INTEGER NOT NULL REFERENCES books(id),
            card_id TEXT,
            action TEXT NOT NULL,
            by TEXT NOT NULL,
            at TEXT NOT NULL,
            note TEXT
        );
        CREATE TABLE IF NOT EXISTS quote_sheets (
            number TEXT PRIMARY KEY,
            book INTEGER NOT NULL REFERENCES books(id),
            card_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            by TEXT NOT NULL,
            request_json TEXT NOT NULL,
            priced_json TEXT NOT NULL,
            body_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quote_sheet_decisions (
            number TEXT NOT NULL PRIMARY KEY REFERENCES quote_sheets(number),
            decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
            by TEXT NOT NULL,
            at TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS quote_sheet_decisions_no_update BEFORE UPDATE ON quote_sheet_decisions
            BEGIN SELECT RAISE(ABORT, 'quote decisions are final'); END;
        CREATE TRIGGER IF NOT EXISTS quote_sheet_decisions_no_delete BEFORE DELETE ON quote_sheet_decisions
            BEGIN SELECT RAISE(ABORT, 'quote decisions are final'); END;
        CREATE TRIGGER IF NOT EXISTS events_append_only_update BEFORE UPDATE ON events
            BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
        CREATE TRIGGER IF NOT EXISTS events_append_only_delete BEFORE DELETE ON events
            BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    ''')
    shipment_flow.install(connection)
    return connection


def now():
    return dt.datetime.now().astimezone().isoformat(timespec='seconds')


def add_book(connection, book, report, by='导入程序'):
    """Store a freshly imported book. The same file under the same template is refused."""
    source = book['book']['source']
    template = book['book'].get('template') or ''
    exists = connection.execute('SELECT id FROM books WHERE sha256 = ? AND template = ?',
                                (source['sha256'], template)).fetchone()
    if exists:
        raise StoreError(409, f'这份原表已用模板 {template} 导入过（运价簿 {exists["id"]}），没有重复导入')
    with connection:
        cursor = connection.execute(
            'INSERT INTO books (book_id, file, sha256, template, imported_at, book_json, report_json) VALUES (?,?,?,?,?,?,?)',
            (book['book']['id'], source['file'], source['sha256'], template, now(),
             json.dumps(book, ensure_ascii=False), json.dumps(report, ensure_ascii=False)))
        number = cursor.lastrowid
        for position, card in enumerate(book['cards']):
            connection.execute('INSERT INTO cards (book, card_id, position, state) VALUES (?,?,?,?)',
                               (number, card['id'], position, 'pending'))
        connection.execute('INSERT INTO events (book, card_id, action, by, at, note) VALUES (?,?,?,?,?,?)',
                           (number, None, 'import', by, now(), f'{len(book["cards"])} 张待确认'))
    return number


def load_book(connection, number):
    row = connection.execute('SELECT * FROM books WHERE id = ?', (number,)).fetchone()
    if not row:
        raise StoreError(404, '没有这个运价簿')
    return row


def states(connection, number):
    # Events are append-only. A new confirmation gets a unique id even in the same second.
    rows = connection.execute('''
        SELECT c.*, e.review_id FROM cards c
        LEFT JOIN (SELECT card_id, MAX(id) AS review_id FROM events
                   WHERE book = ? AND action = 'confirm' GROUP BY card_id) e
          ON c.card_id = e.card_id AND c.state = 'confirmed'
        WHERE c.book = ? ORDER BY c.position
    ''', (number, number))
    return {r['card_id']: r for r in rows}


def book_for_pricing(row, reviews):
    """The stored book with the review states applied. Returned cards stay pending for the model."""
    book = json.loads(row['book_json'])
    for card in book['cards']:
        review = reviews[card['id']]
        if review['state'] == 'confirmed':
            card['status'] = {'state': 'confirmed', 'by': review['by'], 'at': review['at'][:10]}
        else:
            card['status'] = {'state': 'pending'}
    return book


def list_books(connection):
    result = []
    for row in connection.execute('SELECT * FROM books ORDER BY id DESC'):
        counts = {state: 0 for state in sorted(STATES)}
        for r in connection.execute('SELECT state, COUNT(*) AS n FROM cards WHERE book = ? GROUP BY state', (row['id'],)):
            counts[r['state']] = r['n']
        report = json.loads(row['report_json'])
        result.append({'number': row['id'], 'book_id': row['book_id'], 'file': row['file'], 'sha256': row['sha256'],
                       'template': row['template'], 'imported_at': row['imported_at'], 'counts': counts,
                       'special': len(report.get('special') or []), 'unpriced_rows': len(report.get('unpriced_rows') or [])})
    return result


def card_view(card, review):
    return {'id': card['id'], 'name': card.get('name'), 'import': card.get('import'),
            'destination': card.get('destination'), 'categories': card.get('categories'), 'mode': card.get('mode'),
            'transit': card.get('transit'), 'validity': card.get('validity'), 'charges': card['charges'],
            'charge_sets': card.get('charge_sets') or [],
            'review': {k: review[k] for k in ('state', 'by', 'at', 'note', 'review_id')}}


def show_book(connection, number):
    row = load_book(connection, number)
    book = json.loads(row['book_json'])
    reviews = states(connection, number)
    report = json.loads(row['report_json'])
    events = [dict(e) for e in connection.execute(
        'SELECT card_id, action, by, at, note FROM events WHERE book = ? ORDER BY id DESC LIMIT 200', (number,))]
    return {'number': number, 'book': book['book'], 'zone_maps': book.get('zone_maps') or [],
            'charge_sets': book.get('charge_sets') or [],
            'cards': [card_view(card, reviews[card['id']]) for card in book['cards']],
            'special': report.get('special') or [], 'unpriced_rows': report.get('unpriced_rows') or [],
            'events': events}


def text(value, name, limit=200, required=True):
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise StoreError(400, f'{name}必须填写，且不超过 {limit} 个字')
    return value.strip()


def review(connection, number, payload):
    """Confirm a batch of cards, or return them with a reason. All named cards change together or none do."""
    row = load_book(connection, number)
    action = payload.get('action')
    if not isinstance(action, str) or action not in {'confirm', 'return'}:
        raise StoreError(400, 'action 应为 confirm 或 return')
    by = text(payload.get('by'), '核对人', 64)
    note = text(payload.get('note'), '退回原因', 500) if action == 'return' else text(payload.get('note'), '备注', 500, False)
    ids = payload.get('cards')
    if not isinstance(ids, list) or not ids or len(ids) > MAX_BATCH or not all(isinstance(i, str) for i in ids):
        raise StoreError(400, f'cards 应为 1–{MAX_BATCH} 个运价卡编号')
    if len(set(ids)) != len(ids):
        raise StoreError(400, '运价卡编号有重复')
    with connection:
        # Serialize the state check with the writes. Competing reviewers cannot both win.
        connection.execute('BEGIN IMMEDIATE')
        reviews = states(connection, number)
        missing = [i for i in ids if i not in reviews]
        if missing:
            raise StoreError(404, f'运价簿里没有这些卡：{"、".join(missing[:10])}')
        state = 'confirmed' if action == 'confirm' else 'returned'
        already = [i for i in ids if reviews[i]['state'] == state]
        if already:
            raise StoreError(409, f'这些卡已经是{"已确认" if state == "confirmed" else "已退回"}：{"、".join(already[:10])}')
        at = now()
        for card_id in ids:
            connection.execute('UPDATE cards SET state = ?, by = ?, at = ?, note = ? WHERE book = ? AND card_id = ?',
                               (state, by, at, note, number, card_id))
            connection.execute('INSERT INTO events (book, card_id, action, by, at, note) VALUES (?,?,?,?,?,?)',
                               (number, card_id, action, by, at, note))
        if action == 'confirm':
            problems = rate_model.validate(book_for_pricing(row, states(connection, number)))
            if problems:
                raise StoreError(500, '确认后的运价簿没有通过校验：' + '；'.join(problems[:5]))
    return {'changed': len(ids), 'state': state, 'by': by, 'at': at}


def check_review_id(payload, current):
    if current is None or ('review_id' in payload and
                           (type(payload['review_id']) is not int or payload['review_id'] != current)):
        raise StoreError(409, '这张卡的确认记录已变化，请刷新运价卡后重新试算')


def quote(connection, number, payload):
    row = load_book(connection, number)
    card_id = text(payload.get('card'), '运价卡', 200)
    shipment = payload.get('shipment')
    if not isinstance(shipment, dict):
        raise StoreError(400, 'shipment 应为对象')
    reviews = states(connection, number)
    if card_id not in reviews:
        raise StoreError(404, '运价簿里没有这张卡')
    if reviews[card_id]['state'] != 'confirmed':
        raise StoreError(409, '这张卡还没有确认，不能试算')
    review_id = reviews[card_id]['review_id']
    check_review_id(payload, review_id)
    day = payload.get('date') or dt.date.today().isoformat()
    try:
        dt.date.fromisoformat(day)
    except (TypeError, ValueError):
        raise StoreError(400, 'date 应为 YYYY-MM-DD')
    try:
        result = rate_model.calculate(book_for_pricing(row, reviews), card_id, shipment, day)
        return {**result, 'review_id': review_id}
    except (ValueError, KeyError) as error:
        raise StoreError(400, f'货物信息有误：{error}')


def priced(result):
    """What the rate store priced, to tell whether the rates changed between preview and export."""
    return {'status': result.get('status'), 'lines': [[l['name'], l['amount'], l['currency']] for l in result.get('lines') or []],
            'pending': [p['name'] for p in result.get('pending_lines') or []]}


def require_current_sheet(sheet, today):
    """Internal prices can be replayed on any day. A customer document must be current."""
    if today < dt.date.fromisoformat(sheet['issued']):
        raise StoreError(409, '尚未到报价日，请按今天的日期重新试算并预览')
    if today > dt.date.fromisoformat(sheet['valid_until']):
        raise StoreError(409, '报价单已过期，请重新试算并预览')


def checked_preview(connection, row, request, payload, at):
    """Approval, printing and Excel all validate the same stored preview."""
    number = row['book']
    built = json.loads(row['body_json'])
    require_current_sheet(built['sheet'], dt.datetime.fromisoformat(at).date())
    quote_sheet.require_exportable(built['sheet'], saved=True)
    if 'review_id' not in request:
        # Older previews lack an event id. If a return is in the same second we cannot establish order.
        returned = connection.execute(
            "SELECT at FROM events WHERE book = ? AND card_id = ? AND action = 'return' ORDER BY id DESC LIMIT 1",
            (number, row['card_id'])).fetchone()
        if returned and dt.datetime.fromisoformat(returned['at']) >= dt.datetime.fromisoformat(row['created_at']):
            raise StoreError(409, '预览后运价卡已被退回，请用已确认的运价重新预览')
    try:
        result = quote(connection, number, request)
    except StoreError:
        raise StoreError(409, '预览后运价或货物信息失效，请重新试算并重新预览')
    check_review_id(payload, result['review_id'])
    if priced(result) != json.loads(row['priced_json']):
        raise StoreError(409, '预览之后运价有变化，请重新预览')
    quote_sheet.require_freight(result)
    return built


def export_quote_sheet(connection, number, payload):
    """One final decision per preview. Never accept approval flags from an export request."""
    sheet_number = payload.get('export')
    if not isinstance(sheet_number, str) or not sheet_number.strip():
        raise StoreError(400, '报价单号无效')
    decide = 'decision' in payload
    if decide:
        action = payload['decision']
        if action not in ('approve', 'reject') or payload.get('validate_only') is True:
            raise StoreError(400, '请单独提交批准或拒绝决定')
        by = text(payload.get('by'), '确认人', 64)
    with connection:
        # Check and record a decision under one lock. Exports need only a consistent read.
        connection.execute('BEGIN IMMEDIATE' if decide else 'BEGIN')
        row = connection.execute('SELECT * FROM quote_sheets WHERE number = ? AND book = ?', (sheet_number, number)).fetchone()
        if not row:
            raise StoreError(404, '没有这张报价单，请重新预览')
        shipment_flow.check_current_quote(connection, sheet_number, payload.get('by'))
        request = json.loads(row['request_json'])
        at = now()
        if request.get('require_decision'):
            previous = connection.execute('SELECT decision, by, at FROM quote_sheet_decisions WHERE number = ?',
                                          (sheet_number,)).fetchone()
            if decide:
                if previous and previous['decision'] != action:
                    raise StoreError(409, '这张报价单已有最终决定，不能更改，请重新预览')
                if action == 'approve':
                    checked_preview(connection, row, request, payload, at)
                if previous:
                    return dict(previous)
                connection.execute('INSERT INTO quote_sheet_decisions (number, decision, by, at) VALUES (?, ?, ?, ?)',
                                   (sheet_number, action, by, at))
                return {'decision': action, 'by': by, 'at': at}
            if not previous:
                raise StoreError(409, '报价单尚未人工批准，不能打印或导出')
            if previous['decision'] != 'approve':
                raise StoreError(409, '报价单已拒绝，不能打印或导出，请重新预览')
        elif decide:
            raise StoreError(409, '这张旧报价单未启用人工确认，请重新预览')
        built = checked_preview(connection, row, request, payload, at)
    # Release the read transaction before building the workbook.
    if payload.get('validate_only') is not True:
        built['xlsx'] = base64.b64encode(quote_sheet.to_xlsx(built['sheet'])).decode('ascii')
    return built


def make_quote_sheet(connection, number, payload):
    """Price the shipment again on a confirmed card, build the customer quote sheet (quote_sheet.py) and save it."""
    if payload.get('export') is not None or payload.get('validate_only') is True or 'decision' in payload:
        return export_quote_sheet(connection, number, payload)
    if not isinstance(payload.get('require_decision', False), bool):
        raise StoreError(400, 'require_decision 应为布尔值')
    # A return/reconfirmation cannot slip between the price check and saving its review history.
    connection.execute('BEGIN IMMEDIATE')
    created_at = now()
    today = dt.datetime.fromisoformat(created_at).date()
    day = payload.get('date') or today.isoformat()
    result = quote(connection, number, {**payload, 'date': day})
    card_id = result['card']
    source = load_book(connection, number)
    card = next(c for c in json.loads(source['book_json'])['cards'] if c['id'] == card_id)
    facts = {'book': number, 'card': card_id, 'country': card['destination']['country'],
             'needs_postcode': bool(card['destination'].get('zone_map')),
             'mode_label': MODES.get(card.get('mode'), card.get('mode')), 'transit': (card.get('transit') or {}).get('text'),
             'validity': card.get('validity') or {}}
    by = text(payload['by'], '报价人', 64) if payload.get('by') else ''
    built = quote_sheet.build(facts, result, payload.get('sheet'), by, day, payload['shipment'])
    # A demo file may leave the UI. The source controls this permanent disclosure.
    if any(source[key].upper().startswith(('SYN-', 'DEMO-')) for key in ('book_id', 'template')):
        built['sheet']['notice'] = '合成演示 · 非正式报价'
    require_current_sheet(built['sheet'], today)
    request = {'card': card_id, 'shipment': payload['shipment'], 'date': day,
               'review_id': result['review_id'], 'require_decision': payload.get('require_decision', False)}
    for _ in range(5):
        try:
            connection.execute('INSERT INTO quote_sheets VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                               (built['sheet']['number'], number, card_id, created_at, by, json.dumps(request, ensure_ascii=False),
                                json.dumps(priced(result), ensure_ascii=False), json.dumps(built, ensure_ascii=False)))
        except sqlite3.IntegrityError:  # the same random number on the same day: draw another
            built['sheet']['number'] = built['sheet']['number'][:-6] + quote_sheet.secrets.token_hex(3).upper()
            continue
        if 'flow' in payload:
            if not by or not request['require_decision']:
                raise StoreError(400, '同票报价必须登录并启用人工审批')
            built['flow'] = shipment_flow.link_quote(connection, payload['flow'], by, built['sheet']['number'], result)
        connection.commit()
        return built
    raise StoreError(500, '报价单号重复，请重试')


MODES = {'express': '快递', 'air': '空运', 'sea': '海运', 'truck': '卡派', 'rail': '铁路', 'other': '其他'}


def confirmed_cards(connection):
    """Every confirmed card across all books, newest book first, without prices."""
    for row in connection.execute('SELECT * FROM books ORDER BY id DESC'):
        reviews = states(connection, row['id'])
        for card in json.loads(row['book_json'])['cards']:
            if reviews[card['id']]['state'] != 'confirmed':
                continue
            yield {'book': row['id'], 'file': row['file'], 'card': card['id'], 'name': card.get('name'),
                   'review_id': reviews[card['id']]['review_id'],
                   'country': card['destination']['country'], 'mode': card.get('mode'),
                   'mode_label': MODES.get(card.get('mode'), card.get('mode')),
                   'categories': card.get('categories') or [], 'transit': (card.get('transit') or {}).get('text'),
                   'validity': card.get('validity') or {}, 'needs_postcode': bool(card['destination'].get('zone_map'))}


def routes(connection):
    """Which destination / mode pairs the confirmed cards cover, with their goods categories."""
    seen = {}
    for card in confirmed_cards(connection):
        key = (card['country'], card['mode'])
        entry = seen.setdefault(key, {'country': card['country'], 'mode': card['mode'], 'mode_label': card['mode_label'],
                                      'categories': [], 'cards': 0, 'requires_postcode': True})
        entry['cards'] += 1
        entry['requires_postcode'] &= card['needs_postcode']
        for category in card['categories']:
            if category not in entry['categories']:
                entry['categories'].append(category)
    return {'routes': list(seen.values())}


def match(connection, payload):
    """Confirmed cards for one destination, optionally narrowed by mode and goods category."""
    country = text(payload.get('destination_country'), '目的国', 40)
    mode = payload.get('mode') or None
    category = payload.get('category') or None
    if mode is not None and mode not in MODES:
        raise StoreError(400, 'mode 应为 ' + ' / '.join(MODES))
    if category is not None:
        category = text(category, '货类', 40)
    try:
        day = dt.date.fromisoformat(payload['date']) if payload.get('date') else dt.date.today()
    except (TypeError, ValueError):
        raise StoreError(400, 'date 应为 YYYY-MM-DD')
    cards = [c for c in confirmed_cards(connection) if c['country'] == country
             and (mode is None or c['mode'] == mode) and (category is None or category in c['categories'])]
    for card in cards:
        # Whether the card applies on the quote day, from the dates on the sheet; no prices involved.
        card['validity_state'] = rate_model.validity_state(card['validity'], day)
    return {'cards': cards, 'date': day.isoformat()}


def order_block(connection, row, at):
    try:
        built = checked_preview(connection, row, json.loads(row['request_json']), {}, at)
    except (StoreError, quote_sheet.SheetError) as error:
        return error.message
    if built['sheet'].get('extra'):
        return '报价还有待核费用，请核实并重新报价后再下单'
    return None


def handle(request, path=None):
    """One JSON request from the workbench server → (status, body)."""
    try:
        if not isinstance(request, dict):
            raise StoreError(400, '请求应为 JSON 对象')
        op = request.get('op')
        connection = connect(path)
        try:
            if op in ('show', 'routes', 'match', 'quote'):
                connection.execute('BEGIN')  # read card states and confirmation events in the same snapshot
            if op in ('shipment_open', 'shipment_result', 'shipments', 'shipment_order'):
                actor = text(request.get('by'), '操作人', 64)
                if op == 'shipment_open':
                    return 200, shipment_flow.open_inquiry(connection, request.get('flow'), actor, now())
                if op == 'shipment_result':
                    return 200, shipment_flow.finish(connection, request, actor, now())
                if op == 'shipment_order':
                    return 200, shipment_flow.create_order(connection, request, actor, now, order_block)
                return 200, shipment_flow.read(connection, request, actor, now, order_block)
            if op == 'list':
                return 200, {'books': list_books(connection), 'database': str(db_path(path))}
            if op == 'routes':
                return 200, routes(connection)
            if op == 'match':
                return 200, match(connection, request)
            number = request.get('book')
            if not isinstance(number, int) or isinstance(number, bool):
                raise StoreError(400, 'book 应为运价簿编号')
            if op == 'show':
                return 200, show_book(connection, number)
            if op == 'review':
                return 200, review(connection, number, request)
            if op == 'quote':
                return 200, quote(connection, number, request)
            if op == 'quote_sheet':
                return 200, make_quote_sheet(connection, number, request)
            raise StoreError(400, '未知操作')
        finally:
            connection.close()
    except (StoreError, quote_sheet.SheetError, shipment_flow.FlowError) as error:
        return error.status, {'error': error.message}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest='command', required=True)
    imp = sub.add_parser('import', help='按模板导入报价表，存入本机运价库（全部待确认）')
    imp.add_argument('quotes')
    imp.add_argument('template')
    imp.add_argument('--db')
    imp.add_argument('--report')
    api = sub.add_parser('api', help='从标准输入读一个 JSON 请求（工作台后端使用）')
    api.add_argument('--db')
    args = parser.parse_args(argv)
    if args.command == 'api':
        status, body = handle(json.loads(sys.stdin.read() or 'null'), args.db)
        print(json.dumps({'http_status': status, 'body': body}, ensure_ascii=False))
        return 0
    template = json.loads(Path(args.template).read_text(encoding='utf-8'))
    try:
        book, report = import_rates.import_workbook(args.quotes, template)
    except import_rates.TemplateError as error:
        print(f'模板有问题：\n{error}', file=sys.stderr)
        return 2
    if args.report:
        Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    if book is None:
        print(json.dumps({'issues': report['issues'], 'model_problems': report['model_problems']}, ensure_ascii=False, indent=2))
        print('有问题未解决，没有存入运价库。', file=sys.stderr)
        return 1
    connection = connect(args.db)
    try:
        number = add_book(connection, book, report)
    except StoreError as error:
        print(error.message, file=sys.stderr)
        return 1
    finally:
        connection.close()
    print(f'已存入运价簿 {number}：{len(book["cards"])} 张待确认卡；special {len(report.get("special") or [])} 格，'
          f'整行无价 {len(report.get("unpriced_rows") or [])} 行。数据库：{db_path(args.db)}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
