import copy
import json
import unittest
from pathlib import Path

from rate_model import calculate, load, validate, RateBookError

BOOK_PATH = Path(__file__).resolve().parents[2] / 'data/sample/rate-model/synthetic-book.json'
DAY = '2026-12-10'


class CalculationTestCase(unittest.TestCase):
    def calc(self, card, date=DAY, book=None, **shipment):
        result = calculate(book or self.book, card, shipment, date)
        for scenario in [result, *result.get('other_scenarios', {}).values()]:
            for line in scenario['lines']:
                self.assertNotIn('E+', line['detail'])
        return result


class RateModelTests(CalculationTestCase):
    @classmethod
    def setUpClass(cls):
        cls.book = load(BOOK_PATH)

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

    def test_volumetric_weight_on_a_whole_kilogram_is_not_rounded_up(self):
        # Pachat #1280: 1000000/6000 rounded first gave 0.18 m³ → 30.000…06 kg, billed as 30.5 kg.
        cases = [('0.06', '10.0'), ('0.18', '30.0'), ('0.21', '35.0'), ('0.3', '50.0'), ('0.27', '45.0')]
        for volume, kg in cases:
            with self.subTest(volume=volume):
                r = self.calc('L1-EXPRESS-DE', destination_country='德国', category='普货', weight_kg='1', volume_m3=volume)
                freight = next(line for line in r['lines'] if line['charge'] == 'freight')
                self.assertIn(f'：{kg} kg ×', freight['detail'])
        for divisor, volume, kg in (('6000', '0.18', '30'), ('6000', '0.3', '50'), ('5000', '0.2', '40'),
                                    ('7000', '0.21', '30'), ('3000', '0.09', '30'), ('6000', '0.24', '40')):
            with self.subTest(divisor=divisor, volume=volume):
                book = copy.deepcopy(self.book)
                card = next(c for c in book['cards'] if c['id'] == 'L1-EXPRESS-DE')
                card['volumetric'] = {'divisor_cm3_per_kg': divisor}
                r = self.calc('L1-EXPRESS-DE', book=book, destination_country='德国', category='普货',
                              weight_kg='1', volume_m3=volume)
                self.assertEqual(r['chargeable_weight_kg'], f'{kg}.00')
                freight = next(line for line in r['lines'] if line['charge'] == 'freight')
                self.assertIn(f'：{kg}.0 kg ×', freight['detail'])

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
        self.assertIn('报价表没有写明有效期，合计不算完成报价，请人工确认仍然有效', r['warnings'])
        self.assertFalse(r['complete'])  # 没写有效期：只能算部分合计
        r = self.calc('L3-SEA-LCL-BR', destination_country='巴西', category='普货', weight_kg='400', volume_m3='1.5')
        self.assertEqual(self.amounts(r)['freight'], '240.00')
        self.assertEqual(self.codes(self.calc('L3-SEA-LCL-BR', destination_country='巴西', category='普货',
                                              weight_kg='1000', volume_m3='1')), {'OUT_OF_LIMIT'})

    def test_limits_require_the_facts_needed_to_check_them(self):
        shipment = dict(destination_country='巴西', category='普货', volume_m3='3')
        missing = self.calc('L3-SEA-LCL-BR', **shipment)
        self.assertEqual(self.codes(missing), {'MISSING_INPUT'})
        self.assertIn('毛重', missing['blocked'][0]['message'])
        self.assertEqual(self.calc('L3-SEA-LCL-BR', weight_kg='1500', **shipment)['status'], 'ok')
        self.assertEqual(self.codes(self.calc('L3-SEA-LCL-BR', weight_kg='1500.01', **shipment)), {'OUT_OF_LIMIT'})
        book = copy.deepcopy(self.book)
        card = next(c for c in book['cards'] if c['id'] == 'L3-SEA-LCL-BR')
        card['limits'] = {'max_weight_kg': '3000'}
        self.assertEqual(self.codes(self.calc(card['id'], book=book, **shipment)), {'MISSING_INPUT'})
        card['limits'] = {}
        self.assertEqual(self.calc(card['id'], book=book, **shipment)['status'], 'ok')

    def test_discrete_counts_must_be_whole_and_match_the_piece_list(self):
        shipment = dict(destination_country='德国', category='普货', weight_kg='12.5', volume_m3='0.06')
        for field in ('pieces', 'sku_count', 'product_count'):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, '整数'):
                self.calc('L1-EXPRESS-DE', **shipment, **{field: '1.5'})
        with self.assertRaisesRegex(ValueError, '整数'):
            self.calc('L6-SEA-FCL-US', destination_country='美国', category='普货', weight_kg='20000', containers={'40HQ': '1.5'})
        with self.assertRaisesRegex(ValueError, '明细'):
            self.calc('L1-EXPRESS-DE', **shipment, pieces='2', pieces_detail=[{'weight_kg': '12.5'}])
        self.assertEqual(self.calc('L1-EXPRESS-DE', **shipment, pieces='1.0', pieces_detail=[{'weight_kg': '12.5'}])['status'], 'ok')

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


