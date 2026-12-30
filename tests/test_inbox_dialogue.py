"""Inbox dialogue backend tests (contract §8.1 matrix, DB level).

These exercise ``inbox_dialogue`` directly against an isolated SQLite database;
route/auth behaviour lives in ``test_inbox_dialogue_routes.py`` and the
concurrent PostgreSQL rehearsal in ``test_inbox_dialogue_postgres.py``.
"""

import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db  # noqa: E402
from tests import pg_isolation  # noqa: E402
import inbox_dialogue as dialogue  # noqa: E402

FIXTURE_DIR = Path(__file__).resolve().parent / 'fixtures' / 'inbox_contract'
SCHEMA_DIR = FIXTURE_DIR / 'schemas'
VALIDATOR_PATH = FIXTURE_DIR / 'validator.py'


def load_validator():
    spec = importlib.util.spec_from_file_location('inbox_contract_validator_dlg',
                                                  str(VALIDATOR_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class DialogueTestCase(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        self.original_backend = os.environ.get('TRADE_OS_DATA_BACKEND')
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        os.environ.pop('TRADE_OS_DATA_BACKEND', None)
        pg_isolation.fresh_database()
        db.init_all_dbs()
        db.set_db_user('hamid')
        self.conn = db.get_db()

    def tearDown(self):
        try:
            self.conn.close()
        except Exception:
            pass
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.original_db_dir
        if self.original_demo is not None:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        if self.original_backend is not None:
            os.environ['TRADE_OS_DATA_BACKEND'] = self.original_backend
        self.tempdir.cleanup()

    # -- helpers -----------------------------------------------------------
    def create(self, **payload):
        payload.setdefault('title', '测试对话')
        payload.setdefault('text', 'sela 提问')
        key = payload.pop('idempotency_key', None)
        return dialogue.create_thread(self.conn, payload=payload, idempotency_key=key)

    def assert_error(self, ctx, code):
        error = ctx.exception
        self.assertEqual(error.code, code)
        return error


class InboxDialogueMatrixTest(DialogueTestCase):
    def test_create_then_existing_subject_returns_existing(self):
        first = self.create(subject='prospect:abc', text='第一条')
        self.assertTrue(first['created'])
        self.assertEqual(first['thread']['revision'], 1)
        self.assertEqual(first['thread']['awaiting'], 'human')
        self.assertEqual(len(first['thread']['messages']), 1)
        self.assertEqual(first['thread']['messages'][0]['role'], 'sela')
        self.assertEqual(first['thread']['messages'][0]['awaiting_after'], 'human')

        second = self.create(subject='prospect:abc', text='第二条')
        self.assertFalse(second['created'])
        self.assertEqual(second['thread']['id'], first['thread']['id'])
        self.assertEqual(len(second['thread']['messages']), 1)

    def test_append_bumps_revision_and_stale_is_rejected(self):
        thread_id = self.create()['thread']['id']
        body = dialogue.append_message(
            self.conn, thread_id=thread_id,
            payload={'text': '追加', 'seen_revision': 1})
        self.assertEqual(body['thread']['revision'], 2)
        self.assertEqual(body['thread']['messages'][-1]['seq'], 2)
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.append_message(self.conn, thread_id=thread_id,
                                    payload={'text': '过期', 'seen_revision': 1})
        self.assert_error(ctx, 'thread_changed')
        self.assertEqual(ctx.exception.details['current_revision'], 2)

    def test_close_is_idempotent_and_append_after_close_fails(self):
        thread_id = self.create()['thread']['id']
        closed = dialogue.close_thread(self.conn, thread_id=thread_id,
                                       payload={'summary': '已处理', 'seen_revision': 1})
        self.assertEqual(closed['thread']['status'], 'closed')
        self.assertEqual(closed['thread']['awaiting'], 'none')
        self.assertEqual(closed['thread']['closed_by'], 'sela')
        self.assertEqual(len(closed['thread']['messages']), 1)

        again = dialogue.close_thread(self.conn, thread_id=thread_id,
                                      payload={'summary': '再关一次'})
        self.assertTrue(again['success'])
        self.assertEqual(again['thread']['status'], 'closed')
        self.assertEqual(again['thread']['closed_summary'], '已处理')

        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.append_message(self.conn, thread_id=thread_id,
                                    payload={'text': '关闭后追加'})
        self.assert_error(ctx, 'thread_closed')

    def test_human_reply_sets_awaiting_sela_and_stale_rejected(self):
        thread_id = self.create()['thread']['id']
        body = dialogue.reply_human(self.conn, thread_id=thread_id,
                                    payload={'text': '人已回复', 'seen_revision': 1})
        self.assertEqual(body['thread']['awaiting'], 'sela')
        self.assertEqual(body['thread']['revision'], 2)
        self.assertEqual(body['message']['role'], 'human')
        self.assertEqual(body['message']['seq'], 2)
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(self.conn, thread_id=thread_id,
                                 payload={'text': '过期回复', 'seen_revision': 1})
        self.assert_error(ctx, 'thread_changed')

    def test_user_close_records_human_summary(self):
        thread_id = self.create()['thread']['id']
        body = dialogue.user_close(self.conn, thread_id=thread_id,
                                   payload={'seen_revision': 1, 'note': '不需要了'})
        self.assertEqual(body['thread']['closed_by'], 'human')
        self.assertEqual(body['thread']['closed_summary'], '用户关闭：不需要了')

    def test_reply_after_close_is_thread_closed(self):
        thread_id = self.create()['thread']['id']
        dialogue.close_thread(self.conn, thread_id=thread_id,
                              payload={'summary': '关闭'})
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(self.conn, thread_id=thread_id,
                                 payload={'text': '关闭后回复', 'seen_revision': 1})
        self.assert_error(ctx, 'thread_closed')

    def test_resume_reopens_archived_thread_and_keeps_closing_summary(self):
        thread_id = self.create(subject='prospect:poly')['thread']['id']
        dialogue.close_thread(self.conn, thread_id=thread_id,
                              payload={'summary': '联系人已换成 Terri'})
        body = dialogue.resume_thread(
            self.conn, thread_id=thread_id,
            payload={'text': '再单独给她推一封', 'seen_revision': 1})
        self.assertTrue(body['reopened'])
        thread = body['thread']
        self.assertEqual(thread['status'], 'open')
        self.assertEqual(thread['awaiting'], 'sela')
        self.assertIsNone(thread['closed_at'])
        self.assertIsNone(thread['closed_by'])
        self.assertIsNone(thread['closed_summary'])
        # 收尾那句不进回收站：它变成一条助手消息，留在记录里。
        self.assertEqual([m['text'] for m in thread['messages']],
                         ['sela 提问', '联系人已换成 Terri', '再单独给她推一封'])
        self.assertEqual(thread['messages'][-1]['role'], 'human')
        self.assertEqual(thread['revision'], 3)
        self.assertEqual(body['message']['seq'], 3)

    def test_resume_replay_is_idempotent_by_key(self):
        thread_id = self.create()['thread']['id']
        dialogue.close_thread(self.conn, thread_id=thread_id, payload={'summary': '关闭'})
        first = dialogue.resume_thread(self.conn, thread_id=thread_id,
                                       payload={'text': '还在吗', 'seen_revision': 1},
                                       idempotency_key='resume-key-1')
        again = dialogue.resume_thread(self.conn, thread_id=thread_id,
                                       payload={'text': '还在吗', 'seen_revision': 1},
                                       idempotency_key='resume-key-1')
        self.assertEqual(first['message']['id'], again['message']['id'])
        self.assertEqual(len(again['thread']['messages']), 3)

    def test_resume_rejects_stale_revision(self):
        thread_id = self.create()['thread']['id']
        dialogue.close_thread(self.conn, thread_id=thread_id, payload={'summary': '关闭'})
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.resume_thread(self.conn, thread_id=thread_id,
                                   payload={'text': '接着说', 'seen_revision': 0})
        self.assert_error(ctx, 'thread_changed')

    def test_reply_keeps_the_quoted_passage_on_the_human_message(self):
        thread_id = self.create()['thread']['id']
        quote = {'text': '这几句报价先压着', 'author': '助手', 'message_id': thread_id}
        body = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '那就压在这几天前回', 'seen_revision': 1, 'quote': quote},
            idempotency_key='quote-1', actor='hamid')
        self.assertEqual(body['message']['hints']['quote'], quote)
        stored = dialogue.get_thread(self.conn, thread_id=thread_id)
        human = [m for m in stored['thread']['messages'] if m['role'] == 'human'][-1]
        self.assertEqual(human['hints']['quote'], quote)
        # 同一请求重放：不重复写一条，也不因 quote 不同算冲突。
        again = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '那就压在这几天前回', 'seen_revision': 1, 'quote': quote},
            idempotency_key='quote-1', actor='hamid')
        self.assertEqual(again['message']['id'], body['message']['id'])
        self.assertEqual(len(again['thread']['messages']), 2)

    def test_reply_rejects_malformed_quote(self):
        thread_id = self.create()['thread']['id']
        cases = [
            '不是对象',
            {'text': ''},
            {'text': '长' * (dialogue.MAX_QUOTE_TEXT + 1)},
            {'text': '摘录', 'author': '长' * (dialogue.MAX_QUOTE_AUTHOR + 1)},
            {'text': '摘录', 'message_id': 'not-a-uuid'},
            # 半个代理字符（客户端按 UTF-16 切在 emoji 中间时会出现）：报 invalid_request，
            # 不能让它在写库时炸成 500。
            {'text': 'a' * (dialogue.MAX_QUOTE_TEXT - 1) + '\ud83d'},
            {'text': '摘录', 'author': '\ud83d'},
        ]
        for quote in cases:
            with self.assertRaises(dialogue.DialogueError) as ctx:
                dialogue.reply_human(
                    self.conn, thread_id=thread_id,
                    payload={'text': '回复', 'seen_revision': 1, 'quote': quote})
            self.assert_error(ctx, 'invalid_request')
        # 坏的 quote 不落盘，正常回复照样可以。
        body = dialogue.reply_human(self.conn, thread_id=thread_id,
                                    payload={'text': '回复', 'seen_revision': 1})
        self.assertIsNone(body['message'].get('hints') or None)

    def test_reply_keeps_several_quoted_passages(self):
        thread_id = self.create()['thread']['id']
        quotes = [
            {'text': '这几句报价先压着', 'author': '助手', 'message_id': thread_id},
            {'text': '北美的先不用管。', 'author': '你说'},
        ]
        body = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '两天前回的那段照这个说', 'seen_revision': 1, 'quote': quotes},
            idempotency_key='quote-many', actor='hamid')
        self.assertEqual(body['message']['hints']['quote'], quotes)
        stored = dialogue.get_thread(self.conn, thread_id=thread_id)
        human = [m for m in stored['thread']['messages'] if m['role'] == 'human'][-1]
        self.assertEqual(human['hints']['quote'], quotes)
        # 重放不重复写；只带第一段的同一个 key 算冲突，不会悄悄改写。
        again = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '两天前回的那段照这个说', 'seen_revision': 1, 'quote': quotes},
            idempotency_key='quote-many', actor='hamid')
        self.assertEqual(again['message']['id'], body['message']['id'])
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(
                self.conn, thread_id=thread_id,
                payload={'text': '两天前回的那段照这个说', 'seen_revision': 1, 'quote': quotes[:1]},
                idempotency_key='quote-many', actor='hamid')
        self.assert_error(ctx, 'idempotency_conflict')

    def test_reply_rejects_bad_quote_lists(self):
        thread_id = self.create()['thread']['id']
        one = {'text': '摘录', 'author': '助手'}
        cases = [
            [],
            [one] * (dialogue.MAX_QUOTES + 1),
            [one, {'text': ''}],
            [one, {'text': '摘录', 'message_id': 'not-a-uuid'}],
            '不是对象',
        ]
        for quote in cases:
            with self.assertRaises(dialogue.DialogueError) as ctx:
                dialogue.reply_human(
                    self.conn, thread_id=thread_id,
                    payload={'text': '回复', 'seen_revision': 1, 'quote': quote})
            self.assert_error(ctx, 'invalid_request')

    def test_resume_keeps_the_quoted_passage(self):
        thread_id = self.create()['thread']['id']
        dialogue.close_thread(self.conn, thread_id=thread_id, payload={'summary': '关闭'})
        body = dialogue.resume_thread(
            self.conn, thread_id=thread_id,
            payload={'text': '这句我再确认下', 'seen_revision': 1,
                     'quote': {'text': '联系人已换成 Terri', 'author': '你说'}},
            actor='hamid')
        self.assertTrue(body['reopened'])
        self.assertEqual(body['message']['hints']['quote'],
                         {'text': '联系人已换成 Terri', 'author': '你说'})

    def test_resume_names_the_open_thread_when_subject_is_already_open(self):
        first = self.create(subject='prospect:dup')['thread']['id']
        dialogue.close_thread(self.conn, thread_id=first, payload={'summary': '关闭'})
        second = self.create(subject='prospect:dup')['thread']['id']
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.resume_thread(self.conn, thread_id=first,
                                   payload={'text': '接着说', 'seen_revision': 1})
        self.assert_error(ctx, 'subject_open')
        self.assertEqual(ctx.exception.details['thread_id'], second)

    def test_reply_after_system_message_sets_awaiting_sela(self):
        thread_id = self.create()['thread']['id']
        now = dialogue._now()
        self.conn.execute(
            'INSERT INTO inbox_messages '
            '(id, thread_id, seq, role, text, suggested_replies, refs, hints, '
            ' attachments, awaiting_after, created_at) '
            "VALUES (?, ?, 2, 'system', '系统失败', '[]', '[]', NULL, '[]', NULL, ?)",
            ('sys-msg-1', thread_id, now))
        self.conn.execute(
            'UPDATE inbox_threads SET revision=2, updated_at=? WHERE id=?',
            (now, thread_id))
        self.conn.commit()
        # A system message is never an action trigger; a human reply still wins.
        body = dialogue.reply_human(self.conn, thread_id=thread_id,
                                    payload={'text': '人回复', 'seen_revision': 2})
        self.assertEqual(body['thread']['awaiting'], 'sela')

    def test_cross_scope_thread_is_not_found(self):
        thread_id = self.create()['thread']['id']
        self.conn.execute(
            "INSERT INTO inbox_threads "
            "(id, organization_id, legacy_user_id, title, status, awaiting, revision, "
            " opened_at, updated_at) "
            "VALUES (?, ?, 'someone-else', '别人的', 'open', 'human', 1, ?, ?)",
            ('other-thread', dialogue.ORG_ID, dialogue._now(), dialogue._now()))
        self.conn.commit()
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.get_thread(self.conn, thread_id='other-thread')
        self.assert_error(ctx, 'not_found')
        self.assertTrue(dialogue.get_thread(self.conn, thread_id=thread_id)['thread'])

    def test_idempotency_replay_and_conflict(self):
        body = self.create(subject='prospect:replay', text='原请求',
                           idempotency_key='key-1')
        again = self.create(subject='prospect:replay', text='原请求',
                            idempotency_key='key-1')
        self.assertEqual(again['thread']['id'], body['thread']['id'])
        self.assertEqual(again['created'], body['created'])
        with self.assertRaises(dialogue.DialogueError) as ctx:
            self.create(subject='prospect:replay', text='不同请求',
                        idempotency_key='key-1')
        self.assert_error(ctx, 'idempotency_conflict')

    def test_throttle_cap_and_existing_subject_exemption(self):
        original = dialogue.DAILY_NEW_THREAD_CAP
        dialogue.DAILY_NEW_THREAD_CAP = 1
        try:
            self.create(subject='prospect:cap-a', text='第一条')
            # Over the cap, but the subject already has an open thread.
            existing = self.create(subject='prospect:cap-a', text='再来')
            self.assertFalse(existing['created'])
            with self.assertRaises(dialogue.DialogueError) as ctx:
                self.create(subject='prospect:cap-b', text='新主体')
            self.assert_error(ctx, 'rate_limited')
        finally:
            dialogue.DAILY_NEW_THREAD_CAP = original

    def test_irreversible_confirmation_flow(self):
        thread_id = self.create()['thread']['id']
        proposal = dialogue.append_message(
            self.conn, thread_id=thread_id, payload={'text': '提议动作'})
        proposal_id = proposal['thread']['messages'][-1]['id']
        confirmation = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '确认执行', 'seen_revision': proposal['thread']['revision']})
        confirmation_id = confirmation['message']['id']

        def handler(conn, arguments, now):
            return {'ran': arguments.get('op')}

        body = dialogue.irreversible_action(
            self.conn, thread_id=thread_id, action='merge_identity',
            arguments={'op': 'merge'}, proposal_message_id=proposal_id,
            confirmed_by_message_id=confirmation_id, handler=handler,
            idempotency_key='irr-1')
        self.assertTrue(body['success'])
        self.assertEqual(body['result'], {'ran': 'merge'})

        # The confirmation is consumed once, in the same transaction.
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.irreversible_action(
                self.conn, thread_id=thread_id, action='merge_identity',
                arguments={'op': 'merge'}, proposal_message_id=proposal_id,
                confirmed_by_message_id=confirmation_id, handler=handler,
                idempotency_key='irr-2')
        error = self.assert_error(ctx, 'confirmation_required')
        self.assertEqual(error.details['reason'], 'already_consumed')

    def test_irreversible_rejects_bad_proposal_and_order(self):
        thread_id = self.create()['thread']['id']

        def handler(conn, arguments, now):
            return {}

        # No confirmation ids at all.
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.irreversible_action(
                self.conn, thread_id=thread_id, action='stop_contact',
                arguments={}, proposal_message_id=None,
                confirmed_by_message_id=None, handler=handler)
        self.assert_error(ctx, 'confirmation_required')

        # Confirmation earlier than proposal.
        early = dialogue.reply_human(self.conn, thread_id=thread_id,
                                     payload={'text': '确认', 'seen_revision': 1})
        late = dialogue.append_message(self.conn, thread_id=thread_id,
                                       payload={'text': '提议'})
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.irreversible_action(
                self.conn, thread_id=thread_id, action='stop_contact',
                arguments={}, proposal_message_id=late['thread']['messages'][-1]['id'],
                confirmed_by_message_id=early['message']['id'], handler=handler)
        error = self.assert_error(ctx, 'confirmation_required')
        self.assertEqual(error.details['reason'],
                         'confirmation_not_later_than_proposal')

        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.irreversible_action(
                self.conn, thread_id=thread_id, action='unknown_action',
                arguments={}, proposal_message_id=late['thread']['messages'][-1]['id'],
                confirmed_by_message_id=early['message']['id'], handler=handler)
        self.assert_error(ctx, 'invalid_request')

    def test_legacy_resolution_and_dual_write(self):
        legacy_id = 501
        canonical = '11111111-2222-3333-4444-555555555555'
        self.conn.execute(
            "INSERT INTO legacy_row_refs "
            "(organization_id, legacy_user_id, table_name, legacy_id, target_id, created_at) "
            "VALUES (?, 'hamid', 'inbox_items', ?, ?, ?)",
            (dialogue.ORG_ID, legacy_id, canonical, dialogue._now()))
        self.conn.commit()
        self.assertEqual(dialogue.resolve_legacy_thread_id(self.conn, legacy_id), canonical)

        thread_id = dialogue.dual_write_legacy_answer(
            self.conn, legacy_id=legacy_id, title='历史标题', content='历史内容',
            human_text='人的回答')
        self.assertEqual(thread_id, canonical)
        thread = dialogue.get_thread(self.conn, thread_id=canonical)['thread']
        self.assertEqual(thread['messages'][0]['text'], '历史内容')
        self.assertEqual(thread['messages'][0]['role'], 'sela')
        self.assertEqual(thread['messages'][1]['role'], 'human')
        self.assertEqual(thread['awaiting'], 'sela')

        # Unresolvable legacy id falls back to the deterministic uuid and still
        # writes a human message.
        fallback = dialogue.dual_write_legacy_answer(
            self.conn, legacy_id=999, title='无映射', content='内容', human_text='回答')
        self.assertEqual(fallback,
                         dialogue._deterministic_uuid('inbox:hamid:999'))

    def test_list_queue_and_counts(self):
        waiting_human = self.create(subject='prospect:list-a')['thread']['id']
        waiting_sela = self.create(subject='prospect:list-b')['thread']['id']
        dialogue.reply_human(self.conn, thread_id=waiting_sela,
                             payload={'text': '回复', 'seen_revision': 1})

        queue = dialogue.list_threads(self.conn, awaiting='sela', status='open', limit=200)
        ids = [item['id'] for item in queue['threads']]
        self.assertEqual(ids, [waiting_sela])
        self.assertEqual(queue['counts']['awaiting_sela'], 1)
        self.assertEqual(queue['counts']['awaiting_human'], 1)
        self.assertEqual(queue['counts']['open'], 2)

        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.list_threads(self.conn, awaiting='bogus')
        self.assert_error(ctx, 'invalid_request')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.list_threads(self.conn, status='bogus')
        self.assert_error(ctx, 'invalid_request')

    def test_list_pagination_cursor(self):
        for index in range(3):
            self.create(subject='prospect:page-%d' % index)
        first = dialogue.list_threads(self.conn, limit=2)
        self.assertEqual(len(first['threads']), 2)
        self.assertIsNotNone(first['next_cursor'])
        second = dialogue.list_threads(self.conn, limit=2, cursor=first['next_cursor'])
        self.assertEqual(len(second['threads']), 1)
        self.assertIsNone(second['next_cursor'])

    def test_list_search_matches_title_summary_and_messages_including_archived(self):
        open_thread = self.create(subject='prospect:search-open', title='Northwind 竞品')['thread']['id']
        archived = self.create(subject='prospect:search-done', title='别的标题',
                               text='回复里提到 100% 纯料')['thread']['id']
        dialogue.user_close(self.conn, thread_id=archived,
                            payload={'seen_revision': 1, 'note': '排除了竞品'})
        other = self.create(subject='prospect:search-other', title='无关对话')['thread']['id']
        self.assertEqual(
            [t['id'] for t in dialogue.list_threads(self.conn, status='all', q='northwind')['threads']],
            [open_thread])
        # 归档摘要也能搜到；归档后的对话照样能搜回来。
        self.assertEqual(
            [t['id'] for t in dialogue.list_threads(self.conn, status='all', q='排除')['threads']],
            [archived])
        # 消息正文里的 % 是字面量，不是通配符。
        self.assertEqual(
            [t['id'] for t in dialogue.list_threads(self.conn, status='all', q='100%')['threads']],
            [archived])
        self.assertEqual(
            [t['id'] for t in dialogue.list_threads(self.conn, status='all', q='纯料')['threads']],
            [archived])
        self.assertEqual(dialogue.list_threads(self.conn, status='all', q='不存在的内容')['threads'], [])
        self.assertNotIn(other, [t['id'] for t in dialogue.list_threads(self.conn, status='all', q='纯料')['threads']])

    def test_list_search_combines_with_status_and_subject_hits(self):
        closed_id = self.create(subject='prospect:extra-hit', title='标题不含关键词')['thread']['id']
        dialogue.user_close(self.conn, thread_id=closed_id, payload={'seen_revision': 1})
        second_closed = self.create(subject='prospect:extra-two', title='另一条')['thread']['id']
        dialogue.user_close(self.conn, thread_id=second_closed, payload={'seen_revision': 1})
        hits = dialogue.list_threads(self.conn, status='all', q='anything',
                                     extra_subjects=['prospect:extra-hit'])
        self.assertEqual([t['id'] for t in hits['threads']], [closed_id])
        reopened = dialogue.list_threads(self.conn, status='open', q='anything',
                                         extra_subjects=['prospect:extra-hit'])
        self.assertEqual(reopened['threads'], [])

    def test_search_rejects_bad_query(self):
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.list_threads(self.conn, q='x' * 201)
        self.assert_error(ctx, 'invalid_request')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.list_threads(self.conn, q=42)
        self.assert_error(ctx, 'invalid_request')

    def test_unarchive_reopens_without_writing_messages(self):
        thread_id = self.create(subject='prospect:undo')['thread']['id']
        dialogue.user_close(self.conn, thread_id=thread_id,
                            payload={'seen_revision': 1, 'note': '归档了'})
        body = dialogue.unarchive_thread(
            self.conn, thread_id=thread_id,
            payload={'seen_revision': 1}, idempotency_key='undo-1')
        self.assertTrue(body['reopened'])
        thread = body['thread']
        self.assertEqual(thread['status'], 'open')
        self.assertEqual(thread['awaiting'], 'human')
        self.assertIsNone(thread['closed_at'])
        self.assertIsNone(thread['closed_by'])
        self.assertIsNone(thread['closed_summary'])
        self.assertEqual(len(thread['messages']), 1)
        self.assertEqual(thread['revision'], 1)
        # 幂等重放。
        again = dialogue.unarchive_thread(
            self.conn, thread_id=thread_id,
            payload={'seen_revision': 1}, idempotency_key='undo-1')
        self.assertEqual(again['thread']['id'], thread['id'])
        # 已打开的对话再取消归档是空操作。
        noop = dialogue.unarchive_thread(self.conn, thread_id=thread_id, payload={})
        self.assertFalse(noop['reopened'])
        self.assertEqual(noop['thread']['status'], 'open')

    def test_unarchive_rejects_stale_and_subject_open(self):
        first = self.create(subject='prospect:undo-dup')['thread']['id']
        dialogue.user_close(self.conn, thread_id=first, payload={'seen_revision': 1})
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.unarchive_thread(self.conn, thread_id=first, payload={'seen_revision': 0})
        self.assert_error(ctx, 'thread_changed')
        second = self.create(subject='prospect:undo-dup')['thread']['id']
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.unarchive_thread(self.conn, thread_id=first, payload={'seen_revision': 1})
        self.assert_error(ctx, 'subject_open')
        self.assertEqual(ctx.exception.details['thread_id'], second)
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.unarchive_thread(self.conn, thread_id='00000000-0000-0000-0000-000000000000', payload={})
        self.assert_error(ctx, 'not_found')

    def test_observability_and_legacy_hits(self):
        self.create(subject='prospect:obs')
        dialogue.record_legacy_hit(self.conn, 'POST /api/inbox/questions/<id>/respond')
        dialogue.record_legacy_hit(self.conn, 'POST /api/inbox/questions/<id>/respond')
        observed = dialogue.observability(self.conn)
        self.assertEqual(observed['waiting_human'], 1)
        self.assertEqual(observed['waiting_sela'], 0)
        self.assertEqual(
            observed['legacy_route_hits_30d']['POST /api/inbox/questions/<id>/respond'], 2)
        self.assertIsNone(observed['oldest_wait_seconds'])


