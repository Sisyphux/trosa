"""Inbox assistant answers "is X due for a follow-up?" from real records.  Synthetic data only."""

import importlib.util
import os
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import ask_customer as ask  # noqa: E402
import db  # noqa: E402
from tests import pg_isolation  # noqa: E402


class ParseTest(unittest.TestCase):
    def test_questions(self):
        self.assertEqual(ask.parse_question('甲公司是不是该跟进了？'), ('ask', '甲公司'))
        self.assertEqual(ask.parse_question('Bob 最近怎么样'), ('ask', 'Bob'))
        self.assertEqual(ask.parse_question('那个客户是不是也该跟了'), ('ask', ''))
        self.assertEqual(ask.parse_question('2'), ('choose', 2))
        self.assertEqual(ask.parse_question('确认'), ('confirm', ''))

    def test_notes_are_left_alone(self):
        self.assertIsNone(ask.parse_question('今天和 Carlos 通了电话，他要 3mm 透明板报价，下周二前给他'))
        self.assertIsNone(ask.parse_question('已发报价'))
        # 指令里出现「如何」「跟进」「过」时不等于在问某位客户该不该跟进
        self.assertIsNone(ask.parse_question('发一下我们的目录如何很简单问一下需求就行，不要超过五十次'))
        self.assertIsNone(ask.parse_question('发一下我们的目录，怎么简单问一下需求就行，不要超过五十次'))
        # 泛泛的跟进问句不是在问某位客户，不能把「今天还有什么待办」当成客户名去查
        self.assertIsNone(ask.parse_question('今天还有什么待办可以跟进的吗'))
        self.assertIsNone(ask.parse_question('有什么需要跟进的客户吗'))

    def test_when(self):
        today = date(2026, 10, 30)
        self.assertEqual(ask.parse_when('推迟到11月5日', today), date(2026, 11, 5))
        self.assertEqual(ask.parse_when('下周三', today), date(2026, 11, 4))
        self.assertEqual(ask.parse_when('两周后', today), date(2026, 11, 13))
        self.assertIsNone(ask.parse_when('晚点吧', today))


def event(day, direction, text, eid):
    return {'account_id': 'a', 'event_id': eid, 'event_type': 'communication', 'direction': direction,
            'content': text, 'result': '', 'next_plan': '', 'source_module': 'sela', 'occurred_at': day,
            'payload': {}}


ACCOUNT = {'account_id': 'a', 'name': '甲公司', 'deleted_at': ''}
TODAY = date(2026, 10, 30)


class AssessTest(unittest.TestCase):
    def test_customer_waiting_can_follow_with_dated_basis(self):
        r = ask.assess(ACCOUNT, [event('2026-10-20', 'inbound', '请报价 3mm 板', 'e1')], [], TODAY)
        self.assertEqual(r['verdict'], ask.CAN)
        self.assertEqual(r['rule'], 'R1')
        text = ask.compose('甲公司', r, TODAY)
        self.assertTrue(text.startswith('结论：可以跟'))
        self.assertIn('10月20日', text)
        self.assertIn('之后的情况我看不到', text)

    def test_just_contacted_waits(self):
        r = ask.assess(ACCOUNT, [event('2026-10-28', 'outbound', '已回复', 'e1')], [], TODAY)
        self.assertEqual(r['verdict'], ask.WAIT)

    def test_future_task_waits(self):
        tasks = [{'remind_date': '2026-11-10', 'title': '发样品', 'reminder_type': 'follow_up'}]
        r = ask.assess(ACCOUNT, [event('2026-10-01', 'outbound', '报价已发', 'e1')], tasks, TODAY)
        self.assertEqual(r['verdict'], ask.WAIT)
        self.assertIn('11月10日', r['why'])

    def test_no_records_and_archived_say_no(self):
        r = ask.assess(ACCOUNT, [], [], TODAY)
        self.assertEqual(r['verdict'], ask.NO)
        self.assertIn('没有', ask.compose('甲公司', r, TODAY))
        self.assertEqual(ask.assess({**ACCOUNT, 'deleted_at': '2026-01-01'}, [], [], TODAY)['verdict'], ask.NO)

    def test_quote_silence_can_follow(self):
        r = ask.assess(ACCOUNT, [event('2026-10-05', 'outbound', '发了报价单 quote', 'e1')], [], TODAY)
        self.assertEqual(r['verdict'], ask.CAN)
        self.assertEqual(r['rule'], 'R2')


