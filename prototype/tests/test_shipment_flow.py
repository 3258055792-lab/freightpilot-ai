"""Offline same-shipment invariants on a real SQLite store and synthetic rate card."""
import base64
import datetime as dt
import hashlib
import io
import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import openpyxl
import demo_rates
import rate_store


class ShipmentFlowTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.db = self.folder / 'rates.db'
        self.day = dt.date.today()
        demo_rates._sea_book(self.folder, self.db, (self.day + dt.timedelta(days=60)).isoformat())
        self.source = 'L3-SEA-LCL-BR'
        self.ref = self.request('shipment_open', flow={})

    def request(self, op, expected=200, **body):
        code, value = rate_store.handle({'op': op, 'by': '合成甲', **body}, self.db)
        if expected is None:
            return code
        self.assertEqual(code, expected, value)
        return value

    def preview(self, ref=None, expected=200, volume='3'):
        return self.request('quote_sheet', expected, book=1, card=self.source, require_decision=True,
                            flow=ref or self.ref, sheet={'customer': '合成客户', 'markup_percent': '10',
                                                        'valid_until': self.day.isoformat()},
                            shipment={'destination_country': '巴西', 'category': '普货', 'weight_kg': '400',
                                      'volume_m3': volume, 'pieces': 30})

    def decide(self, quote, expected=200, decision='approve'):
        return self.request('quote_sheet', expected, book=1, export=quote, decision=decision)

    def order(self, number, expected=200, **updates):
        data = {'id': self.ref['id'], 'number': number, 'confirmation': 'SIM-001', 'confirmed': True}
        return self.request('shipment_order', expected, **{**data, **updates})

    def detail(self):
        return self.request('shipments', id=self.ref['id'])

    def review_again(self):
        for action in ('return', 'confirm'):
            self.request('review', book=1, action=action, cards=[self.source], note='合成复核')

    def test_separate_approval_and_confirmation_with_customer_safe_export(self):
        preview = self.preview()
        number = preview['sheet']['number']
        self.assertNotIn('xlsx', preview)
        self.assertEqual(preview['sheet']['totals'], {'USD': '396.00', 'CNY': '38.50'})
        self.request('quote_sheet', 409, book=1, export=number, approved=True)
        self.order(number, 409)
        self.decide(number)
        for invalid in (False, 1, 'true', None):
            self.order(number, 400, confirmed=invalid)
        for invalid in ('', None, '  ', 'a' * 121):
            self.order(number, 400, confirmation=invalid)
        self.assertIsNone(self.detail()['order'])
        exported = self.request('quote_sheet', book=1, export=number)
        wb = openpyxl.load_workbook(io.BytesIO(base64.b64decode(exported['xlsx'])), read_only=True)
        try:
            view = str(list(wb.active.values))
            self.assertIn(number, view)
            for private in (self.ref['id'], self.source, '合成-体积档', 'SHA-256'):
                self.assertNotIn(private, view)
        finally:
            wb.close()
        order = self.order(number)
        self.assertEqual(self.order(number), order)
        self.order(number, 409, confirmation='SIM-002')
        self.request('shipment_open', 409, flow=preview['flow'])
        self.preview(preview['flow'], 409)
        self.assertEqual(self.detail()['order'], order)

    def test_revision_invalidates_decisions_even_before_next_preview(self):
        a = self.preview()['flow']
        self.decide(a['number'])
        b = self.request('shipment_open', flow=a)
        self.assertEqual((b['id'], b['revision'], b['number']), (a['id'], 2, None))
        self.order(a['number'], 409)
        self.request('quote_sheet', 409, book=1, export=a['number'])
        self.preview(a, 409)
        self.request('shipment_open', 409, flow=a)
        b = self.preview(b, volume='5')['flow']
        self.decide(b['number'], decision='reject')
        self.decide(b['number'], 409)
        self.order(b['number'], 409)
        c = self.preview(b, volume='6')['flow']
        self.decide(c['number'])
        self.order(b['number'], 409)
        self.order(c['number'])
        result = self.detail()
        self.assertEqual([q['number'] for q in result['quotes']], [c['number'], b['number'], a['number']])
        self.assertEqual(result['quotes'][0]['source']['cells'][0]['cell'], 'F5')
        self.assertEqual(result['quotes'][0]['totals']['USD'], '693.00')

    def test_provenance_survives_new_review_and_snapshots_are_immutable(self):
        number = self.preview()['flow']['number']
        self.decide(number)
        self.order(number)
        old = self.detail()['quotes'][0]['source']
        self.assertTrue(old['reviewId'])
        self.assertEqual(old['sha256'], hashlib.sha256((self.folder / old['file']).read_bytes()).hexdigest())
        self.assertEqual([c['cell'] for c in old['cells']], ['E5', 'H5'])
        workbook = openpyxl.load_workbook(self.folder / old['file'], read_only=True)
        try:
            self.assertEqual((workbook.active['E5'].value, workbook.active['H5'].value), (120, 35))
        finally:
            workbook.close()
        self.review_again()
        conn = rate_store.connect(self.db)
        self.addCleanup(conn.close)
        self.assertNotEqual(rate_store.states(conn, 1)[self.source]['review_id'], old['reviewId'])
        for statement in ("UPDATE quote_sheets SET request_json='{}'", "UPDATE quote_sheets SET body_json='{}'",
                          "UPDATE shipment_quotes SET cells='[]'", "UPDATE shipment_orders SET confirmation='other'",
                          "DELETE FROM shipment_orders", "DELETE FROM shipment_quotes"):
            with self.assertRaises(sqlite3.IntegrityError), conn:
                conn.execute(statement)
        self.assertEqual(self.detail()['quotes'][0]['source'], old)

    def test_price_expiry_or_reapproval_blocks_an_unplaced_order(self):
        number = self.preview()['flow']['number']
        self.decide(number)
        tomorrow = (self.day + dt.timedelta(days=1)).isoformat() + 'T12:00:00+08:00'
        with patch.object(rate_store, 'now', return_value=tomorrow):
            self.assertIn('过期', self.detail()['blocked'])
            self.order(number, 409)
        self.review_again()
        self.assertTrue(self.detail()['blocked'])
        self.order(number, 409)
        self.assertIsNone(self.detail()['order'])

    def test_accepted_separate_charge_is_not_permission_to_order(self):
        # A valid preview can list a charge as "另计". An order still needs a priced version.
        conn = rate_store.connect(self.db)
        try:
            book = json.loads(rate_store.load_book(conn, 1)['book_json'])
            book['book'].update(id='DEMO-PENDING', template='DEMO-PENDING')
            fee = book['cards'][0]['charges'][1]
            fee['pricing'] = {'type': 'manual', 'note': '文件费用待查'}
            n = rate_store.add_book(conn, book, {})
        finally:
            conn.close()
        self.request('review', book=n, action='confirm', cards=[self.source])
        preview = self.request('quote_sheet', book=n, card=self.source, require_decision=True, flow=self.ref,
                               sheet={'customer': '合成客户', 'accept_pending': True, 'valid_until': self.day.isoformat()},
                               shipment={'destination_country': '巴西', 'category': '普货', 'weight_kg': '400',
                                         'volume_m3': '3', 'pieces': 30})
        self.assertEqual(preview['sheet']['extra'], [{'name': '文件费'}])
        number = preview['sheet']['number']
        self.request('quote_sheet', book=n, export=number, decision='approve')
        self.assertIn('待核费用', self.detail()['blocked'])
        self.order(number, 409)
        self.assertIsNone(self.detail()['order'])

    def test_operator_and_shipment_boundaries(self):
        ref = self.preview()['flow']
        number = ref['number']
        self.assertFalse(self.request('shipments', by='合成乙')['items'])
        self.request('shipments', 404, id=ref['id'], by='合成乙')
        self.request('quote_sheet', 404, by='合成乙', book=1, export=number, decision='approve')
        self.decide(number)
        self.order(number, 404, by='合成乙')
        other = self.request('shipment_open', flow={})
        self.order(number, 409, id=other['id'])
        self.assertIsNone(self.detail()['order'])

    def race(self, *actions):
        barrier = threading.Barrier(len(actions))
        def attempt(fn):
            barrier.wait(timeout=10)
            return fn()
        with ThreadPoolExecutor(max_workers=len(actions)) as pool:
            codes = list(pool.map(attempt, actions))
        self.assertEqual(sorted(codes), [200, 409])
        return codes

    def test_concurrent_preview_no_orphans_and_order_vs_revision(self):
        self.race(lambda: self.preview(expected=None), lambda: self.preview(expected=None, volume='4'))
        with sqlite3.connect(self.db) as conn:
            self.assertEqual(conn.execute('SELECT count(*) FROM quote_sheets').fetchone()[0], 1)
        conn.close()
        ref = self.detail()
        self.decide(ref['number'])
        codes = self.race(lambda: self.order(ref['number'], None), lambda: self.preview(ref, None))
        final = self.detail()
        self.assertEqual(bool(final['order']), codes[0] == 200)
        self.assertEqual(final['number'] == ref['number'], codes[0] == 200)
