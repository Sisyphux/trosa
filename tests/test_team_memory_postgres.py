"""PostgreSQL rehearsal for team memory (customer traits and member habits).

Skipped unless explicitly pointed at the isolated loopback rehearsal database
(``tools/postgres_rehearsal.py``).  The SQLite development store keeps one
customer file per member, so a colleague inheriting a customer can only be
proven on PostgreSQL, where the customer's traits are keyed by the shared
account id and transfer moves the owner without copying anything.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sys
import unittest
import uuid
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import db
from tests import pg_isolation
from tools.postgres_rehearsal import rehearsal_port as _rehearsal_port

SERVICE_TOKEN = 'trosa_team_memory_pg_service_token'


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
    spec = importlib.util.spec_from_file_location('trosa_team_memory_pg_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


class TeamMemoryPostgresTest(unittest.TestCase):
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

    def _customer(self, user, company):
        db.set_db_user(user)
        conn = db.get_db()
        try:
            import trosa_domain
            customer_id = trosa_domain.create_customer(conn, values={
                'name': company, 'company': company,
                'country': 'US', 'website': ''})
            conn.commit()
            return int(customer_id)
        finally:
            conn.close()

    def _open_thread(self, client, customer_id):
        response = client.post(f'/api/inbox/customers/{customer_id}/thread', json={})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']['id']

    def _generation_block(self, thread_id):
        """Exactly what Sela reads for this dialogue (its service credential).

        The service identity is mapped server-side to the thread's current
        owner, so the same call runs as Hamid before transfer and as Amy after.
        """
        response = self._client().get(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-block'
            '?task=reply&unattended=0',
            headers={'Authorization': f'Bearer {SERVICE_TOKEN}'})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def test_transferred_customer_traits_follow_but_habits_stay_private(self):
        company = 'Transfer Team Memory ' + uuid.uuid4().hex[:8]
        customer_id = self._customer('hamid', company)

        hamid = self._client('hamid')
        created = hamid.post('/api/team-memory/traits', json={
            'customer_id': customer_id, 'content': '客户主要做透明板'})
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        trait_id = created.get_json()['trait']['id']

        habit = hamid.post('/api/team-memory/habits', json={
            'task_scope': 'reply', 'content': '不要用 Following 开头',
            'structured': {'avoid_openings': ['Following']}})
        self.assertEqual(habit.status_code, 201, habit.get_data(as_text=True))
        habit_id = habit.get_json()['habit']['id']

        thread_id = self._open_thread(hamid, customer_id)
        before = self._generation_block(thread_id)
        self.assertEqual([item['content'] for item in before['customer_traits']],
                         ['客户主要做透明板'])
        self.assertEqual([item['id'] for item in before['member_habits']], [habit_id])

        summary = hamid.get(f'/api/customers/{customer_id}/summary')
        self.assertEqual(summary.status_code, 200, summary.get_data(as_text=True))
        expected_account_id = str(summary.get_json().get('account_id') or '')
        self.assertTrue(expected_account_id, 'member customer detail must expose account_id')
        moved = hamid.post(
            f'/api/customers/{customer_id}/transfer',
            json={'to_user': 'amy', 'expected_account_id': expected_account_id})
        self.assertEqual(moved.status_code, 200, moved.get_data(as_text=True))
        new_customer_id = int(moved.get_json()['customer_id'])

        # Hamid no longer owns the customer or its dialogue: the old id is 404,
        # and the moved thread is not his to read.
        gone = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}')
        self.assertEqual(gone.status_code, 404)
        self.assertEqual(
            hamid.get(f'/api/integrations/sela/customer-threads/{thread_id}/memory-block'
                      '?task=reply&unattended=0').status_code, 404)
        self.assertEqual(
            hamid.get(f'/api/team-memory/traits?customer_id={new_customer_id}').status_code, 404)

        # Amy inherits the customer's shared traits under her own customer id.
        amy = self._client('amy')
        listed = amy.get(f'/api/team-memory/traits?customer_id={new_customer_id}')
        self.assertEqual(listed.status_code, 200, listed.get_data(as_text=True))
        traits = listed.get_json()['traits']
        self.assertEqual([item['id'] for item in traits], [trait_id])
        self.assertEqual(traits[0]['customer_id'], new_customer_id)

        # She never inherits Hamid's habits, in the product screen or in a generation block.
        self.assertEqual(amy.get('/api/team-memory/habits').get_json()['habits'], [])
        amy_block = self._generation_block(thread_id)
        self.assertEqual([item['content'] for item in amy_block['customer_traits']],
                         ['客户主要做透明板'])
        self.assertEqual(amy_block['member_habits'], [])

        # Hamid keeps his own habit, but the customer is no longer his, so it
        # is not attached to someone else's customer either.
        hamid_habits = hamid.get('/api/team-memory/habits').get_json()['habits']
        self.assertEqual([item['id'] for item in hamid_habits], [habit_id])

        # Amy's correction updates the shared trait she inherited.
        corrected = amy.patch(f'/api/team-memory/traits/{trait_id}',
                              json={'content': '客户主要做磨砂板'})
        self.assertEqual(corrected.status_code, 200, corrected.get_data(as_text=True))
        after = amy.get(f'/api/team-memory/traits?customer_id={new_customer_id}').get_json()
        self.assertEqual([item['content'] for item in after['traits']], ['客户主要做磨砂板'])
        current_id = after['traits'][0]['id']
        self.assertNotEqual(current_id, trait_id)

        # Delete is immediate for a new generation; undo brings it back.
        deleted = amy.post(f'/api/team-memory/traits/{current_id}/delete', json={})
        self.assertEqual(deleted.status_code, 200, deleted.get_data(as_text=True))
        self.assertEqual(
            amy.get(f'/api/team-memory/traits?customer_id={new_customer_id}').get_json()['traits'],
            [])
        clean = self._generation_block(thread_id)
        self.assertEqual(clean['customer_traits'], [])
        restored = amy.post(f"/api/undo/{deleted.get_json()['undo_token']}", json={})
        self.assertEqual(restored.status_code, 200, restored.get_data(as_text=True))
        back = amy.get(f'/api/team-memory/traits?customer_id={new_customer_id}').get_json()
        self.assertEqual([item['content'] for item in back['traits']], ['客户主要做磨砂板'])


if __name__ == '__main__':
    unittest.main()
