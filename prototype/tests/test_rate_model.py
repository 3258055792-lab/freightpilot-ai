import copy
import json
import unittest
from pathlib import Path

from rate_model import calculate, load, validate, RateBookError

BOOK_PATH = Path(__file__).resolve().parents[2] / 'data/sample/rate-model/synthetic-book.json'
DAY = '2026-12-10'


class RateModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.book = load(BOOK_PATH)

    def calc(self, card, date=DAY, book=None, **shipment):
        return calculate(book or self.book, card, shipment, date)

    def amounts(self, result):
        return {line['charge']: line['amount'] for line in result['lines']}

    def codes(self, result):
        self.assertEqual(result['status'], 'blocked')
        self.assertEqual(result['lines'], [])
        self.assertEqual(result['totals'], {})
        return {b['code'] for b in result['blocked']}

    # ① 纵向重量段 + ⑥ 共享费项组
    def test_vertical_weight_bands_with_shared_fees(self):
        r = self.calc('L1-EXPRESS-DE', destination_country='德国', category='普货', weight_kg='12', volume_m3='0.06')
        self.assertEqual(r['status'], 'ok')
        self.assertEqual(r['chargeable_weight_kg'], '12.00')
        self.assertEqual(self.amounts(r), {'freight': '624.00', 'registration': '18.00', 'customs': '150.00', 'fuel': '74.88'})
        self.assertEqual(r['totals'], {'CNY': '866.88'})
        freight = next(line for line in r['lines'] if line['charge'] == 'freight')
        self.assertEqual(freight['source'], {'sheet': '合成-纵向重量段', 'cell': 'D5'})
        self.assertEqual(r['source_sha256'], self.book['book']['source']['sha256'])

    def test_volumetric_weight_and_band_edges(self):
        cases = [('12', '0.12', '20.00', '1040.00'), ('20.1', '0.01', '20.10', '1004.50'), ('5', '0.01', '5.00', '290.00')]
        for weight, volume, chargeable, freight in cases:
            with self.subTest(weight=weight, volume=volume):
                r = self.calc('L1-EXPRESS-DE', destination_country='德国', category='普货', weight_kg=weight, volume_m3=volume)
                self.assertEqual((r['chargeable_weight_kg'], self.amounts(r)['freight']), (chargeable, freight))

    def test_conditional_and_optional_fees(self):
        heavy = self.calc('L1-EXPRESS-DE', destination_country='德国', category='普货', weight_kg='35', volume_m3='0.1')
        self.assertEqual(self.amounts(heavy)['heavy'], '80.00')
        self.assertEqual(heavy['totals'], {'CNY': '2168.80'})
        remote = self.calc('L1-EXPRESS-DE', destination_country='德国', category='普货', weight_kg='12', volume_m3='0.06',
                           optional_charges=['remote'])
        self.assertEqual(self.amounts(remote)['remote'], '120.00')

    def test_blocks_out_of_band_expired_and_unconfirmed(self):
        self.assertEqual(self.codes(self.calc('L1-EXPRESS-DE', destination_country='德国', category='普货',
                                              weight_kg='60', volume_m3='0.1')), {'MISSING_RATE'})
        self.assertEqual(self.codes(self.calc('L1-EXPRESS-DE', date='2027-01-05', destination_country='德国',
                                              category='普货', weight_kg='12', volume_m3='0.06')), {'EXPIRED'})
        self.assertEqual(self.codes(self.calc('L1-EXPRESS-DE', date='2026-11-30', destination_country='德国',
                                              category='普货', weight_kg='12', volume_m3='0.06')), {'NOT_YET_VALID'})
        book = copy.deepcopy(self.book)
        book['cards'][0]['status'] = {'state': 'pending'}
        self.assertEqual(self.codes(self.calc('L1-EXPRESS-DE', book=book, destination_country='德国', category='普货',
                                              weight_kg='12', volume_m3='0.06')), {'UNCONFIRMED'})
        self.assertEqual(self.codes(self.calc('L1-EXPRESS-DE', destination_country='法国', category='普货',
                                              weight_kg='12', volume_m3='0.06')), {'NOT_APPLICABLE'})
        self.assertEqual(self.codes(self.calc('L1-EXPRESS-DE', destination_country='德国', category='普货',
                                              weight_kg='12')), {'MISSING_INPUT'})

    # ② 横向重量档
    def test_horizontal_thresholds_inclusive_lower_bound(self):
        r = self.calc('L2-AIR-US', destination_country='美国', category='带电', weight_kg='30', volume_m3='0.1')
        self.assertEqual(self.amounts(r), {'freight': '1140.00', 'battery': '90.00'})
        r = self.calc('L2-AIR-US', destination_country='美国', category='普货', weight_kg='45', volume_m3='0.1')
        self.assertEqual(self.amounts(r), {'freight': '1530.00'})
        self.assertEqual(self.codes(self.calc('L2-AIR-US', destination_country='美国', category='普货',
                                              weight_kg='15', volume_m3='0.01')), {'MISSING_RATE'})

    # ③ 体积档或最低起收
    def test_volume_bands_minimum_and_currencies_kept_apart(self):
        r = self.calc('L3-SEA-LCL-BR', destination_country='巴西', category='普货', weight_kg='400', volume_m3='3')
        self.assertEqual(r['totals'], {'CNY': '35.00', 'USD': '360.00'})
        self.assertIn('报价表没有写明有效期，请人工确认仍然有效', r['warnings'])
        r = self.calc('L3-SEA-LCL-BR', destination_country='巴西', category='普货', weight_kg='400', volume_m3='1.5')
        self.assertEqual(self.amounts(r)['freight'], '240.00')
        self.assertEqual(self.codes(self.calc('L3-SEA-LCL-BR', destination_country='巴西', category='普货',
                                              weight_kg='1000', volume_m3='1')), {'OUT_OF_LIMIT'})

    # ④ 首重续重
    def test_first_and_additional_weight(self):
        for weight, amount in [('0.4', '62.00'), ('0.5', '62.00'), ('2.3', '118.00'), ('30', '888.00')]:
            with self.subTest(weight=weight):
                r = self.calc('L4-PARCEL-GB', destination_country='英国', category='普货', weight_kg=weight)
                self.assertEqual(self.amounts(r)['freight'], amount)
        self.assertEqual(self.codes(self.calc('L4-PARCEL-GB', destination_country='英国', category='普货',
                                              weight_kg='31')), {'OUT_OF_LIMIT'})

    # ⑤ 分区矩阵
    def test_zone_matrix_by_postcode(self):
        r = self.calc('L5-TRUCK-US-ZONE', destination_country='美国', category='普货', weight_kg='120', postcode='30301')
        self.assertEqual(self.amounts(r)['freight'], '768.00')
        self.assertIn('分区 Z2 100–500 档', r['lines'][0]['detail'])
        self.assertEqual(self.codes(self.calc('L5-TRUCK-US-ZONE', destination_country='美国', category='普货',
                                              weight_kg='120')), {'MISSING_INPUT'})
        self.assertEqual(self.codes(self.calc('L5-TRUCK-US-ZONE', destination_country='美国', category='普货',
                                              weight_kg='120', postcode='SW1A')), {'ZONE_NOT_FOUND'})

    # ⑥ 费项组 + 柜型
    def test_container_rate_with_shared_fee_set(self):
        r = self.calc('L6-SEA-FCL-US', destination_country='美国', category='普货', weight_kg='20000', containers={'40HQ': 2})
        self.assertEqual(self.amounts(r), {'freight': '5300.00', 'customs': '150.00', 'heavy': '80.00', 'fuel': '636.00'})
        self.assertEqual(r['totals'], {'CNY': '230.00', 'USD': '5936.00'})
        self.assertEqual(self.codes(self.calc('L6-SEA-FCL-US', destination_country='美国', category='普货',
                                              weight_kg='20000')), {'MISSING_INPUT'})

    def test_percent_counts_only_charges_that_apply(self):
        book = copy.deepcopy(self.book)
        book['charge_sets'][0]['charges'][0]['pricing']['of'] = ['freight', 'remote']
        plain = self.calc('L1-EXPRESS-DE', book=book, destination_country='德国', category='普货', weight_kg='12', volume_m3='0.06')
        self.assertEqual(self.amounts(plain)['fuel'], '74.88')
        remote = self.calc('L1-EXPRESS-DE', book=book, destination_country='德国', category='普货', weight_kg='12',
                           volume_m3='0.06', optional_charges=['remote'])
        self.assertEqual(self.amounts(remote)['fuel'], '89.28')

    def test_percent_never_mixes_currencies(self):
        book = copy.deepcopy(self.book)
        book['charge_sets'][0]['charges'][0]['pricing']['of'] = ['freight', 'customs']
        self.assertEqual(validate(book), [])
        self.assertEqual(self.codes(self.calc('L6-SEA-FCL-US', book=book, destination_country='美国', category='普货',
                                              weight_kg='20000', containers={'40HQ': 1})), {'CURRENCY_MIX'})


