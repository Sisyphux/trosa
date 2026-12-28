"""Database access, migrations, and compatibility boundaries for Trosa.

PostgreSQL is the formal ECS runtime store.  The SQLite implementation stays
available for isolated development, legacy import/rehearsal, and an explicitly
approved rollback environment; it must never be mistaken for the production
writer when PostgreSQL mode is enabled.
"""
import sqlite3
import sys
import os
import platform
import logging
import shutil
import json
import re
import hashlib
import time
import uuid
from datetime import datetime, timedelta

from postgres_schema_contract import (
    REQUIRED_TABLES,
    REQUIRED_VIEWS,
    schema_status,
)

logger = logging.getLogger(__name__)

# ========== 用户配置 ==========
USERS = {
    'hamid': {'name': 'Hamid', 'label': 'Hamid', 'color': '#8B9DAF'},
    'amy':   {'name': 'Amy',   'label': 'Amy',   'color': '#C4877A'},
    'kelley': {'name': 'Kelley', 'label': 'Kelley', 'color': '#8BA88A'},
}
USERS_LIST = list(USERS.keys())

# Entry-surface palette.  The account-selection page paints one colour field per
# account, so every member needs a stable, visually distinct, low-saturation
# tone.  A colour a human actually chose is always honoured; this default map
# only fills in accounts created without one (the invite flow writes a generic
# placeholder colour), and it is the single place a future colour picker has to
# interact with.
ENTRY_FIELD_PALETTE = (
    '#D9D0C3',  # sand
    '#CCB7AB',  # clay
    '#BEC6B8',  # sage
    '#BCC3C8',  # slate
    '#D6CBB4',  # straw
    '#C4BDC6',  # ash
    '#C9C3B0',  # loam
    '#BFBDB2',  # stone
)

# Colours the database may carry that mean "nobody picked one", not a choice.
GENERIC_USER_COLORS = frozenset({'#666', '#666666', '#8b7355'})


def is_generic_user_color(value):
    """Return True when a stored colour is a placeholder rather than a choice."""
    return str(value or '').strip().lower() in GENERIC_USER_COLORS


def entry_field_color(user_id, stored=None):
    """Resolve the entry-surface tone for one account.

    Chosen colours win; placeholders fall back to the palette so invited
    members never all share the same generic brown field, and so the page never
    hardcodes a per-name colour.
    """
    text = str(stored or '').strip()
    if text and not is_generic_user_color(text):
        return text
    key = str(user_id or '')
    if not key:
        return ENTRY_FIELD_PALETTE[0]
    index = 0
    for position, char in enumerate(key):
        index += (position + 1) * ord(char)
    return ENTRY_FIELD_PALETTE[index % len(ENTRY_FIELD_PALETTE)]


# This is the runtime contract, not a feature flag.  The formal Trosa service
# must never silently fall back to one of the historical SQLite stores.
FORMAL_RUNTIME_CONTRACT = 'trosa-postgresql-v1'


def postgres_mode():
    """Return whether this process explicitly opts into unified PostgreSQL."""
    return (
        os.environ.get('TRADE_OS_DATA_BACKEND', '').strip().lower() == 'postgres'
        and bool(os.environ.get('TRADE_OS_DATABASE_URL', '').strip())
    )


def formal_runtime():
    """Return whether this process is claiming to be the formal service."""
    return os.environ.get('CRM_ENV', '').strip().lower() == 'production'


def runtime_contract_status():
    """Describe the selected store without opening a database connection.

    This intentionally remains cheap and side-effect free so deployment
    probes can distinguish a healthy PostgreSQL service from a process that
    accidentally started in a historical SQLite mode.
    """
    backend_setting = os.environ.get('TRADE_OS_DATA_BACKEND', '').strip().lower()
    database_url_configured = bool(os.environ.get('TRADE_OS_DATABASE_URL', '').strip())
    using_postgres = postgres_mode()
    formal = formal_runtime()
    return {
        'contract': FORMAL_RUNTIME_CONTRACT,
        'environment': os.environ.get('CRM_ENV', '').strip().lower() or 'development',
        'formal_runtime': formal,
        'backend': 'postgresql' if using_postgres else 'sqlite',
        'backend_setting': backend_setting or 'sqlite-default',
        'database_url_configured': database_url_configured,
        'valid': (not formal) or using_postgres,
    }


def require_formal_postgres_runtime():
    """Reject a formal Trosa start unless PostgreSQL is fully configured.

    SQLite remains available to isolated development and rehearsal callers,
    but no production entrypoint may rely on a missing or malformed backend
    setting and accidentally create a second business writer.
    """
    if not formal_runtime():
        return
    if not postgres_mode():
        raise RuntimeError(
            '正式 Trosa 服务拒绝启动：CRM_ENV=production 必须同时设置 '
            'TRADE_OS_DATA_BACKEND=postgres 与 TRADE_OS_DATABASE_URL；'
            'SQLite 仅允许隔离开发、演练或明确批准的恢复环境'
        )


def _postgres_dsn():
    if not postgres_mode():
        raise RuntimeError('TRADE_OS_DATA_BACKEND=postgres and TRADE_OS_DATABASE_URL are required')
    return os.environ['TRADE_OS_DATABASE_URL'].strip()


def _postgres_org_id():
    return uuid.uuid5(uuid.NAMESPACE_URL, 'trade-os:organization')


def _postgres_user_id(user):
    namespace = uuid.uuid5(uuid.NAMESPACE_URL, 'trade-os:unified-import')
    return uuid.uuid5(namespace, f'user:{user}')


def _postgres_migration_paths():
    """Every forward migration in filename order.

    The ``migrations/`` directory is the single source of truth.  Dropping a
    ``NNNN_*.sql`` file there is enough to have the runtime apply it; there is
    no second registry to keep in sync, so two parallel tasks can never
    disagree about which files exist.  ``tools/check_migrations.py`` (run from
    ``release-test.sh``) rejects duplicate or non-contiguous numbering before
    a change can be released.
    """
    root = os.path.dirname(os.path.abspath(__file__))
    directory = os.path.join(root, 'migrations')
    if not os.path.isdir(directory):
        return ()
    names = sorted(
        name for name in os.listdir(directory)
        if len(name) > 5
        and name.endswith('.sql')
        and name[:4].isdigit()
        and name[4] == '_'
        and os.path.isfile(os.path.join(directory, name))
    )
    return tuple(os.path.join(directory, name) for name in names)


_POSTGRES_SCHEMA_SENTINELS = REQUIRED_TABLES + REQUIRED_VIEWS


def _postgres_schema_ready(cursor):
    """Return whether the complete application compatibility surface exists."""
    return bool(schema_status(cursor)['ok'])


def init_postgres_store():
    """Apply the runtime schema once and ensure built-in identities exist.

    The rehearsal service can restart frequently.  Replaying every DDL file on
    every start makes startup needlessly long and creates a large failure
    window for a remote database connection.  A small schema ledger lets a
    fresh database run all migrations while an already-complete database only
    performs a readiness check.  The advisory lock also keeps two workers from
    attempting the first install at the same time.
    """
    import psycopg

    migration_paths = _postgres_migration_paths()
    with psycopg.connect(_postgres_dsn()) as conn:
        with conn.cursor() as cursor:
            # ``audit`` is also used for the ledger.  Creating only this
            # bookkeeping object is safe before the first application schema.
            cursor.execute('CREATE SCHEMA IF NOT EXISTS audit')
            cursor.execute('''
                CREATE TABLE IF NOT EXISTS audit.schema_migrations (
                    name TEXT PRIMARY KEY,
                    sha256 TEXT NOT NULL,
                    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            ''')
            cursor.execute("SELECT pg_advisory_lock(hashtext(%s))", ('trade-os:postgres-schema',))
            try:
                schema_ready = _postgres_schema_ready(cursor)
                cursor.execute('SELECT name, sha256 FROM audit.schema_migrations')
                applied = {name: digest for name, digest in cursor.fetchall()}
                migration_contents = []
                for path in migration_paths:
                    with open(path, 'r', encoding='utf-8') as handle:
                        contents = handle.read()
                    migration_contents.append((os.path.basename(path), contents, hashlib.sha256(contents.encode('utf-8')).hexdigest()))

                # The imported rehearsal database predates the ledger.  Its
                # full sentinel set is checked before adopting it as the
                # current baseline, so startup does not replay a 30-second
                # migration batch merely to create bookkeeping rows.
                if schema_ready and not applied:
                    # Older imported stores may already contain the complete
                    # schema but predate the migration ledger.  Adopt the
                    # historical migrations as a baseline, then still execute
                    # the newest forward migration so a compatibility fix is
                    # not silently marked as applied without running.
                    baseline = migration_contents[:-1]
                    cursor.executemany(
                        '''INSERT INTO audit.schema_migrations (name, sha256)
                           VALUES (%s, %s) ON CONFLICT (name) DO NOTHING''',
                        [(name, digest) for name, _, digest in baseline],
                    )
                    conn.commit()
                    applied = {name: digest for name, _, digest in baseline}
                    migration_contents = migration_contents[-1:]
                else:
                    # The setup queries above opened a transaction.  Every
                    # migration file starts with ``BEGIN`` and ends with
                    # ``COMMIT``, so leave the connection idle before the
                    # first file is executed.
                    conn.commit()
                    for name, contents, digest in migration_contents:
                        if name in applied and applied[name] != digest:
                            raise RuntimeError(
                                f'Historical PostgreSQL migration {name} changed after it was applied; '
                                'add a new forward migration instead of replaying it'
                            )
                        if applied.get(name) == digest:
                            continue
                        cursor.execute(contents)
                        cursor.execute(
                            '''INSERT INTO audit.schema_migrations (name, sha256)
                               VALUES (%s, %s)
                               ON CONFLICT (name) DO UPDATE SET sha256=excluded.sha256,
                                 applied_at=now()''',
                            (name, digest),
                        )
                        # Migration files contain their own transaction
                        # boundaries.  Commit the ledger row before the next
                        # file starts its transaction.
                        conn.commit()
                # ``trade_os_compat.customers`` was originally created from
                # ``SELECT *``. PostgreSQL fixes that column list at view
                # creation time, so refresh this adapter on every startup as
                # canonical customer fields evolve.
                cursor.execute('''
                    CREATE OR REPLACE VIEW trade_os_compat.customers AS
                    SELECT * FROM trosa.customers
                ''')
                conn.commit()
                if not _postgres_schema_ready(cursor):
                    raise RuntimeError(
                        'PostgreSQL schema is incomplete; refusing to start with a partial compatibility surface'
                    )
            finally:
                try:
                    cursor.execute("SELECT pg_advisory_unlock(hashtext(%s))", ('trade-os:postgres-schema',))
                    conn.commit()
                except psycopg.Error:
                    # Closing the connection releases the session lock if the
                    # migration failed and PostgreSQL marked the transaction
                    # as aborted.
                    conn.rollback()
            # Infer a default timezone once for accounts that predate the
            # column. Unrecognisable countries stay empty; per-user manual
            # values live in legacy_payload and are never touched here.
            _backfill_customer_timezones_postgres(cursor)

            org_id = _postgres_org_id()
            cursor.execute(
                '''INSERT INTO identity.organizations (id, name)
                   VALUES (%s, 'Trade OS')
                   ON CONFLICT (id) DO UPDATE SET updated_at=now()''',
                (org_id,),
            )
            for user_id, info in USERS.items():
                role = info.get('role', 'admin' if user_id == 'hamid' else 'member')
                cursor.execute(
                    '''INSERT INTO identity.users
                       (id, organization_id, legacy_user_id, username, display_name, label, color,
                        role, active, password_hash, created_by)
                       VALUES (%s, %s, %s, %s, %s, %s, %s, %s, true, '', 'system')
                       ON CONFLICT (organization_id, legacy_user_id) DO UPDATE SET
                         username=COALESCE(NULLIF(identity.users.username,''), excluded.username),
                         display_name=excluded.display_name,
                         label=excluded.label,
                         color=excluded.color,
                         role=identity.users.role,
                         active=identity.users.active,
                         status=CASE WHEN identity.users.active THEN 'active' ELSE 'inactive' END,
                         updated_at=now()
                       RETURNING id''',
                    (_postgres_user_id(user_id), org_id, user_id, user_id,
                     info.get('name', user_id), info.get('label', user_id),
                     info.get('color', '#8B7355'), role),
                )
                # A row created earlier (e.g. by the invite path) may carry a
                # different id than the deterministic uuid5; the membership
                # must follow the row that actually exists.
                stored_user_id = cursor.fetchone()[0]
                cursor.execute(
                    '''INSERT INTO identity.memberships (organization_id, user_id, role)
                       VALUES (%s, %s, %s)
                       ON CONFLICT (organization_id, user_id) DO UPDATE SET
                         role=identity.memberships.role,
                         status=CASE WHEN (SELECT active FROM identity.users
                                             WHERE id=identity.memberships.user_id)
                                     THEN 'active' ELSE 'inactive' END ''',
                    (org_id, stored_user_id, role),
                )
        conn.commit()
    return True


def get_registered_users(include_inactive=True):
    """Return the system user registry, including dynamically invited members."""
    if postgres_mode():
        import psycopg
        with psycopg.connect(_postgres_dsn()) as conn:
            with conn.cursor() as cursor:
                query = '''SELECT id, username, name, label, color, password_hash,
                                  role, created_by, active, created_at
                             FROM trade_os_compat.users'''
                if not include_inactive:
                    query += ' WHERE active = 1'
                rows = cursor.execute(query + ' ORDER BY name, username').fetchall()
        columns = ('id', 'username', 'name', 'label', 'color', 'password_hash',
                   'role', 'created_by', 'active', 'created_at')
        return [dict(zip(columns, row)) for row in rows]
    ensure_db_dir()
    path = os.path.join(DB_DIR, 'system.db')
    if not os.path.exists(path):
        return []
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    try:
        query = 'SELECT * FROM users'
        if not include_inactive:
            query += ' WHERE active = 1'
        return [dict(row) for row in conn.execute(query + ' ORDER BY name, username').fetchall()]
    except sqlite3.OperationalError:
        return []
    finally:
        conn.close()


