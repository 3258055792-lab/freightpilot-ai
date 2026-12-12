"""本机运价库核卡检查。只读静态库，不代表正式报价或上线放行。"""
import argparse
import datetime as dt
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

if __name__ == '__main__':
    sys.dont_write_bytecode = True
import rate_model


SCOPE = {'empty': '空库', 'demo': '演示库', 'mixed': '混入演示数据', 'unmarked': '未见演示标识'}
NOTICE = '仅核对库内记录，不代表正式报价或上线放行。'


def _snapshot(path):
    # immutable ignores outstanding transactions. Refuse a live or uncheckpointed file.
    if not path.is_file() or any(Path(str(path) + s).exists() for s in ('-wal', '-shm', '-journal')):
        raise ValueError
    info = path.stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def inspect(db, today=None):
    path = Path(db).expanduser().resolve(strict=True)
    before = _snapshot(path)
    # rate_store.connect also creates/migrates tables, so never call it here.
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as connection:
        connection.execute('PRAGMA query_only = ON')
        connection.execute('PRAGMA temp_store = MEMORY')
        connection.execute('PRAGMA trusted_schema = OFF')
        result = _summarize(connection, today or dt.date.today())
    if before != _snapshot(path):
        raise ValueError
    return result


def _summarize(connection, today):
    counts = dict(books=0, demo_books=0, cards=0, pending=0, returned=0, confirmed=0,
                  valid=0, expired=0, not_yet=0, unknown=0, confirmed_valid=0,
                  unpriced_rows=0, special_cells=0, manual_freight=0, invalid_books=0, invalid_cards=0)
    source = {}
    for number, book_id, template, raw, report_raw in connection.execute(
            'SELECT id, book_id, template, book_json, report_json FROM books'):
        book, report = json.loads(raw), json.loads(report_raw)
        header = book['book']
        counts['books'] += 1
        tags = (book_id, template, header['id'], header.get('template') or '')
        if any(tag.upper().startswith(('DEMO-', 'SYN-')) for tag in tags):
            counts['demo_books'] += 1
        if (tags[:2] != tags[2:] or rate_model.validate(book) or report.get('ok') is False
                or report.get('issues') or report.get('model_problems')):
            counts['invalid_books'] += 1
        for field, key in [('unpriced_rows', 'unpriced_rows'), ('special', 'special_cells')]:
            rows = report.get(field, [])
            if not isinstance(rows, list):
                raise ValueError
            counts[key] += len(rows)
        sets = {s['id']: s['charges'] for s in book.get('charge_sets', [])}
        for card in book['cards']:
            source[number, card['id']] = card.get('validity') or {}
            charges = card['charges'] + [c for name in card.get('charge_sets', []) for c in sets[name]]
            if any(c['kind'] == 'freight' and c['pricing']['type'] in rate_model.PENDING for c in charges):
                counts['manual_freight'] += 1

    # The imported JSON retains its original status. The mutable review table and latest
    # append-only review event determine whether a confirmation is credible today.
    events = {(book, card): (action, by, at) for book, card, action, by, at in connection.execute(
        "SELECT book, card_id, action, by, at FROM events WHERE action IN ('confirm','return') ORDER BY id")}
    for book, card, state, by, at, note in connection.execute('SELECT book, card_id, state, by, at, note FROM cards'):
        counts['cards'] += 1
        key = (book, card)
        validity = source.pop(key, None)
        if state in ('pending', 'returned', 'confirmed'):
            counts[state] += 1
        if validity is None:
            counts['invalid_cards'] += 1
            continue
        start, end = validity.get('from'), validity.get('until')
        try:
            if start and end and dt.date.fromisoformat(start) > dt.date.fromisoformat(end):
                raise ValueError
            period = rate_model.validity_state(validity, today)
        except (ValueError, TypeError):
            counts['invalid_cards'] += 1
            continue
        counts[period] += 1
        if state == 'pending':
            consistent = key not in events and by is None and at is None
        else:
            action = {'confirmed': 'confirm', 'returned': 'return'}.get(state)
            consistent = (action and by and by.strip() and at and events.get(key) == (action, by, at)
                          and (state != 'returned' or (note and note.strip())))
        if not consistent:
            counts['invalid_cards'] += 1
        elif state == 'confirmed' and period == 'valid':
            counts['confirmed_valid'] += 1
    counts['invalid_cards'] += len(source)  # missing review rows
    books, demos = counts['books'], counts['demo_books']
    scope = 'empty' if not books else 'unmarked' if not demos else 'demo' if demos == books else 'mixed'
    review = (not counts['cards'] or counts['cards'] != counts['confirmed_valid'] or
              any(counts[k] for k in ('demo_books', 'invalid_books', 'invalid_cards',
                                      'unpriced_rows', 'special_cells', 'manual_freight')))
    return dict(scope=scope, review_required=review, **counts, notice=NOTICE)


def _text(result):
    verdict = '需人工核对' if result['review_required'] else '本次汇总未见明显异常'
    return (verdict + ' · ' + SCOPE[result['scope']] + '\n' +
            '运价簿 {books} 本，其中有演示标识 {demo_books} 本\n'
            '运价卡 {cards} 张，待核 {pending}、已退回 {returned}、已确认 {confirmed}\n'
            '按本机今日计算，当期有效 {valid}（其中确认记录一致 {confirmed_valid}）、已过期 {expired}、'
            '未生效 {not_yet}、有效期不明 {unknown}\n'
            '导入报告中整行无价 {unpriced_rows} 行、特殊格（含单询或拒运）{special_cells} 格，'
            '运费含人工或按实核定 {manual_freight} 张\n'
            '异常运价簿 {invalid_books} 本、异常卡记录 {invalid_cards} 条\n{notice}'.format(**result))


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError  # argparse normally echoes the supplied path on a usage error


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    parser = _Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--db', action='append', required=True, help='指定一份已停止写入的本机运价库')
    parser.add_argument('--json', action='store_true', help='输出 JSON 汇总')
    try:
        args = parser.parse_args(argv)
        if len(args.db) != 1:
            raise ValueError
        result = inspect(args.db[0])
    except (OSError, sqlite3.Error, ValueError, TypeError, LookupError, AttributeError, RuntimeError, ArithmeticError):
        message = '无法安全核对。请用 --db 指定一个现有的完整运价库，确认工作台已停止写入后重试。'
        print(json.dumps({'error': message}, ensure_ascii=False) if '--json' in argv else message)
        return 2
    print(json.dumps(result, ensure_ascii=False) if args.json else _text(result))
    return int(result['review_required'])


if __name__ == '__main__':
    sys.exit(main())
