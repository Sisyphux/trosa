"""Company-level business memories: storage, API, UI write path and migration drafts."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import date, timedelta
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import db
import company_memories
from tests import pg_isolation

SERVICE_TOKEN = 'trosa_sela_memory_test_token'
SELA_ROOT = Path(os.environ.get('SELA_ROOT') or (ROOT.parent.parent / 'Sela'))


def load_app():
    spec = importlib.util.spec_from_file_location('trosa_company_memories_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


def _today():
    return company_memories._today()


def _tomorrow():
    return (date.fromisoformat(_today()) + timedelta(days=1)).isoformat()


class CompanyMemoriesTest(unittest.TestCase):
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
        self.module.app.secret_key = 'test-only'

    def tearDown(self):
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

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
            'topic_key': 'test_rule',
            'title': '测试规则',
            'body': '这是一条测试规则。',
            'applies_when': {'task': ['writer']},
            'structured': {},
            'effective_from': _today(),
            'status': 'active',
        }
        payload.update(overrides)
        return client.post('/api/memories', json=payload)

    def _memory_ids(self, response):
        return {item['id'] for item in response.get_json().get('memories', [])}

    def test_create_edit_retire_history_audit_and_undo(self):
        admin = self._client('hamid')
        created = self._create(admin, topic_key='audit_rule', title='审计规则', body='原始正文。')
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        body = created.get_json()
        memory = body['memory']
        memory_id = memory['id']
        self.assertTrue(memory_id.startswith('RULE-'))
        self.assertEqual(memory['status'], 'active')
        self.assertEqual(memory['confirmed_by'], 'hamid')
        self.assertTrue(body['undo_token'])

        listed = admin.get('/api/memories?status=active')
        self.assertEqual(listed.status_code, 200)
        self.assertIn(memory_id, self._memory_ids(listed))
        self.assertTrue(listed.get_json()['can_edit'])

        edited = admin.put(f'/api/memories/{memory_id}', json={'title': '审计规则（改）', 'body': '修改后的正文。'})
        self.assertEqual(edited.status_code, 200, edited.get_data(as_text=True))
        self.assertEqual(edited.get_json()['memory']['title'], '审计规则（改）')
        undo_edit = edited.get_json()['undo_token']
        undone = admin.post(f'/api/undo/{undo_edit}', json={})
        self.assertEqual(undone.status_code, 200, undone.get_data(as_text=True))
        restored = admin.get(f'/api/memories/{memory_id}').get_json()['memory']
        self.assertEqual(restored['title'], '审计规则')
        self.assertEqual(restored['body'], '原始正文。')

        retired = admin.post(f'/api/memories/{memory_id}/retire', json={'reason': '测试停用'})
        self.assertEqual(retired.status_code, 200, retired.get_data(as_text=True))
        self.assertEqual(retired.get_json()['memory']['status'], 'retired')
        self.assertEqual(retired.get_json()['memory']['effective_to'], _today())
        self.assertNotIn(memory_id, self._memory_ids(admin.get('/api/memories?status=active')))
        self.assertIn(memory_id, self._memory_ids(admin.get('/api/memories?status=retired')))

        undo_retire = retired.get_json()['undo_token']
        undone_retire = admin.post(f'/api/undo/{undo_retire}', json={})
        self.assertEqual(undone_retire.status_code, 200, undone_retire.get_data(as_text=True))
        self.assertIn(memory_id, self._memory_ids(admin.get('/api/memories?status=active')))

        conn = sqlite3.connect(os.path.join(self.tempdir.name, 'hamid.db'))
        try:
            rows = conn.execute(
                "SELECT action, target_type, target_id FROM operation_logs WHERE target_type='company_memory' ORDER BY id"
            ).fetchall()
        finally:
            conn.close()
        actions = [row[0] for row in rows]
        self.assertIn('CREATE', actions)
        self.assertIn('UPDATE', actions)
        self.assertIn('RETIRE', actions)
        self.assertIn('UNDO', actions)
        self.assertTrue(any(str(row[2]) == memory_id for row in rows))

    def test_same_topic_only_one_active(self):
        admin = self._client('hamid')
        first = self._create(admin, topic_key='dup_topic', title='第一版', effective_from=_today())
        self.assertEqual(first.status_code, 201, first.get_data(as_text=True))
        first_id = first.get_json()['memory']['id']

        conflict = self._create(admin, topic_key='dup_topic', title='第二版', effective_from=_tomorrow())
        self.assertEqual(conflict.status_code, 409, conflict.get_data(as_text=True))
        self.assertEqual(conflict.get_json()['details']['existing']['id'], first_id)

        replaced = self._create(
            admin, topic_key='dup_topic', title='第二版', effective_from=_tomorrow(), replace_active=True,
        )
        self.assertEqual(replaced.status_code, 201, replaced.get_data(as_text=True))
        second = replaced.get_json()['memory']
        self.assertEqual(second['supersedes_id'], first_id)
        old = admin.get(f'/api/memories/{first_id}').get_json()['memory']
        self.assertEqual(old['status'], 'superseded')
        self.assertEqual(old['effective_to'], _today())
        self.assertEqual(old['superseded_by'], second['id'])

        conn = sqlite3.connect(os.path.join(self.tempdir.name, 'hamid.db'))
        try:
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    '''INSERT INTO company_memories
                       (id, organization_id, scope, topic_key, kind, title, body, applies_when,
                        structured, status, effective_from, source, source_refs, confirmed_by,
                        confirmed_at, created_by, updated_by)
                       VALUES (?, ?, 'company', 'dup_topic', 'rule', '直接插入', '正文', '{}', '{}',
                               'active', ?, 'manual', '[]', 'hamid', ?, 'hamid', 'hamid')''',
                    ('RULE-999', company_memories.ORG_ID, _today(), _today()),
                )
        finally:
            conn.close()

        draft = self._create(admin, topic_key='dup_topic', title='草案版', status='draft', effective_from=_tomorrow())
        self.assertEqual(draft.status_code, 201, draft.get_data(as_text=True))
        draft_id = draft.get_json()['memory']['id']
        activate_conflict = admin.post(f'/api/memories/{draft_id}/activate', json={})
        self.assertEqual(activate_conflict.status_code, 409, activate_conflict.get_data(as_text=True))
        activated = admin.post(f'/api/memories/{draft_id}/activate', json={'replace_active': True})
        self.assertEqual(activated.status_code, 200, activated.get_data(as_text=True))
        self.assertEqual(activated.get_json()['memory']['status'], 'active')
        self.assertEqual(activated.get_json()['memory']['supersedes_id'], second['id'])

    def test_future_effective_from_not_returned(self):
        admin = self._client('hamid')
        future = self._create(admin, topic_key='future_rule', title='未来规则', effective_from=_tomorrow())
        self.assertEqual(future.status_code, 201, future.get_data(as_text=True))
        future_id = future.get_json()['memory']['id']
        today = self._create(admin, topic_key='today_rule', title='今天规则', effective_from=_today())
        self.assertEqual(today.status_code, 201, today.get_data(as_text=True))
        today_id = today.get_json()['memory']['id']

        sela = self._client().get('/api/integrations/sela/memories?for=writer', headers=self._sela_headers())
        self.assertEqual(sela.status_code, 200, sela.get_data(as_text=True))
        ids = {item['id'] for item in sela.get_json()['rules']}
        self.assertNotIn(future_id, ids)
        self.assertIn(today_id, ids)
        self.assertEqual(sela.get_json()['as_of'], _today())

        listed = admin.get('/api/memories?status=active')
        self.assertIn(future_id, self._memory_ids(listed))

    def test_sela_token_read_only_and_member_permissions(self):
        admin = self._client('hamid')
        created = self._create(admin, topic_key='permission_rule', title='权限规则')
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        memory_id = created.get_json()['memory']['id']

        sela = self._client()
        read = sela.get('/api/integrations/sela/memories?for=writer', headers=self._sela_headers())
        self.assertEqual(read.status_code, 200, read.get_data(as_text=True))
        self.assertIn(memory_id, {item['id'] for item in read.get_json()['rules']})
        write_same_path = sela.post(
            '/api/integrations/sela/memories',
            json={'kind': 'rule', 'topic_key': 'x', 'title': 'x', 'body': 'x'},
            headers=self._sela_headers(),
        )
        self.assertIn(write_same_path.status_code, (401, 405))
        write_ui_path = sela.post(
            '/api/memories',
            json={'kind': 'rule', 'topic_key': 'x', 'title': 'x', 'body': 'x'},
            headers=self._sela_headers(),
        )
        self.assertEqual(write_ui_path.status_code, 401)
        self.assertEqual(sela.get('/api/memories', headers=self._sela_headers()).status_code, 401)
        self.assertEqual(sela.get('/api/memories').status_code, 401)

        member = self._client('amy')
        member_list = member.get('/api/memories')
        self.assertEqual(member_list.status_code, 200)
        self.assertFalse(member_list.get_json()['can_edit'])
        self.assertEqual(self._create(member, topic_key='member_rule').status_code, 403)
        self.assertEqual(member.put(f'/api/memories/{memory_id}', json={'title': 'x'}).status_code, 403)
        self.assertEqual(member.post(f'/api/memories/{memory_id}/retire', json={}).status_code, 403)

        human_sela = admin.get('/api/integrations/sela/memories?for=writer')
        self.assertEqual(human_sela.status_code, 403)

    def test_sela_memories_filters(self):
        admin = self._client('hamid')
        rule = self._create(
            admin, topic_key='filter_rule', title='过滤规则', applies_when={'task': ['writer']},
        )
        self.assertEqual(rule.status_code, 201, rule.get_data(as_text=True))
        strategy = self._create(
            admin, kind='strategy', topic_key='filter_strategy', title='过滤策略',
            applies_when={'task': ['writer'], 'market': ['global'], 'trigger': ['price_objection']},
        )
        self.assertEqual(strategy.status_code, 201, strategy.get_data(as_text=True))
        brazil = self._create(
            admin, kind='strategy', topic_key='brazil_strategy', title='巴西策略',
            applies_when={'task': ['writer'], 'market': ['brazil'], 'trigger': ['price_objection']},
        )
        self.assertEqual(brazil.status_code, 201, brazil.get_data(as_text=True))
        followup = self._create(
            admin, kind='strategy', topic_key='followup_strategy', title='跟进策略',
            applies_when={'task': ['followup'], 'market': ['global']},
        )
        self.assertEqual(followup.status_code, 201, followup.get_data(as_text=True))

        sela = self._client()
        writer = sela.get('/api/integrations/sela/memories?for=writer', headers=self._sela_headers()).get_json()
        rule_ids = {item['id'] for item in writer['rules']}
        strategy_ids = {item['id'] for item in writer['strategies']}
        self.assertIn(rule.get_json()['memory']['id'], rule_ids)
        self.assertIn(strategy.get_json()['memory']['id'], strategy_ids)
        self.assertNotIn(brazil.get_json()['memory']['id'], strategy_ids)
        self.assertNotIn(followup.get_json()['memory']['id'], strategy_ids)
        self.assertEqual(writer['habits'], [])
        self.assertTrue(writer['index'])

        brazil_body = sela.get(
            '/api/integrations/sela/memories?for=writer&market_line=brazil', headers=self._sela_headers(),
        ).get_json()
        self.assertIn(brazil.get_json()['memory']['id'], {item['id'] for item in brazil_body['strategies']})

        triggered = sela.get(
            '/api/integrations/sela/memories?for=writer&trigger=price_objection', headers=self._sela_headers(),
        ).get_json()
        self.assertIn(strategy.get_json()['memory']['id'], {item['id'] for item in triggered['strategies']})

        followup_body = sela.get(
            '/api/integrations/sela/memories?for=followup', headers=self._sela_headers(),
        ).get_json()
        self.assertNotIn(rule.get_json()['memory']['id'], {item['id'] for item in followup_body['rules']})
        self.assertIn(followup.get_json()['memory']['id'], {item['id'] for item in followup_body['strategies']})

        quote_body = sela.get(
            '/api/integrations/sela/memories?for=quote', headers=self._sela_headers(),
        ).get_json()
        self.assertIn(rule.get_json()['memory']['id'], {item['id'] for item in quote_body['rules']})

        self.assertEqual(
            sela.get('/api/integrations/sela/memories?member=amy', headers=self._sela_headers()).status_code,
            200,
        )
        self.assertEqual(
            sela.get('/api/integrations/sela/memories?member=nobody', headers=self._sela_headers()).status_code,
            400,
        )
        self.assertEqual(
            sela.get('/api/integrations/sela/memories?for=bad', headers=self._sela_headers()).status_code,
            400,
        )
        self.assertEqual(
            sela.get('/api/integrations/sela/memories?as_of=2026-01-01', headers=self._sela_headers()).status_code,
            400,
        )

    def test_future_replacement_keeps_old_rule_until_new_effective_date(self):
        admin = self._client('hamid')
        old = self._create(admin, topic_key='future_replace', title='旧规则', effective_from=_today())
        self.assertEqual(old.status_code, 201, old.get_data(as_text=True))
        old_id = old.get_json()['memory']['id']
        new = self._create(
            admin, topic_key='future_replace', title='新规则',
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

    def test_same_day_replacement_does_not_overlap(self):
        admin = self._client('hamid')
        old = self._create(admin, topic_key='same_day', title='旧规则', effective_from=_today())
        self.assertEqual(old.status_code, 201, old.get_data(as_text=True))
        old_id = old.get_json()['memory']['id']
        new = self._create(
            admin, topic_key='same_day', title='新规则',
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

    def test_draft_superseding_topic_key_cannot_change(self):
        admin = self._client('hamid')
        first = self._create(admin, topic_key='topic_a', title='A', effective_from=_today())
        self.assertEqual(first.status_code, 201, first.get_data(as_text=True))
        first_id = first.get_json()['memory']['id']
        draft = self._create(
            admin, topic_key='topic_a', title='A2', status='draft',
            effective_from=_today(), supersedes_id=first_id,
        )
        self.assertEqual(draft.status_code, 201, draft.get_data(as_text=True))
        draft_id = draft.get_json()['memory']['id']
        edited = admin.put(f'/api/memories/{draft_id}', json={'topic_key': 'topic_b'})
        self.assertEqual(edited.status_code, 400, edited.get_data(as_text=True))
        self.assertIn('主题键', edited.get_json()['error'])

    def test_entity_match_string_customer_ids(self):
        admin = self._client('hamid')
        strategy = self._create(
            admin, kind='strategy', topic_key='customer_specific', title='客户专属策略',
            applies_when={'task': ['writer'], 'market': ['global'], 'customer_ids': '123'},
        )
        self.assertEqual(strategy.status_code, 201, strategy.get_data(as_text=True))
        strategy_id = strategy.get_json()['memory']['id']
        sela = self._client()
        wrong = sela.get(
            '/api/integrations/sela/memories?for=writer&customer_id=1',
            headers=self._sela_headers(),
        ).get_json()
        self.assertNotIn(strategy_id, {item['id'] for item in wrong['strategies']})
        right = sela.get(
            '/api/integrations/sela/memories?for=writer&customer_id=123',
            headers=self._sela_headers(),
        ).get_json()
        self.assertIn(strategy_id, {item['id'] for item in right['strategies']})

    def test_followup_task_filter_requires_explicit_followup(self):
        admin = self._client('hamid')
        no_task = self._create(
            admin, topic_key='no_task_rule', title='无任务规则', applies_when={},
        )
        self.assertEqual(no_task.status_code, 201, no_task.get_data(as_text=True))
        no_task_id = no_task.get_json()['memory']['id']
        followup = self._create(
            admin, topic_key='followup_rule', title='跟进规则',
            applies_when={'task': ['followup']},
        )
        self.assertEqual(followup.status_code, 201, followup.get_data(as_text=True))
        followup_id = followup.get_json()['memory']['id']
        sela = self._client()
        plain = sela.get(
            '/api/integrations/sela/memories?for=followup', headers=self._sela_headers(),
        ).get_json()
        explicit = sela.get(
            '/api/integrations/sela/memories?for=followup&task=followup',
            headers=self._sela_headers(),
        ).get_json()
        for body in (plain, explicit):
            ids = {item['id'] for item in body['rules']}
            self.assertNotIn(no_task_id, ids)
            self.assertIn(followup_id, ids)

    def test_moving_active_replacement_later_keeps_old_rule_effective(self):
        admin = self._client('hamid')
        today = date.fromisoformat(_today())
        a_from = (today - timedelta(days=10)).isoformat()
        b_from = (today - timedelta(days=5)).isoformat()
        moved_to = (today + timedelta(days=5)).isoformat()
        a = self._create(admin, topic_key='move_topic', title='A', effective_from=a_from)
        self.assertEqual(a.status_code, 201, a.get_data(as_text=True))
        a_id = a.get_json()['memory']['id']
        b = self._create(
            admin, topic_key='move_topic', title='B',
            effective_from=b_from, replace_active=True,
        )
        self.assertEqual(b.status_code, 201, b.get_data(as_text=True))
        b_id = b.get_json()['memory']['id']
        edited = admin.put(f'/api/memories/{b_id}', json={'effective_from': moved_to})
        self.assertEqual(edited.status_code, 200, edited.get_data(as_text=True))
        a_detail = admin.get(f'/api/memories/{a_id}').get_json()['memory']
        self.assertEqual(a_detail['effective_to'], (today + timedelta(days=4)).isoformat())
        sela = self._client().get(
            '/api/integrations/sela/memories?for=writer', headers=self._sela_headers(),
        )
        self.assertEqual(sela.status_code, 200, sela.get_data(as_text=True))
        ids = {item['id'] for item in sela.get_json()['rules']}
        self.assertIn(a_id, ids)
        self.assertNotIn(b_id, ids)

    def test_old_draft_superseding_superseded_rule_does_not_overlap(self):
        admin = self._client('hamid')
        today = date.fromisoformat(_today())
        a_from = (today - timedelta(days=10)).isoformat()
        b_from = (today - timedelta(days=5)).isoformat()
        c_from = (today + timedelta(days=5)).isoformat()
        a = self._create(admin, topic_key='chain_topic', title='A', effective_from=a_from)
        self.assertEqual(a.status_code, 201, a.get_data(as_text=True))
        a_id = a.get_json()['memory']['id']
        c = self._create(
            admin, topic_key='chain_topic', title='C', status='draft',
            effective_from=c_from, supersedes_id=a_id,
        )
        self.assertEqual(c.status_code, 201, c.get_data(as_text=True))
        c_id = c.get_json()['memory']['id']
        b = self._create(
            admin, topic_key='chain_topic', title='B',
            effective_from=b_from, replace_active=True,
        )
        self.assertEqual(b.status_code, 201, b.get_data(as_text=True))
        b_id = b.get_json()['memory']['id']
        activated = admin.post(
            f'/api/memories/{c_id}/activate',
            json={'replace_active': True, 'effective_from': c_from},
        )
        self.assertEqual(activated.status_code, 200, activated.get_data(as_text=True))
        a_detail = admin.get(f'/api/memories/{a_id}').get_json()['memory']
        b_detail = admin.get(f'/api/memories/{b_id}').get_json()['memory']
        self.assertEqual(a_detail['effective_to'], (today - timedelta(days=6)).isoformat())
        self.assertEqual(b_detail['effective_to'], (today + timedelta(days=4)).isoformat())
        sela = self._client().get(
            '/api/integrations/sela/memories?for=writer', headers=self._sela_headers(),
        )
        self.assertEqual(sela.status_code, 200, sela.get_data(as_text=True))
        ids = {item['id'] for item in sela.get_json()['rules']}
        self.assertIn(b_id, ids)
        self.assertNotIn(a_id, ids)
        self.assertNotIn(c_id, ids)

    def test_duplicate_active_rows_fail_closed(self):
        admin = self._client('hamid')
        created = self._create(admin, topic_key='corrupt_topic', title='正常条目')
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        conn = sqlite3.connect(os.path.join(self.tempdir.name, 'hamid.db'))
        try:
            conn.execute('DROP INDEX company_memories_active_topic_idx')
            conn.execute(
                '''INSERT INTO company_memories
                   (id, organization_id, scope, topic_key, kind, title, body, applies_when,
                    structured, status, effective_from, source, source_refs, confirmed_by,
                    confirmed_at, created_by, updated_by)
                   VALUES (?, ?, 'company', 'corrupt_topic', 'rule', '重复条目', '正文', '{}', '{}',
                           'active', ?, 'manual', '[]', 'hamid', ?, 'hamid', 'hamid')''',
                ('RULE-998', company_memories.ORG_ID, _today(), _today()),
            )
            conn.commit()
        finally:
            conn.close()
        response = self._client().get(
            '/api/integrations/sela/memories?for=writer', headers=self._sela_headers(),
        )
        self.assertEqual(response.status_code, 409, response.get_data(as_text=True))
        self.assertEqual(response.get_json()['code'], 'memory_conflict')

    def test_memory_usage_is_recorded_and_deduplicated(self):
        admin = self._client('hamid')
        created = self._create(admin, topic_key='usage_rule', title='使用记录规则')
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        memory_id = created.get_json()['memory']['id']
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            first = company_memories.record_usage(
                conn, memory_ids=[memory_id], run_id='run-1', agent='writer',
                member='hamid', metadata={'source': 'test'},
            )
            second = company_memories.record_usage(
                conn, memory_ids=[memory_id], run_id='run-1', agent='writer',
                member='hamid', metadata={'source': 'test'},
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

    @unittest.skipUnless((SELA_ROOT / 'docs' / 'business-knowledge.md').is_file(), 'Sela repo not present')
    def test_migration_script_generates_drafts_and_is_idempotent(self):
        env = os.environ.copy()
        env['CRM_DB_PATH'] = self.tempdir.name
        env.pop('CRM_SEED_DEMO_DATA', None)
        env.pop('TRADE_OS_DATA_BACKEND', None)
        env.pop('TRADE_OS_DATABASE_URL', None)
        command = [
            sys.executable, str(ROOT / 'tools' / 'migrate_company_memories.py'),
            '--sela-root', str(SELA_ROOT), '--apply',
        ]
        first = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=120)
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        first_body = json.loads(first.stdout)
        self.assertEqual(first_body['count'], 24)
        self.assertEqual(first_body['apply']['created_count'], 24)
        self.assertEqual(first_body['apply']['skipped_count'], 0)
        drafts = {item['topic_key']: item for item in first_body['drafts']}
        self.assertEqual(drafts['brand_signature']['title'], '品牌 PRONAMAX®，署名发信人本人')
        self.assertEqual(
            drafts['brand_signature']['body'],
            '品牌 PRONAMAX®，署名用发信人本人（Hamid 用 Hamid Luo，其他成员用各自的名字）。',
        )
        self.assertEqual(drafts['brand_signature']['source_refs'][0]['path'], 'docs/business-knowledge.md')
        self.assertEqual(drafts['brand_signature']['source_refs'][0]['line'], 7)
        self.assertEqual(drafts['colour_surcharge']['kind'], 'price')
        self.assertEqual(drafts['colour_surcharge']['structured']['value'], '0.15')
        self.assertEqual(drafts['mitsubishi_material']['kind'], 'strategy')
        self.assertIn('三菱', drafts['mitsubishi_material']['body'])

        conn = sqlite3.connect(os.path.join(self.tempdir.name, 'hamid.db'))
        try:
            rows = conn.execute(
                "SELECT topic_key, kind, status, source, migration_batch FROM company_memories "
                "WHERE source='migration'"
            ).fetchall()
            source_count = conn.execute('SELECT count(*) FROM memory_sources').fetchone()[0]
            tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        finally:
            conn.close()
        self.assertEqual(len(rows), 24)
        self.assertTrue(all(row[2] == 'draft' and row[3] == 'migration' for row in rows))
        self.assertGreater(source_count, 24)
        self.assertNotIn('member_memories', tables)
        self.assertEqual(sum(1 for row in rows if row[0] == 'colour_surcharge'), 1)
        self.assertEqual(next(row for row in rows if row[0] == 'mitsubishi_material')[1], 'strategy')

        second = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=120)
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        second_body = json.loads(second.stdout)
        self.assertEqual(second_body['apply']['created_count'], 0)
        self.assertEqual(second_body['apply']['skipped_count'], 24)

    @unittest.skipUnless((SELA_ROOT / 'docs' / 'business-knowledge.md').is_file(), 'Sela repo not present')
    def test_import_drafts_endpoint_admin_idempotent_audit_and_undo(self):
        admin = self._client('hamid')
        with mock.patch.dict(os.environ, {'SELA_ROOT': str(SELA_ROOT)}):
            first = admin.post('/api/memories/import-drafts', json={})
            self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
            body = first.get_json()
            self.assertTrue(body['success'])
            self.assertEqual(body['batch'], 'migration-2026-12-26')
            self.assertEqual(body['created_count'], 24)
            self.assertEqual(body['skipped_count'], 0)
            self.assertEqual(len(body['created']), 24)
            self.assertTrue(all(item['status'] == 'draft' for item in body['created']))
            self.assertTrue(body['undo_token'])
            listed = admin.get('/api/memories?status=draft').get_json()['memories']
            self.assertEqual(len(listed), 24)
            self.assertTrue(all(item['source'] == 'migration' for item in listed))
            self.assertTrue(all(item['migration_batch'] == 'migration-2026-12-26' for item in listed))

            second = admin.post('/api/memories/import-drafts', json={})
            self.assertEqual(second.status_code, 200, second.get_data(as_text=True))
            second_body = second.get_json()
            self.assertEqual(second_body['created_count'], 0)
            self.assertEqual(second_body['skipped_count'], 24)
            self.assertIsNone(second_body['undo_token'])
            self.assertEqual(len(admin.get('/api/memories?status=draft').get_json()['memories']), 24)

        conn = sqlite3.connect(os.path.join(self.tempdir.name, 'hamid.db'))
        try:
            rows = conn.execute(
                "SELECT topic_key, kind, status, source, migration_batch FROM company_memories "
                "WHERE source='migration'"
            ).fetchall()
            source_count = conn.execute('SELECT count(*) FROM memory_sources').fetchone()[0]
            logs = conn.execute(
                "SELECT action, target_type, target_id FROM operation_logs "
                "WHERE target_type='company_memory' AND action='IMPORT_DRAFTS'"
            ).fetchall()
            undo_rows = conn.execute(
                "SELECT operation, target_type, target_id, entities FROM undo_actions "
                "WHERE operation='import_drafts_company_memory'"
            ).fetchall()
        finally:
            conn.close()
        self.assertEqual(len(rows), 24)
        self.assertTrue(all(
            row[2] == 'draft' and row[3] == 'migration' and row[4] == 'migration-2026-12-26'
            for row in rows
        ))
        self.assertGreater(source_count, 24)
        self.assertEqual(len(logs), 1)
        self.assertEqual(logs[0][1], 'company_memory')
        self.assertEqual(len(undo_rows), 1)
        entities = json.loads(undo_rows[0][3])
        self.assertEqual(len(entities), 24)
        self.assertTrue(all(entity['table'] == 'company_memories' and entity['before'] is None for entity in entities))

        undone = admin.post(f"/api/undo/{body['undo_token']}", json={})
        self.assertEqual(undone.status_code, 200, undone.get_data(as_text=True))
        self.assertEqual(admin.get('/api/memories?status=draft').get_json()['memories'], [])
        conn = sqlite3.connect(os.path.join(self.tempdir.name, 'hamid.db'))
        try:
            self.assertEqual(conn.execute('SELECT count(*) FROM company_memories').fetchone()[0], 0)
            self.assertEqual(conn.execute('SELECT count(*) FROM memory_sources').fetchone()[0], 0)
        finally:
            conn.close()

    def test_import_drafts_requires_admin(self):
        member = self._client('amy')
        with mock.patch.dict(os.environ, {'SELA_ROOT': str(SELA_ROOT)}):
            denied = member.post('/api/memories/import-drafts', json={})
        self.assertEqual(denied.status_code, 403)
        anonymous = self._client().post('/api/memories/import-drafts', json={})
        self.assertEqual(anonymous.status_code, 401)
        conn = sqlite3.connect(os.path.join(self.tempdir.name, 'hamid.db'))
        try:
            self.assertEqual(conn.execute('SELECT count(*) FROM company_memories').fetchone()[0], 0)
        finally:
            conn.close()

    def test_import_drafts_reports_missing_sela_source_without_writing(self):
        admin = self._client('hamid')
        with tempfile.TemporaryDirectory() as empty:
            with mock.patch.dict(os.environ, {'SELA_ROOT': empty}):
                response = admin.post('/api/memories/import-drafts', json={})
        self.assertEqual(response.status_code, 503)
        body = response.get_json()
        self.assertFalse(body['success'])
        self.assertIn('SELA_ROOT', body['error'])
        self.assertEqual(admin.get('/api/memories').get_json()['memories'], [])

    def test_resolve_sela_root_prefers_env_and_rejects_incomplete(self):
        from tools import migrate_company_memories as migration
        if (SELA_ROOT / 'docs' / 'business-knowledge.md').is_file():
            with mock.patch.dict(os.environ, {'SELA_ROOT': str(SELA_ROOT)}):
                self.assertEqual(migration.resolve_sela_root(), SELA_ROOT)
        with tempfile.TemporaryDirectory() as empty:
            with mock.patch.dict(os.environ, {'SELA_ROOT': empty}):
                with self.assertRaises(migration.MigrationError):
                    migration.resolve_sela_root()

    def test_migration_script_refuses_production(self):
        env = os.environ.copy()
        env['CRM_ENV'] = 'production'
        env['CRM_DB_PATH'] = self.tempdir.name
        result = subprocess.run(
            [sys.executable, str(ROOT / 'tools' / 'migrate_company_memories.py'),
             '--sela-root', str(SELA_ROOT), '--apply'],
            cwd=ROOT, env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('production', result.stderr)


if __name__ == '__main__':
    unittest.main()
