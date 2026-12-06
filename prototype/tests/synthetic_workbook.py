"""Build a synthetic quote workbook that mimics the real layouts found in P4-1 (Pachat #1016).

Every number is invented. The workbook reproduces the awkward parts of real
sheets: a title row, a header spanning two rows, merged destination cells,
notes under the table, a second table restarting further down the page, a
hidden sheet, numbers stored as text, and an empty threshold cell.
P4-3b adds a fee per weight band, cells saying 单询 / 拒运 instead of a
price, first and additional weight written in the header, and a sheet using
decimal commas, thousands dots and "a" between band ends.
"""
from openpyxl import Workbook


def build(path, *, broken=False):
    wb = Workbook()
    ws = wb.active
    ws.title = '纵向重量段'
    ws.append(['合成快递价目（虚构数据）'])
    ws.append(['目的国', '重量段(kg)', '运费(元/kg)', '挂号费(元/票)', '时效'])
    ws.append(['', '', '', '', ''])
    rows = [
        ['德国', '0-5', 58, 18, '7-10 个工作日'],
        [None, '5~20kg', 52, 18, None],
        [None, '20-50', '49', 18, None],
        ['法国', '0-5', 60, 20, '8-12 个工作日'],
        [None, '5-20', 55, 20, None],
    ]
    for row in rows:
        ws.append(row)
    ws.merge_cells('A4:A6')
    ws.merge_cells('A7:A8')
    ws.append([None])  # row 9 left empty
    ws.append(['备注：以上价格为虚构的合成数据'])
    ws.append(['目的国', '重量段(kg)', '运费(元/kg)', '挂号费(元/票)', '时效'])
    ws.append(['英国', '0-5', 62, 22, '6-9 个工作日'])
    ws.append([None, '5kg以上', 57, 22, None])
    ws.merge_cells('A12:A13')

    air = wb.create_sheet('横向重量档')
    air.append(['合成空运价目（虚构数据）'])
    air.append(['目的地', '货类', '21kg+', '45kg+', '100kg+', '时效'])
    air.append(['美国', '普货', 38, 34, 31, '3-5 天'])
    air.append(['美国', '带电', 41, 37, None, '4-6 天'])
    air.append(['美国', '敏感', '单询', '单询', '单询', None])
    air.append(['美国', '液体', '拒运', '拒运', '拒运', None])
    air.append(['美国', '纺织', 39, '单询', 30, '3-5 天'])

    parcel = wb.create_sheet('首重续重')
    parcel.append(['合成小包价目（虚构数据）'])
    parcel.append(['国家', '首重(kg)', '首重价', '续重(kg)', '续重价', '上限(kg)'])
    parcel.append(['英国', 0.5, 62, 0.5, 14, 30])

    band_fee = wb.create_sheet('处理费随档')
    band_fee.append(['合成快递价目，处理费按重量段收（虚构数据）'])
    band_fee.append(['目的国', '重量段(kg)', '运费(元/kg)', '处理费(元/票)'])
    band_fee.append(['意大利', '0-2', 45, 8])
    band_fee.append([None, '2-10', 40, 12])
    band_fee.append([None, '10-30', 38, 20])
    band_fee.merge_cells('A3:A5')

    header = wb.create_sheet('首重续重-表头')
    header.append(['合成小包价目，首重续重写在表头（虚构数据）'])
    header.append(['国家', '首重 0.5KG', '续重每 0.5KG'])
    header.append(['西班牙', 58, 13])
    header.append(['葡萄牙', '单询', '单询'])

    brazil = wb.create_sheet('巴西分区')
    brazil.append(['Tabela sintética (dados fictícios, BRL)'])
    brazil.append(['Peso (kg)', 'Z1', 'Z2'])
    brazil.append(['0 a 1', '15,90', '18,30'])
    brazil.append(['1 a 2,5', '12,40', '14,10'])
    brazil.append(['2,5 a 10', '9,80', 'Não atende'])
    brazil.append(['10 a 1.000', '8,75', 'Não atende'])

    cep = wb.create_sheet('CEP分区')
    cep.sheet_state = 'hidden'
    cep.append(['De', 'Até', 'Zona'])
    cep.append([1000000, 19999999, 'Z1'])
    cep.append([20000000, 99999999, 'Z2'])

    zone = wb.create_sheet('分区矩阵')
    zone.append(['合成卡派价目（虚构数据，USD）'])
    zone.append(['重量段', 'Z1', 'Z2', 'Z3'])
    zone.append(['0-10', 18, 22, 26])
    zone.append(['10-30', 35, 41, 48])
    zone.append([])
    zone.append(['超过 30kg 每增 1kg', 1.2, 1.5, 1.8])

    postcodes = wb.create_sheet('邮编分区')
    postcodes.sheet_state = 'hidden'
    postcodes.append(['起', '止', '分区'])
    postcodes.append([0, 29999, 'Z1'])
    postcodes.append([30000, 69999, 'Z2'])
    postcodes.append([70000, 99999, 'Z3'])

    fees = wb.create_sheet('费项')
    fees.append(['费目', '单位', '金额'])
    fees.append(['燃油附加费', '%', 12])
    fees.append(['报关费', '票', 150])
    fees.append(['文件费', '票', 35])

    if broken:
        ws['C5'] = '52元'               # text mixed into a price
        ws['D8'] = 25                    # registration fee differs within the 法国 card
        air['D3'] = '=C3-4'              # formula saved without a cached value
        parcel['B3'] = '半公斤'           # not a number
        zone['A4'] = '十到三十'           # unreadable band
        brazil['B4'] = '12.40'           # a decimal point where the template says decimal comma
        air['C7'] = '待定'                # a word the template does not list
    wb.save(path)
    return path
