"""Per-test PostgreSQL isolation for the local rehearsal cluster.

Tests that call ``db.init_all_dbs()`` get their own throwaway database cloned
from a migrated template (about 150 ms), so parallel shards and parallel agent
worktrees never see each other's rows and nothing needs manual cleanup.  Only
databases on the loopback rehearsal cluster are ever created or dropped.  Under
SQLite this is a no-op.
"""
import atexit
import os
import re
import time
from urllib.parse import urlsplit, urlunsplit

import db

_state = {'base': None, 'template': None, 'current': None}


def _with_database(dsn, name):
    parts = urlsplit(dsn)
    return urlunsplit(parts._replace(path='/' + name))


def _admin():
    import psycopg
    return psycopg.connect(_with_database(_state['base'], 'postgres'), autocommit=True)


def _assert_loopback(dsn):
    host = urlsplit(dsn).hostname
    if host not in ('127.0.0.1', 'localhost', '::1'):
        raise RuntimeError('PG test isolation only runs against the loopback rehearsal cluster')


def _clone(source, target):
    import psycopg
    deadline = time.time() + 30
    while True:
        try:
            with _admin() as admin:
                admin.execute(f'CREATE DATABASE "{target}" TEMPLATE "{source}"')
            return
        except psycopg.errors.ObjectInUse:
            if time.time() > deadline:
                raise
            time.sleep(0.2)


def _create_empty(target):
    """An empty database: the rehearsal DB holds imported rows that must never leak into tests."""
    with _admin() as admin:
        admin.execute(f'CREATE DATABASE "{target}" TEMPLATE template0')


def _drop(name):
    if name:
        with _admin() as admin:
            admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _sweep_stale(base_name):
    """Drop template/clone databases left by test processes that were killed before atexit ran."""
    pattern = re.compile(r'^' + re.escape(base_name) + r'_tpl_(\d+)(?:_t)?$')
    with _admin() as admin:
        names = [row[0] for row in admin.execute('SELECT datname FROM pg_database')]
    for name in names:
        match = pattern.match(name)
        if match and not _pid_alive(int(match.group(1))):
            _drop(name)


def _cleanup():
    if _state['base']:
        _drop(_state['current'])
        _drop(_state['template'])


def fresh_database():
    """Point this process at a new empty, migrated database (PostgreSQL only)."""
    if not db.postgres_mode():
        return
    if _state['base'] is None:
        base = os.environ['TRADE_OS_DATABASE_URL'].strip()
        _assert_loopback(base)
        _state['base'] = base
        atexit.register(_cleanup)
        base_name = urlsplit(base).path.lstrip('/')
        _sweep_stale(base_name)
        template = f'{base_name}_tpl_{os.getpid()}'
        _drop(template)
        _create_empty(template)
        _state['template'] = template
        # Migrate the template once; every per-test clone then starts ready.
        os.environ['TRADE_OS_DATABASE_URL'] = _with_database(base, template)
        db.init_postgres_store()
    _drop(_state['current'])
    name = f'{_state["template"]}_t'
    _clone(_state['template'], name)
    _state['current'] = name
    os.environ['TRADE_OS_DATABASE_URL'] = _with_database(_state['base'], name)


def last_id(conn, table):
    """Id of the row just inserted into ``table`` (replaces SQLite's last_insert_rowid())."""
    return conn.execute(f'SELECT max(id) FROM {table}').fetchone()[0]


def user_conn(user):
    """Open the user's database on whichever backend is active (replaces sqlite3.connect(db.get_user_db_path(user)))."""
    import db
    if db.postgres_mode():
        from postgres_compat import connect
        conn = connect(user)
        conn.row_factory = None  # like a bare sqlite3.connect(): tuples until the test sets its own
        return conn
    import sqlite3
    return sqlite3.connect(db.get_user_db_path(user))
