"""Route/auth tests for the Inbox dialogue backend (contract §3.1).

Human routes must be ``@login_required``; the sela service token must only
reach the exact whitelisted sela paths, and personal gateway tokens must never
reach the human conversation routes.
"""

import hashlib
import importlib.util
import json
import os
import re
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db  # noqa: E402
from tests import pg_isolation  # noqa: E402
import datetime

SERVICE_TOKEN = 'trosa_sela_dialogue_test_token'


def load_app():
    spec = importlib.util.spec_from_file_location('trosa_dialogue_routes_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


class InboxDialogueRoutesTest(unittest.TestCase):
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
            ('integration_token:sela:hamid', json.dumps({
                'token_sha256': hashlib.sha256(SERVICE_TOKEN.encode('utf-8')).hexdigest(),
                'enabled': True,
                'user': 'hamid',
            })),
        )
        conn.commit()
        conn.close()
        self.module = load_app()
        self.service = self.module.app.test_client()
        self.service_headers = {'Authorization': f'Bearer {SERVICE_TOKEN}'}

    def tearDown(self):
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

    def _create_thread(self, text='sela 提问', subject='prospect:route'):
        response = self.service.post(
            '/api/integrations/sela/threads',
            json={'title': '路由测试', 'text': text, 'subject': subject},
            headers=self.service_headers,
        )
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']['id']

    def test_sela_routes_require_service_token(self):
        self.assertEqual(
            self.service.post('/api/integrations/sela/threads',
                              json={'title': 'x', 'text': 'y'}).status_code, 401)
        thread_id = self._create_thread()
        self.assertEqual(
            self.service.post(f'/api/integrations/sela/threads/{thread_id}/messages',
                              json={'text': 'z'}).status_code, 401)
        self.assertEqual(
            self.service.get('/api/integrations/sela/threads').status_code, 401)
        self.assertEqual(
            self.service.get(f'/api/integrations/sela/threads/{thread_id}').status_code, 401)

    def test_service_token_can_use_dialogue_routes(self):
        thread_id = self._create_thread()
        appended = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json={'text': '追加', 'seen_revision': 1}, headers=self.service_headers)
        self.assertEqual(appended.status_code, 200)
        self.assertEqual(appended.get_json()['thread']['revision'], 2)

        fetched = self.service.get(
            f'/api/integrations/sela/threads/{thread_id}', headers=self.service_headers)
        self.assertEqual(fetched.status_code, 200)
        self.assertEqual(fetched.get_json()['thread']['id'], thread_id)

        listing = self.service.get(
            '/api/integrations/sela/threads?awaiting=sela&status=open',
            headers=self.service_headers)
        self.assertEqual(listing.status_code, 200)
        self.assertIn('counts', listing.get_json())

        closed = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/close',
            json={'summary': '完成'}, headers=self.service_headers)
        self.assertEqual(closed.status_code, 200)
        self.assertEqual(closed.get_json()['thread']['status'], 'closed')

    def test_service_token_not_allowed_off_whitelist_path(self):
        # Same prefix but not whitelisted: the token must not authenticate it.
        self.assertEqual(
            self.service.get('/api/integrations/sela/threads/bogus',
                             headers=self.service_headers).status_code, 401)

    def test_human_reply_requires_login_and_sets_awaiting_sela(self):
        thread_id = self._create_thread()
        anon = self.module.app.test_client()
        self.assertEqual(
            anon.post(f'/api/inbox/threads/{thread_id}/reply',
                      json={'text': '匿名', 'seen_revision': 1}).status_code, 401)
        # A personal gateway token must not reach the human route either.
        gateway = self.module.app.test_client()
        self.assertIn(
            gateway.post(f'/api/inbox/threads/{thread_id}/reply',
                         json={'text': '令牌', 'seen_revision': 1},
                         headers={'Authorization': 'Bearer trosa_pat_deadbeef'}).status_code,
            (401, 403))

        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        response = human.post(
            f'/api/inbox/threads/{thread_id}/reply',
            json={'text': '人已回复', 'seen_revision': 1})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertEqual(body['thread']['awaiting'], 'sela')
        self.assertEqual(body['message']['role'], 'human')

    def test_human_thread_read_names_the_prospect_customer(self):
        thread_id = self._create_thread()
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        original = self.module._sela_profile_by_source
        try:
            self.module._sela_profile_by_source = lambda conn, source_id: (
                {'customer_id': 4321} if source_id == 'route' else None)
            human_body = human.get(f'/api/inbox/threads/{thread_id}').get_json()
            sela_body = self.service.get(
                f'/api/integrations/sela/threads/{thread_id}',
                headers=self.service_headers).get_json()
        finally:
            self.module._sela_profile_by_source = original
        self.assertEqual(human_body['thread']['customer_id'], 4321)
        self.assertNotIn('customer_id', sela_body['thread'])

    def test_human_thread_read_carries_the_company_dossier(self):
        thread_id = self._create_thread()
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        names = ('_sela_profile_by_source', '_sela_profile_for_customer', '_sela_prospect_view', '_sela_profile_customer')
        original = {name: getattr(self.module, name) for name in names}
        view = {
            'company': 'Route Acrylics', 'country': '巴西', 'website': 'https://route.example',
            'business_type': '亚克力加工', 'reason': '圣保罗的亚克力加工厂', 'research_reason': '做什么：做展示架',
            'contact_details': {'name': 'Ana', 'title': '采购'}, 'email': 'ana@route.example',
            'email_route_status': 'VERIFIED', 'outreach': {'sent_count': 2, 'last_sent_at': '2026-10-20'},
            'replied': False, 'bounced': False, 'do_not_contact': False,
        }
        try:
            self.module._sela_profile_by_source = lambda conn, source_id: (
                {'customer_id': 4321} if source_id == 'route' else None)
            self.module._sela_profile_for_customer = lambda conn, cid: {'customer_id': cid} if cid == 4321 else None
            self.module._sela_prospect_view = lambda conn, profile: dict(view)
            body = human.get(f'/api/inbox/threads/{thread_id}').get_json()
            context = body['thread']['context']
            self.assertEqual(context['kind'], 'prospect')
            self.assertEqual(context['company'], 'Route Acrylics')
            self.assertEqual(context['reason'], '圣保罗的亚克力加工厂')
            self.assertEqual(context['background'], '做什么：做展示架')
            self.assertEqual(context['contact_name'], 'Ana')
            self.assertEqual(context['sent_count'], 2)
            sela_body = self.service.get(
                f'/api/integrations/sela/threads/{thread_id}', headers=self.service_headers).get_json()
            self.assertNotIn('context', sela_body['thread'])

            # Not a sela prospect: the plain customer record.
            self.module._sela_profile_for_customer = lambda conn, cid: None
            self.module._sela_profile_customer = lambda conn, cid: {
                'id': cid, 'company': 'Route Customer', 'country': '智利', 'last_contact': '2026-10-01'}
            context = human.get(f'/api/inbox/threads/{thread_id}').get_json()['thread']['context']
            self.assertEqual(context['kind'], 'customer')
            self.assertEqual(context['company'], 'Route Customer')

            # A failing dossier never breaks reading the conversation.
            def boom(conn, cid):
                raise RuntimeError('dossier read failed')
            self.module._sela_profile_for_customer = boom
            response = human.get(f'/api/inbox/threads/{thread_id}')
            self.assertEqual(response.status_code, 200)
            self.assertNotIn('context', response.get_json()['thread'])
        finally:
            for name, value in original.items():
                setattr(self.module, name, value)

    def test_human_list_keeps_reply_of_archived_prospect_customer(self):
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        conn = self.module.get_db()
        conn.execute(
            "INSERT INTO customers (name, company, country) VALUES ('Ana', 'Trofeos Trofi', '阿根廷')")
        customer_id = conn.execute(
            "SELECT id FROM customers WHERE company='Trofeos Trofi'").fetchone()[0]
        conn.execute(
            "INSERT INTO agent_prospect_profiles (legacy_user_id, source, source_id, customer_id) "
            "VALUES ('hamid', 'sela', 'archived-reply', ?)", (customer_id,))
        conn.execute("UPDATE customers SET is_deleted=1 WHERE id=?", (customer_id,))
        conn.commit()
        conn.close()

        thread_id = self._create_thread(subject='prospect:archived-reply')
        orphan_id = self._create_thread(subject='prospect:missing-customer')
        body = human.get('/api/inbox/threads?status=open').get_json()
        sela_list = self.service.get(
            '/api/integrations/sela/threads?status=open',
            headers=self.service_headers).get_json()

        ids = [t['id'] for t in body['threads']]
        self.assertIn(thread_id, ids)
        self.assertIn(orphan_id, ids)
        row = next(t for t in body['threads'] if t['id'] == thread_id)
        self.assertEqual(row['company'], 'Trofeos Trofi')
        self.assertEqual(row['country'], '阿根廷')
        self.assertEqual(body['counts']['awaiting_human'], 2)
        self.assertEqual(body['counts']['open'], 2)
        self.assertEqual(body['counts'], sela_list['counts'])

    def test_human_list_first_page_includes_old_open_thread(self):
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        conn = self.module.get_db()
        conn.execute(
            "INSERT INTO customers (name, company, country) VALUES ('Ana', 'Old Waiting', '巴西')")
        customer_id = conn.execute(
            "SELECT id FROM customers WHERE company='Old Waiting'").fetchone()[0]
        conn.execute(
            "INSERT INTO agent_prospect_profiles (legacy_user_id, source, source_id, customer_id) "
            "VALUES ('hamid', 'sela', 'old-waiting', ?)", (customer_id,))
        conn.commit()
        conn.close()

        old_id = self._create_thread(subject='prospect:old-waiting')
        conn = self.module.get_db()
        conn.execute(
            "UPDATE inbox_threads SET updated_at='2026-11-13T09:37:50Z' WHERE id=?",
            (old_id,))
        conn.executemany(
            "INSERT INTO inbox_threads (id, organization_id, legacy_user_id, subject, title, "
            "status, awaiting, revision, opened_at, updated_at, closed_at, closed_by) "
            "VALUES (?, ?, 'hamid', ?, ?, 'closed', 'none', 1, ?, ?, ?, 'human')",
            [
                (str(uuid.uuid4()), '859a998d-1b48-589b-8035-34dc65c01440',
                 f'prospect:closed-{index}', f'归档 {index}',
                 '2026-12-01T00:00:00Z', f'2026-12-20T00:00:{index % 60:02d}Z',
                 f'2026-12-20T00:01:{index % 60:02d}Z')
                for index in range(205)
            ],
        )
        conn.commit()
        conn.close()
        body = human.get('/api/inbox/threads?status=all&limit=200').get_json()
        ids = [t['id'] for t in body['threads']]
        self.assertEqual(len(ids), 200)
        self.assertEqual(ids[0], old_id)
        self.assertNotIn(old_id, ids[1:])
        self.assertEqual(body['counts']['awaiting_human'], 1)
        self.assertEqual(body['counts']['open'], 1)
        self.assertIsNotNone(body['next_cursor'])

    def test_human_close_requires_login(self):
        thread_id = self._create_thread()
        anon = self.module.app.test_client()
        self.assertEqual(
            anon.post(f'/api/inbox/threads/{thread_id}/close',
                      json={'seen_revision': 1}).status_code, 401)
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        response = human.post(
            f'/api/inbox/threads/{thread_id}/close',
            json={'seen_revision': 1, 'note': '不需要'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['thread']['closed_by'], 'human')

    def test_human_resume_reopens_archived_thread(self):
        thread_id = self._create_thread()
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        anon = self.module.app.test_client()
        self.assertEqual(
            anon.post(f'/api/inbox/threads/{thread_id}/resume',
                      json={'text': '接着说', 'seen_revision': 1}).status_code, 401)
        self.assertEqual(
            human.post(f'/api/inbox/threads/{thread_id}/close',
                       json={'seen_revision': 1}).status_code, 200)
        response = human.post(
            f'/api/inbox/threads/{thread_id}/resume',
            json={'text': '还想再补一句', 'seen_revision': 1})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertTrue(body['reopened'])
        self.assertEqual(body['thread']['status'], 'open')
        self.assertEqual(body['thread']['awaiting'], 'sela')
        self.assertEqual(body['message']['role'], 'human')
        self.assertEqual(body['message']['text'], '还想再补一句')

    def test_idempotency_conflict_returns_error_envelope(self):
        thread_id = self._create_thread()
        first = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json={'text': '第一次', 'seen_revision': 1, 'idempotency_key': 'route-key'},
            headers=self.service_headers)
        self.assertEqual(first.status_code, 200)
        replay = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json={'text': '第一次', 'seen_revision': 1, 'idempotency_key': 'route-key'},
            headers=self.service_headers)
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.get_json()['thread']['revision'],
                         first.get_json()['thread']['revision'])

        conflict = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json={'text': '不一样', 'seen_revision': 2, 'idempotency_key': 'route-key'},
            headers=self.service_headers)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.get_json()['error']['code'], 'idempotency_conflict')

    def test_invalid_body_returns_envelope(self):
        response = self.service.post(
            '/api/integrations/sela/threads', data='not json',
            content_type='text/plain', headers=self.service_headers)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json()['error']['code'], 'invalid_request')

    def test_observability_route(self):
        self._create_thread()
        response = self.service.get(
            '/api/integrations/sela/inbox-observability', headers=self.service_headers)
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertIn('waiting_human', body)
        self.assertIn('legacy_route_hits_30d', body)

    def test_human_thread_list_and_get(self):
        thread_id = self._create_thread(text='人可读的对话')
        anon = self.module.app.test_client()
        self.assertEqual(anon.get('/api/inbox/threads').status_code, 401)
        self.assertEqual(anon.get(f'/api/inbox/threads/{thread_id}').status_code, 401)
        gateway = self.module.app.test_client()
        self.assertIn(
            gateway.get('/api/inbox/threads',
                        headers={'Authorization': 'Bearer trosa_pat_deadbeef'}).status_code,
            (401, 403))

        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        listing = human.get('/api/inbox/threads?status=open')
        self.assertEqual(listing.status_code, 200, listing.get_data(as_text=True))
        body = listing.get_json()
        self.assertIn('threads', body)
        self.assertIn('counts', body)
        self.assertEqual(body['counts']['awaiting_human'], 1)
        self.assertEqual(body['threads'][0]['id'], thread_id)
        self.assertIn('last_message_preview', body['threads'][0])

        fetched = human.get(f'/api/inbox/threads/{thread_id}')
        self.assertEqual(fetched.status_code, 200, fetched.get_data(as_text=True))
        self.assertEqual(fetched.get_json()['thread']['id'], thread_id)

    def test_human_thread_get_unknown_not_found(self):
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        missing = '00000000-0000-0000-0000-000000000000'
        response = human.get(f'/api/inbox/threads/{missing}')
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.get_json()['error']['code'], 'not_found')

    def test_human_thread_list_invalid_filter(self):
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        response = human.get('/api/inbox/threads?awaiting=nonsense')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json()['error']['code'], 'invalid_request')

    def test_malformed_thread_id_and_updated_after(self):
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        response = human.get('/api/inbox/threads/not-a-thread-id')
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.get_json()['error']['code'], 'not_found')
        response = human.get('/api/inbox/threads?updated_after=yesterday')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json()['error']['code'], 'invalid_request')
        response = human.get('/api/inbox/threads?updated_after=2026-10-01T00:00:00Z')
        self.assertEqual(response.status_code, 200)

    def test_human_list_search_finds_archived_and_company_matches(self):
        archived_id = self._create_thread(text='这条聊到了 Northwind 竞品')
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        self.assertEqual(human.post(
            f'/api/inbox/threads/{archived_id}/close', json={'seen_revision': 1}).status_code, 200)
        other_id = self._create_thread(text='别的内容', subject='prospect:other-search')
        # 归档后还能按消息正文搜回来。
        found = human.get('/api/inbox/threads?status=all&q=northwind').get_json()
        self.assertEqual([t['id'] for t in found['threads']], [archived_id])
        open_only = human.get('/api/inbox/threads?status=open&q=northwind').get_json()
        self.assertEqual(open_only['threads'], [])
        # 公司名匹配：通过 profile 找到客户和 prospect 对话。
        conn = self.module.get_db()
        conn.execute(
            "INSERT INTO customers (name, company, country) VALUES ('Ana', 'Acme Acrylics', '巴西')")
        customer_id = conn.execute(
            "SELECT id FROM customers WHERE company='Acme Acrylics'").fetchone()[0]
        conn.execute(
            "INSERT INTO agent_prospect_profiles (legacy_user_id, source, source_id, customer_id) "
            "VALUES ('hamid', 'sela', 'acme-search', ?)", (customer_id,))
        conn.commit()
        conn.close()
        original = (self.module._sela_profile_by_source, self.module._sela_profile_customer)
        try:
            self.module._sela_profile_by_source = lambda conn, source_id: (
                {'customer_id': customer_id} if source_id == 'acme-search' else None)
            self.module._sela_profile_customer = lambda conn, cid: (
                {'id': cid, 'is_deleted': 0, 'company': 'Acme Acrylics', 'country': '巴西'}
                if int(cid) == customer_id else None)
            prospect_id = self._create_thread(text='与公司名无关', subject='prospect:acme-search')
            matched = human.get('/api/inbox/threads?status=all&q=acme').get_json()
        finally:
            self.module._sela_profile_by_source, self.module._sela_profile_customer = original
        row = next(t for t in matched['threads'] if t['id'] == prospect_id)
        self.assertEqual(row['company'], 'Acme Acrylics')
        self.assertEqual(row['country'], '巴西')
        self.assertNotIn(other_id, [t['id'] for t in matched['threads']])
        # sela 的列表接口不因 human 搜索字段改变结构。
        sela = self.service.get('/api/integrations/sela/threads?status=all', headers=self.service_headers).get_json()
        self.assertNotIn('company', next(t for t in sela['threads'] if t['id'] == prospect_id))

    def test_human_unarchive_restores_thread_and_is_idempotent(self):
        thread_id = self._create_thread(text='归档后再放回来')
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        anon = self.module.app.test_client()
        self.assertEqual(
            anon.post(f'/api/inbox/threads/{thread_id}/unarchive', json={}).status_code, 401)
        self.assertIn(
            self.service.post(f'/api/inbox/threads/{thread_id}/unarchive', json={},
                              headers=self.service_headers).status_code, (401, 403))
        self.assertEqual(human.post(
            f'/api/inbox/threads/{thread_id}/close', json={'seen_revision': 1}).status_code, 200)
        response = human.post(f'/api/inbox/threads/{thread_id}/unarchive',
                              json={'seen_revision': 1, 'idempotency_key': 'undo-route-1'})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertTrue(body['reopened'])
        self.assertEqual(body['thread']['status'], 'open')
        self.assertEqual(body['thread']['awaiting'], 'human')
        self.assertEqual(len(body['thread']['messages']), 1)
        again = human.post(f'/api/inbox/threads/{thread_id}/unarchive',
                           json={'seen_revision': 1, 'idempotency_key': 'undo-route-1'})
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.get_json()['thread']['status'], 'open')
        listing = human.get('/api/inbox/threads?status=open').get_json()
        self.assertIn(thread_id, [t['id'] for t in listing['threads']])


