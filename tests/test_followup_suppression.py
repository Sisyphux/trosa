"""Explicit stop-contact keeps proactive follow-up suggestions off.

Synthetic data only.  The explicit fact is ``agent_prospect_profiles.contact_permission
= 'do_not_contact'``; accounts are linked by the stored member/customer keys, never
by name.  Proactive rules (R2/R3/R4/R5) stay off, while a customer who writes in
(R1) and manual open tasks keep working.
"""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db  # noqa: E402
from tests import pg_isolation  # noqa: E402
import followup_candidates as fc  # noqa: E402
import followup_job as job  # noqa: E402
import followup_store as store  # noqa: E402
from followup_candidates import Candidate  # noqa: E402

TODAY = date(2026, 11, 2)   # a Monday
STOP_CN = '请停止联系，不要再发邮件了'
STOP_EN = 'Please stop contacting us and remove me from your list.'


def D(n: int) -> str:
    return (TODAY - timedelta(days=n)).isoformat()


def ev(event_id, account_id, days_ago, content, direction='two_way',
       event_type='follow_up', source='manual', result=''):
    return {'event_id': event_id, 'account_id': account_id, 'occurred_at': D(days_ago),
            'event_type': event_type, 'direction': direction, 'content': content,
            'result': result, 'next_plan': '', 'source_module': source, 'payload': {}}


def stop_sample(account_id, last_text):
    """Signed 90 days ago, followed up 80 and 70 days ago, explicit stop 60 days ago."""
    return [
        ev(f'{account_id}-deal', account_id, 90, '客户下单了，合同已签', 'two_way', '合同'),
        ev(f'{account_id}-f1', account_id, 80, '跟进：确认交期和包装', 'outbound', '跟进'),
        ev(f'{account_id}-f2', account_id, 70, '跟进：发送生产进度', 'outbound', '跟进'),
        ev(f'{account_id}-stop', account_id, 60, last_text, 'inbound', '客户回复', 'sela_reply_engine'),
    ]


def account(account_id, name=None):
    return {'account_id': account_id, 'name': name or f'客户{account_id}', 'deleted_at': None,
            'notes': '', 'system_notes': '', 'import_source': ''}


def scan(accounts, events, **kwargs):
    kwargs.setdefault('human_owned_ids', {a['account_id'] for a in accounts})
    return fc.scan(accounts, events, (), TODAY, owner='hamid', **kwargs)


