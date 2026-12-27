import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

import db
from tests import pg_isolation


ROOT = Path(__file__).resolve().parents[1]


class WhatsNewApiTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        pg_isolation.fresh_database()
        db.init_all_dbs()
        spec = importlib.util.spec_from_file_location('trosa_whats_new_test_app', ROOT / 'app.py')
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)
        self.module.app.config.update(TESTING=True)
        self.module.schedule_safety_backup = lambda *_args, **_kwargs: None
        self.client = self.module.app.test_client()

    def tearDown(self):
        db.cancel_safety_backup()
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

    def login(self, user):
        client = self.module.app.test_client()
        response = client.post('/api/auth/login', json={'user': user})
        self.assertEqual(response.status_code, 200, response.get_json())
        return client

    def stored_seen(self, username):
        conn = db.get_system_db()
        try:
            row = conn.execute(
                'SELECT value FROM app_settings WHERE key=?',
                (f'whats_new_seen:{username}',),
            ).fetchone()
        finally:
            conn.close()
        return json.loads(row['value']) if row else None

    def test_updates_list_is_valid_and_entries_are_complete(self):
        updates = self.module.app_updates.UPDATES
        self.assertIsInstance(updates, list)
        self.assertTrue(updates)
        self.assertEqual(len({item['id'] for item in updates}), len(updates))
        self.assertEqual([item['date'] for item in updates], sorted((item['date'] for item in updates), reverse=True))
        for item in updates:
            self.assertEqual(
                {'id', 'date', 'title', 'summary', 'changes', 'steps'} - set(item),
                set(),
            )
            self.assertTrue(item['id'] and item['title'] and item['summary'])
            self.assertTrue(item['changes'])
            self.assertTrue(1 <= len(item['steps']) <= 4)
            self.assertNotIn('@', json.dumps(item, ensure_ascii=False))
        by_id = {item['id']: item for item in updates}
        self.assertEqual(updates[0]['id'], 'customer-ai-workbuddy-2026-12-26')
        workbuddy = by_id['customer-ai-workbuddy-2026-12-26']
        self.assertEqual(workbuddy['date'], '2026-12-26')
        self.assertEqual(workbuddy['title'], '客户对话能帮你查客户了')
        self.assertEqual(workbuddy['summary'], '发它一个官网，它会自己去查：找联系人、看进度、建待办、写邮件草稿。')
        self.assertEqual(workbuddy['demo'], 'workbuddy')
        self.assertEqual(len(workbuddy['changes']), 3)
        self.assertEqual(len(workbuddy['steps']), 3)
        self.assertEqual(workbuddy['action'], {'label': '去对话页登录', 'page': 'dialogue'})
        email = by_id['email-verify-2026-12-17']
        self.assertEqual(email['date'], '2026-12-17')
        self.assertEqual(email['title'], '邮箱核验上线')
        self.assertEqual(email['summary'], '粘贴多个邮箱，一次挑出能发的地址。')
        self.assertEqual(email['demo'], 'email-verify')
        self.assertEqual(len(email['changes']), 5)
        self.assertLessEqual(len(email['steps']), 4)
        self.assertEqual(email['action'], {'label': '去客户页试试', 'page': 'customers'})

    def test_requires_login_for_both_endpoints(self):
        client = self.module.app.test_client()
        self.assertEqual(client.get('/api/whats-new').status_code, 401)
        response = client.post('/api/whats-new/seen', json={'ids': ['email-verify-2026-12-17']})
        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.get_json()['login_required'], True)

    def test_get_returns_updates_and_current_member_seen(self):
        client = self.login('hamid')
        response = client.get('/api/whats-new')
        self.assertEqual(response.status_code, 200)
        data = response.get_json()
        self.assertEqual(data['updates'], self.module.app_updates.UPDATES)
        self.assertEqual(data['seen'], [])

    def test_seen_only_saves_known_ids_and_persists_per_member(self):
        hamid = self.login('hamid')
        known_id = self.module.app_updates.UPDATES[0]['id']
        response = hamid.post('/api/whats-new/seen', json={'ids': [known_id, 'unknown-id', known_id, 42]})
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(response.get_json()['seen'], [known_id])
        self.assertEqual(self.stored_seen('hamid'), [known_id])
        self.assertEqual(hamid.get('/api/whats-new').get_json()['seen'], [known_id])

        amy = self.login('amy')
        self.assertEqual(amy.get('/api/whats-new').get_json()['seen'], [])
        self.assertIsNone(self.stored_seen('amy'))
        amy_seen = amy.post('/api/whats-new/seen', json={'ids': [known_id]})
        self.assertEqual(amy_seen.status_code, 200)
        self.assertEqual(self.stored_seen('amy'), [known_id])
        self.assertEqual(self.stored_seen('hamid'), [known_id])

    def test_seen_ignores_unknown_ids_and_rejects_invalid_payload(self):
        client = self.login('hamid')
        response = client.post('/api/whats-new/seen', json={'ids': ['not-a-real-update']})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['seen'], [])
        self.assertEqual(self.stored_seen('hamid'), [])

        for payload in ({}, {'ids': 'email-verify-2026-12-17'}, {'ids': [None]}, []):
            response = client.post('/api/whats-new/seen', json=payload)
            if isinstance(payload, dict) and isinstance(payload.get('ids'), list):
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.get_json()['seen'], [])
            else:
                self.assertEqual(response.status_code, 400)


if __name__ == '__main__':
    unittest.main()
