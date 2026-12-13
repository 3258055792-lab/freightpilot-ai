import base64
import io
import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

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
        clock = patch.object(rate_store, 'now', return_value=DAY + 'T12:00:00+08:00')
        self.clock = clock.start()
        self.addCleanup(clock.stop)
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

    def pending_sheet(self, **fields):
        status, preview = self.api(sheet=form(**fields), by='报价员甲', require_decision=True)
        self.assertEqual(status, 200)
        return preview['sheet']['number']

    def test_print_and_excel_require_a_persisted_decision_for_this_preview(self):
        self.confirm()
        number = self.pending_sheet()
        other = self.pending_sheet()
        for validate in (True, False):
            status, body = self.api(export=number, validate_only=validate, require_decision=False, approved=True)
            self.assertEqual(status, 409)
            self.assertNotIn('xlsx', body)
        status, approved = self.api(export=number, decision='approve', by='报价员甲')
        self.assertEqual(status, 200)
        self.assertEqual(approved, {'decision': 'approve', 'by': '报价员甲', 'at': self.clock.return_value})
        self.clock.return_value = DAY + 'T12:00:01+08:00'
        self.assertEqual(self.api(export=number, decision='approve', by='报价员甲'), (200, approved))
        self.assertEqual(self.api(export=number, decision='reject', by='报价员甲')[0], 409)
        self.assertEqual(self.api(export=other, validate_only=True)[0], 409)
        status, printed = self.api(export=number, validate_only=True)
        self.assertEqual(status, 200)
        self.assertNotIn('decision', printed['sheet'])
        self.assertNotIn('xlsx', printed)
        status, downloaded = self.api(export=number)
        self.assertEqual(status, 200)
        self.assertEqual(downloaded['sheet'], printed['sheet'])
        self.assertIn('xlsx', downloaded)

    def test_rejection_is_final_and_cannot_be_overridden_at_export(self):
        self.confirm()
        number = self.pending_sheet()
        status, rejected = self.api(export=number, decision='reject', by='报价员甲')
        self.assertEqual(status, 200)
        self.assertEqual(rejected['decision'], 'reject')
        self.assertEqual(self.api(export=number, decision='reject', by='报价员甲'), (200, rejected))
        self.assertEqual(self.api(export=number, decision='approve', by='报价员甲')[0], 409)
        for validate in (True, False):
            self.assertEqual(self.api(export=number, validate_only=validate, approved=True)[0], 409)

    def test_decision_needs_an_existing_preview_actor_and_action(self):
        self.confirm()
        number = self.pending_sheet()
        for invalid in (None, 'approved', ['approve'], False):
            self.assertEqual(self.api(export=number, decision=invalid, by='甲')[0], 400)
        self.assertEqual(self.api(export=number, decision='approve', by=' ')[0], 400)
        self.assertEqual(self.api(export=number, decision='approve', by='甲', validate_only=True)[0], 400)
        self.assertEqual(self.api(export=number, decision='approve', by='甲', book=999)[0], 404)
        self.assertEqual(self.api(sheet=form(), decision='approve', by='甲')[0], 400)
        self.assertEqual(self.api(sheet=form(), require_decision='true', by='甲')[0], 400)
        self.assertEqual(self.api(export=number, validate_only=True)[0], 409)
        _, plain = self.api(sheet=form())
        legacy = plain['sheet']['number']
        self.assertEqual(self.api(export=legacy, decision='reject', by='甲')[0], 409)
        self.assertEqual(self.api(export=legacy)[0], 200)

    def test_stale_sheets_cannot_be_approved_or_exported_but_can_be_rejected(self):
        self.confirm()
        for reason in ('review', 'expired'):
            with self.subTest(reason=reason):
                pending = self.pending_sheet(valid_until=DAY)
                allowed = self.pending_sheet(valid_until=DAY)
                self.assertEqual(self.api(export=allowed, decision='approve', by='报价员甲')[0], 200)
                if reason == 'review':
                    self.assertEqual(self.api(op='review', action='return', cards=['EXP-德国'], by='甲', note='待核')[0], 200)
                    self.confirm()
                else:
                    self.clock.return_value = '2026-12-11T00:00:00+08:00'
                self.assertEqual(self.api(export=pending, decision='approve', by='报价员甲')[0], 409)
                self.assertEqual(self.api(export=pending, decision='reject', by='报价员甲')[0], 200)
                self.assertEqual(self.api(export=allowed, decision='approve', by='报价员甲')[0], 409)
                self.assertEqual(self.api(export=allowed, validate_only=True)[0], 409)
                self.assertEqual(self.api(export=allowed)[0], 409)

    def test_concurrent_decisions_leave_one_immutable_receipt(self):
        self.confirm()
        number = self.pending_sheet()
        barrier = threading.Barrier(8)

        def submit(action):
            barrier.wait(timeout=10)
            return self.api(export=number, decision=action, by='报价员甲')

        actions = ['approve', 'reject'] * 4
        with ThreadPoolExecutor(max_workers=8) as pool:
            replies = list(pool.map(submit, actions))
        conn = rate_store.connect(self.db)
        self.addCleanup(conn.close)
        records = conn.execute('SELECT decision, by, at FROM quote_sheet_decisions WHERE number = ?', (number,)).fetchall()
        with self.assertRaises(sqlite3.IntegrityError), conn:
            conn.execute("UPDATE quote_sheet_decisions SET by = '乙' WHERE number = ?", (number,))
        with self.assertRaises(sqlite3.IntegrityError), conn:
            conn.execute('DELETE FROM quote_sheet_decisions WHERE number = ?', (number,))
        self.assertEqual(len(records), 1)
        winner = dict(records[0])
        for action, (status, body) in zip(actions, replies):
            if action == winner['decision']:
                self.assertEqual((status, body), (200, winner))
            else:
                self.assertEqual(status, 409)
        self.assertEqual(self.api(export=number, validate_only=True)[0], 200 if winner['decision'] == 'approve' else 409)

    def test_only_confirmed_cards_become_quote_sheets(self):
        status, body = self.api(sheet=form())
        self.assertEqual(status, 409)
        self.assertIn('还没有确认', body['error'])

    def test_manual_freight_is_not_an_optional_extra(self):
        card = 'AIR-美国-纺织'
        self.assertEqual(self.api(op='review', action='confirm', cards=[card], by='核对人甲')[0], 200)
        shipment = dict(destination_country='美国', category='纺织', weight_kg='50', volume_m3='0.1')
        _, result = self.api(op='quote', card=card, shipment=shipment)
        self.assertEqual(result['pending_lines'][0]['kind'], 'freight')
        status, body = self.api(card=card, shipment=shipment, sheet=form(accept_pending=True))
        self.assertEqual(status, 409)
        self.assertIn('运费', body['error'])
        self.assertNotIn('sheet', body)
        shipment['weight_kg'] = '100'
        self.assertEqual(self.api(card=card, shipment=shipment, sheet=form())[0], 200)

    def test_only_current_sheets_can_be_created_printed_or_exported(self):
        self.confirm()
        self.assertEqual(self.api(date=None, sheet=form())[1]['sheet']['issued'], DAY)
        self.assertEqual(self.api(date='2026-12-11', sheet=form())[0], 409)
        status, preview = self.api(sheet=form(valid_until=DAY))
        self.assertEqual(status, 200)
        number = preview['sheet']['number']
        self.assertEqual(self.api(export=number, validate_only=True), (200, preview))
        self.assertEqual(self.api(validate_only=True, sheet=form())[0], 400)
        self.clock.return_value = '2026-12-11T00:00:00+08:00'
        for request in ({'sheet': form(valid_until=DAY)}, {'export': number}, {'export': number, 'validate_only': True}):
            with self.subTest(request=request):
                status, body = self.api(**request)
                self.assertEqual(status, 409)
                self.assertIn('已过期', body['error'])
                self.assertNotIn('xlsx', body)
        self.assertEqual(self.api(op='quote')[0], 200, 'historical internal pricing remains available')

    def test_return_and_reconfirmation_do_not_revive_an_old_sheet(self):
        self.confirm()
        _, preview = self.api(sheet=form())
        number = preview['sheet']['number']
        self.assertEqual(self.api(op='review', action='return', cards=['EXP-德国'], by='甲', note='待核')[0], 200)
        self.confirm()  # even if the return, reconfirmation and preview were all in the same second
        for validate in (True, False):
            self.assertEqual(self.api(export=number, validate_only=validate)[0], 409)
        _, refreshed = self.api(sheet=form())
        self.assertEqual(self.api(export=refreshed['sheet']['number'])[0], 200)

    def test_review_id_binds_match_pricing_preview_and_export_without_exposing_it(self):
        self.confirm()
        _, matches = self.api(op='match', destination_country='德国')
        review_id = matches['cards'][0]['review_id']
        self.assertIs(type(review_id), int)
        _, shown = self.api(op='show')
        card = next(c for c in shown['cards'] if c['id'] == 'EXP-德国')
        self.assertEqual(card['review']['review_id'], review_id)
        self.assertEqual(self.api(op='quote', review_id=review_id)[1]['review_id'], review_id)
        for invalid in (str(review_id), None, True, review_id + 1):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.api(op='quote', review_id=invalid)[0], 409)
                self.assertEqual(self.api(sheet=form(), review_id=invalid)[0], 409)

        self.assertEqual(self.api(op='review', action='return', cards=['EXP-德国'], by='甲', note='核对')[0], 200)
        self.confirm()
        self.assertEqual(self.api(op='quote', review_id=review_id)[0], 409)
        self.assertEqual(self.api(sheet=form(), review_id=review_id)[0], 409)
        new_id = self.api(op='quote')[1]['review_id']
        self.assertGreater(new_id, review_id)
        status, preview = self.api(sheet=form(), review_id=new_id)
        self.assertEqual(status, 200)
        self.assertNotIn('review_id', json.dumps(preview))
        number = preview['sheet']['number']
        self.assertEqual(self.api(export=number, review_id=review_id)[0], 409)
        self.assertEqual(self.api(export=number, review_id=new_id, validate_only=True), (200, preview))
        self.assertEqual(self.api(export=number)[0], 200)

    def test_existing_preview_without_event_id_stays_valid_until_the_card_is_returned(self):
        self.confirm()
        _, preview = self.api(sheet=form())
        number = preview['sheet']['number']
        legacy = {'card': 'EXP-德国', 'shipment': SHIPMENT, 'date': DAY}
        conn = rate_store.connect(self.db)
        with conn:
            conn.execute('UPDATE quote_sheets SET request_json = ? WHERE number = ?', (json.dumps(legacy), number))
        conn.close()
        self.assertEqual(self.api(export=number, validate_only=True), (200, preview))
        self.assertEqual(self.api(op='review', action='return', cards=['EXP-德国'], by='甲', note='待核')[0], 200)
        self.confirm()
        self.assertEqual(self.api(export=number)[0], 409)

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

    def test_synthetic_source_notice_survives_export_without_a_user_note(self):
        self.confirm()
        for prefix in ('SYN-', 'DEMO-', 'OTHER-'):
            with closing(sqlite3.connect(self.db)) as db, db:
                db.execute('UPDATE books SET book_id=?, template=? WHERE id=?',
                           (prefix+'EXAMPLE', 'TEMPLATE', self.number))
            status, preview = self.api(sheet=form(note=''))
            self.assertEqual(status, 200)
            expected = '合成演示 · 非正式报价' if prefix != 'OTHER-' else None
            self.assertEqual(preview['sheet'].get('notice'), expected)
            _, exported = self.api(export=preview['sheet']['number'])
            ws = load_workbook(io.BytesIO(base64.b64decode(exported['xlsx']))).active
            self.assertEqual(ws['A2'].value, expected or '报价单 Quotation')

    def test_excel_preserves_text_even_when_it_looks_like_a_formula_or_error(self):
        self.confirm()
        _, preview = self.api(sheet=form(customer='=1+2', note='#N/A'))
        _, body = self.api(export=preview['sheet']['number'])
        ws = load_workbook(io.BytesIO(base64.b64decode(body['xlsx']))).active
        for label, expected in [('客户', '=1+2'), ('备注', '#N/A')]:
            cell = next(row[1] for row in ws.iter_rows() if row[0].value == label)
            self.assertEqual((cell.value, cell.data_type), (expected, 's'))

    def test_excel_print_layout_repeats_notice_and_wraps_long_approved_text(self):
        self.confirm()
        note, term = '到仓前联系' * 100, '请核对货物' * 60
        number = self.pending_sheet(company='合成货代有限公司', terms=[term], note=note)
        self.assertEqual(self.api(export=number, decision='approve', by='报价员甲')[0], 200)
        status, body = self.api(export=number)
        self.assertEqual(status, 200)
        ws = load_workbook(io.BytesIO(base64.b64decode(body['xlsx']))).active
        self.assertEqual([ws['A1'].value, ws['A2'].value, ws['B3'].value],
                         ['合成货代有限公司', '合成演示 · 非正式报价', number])
        self.assertEqual(str(ws.print_title_rows).replace('$', ''), '1:3')
        self.assertEqual(str(ws.page_setup.paperSize), ws.PAPERSIZE_A4)
        self.assertTrue(ws.sheet_properties.pageSetUpPr.fitToPage)
        self.assertEqual((ws.page_setup.fitToWidth, ws.page_setup.fitToHeight), (1, 0))
        self.assertIn(f'$A$1:$C${ws.max_row}', str(ws.print_area))
        self.assertFalse(ws.sheet_view.showGridLines)
        self.assertTrue(ws['A2'].font.bold)
        self.assertNotEqual(ws['A2'].fill.fgColor.rgb, ws['A1'].fill.fgColor.rgb)
        for text in (note, '1. ' + term):
            cell = next(c for row in ws for c in row if c.value == text)
            self.assertTrue(cell.alignment.wrap_text)
            self.assertIn(f'{cell.coordinate}:C{cell.row}', {str(r) for r in ws.merged_cells.ranges})
            self.assertGreater(ws.row_dimensions[cell.row].height, ws.row_dimensions[3].height)
            self.assertLessEqual(ws.row_dimensions[cell.row].height, 409)

    def test_zoned_price_preserves_its_postcode_in_preview_print_and_excel(self):
        self.assertEqual(self.api(op='review', action='confirm', cards=['BR', 'TRUCK'], by='核对人甲')[0], 200)
        for card, country, postcode, totals in (
            ('BR', '巴西', '01000-000', {'BRL': '15.90'}), ('BR', '巴西', '22000-000', {'BRL': '18.30'}),
            ('TRUCK', '美国', '01001', {'USD': '18.00'}), ('TRUCK', '美国', '90210', {'USD': '26.00'}),
        ):
            with self.subTest(postcode=postcode):
                shipment = dict(destination_country=country, category='普货', weight_kg='1', postcode=postcode)
                status, preview = self.api(card=card, shipment=shipment, sheet=form(confirm_validity=True, markup_percent='0'),
                                           by='报价员甲', require_decision=True)
                self.assertEqual(status, 200)
                sheet = preview['sheet']
                self.assertEqual(sheet['totals'], totals)
                self.assertEqual(sheet['cargo']['postcode'], postcode)
                number = sheet['number']
                self.assertEqual(self.api(export=number)[0], 409)
                self.assertEqual(self.api(export=number, decision='approve', by='报价员甲')[0], 200)
                self.assertEqual(self.api(export=number, validate_only=True), (200, preview))
                status, body = self.api(export=number, shipment={**shipment, 'postcode': '99999'})
                self.assertEqual(status, 200)
                self.assertEqual(body['sheet'], sheet)
                ws = load_workbook(io.BytesIO(base64.b64decode(body['xlsx']))).active
                cell = next(row[1] for row in ws.iter_rows() if row[0].value == '收件邮编')
                self.assertEqual((cell.value, cell.data_type), (postcode, 's'))

    def test_unrelated_postcode_stays_off_a_flat_rate_sheet(self):
        self.confirm()
        status, preview = self.api(shipment={**SHIPMENT, 'postcode': '01001'}, sheet=form())
        self.assertEqual(status, 200)
        self.assertNotIn('postcode', preview['sheet']['cargo'])
        _, body = self.api(export=preview['sheet']['number'])
        self.assertNotIn('01001', self.xlsx_text(body))

    def test_unexportable_pasted_text_is_caught_before_saving_a_preview(self):
        self.confirm()
        for fields, label in [({'note': '货到\v联系'}, '备注'), ({'customer': '甲\x00公司'}, '客户名称'),
                              ({'terms': ['含税', '合成\f样例']}, '条款'), ({'company': '甲\uffff公司'}, '报价方抬头')]:
            with self.subTest(field=label):
                status, body = self.api(sheet=form(**fields), require_decision=True)
                self.assertEqual(status, 400)
                self.assertIn(label, body['error'])
                self.assertIn('Excel', body['error'])
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM quote_sheets').fetchone()[0], 0)
        note = '货到\n联系\t客户'
        number = self.pending_sheet(note=note)
        self.assertEqual(self.api(export=number, decision='approve', by='报价员甲')[0], 200)
        self.assertIn(note, self.xlsx_text(self.api(export=number)[1]))

    def test_legacy_unexportable_text_requires_a_new_preview_not_a_silent_rewrite(self):
        self.confirm()
        with patch.object(quote_sheet, 'require_exportable'):
            pending = self.pending_sheet(note='旧单\v待改')
            approved = self.pending_sheet(note='旧单\v待改')
            self.assertEqual(self.api(export=approved, decision='approve', by='报价员甲')[0], 200)
        for request in ({'export': pending, 'decision': 'approve', 'by': '报价员甲'},
                        {'export': approved, 'validate_only': True}, {'export': approved}):
            status, body = self.api(**request)
            self.assertEqual(status, 409)
            self.assertIn('重新预览', body['error'])
            self.assertNotIn('xlsx', body)
        self.assertEqual(self.api(export=pending, decision='reject', by='报价员甲')[0], 200)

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

    def test_excel_keeps_numeric_amounts_and_highlights_each_currency_total(self):
        sheet = quote_sheet.build(self.CARD, self.RESULT, form(markup_percent='12.5'), '', DAY, {})['sheet']
        ws = load_workbook(io.BytesIO(quote_sheet.to_xlsx(sheet))).active
        amounts = [(a, b, c) for a, b, c in ws if b.data_type == 'n' and b.value is not None]
        self.assertEqual([(a.value, b.value, c.value) for a, b, c in amounts],
                         [('运费', 112.51, 'EUR'), ('燃油', 0.11, 'EUR'), ('报关费', 56.25, 'CNY'),
                          ('合计', 56.25, 'CNY'), ('合计', 112.62, 'EUR')])
        for a, b, c in amounts:
            self.assertEqual(b.number_format, '#,##0.00')
            self.assertEqual(b.alignment.horizontal, 'right')
            if a.value == '合计':
                self.assertTrue(all(cell.font.bold for cell in (a, b, c)))
                self.assertNotEqual(b.fill.fgColor.rgb, amounts[0][1].fill.fgColor.rgb)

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