class MessageRewriteTest(DialogueTestCase):
    def _append_sela(self, thread_id, text, seen_revision, awaiting='human'):
        return dialogue.append_message(
            self.conn, thread_id=thread_id,
            payload={'text': text, 'seen_revision': seen_revision, 'awaiting': awaiting})

    def _thread(self, thread_id):
        return dialogue.get_thread(self.conn, thread_id=thread_id)['thread']

    def test_edit_human_message_regenerates_reply_and_bumps_revision(self):
        created = self.create(text='助手提问')
        thread_id = created['thread']['id']
        replied = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '旧回复', 'seen_revision': 1})
        human_id = replied['message']['id']
        self._append_sela(thread_id, '助手回答', 2, awaiting='human')
        thread = self._thread(thread_id)
        self.assertEqual(thread['revision'], 3)

        edited = dialogue.edit_human_message(
            self.conn, thread_id=thread_id, message_id=human_id,
            payload={'text': '新回复', 'seen_revision': 3}, idempotency_key='edit-1')
        self.assertTrue(edited['success'])
        self.assertEqual(edited['removed'], 1)
        self.assertEqual(edited['awaiting'], 'sela')
        self.assertEqual(edited['thread']['revision'], 4)
        self.assertEqual(edited['thread']['awaiting'], 'sela')
        self.assertEqual([m['role'] for m in edited['thread']['messages']], ['sela', 'human'])
        self.assertEqual(edited['thread']['messages'][1]['id'], human_id)
        self.assertEqual(edited['thread']['messages'][1]['text'], '新回复')
        self.assertTrue(edited['thread']['messages'][1]['hints']['edited_at'])
        self.assertEqual(edited['message']['text'], '新回复')

        # Replay with the same key returns the same body without editing again.
        replay = dialogue.edit_human_message(
            self.conn, thread_id=thread_id, message_id=human_id,
            payload={'text': '新回复', 'seen_revision': 3}, idempotency_key='edit-1')
        self.assertEqual(replay, edited)

        # The next assistant message clears both remaining seq and the bumped revision.
        appended = self._append_sela(thread_id, '重新回答', 4, awaiting='human')
        self.assertEqual(appended['thread']['revision'], 5)
        self.assertEqual(appended['thread']['messages'][-1]['seq'], 5)

    def test_edit_rejects_stale_wrong_role_closed_customer_and_busy(self):
        created = self.create(text='助手提问')
        thread_id = created['thread']['id']
        sela_id = created['thread']['messages'][0]['id']
        replied = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '旧回复', 'seen_revision': 1})
        human_id = replied['message']['id']

        # While the assistant is still working, edits wait instead of racing it.
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.edit_human_message(
                self.conn, thread_id=thread_id, message_id=human_id,
                payload={'text': '在等助手时改', 'seen_revision': 2})
        error = self.assert_error(ctx, 'sela_working')
        self.assertEqual(error.details['current_revision'], 2)

        answered = self._append_sela(thread_id, '助手回答', 2, awaiting='human')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.edit_human_message(
                self.conn, thread_id=thread_id, message_id=human_id,
                payload={'text': '过期', 'seen_revision': 2})
        self.assert_error(ctx, 'thread_changed')

        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.edit_human_message(
                self.conn, thread_id=thread_id, message_id=sela_id,
                payload={'text': '改助手', 'seen_revision': answered['thread']['revision']})
        self.assert_error(ctx, 'invalid_request')

        customer = dialogue.open_customer_thread(
            self.conn, customer_id=321, title='客户', idempotency_key='cust-open')
        customer_id = customer['thread']['id']
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.edit_human_message(
                self.conn, thread_id=customer_id, message_id=human_id,
                payload={'text': '改', 'seen_revision': 0})
        self.assert_error(ctx, 'customer_restricted')

        plain = self.create(subject='prospect:closed-edit', text='助手提问')['thread']['id']
        closed_msg = dialogue.reply_human(
            self.conn, thread_id=plain,
            payload={'text': '回复', 'seen_revision': 1})['message']['id']
        dialogue.close_thread(self.conn, thread_id=plain, payload={'summary': '完成'})
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.edit_human_message(
                self.conn, thread_id=plain, message_id=closed_msg,
                payload={'text': '改', 'seen_revision': 2})
        self.assert_error(ctx, 'thread_closed')

    def test_edit_note_opening_message_updates_title(self):
        created = dialogue.create_human_thread(
            self.conn, payload={'text': '今天和 Carlos 通了电话'}, actor='hamid')
        thread_id = created['thread']['id']
        message_id = created['thread']['messages'][0]['id']
        self.assertEqual(created['thread']['title'], '今天和 Carlos 通了电话')
        self._append_sela(thread_id, '收到', 1, awaiting='human')
        edited = dialogue.edit_human_message(
            self.conn, thread_id=thread_id, message_id=message_id,
            payload={'text': '今天和 Ana 通了电话', 'seen_revision': 2})
        self.assertEqual(edited['thread']['title'], '今天和 Ana 通了电话')
        self.assertEqual(edited['thread']['messages'][0]['text'], '今天和 Ana 通了电话')
        self.assertEqual(len(edited['thread']['messages']), 1)

    def test_rollback_removes_target_and_later_messages(self):
        created = self.create(text='助手提问')
        thread_id = created['thread']['id']
        replied = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '我的回复', 'seen_revision': 1})
        human_id = replied['message']['id']
        self._append_sela(thread_id, '助手回答', 2, awaiting='human')
        thread = self._thread(thread_id)

        # First message cannot be rolled back.
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.rollback_thread(
                self.conn, thread_id=thread_id,
                message_id=created['thread']['messages'][0]['id'],
                payload={'seen_revision': thread['revision']})
        self.assert_error(ctx, 'invalid_request')

        # Rolling back an assistant reply leaves the human tail waiting on sela.
        rolled = dialogue.rollback_thread(
            self.conn, thread_id=thread_id,
            message_id=thread['messages'][-1]['id'],
            payload={'seen_revision': thread['revision']})
        self.assertEqual(rolled['removed'], 1)
        self.assertEqual(rolled['awaiting'], 'sela')
        self.assertEqual(rolled['thread']['awaiting'], 'sela')
        self.assertEqual([m['role'] for m in rolled['thread']['messages']], ['sela', 'human'])

        # While sela is working on that human reply, nothing else can be rolled back.
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.rollback_thread(
                self.conn, thread_id=thread_id, message_id=human_id,
                payload={'seen_revision': rolled['thread']['revision']})
        self.assert_error(ctx, 'sela_working')

        # Once sela answers, rolling back the human reply also drops that answer.
        answered = self._append_sela(thread_id, '重答', rolled['thread']['revision'], awaiting='human')
        rolled = dialogue.rollback_thread(
            self.conn, thread_id=thread_id, message_id=human_id,
            payload={'seen_revision': answered['thread']['revision']})
        self.assertEqual(rolled['removed'], 2)
        self.assertEqual(rolled['awaiting'], 'human')
        self.assertEqual([m['role'] for m in rolled['thread']['messages']], ['sela'])
        self.assertEqual(rolled['thread']['messages'][0]['id'], created['thread']['messages'][0]['id'])

    def test_retry_drops_last_assistant_reply_and_waits_for_sela(self):
        created = self.create(text='助手提问')
        thread_id = created['thread']['id']
        replied = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '我的回复', 'seen_revision': 1})
        first_reply = self._append_sela(thread_id, '错误回答', 2, awaiting='human')
        second_reply = self._append_sela(thread_id, '又一句', 3, awaiting='human')
        thread = self._thread(thread_id)

        # Not the last message.
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.retry_message(
                self.conn, thread_id=thread_id,
                message_id=first_reply['thread']['messages'][-1]['id'],
                payload={'seen_revision': thread['revision']})
        self.assert_error(ctx, 'invalid_request')

        # Human message is not retryable.
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.retry_message(
                self.conn, thread_id=thread_id, message_id=replied['message']['id'],
                payload={'seen_revision': thread['revision']})
        self.assert_error(ctx, 'invalid_request')

        retried = dialogue.retry_message(
            self.conn, thread_id=thread_id,
            message_id=second_reply['thread']['messages'][-1]['id'],
            payload={'seen_revision': thread['revision']}, idempotency_key='retry-1')
        self.assertEqual(retried['removed'], 1)
        self.assertEqual(retried['awaiting'], 'sela')
        self.assertEqual([m['text'] for m in retried['thread']['messages']],
                         ['助手提问', '我的回复', '错误回答'])
        replay = dialogue.retry_message(
            self.conn, thread_id=thread_id,
            message_id=second_reply['thread']['messages'][-1]['id'],
            payload={'seen_revision': thread['revision']}, idempotency_key='retry-1')
        self.assertEqual(replay, retried)

        # A thread with no human message before the assistant cannot retry it.
        bare = self.create(subject='prospect:bare-retry', text='只有助手')['thread']
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.retry_message(
                self.conn, thread_id=bare['id'],
                message_id=bare['messages'][0]['id'],
                payload={'seen_revision': bare['revision']})
        self.assert_error(ctx, 'invalid_request')

    def test_rewrite_is_blocked_after_irreversible_action_or_recorded_fact(self):
        created = self.create(text='提议')
        thread_id = created['thread']['id']
        proposal_id = created['thread']['messages'][-1]['id']
        replied = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '确认执行', 'seen_revision': 1})
        confirmation_id = replied['message']['id']
        dialogue.irreversible_action(
            self.conn, thread_id=thread_id, action='merge_identity', arguments={},
            proposal_message_id=proposal_id, confirmed_by_message_id=confirmation_id,
            handler=lambda conn, arguments, now: {}, idempotency_key='irr-lock')
        later = self._append_sela(thread_id, '动作之后', 2, awaiting='human')
        later_id = later['thread']['messages'][-1]['id']
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.rollback_thread(
                self.conn, thread_id=thread_id, message_id=later_id,
                payload={'seen_revision': later['thread']['revision']})
        self.assert_error(ctx, 'action_already_done')

        fact_thread = self.create(subject='prospect:fact-lock', text='助手提问')['thread']
        fid = fact_thread['id']
        source = dialogue.reply_human(
            self.conn, thread_id=fid,
            payload={'text': '我的邮箱是 a@b.c', 'seen_revision': 1})['message']['id']
        dialogue.record_fact(
            self.conn, thread_id=fid, fact='note', arguments={},
            source_message_id=source, handler=lambda conn, arguments, now: {})
        self._append_sela(fid, '记下了', 2, awaiting='human')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.edit_human_message(
                self.conn, thread_id=fid, message_id=source,
                payload={'text': '改掉', 'seen_revision': 3})
        self.assert_error(ctx, 'action_already_done')
        later_human = dialogue.reply_human(
            self.conn, thread_id=fid,
            payload={'text': '后面再说', 'seen_revision': 3})['message']['id']
        after = self._append_sela(fid, '好', 4, awaiting='human')
        # A later message not cited by the fact can still be edited.
        edited = dialogue.edit_human_message(
            self.conn, thread_id=fid, message_id=later_human,
            payload={'text': '后面再说一句', 'seen_revision': after['thread']['revision']})
        self.assertEqual(edited['thread']['messages'][-1]['text'], '后面再说一句')


