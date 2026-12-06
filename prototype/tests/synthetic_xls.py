"""Regenerate data/sample/rate-model/synthetic-quotes.xls, a legacy .xls quote sheet (invented numbers).

Only needed to rebuild the committed fixture; the tests read the file with xlrd.
Needs xlwt, which is not a project dependency:

  pip install xlwt==1.3.0
  python prototype/tests/synthetic_xls.py
"""
from pathlib import Path

import xlwt

TARGET = Path(__file__).resolve().parents[2] / 'data/sample/rate-model/synthetic-quotes.xls'


def build(path=TARGET):
    wb = xlwt.Workbook(encoding='utf-8')
    ws = wb.add_sheet('纵向重量段')
    rows = [
        ['合成快递价目（虚构数据，.xls）'],
        ['目的国', '重量段(kg)', '运费(元/kg)', '挂号费(元/票)', '时效'],
        [],
        ['德国', '0-5', 58, 18, '7-10 个工作日'],
        [None, '5~20kg', 52, 18, None],
        [None, '20-50', '49', 18, None],
        ['法国', '0-5', 60, 20, '8-12 个工作日'],
        [None, '5-20', 55, 20, None],
    ]
    for r, row in enumerate(rows):
        for c, value in enumerate(row):
            if value is not None:
                ws.write(r, c, value)
    wb.save(str(path))
    return path


if __name__ == '__main__':
    print(build())
