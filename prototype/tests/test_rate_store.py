import io
import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import rate_store
from import_rates import import_workbook
from tests.synthetic_workbook import build

TEMPLATE = Path(__file__).resolve().parents[2] / 'data/sample/rate-model/import-template.json'
DAY = '2026-12-10'


class RateStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = str(Path(self.tmp.name) / 'rates.db')
        self.xlsx = build(Path(self.tmp.name) / 'synthetic-quotes.xlsx')
        book, self.report = import_workbook(self.xlsx, json.loads(TEMPLATE.read_text(encoding='utf-8')))
        connection = rate_store.connect(self.db)
        self.number = rate_store.add_book(connection, book, self.report)
        self.book = book
        connection.close()

    def api(self, **request):
        return rate_store.handle(request, self.db)

    def test_imported_book_is_listed_with_every_card_pending(self):
        status, body = self.api(op='list')
        self.assertEqual(status, 200)
        entry = body['books'][0]
        self.assertEqual((entry['number'], entry['file'], entry['template']), (self.number, 'synthetic-quotes.xlsx', 'SYN-TPL-1'))
        self.assertEqual(entry['counts'], {'confirmed': 0, 'pending': len(self.book['cards']), 'returned': 0})
        self.assertEqual(entry['special'], len(self.report['special']))
        status, shown = self.api(op='show', book=self.number)
        self.assertEqual([c['id'] for c in shown['cards']], [c['id'] for c in self.book['cards']])
        self.assertEqual(shown['cards'][0]['import'], {'block': 'EXP', 'sheet': '纵向重量段', 'rows': '4-6'})
        self.assertEqual(shown['events'][0]['action'], 'import')

    def test_same_file_and_template_is_not_imported_twice(self):
        connection = rate_store.connect(self.db)
        with self.assertRaises(rate_store.StoreError) as caught:
            rate_store.add_book(connection, self.book, self.report)
        connection.close()
        self.assertEqual(caught.exception.status, 409)

    def test_batch_confirm_then_quote(self):
        shipment = {'destination_country': '德国', 'category': '普货', 'weight_kg': '12', 'volume_m3': '0.06'}
        status, body = self.api(op='quote', book=self.number, card='EXP-德国', shipment=shipment, date=DAY)
        self.assertEqual(status, 409)  # pending cards are never priced
        status, body = self.api(op='review', book=self.number, action='confirm', cards=['EXP-德国', 'EXP-法国'], by=' 核对人甲 ')
        self.assertEqual((status, body['changed'], body['by']), (200, 2, '核对人甲'))
        status, result = self.api(op='quote', book=self.number, card='EXP-德国', shipment=shipment, date=DAY)
        self.assertEqual((status, result['totals']), (200, {'CNY': '901.88'}))
        _, shown = self.api(op='show', book=self.number)
        review = {c['id']: c['review'] for c in shown['cards']}
        self.assertEqual(review['EXP-德国']['state'], 'confirmed')
        self.assertEqual(review['EXP2-英国']['state'], 'pending')
        self.assertEqual([e['action'] for e in shown['events'][:2]], ['confirm', 'confirm'])

    def test_return_needs_a_reason_and_blocks_quoting(self):
        status, body = self.api(op='review', book=self.number, action='return', cards=['TRUCK'], by='核对人甲')
        self.assertEqual(status, 400)
        self.assertIn('退回原因', body['error'])
        status, _ = self.api(op='review', book=self.number, action='return', cards=['TRUCK'], by='核对人甲', note='Z3 价格与原表不符')
        self.assertEqual(status, 200)
        status, body = self.api(op='quote', book=self.number, card='TRUCK',
                                shipment={'destination_country': '美国', 'category': '普货', 'weight_kg': '8', 'postcode': '30301'})
        self.assertEqual(status, 409)
        _, shown = self.api(op='show', book=self.number)
        truck = next(c for c in shown['cards'] if c['id'] == 'TRUCK')
        self.assertEqual((truck['review']['state'], truck['review']['note']), ('returned', 'Z3 价格与原表不符'))
        status, _ = self.api(op='review', book=self.number, action='return', cards=['TRUCK'], by='核对人甲', note='再退一次')
        self.assertEqual(status, 409)

    def test_a_bad_batch_changes_nothing(self):
        for request, code in [
            ({'action': 'confirm', 'cards': ['EXP-德国', '没有这张卡'], 'by': '甲'}, 404),
            ({'action': 'confirm', 'cards': ['EXP-德国', 'EXP-德国'], 'by': '甲'}, 400),
            ({'action': 'confirm', 'cards': ['EXP-德国'], 'by': '   '}, 400),
            ({'action': 'delete', 'cards': ['EXP-德国'], 'by': '甲'}, 400),
            ({'action': 'confirm', 'cards': [], 'by': '甲'}, 400),
        ]:
            status, _ = self.api(op='review', book=self.number, **request)
            self.assertEqual(status, code, request)
        _, shown = self.api(op='show', book=self.number)
        self.assertEqual({c['review']['state'] for c in shown['cards']}, {'pending'})
        self.assertEqual(self.api(op='show', book=999)[0], 404)
        self.assertEqual(self.api(op='show', book='1')[0], 400)
        self.assertEqual(self.api(op='nothing', book=self.number)[0], 400)

    def test_review_events_cannot_be_rewritten(self):
        self.api(op='review', book=self.number, action='confirm', cards=['EXP-德国'], by='甲')
        connection = sqlite3.connect(self.db)
        with self.assertRaises(sqlite3.DatabaseError):
            connection.execute("UPDATE events SET by = '乙'")
        with self.assertRaises(sqlite3.DatabaseError):
            connection.execute('DELETE FROM events')
        connection.close()

    def test_concurrent_review_records_each_transition_once(self):
        def submit(i):
            barrier.wait(timeout=10)
            return self.api(op='review', book=self.number, action=action, cards=['EXP-德国'],
                            by=f'核对人{i}', note='合成复核')[0]

        with ThreadPoolExecutor(max_workers=8) as pool:
            for action in ('confirm', 'return'):
                barrier = threading.Barrier(8)
                self.assertEqual(sorted(pool.map(submit, range(8))), [200] + [409] * 7)
        _, shown = self.api(op='show', book=self.number)
        self.assertEqual([e['action'] for e in shown['events']], ['return', 'confirm', 'import'])

    def test_failed_validation_does_not_leave_a_confirmed_card_or_event(self):
        with patch.object(rate_store.rate_model, 'validate', return_value=['合成校验错误']):
            status, _ = self.api(op='review', book=self.number, action='confirm', cards=['EXP-德国', 'EXP-法国'], by='甲')
        self.assertEqual(status, 500)
        _, shown = self.api(op='show', book=self.number)
        self.assertEqual({c['review']['state'] for c in shown['cards']}, {'pending'})
        self.assertEqual([e['action'] for e in shown['events']], ['import'])

    def test_command_line_import(self):
        db = str(Path(self.tmp.name) / 'cli.db')
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(rate_store.main(['import', str(self.xlsx), str(TEMPLATE), '--db', db]), 0)
            self.assertEqual(rate_store.main(['import', str(self.xlsx), str(TEMPLATE), '--db', db]), 1)
        status, body = rate_store.handle({'op': 'list'}, db)
        self.assertEqual(len(body['books']), 1)


    def test_routes_and_match_list_only_confirmed_cards_without_prices(self):
        status, body = self.api(op='routes')
        self.assertEqual((status, body), (200, {'routes': []}))
        self.api(op='review', book=self.number, action='confirm', cards=['AIR-美国-普货', 'AIR-美国-带电', 'EXP-德国'], by='核对人甲')
        _, body = self.api(op='routes')
        by_route = {(r['country'], r['mode']): r for r in body['routes']}
        self.assertEqual(set(by_route), {('美国', 'air'), ('德国', 'express')})
        self.assertEqual((by_route[('美国', 'air')]['categories'], by_route[('美国', 'air')]['cards']), (['普货', '带电'], 2))
        _, body = self.api(op='match', destination_country='美国', mode='air', category='带电')
        self.assertEqual([c['card'] for c in body['cards']], ['AIR-美国-带电'])
        card = body['cards'][0]
        self.assertEqual((card['book'], card['mode_label'], card['needs_postcode']), (self.number, '空运', False))
        self.assertNotIn('charges', card)
        self.assertNotIn('price', json.dumps(body))
        _, body = self.api(op='match', destination_country='美国')
        self.assertEqual({c['card'] for c in body['cards']}, {'AIR-美国-普货', 'AIR-美国-带电'})
        _, body = self.api(op='match', destination_country='美国', category='纺织')
        self.assertEqual(body['cards'], [])  # the textile card is still pending
        status, body = self.api(op='match', destination_country='美国', mode='boat')
        self.assertEqual(status, 400)
        status, body = self.api(op='match', destination_country='')
        self.assertEqual(status, 400)

if __name__ == '__main__':
    unittest.main()