class InboxDialogueContractConsistencyTest(DialogueTestCase):
    @classmethod
    def setUpClass(cls):
        cls.validator = load_validator().Validator(str(SCHEMA_DIR))

    def schema(self, stem):
        with open(SCHEMA_DIR / (stem + '.schema.json'), encoding='utf-8') as handle:
            return json.load(handle)

    def assert_valid(self, stem, value):
        errors = self.validator.validate(self.schema(stem), value)
        self.assertEqual(errors, [], '%s: %s' % (stem, errors))

    def test_real_responses_validate_against_contract_schemas(self):
        created = self.create(subject='prospect:contract', text='你好',
                              suggested_replies=['是', '否'],
                              refs=[{'type': 'prospect', 'id': 'p1'}])
        self.assert_valid('threads-create-response', created)
        self.assert_valid('thread', created['thread'])
        thread_id = created['thread']['id']

        appended = dialogue.append_message(
            self.conn, thread_id=thread_id,
            payload={'text': '补充', 'seen_revision': 1})
        self.assert_valid('threads-append-response', appended)

        got = dialogue.get_thread(self.conn, thread_id=thread_id)
        self.assert_valid('threads-get-response', got)

        listing = dialogue.list_threads(self.conn, status='open')
        self.assert_valid('threads-list-response', listing)

        replied = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '人回复', 'seen_revision': 2})
        self.assert_valid('threads-reply-response', replied)
        self.assertIsNone(replied['undo_token'])

        # 带引用的回复：请求体本身要能过冻结合同（不额外带字段），结果和消息照常校验；
        # hints.quote 是 message.hints 允许的自由注解，不要求上游 schema 先加字段。
        quote = {'text': '人回复', 'author': '助手', 'message_id': replied['message']['id']}
        self.assert_valid('threads-reply-request', {
            'text': '接着那句回答', 'seen_revision': replied['thread']['revision'],
        })
        quoted = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '接着那句回答', 'seen_revision': replied['thread']['revision'],
                     'quote': quote})
        self.assert_valid('threads-reply-response', quoted)
        self.assert_valid('message', quoted['message'])
        self.assertEqual(quoted['message']['hints']['quote'], quote)

        closed = dialogue.close_thread(
            self.conn, thread_id=thread_id, payload={'summary': '完成'})
        self.assert_valid('threads-close-response', closed)

        listing_all = dialogue.list_threads(self.conn, status='all')
        self.assert_valid('threads-list-response', listing_all)

        self.assert_valid('observability', dialogue.observability(self.conn))

    def test_error_envelope_shape(self):
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.get_thread(self.conn, thread_id='missing-id')
        self.assert_valid('error', ctx.exception.body())

    def test_user_close_response_validates(self):
        thread_id = self.create()['thread']['id']
        body = dialogue.user_close(self.conn, thread_id=thread_id,
                                   payload={'seen_revision': 1, 'note': '不用'})
        self.assert_valid('threads-user-close-response', body)


