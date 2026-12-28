#!/usr/bin/env python3
"""Seed an isolated dev database for the team-memory browser acceptance.

One customer is visible to both ``hamid`` and ``amy`` with the same numeric id
(the SQLite development store keeps one database per member, so the shared
account is simulated by the same id: ``account_id`` becomes ``legacy:<id>`` for
both).  The WorkBuddy binding files are written so the customer-dialogue
composer shows up without a login popup.

    .venv/bin/python tools/repro_seed_team_memory.py --app-root . \\
        --db-dir /path/to/scratch/db --gateway-port 19991
"""
import argparse
import json
import os
import sys
from pathlib import Path

DEFAULT_COMPANY = 'Contoso Acrylics'


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description='Seed an isolated dev database for team-memory acceptance.')
    parser.add_argument('--app-root', required=True)
    parser.add_argument('--db-dir', required=True)
    parser.add_argument('--gateway-port', type=int, default=19991)
    parser.add_argument('--company', default=DEFAULT_COMPANY)
    return parser.parse_args(argv)


def write_workbuddy_files(db_dir: Path, gateway_port: int) -> None:
    db_dir.mkdir(parents=True, exist_ok=True)
    (db_dir / 'workbuddy-gateway.json').write_text(json.dumps({
        'url': f'http://127.0.0.1:{gateway_port}',
        'admin_key': 'repro-admin-key',
    }), encoding='utf-8')
    members = {}
    for user, label in (('hamid', 'Hamid'), ('amy', 'Amy')):
        members[user] = {
            'username': user, 'uid': f'uid_{user}', 'nickname': f'{label} WB', 'realm': 'cn',
            'group_id': 'g-repro', 'key_id': 'k-repro', 'api_key': 'wb-repro-secret-key',
            'selected_model': 'hy4.1-flash',
        }
    (db_dir / 'workbuddy-members.json').write_text(
        json.dumps({'users': members}, ensure_ascii=False), encoding='utf-8')


def ensure_customer(db, user: str, customer_id, company: str):
    db.set_db_user(user)
    conn = db.get_db()
    try:
        row = conn.execute('SELECT id FROM customers WHERE company=? ORDER BY id LIMIT 1',
                           (company,)).fetchone()
        if row:
            return int(row[0])
        if customer_id is None:
            cursor = conn.execute(
                'INSERT INTO customers (name, company, country) VALUES (?, ?, ?)',
                ('Ana', company, '美国'))
            customer_id = int(cursor.lastrowid)
        else:
            conn.execute(
                'INSERT INTO customers (id, name, company, country) VALUES (?, ?, ?, ?)',
                (customer_id, 'Ana', company, '美国'))
        conn.commit()
        return int(customer_id)
    finally:
        conn.close()


def main(argv=None):
    args = parse_args(argv)
    root = Path(args.app_root).resolve()
    db_dir = Path(args.db_dir).expanduser().resolve()
    if root / 'data' == db_dir or (root / 'data') in db_dir.parents:
        raise SystemExit('refusing to seed a repository data folder')
    os.environ.update({
        'CRM_ENV': 'development',
        'TRADE_OS_DEV_SQLITE': '1',
        'TRADE_OS_DATA_BACKEND': 'sqlite',
        'CRM_DB_PATH': str(db_dir),
    })
    os.environ.pop('TRADE_OS_DATABASE_URL', None)
    sys.path.insert(0, str(root))
    import db
    db.DB_DIR = str(db_dir)
    db.init_all_dbs()
    write_workbuddy_files(db_dir, args.gateway_port)
    customer_id = ensure_customer(db, 'hamid', None, args.company)
    ensure_customer(db, 'amy', customer_id, args.company)
    db.set_db_user(None)
    print(json.dumps({'customer_id': customer_id, 'company': args.company}, ensure_ascii=False))


if __name__ == '__main__':
    main()