class StopContactCandidateTest(unittest.TestCase):
    def test_stop_sample_gets_r3_without_the_stop_fact(self):
        for text in (STOP_CN, STOP_EN):
            with self.subTest(text=text):
                result = scan([account('A1')], stop_sample('A1', text))
                self.assertEqual([c.rule for c in result.released], ['R3'])

    def test_stop_sample_produces_no_candidate_when_explicitly_stopped(self):
        for text in (STOP_CN, STOP_EN):
            with self.subTest(text=text):
                result = scan([account('A1')], stop_sample('A1', text),
                              do_not_contact_account_ids={'A1'})
                self.assertEqual((result.released, result.held_back), ([], []))
                self.assertEqual(result.excluded, {'do_not_contact': 1})
                self.assertEqual(result.fired, {})

    def test_control_customer_without_stop_still_gets_r3(self):
        events = stop_sample('CONTROL', 'Thanks for the update.')
        result = scan([account('CONTROL')], events, do_not_contact_account_ids={'A1', 'A2'})
        self.assertEqual([c.rule for c in result.released], ['R3'])

    def test_stopped_account_does_not_take_the_weekly_r3_slot(self):
        accounts = [account('A-stop-cn'), account('A-stop-en'), account('Z-control')]
        events = (stop_sample('A-stop-cn', STOP_CN) + stop_sample('A-stop-en', STOP_EN)
                  + stop_sample('Z-control', 'Thanks for the update.'))
        baseline = scan(accounts, events)
        self.assertEqual([c.account_id for c in baseline.released], ['A-stop-cn'])
        stopped = {'A-stop-cn', 'A-stop-en'}
        fixed = scan(accounts, events, do_not_contact_account_ids=stopped)
        self.assertEqual([(c.account_id, c.rule) for c in fixed.released], [('Z-control', 'R3')])
        self.assertEqual(fixed.held_back, [])
        self.assertEqual(fixed.excluded, {'do_not_contact': 2})

    def test_customer_who_writes_in_after_stop_is_still_handled_as_r1(self):
        events = stop_sample('A1', STOP_CN) + [
            ev('A1-in', 'A1', 5, 'Please send the lead time for 3mm sheets.',
               'inbound', 'customer_reply', 'sela_reply_engine')]
        result = scan([account('A1')], events, do_not_contact_account_ids={'A1'})
        self.assertEqual([(c.account_id, c.rule, c.certainty) for c in result.released],
                         [('A1', 'R1', 'certain')])
        self.assertIn('来信', result.released[0].reason)

    def test_proactive_rules_stay_off_for_stopped_accounts(self):
        cases = {
            'R2': [ev('e1', 1, 30, '已发报价 单价 3.2 USD/kg，含运费', 'outbound', '报价')],
            'R4': [ev('e1', 1, 20, '客户说10月20日前给答复', 'two_way')],
        }
        for rule, events in cases.items():
            with self.subTest(rule=rule):
                baseline = scan([account(1)], events)
                self.assertIn(rule, [c.rule for c in baseline.released])
                fixed = scan([account(1)], events, do_not_contact_account_ids={1})
                self.assertEqual((fixed.released, fixed.held_back), ([], []))
                self.assertEqual(fixed.excluded, {'do_not_contact': 1})

    def test_stopped_account_with_buyer_misread_letter_still_gets_r1(self):
        # R5 is proactive and stays off, but the letter itself is still a
        # customer letter: the stopped account keeps the letter reminder (R1).
        events = [ev('e1', 1, 5, '客户回复了邮件：颜色可定制，问我们要哪种', 'inbound',
                     'customer_reply', 'sela_reply_engine', result='对方似乎把我们当买家')]
        baseline = scan([account(1)], events)
        self.assertEqual([c.rule for c in baseline.released], ['R5'])
        fixed = scan([account(1)], events, do_not_contact_account_ids={1})
        self.assertEqual([c.rule for c in fixed.released], ['R1'])
        self.assertIn('来信', fixed.released[0].reason)

    def test_ordinary_rejection_text_is_not_a_stop_fact(self):
        events = stop_sample('A1', 'Not interested right now, thanks.')
        self.assertEqual([c.rule for c in scan([account('A1')], events).released], ['R3'])
        stopped = scan([account('A1')], events, do_not_contact_account_ids={'A1'})
        self.assertEqual((stopped.released, stopped.excluded), ([], {'do_not_contact': 1}))

    def test_stop_matches_the_account_id_never_a_same_name_account(self):
        accounts = [account('A-stop', '同名公司'), account('B-open', '同名公司')]
        events = stop_sample('A-stop', STOP_CN) + stop_sample('B-open', 'Thanks for the update.')
        result = scan(accounts, events, do_not_contact_account_ids={'A-stop'},
                      params={'guards': {'duplicate_names': False}})
        self.assertEqual([(c.account_id, c.rule) for c in result.released], [('B-open', 'R3')])
        self.assertEqual(result.excluded, {'do_not_contact': 1})


def cand(account_id, rule='R3', event='e1', owner='hamid', reason='客户约 9 周没联系'):
    return Candidate(account_id=str(account_id), rule=rule, certainty='hint',
                     evidence_event_id=str(event), evidence_event_ids=(str(event),),
                     facts={}, reason=reason, owner=owner, priority=1,
                     dedupe_key=f'{owner}:{account_id}:{rule}:{event}')


class StoreSuppressionCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_dir = db.DB_DIR
        self.old_backend = os.environ.pop('TRADE_OS_DATA_BACKEND', None)
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        db.DB_DIR = self.tmp.name
        pg_isolation.fresh_database()
        db.init_all_dbs()
        db.set_db_user('hamid')
        self.conn = db.get_db()
        self.conn.execute("INSERT INTO customers (id, name, company) VALUES (1, '联系人甲', '同名公司')")
        self.conn.execute("INSERT INTO customers (id, name, company) VALUES (2, '联系人乙', '对照公司')")
        self.conn.commit()

    def tearDown(self):
        self.conn.close()
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.old_dir
        if self.old_backend is not None:
            os.environ['TRADE_OS_DATA_BACKEND'] = self.old_backend
        self.tmp.cleanup()

    def profile(self, member, customer_id, permission, source_id=None):
        self.conn.execute(
            "INSERT INTO agent_prospect_profiles "
            "(legacy_user_id, source, source_id, customer_id, contact_permission) "
            "VALUES (?, 'sela', ?, ?, ?)",
            (member, source_id or f'{member}-{customer_id}', customer_id, permission))
        self.conn.commit()

    def test_stop_facts_are_scoped_by_member(self):
        self.profile('hamid', 1, 'do_not_contact')
        self.profile('hamid', 2, 'allowed')
        self.profile('amy', 1, 'do_not_contact')
        self.assertEqual(store.do_not_contact_account_ids(self.conn, 'hamid'), {'1'})
        self.assertEqual(store.do_not_contact_account_ids(self.conn, 'amy'), {'1'})
        self.assertEqual(store.do_not_contact_account_ids(self.conn, 'kelley'), set())
        db.set_db_user('amy')
        self.assertEqual(store.do_not_contact_account_ids(self.conn), {'1'})

    def test_open_hint_hides_explicitly_stopped_account(self):
        store.upsert_candidates(self.conn, [cand(1), cand(2, 'R2', 'e2')], TODAY)
        self.conn.commit()
        self.assertIsNotNone(store.open_hint(self.conn, 1, TODAY))
        self.profile('hamid', 1, 'do_not_contact')
        self.assertIsNone(store.open_hint(self.conn, 1, TODAY))
        self.assertIsNotNone(store.open_hint(self.conn, 2, TODAY))

    def test_stopped_account_keeps_r1_in_hint_and_today_list(self):
        # Letter handling stays visible for a stopped customer; the proactive
        # rows of the same account are hidden until the next scan voids them.
        store.upsert_candidates(
            self.conn, [cand(1), cand(1, 'R1', 'e1-letter', reason='客户 5 天前来信，之后还没有回复'),
                        cand(2, 'R2', 'e2')], TODAY)
        self.profile('hamid', 1, 'do_not_contact')
        self.conn.commit()
        self.assertEqual({(r['account_id'], r['rule']) for r in store.list_visible(self.conn, TODAY)},
                         {('1', 'R1'), ('2', 'R2')})
        hint = store.open_hint(self.conn, 1, TODAY)
        self.assertIsNotNone(hint)
        self.assertIn('来信', hint['reason'])
        self.assertEqual(len(store.list_by_status(self.conn, 'new')), 3)

    def test_stopped_account_proactive_rows_are_hidden_but_kept(self):
        store.upsert_candidates(self.conn, [cand(1), cand(2, 'R2', 'e2')], TODAY)
        self.profile('hamid', 1, 'do_not_contact')
        self.conn.commit()
        self.assertEqual([r['account_id'] for r in store.list_visible(self.conn, TODAY)], ['2'])
        self.assertIsNone(store.open_hint(self.conn, 1, TODAY))
        self.assertIsNotNone(store.open_hint(self.conn, 2, TODAY))

    def test_other_member_profile_does_not_hide_this_members_hint(self):
        store.upsert_candidates(self.conn, [cand(1)], TODAY)
        self.profile('amy', 1, 'do_not_contact')
        self.conn.commit()
        self.assertIsNotNone(store.open_hint(self.conn, 1, TODAY))

    def test_source_key_does_not_cross_members_in_the_sqlite_mirror(self):
        # The SQLite mirror associates stop facts only by the profile's own member key;
        # a same source id on another member's outreach row never suppresses this account.
        self.conn.execute(
            "INSERT INTO outreach_emails "
            "(customer_id, subject, content, sent_date, reply_status, external_source, external_id) "
            "VALUES (1, '报价', '正文', '2026-10-01', 'replied', 'sela', 'cand-1')")
        self.profile('amy', 2, 'do_not_contact', source_id='cand-1')
        self.assertEqual(store.do_not_contact_account_ids(self.conn, 'hamid'), set())
        self.assertEqual(store.do_not_contact_account_ids(self.conn, 'amy'), {'2'})
        self.profile('hamid', 2, 'do_not_contact', source_id='cand-1')
        self.assertEqual(store.do_not_contact_account_ids(self.conn, 'hamid'), {'2'})

    def test_list_visible_skips_stopped_accounts(self):
        store.upsert_candidates(self.conn, [cand(1), cand(2, 'R2', 'e2')], TODAY)
        self.profile('hamid', 1, 'do_not_contact')
        self.conn.commit()
        self.assertEqual([r['account_id'] for r in store.list_visible(self.conn, TODAY)], ['2'])
        self.assertEqual([r['account_id'] for r in store.list_visible(self.conn, TODAY, limit=1)], ['2'])

    def test_void_unsupported_voids_sleeping_snoozed_row_of_stopped_account(self):
        store.upsert_candidates(self.conn, [cand(1), cand(2, 'R2', 'e2'), cand(3, 'R1', 'e3')], TODAY)
        rows = {r['account_id']: r for r in store.list_by_status(self.conn, 'new')}
        store.transition(self.conn, rows['1']['id'], 'snoozed', snooze_until=TODAY + timedelta(days=5))
        store.transition(self.conn, rows['2']['id'], 'snoozed', snooze_until=TODAY + timedelta(days=5))
        self.conn.commit()
        voided = store.void_unsupported(
            self.conn, {cand(3, 'R1', 'e3').dedupe_key}, TODAY, suppressed_account_ids={'1'})
        self.assertEqual(voided, 1)
        self.assertEqual([r['account_id'] for r in store.list_by_status(self.conn, 'voided')], ['1'])
        self.assertEqual([r['account_id'] for r in store.list_by_status(self.conn, 'snoozed')], ['2'])


