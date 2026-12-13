#!/usr/bin/env python3
"""Seed deterministic rows for the 2026-11-30 UI audit reproduction.

Development SQLite only. It writes into the scratch database that
``tools/repro_dev_server.py`` already initialised, so the real-browser script
can check settings navigation, form names, tap targets, dates, status colours,
the mobile empty state, heading order, the retired level row and Inbox cards.

    .venv/bin/python tools/repro_seed_ui_audit.py --db-dir /tmp/scratch/db
"""
import argparse
import os
import sys
from datetime import date, timedelta
from pathlib import Path


CUSTOMERS = [
    dict(name='Greenline Fabrication', company='Greenline Fabrication', country='US',
         field='acrylic fabrication', website='https://greenline.example/',
         business_stage='报过价', business_role='终端'),
    dict(name='West Coast Signage', company='West Coast Signage', country='US',
         field='signage', website='https://westcoastsignage.example/',
         business_stage='回复过', business_role='中间商'),
    dict(name='Example Plastindo', company='Example Plastindo', country='ID',
         field='plastic distribution', website='https://sinarakrindo.example/',
         business_stage='', business_role=''),
]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--app-root', default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument('--db-dir', required=True)
    parser.add_argument('--user', default='hamid')
    args = parser.parse_args()
    root = Path(args.app_root).resolve()
    db_dir = Path(args.db_dir).expanduser().resolve()
    if (root / 'data') == db_dir or (root / 'data') in db_dir.parents:
        raise SystemExit('refusing to seed a repository data folder')
    os.environ.update({'CRM_ENV': 'development', 'TRADE_OS_DEV_SQLITE': '1',
                       'TRADE_OS_DATA_BACKEND': 'sqlite'})
    os.environ.pop('TRADE_OS_DATABASE_URL', None)
    sys.path.insert(0, str(root))
    import db  # noqa: E402

    db.DB_DIR = str(db_dir)
    db.set_db_user(args.user)
    conn = db.get_db()
    try:
        ids = []
        for row in CUSTOMERS:
            existing = conn.execute('SELECT id FROM customers WHERE company=?', (row['company'],)).fetchone()
            if existing:
                ids.append(existing[0])
                continue
            cursor = conn.execute(
                '''INSERT INTO customers
                   (name, company, country, level, type, website, field, industry,
                    customer_type, source, business_stage, business_role,
                    customer_judgment, created_at, status)
                   VALUES (?, ?, ?, 'C', ?, ?, ?, ?, 'existing', '展会', ?, ?, '', datetime('now','localtime'), '跟进中')''',
                (row['name'], row['company'], row['country'], row['business_role'],
                 row['website'], row['field'], row['field'],
                 row['business_stage'], row['business_role']),
            )
            ids.append(cursor.lastrowid)
        today = date.today()
        for customer_id, offset, title in (
            (ids[0], 0, '发送再生料方案报价'),
            (ids[1], 2, '确认样品颜色'),
        ):
            due = (today + timedelta(days=offset)).isoformat()
            existing = conn.execute(
                'SELECT id FROM reminders WHERE customer_id=? AND title=? AND is_done=0',
                (customer_id, title)).fetchone()
            if not existing:
                conn.execute(
                    '''INSERT INTO reminders (customer_id, title, content, reason, remind_date, is_done)
                       VALUES (?, ?, '', '', ?, 0)''', (customer_id, title, due))
        for index, customer_id in enumerate(ids, start=1):
            key = 'ui-audit-fix-reply-%d' % index
            # A generic title reproduces the audit's "待回复消息 N" cards.
            conn.execute(
                '''INSERT OR IGNORE INTO inbox_items
                   (item_type, customer_id, title, content, dedupe_key, status, created_at,
                    question_kind, source_type)
                   VALUES ('customer_reply', ?, ?, ?, ?, 'open', datetime('now','localtime'),
                           'reply', 'gmail')''',
                (customer_id, '待回复消息 %d' % index, '客户回复，等待整理。', key))
        conn.commit()
    finally:
        conn.close()
    print('seeded customers:', ids)


if __name__ == '__main__':
    main()
