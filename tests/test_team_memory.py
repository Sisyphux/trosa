"""Team memory: customer traits (shared) and member habits (private).

Everything runs on isolated data (a temporary ``db.DB_DIR`` plus the
dedicated test PostgreSQL database from ``tests.pg_isolation``).  The checks
follow the acceptance areas of ``docs/team-memory.md``:

* a fact a customer said is used next time, with its source;
* a personal correction is obeyed once and then kept;
* a colleague inherits the customer's traits but never a member's habits;
* looking up the source, correcting, deleting and undo all work;
* a deletion really stops the source from bringing the fact back.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import db  # noqa: E402
import team_memory  # noqa: E402
import team_memory_dialogue  # noqa: E402
from tests import pg_isolation  # noqa: E402

SERVICE_TOKEN = 'trosa_team_memory_test_token'


def load_app():
    spec = importlib.util.spec_from_file_location('trosa_team_memory_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


class TeamMemoryBase(unittest.TestCase):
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

    def client(self, user=None):
        client = self.module.app.test_client()
        if user:
            with client.session_transaction() as session:
                session['user'] = user
        return client

    def make_customer(self, user='hamid', company='Contoso Acrylics', country='巴西'):
        db.set_db_user(user)
        conn = db.get_db()
        try:
            conn.execute(
                'INSERT INTO customers (name, company, country) VALUES (?, ?, ?)',
                ('Ana', company, country))
            customer_id = conn.execute(
                'SELECT id FROM customers WHERE company=? ORDER BY id DESC', (company,)).fetchone()[0]
            conn.commit()
        finally:
            conn.close()
        return int(customer_id)

    def sela_headers(self):
        return {'Authorization': f'Bearer {SERVICE_TOKEN}'}


class TeamMemoryApiTest(TeamMemoryBase):
    def test_customer_trait_create_list_correct_delete_undo(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')

        created = hamid.post('/api/team-memory/traits', json={
            'customer_id': customer_id, 'content': '客户主要做透明板'})
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        body = created.get_json()
        trait = body['trait']
        self.assertEqual(trait['content'], '客户主要做透明板')
        self.assertEqual(trait['status'], 'active')
        self.assertTrue(trait['id'].startswith('TRAIT-'))
        self.assertEqual(trait['customer_id'], customer_id)
        first_token = body['undo_token']

        listed = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}&status=all')
        self.assertEqual(listed.status_code, 200, listed.get_data(as_text=True))
        items = listed.get_json()['traits']
        self.assertEqual([item['id'] for item in items], [trait['id']])
        self.assertTrue(items[0]['shared'])
        self.assertNotIn('legacy:' + str(customer_id), listed.get_data(as_text=True))

        corrected = hamid.patch(f"/api/team-memory/traits/{trait['id']}",
                                json={'content': '客户主要做磨砂板'})
        self.assertEqual(corrected.status_code, 200, corrected.get_data(as_text=True))
        new_trait = corrected.get_json()['trait']
        self.assertEqual(new_trait['content'], '客户主要做磨砂板')
        self.assertEqual(new_trait['supersedes_id'], trait['id'])
        self.assertEqual(new_trait['topic_key'], trait['topic_key'])
        history = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}&status=all').get_json()['traits']
        statuses = {item['id']: item['status'] for item in history}
        self.assertEqual(statuses[trait['id']], 'superseded')
        self.assertEqual(statuses[new_trait['id']], 'active')
        stale = hamid.patch(f"/api/team-memory/traits/{trait['id']}", json={'content': '再改一次'})
        self.assertEqual(stale.status_code, 409)

        # 纠正可以撤销：旧版本重新生效，新版本退场。
        undo_correct = corrected.get_json()['undo_token']
        self.assertEqual(hamid.post(f'/api/undo/{undo_correct}', json={}).status_code, 200)
        now = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}&status=active').get_json()['traits']
        self.assertEqual([item['content'] for item in now], ['客户主要做透明板'])

        # 撤销纠正后旧版本重新生效；删掉当前生效的这一条，再撤销删除把它带回来。
        self.assertEqual([item['id'] for item in now], [trait['id']])
        deleted = hamid.post(f"/api/team-memory/traits/{trait['id']}/delete", json={})
        self.assertEqual(deleted.status_code, 200, deleted.get_data(as_text=True))
        active = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        self.assertEqual(active, [])
        undo_delete = deleted.get_json()['undo_token']
        self.assertEqual(hamid.post(f'/api/undo/{undo_delete}', json={}).status_code, 200)
        back = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        self.assertEqual([item['content'] for item in back], ['客户主要做透明板'])
        # 已退场的版本不能再被删除（没有可忘的东西）。
        gone = hamid.post(f"/api/team-memory/traits/{new_trait['id']}/delete", json={})
        self.assertEqual(gone.status_code, 409)
        self.assertTrue(first_token)

    def test_trait_of_a_customer_the_member_cannot_see_is_not_found(self):
        customer_id = self.make_customer('hamid')
        amy = self.client('amy')
        self.assertEqual(
            amy.get(f'/api/team-memory/traits?customer_id={customer_id}').status_code, 404)
        self.assertEqual(
            amy.post('/api/team-memory/traits',
                     json={'customer_id': customer_id, 'content': '不该写进去'}).status_code, 404)

    def test_habits_are_private_to_the_member(self):
        customer_id = self.make_customer('hamid')
        hamid = self.client('hamid')
        created = hamid.post('/api/team-memory/habits', json={
            'task_scope': 'reply', 'content': '回信不要用 Following 开头',
            'structured': {'avoid_openings': ['Following'], 'max_words': 80}})
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        habit = created.get_json()['habit']
        self.assertEqual(habit['legacy_user_id'], 'hamid')
        self.assertEqual(habit['strength'], 'explicit')
        self.assertEqual(habit['structured']['max_words'], 80)

        amy = self.client('amy')
        self.assertEqual(amy.get('/api/team-memory/habits').get_json()['habits'], [])
        # 伪造 member 参数也读不到别人的习惯。
        forged = amy.get('/api/team-memory/habits?member=hamid')
        self.assertEqual(forged.status_code, 200)
        self.assertEqual(forged.get_json()['habits'], [])
        self.assertIn(amy.get(f"/api/team-memory/habits/{habit['id']}").status_code, (404, 405))
        self.assertIn(amy.post(f"/api/team-memory/habits/{habit['id']}/delete",
                               json={}).status_code, (404, 403))
        # hamid 的习惯只对 hamid 的生成生效。
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            block = team_memory.memory_block(
                conn, member='amy', task='reply', customer_id=customer_id)
            self.assertEqual(block['member_habits'], [])
            block = team_memory.memory_block(
                conn, member='hamid', task='reply', customer_id=customer_id)
            self.assertEqual([item['id'] for item in block['member_habits']], [habit['id']])
        finally:
            conn.close()

    def test_habit_delete_and_undo(self):
        hamid = self.client('hamid')
        created = hamid.post('/api/team-memory/habits',
                             json={'content': '回信控制在 100 词以内'})
        habit_id = created.get_json()['habit']['id']
        deleted = hamid.post(f'/api/team-memory/habits/{habit_id}/delete', json={})
        self.assertEqual(deleted.status_code, 200, deleted.get_data(as_text=True))
        self.assertEqual(hamid.get('/api/team-memory/habits').get_json()['habits'], [])
        retired = hamid.get('/api/team-memory/habits?status=retired').get_json()['habits']
        self.assertEqual([item['id'] for item in retired], [habit_id])
        self.assertEqual(hamid.post(f"/api/undo/{deleted.get_json()['undo_token']}",
                                    json={}).status_code, 200)
        self.assertEqual([item['id'] for item in
                          hamid.get('/api/team-memory/habits').get_json()['habits']], [habit_id])

    def test_generation_block_carries_source_and_stops_at_delete(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        created = hamid.post('/api/team-memory/traits',
                             json={'customer_id': customer_id, 'content': '客户主要做透明板'})
        trait_id = created.get_json()['trait']['id']
        block = hamid.get(f'/api/team-memory/overview?customer_id={customer_id}').get_json()
        self.assertEqual([item['id'] for item in block['traits']], [trait_id])
        self.assertEqual(block['traits'][0]['customer_id'], customer_id)
        self.assertEqual(hamid.post(f'/api/team-memory/traits/{trait_id}/delete',
                                    json={}).status_code, 200)
        block = hamid.get(f'/api/team-memory/overview?customer_id={customer_id}').get_json()
        self.assertEqual(block['traits'], [])

    def test_operation_log_records_trait_and_habit_writes(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        hamid.post('/api/team-memory/traits',
                   json={'customer_id': customer_id, 'content': '客户主要做透明板'})
        hamid.post('/api/team-memory/habits', json={'content': '回信短一点'})
        conn = sqlite3.connect(os.path.join(self.tempdir.name, 'hamid.db'))
        try:
            rows = conn.execute(
                "SELECT target_type FROM operation_logs "
                "WHERE target_type IN ('customer_trait','member_habit','team_memory')").fetchall()
        finally:
            conn.close()
        kinds = {row[0] for row in rows}
        self.assertIn('customer_trait', kinds)
        self.assertIn('member_habit', kinds)


class CustomerDialogueMemoryTest(TeamMemoryBase):
    def open_thread(self, client, customer_id):
        response = client.post(f'/api/inbox/customers/{customer_id}/thread', json={})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()['thread']['id']

    def reply(self, client, thread_id, text, revision):
        return client.post(f'/api/inbox/threads/{thread_id}/reply',
                           json={'text': text, 'seen_revision': revision})

    def test_a_sentence_splits_into_trait_habit_and_run_requirement(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        response = self.reply(
            hamid, thread_id,
            '记住，客户主要做透明板，以后不要用 Following 开头，这封控制在 80 词以内', 0)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        message = response.get_json()['message']
        notice = message['hints']['memory_notice']
        texts = [item['text'] for item in notice['items']]
        self.assertEqual(texts, ['客户主要做透明板', '不要用 Following 开头'])
        self.assertEqual([item['kind'] for item in notice['items']],
                         ['customer_trait', 'member_habit'])
        self.assertEqual(notice['run'][0]['value'], 80)
        self.assertTrue(notice['undo_token'])

        traits = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        self.assertEqual([item['content'] for item in traits], ['客户主要做透明板'])
        self.assertEqual(traits[0]['source_message_id'], message['id'])
        self.assertEqual(traits[0]['source_thread_id'], thread_id)
        habits = hamid.get('/api/team-memory/habits').get_json()['habits']
        self.assertEqual([item['content'] for item in habits], ['不要用 Following 开头'])
        self.assertEqual(habits[0]['task_scope'], 'reply')
        self.assertEqual(habits[0]['structured']['avoid_openings'], ['Following'])
        # 本次一次性的 80 词要求不是永久习惯。
        self.assertNotIn('max_words', habits[0]['structured'])

    def test_the_reading_side_gets_the_trait_next_time(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '记住，客户主要做透明板，只做超市渠道', 0)
        context = self.client().get(
            f'/api/integrations/sela/customer-threads/{thread_id}/context',
            headers=self.sela_headers()).get_json()
        traits = context['customer_traits']
        self.assertEqual([item['content'] for item in traits], ['客户主要做透明板，只做超市渠道'])
        self.assertEqual(traits[0]['source_message_id'], context['thread']['messages'][0]['id'])
        self.assertFalse(context['memory_warnings'])

    def test_correction_replaces_the_fact_and_replays_do_not_duplicate(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '客户主要做透明板', 0)
        corrected = self.reply(hamid, thread_id, '你记错了，他们不做透明板，做磨砂板', 1)
        self.assertEqual(corrected.status_code, 200, corrected.get_data(as_text=True))
        traits = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}&status=all').get_json()['traits']
        active = [item for item in traits if item['status'] == 'active']
        self.assertEqual([item['content'] for item in active], ['做磨砂板'])
        self.assertTrue(active[0]['supersedes_id'])

    def test_question_is_not_recorded_as_a_fact(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '他们是不是主要做透明板？', 0)
        traits = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}&status=all').get_json()['traits']
        self.assertEqual(traits, [])

    def test_delete_blocks_a_replay_from_the_same_message(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '记住，客户做透明板，客户在巴西', 0)
        traits = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        self.assertEqual(len(traits), 2)
        transparent = next(item for item in traits if '透明板' in item['content'])
        brazil = next(item for item in traits if '巴西' in item['content'])
        hamid.post(f"/api/team-memory/traits/{transparent['id']}/delete", json={})

        # 同一句话的延迟重放：删掉的不会回来，另一个事实也不受影响。
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            message = conn.execute(
                'SELECT id FROM inbox_messages WHERE thread_id=? ORDER BY seq LIMIT 1',
                (thread_id,)).fetchone()[0]
            receipt = team_memory_dialogue.apply(
                conn, thread_id=thread_id, customer_id=customer_id, member='hamid',
                text='记住，客户做透明板，客户在巴西', source_message_id=message)
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(receipt['written'], [])
        active = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        self.assertEqual([item['content'] for item in active], [brazil['content']])

    def test_undo_of_the_notice_removes_everything_the_message_wrote(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        response = self.reply(hamid, thread_id, '客户主要做透明板，以后写短一点', 0)
        notice = response.get_json()['message']['hints']['memory_notice']
        self.assertEqual(len(notice['items']), 2)
        undone = hamid.post(f"/api/undo/{notice['undo_token']}", json={})
        self.assertEqual(undone.status_code, 200, undone.get_data(as_text=True))
        self.assertEqual(
            hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits'], [])
        self.assertEqual(hamid.get('/api/team-memory/habits').get_json()['habits'], [])

    def test_sela_reads_the_block_and_posts_usage(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '客户做磨砂板，以后回信控制在 100 词以内', 0)
        service = self.client()
        block = service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-block'
            '?task=reply&run_id=run-1', headers=self.sela_headers())
        self.assertEqual(block.status_code, 200, block.get_data(as_text=True))
        body = block.get_json()
        self.assertEqual(body['thread_id'], thread_id)
        self.assertEqual(body['customer_id'], customer_id)
        self.assertEqual([item['content'] for item in body['customer_traits']], ['客户做磨砂板'])
        self.assertEqual([item['id'] for item in body['member_habits']][0][:6], 'HABIT-')
        self.assertTrue(body['customer_traits'][0]['version'])
        self.assertEqual(body['run_id'], 'run-1')

        record = service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-usage',
            json={'run_id': 'run-1', 'agent': 'reply', 'usage': [
                {'kind': 'customer_trait', 'id': body['customer_traits'][0]['id'],
                 'injected': True, 'declared': True, 'validation': 'passed'},
                {'kind': 'member_habit', 'id': body['member_habits'][0]['id'],
                 'injected': True, 'declared': True, 'validation': 'passed',
                 'validation_detail': '89 words, no banned opening'},
            ]}, headers=self.sela_headers())
        self.assertEqual(record.status_code, 200, record.get_data(as_text=True))
        usage = hamid.get('/api/team-memory/usage?run_id=run-1').get_json()['usage']
        self.assertEqual({item['kind'] for item in usage}, {'customer_trait', 'member_habit'})
        self.assertTrue(all(item['declared'] and item['validation'] == 'passed' for item in usage))
        by_kind = {item['kind']: item for item in usage}
        # 依据面板直接展示每一条说了什么、从哪来，不再让前端二次查询。
        self.assertEqual(by_kind['customer_trait']['title'], '客户特点')
        self.assertEqual(by_kind['customer_trait']['content'], '客户做磨砂板')
        self.assertEqual(by_kind['customer_trait']['source'], '你记下的')
        self.assertEqual(by_kind['member_habit']['title'], '写作习惯')
        self.assertEqual(by_kind['member_habit']['content'], '回信控制在 100 词以内')
        self.assertEqual(by_kind['member_habit']['source'], '你明确要求')

    def test_the_reading_side_gets_effective_company_rules(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        created = hamid.post('/api/memories', json={
            'kind': 'rule', 'topic_key': 'context_rule', 'title': '报价口径',
            'body': '含运费报价须 Hamid 确认。',
            'applies_when': {'task': ['inbox', 'reply', 'writer']},
            'structured': {}, 'effective_from': '2020-01-01', 'status': 'active'})
        self.assertEqual(created.status_code, 201, created.get_data(as_text=True))
        context = self.client().get(
            f'/api/integrations/sela/customer-threads/{thread_id}/context',
            headers=self.sela_headers()).get_json()
        company = context['company_memories']
        self.assertEqual([item['topic_key'] for item in company['rules']], ['context_rule'])
        self.assertFalse(company.get('conflict'))
        self.assertFalse(company.get('unavailable'))

    def test_another_member_cannot_read_a_habit_through_the_usage_record(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '客户做磨砂板，以后回信控制在 100 词以内', 0)
        service = self.client()
        block = service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-block'
            '?task=reply&run_id=run-private', headers=self.sela_headers()).get_json()
        record = service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-usage',
            json={'run_id': 'run-private', 'agent': 'reply', 'usage': [
                {'kind': 'customer_trait', 'id': block['customer_traits'][0]['id'],
                 'injected': True, 'declared': True, 'validation': 'passed'},
                {'kind': 'member_habit', 'id': block['member_habits'][0]['id'],
                 'injected': True, 'declared': True, 'validation': 'passed'},
            ]}, headers=self.sela_headers())
        self.assertEqual(record.status_code, 200, record.get_data(as_text=True))
        mine = hamid.get('/api/team-memory/usage?run_id=run-private').get_json()['usage']
        self.assertEqual({item['kind'] for item in mine}, {'customer_trait', 'member_habit'})
        theirs = self.client('amy').get(
            '/api/team-memory/usage?run_id=run-private').get_json()['usage']
        # SQLite keeps one database per member, so a colleague sees no row at
        # all; PostgreSQL shares them, so the same receipt stops at the shared
        # customer row.  Either way a member's own habit never comes back.
        self.assertNotIn('member_habit', [item['kind'] for item in theirs])

    def test_sela_delete_through_feedback_respects_customer_scope(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '客户做磨砂板', 0)
        traits = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        service = self.client()
        response = service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-feedback',
            json={'action': 'delete', 'kind': 'customer_trait', 'id': traits[0]['id']},
            headers=self.sela_headers())
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(
            hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits'], [])

    def _feedback(self, service, thread_id, **body):
        return service.post(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-feedback',
            json=body, headers=self.sela_headers())

    def test_an_edit_seen_twice_becomes_a_weak_habit(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        service = self.client()
        first = self._feedback(
            service, thread_id, action='observed', kind='member_habit', id='',
            topic_key='reply_avoid_opening_following_up', content='回信不要以 Following up 开头',
            structured={'avoid_openings': ['Following up']}, task_scope='reply',
            draft_id='draft-1', diff='body:opening_removed')
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        body = first.get_json()
        self.assertFalse(body['promoted'])
        self.assertEqual(body['memory']['status'], 'candidate')
        # A retry of the same draft is the same evidence: it never promotes.
        replay = self._feedback(
            service, thread_id, action='observed', kind='member_habit', id='',
            topic_key='reply_avoid_opening_following_up', content='回信不要以 Following up 开头',
            structured={'avoid_openings': ['Following up']}, task_scope='reply',
            draft_id='draft-1', diff='body:opening_removed')
        self.assertFalse(replay.get_json()['promoted'])
        self.assertEqual(replay.get_json()['memory']['status'], 'candidate')
        second = self._feedback(
            service, thread_id, action='observed', kind='member_habit', id='',
            topic_key='reply_avoid_opening_following_up', content='回信不要以 Following up 开头',
            structured={'avoid_openings': ['Following up']}, task_scope='reply',
            draft_id='draft-2', diff='body:opening_removed')
        self.assertEqual(second.status_code, 200, second.get_data(as_text=True))
        promoted = second.get_json()
        self.assertTrue(promoted['promoted'])
        self.assertEqual(promoted['memory']['status'], 'active')
        self.assertEqual(promoted['memory']['strength'], 'observed')
        habits = hamid.get('/api/team-memory/habits').get_json()['habits']
        self.assertEqual([(item['topic_key'], item['strength']) for item in habits],
                         [('reply_avoid_opening_following_up', 'observed')])
        # A generation now receives the weak habit exactly as the letter check
        # expects it.
        block = service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-block'
            '?task=reply&run_id=run-9', headers=self.sela_headers()).get_json()
        self.assertEqual(block['member_habits'][0]['structured'],
                         {'avoid_openings': ['Following up']})

    def test_a_deleted_observed_habit_cannot_be_observed_back(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        service = self.client()
        first = self._feedback(
            service, thread_id, action='observed', kind='member_habit', id='',
            topic_key='reply_short', content='回信写短一点', structured={'tone': 'short'},
            task_scope='reply', draft_id='draft-1', diff='body:short:70').get_json()
        habit_id = first['memory']['id']
        deleted = hamid.post(f'/api/team-memory/habits/{habit_id}/delete', json={})
        self.assertEqual(deleted.status_code, 200, deleted.get_data(as_text=True))
        again = self._feedback(
            service, thread_id, action='observed', kind='member_habit', id='',
            topic_key='reply_short', content='回信写短一点', structured={'tone': 'short'},
            task_scope='reply', draft_id='draft-2', diff='body:short:70')
        self.assertEqual(again.status_code, 409, again.get_data(as_text=True))
        self.assertEqual(again.get_json()['code'], 'memory_conflict')
        self.assertEqual(hamid.get('/api/team-memory/habits').get_json()['habits'], [])
        # Saying it again by hand is a new instruction, and undo works.
        explicit = hamid.post('/api/team-memory/habits',
                              json={'task_scope': 'reply', 'topic_key': 'reply_short',
                                    'content': '回信写短一点'})
        self.assertEqual(explicit.status_code, 201, explicit.get_data(as_text=True))
        explicit_id = explicit.get_json()['habit']['id']
        # 撤销旧删除不能盖掉之后新建的版本：冲突返回，新版本继续生效。
        undo = hamid.post(f"/api/undo/{deleted.get_json()['undo_token']}", json={})
        self.assertEqual(undo.status_code, 409, undo.get_data(as_text=True))
        habits = hamid.get('/api/team-memory/habits').get_json()['habits']
        self.assertEqual([item['id'] for item in habits], [explicit_id])

    def test_a_correction_from_a_person_wins_over_an_observed_habit(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        service = self.client()
        for draft_id in ('draft-1', 'draft-2'):
            self._feedback(service, thread_id, action='observed', kind='member_habit', id='',
                           topic_key='reply_max_words', content='回信控制在 60 词以内',
                           structured={'max_words': 60}, task_scope='reply',
                           draft_id=draft_id, diff='body:short:60')
        corrected = self._feedback(
            service, thread_id, action='correction', kind='member_habit', id='',
            topic_key='reply_max_words', content='回信控制在 80 词以内',
            structured={'max_words': 80}, task_scope='reply', run_id='run-c')
        self.assertEqual(corrected.status_code, 200, corrected.get_data(as_text=True))
        habits = hamid.get('/api/team-memory/habits').get_json()['habits']
        self.assertEqual([(item['content'], item['strength']) for item in habits],
                         [('回信控制在 80 词以内', 'explicit')])
        # A later edit of the same topic does not undo the person's instruction.
        self._feedback(service, thread_id, action='observed', kind='member_habit', id='',
                       topic_key='reply_max_words', content='回信控制在 60 词以内',
                       structured={'max_words': 60}, task_scope='reply',
                       draft_id='draft-3', diff='body:short:60')
        habits = hamid.get('/api/team-memory/habits').get_json()['habits']
        self.assertEqual([(item['content'], item['strength']) for item in habits],
                         [('回信控制在 80 词以内', 'explicit')])

    def test_reply_habit_heard_in_dialogue_reaches_inbox_context(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '以后不要用 Following 开头', 0)
        service = self.client()
        context = service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/context',
            headers=self.sela_headers()).get_json()
        self.assertEqual([item['content'] for item in context['member_habits']],
                         ['不要用 Following 开头'])
        block = service.get(
            f'/api/integrations/sela/customer-threads/{thread_id}/memory-block'
            '?task=inbox&run_id=run-inbox', headers=self.sela_headers()).get_json()
        self.assertEqual([item['content'] for item in block['member_habits']],
                         ['不要用 Following 开头'])

    def test_spoken_forget_deletes_the_named_trait_and_undo_restores_it(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '客户主要做透明板', 0)
        forgotten = self.reply(hamid, thread_id, '忘掉客户主要做透明板', 1)
        self.assertEqual(forgotten.status_code, 200, forgotten.get_data(as_text=True))
        notice = forgotten.get_json()['message']['hints']['memory_notice']
        self.assertTrue(notice['summary'].startswith('已忘掉：'))
        self.assertTrue(notice['undo_token'])
        self.assertEqual(
            hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits'], [])
        undo = hamid.post(f"/api/undo/{notice['undo_token']}", json={})
        self.assertEqual(undo.status_code, 200, undo.get_data(as_text=True))
        traits = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        self.assertEqual([item['content'] for item in traits], ['客户主要做透明板'])

    def test_new_message_restating_a_deleted_fact_is_remembered_again(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '客户主要做透明板', 0)
        traits = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        deleted = hamid.post(f"/api/team-memory/traits/{traits[0]['id']}/delete", json={})
        self.assertEqual(deleted.status_code, 200, deleted.get_data(as_text=True))
        restated = self.reply(hamid, thread_id, '客户主要做透明板', 1)
        self.assertEqual(restated.status_code, 200, restated.get_data(as_text=True))
        traits = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits']
        self.assertEqual([item['content'] for item in traits], ['客户主要做透明板'])

    def test_rejected_feedback_retires_memory_instead_of_reactivating(self):
        customer_id = self.make_customer()
        hamid = self.client('hamid')
        thread_id = self.open_thread(hamid, customer_id)
        self.reply(hamid, thread_id, '客户做磨砂板，以后不要用 Following 开头', 0)
        trait = hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits'][0]
        habit = hamid.get('/api/team-memory/habits').get_json()['habits'][0]
        service = self.client()
        rejected_trait = self._feedback(
            service, thread_id, action='rejected', kind='customer_trait', id=trait['id'],
            content='客户做磨砂板')
        self.assertEqual(rejected_trait.status_code, 200, rejected_trait.get_data(as_text=True))
        self.assertEqual(
            hamid.get(f'/api/team-memory/traits?customer_id={customer_id}').get_json()['traits'], [])
        history = hamid.get(
            f'/api/team-memory/traits?customer_id={customer_id}&status=all').get_json()['traits']
        self.assertEqual(history[0]['status'], 'retired')
        rejected_habit = self._feedback(
            service, thread_id, action='rejected', kind='member_habit', id=habit['id'],
            content='不要用 Following 开头', topic_key=habit['topic_key'],
            structured=habit['structured'], task_scope='reply')
        self.assertEqual(rejected_habit.status_code, 200, rejected_habit.get_data(as_text=True))
        self.assertEqual(hamid.get('/api/team-memory/habits').get_json()['habits'], [])
        self.assertEqual(
            hamid.get('/api/team-memory/habits?status=retired').get_json()['habits'][0]['status'],
            'retired')

    def test_evidence_quote_is_hidden_from_colleagues(self):
        item = {'created_by': 'hamid',
                'evidence': [{'type': 'dialogue_clause', 'quote': '私聊里说的话'}]}
        colleague = team_memory._public_source(item, viewer='amy')
        owner = team_memory._public_source(item, viewer='hamid')
        self.assertNotIn('quote', colleague['evidence'][0])
        self.assertEqual(owner['evidence'][0]['quote'], '私聊里说的话')

    def test_general_sela_memory_block_gives_no_personal_habits_to_unattended_runs(self):
        hamid = self.client('hamid')
        hamid.post('/api/team-memory/habits', json={'task_scope': 'writer', 'content': '开发信先写行业'})
        service = self.client()
        unattended = service.get(
            '/api/integrations/sela/memory-block?task=writer&run_id=run-2',
            headers=self.sela_headers())
        self.assertEqual(unattended.status_code, 200, unattended.get_data(as_text=True))
        self.assertEqual(unattended.get_json()['member_habits'], [])
        attended = service.get(
            '/api/integrations/sela/memory-block?task=writer&run_id=run-3&unattended=0',
            headers=self.sela_headers())
        self.assertEqual(attended.status_code, 200, attended.get_data(as_text=True))
        self.assertEqual([item['legacy_user_id'] for item in attended.get_json()['member_habits']],
                         ['hamid'])
        usage = service.post(
            '/api/integrations/sela/memory-usage',
            json={'run_id': 'run-3', 'agent': 'writer', 'usage': [
                {'kind': 'member_habit',
                 'id': attended.get_json()['member_habits'][0]['id'],
                 'injected': True, 'declared': False, 'validation': 'not_checked'}]},
            headers=self.sela_headers())
        self.assertEqual(usage.status_code, 200, usage.get_data(as_text=True))


if __name__ == '__main__':
    unittest.main()