def job_data(accounts, events, stopped=(), open_task_ids=()):
    return {'events': list(events),
            'accounts': [account(a) for a in accounts],
            'mails': {}, 'inbox': {},
            'open_task_account_ids': set(open_task_ids), 'peers': {},
            'do_not_contact_account_ids': set(stopped)}


WIDE = {'r3': {'weekly_cap': 5}, 'limits': {'daily_cap': 5}}


class JobSuppressionCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_dir = db.DB_DIR
        self.old_backend = os.environ.pop('TRADE_OS_DATA_BACKEND', None)
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        db.DB_DIR = self.tmp.name
        pg_isolation.fresh_database()
        db.init_all_dbs()
        db.set_db_user('hamid')
        self.conn = db.get_db()
        self.conn.execute("INSERT INTO customers (id, name, company) VALUES (1, '联系人甲', '甲公司')")
        self.conn.execute("INSERT INTO customers (id, name, company) VALUES (2, '联系人乙', '乙公司')")
        self.conn.execute("INSERT INTO customers (id, name, company) VALUES (3, '联系人丙', '丙公司')")
        self.conn.commit()

    def tearDown(self):
        self.conn.close()
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.old_dir
        if self.old_backend is not None:
            os.environ['TRADE_OS_DATA_BACKEND'] = self.old_backend
        self.tmp.cleanup()

    def profile(self, member, customer_id, permission, source_id=None):
        self.conn.execute(
            "INSERT INTO agent_prospect_profiles "
            "(legacy_user_id, source, source_id, customer_id, contact_permission) "
            "VALUES (?, 'sela', ?, ?, ?)",
            (member, source_id or f'{member}-{customer_id}', customer_id, permission))
        self.conn.commit()

    def run_member(self, data, day=TODAY, member='hamid', params=WIDE):
        return job.run_for_member(self.conn, member, day, loader=lambda *_: data, params=params)

    def statuses(self):
        return {r['account_id']: r['status'] for r in store.list_by_status(self.conn, 'new')}

    def all_rows(self):
        return [dict(r) for r in self.conn.execute(
            'SELECT account_id, rule, status FROM followup_suggestions ORDER BY account_id, rule').fetchall()]

    def test_load_member_data_reads_the_stop_fact_for_the_member(self):
        original_rows, original_stop = job._rows, store.do_not_contact_account_ids
        calls = []

        def fake_rows(conn, sql, params):
            return []

        def fake_stop(conn, member=None):
            calls.append(member)
            return {'acct-1'}

        job._rows = fake_rows
        store.do_not_contact_account_ids = fake_stop
        try:
            data = job.load_member_data(self.conn, 'amy', TODAY)
        finally:
            job._rows, store.do_not_contact_account_ids = original_rows, original_stop
        self.assertEqual(calls, ['amy'])
        self.assertEqual(data['do_not_contact_account_ids'], {'acct-1'})

    def test_generated_suggestion_is_voided_after_stop_and_does_not_come_back(self):
        self.profile('hamid', 1, 'allowed')
        self.profile('hamid', 2, 'allowed')
        events = stop_sample('1', STOP_CN) + stop_sample('2', 'Thanks for the update.')
        first = self.run_member(job_data(['1', '2'], events))
        self.assertEqual((first['inserted'], first['voided']), (2, 0))
        self.conn.commit()
        self.assertEqual(self.statuses(), {'1': 'new', '2': 'new'})
        self.assertIsNotNone(store.open_hint(self.conn, '1', TODAY))

        self.conn.execute("UPDATE agent_prospect_profiles SET contact_permission='do_not_contact' "
                          "WHERE legacy_user_id='hamid' AND customer_id=1")
        self.conn.commit()
        self.assertIsNone(store.open_hint(self.conn, '1', TODAY))   # today's read, before the next scan
        self.assertEqual(self.statuses(), {'1': 'new', '2': 'new'})

        second = self.run_member(job_data(['1', '2'], events, stopped={'1'}))
        self.conn.commit()
        self.assertEqual((second['released'], second['inserted'], second['voided']), (1, 0, 1))
        self.assertEqual(second['stopped_accounts'], 1)
        self.assertEqual(self.statuses(), {'2': 'new'})
        self.assertEqual([r['account_id'] for r in store.list_by_status(self.conn, 'voided')], ['1'])
        self.assertEqual([r['account_id'] for r in store.list_visible(self.conn, TODAY)], ['2'])

        third = self.run_member(job_data(['1', '2'], events, stopped={'1'}), day=TODAY + timedelta(days=1))
        self.conn.commit()
        self.assertEqual((third['inserted'], third['voided']), (0, 0))
        self.assertEqual(len(self.all_rows()), 2)

    def test_repeated_scans_do_not_duplicate(self):
        events = stop_sample('1', STOP_CN) + stop_sample('2', 'Thanks for the update.')
        data = job_data(['1', '2'], events, stopped={'1'})
        self.run_member(data)
        self.run_member(data)
        self.conn.commit()
        self.assertEqual(self.all_rows(), [{'account_id': '2', 'rule': 'R3', 'status': 'new'}])

    def test_customer_writes_in_after_stop_still_gets_r1_and_morning_note(self):
        self.profile('hamid', 1, 'allowed')
        first = self.run_member(job_data(['1'], stop_sample('1', STOP_CN)))
        self.assertEqual(first['inserted'], 1)
        self.conn.commit()
        self.conn.execute("UPDATE agent_prospect_profiles SET contact_permission='do_not_contact' "
                          "WHERE legacy_user_id='hamid' AND customer_id=1")
        self.conn.commit()
        events = stop_sample('1', STOP_CN) + [
            ev('1-in', '1', 5, 'Please send the lead time for 3mm sheets.',
               'inbound', 'customer_reply', 'sela_reply_engine')]
        data = job_data(['1'], events, stopped={'1'})
        summary = self.run_member(data)
        self.conn.commit()
        self.assertEqual((summary['released'], summary['inserted'], summary['voided']), (1, 1, 1))
        rows = [r for r in store.list_by_status(self.conn, 'new')]
        self.assertEqual([(r['account_id'], r['rule']) for r in rows], [('1', 'R1')])
        noted = job.morning_note(self.conn, 'hamid', TODAY)
        self.assertEqual(noted, 1)
        text = self.conn.execute(
            'SELECT m.text FROM inbox_threads t JOIN inbox_messages m ON m.thread_id=t.id '
            "WHERE t.subject=?", ('followup:' + TODAY.isoformat(),)).fetchone()[0]
        self.assertIn('甲公司', text)
        self.assertIn('来信', text)

    def test_morning_note_skips_a_stale_stopped_suggestion(self):
        store.upsert_candidates(self.conn, [cand(1), cand(2, 'R2', 'e2')], TODAY)
        self.profile('hamid', 1, 'do_not_contact')
        self.conn.commit()
        noted = job.morning_note(self.conn, 'hamid', TODAY)
        self.assertEqual(noted, 1)
        text = self.conn.execute(
            'SELECT m.text FROM inbox_threads t JOIN inbox_messages m ON m.thread_id=t.id '
            "WHERE t.subject=?", ('followup:' + TODAY.isoformat(),)).fetchone()[0]
        self.assertNotIn('甲公司', text)
        self.assertIn('乙公司', text)

    def test_manual_open_task_still_blocks_suggestions(self):
        events = stop_sample('1', STOP_CN) + stop_sample('2', 'Thanks for the update.')
        data = job_data(['1', '2'], events, stopped={'1'}, open_task_ids={'1', '2'})
        summary = self.run_member(data)
        self.conn.commit()
        self.assertEqual((summary['released'], summary['inserted']), (0, 0))
        self.assertEqual(self.all_rows(), [])

    def test_loader_failure_keeps_existing_suggestions(self):
        self.run_member(job_data(['1'], stop_sample('1', STOP_CN)))
        self.conn.commit()
        self.assertEqual(self.statuses(), {'1': 'new'})

        def broken_loader(conn, member, today):
            raise RuntimeError('stop fact unavailable')

        with self.assertLogs(job.logger, 'ERROR'):
            out = job.run_daily(['hamid'], lambda u: True, today=TODAY, loader=broken_loader)
        self.assertEqual(out, [{'member': 'hamid', 'ok': False, 'error': True}])
        db.set_db_user('hamid')
        conn = db.get_db()
        self.assertEqual([(r['account_id'], r['status']) for r in conn.execute(
            'SELECT account_id, status FROM followup_suggestions').fetchall()], [('1', 'new')])
        conn.close()

    def test_mid_failure_rolls_back_void_and_rerun_is_clean(self):
        self.profile('hamid', 1, 'allowed')
        self.profile('hamid', 2, 'allowed')
        events = stop_sample('1', STOP_CN) + stop_sample('2', 'Thanks for the update.')
        self.run_member(job_data(['1', '2'], events))
        self.conn.commit()
        self.assertEqual(self.statuses(), {'1': 'new', '2': 'new'})

        self.conn.execute("UPDATE agent_prospect_profiles SET contact_permission='do_not_contact' "
                          "WHERE legacy_user_id='hamid' AND customer_id=1")
        self.conn.commit()
        data = job_data(['1', '2'], events, stopped={'1'})
        original = store.expire_old
        store.expire_old = lambda *a, **k: (_ for _ in ()).throw(RuntimeError('boom'))
        try:
            with self.assertLogs(job.logger, 'ERROR'):
                out = job.run_daily(['hamid'], lambda u: True, today=TODAY,
                                    loader=lambda *_: data)
        finally:
            store.expire_old = original
        self.assertEqual(out, [{'member': 'hamid', 'ok': False, 'error': True}])
        self.assertEqual(self.statuses(), {'1': 'new', '2': 'new'})
        self.assertEqual(store.list_by_status(self.conn, 'voided'), [])

        retry = self.run_member(data)
        self.conn.commit()
        self.assertEqual((retry['inserted'], retry['voided']), (0, 1))
        self.assertEqual(self.statuses(), {'2': 'new'})
        self.assertEqual(len(self.all_rows()), 2)

    def test_failure_after_upsert_rolls_back_new_rows(self):
        self.profile('hamid', 1, 'do_not_contact')
        events = stop_sample('1', STOP_CN) + [
            ev('2-in', '2', 5, 'Could you update the plan for Q1?',
               'inbound', 'customer_reply', 'sela_reply_engine')]
        data = job_data(['1', '2'], events, stopped={'1'})
        original = store.void_unsupported
        store.void_unsupported = lambda *a, **k: (_ for _ in ()).throw(RuntimeError('boom'))
        try:
            with self.assertLogs(job.logger, 'ERROR'):
                out = job.run_daily(['hamid'], lambda u: True, today=TODAY,
                                    loader=lambda *_: data)
        finally:
            store.void_unsupported = original
        self.assertEqual(out, [{'member': 'hamid', 'ok': False, 'error': True}])
        self.assertEqual(self.all_rows(), [])

        retry = self.run_member(data)
        self.conn.commit()
        self.assertEqual((retry['inserted'], retry['voided']), (1, 0))
        self.assertEqual(self.all_rows(), [{'account_id': '2', 'rule': 'R1', 'status': 'new'}])

    def test_member_profile_does_not_suppress_another_members_customer(self):
        self.profile('amy', 1, 'do_not_contact')
        events = stop_sample('1', 'Thanks for the update.')
        data = job_data(['1'], events, stopped=store.do_not_contact_account_ids(self.conn, 'hamid'))
        summary = self.run_member(data, member='hamid')
        self.conn.commit()
        self.assertEqual(summary['inserted'], 1)
        self.assertEqual(self.statuses(), {'1': 'new'})

    def test_rolled_back_code_does_not_resurrect_the_voided_suggestion(self):
        events = stop_sample('1', STOP_CN)
        self.run_member(job_data(['1'], events))
        self.conn.commit()
        self.assertEqual(self.statuses(), {'1': 'new'})
        self.run_member(job_data(['1'], events, stopped={'1'}))
        self.conn.commit()
        self.assertEqual(store.list_by_status(self.conn, 'new'), [])
        self.assertEqual([r['account_id'] for r in store.list_by_status(self.conn, 'voided')], ['1'])

        # Old scan code (no stop fact) proposes the same evidence again.
        again = self.run_member(job_data(['1'], events))
        self.conn.commit()
        self.assertEqual((again['released'], again['inserted'], again['voided']), (1, 0, 0))
        self.assertEqual(store.list_by_status(self.conn, 'new'), [])
        self.assertEqual([r['status'] for r in store.list_by_status(self.conn, 'voided')], ['voided'])
        self.assertEqual(len(self.all_rows()), 1)


if __name__ == '__main__':
    unittest.main()
