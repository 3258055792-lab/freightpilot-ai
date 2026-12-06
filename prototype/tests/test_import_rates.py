import copy
import hashlib
import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import import_rates
from import_rates import TemplateError, confirm, import_workbook
from rate_model import calculate, validate
from tests.synthetic_workbook import build

TEMPLATE_PATH = Path(__file__).resolve().parents[2] / 'data/sample/rate-model/import-template.json'
DAY = '2026-12-10'


class ExcelImportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.dir = Path(cls.tmp.name)
        cls.good = build(cls.dir / 'synthetic-quotes.xlsx')
        cls.broken = build(cls.dir / 'broken-quotes.xlsx', broken=True)
        cls.template = json.loads(TEMPLATE_PATH.read_text(encoding='utf-8'))
        cls.book, cls.report = import_workbook(cls.good, cls.template)

    def cards(self, book=None):
        return {c['id']: c for c in (book or self.book)['cards']}

    def confirmed(self, *ids):
        return confirm(copy.deepcopy(self.book), list(ids), '合成样本核对人', '2026-12-06')

    def test_every_layout_becomes_pending_cards(self):
        self.assertTrue(self.report['ok'], self.report)
        self.assertEqual(list(self.cards()), ['EXP-德国', 'EXP-法国', 'EXP2-英国', 'AIR-美国-普货', 'AIR-美国-带电',
                                             'PARCEL-英国', 'TRUCK'])
        self.assertEqual({c['status']['state'] for c in self.book['cards']}, {'pending'})
        self.assertEqual(validate(self.book), [])
        sha = hashlib.sha256(self.good.read_bytes()).hexdigest()
        self.assertEqual(self.book['book']['source'], {'file': 'synthetic-quotes.xlsx', 'sha256': sha, 'kind': 'xlsx'})
        self.assertEqual(self.book['book']['template'], 'SYN-TPL-1')

    def test_numbers_keep_their_cells(self):
        de = self.cards()['EXP-德国']
        tiers = de['charges'][0]['pricing']['tiers']
        self.assertEqual([(t['from'], t['to'], t['rate'], t['source']['cell']) for t in tiers],
                         [('0', '5', '58', 'C4'), ('5', '20', '52', 'C5'), ('20', '50', '49', 'C6')])
        self.assertEqual(de['charges'][0]['pricing']['bounds'], 'lower_exclusive')
        registration = de['charges'][1]
        self.assertEqual((registration['pricing']['rate'], registration['source']), ('18', {'sheet': '纵向重量段', 'cell': 'D4'}))
        self.assertEqual(de['transit'], {'text': '7-10 个工作日'})
        self.assertEqual(de['import'], {'block': 'EXP', 'sheet': '纵向重量段', 'rows': '4-6'})

    def test_merged_cells_second_table_and_open_band(self):
        uk = self.cards()['EXP2-英国']
        self.assertEqual([(t['from'], t['to']) for t in uk['charges'][0]['pricing']['tiers']], [('0', '5'), ('5', None)])
        self.assertEqual(self.cards()['EXP-法国']['destination']['country'], '法国')

    def test_horizontal_thresholds_and_empty_cell_gap(self):
        cards = self.cards()
        general = cards['AIR-美国-普货']['charges'][0]['pricing']['tiers']
        self.assertEqual([(t['from'], t['to'], t['rate']) for t in general],
                         [('21', '45', '38'), ('45', '100', '34'), ('100', None, '31')])
        self.assertEqual(cards['AIR-美国-带电']['categories'], ['带电'])
        battery = cards['AIR-美国-带电']['charges'][0]['pricing']['tiers']
        self.assertEqual([(t['from'], t['to']) for t in battery], [('21', '45'), ('45', '100')])

    def test_zone_map_fee_set_and_parcel(self):
        zmap = self.book['zone_maps'][0]
        self.assertEqual(zmap['ranges'][0], {'from': '00000', 'to': '29999', 'zone': 'Z1'})
        fees = {c['name']: c for c in self.book['charge_sets'][0]['charges']}
        self.assertEqual(fees['燃油附加费']['pricing'], {'type': 'percent', 'percent': '12', 'of': ['freight']})
        self.assertEqual((fees['报关费']['unit'], fees['报关费']['pricing']['rate']), ('shipment', '150'))
        parcel = self.cards()['PARCEL-英国']['charges'][0]['pricing']
        self.assertEqual(parcel, {'type': 'first_additional', 'first': '0.5', 'first_amount': '62', 'step': '0.5',
                                  'step_amount': '14', 'up_to': '30'})
        truck = self.cards()['TRUCK']['charges'][0]['pricing']
        self.assertEqual(truck['beyond']['values'], {'Z1': '1.2', 'Z2': '1.5', 'Z3': '1.8'})

    def test_imported_cards_are_not_priced_until_a_person_confirms(self):
        shipment = {'destination_country': '德国', 'category': '普货', 'weight_kg': '12', 'volume_m3': '0.06'}
        self.assertEqual({b['code'] for b in calculate(self.book, 'EXP-德国', shipment, DAY)['blocked']}, {'UNCONFIRMED'})
        book = self.confirmed('EXP-德国')
        self.assertEqual(self.cards(book)['EXP-德国']['status'], {'state': 'confirmed', 'by': '合成样本核对人', 'at': '2026-12-06'})
        self.assertEqual(self.cards(book)['EXP-法国']['status'], {'state': 'pending'})
        result = calculate(book, 'EXP-德国', shipment, DAY)
        self.assertEqual({l['name']: l['amount'] for l in result['lines']},
                         {'运费': '624.00', '挂号费': '18.00', '报关费': '150.00', '文件费': '35.00', '燃油附加费': '74.88'})
        self.assertEqual(result['totals'], {'CNY': '901.88'})
        self.assertEqual(result['source_file'], 'synthetic-quotes.xlsx')

    def test_imported_rules_price_like_the_model(self):
        book = self.confirmed('AIR-美国-带电', 'TRUCK', 'PARCEL-英国')
        gap = calculate(book, 'AIR-美国-带电', {'destination_country': '美国', 'category': '带电', 'weight_kg': '120',
                                                'volume_m3': '0.1'}, DAY)
        self.assertEqual({b['code'] for b in gap['blocked']}, {'MISSING_RATE'})
        for weight, amount in [('8', '22.00'), ('34.2', '48.50')]:
            truck = calculate(book, 'TRUCK', {'destination_country': '美国', 'category': '普货', 'weight_kg': weight,
                                              'postcode': '30301'}, DAY)
            self.assertEqual(truck['totals'], {'USD': amount})
        parcel = calculate(book, 'PARCEL-英国', {'destination_country': '英国', 'category': '普货', 'weight_kg': '2.3'}, DAY)
        self.assertEqual(parcel['totals'], {'CNY': '118.00'})

    def test_unreadable_cells_are_listed_and_nothing_is_written(self):
        book, report = import_workbook(self.broken, self.template)
        self.assertIsNone(book)
        self.assertFalse(report['ok'])
        found = {(i['sheet'], i['cell']) for i in report['issues']}
        self.assertEqual(found, {('纵向重量段', 'C5'), ('纵向重量段', 'D7:D8'), ('横向重量档', 'D3'),
                                 ('首重续重', 'B3'), ('分区矩阵', 'A4')})
        problems = {i['cell']: i['problem'] for i in report['issues']}
        self.assertIn('公式没有缓存值', problems['D3'])
        self.assertIn("'52元'", problems['C5'])
        self.assertIn("['20', '25']", problems['D7:D8'])

    def test_template_mistakes_are_refused(self):
        template = copy.deepcopy(self.template)
        del template['blocks'][0]['bounds']
        with self.assertRaisesRegex(TemplateError, '档位边界由人确认'):
            import_workbook(self.good, template)
        template = copy.deepcopy(self.template)
        template['blocks'][2]['sheet'] = '不存在的表'
        with self.assertRaisesRegex(TemplateError, '没有工作表'):
            import_workbook(self.good, template)
        template = copy.deepcopy(self.template)
        template['blocks'][2]['key'] = ['channel']
        with self.assertRaisesRegex(TemplateError, 'channel 没有在 columns 里指定列'):
            import_workbook(self.good, template)

    def test_repeated_key_far_apart_is_an_issue(self):
        template = copy.deepcopy(self.template)
        template['blocks'][0]['key'] = ['transit']  # blank in rows 5-6 and again in row 8
        book, report = import_workbook(self.good, template)
        self.assertIsNone(book)
        self.assertTrue(any('不连续出现' in i['problem'] for i in report['issues']), report['issues'])

    def test_confirm_rejects_unknown_cards_and_blank_names(self):
        book = copy.deepcopy(self.book)
        with self.assertRaises(KeyError):
            confirm(book, ['EXP-德国', '没有这张卡'], '核对人')
        self.assertEqual(self.cards(book)['EXP-德国']['status'], {'state': 'pending'})
        with self.assertRaises(ValueError):
            confirm(book, ['EXP-德国'], '  ')

    def test_command_line(self):
        out = self.dir / 'book.json'
        with redirect_stdout(io.StringIO()):
            self.assertEqual(import_rates.main(['import', str(self.good), str(TEMPLATE_PATH), '-o', str(out)]), 0)
            self.assertEqual(import_rates.main(['confirm', str(out), '--card', 'PARCEL-英国', '--by', '核对人',
                                                '--at', '2026-12-06']), 0)
        saved = json.loads(out.read_text(encoding='utf-8'))
        self.assertEqual(self.cards(saved)['PARCEL-英国']['status']['by'], '核对人')
        missing = self.dir / 'not-written.json'
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(import_rates.main(['import', str(self.broken), str(TEMPLATE_PATH), '-o', str(missing)]), 1)
        self.assertFalse(missing.exists())


if __name__ == '__main__':
    unittest.main()
