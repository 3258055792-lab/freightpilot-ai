import base64
import io
import json
import tempfile
import unittest
from pathlib import Path

from openpyxl import load_workbook

import quote_sheet
import rate_store
from import_rates import import_workbook
from tests.synthetic_workbook import build

TEMPLATE = Path(__file__).resolve().parents[2] / 'data/sample/rate-model/import-template.json'
DAY = '2026-12-10'
SHIPMENT = {'destination_country': '德国', 'category': '普货', 'weight_kg': '12', 'volume_m3': '0.06'}


def form(**extra):
    return {'customer': '合成客户甲', 'valid_until': '2026-12-17', 'markup_percent': '10', **extra}


class QuoteSheetStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = str(Path(self.tmp.name) / 'rates.db')
        xlsx = build(Path(self.tmp.name) / 'synthetic-quotes.xlsx')
        book, report = import_workbook(xlsx, json.loads(TEMPLATE.read_text(encoding='utf-8')))
        connection = rate_store.connect(self.db)
        self.number = rate_store.add_book(connection, book, report)
        connection.close()

    def api(self, **request):
        return rate_store.handle({'op': 'quote_sheet', 'book': self.number, 'card': 'EXP-德国', 'shipment': SHIPMENT,
                                  'date': DAY, **request}, self.db)

    def confirm(self):
        status, _ = rate_store.handle({'op': 'review', 'book': self.number, 'action': 'confirm', 'cards': ['EXP-德国'], 'by': '核对人甲'}, self.db)
        self.assertEqual(status, 200)

    def test_only_confirmed_cards_become_quote_sheets(self):
        status, body = self.api(sheet=form())
        self.assertEqual(status, 409)
        self.assertIn('还没有确认', body['error'])

    def test_markup_is_applied_per_line_and_cost_stays_internal(self):
        self.confirm()
        _, plain = rate_store.handle({'op': 'quote', 'book': self.number, 'card': 'EXP-德国', 'shipment': SHIPMENT, 'date': DAY}, self.db)
        status, body = self.api(sheet=form(), by='报价员甲')
        self.assertEqual(status, 200)
        sheet, internal = body['sheet'], body['internal']
        self.assertEqual(len(sheet['lines']), len(plain['lines']))
        for cost, line in zip(plain['lines'], sheet['lines']):
            expected = (quote_sheet.Decimal(cost['amount']) * quote_sheet.Decimal('1.10')).quantize(quote_sheet.CENT, rounding=quote_sheet.ROUND_HALF_UP)
            self.assertEqual(line, {'name': cost['name'], 'amount': format(expected, '.2f'), 'currency': cost['currency']})
        self.assertEqual(sheet['totals']['CNY'], format(sum(quote_sheet.Decimal(l['amount']) for l in sheet['lines']), '.2f'))
        self.assertEqual(internal['cost_totals'], plain['totals'])
        self.assertEqual(internal['markup_percent'], '10')
        self.assertEqual(sheet['prepared_by'], '报价员甲')
        self.assertRegex(sheet['number'], r'^Q20261210-[0-9A-F]{6}$')
        self.assertEqual(sheet['cargo'], {'weight_kg': '12', 'volume_m3': '0.06'})
        customer_part = json.dumps(sheet, ensure_ascii=False)
        for secret in (plain['totals']['CNY'], 'sha256', 'source', 'detail', '10%'):
            self.assertNotIn(secret, customer_part)
        self.assertEqual(sheet['terms'], quote_sheet.DEFAULT_TERMS)

    def test_validity_is_bounded_by_the_card_and_the_quote_day(self):
        self.confirm()
        for valid_until, message in [('2026-12-09', '不能早于报价日'), ('2027-01-05', '运价本身的有效期'), ('', '有效期')]:
            status, body = self.api(sheet=form(valid_until=valid_until))
            self.assertEqual(status, 400, valid_until)
            self.assertIn(message, body['error'])
        self.assertEqual(self.api(sheet=form(valid_until='2026-12-31'))[0], 200)

    def test_bad_input_is_refused(self):
        self.confirm()
        for sheet, message in [(form(customer=' '), '客户名称'), (form(markup_percent='abc'), '数字'),
                               (form(markup_percent='-1'), '0 到'), (form(markup_percent='500'), '0 到'),
                               (form(terms='不是列表'), '列表'), (None, '对象')]:
            status, body = self.api(sheet=sheet)
            self.assertEqual(status, 400, sheet)
            self.assertIn(message, body['error'])

    def xlsx_text(self, body):
        ws = load_workbook(io.BytesIO(base64.b64decode(body['xlsx']))).active
        return [str(c.value) for row in ws.iter_rows() for c in row if c.value is not None]

    def test_excel_is_the_saved_preview_and_holds_the_customer_part_only(self):
        self.confirm()
        status, preview = self.api(sheet=form(company='合成货代有限公司', terms=['条款一']))
        self.assertEqual(status, 200)
        number = preview['sheet']['number']
        status, body = self.api(export=number, sheet=form(markup_percent='50', customer='别的客户'))
        self.assertEqual(status, 200)
        self.assertEqual(body['sheet'], preview['sheet'], 'the form sent with an export is ignored')
        cells = self.xlsx_text(body)
        text = '\n'.join(cells)
        for expected in ('合成货代有限公司', number, '合成客户甲', '1. 条款一'):
            self.assertIn(expected, text)
        self.assertNotIn('别的客户', text)
        amounts = [format(quote_sheet.Decimal(c), '.2f') for c in cells if c.replace('.', '', 1).isdigit()]
        self.assertEqual(amounts, [l['amount'] for l in preview['sheet']['lines']] + [preview['sheet']['totals']['CNY']])
        self.assertNotIn(preview['internal']['cost_totals']['CNY'], text)

    def test_export_is_refused_for_unknown_numbers_and_after_the_rates_change(self):
        self.confirm()
        self.assertEqual(self.api(export='Q20261210-000000')[0], 404)
        self.assertEqual(self.api(export=['x'])[0], 400)
        _, preview = self.api(sheet=form())
        self.assertEqual(self.api(export=preview['sheet']['number'], book=999)[0], 404)
        status, _ = rate_store.handle({'op': 'review', 'book': self.number, 'action': 'return', 'cards': ['EXP-德国'], 'by': '核对人甲', 'note': '价格有误'}, self.db)
        self.assertEqual(status, 200)
        status, body = self.api(export=preview['sheet']['number'])
        self.assertEqual(status, 409)
        self.assertIn('重新预览', body['error'])

    def test_the_page_cannot_choose_the_quote_number(self):
        self.confirm()
        _, first = self.api(sheet=form(number='Q20261210-AAAAAA'))
        _, second = self.api(sheet=form())
        self.assertNotEqual(first['sheet']['number'], 'Q20261210-AAAAAA')
        self.assertNotEqual(first['sheet']['number'], second['sheet']['number'])