if __name__ == '__main__':
    unittest.main()


class HumanNoteThreadTest(DialogueTestCase):
    """"记一笔"：the human opens the conversation, sela answers."""

    def test_human_note_starts_with_human_message_and_waits_for_sela(self):
        body = dialogue.create_human_thread(
            self.conn, payload={'text': '今天和 Carlos 通了电话\n他要 3mm 透明板报价'},
            idempotency_key='note-1', actor='hamid')
        thread = body['thread']
        self.assertTrue(body['created'])
        self.assertTrue(thread['subject'].startswith('note:'))
        self.assertEqual(thread['awaiting'], 'sela')
        self.assertEqual(thread['title'], '今天和 Carlos 通了电话')
        full = dialogue.get_thread(self.conn, thread_id=thread['id'])['thread']
        self.assertEqual([m['role'] for m in full['messages']], ['human'])
        listed = dialogue.list_threads(self.conn, awaiting='sela', status='open')
        self.assertIn(thread['id'], [t['id'] for t in listed['threads']])

    def test_screenshot_only_note_gets_placeholder_text(self):
        body = dialogue.create_human_thread(
            self.conn, payload={'text': '  ', 'attachment_ids': ['8f1c2a52-3c1e-4a4b-9f60-111111111111']},
            attachment_lookup=lambda _conn, ids: [{'file_object_id': ids[0], 'name': 'wa.png',
                                                   'mime_type': 'image/png'}])
        full = dialogue.get_thread(self.conn, thread_id=body['thread']['id'])['thread']
        self.assertEqual(full['messages'][0]['text'], dialogue.NOTE_ATTACHMENT_ONLY_TEXT)
        self.assertEqual(full['title'], '和助手说（截图）')
        self.assertEqual(full['messages'][0]['attachments'][0]['name'], 'wa.png')
        self.assertEqual(dialogue.thread_attachment_ids(self.conn, thread_id=body['thread']['id']),
                         ['8f1c2a52-3c1e-4a4b-9f60-111111111111'])

    def test_empty_note_is_refused(self):
        with self.assertRaises(dialogue.DialogueError):
            dialogue.create_human_thread(self.conn, payload={'text': ''})

    def test_same_key_replays_instead_of_opening_a_second_thread(self):
        first = dialogue.create_human_thread(self.conn, payload={'text': '记一笔'}, idempotency_key='k')
        again = dialogue.create_human_thread(self.conn, payload={'text': '记一笔'}, idempotency_key='k')
        self.assertEqual(first['thread']['id'], again['thread']['id'])
        self.assertEqual(dialogue.list_threads(self.conn, status='open')['counts']['open'], 1)


