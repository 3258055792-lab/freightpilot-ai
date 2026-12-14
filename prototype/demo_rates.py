"""Build the demo rate store used for the competition video (demo-v2). Every number is invented.

    python prototype/demo_rates.py [--db PATH]

This generator only initializes an empty directory. To rebuild an existing
demo with a recoverable backup, use npm run workbench:demo -- --reset.

It writes a synthetic quote workbook (tests/synthetic_workbook.py) and imports it
three times. A fourth book reproduces the LCL card from the synthetic fixture.

1. 合成空运报价-上季.xlsx: air cards only; validity ended 15 days ago. Confirmed.
2. 合成报价-本季.xlsx: every sheet; valid for 120 days from today. The air and
   weight-band sheets are confirmed, the rest stay pending, so the rate review
   page has cards to review on camera.
3. 合成空运报价-代理B.xlsx: air cards only; the sheet gives no validity. Confirmed.
4. 合成宁波桑托斯拼箱.xlsx: the L3 ocean card from the project's synthetic book.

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
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE.parent / 'data' / 'sample' / 'rate-model' / 'import-template.json'
DEFAULT_DIR = Path('~/FreightPilot-demo').expanduser()
REVIEWER = '演示核对人'
RESET_HELP = ('请先退出演示工作台，确认 FREIGHT_DEMO_DIR 指向要重建的演示目录'
              '（默认 ~/FreightPilot-demo），再运行 npm run workbench:demo -- --reset。'
              '工作台会先核对演示库并备份原有记录。')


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


def _sea_book(directory, db, valid):
    """Materialize the source cells from the existing synthetic LCL fixture."""
    import openpyxl
    import rate_model
    import rate_store

    sample = HERE.parent / 'data' / 'sample' / 'rate-model' / 'synthetic-book.json'
    book = json.loads(sample.read_text(encoding='utf-8'))
    card = next(c for c in book['cards'] if c['id'] == 'L3-SEA-LCL-BR')
    card['validity'] = {'until': valid}
    book.update(cards=[card], charge_sets=[], zone_maps=[])
    path = directory / '合成宁波桑托斯拼箱.xlsx'
    freight, doc = card['charges']
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = freight['source']['sheet']
    ws['A1'] = '全为合成演示数据，非正式报价'
    ws['A2'] = '宁波 → Santos · 普货 · 最高 500 kg/m³ · 有效至 ' + valid
    ws.append([])
    ws.append(['航线', '时效', '货类', '最低 USD', '0–5 m³', '5–15 m³', '>15 m³', '文件费 CNY/票'])
    ws.append(['宁波 → Santos', card['transit']['text'], '普货', int(freight['minimum']),
               *(int(tier['rate']) for tier in freight['pricing']['tiers']), int(doc['pricing']['rate'])])
    ws['A7'] = '体积档按 USD/m³ 计价。5 和 15 归前一档。'
    wb.save(path)
    wb.close()
    book['book'].update(id='DEMO-SEA', template='DEMO-TPL-SEA', name='演示 · 宁波至桑托斯海运',
                        source={'file': path.name, 'kind': 'xlsx', 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
    problems = rate_model.validate(book)
    if problems:
        raise ValueError(problems)
    connection = rate_store.connect(db)
    try:
        number = rate_store.add_book(connection, book, {})
        rate_store.review(connection, number, {'cards': [card['id']], 'action': 'confirm', 'by': REVIEWER})
    finally:
        connection.close()
    print(f'运价簿 {number}：{path.name}，已确认 1 张')


def _write_demo_files(directory, today):
    """Generate only in the private staging directory allocated by build()."""
    sys.path.insert(0, str(HERE))
    from tests.synthetic_workbook import build as workbook

    db = directory / 'rates.db'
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

    _sea_book(directory, db, valid)


def check_location(db):
    for path in (db, db.resolve()):
        if any(p.casefold() in ('freightpilot-private', '.freightpilot') for p in path.parts):
            raise SystemExit('演示运价库不能放在 FreightPilot-private 或 .freightpilot 里。')
    if db.is_symlink() or db.parent.is_symlink():
        raise SystemExit('演示库和演示目录不能是链接。')


def require_empty(directory, staging=None):
    for entry in directory.iterdir():
        if entry == staging:
            continue
        if entry.name in ('.DS_Store', 'Thumbs.db') and not entry.is_symlink() and entry.is_file():
            continue
        raise SystemExit('请在专用空目录中生成演示库，以免覆盖已有工作簿或模板。')


def build(directory, db, today):
    """Never open an existing destination for writing, including the workbook and template files."""
    check_location(db)
    if directory != db.parent:
        raise SystemExit('演示运价库、工作簿和模板必须放在同一专用目录。')
    directory.mkdir(parents=True, exist_ok=True)
    require_empty(directory)
    with tempfile.TemporaryDirectory(prefix='.demo-build-', dir=directory) as tmp:
        staging = directory / Path(tmp).name  # Keep paths comparable for relative --db arguments.
        _write_demo_files(staging, today)
        files = [p for p in staging.iterdir() if p.name not in ('synthetic.xlsx', 'rates.db')]
        if db.name.casefold() in {p.name.casefold() for p in files}:
            raise SystemExit('演示运价库不能与工作簿或模板同名。')
        require_empty(directory, staging)
        # The workbench uses the database as its readiness marker. Publish it last.
        for source in files + [staging / 'rates.db']:
            target = db if source.name == 'rates.db' else directory / source.name
            with source.open('rb') as src, target.open('xb') as dst:
                shutil.copyfileobj(src, dst)


def main(argv=None):
    parser = argparse.ArgumentParser(description='生成比赛演示用的合成运价库（全部数字虚构）')
    parser.add_argument('--db', help=f'演示运价库路径，默认 {DEFAULT_DIR / "rates.db"}')
    parser.add_argument('--reset', action='store_true', help='已停用。' + RESET_HELP)
    args = parser.parse_args(argv)
    if args.reset:
        raise SystemExit('已停用直接重置，未改动任何文件。' + RESET_HELP)
    db = Path(args.db).expanduser() if args.db else DEFAULT_DIR / 'rates.db'
    check_location(db)
    if db.exists():
        print(f'目标已存在，未改动：{db}。' + RESET_HELP)
        return
    build(db.parent, db, dt.date.today())
    print(f'演示运价库：{db}')


if __name__ == '__main__':
    main()
