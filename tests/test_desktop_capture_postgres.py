"""PostgreSQL replay verification for the desktop quick-capture contract.

Skipped unless explicitly pointed at the isolated loopback rehearsal database
(``tools/postgres_rehearsal.py``).  Covers the paths that differ from SQLite:
advisory locks around the idempotency reference and explicit task completion,
plus the replay lookup for the completed task and undo snapshot.
"""

from __future__ import annotations

import importlib.util
import os
import sys
import threading
import unittest
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import db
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