class CustomerAiDialogueTest(DialogueTestCase):
    def open(self, customer_id=123, key=None):
        return dialogue.open_customer_thread(
            self.conn, customer_id=customer_id, title='Contoso Demo', idempotency_key=key)

    def test_customer_thread_is_blank_permanent_and_reopens_same_id(self):
        first = self.open(key='open-1')
        self.assertTrue(first['created'])
        self.assertEqual(first['thread']['revision'], 0)
        self.assertEqual(first['thread']['messages'], [])
        self.assertEqual(first['thread']['subject'], 'customer:123')
        again = self.open(key='open-1')
        self.assertEqual(again['thread']['id'], first['thread']['id'])
        self.assertTrue(again['created'])  # exact idempotent replay returns the first response
        self.assertFalse(self.open()['created'])
        dialogue.user_close(self.conn, thread_id=first['thread']['id'],
                            payload={'seen_revision': 0, 'note': '稍后'}, actor='hamid')
        reopened = self.open()
        self.assertTrue(reopened['reopened'])
        self.assertEqual(reopened['thread']['id'], first['thread']['id'])
        self.assertEqual(reopened['thread']['status'], 'open')
        self.assertEqual(reopened['thread']['messages'], [])

    def test_customer_resume_does_not_invent_an_ai_closing_message(self):
        thread_id = self.open()['thread']['id']
        dialogue.user_close(self.conn, thread_id=thread_id,
                            payload={'seen_revision': 0, 'note': '稍后'}, actor='hamid')
        resumed = dialogue.resume_thread(
            self.conn, thread_id=thread_id,
            payload={'text': '继续', 'seen_revision': 0}, actor='hamid')
        self.assertTrue(resumed['reopened'])
        self.assertEqual([item['role'] for item in resumed['thread']['messages']], ['human'])

    def test_restricted_commands_are_refused_and_reply_stays_open(self):
        thread_id = self.open()['thread']['id']
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.create_thread(self.conn, payload={'subject': 'customer:123', 'title': 'x', 'text': 'x'})
        self.assertEqual(ctx.exception.code, 'customer_restricted')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.append_message(self.conn, thread_id=thread_id,
                                    payload={'text': '不该关闭', 'awaiting': 'sela'})
        self.assertEqual(ctx.exception.code, 'customer_restricted')
        replied = dialogue.append_message(self.conn, thread_id=thread_id,
                                          payload={'text': '可以继续', 'awaiting': 'human'})
        self.assertEqual(replied['thread']['status'], 'open')
        self.assertEqual(replied['thread']['awaiting'], 'human')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.close_thread(self.conn, thread_id=thread_id,
                                  payload={'summary': '完成', 'seen_revision': 1})
        self.assertEqual(ctx.exception.code, 'customer_restricted')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.record_fact(self.conn, thread_id=thread_id, fact='note', arguments={},
                                 source_message_id=replied['thread']['messages'][0]['id'], handler=None)
        self.assertEqual(ctx.exception.code, 'customer_restricted')

    def test_suggestions_are_idempotent_and_source_bound(self):
        thread_id = self.open()['thread']['id']
        reply = dialogue.append_message(self.conn, thread_id=thread_id,
                                        payload={'text': '建议记住偏好'})['thread']['messages'][0]
        item = {'type': 'memory', 'payload': {'content': '偏好邮件', 'memory_key': 'channel'},
                'idempotency_key': 'memory-suggest-1'}
        first = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123,
            source_message_id=reply['id'], suggestions=[item])
        second = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123,
            source_message_id=reply['id'], suggestions=[item])
        self.assertEqual(first[0]['id'], second[0]['id'])
        self.assertEqual(first[0]['status'], 'pending')
        changed = dict(item, payload={'content': '另一个内容', 'memory_key': 'channel'})
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.create_customer_suggestions(
                self.conn, thread_id=thread_id, customer_id=123,
                source_message_id=reply['id'], suggestions=[changed])
        self.assertEqual(ctx.exception.code, 'idempotency_conflict')

    def test_task_suggestions_normalize_task_id_and_replay_old_rows(self):
        import uuid
        thread_id = self.open()['thread']['id']
        reply = dialogue.append_message(self.conn, thread_id=thread_id,
                                        payload={'text': '改期'})['thread']['messages'][0]
        item = {'type': 'task',
                'payload': {'title': '改到年后', 'due_date': '2027-01-04', 'task_id': '42'},
                'idempotency_key': 'task-normalize-unit'}
        first = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123,
            source_message_id=reply['id'], suggestions=[item])[0]
        self.assertEqual(first['payload']['task_id'], 42)
        replay = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123,
            source_message_id=reply['id'], suggestions=[item])[0]
        self.assertEqual(replay['id'], first['id'])
        # Same key with the canonical integer or blank/omitted task_id is the same proposal.
        replay_int = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123,
            source_message_id=reply['id'],
            suggestions=[{'type': 'task',
                          'payload': {'title': '改到年后', 'due_date': '2027-01-04', 'task_id': 42},
                          'idempotency_key': 'task-normalize-unit'}])[0]
        self.assertEqual(replay_int['id'], first['id'])
        blank = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123, source_message_id=reply['id'],
            suggestions=[{'type': 'task',
                          'payload': {'title': '新建待办', 'due_date': '2027-01-06', 'task_id': ' '},
                          'idempotency_key': 'task-blank-unit'}])[0]
        self.assertNotIn('task_id', blank['payload'])
        replay_blank = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123, source_message_id=reply['id'],
            suggestions=[{'type': 'task',
                          'payload': {'title': '新建待办', 'due_date': '2027-01-06'},
                          'idempotency_key': 'task-blank-unit'}])[0]
        self.assertEqual(replay_blank['id'], blank['id'])
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.create_customer_suggestions(
                self.conn, thread_id=thread_id, customer_id=123,
                source_message_id=reply['id'],
                suggestions=[{'type': 'task',
                              'payload': {'title': '改到年后', 'due_date': '2027-01-04', 'task_id': 'abc'},
                              'idempotency_key': 'task-bad-unit'}])
        self.assertEqual(ctx.exception.code, 'invalid_request')

        # A row written before normalization stored the raw string id and hashed that raw payload.
        legacy_id = str(uuid.uuid4())
        legacy_payload = {'title': '旧建议', 'due_date': '2027-01-05', 'task_id': '42'}
        self.conn.execute(
            'INSERT INTO inbox_customer_suggestions '
            '(id, organization_id, legacy_user_id, thread_id, customer_id, source_message_id, '
            ' type, payload, status, idempotency_key, created_at) '
            "VALUES (?, ?, ?, ?, ?, ?, 'task', ?, 'pending', ?, ?)",
            (legacy_id, dialogue.ORG_ID, dialogue.scope_user(), thread_id, 123,
             reply['id'], dialogue._dump(legacy_payload), 'legacy-task-id', dialogue._now()))
        raw_hash = dialogue._hash({
            'op': 'suggest', 'thread_id': thread_id, 'source_message_id': reply['id'],
            'type': 'task', 'payload': legacy_payload,
        })
        dialogue.write_customer_audit(
            self.conn, thread_id=thread_id, customer_id=123, operation='suggest',
            actor='sela', source_message_id=reply['id'], idempotency_key='legacy-task-id',
            request_hash=raw_hash, before=None, after={'id': legacy_id})
        replayed = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123,
            source_message_id=reply['id'],
            suggestions=[{'type': 'task', 'payload': legacy_payload,
                          'idempotency_key': 'legacy-task-id'}])[0]
        self.assertEqual(replayed['id'], legacy_id)
        replayed_int = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123,
            source_message_id=reply['id'],
            suggestions=[{'type': 'task',
                          'payload': {'title': '旧建议', 'due_date': '2027-01-05', 'task_id': 42},
                          'idempotency_key': 'legacy-task-id'}])[0]
        self.assertEqual(replayed_int['id'], legacy_id)

        # A malformed task_id written before validation existed still replays by key.
        bad_legacy_id = str(uuid.uuid4())
        bad_payload = {'title': '旧坏编号', 'due_date': '2027-01-05', 'task_id': 'abc'}
        self.conn.execute(
            'INSERT INTO inbox_customer_suggestions '
            '(id, organization_id, legacy_user_id, thread_id, customer_id, source_message_id, '
            ' type, payload, status, idempotency_key, created_at) '
            "VALUES (?, ?, ?, ?, ?, ?, 'task', ?, 'pending', ?, ?)",
            (bad_legacy_id, dialogue.ORG_ID, dialogue.scope_user(), thread_id, 123,
             reply['id'], dialogue._dump(bad_payload), 'legacy-bad-task-id', dialogue._now()))
        dialogue.write_customer_audit(
            self.conn, thread_id=thread_id, customer_id=123, operation='suggest',
            actor='sela', source_message_id=reply['id'], idempotency_key='legacy-bad-task-id',
            request_hash=dialogue._hash({
                'op': 'suggest', 'thread_id': thread_id, 'source_message_id': reply['id'],
                'type': 'task', 'payload': bad_payload,
            }), before=None, after={'id': bad_legacy_id})
        replayed_bad = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123,
            source_message_id=reply['id'],
            suggestions=[{'type': 'task', 'payload': bad_payload,
                          'idempotency_key': 'legacy-bad-task-id'}])[0]
        self.assertEqual(replayed_bad['id'], bad_legacy_id)

    def test_memory_supersedes_edits_and_deletes_without_touching_messages(self):
        thread_id = self.open()['thread']['id']
        reply = dialogue.append_message(self.conn, thread_id=thread_id,
                                        payload={'text': '记住'})['thread']['messages'][0]
        first, old = dialogue.create_customer_memory(
            self.conn, thread_id=thread_id, customer_id=123, content='邮件沟通',
            memory_key='channel', source_message_id=reply['id'])
        self.assertIsNone(old)
        second, previous = dialogue.create_customer_memory(
            self.conn, thread_id=thread_id, customer_id=123, content='邮件沟通，周二上午',
            memory_key='channel', source_message_id=reply['id'])
        self.assertEqual(second['supersedes_memory_id'], first['id'])
        self.assertTrue(previous['active'])
        self.assertFalse(dialogue.get_customer_memory(
            self.conn, thread_id=thread_id, customer_id=123, memory_id=first['id'])['active'])
        updated, before = dialogue.update_customer_memory(
            self.conn, thread_id=thread_id, customer_id=123,
            memory_id=second['id'], content='邮件沟通，周三上午')
        self.assertEqual(updated['content'], '邮件沟通，周三上午')
        self.assertEqual(before['content'], '邮件沟通，周二上午')
        deleted, _ = dialogue.deactivate_customer_memory(
            self.conn, thread_id=thread_id, customer_id=123, memory_id=second['id'])
        self.assertFalse(deleted['active'])
        self.assertEqual(dialogue.list_customer_memories(
            self.conn, thread_id=thread_id, customer_id=123, active_only=True), [])
        self.assertEqual(len(dialogue.get_thread(self.conn, thread_id=thread_id)['thread']['messages']), 1)

    def test_state_rows_with_wrong_customer_binding_are_invisible(self):
        thread_id = self.open()['thread']['id']
        reply = dialogue.append_message(self.conn, thread_id=thread_id,
                                        payload={'text': '建议'})['thread']['messages'][0]
        suggestion = dialogue.create_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123, source_message_id=reply['id'],
            suggestions=[{'type': 'memory', 'payload': {'content': 'x'}, 'idempotency_key': 'binding'}])[0]
        self.conn.execute('UPDATE inbox_customer_suggestions SET customer_id=456 WHERE id=?',
                          (suggestion['id'],))
        self.assertEqual(dialogue.list_customer_suggestions(
            self.conn, thread_id=thread_id, customer_id=123), [])
        self.assertIsNone(dialogue.get_customer_suggestion(
            self.conn, thread_id=thread_id, customer_id=123, suggestion_id=suggestion['id']))

    def test_runner_system_status_can_keep_customer_thread_queued(self):
        thread_id = self.open()['thread']['id']
        body = dialogue.append_message(
            self.conn, thread_id=thread_id, role='system', actor='sela',
            payload={'text': '客户上下文暂时不可用，稍后重试', 'awaiting': 'sela'})
        self.assertEqual(body['thread']['messages'][0]['role'], 'system')
        self.assertEqual(body['thread']['awaiting'], 'sela')
        self.assertEqual(body['thread']['status'], 'open')

    def test_summary_watermark_only_moves_forward(self):
        thread_id = self.open()['thread']['id']
        for index in range(20):
            dialogue.append_message(self.conn, thread_id=thread_id,
                                    payload={'text': f'消息 {index + 1}', 'seen_revision': index})
        summary, before = dialogue.update_customer_summary(
            self.conn, thread_id=thread_id, customer_id=123,
            summarized_seq=20, summary='客户正在确认样品规格')
        self.assertEqual(summary['summarized_seq'], 20)
        self.assertIsNone(before)
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.update_customer_summary(
                self.conn, thread_id=thread_id, customer_id=123,
                summarized_seq=20, summary='倒退')
        self.assertEqual(ctx.exception.code, 'summary_seq_conflict')
        dialogue.append_message(self.conn, thread_id=thread_id,
                                payload={'text': '第二十一条', 'seen_revision': 20})
        summary, _ = dialogue.update_customer_summary(
            self.conn, thread_id=thread_id, customer_id=123,
            summarized_seq=21, summary='客户确认样品规格，等待报价')
        self.assertEqual(summary['summarized_seq'], 21)

    def test_cross_user_customer_thread_is_not_found(self):
        thread_id = self.open()['thread']['id']
        db.set_db_user('amy')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.require_customer_thread(self.conn, thread_id)
        self.assertEqual(ctx.exception.code, 'not_found')


