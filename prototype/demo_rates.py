"""Build the demo rate store used for the competition video (demo-v2). Every number is invented.

    python prototype/demo_rates.py [--db PATH] [--reset]

It writes a synthetic quote workbook (tests/synthetic_workbook.py) and imports it
three times, as three rate books from different sources:

1. 合成空运报价-上季.xlsx: air cards only; validity ended 15 days ago. Confirmed.
2. 合成报价-本季.xlsx: every sheet; valid for 120 days from today. The air and
   weight-band sheets are confirmed, the rest stay pending, so the rate review
   page has cards to review on camera.
3. 合成空运报价-代理B.xlsx: air cards only; the sheet gives no validity. Confirmed.

So an inquiry for 美国 · 空运 · 带电 finds three confirmed cards: one valid, one
whose validity is unknown (partial total only) and one expired (listed, not
selectable). Dates are relative to the day the script runs, so the demo keeps
working whenever it is rebuilt.

The demo store lives in ~/FreightPilot-demo by default and never touches the
real store in ~/FreightPilot-private.
"""
import argparse
import copy
import datetime as dt
import json
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE.parent / 'data' / 'sample' / 'rate-model' / 'import-template.json'
DEFAULT_DIR = Path('~/FreightPilot-demo').expanduser()
REVIEWER = '演示核对人'


def store(request, db):
    out = subprocess.run([sys.executable, str(HERE / 'rate_store.py'), 'api', '--db', str(db)],
                         input=json.dumps(request), capture_output=True, text=True, encoding='utf-8', check=True)
    answer = json.loads(out.stdout)
    if answer['http_status'] != 200:
        raise SystemExit(f'运价库返回 {answer["http_status"]}：{answer["body"]}')
    return answer['body']


def template(base, *, tid, book_id, name, blocks=None, validity):
    t = copy.deepcopy(base)
    t.update(id=tid, book_id=book_id, name=name)
    if blocks is not None:
        t['blocks'] = [b for b in t['blocks'] if b['id'] in blocks]
    for block in t['blocks']:
        block['card'].pop('validity', None)
        if validity:
            block['card']['validity'] = validity
    return t


def build(directory, db, today):
    sys.path.insert(0, str(HERE))
    from tests.synthetic_workbook import build as workbook

    directory.mkdir(parents=True, exist_ok=True)
    source = directory / 'synthetic.xlsx'
    workbook(source)
    base = json.loads(TEMPLATE.read_text(encoding='utf-8'))
    expired = (today - dt.timedelta(days=15)).isoformat()
    valid = (today + dt.timedelta(days=120)).isoformat()
    books = [
        ('合成空运报价-上季.xlsx', template(base, tid='DEMO-TPL-PREV', book_id='DEMO-AIR-PREV', name='演示：上季空运报价',
                                       blocks={'AIR'}, validity={'until': expired}), None),
        ('合成报价-本季.xlsx', template(base, tid='DEMO-TPL-CURR', book_id='DEMO-CURR', name='演示：本季报价',
                                     validity={'until': valid}), {'横向重量档', '纵向重量段'}),
        ('合成空运报价-代理B.xlsx', template(base, tid='DEMO-TPL-AGENT-B', book_id='DEMO-AIR-AGENT-B',
                                       name='演示：代理 B 空运报价（未写有效期）', blocks={'AIR'}, validity=None), None),
    ]
    for file, tpl, sheets in books:
        workbook_path = directory / file
        shutil.copyfile(source, workbook_path)
        template_path = directory / (tpl['id'] + '.json')
        template_path.write_text(json.dumps(tpl, ensure_ascii=False, indent=2), encoding='utf-8')
        subprocess.run([sys.executable, str(HERE / 'rate_store.py'), 'import', str(workbook_path), str(template_path),
                        '--db', str(db)], check=True, stdout=subprocess.DEVNULL)
        number = max(b['number'] for b in store({'op': 'list'}, db)['books'])
        cards = store({'op': 'show', 'book': number}, db)['cards']
        chosen = [c['id'] for c in cards if sheets is None or (c.get('import') or {}).get('sheet') in sheets]
        store({'op': 'review', 'book': number, 'action': 'confirm', 'cards': chosen, 'by': REVIEWER}, db)
        print(f'运价簿 {number}：{file}，{len(cards)} 张卡，已确认 {len(chosen)} 张')
    source.unlink()


def main(argv=None):
    parser = argparse.ArgumentParser(description='生成比赛演示用的合成运价库（全部数字虚构）')
    parser.add_argument('--db', help=f'演示运价库路径，默认 {DEFAULT_DIR / "rates.db"}')
    parser.add_argument('--reset', action='store_true', help='删除已有的演示运价库后重建')
    args = parser.parse_args(argv)
    db = Path(args.db).expanduser() if args.db else DEFAULT_DIR / 'rates.db'
    if 'FreightPilot-private' in db.resolve().parts:
        raise SystemExit('演示运价库不能放在 FreightPilot-private 里，那里是真实运价。')
    if db.exists():
        if not args.reset:
            print(f'演示运价库已存在：{db}。要重建请加 --reset。')
            return
        # Only the store and SQLite's own side files; other files that share the prefix stay.
        for suffix in ('', '-wal', '-shm', '-journal'):
            db.with_name(db.name + suffix).unlink(missing_ok=True)
    build(db.parent, db, dt.date.today())
    print(f'演示运价库：{db}')


if __name__ == '__main__':
    main()