if __name__ == '__main__':
    unittest.main()


class HumanNoteRoutesTest(unittest.TestCase):
    setUp = InboxDialogueRoutesTest.setUp
    tearDown = InboxDialogueRoutesTest.tearDown
    _create_thread = InboxDialogueRoutesTest._create_thread

    def test_human_can_open_a_note_thread_but_not_anonymously_or_by_token(self):
        anon = self.module.app.test_client()
        self.assertEqual(anon.post('/api/inbox/threads', json={'text': '匿名'}).status_code, 401)
        self.assertIn(
            self.service.post('/api/inbox/threads', json={'text': '服务令牌'},
                              headers=self.service_headers).status_code, (401, 403))
        human = self.module.app.test_client()
        human.post('/api/auth/login', json={'user': 'hamid'})
        response = human.post('/api/inbox/threads', json={'text': '今天和 Carlos 聊了报价'})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        thread = response.get_json()['thread']
        self.assertEqual(thread['awaiting'], 'sela')
        # sela sees it in its queue and can read it with the service token.
        listing = self.service.get('/api/integrations/sela/threads?awaiting=sela&status=open',
                                   headers=self.service_headers).get_json()
        self.assertIn(thread['id'], [t['id'] for t in listing['threads']])

    def test_service_token_reaches_thread_attachments_path_only(self):
        thread_id = self._create_thread()
        file_id = '8f1c2a52-3c1e-4a4b-9f60-111111111111'
        response = self.service.get(
            f'/api/integrations/sela/threads/{thread_id}/attachments/{file_id}',
            headers=self.service_headers)
        self.assertNotEqual(response.status_code, 401)  # whitelisted; SQLite has no file store
        spreadsheet = self.service.get(
            f'/api/integrations/sela/threads/{thread_id}/attachments/{file_id}/spreadsheet',
            headers=self.service_headers)
        self.assertNotEqual(spreadsheet.status_code, 401)  # same file, rows as text
        pdf_text = self.service.get(
            f'/api/integrations/sela/threads/{thread_id}/attachments/{file_id}/text',
            headers=self.service_headers)
        self.assertNotEqual(pdf_text.status_code, 401)  # same file, PDF text
        self.assertEqual(
            self.service.get(f'/api/integrations/sela/threads/{thread_id}/attachments/not-a-uuid',
                             headers=self.service_headers).status_code, 401)