def refresh_users_registry():
    """Load active registered users into the in-memory routing registry.

    Inactive members remain durable records for audit and backup, but must
    not become routable application identities.  This also prevents a stale
    deactivated account left by an earlier migration from being resurrected
    merely because the shared PostgreSQL registry still contains its row.
    """
    registered_rows = get_registered_users(include_inactive=True)
    # Keep import-time defaults usable before the first database initialization,
    # but once a durable registry exists its active flag is authoritative for
    # every account, including the three historical built-ins.
    if not registered_rows:
        USERS_LIST[:] = list(USERS.keys())
        return
    active_usernames = set()
    for row in registered_rows:
        username = (row.get('username') or row.get('id') or '').strip().lower()
        if not username or not bool(row.get('active', 1)):
            continue
        active_usernames.add(username)
        USERS[username] = {
            'name': row.get('name') or username,
            'label': row.get('label') or row.get('name') or username,
            'color': row.get('color') or '#8B7355',
            'role': row.get('role') or ('admin' if username == 'hamid' else 'member'),
            'active': True,
        }
    for username in list(USERS):
        if username not in active_usernames:
            USERS.pop(username, None)
    USERS_LIST[:] = list(USERS.keys())


def _known_user_ids():
    """Return every user represented by the current SQLite installation.

    ``USERS`` contains the built-in defaults, but production may also contain
    invited or deactivated members loaded from ``system.db``. Backup and
    restore must use the durable registry rather than silently omitting those
    members.
    """
    ordered = list(USERS.keys())
    try:
        rows = get_registered_users(include_inactive=True)
    except Exception:
        rows = []
    for row in rows:
        user = str(row.get('username') or row.get('id') or '').strip().lower()
        if user and user not in ordered:
            ordered.append(user)
    return ordered


def _restore_source_names(directory):
    """Discover and validate the complete DB set inside a snapshot directory."""
    try:
        from tools.postgres_source_inventory import discover_trosa_db_names
    except ModuleNotFoundError:
        from postgres_source_inventory import discover_trosa_db_names
    return discover_trosa_db_names(directory)

import threading
from config import STORAGE_MAINTENANCE_CONFIG

# ========== 当前用户上下文（线程安全） ==========
_thread_local = threading.local()
_journal_mode_lock = threading.Lock()
_journal_mode_ready = set()

def set_db_user(user):
    """设置当前线程的数据库用户（用于 get_db() 路由）"""
    _thread_local.current_user = user

def get_current_user():
    """获取当前线程的用户"""
    return getattr(_thread_local, 'current_user', None)


def _configure_journal_mode(conn, path):
    """在进程内只尝试一次 WAL，避免每个请求都触发 SQLite 文件锁。"""
    normalized_path = os.path.realpath(path)
    with _journal_mode_lock:
        if normalized_path in _journal_mode_ready:
            return
        try:
            current_mode = conn.execute('PRAGMA journal_mode').fetchone()[0]
            if str(current_mode).lower() != 'wal':
                conn.execute('PRAGMA journal_mode = WAL')
        except sqlite3.DatabaseError as exc:
            # 只读目录、同步软件短暂占用或旧版 Windows 文件锁不应阻断读取请求。
            # 写入操作仍会得到自己的明确错误；后续进程启动时会再次尝试开启 WAL。
            logger.warning('SQLite WAL 不可用，继续使用当前日志模式 [%s]: %s', path, exc)
        finally:
            _journal_mode_ready.add(normalized_path)


# ========== 路径工具 ==========

def is_packaged():
    """检测是否运行在 PyInstaller 打包环境中"""
    return getattr(sys, 'frozen', False)


def get_app_root():
    """获取应用根目录"""
    if is_packaged():
        system = platform.system()
        if system == 'Darwin':
            return os.path.expanduser('~/Library/Application Support/客户跟进提醒系统')
        elif system == 'Windows':
            return os.path.join(os.environ.get('APPDATA', os.path.expanduser('~')), '客户跟进提醒系统')
        else:
            return os.path.join(os.path.expanduser('~'), '.crm_reminders')
    else:
        module_root = os.path.dirname(os.path.abspath(__file__))
        parent_root = os.path.dirname(module_root)
        # Extracted archives may contain ``CRM reminder/CRM reminder``. Always
        # converge on the outer source tree when it contains the real entrypoints.
        if (os.path.basename(module_root).casefold() == os.path.basename(parent_root).casefold()
                and os.path.isfile(os.path.join(parent_root, 'app.py'))
                and os.path.isfile(os.path.join(parent_root, 'db.py'))):
            return parent_root
        return module_root


def get_db_dir():
    """获取数据库目录"""
    env_db_path = os.environ.get('CRM_DB_PATH')
    if env_db_path:
        return env_db_path
    return os.path.join(get_app_root(), 'data')


# 数据库目录
DB_DIR = os.path.realpath(os.path.abspath(get_db_dir()))


def ensure_db_identity():
    """Write an auditable marker for the one active data store used by this installation."""
    ensure_db_dir()
    marker_path = os.path.join(DB_DIR, 'active_store.json')
    marker = {}
    try:
        if os.path.exists(marker_path):
            with open(marker_path, 'r', encoding='utf-8') as handle:
                marker = json.load(handle)
    except Exception:
        marker = {}
    marker.update({
        'store_id': marker.get('store_id') or str(uuid.uuid4()),
        'db_dir': DB_DIR,
        'app_root': get_app_root(),
        'last_started_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'users': sorted(_known_user_ids()),
    })
    temporary = marker_path + '.tmp'
    with open(temporary, 'w', encoding='utf-8') as handle:
        json.dump(marker, handle, ensure_ascii=False, indent=2)
    os.replace(temporary, marker_path)
    return marker


def ensure_db_dir():
    """确保数据库目录存在"""
    os.makedirs(DB_DIR, exist_ok=True)
    # 确保备份目录存在
    os.makedirs(os.path.join(DB_DIR, 'backups'), exist_ok=True)


# ========== 数据库连接 ==========