class RateModelGapTests(CalculationTestCase):
    """P4-2b: rules found in the real sheets (Pachat #1030), on synthetic cards L7–L10."""

    @classmethod
    def setUpClass(cls):
        cls.book = load(BOOK_PATH)

    def amounts(self, result):
        self.assertEqual(result['status'], 'ok', result['blocked'])
        return {line['charge']: line['amount'] for line in result['lines']}

    def codes(self, result):
        self.assertEqual((result['status'], result['lines'], result['totals']), ('blocked', [], {}))
        return {b['code'] for b in result['blocked']}

    def fr(self, **extra):
        base = dict(destination_country='法国', category='普货')
        base.update(extra)
        return self.calc('L7-EXPRESS-FR-DDP', **base)

    def test_small_parcel_skips_value_fees_piece_fees_and_volumetric(self):
        r = self.fr(weight_kg='12', volume_m3='0.12', declared_value={'amount': '100', 'currency': 'EUR'},
                    pieces_detail=[{'weight_kg': '6', 'length_cm': '50', 'width_cm': '40', 'height_cm': '30'}] * 2)
        self.assertEqual(self.amounts(r), {'freight': '660.00'})
        self.assertEqual(r['chargeable_weight_kg'], '12.00')

    def test_value_tax_and_stacked_piece_surcharges(self):
        r = self.fr(weight_kg='40', volume_m3='0.456', declared_value={'amount': '400', 'currency': 'EUR'},
                    pieces_detail=[{'weight_kg': '35', 'length_cm': '130', 'width_cm': '40', 'height_cm': '30'},
                                   {'weight_kg': '5', 'length_cm': '100', 'width_cm': '60', 'height_cm': '50'}])
        self.assertEqual(r['chargeable_weight_kg'], '76.00')
        self.assertEqual(self.amounts(r), {'freight': '3800.00', 'clearance': '15.00',
                                           'oversize': '240.00', 'overweight': '80.00'})
        self.assertEqual(r['totals'], {'CNY': '4120.00', 'EUR': '15.00'})
        self.assertFalse(r['complete'])
        self.assertEqual([(p['charge'], p['kind'], p['type']) for p in r['pending_lines']], [('vat', 'tax', 'manual')])
        oversize = next(line for line in r['lines'] if line['charge'] == 'oversize')
        self.assertEqual(oversize['detail'], '2 件符合条件，逐件计收')

    def test_or_condition_triggers_on_either_side(self):
        r = self.fr(weight_kg='12', volume_m3='0.12', declared_value={'amount': '100', 'currency': 'EUR'},
                    pieces_detail=[{'weight_kg': '2', 'length_cm': '30', 'width_cm': '20', 'height_cm': '10'}] * 6)
        self.assertEqual(self.amounts(r)['clearance'], '15.00')
        self.assertNotIn('vat', self.amounts(r))

    def test_value_threshold_in_another_currency_is_not_converted(self):
        r = self.fr(weight_kg='12', volume_m3='0.12', declared_value={'amount': '400', 'currency': 'USD'},
                    pieces_detail=[{'weight_kg': '6', 'length_cm': '50', 'width_cm': '40', 'height_cm': '30'}] * 2)
        self.assertEqual(self.codes(r), {'CURRENCY_MIX'})

    def test_missing_piece_detail_or_value_blocks(self):
        self.assertEqual(self.codes(self.fr(weight_kg='12', volume_m3='0.12',
                                            declared_value={'amount': '100', 'currency': 'EUR'})), {'MISSING_INPUT'})
        self.assertEqual(self.codes(self.fr(weight_kg='12', volume_m3='0.12', pieces_detail=[
            {'weight_kg': '6', 'length_cm': '50', 'width_cm': '40', 'height_cm': '30'}] * 2)), {'MISSING_INPUT'})

    def test_cod_fee_free_city_and_rejection_scenario(self):
        r = self.calc('L8-COD-SA', destination_country='沙特阿拉伯', category='普货', weight_kg='2.2', city='吉达',
                      cod_amount={'amount': '500', 'currency': 'SAR'})
        self.assertEqual(self.amounts(r), {'freight': '46.00', 'cod_fee': '15.00'})
        self.assertEqual(r['totals'], {'SAR': '61.00'})
        self.assertTrue(r['complete'])
        self.assertEqual(r['scenario'], '签收')
        rejected = r['other_scenarios']['拒签']
        self.assertEqual({l['charge']: l['amount'] for l in rejected['lines']}, {'freight': '46.00', 'reject': '25.00'})
        self.assertEqual(rejected['totals'], {'SAR': '71.00'})

    def test_actual_cost_is_listed_never_estimated(self):
        r = self.calc('L8-COD-SA', destination_country='沙特阿拉伯', category='普货', weight_kg='2.2', city='塔布克',
                      cod_amount={'amount': '200', 'currency': 'SAR'})
        self.assertEqual(self.amounts(r), {'freight': '46.00', 'cod_fee': '10.00', 'delivery': '15.00'})
        self.assertEqual(r['totals'], {'SAR': '71.00'})
        self.assertFalse(r['complete'])
        self.assertEqual([(p['charge'], p['note']) for p in r['pending_lines']], [('remote', '按实结算，派送后据实收取')])
        self.assertEqual(r['pending_lines'][0]['type'], 'actual')
        self.assertIn('含待人工核定的费项（按实结算、人工核定条款或税费），合计不包括这些费用，处理完之前报价不算完成', r['warnings'])

    def test_cod_needs_amount_and_city(self):
        self.assertEqual(self.codes(self.calc('L8-COD-SA', destination_country='沙特阿拉伯', category='普货',
                                              weight_kg='2.2', city='吉达')), {'MISSING_INPUT'})
        self.assertEqual(self.codes(self.calc('L8-COD-SA', destination_country='沙特阿拉伯', category='普货', weight_kg='2.2',
                                              cod_amount={'amount': '500', 'currency': 'SAR'})), {'MISSING_INPUT'})

    def test_minimum_quantity_city_price_and_sku_fee(self):
        r = self.calc('L9-SEA-LCL-BR-CITY', destination_country='巴西', category='普货', volume_m3='1.2', city='圣保罗',
                      sku_count='5')
        self.assertEqual(self.amounts(r), {'freight_sp': '260.00', 'sku_fee': '100.00'})
        self.assertTrue(r['lines'][0]['detail'].startswith('不足最低计费量 2 m3，按最低量计'))
        r = self.calc('L9-SEA-LCL-BR-CITY', destination_country='巴西', category='普货', volume_m3='3', city='里约热内卢',
                      sku_count='2')
        self.assertEqual(self.amounts(r), {'freight_rj': '435.00'})

    def test_city_not_on_sheet_has_no_freight(self):
        r = self.calc('L9-SEA-LCL-BR-CITY', destination_country='巴西', category='普货', volume_m3='3', city='马瑙斯',
                      sku_count='2')
        self.assertEqual(self.codes(r), {'MISSING_RATE'})

    def test_additional_steps_are_plain_integers_including_zero(self):
        for weight, steps, amount in [('21', '40', '268.00'), ('0.5', '0', '28.00')]:
            with self.subTest(weight=weight):
                r = self.calc('L8-COD-SA', destination_country='沙特阿拉伯', category='普货', weight_kg=weight,
                              city='吉达', cod_amount={'amount': '500', 'currency': 'SAR'})
                self.assertEqual(self.amounts(r)['freight'], amount)
                self.assertIn(f'续 {steps} × 0.5', r['lines'][0]['detail'])

    def test_beyond_steps_are_plain_integers(self):
        book = copy.deepcopy(self.book)
        card = next(c for c in book['cards'] if c['id'] == 'L10-TRUCK-US-BEYOND')
        card['charges'][0]['pricing']['beyond']['step'] = '0.5'
        r = self.calc(card['id'], book=book, destination_country='美国', category='普货', weight_kg='50',
                      postcode='30301')
        self.assertEqual(self.amounts(r)['freight'], '101.00')
        self.assertIn('计 40 步', r['lines'][0]['detail'])

    def test_zone_beyond_last_tier_adds_per_step(self):
        for weight, amount in [('8', '22.00'), ('30', '41.00'), ('34.2', '48.50')]:
            with self.subTest(weight=weight):
                r = self.calc('L10-TRUCK-US-BEYOND', destination_country='美国', category='普货', weight_kg=weight,
                              postcode='30301')
                self.assertEqual(self.amounts(r)['freight'], amount)


