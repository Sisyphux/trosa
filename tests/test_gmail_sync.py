import base64
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db
from tests import pg_isolation
import gmail_sync
import scheduler


class FakeResponse:
    def __init__(self, payload, status_code=200):
        self.payload = payload
        self.status_code = status_code
        self.ok = status_code < 400

    def json(self):
        return self.payload


def _state_row(conn):
    """(match_status, customer_id, activity_id) of the single stored Gmail message, on either backend."""
    if db.postgres_mode():
        return conn.execute(
            """SELECT r.match_status, ar.legacy_customer_id, r.timeline_event_id
                 FROM trosa.email_message_receipts r
                 LEFT JOIN trosa.account_legacy_refs ar
                   ON ar.account_id=r.account_id AND ar.legacy_user_id=r.legacy_user_id
                WHERE r.legacy_user_id='hamid'""").fetchone()
    return conn.execute('SELECT match_status, customer_id, activity_id FROM gmail_message_states').fetchone()


def _source_channel(conn):
    table = 'trosa.communication_sources' if db.postgres_mode() else 'communication_sources'
    return conn.execute(f'SELECT channel FROM {table}').fetchone()[0]


def _source_fingerprint(conn):
    table = 'trosa.communication_source_items' if db.postgres_mode() else 'communication_source_items'
    return conn.execute(f'SELECT source_fingerprint FROM {table}').fetchone()[0]


def _bounce_event(conn):
    """(email, contact_id, event_type, source, message_id) of the stored bounce, on either backend."""
    if db.postgres_mode():
        return conn.execute(
            """SELECT e.legacy_payload->'recipients'->>0, cl.legacy_contact_id, e.event_type, e.source, e.provider_message_id
                 FROM trosa.email_delivery_events e
                 LEFT JOIN trosa.contact_legacy_refs cl
                   ON cl.contact_method_id=e.contact_method_id AND cl.legacy_user_id='hamid'""").fetchone()
    return conn.execute(
        'SELECT email, contact_id, event_type, source, message_id FROM email_delivery_events').fetchone()


class GmailSyncTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.env = {
            'GMAIL_CLIENT_ID': 'gmail-client',
            'GMAIL_CLIENT_SECRET': 'gmail-secret',
            'GMAIL_REDIRECT_URI': 'https://crm.example.test/api/integrations/gmail/oauth/callback',
            'GMAIL_TOKEN_ENCRYPTION_KEY': 'gmail-test-encryption-secret-at-least-32-chars',
            'GMAIL_SYNC_ENABLED': 'true',
            'GMAIL_INITIAL_MAX_MESSAGES': '20',
            'GMAIL_AI_SUMMARIZE': 'false',
        }
        self.environment = mock.patch.dict(os.environ, self.env, clear=False)
        self.environment.start()
        db.DB_DIR = self.tempdir.name
        pg_isolation.fresh_database()
        db.init_all_dbs()
        conn = pg_isolation.user_conn('hamid')
        try:
            conn.execute("INSERT INTO customers (name, company) VALUES ('Mina', 'Buyer Co.')")
            self.customer_id = pg_isolation.last_id(conn, 'customers')
            conn.execute("""INSERT INTO contacts (customer_id, name, email, is_primary)
                            VALUES (?, 'Mina Buyer', 'buyer@example.com', 1)""", (self.customer_id,))
            self.contact_id = pg_isolation.last_id(conn, 'contacts')
            conn.commit()
        finally:
            conn.close()
        gmail_sync._save_record('hamid', {
            'refresh_token': gmail_sync._encrypt_refresh_token('refresh-token'),
            'email': 'owner@example.com', 'status': 'connected',
        })

    def tearDown(self):
        db.cancel_safety_backup()
        db.DB_DIR = self.original_db_dir
        self.environment.stop()
        self.tempdir.cleanup()

    @staticmethod
    def _raw_message(message_id='gmail-message-1', email='buyer@example.com'):
        text = base64.urlsafe_b64encode('Please confirm the quotation details.'.encode()).decode().rstrip('=')
        return {
            'id': message_id, 'threadId': 'thread-1', 'historyId': '100',
            'internalDate': '1780000000000', 'snippet': 'Please confirm the quotation details.',
            'payload': {
                'mimeType': 'multipart/alternative',
                'headers': [
                    {'name': 'From', 'value': 'Buyer <' + email + '>'},
                    {'name': 'To', 'value': 'Owner <owner@example.com>'},
                    {'name': 'Subject', 'value': 'Quotation details'},
                ],
                'parts': [{'mimeType': 'text/plain', 'body': {'data': text}}],
            },
        }

    def _gmail_request(self, method, url, **kwargs):
        if url == gmail_sync.GOOGLE_TOKEN_URL:
            return FakeResponse({'access_token': 'access-token'})
        if url.endswith('/profile'):
            return FakeResponse({'emailAddress': 'owner@example.com', 'historyId': '100'})
        if url.endswith('/messages'):
            return FakeResponse({'messages': [{'id': 'gmail-message-1'}]})
        if url.endswith('/history'):
            return FakeResponse({'historyId': '101', 'history': [
                {'messagesAdded': [{'message': {'id': 'gmail-message-1'}}]},
            ]})
        if url.endswith('/messages/gmail-message-1'):
            return FakeResponse(self._raw_message())
        raise AssertionError('Unexpected Gmail request: ' + method + ' ' + url)

    def test_initial_sync_exact_match_creates_one_auditable_timeline_item(self):
        with mock.patch.object(gmail_sync.requests, 'request', side_effect=self._gmail_request):
            first = gmail_sync.sync_gmail_user('hamid')
            second = gmail_sync.sync_gmail_user('hamid')

        self.assertEqual(first['status'], 'completed')
        self.assertEqual(first['matched'], 1)
        self.assertEqual(second['duplicate'], 1)
        conn = pg_isolation.user_conn('hamid')
        try:
            activity = conn.execute('''SELECT customer_id, contact_id, source, activity_type, direction
                                       FROM follow_up_logs''').fetchone()
            self.assertEqual(tuple(activity), (self.customer_id, self.contact_id, 'gmail', 'email', 'inbound'))
            self.assertEqual(_source_channel(conn), 'gmail')
            self.assertEqual(_source_fingerprint(conn),
                             'gmail:owner@example.com:gmail-message-1')
            self.assertEqual(_state_row(conn)[0], 'matched')
        finally:
            conn.close()

    def test_unmatched_message_stays_in_inbox_without_creating_customer_or_task(self):
        message = gmail_sync.normalize_gmail_message(self._raw_message('unmatched-1', 'new@example.com'), 'owner@example.com')
        result = gmail_sync._store_message('hamid', 'owner@example.com', message, '新联系人来信')
        self.assertEqual(result['state'], 'unmatched')
        conn = pg_isolation.user_conn('hamid')
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM customers").fetchone()[0], 1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM reminders").fetchone()[0], 0)
            inbox = conn.execute("SELECT item_type, customer_id, status FROM inbox_items").fetchone()
            self.assertEqual(tuple(inbox), ('gmail_capture', None, 'open'))
            self.assertEqual(_state_row(conn)[0], 'unmatched')
        finally:
            conn.close()

    def test_same_email_on_multiple_customers_requires_inbox_confirmation(self):
        conn = pg_isolation.user_conn('hamid')
        try:
            conn.execute("INSERT INTO customers (name, company) VALUES ('Other', 'Other Buyer Co.')")
            other_customer_id = pg_isolation.last_id(conn, 'customers')
            conn.execute("""INSERT INTO contacts (customer_id, name, email)
                            VALUES (?, 'Other Buyer', 'shared@example.com')""", (other_customer_id,))
            conn.execute("""INSERT INTO contacts (customer_id, name, email)
                            VALUES (?, 'Original Buyer', 'shared@example.com')""", (self.customer_id,))
            conn.commit()
        finally:
            conn.close()
        message = gmail_sync.normalize_gmail_message(self._raw_message('ambiguous-1', 'shared@example.com'),
                                                     'owner@example.com')
        result = gmail_sync._store_message('hamid', 'owner@example.com', message, '冲突邮箱来信')
        self.assertEqual(result['state'], 'ambiguous')
        conn = pg_isolation.user_conn('hamid')
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM follow_up_logs").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT customer_id FROM inbox_items").fetchone()[0], None)
            self.assertEqual(_state_row(conn)[0], 'ambiguous')
        finally:
            conn.close()

    def test_confirming_unmatched_gmail_capture_attaches_original_source(self):
        message = gmail_sync.normalize_gmail_message(self._raw_message('unmatched-confirm-1', 'new@example.com'), 'owner@example.com')
        stored = gmail_sync._store_message('hamid', 'owner@example.com', message, '新联系人来信')
        spec = importlib.util.spec_from_file_location('crm_gmail_capture_test', ROOT / 'app.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        response = client.post(f'/api/customers/{self.customer_id}/follow_history', json={
            'activity_content': '客户来信询问报价细节', 'activity_type': 'email', 'direction': 'inbound',
            'follow_date': '2026-05-28', 'inbox_item_id': stored['inbox_item_id'], 'source': 'gmail',
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        conn = pg_isolation.user_conn('hamid')
        try:
            state = _state_row(conn)
            self.assertEqual(tuple(state[:2]), ('matched', self.customer_id))
            self.assertTrue(state[2])
            self.assertEqual(_source_channel(conn), 'gmail')
            self.assertEqual(conn.execute("SELECT status FROM inbox_items WHERE id=?", (stored['inbox_item_id'],)).fetchone()[0],
                             'resolved')
        finally:
            conn.close()

    def test_quoted_reply_history_is_stripped_from_capture_payload(self):
        body = ('Please confirm the quotation details.\n'
                'Sent from my iPhone\n'
                'On Monday Buyer wrote:\n'
                '> old message\n'
                '> > older message')
        text = base64.urlsafe_b64encode(body.encode()).decode().rstrip('=')
        raw = self._raw_message('quoted-1', 'new@example.com')
        raw['payload']['parts'][0]['body']['data'] = text
        message = gmail_sync.normalize_gmail_message(raw, 'owner@example.com')
        captured = gmail_sync._capture_payload(message, 'owner@example.com')['messages'][0]
        self.assertEqual(captured['text'], 'Please confirm the quotation details.')
        self.assertIn('On Monday Buyer wrote:', captured['raw_text'])
        self.assertIn('> old message', captured['raw_text'])

    def test_unmatched_capture_stores_clean_text_and_keeps_raw(self):
        body = ('We need samples.\n'
                '\n'
                'Sent from Proton Mail for Android.\n'
                '-------- Original Message --------\n'
                'On Monday Buyer wrote:\n'
                '> here is the old thread')
        text = base64.urlsafe_b64encode(body.encode()).decode().rstrip('=')
        raw = self._raw_message('quoted-2', 'new@example.com')
        raw['payload']['parts'][0]['body']['data'] = text
        message = gmail_sync.normalize_gmail_message(raw, 'owner@example.com')
        stored = gmail_sync._store_message('hamid', 'owner@example.com', message, '新联系人来信')
        self.assertEqual(stored['state'], 'unmatched')
        conn = pg_isolation.user_conn('hamid')
        try:
            content = conn.execute('SELECT content FROM inbox_items WHERE id=?',
                                   (stored['inbox_item_id'],)).fetchone()[0]
        finally:
            conn.close()
        captured = json.loads(content)['messages'][0]
        self.assertEqual(captured['text'], 'We need samples.')
        self.assertIn('Original Message', captured['raw_text'])

    def test_scheduler_registers_optional_gmail_incremental_worker_when_configured(self):
        fake_scheduler = mock.Mock()
        fake_scheduler.running = False
        previous_scheduler = scheduler.scheduler
        try:
            with mock.patch.object(scheduler, 'BackgroundScheduler', return_value=fake_scheduler):
                scheduler.scheduler = None
                scheduler.start_scheduler()
            job_ids = [call.kwargs['id'] for call in fake_scheduler.add_job.call_args_list]
            self.assertIn('gmail_sync_worker', job_ids)
            gmail_job = next(call for call in fake_scheduler.add_job.call_args_list
                             if call.kwargs['id'] == 'gmail_sync_worker')
            self.assertEqual(gmail_job.kwargs['seconds'], 300)
        finally:
            scheduler.scheduler = previous_scheduler


class GmailNoiseFilterTest(unittest.TestCase):
    """退信与 no-reply 系统邮件不得进入 Inbox 待归属队列。"""

    def test_bounce_recipient_and_classifier(self):
        self.assertEqual(
            gmail_sync.gmail_noise_role({'sender_email': 'mailer-daemon@googlemail.com'}),
            {'delivery_notice': True, 'noise': False})
        self.assertEqual(
            gmail_sync.gmail_noise_role({'sender_email': 'no-reply@email.claude.com', 'subject': 'Welcome'}),
            {'delivery_notice': False, 'noise': True})
        self.assertEqual(
            gmail_sync.gmail_noise_role({'sender_email': 'buyer@example.com'}),
            {'delivery_notice': False, 'noise': False})
        message = {
            'sender_email': 'mailer-daemon@googlemail.com',
            'sender': 'Mail Delivery Subsystem',
            'subject': 'Mail Delivery Subsystem',
            'text': '** 找不到地址 ** 由于系统找不到电子邮件地址 info@gruppoog.com.co，'
                    '或该地址无法接收邮件，因此无法递送您的邮件。响应如下：550 5.1.1 The email account does not exist.',
        }
        self.assertEqual(
            gmail_sync._bounce_recipient_candidates(message, 'owner@example.com'), ['info@gruppoog.com.co'])
        smtp_code, enhanced, _, _ = gmail_sync._bounce_delivery_details(message)
        self.assertEqual((smtp_code, enhanced), ('550', '5.1.1'))



class GmailNoiseStoreBehaviorTest(unittest.TestCase):
    """系统退信/no-reply 不再变成 Inbox 待归属条目。"""

    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        env = {
            'GMAIL_CLIENT_ID': 'gmail-client',
            'GMAIL_CLIENT_SECRET': 'gmail-secret',
            'GMAIL_SYNC_ENABLED': 'false',
        }
        self.environment = mock.patch.dict(os.environ, env, clear=False)
        self.environment.start()
        db.DB_DIR = self.tempdir.name
        pg_isolation.fresh_database()
        db.init_all_dbs()
        conn = pg_isolation.user_conn('hamid')
        try:
            conn.execute("INSERT INTO customers (name, company) VALUES ('Mina', 'Buyer Co.')")
            self.customer_id = pg_isolation.last_id(conn, 'customers')
            conn.execute("""INSERT INTO contacts (customer_id, name, email, is_primary)
                            VALUES (?, 'Mina Buyer', 'buyer@example.com', 1)""", (self.customer_id,))
            self.contact_id = pg_isolation.last_id(conn, 'contacts')
            conn.commit()
        finally:
            conn.close()

    def tearDown(self):
        db.cancel_safety_backup()
        db.DB_DIR = self.original_db_dir
        self.environment.stop()
        self.tempdir.cleanup()

    def test_store_bounce_records_delivery_fact_and_no_inbox_item(self):
        message = {
            'message_id': 'bounce-1', 'thread_id': 't1',
            'sender_email': 'mailer-daemon@googlemail.com',
            'sender': 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
            'subject': 'Delivery Status Notification',
            'date': '2026-09-07',
            'text': '由于系统找不到电子邮件地址 buyer@example.com，无法递送该邮件。'
                    '响应：550 5.1.1 The email account that you tried to reach does not exist.',
            'direction': 'inbound',
        }
        result = gmail_sync._store_message('hamid', 'owner@example.com', message, '')
        self.assertEqual(result['state'], 'delivery_notice')
        conn = pg_isolation.user_conn('hamid')
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM inbox_items").fetchone()[0], 0)
            event = _bounce_event(conn)
            self.assertEqual(event, ('buyer@example.com', self.contact_id, 'bounced', 'gmail-bounce', 'bounce-1'))
            self.assertEqual(_state_row(conn)[0], 'ignored')
        finally:
            conn.close()

    def test_store_noreply_notification_is_silent_noise(self):
        message = {
            'message_id': 'noreply-1', 'thread_id': 't2',
            'sender_email': 'no-reply@email.claude.com',
            'sender': 'Claude Team',
            'subject': 'Your workspace receipt',
            'date': '2026-09-06',
            'text': 'Receipt for your subscription.',
        }
        result = gmail_sync._store_message('hamid', 'owner@example.com', message, '')
        self.assertEqual(result['state'], 'noise')
        conn = pg_isolation.user_conn('hamid')
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM inbox_items").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM email_delivery_events").fetchone()[0], 0)
        finally:
            conn.close()
