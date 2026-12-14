"""The demo rate store (demo-v2) preserves three legacy books and adds the sample sea route."""
import datetime as dt
import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import demo_rates
import rate_store


class DemoRatesTests(unittest.TestCase):
    def test_three_air_books_and_one_confirmed_santos_card(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        db = Path(tmp) / 'rates.db'
        today = dt.date(2026, 12, 10)
        demo_rates.build(Path(tmp), db, today)
        before = db.read_bytes()
        with self.assertRaisesRegex(SystemExit, 'npm run workbench:demo -- --reset'):
            demo_rates.main(['--db', str(db), '--reset'])
        self.assertEqual(db.read_bytes(), before)
        connection = rate_store.connect(db)
        self.addCleanup(connection.close)
        books = rate_store.list_books(connection)
        self.assertEqual([(b['file'], b['counts']['confirmed'], b['counts']['pending']) for b in books[::-1]],
                         [('合成空运报价-上季.xlsx', 3, 0), ('合成报价-本季.xlsx', 6, 5), ('合成空运报价-代理B.xlsx', 3, 0),
                          ('合成宁波桑托斯拼箱.xlsx', 1, 0)])
        sea = rate_store.match(connection, {'destination_country': '巴西', 'mode': 'sea', 'category': '普货',
                                             'date': today.isoformat()})['cards']
        self.assertEqual([(c['book'], c['card'], c['validity_state']) for c in sea], [(4, 'L3-SEA-LCL-BR', 'valid')])
        cards = rate_store.match(connection, {'destination_country': '美国', 'mode': 'air', 'category': '带电',
                                              'date': today.isoformat()})['cards']
        self.assertEqual([(c['book'], c['validity_state']) for c in cards], [(3, 'unknown'), (2, 'valid'), (1, 'expired')])
        self.assertFalse((Path(tmp) / 'synthetic.xlsx').exists())

    def test_direct_reset_never_replaces_an_existing_store_or_its_side_files(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            db = directory / 'rates.db'
            conn = sqlite3.connect(db)
            conn.execute('CREATE TABLE unrelated (id INTEGER)')
            conn.close()
            for name in ('rates.db-wal', 'rates.db-shm', 'rates.db-journal', 'workbench-approvals.db', '合成报价-本季.xlsx'):
                (directory / name).write_bytes(b'keep')
            before = {p.name: p.read_bytes() for p in directory.iterdir()}
            with self.assertRaisesRegex(SystemExit, 'npm run workbench:demo -- --reset'):
                demo_rates.main(['--db', str(db), '--reset'])
            demo_rates.main(['--db', str(db)])
            self.assertEqual({p.name: p.read_bytes() for p in directory.iterdir()}, before)

    def test_new_database_cannot_overwrite_other_files_or_bootstrap_an_unrelated_directory(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            db = directory / 'rates.db'
            for name in ('synthetic.xlsx', 'DEMO-TPL-CURR.json', '合成报价-本季.xlsx', 'rates.db-wal', 'notes.txt'):
                (directory / name).write_bytes(b'keep')
            before = {p.name: p.read_bytes() for p in directory.iterdir()}
            with self.assertRaisesRegex(SystemExit, '空目录'):
                demo_rates.main(['--db', str(db)])
            with self.assertRaises(SystemExit):
                demo_rates.build(directory, db, dt.date.today())
            self.assertEqual({p.name: p.read_bytes() for p in directory.iterdir()}, before)

    def test_failed_generation_does_not_leave_a_partial_store(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            (directory / '.DS_Store').write_bytes(b'keep')
            with patch.object(demo_rates.subprocess, 'run', side_effect=RuntimeError('import failed')):
                with self.assertRaisesRegex(RuntimeError, 'import failed'):
                    demo_rates.main(['--db', str(directory / 'rates.db')])
            self.assertEqual(list(directory.iterdir()), [directory / '.DS_Store'])

    def test_file_arriving_during_generation_is_not_replaced(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            destination = directory / 'rates.db'

            def interrupted(staging, today):
                (staging / 'rates.db').write_bytes(b'new demo')
                destination.write_bytes(b'keep')

            with patch.object(demo_rates, '_write_demo_files', interrupted):
                with self.assertRaisesRegex(SystemExit, '空目录'):
                    demo_rates.main(['--db', str(destination)])
            self.assertEqual(destination.read_bytes(), b'keep')
            self.assertEqual(list(directory.iterdir()), [destination])

    def test_refuses_the_private_store_and_settings_case_insensitively(self):
        with tempfile.TemporaryDirectory() as root:
            for name in ('FreightPilot-private', 'FREIGHTPILOT-PRIVATE', '.freightpilot', '.FreightPilot'):
                with self.subTest(name=name), self.assertRaises(SystemExit):
                    demo_rates.main(['--db', str(Path(root) / name / 'nested' / 'rates.db')])
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_linked_directory_private_parent_and_dangling_database_are_refused(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            private = directory / '.freightpilot'
            private.mkdir()
            alias = directory / 'alias'
            db = directory / 'rates.db'
            try:
                alias.symlink_to(private, target_is_directory=True)
                db.symlink_to(private / 'missing.db')
            except OSError as error:
                self.skipTest(f'symbolic links unavailable: {error}')
            for path in (alias / 'rates.db', alias / 'nested' / 'rates.db', db):
                with self.subTest(path=path), self.assertRaises(SystemExit):
                    demo_rates.main(['--db', str(path)])
            self.assertEqual(list(private.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