class RateModelClauseTests(CalculationTestCase):
    """P4-2c: manual clauses, taxes left to a person, and six general rules (Pachat #1044, #1045)."""

    @classmethod
    def setUpClass(cls):
        cls.book = load(BOOK_PATH)

    def amounts(self, result):
        self.assertEqual(result['status'], 'ok', result['blocked'])
        return {line['charge']: line['amount'] for line in result['lines']}

    def au(self, **extra):
        base = dict(destination_country='澳大利亚', category='普货')
        base.update(extra)
        return self.calc('L11-EXPRESS-AU', **base)

    def test_once_per_shipment_cap_and_minimum(self):
        r = self.au(weight_kg='68', declared_value={'amount': '800', 'currency': 'AUD'}, pieces_detail=[
            {'weight_kg': '25', 'length_cm': '105', 'width_cm': '40', 'height_cm': '30'},
            {'weight_kg': '22', 'length_cm': '50', 'width_cm': '50', 'height_cm': '40.5'},
            {'weight_kg': '21', 'length_cm': '101', 'width_cm': '20', 'height_cm': '20'}])
        self.assertEqual(r['chargeable_weight_kg'], '68.00')
        self.assertEqual(self.amounts(r), {'freight': '2584.00', 'handling': '75.00', 'oversize_once': '200.00',
                                           'clearance': '20.00'})
        details = {l['charge']: l['detail'] for l in r['lines']}
        self.assertEqual(details['oversize_once'], '2 件符合条件，整票只收一次')
        self.assertEqual(details['handling'], '3 件符合条件，逐件计收，超过封顶按 75')
        self.assertEqual(r['totals'], {'AUD': '20.00', 'CNY': '2859.00'})
        self.assertTrue(r['complete'])

    def test_sides_rounded_down_before_volume_and_tax_left_to_a_person(self):
        r = self.au(category='带电', weight_kg='2', declared_value={'amount': '4000', 'currency': 'AUD'},
                    insured_amount={'amount': '2000', 'currency': 'AUD'}, optional_charges=['insurance'],
                    pieces_detail=[{'weight_kg': '2', 'length_cm': '60.9', 'width_cm': '60.9', 'height_cm': '60.9'}])
        self.assertEqual(r['chargeable_weight_kg'], '43.20')
        self.assertEqual(self.amounts(r), {'freight': '1653.00', 'clearance': '60.00', 'insurance': '30.00'})
        self.assertEqual(r['totals'], {'AUD': '90.00', 'CNY': '1653.00'})
        self.assertFalse(r['complete'])
        self.assertEqual([(p['charge'], p['kind'], p['type']) for p in r['pending_lines']],
                         [('gst', 'tax', 'manual'), ('battery', 'surcharge', 'manual')])
        self.assertIn('税费不由系统计算，须人工核定', r['warnings'])

    def test_volume_from_pieces_needs_every_side(self):
        r = self.au(weight_kg='2', declared_value={'amount': '100', 'currency': 'AUD'},
                    pieces_detail=[{'weight_kg': '2'}])
        self.assertEqual(r['status'], 'blocked')
        self.assertIn('MISSING_INPUT', {b['code'] for b in r['blocked']})

    def test_missing_declared_value_blocks_on_the_value_fee(self):
        r = self.au(weight_kg='2', pieces_detail=[{'weight_kg': '2', 'length_cm': '20', 'width_cm': '20', 'height_cm': '20'}])
        self.assertEqual(r['status'], 'blocked')  # the clearance fee needs the declared value
        self.assertEqual({b['code'] for b in r['blocked']}, {'MISSING_INPUT'})
        self.assertTrue(all('清关服务费' in b['message'] for b in r['blocked']))

    def test_higher_of_two_methods(self):
        r = self.calc('L12-PARCEL-NZ', destination_country='新西兰', category='普货', weight_kg='3',
                      pieces_detail=[{'weight_kg': '3', 'length_cm': '40', 'width_cm': '30', 'height_cm': '20'}])
        self.assertEqual(self.amounts(r), {'freight': '150.00'})
        self.assertTrue(r['lines'][0]['detail'].startswith('取较高者。按计费重量：'))
        r = self.calc('L12-PARCEL-NZ', destination_country='新西兰', category='普货', weight_kg='6',
                      pieces_detail=[{'weight_kg': '6', 'length_cm': '30', 'width_cm': '20', 'height_cm': '10'}])
        self.assertEqual(self.amounts(r), {'freight': '216.00'})
        r = self.calc('L12-PARCEL-NZ', destination_country='新西兰', category='普货', weight_kg='6',
                      pieces_detail=[{'weight_kg': '3', 'length_cm': '30', 'width_cm': '20', 'height_cm': '10'}] * 2)
        self.assertEqual({b['code'] for b in r['blocked']}, {'MISSING_INPUT'})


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

    def test_gap_rules_are_checked(self):
        cards = {c['id']: c for c in self.book['cards']}
        vat = cards['L7-EXPRESS-FR-DDP']['charges'][1]
        del vat['when'][0]['currency']
        self.assertProblem('必须写明门槛的币种')
        cards['L7-EXPRESS-FR-DDP']['charges'][3]['pricing'] = {'type': 'first_additional', 'first': '1', 'first_amount': '1',
                                                              'step': '1', 'step_amount': '1'}
        self.assertProblem('逐件费项只支持')
        cards['L10-TRUCK-US-BEYOND']['charges'][0]['pricing']['tiers'][-1]['mode'] = 'rate'
        self.assertProblem('末档必须有上限且为整档一口价')
        cards['L7-EXPRESS-FR-DDP']['charges'][2]['when'] = [{'any': [{'field': 'pieces', 'op': 'gt', 'value': '5'}]}]
        self.assertProblem('「或」条件至少两项')
        cards['L8-COD-SA']['charges'][2]['when'] = [{'field': 'city', 'op': 'gt', 'value': '1'}]
        self.assertProblem('city 是文字，不能比大小')
        cards['L8-COD-SA']['charges'][4]['scenarios'] = ['改派']
        self.assertProblem("场景 '改派' 不在本卡的 scenarios 里")
        cards['L11-EXPRESS-AU']['charges'][5]['pricing'] = {'type': 'rate', 'rate': '1'}
        self.assertProblem('税费暂不由系统计算')
        cards['L11-EXPRESS-AU']['charges'][6]['pricing'] = {'type': 'manual'}
        self.assertProblem('人工核定条款必须写明条款内容')
        cards['L11-EXPRESS-AU']['charges'][0]['charge_once'] = True
        self.assertProblem('只用于逐件判断的费项')
        cards['L11-EXPRESS-AU']['charges'][3]['minimum'] = '70'
        self.assertProblem('最低收费不能高于封顶')
        cards['L12-PARCEL-NZ']['charges'][0]['pricing']['options'].pop()
        self.assertProblem('至少两种算法')

    def test_load_raises_with_all_problems(self):
        path = BOOK_PATH.with_name('does-not-matter.json')
        with self.assertRaises(FileNotFoundError):
            load(path)
        self.book['schema'] = 'other'
        self.assertEqual(validate(self.book), ["schema: 应为 'freightpilot.rate-book/1'"])
        self.assertTrue(issubclass(RateBookError, ValueError))


if __name__ == '__main__':
    unittest.main()


class ValidityStateTests(unittest.TestCase):
    def test_states_on_the_quote_day(self):
        import datetime as dt
        from rate_model import validity_state
        day = dt.date(2026, 12, 10)
        self.assertEqual(validity_state({}, day), 'unknown')
        self.assertEqual(validity_state(None, day), 'unknown')
        self.assertEqual(validity_state({'until': '2026-12-09'}, day), 'expired')
        self.assertEqual(validity_state({'until': '2026-12-10'}, day), 'valid')
        self.assertEqual(validity_state({'from': '2026-12-11'}, day), 'not_yet')
        self.assertEqual(validity_state({'from': '2026-12-01', 'until': '2026-12-31'}, day), 'valid')