class QuoteSheetRuleTests(unittest.TestCase):
    CARD = {'country': '德国', 'mode_label': '快递', 'validity': {'until': '2026-12-31'}}
    RESULT = {'status': 'ok', 'lines': [{'name': '运费', 'amount': '100.005', 'currency': 'EUR'},
                                         {'name': '燃油', 'amount': '0.10', 'currency': 'EUR'},
                                         {'name': '报关费', 'amount': '50.00', 'currency': 'CNY'}],
              'pending_lines': [], 'blocked': [], 'warnings': []}

    def test_rounding_is_per_line_and_currencies_stay_apart(self):
        built = quote_sheet.build(self.CARD, self.RESULT, form(markup_percent='12.5'), '', DAY, {})
        self.assertEqual([l['amount'] for l in built['sheet']['lines']], ['112.51', '0.11', '56.25'])
        self.assertEqual(built['sheet']['totals'], {'CNY': '56.25', 'EUR': '112.62'})

    def test_blocked_quotes_and_unacknowledged_gaps_are_refused(self):
        blocked = {**self.RESULT, 'status': 'blocked', 'blocked': [{'code': 'X', 'message': '城市不在表上'}]}
        with self.assertRaises(quote_sheet.SheetError) as caught:
            quote_sheet.build(self.CARD, blocked, form(), '', DAY, {})
        self.assertIn('城市不在表上', caught.exception.message)
        pending = {**self.RESULT, 'pending_lines': [{'name': '关税', 'kind': 'tax'}]}
        with self.assertRaises(quote_sheet.SheetError) as caught:
            quote_sheet.build(self.CARD, pending, form(), '', DAY, {})
        self.assertIn('关税', caught.exception.message)
        built = quote_sheet.build(self.CARD, pending, form(accept_pending=True), '', DAY, {})
        self.assertEqual(built['sheet']['extra'], [{'name': '关税'}])
        no_dates = {**self.CARD, 'validity': {}}
        with self.assertRaises(quote_sheet.SheetError):
            quote_sheet.build(no_dates, self.RESULT, form(), '', DAY, {})
        self.assertEqual(quote_sheet.build(no_dates, self.RESULT, form(confirm_validity=True), '', DAY, {})['sheet']['valid_until'], '2026-12-17')

    def test_validity_is_at_most_ninety_days(self):
        card = {**self.CARD, 'validity': {}}
        with self.assertRaises(quote_sheet.SheetError):
            quote_sheet.build(card, self.RESULT, form(valid_until='2027-03-11', confirm_validity=True), '', DAY, {})
        quote_sheet.build(card, self.RESULT, form(valid_until='2027-03-10', confirm_validity=True), '', DAY, {})


if __name__ == '__main__':
    unittest.main()