def load_app():
    spec = importlib.util.spec_from_file_location('trosa_ask_customer_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_a, **_k: None
    return module


class ConversationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_dir = db.DB_DIR
        self.old_demo = os.environ.pop('CRM_SEED_DEMO_DATA', None)
        db.DB_DIR = self.tmp.name
        pg_isolation.fresh_database()
        db.init_all_dbs()
        self.module = load_app()
        self.today = self.module._calendar_today()
        db.set_db_user('hamid')
        conn = db.get_db()
        self.ids = {}
        for key, name, company in (('a', '李', '蓝海贸易'), ('b', '王', '蓝海塑料'), ('c', '赵', '晨光板材')):
            conn.execute('INSERT INTO customers (name, company) VALUES (?, ?)', (name, company))
            self.ids[key] = conn.execute('SELECT max(id) FROM customers').fetchone()[0]
        day = (self.today - timedelta(days=9)).isoformat()
        conn.execute("INSERT INTO follow_up_logs (customer_id, content, follow_date, direction) "
                     "VALUES (?, '客户来信问 3mm 板价格', ?, 'inbound')", (self.ids['c'], day))
        conn.commit()
        conn.close()
        self.client = self.module.app.test_client()
        with self.client.session_transaction() as s:
            s['user'] = 'hamid'

    def tearDown(self):
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.old_dir
        if self.old_demo is not None:
            os.environ['CRM_SEED_DEMO_DATA'] = self.old_demo
        self.tmp.cleanup()

    def ask(self, text, thread=None, key=None):
        if thread is None:
            r = self.client.post('/api/inbox/threads', json={'text': text, 'idempotency_key': key or 'k-' + text})
        else:
            r = self.client.post(f'/api/inbox/threads/{thread["id"]}/reply',
                                 json={'text': text, 'seen_revision': thread['revision'], 'idempotency_key': 'k-' + text})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.last_body = r.get_json()
        return r.get_json()['thread']

    def last(self, thread):
        return thread['messages'][-1]

    def rows(self, sql):
        conn = db.get_db()
        try:
            return conn.execute(sql).fetchall()
        finally:
            conn.close()

    def test_answer_has_verdict_dates_and_customer_link(self):
        thread = self.ask('晨光板材是不是该跟进了？')
        msg = self.last(thread)
        self.assertEqual(msg['role'], 'sela')
        self.assertTrue(msg['text'].startswith('结论：可以跟'))
        self.assertEqual(msg['refs'], [{'type': 'customer', 'id': str(self.ids['c'])}])
        self.assertEqual(thread['awaiting'], 'human')
        thread = self.ask('晨光板材最近怎么样', thread)
        self.assertTrue(self.last_body.get('answered'))    # the page stays on this conversation

    def test_unknown_name_goes_to_assistant_for_context_or_public_search(self):
        for text in ('不存在的某某公司是不是该跟进了？', '苹果公司最近怎么样？'):
            thread = self.ask(text)
            self.assertEqual(thread['awaiting'], 'sela')
            self.assertEqual(self.last(thread)['text'], text)

    def test_ambiguous_asks_which_then_answers(self):
        thread = self.ask('蓝海 最近怎么样')
        self.assertIn('有几位对得上', self.last(thread)['text'])
        thread = self.ask('1', thread)
        self.assertTrue(self.last(thread)['text'].startswith('结论：'))

    def test_postpone_needs_confirm_then_creates_dated_task(self):
        thread = self.ask('晨光板材是不是该跟进了？')
        before = self.rows('SELECT count(*) FROM reminders')[0][0]
        thread = self.ask('推迟到11月5日', thread)
        self.assertIn('请回复「确认」', self.last(thread)['text'])
        self.assertEqual(self.rows('SELECT count(*) FROM reminders')[0][0], before)    # nothing written yet
        thread = self.ask('确认', thread)
        self.assertIn('已记下', self.last(thread)['text'])
        row = self.rows("SELECT customer_id, remind_date FROM reminders WHERE is_done=0")[-1]
        self.assertEqual(row[0], self.ids['c'])
        self.assertTrue(row[1].endswith('-11-05'))

    def test_asking_is_read_only(self):
        tables = ('customers', 'follow_up_logs', 'reminders')
        before = [self.rows(f'SELECT count(*) FROM {t}')[0][0] for t in tables]
        self.ask('晨光板材是不是该跟进了？')
        self.assertEqual(before, [self.rows(f'SELECT count(*) FROM {t}')[0][0] for t in tables])

    def test_notes_still_go_to_the_normal_assistant(self):
        thread = self.ask('今天和晨光板材的赵总通了电话，他要报价')
        self.assertEqual(len(thread['messages']), 1)
        self.assertEqual(thread['awaiting'], 'sela')

    def test_generic_followup_question_is_not_answered_as_a_customer_name(self):
        thread = self.ask('今天还有什么待办可以跟进的吗')
        self.assertEqual(len(thread['messages']), 1, thread)
        self.assertEqual(thread['awaiting'], 'sela')
        self.assertFalse(self.last_body.get('answered'))
        self.assertNotIn('没有找到', thread['messages'][0].get('text', ''))

    def test_replay_does_not_answer_twice(self):
        first = self.ask('晨光板材是不是该跟进了？')
        self.ask('晨光板材是不是该跟进了？')
        stored = self.client.get(f'/api/inbox/threads/{first["id"]}').get_json()['thread']
        self.assertEqual(len(stored['messages']), 2)

    def test_customer_dialogue_question_goes_to_the_customer_assistant(self):
        opened = self.client.post(f'/api/inbox/customers/{self.ids["c"]}/thread',
                                  json={'idempotency_key': 'open-customer'})
        self.assertEqual(opened.status_code, 200, opened.get_data(as_text=True))
        thread = opened.get_json()['thread']
        thread = self.ask('这个客户有什么最新的进展，有什么可以跟进的点吗', thread)
        self.assertEqual(len(thread['messages']), 1)              # 只留下人的问题
        self.assertEqual(thread['awaiting'], 'sela')              # 等客户助手回答
        self.assertFalse(self.last_body.get('answered'))          # 旧规则没有抢先答

    def _sela_thread(self, subject):
        conn = db.get_db()
        try:
            conn.execute('BEGIN IMMEDIATE')
            body = self.module._dialogue.create_thread(
                conn, payload={'title': '晨光板材：客户回信了', 'text': '客户回信了：如果你们有现货，按规格确认价格。',
                               'subject': subject, 'awaiting': 'human'},
                idempotency_key='sela-' + subject, actor='sela')
            conn.commit()
            return body['thread']
        finally:
            conn.close()

    def _reply(self, thread, text):
        r = self.client.post(f'/api/inbox/threads/{thread["id"]}/reply',
                             json={'text': text, 'seen_revision': thread['revision'],
                                   'idempotency_key': 'reply-' + thread['id'] + '-' + str(thread['revision'])})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.last_body = r.get_json()
        return r.get_json()['thread']

    def test_reply_in_sela_prospect_thread_is_not_taken_as_customer_name(self):
        for subject in ('prospect:gc-civil', 'prospect:1890'):
            thread = self._sela_thread(subject)
            thread = self._reply(thread, '发一下我们的目录如何很简单问一下需求就行，不要超过五十次')
            self.assertEqual(len(thread['messages']), 2, thread)   # 只有人和 sela 的两条
            self.assertEqual(thread['awaiting'], 'sela', thread)
            self.assertFalse(self.last_body.get('answered'))
            self.assertNotIn('没有找到', self.last(thread)['text'])
            thread = self._reply(thread, '发一下我们的目录，怎么简单问一下需求就行，不要超过五十次')
            self.assertEqual(len(thread['messages']), 3, thread)   # 仍只有人的两条新回复和 sela 原话
            self.assertEqual(thread['awaiting'], 'sela', thread)

    def test_note_thread_still_answers_followup_questions(self):
        thread = self.ask('晨光板材是不是该跟进了？')
        self.assertTrue(self.last(thread)['text'].startswith('结论：'))
        thread = self.ask('发一下我们的目录如何很简单问一下需求就行，不要超过五十次', thread)
        self.assertEqual(self.last(thread)['text'], '发一下我们的目录如何很简单问一下需求就行，不要超过五十次')
        self.assertEqual(thread['awaiting'], 'sela')

    def test_general_requests_in_new_and_existing_notes_go_to_sela(self):
        requests = (
            '今天是周几？',
            '今天美国有什么新闻？',
            '翻译成英文：我们要不要跟进？',
            '今天还有什么待办可以跟进的吗',
            '今天还有什么待办可以跟进吗',
            '明天要跟进谁',
            '他最近有回复吗',
            '帮我写封跟进邮件好吗',
            '提醒我明天联系蓝海贸易',
            '跟进邮件怎么写',
            '帮我看看今天所有客户有哪些需要跟进',
            '帮我起草一封跟进邮件，问问报价有没有进展',
            '查一下之前的沟通历史，客户提过什么要求',
            '换个话题，帮我整理一下今天的工作计划',
        )
        for index, text in enumerate(requests):
            with self.subTest(text=text, context='new'):
                thread = self.ask(text)
                self.assertTrue(thread['subject'].startswith('note:'), thread)
                self.assertEqual(len(thread['messages']), 1, thread)
                self.assertEqual(self.last(thread)['text'], text)
                self.assertEqual(thread['awaiting'], 'sela')
                self.assertFalse(self.last_body.get('answered'))
            with self.subTest(text=text, context='after_verdict'):
                thread = self.ask('晨光板材是不是该跟进了？', key=f'verdict-{index}')
                self.assertTrue(thread['subject'].startswith('note:'), thread)
                self.assertTrue(self.last(thread)['text'].startswith('结论：'))
                previous_count = len(thread['messages'])
                thread = self._reply(thread, text)
                self.assertEqual(len(thread['messages']), previous_count + 1, thread)
                self.assertEqual(self.last(thread)['text'], text)
                self.assertEqual(thread['awaiting'], 'sela')
                self.assertFalse(self.last_body.get('answered'))

    def test_shortcut_does_not_guess_from_stale_or_ambiguous_refs(self):
        refs = [{'type': 'customer', 'id': str(self.ids[key])} for key in ('a', 'c')]
        verdict = {'role': 'sela', 'text': '结论：可以跟。', 'refs': refs[:1]}
        for previous in (dict(verdict, refs=refs), {'role': 'sela', 'text': '已查过所有待办'}):
            for text in ('他该跟进吗', '推迟到下周三'):
                last = {'role': 'human', 'text': text}
                thread = {'messages': [verdict, previous, last]}
                self.assertIsNone(self.module._ask_customer_reply_for(None, thread, last))

    def test_partial_match_does_not_choose_a_customer(self):
        thread = self.ask('晨光最近怎么样')
        self.assertEqual(thread['awaiting'], 'sela')
        self.assertFalse(self.last_body.get('answered'))

    def test_postpone_with_date_followup_requires_confirmation(self):
        thread = self.ask('晨光板材是不是该跟进了？')
        before = self.rows('SELECT count(*) FROM reminders')[0][0]
        thread = self._reply(thread, '晚点吧')
        self.assertIn('哪一天', self.last(thread)['text'])
        self.assertEqual(self.rows('SELECT count(*) FROM reminders')[0][0], before)
        thread = self._reply(thread, '下周三')
        self.assertIn('请回复「确认」', self.last(thread)['text'])
        self.assertEqual(self.rows('SELECT count(*) FROM reminders')[0][0], before)
        thread = self._reply(thread, '确认')
        self.assertIn('已记下', self.last(thread)['text'])
        rows = self.rows('SELECT customer_id, remind_date FROM reminders WHERE is_done=0')
        self.assertEqual(len(rows), before + 1)
        self.assertEqual(rows[-1][0], self.ids['c'])
        expected = ask.parse_when('下周三', self.today)
        self.assertEqual(str(rows[-1][1])[:10], expected.isoformat())


if __name__ == '__main__':
    unittest.main()
