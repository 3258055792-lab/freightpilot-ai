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
import re
import secrets
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

CENT = Decimal('0.01')
MAX_DAYS = 90
MAX_MARKUP = Decimal('200')
# XML 1.0 excludes e.g. manual page breaks pasted from a word processor.
INVALID_XLSX_TEXT = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]')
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


def require_exportable(sheet, *, saved=False):
    """Check the customer copy before approval. Never silently change an approved document."""
    labels = {'company': '报价方抬头', 'customer': '客户名称', 'contact': '联系方式', 'terms': '条款',
              'prepared_by': '报价人', 'note': '备注', 'cargo': '货物信息', 'route': '线路',
              'lines': '费用', 'extra': '另计费用'}

    def check(value, label):
        if isinstance(value, (list, dict)):
            for item in value.values() if isinstance(value, dict) else value:
                check(item, label)
        elif isinstance(value, str) and INVALID_XLSX_TEXT.search(value):
            raise SheetError(409 if saved else 400, f'{label}含有 Excel 无法保存的字符，请清除特殊控制符后重新预览')

    for field, value in sheet.items():
        check(value, labels.get(field, '报价单'))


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

    cargo = {k: str(shipment[k]) for k in ('weight_kg', 'volume_m3', 'pieces') if shipment.get(k) not in (None, '')}
    if card.get('needs_postcode'):
        # A zoned rate applies to this postcode. Preserve leading zeroes and separators as text.
        postcode = shipment.get('postcode')
        cargo['postcode'] = _text(str(postcode) if type(postcode) is int else postcode, '收件邮编', 20, required=True)
    sheet = {
        'number': 'Q' + issued.strftime('%Y%m%d') + '-' + secrets.token_hex(3).upper(),
        'issued': issued.isoformat(),
        'valid_until': valid_until.isoformat(),
        'company': company,
        'contact': contact,
        'customer': customer,
        'prepared_by': prepared_by or '',
        'route': {'country': card.get('country') or '', 'mode': card.get('mode_label') or '', 'transit': card.get('transit') or ''},
        'cargo': cargo,
        'chargeable_weight_kg': result.get('chargeable_weight_kg'),
        'lines': lines,
        'totals': {k: _money(v) for k, v in sorted(totals.items())},
        'extra': [{'name': p['name']} for p in pending],
        'terms': terms,
        'note': note,
    }
    require_exportable(sheet)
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
    from unicodedata import east_asian_width

    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.worksheet.page import PageMargins

    wb = Workbook()
    ws = wb.active
    ws.title = '报价单'
    widths = (30, 46, 14)
    for column, width in zip('ABC', widths):
        ws.column_dimensions[column].width = width
    ws.sheet_view.showGridLines = False
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.page_setup.orientation = ws.ORIENTATION_PORTRAIT
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = 1, 0
    ws.page_margins = PageMargins(left=0.45, right=0.45, top=0.5, bottom=0.55, header=0.2, footer=0.25)
    ws.print_options.horizontalCentered = True
    ws.print_title_rows = '1:3'  # Keep issuer, demo notice and quote number on every printed page.
    ws.oddFooter.center.text = '&P / &N'

    ink, clay, paper, wash = '1F1E1B', 'A94F30', 'FAF9F5', 'F6E9E2'
    rules = Border(bottom=Side(style='thin', color='E6E3D9'))

    def style(color=ink, background='FFFFFF', size=11, bold=False, height=23):
        return Font(name='Calibri', size=size, bold=bold, color=color), PatternFill('solid', fgColor=background), height

    styles = {
        'title': style('FFFFFF', ink, 17, True, 38),
        'notice': style(clay, wash, 12, True, 29),
        'section': style(ink, 'F3F1EA', bold=True, height=26),
        'label': style('615E55', paper, 10, True),
        'value': style(),
        'header': style('FFFFFF', ink, bold=True, height=27),
        'fee': style(),
        'total': style(clay, wash, 13, True, 30),
        'term': style('3D3C37', paper, 10),
    }
    row = 1

    def put(*values, role='value'):
        nonlocal row
        # Headings and clauses span A:C. Labelled fields keep the approved value in B.
        if len(values) < 3:
            ws.merge_cells(start_row=row, end_row=row, start_column=len(values), end_column=3)
        height = 0
        for col, value in enumerate(values, start=1):
            cell = ws.cell(row=row, column=col, value=value)
            font, fill, minimum = styles['label' if role == 'value' and col == 1 else role]
            cell.font, cell.fill = font, fill
            height = max(height, minimum)
            if role == 'fee':
                cell.border = rules
            align = ('left', 'right', 'center')[col - 1] if len(values) == 3 else 'left'
            cell.alignment = Alignment(horizontal=align, vertical='center', indent=0 if align == 'center' else 1,
                                       wrap_text=isinstance(value, str))
            # Preserve preview text verbatim even when Excel would interpret it as a formula or error.
            if isinstance(value, str):
                cell.data_type = 's'
                # Merged cells have no reliable auto-fit. Allow for CJK glyphs and explicit line breaks.
                width = sum(widths[col - 1:]) if col == len(values) else widths[col - 1]
                capacity = max(1, int((width - 4) * 9.5 / font.sz))
                lines = 0
                for part in value.expandtabs(4).splitlines():
                    units = sum(2 if east_asian_width(ch) in 'WF' else 1 for ch in part)
                    lines += max(1, (units + capacity - 1) // capacity)
                height = max(height, 6 + lines * (font.sz + 6))
            elif col == 2 and isinstance(value, (int, float, Decimal)):
                cell.number_format = '#,##0.00'
        ws.row_dimensions[row].height = min(height, 409)
        row += 1

    put(sheet['company'] or '报价单', role='title')
    put(sheet.get('notice') or '报价单 Quotation', role='notice' if sheet.get('notice') else 'section')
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
    labels = {'weight_kg': ('实重', 'kg'), 'volume_m3': ('体积', 'm³'), 'pieces': ('件数', '件'), 'postcode': ('收件邮编', '')}
    for key, value in cargo.items():
        name, unit = labels[key]
        put(name, f'{value} {unit}' if unit else value)
    if sheet['chargeable_weight_kg']:
        put('计费重', f'{sheet["chargeable_weight_kg"]} kg')
    row += 1
    put('费用', '金额', '币种', role='header')
    for line in sheet['lines']:
        put(line['name'], Decimal(line['amount']), line['currency'], role='fee')
    for currency, amount in sheet['totals'].items():
        put('合计', Decimal(amount), currency, role='total')
    if sheet['extra']:
        row += 1
        put('以下费用不含在合计内，按实际发生另计：', role='section')
        for item in sheet['extra']:
            put(item['name'], '另计')
    if sheet['terms']:
        row += 1
        put('条款', role='section')
        for i, term in enumerate(sheet['terms'], start=1):
            put(f'{i}. {term}', role='term')
    if sheet['note']:
        row += 1
        put('备注', sheet['note'])
    ws.print_area = f'A1:C{ws.max_row}'
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
