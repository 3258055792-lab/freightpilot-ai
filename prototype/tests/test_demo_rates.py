"""The demo rate store (demo-v2) has the three books the video script relies on."""
import datetime as dt
import shutil
import tempfile
import unittest
from pathlib import Path

import demo_rates
import rate_store


class DemoRatesTests(unittest.TestCase):
    def test_three_books_with_valid_unknown_and_expired_cards_for_one_route(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        db = Path(tmp) / 'rates.db'
        today = dt.date(2026, 12, 10)
        demo_rates.build(Path(tmp), db, today)
        connection = rate_store.connect(db)
        self.addCleanup(connection.close)
        books = rate_store.list_books(connection)
        self.assertEqual([(b['file'], b['counts']['confirmed'], b['counts']['pending']) for b in books[::-1]],
                         [('合成空运报价-上季.xlsx', 3, 0), ('合成报价-本季.xlsx', 6, 5), ('合成空运报价-代理B.xlsx', 3, 0)])
        cards = rate_store.match(connection, {'destination_country': '美国', 'mode': 'air', 'category': '带电',
                                              'date': today.isoformat()})['cards']
        self.assertEqual([(c['book'], c['validity_state']) for c in cards], [(3, 'unknown'), (2, 'valid'), (1, 'expired')])
        self.assertFalse((Path(tmp) / 'synthetic.xlsx').exists())

    def test_reset_removes_only_the_store_and_its_sqlite_side_files(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        db = tmp / 'rates.db'
        demo_rates.main(['--db', str(db)])
        for name in ('rates.db-wal', 'rates.db-shm', 'rates.db-journal'):
            (tmp / name).write_bytes(b'')
        kept = [tmp / 'rates.db.backup', tmp / 'rates.db-notes.txt', tmp / 'workbench-approvals.db']
        for path in kept:
            path.write_text('keep', encoding='utf-8')
        demo_rates.main(['--db', str(db), '--reset'])
        self.assertTrue(db.exists())
        for path in kept:
            self.assertEqual(path.read_text(encoding='utf-8'), 'keep')
        for name in ('rates.db-journal',):
            self.assertFalse((tmp / name).exists())

    def test_refuses_the_private_store(self):
        with self.assertRaises(SystemExit):
            demo_rates.main(['--db', str(Path('~/FreightPilot-private/workbench/rates.db').expanduser())])


if __name__ == '__main__':
    unittest.main()
