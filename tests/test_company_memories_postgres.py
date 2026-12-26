"""PostgreSQL rehearsal for company-level business memories.

Skipped unless explicitly pointed at the isolated loopback rehearsal database
(``tools/postgres_rehearsal.py test``).  Covers the new tables, the partial
unique index, effective-date filtering, Sela read-only access, member/admin
writes, undo/audit and the migration script on real PostgreSQL.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import unittest
import uuid
from datetime import date, timedelta
from unittest import mock
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import db
import company_memories
from tests import pg_isolation
from tools.postgres_rehearsal import rehearsal_port as _rehearsal_port

SERVICE_TOKEN = 'trosa_sela_memory_pg_test_token'
SELA_ROOT = Path(os.environ.get('SELA_ROOT') or (ROOT.parent.parent / 'Sela'))


def _dsn() -> str:
    if os.environ.get('TROSA_REHEARSAL') != '1':
        return ''
    return os.environ.get('TROSA_REHEARSAL_DATABASE_URL', '').strip()


def _loopback(dsn: str) -> bool:
    parsed = urlparse(dsn)
    expected_port = _rehearsal_port()
    expected_database = os.environ.get('TROSA_REHEARSAL_DB', 'trosa_rehearsal')
    return (
        parsed.scheme in {'postgres', 'postgresql'}
        and parsed.hostname in {'127.0.0.1', 'localhost', '::1'}
        and (parsed.port or 5432) == expected_port
        and parsed.path.lstrip('/') == expected_database
    )


def _today():
    return company_memories._today()


def _tomorrow():
    return (date.fromisoformat(_today()) + timedelta(days=1)).isoformat()


def _load_app():
    spec = importlib.util.spec_from_file_location('trosa_company_memories_pg_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


class CompanyMemoriesPostgresTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        dsn = _dsn()
        if not dsn:
            raise unittest.SkipTest('run tools/postgres_rehearsal.py test')
        if not _loopback(dsn):
            raise unittest.SkipTest('rehearsal tests only accept a loopback DSN')
        try:
            import psycopg
            with psycopg.connect(dsn) as connection:
                connection.execute('SELECT 1')
        except Exception as exc:  # pragma: no cover - local service dependent
            raise unittest.SkipTest(f'local PostgreSQL is unavailable: {exc}')
        names = ('TRADE_OS_DATA_BACKEND', 'TRADE_OS_DATABASE_URL')
        cls._saved_env = {name: os.environ.get(name) for name in names}
        os.environ['TRADE_OS_DATA_BACKEND'] = 'postgres'
        os.environ['TRADE_OS_DATABASE_URL'] = dsn
        pg_isolation.fresh_database()
        cls.module = _load_app()
        cls.module.app.secret_key = 'test-only'

    @classmethod
    def tearDownClass(cls):
        for name, value in getattr(cls, '_saved_env', {}).items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value

    def setUp(self):
        pg_isolation.fresh_database()
        db.init_all_dbs()
        conn = db.get_system_db()
        try:
            conn.execute(
                '''INSERT INTO app_settings (key, value, updated_at)
                   VALUES (?, ?, datetime('now', 'localtime'))''',
                ('integration_token:sela:hamid', json.dumps({
                    'token_sha256': hashlib.sha256(SERVICE_TOKEN.encode('utf-8')).hexdigest(),
                    'enabled': True,
                    'user': 'hamid',
                })),
            )
            conn.commit()
        finally:
            conn.close()
        db.set_db_user('hamid')

    def tearDown(self):
        db.set_db_user(None)

    def _client(self, user=None):
        client = self.module.app.test_client()
        if user:
            with client.session_transaction() as session:
                session['user'] = user
        return client

    def _sela_headers(self):
        return {'Authorization': f'Bearer {SERVICE_TOKEN}'}

    def _create(self, client, **overrides):
        payload = {
            'kind': 'rule',
            'topic_key': 'pg_rule_' + uuid.uuid4().hex[:8],
            'title': 'PG 测试规则',
            'body': '这是一条 PostgreSQL 测试规则。',
            'applies_when': {'task': ['writer']},
            'structured': {},
            'effective_from': _today(),
            'status': 'active',
        }
        payload.update(overrides)
        return client.post('/api/memories', json=payload)

    def test_schema_tables_and_unique_active_index(self):
        import psycopg
        with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL']) as conn:
            for table in ('trosa.company_memories', 'trosa.memory_sources', 'trosa.memory_usage'):
                self.assertIsNotNone(conn.execute('SELECT to_regclass(%s)', (table,)).fetchone()[0], table)
            index = conn.execute(
                "SELECT indexdef FROM pg_indexes WHERE schemaname='trosa' "
                "AND tablename='company_memories' AND indexname='company_memories_active_topic_idx'"
            ).fetchone()
            self.assertIsNotNone(index)
            self.assertIn('UNIQUE', index[0].upper())
            self.assertIn('WHERE', index[0].upper())
        admin = self._client('hamid')
        topic = 'pg_unique_' + uuid.uuid4().hex[:8]
        first = self._create(admin, topic_key=topic, title='唯一主题')
        self.assertEqual(first.status_code, 201, first.get_data(as_text=True))
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    '''INSERT INTO trosa.company_memories
                       (id, organization_id, scope, topic_key, kind, title, body, applies_when,
                        structured, status, effective_from, source, source_refs, confirmed_by,
                        confirmed_at, created_by, updated_by)
                       VALUES (?, trosa.compat_org_id(), 'company', ?, 'rule', '直接插入', '正文',
                               '{}'::jsonb, '{}'::jsonb, 'active', ?::date, 'manual', '[]'::jsonb,
                               'hamid', now(), 'hamid', 'hamid')''',
                    ('RULE-999', topic, _today()),
                )
            conn.rollback()
        finally:
            conn.close()

    def test_effective_from_retire_history_and_undo(self):
        admin = self._client('hamid')
        future_topic = 'pg_future_' + uuid.uuid4().hex[:8]
        today_topic = 'pg_today_' + uuid.uuid4().hex[:8]
        future = self._create(admin, topic_key=future_topic, title='未来规则', effective_from=_tomorrow())
        self.assertEqual(future.status_code, 201, future.get_data(as_text=True))
        future_id = future.get_json()['memory']['id']
        today = self._create(admin, topic_key=today_topic, title='今天规则', effective_from=_today())
        self.assertEqual(today.status_code, 201, today.get_data(as_text=True))
        today_id = today.get_json()['memory']['id']

        sela = self._client()
        body = sela.get('/api/integrations/sela/memories?for=writer', headers=self._sela_headers())
        self.assertEqual(body.status_code, 200, body.get_data(as_text=True))
        ids = {item['id'] for item in body.get_json()['rules']}
        self.assertNotIn(future_id, ids)
        self.assertIn(today_id, ids)

        retired = admin.post(f'/api/memories/{today_id}/retire', json={'reason': 'PG 停用'})
        self.assertEqual(retired.status_code, 200, retired.get_data(as_text=True))
        self.assertEqual(retired.get_json()['memory']['status'], 'retired')
        self.assertEqual(retired.get_json()['memory']['effective_to'], _today())
        after_retire = sela.get('/api/integrations/sela/memories?for=writer', headers=self._sela_headers()).get_json()
        self.assertNotIn(today_id, {item['id'] for item in after_retire['rules']})
        history = admin.get('/api/memories?status=retired').get_json()
        self.assertIn(today_id, {item['id'] for item in history['memories']})

        undo_token = retired.get_json()['undo_token']
        undone = admin.post(f'/api/undo/{undo_token}', json={})
        self.assertEqual(undone.status_code, 200, undone.get_data(as_text=True))
        restored = admin.get(f'/api/memories/{today_id}').get_json()['memory']
        self.assertEqual(restored['status'], 'active')
        self.assertIsNone(restored['effective_to'])

        edited = admin.put(f'/api/memories/{today_id}', json={
            'title': '今天规则（改）',
            'body': '修改后的正文。',
            'applies_when': {'task': ['writer', 'reply']},
            'structured': {'note': 'jsonb'},
        })
        self.assertEqual(edited.status_code, 200, edited.get_data(as_text=True))
        self.assertEqual(edited.get_json()['memory']['applies_when'], {'task': ['writer', 'reply']})
        undo_edit = edited.get_json()['undo_token']
        undone_edit = admin.post(f'/api/undo/{undo_edit}', json={})
        self.assertEqual(undone_edit.status_code, 200, undone_edit.get_data(as_text=True))
        restored_edit = admin.get(f'/api/memories/{today_id}').get_json()['memory']
        self.assertEqual(restored_edit['title'], '今天规则')
        self.assertEqual(restored_edit['body'], '这是一条 PostgreSQL 测试规则。')
        self.assertEqual(restored_edit['applies_when'], {'task': ['writer']})
        self.assertEqual(restored_edit['structured'], {})

    def test_future_replacement_keeps_old_rule_and_undo_activate(self):
        admin = self._client('hamid')
        topic = 'pg_future_replace_' + uuid.uuid4().hex[:8]
        old = self._create(admin, topic_key=topic, title='旧规则', effective_from=_today())
        self.assertEqual(old.status_code, 201, old.get_data(as_text=True))
        old_id = old.get_json()['memory']['id']
        new = self._create(
            admin, topic_key=topic, title='新规则',
            effective_from=_tomorrow(), replace_active=True,
        )
        self.assertEqual(new.status_code, 201, new.get_data(as_text=True))
        new_id = new.get_json()['memory']['id']

        sela = self._client()
        today_body = sela.get(
            '/api/integrations/sela/memories?for=writer', headers=self._sela_headers(),
        ).get_json()
        today_ids = {item['id'] for item in today_body['rules']}
        self.assertIn(old_id, today_ids)
        self.assertNotIn(new_id, today_ids)

        tomorrow = _tomorrow()
        with mock.patch.object(company_memories, '_today', return_value=tomorrow):
            db.set_db_user('hamid')
            conn = db.get_db()
            try:
                tomorrow_body = company_memories.query_memories(conn, for_service='writer')
            finally:
                conn.close()
                db.set_db_user(None)
        tomorrow_ids = {item['id'] for item in tomorrow_body['rules']}
        self.assertIn(new_id, tomorrow_ids)
        self.assertNotIn(old_id, tomorrow_ids)

        undone = admin.post(f"/api/undo/{new.get_json()['undo_token']}", json={})
        self.assertEqual(undone.status_code, 200, undone.get_data(as_text=True))
        old_after = admin.get(f'/api/memories/{old_id}').get_json()['memory']
        self.assertEqual(old_after['status'], 'active')
        self.assertIsNone(old_after['effective_to'])
        self.assertEqual(admin.get(f'/api/memories/{new_id}').status_code, 404)

    def test_same_day_replacement_does_not_overlap(self):
        admin = self._client('hamid')
        topic = 'pg_same_day_' + uuid.uuid4().hex[:8]
        old = self._create(admin, topic_key=topic, title='旧规则', effective_from=_today())
        self.assertEqual(old.status_code, 201, old.get_data(as_text=True))
        old_id = old.get_json()['memory']['id']
        new = self._create(
            admin, topic_key=topic, title='新规则',
            effective_from=_today(), replace_active=True,
        )
        self.assertEqual(new.status_code, 201, new.get_data(as_text=True))
        new_id = new.get_json()['memory']['id']
        sela = self._client().get(
            '/api/integrations/sela/memories?for=writer', headers=self._sela_headers(),
        )
        self.assertEqual(sela.status_code, 200, sela.get_data(as_text=True))
        ids = {item['id'] for item in sela.get_json()['rules']}
        self.assertIn(new_id, ids)
        self.assertNotIn(old_id, ids)
        old_detail = admin.get(f'/api/memories/{old_id}').get_json()['memory']
        self.assertEqual(old_detail['status'], 'superseded')
        self.assertEqual(
            old_detail['effective_to'],
            (date.fromisoformat(_today()) - timedelta(days=1)).isoformat(),
        )

    def test_sela_token_read_only_and_member_permissions(self):
        admin = self._client('hamid')
        created = self._create(admin, title='权限规则')
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        memory_id = created.get_json()['memory']['id']

        sela = self._client()
        read = sela.get('/api/integrations/sela/memories?for=writer', headers=self._sela_headers())
        self.assertEqual(read.status_code, 200, read.get_data(as_text=True))
        self.assertIn(memory_id, {item['id'] for item in read.get_json()['rules']})
        self.assertIn(
            sela.post('/api/integrations/sela/memories', json={'kind': 'rule'},
                      headers=self._sela_headers()).status_code,
            (401, 405),
        )
        self.assertEqual(
            sela.post('/api/memories', json={'kind': 'rule', 'topic_key': 'x', 'title': 'x', 'body': 'x'},
                      headers=self._sela_headers()).status_code,
            401,
        )
        self.assertEqual(sela.get('/api/memories', headers=self._sela_headers()).status_code, 401)

        member = self._client('amy')
        member_list = member.get('/api/memories')
        self.assertEqual(member_list.status_code, 200)
        self.assertFalse(member_list.get_json()['can_edit'])
        self.assertIn(memory_id, {item['id'] for item in member_list.get_json()['memories']})
        self.assertEqual(self._create(member, title='成员写入').status_code, 403)
        self.assertEqual(member.put(f'/api/memories/{memory_id}', json={'title': 'x'}).status_code, 403)
        self.assertEqual(member.post(f'/api/memories/{memory_id}/retire', json={}).status_code, 403)
        self.assertEqual(admin.get('/api/integrations/sela/memories?for=writer').status_code, 403)

    def test_sela_memories_filters_and_duplicate_fail_closed(self):
        admin = self._client('hamid')
        rule = self._create(admin, title='过滤规则', applies_when={'task': ['writer']})
        self.assertEqual(rule.status_code, 201, rule.get_data(as_text=True))
        strategy = self._create(
            admin, kind='strategy', title='过滤策略',
            applies_when={'task': ['writer'], 'market': ['global'], 'trigger': ['price_objection']},
        )
        self.assertEqual(strategy.status_code, 201, strategy.get_data(as_text=True))
        brazil = self._create(
            admin, kind='strategy', title='巴西策略',
            applies_when={'task': ['writer'], 'market': ['brazil'], 'trigger': ['price_objection']},
        )
        self.assertEqual(brazil.status_code, 201, brazil.get_data(as_text=True))
        sela = self._client()
        writer = sela.get('/api/integrations/sela/memories?for=writer', headers=self._sela_headers()).get_json()
        self.assertIn(rule.get_json()['memory']['id'], {item['id'] for item in writer['rules']})
        self.assertIn(strategy.get_json()['memory']['id'], {item['id'] for item in writer['strategies']})
        self.assertNotIn(brazil.get_json()['memory']['id'], {item['id'] for item in writer['strategies']})
        brazil_body = sela.get(
            '/api/integrations/sela/memories?for=writer&market_line=brazil', headers=self._sela_headers(),
        ).get_json()
        self.assertIn(brazil.get_json()['memory']['id'], {item['id'] for item in brazil_body['strategies']})

        topic = 'pg_corrupt_' + uuid.uuid4().hex[:8]
        first = self._create(admin, topic_key=topic, title='正常条目')
        self.assertEqual(first.status_code, 201, first.get_data(as_text=True))
        import psycopg
        with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL']) as conn:
            conn.execute('DROP INDEX trosa.company_memories_active_topic_idx')
            conn.execute(
                '''INSERT INTO trosa.company_memories
                   (id, organization_id, scope, topic_key, kind, title, body, applies_when,
                    structured, status, effective_from, source, source_refs, confirmed_by,
                    confirmed_at, created_by, updated_by)
                   VALUES (%s, trosa.compat_org_id(), 'company', %s, 'rule', '重复条目', '正文',
                           '{}'::jsonb, '{}'::jsonb, 'active', %s::date, 'manual', '[]'::jsonb,
                           'hamid', now(), 'hamid', 'hamid')''',
                ('RULE-998', topic, _today()),
            )
        response = sela.get('/api/integrations/sela/memories?for=writer', headers=self._sela_headers())
        self.assertEqual(response.status_code, 409, response.get_data(as_text=True))
        self.assertEqual(response.get_json()['code'], 'memory_conflict')

    def test_memory_usage_and_audit(self):
        admin = self._client('hamid')
        created = self._create(admin, title='使用记录规则')
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        memory_id = created.get_json()['memory']['id']
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            first = company_memories.record_usage(
                conn, memory_ids=[memory_id], run_id='pg-run-1', agent='writer',
                member='hamid', metadata={'source': 'pg-test'},
            )
            second = company_memories.record_usage(
                conn, memory_ids=[memory_id], run_id='pg-run-1', agent='writer',
                member='hamid', metadata={'source': 'pg-test'},
            )
            conn.commit()
        finally:
            conn.close()
            db.set_db_user(None)
        self.assertEqual(first['inserted'], 1)
        self.assertEqual(second['inserted'], 0)
        detail = admin.get(f'/api/memories/{memory_id}').get_json()['memory']
        self.assertEqual(detail['usage_count'], 1)
        self.assertTrue(detail['last_used_at'])
        import psycopg
        with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL']) as conn:
            log_count = conn.execute(
                "SELECT count(*) FROM audit.operation_log_events "
                "WHERE target_type='company_memory' AND target_reference=%s",
                (memory_id,),
            ).fetchone()[0]
            undo_count = conn.execute(
                "SELECT count(*) FROM audit.undo_snapshots "
                "WHERE target_type='company_memory' AND target_id=%s",
                (memory_id,),
            ).fetchone()[0]
        self.assertGreaterEqual(log_count, 1)
        self.assertGreaterEqual(undo_count, 1)

    @unittest.skipUnless((SELA_ROOT / 'docs' / 'business-knowledge.md').is_file(), 'Sela repo not present')
    def test_import_drafts_endpoint_on_postgres(self):
        admin = self._client('hamid')
        with mock.patch.dict(os.environ, {'SELA_ROOT': str(SELA_ROOT)}):
            first = admin.post('/api/memories/import-drafts', json={})
            self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
            body = first.get_json()
            self.assertTrue(body['success'])
            self.assertEqual(body['created_count'], 24)
            self.assertEqual(body['skipped_count'], 0)
            self.assertTrue(body['undo_token'])
            second = admin.post('/api/memories/import-drafts', json={})
            self.assertEqual(second.status_code, 200, second.get_data(as_text=True))
            self.assertEqual(second.get_json()['created_count'], 0)
            self.assertEqual(second.get_json()['skipped_count'], 24)
            self.assertIsNone(second.get_json()['undo_token'])
            member = self._client('amy')
            self.assertEqual(member.post('/api/memories/import-drafts', json={}).status_code, 403)
        import psycopg
        with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL']) as conn:
            rows = conn.execute(
                "SELECT topic_key, kind, status, source, migration_batch FROM trosa.company_memories "
                "WHERE source='migration'"
            ).fetchall()
            source_count = conn.execute('SELECT count(*) FROM trosa.memory_sources').fetchone()[0]
            log_count = conn.execute(
                "SELECT count(*) FROM audit.operation_log_events "
                "WHERE action='IMPORT_DRAFTS' AND target_type='company_memory'"
            ).fetchone()[0]
            undo_rows = conn.execute(
                "SELECT token, entities FROM audit.undo_snapshots "
                "WHERE operation='import_drafts_company_memory' AND target_type='company_memory'"
            ).fetchall()
        self.assertEqual(len(rows), 24)
        self.assertTrue(all(
            row[2] == 'draft' and row[3] == 'migration' and row[4] == 'migration-2026-12-26'
            for row in rows
        ))
        self.assertGreater(source_count, 24)
        self.assertEqual(log_count, 1)
        self.assertEqual(len(undo_rows), 1)
        entities = undo_rows[0][1]
        if isinstance(entities, str):
            entities = json.loads(entities)
        self.assertEqual(len(entities), 24)

        undone = admin.post(f"/api/undo/{body['undo_token']}", json={})
        self.assertEqual(undone.status_code, 200, undone.get_data(as_text=True))
        with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL']) as conn:
            self.assertEqual(conn.execute('SELECT count(*) FROM trosa.company_memories').fetchone()[0], 0)
            self.assertEqual(conn.execute('SELECT count(*) FROM trosa.memory_sources').fetchone()[0], 0)

    @unittest.skipUnless((SELA_ROOT / 'docs' / 'business-knowledge.md').is_file(), 'Sela repo not present')
    def test_migration_script_apply_on_postgres(self):
        env = os.environ.copy()
        env['TRADE_OS_DATA_BACKEND'] = 'postgres'
        env['TRADE_OS_DATABASE_URL'] = os.environ['TRADE_OS_DATABASE_URL']
        env.pop('CRM_ENV', None)
        env.pop('CRM_DB_PATH', None)
        command = [
            sys.executable, str(ROOT / 'tools' / 'migrate_company_memories.py'),
            '--sela-root', str(SELA_ROOT), '--apply',
        ]
        first = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=180)
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        first_body = json.loads(first.stdout)
        self.assertEqual(first_body['count'], 24)
        self.assertEqual(first_body['apply']['created_count'], 24)
        self.assertEqual(first_body['apply']['skipped_count'], 0)
        import psycopg
        with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL']) as conn:
            rows = conn.execute(
                "SELECT topic_key, kind, status, source FROM trosa.company_memories "
                "WHERE source='migration'"
            ).fetchall()
            source_count = conn.execute('SELECT count(*) FROM trosa.memory_sources').fetchone()[0]
        self.assertEqual(len(rows), 24)
        self.assertTrue(all(row[2] == 'draft' and row[3] == 'migration' for row in rows))
        self.assertGreater(source_count, 24)
        self.assertEqual(sum(1 for row in rows if row[0] == 'colour_surcharge'), 1)
        self.assertEqual(next(row for row in rows if row[0] == 'mitsubishi_material')[1], 'strategy')

        second = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=180)
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        second_body = json.loads(second.stdout)
        self.assertEqual(second_body['apply']['created_count'], 0)
        self.assertEqual(second_body['apply']['skipped_count'], 24)


if __name__ == '__main__':
    unittest.main()