class CustomerReplyThreadDialogueTest(DialogueTestCase):
    DRAFT_TEXT = """收件人：buyer@canadaplastic.example
主题：Re: Acrylic sheets inquiry
正文：
Hello Ana,

Thanks for your reply. Our cast acrylic sheets are 100% virgin material.

Best regards,
Hamid
附件：无
意思：回复客户：浇铸亚克力板 100% 新料，可提供规格。"""

    def setUp(self):
        super().setUp()
        cur = self.conn.execute(
            "INSERT INTO customers (name, company, country) VALUES (?, ?, ?)",
            ('Canada Plastic & Belting', 'Canada Plastic & Belting Inc', '加拿大'))
        self.customer_id = cur.lastrowid
        self.conn.execute(
            "INSERT INTO agent_prospect_profiles (legacy_user_id, source, source_id, customer_id) "
            "VALUES ('hamid', 'sela', 'trosa-customer-561', ?)", (self.customer_id,))
        self.conn.commit()

    def reply_thread(self, source_id='trosa-customer-561', title='Canada Plastic & Belting Inc：客户回信了',
                     text=None, **extra):
        # Mirrors Sela reply_inbox.deliver_one's real payload: a notice wakes
        # the Inbox agent with awaiting=sela and customer_reply_notice=true.
        payload = {'subject': f'prospect:{source_id}', 'title': title,
                   'text': self.DRAFT_TEXT if text is None else text,
                   'awaiting': 'sela', 'customer_reply_notice': True}
        payload.update(extra)
        return self.create(**payload)

    def test_mapped_reply_thread_is_customer_dialogue_and_synthesises_legacy_draft(self):
        created = self.reply_thread()
        thread = created['thread']
        self.assertTrue(thread['customer_dialogue'])
        self.assertEqual(thread['customer_id'], self.customer_id)
        message = thread['messages'][0]
        draft = message['hints']['draft']
        self.assertEqual(draft['draft_id'], message['id'])
        self.assertEqual(draft['to'], 'buyer@canadaplastic.example')
        self.assertEqual(draft['subject'], 'Re: Acrylic sheets inquiry')
        self.assertIn('100% virgin material', draft['body'])
        self.assertEqual(draft['attachments'], [])
        self.assertEqual(draft['summary'], '回复客户：浇铸亚克力板 100% 新料，可提供规格。')
        raw = self.conn.execute('SELECT hints FROM inbox_messages WHERE id=?', (message['id'],)).fetchone()
        self.assertIn(raw[0], (None, '', 'null'))

        fetched = dialogue.get_thread(self.conn, thread_id=thread['id'])['thread']
        self.assertTrue(fetched['customer_dialogue'])
        self.assertEqual(fetched['customer_id'], self.customer_id)
        self.assertEqual(fetched['messages'][0]['hints']['draft']['draft_id'], message['id'])

        cards = dialogue.list_customer_drafts(self.conn, thread_id=thread['id'],
                                              customer_id=self.customer_id)
        self.assertEqual(len(cards), 1)
        self.assertEqual(cards[0]['draft_id'], message['id'])
        self.assertEqual(cards[0]['status'], 'draft')
        self.assertEqual(cards[0]['to'], 'buyer@canadaplastic.example')

        row = dialogue.customer_thread_row(self.conn, thread['id'])
        self.assertEqual(str(row['id']), thread['id'])
        self.assertIsNone(dialogue.customer_thread_row(self.conn, thread['id'],
                                                       customer_id=self.customer_id + 1))
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.require_customer_thread(self.conn, thread['id'],
                                             customer_id=self.customer_id + 1)
        self.assert_error(ctx, 'not_found')

        listed = [item for item in dialogue.list_threads(
            self.conn, status='all')['threads'] if item['id'] == thread['id']][0]
        self.assertTrue(listed['customer_dialogue'])
        self.assertEqual(listed['customer_id'], self.customer_id)

    def test_fixed_customer_and_ordinary_prospect_threads_keep_shape(self):
        fixed = dialogue.open_customer_thread(
            self.conn, customer_id=self.customer_id, title='Contoso')['thread']
        self.assertNotIn('customer_dialogue', fixed)
        self.assertNotIn('customer_id', fixed)
        self.assertEqual(fixed['messages'], [])
        fixed_summary = [item for item in dialogue.list_threads(
            self.conn, status='all')['threads'] if item['id'] == fixed['id']][0]
        self.assertNotIn('customer_dialogue', fixed_summary)
        self.assertNotIn('customer_id', fixed_summary)

        plain = self.reply_thread(title='Canada Plastic & Belting Inc：有新回复')
        self.assertNotIn('customer_dialogue', plain['thread'])
        self.assertNotIn('customer_id', plain['thread'])
        self.assertIsNone(plain['thread']['messages'][0]['hints'])

        unmapped = self.reply_thread(source_id='not-mapped', title='Unknown Co：客户回信了')
        self.assertNotIn('customer_dialogue', unmapped['thread'])
        self.assertNotIn('customer_id', unmapped['thread'])
        self.assertIsNone(unmapped['thread']['messages'][0]['hints'])
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.append_message(
                self.conn, thread_id=unmapped['thread']['id'],
                payload={'text': '草稿', 'hints': {'draft': {
                    'to': 'buyer@unknown.example', 'subject': 'Re', 'body': 'Hello',
                    'attachments': [], 'summary': '回复。'}}})
        self.assert_error(ctx, 'invalid_request')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.list_customer_drafts(self.conn, thread_id=unmapped['thread']['id'])
        self.assert_error(ctx, 'not_found')

        self.conn.execute('UPDATE customers SET is_deleted=1, deleted_at=? WHERE id=?',
                          ('2026-12-24 00:00:00', self.customer_id))
        deleted = dialogue.get_thread(self.conn, thread_id=self.reply_thread(
            source_id='trosa-customer-561', title='Canada Plastic & Belting Inc：客户回信了 2')['thread']['id'])
        self.assertNotIn('customer_dialogue', deleted['thread'])
        self.assertIsNone(deleted['thread']['messages'][0]['hints'])

    def test_reply_thread_restricts_ai_writes_and_accepts_draft_hints(self):
        thread_id = self.reply_thread(text='客户回信了，先说明一下。')['thread']['id']
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.append_message(self.conn, thread_id=thread_id,
                                    payload={'text': '我先关掉', 'awaiting': 'sela'})
        self.assert_error(ctx, 'customer_restricted')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.close_thread(self.conn, thread_id=thread_id,
                                  payload={'summary': '完成'})
        self.assert_error(ctx, 'customer_restricted')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.record_fact(self.conn, thread_id=thread_id, fact='note', arguments={},
                                 source_message_id=thread_id, handler=None)
        self.assert_error(ctx, 'customer_restricted')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.irreversible_action(
                self.conn, thread_id=thread_id, action='merge_identity', arguments={},
                proposal_message_id=str(__import__('uuid').uuid4()),
                confirmed_by_message_id=str(__import__('uuid').uuid4()), handler=None)
        self.assert_error(ctx, 'customer_restricted')

        body = dialogue.append_message(
            self.conn, thread_id=thread_id,
            payload={'text': self.DRAFT_TEXT, 'seen_revision': 1,
                     'hints': {'draft': {
                         'to': 'buyer@canadaplastic.example', 'subject': 'Re: Acrylic sheets inquiry',
                         'body': 'Hello Ana, our cast acrylic sheets are 100% virgin material.',
                         'attachments': [], 'summary': '回复客户我们提供 100% 新料板。'}}})
        self.assertEqual(body['thread']['awaiting'], 'human')
        message = body['thread']['messages'][-1]
        self.assertEqual(message['role'], 'sela')
        draft = message['hints']['draft']
        self.assertEqual(draft['draft_id'], message['id'])
        self.assertTrue(draft['subject'].startswith('Re: '))
        self.assertEqual(len(dialogue.list_customer_drafts(
            self.conn, thread_id=thread_id, customer_id=self.customer_id)), 1)

        # A new customer-reply notice may wake the agent again with awaiting=sela.
        notice = dialogue.append_message(
            self.conn, thread_id=thread_id,
            payload={'text': '客户又回信了', 'awaiting': 'sela',
                     'customer_reply_notice': True})
        self.assertEqual(notice['thread']['awaiting'], 'sela')
        # A notice-shaped write carrying a draft card is still an agent reply.
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.append_message(
                self.conn, thread_id=thread_id,
                payload={'text': self.DRAFT_TEXT, 'awaiting': 'sela',
                         'customer_reply_notice': True,
                         'hints': {'draft': {
                             'to': 'buyer@canadaplastic.example', 'subject': 'Re: Acrylic',
                             'body': 'Hello.', 'attachments': [], 'summary': '回复。'}}})
        self.assert_error(ctx, 'customer_restricted')
        # A fixed customer:<id> dialogue never accepts the notice escape hatch.
        fixed = dialogue.open_customer_thread(
            self.conn, customer_id=self.customer_id, title='Contoso')['thread']
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.append_message(
                self.conn, thread_id=fixed['id'],
                payload={'text': '伪装通知', 'awaiting': 'sela',
                         'customer_reply_notice': True})
        self.assert_error(ctx, 'customer_restricted')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.append_message(
                self.conn, thread_id=thread_id,
                payload={'text': '坏标记', 'awaiting': 'sela',
                         'customer_reply_notice': 'yes'})
        self.assert_error(ctx, 'invalid_request')

        cur = self.conn.execute(
            "INSERT INTO customers (name, company, country) VALUES ('Second', 'Second Co', '美国')")
        self.conn.execute(
            "INSERT INTO agent_prospect_profiles (legacy_user_id, source, source_id, customer_id) "
            "VALUES ('hamid', 'sela', 'second-mapped', ?)", (cur.lastrowid,))
        self.conn.commit()
        with self.assertRaises(dialogue.DialogueError) as ctx:
            self.reply_thread(source_id='second-mapped', title='Second：客户回信了', text='普通文本',
                              awaiting='sela', customer_reply_notice=False)
        self.assert_error(ctx, 'customer_restricted')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            self.reply_thread(source_id='second-mapped', title='Second：客户回信了', text='普通文本',
                              awaiting='sela', customer_reply_notice='yes')
        self.assert_error(ctx, 'invalid_request')
        noticed = self.reply_thread(source_id='second-mapped', title='Second：客户回信了',
                                    text='客户回信了，通知 Inbox 助手起草。')
        self.assertTrue(noticed['thread']['customer_dialogue'])
        self.assertEqual(noticed['thread']['awaiting'], 'sela')

    def test_legacy_draft_synthesis_rules(self):
        thread_id = self.reply_thread(text='先看这条说明。')['thread']['id']
        # Incomplete / invalid plain text never becomes a card.
        for text in [
            '收件人：buyer@example.com\n主题：Re\n正文：Hello\n附件：无',
            '收件人：采购部\n主题：Re\n正文：Hello\n附件：无\n意思：回复。',
            '收件人：buyer@example.com\n主题：Re\n正文：Hello\n附件：无\n意思：',
            '收件人：buyer@example.com\n主题：Re\n正文：\n附件：无\n意思：回复。',
        ]:
            appended = dialogue.append_message(self.conn, thread_id=thread_id,
                                               payload={'text': text})['thread']['messages'][-1]
            self.assertIsNone(appended['hints'], text)
        # Attachments and code fences follow the same parsing rules as sela.
        with_attachments = dialogue.append_message(
            self.conn, thread_id=thread_id,
            payload={'text': '```\n收件人：buyer@example.com\n主题：Re: Price\n正文：\n'
                             'Hello Ana,\n附件：catalog.pdf、price list.pdf\n意思：发目录。\n```'})['thread']['messages'][-1]
        draft = with_attachments['hints']['draft']
        self.assertEqual(draft['attachments'], ['catalog.pdf', 'price list.pdf'])
        self.assertEqual(draft['body'], 'Hello Ana,')
        # Existing draft hints win over the text.
        explicit = dialogue.append_message(
            self.conn, thread_id=thread_id,
            payload={'text': self.DRAFT_TEXT,
                     'hints': {'draft': {
                         'to': 'other@example.com', 'subject': '已有的卡片', 'body': 'Hello.',
                         'attachments': [], 'summary': '已有的摘要。'}}})['thread']['messages'][-1]
        self.assertEqual(explicit['hints']['draft']['to'], 'other@example.com')
        self.assertEqual(explicit['hints']['draft']['subject'], '已有的卡片')
        # Human messages are never turned into sela draft cards.
        human = dialogue.reply_human(self.conn, thread_id=thread_id,
                                     payload={'text': self.DRAFT_TEXT, 'seen_revision': 7})
        self.assertIsNone(human['message']['hints'])

    def test_closed_reply_thread_draft_confirmation_reopens_and_guards(self):
        created = self.reply_thread()
        thread_id = created['thread']['id']
        first_id = created['thread']['messages'][0]['id']
        second = dialogue.append_message(
            self.conn, thread_id=thread_id,
            payload={'text': self.DRAFT_TEXT.replace('Best regards,', 'Kind regards,'),
                     'seen_revision': 1})['thread']['messages'][-1]
        second_id = second['id']
        dialogue.user_close(self.conn, thread_id=thread_id,
                            payload={'seen_revision': 2, 'note': '稍后'}, actor='hamid')
        closed = dialogue.get_thread(self.conn, thread_id=thread_id)['thread']
        self.assertEqual(closed['status'], 'closed')
        self.assertEqual(len(dialogue.list_customer_drafts(
            self.conn, thread_id=thread_id, customer_id=self.customer_id)), 2)

        parsed = second['hints']['draft']
        base_draft = {'to': parsed['to'], 'subject': parsed['subject'],
                      'body': parsed['body'], 'attachments': parsed['attachments']}
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(self.conn, thread_id=thread_id,
                                 payload={'text': '发送', 'seen_revision': 2,
                                          'draft': {'draft_id': first_id, **base_draft}}, actor='hamid')
        self.assert_error(ctx, 'draft_not_latest')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(self.conn, thread_id=thread_id,
                                 payload={'text': '发送', 'seen_revision': 1,
                                          'draft': {'draft_id': second_id, **base_draft}}, actor='hamid')
        self.assert_error(ctx, 'thread_changed')
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(self.conn, thread_id=thread_id,
                                 payload={'text': '发送', 'seen_revision': 2,
                                          'draft': {'draft_id': '00000000-0000-4000-8000-000000000000',
                                                    **base_draft}}, actor='hamid')
        self.assert_error(ctx, 'draft_not_found')

        body = dialogue.reply_human(
            self.conn, thread_id=thread_id,
            payload={'text': '发送这封邮件：Re: Acrylic sheets inquiry', 'seen_revision': 2,
                     'draft': {'draft_id': second_id, **base_draft}}, actor='hamid')
        thread = body['thread']
        self.assertEqual(thread['status'], 'open')
        self.assertEqual(thread['awaiting'], 'sela')
        self.assertIsNone(thread['closed_at'])
        self.assertIsNone(thread['closed_by'])
        self.assertIsNone(thread['closed_summary'])
        self.assertEqual(len(thread['messages']), 3)
        confirmation = thread['messages'][-1]['hints']['draft_confirmation']
        self.assertEqual(confirmation['draft_id'], second_id)
        self.assertEqual(confirmation['changed'], [])
        drafts = dialogue.list_customer_drafts(self.conn, thread_id=thread_id,
                                               customer_id=self.customer_id)
        self.assertEqual({item['draft_id']: item['status'] for item in drafts},
                         {first_id: 'draft', second_id: 'confirmed'})

        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(
                self.conn, thread_id=thread_id,
                payload={'text': '再发一次', 'seen_revision': 3,
                         'draft': {'draft_id': second_id, **base_draft}}, actor='hamid')
        self.assert_error(ctx, 'draft_already_confirmed')

        # Confirming a draft in a closed thread fails when the same subject is open elsewhere.
        cur = self.conn.execute(
            "INSERT INTO customers (name, company, country) VALUES ('Third', 'Third Co', '美国')")
        self.conn.execute(
            "INSERT INTO agent_prospect_profiles (legacy_user_id, source, source_id, customer_id) "
            "VALUES ('hamid', 'sela', 'subject-open', ?)", (cur.lastrowid,))
        self.conn.commit()
        closed_one = self.reply_thread(source_id='subject-open', title='Third Co：客户回信了')
        dialogue.user_close(self.conn, thread_id=closed_one['thread']['id'],
                            payload={'seen_revision': 1, 'note': '先放着'}, actor='hamid')
        reopened_elsewhere = self.reply_thread(source_id='subject-open', title='Third Co：客户回信了（新）')
        self.assertNotEqual(reopened_elsewhere['thread']['id'], closed_one['thread']['id'])
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(self.conn, thread_id=closed_one['thread']['id'],
                                 payload={'text': '发送', 'seen_revision': 1,
                                          'draft': {'draft_id': closed_one['thread']['messages'][0]['id'],
                                                    **base_draft}}, actor='hamid')
        self.assert_error(ctx, 'subject_open')
        self.assertEqual(ctx.exception.details['thread_id'], reopened_elsewhere['thread']['id'])
        # Ordinary closed threads still refuse replies and draft confirmations.
        plain = self.create(subject='prospect:ordinary-closed', title='普通通知',
                            text=self.DRAFT_TEXT)['thread']
        dialogue.close_thread(self.conn, thread_id=plain['id'],
                              payload={'summary': '完成'})
        with self.assertRaises(dialogue.DialogueError) as ctx:
            dialogue.reply_human(self.conn, thread_id=plain['id'],
                                 payload={'text': '发送', 'seen_revision': 1,
                                          'draft': {'draft_id': plain['messages'][0]['id'],
                                                    **base_draft}}, actor='hamid')
        self.assert_error(ctx, 'thread_closed')

    def test_resume_reply_thread_does_not_insert_closing_summary(self):
        thread = self.reply_thread(text='先看这条说明。')['thread']
        dialogue.user_close(self.conn, thread_id=thread['id'],
                            payload={'seen_revision': 1, 'note': '稍后再说'}, actor='hamid')
        resumed = dialogue.resume_thread(
            self.conn, thread_id=thread['id'],
            payload={'text': '继续', 'seen_revision': 1}, actor='hamid')
        self.assertTrue(resumed['reopened'])
        self.assertEqual([item['role'] for item in resumed['thread']['messages']],
                         ['sela', 'human'])
        self.assertEqual(resumed['thread']['status'], 'open')
        self.assertEqual(resumed['thread']['awaiting'], 'sela')