class MessageRewriteRoutesTest(unittest.TestCase):
    """Edit / rollback / retry routes for messages inside a conversation."""

    setUp = InboxDialogueRoutesTest.setUp
    tearDown = InboxDialogueRoutesTest.tearDown
    _create_thread = InboxDialogueRoutesTest._create_thread

    def setUp(self):
        InboxDialogueRoutesTest.setUp(self)
        self.human = self.module.app.test_client()
        self.assertEqual(self.human.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

    def _note(self, text='今天和晨光板材的赵总通了电话'):
        response = self.human.post('/api/inbox/threads', json={
            'text': text, 'idempotency_key': 'note-' + uuid.uuid4().hex,
        })
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']

    def _append_sela(self, thread_id, text, seen_revision, awaiting='human'):
        response = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json={'text': text, 'seen_revision': seen_revision, 'awaiting': awaiting,
                  'idempotency_key': 'sela-' + uuid.uuid4().hex},
            headers=self.service_headers,
        )
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']

    def _reply(self, thread, text):
        response = self.human.post(
            f'/api/inbox/threads/{thread["id"]}/reply',
            json={'text': text, 'seen_revision': thread['revision'],
                  'idempotency_key': 'reply-' + uuid.uuid4().hex},
        )
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']

    def _rewrite(self, thread_id, message_id, action, body):
        return self.human.post(
            f'/api/inbox/threads/{thread_id}/messages/{message_id}/{action}', json=body)

    def _ready_thread(self, text='今天和晨光板材的赵总通了电话'):
        """Note thread with human m1 + sela m2, waiting on the human (revision 2)."""
        thread = self._note(text)
        self.assertEqual(thread['awaiting'], 'sela')
        thread = self._append_sela(thread['id'], '助手回复', thread['revision'])
        self.assertEqual(thread['awaiting'], 'human')
        self.assertEqual(thread['revision'], 2)
        return thread

    def _four_message_thread(self):
        """human m1, sela m2, human m3, sela m4, awaiting human (revision 4)."""
        thread = self._ready_thread()
        thread = self._reply(thread, '再补充一句')
        thread = self._append_sela(thread['id'], '第二条助手回复', thread['revision'])
        self.assertEqual(thread['awaiting'], 'human')
        self.assertEqual(thread['revision'], 4)
        self.assertEqual(len(thread['messages']), 4)
        return thread

    def _insert_receipt(self, thread_id, operation, key, message_id=None, consumed_message_id=None):
        previous_user = db.get_current_user()
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            conn.execute(
                'INSERT INTO inbox_action_receipts '
                '(id, organization_id, legacy_user_id, thread_id, operation, idempotency_key, '
                ' request_hash, response, message_id, consumed_message_id, created_at) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                (str(uuid.uuid4()), self.module._dialogue.ORG_ID, 'hamid', thread_id,
                 operation, key, 'hash-' + key, '{}', message_id, consumed_message_id,
                 '2026-12-28T00:00:00Z'),
            )
            conn.commit()
        finally:
            conn.close()
            db.set_db_user(previous_user)

    def test_rewrite_routes_require_login_and_reject_tokens(self):
        thread = self._note()
        message_id = thread['messages'][0]['id']
        body = {'text': '改一下', 'seen_revision': thread['revision']}
        for action in ('edit', 'rollback', 'retry'):
            path = f'/api/inbox/threads/{thread["id"]}/messages/{message_id}/{action}'
            anon = self.module.app.test_client()
            self.assertEqual(anon.post(path, json=body).status_code, 401, action)
            gateway = self.module.app.test_client()
            self.assertIn(
                gateway.post(path, json=body,
                             headers={'Authorization': 'Bearer trosa_pat_deadbeef'}).status_code,
                (401, 403), action)
            self.assertIn(
                self.service.post(path, json=body, headers=self.service_headers).status_code,
                (401, 403), action)

    def test_edit_updates_text_removes_later_messages_and_queues_sela(self):
        thread = self._ready_thread()
        message_id = thread['messages'][0]['id']
        response = self._rewrite(thread['id'], message_id, 'edit', {
            'text': '已发报价给晨光板材', 'seen_revision': thread['revision'],
            'idempotency_key': 'edit-1',
        })
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertTrue(body['success'])
        self.assertEqual(body['removed'], 1)
        self.assertEqual(body['awaiting'], 'sela')
        self.assertNotIn('answered', body)
        self.assertEqual(body['message']['text'], '已发报价给晨光板材')
        self.assertTrue(body['message']['hints'].get('edited_at'))
        self.assertEqual(len(body['thread']['messages']), 1)
        self.assertEqual(body['thread']['messages'][0]['id'], message_id)
        self.assertEqual(body['thread']['awaiting'], 'sela')
        self.assertEqual(body['thread']['title'], '已发报价给晨光板材')
        self.assertEqual(body['thread']['revision'], 3)

    def test_edit_note_question_is_answered_again_by_the_inline_assistant(self):
        previous_user = db.get_current_user()
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            conn.execute("INSERT INTO customers (name, company) VALUES ('赵', '晨光板材')")
            conn.commit()
        finally:
            conn.close()
            db.set_db_user(previous_user)
        thread = self._ready_thread()
        message_id = thread['messages'][0]['id']
        response = self._rewrite(thread['id'], message_id, 'edit', {
            'text': '晨光板材是不是该跟进了？', 'seen_revision': thread['revision'],
            'idempotency_key': 'edit-question',
        })
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertTrue(body.get('answered'))
        self.assertEqual(body['removed'], 1)
        self.assertEqual(body['thread']['awaiting'], 'human')
        self.assertEqual(len(body['thread']['messages']), 2)
        self.assertEqual(body['thread']['messages'][0]['text'], '晨光板材是不是该跟进了？')
        self.assertTrue(body['thread']['messages'][-1]['text'].startswith('结论：'))
        self.assertEqual(body['thread']['revision'], 4)

    def test_edit_rejects_busy_stale_wrong_role_closed_and_bad_payload(self):
        fresh = self._note()
        fresh_message = fresh['messages'][0]['id']
        busy = self._rewrite(fresh['id'], fresh_message, 'edit', {
            'text': '改', 'seen_revision': fresh['revision']})
        self.assertEqual(busy.status_code, 409)
        self.assertEqual(busy.get_json()['error']['code'], 'sela_working')

        thread = self._append_sela(fresh['id'], '助手回复', fresh['revision'])
        human_id = thread['messages'][0]['id']
        sela_id = thread['messages'][1]['id']

        stale = self._rewrite(thread['id'], human_id, 'edit', {
            'text': '改', 'seen_revision': thread['revision'] - 1})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.get_json()['error']['code'], 'thread_changed')
        self.assertEqual(stale.get_json()['error']['details']['current_revision'], thread['revision'])

        wrong_role = self._rewrite(thread['id'], sela_id, 'edit', {
            'text': '改', 'seen_revision': thread['revision']})
        self.assertEqual(wrong_role.status_code, 400)
        self.assertEqual(wrong_role.get_json()['error']['code'], 'invalid_request')

        empty = self._rewrite(thread['id'], human_id, 'edit', {
            'text': '', 'seen_revision': thread['revision']})
        self.assertEqual(empty.status_code, 400)

        missing_seen = self._rewrite(thread['id'], human_id, 'edit', {'text': '改'})
        self.assertEqual(missing_seen.status_code, 400)

        unknown_message = self._rewrite(thread['id'], str(uuid.uuid4()), 'edit', {
            'text': '改', 'seen_revision': thread['revision']})
        self.assertEqual(unknown_message.status_code, 404)

        unknown_thread = self._rewrite(str(uuid.uuid4()), human_id, 'edit', {
            'text': '改', 'seen_revision': 1})
        self.assertEqual(unknown_thread.status_code, 404)

        bad_json = self.human.post(
            f'/api/inbox/threads/{thread["id"]}/messages/{human_id}/edit',
            data='not json', content_type='application/json')
        self.assertEqual(bad_json.status_code, 400)

        closed = self.human.post(
            f'/api/inbox/threads/{thread["id"]}/close',
            json={'seen_revision': thread['revision'], 'note': '先关了'})
        self.assertEqual(closed.status_code, 200, closed.get_data(as_text=True))
        closed_edit = self._rewrite(thread['id'], human_id, 'edit', {
            'text': '改', 'seen_revision': closed.get_json()['thread']['revision']})
        self.assertEqual(closed_edit.status_code, 409)
        self.assertEqual(closed_edit.get_json()['error']['code'], 'thread_closed')

    def test_customer_dialogue_cannot_be_rewritten(self):
        created = self.human.post('/api/customers', json={
            'name': 'Contoso', 'company': 'Contoso', 'country': '美国',
            'website': 'https://contoso.example',
        })
        self.assertIn(created.status_code, (200, 201), created.get_data(as_text=True))
        customer_id = created.get_json()['id']
        opened = self.human.post(
            f'/api/inbox/customers/{customer_id}/thread',
            json={'idempotency_key': 'open-customer-dialogue'})
        self.assertEqual(opened.status_code, 200, opened.get_data(as_text=True))
        thread_id = opened.get_json()['thread']['id']
        thread = self._append_sela(thread_id, 'AI 回复', 0)
        self.assertEqual(thread['awaiting'], 'human')
        thread = self._reply(thread, '我再想想')
        self.assertEqual(thread['awaiting'], 'sela')
        human_id = thread['messages'][-1]['id']
        sela_id = thread['messages'][0]['id']
        for message_id, action, payload in (
            (human_id, 'edit', {'text': '改一下'}),
            (human_id, 'rollback', {}),
            (sela_id, 'retry', {}),
        ):
            response = self._rewrite(thread_id, message_id, action, {
                **payload, 'seen_revision': thread['revision']})
            self.assertEqual(response.status_code, 409, (action, response.get_data(as_text=True)))
            self.assertEqual(response.get_json()['error']['code'], 'customer_restricted', action)

    def test_rollback_removes_target_and_later_messages(self):
        thread = self._four_message_thread()
        m3 = thread['messages'][2]['id']
        response = self._rewrite(thread['id'], m3, 'rollback', {
            'seen_revision': thread['revision'], 'idempotency_key': 'rollback-1'})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertEqual(body['removed'], 2)
        self.assertEqual(body['awaiting'], 'human')      # kept tail is sela
        self.assertEqual(len(body['thread']['messages']), 2)
        self.assertEqual(body['thread']['revision'], 5)

        m1 = body['thread']['messages'][0]['id']
        first = self._rewrite(thread['id'], m1, 'rollback', {
            'seen_revision': body['thread']['revision']})
        self.assertEqual(first.status_code, 400)
        self.assertEqual(first.get_json()['error']['code'], 'invalid_request')

        m2 = body['thread']['messages'][1]['id']
        last = self._rewrite(thread['id'], m2, 'rollback', {
            'seen_revision': body['thread']['revision']})
        self.assertEqual(last.status_code, 200, last.get_data(as_text=True))
        last_body = last.get_json()
        self.assertEqual(last_body['removed'], 1)
        self.assertEqual(last_body['awaiting'], 'sela')   # kept human message is answered again
        self.assertEqual([m['id'] for m in last_body['thread']['messages']], [m1])
        self.assertEqual(last_body['thread']['revision'], 6)

    def test_retry_removes_last_assistant_reply_and_waits_for_sela(self):
        thread = self._four_message_thread()
        ids = [m['id'] for m in thread['messages']]
        non_last = self._rewrite(thread['id'], ids[1], 'retry', {
            'seen_revision': thread['revision']})
        self.assertEqual(non_last.status_code, 400)
        self.assertIn('最后一条', non_last.get_json()['error']['message'])
        wrong_role = self._rewrite(thread['id'], ids[2], 'retry', {
            'seen_revision': thread['revision']})
        self.assertEqual(wrong_role.status_code, 400)
        self.assertEqual(wrong_role.get_json()['error']['code'], 'invalid_request')

        response = self._rewrite(thread['id'], ids[3], 'retry', {
            'seen_revision': thread['revision'], 'idempotency_key': 'retry-1'})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertEqual(body['removed'], 1)
        self.assertEqual(body['awaiting'], 'sela')
        self.assertNotIn('message', body)
        self.assertEqual([m['id'] for m in body['thread']['messages']], ids[:3])
        self.assertEqual(body['thread']['revision'], 5)

        prospect_id = self._create_thread()
        created = self.service.get(
            f'/api/integrations/sela/threads/{prospect_id}',
            headers=self.service_headers).get_json()['thread']
        orphan = self._rewrite(prospect_id, created['messages'][0]['id'], 'retry', {
            'seen_revision': created['revision']})
        self.assertEqual(orphan.status_code, 400)
        self.assertIn('前面没有', orphan.get_json()['error']['message'])

    def test_rewrite_replay_and_idempotency_conflict(self):
        thread = self._ready_thread()
        message_id = thread['messages'][0]['id']
        body = {'text': '已发报价', 'seen_revision': thread['revision'],
                'idempotency_key': 'edit-replay'}
        first = self._rewrite(thread['id'], message_id, 'edit', body)
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        replay = self._rewrite(thread['id'], message_id, 'edit', body)
        self.assertEqual(replay.status_code, 200, replay.get_data(as_text=True))
        self.assertEqual(replay.get_json(), first.get_json())
        conflict = self._rewrite(thread['id'], message_id, 'edit', {
            **body, 'text': '换了内容'})
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.get_json()['error']['code'], 'idempotency_conflict')

        rollback_thread = self._ready_thread()
        rollback_message = rollback_thread['messages'][1]['id']
        rollback_body = {'seen_revision': rollback_thread['revision'],
                         'idempotency_key': 'rollback-replay'}
        rolled = self._rewrite(rollback_thread['id'], rollback_message, 'rollback', rollback_body)
        self.assertEqual(rolled.status_code, 200, rolled.get_data(as_text=True))
        rolled_again = self._rewrite(rollback_thread['id'], rollback_message, 'rollback', rollback_body)
        self.assertEqual(rolled_again.status_code, 200, rolled_again.get_data(as_text=True))
        self.assertEqual(rolled_again.get_json(), rolled.get_json())

        retry_thread = self._ready_thread()
        retry_message = retry_thread['messages'][1]['id']
        retry_body = {'seen_revision': retry_thread['revision'], 'idempotency_key': 'retry-replay'}
        retried = self._rewrite(retry_thread['id'], retry_message, 'retry', retry_body)
        self.assertEqual(retried.status_code, 200, retried.get_data(as_text=True))
        retried_again = self._rewrite(retry_thread['id'], retry_message, 'retry', retry_body)
        self.assertEqual(retried_again.status_code, 200, retried_again.get_data(as_text=True))
        self.assertEqual(retried_again.get_json(), retried.get_json())

    def test_rewrite_blocked_after_action_or_fact_receipt(self):
        thread = self._four_message_thread()
        ids = [m['id'] for m in thread['messages']]
        self._insert_receipt(thread['id'], 'irreversible:stop_contact', 'stop-1')
        for message_id, action, payload in (
            (ids[0], 'edit', {'text': '改一下'}),
            (ids[3], 'rollback', {}),
            (ids[3], 'retry', {}),
        ):
            response = self._rewrite(thread['id'], message_id, action, {
                **payload, 'seen_revision': thread['revision']})
            self.assertEqual(response.status_code, 409, (action, response.get_data(as_text=True)))
            self.assertEqual(response.get_json()['error']['code'], 'action_already_done', action)

        other = self._four_message_thread()
        other_ids = [m['id'] for m in other['messages']]
        self._insert_receipt(other['id'], 'fact:note', 'fact-1', message_id=other_ids[1])
        blocked_edit = self._rewrite(other['id'], other_ids[0], 'edit', {
            'text': '改一下', 'seen_revision': other['revision']})
        self.assertEqual(blocked_edit.status_code, 409)
        self.assertEqual(blocked_edit.get_json()['error']['code'], 'action_already_done')
        # A fact only pins its own source message: retrying a later sela reply still works.
        allowed_retry = self._rewrite(other['id'], other_ids[3], 'retry', {
            'seen_revision': other['revision']})
        self.assertEqual(allowed_retry.status_code, 200, allowed_retry.get_data(as_text=True))

        third = self._four_message_thread()
        third_ids = [m['id'] for m in third['messages']]
        self._insert_receipt(third['id'], 'confirm:task', 'confirm-1',
                             consumed_message_id=third_ids[3])
        blocked_retry = self._rewrite(third['id'], third_ids[3], 'retry', {
            'seen_revision': third['revision']})
        self.assertEqual(blocked_retry.status_code, 409)
        self.assertEqual(blocked_retry.get_json()['error']['code'], 'action_already_done')