def get_system_db():
    """获取系统数据库连接（存放用户元数据、周报等）"""
    if postgres_mode():
        from postgres_compat import connect
        return connect('system')
    ensure_db_dir()
    path = os.path.join(DB_DIR, 'system.db')
    conn = sqlite3.connect(path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    _configure_journal_mode(conn, path)
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        conn.execute("PRAGMA synchronous = FULL")
        conn.execute("PRAGMA cache_size = -2000")
    except sqlite3.DatabaseError as exc:
        logger.warning('SQLite 连接参数未完全应用 [%s]，继续提供读取服务: %s', path, exc)
    return conn


def get_user_db_path(user):
    """获取用户数据库文件路径"""
    if postgres_mode():
        return 'PostgreSQL unified data base'
    if user in USERS:
        return os.path.join(DB_DIR, f'{user}.db')
    return os.path.join(DB_DIR, 'system.db')


def get_db():
    """获取当前用户的数据库连接（根据线程上下文自动路由）"""
    if postgres_mode():
        from postgres_compat import connect
        return connect(get_current_user() or 'hamid')
    ensure_db_dir()
    user = get_current_user()
    if user and user in USERS:
        path = get_user_db_path(user)
    else:
        path = os.path.join(DB_DIR, 'system.db')
    conn = sqlite3.connect(path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    _configure_journal_mode(conn, path)
    conn.execute("PRAGMA foreign_keys = ON")
    # CRM data favours durable commits over marginally faster writes.
    try:
        conn.execute("PRAGMA synchronous = FULL")
        conn.execute("PRAGMA busy_timeout = 30000")
        conn.execute("PRAGMA cache_size = -4000")
    except sqlite3.DatabaseError as exc:
        logger.warning('SQLite 连接参数未完全应用 [%s]，继续提供读取服务: %s', path, exc)
    return conn


# ========== 数据库完整性检查 ==========

def check_integrity():
    """检查所有数据库的完整性，返回检查结果"""
    if postgres_mode():
        try:
            import psycopg
            with psycopg.connect(_postgres_dsn()) as conn:
                with conn.cursor() as cursor:
                    if not _postgres_schema_ready(cursor):
                        return {'postgresql': 'schema_incomplete'}
                    cursor.execute('SELECT 1 FROM identity.organizations LIMIT 1')
                    if cursor.fetchone() is None:
                        return {'postgresql': 'organization_not_found'}
                    cursor.execute('SELECT 1 FROM core.companies LIMIT 1')
                    cursor.execute('SELECT 1 FROM trosa.accounts LIMIT 1')
                    cursor.execute('''
                        SELECT EXISTS (
                            SELECT 1
                              FROM trosa.account_legacy_refs ref
                              LEFT JOIN trosa.accounts account ON account.id=ref.account_id
                             WHERE account.id IS NULL
                            UNION ALL
                            SELECT 1
                              FROM trosa.contact_legacy_refs ref
                              LEFT JOIN trosa.accounts account ON account.id=ref.account_id
                             WHERE account.id IS NULL
                        )
                    ''')
                    if cursor.fetchone()[0]:
                        return {'postgresql': 'orphaned_legacy_reference'}
            return {'postgresql': 'ok'}
        except Exception as exc:
            return {'postgresql': f'error: {exc}'}
    results = {}
    ensure_db_dir()
    
    all_dbs = {'system.db': os.path.join(DB_DIR, 'system.db')}
    for user in _known_user_ids():
        all_dbs[f'{user}.db'] = os.path.join(DB_DIR, f'{user}.db')
    
    for name, path in all_dbs.items():
        try:
            if os.path.exists(path):
                conn = sqlite3.connect(path, timeout=10.0)
                c = conn.cursor()
                c.execute("PRAGMA integrity_check")
                result = c.fetchone()[0]
                conn.close()
                results[name] = 'ok' if result == 'ok' else result
            else:
                results[name] = 'not_found'
        except Exception as e:
            results[name] = f'error: {e}'
    
    return results


# ========== 自动备份 ==========

def _file_checksum(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def _sqlite_snapshot(source_path, destination_path):
    """Copy a WAL-mode SQLite database as one consistent snapshot."""
    temporary_path = destination_path + '.tmp'
    if os.path.exists(temporary_path):
        os.remove(temporary_path)
    source = sqlite3.connect(source_path, timeout=30.0)
    destination = sqlite3.connect(temporary_path, timeout=30.0)
    try:
        source.backup(destination)
    finally:
        destination.close()
        source.close()
    os.replace(temporary_path, destination_path)


def backup_database(reason='manual'):
    """Create a SQLite snapshot, or explicitly defer to PostgreSQL operations."""
    if postgres_mode():
        # PostgreSQL backups are owned by the database operator.  Never copy
        # an unrelated SQLite directory just because a PG-mode request caused
        # the legacy safety-backup timer to fire.
        logger.info('PostgreSQL 模式跳过 SQLite 文件快照 [%s]', reason)
        return {
            'backed_up': [], 'failed': [], 'path': '', 'database': 'postgresql',
            'managed_externally': True,
        }
    ensure_db_dir()
    now = datetime.now()
    date_str = now.strftime('%Y-%m-%d')
    backup_dir = os.path.join(DB_DIR, 'backups', date_str, now.strftime('%H%M%S_%f'))
    os.makedirs(backup_dir, exist_ok=True)

    backed_up = []
    failed = []
    store_id = ''
    try:
        with open(os.path.join(DB_DIR, 'active_store.json'), 'r', encoding='utf-8') as handle:
            store_id = json.load(handle).get('store_id', '')
    except Exception:
        pass
    manifest = {
        'created_at': now.strftime('%Y-%m-%d %H:%M:%S'), 'reason': reason,
        'store_id': store_id, 'db_dir': DB_DIR, 'files': [], 'attachments': []
    }
    databases = {'system.db': os.path.join(DB_DIR, 'system.db')}
    databases.update({f'{user}.db': os.path.join(DB_DIR, f'{user}.db') for user in _known_user_ids()})

    for name, source_path in databases.items():
        if not os.path.exists(source_path):
            continue
        destination_path = os.path.join(backup_dir, name)
        try:
            _sqlite_snapshot(source_path, destination_path)
            manifest['files'].append({
                'kind': 'database',
                'name': name,
                'bytes': os.path.getsize(destination_path),
                'sha256': _file_checksum(destination_path),
            })
            backed_up.append(name)
        except Exception as e:
            failed.append(f'{name}: {e}')

    # Attachments are durable CRM data, so keep them beside the database
    # snapshots and checksum every file for restore-time verification.
    attachment_root = os.path.join(DB_DIR, 'uploads', 'customer_files')
    backup_attachment_root = os.path.join(backup_dir, 'uploads', 'customer_files')
    if os.path.isdir(attachment_root):
        try:
            for root, _, names in os.walk(attachment_root):
                for name in names:
                    source_path = os.path.join(root, name)
                    relative = os.path.relpath(source_path, attachment_root)
                    destination_path = os.path.join(backup_attachment_root, relative)
                    os.makedirs(os.path.dirname(destination_path), exist_ok=True)
                    shutil.copy2(source_path, destination_path)
                    manifest['attachments'].append({
                        'name': os.path.join('uploads', 'customer_files', relative),
                        'bytes': os.path.getsize(destination_path),
                        'sha256': _file_checksum(destination_path),
                    })
        except Exception as e:
            failed.append(f'attachments: {e}')

    manifest['failed'] = failed
    with open(os.path.join(backup_dir, 'manifest.json'), 'w', encoding='utf-8') as handle:
        json.dump(manifest, handle, ensure_ascii=False, indent=2)

    if not failed:
        _cleanup_old_backups()
    return {'backed_up': backed_up, 'failed': failed, 'path': backup_dir}


_safety_backup_lock = threading.Lock()
_safety_backup_timer = None
_last_safety_backup_at = 0.0
_restore_lock = threading.Lock()


def schedule_safety_backup(reason='data_change'):
    """Debounce automatic snapshots so normal editing remains responsive."""
    global _safety_backup_timer, _last_safety_backup_at
    with _safety_backup_lock:
        if _safety_backup_timer is not None:
            return
        elapsed = time.time() - _last_safety_backup_at
        delay = 3 if elapsed >= 20 else max(1, 20 - elapsed)

        def run_backup():
            global _safety_backup_timer, _last_safety_backup_at
            try:
                backup_database(reason)
                _last_safety_backup_at = time.time()
            except Exception as e:
                logger.error(f'自动安全备份失败: {e}')
            finally:
                with _safety_backup_lock:
                    _safety_backup_timer = None

        _safety_backup_timer = threading.Timer(delay, run_backup)
        _safety_backup_timer.daemon = True
        _safety_backup_timer.start()


def cancel_safety_backup(wait=True):
    """Cancel a pending debounced snapshot and optionally wait for completion.

    This timer is independent from APScheduler.  Runtime shutdown and
    isolated tests must quiesce it before changing the storage context;
    otherwise a late snapshot can write into the next runtime's directory.
    """
    global _safety_backup_timer
    with _safety_backup_lock:
        timer = _safety_backup_timer
        if timer is None:
            return
        timer.cancel()
    if wait and timer is not threading.current_thread():
        timer.join(timeout=30)
    with _safety_backup_lock:
        if _safety_backup_timer is timer:
            _safety_backup_timer = None


def _cleanup_old_backups(retain_days=None):
    """Retain recoverable automatic snapshots while capping high-frequency copies."""
    backup_root = os.path.join(DB_DIR, 'backups')
    if not os.path.exists(backup_root):
        return {'removed_directories': 0, 'removed_bytes': 0}
    retain_days = retain_days or STORAGE_MAINTENANCE_CONFIG['backup_retain_days']
    recent_limit = max(1, STORAGE_MAINTENANCE_CONFIG['recent_backup_snapshots_per_day'])
    older_limit = max(1, STORAGE_MAINTENANCE_CONFIG['older_backup_snapshots_per_day'])
    cutoff = datetime.now() - timedelta(days=retain_days)
    removed_directories = 0
    removed_bytes = 0

    def remove_snapshot(path):
        nonlocal removed_directories, removed_bytes
        size = 0
        for root, _, files in os.walk(path):
            for name in files:
                try:
                    size += os.path.getsize(os.path.join(root, name))
                except OSError:
                    pass
        shutil.rmtree(path)
        removed_directories += 1
        removed_bytes += size

    for d in os.listdir(backup_root):
        d_path = os.path.join(backup_root, d)
        if os.path.isdir(d_path):
            try:
                d_date = datetime.strptime(d, '%Y-%m-%d')
                if d_date < cutoff:
                    remove_snapshot(d_path)
                    logger.info(f'已清理旧备份: {d}')
                    continue
                age_days = max(0, (datetime.now().date() - d_date.date()).days)
                routine_limit = recent_limit if age_days <= 7 else older_limit
                routine_kept = 0
                for snapshot in sorted(os.listdir(d_path), reverse=True):
                    snapshot_path = os.path.join(d_path, snapshot)
                    if not os.path.isdir(snapshot_path):
                        continue
                    reason = ''
                    try:
                        with open(os.path.join(snapshot_path, 'manifest.json'), 'r', encoding='utf-8') as handle:
                            reason = json.load(handle).get('reason', '')
                    except Exception:
                        pass
                    if reason and reason not in ('data_change', 'startup', 'scheduled_local'):
                        continue
                    routine_kept += 1
                    if routine_kept > routine_limit:
                        remove_snapshot(snapshot_path)
            except ValueError:
                continue
    return {'removed_directories': removed_directories, 'removed_bytes': removed_bytes}


def run_startup_maintenance():
    """Perform conservative storage housekeeping once per application launch."""
    ensure_db_dir()
    result = _cleanup_old_backups()
    uploads_root = os.path.join(DB_DIR, 'uploads')
    uploads_cutoff = time.time() - STORAGE_MAINTENANCE_CONFIG['upload_retain_days'] * 86400
    if os.path.isdir(uploads_root):
        for root, directories, files in os.walk(uploads_root):
            # Customer attachments are durable CRM data.  They have database
            # metadata and must remain available regardless of upload retention.
            if root == uploads_root and 'customer_files' in directories:
                directories.remove('customer_files')
            for name in files:
                path = os.path.join(root, name)
                # Authoritative source files are user-owned data, never cleanup targets.
                if name.startswith('authoritative_'):
                    continue
                try:
                    if os.path.getmtime(path) < uploads_cutoff:
                        result['removed_bytes'] += os.path.getsize(path)
                        os.remove(path)
                        result['removed_files'] = result.get('removed_files', 0) + 1
                except OSError:
                    continue
    # This directory is created only by the spreadsheet visual-audit tool. It
    # never contains CRM data, but can retain a large node_modules tree.
    audit_temp = os.path.join(get_app_root(), 'tmp', 'spreadsheet_audit')
    audit_cutoff = time.time() - STORAGE_MAINTENANCE_CONFIG['audit_temp_retain_days'] * 86400
    audit_marker = os.path.join(audit_temp, 'audit_workbook.mjs')
    try:
        if os.path.isfile(audit_marker) and os.path.getmtime(audit_temp) < audit_cutoff:
            for root, _, files in os.walk(audit_temp):
                for name in files:
                    result['removed_bytes'] += os.path.getsize(os.path.join(root, name))
            shutil.rmtree(audit_temp)
            result['removed_directories'] += 1
    except OSError:
        logger.warning('无法清理过期表格审计临时目录', exc_info=True)
    logger.info('启动存储维护完成：删除 %d 个备份目录、%d 个过期上传，释放 %.1f MB',
                result['removed_directories'], result.get('removed_files', 0),
                result['removed_bytes'] / 1024 / 1024)
    return result


def run_scheduled_local_backup():
    """Create the daily SQLite recovery point when SQLite is the active store.

    In PostgreSQL mode the database operator owns logical backups, so this
    compatibility scheduler is a deliberate no-op and never creates a fake
    SQLite backup.  In SQLite mode the job only creates a versioned snapshot
    beside the active store; it never changes the active store or starts a
    second writer.
    """
    with _restore_lock:
        result = backup_database('scheduled_local')
    if result.get('database') == 'postgresql':
        logger.info('PostgreSQL 模式跳过本机 SQLite 定时快照；请使用正式 PostgreSQL 备份链路')
    elif result.get('failed'):
        logger.error('定时本机备份失败: %s', result['failed'])
    else:
        logger.info('定时本机备份完成: %s', result.get('path', ''))
    return result


# ========== 恢复备份 ==========

def restore_from_backup(backup_date):
    """Restore one checksummed database and attachment snapshot."""
    if postgres_mode():
        return {
            'success': False,
            'error': '正式运行使用 PostgreSQL；SQLite 快照不能通过应用恢复。请使用已验证的 PostgreSQL dump 与附件 bundle。',
            'database': 'postgresql',
            'managed_externally': True,
        }
    normalized = str(backup_date).replace('\\', '/').strip('/')
    parts = normalized.split('/')
    if not normalized or '..' in parts or any(not part for part in parts):
        return {'success': False, 'error': 'Invalid backup path'}
    backup_root = os.path.realpath(os.path.join(DB_DIR, 'backups'))
    backup_dir = os.path.realpath(os.path.join(backup_root, *parts))
    if os.path.commonpath((backup_root, backup_dir)) != backup_root or not os.path.isdir(backup_dir):
        return {'success': False, 'error': f'Backup directory not found: {backup_date}'}
    try:
        with open(os.path.join(backup_dir, 'manifest.json'), 'r', encoding='utf-8') as handle:
            manifest = json.load(handle)
        entries = manifest.get('files') or []
        has_attachment_manifest = 'attachments' in manifest
        attachment_entries = manifest.get('attachments') or []
    except (OSError, ValueError, TypeError) as exc:
        return {'success': False, 'error': f'Backup manifest is invalid: {exc}'}
    expected_names, discovery_errors = _restore_source_names(backup_dir)
    if discovery_errors:
        return {'success': False, 'error': 'Backup source set is incomplete: ' + '; '.join(discovery_errors)}
    allowed = set(expected_names)
    manifest_names = [
        entry.get('name') if isinstance(entry, dict) else ''
        for entry in entries
    ]
    valid_manifest_names = [name for name in manifest_names if isinstance(name, str)]
    if (
        len(valid_manifest_names) != len(manifest_names)
        or len(valid_manifest_names) != len(set(valid_manifest_names))
        or set(valid_manifest_names) != allowed
    ):
        return {
            'success': False,
            'error': (
                'Backup manifest source set is incomplete: '
                f'expected {sorted(allowed)}, got {sorted(repr(name) for name in manifest_names)}'
            ),
        }
    files = []
    for entry in entries:
        name = entry.get('name') if isinstance(entry, dict) else ''
        source_path = os.path.join(backup_dir, name)
        if name not in allowed or not os.path.isfile(source_path):
            return {'success': False, 'error': f'Backup manifest contains an invalid file: {name}'}
        if entry.get('sha256') != _file_checksum(source_path):
            return {'success': False, 'error': f'Backup checksum mismatch: {name}'}
        try:
            source = sqlite3.connect(source_path)
            try:
                check = source.execute('PRAGMA integrity_check').fetchone()[0]
            finally:
                source.close()
        except sqlite3.Error as exc:
            return {'success': False, 'error': f'Backup database cannot be read: {name}: {exc}'}
        if check != 'ok':
            return {'success': False, 'error': f'Backup integrity check failed: {name}: {check}'}
        files.append((name, source_path))
    attachments = []
    attachment_backup_root = os.path.realpath(os.path.join(backup_dir, 'uploads', 'customer_files'))
    for entry in attachment_entries:
        name = entry.get('name') if isinstance(entry, dict) else ''
        source_path = os.path.realpath(os.path.join(backup_dir, name))
        if (not name or not name.startswith('uploads/customer_files/')
                or os.path.commonpath((attachment_backup_root, source_path)) != attachment_backup_root
                or not os.path.isfile(source_path)):
            return {'success': False, 'error': f'Backup manifest contains an invalid attachment: {name}'}
        if entry.get('sha256') != _file_checksum(source_path):
            return {'success': False, 'error': f'Backup attachment checksum mismatch: {name}'}
        attachments.append((name, source_path))
    if not files:
        return {'success': False, 'error': 'Backup manifest contains no restorable databases'}
    with _restore_lock:
        safety_snapshot = backup_database('before_restore')
        if safety_snapshot.get('failed'):
            return {'success': False, 'error': f'Restore safety backup failed: {safety_snapshot["failed"]}'}
        restored = []
        for name, source_path in files:
            destination_path = os.path.join(DB_DIR, name)
            temporary_path = destination_path + '.restore.tmp'
            try:
                _sqlite_snapshot(source_path, temporary_path)
                for suffix in ('-wal', '-shm'):
                    sidecar = destination_path + suffix
                    if os.path.exists(sidecar):
                        os.remove(sidecar)
                os.replace(temporary_path, destination_path)
                restored.append(name)
            except (OSError, sqlite3.Error) as exc:
                if os.path.exists(temporary_path):
                    os.remove(temporary_path)
                return {'success': False, 'error': f'Restore failed for {name}: {exc}', 'restored': restored,
                        'safety_backup': safety_snapshot.get('path', '')}
        # Restore the complete attachment tree so files removed after the
        # snapshot do not remain visible as untracked data.
        if has_attachment_manifest:
            current_attachment_root = os.path.join(DB_DIR, 'uploads', 'customer_files')
            if os.path.isdir(current_attachment_root):
                shutil.rmtree(current_attachment_root)
            for name, source_path in attachments:
                relative = os.path.relpath(source_path, attachment_backup_root)
                destination_path = os.path.join(current_attachment_root, relative)
                os.makedirs(os.path.dirname(destination_path), exist_ok=True)
                shutil.copy2(source_path, destination_path)
            restored.append('uploads/customer_files')
    return {'success': True, 'restored': restored, 'attachments': len(attachments),
            'safety_backup': safety_snapshot.get('path', '')}


def list_backups():
    """List only snapshots that include a readable integrity manifest."""
    backup_root = os.path.join(DB_DIR, 'backups')
    if not os.path.isdir(backup_root):
        return []
    backups = []
    for date_name in sorted(os.listdir(backup_root), reverse=True):
        date_path = os.path.join(backup_root, date_name)
        if not os.path.isdir(date_path):
            continue
        for snapshot_name in sorted(os.listdir(date_path), reverse=True):
            snapshot_path = os.path.join(date_path, snapshot_name)
            manifest_path = os.path.join(snapshot_path, 'manifest.json')
            if not os.path.isdir(snapshot_path) or not os.path.isfile(manifest_path):
                continue
            try:
                with open(manifest_path, 'r', encoding='utf-8') as handle:
                    manifest = json.load(handle)
                    files = manifest.get('files') or []
            except (OSError, ValueError, TypeError):
                continue
            names = [entry.get('name') for entry in files if isinstance(entry, dict)]
            attachments = []
            try:
                with open(manifest_path, 'r', encoding='utf-8') as handle:
                    attachments = json.load(handle).get('attachments') or []
            except (OSError, ValueError, TypeError):
                continue
            attachments_ok = all(
                isinstance(entry, dict)
                and str(entry.get('name', '')).startswith('uploads/customer_files/')
                and os.path.isfile(os.path.join(snapshot_path, entry['name']))
                for entry in attachments
            )
            expected_names, discovery_errors = _restore_source_names(snapshot_path)
            if (
                not discovery_errors
                and set(names) == set(expected_names)
                and all(name in expected_names and os.path.isfile(os.path.join(snapshot_path, name)) for name in names)
                and attachments_ok
            ):
                backups.append({'date': f'{date_name}/{snapshot_name}', 'files': names,
                                'attachments': len(attachments), 'path': f'{date_name}/{snapshot_name}',
                                'created_at': manifest.get('created_at', ''),
                                'reason': manifest.get('reason', '')})
    return backups


def migrate_old_database():
    """将旧的 crm_reminders.db 迁移为用户 hamid.db"""
    old_path = os.path.join(DB_DIR, 'crm_reminders.db')
    hamid_path = get_user_db_path('hamid')
    if os.path.exists(old_path) and not os.path.exists(hamid_path):
        try:
            shutil.copy2(old_path, hamid_path)
            logger.info(f'已将旧数据库 {old_path} 迁移到 {hamid_path}')
            return True
        except Exception as e:
            logger.error(f'迁移旧数据库失败: {e}')
    return False


# ========== 用户表结构 ==========

# Keep the grade vocabulary small and explicit so the UI, imports and SQLite
# constraint all agree. The +/- variants are useful when a customer sits
# between two broad priority bands without introducing arbitrary labels.
CUSTOMER_LEVEL_VALUES = (
    'A', 'A+', 'A-',
    'B', 'B+', 'B-',
    'C', 'C+', 'C-',
    'D', 'D+', 'D-',
)

# 业务阶段的六档口径：空值表示未联系或还没标，不能批量写成「未联系」。
BUSINESS_STAGE_VALUES = ('', '回复过', '寄过样品', '报过价', '成交', '流失')
# Suggestion types a customer dialogue may propose.  Kept here as well as in
# ``inbox_dialogue`` so the SQLite CHECK and the SQL table definition cannot drift
# apart: the table rebuild below reads this list.
CUSTOMER_SUGGESTION_TYPE_VALUES = ('memory', 'communication', 'task', 'contact', 'profile')

USER_TABLE_SQL = [
    # 客户表
    '''
    CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        company TEXT DEFAULT '',
        country TEXT DEFAULT '',
        level TEXT DEFAULT 'C' CHECK(level IN ('A', 'A+', 'A-', 'B', 'B+', 'B-', 'C', 'C+', 'C-', 'D', 'D+', 'D-')),
        type TEXT DEFAULT '' CHECK(type IN ('中间商', '终端', '')),
        website TEXT DEFAULT '',
        profile TEXT DEFAULT '',
        field TEXT DEFAULT '',
        status TEXT DEFAULT '未建联' CHECK(status IN ('未建联', '已建联', '跟进中', '成交', '流失')),
        notes TEXT DEFAULT '',
        system_notes TEXT DEFAULT '',
        last_contact TEXT DEFAULT '',
        next_follow_up TEXT DEFAULT '',
        manual_next_follow INTEGER DEFAULT 0,
        customer_type TEXT DEFAULT 'existing' CHECK(customer_type IN ('new', 'existing')),
        industry TEXT DEFAULT '',
        company_size TEXT DEFAULT '',
        annual_revenue TEXT DEFAULT '',
        tags TEXT DEFAULT '',
        import_source TEXT DEFAULT 'manual',
        external_source TEXT DEFAULT '',
        external_id TEXT DEFAULT '',
        source TEXT DEFAULT '',
        source_detail TEXT DEFAULT '',
        timezone TEXT DEFAULT '',
        timezone_source TEXT DEFAULT '',
        reply_habit TEXT DEFAULT '',
        attention_state TEXT DEFAULT '',
        attention_reason TEXT DEFAULT '',
        attention_updated_at TEXT DEFAULT '',
        attention_review_date TEXT DEFAULT '',
        -- Only durable, user-authored account classification lives here.
        -- Contact and next-action state are derived from communications and
        -- open dated reminders; the old status/customer_type/attention
        -- columns below remain solely for on-disk migration compatibility.
        business_stage TEXT DEFAULT '' CHECK(business_stage IN ('', '回复过', '寄过样品', '报过价', '成交', '流失')),
        business_role TEXT DEFAULT '' CHECK(business_role IN ('', '中间商', '终端')),
        customer_judgment TEXT DEFAULT '',
        is_pinned INTEGER DEFAULT 0,
        pinned_order INTEGER DEFAULT 0,
        pinned_at TEXT DEFAULT '',
        is_deleted INTEGER DEFAULT 0,
        deleted_at TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    )
    ''',
    # 提醒表
    '''
    CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        title TEXT DEFAULT '',
        content TEXT DEFAULT '',
        reason TEXT DEFAULT '',
        remind_date TEXT NOT NULL,
        is_done INTEGER DEFAULT 0,
        reminder_type TEXT DEFAULT 'follow_up',
        completed_at TEXT DEFAULT '',
        source_activity_id INTEGER,
        manual_order INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    # 跟进历史
    '''
    CREATE TABLE IF NOT EXISTS follow_up_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        content TEXT DEFAULT '',
        follow_date TEXT NOT NULL,
        result TEXT DEFAULT '',
        next_plan TEXT DEFAULT '',
        activity_type TEXT DEFAULT 'follow_up',
        direction TEXT DEFAULT 'unknown',
        contact_id INTEGER,
        related_task_id INTEGER,
        source TEXT DEFAULT 'manual',
        source_reference TEXT DEFAULT '',
        is_reported INTEGER DEFAULT 0,
        is_deleted INTEGER DEFAULT 0,
        deleted_at TEXT DEFAULT '',
        updated_at TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    # Browser communication capture keeps raw source material separate from
    # the editable activity fields and makes each imported message idempotent.
    '''
    CREATE TABLE IF NOT EXISTS communication_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        activity_id INTEGER NOT NULL UNIQUE,
        channel TEXT NOT NULL,
        source_url TEXT DEFAULT '',
        account TEXT DEFAULT '',
        conversation_identity TEXT DEFAULT '',
        adapter_version TEXT DEFAULT '',
        extraction_scope TEXT DEFAULT '',
        warnings TEXT DEFAULT '[]',
        raw_payload TEXT NOT NULL,
        cleaned_payload TEXT DEFAULT '',
        captured_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (activity_id) REFERENCES follow_up_logs(id) ON DELETE CASCADE
    )
    ''',
    '''
    CREATE TABLE IF NOT EXISTS communication_source_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_fingerprint TEXT NOT NULL UNIQUE,
        activity_id INTEGER NOT NULL,
        message_time TEXT DEFAULT '',
        direction TEXT DEFAULT 'unknown',
        raw_text TEXT DEFAULT '',
        FOREIGN KEY (activity_id) REFERENCES follow_up_logs(id) ON DELETE CASCADE
    )
    ''',
    # Gmail keeps a durable message-level receipt even when an email cannot
    # yet be assigned to a customer.  This prevents periodic syncs from
    # re-creating Inbox work and preserves the exact source message after a
    # user later confirms its customer in the shared communication flow.
    '''
    CREATE TABLE IF NOT EXISTS gmail_message_states (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider_message_id TEXT NOT NULL UNIQUE,
        provider_thread_id TEXT DEFAULT '',
        message_time TEXT DEFAULT '',
        sender_email TEXT DEFAULT '',
        recipient_emails TEXT DEFAULT '[]',
        subject TEXT DEFAULT '',
        customer_id INTEGER,
        contact_id INTEGER,
        match_status TEXT NOT NULL DEFAULT 'unmatched'
            CHECK(match_status IN ('matched', 'unmatched', 'ambiguous', 'ignored', 'error')),
        activity_id INTEGER,
        inbox_item_id INTEGER,
        raw_payload TEXT NOT NULL DEFAULT '{}',
        last_error TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
        FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE SET NULL,
        FOREIGN KEY (activity_id) REFERENCES follow_up_logs(id) ON DELETE SET NULL,
        FOREIGN KEY (inbox_item_id) REFERENCES inbox_items(id) ON DELETE SET NULL
    )
    ''',
    # 联系人
    '''
    CREATE TABLE IF NOT EXISTS contacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        name TEXT DEFAULT '',
        title TEXT DEFAULT '',
        email TEXT DEFAULT '',
        phone TEXT DEFAULT '',
        whatsapp TEXT DEFAULT '',
        linkedin TEXT DEFAULT '',
        preferred_channel TEXT DEFAULT '',
        contact_type TEXT DEFAULT 'person',
        is_primary INTEGER DEFAULT 0,
        notes TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    # 开发信
    '''
    CREATE TABLE IF NOT EXISTS outreach_emails (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        subject TEXT DEFAULT '',
        content TEXT DEFAULT '',
        sent_date TEXT DEFAULT '',
        reply_status TEXT DEFAULT 'pending' CHECK(reply_status IN ('pending', 'replied', 'bounced', 'no_reply')),
        reply_content TEXT DEFAULT '',
        reply_date TEXT DEFAULT '',
        is_reported INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        external_source TEXT DEFAULT '',
        external_id TEXT DEFAULT '',
        external_updated_at TEXT DEFAULT '',
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    # Idempotency receipts for remote integrations. A client may retry after a
    # network timeout, so the server must be able to return the original
    # result without replaying the business mutation.
    '''
    CREATE TABLE IF NOT EXISTS integration_sync_receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        integration TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_sha256 TEXT NOT NULL,
        candidate_id TEXT DEFAULT '',
        customer_id INTEGER,
        response_json TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        UNIQUE(integration, idempotency_key),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
    )
    ''',
    # A source-scoped prospect profile is the durable hand-off from an
    # autonomous research agent. It carries only agent-native research metadata
    # and suppression state; identity, contacts, delivery, replies and tasks
    # remain in the ordinary CRM tables.
    '''
    CREATE TABLE IF NOT EXISTS agent_prospect_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        legacy_user_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'sela',
        source_id TEXT NOT NULL,
        customer_id INTEGER NOT NULL,
        research_json TEXT NOT NULL DEFAULT '{}',
        contact_permission TEXT NOT NULL DEFAULT 'allowed'
            CHECK(contact_permission IN ('allowed', 'do_not_contact')),
        suppression_reason TEXT DEFAULT '',
        suppression_at TEXT DEFAULT '',
        transport_json TEXT NOT NULL DEFAULT '{}',
        address_key TEXT NOT NULL DEFAULT '',
        legal_name_key TEXT NOT NULL DEFAULT '',
        registration_key TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        UNIQUE(legacy_user_id, source, source_id),
        UNIQUE(legacy_user_id, source, customer_id),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    # A business exclusion is a durable safety/identity record even when the
    # historical name cannot yet be linked to one Trosa customer.  It replaces
    # sela's standalone blacklist and historical exclusion JSON files.
    '''
    CREATE TABLE IF NOT EXISTS business_exclusions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        legacy_user_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL,
        source_id TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        normalized_name TEXT NOT NULL DEFAULT '',
        aliases_json TEXT NOT NULL DEFAULT '[]',
        domains_json TEXT NOT NULL DEFAULT '[]',
        country TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'confirmed_exclude',
        match_policy TEXT NOT NULL DEFAULT 'hard'
            CHECK(match_policy IN ('hard', 'review_name_only')),
        reason TEXT DEFAULT '',
        linked_customer_id INTEGER,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        UNIQUE(legacy_user_id, source, source_id),
        FOREIGN KEY(linked_customer_id) REFERENCES customers(id) ON DELETE SET NULL
    )
    ''',
    'CREATE INDEX IF NOT EXISTS idx_business_exclusions_active ON business_exclusions(legacy_user_id, is_active, updated_at DESC)',
    # 操作日志
    '''
    CREATE TABLE IF NOT EXISTS operation_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id INTEGER,
        details TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime'))
    )
    ''',
    # Agent-originated writes remain proposals until the user explicitly confirms them.
    '''
    CREATE TABLE IF NOT EXISTS agent_proposals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        proposal_type TEXT NOT NULL CHECK(proposal_type IN ('task', 'activity')),
        customer_id INTEGER NOT NULL,
        payload TEXT NOT NULL,
        proposal_action TEXT DEFAULT '',
        source TEXT DEFAULT '',
        source_reference TEXT DEFAULT '',
        idempotency_key TEXT DEFAULT '',
        request_sha256 TEXT DEFAULT '',
        status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'cancelled')),
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        confirmed_at TEXT DEFAULT '',
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    # Gateway proposal retries are handled per user database.  The original
    # request hash detects reuse of a key for different business content.
    '''
    CREATE TABLE IF NOT EXISTS agent_gateway_idempotency (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_sha256 TEXT NOT NULL,
        proposal_id INTEGER,
        response_json TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        UNIQUE(action, idempotency_key),
        FOREIGN KEY (proposal_id) REFERENCES agent_proposals(id) ON DELETE SET NULL
    )
    ''',
    # Direct Agent writes point at the same durable undo snapshot as the CRM
    # action.  This adds attribution and a stable action id without duplicating
    # the business data or its rollback representation.
    '''
    CREATE TABLE IF NOT EXISTS agent_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action_id TEXT NOT NULL UNIQUE,
        token_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        customer_id INTEGER,
        related_type TEXT DEFAULT '',
        related_id INTEGER,
        undo_token TEXT NOT NULL,
        request_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('completed', 'undone')),
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        undone_at TEXT DEFAULT '',
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
    )
    ''',
    # Every user-confirmed mutation stores a before/after snapshot. Undo is
    # conflict-aware: a later edit prevents an old snapshot from overwriting it.
    '''
    CREATE TABLE IF NOT EXISTS undo_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT NOT NULL UNIQUE,
        operation TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id INTEGER,
        description TEXT DEFAULT '',
        entities TEXT NOT NULL,
        status TEXT DEFAULT 'available' CHECK(status IN ('available', 'undone', 'blocked')),
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        undone_at TEXT DEFAULT ''
    )
    ''',
    # Excel recovery is auditable and idempotent: each original cell maps to one activity hash.
    '''
    CREATE TABLE IF NOT EXISTS import_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_name TEXT NOT NULL,
        source_sha256 TEXT NOT NULL,
        imported_at TEXT DEFAULT (datetime('now', 'localtime')),
        imported_count INTEGER DEFAULT 0,
        skipped_count INTEGER DEFAULT 0,
        created_customers INTEGER DEFAULT 0,
        details TEXT DEFAULT ''
    )
    ''',
    '''
    CREATE TABLE IF NOT EXISTS imported_activity_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        activity_hash TEXT NOT NULL UNIQUE,
        source_key TEXT DEFAULT '',
        batch_id INTEGER,
        customer_id INTEGER NOT NULL,
        source_name TEXT NOT NULL,
        source_sheet TEXT DEFAULT '',
        source_cell TEXT DEFAULT '',
        source_header TEXT DEFAULT '',
        activity_id INTEGER,
        imported_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
        FOREIGN KEY (batch_id) REFERENCES import_batches(id) ON DELETE SET NULL
    )
    ''',
    '''
    CREATE TABLE IF NOT EXISTS import_unmatched_customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        unmatched_hash TEXT DEFAULT '',
        batch_id INTEGER,
        customer_name TEXT NOT NULL,
        country TEXT DEFAULT '',
        website TEXT DEFAULT '',
        source_sheet TEXT DEFAULT '',
        source_row INTEGER,
        reason TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (batch_id) REFERENCES import_batches(id) ON DELETE CASCADE
    )
    ''',
    # Inbox is deliberately small: it stores only items that still need a human decision.
    '''
    CREATE TABLE IF NOT EXISTS inbox_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_type TEXT NOT NULL,
        customer_id INTEGER,
        title TEXT NOT NULL,
        content TEXT DEFAULT '',
        dedupe_key TEXT DEFAULT '' UNIQUE,
        status TEXT DEFAULT 'open' CHECK(status IN ('open', 'archived', 'resolved')),
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        resolved_at TEXT DEFAULT '',
        resolution_reason TEXT DEFAULT '',
        resolution_note TEXT DEFAULT '',
        question_kind TEXT DEFAULT '',
        question_key TEXT DEFAULT '',
        source_type TEXT DEFAULT '',
        resolution_source TEXT DEFAULT '',
        resolved_by TEXT DEFAULT '',
        evidence TEXT DEFAULT '[]',
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    # Reusable, deterministic identity facts.  One active row maps an explicit
    # external identifier (email address, website domain, provider thread id or
    # source identity) to exactly one Customer.  A human confirmation or
    # correction is stored here so the same fact never asks twice.
    '''
    CREATE TABLE IF NOT EXISTS identity_link_facts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        identifier_type TEXT NOT NULL
            CHECK(identifier_type IN ('email', 'domain', 'thread', 'source')),
        identifier_value TEXT NOT NULL,
        customer_id INTEGER NOT NULL,
        origin TEXT NOT NULL DEFAULT 'human_confirmed'
            CHECK(origin IN ('human_confirmed', 'auto', 'imported')),
        method TEXT DEFAULT '',
        resolution TEXT DEFAULT '',
        source_inbox_item_id INTEGER,
        revoked_at TEXT DEFAULT '',
        created_by TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    # 邮件发送记录（保留但不再前台展示）
    '''
    CREATE TABLE IF NOT EXISTS email_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        status TEXT NOT NULL,
        message TEXT DEFAULT '',
        reminder_count INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now', 'localtime'))
    )
    ''',
    # 邮箱可发送性检查结果。每个用户维护自己的本地验证缓存。
    '''
    CREATE TABLE IF NOT EXISTS email_verifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        normalized_email TEXT DEFAULT '',
        domain TEXT DEFAULT '',
        deliverability_status TEXT DEFAULT 'unknown',
        confidence TEXT DEFAULT 'low',
        address_type TEXT DEFAULT 'person',
        risk_flags TEXT DEFAULT '[]',
        evidence TEXT DEFAULT '[]',
        mx_records TEXT DEFAULT '[]',
        checked_at TEXT DEFAULT (datetime('now', 'localtime')),
        expires_at TEXT DEFAULT ''
    )
    ''',
    # 发送、退信和回复提供的邮箱级证据；为后续邮件接入保留。
    '''
    CREATE TABLE IF NOT EXISTS email_delivery_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL,
        contact_id INTEGER,
        outreach_email_id INTEGER,
        event_type TEXT NOT NULL,
        smtp_code TEXT DEFAULT '',
        enhanced_status TEXT DEFAULT '',
        diagnostic_text TEXT DEFAULT '',
        remote_mta TEXT DEFAULT '',
        message_id TEXT DEFAULT '',
        source TEXT DEFAULT 'manual',
        occurred_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE SET NULL,
        FOREIGN KEY (outreach_email_id) REFERENCES outreach_emails(id) ON DELETE SET NULL
    )
    ''',
    # SMTP 探测在独立调度任务中执行，避免导入接口被网络超时阻塞。
    '''
    CREATE TABLE IF NOT EXISTS email_verification_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        domain TEXT DEFAULT '',
        status TEXT DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'completed', 'failed')),
        attempts INTEGER DEFAULT 0,
        next_run_at TEXT DEFAULT (datetime('now', 'localtime')),
        last_error TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    )
    ''',
    # Catch-all 判断按域名缓存，控制对同一邮件域名的探测频率。
    '''
    CREATE TABLE IF NOT EXISTS email_domain_probes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        domain TEXT NOT NULL UNIQUE,
        catchall_status TEXT DEFAULT 'unknown',
        evidence TEXT DEFAULT '[]',
        checked_at TEXT DEFAULT (datetime('now', 'localtime')),
        next_check_at TEXT DEFAULT ''
    )
    ''',
    # 客户文件：挂在客户资料下的附件，元数据入库、二进制文件落盘
    # （uploads/customer_files/）。数据库保留来源、校验与归属信息，
    # 文件本体由备份清单单独校验并恢复。
    '''
    CREATE TABLE IF NOT EXISTS customer_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        original_name TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_size INTEGER DEFAULT 0,
        mime_type TEXT DEFAULT '',
        category TEXT DEFAULT '',
        sha256 TEXT DEFAULT '',
        uploaded_by TEXT DEFAULT '',
        is_deleted INTEGER DEFAULT 0,
        deleted_at TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_attachment_evidence (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        question_key TEXT NOT NULL,
        customer_id INTEGER NOT NULL,
        file_id INTEGER NOT NULL,
        purpose TEXT DEFAULT 'investigation',
        analysis_status TEXT DEFAULT 'uploaded',
        extraction_json TEXT DEFAULT '{}',
        conclusion_json TEXT DEFAULT '{}',
        uploaded_by TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        UNIQUE(question_key, file_id),
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
        FOREIGN KEY (file_id) REFERENCES customer_files(id) ON DELETE CASCADE
    )
    ''',
    # Follow-up suggestions (migrations/0123_followup_suggestions.sql).  SQLite
    # mirror for the default test suite; PostgreSQL is the production store.
    '''
    CREATE TABLE IF NOT EXISTS followup_suggestions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        account_id TEXT NOT NULL,
        suggestion_date TEXT NOT NULL,
        rule TEXT NOT NULL CHECK(rule IN ('R1', 'R2', 'R3', 'R4')),
        certainty TEXT NOT NULL DEFAULT 'hint' CHECK(certainty IN ('certain', 'hint')),
        evidence_event_id TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL,
        facts TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'new'
            CHECK(status IN ('new', 'handled', 'dismissed', 'snoozed', 'expired', 'voided')),
        snooze_until TEXT,
        feedback_reason TEXT,
        handled_at TEXT,
        dismissed_at TEXT,
        snoozed_at TEXT,
        expired_at TEXT,
        voided_at TEXT,
        dedupe_key TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT,
        UNIQUE(organization_id, legacy_user_id, dedupe_key)
    )
    ''',
    '''
    CREATE INDEX IF NOT EXISTS followup_suggestions_member_status_idx
        ON followup_suggestions (organization_id, legacy_user_id, status, suggestion_date DESC)
    ''',
    # Inbox dialogue (see sela docs/proposals/inbox-dialogue-contract.md and
    # migrations/0114_inbox_dialogue.sql).  PostgreSQL is the production store;
    # these SQLite mirrors keep the default test suite able to exercise the
    # whole contract without a live database.  ``id`` values are UUID strings
    # and jsonb columns are JSON text.
    '''
    CREATE TABLE IF NOT EXISTS inbox_threads (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        subject TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'closed')),
        awaiting TEXT NOT NULL DEFAULT 'human' CHECK(awaiting IN ('human', 'sela', 'none')),
        revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
        opened_at TEXT,
        updated_at TEXT,
        closed_at TEXT,
        closed_by TEXT CHECK(closed_by IN ('human', 'sela', 'system')),
        closed_summary TEXT
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_threads_open_subject_idx
        ON inbox_threads (organization_id, legacy_user_id, subject)
        WHERE status = 'open' AND subject IS NOT NULL
    ''',
    '''
    CREATE INDEX IF NOT EXISTS inbox_threads_awaiting_idx
        ON inbox_threads (organization_id, legacy_user_id, awaiting, updated_at DESC)
        WHERE status = 'open'
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_threads_customer_subject_idx
        ON inbox_threads (organization_id, legacy_user_id, subject)
        WHERE subject LIKE 'customer:%'
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK(seq >= 1),
        role TEXT NOT NULL CHECK(role IN ('sela', 'human', 'system')),
        actor TEXT,
        text TEXT NOT NULL,
        suggested_replies TEXT NOT NULL DEFAULT '[]',
        refs TEXT NOT NULL DEFAULT '[]',
        hints TEXT,
        attachments TEXT NOT NULL DEFAULT '[]',
        awaiting_after TEXT CHECK(awaiting_after IN ('human', 'sela', 'none')),
        idempotency_key TEXT,
        created_at TEXT,
        UNIQUE(thread_id, seq),
        FOREIGN KEY (thread_id) REFERENCES inbox_threads(id) ON DELETE CASCADE
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_messages_idem_idx
        ON inbox_messages (thread_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_action_receipts (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response TEXT NOT NULL DEFAULT '{}',
        message_id TEXT,
        consumed_message_id TEXT,
        created_at TEXT,
        UNIQUE(organization_id, legacy_user_id, operation, idempotency_key),
        FOREIGN KEY (thread_id) REFERENCES inbox_threads(id) ON DELETE CASCADE
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_receipts_consumed_idx
        ON inbox_action_receipts (organization_id, legacy_user_id, consumed_message_id)
        WHERE consumed_message_id IS NOT NULL
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_thread_progress (
        thread_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL DEFAULT '',
        seq INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL,
        marks TEXT NOT NULL DEFAULT '[]',
        at TEXT,
        FOREIGN KEY (thread_id) REFERENCES inbox_threads(id) ON DELETE CASCADE
    )
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_legacy_route_hits (
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        route TEXT NOT NULL,
        day TEXT NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (organization_id, legacy_user_id, route, day)
    )
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_customer_memories (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        customer_id INTEGER NOT NULL,
        memory_key TEXT NOT NULL,
        content TEXT NOT NULL CHECK(length(trim(content)) BETWEEN 1 AND 4000),
        source_message_id TEXT,
        supersedes_memory_id TEXT,
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
        created_at TEXT,
        updated_at TEXT,
        FOREIGN KEY (thread_id) REFERENCES inbox_threads(id) ON DELETE CASCADE,
        FOREIGN KEY (source_message_id) REFERENCES inbox_messages(id),
        FOREIGN KEY (supersedes_memory_id) REFERENCES inbox_customer_memories(id)
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_customer_memories_active_key_idx
        ON inbox_customer_memories (organization_id, legacy_user_id, customer_id, memory_key)
        WHERE active = 1
    ''',
    '''
    CREATE INDEX IF NOT EXISTS inbox_customer_memories_scope_idx
        ON inbox_customer_memories (organization_id, legacy_user_id, thread_id, active, updated_at DESC)
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_customer_summaries (
        thread_id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        customer_id INTEGER NOT NULL,
        summarized_seq INTEGER NOT NULL CHECK(summarized_seq >= 1),
        summary TEXT NOT NULL CHECK(length(trim(summary)) BETWEEN 1 AND 12000),
        updated_at TEXT,
        FOREIGN KEY (thread_id) REFERENCES inbox_threads(id) ON DELETE CASCADE
    )
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_customer_suggestions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        customer_id INTEGER NOT NULL,
        source_message_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('memory', 'communication', 'task', 'contact', 'profile')),
        payload TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'ignored')),
        idempotency_key TEXT NOT NULL,
        confirmed_at TEXT,
        confirmed_by TEXT,
        created_at TEXT,
        FOREIGN KEY (thread_id) REFERENCES inbox_threads(id) ON DELETE CASCADE,
        FOREIGN KEY (source_message_id) REFERENCES inbox_messages(id)
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_customer_suggestions_thread_key_idx
        ON inbox_customer_suggestions (thread_id, idempotency_key)
    ''',
    '''
    CREATE INDEX IF NOT EXISTS inbox_customer_suggestions_pending_idx
        ON inbox_customer_suggestions (organization_id, legacy_user_id, thread_id, status, created_at)
    ''',
    '''
    CREATE TABLE IF NOT EXISTS inbox_customer_ai_audit (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        customer_id INTEGER NOT NULL,
        operation TEXT NOT NULL,
        actor TEXT NOT NULL,
        source_message_id TEXT,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        undo_token TEXT,
        created_at TEXT,
        FOREIGN KEY (thread_id) REFERENCES inbox_threads(id) ON DELETE CASCADE,
        FOREIGN KEY (source_message_id) REFERENCES inbox_messages(id)
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_customer_ai_audit_thread_op_key_idx
        ON inbox_customer_ai_audit (thread_id, operation, idempotency_key)
    ''',
    '''
    CREATE INDEX IF NOT EXISTS inbox_customer_ai_audit_scope_idx
        ON inbox_customer_ai_audit (organization_id, legacy_user_id, thread_id, created_at DESC)
    ''',
    # Company-level business memories (hard rules, prices, strategies).
    # PostgreSQL is the shared formal store; this SQLite mirror keeps isolated
    # development and tests on the same shape.
    '''
    CREATE TABLE IF NOT EXISTS company_memories (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'company' CHECK(scope = 'company'),
        topic_key TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK(kind IN ('rule', 'price', 'strategy', 'precedent')),
        title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
        body TEXT NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 8000),
        applies_when TEXT NOT NULL DEFAULT '{}',
        structured TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'draft'
            CHECK(status IN ('draft', 'active', 'superseded', 'retired', 'rejected')),
        effective_from TEXT NOT NULL DEFAULT (date('now', 'localtime')),
        effective_to TEXT,
        supersedes_id TEXT,
        source TEXT NOT NULL DEFAULT 'manual'
            CHECK(source IN ('manual', 'proposal', 'inbox_decision', 'migration')),
        source_refs TEXT NOT NULL DEFAULT '[]',
        migration_batch TEXT,
        confirmed_by TEXT,
        confirmed_at TEXT,
        created_by TEXT NOT NULL DEFAULT '',
        updated_by TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime')),
        CHECK(status <> 'active' OR (
            confirmed_by IS NOT NULL AND length(trim(confirmed_by)) > 0 AND confirmed_at IS NOT NULL
        )),
        CHECK(kind NOT IN ('rule', 'price') OR length(trim(topic_key)) > 0),
        FOREIGN KEY(supersedes_id) REFERENCES company_memories(id)
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS company_memories_active_topic_idx
        ON company_memories (organization_id, topic_key)
        WHERE status = 'active' AND kind IN ('rule', 'price')
    ''',
    '''
    CREATE INDEX IF NOT EXISTS company_memories_scope_idx
        ON company_memories (organization_id, status, kind, effective_from)
    ''',
    '''
    CREATE INDEX IF NOT EXISTS company_memories_topic_idx
        ON company_memories (organization_id, topic_key, status)
    ''',
    '''
    CREATE TABLE IF NOT EXISTS memory_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        organization_id TEXT NOT NULL DEFAULT '',
        memory_id TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'manual',
        source_path TEXT NOT NULL DEFAULT '',
        source_line INTEGER NOT NULL DEFAULT 0,
        source_quote TEXT NOT NULL DEFAULT '',
        source_ref TEXT NOT NULL DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY(memory_id) REFERENCES company_memories(id) ON DELETE CASCADE
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS memory_sources_unique_idx
        ON memory_sources (organization_id, memory_id, source_type, source_path, source_line)
    ''',
    '''
    CREATE INDEX IF NOT EXISTS memory_sources_memory_idx
        ON memory_sources (organization_id, memory_id)
    ''',
    '''
    CREATE TABLE IF NOT EXISTS memory_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        organization_id TEXT NOT NULL DEFAULT '',
        memory_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        member TEXT NOT NULL DEFAULT '',
        run_record_path TEXT NOT NULL DEFAULT '',
        metadata TEXT NOT NULL DEFAULT '{}',
        used_at TEXT DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY(memory_id) REFERENCES company_memories(id) ON DELETE CASCADE
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS memory_usage_run_memory_idx
        ON memory_usage (organization_id, run_id, memory_id)
    ''',
    '''
    CREATE INDEX IF NOT EXISTS memory_usage_memory_idx
        ON memory_usage (organization_id, memory_id, used_at DESC)
    ''',
    # Team memory (migrations/0154_team_memory.sql): customer traits shared
    # inside the organization, one member's private habits, delete
    # suppression and per-run usage.  Mirrors the PostgreSQL shape exactly.
    '''
    CREATE TABLE IF NOT EXISTS customer_traits (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        account_id TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        content TEXT NOT NULL,
        structured TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active'
            CHECK(status IN ('active', 'candidate', 'superseded', 'retired', 'rejected')),
        source_kind TEXT NOT NULL,
        source_thread_id TEXT,
        source_message_id TEXT,
        evidence TEXT NOT NULL DEFAULT '[]',
        effective_from TEXT NOT NULL DEFAULT (date('now', 'localtime')),
        effective_to TEXT,
        supersedes_id TEXT,
        created_by TEXT NOT NULL DEFAULT '',
        confirmed_by TEXT,
        confirmed_at TEXT,
        updated_by TEXT NOT NULL DEFAULT '',
        created_at TEXT,
        updated_at TEXT,
        CHECK(status <> 'active' OR (length(trim(created_by)) > 0 AND effective_to IS NULL)),
        CHECK(status <> 'candidate' OR (source_kind = 'system_observed' AND effective_to IS NULL)),
        FOREIGN KEY(supersedes_id) REFERENCES customer_traits(id)
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS customer_traits_active_topic_idx
        ON customer_traits (organization_id, account_id, topic_key)
        WHERE status = 'active'
    ''',
    '''
    CREATE INDEX IF NOT EXISTS customer_traits_account_idx
        ON customer_traits (organization_id, account_id, status, updated_at DESC)
    ''',
    '''
    CREATE INDEX IF NOT EXISTS customer_traits_topic_idx
        ON customer_traits (organization_id, topic_key, updated_at DESC)
    ''',
    '''
    CREATE TABLE IF NOT EXISTS member_habits (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL,
        task_scope TEXT NOT NULL DEFAULT 'any'
            CHECK(task_scope IN ('any', 'writer', 'reply', 'inbox', 'followup', 'quote')),
        account_id TEXT,
        topic_key TEXT NOT NULL,
        content TEXT NOT NULL,
        structured TEXT NOT NULL DEFAULT '{}',
        strength TEXT NOT NULL DEFAULT 'explicit'
            CHECK(strength IN ('explicit', 'observed')),
        observation_count INTEGER NOT NULL DEFAULT 1 CHECK(observation_count >= 0),
        status TEXT NOT NULL DEFAULT 'active'
            CHECK(status IN ('active', 'candidate', 'retired', 'rejected')),
        evidence TEXT NOT NULL DEFAULT '[]',
        effective_from TEXT NOT NULL DEFAULT (date('now', 'localtime')),
        effective_to TEXT,
        confirmed_by TEXT,
        confirmed_at TEXT,
        created_at TEXT,
        updated_at TEXT,
        CHECK(status <> 'active' OR effective_to IS NULL)
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS member_habits_active_key_idx
        ON member_habits (organization_id, legacy_user_id, task_scope, topic_key,
                          COALESCE(account_id, ''))
        WHERE status = 'active'
    ''',
    '''
    CREATE INDEX IF NOT EXISTS member_habits_owner_idx
        ON member_habits (organization_id, legacy_user_id, status, updated_at DESC)
    ''',
    '''
    CREATE TABLE IF NOT EXISTS memory_suppressions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL CHECK(scope IN ('customer_trait', 'member_habit')),
        scope_key TEXT NOT NULL,
        topic_key TEXT NOT NULL DEFAULT '',
        source_ref TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS memory_suppressions_key_idx
        ON memory_suppressions (organization_id, scope, scope_key, topic_key, source_ref)
    ''',
    '''
    CREATE TABLE IF NOT EXISTS memory_run_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        organization_id TEXT NOT NULL DEFAULT '',
        run_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        member TEXT NOT NULL DEFAULT '',
        memory_kind TEXT NOT NULL
            CHECK(memory_kind IN ('company', 'customer_trait', 'member_habit')),
        memory_id TEXT NOT NULL,
        memory_version TEXT NOT NULL DEFAULT '',
        thread_id TEXT,
        customer_id INTEGER,
        injected INTEGER NOT NULL DEFAULT 1 CHECK(injected IN (0, 1)),
        declared INTEGER NOT NULL DEFAULT 0 CHECK(declared IN (0, 1)),
        validation TEXT NOT NULL DEFAULT 'not_checked'
            CHECK(validation IN ('not_checked', 'passed', 'failed', 'unverifiable')),
        validation_detail TEXT NOT NULL DEFAULT '',
        run_record_path TEXT NOT NULL DEFAULT '',
        metadata TEXT NOT NULL DEFAULT '{}',
        used_at TEXT
    )
    ''',
    '''
    CREATE UNIQUE INDEX IF NOT EXISTS memory_run_usage_key_idx
        ON memory_run_usage (organization_id, run_id, memory_kind, memory_id)
    ''',
    '''
    CREATE INDEX IF NOT EXISTS memory_run_usage_run_idx
        ON memory_run_usage (organization_id, run_id, used_at DESC)
    ''',
    '''
    CREATE INDEX IF NOT EXISTS memory_run_usage_memory_idx
        ON memory_run_usage (organization_id, memory_kind, memory_id, used_at DESC)
    ''',
    '''
    CREATE TABLE IF NOT EXISTS legacy_row_refs (
        organization_id TEXT NOT NULL DEFAULT '',
        legacy_user_id TEXT NOT NULL DEFAULT '',
        table_name TEXT NOT NULL,
        legacy_id INTEGER NOT NULL,
        target_id TEXT NOT NULL,
        created_at TEXT,
        PRIMARY KEY (organization_id, legacy_user_id, table_name, legacy_id)
    )
    ''',
    '''
    CREATE INDEX IF NOT EXISTS legacy_row_refs_target_idx
        ON legacy_row_refs (target_id, table_name)
    ''',
]

