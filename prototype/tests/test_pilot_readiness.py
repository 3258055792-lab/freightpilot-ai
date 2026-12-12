"""Synthetic databases only. The inspector must never create or migrate the specified file."""
import datetime as dt
import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import pilot_readiness as pilot
import rate_store


class PilotReadinessTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / 'private-client-#%.db'
        self.day = dt.date(2026, 12, 12)

    def add(self, label='LOCAL', dates=None, report=None, pending=False, manual=False):
        charge = {'id': 'F', 'name': '内部费用', 'kind': 'freight', 'unit': 'kg', 'currency': 'USD',
                  'pricing': {'type': 'actual'} if manual else {'type': 'rate', 'rate': '12345.67'},
                  'source': {'cell': 'A1'}}
        cards = [{'id': str(i), 'name': '客户甲', 'mode': 'air', 'destination': {'country': '测试国'},
                  'categories': ['合成'], 'status': {'state': 'pending'}, 'charges': [charge], 'validity': period}
                 for i, period in enumerate(dates or [{'until': '2099-12-31'}])]
        book = {'schema': 'freightpilot.rate-book/1', 'cards': cards,
                'book': {'id': label, 'template': label, 'source': {
                    'file': '客户甲.xlsx', 'kind': 'xlsx', 'sha256': 'a' * 64}}}
        with closing(rate_store.connect(self.db)) as conn:
            number = rate_store.add_book(conn, book, report or {'ok': True, 'special': [], 'unpriced_rows': []})
            if not pending:
                rate_store.review(conn, number, {'by': '操作员乙', 'action': 'confirm', 'cards': [c['id'] for c in cards]})

    def cli(self, *args):
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            status = pilot.main(list(args))
        self.assertEqual(stderr.getvalue(), '')
        text = stdout.getvalue()
        for private in (str(self.root), 'private-client', '客户甲', '操作员乙', '12345.67', '内部费用', '原文丙'):
            self.assertNotIn(private, text)
        return status, text

    def test_summary_is_aggregate_only_and_does_not_migrate_or_edit(self):
        self.add()
        with closing(sqlite3.connect(self.db)) as conn:
            conn.execute('DROP TABLE quote_sheet_decisions')  # existing pre-upgrade schema
        before = self.db.read_bytes(), self.db.stat().st_mtime_ns
        status, message = self.cli('--db', str(self.db))
        self.assertEqual(status, 0)
        self.assertIn('不代表正式报价或上线放行', message)
        code, output = self.cli('--json', '--db', str(self.db))
        self.assertEqual(code, 0)
        result = json.loads(output)
        self.assertEqual((result['scope'], result['confirmed_valid']), ('unmarked', 1))
        self.assertEqual(before, (self.db.read_bytes(), self.db.stat().st_mtime_ns))
        self.assertEqual(list(self.root.iterdir()), [self.db])

    def test_validity_boundaries_and_returned_and_pending_reviews(self):
        self.add(dates=[{'from': '2026-12-12', 'until': '2026-12-12'}, {'until': '2026-12-11'},
                        {'from': '2026-12-13'}, {}, {'from': '2026-12-01'}])
        with closing(rate_store.connect(self.db)) as conn:
            rate_store.review(conn, 1, {'by': '操作员乙', 'cards': ['4'], 'action': 'return', 'note': '原文丙'})
        self.add('SECOND', pending=True)
        result = pilot.inspect(self.db, self.day)
        self.assertEqual([result[k] for k in ('cards', 'confirmed', 'returned', 'pending')], [6, 4, 1, 1])
        self.assertEqual([result[k] for k in ('valid', 'expired', 'not_yet', 'unknown')], [3, 1, 1, 1])
        self.assertEqual((result['confirmed_valid'], result['invalid_cards']), (1, 0))
        self.assertTrue(result['review_required'])

    def test_demo_mixed_and_unpriced_flags_do_not_disclose_values_or_miscount_cards(self):
        self.add('DEMO-CURR', report={'ok': True, 'unpriced_rows': [{'text': '原文丙'}],
                                      'special': [{'outcome': '不承运'}, {'outcome': '人工核定'}]})
        self.assertEqual(pilot.inspect(self.db)['scope'], 'demo')
        self.add('LOCAL', manual=True)
        code, output = self.cli('--db', str(self.db), '--json')
        self.assertEqual(code, 1)
        result = json.loads(output)
        self.assertEqual((result['scope'], result['demo_books'], result['books']), ('mixed', 1, 2))
        self.assertEqual([result[k] for k in ('cards', 'unpriced_rows', 'special_cells', 'manual_freight')], [2, 1, 2, 1])

    def test_invalid_state_or_missing_confirmation_evidence_must_not_clear_review(self):
        self.add(pending=True, dates=[{'until': '2099-01-01'}] * 3)
        with closing(sqlite3.connect(self.db)) as conn:
            conn.execute('PRAGMA ignore_check_constraints = ON')
            conn.execute("UPDATE cards SET state='other' WHERE card_id='0'")
            conn.execute("UPDATE cards SET state='confirmed', by='X', at='2026-01-01' WHERE card_id='1'")
            conn.execute("DELETE FROM cards WHERE card_id='2'")
            conn.commit()
        result = pilot.inspect(self.db)
        self.assertEqual((result['invalid_cards'], result['confirmed_valid']), (3, 0))
        self.assertTrue(result['review_required'])

    def test_empty_and_non_store_files_never_report_a_clear_result(self):
        rate_store.connect(self.db).close()
        self.assertEqual(self.cli('--db', str(self.db))[0], 1)
        self.db.write_bytes(b'not a sqlite database')
        self.assertEqual(self.cli('--db', str(self.db))[0], 2)
        self.assertEqual(self.db.read_bytes(), b'not a sqlite database')

    def test_bad_arguments_do_not_echo_paths_or_access_defaults(self):
        missing = str(self.root / 'private-client' / 'rates.db')
        with patch.dict('os.environ', FREIGHT_RATE_DB=missing):
            for args in [[], [missing], ['--db', missing], ['--db', str(self.root)], ['--db', missing, '--db', missing]]:
                code, output = self.cli('--json', *args)
                self.assertEqual(code, 2)
                self.assertIn('error', json.loads(output))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_side_files_or_a_change_during_inspection_refuse_a_stale_summary(self):
        self.add()
        for suffix in ('-wal', '-shm', '-journal'):
            guard = Path(str(self.db) + suffix)
            guard.write_bytes(b'keep')
            self.assertEqual(self.cli('--db', str(self.db))[0], 2)
            self.assertEqual(guard.read_bytes(), b'keep')
            guard.unlink()
        with patch.object(pilot, '_snapshot', side_effect=[1, 2]):
            self.assertEqual(self.cli('--db', str(self.db))[0], 2)