class SpreadsheetAttachmentTextTest(unittest.TestCase):
    """sela is stdlib-only: a workbook is handed over as tab separated rows, not bytes."""

    @classmethod
    def setUpClass(cls):
        cls.module = load_app()

    def test_legacy_xls_becomes_tab_separated_rows(self):
        path = ROOT / 'tests' / 'fixtures' / 'legacy_customs.xls'
        text, truncated, rows = self.module._spreadsheet_attachment_text(str(path), '海关数据.xls')
        self.assertFalse(truncated)
        self.assertEqual(rows, 4)
        lines = text.strip('\n').split('\n')
        self.assertEqual(lines[0], '# 工作表：US Imports 2024')
        self.assertEqual(lines[2], '进口商\t商品描述\tHS编码\t报关日期\t数量\t金额\t原产国')
        self.assertEqual(lines[3], 'TAP Plastics\t亚克力板 1.5mm\t3920510000\t2024-03-15\t1200\t8500\t美国')
        self.assertEqual(lines[4], '# 工作表：Notes')
        self.assertEqual(lines[5], 'Nothing to see')

    def test_chars_budget_truncates_instead_of_flooding_the_agent(self):
        path = ROOT / 'tests' / 'fixtures' / 'legacy_customs.xls'
        text, truncated, rows = self.module._spreadsheet_attachment_text(
            str(path), '海关数据.xls', max_rows=2)
        self.assertTrue(truncated)
        self.assertEqual(rows, 2)


class PdfAttachmentTextTest(unittest.TestCase):
    """PDFs are handed to sela as plain text; sela does not parse PDFs itself."""

    @classmethod
    def setUpClass(cls):
        cls.module = load_app()

    def _pdf(self, text='Acrylic sheet 3mm USD 2.12 per kg'):
        import tempfile
        parts = [
            b'<< /Type /Catalog /Pages 2 0 R >>',
            b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] '
            b'/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        ]
        stream = f'BT /F1 12 Tf 72 720 Td ({text}) Tj ET'.encode('ascii')
        parts.append(b'<< /Length ' + str(len(stream)).encode('ascii') + b' >>\nstream\n'
                     + stream + b'\nendstream')
        import io
        out = io.BytesIO()
        out.write(b'%PDF-1.4\n')
        offsets = []
        for index, part in enumerate(parts, 1):
            offsets.append(out.tell())
            out.write(f'{index} 0 obj\n'.encode('ascii') + part + b'\nendobj\n')
        xref = out.tell()
        out.write(f'xref\n0 {len(parts) + 1}\n'.encode('ascii'))
        out.write(b'0000000000 65535 f \n')
        for offset in offsets:
            out.write(f'{offset:010d} 00000 n \n'.encode('ascii'))
        out.write(f'trailer\n<< /Size {len(parts) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'
                  .encode('ascii'))
        handle = tempfile.NamedTemporaryFile(suffix='.pdf', delete=False)
        handle.write(out.getvalue())
        handle.close()
        self.addCleanup(os.unlink, handle.name)
        return handle.name

    def test_text_pdf_is_extracted_with_page_markers(self):
        text, truncated = self.module._pdf_attachment_text(self._pdf())
        self.assertFalse(truncated)
        self.assertIn('# 第 1 页', text)
        self.assertIn('Acrylic sheet 3mm USD 2.12 per kg', text)

    def test_broken_pdf_is_a_clear_error_not_a_crash(self):
        path = self._pdf()
        with open(path, 'wb') as handle:
            handle.write(b'not a pdf')
        with self.assertRaises(ValueError):
            self.module._pdf_attachment_text(path)

    def test_empty_pdf_says_it_may_be_scanned(self):
        path = self._pdf(text='')
        with self.assertRaises(ValueError) as caught:
            self.module._pdf_attachment_text(path)
        self.assertIn('扫描件', str(caught.exception))

    def test_one_unreadable_page_is_marked_truncated_not_silently_dropped(self):
        from unittest import mock
        class Good:
            def extract_text(self): return 'Acrylic sheet 3mm'
        class Bad:
            def extract_text(self): raise RuntimeError('broken font')
        class Reader:
            is_encrypted = False
            pages = [Good(), Bad()]
        with mock.patch('pypdf.PdfReader', return_value=Reader()):
            text, truncated = self.module._pdf_attachment_text('unused.pdf')
        self.assertTrue(truncated)
        self.assertIn('Acrylic sheet 3mm', text)
        self.assertIn('第 2 页', text)

    def test_pdf_with_no_text_in_the_first_pages_says_pages_were_limited(self):
        from unittest import mock
        class Page:
            def extract_text(self): return ''
        class Reader:
            is_encrypted = False
            pages = [Page(), Page(), Page()]
        with mock.patch('pypdf.PdfReader', return_value=Reader()):
            with self.assertRaises(ValueError) as caught:
                self.module._pdf_attachment_text('unused.pdf', max_pages=2)
        self.assertIn('前 2 页', str(caught.exception))