# 用户数据库迁移：为旧库加新列
USER_MIGRATIONS = {
    'agent_prospect_profiles': {
        'address_key': "TEXT NOT NULL DEFAULT ''",
        'legal_name_key': "TEXT NOT NULL DEFAULT ''",
        'registration_key': "TEXT NOT NULL DEFAULT ''",
    },
    'customers': {
        # Older customer databases predate the audit timestamp. Keep this
        # migration explicit because customer list sorting relies on it.
        'updated_at': "TEXT DEFAULT ''",
        'system_notes': "TEXT DEFAULT ''",
        'manual_next_follow': "INTEGER DEFAULT 0",
        'last_contact': "TEXT DEFAULT ''",
        'customer_type': "TEXT DEFAULT 'existing'",
        'industry': "TEXT DEFAULT ''",
        'company_size': "TEXT DEFAULT ''",
        'annual_revenue': "TEXT DEFAULT ''",
        'tags': "TEXT DEFAULT ''",
        'import_source': "TEXT DEFAULT 'manual'",
        'external_source': "TEXT DEFAULT ''",
        'external_id': "TEXT DEFAULT ''",
        'source': "TEXT DEFAULT ''",
        'source_detail': "TEXT DEFAULT ''",
        'timezone': "TEXT DEFAULT ''",
        'timezone_source': "TEXT DEFAULT ''",
        'reply_habit': "TEXT DEFAULT ''",
        'attention_state': "TEXT DEFAULT ''",
        'attention_reason': "TEXT DEFAULT ''",
        'attention_updated_at': "TEXT DEFAULT ''",
        'attention_review_date': "TEXT DEFAULT ''",
        'business_stage': "TEXT DEFAULT ''",
        'business_role': "TEXT DEFAULT ''",
        'customer_judgment': "TEXT DEFAULT ''",
        'is_pinned': "INTEGER DEFAULT 0",
        'pinned_order': "INTEGER DEFAULT 0",
        'pinned_at': "TEXT DEFAULT ''",
        'is_deleted': "INTEGER DEFAULT 0",
        'deleted_at': "TEXT DEFAULT ''",
    },
    'reminders': {
        'reminder_type': "TEXT DEFAULT 'follow_up'",
        'title': "TEXT DEFAULT ''",
        'reason': "TEXT DEFAULT ''",
        'completed_at': "TEXT DEFAULT ''",
        'source_activity_id': "INTEGER",
        'manual_order': "INTEGER DEFAULT 0",
        # Task editing records an audit timestamp. Keep legacy reminder
        # databases compatible with the current update queries.
        'updated_at': "TEXT DEFAULT ''",
    },
    'follow_up_logs': {
        'source': "TEXT DEFAULT 'manual'",
        'source_reference': "TEXT DEFAULT ''",
        'is_reported': "INTEGER DEFAULT 0",
        'activity_type': "TEXT DEFAULT 'follow_up'",
        'direction': "TEXT DEFAULT 'unknown'",
        'contact_id': "INTEGER",
        'related_task_id': "INTEGER",
        'is_deleted': "INTEGER DEFAULT 0",
        'deleted_at': "TEXT DEFAULT ''",
        'updated_at': "TEXT DEFAULT ''",
        # JSON array of business events this record is about (quote/sample/pi).
        'deal_events': "TEXT DEFAULT ''",
    },
    'outreach_emails': {
        'is_reported': "INTEGER DEFAULT 0",
        'recipient_email': "TEXT DEFAULT ''",
        'contact_id': "INTEGER",
        'message_id': "TEXT DEFAULT ''",
        'external_source': "TEXT DEFAULT ''",
        'external_id': "TEXT DEFAULT ''",
        'external_updated_at': "TEXT DEFAULT ''",
    },
    'contacts': {
        'whatsapp': "TEXT DEFAULT ''",
        'preferred_channel': "TEXT DEFAULT ''",
        'contact_type': "TEXT DEFAULT 'person'",
    },
    'inbox_items': {
        'resolution_reason': "TEXT DEFAULT ''",
        'resolution_note': "TEXT DEFAULT ''",
        'question_kind': "TEXT DEFAULT ''",
        'question_key': "TEXT DEFAULT ''",
        'source_type': "TEXT DEFAULT ''",
        'resolution_source': "TEXT DEFAULT ''",
        'resolved_by': "TEXT DEFAULT ''",
        'evidence': "TEXT DEFAULT '[]'",
        # Structured Sela fact/decision request retained alongside the human
        # content text so the API can round-trip kind/severity/proposal/
        # missing_facts/decision/evidence/resume without re-parsing prose.
        'request_json': "TEXT DEFAULT ''",
    },
    'import_unmatched_customers': {
        'unmatched_hash': "TEXT DEFAULT ''",
    },
    'imported_activity_rows': {
        'source_key': "TEXT DEFAULT ''",
    },
    'agent_proposals': {
        'proposal_action': "TEXT DEFAULT ''",
        'source': "TEXT DEFAULT ''",
        'source_reference': "TEXT DEFAULT ''",
        'idempotency_key': "TEXT DEFAULT ''",
        'request_sha256': "TEXT DEFAULT ''",
    },
    'agent_actions': {
        'user_id': "TEXT DEFAULT ''",
    },
    'operation_logs': {
        'user_id': "TEXT DEFAULT ''",
    },
}


