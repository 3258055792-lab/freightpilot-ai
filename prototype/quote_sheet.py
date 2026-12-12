"""Customer quote sheet (P4-6): turn one priced, confirmed rate card into a sheet the operator sends by hand.

Rules:
- Prices are recomputed here from the rate store; nothing the browser sends is taken as a price.
- Only a quote with priced freight and no blocks can become a sheet. Other fees the system cannot price
  and a card whose sheet gives no validity dates need the operator's explicit acknowledgement.
- The markup is one percentage applied to every line, rounded half-up to cents per line; totals are summed
  from the rounded lines, per currency, with no currency conversion.
- The sheet's validity cannot run past the card's own validity, nor more than MAX_DAYS past the quote date.
- The customer part carries no cost, no markup and no source cells; those stay in `internal` for the operator.
- The previewed sheet is saved under its number; Excel is made from that saved copy only (rate_store.py),
  so the preview, the printout and the Excel file are the same sheet.
- Nothing is sent anywhere: the workbench only shows, prints or downloads it.

The quote format (header, markup style, terms) is a first version for the owner to adjust.
"""
import datetime as dt
import io
import secrets
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

CENT = Decimal('0.01')
MAX_DAYS = 90
MAX_MARKUP = Decimal('200')
DEFAULT_TERMS = [
    '本报价按上列货物信息计算，实际计费以货物到仓实测的重量、体积为准。',
    '舱位和船期以承运人最终确认为准。',
    '未列明的费用（如查验费、仓储费、目的港其他费用）按实际发生另计。',
]


class SheetError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def _text(value, name, limit, required=False):
    if value is None or value == '':
        if required:
            raise SheetError(400, f'请填写{name}')
        return ''
    if not isinstance(value, str):
        raise SheetError(400, f'{name}应为文字')
    value = value.strip()
    if required and not value:
        raise SheetError(400, f'请填写{name}')
    if len(value) > limit:
        raise SheetError(400, f'{name}不能超过 {limit} 个字')
    return value


def _money(value):
    return format(value.quantize(CENT, rounding=ROUND_HALF_UP), '.2f')


def _markup(value):
    try:
        percent = Decimal(str(value if value not in (None, '') else '0'))
    except InvalidOperation:
        raise SheetError(400, '加价比例应为数字')
    if not percent.is_finite() or percent < 0 or percent > MAX_MARKUP:
        raise SheetError(400, f'加价比例应在 0 到 {MAX_MARKUP}% 之间')
    return percent


def require_freight(result):
    """A manual freight band can leave only surcharges in the internal calculation."""
    if not result.get('lines') or any(p['kind'] == 'freight' for p in result.get('pending_lines') or []):
        raise SheetError(409, '基础运费尚未核定，请先人工询价或改选有运费的运价卡，再生成客户报价单')


def build(card, result, form, prepared_by, quote_date, shipment):
    """card: the confirmed card's facts (with validity); result: rate_model.calculate(); form: what the operator filled in."""
    if not isinstance(form, dict):
        raise SheetError(400, '报价单信息应为对象')
    if result.get('status') != 'ok':
        reasons = '；'.join(b['message'] for b in result.get('blocked') or []) or '试算没有通过'
        raise SheetError(409, '这次试算没有通过，不能出报价单：' + reasons)
    require_freight(result)
    pending = result.get('pending_lines') or []
    if pending and form.get('accept_pending') is not True:
        raise SheetError(409, '有费项系统算不了（' + '、'.join(p['name'] for p in pending) + '），请确认它们在报价单上写成「另计」后再生成')
    validity = card.get('validity') or {}
    if not validity.get('from') and not validity.get('until') and form.get('confirm_validity') is not True:
        raise SheetError(409, '这张运价卡的报价表没有写明有效期，请先人工确认运价仍然有效，再生成报价单')

    customer = _text(form.get('customer'), '客户名称', 100, required=True)
    company = _text(form.get('company'), '报价方抬头', 100)
    contact = _text(form.get('contact'), '联系方式', 200)
    note = _text(form.get('note'), '备注', 500)
    percent = _markup(form.get('markup_percent'))

    issued = dt.date.fromisoformat(quote_date)
    try:
        valid_until = dt.date.fromisoformat(form.get('valid_until') or '')
    except (TypeError, ValueError):
        raise SheetError(400, '请填写报价有效期（YYYY-MM-DD）')
    if valid_until < issued:
        raise SheetError(400, '报价有效期不能早于报价日')
    if (valid_until - issued).days > MAX_DAYS:
        raise SheetError(400, f'报价有效期最长 {MAX_DAYS} 天')
    if validity.get('until') and valid_until > dt.date.fromisoformat(validity['until']):
        raise SheetError(400, f'报价有效期不能晚于运价本身的有效期（{validity["until"]}）')

    terms = form.get('terms')
    if terms is None:
        terms = list(DEFAULT_TERMS)
    if not isinstance(terms, list) or len(terms) > 20:
        raise SheetError(400, '条款应为不超过 20 条的列表')
    terms = [t for t in (_text(t, '条款', 300) for t in terms) if t]

    factor = 1 + percent / 100
    lines, totals, cost = [], {}, {}
    for line in result['lines']:
        base = Decimal(line['amount'])
        amount = (base * factor).quantize(CENT, rounding=ROUND_HALF_UP)
        lines.append({'name': line['name'], 'amount': _money(amount), 'currency': line['currency']})
        totals[line['currency']] = totals.get(line['currency'], Decimal(0)) + amount
        cost[line['currency']] = cost.get(line['currency'], Decimal(0)) + base

    sheet = {
        'number': 'Q' + issued.strftime('%Y%m%d') + '-' + secrets.token_hex(3).upper(),
        'issued': issued.isoformat(),
        'valid_until': valid_until.isoformat(),
        'company': company,
        'contact': contact,
        'customer': customer,
        'prepared_by': prepared_by or '',
        'route': {'country': card.get('country') or '', 'mode': card.get('mode_label') or '', 'transit': card.get('transit') or ''},
        'cargo': {k: str(shipment[k]) for k in ('weight_kg', 'volume_m3', 'pieces') if shipment.get(k) not in (None, '')},
        'chargeable_weight_kg': result.get('chargeable_weight_kg'),
        'lines': lines,
        'totals': {k: _money(v) for k, v in sorted(totals.items())},
        'extra': [{'name': p['name']} for p in pending],
        'terms': terms,
        'note': note,
    }
    internal = {
        'book': card.get('book'), 'card': card.get('card') or result.get('card'),
        'file': result.get('source_file'), 'sha256': result.get('source_sha256'),
        'markup_percent': format(percent, 'f'),
        'cost_totals': {k: _money(v) for k, v in sorted(cost.items())},
        'warnings': result.get('warnings') or [],
    }
    return {'sheet': sheet, 'internal': internal}