class CustomerAiInboxRoutesTest(unittest.TestCase):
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
            ('integration_token:sela:hamid', json.dumps({
                'token_sha256': hashlib.sha256(SERVICE_TOKEN.encode('utf-8')).hexdigest(),
                'enabled': True, 'user': 'hamid',
            })),
        )
        conn.commit()
        conn.close()
        self.module = load_app()
        self.module.app.config.update(TESTING=True)
        self.service = self.module.app.test_client()
        self.service_headers = {'Authorization': f'Bearer {SERVICE_TOKEN}'}
        self.human = self.module.app.test_client()
        self.assertEqual(self.human.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        self.customer_id = self.create_customer('Contoso Demo')

    def tearDown(self):
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

    def create_customer(self, company):
        response = self.human.post('/api/customers', json={
            'name': company, 'company': company, 'country': '美国',
            'website': 'https://' + re.sub(r'[^a-z0-9]+', '-', company.lower()).strip('-') + '.example'})
        self.assertIn(response.status_code, (200, 201), response.get_data(as_text=True))
        return response.get_json()['id']

    def open_thread(self, customer_id=None, key=None):
        customer_id = customer_id or self.customer_id
        payload = {'idempotency_key': key} if key else {}
        response = self.human.post(f'/api/inbox/customers/{customer_id}/thread', json=payload)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def ai_reply(self, thread_id, text='AI 回复', seen_revision=0):
        response = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json={'text': text, 'seen_revision': seen_revision}, headers=self.service_headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']['messages'][-1]

    def suggest(self, thread_id, source_message_id, kind, payload, key):
        response = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/suggestions',
            json={'source_message_id': source_message_id,
                  'suggestions': [{'type': kind, 'payload': payload, 'idempotency_key': key}]},
            headers=self.service_headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['suggestions'][0]

    def decide(self, thread_id, suggestion_id, action='confirm', payload=None, key='decision-1'):
        body = {'action': action, 'idempotency_key': key}
        if payload is not None:
            body['payload'] = payload
        return self.human.post(
            f'/api/inbox/customer-threads/{thread_id}/suggestions/{suggestion_id}/decision', json=body)

    def test_open_is_blank_permanent_and_only_hamid(self):
        first = self.open_thread(key='open-1')
        self.assertTrue(first['created'])
        self.assertEqual(first['thread']['messages'], [])
        self.assertEqual(first['thread']['revision'], 0)
        self.assertEqual(self.open_thread(key='open-1')['thread']['id'], first['thread']['id'])
        self.assertFalse(self.open_thread()['created'])
        other = self.module.app.test_client()
        other.post('/api/auth/login', json={'user': 'amy'})
        self.assertEqual(other.post(
            f'/api/inbox/customers/{self.customer_id}/thread', json={}).status_code, 404)
        self.assertEqual(other.get(
            f'/api/inbox/threads/{first["thread"]["id"]}').status_code, 404)

    def test_close_and_reopen_uses_same_thread(self):
        thread_id = self.open_thread()['thread']['id']
        closed = self.human.post(f'/api/inbox/threads/{thread_id}/close',
                                 json={'seen_revision': 0, 'note': '稍后'})
        self.assertEqual(closed.status_code, 200, closed.get_data(as_text=True))
        reopened = self.open_thread()
        self.assertTrue(reopened['reopened'])
        self.assertEqual(reopened['thread']['id'], thread_id)

    def test_service_close_facts_and_direct_writes_are_rejected(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id)
        for path, payload in [
            (f'/api/integrations/sela/threads/{thread_id}/close', {'summary': '完成'}),
            (f'/api/integrations/sela/threads/{thread_id}/facts',
             {'fact': 'note', 'arguments': {'text': 'x'}, 'source_message_id': message['id']}),
            (f'/api/customers/{self.customer_id}/follow_history',
             {'thread_id': thread_id, 'activity_content': 'x'}),
        ]:
            response = self.service.post(path, json=payload, headers=self.service_headers)
            self.assertEqual(response.status_code, 409, (path, response.get_data(as_text=True)))
            self.assertEqual(response.get_json()['error']['code'], 'customer_restricted')
        fetched = self.service.get(
            f'/api/integrations/sela/threads/{thread_id}', headers=self.service_headers)
        self.assertEqual(fetched.status_code, 200)
        self.assertEqual(fetched.get_json()['thread']['status'], 'open')

    def test_context_preloads_only_current_customer_and_attachment_scope(self):
        import io
        thread_id = self.open_thread()['thread']['id']
        upload = self.human.post(
            f'/api/customers/{self.customer_id}/files',
            data={'file': (io.BytesIO(b'customer attachment'), 'spec.pdf')},
            content_type='multipart/form-data')
        self.assertEqual(upload.status_code, 200, upload.get_data(as_text=True))
        other_id = self.create_customer('Other Customer')
        other_upload = self.human.post(
            f'/api/customers/{other_id}/files',
            data={'file': (io.BytesIO(b'other secret'), 'other.pdf')},
            content_type='multipart/form-data')
        self.assertEqual(other_upload.status_code, 200, other_upload.get_data(as_text=True))
        context = self.service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/context',
            headers=self.service_headers)
        self.assertEqual(context.status_code, 200, context.get_data(as_text=True))
        body = context.get_json()
        self.assertEqual(body['mode'], 'customer_restricted')
        self.assertEqual(body['customer']['id'], self.customer_id)
        self.assertNotIn('Other Customer', json.dumps(body, ensure_ascii=False))
        own_file = next(item for item in body['attachment_manifest'] if item['name'] == 'spec.pdf')
        got = self.service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/attachments/{own_file["file_object_id"]}',
            headers=self.service_headers)
        self.assertEqual(got.status_code, 200)
        self.assertEqual(got.data, b'customer attachment')
        got.close()
        pdf_text = self.service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/attachments/{own_file["file_object_id"]}/text',
            headers=self.service_headers)
        self.assertEqual(pdf_text.status_code, 422)  # route reached; the fake file is not a PDF
        pdf_text.close()
        other_thread = self.open_thread(other_id)['thread']['id']
        foreign = self.service.get(
            f'/api/integrations/sela/customer-threads/{other_thread}/attachments/{own_file["file_object_id"]}',
            headers=self.service_headers)
        self.assertEqual(foreign.status_code, 404)

    def test_memory_suggestion_confirmation_is_idempotent_and_undoable(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id, '建议记住客户偏好邮件')
        suggestion = self.suggest(
            thread_id, message['id'], 'memory',
            {'content': '客户偏好邮件', 'memory_key': 'channel'}, 'memory-1')
        first = self.decide(thread_id, suggestion['id'], payload={'content': '客户偏好邮件，周二联系'}, key='confirm-memory')
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        first_body = first.get_json()
        replay = self.decide(thread_id, suggestion['id'], payload={'content': '客户偏好邮件，周二联系'}, key='confirm-memory')
        self.assertEqual(replay.status_code, 200, replay.get_data(as_text=True))
        self.assertEqual(replay.get_json(), first_body)
        consumed = self.decide(thread_id, suggestion['id'], key='confirm-memory-2')
        self.assertEqual(consumed.status_code, 409)
        memories = self.human.get(f'/api/inbox/customer-threads/{thread_id}/memories').get_json()['memories']
        self.assertEqual([item['content'] for item in memories if item['active']], ['客户偏好邮件，周二联系'])
        undo = self.human.post(f'/api/undo/{first_body["undo_token"]}')
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        memories = self.human.get(f'/api/inbox/customer-threads/{thread_id}/memories').get_json()['memories']
        self.assertEqual([item for item in memories if item['active']], [])
        reapplied = self.decide(thread_id, suggestion['id'], payload={'content': '客户偏好邮件，周二联系'}, key='confirm-memory')
        self.assertEqual(reapplied.status_code, 200, reapplied.get_data(as_text=True))
        memories = self.human.get(f'/api/inbox/customer-threads/{thread_id}/memories').get_json()['memories']
        self.assertEqual([item['content'] for item in memories if item['active']], ['客户偏好邮件，周二联系'])

    def test_communication_and_task_require_real_confirmation_fields(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id)
        communication = self.suggest(
            thread_id, message['id'], 'communication',
            {'content': '已发送报价', 'channel': 'email', 'sent_at': '2026-11-30',
             'direction': 'outbound', 'sent_confirmed': True}, 'communication-1')
        denied = self.decide(thread_id, communication['id'], payload={'sent_confirmed': False}, key='communication-deny')
        self.assertEqual(denied.status_code, 400)
        accepted = self.decide(thread_id, communication['id'], key='communication-ok')
        self.assertEqual(accepted.status_code, 200, accepted.get_data(as_text=True))
        timeline = self.human.get(f'/api/customers/{self.customer_id}/timeline').get_json()['items']
        self.assertTrue(any('已发送报价' in str(item.get('content') or '') for item in timeline))
        suggestions_after = self.human.get(f'/api/inbox/customer-threads/{thread_id}/suggestions').get_json()['suggestions']
        self.assertEqual(next(item for item in suggestions_after if item['id'] == communication['id'])['status'], 'confirmed')
        task = self.suggest(
            thread_id, message['id'], 'task',
            {'title': '确认样品规格', 'due_date': '2026-12-02'}, 'task-1')
        missing_date = self.decide(thread_id, task['id'], payload={'due_date': None}, key='task-deny')
        self.assertEqual(missing_date.status_code, 400)
        created = self.decide(thread_id, task['id'], key='task-ok')
        self.assertEqual(created.status_code, 200, created.get_data(as_text=True))
        tasks = self.human.get(f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
        self.assertTrue(any(item['title'] == '确认样品规格' for item in tasks))

    def test_task_suggestion_can_reschedule_an_existing_task_and_undo(self):
        thread_id = self.open_thread()['thread']['id']
        created = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '盯 DHL 取件与派送', 'due_date': '2026-12-29',
            'reason': '原待办', 'reminder_type': 'follow_up'})
        self.assertIn(created.status_code, (200, 201), created.get_data(as_text=True))
        task_id = created.get_json()['id']
        message = self.ai_reply(thread_id, '年后再看 DHL 取件与派送')
        suggestion = self.suggest(
            thread_id, message['id'], 'task',
            {'title': '年后查 DHL 取件与派送', 'due_date': '2027-01-04', 'task_id': task_id,
             'reason': '年末放假'}, 'task-reschedule')
        confirmed = self.decide(thread_id, suggestion['id'], key='task-reschedule-ok')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        body = confirmed.get_json()
        self.assertEqual(body['result']['id'], task_id)
        tasks = self.human.get(f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
        open_ids = [item['id'] for item in tasks]
        self.assertEqual(open_ids.count(task_id), 1)
        self.assertFalse(any(item['title'] == '盯 DHL 取件与派送' for item in tasks))
        moved = next(item for item in tasks if item['id'] == task_id)
        self.assertEqual(moved['title'], '年后查 DHL 取件与派送')
        self.assertEqual(str(moved['remind_date'] or moved['due_date'])[:10], '2027-01-04')
        stored = next(item for item in self.human.get(
            f'/api/inbox/customer-threads/{thread_id}/suggestions').get_json()['suggestions']
            if item['id'] == suggestion['id'])
        self.assertEqual(stored['status'], 'confirmed')
        undo = self.human.post(f'/api/undo/{body["undo_token"]}')
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        restored = next(item for item in self.human.get(
            f'/api/customers/{self.customer_id}/tasks').get_json()['tasks'] if item['id'] == task_id)
        self.assertEqual(restored['title'], '盯 DHL 取件与派送')
        self.assertEqual(str(restored['remind_date'] or restored['due_date'])[:10], '2026-12-29')

    def test_task_suggestion_rejects_a_task_of_another_customer(self):
        thread_id = self.open_thread()['thread']['id']
        other_id = self.create_customer('Other Reschedule Customer')
        other_task = self.human.post(f'/api/customers/{other_id}/tasks', json={
            'title': '别的客户的待办', 'due_date': '2026-12-29'})
        self.assertIn(other_task.status_code, (200, 201), other_task.get_data(as_text=True))
        other_task_id = other_task.get_json()['id']
        message = self.ai_reply(thread_id, '改一下日期')
        suggestion = self.suggest(
            thread_id, message['id'], 'task',
            {'title': '挪到年后', 'due_date': '2027-01-04', 'task_id': other_task_id}, 'task-cross')
        rejected = self.decide(thread_id, suggestion['id'], key='task-cross-deny')
        self.assertEqual(rejected.status_code, 409, rejected.get_data(as_text=True))
        other_tasks = self.human.get(f'/api/customers/{other_id}/tasks').get_json()['tasks']
        untouched = next(item for item in other_tasks if item['id'] == other_task_id)
        self.assertEqual(str(untouched['remind_date'] or untouched['due_date'])[:10], '2026-12-29')
        stored = next(item for item in self.human.get(
            f'/api/inbox/customer-threads/{thread_id}/suggestions').get_json()['suggestions']
            if item['id'] == suggestion['id'])
        self.assertEqual(stored['status'], 'pending')
        # A completed or missing task cannot be moved either; the suggestion stays pending.
        self.human.put(f'/api/reminders/{other_task_id}', json={'activity_content': '已完成'})
        done = self.decide(thread_id, suggestion['id'], key='task-cross-done')
        self.assertEqual(done.status_code, 404, done.get_data(as_text=True))

    def test_task_suggestion_supersedes_older_pending_for_same_task(self):
        thread_id = self.open_thread()['thread']['id']
        created = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 A', 'due_date': '2026-12-29', 'reminder_type': 'follow_up'})
        self.assertIn(created.status_code, (200, 201), created.get_data(as_text=True))
        task_id = created.get_json()['id']
        message = self.ai_reply(thread_id, '这个待办要改期')
        first = self.suggest(thread_id, message['id'], 'task', {
            'title': '改到 1 月 4 日', 'due_date': '2027-01-04', 'task_id': task_id},
            'task-supersede-1')
        second = self.suggest(thread_id, message['id'], 'task', {
            'title': '改到 1 月 5 日', 'due_date': '2027-01-05', 'task_id': task_id},
            'task-supersede-2')
        stored = {item['id']: item for item in self.human.get(
            f'/api/inbox/customer-threads/{thread_id}/suggestions').get_json()['suggestions']}
        self.assertEqual(stored[first['id']]['status'], 'ignored')
        self.assertEqual(stored[second['id']]['status'], 'pending')
        rejected = self.decide(thread_id, first['id'], key='task-supersede-old')
        self.assertEqual(rejected.status_code, 409, rejected.get_data(as_text=True))
        self.assertEqual(rejected.get_json()['error']['code'], 'suggestion_already_consumed')
        tasks = self.human.get(f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
        untouched = next(item for item in tasks if item['id'] == task_id)
        self.assertEqual(untouched['title'], '跟进 A')
        self.assertEqual(str(untouched['remind_date'] or untouched['due_date'])[:10], '2026-12-29')
        accepted = self.decide(thread_id, second['id'], key='task-supersede-new')
        self.assertEqual(accepted.status_code, 200, accepted.get_data(as_text=True))
        tasks = self.human.get(f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
        moved = next(item for item in tasks if item['id'] == task_id)
        self.assertEqual(moved['title'], '改到 1 月 5 日')
        self.assertEqual(str(moved['remind_date'] or moved['due_date'])[:10], '2027-01-05')
        again = self.decide(thread_id, first['id'], key='task-supersede-old-2')
        self.assertEqual(again.status_code, 409, again.get_data(as_text=True))

    def test_task_suggestion_supersede_only_targets_the_same_explicit_task(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id, '同一天还有几件待办要新建')
        response = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/suggestions',
            json={'source_message_id': message['id'], 'suggestions': [
                {'type': 'task', 'idempotency_key': 'new-task-1',
                 'payload': {'title': '新建待办一', 'due_date': '2026-12-02'}},
                {'type': 'task', 'idempotency_key': 'new-task-2',
                 'payload': {'title': '新建待办二', 'due_date': '2026-12-03'}},
            ]}, headers=self.service_headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        made = response.get_json()['suggestions']
        self.assertEqual([item['status'] for item in made], ['pending', 'pending'])
        third = self.suggest(thread_id, message['id'], 'task', {
            'title': '新建待办三', 'due_date': '2026-12-04'}, 'new-task-3')
        stored = {item['id']: item for item in self.human.get(
            f'/api/inbox/customer-threads/{thread_id}/suggestions').get_json()['suggestions']}
        for item in made + [third]:
            self.assertEqual(stored[item['id']]['status'], 'pending')
        for index, item in enumerate(made + [third]):
            confirmed = self.decide(thread_id, item['id'], key=f'new-task-confirm-{index}')
            self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        titles = {item['title'] for item in self.human.get(
            f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']}
        self.assertTrue({'新建待办一', '新建待办二', '新建待办三'} <= titles)

    def test_task_suggestion_batch_supersede_reports_earlier_card_as_ignored(self):
        thread_id = self.open_thread()['thread']['id']
        task_id = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 A', 'due_date': '2026-12-29',
            'reminder_type': 'follow_up'}).get_json()['id']
        message = self.ai_reply(thread_id, '同一条回复里给了两次改期')
        response = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/suggestions',
            json={'source_message_id': message['id'], 'suggestions': [
                {'type': 'task', 'idempotency_key': 'batch-reschedule-1',
                 'payload': {'title': '改到 1 月 4 日', 'due_date': '2027-01-04', 'task_id': task_id}},
                {'type': 'task', 'idempotency_key': 'batch-reschedule-2',
                 'payload': {'title': '改到 1 月 5 日', 'due_date': '2027-01-05', 'task_id': task_id}},
            ]}, headers=self.service_headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        made = response.get_json()['suggestions']
        self.assertEqual([item['status'] for item in made], ['ignored', 'pending'])
        stored = {item['id']: item for item in self.human.get(
            f'/api/inbox/customer-threads/{thread_id}/suggestions').get_json()['suggestions']}
        self.assertEqual(stored[made[0]['id']]['status'], 'ignored')
        self.assertEqual(stored[made[1]['id']]['status'], 'pending')
        rejected = self.decide(thread_id, made[0]['id'], key='batch-reschedule-old')
        self.assertEqual(rejected.status_code, 409, rejected.get_data(as_text=True))

    def test_task_suggestion_validates_and_normalizes_task_id_at_creation(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id, '把待办改到年后')
        created = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 A', 'due_date': '2026-12-29', 'reminder_type': 'follow_up'})
        self.assertIn(created.status_code, (200, 201), created.get_data(as_text=True))
        task_id = created.get_json()['id']
        normalized = self.suggest(thread_id, message['id'], 'task', {
            'title': '改到年后', 'due_date': '2027-01-04', 'task_id': str(task_id)},
            'task-normalize')
        self.assertEqual(normalized['payload']['task_id'], task_id)
        self.assertIsInstance(normalized['payload']['task_id'], int)
        replay = self.suggest(thread_id, message['id'], 'task', {
            'title': '改到年后', 'due_date': '2027-01-04', 'task_id': str(task_id)},
            'task-normalize')
        self.assertEqual(replay['id'], normalized['id'])
        accepted = self.decide(thread_id, normalized['id'], key='task-normalize-ok')
        self.assertEqual(accepted.status_code, 200, accepted.get_data(as_text=True))
        moved = next(item for item in self.human.get(
            f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
            if item['id'] == task_id)
        self.assertEqual(moved['title'], '改到年后')
        self.assertEqual(str(moved['remind_date'] or moved['due_date'])[:10], '2027-01-04')
        for index, bad in enumerate(('abc', '0', '-3', '1.5', 0, -1, 1.5, True, ['1'])):
            response = self.service.post(
                f'/api/integrations/sela/customer-threads/{thread_id}/suggestions',
                json={'source_message_id': message['id'], 'suggestions': [{
                    'type': 'task',
                    'payload': {'title': '改期', 'due_date': '2027-01-04', 'task_id': bad},
                    'idempotency_key': f'task-bad-{index}'}]},
                headers=self.service_headers)
            self.assertEqual(response.status_code, 400, (bad, response.get_data(as_text=True)))
            error = response.get_json()['error']
            self.assertEqual(error['code'], 'invalid_request')
            self.assertIn('task_id', error['message'])
        blank = self.suggest(thread_id, message['id'], 'task', {
            'title': '新待办', 'due_date': '2027-01-04', 'task_id': '  '}, 'task-blank')
        self.assertNotIn('task_id', blank['payload'])

    def test_task_suggestion_reschedule_same_day_merge_keeps_both_actions_and_undo(self):
        thread_id = self.open_thread()['thread']['id']
        first_id = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 A', 'due_date': '2026-12-29', 'reason': 'A 原因',
            'reminder_type': 'follow_up'}).get_json()['id']
        second_id = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 B', 'due_date': '2026-12-30', 'reason': 'B 原因',
            'reminder_type': 'follow_up'}).get_json()['id']
        message = self.ai_reply(thread_id, '把 B 改到 12 月 29 日')
        suggestion = self.suggest(thread_id, message['id'], 'task', {
            'title': '跟进 B 改期', 'due_date': '2026-12-29', 'task_id': second_id,
            'reason': '年末放假'}, 'task-merge')
        confirmed = self.decide(thread_id, suggestion['id'], key='task-merge-ok')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        body = confirmed.get_json()
        self.assertEqual(body['result']['id'], first_id)
        tasks = self.human.get(f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
        self.assertEqual([item['id'] for item in tasks], [first_id])
        merged = tasks[0]
        self.assertIn('跟进 A', merged['title'])
        self.assertIn('跟进 B 改期', merged['title'])
        self.assertIn('跟进 A', merged['content'])
        self.assertIn('跟进 B 改期', merged['content'])
        for part in ('A 原因', 'B 原因', '年末放假'):
            self.assertIn(part, merged['reason'])
        self.assertEqual(str(merged['remind_date'] or merged['due_date'])[:10], '2026-12-29')
        undo = self.human.post(f'/api/undo/{body["undo_token"]}')
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        tasks = self.human.get(f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
        restored = {item['id']: item for item in tasks}
        self.assertEqual(set(restored), {first_id, second_id})
        self.assertEqual(restored[first_id]['title'], '跟进 A')
        self.assertEqual(restored[first_id]['content'], '跟进 A')
        self.assertEqual(restored[first_id]['reason'], 'A 原因')
        self.assertEqual(str(restored[first_id]['remind_date'] or restored[first_id]['due_date'])[:10], '2026-12-29')
        self.assertEqual(restored[second_id]['title'], '跟进 B')
        self.assertEqual(restored[second_id]['content'], '跟进 B')
        self.assertEqual(restored[second_id]['reason'], 'B 原因')
        self.assertEqual(str(restored[second_id]['remind_date'] or restored[second_id]['due_date'])[:10], '2026-12-30')

    def test_task_suggestion_create_same_day_merge_keeps_both_actions_and_undo(self):
        thread_id = self.open_thread()['thread']['id']
        first_id = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 A', 'due_date': '2026-12-29', 'reason': 'A 原因',
            'reminder_type': 'follow_up'}).get_json()['id']
        message = self.ai_reply(thread_id, '当天还要确认样品规格')
        suggestion = self.suggest(thread_id, message['id'], 'task', {
            'title': '确认样品规格', 'due_date': '2026-12-29', 'reason': '新原因'},
            'task-create-merge')
        confirmed = self.decide(thread_id, suggestion['id'], key='task-create-merge-ok')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        self.assertEqual(confirmed.get_json()['result']['id'], first_id)
        tasks = self.human.get(f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
        self.assertEqual(len(tasks), 1)
        merged = tasks[0]
        self.assertIn('跟进 A', merged['title'])
        self.assertIn('确认样品规格', merged['title'])
        self.assertIn('跟进 A', merged['content'])
        self.assertIn('确认样品规格', merged['content'])
        self.assertIn('A 原因', merged['reason'])
        self.assertIn('新原因', merged['reason'])
        undo = self.human.post(f'/api/undo/{confirmed.get_json()["undo_token"]}')
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        tasks = self.human.get(f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]['id'], first_id)
        self.assertEqual(tasks[0]['title'], '跟进 A')
        self.assertEqual(tasks[0]['content'], '跟进 A')
        self.assertEqual(tasks[0]['reason'], 'A 原因')

    def test_same_day_merge_dedups_reason_segments_and_keeps_long_content(self):
        thread_id = self.open_thread()['thread']['id']
        long_content = '旧正文' * 800
        first_id = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 A', 'due_date': '2026-12-29', 'reason': '共同原因',
            'reminder_type': 'follow_up'}).get_json()['id']
        patched = self.human.patch(f'/api/reminders/{first_id}', json={'content': long_content})
        self.assertEqual(patched.status_code, 200, patched.get_data(as_text=True))
        second_id = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 B', 'due_date': '2026-12-30', 'reason': '另一原因',
            'reminder_type': 'follow_up'}).get_json()['id']
        message = self.ai_reply(thread_id, '把 B 改到跟 A 同一天')
        suggestion = self.suggest(thread_id, message['id'], 'task', {
            'title': '跟进 B 改期', 'due_date': '2026-12-29', 'task_id': second_id,
            'reason': '共同原因'}, 'task-merge-dedup')
        confirmed = self.decide(thread_id, suggestion['id'], key='task-merge-dedup-ok')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        merged = next(item for item in self.human.get(
            f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
            if item['id'] == first_id)
        self.assertEqual(merged['reason'].count('共同原因'), 1, merged['reason'])
        self.assertIn('另一原因', merged['reason'])
        self.assertIn(long_content, merged['content'])
        self.assertIn('跟进 B 改期', merged['content'])
        self.assertIn('跟进 A', merged['title'])
        self.assertIn('跟进 B 改期', merged['title'])

    def test_task_suggestion_reschedule_merges_supplied_reason_and_keeps_old_when_absent(self):
        thread_id = self.open_thread()['thread']['id']
        task_id = self.human.post(f'/api/customers/{self.customer_id}/tasks', json={
            'title': '跟进 A', 'due_date': '2026-12-29', 'reason': '原待办原因',
            'reminder_type': 'follow_up'}).get_json()['id']
        message = self.ai_reply(thread_id, '年后再说')
        with_reason = self.suggest(thread_id, message['id'], 'task', {
            'title': '改到年后', 'due_date': '2027-01-04', 'task_id': task_id,
            'reason': '年末放假'}, 'task-reason-1')
        confirmed = self.decide(thread_id, with_reason['id'], key='task-reason-1-ok')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        moved = next(item for item in self.human.get(
            f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
            if item['id'] == task_id)
        self.assertIn('原待办原因', moved['reason'])
        self.assertIn('年末放假', moved['reason'])
        undo = self.human.post(f'/api/undo/{confirmed.get_json()["undo_token"]}')
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        restored = next(item for item in self.human.get(
            f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
            if item['id'] == task_id)
        self.assertEqual(restored['reason'], '原待办原因')
        without_reason = self.suggest(thread_id, message['id'], 'task', {
            'title': '改到年后', 'due_date': '2027-01-04', 'task_id': task_id}, 'task-reason-2')
        confirmed = self.decide(thread_id, without_reason['id'], key='task-reason-2-ok')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        moved = next(item for item in self.human.get(
            f'/api/customers/{self.customer_id}/tasks').get_json()['tasks']
            if item['id'] == task_id)
        self.assertEqual(moved['reason'], '原待办原因')

    def contacts_of(self, customer_id=None):
        customer_id = customer_id or self.customer_id
        return self.human.get(f'/api/customers/{customer_id}/contacts').get_json()

    def test_contact_card_creates_updates_and_undoes_a_contact(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id, '找到了采购负责人')
        suggestion = self.suggest(
            thread_id, message['id'], 'contact',
            {'name': 'Ana Rojas', 'title': '采购经理', 'email': 'ana@contoso.example',
             'note': '官网团队页找到'}, 'contact-1')
        confirmed = self.decide(thread_id, suggestion['id'], key='contact-ok')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        body = confirmed.get_json()
        contacts = self.contacts_of()
        saved = next(item for item in contacts if item['email'] == 'ana@contoso.example')
        self.assertEqual(saved['name'], 'Ana Rojas')
        self.assertEqual(saved['title'], '采购经理')
        self.assertEqual(saved['notes'], '来源：官网团队页找到')
        self.assertTrue(body['undo_token'])

        editing = self.suggest(
            thread_id, message['id'], 'contact',
            {'contact_id': saved['id'], 'title': '采购总监', 'note': '更新时看到他在领英'}, 'contact-2')
        updated = self.decide(thread_id, editing['id'], key='contact-edit')
        self.assertEqual(updated.status_code, 200, updated.get_data(as_text=True))
        again = next(item for item in self.contacts_of() if item['id'] == saved['id'])
        self.assertEqual(again['title'], '采购总监')
        self.assertEqual(again['notes'], '来源：官网团队页找到\n更新时看到他在领英')
        undo_edit = self.human.post(f'/api/undo/{updated.get_json()["undo_token"]}')
        self.assertEqual(undo_edit.status_code, 200, undo_edit.get_data(as_text=True))
        back = next(item for item in self.contacts_of() if item['id'] == saved['id'])
        self.assertEqual(back['title'], '采购经理')
        self.assertEqual(back['notes'], '来源：官网团队页找到')

        undo = self.human.post(f'/api/undo/{body["undo_token"]}')
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        self.assertFalse(any(item['email'] == 'ana@contoso.example' for item in self.contacts_of()))

    def test_confirmed_suggestion_keeps_the_edited_content_for_the_done_card(self):
        # 处理过的卡片还留在对话里，就要显示当初实际存下来的那一份，而不是助手原来说的那份。
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id, '建议记住客户偏好')
        suggestion = self.suggest(
            thread_id, message['id'], 'task',
            {'title': '确认样品规格', 'due_date': '2026-12-02'}, 'task-edited')
        edited = self.decide(thread_id, suggestion['id'],
                             payload={'title': '确认样品规格并回复客户', 'due_date': '2027-01-05'},
                             key='task-edited-ok')
        self.assertEqual(edited.status_code, 200, edited.get_data(as_text=True))
        saved = next(item for item in self.human.get(
            f'/api/inbox/customer-threads/{thread_id}/suggestions').get_json()['suggestions']
            if item['id'] == suggestion['id'])
        self.assertEqual(saved['status'], 'confirmed')
        self.assertEqual(saved['confirmed_payload']['title'], '确认样品规格并回复客户')
        self.assertEqual(saved['confirmed_payload']['due_date'], '2027-01-05')
        self.assertEqual(saved['payload']['title'], '确认样品规格', '助手原来提的那份要留着')
        self.assertTrue(saved['confirmed_at'])

        # 同一份建议再送一次（幂等重放）不算冲突：助手原来提的那份没被改过。
        replay = self.suggest(
            thread_id, message['id'], 'task',
            {'title': '确认样品规格', 'due_date': '2026-12-02'}, 'task-edited')
        self.assertEqual(replay['id'], suggestion['id'])

    def test_contact_card_saves_when_the_writer_returns_datetime_fields(self):
        # PostgreSQL contact rows carry datetime objects; the dialogue audit
        # column stores plain JSON, so the card must still save and replay.
        from unittest import mock
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id)
        suggestion = self.suggest(
            thread_id, message['id'], 'contact',
            {'name': 'Gabriel Quero', 'title': 'CEO / Owner, Grupo Quero',
             'linkedin': 'https://www.linkedin.com/in/gabriel-quero'}, 'contact-pg-time')
        real_snapshot = self.module._snapshot_entity

        def snapshot_with_datetime(conn, table, entity_id):
            snapshot = real_snapshot(conn, table, entity_id)
            if table == 'contacts' and isinstance(snapshot, dict):
                snapshot = {**snapshot, 'created_at': datetime.datetime(2026, 12, 22, 14, 50, 22)}
            return snapshot

        with mock.patch.object(self.module, '_snapshot_entity', side_effect=snapshot_with_datetime):
            confirmed = self.decide(thread_id, suggestion['id'], key='contact-pg-time')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        saved = next(item for item in self.contacts_of()
                     if item.get('linkedin') == 'https://www.linkedin.com/in/gabriel-quero')
        self.assertEqual(saved['name'], 'Gabriel Quero')

    def test_contact_card_needs_a_name_and_a_channel(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id)
        nameless = self.suggest(thread_id, message['id'], 'contact',
                                {'title': '采购'}, 'contact-bad-1')
        self.assertEqual(self.decide(thread_id, nameless['id'], key='contact-bad-1').status_code, 400)
        unreachable = self.suggest(thread_id, message['id'], 'contact',
                                   {'name': 'Ana Rojas'}, 'contact-bad-2')
        self.assertEqual(self.decide(thread_id, unreachable['id'], key='contact-bad-2').status_code, 400)

    def test_contact_card_treats_blank_contact_id_as_new_and_rejects_a_bad_id(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id)
        blank_id = self.suggest(
            thread_id, message['id'], 'contact',
            {'contact_id': '  ', 'name': 'Luis Prado', 'email': 'luis@contoso.example'}, 'contact-blank')
        created = self.decide(thread_id, blank_id['id'], key='contact-blank')
        self.assertEqual(created.status_code, 200, created.get_data(as_text=True))
        self.assertTrue(any(item['email'] == 'luis@contoso.example' for item in self.contacts_of()))
        bad_id = self.suggest(thread_id, message['id'], 'contact',
                              {'contact_id': 'abc', 'title': '采购'}, 'contact-bad-id')
        rejected = self.decide(thread_id, bad_id['id'], key='contact-bad-id')
        self.assertEqual(rejected.status_code, 400, rejected.get_data(as_text=True))

    def test_contact_card_cannot_edit_another_customers_contact(self):
        other_id = self.create_customer('Globex Demo')
        foreign = self.human.post(f'/api/customers/{other_id}/contacts', json={
            'name': 'Someone Else', 'email': 'someone@globex.example'})
        self.assertEqual(foreign.status_code, 201, foreign.get_data(as_text=True))
        foreign_id = foreign.get_json()['contact']['id']
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id)
        suggestion = self.suggest(
            thread_id, message['id'], 'contact',
            {'contact_id': foreign_id, 'title': '采购总监'}, 'contact-foreign')
        denied = self.decide(thread_id, suggestion['id'], key='contact-foreign')
        self.assertEqual(denied.status_code, 409, denied.get_data(as_text=True))
        untouched = next(item for item in self.contacts_of(other_id) if item['id'] == foreign_id)
        self.assertNotEqual(untouched['title'], '采购总监')
        pending = self.human.get(f'/api/inbox/customer-threads/{thread_id}/suggestions').get_json()['suggestions']
        self.assertEqual(next(item for item in pending if item['id'] == suggestion['id'])['status'], 'pending')

    def test_profile_card_updates_the_customer_and_undoes(self):
        thread_id = self.open_thread()['thread']['id']
        message = self.ai_reply(thread_id)
        suggestion = self.suggest(
            thread_id, message['id'], 'profile',
            {'industry': '卫浴分销', 'company_size': '50-200', 'profile': '总部在洛杉矶，做浴室柜分销'},
            'profile-1')
        confirmed = self.decide(thread_id, suggestion['id'], key='profile-ok')
        self.assertEqual(confirmed.status_code, 200, confirmed.get_data(as_text=True))
        customer = self.human.get(f'/api/customers/{self.customer_id}').get_json()
        self.assertEqual(customer['industry'], '卫浴分销')
        self.assertIn('洛杉矶', customer['profile'])
        undo = self.human.post(f'/api/undo/{confirmed.get_json()["undo_token"]}')
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        customer = self.human.get(f'/api/customers/{self.customer_id}').get_json()
        self.assertEqual(customer.get('industry'), '')

    def test_outbound_targets_and_reply_recording_are_scoped_idempotent_and_undoable(self):
        thread_id = self.open_thread()['thread']['id']
        contact = self.human.post(f'/api/customers/{self.customer_id}/contacts', json={
            'name': 'Mónica', 'email': 'buyer@contoso.example', 'is_primary': True})
        self.assertEqual(contact.status_code, 201, contact.get_data(as_text=True))
        import sqlite3
        conn = sqlite3.connect(db.get_user_db_path('hamid'))
        conn.row_factory = sqlite3.Row
        conn.execute(
            '''INSERT INTO outreach_emails (customer_id, subject, content, sent_date, reply_status,
                   recipient_email, external_source, external_id)
               VALUES (?, 'Outreach', 'Hello', '2026-12-01', 'bounced', 'dead@contoso.example', 'sela', 'source-not-an-email')''',
            (self.customer_id,))
        conn.commit()
        conn.close()
        targets = self.service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/outbound-targets',
            headers=self.service_headers)
        self.assertEqual(targets.status_code, 200, targets.get_data(as_text=True))
        rows = targets.get_json()['targets']
        self.assertEqual([row['email'] for row in rows], ['buyer@contoso.example', 'dead@contoso.example'])
        self.assertEqual(rows[0]['bounced'], False)
        self.assertTrue(rows[1]['bounced'])
        self.assertEqual(self.service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/outbound-targets',
            headers=self.service_headers).status_code, 200)
        self.assertEqual(self.module.app.test_client().get(
            f'/api/integrations/sela/customer-threads/{thread_id}/outbound-targets').status_code, 401)

        payload = {
            'idempotency_key': 'reply-record-1',
            'message_id': 'gmail-out-1',
            'to_email': 'buyer@contoso.example',
            'subject': 'Re: Acrylic sheets',
            'body': 'Hola Mónica, attach the catalogue.',
            'sent_at': '2026-12-15T10:00:00+08:00',
            'gmail_thread_id': 'gmail-thread-1',
            'in_reply_to': 'gmail-in-1',
        }
        first = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/outbound-replies',
            json=payload, headers={**self.service_headers, 'X-Idempotency-Key': 'reply-record-1'})
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        body = first.get_json()
        self.assertFalse(body['duplicate'])
        replay = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/outbound-replies',
            json=payload, headers={**self.service_headers, 'X-Idempotency-Key': 'reply-record-1'})
        self.assertEqual(replay.get_json(), body)
        duplicate = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/outbound-replies',
            json={**payload, 'idempotency_key': 'reply-record-2'},
            headers={**self.service_headers, 'X-Idempotency-Key': 'reply-record-2'})
        self.assertEqual(duplicate.status_code, 200, duplicate.get_data(as_text=True))
        self.assertTrue(duplicate.get_json()['duplicate'])
        self.assertEqual(duplicate.get_json()['activity_id'], body['activity_id'])
        timeline = self.human.get(f'/api/customers/{self.customer_id}/timeline').get_json()['items']
        rows = [item for item in timeline
                if '[Sela Customer Reply ID: gmail-out-1]' in str(item.get('content') or '')]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['direction'], 'outbound')
        self.assertEqual(rows[0]['activity_type'], 'email')
        self.assertEqual(rows[0]['source'], 'sela_customer_ai')
        self.assertIn('Hola Mónica, attach the catalogue.', rows[0]['content'])
        other_customer = self.create_customer('Other Customer')
        other_thread = self.open_thread(other_customer)['thread']['id']
        other = self.service.post(
            f'/api/integrations/sela/customer-threads/{other_thread}/outbound-replies',
            json={**payload, 'message_id': 'gmail-out-2', 'idempotency_key': 'reply-record-3'},
            headers={**self.service_headers, 'X-Idempotency-Key': 'reply-record-3'})
        self.assertEqual(other.status_code, 200, other.get_data(as_text=True))
        other_timeline = self.human.get(f'/api/customers/{other_customer}/timeline').get_json()['items']
        self.assertTrue(any('[Sela Customer Reply ID: gmail-out-2]' in str(item.get('content') or '')
                            for item in other_timeline))
        first_timeline = self.human.get(f'/api/customers/{self.customer_id}/timeline').get_json()['items']
        self.assertFalse(any('[Sela Customer Reply ID: gmail-out-2]' in str(item.get('content') or '')
                             for item in first_timeline))
        missing = self.service.post(
            '/api/integrations/sela/customer-threads/00000000-0000-4000-8000-000000000000/outbound-replies',
            json={**payload, 'message_id': 'gmail-out-3', 'idempotency_key': 'reply-record-5'},
            headers={**self.service_headers, 'X-Idempotency-Key': 'reply-record-5'})
        self.assertEqual(missing.status_code, 404)
        undo = self.human.post('/api/undo/' + body['undo_token'])
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        timeline = self.human.get(f'/api/customers/{self.customer_id}/timeline').get_json()['items']
        self.assertFalse(any('[Sela Customer Reply ID: gmail-out-1]' in str(item.get('content') or '')
                             for item in timeline))
        bad = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/outbound-replies',
            json={'idempotency_key': 'reply-record-4', 'message_id': 'x', 'to_email': 'buyer@contoso.example'},
            headers={**self.service_headers, 'X-Idempotency-Key': 'reply-record-4'})
        self.assertEqual(bad.status_code, 400)

    def draft_reply(self, thread_id, text='草稿', seen_revision=0, **draft):
        body = {
            'text': text,
            'seen_revision': seen_revision,
            'hints': {'draft': {
                'to': draft.get('to', 'buyer@contoso.example'),
                'subject': draft.get('subject', 'Re: Acrylic sheets'),
                'body': draft.get('body', 'Hello Ana, our sheets are 100% virgin material.'),
                'attachments': draft.get('attachments', ['catalog.pdf']),
                'summary': draft.get('summary', '回复客户我们提供 100% 新料亚克力板。'),
            }},
        }
        response = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json=body, headers=self.service_headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']['messages'][-1]

    def test_email_draft_card_confirmation_state_and_sent_timeline(self):
        thread_id = self.open_thread()['thread']['id']
        self.human.post(f'/api/customers/{self.customer_id}/contacts', json={
            'name': 'Ana', 'email': 'buyer@contoso.example', 'is_primary': True})
        card = self.draft_reply(thread_id, seen_revision=0)
        draft_id = card['id']
        self.assertEqual(card['hints']['draft']['draft_id'], draft_id)
        state = self.human.get(f'/api/inbox/customer-threads/{thread_id}/drafts')
        self.assertEqual(state.status_code, 200, state.get_data(as_text=True))
        drafts = state.get_json()['drafts']
        self.assertEqual(len(drafts), 1)
        self.assertEqual(drafts[0]['status'], 'draft')
        self.assertEqual(drafts[0]['draft_id'], draft_id)

        final_body = 'Hello Ana, our sheets are 100% virgin material and the catalogue is attached.'
        reply = self.human.post(f'/api/inbox/threads/{thread_id}/reply', json={
            'text': '发送这封邮件：Re: Acrylic sheets',
            'seen_revision': 1,
            'draft': {
                'draft_id': draft_id,
                'to': 'buyer@contoso.example',
                'subject': 'Re: Acrylic sheets',
                'body': final_body,
                'attachments': ['catalog.pdf'],
            },
            'idempotency_key': 'confirm-draft-1',
        })
        self.assertEqual(reply.status_code, 200, reply.get_data(as_text=True))
        message = reply.get_json()['message']
        self.assertEqual(message['role'], 'human')
        confirmation = message['hints']['draft_confirmation']
        self.assertEqual(confirmation['draft_id'], draft_id)
        self.assertEqual(confirmation['body'], final_body)
        self.assertEqual(confirmation['changed'], ['body'])
        self.assertEqual(reply.get_json()['thread']['awaiting'], 'sela')

        state = self.human.get(f'/api/inbox/customer-threads/{thread_id}/drafts').get_json()['drafts']
        self.assertEqual(state[0]['status'], 'confirmed')
        self.assertEqual(state[0]['body'], final_body)
        self.assertTrue(state[0]['edited'])
        self.assertEqual(state[0]['changed'], ['body'])
        self.assertEqual(state[0]['confirmation_message_id'], message['id'])
        confirmed_day = datetime.date.fromisoformat(state[0]['confirmed_at'][:10])
        self.assertEqual(state[0]['follow_up']['due_date'], (confirmed_day + datetime.timedelta(days=3)).isoformat())

        duplicate = self.human.post(f'/api/inbox/threads/{thread_id}/reply', json={
            'text': '再发一次', 'seen_revision': 2,
            'draft': {
                'draft_id': draft_id, 'to': 'buyer@contoso.example',
                'subject': 'Re: Acrylic sheets', 'body': final_body,
                'attachments': ['catalog.pdf'],
            },
        })
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(duplicate.get_json()['error']['code'], 'draft_already_confirmed')

        recorded = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/outbound-replies',
            json={
                'idempotency_key': 'reply-record-draft-1',
                'message_id': 'gmail-draft-1',
                'confirmed_by_message_id': message['id'],
                'to_email': 'buyer@contoso.example',
                'subject': 'Re: Acrylic sheets',
                'body': final_body,
                'sent_at': '2026-12-17T08:01:12+08:00',
            },
            headers={**self.service_headers, 'X-Idempotency-Key': 'reply-record-draft-1'})
        self.assertEqual(recorded.status_code, 200, recorded.get_data(as_text=True))
        self.assertEqual(recorded.get_json()['draft_id'], draft_id)
        state = self.human.get(f'/api/inbox/customer-threads/{thread_id}/drafts').get_json()['drafts']
        self.assertEqual(state[0]['status'], 'sent')
        self.assertEqual(state[0]['gmail_message_id'], 'gmail-draft-1')
        self.assertEqual(state[0]['sent_at'], '2026-12-17T08:01:12+08:00')
        self.assertTrue(state[0]['timeline_recorded'])
        self.assertEqual(state[0]['activity_id'], recorded.get_json()['activity_id'])
        self.assertTrue(state[0]['undo_token'])

    def test_non_latest_or_unknown_draft_cannot_be_confirmed(self):
        thread_id = self.open_thread()['thread']['id']
        first = self.draft_reply(thread_id, seen_revision=0, subject='第一封')
        second = self.draft_reply(thread_id, seen_revision=1, subject='第二封')
        stale = self.human.post(f'/api/inbox/threads/{thread_id}/reply', json={
            'text': '发送这封邮件：第一封', 'seen_revision': 2,
            'draft': {
                'draft_id': first['id'], 'to': 'buyer@contoso.example',
                'subject': '第一封', 'body': 'Hello', 'attachments': [],
            },
        })
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.get_json()['error']['code'], 'draft_not_latest')
        unknown = self.human.post(f'/api/inbox/threads/{thread_id}/reply', json={
            'text': '发送这封邮件：第二封', 'seen_revision': 2,
            'draft': {
                'draft_id': '00000000-0000-4000-8000-000000000000',
                'to': 'buyer@contoso.example', 'subject': '第二封',
                'body': 'Hello', 'attachments': [],
            },
        })
        self.assertEqual(unknown.status_code, 409)
        self.assertEqual(unknown.get_json()['error']['code'], 'draft_not_found')
        ok = self.human.post(f'/api/inbox/threads/{thread_id}/reply', json={
            'text': '发送这封邮件：第二封', 'seen_revision': 2,
            'draft': {
                'draft_id': second['id'], 'to': 'buyer@contoso.example',
                'subject': '第二封', 'body': 'Hello', 'attachments': [],
            },
        })
        self.assertEqual(ok.status_code, 200, ok.get_data(as_text=True))
        drafts = self.human.get(f'/api/inbox/customer-threads/{thread_id}/drafts').get_json()['drafts']
        self.assertEqual([item['status'] for item in drafts], ['draft', 'confirmed'])

    REPLY_DRAFT_TEXT = """收件人：buyer@contoso.example
主题：Re: Acrylic sheets inquiry
正文：
Hello Ana,

Thanks for your reply. Our cast acrylic sheets are 100% virgin material.

Best regards,
Hamid
附件：无
意思：回复客户：浇铸亚克力板 100% 新料，可提供规格。"""

    def service_reply_thread(self, source_id='reply-561', title=None, text=None,
                             customer_id=None):
        previous_user = db.get_current_user()
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            conn.execute(
                "INSERT INTO agent_prospect_profiles "
                "(legacy_user_id, source, source_id, customer_id) VALUES ('hamid', 'sela', ?, ?)",
                (source_id, customer_id or self.customer_id))
            conn.commit()
        finally:
            conn.close()
            db.set_db_user(previous_user)
        response = self.service.post(
            '/api/integrations/sela/threads',
            json={'title': title or 'Contoso Demo：客户回信了',
                  'text': text or self.REPLY_DRAFT_TEXT,
                  'subject': f'prospect:{source_id}',
                  'awaiting': 'sela', 'customer_reply_notice': True},
            headers=self.service_headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']

    def test_customer_reply_thread_markers_drafts_and_closed_reopen(self):
        thread = self.service_reply_thread()
        thread_id = thread['id']
        first_message = thread['messages'][0]
        self.assertTrue(thread['customer_dialogue'])
        self.assertEqual(thread['customer_id'], self.customer_id)
        draft = first_message['hints']['draft']
        self.assertEqual(draft['draft_id'], first_message['id'])
        self.assertEqual(draft['to'], 'buyer@contoso.example')
        self.assertEqual(draft['attachments'], [])

        detail = self.human.get(f'/api/inbox/threads/{thread_id}')
        self.assertEqual(detail.status_code, 200, detail.get_data(as_text=True))
        self.assertTrue(detail.get_json()['thread']['customer_dialogue'])
        self.assertEqual(detail.get_json()['thread']['customer_id'], self.customer_id)

        state = self.human.get(f'/api/inbox/customer-threads/{thread_id}/drafts')
        self.assertEqual(state.status_code, 200, state.get_data(as_text=True))
        drafts = state.get_json()['drafts']
        self.assertEqual(len(drafts), 1)
        self.assertEqual(drafts[0]['draft_id'], first_message['id'])
        self.assertEqual(drafts[0]['status'], 'draft')

        context = self.service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/context',
            headers=self.service_headers)
        self.assertEqual(context.status_code, 200, context.get_data(as_text=True))
        self.assertEqual(context.get_json()['mode'], 'customer_restricted')
        self.assertEqual(context.get_json()['customer']['id'], self.customer_id)

        closed = self.human.post(f'/api/inbox/threads/{thread_id}/close',
                                 json={'seen_revision': 1, 'note': '稍后'})
        self.assertEqual(closed.status_code, 200, closed.get_data(as_text=True))
        self.assertEqual(closed.get_json()['thread']['status'], 'closed')

        reply = self.human.post(f'/api/inbox/threads/{thread_id}/reply', json={
            'text': '发送这封邮件：Re: Acrylic sheets inquiry',
            'seen_revision': 1,
            'draft': {
                'draft_id': first_message['id'],
                'to': draft['to'], 'subject': draft['subject'],
                'body': draft['body'], 'attachments': [],
            },
            'idempotency_key': 'reply-thread-confirm-1',
        })
        self.assertEqual(reply.status_code, 200, reply.get_data(as_text=True))
        body = reply.get_json()
        self.assertEqual(body['thread']['status'], 'open')
        self.assertEqual(body['thread']['awaiting'], 'sela')
        self.assertIsNone(body['thread']['closed_summary'])
        confirmation = body['message']['hints']['draft_confirmation']
        self.assertEqual(confirmation['draft_id'], first_message['id'])
        self.assertEqual(confirmation['changed'], [])
        drafts = self.human.get(
            f'/api/inbox/customer-threads/{thread_id}/drafts').get_json()['drafts']
        self.assertEqual(drafts[0]['status'], 'confirmed')
        self.assertTrue(drafts[0]['follow_up']['due_date'])

        appended = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json={'text': self.REPLY_DRAFT_TEXT, 'seen_revision': 2,
                  'hints': {'draft': {
                      'to': 'buyer@contoso.example', 'subject': 'Re: Acrylic sheets inquiry',
                      'body': 'Hello Ana, our cast acrylic sheets are 100% virgin material.',
                      'attachments': [], 'summary': '回复客户我们提供 100% 新料板。'}}},
            headers=self.service_headers)
        self.assertEqual(appended.status_code, 200, appended.get_data(as_text=True))
        new_message = appended.get_json()['thread']['messages'][-1]
        self.assertEqual(new_message['hints']['draft']['draft_id'], new_message['id'])
        self.assertEqual(appended.get_json()['thread']['awaiting'], 'human')

        for path, payload in [
            (f'/api/integrations/sela/threads/{thread_id}/close', {'summary': '完成'}),
            (f'/api/integrations/sela/threads/{thread_id}/facts',
             {'fact': 'note', 'arguments': {'text': 'x'}, 'source_message_id': new_message['id']}),
            (f'/api/customers/{self.customer_id}/follow_history',
             {'thread_id': thread_id, 'activity_content': 'x'}),
        ]:
            response = self.service.post(path, json=payload, headers=self.service_headers)
            self.assertEqual(response.status_code, 409, (path, response.get_data(as_text=True)))
            self.assertEqual(response.get_json()['error']['code'], 'customer_restricted')
        rejected = self.service.post(
            f'/api/integrations/sela/threads/{thread_id}/messages',
            json={'text': '我先关掉', 'seen_revision': 3, 'awaiting': 'sela'},
            headers=self.service_headers)
        self.assertEqual(rejected.status_code, 409, rejected.get_data(as_text=True))
        self.assertEqual(rejected.get_json()['error']['code'], 'customer_restricted')

    def test_unmapped_reply_thread_stays_ordinary(self):
        response = self.service.post(
            '/api/integrations/sela/threads',
            json={'title': 'Nobody Co：客户回信了', 'text': self.REPLY_DRAFT_TEXT,
                  'subject': 'prospect:unmapped-reply'},
            headers=self.service_headers)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        thread = response.get_json()['thread']
        self.assertNotIn('customer_dialogue', thread)
        self.assertNotIn('customer_id', thread)
        self.assertIsNone(thread['messages'][0]['hints'])
        drafts = self.human.get(
            f'/api/inbox/customer-threads/{thread["id"]}/drafts')
        self.assertEqual(drafts.status_code, 404, drafts.get_data(as_text=True))
        reply = self.human.post(f'/api/inbox/threads/{thread["id"]}/reply', json={
            'text': '发送', 'seen_revision': 1,
            'draft': {'draft_id': thread['messages'][0]['id'], 'to': 'buyer@contoso.example',
                      'subject': 'Re', 'body': 'Hello', 'attachments': []},
        })
        self.assertEqual(reply.status_code, 400, reply.get_data(as_text=True))
        self.assertEqual(reply.get_json()['error']['code'], 'invalid_request')

    def test_summary_monotonic_and_exa_failure_degrades(self):
        from unittest.mock import patch
        thread_id = self.open_thread()['thread']['id']
        for index in range(20):
            self.ai_reply(thread_id, f'消息 {index + 1}', seen_revision=index)
        summary_payload = {'summarized_seq': 20, 'summary': '客户正在确认样品', 'idempotency_key': 'summary-20'}
        first = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/summary',
            json=summary_payload, headers=self.service_headers)
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        replay = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/summary',
            json=summary_payload, headers=self.service_headers)
        self.assertEqual(replay.get_json(), first.get_json())
        stale = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/summary',
            json={'summarized_seq': 20, 'summary': '倒退', 'idempotency_key': 'summary-20b'},
            headers=self.service_headers)
        self.assertEqual(stale.status_code, 409)
        undo_token = first.get_json()['undo_token']
        self.assertEqual(self.human.post('/api/undo/' + undo_token).status_code, 200)
        reapplied = self.service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/summary',
            json=summary_payload, headers=self.service_headers)
        self.assertEqual(reapplied.status_code, 200, reapplied.get_data(as_text=True))
        self.assertEqual(reapplied.get_json()['summarized_seq'], 20)
        with patch.object(self.module, 'exa_search', return_value=([], {'ok': False, 'error': 'network down'})):
            degraded = self.service.post(
                f'/api/integrations/sela/customer-threads/{thread_id}/public-search',
                json={'query': 'Contoso Demo acrylic'}, headers=self.service_headers)
        self.assertEqual(degraded.status_code, 200)
        self.assertTrue(degraded.get_json()['degraded'])
        self.assertEqual(degraded.get_json()['results'], [])
