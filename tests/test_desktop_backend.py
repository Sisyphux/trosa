"""Regression coverage for the Trosa desktop shell backend contract."""

import importlib.util
import io
import itertools
import json
import logging
import os
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db
from tests import pg_isolation


def load_app():
    spec = importlib.util.spec_from_file_location('trosa_desktop_backend_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


class DesktopBackendTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        db.set_db_user(None)
        pg_isolation.fresh_database()
        db.init_all_dbs()
        self.module = load_app()
        self.client = self.module.app.test_client()

    def tearDown(self):
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

    def login(self, user='hamid'):
        response = self.client.post('/api/auth/login', json={'user': user})
        self.assertEqual(response.status_code, 200, response.get_json())
        return response

    def db_conn(self, user='hamid'):
        db.set_db_user(user)
        return db.get_db()

    def create_customer(self, name='桌面端测试客户'):
        response = self.client.post('/api/customers', json={
            'name': name, 'customer_type': 'existing',
        })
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
                          dedupe_key, request_json='', customer_id=None, title='待处理'):
        conn = self.db_conn()
        try:
            conn.execute(
                """INSERT INTO inbox_items
                   (item_type, customer_id, title, content, dedupe_key, status, created_at,
                    question_kind, question_key, source_type, request_json)
                   VALUES (?, ?, ?, ?, ?, 'open', '2026-09-18 09:00:00', ?, ?, 'sela', ?)""",
                (item_type, customer_id, title, content, dedupe_key,
                 question_kind, question_key, request_json),
            )
            conn.commit()
            return pg_isolation.last_id(conn, 'inbox_items')
        finally:
            conn.close()

    # ---- auth ----

    def test_auth_me_reports_inactive_account_as_logged_out(self):
        self.login()
        original = self.module.USERS['hamid'].get('active', True)
        self.module.USERS['hamid']['active'] = False
        try:
            me = self.client.get('/api/auth/me').get_json()
            self.assertFalse(me['logged_in'])
            self.assertIsNone(me['user'])
            self.assertEqual(self.client.get('/api/reminders/today').status_code, 401)
        finally:
            self.module.USERS['hamid']['active'] = original

    def test_logout_clears_the_whole_session_cookie(self):
        self.login()
        with self.client.session_transaction() as sess:
            sess['gmail_oauth_state'] = {'value': 'stale', 'user': 'hamid'}
        response = self.client.post('/api/auth/logout')
        self.assertEqual(response.status_code, 200)
        with self.client.session_transaction() as sess:
            self.assertNotIn('user', sess)
            self.assertNotIn('gmail_oauth_state', sess)
        self.assertFalse(self.client.get('/api/auth/me').get_json()['logged_in'])

    # ---- follow_history idempotency ----

    def test_follow_history_idempotency_key_replays_without_side_effects(self):
        self.login()
        customer_id = self.create_customer()
        earlier = self.insert_reminder(customer_id, '较早逾期待办', '2026-01-01')
        latest = self.insert_reminder(customer_id, '最近逾期待办', '2026-01-04')
        payload = {
            'activity_content': '发送报价并确认样品地址',
            'activity_result': '客户已读',
            'direction': 'outbound',
            'follow_date': '2026-01-05',
            'source': 'desktop_quick_capture',
            'next_task': '确认样品寄送地址',
            'next_follow_up': '2026-01-08',
        }
        headers = {'Idempotency-Key': 'desktop-req-001'}
        first = self.client.post(
            f'/api/customers/{customer_id}/follow_history', json=payload, headers=headers)
        self.assertEqual(first.status_code, 200, first.get_json())
        first_body = first.get_json()
        self.assertFalse(first_body.get('duplicate', False))
        self.assertTrue(first_body.get('task_id'))
        activity_id = first_body['id']

        conn = self.db_conn()
        try:
            self.assertEqual(conn.execute(
                'SELECT count(*) FROM follow_up_logs WHERE customer_id=?', (customer_id,)).fetchone()[0], 1)
            self.assertEqual(conn.execute(
                "SELECT count(*) FROM undo_actions WHERE operation='RECORD_COMMUNICATION'").fetchone()[0], 1)
            self.assertEqual(conn.execute(
                'SELECT is_done FROM reminders WHERE id=?', (latest,)).fetchone()[0], 1)
            self.assertEqual(conn.execute(
                'SELECT is_done FROM reminders WHERE id=?', (earlier,)).fetchone()[0], 0)
            task_count = conn.execute(
                'SELECT count(*) FROM reminders WHERE customer_id=?', (customer_id,)).fetchone()[0]
        finally:
            conn.close()

        second = self.client.post(
            f'/api/customers/{customer_id}/follow_history', json=payload, headers=headers)
        self.assertEqual(second.status_code, 200, second.get_json())
        second_body = second.get_json()
        self.assertTrue(second_body.get('duplicate'))
        self.assertEqual(second_body['id'], activity_id)
        self.assertIsNone(second_body.get('task_id'))
        self.assertEqual(second_body.get('undo_token'), '')

        conn = self.db_conn()
        try:
            self.assertEqual(conn.execute(
                'SELECT count(*) FROM follow_up_logs WHERE customer_id=?', (customer_id,)).fetchone()[0], 1)
            self.assertEqual(conn.execute(
                "SELECT count(*) FROM undo_actions WHERE operation='RECORD_COMMUNICATION'").fetchone()[0], 1)
            # The retry must not chain-complete the next overdue reminder.
            self.assertEqual(conn.execute(
                'SELECT is_done FROM reminders WHERE id=?', (earlier,)).fetchone()[0], 0)
            self.assertEqual(conn.execute(
                'SELECT count(*) FROM reminders WHERE customer_id=?', (customer_id,)).fetchone()[0],
                task_count)
        finally:
            conn.close()

    def test_follow_history_idempotency_key_accepts_body_key_and_rejects_conflicts(self):
        self.login()
        customer_id = self.create_customer()
        payload = {
            'activity_content': '电话确认交期',
            'direction': 'outbound',
            'follow_date': '2026-02-01',
            'source': 'desktop_quick_capture',
        }
        conflict = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={**payload, 'idempotency_key': 'body-key'},
            headers={'Idempotency-Key': 'header-key'},
        )
        self.assertEqual(conflict.status_code, 400)
        invalid = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json=payload, headers={'Idempotency-Key': 'bad key!'},
        )
        self.assertEqual(invalid.status_code, 400)

        first = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={**payload, 'client_request_id': 'body-key'},
        )
        self.assertEqual(first.status_code, 200, first.get_json())
        replay = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json=payload, headers={'Idempotency-Key': 'body-key'},
        )
        self.assertEqual(replay.status_code, 200, replay.get_json())
        self.assertTrue(replay.get_json().get('duplicate'))
        self.assertEqual(replay.get_json()['id'], first.get_json()['id'])

    def test_desktop_quick_capture_retry_without_key_is_deduplicated(self):
        self.login()
        customer_id = self.create_customer()
        payload = {
            'activity_content': 'WhatsApp 确认样品数量',
            'activity_result': '等客户回复',
            'direction': 'outbound',
            'follow_date': '2026-03-02',
            'source': 'desktop_quick_capture',
        }
        first = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(first.status_code, 200, first.get_json())
        self.assertFalse(first.get_json().get('duplicate', False))
        second = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(second.status_code, 200, second.get_json())
        self.assertTrue(second.get_json().get('duplicate'))
        self.assertEqual(second.get_json()['id'], first.get_json()['id'])
        different = dict(payload, activity_content='WhatsApp 确认包装方式')
        third = self.client.post(f'/api/customers/{customer_id}/follow_history', json=different)
        self.assertEqual(third.status_code, 200, third.get_json())
        self.assertFalse(third.get_json().get('duplicate', False))
        self.assertNotEqual(third.get_json()['id'], first.get_json()['id'])
        conn = self.db_conn()
        try:
            if db.postgres_mode():
                rows = conn.execute(
                    '''SELECT e.source_reference FROM trosa.timeline_events e
                         JOIN trosa.legacy_row_refs lr ON lr.target_id=e.id
                        WHERE lr.organization_id=trosa.compat_org_id()
                          AND lr.legacy_user_id=trosa.compat_current_user()
                          AND lr.table_name='follow_up_logs' AND lr.legacy_id=?''',
                    (first.get_json()['id'],)).fetchone()
            else:
                rows = conn.execute(
                    'SELECT source_reference FROM follow_up_logs WHERE id=?',
                    (first.get_json()['id'],)).fetchone()
            self.assertEqual(rows[0] if rows else None, '')
        finally:
            conn.close()

    # ---- explicit task completion contract ----

    def task_done(self, task_id, user='hamid'):
        conn = self.db_conn(user)
        try:
            row = conn.execute('SELECT is_done FROM reminders WHERE id=?', (task_id,)).fetchone()
            return int(row[0]) if row else None
        finally:
            conn.close()

    def communication_count(self, customer_id, user='hamid'):
        conn = self.db_conn(user)
        try:
            return conn.execute(
                'SELECT count(*) FROM follow_up_logs WHERE customer_id=? AND COALESCE(is_deleted,0)=0',
                (customer_id,)).fetchone()[0]
        finally:
            conn.close()

    def test_customer_tasks_advertises_explicit_completion_contract(self):
        self.login()
        customer_id = self.create_customer()
        response = self.client.get(f'/api/customers/{customer_id}/tasks')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json().get('task_completion_contract'), 'explicit-v1')
        self.assertEqual(response.get_json().get('inbox_assign_contract'), 'single-evidence-v1')

    def test_explicit_completion_only_completes_selected_same_day_task(self):
        self.login()
        customer_id = self.create_customer()
        conn = self.db_conn()
        try:
            conn.execute('DROP INDEX IF EXISTS idx_reminders_one_open_follow_up_per_day')
            conn.commit()
        finally:
            conn.close()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_b = self.insert_reminder(customer_id, '待办 B', '2026-04-02')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '记录 A 的沟通',
                'direction': 'outbound',
                'follow_date': '2026-04-02',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
                'idempotency_key': 'explicit-same-day',
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        self.assertEqual(body['completed_task']['id'], task_a)
        self.assertEqual(body['completed_task']['title'], '待办 A')
        self.assertEqual(self.task_done(task_a), 1)
        self.assertEqual(self.task_done(task_b), 0)
        self.assertEqual(self.communication_count(customer_id), 1)

    def test_explicit_completion_targets_opened_task_even_when_another_is_later_due(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '较早到期的 A', '2026-04-01')
        task_b = self.insert_reminder(customer_id, '较晚到期的 B', '2026-04-03')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '从 A 打开后记录',
                'direction': 'outbound',
                'follow_date': '2026-04-04',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        self.assertEqual(body['completed_task']['id'], task_a)
        self.assertEqual(self.task_done(task_a), 1)
        self.assertEqual(self.task_done(task_b), 0)
        undo = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.task_done(task_a), 0)
        self.assertEqual(self.task_done(task_b), 0)
        self.assertEqual(self.communication_count(customer_id), 0)

    def test_record_only_communication_leaves_due_tasks_open(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '仅记录沟通',
                'direction': 'outbound',
                'follow_date': '2026-04-02',
                'source': 'desktop_quick_capture',
                'complete_task_id': None,
                'idempotency_key': 'record-only-1',
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        self.assertIsNone(body['completed_task'])
        self.assertEqual(self.task_done(task_a), 0)
        self.assertEqual(self.communication_count(customer_id), 1)
        undo = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_done(task_a), 0)

    def test_explicit_completion_rejects_foreign_or_invalid_task_without_side_effects(self):
        self.login()
        customer_one = self.create_customer('客户一')
        task_a = self.insert_reminder(customer_one, '客户一的待办', '2026-04-02')
        customer_two = self.create_customer('客户二')
        foreign = self.client.post(
            f'/api/customers/{customer_two}/follow_history',
            json={
                'activity_content': '跨客户提交',
                'direction': 'outbound',
                'follow_date': '2026-04-02',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
                'idempotency_key': 'foreign-task-1',
            },
        )
        self.assertEqual(foreign.status_code, 409, foreign.get_json())
        self.assertEqual(foreign.get_json().get('code'), 'task_conflict')
        self.assertEqual(self.communication_count(customer_two), 0)
        self.assertEqual(self.communication_count(customer_one), 0)
        self.assertEqual(self.task_done(task_a), 0)
        for bad in (0, -3, True, 'abc', 1.5):
            response = self.client.post(
                f'/api/customers/{customer_one}/follow_history',
                json={
                    'activity_content': '非法编号',
                    'direction': 'outbound',
                    'follow_date': '2026-04-02',
                    'source': 'desktop_quick_capture',
                    'complete_task_id': bad,
                    'idempotency_key': f'bad-task-{bad}',
                },
            )
            self.assertEqual(response.status_code, 400, (bad, response.get_json()))
        self.assertEqual(self.communication_count(customer_one), 0)
        self.assertEqual(self.task_done(task_a), 0)

    def test_explicit_completion_conflict_when_task_completed_by_someone_else(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_b = self.insert_reminder(customer_id, '待办 B', '2026-04-03')
        completed = self.client.put(
            f'/api/reminders/{task_a}',
            json={'activity_content': '他人已完成 A', 'direction': 'outbound'},
        )
        self.assertEqual(completed.status_code, 200, completed.get_json())
        before_logs = self.communication_count(customer_id)
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '再次从 A 打开后记录',
                'direction': 'outbound',
                'follow_date': '2026-04-04',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
                'idempotency_key': 'completed-elsewhere-1',
            },
        )
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'task_conflict')
        self.assertEqual(self.communication_count(customer_id), before_logs)
        self.assertEqual(self.task_done(task_a), 1)
        self.assertEqual(self.task_done(task_b), 0)

    def test_explicit_completion_follows_rescheduled_task_identity(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-01')
        task_b = self.insert_reminder(customer_id, '待办 B', '2026-04-03')
        moved = self.client.post(
            f'/api/reminders/{task_a}/reschedule',
            json={'remind_date': '2026-04-05', 'customer_id': customer_id},
        )
        self.assertEqual(moved.status_code, 200, moved.get_json())
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': 'A 改期后仍完成 A',
                'direction': 'outbound',
                'follow_date': '2026-04-04',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
                'idempotency_key': 'rescheduled-task-1',
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        completed = response.get_json()['completed_task']
        self.assertEqual(completed['id'], task_a)
        self.assertEqual(str(completed['remind_date'])[:10], '2026-04-05')
        self.assertEqual(self.task_done(task_a), 1)
        self.assertEqual(self.task_done(task_b), 0)

    def test_explicit_completion_replay_keeps_receipt_and_undo_without_duplicates(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_b = self.insert_reminder(customer_id, '待办 B', '2026-04-03')
        payload = {
            'activity_content': '显式完成 A 并安排下一步',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'complete_task_id': task_a,
            'next_task': '下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'explicit-replay-1',
        }
        first = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(first.status_code, 200, first.get_json())
        first_body = first.get_json()
        self.assertEqual(first_body['completed_task']['id'], task_a)
        self.assertTrue(first_body.get('undo_token'))
        self.assertTrue(first_body.get('task_id'))
        retry = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(retry.status_code, 200, retry.get_json())
        retry_body = retry.get_json()
        self.assertTrue(retry_body.get('duplicate'))
        self.assertEqual(retry_body['id'], first_body['id'])
        self.assertEqual(retry_body['completed_task']['id'], task_a)
        self.assertEqual(retry_body['undo_token'], first_body['undo_token'])
        self.assertIsNone(retry_body.get('task_id'))
        self.assertEqual(self.communication_count(customer_id), 1)
        conn = self.db_conn()
        try:
            task_count = conn.execute(
                'SELECT count(*) FROM reminders WHERE customer_id=?', (customer_id,)).fetchone()[0]
            next_row = conn.execute(
                "SELECT id FROM reminders WHERE customer_id=? AND title='下一步 C'", (customer_id,)).fetchone()
        finally:
            conn.close()
        self.assertEqual(task_count, 3)
        self.assertTrue(next_row)
        self.assertEqual(self.task_done(task_a), 1)
        self.assertEqual(self.task_done(task_b), 0)
        undo = self.client.post(f"/api/undo/{retry_body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_done(task_a), 0)
        self.assertEqual(self.task_done(task_b), 0)
        conn = self.db_conn()
        try:
            remaining = conn.execute(
                'SELECT count(*) FROM reminders WHERE customer_id=?', (customer_id,)).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(remaining, 2)

    def test_record_only_replay_keeps_receipt_and_undo_without_duplicates(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        payload = {
            'activity_content': '仅记录并重试',
            'direction': 'outbound',
            'follow_date': '2026-04-02',
            'source': 'desktop_quick_capture',
            'complete_task_id': None,
            'idempotency_key': 'record-only-replay-1',
        }
        first = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(first.status_code, 200, first.get_json())
        first_body = first.get_json()
        self.assertIsNone(first_body['completed_task'])
        self.assertTrue(first_body.get('undo_token'))
        retry = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(retry.status_code, 200, retry.get_json())
        retry_body = retry.get_json()
        self.assertTrue(retry_body.get('duplicate'))
        self.assertIsNone(retry_body['completed_task'])
        self.assertEqual(retry_body['undo_token'], first_body['undo_token'])
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.task_done(task_a), 0)
        undo = self.client.post(f"/api/undo/{retry_body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_done(task_a), 0)

    def test_explicit_record_only_rejects_same_day_task_conflict_without_side_effects(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_d = self.insert_reminder(customer_id, '同日 D', '2026-04-10')
        payload = {
            'activity_content': '仅记录并想建 C',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'complete_task_id': None,
            'next_task': '下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'same-day-conflict-record-only',
        }
        response = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'task_conflict')
        self.assertIn('同日 D', response.get_json().get('error'))
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_done(task_a), 0)
        self.assertEqual(self.task_done(task_d), 0)
        conn = self.db_conn()
        try:
            rows = [dict(row) for row in conn.execute(
                'SELECT id, title, content FROM reminders WHERE customer_id=? ORDER BY id',
                (customer_id,)).fetchall()]
        finally:
            conn.close()
        self.assertEqual([row['id'] for row in rows], [task_a, task_d])
        self.assertEqual(rows[1]['title'], '同日 D')
        retry = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(retry.status_code, 409, retry.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)

    def test_explicit_completion_rejects_same_day_next_task_and_keeps_target_open(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        task_d = self.insert_reminder(customer_id, '同日 D', '2026-04-10')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '完成 A 并想建同日 C',
                'direction': 'outbound',
                'follow_date': '2026-04-04',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
                'next_task': '下一步 C',
                'next_follow_up': '2026-04-10',
                'idempotency_key': 'same-day-conflict-explicit',
            },
        )
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'task_conflict')
        self.assertIn('同日 D', response.get_json().get('error'))
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.task_done(task_a), 0)
        self.assertEqual(self.task_done(task_d), 0)
        conn = self.db_conn()
        try:
            rows = [dict(row) for row in conn.execute(
                'SELECT id, title FROM reminders WHERE customer_id=? ORDER BY id',
                (customer_id,)).fetchall()]
        finally:
            conn.close()
        self.assertEqual([(row['id'], row['title']) for row in rows], [(task_a, '待办 A'), (task_d, '同日 D')])

    def test_explicit_completion_allows_next_task_on_target_same_day(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '完成 A 并在同日建 C',
                'direction': 'outbound',
                'follow_date': '2026-04-04',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_a,
                'next_task': '下一步 C',
                'next_follow_up': '2026-04-02',
                'idempotency_key': 'target-same-day-next-allowed',
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(response.get_json()['completed_task']['id'], task_a)
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.task_done(task_a), 1)
        conn = self.db_conn()
        try:
            open_rows = [dict(row) for row in conn.execute(
                'SELECT id, title, remind_date FROM reminders WHERE customer_id=? AND is_done=0',
                (customer_id,)).fetchall()]
        finally:
            conn.close()
        self.assertEqual(len(open_rows), 1)
        self.assertEqual(open_rows[0]['title'], '下一步 C')
        self.assertEqual(str(open_rows[0]['remind_date'])[:10], '2026-04-02')

    def test_legacy_call_still_merges_into_existing_same_day_task(self):
        self.login()
        customer_id = self.create_customer()
        task_d = self.insert_reminder(customer_id, '同日 D', '2026-04-10')
        payload = {
            'activity_content': '旧客户端安排下一步',
            'direction': 'outbound',
            'follow_date': '2026-04-04',
            'source': 'desktop_quick_capture',
            'next_task': '下一步 C',
            'next_follow_up': '2026-04-10',
            'idempotency_key': 'legacy-same-day-merge',
        }
        self.assertNotIn('complete_task_id', payload)
        response = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(self.communication_count(customer_id), 1)
        conn = self.db_conn()
        try:
            rows = [dict(row) for row in conn.execute(
                'SELECT id, title, is_done FROM reminders WHERE customer_id=? ORDER BY id',
                (customer_id,)).fetchall()]
        finally:
            conn.close()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['id'], task_d)
        self.assertEqual(rows[0]['is_done'], 0)
        self.assertIn('同日 D', rows[0]['title'])
        self.assertIn('下一步 C', rows[0]['title'])

    def test_explicit_completion_respects_member_scope(self):
        self.login('hamid')
        customer_hamid = self.create_customer('Hamid 的客户')
        task_hamid = self.insert_reminder(customer_hamid, 'Hamid 的待办', '2026-04-02')
        self.client.post('/api/auth/logout')
        self.login('amy')
        customer_amy = self.create_customer('Amy 的客户')
        response = self.client.post(
            f'/api/customers/{customer_amy}/follow_history',
            json={
                'activity_content': '成员越权尝试',
                'direction': 'outbound',
                'follow_date': '2026-04-02',
                'source': 'desktop_quick_capture',
                'complete_task_id': task_hamid,
                'idempotency_key': 'member-scope-1',
            },
        )
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'task_conflict')
        self.assertEqual(self.communication_count(customer_amy, 'amy'), 0)
        self.assertEqual(self.task_done(task_hamid, 'hamid'), 0)

    # ---- single-evidence inbox assignment contract ----

    def inbox_row(self, item_id):
        conn = self.db_conn()
        try:
            row = conn.execute(
                'SELECT status, customer_id FROM inbox_items WHERE id=?', (item_id,)
            ).fetchone()
            return (row['status'], row['customer_id']) if row else None
        finally:
            conn.close()

    def single_evidence_payload(self, item_id, **overrides):
        payload = {
            'activity_content': '记录这封客户回复',
            'direction': 'inbound',
            'follow_date': '2026-04-02',
            'source': 'inbox',
            'inbox_item_id': item_id,
            'complete_task_id': None,
            'inbox_assign_contract': 'single-evidence-v1',
        }
        payload.update(overrides)
        return payload

    def test_single_evidence_inbox_rejects_sibling_open_evidence_without_side_effects(self):
        self.login()
        customer_id = self.create_customer()
        first = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:shared', '第一封客户回复', 'reply-shared-1',
            customer_id=customer_id)
        sibling = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:shared', '同步线程写入的第二封', 'reply-shared-2',
            customer_id=customer_id)
        payload = self.single_evidence_payload(
            first, idempotency_key='single-evidence-conflict-1')
        response = self.client.post(f'/api/customers/{customer_id}/follow_history', json=payload)
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'inbox_evidence_changed')
        self.assertEqual(response.get_json().get('error'), '这封信已有新的相关证据，未写入')
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(first), ('open', customer_id))
        self.assertEqual(self.inbox_row(sibling), ('open', customer_id))

        retried = self.client.post(f'/api/customers/{customer_id}/follow_history', json={
            **payload, 'complete_task_id': '', 'idempotency_key': 'single-evidence-conflict-2'})
        self.assertEqual(retried.status_code, 409, retried.get_json())
        self.assertEqual(retried.get_json().get('code'), 'inbox_evidence_changed')
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(first), ('open', customer_id))
        self.assertEqual(self.inbox_row(sibling), ('open', customer_id))

    def test_single_evidence_inbox_rolls_back_capture_assignment_on_conflict(self):
        self.login()
        customer_id = self.create_customer()
        capture = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:shared', '待归属邮件一', 'capture-shared-1')
        sibling = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:shared', '待归属邮件二', 'capture-shared-2')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json=self.single_evidence_payload(
                capture, idempotency_key='single-evidence-capture-conflict'),
        )
        self.assertEqual(response.status_code, 409, response.get_json())
        self.assertEqual(response.get_json().get('code'), 'inbox_evidence_changed')
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(capture), ('open', None))
        self.assertEqual(self.inbox_row(sibling), ('open', None))

    def test_single_evidence_inbox_closes_only_target_and_undo_reopens(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        item = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:single', '唯一客户回复', 'reply-single-1',
            customer_id=customer_id)
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json=self.single_evidence_payload(
                item, idempotency_key='single-evidence-success-1'),
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        self.assertEqual(body['resolved_inbox_item_id'], item)
        self.assertIsNone(body['completed_task'])
        self.assertTrue(body['undo_token'])
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.inbox_row(item), ('resolved', customer_id))
        self.assertEqual(self.task_done(task_a), 0)

        undo = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', customer_id))
        self.assertEqual(self.task_done(task_a), 0)

    def test_single_evidence_inbox_assigns_capture_and_undo_restores_unassigned(self):
        self.login()
        customer_id = self.create_customer()
        capture = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:single', '唯一待归属邮件', 'capture-single-1')
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json=self.single_evidence_payload(
                capture, idempotency_key='single-evidence-capture-1'),
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        self.assertEqual(body['resolved_inbox_item_id'], capture)
        self.assertEqual(self.inbox_row(capture), ('resolved', customer_id))
        undo = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.inbox_row(capture), ('open', None))
        self.assertEqual(self.communication_count(customer_id), 0)

    def test_legacy_inbox_record_without_contract_still_closes_question_group(self):
        self.login()
        customer_id = self.create_customer()
        first = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:legacy', '旧调用第一封', 'reply-legacy-1',
            customer_id=customer_id)
        sibling = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:legacy', '旧调用第二封', 'reply-legacy-2',
            customer_id=customer_id)
        response = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '旧客户端记录回复',
                'direction': 'inbound',
                'follow_date': '2026-04-02',
                'source': 'inbox',
                'inbox_item_id': first,
                'complete_task_id': None,
                'idempotency_key': 'legacy-inbox-group-1',
            },
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.inbox_row(first), ('resolved', customer_id))
        self.assertEqual(self.inbox_row(sibling), ('resolved', customer_id))

    def test_inbox_assign_contract_only_guards_explicit_record_only(self):
        self.login()
        customer_id = self.create_customer()
        task_a = self.insert_reminder(customer_id, '待办 A', '2026-04-02')
        explicit_first = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:explicit', '显式完成第一封', 'reply-explicit-1',
            customer_id=customer_id)
        explicit_sibling = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:explicit', '显式完成第二封', 'reply-explicit-2',
            customer_id=customer_id)
        explicit = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json=self.single_evidence_payload(
                explicit_first, complete_task_id=task_a,
                idempotency_key='contract-not-record-only-1'),
        )
        self.assertEqual(explicit.status_code, 200, explicit.get_json())
        self.assertEqual(explicit.get_json()['completed_task']['id'], task_a)
        self.assertEqual(self.inbox_row(explicit_first), ('resolved', customer_id))
        self.assertEqual(self.inbox_row(explicit_sibling), ('resolved', customer_id))

        legacy_first = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:absent', '未传字段第一封', 'reply-absent-1',
            customer_id=customer_id)
        legacy_sibling = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:absent', '未传字段第二封', 'reply-absent-2',
            customer_id=customer_id)
        legacy = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json={
                'activity_content': '未传 complete_task_id 的旧调用',
                'direction': 'inbound',
                'follow_date': '2026-04-02',
                'source': 'inbox',
                'inbox_item_id': legacy_first,
                'inbox_assign_contract': 'single-evidence-v1',
                'idempotency_key': 'contract-legacy-call-1',
            },
        )
        self.assertEqual(legacy.status_code, 200, legacy.get_json())
        self.assertEqual(self.inbox_row(legacy_first), ('resolved', customer_id))
        self.assertEqual(self.inbox_row(legacy_sibling), ('resolved', customer_id))

    def test_inbox_assign_contract_rejects_invalid_values(self):
        self.login()
        customer_id = self.create_customer()
        item = self.insert_inbox_item(
            'customer_reply', 'reply', 'reply:invalid', '非法契约测试', 'reply-invalid-1',
            customer_id=customer_id)
        for index, bad in enumerate(('v2', 'single-evidence-v2', 1, True, ['single-evidence-v1'])):
            response = self.client.post(
                f'/api/customers/{customer_id}/follow_history',
                json=self.single_evidence_payload(
                    item, inbox_assign_contract=bad,
                    idempotency_key=f'invalid-contract-{index}'),
            )
            self.assertEqual(response.status_code, 400, (bad, response.get_json()))
            self.assertEqual(self.communication_count(customer_id), 0)
            self.assertEqual(self.inbox_row(item), ('open', customer_id))

        empty = self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json=self.single_evidence_payload(
                item, inbox_assign_contract='',
                idempotency_key='empty-contract-1'),
        )
        self.assertEqual(empty.status_code, 200, empty.get_json())
        self.assertEqual(self.inbox_row(item), ('resolved', customer_id))

    # ---- undo manual attribution: identity facts and Gmail state ----

    def gmail_capture_content(self, sender_email='ana@acrilicos.example',
                              thread_id='thread-identity-1', message_id='msg-identity-1'):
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
            row = conn.execute(
                'SELECT * FROM gmail_message_states WHERE provider_message_id=?', (message_id,)
            ).fetchone()
            return dict(row)
        finally:
            conn.close()

    def gmail_state_row(self, message_id):
        conn = self.db_conn()
        try:
            row = conn.execute(
                'SELECT * FROM gmail_message_states WHERE provider_message_id=?', (message_id,)
            ).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def identity_facts(self):
        conn = self.db_conn()
        try:
            return [dict(row) for row in conn.execute(
                'SELECT * FROM identity_link_facts ORDER BY identifier_type, identifier_value, id'
            ).fetchall()]
        finally:
            conn.close()

    def attribute_capture(self, customer_id, item_id, key):
        return self.client.post(
            f'/api/customers/{customer_id}/follow_history',
            json=self.single_evidence_payload(
                item_id, activity_content='人工归属记录', idempotency_key=key),
        )

    def test_undo_manual_capture_revokes_new_identity_facts_and_gmail_state(self):
        self.login()
        customer_id = self.create_customer('归属客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:undo-1',
            self.gmail_capture_content(), 'gmail-undo-1')
        before_state = self.insert_gmail_state(
            'msg-identity-1', 'thread-identity-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_id, item, 'undo-identity-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        body = response.get_json()
        facts = self.identity_facts()
        self.assertEqual(
            {(row['identifier_type'], row['identifier_value']) for row in facts},
            {('email', 'ana@acrilicos.example'), ('domain', 'acrilicos.example'),
             ('thread', 'thread-identity-1')})
        self.assertTrue(all(not (row['revoked_at'] or '') for row in facts))
        self.assertTrue(all(int(row['customer_id']) == customer_id for row in facts))
        after_state = self.gmail_state_row('msg-identity-1')
        self.assertEqual(after_state['match_status'], 'matched')
        self.assertEqual(int(after_state['customer_id']), customer_id)
        self.assertTrue(after_state['activity_id'])
        self.assertEqual(int(after_state['inbox_item_id']), item)

        undo = self.client.post(f"/api/undo/{body['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))
        facts = self.identity_facts()
        self.assertEqual(len(facts), 3)
        self.assertTrue(all((row['revoked_at'] or '') for row in facts))
        self.assertEqual(self.gmail_state_row('msg-identity-1'), before_state)

        # 撤销后同邮箱、同域名、同线程的新来信都不再自动归到 A。
        same_email = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:undo-2',
            self.gmail_capture_content(thread_id='thread-identity-2', message_id='msg-identity-2'),
            'gmail-undo-2')
        same_domain = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:undo-3',
            self.gmail_capture_content(
                sender_email='other@acrilicos.example',
                thread_id='thread-identity-3', message_id='msg-identity-3'),
            'gmail-undo-3')
        same_thread = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:undo-4',
            self.gmail_capture_content(
                sender_email='stranger@other.example',
                thread_id='thread-identity-1', message_id='msg-identity-4'),
            'gmail-undo-4')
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
        self.assertEqual(self.gmail_state_row('msg-identity-1'), before_state)

    def test_undo_manual_capture_restores_preexisting_fact_and_keeps_reconfirmed(self):
        self.login()
        customer_a = self.create_customer('归属客户 A')
        customer_b = self.create_customer('原有客户 B')
        conn = self.db_conn()
        try:
            conn.execute(
                '''INSERT INTO identity_link_facts
                   (identifier_type, identifier_value, customer_id, origin, method, resolution,
                    source_inbox_item_id, revoked_at, created_by, created_at)
                   VALUES ('email', 'ana@acrilicos.example', ?, 'human_confirmed',
                           'confirmed_email', '原有归属', 321, '', 'original-user',
                           '2026-08-01 09:00:00')''',
                (customer_b,))
            conn.commit()
        finally:
            conn.close()
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:pre-1',
            self.gmail_capture_content(thread_id='thread-pre-1', message_id='msg-pre-1'),
            'gmail-pre-1')
        self.insert_gmail_state('msg-pre-1', 'thread-pre-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_a, item, 'undo-identity-pre-1')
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
                resolution='另一个操作再次确认', source_inbox_item_id=777, created_by='other-user')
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
        self.assertEqual(int(email_fact['source_inbox_item_id']), 321)
        self.assertEqual(email_fact['created_by'], 'original-user')
        self.assertEqual(email_fact['created_at'], '2026-08-01 09:00:00')
        self.assertEqual(email_fact['revoked_at'] or '', '')
        self.assertTrue(facts['thread']['revoked_at'])
        domain_fact = facts['domain']
        self.assertEqual(int(domain_fact['customer_id']), customer_a)
        self.assertEqual(domain_fact['method'], 'confirmed_domain')
        self.assertEqual(domain_fact['resolution'], '另一个操作再次确认')
        self.assertEqual(int(domain_fact['source_inbox_item_id']), 777)
        self.assertEqual(domain_fact['created_by'], 'other-user')
        self.assertEqual(domain_fact['revoked_at'] or '', '')
        conn = self.db_conn()
        try:
            active_email = self.module.identity_link.active_facts_for_identifier(
                conn, 'email', 'ana@acrilicos.example')
        finally:
            conn.close()
        self.assertEqual([int(row['customer_id']) for row in active_email], [customer_b])
        self.assertEqual(self.communication_count(customer_a), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

    def test_undo_assign_inbox_customer_revokes_facts_without_touching_gmail_state(self):
        self.login()
        customer_id = self.create_customer('一键归属客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:assign-1',
            self.gmail_capture_content(thread_id='thread-assign-1', message_id='msg-assign-1'),
            'gmail-assign-1')
        before_state = self.insert_gmail_state(
            'msg-assign-1', 'thread-assign-1', 'ana@acrilicos.example')
        db.set_db_user('hamid')
        with self.module.app.test_request_context('/api/test'):
            result = self.module.assign_customer_inbox_item(item, customer_id)
        self.assertTrue(result.get('undo_token'))
        facts = self.identity_facts()
        self.assertEqual(len(facts), 3)
        self.assertTrue(all(not (row['revoked_at'] or '') for row in facts))
        self.assertEqual(self.gmail_state_row('msg-assign-1'), before_state)
        undo = self.client.post(f"/api/undo/{result['undo_token']}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        facts = self.identity_facts()
        self.assertEqual(len(facts), 3)
        self.assertTrue(all((row['revoked_at'] or '') for row in facts))
        self.assertEqual(self.inbox_row(item), ('open', None))
        self.assertEqual(self.gmail_state_row('msg-assign-1'), before_state)

    def test_undo_failure_rolls_back_and_repeat_undo_is_noop(self):
        self.login()
        customer_id = self.create_customer('回滚客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:rollback-1',
            self.gmail_capture_content(thread_id='thread-rollback-1', message_id='msg-rollback-1'),
            'gmail-rollback-1')
        before_state = self.insert_gmail_state(
            'msg-rollback-1', 'thread-rollback-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_id, item, 'undo-rollback-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        token = response.get_json()['undo_token']
        facts_before = self.identity_facts()
        state_after = self.gmail_state_row('msg-rollback-1')
        self.assertEqual(state_after['match_status'], 'matched')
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
        self.assertEqual(self.gmail_state_row('msg-rollback-1'), state_after)
        self.assertEqual(self.communication_count(customer_id), 1)
        self.assertEqual(self.inbox_row(item), ('resolved', customer_id))

        undo = self.client.post(f"/api/undo/{token}")
        self.assertEqual(undo.status_code, 200, undo.get_json())
        facts_after = self.identity_facts()
        self.assertTrue(all((row['revoked_at'] or '') for row in facts_after))
        self.assertEqual(self.gmail_state_row('msg-rollback-1'), before_state)
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

        repeat = self.client.post(f"/api/undo/{token}")
        self.assertEqual(repeat.status_code, 404)
        self.assertEqual(self.identity_facts(), facts_after)
        self.assertEqual(self.gmail_state_row('msg-rollback-1'), before_state)
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item), ('open', None))

    def test_concurrent_same_undo_token_succeeds_once_with_sqlite_write_lock(self):
        self.login()
        customer_id = self.create_customer('并发撤销客户 A')
        item = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:concurrent-undo-1',
            self.gmail_capture_content(thread_id='thread-concurrent-1', message_id='msg-concurrent-1'),
            'gmail-concurrent-1')
        self.insert_gmail_state('msg-concurrent-1', 'thread-concurrent-1', 'ana@acrilicos.example')
        response = self.attribute_capture(customer_id, item, 'undo-concurrent-1')
        self.assertEqual(response.status_code, 200, response.get_json())
        token = response.get_json()['undo_token']

        holder = sqlite3.connect(os.path.join(db.DB_DIR, 'hamid.db'), timeout=30.0)
        holder.execute('BEGIN IMMEDIATE')
        result = {}

        def undo_while_locked():
            client = self.module.app.test_client()
            self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
            result['response'] = client.post(f'/api/undo/{token}')

        waiter = threading.Thread(target=undo_while_locked)
        waiter.start()
        time.sleep(0.4)
        self.assertTrue(waiter.is_alive(), 'undo must wait for the SQLite write lock before reading')
        holder.rollback()
        holder.close()
        waiter.join(timeout=30)
        self.assertFalse(waiter.is_alive())
        self.assertEqual(result['response'].status_code, 200, result['response'].get_json())
        self.assertTrue(all(row['revoked_at'] for row in self.identity_facts()))

        item2 = self.insert_inbox_item(
            'gmail_capture', 'identity', 'identity:concurrent-undo-2',
            self.gmail_capture_content(thread_id='thread-concurrent-2', message_id='msg-concurrent-2'),
            'gmail-concurrent-2')
        self.insert_gmail_state('msg-concurrent-2', 'thread-concurrent-2', 'ana@acrilicos.example')
        response2 = self.attribute_capture(customer_id, item2, 'undo-concurrent-2')
        self.assertEqual(response2.status_code, 200, response2.get_json())
        token2 = response2.get_json()['undo_token']

        barrier = threading.Barrier(2)
        outcomes = [None, None]

        def concurrent_undo(index):
            client = self.module.app.test_client()
            self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
            barrier.wait(timeout=10)
            undo = client.post(f'/api/undo/{token2}')
            outcomes[index] = (undo.status_code, undo.get_json())

        threads = [threading.Thread(target=concurrent_undo, args=(index,)) for index in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        statuses = sorted(status for status, _ in outcomes)
        self.assertEqual(statuses, [200, 404], outcomes)
        self.assertEqual(self.communication_count(customer_id), 0)
        self.assertEqual(self.inbox_row(item2), ('open', None))
        self.assertTrue(all(row['revoked_at'] for row in self.identity_facts()))

    # ---- customer file uploads ----

    def _upload(self, customer_id, files, category=''):
        data = {'files': files}
        if category:
            data['category'] = category
        return self.client.post(
            f'/api/customers/{customer_id}/files', data=data, content_type='multipart/form-data')

    def test_identical_upload_reuses_existing_file_and_keeps_order(self):
        self.login()
        customer_id = self.create_customer()
        png = b'\x89PNG\r\n\x1a\n' + b'desktop-capture' * 20
        first = self._upload(customer_id, [(io.BytesIO(png), '记录截图.png')], category='沟通截图')
        self.assertEqual(first.status_code, 200, first.get_json())
        first_record = first.get_json()['created'][0]
        self.assertFalse(first_record.get('duplicate'))
        file_id = first_record['id']

        second = self._upload(customer_id, [(io.BytesIO(png), '再次上传.png')], category='沟通截图')
        self.assertEqual(second.status_code, 200, second.get_json())
        second_record = second.get_json()['created'][0]
        self.assertEqual(second_record['id'], file_id)
        self.assertTrue(second_record.get('duplicate'))

        new_bytes = b'%PDF-1.4\n' + b'new-doc' * 20
        mixed = self._upload(customer_id, [
            (io.BytesIO(new_bytes), '新文件.pdf'),
            (io.BytesIO(png), '重复截图.png'),
        ], category='沟通截图')
        self.assertEqual(mixed.status_code, 200, mixed.get_json())
        created = mixed.get_json()['created']
        self.assertEqual([item['name'] for item in created], ['新文件.pdf', '记录截图.png'])
        self.assertFalse(created[0].get('duplicate'))
        self.assertEqual(created[1]['id'], file_id)
        self.assertTrue(created[1].get('duplicate'))

        listed = self.client.get(f'/api/customers/{customer_id}/files').get_json()['files']
        self.assertEqual(len(listed), 2)
        stored_path = os.path.join(
            self.tempdir.name, 'uploads', 'customer_files', str(customer_id))
        self.assertEqual(len(os.listdir(stored_path)), 2)

    def test_failed_upload_removes_the_saved_binary(self):
        self.login()
        customer_id = self.create_customer()
        payload = b'%PDF-1.4\n' + b'will-fail' * 20
        with mock.patch.object(self.module, '_find_customer_file_by_sha',
                               side_effect=RuntimeError('simulated lookup failure')):
            response = self._upload(customer_id, [(io.BytesIO(payload), '失败.pdf')])
        self.assertEqual(response.status_code, 500)
        stored_path = os.path.join(
            self.tempdir.name, 'uploads', 'customer_files', str(customer_id))
        self.assertFalse(os.path.exists(stored_path) and os.listdir(stored_path))
        listed = self.client.get(f'/api/customers/{customer_id}/files').get_json()['files']
        self.assertEqual(listed, [])

    # ---- Gmail OAuth desktop handoff ----

    def _start_gmail_authorize(self, desktop=False):
        url = '/api/integrations/gmail/authorize' + ('?desktop=1' if desktop else '')
        with mock.patch.object(self.module, 'build_authorization_url',
                               return_value='https://accounts.google.test/o/oauth2/auth'):
            return self.client.get(url)

    def _oauth_state(self):
        with self.client.session_transaction() as sess:
            return (sess.get('gmail_oauth_state') or {}).get('value')

    def test_gmail_authorize_logged_out_browser_gets_readable_landing(self):
        response = self.client.get('/api/integrations/gmail/authorize?desktop=1',
                                   headers={'Accept': 'text/html'})
        self.assertEqual(response.status_code, 302)
        location = response.headers['Location']
        self.assertIn('gmail=login_required', location)
        self.assertIn('desktop=1', location)
        api = self.client.get('/api/integrations/gmail/authorize',
                              headers={'Accept': 'application/json'})
        self.assertEqual(api.status_code, 401)
        self.assertTrue(api.get_json()['login_required'])

    def test_gmail_oauth_callback_desktop_returns_deep_link(self):
        self.login()
        started = self._start_gmail_authorize(desktop=True)
        self.assertEqual(started.status_code, 302)
        state = self._oauth_state()
        self.assertTrue(state)
        with mock.patch.object(self.module, 'complete_oauth_authorization') as complete, \
                mock.patch.object(self.module, 'start_gmail_sync') as start_sync, \
                mock.patch.object(self.module, 'log_operation') as operation:
            callback = self.client.get(
                f'/api/integrations/gmail/oauth/callback?state={state}&code=code-123')
        self.assertEqual(callback.status_code, 302)
        self.assertEqual(callback.headers['Location'], 'trosa://auth-complete?gmail=connected')
        complete.assert_called_once_with('hamid', 'code-123')
        start_sync.assert_called_once_with('hamid', reason='oauth_connect')
        operation.assert_called_once()
        self.assertIsNone(self._oauth_state())

    def test_gmail_oauth_callback_web_keeps_spa_redirect_and_handles_denied_and_failure(self):
        self.login()
        self._start_gmail_authorize(desktop=False)
        state = self._oauth_state()
        with mock.patch.object(self.module, 'complete_oauth_authorization'), \
                mock.patch.object(self.module, 'start_gmail_sync'):
            web = self.client.get(
                f'/api/integrations/gmail/oauth/callback?state={state}&code=abc')
        self.assertEqual(web.status_code, 302)
        self.assertIn('gmail=connected', web.headers['Location'])
        self.assertNotIn('trosa://', web.headers['Location'])

        self._start_gmail_authorize(desktop=True)
        state = self._oauth_state()
        with mock.patch.object(self.module, 'complete_oauth_authorization') as complete, \
                mock.patch.object(self.module, 'start_gmail_sync'):
            denied = self.client.get(
                f'/api/integrations/gmail/oauth/callback?state={state}&error=access_denied')
        self.assertEqual(denied.headers['Location'], 'trosa://auth-complete?gmail=denied')
        complete.assert_not_called()

        self._start_gmail_authorize(desktop=True)
        state = self._oauth_state()
        with mock.patch.object(self.module, 'complete_oauth_authorization',
                               side_effect=self.module.GmailSyncError('token exchange failed')), \
                mock.patch.object(self.module, 'start_gmail_sync'):
            failed = self.client.get(
                f'/api/integrations/gmail/oauth/callback?state={state}&code=abc')
        self.assertEqual(failed.headers['Location'], 'trosa://auth-complete?gmail=failed')

    def test_gmail_oauth_callback_invalid_state_and_logged_out_browser(self):
        self.login()
        self._start_gmail_authorize(desktop=True)
        wrong = self.client.get('/api/integrations/gmail/oauth/callback?state=wrong&code=abc')
        self.assertEqual(wrong.headers['Location'], 'trosa://auth-complete?gmail=invalid_state')
        self.assertIsNone(self._oauth_state())

        self._start_gmail_authorize(desktop=True)
        state = self._oauth_state()
        with self.client.session_transaction() as sess:
            sess.pop('user', None)
        logged_out = self.client.get(
            f'/api/integrations/gmail/oauth/callback?state={state}&code=abc')
        self.assertEqual(logged_out.status_code, 302)
        self.assertIn('gmail=login_required', logged_out.headers['Location'])
        self.assertNotIn('trosa://', logged_out.headers['Location'])
        self.assertEqual(self._oauth_state(), state)

        bare = self.client.get('/api/integrations/gmail/oauth/callback?state=unknown&code=abc')
        self.assertIn('gmail=invalid_state', bare.headers['Location'])

    # ---- inbox counts ----

    def test_inbox_counts_matches_full_question_counts_without_building_questions(self):
        self.login()
        self.insert_inbox_item('gmail_capture', 'identity', 'identity:shared', '第一条待归属', 'g:1')
        self.insert_inbox_item('gmail_capture', 'identity', 'identity:shared', '第二条待归属', 'g:2')
        self.insert_inbox_item('customer_reply', 'reply', 'reply:one', '客户回复内容', 'reply:1')
        self.insert_inbox_item(
            'sela_agent_request', 'approval', 'sela:decision',
            '公司：X\n类型：DECISION\n\n选方向', 'sela:decision',
            request_json=json.dumps({
                'kind': 'DECISION',
                'decision': {'question': '选哪个？', 'options': ['A', 'B']},
            }, ensure_ascii=False),
        )
        self.insert_inbox_item(
            'sela_agent_request', 'approval', 'sela:send',
            '公司：X\n类型：SEND_APPROVAL\n\n旧发送审批', 'sela:send',
            request_json=json.dumps({'kind': 'SEND_APPROVAL'}, ensure_ascii=False),
        )
        with self.module._INBOX_CACHE_LOCK:
            self.module._INBOX_CACHE.clear()
        light = self.client.get('/api/inbox/counts').get_json()
        with self.module._INBOX_CACHE_LOCK:
            self.module._INBOX_CACHE.clear()
        full = self.client.get('/api/inbox').get_json()['counts']
        self.assertEqual(light, full)
        self.assertEqual(light['all'], 4)
        self.assertEqual(light['items'], 5)
        self.assertEqual(light['actionable'], 3)
        self.assertEqual(light['capture'], 1)
        self.assertEqual(light['customer_reply'], 1)
        self.assertEqual(light['sela_agent_request'], 2)

    # ---- request client tagging ----

    def test_request_client_tag_overrides_and_defaults(self):
        with self.module.app.test_request_context(
                '/x', headers={'X-Trosa-Client': 'TrosaDesktop/2.0'}):
            self.assertEqual(self.module._request_client_tag(), 'trosadesktop2.0')
        with self.module.app.test_request_context(
                '/x', headers={'User-Agent': 'Mozilla/5.0 Electron/31.0.0'}):
            self.assertEqual(self.module._request_client_tag(), 'desktop')
        with self.module.app.test_request_context(
                '/x', headers={'User-Agent': 'Mozilla/5.0 Chrome/120.0'}):
            self.assertEqual(self.module._request_client_tag(), 'web')

    def test_slow_request_log_includes_client_tag(self):
        clock = itertools.count(0, 1.0)
        with mock.patch.dict(os.environ, {'TRADE_OS_SLOW_REQUEST_LOG_MS': '1000'}), \
                mock.patch.object(self.module.time, 'monotonic', side_effect=lambda: next(clock)):
            with self.assertLogs(self.module.logger, level=logging.WARNING) as captured:
                self.module.logger.warning('sentinel')
                self.client.get('/api/network/ping',
                                headers={'User-Agent': 'TrosaDesktop/2.0 Electron/31'})
        lines = [line for line in captured.output if 'slow request' in line]
        self.assertEqual(len(lines), 1, lines)
        self.assertIn('client=desktop', lines[0])


if __name__ == '__main__':
    unittest.main()