def _merge_duplicate_contact_emails(cursor):
    """Merge legacy contacts that share one normalized email inside a customer."""
    cursor.execute('''SELECT customer_id, lower(trim(email)) AS normalized_email
                      FROM contacts WHERE trim(email) <> ''
                      GROUP BY customer_id, lower(trim(email)) HAVING COUNT(*) > 1''')
    groups = cursor.fetchall()
    merged_count = 0
    generic_names = {'公司公共邮箱', '公共邮箱', '联系人', 'contact', 'info'}
    merge_fields = ('name', 'title', 'phone', 'whatsapp', 'linkedin',
                    'preferred_channel', 'contact_type', 'notes')
    for customer_id, normalized_email in groups:
        cursor.execute('''SELECT * FROM contacts
                          WHERE customer_id=? AND lower(trim(email))=?
                          ORDER BY is_primary DESC, id ASC''', (customer_id, normalized_email))
        rows = [dict(row) for row in cursor.fetchall()]
        if len(rows) < 2:
            continue
        survivor = rows[0]
        for duplicate in rows[1:]:
            for field in merge_fields:
                if not survivor.get(field) and duplicate.get(field):
                    survivor[field] = duplicate[field]
            old_name = (survivor.get('name') or '').strip().casefold()
            new_name = (duplicate.get('name') or '').strip()
            if new_name and old_name in generic_names and new_name.casefold() not in generic_names:
                survivor['name'] = new_name
            survivor['is_primary'] = max(survivor.get('is_primary') or 0, duplicate.get('is_primary') or 0)
            cursor.execute('DELETE FROM contacts WHERE id=?', (duplicate['id'],))
            merged_count += 1
        cursor.execute('''UPDATE contacts SET name=?, title=?, email=?, phone=?, whatsapp=?, linkedin=?,
                          preferred_channel=?, contact_type=?, is_primary=?, notes=? WHERE id=?''',
                       (survivor.get('name') or '', survivor.get('title') or '', normalized_email,
                        survivor.get('phone') or '', survivor.get('whatsapp') or '', survivor.get('linkedin') or '',
                        survivor.get('preferred_channel') or '', survivor.get('contact_type') or 'person',
                        survivor.get('is_primary') or 0, survivor.get('notes') or '', survivor['id']))
    cursor.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_customer_email_unique
                      ON contacts(customer_id, lower(trim(email))) WHERE trim(email) <> '' ''')
    return merged_count


def _quarantine_duplicate_external_identities(cursor):
    """Keep legacy duplicate integration keys without blocking startup.

    The unique indexes below were added after some older databases already
    existed.  Preserve every row, keep the lowest id as the canonical
    identity, and suffix later duplicates with a recoverable marker before
    SQLite tries to build the unique indexes.
    """
    quarantined = 0
    for table_name in ('customers', 'outreach_emails'):
        rows = cursor.execute(
            f'''SELECT id, external_source, external_id FROM {table_name}
                WHERE trim(COALESCE(external_source, '')) <> ''
                  AND trim(COALESCE(external_id, '')) <> ''
                ORDER BY id'''
        ).fetchall()
        owners = {}
        for row_id, source, external_id in rows:
            key = (str(source).strip(), str(external_id).strip())
            survivor_id = owners.setdefault(key, row_id)
            if survivor_id == row_id:
                continue
            original_id = str(external_id).strip()
            candidate_id = f'{original_id}#duplicate:{row_id}'
            suffix = 2
            while cursor.execute(
                f'SELECT 1 FROM {table_name} WHERE external_source=? AND external_id=? LIMIT 1',
                (source, candidate_id),
            ).fetchone():
                candidate_id = f'{original_id}#duplicate:{row_id}-{suffix}'
                suffix += 1
            cursor.execute(
                f'UPDATE {table_name} SET external_id=? WHERE id=?',
                (candidate_id, row_id),
            )
            if table_name == 'customers':
                cursor.execute(
                    '''UPDATE customers
                       SET system_notes=trim(
                           COALESCE(system_notes, '') ||
                           CASE WHEN trim(COALESCE(system_notes, ''))='' THEN '' ELSE char(10) END ||
                           ?
                       )
                       WHERE id=?''',
                    (f'外部身份键重复，已隔离；原键={source}:{original_id}；保留记录={survivor_id}',
                     row_id),
                )
            quarantined += 1
    return quarantined


def _quarantine_duplicate_unmatched_hashes(cursor):
    """Preserve repeated legacy unmatched rows before adding their index."""
    quarantined = 0
    rows = cursor.execute(
        '''SELECT id, unmatched_hash FROM import_unmatched_customers
           WHERE trim(COALESCE(unmatched_hash, '')) <> ''
           ORDER BY id'''
    ).fetchall()
    owners = {}
    for row_id, unmatched_hash in rows:
        original_hash = str(unmatched_hash).strip()
        survivor_id = owners.setdefault(original_hash, row_id)
        if survivor_id == row_id:
            continue
        candidate_hash = f'{original_hash}#duplicate:{row_id}'
        suffix = 2
        while cursor.execute(
            'SELECT 1 FROM import_unmatched_customers WHERE unmatched_hash=? LIMIT 1',
            (candidate_hash,),
        ).fetchone():
            candidate_hash = f'{original_hash}#duplicate:{row_id}-{suffix}'
            suffix += 1
        cursor.execute(
            '''UPDATE import_unmatched_customers
               SET unmatched_hash=?,
                   reason=trim(
                       COALESCE(reason, '') ||
                       CASE WHEN trim(COALESCE(reason, ''))='' THEN '' ELSE char(10) END ||
                       ?
                   )
               WHERE id=?''',
            (candidate_hash, f'未匹配事实键重复，已隔离；原键={original_hash}；保留记录={survivor_id}', row_id),
        )
        quarantined += 1
    return quarantined


def _sqlite_check_values(table_sql, column):
    """Read the literal values of a simple ``CHECK(column IN (...))`` clause."""
    match = re.search(
        r'CHECK\s*\(\s*["`\[]?' + re.escape(column) + r'["`\]]?\s+IN\s*\(([^)]*)\)',
        table_sql, re.IGNORECASE,
    )
    if not match:
        return None
    return {value.replace("''", "'") for value in re.findall(r"'((?:[^']|'')*)'", match.group(1))}


def _migrate_customer_level_constraint(cursor):
    """Keep the SQLite grade and business-stage CHECKs in step with the code.

    SQLite cannot alter a CHECK constraint in place. Rebuild only the
    customers table, keep all existing columns and indexes, and normalize any
    legacy unexpected value while copying.
    """
    table_row = cursor.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='customers'"
    ).fetchone()
    table_sql = (table_row[0] or '') if table_row else ''
    level_values = _sqlite_check_values(table_sql, 'level')
    stage_values = _sqlite_check_values(table_sql, 'business_stage')
    if level_values == set(CUSTOMER_LEVEL_VALUES) and stage_values == set(BUSINESS_STAGE_VALUES):
        return

    connection = cursor.connection
    connection.commit()
    foreign_keys_enabled = bool(cursor.execute('PRAGMA foreign_keys').fetchone()[0])
    index_rows = cursor.execute(
        "SELECT name, sql FROM sqlite_master "
        "WHERE type='index' AND tbl_name='customers' AND sql IS NOT NULL"
    ).fetchall()
    old_columns = [row[1] for row in cursor.execute('PRAGMA table_info(customers)').fetchall()]

    cursor.execute('PRAGMA foreign_keys=OFF')
    connection.execute('BEGIN IMMEDIATE')
    try:
        cursor.execute('DROP TABLE IF EXISTS customers_new')
        create_sql = USER_TABLE_SQL[0].replace(
            'CREATE TABLE IF NOT EXISTS customers',
            'CREATE TABLE customers_new',
            1,
        )
        cursor.execute(create_sql)
        new_columns = [row[1] for row in cursor.execute('PRAGMA table_info(customers_new)').fetchall()]
        columns = [name for name in old_columns if name in new_columns]
        quoted_columns = ', '.join('"' + name.replace('"', '""') + '"' for name in columns)
        allowed_sql = ', '.join("'" + value.replace("'", "''") + "'" for value in CUSTOMER_LEVEL_VALUES)
        allowed_stage_sql = ', '.join("'" + value.replace("'", "''") + "'" for value in BUSINESS_STAGE_VALUES)
        select_columns = [
            "CASE WHEN \"level\" IN (" + allowed_sql + ") THEN \"level\" ELSE 'C' END"
            if name == 'level' else
            "CASE WHEN \"business_stage\" IN (" + allowed_stage_sql + ") THEN \"business_stage\" ELSE '' END"
            if name == 'business_stage' else '"' + name.replace('"', '""') + '"'
            for name in columns
        ]
        cursor.execute(
            'INSERT INTO customers_new (' + quoted_columns + ') SELECT ' +
            ', '.join(select_columns) + ' FROM customers'
        )
        for index_name, _index_sql in index_rows:
            cursor.execute('DROP INDEX "' + index_name.replace('"', '""') + '"')
        cursor.execute('DROP TABLE customers')
        cursor.execute('ALTER TABLE customers_new RENAME TO customers')
        for _index_name, index_sql in index_rows:
            cursor.execute(index_sql)
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        cursor.execute('PRAGMA foreign_keys=' + ('1' if foreign_keys_enabled else '0'))


def _rebuild_sqlite_check(cursor, table, column, allowed_values, create_sql, fallback):
    """Rebuild one SQLite table so its ``CHECK(column IN (...))`` matches the code.

    SQLite cannot alter a CHECK in place, so the table is recreated from the
    current DDL and every row is copied. A value outside the new list becomes
    ``fallback`` instead of aborting the whole copy. Columns that existed before
    but are gone from the new DDL are dropped, exactly like a forward migration.
    """
    table_row = cursor.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone()
    if not table_row:
        return
    if _sqlite_check_values(table_row[0] or '', column) == set(allowed_values):
        return
    connection = cursor.connection
    connection.commit()
    foreign_keys_enabled = bool(cursor.execute('PRAGMA foreign_keys').fetchone()[0])
    index_rows = cursor.execute(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL",
        (table,),
    ).fetchall()
    old_columns = [row[1] for row in cursor.execute('PRAGMA table_info(' + table + ')').fetchall()]
    temporary = table + '__new'
    cursor.execute('PRAGMA foreign_keys=OFF')
    connection.execute('BEGIN IMMEDIATE')
    try:
        cursor.execute('DROP TABLE IF EXISTS ' + temporary)
        cursor.execute(create_sql.replace(
            'CREATE TABLE IF NOT EXISTS ' + table, 'CREATE TABLE ' + temporary, 1))
        new_columns = [row[1] for row in cursor.execute('PRAGMA table_info(' + temporary + ')').fetchall()]
        columns = [name for name in old_columns if name in new_columns]
        quoted_columns = ', '.join('"' + name.replace('"', '""') + '"' for name in columns)
        allowed_sql = ', '.join("'" + value.replace("'", "''") + "'" for value in allowed_values)
        select_columns = [
            'CASE WHEN "' + column + '" IN (' + allowed_sql + ') THEN "' + column
            + '" ELSE ' + "'" + str(fallback).replace("'", "''") + "'" + ' END'
            if name == column else '"' + name.replace('"', '""') + '"'
            for name in columns
        ]
        cursor.execute('INSERT INTO ' + temporary + ' (' + quoted_columns + ') SELECT '
                       + ', '.join(select_columns) + ' FROM ' + table)
        for index_name, _index_sql in index_rows:
            cursor.execute('DROP INDEX "' + index_name.replace('"', '""') + '"')
        cursor.execute('DROP TABLE ' + table)
        cursor.execute('ALTER TABLE ' + temporary + ' RENAME TO ' + table)
        for _index_name, index_sql in index_rows:
            cursor.execute(index_sql)
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        cursor.execute('PRAGMA foreign_keys=' + ('1' if foreign_keys_enabled else '0'))


def _migrate_customer_suggestion_type_constraint(cursor):
    """Keep the SQLite suggestion-type CHECK in step with ``CUSTOMER_SUGGESTION_TYPES``."""
    create_sql = next((sql for sql in USER_TABLE_SQL if 'inbox_customer_suggestions (' in sql), '')
    if not create_sql:
        return
    _rebuild_sqlite_check(cursor, 'inbox_customer_suggestions', 'type',
                          CUSTOMER_SUGGESTION_TYPE_VALUES, create_sql, 'memory')


def _backfill_customer_timezones_sqlite(cursor):
    """Infer a default timezone once for existing SQLite customers.

    Only rows with an empty timezone are touched, and an unrecognisable country
    stays empty: nothing is guessed. A manual timezone is never overwritten.
    """
    from customer_timezone import TIMEZONE_SOURCE_INFERRED, infer_timezone

    rows = cursor.execute(
        "SELECT id, country FROM customers "
        "WHERE COALESCE(trim(timezone), '') = '' "
        "AND COALESCE(timezone_source, '') <> 'manual'"
    ).fetchall()
    updates = []
    for row in rows:
        inferred = infer_timezone(row[1])
        if inferred:
            updates.append((inferred, TIMEZONE_SOURCE_INFERRED, row[0]))
    if updates:
        cursor.executemany(
            "UPDATE customers SET timezone=?, timezone_source=? WHERE id=?",
            updates,
        )
    return len(updates)


def _backfill_customer_timezones_postgres(cursor):
    """Infer a default timezone once for existing PostgreSQL accounts and refs.

    Two passes, both only touching empty rows and never overwriting a manual
    value:

    * The account-level canonical default on ``trosa.customer_details``,
      derived from the company country code, kept as a fallback.
    * The per-user effective value written into each
      ``trosa.account_legacy_refs.legacy_payload`` from that ref's own country
      (the payload ``country`` when present, otherwise the company country
      code). This is what makes a customer display the timezone of its own
      country even when a legacy import collapsed several customers onto one
      account/company.
    """
    from customer_timezone import TIMEZONE_SOURCE_INFERRED, infer_timezone

    cursor.execute('''
        SELECT d.account_id, c.country_code
          FROM trosa.customer_details d
          JOIN trosa.accounts a ON a.id = d.account_id
          JOIN core.companies c ON c.id = a.company_id
         WHERE COALESCE(trim(d.timezone), '') = ''
           AND COALESCE(d.timezone_source, '') <> 'manual'
    ''')
    updates = []
    for account_id, country_code in cursor.fetchall():
        inferred = infer_timezone(country_code)
        if inferred:
            updates.append((inferred, TIMEZONE_SOURCE_INFERRED, account_id))
    if updates:
        cursor.executemany(
            "UPDATE trosa.customer_details SET timezone=%s, timezone_source=%s WHERE account_id=%s",
            updates,
        )

    cursor.execute('''
        SELECT ref.organization_id, ref.legacy_user_id, ref.legacy_customer_id,
               ref.legacy_payload, c.country_code
          FROM trosa.account_legacy_refs ref
          JOIN trosa.accounts a ON a.id = ref.account_id
          JOIN core.companies c ON c.id = a.company_id
         WHERE COALESCE(ref.legacy_payload->>'timezone', '') = ''
           AND COALESCE(ref.legacy_payload->>'timezone_source', '') <> 'manual'
    ''')
    ref_updates = []
    for organization_id, legacy_user_id, legacy_customer_id, payload, company_country in cursor.fetchall():
        if isinstance(payload, dict):
            data = payload
        elif isinstance(payload, str):
            try:
                data = json.loads(payload)
            except (TypeError, ValueError):
                data = {}
        else:
            data = {}
        country = data.get('country') if 'country' in data else company_country
        inferred = infer_timezone(country)
        if not inferred:
            continue
        patch = json.dumps({
            'timezone': inferred,
            'timezone_source': TIMEZONE_SOURCE_INFERRED,
        })
        ref_updates.append((patch, organization_id, legacy_user_id, legacy_customer_id))
    if ref_updates:
        cursor.executemany(
            "UPDATE trosa.account_legacy_refs "
            "SET legacy_payload = COALESCE(legacy_payload, '{}'::jsonb) || %s::jsonb "
            "WHERE organization_id=%s AND legacy_user_id=%s AND legacy_customer_id=%s",
            ref_updates,
        )

    return len(updates) + len(ref_updates)


def init_user_tables(user):
    """初始化/迁移单个用户的数据库"""
    if postgres_mode():
        # PostgreSQL migrations are applied once at process startup.  The
        # legacy per-user SQLite DDL and seed path must never run in PG mode.
        return
    old_user = get_current_user()
    set_db_user(user)
    try:
        conn = get_db()
        c = conn.cursor()
        
        # 创建所有表
        for sql in USER_TABLE_SQL:
            c.execute(sql)
        
        # 数据库迁移
        for table_name, migrations in USER_MIGRATIONS.items():
            try:
                c.execute(f"PRAGMA table_info({table_name})")
                existing_cols = [row[1] for row in c.fetchall()]
                for col_name, col_def in migrations.items():
                    if col_name not in existing_cols:
                        c.execute(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_def}")
            except Exception as e:
                logger.debug(f"迁移 {table_name} 跳过: {e}")

        # Each legacy database already represents one owner. Backfill the new
        # audit identity without changing any historical business rows.
        c.execute("UPDATE operation_logs SET user_id=? WHERE COALESCE(user_id, '')=''", (user,))

        _migrate_customer_level_constraint(c)
        _migrate_customer_suggestion_type_constraint(c)

        # Retire the old, mutually-maintained customer state model without
        # rewriting communication or task facts.  Only terminal commercial
        # outcomes and explicitly user-entered waiting notes become durable
        # classification.  Everything else is calculated at read time.
        c.execute("""UPDATE customers
                     SET business_stage=CASE WHEN status IN ('成交', '流失') THEN status ELSE '' END
                     WHERE COALESCE(business_stage, '')=''""")
        c.execute("""UPDATE customers
                     SET business_role=CASE WHEN type IN ('中间商', '终端') THEN type ELSE '' END
                     WHERE COALESCE(business_role, '')=''""")
        c.execute("""UPDATE customers
                     SET customer_judgment=attention_reason
                     WHERE COALESCE(customer_judgment, '')=''
                       AND attention_state='custom'
                       AND trim(COALESCE(attention_reason, ''))<>''""")

        # Infer a default timezone once for legacy customers that predate the
        # column. Unrecognisable countries stay empty; a manual value is kept.
        _backfill_customer_timezones_sqlite(c)

        merged_contacts = _merge_duplicate_contact_emails(c)
        if merged_contacts:
            logger.info(f'{user}: 已合并 {merged_contacts} 条重复邮箱联系人')
        quarantined_external_ids = _quarantine_duplicate_external_identities(c)
        if quarantined_external_ids:
            logger.warning(f'{user}: 已隔离 {quarantined_external_ids} 条重复外部身份键')
        quarantined_unmatched_hashes = _quarantine_duplicate_unmatched_hashes(c)
        if quarantined_unmatched_hashes:
            logger.warning(f'{user}: 已隔离 {quarantined_unmatched_hashes} 条重复未匹配事实键')

        # 旧提醒继续可用；新代码优先读取 title，旧数据用 content 回填。
        c.execute("UPDATE reminders SET title = content WHERE title IS NULL OR title = ''")
        c.execute("SELECT id, customer_id, source_sheet, source_header FROM imported_activity_rows WHERE COALESCE(source_key, '') = ''")
        for imported_row in c.fetchall():
            source_key = hashlib.sha256(
                f'{imported_row[1]}|{(imported_row[2] or "").strip().casefold()}|{(imported_row[3] or "").strip().casefold()}'.encode('utf-8')
            ).hexdigest()
            c.execute('UPDATE imported_activity_rows SET source_key=? WHERE id=?', (source_key, imported_row[0]))
        c.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_import_unmatched_hash
                     ON import_unmatched_customers(unmatched_hash)
                     WHERE unmatched_hash != '' ''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_email_delivery_events_email_time
                     ON email_delivery_events(lower(trim(email)), occurred_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_email_verification_jobs_next_run
                     ON email_verification_jobs(status, next_run_at)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_agent_prospect_profiles_customer
                     ON agent_prospect_profiles(customer_id, updated_at DESC)''')
        # Match the high-frequency dashboard, Inbox and customer-list queries.
        c.execute('''CREATE INDEX IF NOT EXISTS idx_reminders_open_date
                     ON reminders(is_done, remind_date, customer_id)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_reminders_customer_open_date
                     ON reminders(customer_id, is_done, remind_date)''')
        # One customer keeps one open follow-up per date.  Heal rows created
        # before reschedule/edit paths merged on collision, then enforce the
        # invariant so Today can never show the same customer twice for a day.
        for _group in c.execute(
            '''SELECT customer_id, remind_date, group_concat(id) AS ids, count(*) AS n
                 FROM reminders
                WHERE is_done=0 AND COALESCE(reminder_type, 'follow_up')='follow_up'
                  AND NULLIF(TRIM(COALESCE(remind_date, '')), '') IS NOT NULL
                GROUP BY customer_id, remind_date HAVING n > 1'''
        ).fetchall():
            _ids = sorted(int(value) for value in str(_group[2] or '').split(',') if value.strip())
            if len(_ids) < 2:
                continue
            _reasons: list[str] = []
            for _task_id in _ids:
                _row = c.execute('SELECT reason FROM reminders WHERE id=?', (_task_id,)).fetchone()
                if _row and str(_row[0] or '').strip() and str(_row[0]).strip() not in _reasons:
                    _reasons.append(str(_row[0]).strip())
            c.execute('UPDATE reminders SET reason=? WHERE id=?', (' / '.join(_reasons)[:2000], _ids[0]))
            for _duplicate_id in _ids[1:]:
                c.execute(
                    "UPDATE reminders SET is_done=1, completed_at=datetime('now','localtime')"
                    ' WHERE id=? AND is_done=0',
                    (_duplicate_id,),
                )
        c.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_reminders_one_open_follow_up_per_day
                     ON reminders(customer_id, remind_date)
                     WHERE is_done=0 AND COALESCE(reminder_type, 'follow_up')='follow_up'
                       AND NULLIF(TRIM(COALESCE(remind_date, '')), '') IS NOT NULL ''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_contacts_customer_primary
                     ON contacts(customer_id, is_primary DESC, created_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_contacts_email_lookup
                     ON contacts(lower(trim(email))) WHERE email IS NOT NULL AND trim(email) != '' ''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_follow_logs_customer_date
                     ON follow_up_logs(customer_id, follow_date DESC, created_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_follow_logs_reported_date
                     ON follow_up_logs(is_reported, follow_date, is_deleted, customer_id)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_follow_logs_source_reference
                     ON follow_up_logs(customer_id, source, source_reference)
                     WHERE source_reference != '' ''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_gmail_message_states_customer_time
                     ON gmail_message_states(customer_id, message_time DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_gmail_message_states_status_time
                     ON gmail_message_states(match_status, updated_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_outreach_customer_date
                     ON outreach_emails(customer_id, sent_date DESC, created_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_outreach_reported_date
                     ON outreach_emails(is_reported, sent_date, customer_id)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_inbox_status_type_customer
                     ON inbox_items(status, item_type, customer_id, created_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_inbox_open_question_key
                     ON inbox_items(question_key) WHERE status='open' ''')
        c.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_identity_link_facts_active
                     ON identity_link_facts(identifier_type, identifier_value)
                     WHERE revoked_at IS NULL OR revoked_at = '' ''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_identity_link_facts_customer
                     ON identity_link_facts(customer_id, identifier_type)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_agent_proposals_pending
                     ON agent_proposals(status, customer_id, created_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_agent_gateway_idempotency_key
                     ON agent_gateway_idempotency(action, idempotency_key)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_agent_actions_created
                     ON agent_actions(created_at DESC, action_id)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_undo_actions_status_time
                     ON undo_actions(status, created_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_customers_pinned_order
                     ON customers(is_deleted, is_pinned DESC, pinned_order ASC, updated_at DESC)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_customers_active_updated
                     ON customers(is_deleted, updated_at DESC)''')
        c.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_external_identity
                     ON customers(external_source, external_id)
                     WHERE trim(external_source) <> '' AND trim(external_id) <> '' ''')
        c.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_outreach_external_identity
                     ON outreach_emails(external_source, external_id)
                     WHERE trim(external_source) <> '' AND trim(external_id) <> '' ''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_integration_sync_receipts_key
                     ON integration_sync_receipts(integration, idempotency_key)''')
        c.execute('''CREATE INDEX IF NOT EXISTS idx_customer_files_customer
                     ON customer_files(customer_id, is_deleted, created_at DESC)''')
        
        conn.commit()
        conn.close()
    finally:
        set_db_user(old_user)
    
    # 插入演示数据（仅当数据库为空时）
    seed_demo_data_for_user(user)


def seed_demo_data_for_user(user):
    """为指定用户插入演示数据（仅 Hamid 有演示数据，Amy/Kelley 为空）"""
    if os.environ.get('CRM_SEED_DEMO_DATA', '').strip().lower() not in ('1', 'true', 'yes'):
        return
    if user not in ('hamid',):
        return
    old_user = get_current_user()
    set_db_user(user)
    try:
        conn = get_db()
        c = conn.cursor()
        c.execute("SELECT COUNT(*) FROM customers")
        if c.fetchone()[0] > 0:
            conn.close()
            set_db_user(old_user)
            return
        
        today = datetime.now().strftime('%Y-%m-%d')
        tomorrow = (datetime.now() + timedelta(days=1)).strftime('%Y-%m-%d')
        next_week = (datetime.now() + timedelta(days=7)).strftime('%Y-%m-%d')
        
        # Demo rows are invented placeholders. This repository is public, so
        # they must never name a real prospect or carry a real domain: use the
        # reserved .example TLD and describe a generic business only.
        demo_customers = [
            ('Demo Distributor Co.', 'Demo Distributor Co.', '罗马尼亚', 'C+', '中间商', 'https://demo-distributor.example/',
             '示例：塑料半成品进口与分销商', '亚克力分销', '跟进中', '示例：客户回复询问介绍资料', tomorrow),
            ('Sample Plastics SA', 'Sample Plastics SA', '墨西哥', 'C', '中间商', '',
             '示例：工程塑料分销，主营 PC、亚克力、尼龙', '工程塑料分销', '未建联', '示例：寻求亚洲产地的聚碳酸酯板材供应商', today),
            ('Example Sheet Supply', 'Example Sheet Supply', '美国', 'C+', '中间商', 'https://example-sheet.example/',
             '示例：塑料板材分销商', '亚克力分销', '跟进中', '示例：询价整柜透明浇铸板，等待正式报价', next_week),
            ('Demo Signage Works', 'Demo Signage Works', '加拿大', 'C+', '终端', 'https://demo-signage.example/',
             '示例：标识制造商', '标牌制造', '跟进中', '示例：已发送报价未回复', today),
            ('Sample Display Group', 'Sample Display Group', '澳大利亚', 'C+', '终端', '',
             '示例：标识企业，自营两处工厂', '标牌制造', '跟进中', '示例：样品已寄出，等待客户反馈', tomorrow),
        ]
        for cust in demo_customers:
            c.execute('''INSERT INTO customers (name, company, country, level, type, website, profile, field, status, notes, next_follow_up, created_at, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))''', cust)
        
        c.execute('SELECT id, name, next_follow_up, notes FROM customers')
        for row in c.fetchall():
            c.execute('''
                INSERT INTO reminders (customer_id, title, content, reason, remind_date, is_done, reminder_type, created_at)
                VALUES (?, ?, ?, ?, ?, 0, 'follow_up', datetime('now'))
            ''', (row['id'], f'联系 {row["name"]}', f'联系 {row["name"]}', row['notes'], row['next_follow_up']))
        
        conn.commit()
        conn.close()
    finally:
        set_db_user(old_user)


# ========== 系统数据库初始化 ==========

def init_system_db():
    """初始化系统数据库（用户信息、周报等）"""
    if postgres_mode():
        return init_postgres_store()
    conn = get_system_db()
    c = conn.cursor()
    
    # 用户表
    c.execute('''
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            label TEXT NOT NULL,
            color TEXT DEFAULT '#666',
            created_at TEXT DEFAULT (datetime('now', 'localtime'))
        )
    ''')
    user_columns = {
        'username': "TEXT",
        'password_hash': "TEXT DEFAULT ''",
        'role': "TEXT DEFAULT 'member' CHECK(role IN ('admin', 'member'))",
        'created_by': "TEXT DEFAULT ''",
        'active': "INTEGER DEFAULT 1",
    }
    existing = {row[1] for row in c.execute('PRAGMA table_info(users)').fetchall()}
    for column, definition in user_columns.items():
        if column not in existing:
            c.execute(f'ALTER TABLE users ADD COLUMN {column} {definition}')
    c.execute("UPDATE users SET username=id WHERE COALESCE(username, '') = ''")
    c.execute("UPDATE users SET password_hash='' WHERE password_hash IS NULL")
    # Hamid is the pre-existing installation administrator. Older releases
    # populated role as "member" (or left it empty), so normalize that legacy
    # row during migration without changing roles of invited accounts.
    c.execute("UPDATE users SET role='admin' WHERE id='hamid'")
    c.execute("UPDATE users SET role='member' WHERE COALESCE(role, '') = ''")
    c.execute("UPDATE users SET active=1 WHERE active IS NULL")
    
    # 周报表
    c.execute('''
        CREATE TABLE IF NOT EXISTS weekly_reports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            week_start TEXT NOT NULL,
            content TEXT DEFAULT '',
            highlights TEXT DEFAULT '',
            challenges TEXT DEFAULT '',
            next_plan TEXT DEFAULT '',
            status TEXT DEFAULT 'draft' CHECK(status IN ('draft', 'submitted')),
            created_at TEXT DEFAULT (datetime('now', 'localtime')),
            updated_at TEXT DEFAULT (datetime('now', 'localtime')),
            UNIQUE(user_id, week_start)
        )
    ''')
    
    # 应用设置
    c.execute('''
        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT DEFAULT '',
            updated_at TEXT DEFAULT (datetime('now', 'localtime'))
        )
    ''')
    
    # 插入默认用户
    for uid, info in USERS.items():
        c.execute('''
            INSERT OR IGNORE INTO users (id, username, name, label, color, role, created_by, active)
            VALUES (?, ?, ?, ?, ?, ?, 'system', 1)
        ''', (uid, uid, info['name'], info['label'], info['color'], 'admin' if uid == 'hamid' else 'member'))
    c.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username)')

    # Invitation secrets are never stored directly.  An invited person chooses
    # their own name (which is also their account identifier) and password when
    # accepting the one-time link.
    c.execute('''
        CREATE TABLE IF NOT EXISTS team_invitations (
            id TEXT PRIMARY KEY,
            token_hash TEXT NOT NULL UNIQUE,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            accepted_at TEXT DEFAULT '',
            accepted_user_id TEXT DEFAULT '',
            revoked_at TEXT DEFAULT ''
        )
    ''')
    c.execute('CREATE INDEX IF NOT EXISTS idx_team_invitations_status ON team_invitations(expires_at, accepted_at, revoked_at)')

    conn.commit()
    conn.close()
    refresh_users_registry()


# ========== 全部初始化 ==========

def _reconcile_inbox_after_init():
    """Apply Inbox question rules once per process start (not on reads)."""
    try:
        from inbox_reconcile import reconcile_all_users
        results = reconcile_all_users()
        changed = sum(sum(stats.values()) for stats in results.values() if isinstance(stats, dict))
        if changed:
            logger.info('Inbox 启动重新判定完成，处理 %d 项', changed)
    except Exception:
        logger.warning('Inbox 启动重新判定失败', exc_info=True)


def init_all_dbs():
    """初始化所有数据库"""
    # Keep the guard here as well as in the official entrypoint.  This closes
    # the fallback even if an older wrapper or an operator script calls the
    # initializer directly.
    require_formal_postgres_runtime()
    if postgres_mode():
        ensure_db_dir()
        ensure_db_identity()
        init_postgres_store()
        refresh_users_registry()
        integrity = check_integrity()
        for name, status in integrity.items():
            if status != 'ok':
                logger.warning(f'数据库完整性检查 [{name}]: {status}')
        logger.info('PostgreSQL unified data base initialized')
        _reconcile_inbox_after_init()
        return integrity
    ensure_db_dir()
    ensure_db_identity()
    
    # 1. 迁移旧数据库
    migrate_old_database()
    
    # 2. 初始化系统数据库
    init_system_db()
    
    # 3. 初始化每个用户的数据库
    refresh_users_registry()
    for user in list(USERS):
        init_user_tables(user)
    
    # 4. 执行一次完整性检查
    integrity = check_integrity()
    for name, status in integrity.items():
        if status != 'ok':
            logger.warning(f'数据库完整性检查 [{name}]: {status}')
    
    logger.info('所有数据库初始化完成')
    _reconcile_inbox_after_init()