class RateBookValidationTests(unittest.TestCase):
    def setUp(self):
        self.book = json.loads(BOOK_PATH.read_text(encoding='utf-8'))

    def assertProblem(self, fragment):
        problems = validate(self.book)
        self.assertTrue(any(fragment in p for p in problems), problems)

    def test_sample_is_valid(self):
        self.assertEqual(validate(self.book), [])

    def test_floats_are_refused(self):
        self.book['cards'][3]['charges'][0]['pricing']['first_amount'] = 62.5
        self.assertProblem('first_amount: 应为字符串形式的数字')

    def test_overlapping_tiers_and_unconfirmed_bounds(self):
        tiers = self.book['cards'][0]['charges'][0]['pricing']['tiers']
        tiers[1]['from'] = '4'
        self.assertProblem('与前一档重叠')
        del self.book['cards'][0]['charges'][0]['pricing']['bounds']
        self.assertProblem('档位边界必须人工确认')

    def test_every_charge_needs_a_source_and_currency(self):
        del self.book['cards'][2]['charges'][1]['source']
        self.assertProblem('cards[2].charges[1].source')
        del self.book['cards'][2]['charges'][0]['currency']
        self.assertProblem('币种按费项记录')

    def test_confirmation_needs_person_and_time(self):
        self.book['cards'][1]['status'] = {'state': 'confirmed'}
        self.assertProblem('必须记录确认人')

    def test_percent_reference_and_zone_map_must_exist(self):
        self.book['charge_sets'][0]['charges'][0]['pricing']['of'] = ['nope']
        self.assertProblem("引用了不存在的费项 'nope'")
        self.book['cards'][4]['destination']['zone_map'] = 'missing'
        self.assertProblem('找不到分区表')

    def test_load_raises_with_all_problems(self):
        path = BOOK_PATH.with_name('does-not-matter.json')
        with self.assertRaises(FileNotFoundError):
            load(path)
        self.book['schema'] = 'other'
        self.assertEqual(validate(self.book), ["schema: 应为 'freightpilot.rate-book/1'"])
        self.assertTrue(issubclass(RateBookError, ValueError))


if __name__ == '__main__':
    unittest.main()