def to_xlsx(sheet):
    """The customer part only, as .xlsx bytes."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, Side

    wb = Workbook()
    ws = wb.active
    ws.title = '报价单'
    ws.column_dimensions['A'].width = 34
    ws.column_dimensions['B'].width = 16
    ws.column_dimensions['C'].width = 10
    bold = Font(bold=True)
    thin = Side(style='thin', color='999999')
    row = 1

    def put(*values, font=None, border=False):
        nonlocal row
        for col, value in enumerate(values, start=1):
            cell = ws.cell(row=row, column=col, value=value)
            # Preserve preview text verbatim even when Excel would interpret it as a formula or error.
            if isinstance(value, str):
                cell.data_type = 's'
            if font:
                cell.font = font
            if border:
                cell.border = Border(top=thin, bottom=thin)
            if col == 2 and isinstance(value, (int, float, Decimal)):
                cell.number_format = '#,##0.00'
                cell.alignment = Alignment(horizontal='right')
        row += 1

    put(sheet['company'] or '报价单', font=Font(bold=True, size=14))
    put(sheet.get('notice') or '报价单 Quotation', font=bold)
    put('报价单号', sheet['number'])
    put('客户', sheet['customer'])
    put('报价日', sheet['issued'])
    put('有效期至', sheet['valid_until'])
    if sheet['prepared_by']:
        put('报价人', sheet['prepared_by'])
    if sheet['contact']:
        put('联系方式', sheet['contact'])
    row += 1
    route = sheet['route']
    put('线路', ' · '.join(v for v in (route['country'], route['mode'], ('时效 ' + route['transit']) if route['transit'] else '') if v))
    cargo = sheet['cargo']
    labels = {'weight_kg': ('实重', 'kg'), 'volume_m3': ('体积', 'm³'), 'pieces': ('件数', '件')}
    for key, value in cargo.items():
        put(labels[key][0], f'{value} {labels[key][1]}')
    if sheet['chargeable_weight_kg']:
        put('计费重', f'{sheet["chargeable_weight_kg"]} kg')
    row += 1
    put('费用', '金额', '币种', font=bold, border=True)
    for line in sheet['lines']:
        put(line['name'], Decimal(line['amount']), line['currency'])
    for currency, amount in sheet['totals'].items():
        put('合计', Decimal(amount), currency, font=bold, border=True)
    if sheet['extra']:
        row += 1
        put('以下费用不含在合计内，按实际发生另计：', font=bold)
        for item in sheet['extra']:
            put(item['name'], '另计')
    if sheet['terms']:
        row += 1
        put('条款', font=bold)
        for i, term in enumerate(sheet['terms'], start=1):
            put(f'{i}. {term}')
    if sheet['note']:
        row += 1
        put('备注', sheet['note'])
    for r in ws.iter_rows():
        for cell in r:
            if cell.column == 1:
                cell.alignment = Alignment(wrap_text=True, vertical='top')
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
