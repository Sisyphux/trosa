import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import unittest

from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db
from tests import pg_isolation


TOKEN = 'test-sela-integration-token'


def load_app():
    spec = importlib.util.spec_from_file_location('trosa_sela_reply_api_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


def outbound_payload(candidate_id='candidate-reply-1'):
    return {
        'candidate_id': candidate_id,
        'company': 'Acrílicos S.A.',
        'country': 'Brazil',
        'website': 'https://acrilicos.com/',
        'business_type': 'Acrylic sheet fabricator',
        'source_run': 'run-2026-08-24',
        'contact': {'name': 'Ana Silva', 'email': 'ana@acrilicos.com', 'is_primary': 1},
        'outreach': {
            'status': 'SENT',
            'sent_at': '2026-08-24 10:00:00',
            'subject': 'Acrylic sheet supply',
            'content': 'Hello Ana, we can support your acrylic sheet sourcing.',
            'updated_at': '2026-08-24 10:00:00',
        },
        'idempotency_key': f'sela:{candidate_id}:event-1',
    }


class SelaReplyApiTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        pg_isolation.fresh_database()
        db.init_all_dbs()
        conn = db.get_system_db()
        conn.execute(
            '''INSERT INTO app_settings (key, value, updated_at)
               VALUES (?, ?, datetime('now', 'localtime'))''',
            (
                'integration_token:sela:hamid',
                json.dumps({
                    'token_sha256': hashlib.sha256(TOKEN.encode('utf-8')).hexdigest(),
                    'enabled': True,
                    'user': 'hamid',
                }),
            ),
        )
        conn.commit()
        conn.close()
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

    def headers(self, key=None):
        result = {'Authorization': f'Bearer {TOKEN}'}
        if key:
            result['X-Idempotency-Key'] = key
        return result

    def post_outbound(self, body):
        outreach = body.get('outreach') or {}
        prospect = {
            'source_id': body['candidate_id'],
            'company': body.get('company'),
            'country': body.get('country'),
            'website': body.get('website'),
            'business_type': body.get('business_type'),
            'source_run': body.get('source_run'),
            'contact': body.get('contact') or {},
            'outreach_status': outreach.get('status'),
            'subject': outreach.get('subject'),
            'email_draft': outreach.get('content'),
            'sent_at': outreach.get('sent_at'),
            'gmail_message_id': body.get('gmail_message_id'),
            'gmail_thread_id': body.get('gmail_thread_id'),
        }
        return self.client.post(
            '/api/integrations/sela/prospects',
            json={'prospect': prospect, 'idempotency_key': body['idempotency_key']},
            headers=self.headers(body['idempotency_key']),
        )

    def hamid_db(self):
        db.set_db_user('hamid')
        return db.get_db()

    @unittest.skipUnless(db.postgres_mode(), 'PostgreSQL-only behaviour; covered by the PostgreSQL rehearsal run')
    def test_reply_writes_inbound_timeline_and_dated_task_idempotently(self):
        outbound = outbound_payload()
        conn = self.hamid_db()
        cursor = conn.execute(
            '''INSERT INTO customers(name, company, website, status, customer_type, import_source)
               VALUES (?, ?, ?, ?, ?, ?)''',
            ('Acrílicos S.A.', 'Acrílicos S.A.', 'https://acrilicos.com/',
             '未建联', 'new', 'research'),
        )
        conn.execute(
            '''INSERT INTO contacts(customer_id, name, email)
               VALUES (?, ?, ?)''',
            (cursor.lastrowid, 'Ana Silva', 'ana@acrilicos.com'),
        )
        conn.commit()
        conn.close()
        first_outbound = self.post_outbound(outbound)
        self.assertEqual(first_outbound.status_code, 200, first_outbound.get_data(as_text=True))
        trosa_id = first_outbound.get_json()['trosa_id']
        reply = {
            'candidate_id': outbound['candidate_id'],
            'trosa_id': trosa_id,
            'reply': {
                'message_id': 'gmail-reply-1',
                'rfc_message_id': '<gmail-reply-1@example.com>',
                'thread_id': 'gmail-thread-1',
                'from': 'Ana Silva <ana@acrilicos.com>',
                'subject': 'Re: Acrylic sheet supply',
                'received_at': 'Mon, 17 Aug 2026 09:00:00 +0800',
                'body': 'Please contact me next month.',
            },
            'action': {
                'name': 'FOLLOW_UP_SCHEDULED',
                'route': 'SCHEDULE_FOLLOW_UP',
                'intent': 'FOLLOW_UP_REQUEST',
                'event': 'INTERESTED',
                'reason': '客户明确要求未来日期再次联系。',
                'next_task': {
                    'title': '按客户要求再次联系',
                    'due_date': '2026-09-17',
                    'reason': '客户要求未来日期再次联系',
                },
            },
            'idempotency_key': 'sela-reply:reply-1',
        }
        first = self.client.post(
            '/api/integrations/sela/reply',
            json=reply,
            headers=self.headers(reply['idempotency_key']),
        )
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        body = first.get_json()
        self.assertEqual(body['status'], 'SYNCED')
        self.assertIsNotNone(body['activity_id'])
        self.assertIsNotNone(body['task_id'])

        second = self.client.post(
            '/api/integrations/sela/reply',
            json=reply,
            headers=self.headers(reply['idempotency_key']),
        )
        self.assertEqual(second.status_code, 200)
        self.assertEqual(second.get_json(), body)

        conn = self.hamid_db()
        try:
            activity = conn.execute(
                '''SELECT content, result, follow_date, direction, activity_type, source, related_task_id
                   FROM follow_up_logs WHERE customer_id=? ORDER BY id DESC LIMIT 1''',
                (trosa_id,),
            ).fetchone()
            # The mail body never becomes the record: it is summarised on entry
            # (no model in tests -> deterministic one-line fact with the subject).
            self.assertNotIn('Please contact me next month.', activity['content'])
            self.assertNotIn('正文', activity['content'])
            self.assertEqual(activity['content'], '客户回复了邮件：Acrylic sheet supply')
            self.assertEqual(activity['result'], '客户有意向')
            self.assertEqual(self.module._sela_reply_event_from_rows([activity]), 'INTERESTED')
            self.assertEqual(activity['follow_date'], '2026-08-17')
            self.assertEqual(activity['direction'], 'inbound')
            self.assertEqual(activity['activity_type'], 'customer_reply')
            self.assertEqual(activity['source'], 'sela_reply_engine')
            self.assertIsNone(activity['related_task_id'])
            self.assertEqual(
                conn.execute(
                    "SELECT source_activity_id FROM reminders WHERE id=?",
                    (body['task_id'],),
                ).fetchone()[0],
                body['activity_id'],
            )
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) FROM reminders WHERE customer_id=? AND is_done=0 AND remind_date=?",
                    (trosa_id, '2026-09-17'),
                ).fetchone()[0],
                1,
            )
            with self.module.app.app_context():
                receipt_key = self.module._sela_receipt_key(reply['idempotency_key'])
            self.assertEqual(
                conn.execute(
                    "SELECT COUNT(*) FROM audit.integration_receipts WHERE idempotency_key=?",
                    (receipt_key,),
            ).fetchone()[0],
                1,
            )
        finally:
            conn.close()

    def test_automatic_outbound_reply_is_a_canonical_trosa_timeline_fact(self):
        outbound = outbound_payload('candidate-auto-reply')
        first_outbound = self.post_outbound(outbound)
        self.assertEqual(first_outbound.status_code, 200, first_outbound.get_data(as_text=True))
        trosa_id = first_outbound.get_json()['trosa_id']
        reply = {
            'candidate_id': outbound['candidate_id'],
            'trosa_id': trosa_id,
            'reply': {
                'message_id': 'gmail-inbound-auto-1',
                'thread_id': 'gmail-thread-auto',
                'from': 'Ana Silva <ana@acrilicos.com>',
                'subject': 'Re: Acrylic sheet supply',
                'received_at': '2026-09-09T09:00:00+08:00',
                'body': 'Please send your catalogue.',
            },
            'action': {
                'name': 'CATALOGUE_SENT',
                'route': 'AUTO_CATALOGUE',
                'intent': 'INTERESTED',
                'event': 'INTERESTED',
                'outbound': {
                    'message_id': 'gmail-outbound-auto-1',
                    'thread_id': 'gmail-thread-auto',
                    'sent_at': '2026-09-09T09:01:00+08:00',
                    'subject': 'Our acrylic sheet catalogue',
                    'body': 'Thank you. Here is our current acrylic sheet catalogue.',
                    'in_reply_to': '<gmail-inbound-auto-1@example.com>',
                },
            },
            'idempotency_key': 'sela-reply:auto-outbound-1',
        }
        first = self.client.post(
            '/api/integrations/sela/reply',
            json=reply,
            headers=self.headers(reply['idempotency_key']),
        )
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        self.assertEqual(first.get_json()['status'], 'SYNCED')

        second = self.client.post(
            '/api/integrations/sela/reply',
            json=reply,
            headers=self.headers(reply['idempotency_key']),
        )
        self.assertEqual(second.status_code, 200)

        # A normal Sela refresh submits the current Prospect projection after
        # the reply write. It must not replay a stale initial-send timestamp
        # over the canonical reply outcome.
        refresh = {
            'source_id': outbound['candidate_id'],
            'company': outbound['company'],
            'website': outbound['website'],
            'country': outbound['country'],
            'business_type': outbound['business_type'],
            'contact': outbound['contact'],
            'outreach_status': 'INTERESTED',
            'subject': outbound['outreach']['subject'],
            'email_draft': outbound['outreach']['content'],
            'sent_at': outbound['outreach']['sent_at'],
            'gmail_message_id': 'gmail-outbound-auto-1',
        }
        refreshed = self.client.post(
            '/api/integrations/sela/prospects',
            json={'prospect': refresh, 'idempotency_key': 'sela-v2:candidate-auto-reply:refresh'},
            headers=self.headers('sela-v2:candidate-auto-reply:refresh'),
        )
        self.assertEqual(refreshed.status_code, 200, refreshed.get_data(as_text=True))

        conn = self.hamid_db()
        try:
            rows = conn.execute(
                '''SELECT content, follow_date, direction, activity_type, source
                   FROM follow_up_logs WHERE customer_id=? ORDER BY id ASC''',
                (trosa_id,),
            ).fetchall()
            outbound_rows = [row for row in rows if row['direction'] == 'outbound']
            self.assertEqual(len(outbound_rows), 1)
            self.assertIn('[Sela Outbound Reply ID: gmail-outbound-auto-1]', outbound_rows[0]['content'])
            self.assertIn('Here is our current acrylic sheet catalogue.', outbound_rows[0]['content'])
            self.assertEqual(outbound_rows[0]['follow_date'], '2026-09-09')
            self.assertEqual(outbound_rows[0]['activity_type'], 'email')
            self.assertEqual(outbound_rows[0]['source'], 'sela_reply_engine')
            outreach = conn.execute(
                'SELECT reply_status, reply_content, reply_date, external_updated_at FROM outreach_emails'
            ).fetchone()
            self.assertEqual(outreach['reply_status'], 'replied')
            self.assertEqual(outreach['reply_content'], 'Please send your catalogue.')
            self.assertEqual(outreach['reply_date'], '2026-09-09')
            self.assertEqual(outreach['external_updated_at'], '2026-09-09T09:00:00+08:00')
        finally:
            conn.close()

    def test_reply_route_requires_exact_existing_sela_link(self):
        reply = {
            'candidate_id': 'missing-link',
            'trosa_id': 999,
            'reply': {'message_id': 'gmail-reply-2', 'subject': 'Re: hello', 'body': 'Hello'},
            'action': {'name': 'HUMAN_REVIEW', 'route': 'HUMAN_REVIEW', 'intent': 'GENERAL_REPLY'},
            'idempotency_key': 'sela-reply:missing-link',
        }
        response = self.client.post(
            '/api/integrations/sela/reply',
            json=reply,
            headers=self.headers(reply['idempotency_key']),
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['status'], 'REVIEW')
        self.assertEqual(response.get_json()['reason'], 'TROSA_CUSTOMER_NOT_FOUND')


    def test_sela_minimal_reply_payload_is_accepted(self):
        # This is the exact minimal payload sela's agent_session_sync_replies
        # builds: flat reply + action.event only, no intent/route/next_task.
        outbound = outbound_payload('candidate-minimal-reply')
        first = self.post_outbound(outbound)
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        payload = {
            'candidate_id': outbound['candidate_id'],
            'reply': {
                'from': 'Ana Silva <ana@acrilicos.com>',
                'subject': 'Re: Acrylic sheet supply',
                'body': 'Thanks, let us talk next week.',
                'received_at': 'Mon, 17 Aug 2026 09:00:00 +0800',
                'message_id': 'gmail-minimal-1',
            },
            'action': {'event': 'REPLIED'},
            'idempotency_key': 'sela:gmail-reply:gmail-minimal-1',
        }
        response = self.client.post(
            '/api/integrations/sela/reply',
            json=payload,
            headers=self.headers(payload['idempotency_key']),
        )
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertTrue(body['success'])
        self.assertEqual(body['status'], 'SYNCED')
        self.assertIsNotNone(body['activity_id'])

        # The handoff makes the prospect read as engaged, so sela's send
        # policy (relationship_stage in engaged_lead/qualified_opportunity)
        # refuses any further outreach.
        listed = self.client.get(
            '/api/integrations/sela/prospects?limit=100', headers=self.headers()
        )
        self.assertEqual(listed.status_code, 200, listed.get_data(as_text=True))
        rows = {row['id']: row for row in listed.get_json()['prospects']}
        view = rows[outbound['candidate_id']]
        self.assertEqual(view['lifecycle_stage'], 'engaged_lead')
        self.assertTrue(view['customer_linked'])

    def _post_bounce(self, candidate_id, message_id='gmail-bounce-1'):
        payload = {
            'candidate_id': candidate_id,
            'reply': {
                'from': 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
                'subject': 'Delivery Status Notification (Failure)',
                'body': 'Delivery to ana@acrilicos.com failed permanently.',
                'received_at': '2026-09-10T09:00:00+08:00',
                'message_id': message_id,
            },
            'action': {'event': 'BOUNCED'},
            'idempotency_key': f'sela:gmail-bounce:{message_id}',
        }
        response = self.client.post(
            '/api/integrations/sela/reply',
            json=payload,
            headers=self.headers(payload['idempotency_key']),
        )
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(response.get_json()['status'], 'SYNCED')
        return response

    def test_reply_body_is_summarised_by_the_model_before_it_is_recorded(self):
        outbound = outbound_payload('candidate-summary')
        first = self.post_outbound(outbound)
        trosa_id = first.get_json()['trosa_id']
        self.module.quick_chat = lambda prompt, *a, **k: '客户想先看规格书，并询问最小起订量。'
        body = ('Tue, 25 Aug 2026 09:11:31 -0400 · info@acme.com Good day, please share the specs. '
                'Notice of Confidentiality: The information contained in this communication is intended solely for you.')
        reply = {
            'candidate_id': outbound['candidate_id'], 'trosa_id': trosa_id,
            'reply': {'message_id': 'gmail-reply-sum', 'from': 'info@acme.com', 'subject': 'Re: Quote',
                      'received_at': 'Tue, 25 Aug 2026 09:11:31 -0400', 'body': body},
            'action': {'name': 'REPLIED', 'route': 'REVIEW', 'intent': 'UNKNOWN', 'event': 'REPLIED'},
            'idempotency_key': 'sela-reply:summary-1',
        }
        response = self.client.post('/api/integrations/sela/reply', json=reply,
                                    headers=self.headers(reply['idempotency_key']))
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        conn = self.hamid_db()
        try:
            content = conn.execute(
                'SELECT content FROM follow_up_logs WHERE customer_id=? ORDER BY id DESC LIMIT 1',
                (trosa_id,)).fetchone()['content']
        finally:
            conn.close()
        self.assertEqual(content, '客户回复了邮件：客户想先看规格书，并询问最小起订量。')
        self.assertNotIn('Confidentiality', content)

    def test_bounce_is_not_an_inbound_customer_reply(self):
        # Regression (E2): a bounce must not be written to the timeline as an
        # inbound customer reply.
        outbound = outbound_payload('candidate-bounce')
        first = self.post_outbound(outbound)
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        trosa_id = first.get_json()['trosa_id']
        self._post_bounce(outbound['candidate_id'])

        conn = self.hamid_db()
        try:
            outreach = conn.execute(
                'SELECT reply_status FROM outreach_emails'
            ).fetchone()
            self.assertEqual(outreach['reply_status'], 'bounced')
            log = conn.execute(
                '''SELECT direction, activity_type, content FROM follow_up_logs
                   WHERE customer_id=? AND source='sela_reply_engine'
                   ORDER BY id DESC LIMIT 1''',
                (trosa_id,),
            ).fetchone()
            self.assertNotEqual(log['direction'], 'inbound')
            self.assertNotEqual(log['activity_type'], 'customer_reply')
            self.assertNotIn('客户通过 Gmail 回复', log['content'])
        finally:
            conn.close()

    def _post_bounce_for(self, candidate_id, message_id, email='ana@acrilicos.com'):
        payload = {
            'candidate_id': candidate_id,
            'reply': {'from': '', 'subject': '外联邮件退信',
                      'body': f'外联邮件退信：{email}，原因：暂时无法投递（4.4.4）',
                      'received_at': '2026-09-10T09:00:00+08:00', 'message_id': message_id},
            'action': {'event': 'BOUNCED', 'bounced_email': email, 'bounce_reason': '暂时无法投递',
                       'smtp_status': '4.4.4', 'weekly_work': False},
            'idempotency_key': f'sela:gmail-bounce:{message_id}',
        }
        response = self.client.post('/api/integrations/sela/reply', json=payload,
                                    headers=self.headers(payload['idempotency_key']))
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(response.get_json()['status'], 'SYNCED')
        return response

    def test_bounce_is_not_weekly_work_and_has_plain_result(self):
        outbound = outbound_payload('candidate-bounce-weekly')
        trosa_id = self.post_outbound(outbound).get_json()['trosa_id']
        self._post_bounce_for(outbound['candidate_id'], 'gmail-bounce-w1')
        conn = self.hamid_db()
        try:
            log = conn.execute(
                "SELECT content, result, is_reported FROM follow_up_logs "
                "WHERE customer_id=? AND activity_type='outreach_bounced'", (trosa_id,)).fetchone()
            self.assertEqual(log['is_reported'], 0)
            self.assertEqual(log['result'], '邮箱无效，待换邮箱')
            self.assertIn('ana@acrilicos.com', log['content'])
            self.assertNotIn('BOUNCED', log['result'])
            # Even when a bounce is flagged as reported, the weekly view drops it.
            conn.execute("UPDATE follow_up_logs SET is_reported=1 WHERE customer_id=?", (trosa_id,))
            conn.commit()
            rows = self.module._weekly_interactions(conn, from_date='2026-01-01', to_date='2026-12-31')
            self.assertFalse([r for r in rows if r['customer_id'] == trosa_id
                              and r['activity_type'] == 'outreach_bounced'])
        finally:
            conn.close()

    def test_second_bounce_of_same_mailbox_on_same_day_is_not_recorded_again(self):
        outbound = outbound_payload('candidate-bounce-dup')
        trosa_id = self.post_outbound(outbound).get_json()['trosa_id']
        first = self._post_bounce_for(outbound['candidate_id'], 'gmail-bounce-d1').get_json()
        second = self._post_bounce_for(outbound['candidate_id'], 'gmail-bounce-d2').get_json()
        self.assertTrue(second.get('duplicate_bounce'))
        self.assertEqual(second['activity_id'], first['activity_id'])
        # A different mailbox is a separate fact.
        self._post_bounce_for(outbound['candidate_id'], 'gmail-bounce-d3', email='info@acrilicos.com')
        conn = self.hamid_db()
        try:
            count = conn.execute(
                "SELECT count(*) FROM follow_up_logs WHERE customer_id=? AND activity_type='outreach_bounced'",
                (trosa_id,)).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(count, 2)
        # Replaying the duplicate's idempotency key stays a no-op.
        again = self._post_bounce_for(outbound['candidate_id'], 'gmail-bounce-d2').get_json()
        self.assertEqual(again['activity_id'], first['activity_id'])

    def test_reply_result_and_content_are_plain_words(self):
        outbound = outbound_payload('candidate-plain')
        trosa_id = self.post_outbound(outbound).get_json()['trosa_id']
        self.module.quick_chat = lambda prompt, *a, **k: '客户询问规格。CRM 中未找到该邮件涉及的产品、价格或交期信息。'
        reply = {
            'candidate_id': outbound['candidate_id'], 'trosa_id': trosa_id,
            'reply': {'message_id': 'gmail-plain-1', 'from': 'info@acme.com', 'subject': 'Re: Quote',
                      'received_at': '2026-09-10T09:00:00+08:00',
                      'body': 'Tue, 25 Aug 2026 09:11:31 -0400 · info@acme.com Please send specs.'},
            'action': {'name': 'REPLY', 'route': 'REVIEW', 'intent': 'UNKNOWN', 'event': 'REPLIED'},
            'idempotency_key': 'sela-reply:plain-1',
        }
        response = self.client.post('/api/integrations/sela/reply', json=reply,
                                    headers=self.headers(reply['idempotency_key']))
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        conn = self.hamid_db()
        try:
            log = conn.execute(
                "SELECT content, result FROM follow_up_logs WHERE customer_id=? AND activity_type='customer_reply'",
                (trosa_id,)).fetchone()
        finally:
            conn.close()
        self.assertEqual(log['content'], '客户回复了邮件：客户询问规格。')
        self.assertEqual(log['result'], '已收到客户回复')
        for code in ('REPLY', 'REPLIED', 'UNKNOWN', '自动处理'):
            self.assertNotIn(code, log['result'])
    def _post_bounce_cleared(self, candidate_id, key, reason='4.x 暂时性故障'):
        payload = {
            'candidate_id': candidate_id,
            'reply': {'from': '', 'subject': '退信撤销', 'body': '暂时性故障，邮箱可继续使用',
                      'received_at': '2026-10-19T10:00:00+08:00', 'message_id': key},
            'action': {'event': 'BOUNCE_CLEARED', 'reason': reason},
            'idempotency_key': key,
        }
        response = self.client.post('/api/integrations/sela/reply', json=payload,
                                    headers=self.headers(key))
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response

    def _outreach_status(self, candidate_id):
        listed = self.client.get('/api/integrations/sela/prospects?limit=100', headers=self.headers())
        rows = {row['id']: row for row in listed.get_json()['prospects']}
        return rows[candidate_id]['outreach_status']

    def test_bounce_cleared_restores_a_wrongly_bounced_prospect_idempotently(self):
        outbound = outbound_payload('candidate-bounce-cleared')
        trosa_id = self.post_outbound(outbound).get_json()['trosa_id']
        self._post_bounce_for(outbound['candidate_id'], 'gmail-bounce-c1')
        self.assertEqual(self._outreach_status(outbound['candidate_id']), 'BOUNCED')

        first = self._post_bounce_cleared(outbound['candidate_id'], 'sela:bounce-cleared:1').get_json()
        self.assertEqual(first['status'], 'SYNCED')
        self.assertTrue(first['bounce_cleared'])
        self.assertEqual(self._outreach_status(outbound['candidate_id']), 'SENT')
        conn = self.hamid_db()
        try:
            row = conn.execute('SELECT reply_status, reply_content FROM outreach_emails').fetchone()
            self.assertEqual(row['reply_status'], 'pending')
            self.assertEqual(row['reply_content'], '')
            logs = conn.execute(
                "SELECT direction, activity_type, content, is_reported FROM follow_up_logs "
                "WHERE customer_id=? AND content LIKE '退信记录已撤销%'", (trosa_id,)).fetchall()
            self.assertEqual(len(logs), 1)
            self.assertEqual(logs[0]['direction'], 'outbound')
            self.assertEqual(logs[0]['is_reported'], 0)
            self.assertIn('暂时性', logs[0]['content'])
        finally:
            conn.close()

        replay = self._post_bounce_cleared(outbound['candidate_id'], 'sela:bounce-cleared:1').get_json()
        self.assertEqual(replay['activity_id'], first['activity_id'])
        conn = self.hamid_db()
        try:
            count = conn.execute(
                "SELECT count(*) FROM follow_up_logs WHERE content LIKE '退信记录已撤销%'").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(count, 1)

    def test_bounce_cleared_does_nothing_when_not_bounced_and_is_never_a_reply(self):
        outbound = outbound_payload('candidate-bounce-cleared-noop')
        trosa_id = self.post_outbound(outbound).get_json()['trosa_id']
        result = self._post_bounce_cleared(outbound['candidate_id'], 'sela:bounce-cleared:noop').get_json()
        self.assertFalse(result['bounce_cleared'])
        self.assertEqual(result['reason'], 'NOT_BOUNCED')
        self.assertEqual(self._outreach_status(outbound['candidate_id']), 'SENT')
        conn = self.hamid_db()
        try:
            count = conn.execute(
                "SELECT count(*) FROM follow_up_logs WHERE customer_id=? AND direction='inbound'",
                (trosa_id,)).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(count, 0)

    def test_bounce_does_not_engage_the_prospect(self):
        # Regression (E1): a bounce's timestamp/body must not feed the inbound
        # lifecycle signals, so the prospect stays a cold prospect.
        outbound = outbound_payload('candidate-bounce')
        first = self.post_outbound(outbound)
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        self._post_bounce(outbound['candidate_id'])

        listed = self.client.get(
            '/api/integrations/sela/prospects?limit=100', headers=self.headers()
        )
        rows = {row['id']: row for row in listed.get_json()['prospects']}
        view = rows[outbound['candidate_id']]
        self.assertEqual(view['outreach_status'], 'BOUNCED')
        self.assertEqual(view['lifecycle_stage'], 'cold_prospect')
        self.assertFalse(view['customer_linked'])


    def test_flat_reply_payload_is_rejected(self):
        # Regression (B): sela's old flat payload is not the reply contract;
        # Trosa requires nested reply + action objects.
        outbound = outbound_payload('candidate-flat')
        first = self.post_outbound(outbound)
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        flat = {
            'candidate_id': outbound['candidate_id'],
            'message_id': 'gmail-flat-1',
            'from': 'Ana Silva <ana@acrilicos.com>',
            'subject': 'Re: Acrylic sheet supply',
            'body': 'Old flat shape.',
            'received_at': 'Mon, 17 Aug 2026 09:00:00 +0800',
            'idempotency_key': 'sela:gmail-reply:gmail-flat-1',
        }
        response = self.client.post(
            '/api/integrations/sela/reply',
            json=flat,
            headers=self.headers(flat['idempotency_key']),
        )
        self.assertEqual(response.status_code, 400)


    # -- sela's two separate answers ---------------------------------------
    def _post_meaning_reply(self, candidate_id, meaning, delivery='human', message_id='gmail-meaning-1'):
        outbound = outbound_payload(candidate_id)
        trosa_id = self.post_outbound(outbound).get_json()['trosa_id']
        reply = {
            'candidate_id': outbound['candidate_id'],
            'trosa_id': trosa_id,
            'reply': {
                'message_id': message_id,
                'from': 'Ana Silva <ana@acrilicos.com>',
                'subject': 'Re: Acrylic sheet supply',
                'received_at': '2026-10-26T09:00:00+08:00',
                'body': 'Los colores los manejamos personalizados. ¿en qué están interesados?',
            },
            'action': {'event': 'REPLIED', 'delivery': delivery, 'meaning': meaning},
            'idempotency_key': f'sela:gmail-reply:{message_id}',
        }
        response = self.client.post(
            '/api/integrations/sela/reply', json=reply,
            headers=self.headers(reply['idempotency_key']))
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return trosa_id, response.get_json()

    def _last_log(self, trosa_id):
        conn = self.hamid_db()
        try:
            return conn.execute(
                '''SELECT content, result, direction, activity_type, related_task_id
                   FROM follow_up_logs WHERE customer_id=? ORDER BY id DESC LIMIT 1''',
                (trosa_id,)).fetchone()
        finally:
            conn.close()

    def test_buyer_misread_is_a_reply_but_not_purchase_intent(self):
        trosa_id, body = self._post_meaning_reply('candidate-buyer-misread', 'buyer_misread')
        self.assertEqual(body['status'], 'SYNCED')
        self.assertEqual(body['meaning'], 'buyer_misread')
        self.assertIsNone(body['task_id'])
        row = self._last_log(trosa_id)
        self.assertEqual(row['result'], '对方似乎把我们当买家')
        self.assertEqual(row['direction'], 'inbound')
        self.assertEqual(row['activity_type'], 'customer_reply')
        self.assertIsNone(row['related_task_id'])
        self.assertEqual(self.module._sela_reply_event_from_rows([row]), 'REPLIED')
        self.assertEqual(self._outreach_status('candidate-buyer-misread'), 'REPLIED')

    def test_processing_inquiry_has_its_own_plain_result(self):
        trosa_id, body = self._post_meaning_reply('candidate-processing', 'processing')
        self.assertEqual(body['status'], 'SYNCED')
        row = self._last_log(trosa_id)
        self.assertEqual(row['result'], '客户询问定制加工')
        self.assertEqual(self.module._sela_reply_event_from_rows([row]), 'REPLIED')

    def test_referral_has_its_own_plain_result(self):
        trosa_id, body = self._post_meaning_reply('candidate-referral', 'referral')
        self.assertEqual(body['status'], 'SYNCED')
        row = self._last_log(trosa_id)
        self.assertEqual(row['result'], '客户转交负责人')
        self.assertEqual(self.module._sela_reply_event_from_rows([row]), 'REPLIED')

    def test_decline_meaning_is_not_interested(self):
        trosa_id, body = self._post_meaning_reply('candidate-decline', 'decline')
        self.assertEqual(body['status'], 'SYNCED')
        row = self._last_log(trosa_id)
        self.assertEqual(row['result'], '客户暂无意向')
        self.assertEqual(self.module._sela_reply_event_from_rows([row]), 'NOT_INTERESTED')
        self.assertEqual(self._outreach_status('candidate-decline'), 'NOT_INTERESTED')

    def test_uncertain_delivery_is_marked_in_the_plain_result(self):
        trosa_id, body = self._post_meaning_reply('candidate-uncertain', 'unclear', delivery='uncertain')
        self.assertEqual(body['status'], 'SYNCED')
        row = self._last_log(trosa_id)
        self.assertEqual(row['result'], '已收到客户回复（不确定）')
        self.assertEqual(self.module._sela_reply_event_from_rows([row]), 'REPLIED')

    def test_uncertain_interested_is_downgraded_to_replied(self):
        outbound = outbound_payload('candidate-uncertain-interested')
        trosa_id = self.post_outbound(outbound).get_json()['trosa_id']
        payload = {
            'candidate_id': outbound['candidate_id'],
            'trosa_id': trosa_id,
            'reply': {'message_id': 'gmail-uncertain-1', 'from': 'Ana <ana@acrilicos.com>',
                      'subject': 'Re: Acrylic sheet supply', 'received_at': '2026-10-26T09:00:00+08:00',
                      'body': 'Maybe. I will check.'},
            'action': {'event': 'INTERESTED', 'delivery': 'uncertain', 'meaning': 'unclear'},
            'idempotency_key': 'sela:gmail-reply:gmail-uncertain-1',
        }
        response = self.client.post('/api/integrations/sela/reply', json=payload,
                                    headers=self.headers(payload['idempotency_key']))
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(response.get_json()['status'], 'SYNCED')
        row = self._last_log(trosa_id)
        self.assertEqual(row['result'], '已收到客户回复（不确定）')
        self.assertEqual(self.module._sela_reply_event_from_rows([row]), 'REPLIED')
        self.assertEqual(self._outreach_status('candidate-uncertain-interested'), 'REPLIED')

    def test_auto_delivery_is_acknowledged_without_a_customer_reply(self):
        outbound = outbound_payload('candidate-auto-delivery')
        trosa_id = self.post_outbound(outbound).get_json()['trosa_id']
        payload = {
            'candidate_id': outbound['candidate_id'],
            'trosa_id': trosa_id,
            'reply': {'message_id': 'gmail-auto-1', 'from': 'Ana <ana@acrilicos.com>',
                      'subject': 'Re: Acrylic sheet supply', 'received_at': '2026-10-26T09:00:00+08:00',
                      'body': 'Thank you, your request has been received.'},
            'action': {'event': 'REPLIED', 'delivery': 'auto', 'meaning': 'purchase'},
            'idempotency_key': 'sela:gmail-reply:gmail-auto-1',
        }
        first = self.client.post('/api/integrations/sela/reply', json=payload,
                                 headers=self.headers(payload['idempotency_key']))
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        body = first.get_json()
        self.assertEqual(body['status'], 'SYNCED')
        self.assertIsNone(body['activity_id'])
        self.assertEqual(body['reason'], 'AUTO_RECEIPT_NOT_A_REPLY')
        conn = self.hamid_db()
        try:
            count = conn.execute(
                "SELECT count(*) FROM follow_up_logs WHERE customer_id=? AND direction='inbound'",
                (trosa_id,)).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(count, 0)
        # A replay returns the same receipt and still writes nothing.
        again = self.client.post('/api/integrations/sela/reply', json=payload,
                                 headers=self.headers(payload['idempotency_key']))
        self.assertEqual(again.get_json(), body)

    def test_unknown_meaning_from_an_older_sela_is_ignored(self):
        trosa_id, body = self._post_meaning_reply('candidate-unknown-meaning', 'a_new_word')
        self.assertEqual(body['status'], 'SYNCED')
        self.assertEqual(body['meaning'], '')
        row = self._last_log(trosa_id)
        self.assertEqual(row['result'], '已收到客户回复')


if __name__ == '__main__':
    unittest.main()
