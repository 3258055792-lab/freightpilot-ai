"""Operator-scoped shipment history. The immutable quote sheet is the order snapshot.

The inquiry text stays in the short-lived job. Only its identifier, revision and
the facts actually priced on the server belong in the durable register.
"""
import json
import secrets


class FlowError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


def install(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS shipment_inquiries (
            id TEXT NOT NULL, revision INTEGER NOT NULL, owner TEXT NOT NULL,
            opened TEXT NOT NULL, PRIMARY KEY(id, revision)
        );
        CREATE INDEX IF NOT EXISTS shipment_by_owner ON shipment_inquiries(owner, opened);
        CREATE TABLE IF NOT EXISTS shipment_results (
            id TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL,
            at TEXT NOT NULL, activity TEXT NOT NULL, facts TEXT,
            PRIMARY KEY(id, revision), FOREIGN KEY(id, revision) REFERENCES shipment_inquiries(id, revision)
        );
        CREATE TABLE IF NOT EXISTS shipment_quotes (
            seq INTEGER PRIMARY KEY, id TEXT NOT NULL, revision INTEGER NOT NULL,
            number TEXT UNIQUE NOT NULL REFERENCES quote_sheets(number),
            cells TEXT NOT NULL,
            FOREIGN KEY(id, revision) REFERENCES shipment_inquiries(id, revision),
            UNIQUE(id, number)
        );
        CREATE INDEX IF NOT EXISTS shipment_history ON shipment_quotes(id, revision, seq);
        CREATE TRIGGER IF NOT EXISTS shipment_quote_frozen BEFORE UPDATE ON quote_sheets
            WHEN EXISTS (SELECT 1 FROM shipment_quotes WHERE number=OLD.number)
            BEGIN SELECT RAISE(ABORT, 'shipment quotes are immutable'); END;
        CREATE TRIGGER IF NOT EXISTS shipment_quote_keep BEFORE DELETE ON quote_sheets
            WHEN EXISTS (SELECT 1 FROM shipment_quotes WHERE number=OLD.number)
            BEGIN SELECT RAISE(ABORT, 'shipment quotes are immutable'); END;
        CREATE TABLE IF NOT EXISTS shipment_orders (
            id TEXT PRIMARY KEY NOT NULL, number TEXT NOT NULL UNIQUE,
            by TEXT NOT NULL, at TEXT NOT NULL, confirmation TEXT NOT NULL,
            FOREIGN KEY(id, number) REFERENCES shipment_quotes(id, number)
        );
    """)
    for table in ('shipment_inquiries', 'shipment_results', 'shipment_quotes', 'shipment_orders'):
        for operation in ('UPDATE', 'DELETE'):
            db.execute(f"""CREATE TRIGGER IF NOT EXISTS {table}_no_{operation}
                            BEFORE {operation} ON {table}
                            BEGIN SELECT RAISE(ABORT, 'shipment records are immutable'); END;""")


def current(db, key, actor):
    if not isinstance(key, str) or not key or len(key) > 40:
        raise FlowError(400, '请提供有效的业务编号')
    row = db.execute("""
        SELECT i.id, i.revision, i.opened,
            (SELECT number FROM shipment_quotes q WHERE q.id=i.id AND q.revision=i.revision
             ORDER BY seq DESC LIMIT 1) AS number
        FROM shipment_inquiries i WHERE i.id=? AND i.owner=? ORDER BY i.revision DESC LIMIT 1
    """, (key, actor)).fetchone()
    if not row:
        raise FlowError(404, '找不到这票询价')
    return dict(row)


def order_for(db, key):
    row = db.execute('SELECT * FROM shipment_orders WHERE id=?', (key,)).fetchone()
    return dict(row) if row else None


def editable(db, ref, actor):
    if not isinstance(ref, dict) or type(ref.get('revision')) is not int or 'number' not in ref:
        raise FlowError(400, '缺少询价版本，请刷新后重试')
    head = current(db, ref.get('id'), actor)
    if order_for(db, head['id']):
        raise FlowError(409, '这票已下单，不能改写订单或报价')
    if head['revision'] != ref['revision'] or head['number'] != ref['number']:
        raise FlowError(409, '这票已有新版询价或报价，请刷新后核对最新版本')
    return head


def open_inquiry(db, ref, actor, at):
    with db:
        db.execute('BEGIN IMMEDIATE')
        if ref == {}:
            key = 'FP-' + at[:10].replace('-', '') + '-' + secrets.token_hex(5).upper()
            revision = 1
        else:
            head = editable(db, ref, actor)
            key, revision = head['id'], head['revision'] + 1
        db.execute('INSERT INTO shipment_inquiries VALUES (?, ?, ?, ?)', (key, revision, actor, at))
        return current(db, key, actor)


def finish(db, data, actor, at):
    """Store tool counters and typed pricing inputs only, never model output or the transcript."""
    ref = data['flow']
    with db:
        db.execute('BEGIN IMMEDIATE')
        editable(db, ref, actor)
        facts = data.get('facts')
        db.execute('INSERT INTO shipment_results VALUES (?,?,?,?,?,?)',
                   (ref['id'], ref['revision'], data['status'], at, json.dumps(data['activity']),
                    json.dumps(facts, ensure_ascii=False) if facts else None))
    return {'saved': True}


def link_quote(db, ref, actor, number, result):
    # Called inside the same write transaction that creates the immutable preview.
    head = editable(db, ref, actor)
    cells = []
    for line in result.get('lines', []):
        src = line.get('source') or {}
        if src.get('cell'):
            cells.append({'sheet': src.get('sheet', ''), 'cell': src['cell']})
    db.execute('INSERT INTO shipment_quotes(id,revision,number,cells) VALUES (?,?,?,?)',
               (head['id'], head['revision'], number, json.dumps(cells, ensure_ascii=False)))
    return {**head, 'number': number}


def check_current_quote(db, number, actor):
    row = db.execute('SELECT id FROM shipment_quotes WHERE number=?', (number,)).fetchone()
    if row and current(db, row['id'], actor)['number'] != number:
        raise FlowError(409, '这张报价已被新版本替代，不能再审批或导出')


def create_order(db, data, actor, clock, validate):
    """The operator records customer confirmation independently of internal approval."""
    ref = data.get('confirmation')
    if data.get('confirmed') is not True or not isinstance(ref, str) or not 1 <= len(ref.strip()) <= 120:
        raise FlowError(400, '请先核实客户确认并填写确认凭据编号（最多 120 字）')
    with db:
        db.execute('BEGIN IMMEDIATE')
        head = current(db, data.get('id'), actor)
        number = head['number']
        if not number or data.get('number') != number:
            raise FlowError(409, '必须按这票当前版本的报价单下单')
        existing = order_for(db, head['id'])
        if existing:
            if existing['number'] != number or existing['confirmation'] != ref.strip():
                raise FlowError(409, '这票已登记客户确认，不能覆盖原凭据')
            return existing
        row = db.execute("""SELECT s.* FROM quote_sheets s JOIN quote_sheet_decisions d
                            ON d.number=s.number WHERE s.number=? AND d.decision='approve'""",
                         (number,)).fetchone()
        if not row:
            raise FlowError(409, '当前报价单尚未获人工批准，不能下单')
        at = clock()
        block = validate(db, row, at)
        if block:
            raise FlowError(409, block)
        db.execute('INSERT INTO shipment_orders VALUES (?,?,?,?,?)', (head['id'], number, actor, at, ref.strip()))
        return order_for(db, head['id'])


def quote_summary(row):
    built = json.loads(row['body_json'])
    sheet, internal = built['sheet'], built['internal']
    return {'number': row['number'], 'revision': row['revision'], 'at': row['created_at'],
            'decision': row['decision'], 'reviewedBy': row['reviewer'], 'reviewedAt': row['at'],
            'customer': sheet['customer'], 'totals': sheet['totals'], 'route': sheet['route'],
            'cargo': sheet['cargo'], 'terms': sheet['terms'], 'validUntil': sheet['valid_until'],
            'lines': sheet['lines'], 'pending': sheet['extra'], 'notice': sheet.get('notice', ''),
            'source': {'card': row['card_id'], 'book': row['book'], 'file': internal.get('file'),
                       'reviewId': json.loads(row['request_json'])['review_id'],
                       'sha256': internal['sha256'], 'cells': json.loads(row['cells'])}}


def read(db, data, actor, clock, validate):
    db.execute('BEGIN')
    if 'id' not in data:
        rows = db.execute("""
            SELECT i.id, i.revision, i.opened, q.number, s.body_json, d.decision, o.at AS ordered
            FROM shipment_inquiries i
            LEFT JOIN shipment_quotes q ON q.seq=(SELECT MAX(seq) FROM shipment_quotes
                WHERE id=i.id AND revision=i.revision)
            LEFT JOIN quote_sheets s ON s.number=q.number
            LEFT JOIN quote_sheet_decisions d ON d.number=q.number
            LEFT JOIN shipment_orders o ON o.id=i.id
            WHERE i.owner=? AND i.revision=(SELECT MAX(revision) FROM shipment_inquiries WHERE id=i.id)
            ORDER BY i.opened DESC, i.rowid DESC
        """, (actor,))
        items = []
        for row in rows:
            item = dict(row)
            sheet = json.loads(item.pop('body_json') or '{}').get('sheet', {})
            items.append({**item, 'customer': sheet.get('customer', ''), 'route': sheet.get('route')})
        return {'items': items}
    head = current(db, data['id'], actor)
    order = order_for(db, head['id'])
    quotes = [quote_summary(row) for row in db.execute("""
        SELECT q.revision,q.cells,s.*,d.decision,d.by AS reviewer,d.at FROM shipment_quotes q
        JOIN quote_sheets s ON s.number=q.number LEFT JOIN quote_sheet_decisions d ON d.number=q.number
        WHERE q.id=? ORDER BY q.seq DESC
    """, (head['id'],))]
    inquiries = [{'revision': row['revision'], 'opened': row['opened'], 'status': row['status'],
                  'activity': json.loads(row['activity'] or '{}'), 'facts': json.loads(row['facts'] or '{}')}
                 for row in db.execute('''SELECT i.revision,i.opened,r.status,r.activity,r.facts
                     FROM shipment_inquiries i LEFT JOIN shipment_results r USING(id,revision)
                     WHERE i.id=? ORDER BY i.revision DESC''', (head['id'],))]
    block = None
    if not order and head['number'] and quotes[0]['decision'] == 'approve':
        row = db.execute('SELECT * FROM quote_sheets WHERE number=?', (head['number'],)).fetchone()
        block = validate(db, row, clock())
    return {**head, 'order': order, 'quotes': quotes, 'inquiries': inquiries, 'blocked': block}
