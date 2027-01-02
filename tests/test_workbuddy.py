"""WorkBuddy member login/binding, model routing and Sela service scoping."""

import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db  # noqa: E402
import inbox_dialogue as dialogue  # noqa: E402
import workbuddy  # noqa: E402
from tests import pg_isolation  # noqa: E402

SERVICE_TOKEN = 'trosa_sela_workbuddy_test_token'


def load_app():
    spec = importlib.util.spec_from_file_location('trosa_workbuddy_test_app', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


class FakeGateway:
    """Small in-memory wb2api panel for login, groups, keys and overview."""

    def __init__(self):
        self.calls = []
        self.groups = []
        self.keys = {}
        self.overview = []
        self.poll_result = {'done': False, 'message': '等待授权'}

    def __call__(self, method, path, payload=None, timeout=20.0):
        self.calls.append((method, path, payload))
        if method == 'POST' and path == '/panel/api/login/start':
            realm = (payload or {}).get('realm') or 'cn'
            return {'url': f'https://workbuddy.example/login?realm={realm}', 'state': 'state-1'}
        if method == 'GET' and path.startswith('/panel/api/login/poll'):
            return dict(self.poll_result)
        if method == 'GET' and path == '/panel/api/groups':
            return {'groups': [dict(item) for item in self.groups]}
        if method == 'POST' and path == '/panel/api/groups':
            group = {'id': f'g{len(self.groups) + 1}', 'name': (payload or {}).get('name')}
            self.groups.append(group)
            return {'group': group}
        if method == 'POST' and path.startswith('/panel/api/accounts/'):
            return {'success': True}
        if method == 'GET' and path == '/panel/api/keys':
            return {'keys': [dict(item) for item in self.keys.values()]}
        if method == 'POST' and path == '/panel/api/keys':
            key_id = f'k{len(self.keys) + 1}'
            key = {'id': key_id, 'secret': 'wb_secret_' + key_id, **(payload or {})}
            self.keys[key_id] = key
            return {'key': dict(key)}
        if method == 'POST' and path.startswith('/panel/api/keys/'):
            key_id = path.rsplit('/', 1)[-1]
            key = {'id': key_id, 'secret': self.keys.get(key_id, {}).get('secret', 'wb_secret_' + key_id),
                   **(payload or {})}
            self.keys[key_id] = key
            return {'key': dict(key)}
        if method == 'GET' and path == '/panel/api/overview':
            return {'accounts': [dict(item) for item in self.overview]}
        raise AssertionError(f'unexpected gateway call {method} {path}')


class WorkBuddyModuleTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_env = {key: os.environ.get(key) for key in (
            'CRM_DB_PATH', 'WORKBUDDY_GATEWAY_CONFIG', 'WORKBUDDY_MEMBERS_FILE')}
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_DB_PATH', None)
        path = Path(self.tempdir.name)
        self.config_path = path / 'workbuddy-gateway.json'
        self.members_path = path / 'workbuddy-members.json'
        self.config_path.write_text(json.dumps({
            'url': 'http://127.0.0.1:7863', 'admin_key': 'test-admin-key'}), encoding='utf-8')
        os.environ['WORKBUDDY_GATEWAY_CONFIG'] = str(self.config_path)
        os.environ['WORKBUDDY_MEMBERS_FILE'] = str(self.members_path)
        self.gateway = FakeGateway()
        workbuddy._pending_logins.clear()
        self.patch = mock.patch.object(workbuddy, '_gateway_request', side_effect=self.gateway)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        db.set_db_user(None)
        db.DB_DIR = self.original_db_dir
        for key, value in self.original_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.tempdir.cleanup()

    def bind(self, username, uid, nickname='Member'):
        start = workbuddy.login_start(username)
        self.assertEqual(start['realm'], 'cn')
        self.gateway.poll_result = {
            'done': True, 'uid': uid, 'nickname': nickname, 'realm': 'cn',
            'credits': 80, 'credits_total': 500}
        return workbuddy.login_poll(username, start['state'])

    def test_login_binds_member_with_own_group_key_and_default_model(self):
        start = workbuddy.login_start('amy', 'global')
        # International realm is not offered; an old client asking for it still gets domestic.
        self.assertEqual(start['realm'], 'cn')
        self.assertEqual(self.gateway.calls[-1][2], {'realm': 'cn'})
        self.gateway.poll_result = {
            'done': True, 'uid': 'uid_amy', 'nickname': 'Amy WB', 'realm': 'cn',
            'credits': 80, 'credits_total': 500}
        polled = workbuddy.login_poll('amy', start['state'])
        self.assertTrue(polled['done'])
        status = polled['status']
        self.assertTrue(status['linked'])
        self.assertEqual(status['realm'], 'cn')
        self.assertEqual(status['realm_label'], '国内版')
        self.assertEqual(status['selected_model'], 'hy4.1-flash')
        self.assertNotIn('legacy_route', status)
        self.assertNotIn('api_key', status)
        self.assertNotIn('wb_secret', json.dumps(status, ensure_ascii=False))
        route = workbuddy.model_route('amy')
        self.assertTrue(route['success'])
        self.assertEqual(route['mode'], 'workbuddy')
        self.assertEqual(route['owner'], 'amy')
        self.assertFalse(route['can_send_email'])
        self.assertEqual(route['base_url'], 'http://127.0.0.1:7863/v1')
        self.assertEqual(route['model'], 'cn:hy4.1-flash')
        self.assertTrue(route.get('api_key'))
        key_inputs = [payload for method, path, payload in self.gateway.calls
                      if method == 'POST' and path == '/panel/api/keys']
        self.assertEqual(len(key_inputs), 1)
        self.assertEqual(key_inputs[0]['models'], workbuddy.KEY_MODELS)
        self.assertEqual(key_inputs[0]['allowed_targets'], ['workbuddy:cn'])
        self.assertEqual(key_inputs[0]['allowed_targets'], workbuddy.KEY_TARGETS)
        self.assertEqual(list(workbuddy.REALM_MODELS), ['cn'])
        self.assertEqual(len(key_inputs[0]['groups']), 1)
        self.assertEqual(oct(self.members_path.stat().st_mode & 0o777), '0o600')

    def test_disabled_gateway_account_requires_relogin_on_web_and_route(self):
        self.bind('amy', 'uid_amy', 'Amy WB')
        self.gateway.overview = [{
            'uid': 'uid_amy', 'nickname': 'Amy WB', 'realm': 'cn',
            'credits': 0, 'credits_total': 500, 'disabled': True,
            'disabled_reason': '12153 session dead'}]
        status = workbuddy.member_status('amy')
        self.assertFalse(status['linked'])
        self.assertTrue(status['needs_relogin'])
        self.assertIn('重新登录', status['message'])
        self.assertNotIn('api_key', status)
        self.assertNotIn('test-admin-key', json.dumps(status, ensure_ascii=False))
        route = workbuddy.model_route('amy')
        self.assertFalse(route['success'])
        self.assertEqual(route['mode'], 'workbuddy')
        self.assertEqual(route['owner'], 'amy')
        self.assertEqual(route['code'], 'workbuddy_not_linked')
        self.assertIn('重新登录', route['message'])
        # Account usable again (e.g. after re-login): status and route recover.
        self.gateway.overview[0]['disabled'] = False
        status = workbuddy.member_status('amy')
        self.assertTrue(status['linked'])
        self.assertFalse(status.get('needs_relogin'))
        self.assertTrue(workbuddy.model_route('amy')['success'])

    def test_gateway_overview_failure_fails_route_closed(self):
        self.bind('amy', 'uid_amy', 'Amy WB')

        def fail_overview(method, path, payload=None, timeout=20.0):
            if path == '/panel/api/overview':
                raise workbuddy.WorkBuddyError('gateway_error', '网关概览查询失败', 502)
            return self.gateway(method, path, payload, timeout)

        with mock.patch.object(workbuddy, '_gateway_request', side_effect=fail_overview), \
                mock.patch.object(workbuddy, '_sync_member_key') as sync_member_key:
            route = workbuddy.model_route('amy')

        self.assertFalse(route['success'])
        self.assertEqual(route['mode'], 'workbuddy')
        self.assertEqual(route['owner'], 'amy')
        self.assertFalse(route['can_send_email'])
        self.assertEqual(route['code'], 'gateway_error')
        self.assertEqual(route['message'], '网关概览查询失败')
        self.assertNotIn('api_key', route)
        sync_member_key.assert_not_called()

    def test_hamid_uses_own_workbuddy_route_and_keeps_send_permission(self):
        unlinked_hamid = workbuddy.model_route('hamid')
        self.assertFalse(unlinked_hamid['success'])
        self.assertEqual(unlinked_hamid['code'], 'workbuddy_not_linked')
        self.assertEqual(unlinked_hamid['owner'], 'hamid')
        self.bind('hamid', 'uid_hamid', 'Hamid WB')
        hamid = workbuddy.model_route('hamid')
        self.assertTrue(hamid['success'])
        self.assertEqual(hamid['mode'], 'workbuddy')
        self.assertEqual(hamid['owner'], 'hamid')
        self.assertTrue(hamid['can_send_email'])
        self.assertEqual(hamid['model'], 'cn:hy4.1-flash')
        self.bind('amy', 'uid_amy', 'Amy WB')
        self.assertFalse(workbuddy.model_route('amy')['can_send_email'])
        unlinked = workbuddy.model_route('kelley')
        self.assertFalse(unlinked['success'])
        self.assertEqual(unlinked['code'], 'workbuddy_not_linked')
        self.assertEqual(unlinked['owner'], 'kelley')

    def test_account_already_bound_to_another_member_is_refused(self):
        self.bind('amy', 'uid_shared')
        start = workbuddy.login_start('kelley')
        self.gateway.poll_result = {'done': True, 'uid': 'uid_shared', 'realm': 'cn'}
        with self.assertRaises(workbuddy.WorkBuddyError) as ctx:
            workbuddy.login_poll('kelley', start['state'])
        self.assertEqual(ctx.exception.code, 'account_in_use')
        self.assertNotIn('kelley', workbuddy._load_members())

    def test_model_choice_and_relogin_drops_old_account(self):
        self.bind('amy', 'uid_amy')
        changed = workbuddy.set_model('amy', 'deepseek-v4.1-flash')
        self.assertEqual(changed['status']['selected_model'], 'deepseek-v4.1-flash')
        self.assertEqual(workbuddy.model_route('amy')['model'], 'cn:deepseek-v4.1-flash')

        self.bind('kelley', 'uid_kelley')
        # Domestic accounts start on the free model; DeepSeek is an explicit choice.
        self.assertEqual(workbuddy.model_route('kelley')['model'], 'cn:hy4.1-flash')
        self.assertEqual(sorted(workbuddy.REALM_MODELS['cn']),
                         ['deepseek-v4.1-flash', 'hy4.1-flash'])
        chosen = workbuddy.set_model('kelley', 'deepseek-v4.1-flash')
        self.assertEqual(chosen['status']['selected_model'], 'deepseek-v4.1-flash')
        self.assertEqual(workbuddy.model_route('kelley')['model'], 'cn:deepseek-v4.1-flash')
        self.assertEqual(workbuddy.set_model('kelley', 'hy4.1-flash')['status']['selected_model'],
                         'hy4.1-flash')

        self.bind('amy', 'uid_amy_new')
        self.assertEqual(workbuddy.model_route('amy')['model'], 'cn:deepseek-v4.1-flash')
        paths = [(method, path) for method, path, _payload in self.gateway.calls if 'uid_amy/' in path or path.endswith('/uid_amy/remove')]
        self.assertTrue(any('uid_amy/groups' in path for _method, path in paths))
        self.assertTrue(any(path == '/panel/api/accounts/uid_amy/remove' for _method, path in paths))

    def test_group_and_key_names_do_not_collide_for_similar_usernames(self):
        usernames = ['amy', 'amy.', '张三', '李四', 'alexandertheking', 'alexanderthegreat']
        for index, username in enumerate(usernames):
            self.bind(username, f'uid_case_{index}')
        names = [workbuddy._group_name(name) for name in usernames]
        self.assertEqual(len(set(names)), len(usernames))
        for name in names:
            self.assertRegex(name, r'^trosa-[0-9a-f]{12}$')
        groups = [group['name'] for group in self.gateway.groups]
        self.assertEqual(len(set(groups)), len(usernames))
        key_names = [key['name'] for key in self.gateway.keys.values()]
        self.assertEqual(len(set(key_names)), len(usernames))

    def test_login_poll_state_is_bound_to_the_member_who_started_it(self):
        start = workbuddy.login_start('amy')
        self.gateway.poll_result = {'done': True, 'uid': 'uid_hijack', 'realm': 'cn'}
        with self.assertRaises(workbuddy.WorkBuddyError) as ctx:
            workbuddy.login_poll('kelley', start['state'])
        self.assertEqual(ctx.exception.code, 'invalid_request')
        self.assertEqual(workbuddy._load_members(), {})
        # The legitimate member can still finish the same login.
        polled = workbuddy.login_poll('amy', start['state'])
        self.assertTrue(polled['status']['linked'])

    def test_retired_free_model_moves_to_live_one_and_key_follows(self):
        # Bindings saved before WorkBuddy retired cn:hy4flash-free still say so.
        users = {
            'amy': {
                'username': 'amy', 'uid': 'uid_amy', 'nickname': 'Amy WB', 'realm': 'cn',
                'group_id': 'g1', 'key_id': 'k1', 'api_key': 'old-secret',
                'selected_model': 'hy4flash-free',
            },
        }
        workbuddy._save_members(users)
        self.gateway.keys['k1'] = {'id': 'k1', 'secret': 'old-secret', 'name': workbuddy._group_name('amy'),
                                   'models': ['hy4flash-free', 'deepseek-v4.1-flash'], 'groups': ['g1']}
        workbuddy._save_members(users)

        route = workbuddy.model_route('amy')
        self.assertTrue(route['success'])
        self.assertEqual(route['model'], 'cn:hy4.1-flash')
        self.assertEqual(route['model_id'], 'hy4.1-flash')
        self.assertEqual(route['label'], '混元 Hy4.1 Flash')
        # Same key id and secret: no re-login, only the allowed-model list changes.
        self.assertEqual(route['api_key'], 'old-secret')
        self.assertEqual(self.gateway.keys['k1']['models'], list(workbuddy.KEY_MODELS))
        saved = workbuddy._load_members()['amy']
        self.assertEqual(saved['key_id'], 'k1')
        self.assertEqual(saved['models_synced'], list(workbuddy.KEY_MODELS))

        status = workbuddy.member_status('amy')
        self.assertEqual(status['selected_model'], 'hy4.1-flash')
        self.assertEqual([item['id'] for item in status['models']],
                         ['hy4.1-flash', 'deepseek-v4.1-flash'])

    def test_status_when_gateway_not_configured_is_safe(self):
        self.config_path.unlink()
        status = workbuddy.member_status('amy')
        self.assertTrue(status['success'])
        self.assertFalse(status['configured'])
        route = workbuddy.model_route('amy')
        self.assertFalse(route['success'])


class WorkBuddyRouteTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        self.original_env = {key: os.environ.get(key) for key in (
            'CRM_DB_PATH', 'WORKBUDDY_GATEWAY_CONFIG', 'WORKBUDDY_MEMBERS_FILE')}
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_DB_PATH', None)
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
        root = Path(self.tempdir.name)
        self.config_path = root / 'workbuddy-gateway.json'
        self.members_path = root / 'workbuddy-members.json'
        self.config_path.write_text(json.dumps({
            'url': 'http://127.0.0.1:7863', 'admin_key': 'test-admin-key'}), encoding='utf-8')
        os.environ['WORKBUDDY_GATEWAY_CONFIG'] = str(self.config_path)
        os.environ['WORKBUDDY_MEMBERS_FILE'] = str(self.members_path)
        self.module = load_app()
        self.service = self.module.app.test_client()
        self.service_headers = {'Authorization': f'Bearer {SERVICE_TOKEN}'}
        self.amy = self.module.app.test_client()
        with self.amy.session_transaction() as session:
            session['user'] = 'amy'
        self.hamid = self.module.app.test_client()
        with self.hamid.session_transaction() as session:
            session['user'] = 'hamid'
        self.amy_customer = self._customer('amy', 'Amy Buyer', 'Amy Plastics')
        self._customer('amy', 'Amy Two', 'Amy Two Plastics')
        self._customer('hamid', 'Hamid One', 'Hamid One Plastics')
        self._customer('hamid', 'Hamid Two', 'Hamid Two Plastics')
        self.hamid_customer = self._customer('hamid', 'Hamid Buyer', 'Hamid Plastics')
        self.gateway = FakeGateway()
        self.gateway_patch = mock.patch.object(
            workbuddy, '_gateway_request', side_effect=self.gateway)
        self.gateway_patch.start()

    def tearDown(self):
        self.gateway_patch.stop()
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        for key, value in self.original_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.tempdir.cleanup()

    def _customer(self, user, name, company):
        db.set_db_user(user)
        conn = db.get_db()
        try:
            conn.execute('INSERT INTO customers (name, company) VALUES (?, ?)', (name, company))
            customer_id = conn.execute('SELECT max(id) FROM customers').fetchone()[0]
            conn.commit()
            return customer_id
        finally:
            conn.close()
            db.set_db_user(None)

    def _open_thread(self, client, customer_id, expect=200):
        response = client.post(f'/api/inbox/customers/{customer_id}/thread', json={})
        self.assertEqual(response.status_code, expect, response.get_data(as_text=True))
        return response.get_json().get('thread')

    def test_member_can_open_own_customer_ai_and_not_others(self):
        amy_thread = self._open_thread(self.amy, self.amy_customer)
        self.assertTrue(amy_thread and amy_thread['id'])
        self.assertEqual(amy_thread['title'], 'Amy Plastics')
        self._open_thread(self.amy, self.hamid_customer, expect=404)
        self._open_thread(self.hamid, self.hamid_customer)

    def test_service_customer_threads_list_returns_owner_and_scopes_thread_access(self):
        amy_thread = self._open_thread(self.amy, self.amy_customer)
        hamid_thread = self._open_thread(self.hamid, self.hamid_customer)
        listing = self.service.get('/api/integrations/sela/customer-threads?status=open',
                                   headers=self.service_headers)
        self.assertEqual(listing.status_code, 200, listing.get_data(as_text=True))
        rows = {item['id']: item for item in listing.get_json()['threads']}
        self.assertEqual(rows[amy_thread['id']].get('owner'), 'amy')
        self.assertEqual(rows[hamid_thread['id']].get('owner'), 'hamid')
        members = self.service.get('/api/integrations/sela/customer-threads?status=open&members_only=1',
                                   headers=self.service_headers)
        self.assertEqual(members.status_code, 200, members.get_data(as_text=True))
        member_rows = members.get_json()['threads']
        self.assertEqual([item['id'] for item in member_rows], [amy_thread['id']])
        self.assertEqual(member_rows[0]['owner'], 'amy')
        # Generic Sela thread read/write resolves the thread owner, not Hamid.
        read = self.service.get(f"/api/integrations/sela/threads/{amy_thread['id']}",
                                headers=self.service_headers)
        self.assertEqual(read.status_code, 200, read.get_data(as_text=True))
        self.assertEqual(read.get_json()['thread']['id'], amy_thread['id'])
        appended = self.service.post(
            f"/api/integrations/sela/threads/{amy_thread['id']}/messages",
            json={'text': '来自 sela 的回复', 'awaiting': 'human'},
            headers=self.service_headers)
        self.assertEqual(appended.status_code, 200, appended.get_data(as_text=True))
        after = self.service.get(f"/api/integrations/sela/threads/{amy_thread['id']}",
                                 headers=self.service_headers).get_json()['thread']
        self.assertTrue(any(item.get('text') == '来自 sela 的回复' for item in after['messages']))

    def test_model_route_service_endpoint_resolves_owner_route_and_default_for_hamid(self):
        amy_thread = self._open_thread(self.amy, self.amy_customer)
        hamid_thread = self._open_thread(self.hamid, self.hamid_customer)
        unlinked = self.service.get(
            f"/api/integrations/sela/customer-threads/{amy_thread['id']}/model-route",
            headers=self.service_headers)
        self.assertEqual(unlinked.status_code, 200)
        self.assertFalse(unlinked.get_json()['success'])
        self.assertEqual(unlinked.get_json()['owner'], 'amy')

        hamid_unlinked = self.service.get(
            f"/api/integrations/sela/customer-threads/{hamid_thread['id']}/model-route",
            headers=self.service_headers).get_json()
        self.assertFalse(hamid_unlinked['success'])
        self.assertEqual(hamid_unlinked['owner'], 'hamid')
        self.assertEqual(hamid_unlinked['code'], 'workbuddy_not_linked')

        workbuddy._save_members({
            'amy': {
                'username': 'amy', 'uid': 'uid_amy', 'nickname': 'Amy WB', 'realm': 'cn',
                'group_id': 'g1', 'key_id': 'k1', 'api_key': 'test-member-key',
                'selected_model': 'hy4.1-flash'},
            'hamid': {
                'username': 'hamid', 'uid': 'uid_hamid', 'nickname': 'Hamid WB', 'realm': 'cn',
                'group_id': 'g2', 'key_id': 'k2', 'api_key': 'test-hamid-key',
                'selected_model': 'hy4.1-flash'},
        })
        linked = self.service.get(
            f"/api/integrations/sela/customer-threads/{amy_thread['id']}/model-route",
            headers=self.service_headers).get_json()
        self.assertTrue(linked['success'])
        self.assertEqual(linked['mode'], 'workbuddy')
        self.assertEqual(linked['owner'], 'amy')
        self.assertEqual(linked['model'], 'cn:hy4.1-flash')
        self.assertFalse(linked['can_send_email'])
        self.assertTrue(linked.get('api_key'))
        hamid = self.service.get(
            f"/api/integrations/sela/customer-threads/{hamid_thread['id']}/model-route",
            headers=self.service_headers).get_json()
        self.assertTrue(hamid['success'])
        self.assertEqual(hamid['mode'], 'workbuddy')
        self.assertEqual(hamid['owner'], 'hamid')
        self.assertEqual(hamid['model'], 'cn:hy4.1-flash')
        self.assertTrue(hamid['can_send_email'])
        self.assertTrue(hamid.get('api_key'))

    def test_model_route_service_endpoint_also_resolves_human_note_thread(self):
        created = self.hamid.post('/api/inbox/threads', json={'text': '记一笔：今天和客户通了电话'})
        self.assertEqual(created.status_code, 200, created.get_data(as_text=True))
        note = created.get_json()['thread']
        self.assertTrue(note['subject'].startswith('note:'))
        unlinked = self.service.get(
            f"/api/integrations/sela/customer-threads/{note['id']}/model-route",
            headers=self.service_headers)
        self.assertEqual(unlinked.status_code, 200, unlinked.get_data(as_text=True))
        self.assertFalse(unlinked.get_json()['success'])
        self.assertEqual(unlinked.get_json()['owner'], 'hamid')
        self.assertEqual(unlinked.get_json()['code'], 'workbuddy_not_linked')
        workbuddy._save_members({
            'hamid': {
                'username': 'hamid', 'uid': 'uid_hamid', 'nickname': 'Hamid WB', 'realm': 'cn',
                'group_id': 'g2', 'key_id': 'k2', 'api_key': 'test-hamid-key',
                'selected_model': 'deepseek-v4.1-flash'},
        })
        linked = self.service.get(
            f"/api/integrations/sela/customer-threads/{note['id']}/model-route",
            headers=self.service_headers).get_json()
        self.assertTrue(linked['success'])
        self.assertEqual(linked['mode'], 'workbuddy')
        self.assertEqual(linked['owner'], 'hamid')
        self.assertEqual(linked['model'], 'cn:deepseek-v4.1-flash')
        self.assertTrue(linked['can_send_email'])

    def _member_followup(self, user, subject, title, text, customer_id):
        db.set_db_user(user)
        conn = db.get_db()
        try:
            body = dialogue.create_thread(
                conn,
                payload={'subject': subject, 'title': title, 'text': text,
                         'refs': [{'type': 'customer', 'id': str(customer_id)}]},
                idempotency_key=f'followup:{user}:{subject}')
            conn.commit()
            return body['thread']
        finally:
            conn.close()
            db.set_db_user(None)

    def _reply_as(self, client, thread, text):
        response = client.post(f"/api/inbox/threads/{thread['id']}/reply", json={
            'text': text, 'seen_revision': thread['revision']})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']

    def test_member_followup_thread_enters_member_queue_and_owner_scoped_routes(self):
        thread = self._member_followup(
            'amy', 'followup:2026-12-29', '今天可能该联系的客户',
            '今天这几位客户可能该联系了：\n· Amy Plastics', self.amy_customer)
        thread = self._reply_as(self.amy, thread, '昨天和客户确认了寄送文件地址，今天文件发出')
        self.assertEqual((thread['awaiting'], thread['revision']), ('sela', 2))
        plain = self.service.get('/api/integrations/sela/customer-threads?status=open',
                                 headers=self.service_headers).get_json()['threads']
        self.assertEqual(plain, [])
        listed = self.service.get(
            '/api/integrations/sela/customer-threads?status=open&awaiting=sela&member_threads=1',
            headers=self.service_headers)
        self.assertEqual(listed.status_code, 200, listed.get_data(as_text=True))
        self.assertTrue(listed.get_json().get('member_threads_supported'))
        rows = listed.get_json()['threads']
        self.assertEqual([item['id'] for item in rows], [thread['id']])
        self.assertEqual(rows[0]['owner'], 'amy')
        idle_members = self.service.get(
            '/api/integrations/sela/customer-threads?status=open&members_only=1&member_threads=1',
            headers=self.service_headers).get_json()['threads']
        self.assertEqual(idle_members, [])
        members = self.service.get(
            '/api/integrations/sela/customer-threads?status=open&awaiting=sela&members_only=1&member_threads=1',
            headers=self.service_headers).get_json()['threads']
        self.assertEqual([item['id'] for item in members], [thread['id']])
        read = self.service.get(f"/api/integrations/sela/threads/{thread['id']}",
                                headers=self.service_headers)
        self.assertEqual(read.status_code, 200, read.get_data(as_text=True))
        self.assertTrue(any(item.get('text', '').startswith('昨天和客户确认') for item in read.get_json()['thread']['messages']))
        workbuddy._save_members({
            'amy': {'username': 'amy', 'uid': 'uid_amy', 'nickname': 'Amy WB', 'realm': 'cn',
                    'group_id': 'g1', 'key_id': 'k1', 'api_key': 'test-member-key',
                    'selected_model': 'hy4.1-flash'},
        })
        route = self.service.get(
            f"/api/integrations/sela/customer-threads/{thread['id']}/model-route",
            headers=self.service_headers).get_json()
        self.assertTrue(route['success'])
        self.assertEqual((route['owner'], route['mode'], route['can_send_email']), ('amy', 'workbuddy', False))
        appended = self.service.post(
            f"/api/integrations/sela/threads/{thread['id']}/messages",
            json={'text': '记下了。', 'awaiting': 'human'}, headers=self.service_headers)
        self.assertEqual(appended.status_code, 200, appended.get_data(as_text=True))
        self._finish_member_reply(thread, appended.get_json()['thread'])
        self.assertEqual(self.service.get(
            f"/api/integrations/sela/customer-threads/{thread['id']}/model-route",
            headers=self.service_headers).status_code, 404)

    def _finish_member_reply(self, thread, posted):
        tid = thread['id']
        url = f'/api/integrations/sela/threads/{tid}'
        headers = self.service_headers
        self.assertEqual(self.service.get(url, headers=headers).status_code, 200)
        self.assertEqual(self.service.post(url + '/messages', headers=headers,
                                           json={'text': '重复'}).status_code, 404)
        self.assertEqual(self.service.post(url + '/close', headers=headers,
                         json={'summary': '已记录', 'seen_revision': thread['revision']}).status_code, 409)
        closed = self.service.post(url + '/close', headers=headers,
                                   json={'summary': '已记录', 'seen_revision': posted['revision']})
        self.assertEqual(closed.status_code, 200, closed.get_data(as_text=True))
        self.assertEqual(self.service.post(url + '/progress', headers=headers,
                                           json={'clear': True}).status_code, 200)
        self.assertEqual(self.service.get('/api/gateway/whoami', headers={
            **headers, 'X-Trosa-Thread-Id': tid}).status_code, 401)
        self.assertEqual(self.hamid.get(f'/api/inbox/threads/{tid}').status_code, 404)
        for response in (self.service.get(url, headers=headers), self.amy.get(f'/api/inbox/threads/{tid}')):
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            actual = response.get_json()['thread']
            self.assertEqual(actual['status'], 'closed')
            self.assertEqual(actual['revision'], thread['revision'] + 1)
            self.assertEqual(actual['messages'][-1]['role'], 'sela')
            self.assertEqual(actual['messages'][-1]['text'], '记下了。')

        with mock.patch.object(self.module, 'MEMBER_THREAD_LEASE_SECONDS', -1):
            self.assertEqual(self.service.get(url, headers=headers).status_code, 404)

    def test_member_note_completion_requires_visible_reply(self):
        note = self.amy.post('/api/inbox/threads', json={'text': '请记录沟通'}).get_json()['thread']
        url = f"/api/integrations/sela/threads/{note['id']}"
        premature = self.service.post(url + '/close', json={'summary': '完成'}, headers=self.service_headers)
        self.assertEqual(premature.status_code, 409)
        posted = self.service.post(url + '/messages', json={'text': '记下了。'}, headers=self.service_headers)
        self._finish_member_reply(note, posted.get_json()['thread'])

    def test_member_note_thread_enters_member_queue_and_owner_scoped_routes(self):
        created = self.amy.post('/api/inbox/threads', json={'text': '帮我记一下今天和客户通了电话'})
        self.assertEqual(created.status_code, 200, created.get_data(as_text=True))
        note = created.get_json()['thread']
        self.assertTrue(note['subject'].startswith('note:'))
        plain = self.service.get('/api/integrations/sela/customer-threads?status=open&awaiting=sela',
                                 headers=self.service_headers).get_json()['threads']
        self.assertEqual(plain, [])
        listed = self.service.get(
            '/api/integrations/sela/customer-threads?status=open&awaiting=sela&member_threads=1',
            headers=self.service_headers).get_json()['threads']
        self.assertEqual([item['id'] for item in listed], [note['id']])
        self.assertEqual(listed[0]['owner'], 'amy')
        read = self.service.get(f"/api/integrations/sela/threads/{note['id']}",
                                headers=self.service_headers)
        self.assertEqual(read.status_code, 200, read.get_data(as_text=True))
        route = self.service.get(
            f"/api/integrations/sela/customer-threads/{note['id']}/model-route",
            headers=self.service_headers).get_json()
        self.assertEqual(route['owner'], 'amy')

    def test_thread_gateway_principal_scopes_crm_to_thread_owner_only(self):
        followup = self._member_followup(
            'amy', 'followup:2026-12-29', '今天可能该联系的客户',
            '今天这几位客户可能该联系了：\n· Amy Plastics', self.amy_customer)
        early_headers = {**self.service_headers, 'X-Trosa-Thread-Id': followup['id']}
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=early_headers).status_code, 401)
        followup = self._reply_as(self.amy, followup, '昨天和客户确认了寄送文件地址，今天文件发出')
        thread_headers = {**self.service_headers, 'X-Trosa-Thread-Id': followup['id']}
        # Waiting for Sela is not enough: without a live Sela run lease the gateway is refused.
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=thread_headers).status_code, 401)
        progress = self.service.post(
            f"/api/integrations/sela/threads/{followup['id']}/progress",
            json={'text': '正在处理', 'marks': [], 'run_id': 'run-1', 'seq': 1},
            headers=self.service_headers)
        self.assertEqual(progress.status_code, 200, progress.get_data(as_text=True))
        whoami = self.service.get('/api/gateway/whoami', headers=thread_headers)
        self.assertEqual(whoami.status_code, 200, whoami.get_data(as_text=True))
        self.assertEqual(whoami.get_json()['data']['user'], 'amy')
        self.assertEqual(set(whoami.get_json()['data']['scopes']), {'crm:read', 'crm:write'})
        own = self.service.get('/api/gateway/customers?query=Amy', headers=thread_headers).get_json()
        self.assertEqual({item['company'] for item in own['data']['customers']},
                         {'Amy Plastics', 'Amy Two Plastics'})
        other = self.service.get('/api/gateway/customers?query=Hamid', headers=thread_headers).get_json()
        self.assertEqual(other['data']['customers'], [])
        written = self.service.post('/api/gateway/actions', headers={
            **thread_headers, 'Idempotency-Key': 'followup-comm-1'},
            json={'action': 'record_communication', 'customer_id': self.amy_customer,
                  'payload': {'content': '和客户确认寄送文件地址，今天文件发出', 'type': 'whatsapp',
                              'direction': 'outbound', 'date': '2026-12-30'}})
        self.assertEqual(written.status_code, 201, written.get_data(as_text=True))
        self.assertTrue(written.get_json()['success'])
        action = written.get_json()['data']['action']
        self.assertEqual((action['status'], action['type'], action['customer_id'], action['related_type']),
                         ('completed', 'record_communication', self.amy_customer, 'follow_up_log'))
        self.assertTrue(action['related_id'])
        action_id = action['id']
        self.assertTrue(action_id.startswith('agact_'))
        db.set_db_user('amy')
        conn = db.get_db()
        try:
            self.assertEqual(conn.execute(
                'SELECT COUNT(*) FROM follow_up_logs WHERE customer_id=?', (self.amy_customer,)).fetchone()[0], 1)
            self.assertEqual(conn.execute(
                'SELECT token_id FROM agent_actions WHERE action_id=?', (action_id,)).fetchone()[0], 'sela-thread')
        finally:
            conn.close()
            db.set_db_user(None)
        undone = self.service.post(f'/api/gateway/actions/{action_id}/undo', headers=thread_headers)
        self.assertEqual(undone.status_code, 200, undone.get_data(as_text=True))
        self.assertEqual(self.service.get('/api/gateway/whoami', headers={
            **self.service_headers, 'X-Trosa-Thread-Id': '99999999-9999-4999-8999-999999999999'}).status_code, 401)
        hamid_followup = self._member_followup(
            'hamid', 'followup:2026-12-29', '今天可能该联系的客户',
            '今天这几位客户可能该联系了：\n· Hamid Plastics', self.hamid_customer)
        hamid_followup = self._reply_as(self.hamid, hamid_followup, '今天联系了 Hamid Plastics')
        hamid_headers = {**self.service_headers, 'X-Trosa-Thread-Id': hamid_followup['id']}
        self.assertEqual(self.service.post(
            f"/api/integrations/sela/threads/{hamid_followup['id']}/progress",
            json={'text': '正在处理', 'marks': [], 'run_id': 'hamid-run', 'seq': 1},
            headers=self.service_headers).status_code, 200)
        hamid_written = self.service.post('/api/gateway/actions', headers={
            **hamid_headers, 'Idempotency-Key': 'hamid-followup-comm-1'},
            json={'action': 'record_communication', 'customer_id': self.hamid_customer,
                  'payload': {'content': 'Hamid 跟进记录', 'type': 'whatsapp',
                              'direction': 'outbound', 'date': '2026-12-30'}})
        self.assertEqual(hamid_written.status_code, 201, hamid_written.get_data(as_text=True))
        hamid_action = hamid_written.get_json()['data']['action']['id']
        # A thread principal can only undo its own owner's action, never another member's.
        self.assertEqual(self.service.post(
            f'/api/gateway/actions/{hamid_action}/undo', headers=thread_headers).status_code, 404)
        self.assertEqual(self.service.post(
            f'/api/gateway/actions/{hamid_action}/undo', headers=hamid_headers).status_code, 200)
        # No thread header, wrong credential, a customer thread or a closed thread never gets gateway scope.
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=self.service_headers).status_code, 401)
        bad_token = {**thread_headers, 'Authorization': 'Bearer wrong-token'}
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=bad_token).status_code, 401)
        customer_thread = self._open_thread(self.amy, self.amy_customer)
        customer_headers = {**self.service_headers, 'X-Trosa-Thread-Id': customer_thread['id']}
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=customer_headers).status_code, 401)
        posted = self.service.post(f"/api/integrations/sela/threads/{followup['id']}/messages",
                              json={'text': '已记到客户沟通记录'}, headers=self.service_headers)
        self.assertEqual(posted.status_code, 200, posted.get_data(as_text=True))
        closed = self.service.post(
            f"/api/integrations/sela/threads/{followup['id']}/close",
            json={'summary': '记好了'}, headers=self.service_headers)
        self.assertEqual(closed.status_code, 200, closed.get_data(as_text=True))
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=thread_headers).status_code, 401)

    def test_disabled_or_rotated_service_token_loses_thread_gateway_scope(self):
        followup = self._member_followup(
            'amy', 'followup:2026-12-30', '今天可能该联系的客户',
            '今天这几位客户可能该联系了：\n· Amy Plastics', self.amy_customer)
        followup = self._reply_as(self.amy, followup, '今天联系了 Amy Plastics')
        headers = {**self.service_headers, 'X-Trosa-Thread-Id': followup['id']}
        self.assertEqual(self.service.post(
            f"/api/integrations/sela/threads/{followup['id']}/progress",
            json={'text': '正在处理', 'marks': [], 'run_id': 'run-2', 'seq': 1},
            headers=self.service_headers).status_code, 200)
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 200)
        conn = db.get_system_db()
        try:
            record = json.loads(conn.execute(
                "SELECT value FROM app_settings WHERE key='integration_token:sela:hamid'").fetchone()[0])
            conn.execute(
                "UPDATE app_settings SET value=? WHERE key='integration_token:sela:hamid'",
                (json.dumps({**record, 'enabled': False}),))
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 401)
        conn = db.get_system_db()
        try:
            conn.execute(
                "UPDATE app_settings SET value=? WHERE key='integration_token:sela:hamid'",
                (json.dumps({**record, 'enabled': True,
                             'token_sha256': hashlib.sha256(b'rotated-service-token').hexdigest()}),))
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 401)

    def test_stale_member_run_lease_and_empty_owner_are_refused(self):
        followup = self._member_followup(
            'amy', 'followup:2026-12-31', '今天可能该联系的客户',
            '今天这几位客户可能该联系了：\n· Amy Plastics', self.amy_customer)
        followup = self._reply_as(self.amy, followup, '今天联系了 Amy Plastics')
        headers = {**self.service_headers, 'X-Trosa-Thread-Id': followup['id']}
        self.assertEqual(self.service.post(
            f"/api/integrations/sela/threads/{followup['id']}/progress",
            json={'text': '正在处理', 'marks': [], 'run_id': 'run-stale', 'seq': 1},
            headers=self.service_headers).status_code, 200)
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 200)
        cleared = self.service.post(
            f"/api/integrations/sela/threads/{followup['id']}/progress",
            json={'clear': True}, headers=self.service_headers)
        self.assertEqual(cleared.status_code, 200, cleared.get_data(as_text=True))
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 401)
        self.assertEqual(self.service.post(
            f"/api/integrations/sela/threads/{followup['id']}/progress",
            json={'text': '正在处理', 'marks': [], 'run_id': 'run-stale', 'seq': 1},
            headers=self.service_headers).status_code, 200)
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 200)
        db.set_db_user('amy')
        conn = db.get_db()
        try:
            conn.execute("UPDATE inbox_thread_progress SET at='2020-01-01T00:00:00Z' WHERE thread_id=?",
                         (followup['id'],))
            conn.commit()
        finally:
            conn.close()
            db.set_db_user(None)
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 401)
        for bad_at in ('not-a-timestamp', '2999-01-01T00:00:00Z'):
            db.set_db_user('amy')
            conn = db.get_db()
            try:
                conn.execute("UPDATE inbox_thread_progress SET at=? WHERE thread_id=?",
                             (bad_at, followup['id']))
                conn.commit()
            finally:
                conn.close()
                db.set_db_user(None)
            self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 401)
        self.assertEqual(self.service.post(
            f"/api/integrations/sela/threads/{followup['id']}/progress",
            json={'text': '继续处理', 'marks': [], 'run_id': 'run-stale', 'seq': 2},
            headers=self.service_headers).status_code, 200)
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 200)
        db.set_db_user('amy')
        conn = db.get_db()
        try:
            conn.execute("UPDATE inbox_threads SET legacy_user_id='' WHERE id=?", (followup['id'],))
            conn.commit()
        finally:
            conn.close()
            db.set_db_user(None)
        self.assertEqual(self.service.get('/api/gateway/whoami', headers=headers).status_code, 401)
        self.assertEqual(self.service.get(
            f"/api/integrations/sela/threads/{followup['id']}",
            headers=self.service_headers).status_code, 404)

    def test_hamid_followup_thread_stays_in_ordinary_list_without_member_duplicate(self):
        thread = self._member_followup(
            'hamid', 'followup:2026-12-29', '今天可能该联系的客户',
            '今天这几位客户可能该联系了：\n· Hamid Plastics', self.hamid_customer)
        thread = self._reply_as(self.hamid, thread, '今天已经联系了 Hamid Plastics')
        ordinary = self.service.get(
            '/api/integrations/sela/threads?status=open&awaiting=sela',
            headers=self.service_headers).get_json()['threads']
        self.assertIn(thread['id'], [item['id'] for item in ordinary])
        member_list = self.service.get(
            '/api/integrations/sela/customer-threads?status=open&awaiting=sela&member_threads=1',
            headers=self.service_headers).get_json()['threads']
        self.assertNotIn(thread['id'], [item['id'] for item in member_list])
        route = self.service.get(
            f"/api/integrations/sela/customer-threads/{thread['id']}/model-route",
            headers=self.service_headers).get_json()
        self.assertEqual(route['owner'], 'hamid')

    def test_non_hamid_member_cannot_confirm_send_draft_card(self):
        amy_thread = self._open_thread(self.amy, self.amy_customer)
        response = self.amy.post(f"/api/inbox/threads/{amy_thread['id']}/reply", json={
            'text': '发送这封邮件：Hello',
            'seen_revision': amy_thread['revision'],
            'draft': {'draft_id': 'd1', 'to': 'buyer@acme.test', 'subject': 'Hello',
                      'body': 'Hello', 'attachments': []},
        })
        self.assertEqual(response.status_code, 403, response.get_data(as_text=True))
        self.assertEqual(response.get_json()['error']['code'], 'forbidden')

    def test_workbuddy_web_endpoints_require_login_and_hide_secrets(self):
        anon = self.module.app.test_client()
        self.assertEqual(anon.get('/api/workbuddy/status').status_code, 401)
        status = self.amy.get('/api/workbuddy/status')
        self.assertEqual(status.status_code, 200)
        body = status.get_json()
        self.assertFalse(body['linked'])
        self.assertNotIn('api_key', body)
        model = self.amy.post('/api/workbuddy/model', json={'model': 'hy4.1-flash'})
        self.assertEqual(model.status_code, 400)
        self.assertEqual(model.get_json()['error']['code'], 'not_linked')

    def test_member_session_cannot_call_sela_internal_customer_thread_routes(self):
        amy_thread = self._open_thread(self.amy, self.amy_customer)
        thread_id = amy_thread['id']
        compact = thread_id.replace('-', '')
        denied = [
            ('GET', f'/api/integrations/sela/customer-threads/{thread_id}/context'),
            ('POST', f'/api/integrations/sela/customer-threads/{thread_id}/suggestions'),
            ('GET', f'/api/integrations/sela/customer-threads/{thread_id}/outbound-targets'),
            ('POST', f'/api/integrations/sela/customer-threads/{thread_id}/outbound-replies'),
            ('POST', f'/api/integrations/sela/customer-threads/{thread_id}/summary'),
            ('POST', f'/api/integrations/sela/customer-threads/{thread_id}/public-search'),
            ('GET', f'/api/integrations/sela/customer-threads/{thread_id}/attachments/nope'),
            ('POST', f'/api/integrations/sela/threads/{thread_id}/messages'),
            ('GET', f'/api/integrations/sela/threads/{thread_id}'),
            ('POST', f'/api/integrations/sela/threads/{compact}/messages'),
            ('POST', f'/api/integrations/sela/customer-threads/{compact}/outbound-replies'),
            ('POST', '/api/integrations/sela/threads'),
        ]
        for method, path in denied:
            response = self.amy.open(path, method=method, json={})
            self.assertEqual(response.status_code, 404, f'{method} {path}: {response.get_data(as_text=True)}')
        context = self.service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/context',
            headers=self.service_headers)
        self.assertEqual(context.status_code, 200, context.get_data(as_text=True))
        # Non-JSON body must be a clean 400, not an uncaught 500.
        for path in ('/api/workbuddy/login/start', '/api/workbuddy/model'):
            response = self.amy.post(path, data='not-json', content_type='text/plain')
            self.assertEqual(response.status_code, 400, f'{path}: {response.get_data(as_text=True)}')


if __name__ == '__main__':
    unittest.main()
