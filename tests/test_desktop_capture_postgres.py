"""PostgreSQL replay verification for the desktop quick-capture contract.

Skipped unless explicitly pointed at the isolated loopback rehearsal database
(``tools/postgres_rehearsal.py``).  Covers the paths that differ from SQLite:
advisory locks around the idempotency reference and explicit task completion,
plus the replay lookup for the completed task and undo snapshot.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import db
import gmail_sync
from tests import pg_isolation
from tools.postgres_rehearsal import rehearsal_port as _rehearsal_port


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


def _load_app():
    spec = importlib.util.spec_from_file_location('trosa_desktop_capture_pg_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


class DesktopCapturePostgresTest(unittest.TestCase):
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
        db.set_db_user(None)
        self.client = self.module.app.test_client()

    def tearDown(self):
        db.cancel_safety_backup()
        db.set_db_user(None)

    def login(self, client=None, user='hamid'):
        client = client or self.client
        response = client.post('/api/auth/login', json={'user': user})
        self.assertEqual(response.status_code, 200, response.get_json())
        return response

    def db_conn(self, user='hamid'):
        db.set_db_user(user)
        return db.get_db()

    def create_customer(self, name='PG 重放测试客户'):
        response = self.client.post('/api/customers', json={'name': name, 'customer_type': 'existing'})
        self.assertEqual(response.status_code, 201, response.get_json())
        return response.get_json()['id']

    def insert_reminder(self, customer_id, title, remind_date):
        conn = self.db_conn()
        try:
            conn.execute(
                """INSERT INTO reminders (customer_id, title, remind_date, is_done, reminder_type)
                   VALUES (?, ?, ?, 0, 'follow_up')""",
                (customer_id, title, remind_date),
            )
            conn.commit()
            return pg_isolation.last_id(conn, 'reminders')
        finally:
            conn.close()

    def insert_inbox_item(self, item_type, question_kind, question_key, content,
                          dedupe_key, customer_id=None):
        conn = self.db_conn()
        try:
            item_id = self.module._create_inbox_item(
                conn, item_type=item_type, title='待处理', content=content,
                customer_id=customer_id, dedupe_key=dedupe_key, status='open',
                created_at='2026-09-18 09:00:00', question_kind=question_kind,
                question_key=question_key, source_type='sela')
            conn.commit()
            return int(item_id)
        finally:
            conn.close()

    def inbox_row(self, item_id):
        conn = self.db_conn()
        try:
            row = conn.execute(
                'SELECT status, customer_id FROM inbox_items WHERE id=?', (item_id,)
            ).fetchone()
            return (row['status'], row['customer_id']) if row else None
        finally:
            conn.close()

    def task_row(self, task_id):
        conn = self.db_conn()
        try:
            row = conn.execute(
                'SELECT id, title, is_done, remind_date FROM reminders WHERE id=?', (task_id,)
            ).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def customer_task_rows(self, customer_id):
        conn = self.db_conn()
        try:
            rows = conn.execute(
                'SELECT id, title, is_done, remind_date FROM reminders WHERE customer_id=? ORDER BY id',
                (customer_id,),
            ).fetchall()
            return [dict(row) for row in rows]
        finally:
            conn.close()

    def communication_count(self, customer_id):
        conn = self.db_conn()
        try:
            return conn.execute(
                'SELECT count(*) FROM follow_up_logs WHERE customer_id=? AND (is_deleted=0 OR is_deleted IS NULL)',
                (customer_id,),
            ).fetchone()[0]
        finally:
            conn.close()

    def test_explicit_completion_lost_response_replay_and_undo(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_b = self.insert_reminder(customer_id, '待办 B', '2026-04-03')
        payload = {
            'activity_content': 'PG 完成 A 并建 C',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'complete_task_id': task_a,
            'next_task': '下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'pg-explicit-replay-1',
        }
        first = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(first.status_code, 200, first.get_json())
        first_body = first.get_json()
        self.assertEqual(first_body['completed_task']['id'], task_a)
        self.assertTrue(first_body['undo_token'])

        retry = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(retry.status_code, 200, retry.get_json())
        retry_body = retry.get_json()
        self.assertTrue(retry_body['duplicate'])
        self.assertEqual(retry_body['id'], first_body['id'])
        self.assertEqual(retry_body['completed_task']['id'], task_a)
        self.assertEqual(retry_body['undo_token'], first_body['undo_token'])
        self.assertIsNone(retry_body['task_id'])
        self.assertEqual(self.communication_count(customer_id), 1)
        rows = self.customer_task_rows(customer_id)
        self.assertEqual(len(rows), 3)
        self.assertEqual(self.task_row(task_a)['is_done'], 1)
        self.assertEqual(self.task_row(task_b)['is_done'], 0)
        self.assertEqual(len([row for row in rows if row['title'] == '下一步 C']), 1)

        undo = self.client.post(f"/api/undo/{retry_body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_row(task_a)['is_done'], 0)
        self.assertEqual(self.task_row(task_b)['is_done'], 0)
        self.assertEqual(len(self.customer_task_rows(customer_id)), 2)

    def test_record_only_lost_response_replay_and_undo(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_b = self.insert_reminder(customer_id, '待办 B', '2026-04-03')
        payload = {
            'activity_content': 'PG 仅记录并建 C',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'complete_task_id': None,
            'next_task': '下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'pg-record-only-replay-1',
        }
        first = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(first.status_code, 200, first.get_json())
        first_body = first.get_json()
        self.assertIsNone(first_body['completed_task'])
        self.assertTrue(first_body['undo_token'])

        retry = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(retry.status_code, 200, retry.get_json())
        retry_body = retry.get_json()
        self.assertTrue(retry_body['duplicate'])
        self.assertIsNone(retry_body['completed_task'])
        self.assertEqual(retry_body['undo_token'], first_body['undo_token'])
        self.assertEqual(self.communication_count(customer_id), 1)
        rows = self.customer_task_rows(customer_id)
        self.assertEqual(len(rows), 3)
        self.assertEqual(self.task_row(task_a)['is_done'], 0)
        self.assertEqual(self.task_row(task_b)['is_done'], 0)
        self.assertEqual(len([row for row in rows if row['title'] == '下一步 C']), 1)

        undo = self.client.post(f"/api/undo/{retry_body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(len(self.customer_task_rows(customer_id)), 2)

    def test_concurrent_same_key_retry_replays_once(self):
        self.login()
        customer_id = self.create_customer('PG 并发重放客户')
        task_a = self.insert_reminder(customer_id, '并发待办 A', '2026-04-02')
        payload = {
            'activity_content': 'PG 并发同键重试',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'complete_task_id': task_a,
            'next_task': '并发下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'pg-concurrent-replay-1',
        }
        barrier = threading.Barrier(2)
        responses = [None, None]

        def worker(index):
            client = self.module.app.test_client()
            self.login(client)
            barrier.wait(timeout=10)
            response = client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
            responses[index] = (response.status_code, response.get_json())

        threads = [threading.Thread(target=worker, args=(index,)) for index in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        self.assertEqual([status for status, _ in responses], [200, 200], responses)
        bodies = [body for _, body in responses]
        self.assertEqual(sorted(bool(body.get('duplicate')) for body in bodies), [False, True])
        self.assertEqual([body['completed_task']['id'] for body in bodies], [task_a, task_a])
        self.assertEqual(bodies[0]['undo_token'], bodies[1]['undo_token'])
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.task_row(task_a)['is_done'], 1)
        self.assertEqual(len([row for row in self.customer_task_rows(customer_id) if row['title'] == '并发下一步 C']), 1)
        undo = self.client.post(f"/api/undo/{bodies[0]['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_row(task_a)['is_done'], 0)

    def test_explicit_same_day_conflict_rejected_without_side_effects_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 同日冲突客户')
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_d = self.insert_reminder(customer_id, '同日 D', '2026-04-10')
        record_only = {
            'activity_content': 'PG 仅记录并想建 C',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'complete_task_id': None,
            'next_task': '下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'pg-same-day-record-only',
        }
        response = self.client.post(f'/api/customers/{customer_id}/follow_history', json=record_only)
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'task_conflict')
        self.assertIn('同日 D', response.get_json().get('error'))
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_row(task_a)['is_done'], 0)
        self.assertEqual(self.task_row(task_d)['is_done'], 0)
        self.assertEqual([(row['id'], row['title']) for row in self.customer_task_rows(customer_id)],
                         [(task_a, '待办 A'), (task_d, '同日 D')])

        explicit = {
            'activity_content': 'PG 完成 A 并想建同日 C',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'complete_task_id': task_a,
            'next_task': '下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'pg-same-day-explicit',
        }
        conflict = self.client.post(f'/api/customers/{customer_id}/follow_history', json=explicit)
        self.assertEqual(conflict.status_code, 409, conflict.get_json())
        self.assertEqual(conflict.get_json().get('code'), 'task_conflict')
        self.assertIn('同日 D', conflict.get_json().get('error'))
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_row(task_a)['is_done'], 0)
        self.assertEqual(self.task_row(task_d)['is_done'], 0)
        self.assertEqual([(row['id'], row['title']) for row in self.customer_task_rows(customer_id)],
                         [(task_a, '待办 A'), (task_d, '同日 D')])

    def test_explicit_completion_allows_next_task_on_target_same_day_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 同日目标建下一步')
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': 'PG 完成 A 并在同日建 C',
                'direction': 'outbound',
                'follow_date': '2026-04-04',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
                'next_task': '下一步 C',
                'next_follow_up': '2026-04-02',
                'idempotency_key': 'pg-target-same-day-next',
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(response.get_json()['completed_task']['id'], task_a)
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.task_row(task_a)['is_done'], 1)
        rows = self.customer_task_rows(customer_id)
        self.assertEqual(len(rows), 2)
        open_rows = [row for row in rows if row['is_done'] == 0]
        self.assertEqual(len(open_rows), 1)
        self.assertEqual(open_rows[0]['title'], '下一步 C')
        self.assertEqual(str(open_rows[0]['remind_date'])[:10], '2026-04-02')

    def test_legacy_same_day_next_task_still_merges_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 旧调用合并客户')
        task_d = self.insert_reminder(customer_id, '同日 D', '2026-04-10')
        payload = {
            'activity_content': 'PG 旧客户端安排下一步',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'next_task': '下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'pg-legacy-same-day-merge',
        }
        self.assertNotIn('complete_task_id', payload)
        response = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(self.communication_count(customer_id), 1)
        rows = self.customer_task_rows(customer_id)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['id'], task_d)
        self.assertEqual(rows[0]['is_done'], 0)
        self.assertIn('同日 D', rows[0]['title'])
        self.assertIn('下一步 C', rows[0]['title'])

    def test_concurrent_explicit_same_day_writes_one_wins_one_conflict_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 并发同日客户')
        barrier = threading.Barrier(2)
        responses = [None, None]

        def worker(index):
            client = self.module.app.test_client()
            self.login(client)
            barrier.wait(timeout=10)
            response = client.post(
                f'/api/customers/{customer_id}/follow_history',
                json={
                    'activity_content': f'PG 并发同日写入 {index}',
                    'direction': 'outbound',
                    'follow_date': '2026-04-04',
                    'source': 'desktop_quick_capture',
                    'complete_task_id': None,
                    'next_task': '并发下一步 C',
                    'next_follow_up': '2026-04-10',
                    'idempotency_key': f'pg-concurrent-same-day-{index}',
                },
            )
            responses[index] = (response.status_code, response.get_json())

        threads = [threading.Thread(target=worker, args=(index,)) for index in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        statuses = sorted(status for status, _ in responses)
        self.assertEqual(statuses, [200, 409], responses)
        winner = next(body for status, body in responses if status == 200)
        loser = next(body for status, body in responses if status == 409)
        self.assertEqual(loser.get('code'), 'task_conflict')
        self.assertIn('并发下一步 C', loser.get('error'))
        self.assertEqual(self.communication_count(customer_id), 1)
        rows = self.customer_task_rows(customer_id)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['title'], '并发下一步 C')
        undo = self.client.post(f"/api/undo/{winner['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.customer_task_rows(customer_id), [])

    def test_conflict_and_reschedule_stay_distinct_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 区分客户')
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_b = self.insert_reminder(customer_id, '待办 B', '2026-04-03')
        completed = self.client.put(
            f'/api/reminders/{task_a}',
            json={'activity_content': '他人完成 A', 'direction': 'outbound'},
        )
        self.assertEqual(completed.status_code, 200, completed.get_json())
        before_logs = self.communication_count(customer_id)
        conflict = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '完成后重试',
                'direction': 'outbound',
                'follow_date': '2026-04-04',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
                'idempotency_key': 'pg-conflict-1',
            },
        )
        self.assertEqual(conflict.status_code, 409, conflict.get_json())
        self.assertEqual(conflict.get_json().get('code'), 'task_conflict')
        self.assertEqual(self.communication_count(customer_id), before_logs)
        self.assertEqual(self.task_row(task_a)['is_done'], 1)
        self.assertEqual(self.task_row(task_b)['is_done'], 0)

        moved = self.client.post(
            f'/api/reminders/{task_b}/reschedule',
            json={'remind_date': '2026-04-06', 'customer_id': customer_id},
        )
        self.assertEqual(moved.status_code, 200, moved.get_json())
        rescheduled = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '改期后完成 B',
                'direction': 'outbound',
                'follow_date': '2026-04-04',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_b,
                'idempotency_key': 'pg-reschedule-1',
            },
        )
        self.assertEqual(rescheduled.status_code, 200, rescheduled.get_json())
        body = rescheduled.get_json()
        self.assertEqual(body['completed_task']['id'], task_b)
        self.assertEqual(str(body['completed_task']['remind_date'])[:10], '2026-04-06')
        self.assertEqual(self.task_row(task_b)['is_done'], 1)

    def test_single_evidence_inbox_rejects_sibling_evidence_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 单证据冲突客户')
        first = self.insert_inbox_item(
            'customer_reply', 'reply', 'pg-reply:shared', 'PG 第一封客户回复',
            'pg-reply-shared-1', customer_id=customer_id)
        sibling = self.insert_inbox_item(
            'customer_reply', 'reply', 'pg-reply:shared', 'PG 同步线程第二封',
            'pg-reply-shared-2', customer_id=customer_id)
        payload = {
            'activity_content': 'PG 记录第一封回复',
            'direction': 'inbound',
            'follow_date': '2026-04-02',
            'source': 'inbox',
            'inbox_item_id': first,
            'complete_task_id': None,
            'inbox_assign_contract': 'single-evidence-v1',
            'idempotency_key': 'pg-single-evidence-conflict-1',
        }
        response = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'inbox_evidence_changed')
        self.assertEqual(response.get_json().get('error'), '这封信已有新的相关证据，未写入')
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(first), ('open', customer_id))
        self.assertEqual(self.inbox_row(sibling), ('open', customer_id))
        retried = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(retried.status_code, 409, retried.get_json())
        self.assertEqual(retried.get_json().get('code'), 'inbox_evidence_changed')
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(first), ('open', customer_id))
        self.assertEqual(self.inbox_row(sibling), ('open', customer_id))

    def test_single_evidence_inbox_capture_assignment_rolls_back_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 单证据归属回滚客户')
        capture = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-capture:shared', 'PG 待归属邮件一',
            'pg-capture-shared-1')
        sibling = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-capture:shared', 'PG 待归属邮件二',
            'pg-capture-shared-2')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': 'PG 记录待归属邮件',
                'direction': 'inbound',
                'follow_date': '2026-04-02',
                'source': 'inbox',
                'inbox_item_id': capture,
                'complete_task_id': None,
                'inbox_assign_contract': 'single-evidence-v1',
                'idempotency_key': 'pg-single-evidence-capture-conflict-1',
            },
        )
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'inbox_evidence_changed')
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(capture), ('open', None))
        self.assertEqual(self.inbox_row(sibling), ('open', None))

    def test_single_evidence_inbox_closes_target_and_undo_reopens_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 单证据成功客户')
        task_a = self.insert_reminder(customer_id, 'PG 单证据待办 A', '2026-04-02')
        item = self.insert_inbox_item(
            'customer_reply', 'reply', 'pg-reply:single', 'PG 唯一客户回复',
            'pg-reply-single-1', customer_id=customer_id)
        contracts = self.client.get(f'/api/customers/{customer_id}/tasks').get_json()
        self.assertEqual(contracts.get('inbox_assign_contract'), 'single-evidence-v1')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': 'PG 记录唯一回复',
                'direction': 'inbound',
                'follow_date': '2026-04-02',
                'source': 'inbox',
                'inbox_item_id': item,
                'complete_task_id': None,
                'inbox_assign_contract': 'single-evidence-v1',
                'idempotency_key': 'pg-single-evidence-success-1',
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        self.assertEqual(body['resolved_inbox_item_id'], item)
        self.assertIsNone(body['completed_task'])
        self.assertTrue(body['undo_token'])
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.inbox_row(item), ('resolved', customer_id))
        self.assertEqual(self.task_row(task_a)['is_done'], 0)
        undo = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', customer_id))
        self.assertEqual(self.task_row(task_a)['is_done'], 0)

    def test_legacy_inbox_record_still_closes_group_and_rejects_invalid_contract_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 旧式 inbox 记录客户')
        first = self.insert_inbox_item(
            'customer_reply', 'reply', 'pg-reply:legacy', 'PG 旧调用第一封',
            'pg-reply-legacy-1', customer_id=customer_id)
        sibling = self.insert_inbox_item(
            'customer_reply', 'reply', 'pg-reply:legacy', 'PG 旧调用第二封',
            'pg-reply-legacy-2', customer_id=customer_id)
        invalid = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': 'PG 非法契约',
                'direction': 'inbound',
                'follow_date': '2026-04-02',
                'source': 'inbox',
                'inbox_item_id': first,
                'complete_task_id': None,
                'inbox_assign_contract': 'v2',
                'idempotency_key': 'pg-invalid-contract-1',
            },
        )
        self.assertEqual(invalid.status_code, 400, invalid.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(first), ('open', customer_id))
        self.assertEqual(self.inbox_row(sibling), ('open', customer_id))
        legacy = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': 'PG 旧调用记录回复',
                'direction': 'inbound',
                'follow_date': '2026-04-02',
                'source': 'inbox',
                'inbox_item_id': first,
                'complete_task_id': None,
                'idempotency_key': 'pg-legacy-inbox-group-1',
            },
        )
        self.assertEqual(legacy.status_code, 200, legacy.get_json())
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.inbox_row(first), ('resolved', customer_id))
        self.assertEqual(self.inbox_row(sibling), ('resolved', customer_id))

    # ---- undo manual attribution: identity facts and Gmail receipt ----

    def gmail_capture_content(self, sender_email='ana@acrilicos.example',
                              thread_id='pg-thread-identity-1', message_id='pg-msg-identity-1'):
        return json.dumps({
            'channel': 'gmail',
            'platform': 'Gmail',
            'account': 'owner@example.test',
            'conversation_identity': sender_email,
            'thread_id': thread_id,
            'direction': 'inbound',
            'messages': [{
                'message_id': message_id,
                'thread_id': thread_id,
                'time': '2026-09-01 10:00:00',
                'sender': f'Ana <{sender_email}>',
                'sender_email': sender_email,
                'direction': 'inbound',
                'subject': '报价咨询',
                'text': '请发报价',
                'raw_text': '请发报价',
            }],
        }, ensure_ascii=False)

    def insert_gmail_state(self, message_id, thread_id, sender_email):
        conn = self.db_conn()
        try:
            conn.execute(
                '''INSERT INTO gmail_message_states
                   (provider_message_id, provider_thread_id, message_time, sender_email,
                    recipient_emails, subject, customer_id, contact_id, match_status,
                    activity_id, inbox_item_id, raw_payload, last_error, created_at, updated_at)
                   VALUES (?, ?, '2026-09-01 10:00:00', ?, '[]', '报价咨询', NULL, NULL,
                           'unmatched', NULL, NULL, '{}', '', '2026-09-01 10:00:00',
                           '2026-09-01 10:00:00')''',
                (message_id, thread_id, sender_email),
            )
            conn.commit()
        finally:
            conn.close()
        return self.gmail_receipt_row(message_id)

    def gmail_receipt_row(self, message_id):
        conn = self.db_conn()
        try:
            row = conn.execute(
                '''SELECT * FROM trosa.email_message_receipts
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id=trosa.compat_current_user()
                      AND provider_message_id=?''', (message_id,)).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def identity_facts(self):
        conn = self.db_conn()
        try:
            rows = conn.execute(
                '''SELECT fact.*, ref.legacy_customer_id AS customer_id
                     FROM trosa.identity_link_facts fact
                     LEFT JOIN trosa.account_legacy_refs ref
                       ON ref.account_id=fact.account_id
                      AND ref.organization_id=fact.organization_id
                      AND ref.legacy_user_id=fact.legacy_user_id
                    WHERE fact.organization_id=trosa.compat_org_id()
                      AND fact.legacy_user_id=trosa.compat_current_user()
                    ORDER BY fact.identifier_type, fact.identifier_value, fact.id''').fetchall()
            return [dict(row) for row in rows]
        finally:
            conn.close()

    def attribute_capture(self, customer_id, item_id, key):
        return self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': 'PG 人工归属记录',
                'direction': 'inbound',
                'follow_date': '2026-09-02',
                'source': 'inbox',
                'inbox_item_id': item_id,
                'complete_task_id': None,
                'inbox_assign_contract': 'single-evidence-v1',
                'idempotency_key': key,
            },
        )

    def test_undo_manual_capture_revokes_new_identity_facts_and_gmail_receipt_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 归属客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:undo-1',
            self.gmail_capture_content(), 'pg-gmail-undo-1')
        before_receipt = self.insert_gmail_state(
            'pg-msg-identity-1', 'pg-thread-identity-1', 'ana@acrilicos.example')
        self.assertTrue(before_receipt)
        response = self.attribute_capture(customer_id, item, 'pg-undo-identity-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        facts = self.identity_facts()
        self.assertEqual(
            {(row['identifier_type'], row['identifier_value']) for row in facts},
            {('email', 'ana@acrilicos.example'), ('domain', 'acrilicos.example'),
             ('thread', 'pg-thread-identity-1')})
        self.assertTrue(all(row['revoked_at'] is None for row in facts))
        self.assertTrue(all(int(row['customer_id']) == customer_id for row in facts))
        after_receipt = self.gmail_receipt_row('pg-msg-identity-1')
        self.assertEqual(after_receipt['match_status'], 'matched')
        self.assertTrue(after_receipt['timeline_event_id'])
        self.assertTrue(after_receipt['inbox_item_id'])
        self.assertNotEqual(after_receipt['account_id'], before_receipt['account_id'])

        undo = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))
        facts = self.identity_facts()
        self.assertEqual(len(facts), 3)
        self.assertTrue(all(row['revoked_at'] is not None for row in facts))
        self.assertEqual(self.gmail_receipt_row('pg-msg-identity-1'), before_receipt)

        same_email = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:undo-2',
            self.gmail_capture_content(
                thread_id='pg-thread-identity-2', message_id='pg-msg-identity-2'),
            'pg-gmail-undo-2')
        same_domain = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:undo-3',
            self.gmail_capture_content(
                sender_email='other@acrilicos.example',
                thread_id='pg-thread-identity-3', message_id='pg-msg-identity-3'),
            'pg-gmail-undo-3')
        same_thread = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:undo-4',
            self.gmail_capture_content(
                sender_email='stranger@other.example',
                thread_id='pg-thread-identity-1', message_id='pg-msg-identity-4'),
            'pg-gmail-undo-4')
        auto = self.client.post('/api/inbox/auto-attribute', json={})
        self.assertEqual(auto.status_code, 200, auto.get_json())
        payload = auto.get_json()
        self.assertEqual(payload['resolved'], [])
        held_ids = {entry['item_id'] for entry in payload['held']}
        self.assertTrue({same_email, same_domain, same_thread}.issubset(held_ids))
        for new_item in (same_email, same_domain, same_thread):
            self.assertEqual(self.inbox_row(new_item), ('open', None))

        repeat = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(repeat.status_code, 404)
        self.assertEqual(self.identity_facts(), facts)
        self.assertEqual(self.gmail_receipt_row('pg-msg-identity-1'), before_receipt)

    def test_undo_manual_capture_restores_preexisting_fact_and_keeps_reconfirmed_on_postgres(self):
        self.login()
        customer_a = self.create_customer('PG 归属客户 A')
        customer_b = self.create_customer('PG 原有客户 B')
        conn = self.db_conn()
        try:
            self.module.identity_link.record_identity_fact(
                conn, identifier_type='email', identifier_value='ana@acrilicos.example',
                customer_id=customer_b, origin='human_confirmed', method='confirmed_email',
                resolution='原有归属', created_by='original-user')
            conn.commit()
            original_email = dict(conn.execute(
                '''SELECT * FROM trosa.identity_link_facts
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id=trosa.compat_current_user()
                      AND identifier_type='email' AND identifier_value=?''',
                ('ana@acrilicos.example',)).fetchone())
        finally:
            conn.close()
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:pre-1',
            self.gmail_capture_content(
                thread_id='pg-thread-pre-1', message_id='pg-msg-pre-1'),
            'pg-gmail-pre-1')
        self.insert_gmail_state('pg-msg-pre-1', 'pg-thread-pre-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_a, item, 'pg-undo-identity-pre-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        facts = {row['identifier_type']: row for row in self.identity_facts()}
        self.assertEqual(int(facts['email']['customer_id']), customer_a)
        self.assertEqual(int(facts['domain']['customer_id']), customer_a)
        self.assertEqual(int(facts['thread']['customer_id']), customer_a)

        conn = self.db_conn()
        try:
            self.module.identity_link.record_identity_fact(
                conn, identifier_type='domain', identifier_value='acrilicos.example',
                customer_id=customer_a, origin='human_confirmed', method='confirmed_domain',
                resolution='另一个操作再次确认', created_by='other-user')
            conn.commit()
        finally:
            conn.close()

        undo = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        facts = {row['identifier_type']: row for row in self.identity_facts()}
        email_fact = facts['email']
        self.assertEqual(int(email_fact['customer_id']), customer_b)
        self.assertEqual(email_fact['origin'], 'human_confirmed')
        self.assertEqual(email_fact['method'], 'confirmed_email')
        self.assertEqual(email_fact['resolution'], '原有归属')
        self.assertEqual(email_fact['created_by'], 'original-user')
        self.assertEqual(email_fact['created_at'], original_email['created_at'])
        self.assertIsNone(email_fact['revoked_at'])
        self.assertIsNotNone(facts['thread']['revoked_at'])
        domain_fact = facts['domain']
        self.assertEqual(int(domain_fact['customer_id']), customer_a)
        self.assertEqual(domain_fact['method'], 'confirmed_domain')
        self.assertEqual(domain_fact['resolution'], '另一个操作再次确认')
        self.assertEqual(domain_fact['created_by'], 'other-user')
        self.assertIsNone(domain_fact['revoked_at'])
        conn = self.db_conn()
        try:
            active_email = self.module.identity_link.active_facts_for_identifier(
                conn, 'email', 'ana@acrilicos.example')
        finally:
            conn.close()
        self.assertEqual([int(row['customer_id']) for row in active_email], [customer_b])
        self.assertEqual(self.communication_count(customer_a), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

    def test_undo_assign_inbox_customer_revokes_facts_and_keeps_receipt_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 一键归属客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:assign-1',
            self.gmail_capture_content(
                thread_id='pg-thread-assign-1', message_id='pg-msg-assign-1'),
            'pg-gmail-assign-1')
        before_receipt = self.insert_gmail_state(
            'pg-msg-assign-1', 'pg-thread-assign-1', 'ana@acrilicos.example')
        db.set_db_user('hamid')
        with self.module.app.test_request_context('/api/test'):
            result = self.module.assign_customer_inbox_item(item, customer_id)
        self.assertTrue(result.get('undo_token'))
        facts = self.identity_facts()
        self.assertEqual(len(facts), 3)
        self.assertTrue(all(row['revoked_at'] is None for row in facts))
        self.assertEqual(self.gmail_receipt_row('pg-msg-assign-1'), before_receipt)
        undo = self.client.post(f"/api/undo/{result['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        facts = self.identity_facts()
        self.assertEqual(len(facts), 3)
        self.assertTrue(all(row['revoked_at'] is not None for row in facts))
        self.assertEqual(self.inbox_row(item), ('open', None))
        self.assertEqual(self.gmail_receipt_row('pg-msg-assign-1'), before_receipt)

    def test_undo_failure_rolls_back_and_repeat_undo_is_noop_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 回滚客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:rollback-1',
            self.gmail_capture_content(
                thread_id='pg-thread-rollback-1', message_id='pg-msg-rollback-1'),
            'pg-gmail-rollback-1')
        before_receipt = self.insert_gmail_state(
            'pg-msg-rollback-1', 'pg-thread-rollback-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_id, item, 'pg-undo-rollback-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        token = response.get_json()['undo_token']
        facts_before = self.identity_facts()
        receipt_after = self.gmail_receipt_row('pg-msg-rollback-1')
        self.assertEqual(receipt_after['match_status'], 'matched')
        original_restore = self.module._restore_identity_fact_entity
        calls = {'count': 0}

        def failing_restore(conn, entity):
            calls['count'] += 1
            if calls['count'] >= 2:
                raise RuntimeError('simulated undo failure')
            return original_restore(conn, entity)

        with mock.patch.object(self.module, '_restore_identity_fact_entity',
                               side_effect=failing_restore):
            failed = self.client.post(f"/api/undo/{token}")
        self.assertEqual(failed.status_code, 500, failed.get_json())
        self.assertEqual(calls['count'], 2)
        self.assertEqual(self.identity_facts(), facts_before)
        self.assertEqual(self.gmail_receipt_row('pg-msg-rollback-1'), receipt_after)
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.inbox_row(item), ('resolved', customer_id))

        undo = self.client.post(f"/api/undo/{token}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        facts_after = self.identity_facts()
        self.assertTrue(all(row['revoked_at'] is not None for row in facts_after))
        self.assertEqual(self.gmail_receipt_row('pg-msg-rollback-1'), before_receipt)
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

        repeat = self.client.post(f"/api/undo/{token}")
        self.assertEqual(repeat.status_code, 404)
        self.assertEqual(self.identity_facts(), facts_after)
        self.assertEqual(self.gmail_receipt_row('pg-msg-rollback-1'), before_receipt)
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

    # ---- concurrent undo/confirm/sync and single-evidence commit window ----

    def wait_for_lock_waiters(self, minimum=1, timeout=10.0):
        import psycopg
        deadline = time.monotonic() + timeout
        seen = 0
        with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL'], autocommit=True) as observer:
            while time.monotonic() < deadline:
                seen = observer.execute(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname=current_database() AND wait_event_type='Lock'"
                ).fetchone()[0]
                if seen >= minimum:
                    return seen
                time.sleep(0.05)
        self.fail(f'expected {minimum} PostgreSQL lock waiters, saw {seen}')

    def start_undo_request(self, token, outcomes):
        def worker():
            client = self.module.app.test_client()
            self.login(client)
            response = client.post(f'/api/undo/{token}')
            outcomes.append((response.status_code, response.get_json()))

        thread = threading.Thread(target=worker)
        thread.start()
        return thread

    def sync_message_payload(self, message_id, thread_id):
        return {
            'message_id': message_id,
            'thread_id': thread_id,
            'time': '2026-09-01 10:00:00',
            'sender_email': 'ana@acrilicos.example',
            'to': [],
            'subject': '报价咨询',
            'text': '并发同步内容',
            'direction': 'inbound',
            'sender': 'Ana <ana@acrilicos.example>',
            'attachments': [],
            'source_url': '',
        }

    def test_undo_waits_for_concurrent_reconfirm_of_identity_fact_on_postgres(self):
        self.login()
        customer_a = self.create_customer('PG 并发撤销客户 A')
        customer_b = self.create_customer('PG 并发再确认客户 B')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:concurrent-reconfirm-1',
            self.gmail_capture_content(
                thread_id='pg-thread-concurrent-1', message_id='pg-msg-concurrent-1'),
            'pg-gmail-concurrent-1')
        self.insert_gmail_state(
            'pg-msg-concurrent-1', 'pg-thread-concurrent-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_a, item, 'pg-undo-concurrent-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        token = response.get_json()['undo_token']

        reconfirm = self.db_conn()
        try:
            self.module.identity_link.record_identity_fact(
                reconfirm, identifier_type='domain', identifier_value='acrilicos.example',
                customer_id=customer_b, origin='human_confirmed', method='confirmed_domain',
                resolution='并发再次确认', created_by='other-user')
            outcomes = []
            thread = self.start_undo_request(token, outcomes)
            self.wait_for_lock_waiters(1)
            reconfirm.commit()
        finally:
            reconfirm.close()
        thread.join(timeout=30)
        self.assertFalse(thread.is_alive())
        self.assertEqual(len(outcomes), 1, outcomes)
        status, body = outcomes[0]
        self.assertEqual(status, 200, body)
        facts = {row['identifier_type']: row for row in self.identity_facts()}
        self.assertEqual(int(facts['domain']['customer_id']), customer_b)
        self.assertEqual(facts['domain']['method'], 'confirmed_domain')
        self.assertEqual(facts['domain']['resolution'], '并发再次确认')
        self.assertEqual(facts['domain']['created_by'], 'other-user')
        self.assertIsNone(facts['domain']['revoked_at'])
        self.assertIsNotNone(facts['email']['revoked_at'])
        self.assertIsNotNone(facts['thread']['revoked_at'])
        self.assertEqual(self.communication_count(customer_a), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

    def test_concurrent_reconfirm_waits_for_undo_locks_on_postgres(self):
        self.login()
        customer_a = self.create_customer('PG 撤销持锁客户 A')
        customer_b = self.create_customer('PG 等待再确认客户 B')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:concurrent-reconfirm-2',
            self.gmail_capture_content(
                thread_id='pg-thread-concurrent-2', message_id='pg-msg-concurrent-2'),
            'pg-gmail-concurrent-2')
        self.insert_gmail_state(
            'pg-msg-concurrent-2', 'pg-thread-concurrent-2', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_a, item, 'pg-undo-concurrent-2')
        self.assertEqual(response.status_code, 200, response.get_json())
        token = response.get_json()['undo_token']

        undo_conn = self.db_conn()
        outcomes = {}
        try:
            with self.module.app.app_context():
                action, error = self.module._undo_action_for_user(undo_conn, token)
            self.assertEqual(error, '', action)
            self.assertTrue(action)

            def reconfirm_worker():
                conn = self.db_conn()
                try:
                    self.module.identity_link.record_identity_fact(
                        conn, identifier_type='domain', identifier_value='acrilicos.example',
                        customer_id=customer_b, origin='human_confirmed', method='confirmed_domain',
                        resolution='等待后再次确认', created_by='other-user')
                    conn.commit()
                    outcomes['ok'] = True
                except Exception as exc:  # pragma: no cover - failure evidence
                    outcomes['error'] = repr(exc)
                finally:
                    conn.close()

            thread = threading.Thread(target=reconfirm_worker)
            thread.start()
            self.wait_for_lock_waiters(1)
            undo_conn.commit()
        finally:
            undo_conn.close()
        thread.join(timeout=30)
        self.assertFalse(thread.is_alive())
        self.assertEqual(outcomes, {'ok': True})
        facts = {row['identifier_type']: row for row in self.identity_facts()}
        self.assertEqual(int(facts['domain']['customer_id']), customer_b)
        self.assertEqual(facts['domain']['method'], 'confirmed_domain')
        self.assertEqual(facts['domain']['resolution'], '等待后再次确认')
        self.assertIsNone(facts['domain']['revoked_at'])
        self.assertIsNotNone(facts['email']['revoked_at'])
        self.assertIsNotNone(facts['thread']['revoked_at'])
        self.assertEqual(self.communication_count(customer_a), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

    def test_undo_waits_for_concurrent_gmail_sync_receipt_update_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 同步并发客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:concurrent-sync-1',
            self.gmail_capture_content(
                thread_id='pg-thread-sync-1', message_id='pg-msg-sync-1'),
            'pg-gmail-sync-1')
        self.insert_gmail_state(
            'pg-msg-sync-1', 'pg-thread-sync-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_id, item, 'pg-undo-sync-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        token = response.get_json()['undo_token']

        sync_conn = self.db_conn()
        try:
            sync_conn.execute('BEGIN')
            gmail_sync._store_state(
                sync_conn,
                self.sync_message_payload('pg-msg-sync-1', 'pg-thread-sync-1'),
                {'status': 'unmatched', 'customer_id': None, 'contact_id': None},
                error='同步并发更新',
            )
            outcomes = []
            thread = self.start_undo_request(token, outcomes)
            self.wait_for_lock_waiters(1)
            sync_conn.commit()
        finally:
            sync_conn.close()
        thread.join(timeout=30)
        self.assertFalse(thread.is_alive())
        self.assertEqual(len(outcomes), 1, outcomes)
        status, body = outcomes[0]
        self.assertEqual(status, 409, body)
        self.assertTrue(body.get('undo_blocked'))
        receipt = self.gmail_receipt_row('pg-msg-sync-1')
        self.assertEqual(receipt['match_status'], 'unmatched')
        self.assertEqual(receipt['last_error'], '同步并发更新')
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.inbox_row(item), ('resolved', customer_id))
        facts = self.identity_facts()
        self.assertTrue(all(row['revoked_at'] is None for row in facts))

    def test_gmail_sync_waits_for_undo_and_applies_after_commit_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 同步等待撤销客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:concurrent-sync-2',
            self.gmail_capture_content(
                thread_id='pg-thread-sync-2', message_id='pg-msg-sync-2'),
            'pg-gmail-sync-2')
        self.insert_gmail_state(
            'pg-msg-sync-2', 'pg-thread-sync-2', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_id, item, 'pg-undo-sync-2')
        self.assertEqual(response.status_code, 200, response.get_json())
        token = response.get_json()['undo_token']

        undo_conn = self.db_conn()
        outcomes = {}
        try:
            with self.module.app.app_context():
                action, error = self.module._undo_action_for_user(undo_conn, token)
            self.assertEqual(error, '', action)
            self.assertTrue(action)

            def sync_worker():
                conn = self.db_conn()
                try:
                    conn.execute('BEGIN')
                    gmail_sync._store_state(
                        conn,
                        self.sync_message_payload('pg-msg-sync-2', 'pg-thread-sync-2'),
                        {'status': 'unmatched', 'customer_id': None, 'contact_id': None},
                        error='撤销后同步更新',
                    )
                    conn.commit()
                    outcomes['ok'] = True
                except Exception as exc:  # pragma: no cover - failure evidence
                    outcomes['error'] = repr(exc)
                finally:
                    conn.close()

            thread = threading.Thread(target=sync_worker)
            thread.start()
            self.wait_for_lock_waiters(1)
            undo_conn.commit()
        finally:
            undo_conn.close()
        thread.join(timeout=30)
        self.assertFalse(thread.is_alive())
        self.assertEqual(outcomes, {'ok': True})
        receipt = self.gmail_receipt_row('pg-msg-sync-2')
        self.assertEqual(receipt['match_status'], 'unmatched')
        self.assertEqual(receipt['last_error'], '撤销后同步更新')
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))
        facts = self.identity_facts()
        self.assertTrue(all(row['revoked_at'] is not None for row in facts))

    def test_concurrent_same_undo_token_only_succeeds_once_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 并发撤销令牌客户')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'pg-identity:concurrent-token-1',
            self.gmail_capture_content(
                thread_id='pg-thread-token-1', message_id='pg-msg-token-1'),
            'pg-gmail-token-1')
        self.insert_gmail_state(
            'pg-msg-token-1', 'pg-thread-token-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_id, item, 'pg-undo-token-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        token = response.get_json()['undo_token']

        holder = self.db_conn()
        try:
            holder.execute('BEGIN')
            holder.execute(
                '''SELECT id FROM trosa.identity_link_facts
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id=trosa.compat_current_user()
                      AND identifier_type='email' AND identifier_value=? FOR UPDATE''',
                ('ana@acrilicos.example',),
            ).fetchall()
            outcomes = []
            threads = [self.start_undo_request(token, outcomes) for _ in range(2)]
            self.wait_for_lock_waiters(2)
            holder.commit()
        finally:
            holder.close()
        for thread in threads:
            thread.join(timeout=30)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        statuses = sorted(status for status, _ in outcomes)
        self.assertEqual(statuses, [200, 404], outcomes)
        self.assertEqual(len(outcomes), 2)
        facts = self.identity_facts()
        self.assertTrue(all(row['revoked_at'] is not None for row in facts))
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

    def test_single_evidence_close_keeps_late_sibling_open_on_postgres(self):
        self.login()
        customer_id = self.create_customer('PG 单证据晚到客户')
        first = self.insert_inbox_item(
            'customer_reply', 'reply', 'pg-reply:late-sibling', 'PG 第一封回复',
            'pg-reply-late-1', customer_id=customer_id)
        sibling_before = {}

        def add_sibling_before_commit(conn, cursor, result):
            sibling_before['id'] = self.insert_inbox_item(
                'customer_reply', 'reply', 'pg-reply:late-sibling', 'PG 提交前到达的第二封',
                'pg-reply-late-2', customer_id=customer_id)

        db.set_db_user('hamid')
        with self.module.app.test_request_context('/api/test'):
            result = self.module.record_customer_communication(
                customer_id,
                {
                    'activity_content': 'PG 记录提交前到达的新信',
                    'direction': 'inbound',
                    'follow_date': '2026-04-02',
                    'source': 'inbox',
                    'inbox_item_id': first,
                    'complete_task_id': None,
                    'inbox_assign_contract': 'single-evidence-v1',
                    'idempotency_key': 'pg-single-evidence-late-1',
                },
                before_commit=add_sibling_before_commit,
            )
        self.assertEqual(result['resolved_inbox_item_id'], first)
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.inbox_row(first), ('resolved', customer_id))
        self.assertEqual(self.inbox_row(sibling_before['id']), ('open', customer_id))

        second = self.insert_inbox_item(
            'customer_reply', 'reply', 'pg-reply:late-after', 'PG 提交后到达前的回复',
            'pg-reply-late-3', customer_id=customer_id)
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': 'PG 记录提交后到达的新信',
                'direction': 'inbound',
                'follow_date': '2026-04-02',
                'source': 'inbox',
                'inbox_item_id': second,
                'complete_task_id': None,
                'inbox_assign_contract': 'single-evidence-v1',
                'idempotency_key': 'pg-single-evidence-late-2',
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(self.inbox_row(second), ('resolved', customer_id))
        sibling_after = self.insert_inbox_item(
            'customer_reply', 'reply', 'pg-reply:late-after', 'PG 提交后到达的第二封',
            'pg-reply-late-4', customer_id=customer_id)
        self.assertEqual(self.inbox_row(sibling_after), ('open', customer_id))
        self.assertEqual(self.communication_count(customer_id), 2)
