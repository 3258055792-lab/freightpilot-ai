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

SAMPLES = Path(__file__).resolve().parents[2] / 'data/sample/rate-model'
TEMPLATE_PATH = SAMPLES / 'import-template.json'
XLS_PATH = SAMPLES / 'synthetic-quotes.xls'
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
                                             'AIR-美国-纺织', 'HANDLE-意大利', 'PARCEL-英国', 'HDR-西班牙', 'TRUCK', 'BR'])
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
                                 ('横向重量档', 'C7'), ('首重续重', 'B3'), ('分区矩阵', 'A4'), ('巴西分区', 'B4')})
        problems = {i['cell']: i['problem'] for i in report['issues']}
        self.assertIn('公式没有缓存值', problems['D3'])
        self.assertIn("'52元'", problems['C5'])
        self.assertIn("['20', '25']", problems['D7:D8'])
        self.assertIn("'待定'", problems['C7'])  # a word the template does not list stays an issue
        self.assertIn("'12.40'", problems['B4'])  # decimal point where the template says decimal comma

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


class TemplateGapTests(unittest.TestCase):
    """P4-3b: the five gaps found when importing six real sheets (Pachat #1063)."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.good = build(Path(cls.tmp.name) / 'synthetic-quotes.xlsx')
        cls.template = json.loads(TEMPLATE_PATH.read_text(encoding='utf-8'))
        book, cls.report = import_workbook(cls.good, cls.template)
        cls.book = confirm(book, ['HANDLE-意大利', 'HDR-西班牙', 'BR', 'AIR-美国-纺织'], '合成样本核对人', '2026-12-06')
        cls.cards = {c['id']: c for c in cls.book['cards']}

    def price(self, card, **shipment):
        return calculate(self.book, card, {'category': '普货', **shipment}, DAY)

    def test_a_fee_per_weight_band(self):
        handling = self.cards['HANDLE-意大利']['charges'][1]
        self.assertEqual((handling['id'], handling['unit'], handling['rounding']), ('handling', 'kg', {'step': '0.5', 'mode': 'up'}))
        self.assertEqual([(t['from'], t['to'], t['amount'], t['source']['cell']) for t in handling['pricing']['tiers']],
                         [('0', '2', '8', 'D3'), ('2', '10', '12', 'D4'), ('10', '30', '20', 'D5')])
        for weight, lines in [('1.8', {'运费': '90.00', '处理费': '8.00'}), ('5', {'运费': '200.00', '处理费': '12.00'})]:
            result = self.price('HANDLE-意大利', destination_country='意大利', weight_kg=weight)
            self.assertEqual({l['name']: l['amount'] for l in result['lines']}, lines)

    def handle_with_fees(self, name, cells):
        """The 处理费随档 card with some handling-fee cells (D3 0-2kg, D4 2-10kg, D5 10-30kg) replaced by words."""
        from openpyxl import load_workbook
        template = copy.deepcopy(self.template)
        next(b for b in template['blocks'] if b['id'] == 'HANDLE')['special_values'] = {'单询': 'manual', '拒运': 'refused'}
        path = Path(self.tmp.name) / f'fee-{name}.xlsx'
        build(path)
        workbook = load_workbook(path)
        for cell, value in cells.items():
            workbook['处理费随档'][cell] = value
        workbook.save(path)
        book, report = import_workbook(path, template)
        self.assertTrue(report['ok'], report)
        book = confirm(book, ['HANDLE-意大利'], '合成样本核对人', '2026-12-06')
        return lambda weight: calculate(book, 'HANDLE-意大利', {'destination_country': '意大利', 'category': '普货',
                                                               'weight_kg': weight}, DAY)

    def test_fp04_five_acceptance_groups(self):
        """FP-04 (Pachat #1103, #1107): numbers price, 单询 is pending, 拒运 refuses, each band on its own."""
        # ① numeric bands price normally
        numbers = self.handle_with_fees('numbers', {})('1')
        self.assertEqual((numbers['complete'], numbers['totals'], numbers['blocked']), (True, {'CNY': '53.00'}, []))
        # ② a fee written 单询 in every band: pending, never a complete total
        for weight in ('1', '5', '20'):
            result = self.handle_with_fees('all-manual', {'D3': '单询', 'D4': '单询', 'D5': '单询'})(weight)
            self.assertFalse(result['complete'])
            self.assertEqual(result['blocked'], [])
            self.assertEqual([p['name'] for p in result['pending_lines']], ['处理费'])
            self.assertIn('单询', result['pending_lines'][0]['note'])
        # ③ a fee written 拒运 in every band: the quote is refused and says 拒运, it is not a pending amount
        for weight in ('1', '5', '20'):
            result = self.handle_with_fees('all-refused', {'D3': '拒运', 'D4': '拒运', 'D5': '拒运'})(weight)
            self.assertEqual({b['code'] for b in result['blocked']}, {'REFUSED'})
            self.assertIn('拒运', result['blocked'][0]['message'])
            self.assertEqual(result['pending_lines'], [])
        # ④ one column mixing a number, 单询 and 拒运: each band gives its own outcome
        mixed = self.handle_with_fees('mixed', {'D4': '单询', 'D5': '拒运'})
        first, second, third = mixed('1'), mixed('5'), mixed('20')
        self.assertEqual((first['complete'], first['totals'], first['blocked']), (True, {'CNY': '53.00'}, []))
        self.assertEqual((second['complete'], second['blocked'], [p['name'] for p in second['pending_lines']]),
                         (False, [], ['处理费']))
        self.assertIn('D4', second['pending_lines'][0]['note'])
        self.assertEqual({b['code'] for b in third['blocked']}, {'REFUSED'})
        self.assertIn('D5', third['blocked'][0]['message'])
        # ⑤ is test_a_template_clause_keeps_a_card_incomplete

    def test_a_percent_on_a_pending_band_is_pending_too(self):
        book = copy.deepcopy(self.book)
        card = next(c for c in book['cards'] if c['id'] == 'EXP-德国')
        card['status'] = {'state': 'confirmed', 'by': '合成样本核对人', 'at': '2026-12-06'}
        card['charges'][0]['pricing']['tiers'][1] = {'from': '5', 'to': '20', 'state': 'manual', 'note': '原表 C5 写「单询」',
                                                     'source': {'sheet': '纵向重量段', 'cell': 'C5'}}
        self.assertEqual(validate(book), [])
        result = calculate(book, 'EXP-德国', {'destination_country': '德国', 'category': '普货', 'weight_kg': '12',
                                             'volume_m3': '0.06'}, DAY)
        self.assertFalse(result['complete'])
        self.assertEqual([p['name'] for p in result['pending_lines']], ['运费', '燃油附加费'])
        self.assertNotIn('燃油附加费', [l['name'] for l in result['lines']])
        tier = card['charges'][0]['pricing']['tiers'][1]
        tier['rate'] = '52'
        self.assertTrue(any('不能再填 rate' in p for p in validate(book)))
        del tier['rate']
        tier['state'] = 'maybe'
        self.assertTrue(any('state' in p for p in validate(book)))

    def test_freight_bands_keep_their_word(self):
        textile = self.price('AIR-美国-纺织', destination_country='美国', category='纺织', weight_kg='50', volume_m3='0.1')
        self.assertEqual((textile['complete'], textile['blocked']), (False, []))
        self.assertIn('原表 D7 写「单询」', textile['pending_lines'][0]['note'])
        refused = self.price('BR', destination_country='巴西', weight_kg='5', postcode='22000-000')
        self.assertEqual({b['code'] for b in refused['blocked']}, {'REFUSED'})
        self.assertIn('Não atende', refused['blocked'][0]['message'])

    def test_a_template_clause_keeps_a_card_incomplete(self):
        template = copy.deepcopy(self.template)
        handle = next(b for b in template['blocks'] if b['id'] == 'HANDLE')
        handle['card']['charges'] = [{'id': 'size-tiers', 'name': '尺寸价档', 'kind': 'surcharge', 'currency': 'CNY',
                                      'unit': 'shipment', 'source': {'note': '模板人工条款：原表未见尺寸价档'},
                                      'pricing': {'type': 'manual', 'note': '尺寸价档待核，运费是否完整待核'}}]
        book, report = import_workbook(self.good, template)
        self.assertTrue(report['ok'], report)
        book = confirm(book, ['HANDLE-意大利'], '合成样本核对人', '2026-12-06')
        result = calculate(book, 'HANDLE-意大利', {'destination_country': '意大利', 'category': '普货', 'weight_kg': '5'}, DAY)
        self.assertFalse(result['complete'])
        self.assertEqual([p['name'] for p in result['pending_lines']], ['尺寸价档'])

    def test_agreed_words_are_listed_not_errors(self):
        self.assertTrue(self.report['ok'], self.report['issues'])
        self.assertNotIn('AIR-美国-敏感', self.cards)  # all 单询: no card
        self.assertNotIn('AIR-美国-液体', self.cards)  # all 拒运: no card
        self.assertNotIn('HDR-葡萄牙', self.cards)
        special = {(s['sheet'], s['cell']): s['outcome'] for s in self.report['special']}
        self.assertEqual(special[('横向重量档', 'C5')], '人工核定')
        self.assertEqual(special[('横向重量档', 'C6')], '不承运')
        self.assertEqual(special[('首重续重-表头', 'B4')], '人工核定')
        self.assertEqual(special[('巴西分区', 'C5')], '不承运')
        textile = self.cards['AIR-美国-纺织']['charges'][0]['pricing']['tiers']
        self.assertEqual([(t['from'], t['to'], t.get('rate') or t['state']) for t in textile],
                         [('21', '45', '39'), ('45', '100', 'manual'), ('100', None, '30')])

    def test_a_row_with_every_price_empty_is_listed_not_guessed(self):
        from openpyxl import load_workbook
        wb = load_workbook(self.good)
        for cell in ('C7', 'D7', 'E7'):  # 美国 · 纺织: every price cell blank
            wb['横向重量档'][cell] = None
        path = Path(self.tmp.name) / 'blank-row-quotes.xlsx'
        wb.save(path)
        book, report = import_workbook(path, self.template)
        self.assertTrue(report['ok'], report)
        self.assertNotIn('AIR-美国-纺织', {c['id'] for c in book['cards']})
        self.assertIn('AIR-美国-普货', {c['id'] for c in book['cards']})
        self.assertEqual(report['unpriced_rows'], [{'sheet': '横向重量档', 'cells': 'C7:E7', 'key': '美国/纺织',
                                                    'note': '整行无价，待人工核实'}])
        self.assertEqual(self.report['unpriced_rows'], [])

    def test_constants_from_fixed_cells(self):
        pricing = self.cards['HDR-西班牙']['charges'][0]['pricing']
        self.assertEqual(pricing, {'type': 'first_additional', 'first': '0.5', 'step': '0.5', 'up_to': '20',
                                   'first_amount': '58', 'step_amount': '13'})
        self.assertEqual(self.price('HDR-西班牙', destination_country='西班牙', weight_kg='1.2')['totals'], {'CNY': '84.00'})
        template = copy.deepcopy(self.template)
        template['blocks'][5]['constants']['first'] = {'cell': 'A2', 'from_text': True}  # '国家' has no number
        book, report = import_workbook(self.good, template)
        self.assertIsNone(book)
        self.assertIn(('首重续重-表头', 'A2'), {(i['sheet'], i['cell']) for i in report['issues']})

    def test_decimal_comma_thousands_dot_and_band_word(self):
        pricing = self.cards['BR']['charges'][0]['pricing']
        self.assertEqual([(t['from'], t['to'], t['values']) for t in pricing['tiers']],
                         [('0', '1', {'Z1': '15.90', 'Z2': '18.30'}), ('1', '2.5', {'Z1': '12.40', 'Z2': '14.10'}),
                          ('2.5', '10', {'Z1': '9.80'}), ('10', '1000', {'Z1': '8.75'})])
        self.assertEqual(self.book['zone_maps'][1]['ranges'][0], {'from': '01000000', 'to': '19999999', 'zone': 'Z1'})
        self.assertEqual(self.price('BR', destination_country='巴西', weight_kg='2', postcode='01310-100')['totals'],
                         {'BRL': '24.80'})

    def test_number_writing_is_exact(self):
        comma = {'decimal': ',', 'thousands': '.'}
        for text, expected in [('12,50', '12.50'), ('1.000', '1000'), ('1.000,5', '1000.5'), ('0,5', '0.5'),
                               ('1.5', None), ('12.5', None), ('1.00,5', None)]:
            self.assertEqual(import_rates.normalize(text, comma), expected, text)
        point = import_rates.DEFAULT_FORMAT
        for text, expected in [('1,234.5', '1234.5'), ('12.5', '12.5'), ('12,50', None), ('1，000', '1000')]:
            self.assertEqual(import_rates.normalize(text, point), expected, text)

    def test_legacy_xls(self):
        template = copy.deepcopy(self.template)
        template['blocks'] = [copy.deepcopy(template['blocks'][0])]
        del template['blocks'][0]['card']['charge_sets']
        template['zone_maps'], template['charge_sets'] = [], []
        book, report = import_workbook(XLS_PATH, template)
        self.assertTrue(report['ok'], report)
        self.assertEqual(book['book']['source'], {'file': 'synthetic-quotes.xls', 'kind': 'xls',
                                                  'sha256': hashlib.sha256(XLS_PATH.read_bytes()).hexdigest()})
        xls = {c['id']: c for c in book['cards']}
        self.assertEqual(list(xls), ['EXP-德国', 'EXP-法国'])
        for card in xls:
            self.assertEqual([(t['from'], t['to'], t['rate']) for t in xls[card]['charges'][0]['pricing']['tiers']],
                             [(t['from'], t['to'], t['rate']) for t in self.cards[card]['charges'][0]['pricing']['tiers']])
        self.assertEqual(xls['EXP-德国']['charges'][1]['pricing']['rate'], '18')

    def test_new_template_mistakes_are_refused(self):
        cases = [
            (5, 'special_values', {'单询': 'maybe'}, 'special_values'),
            (5, 'number_format', {'decimal': ','}, 'decimal 和 thousands 都要写'),
            (0, 'number_format', {'decimal': ',', 'thousands': ','}, '不能相同'),
            (0, 'constants', {'first': {'value': '0.5'}}, '只用于 first_additional'),
            (2, 'tier_charges', [{'id': 'x', 'name': 'x', 'column': 'D'}], '只用于 row_tiers'),
            (5, 'constants', {'first': {'cell': 'B2', 'value': '1'}}, '写 value，或写 cell'),
        ]
        for index, field, value, message in cases:
            template = copy.deepcopy(self.template)
            template['blocks'][index][field] = value
            with self.assertRaisesRegex(TemplateError, message):
                import_workbook(self.good, template)


if __name__ == '__main__':
    unittest.main()
