"""PostgreSQL rehearsal for follow-up suggestions (run via tools/postgres_rehearsal.py test).

Proves the migration created the table and that one member cannot read or
change another member's suggestions.  Skipped outside the loopback rehearsal DB.
"""

from __future__ import annotations

import json
import os
import sys
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tests.test_inbox_dialogue_postgres import _dsn, _loopback  # noqa: E402


class FollowupStorePostgresTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        dsn = _dsn()
        if not dsn:
            raise unittest.SkipTest('run tools/postgres_rehearsal.py test')
        if not _loopback(dsn):
            raise unittest.SkipTest('rehearsal tests only accept a loopback DSN')
        os.environ['TRADE_OS_DATA_BACKEND'] = 'postgres'
        os.environ['TRADE_OS_DATABASE_URL'] = dsn
        import db
        db.init_postgres_store()

    @classmethod
    def tearDownClass(cls):
        for name in ('TRADE_OS_DATA_BACKEND', 'TRADE_OS_DATABASE_URL'):
            os.environ.pop(name, None)

    def tearDown(self):
        import db
        db.set_db_user(None)

    def test_members_only_see_their_own_rows(self):
        import db
        import followup_store as store
        from followup_candidates import Candidate

        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            account = str(conn.execute('SELECT id FROM trosa.accounts LIMIT 1').fetchone()[0])
            conn.execute('DELETE FROM trosa.followup_suggestions')
            key = 'hamid:%s:R1:rehearsal' % account
            cand = Candidate(account_id=account, rule='R1', certainty='certain',
                             evidence_event_id=None, evidence_event_ids=(), facts={'days': 3},
                             reason='客户 3 天前来信', owner='hamid', priority=1, dedupe_key=key)
            counts = store.upsert_candidates(conn, [cand], date(2026, 11, 2))
            again = store.upsert_candidates(conn, [cand], date(2026, 11, 2))
            conn.commit()
            self.assertEqual((counts['inserted'], again['inserted']), (1, 0))
            row = store.list_by_status(conn, 'new')[0]
            self.assertEqual(row['facts'], {'days': 3})
            self.assertEqual(row['account_id'], account)
        finally:
            conn.close()

        conn = db.get_db()
        try:
            event = conn.execute('SELECT id, account_id FROM trosa.timeline_events LIMIT 1').fetchone()
            if event:
                event_id, event_account = str(event[0]), str(event[1])
                conn.execute('UPDATE trosa.followup_suggestions SET account_id=?, evidence_event_id=? WHERE id=?',
                             (event_account, event_id, row['id']))
                described = store.describe(conn, [store.get(conn, row['id'])])
                self.assertLessEqual(len(described), 1)
                for item in described:
                    self.assertTrue(item['customer_name'])
                    self.assertIsInstance(item['customer_id'], int)
            conn.rollback()
        finally:
            conn.close()

        db.set_db_user('amy')
        other = db.get_db()
        try:
            self.assertEqual(store.list_by_status(other, 'new'), [])
            self.assertIsNone(store.get(other, row['id']))
            store.transition(other, row['id'], 'dismissed')
            other.commit()
        finally:
            other.close()

        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            self.assertEqual(store.get(conn, row['id'])['status'], 'new')
            store.transition(conn, row['id'], 'snoozed', snooze_until='2026-11-05')
            self.assertEqual(store.list_visible(conn, '2026-11-04'), [])
            self.assertEqual(len(store.list_visible(conn, '2026-11-05')), 1)
            conn.execute('DELETE FROM trosa.followup_suggestions')
            conn.commit()
        finally:
            conn.close()

    def test_daily_job_runs_on_the_real_schema_and_is_idempotent(self):
        """The real PostgreSQL loader (not a stub) against the rehearsal fixture."""
        import db
        import followup_job
        import followup_store as store

        today = date.today()
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            conn.execute('DELETE FROM trosa.followup_suggestions')
            # Create the record-less customer here instead of relying on rows other
            # tests leave in the shared rehearsal database; rolled back below.
            import uuid
            import trosa_domain
            customer_id = trosa_domain.create_customer(conn, values={
                'name': 'Followup Demo', 'company': 'Followup Demo ' + uuid.uuid4().hex[:8],
                'country': 'US', 'website': ''})
            account = conn.execute(
                'SELECT account_id FROM trosa.account_legacy_refs '
                'WHERE legacy_user_id=%s AND legacy_customer_id=%s',
                ('hamid', customer_id)).fetchone()
            self.assertIsNotNone(account, 'create_customer must register the account')
            conn.execute(
                'INSERT INTO trosa.timeline_events (id, account_id, event_type, direction, content, occurred_at) '
                "VALUES (gen_random_uuid(), ?, '客户回复', 'inbound', "
                "'Please send the updated price list for the sample order.', now() - interval '5 days')",
                (str(account[0]),))
            first = followup_job.run_for_member(conn, 'hamid', today)
            second = followup_job.run_for_member(conn, 'hamid', today)
            rows = len(store.list_by_status(conn, 'new'))
            conn.rollback()
        finally:
            conn.close()
        print('followup daily job rehearsal:', first, second, 'rows', rows)
        self.assertTrue(first['ok'] and second['ok'])
        self.assertEqual(first['inserted'], 1)
        self.assertEqual(second['inserted'], 0)
        self.assertEqual(rows, 1)

    def test_describe_reads_the_customers_reply_kept_on_the_outreach(self):
        import uuid
        from datetime import datetime
        from zoneinfo import ZoneInfo

        import db
        import followup_store as store
        import trosa_domain

        day = datetime.now(ZoneInfo('Asia/Shanghai')).date().isoformat()
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            customer_id = trosa_domain.create_customer(conn, values={
                'name': 'Reply Demo', 'company': 'Reply Demo ' + uuid.uuid4().hex[:8],
                'country': 'US', 'website': ''})
            account = conn.execute(
                'SELECT account_id FROM trosa.account_legacy_refs '
                'WHERE legacy_user_id=%s AND legacy_customer_id=%s',
                ('hamid', customer_id)).fetchone()
            self.assertIsNotNone(account, 'create_customer must register the account')
            event_id = conn.execute(
                "INSERT INTO trosa.timeline_events (id, account_id, event_type, direction, content, occurred_at) "
                "VALUES (gen_random_uuid(), ?, '客户回复', 'inbound', '客户回复了邮件：Re: Acrylic', "
                "trosa.compat_time(?)) RETURNING id",
                (str(account[0]), day)).fetchone()[0]
            conn.execute(
                "INSERT INTO trosa.outreach_messages (id, account_id, subject, reply_status, reply_content, reply_at) "
                "VALUES (gen_random_uuid(), ?, 'Acrylic', 'replied', ?, trosa.compat_time(?))",
                (str(account[0]),
                 'Dear Sir,\nWe have received your email and forwarded it.\n\n'
                 'On Mon, Oct 26, 2026 Sales wrote:\n> quotation?', day))
            row = {'id': 'x', 'account_id': str(account[0]), 'evidence_event_id': str(event_id),
                   'reason': '客户 0 天前来信，之后还没有回复', 'suggestion_date': day, 'snooze_until': None}
            item = store.describe(conn, [row])[0]
            self.assertIn('We have received your email', item['last_reply']['text'])
            self.assertNotIn('quotation?', item['last_reply']['text'])
            conn.execute(
                "UPDATE trosa.outreach_messages SET reply_status='bounced' WHERE account_id=?",
                (str(account[0]),))
            self.assertIsNone(store.describe(conn, [row])[0]['last_reply'])
            conn.rollback()
        finally:
            conn.close()


    def test_explicit_stop_suppresses_only_the_key_linked_account(self):
        """Stop fact comes from agent_prospect_profiles, linked by org/member/customer keys."""
        import uuid
        from datetime import date, timedelta

        import db
        import followup_job as job
        import followup_store as store
        import trosa_domain

        today = date(2027, 1, 4)
        wide = {'r3': {'weekly_cap': 5}, 'limits': {'daily_cap': 5, 'launch_cap': 5}}

        def at(days):
            return (today - timedelta(days=days)).isoformat()

        def make_customer(conn, user, name, company, events):
            cid = trosa_domain.create_customer(conn, values={
                'name': name, 'company': company, 'country': 'US', 'website': ''})
            account = str(conn.execute(
                'SELECT account_id FROM trosa.account_legacy_refs '
                'WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=? AND legacy_customer_id=?',
                (user, cid)).fetchone()[0])
            for days, content, direction, etype, source in events:
                conn.execute(
                    'INSERT INTO trosa.timeline_events '
                    '(id, account_id, event_type, direction, content, source_module, occurred_at) '
                    'VALUES (gen_random_uuid(), ?, ?, ?, ?, ?, trosa.compat_time(?))',
                    (account, etype, direction, content, source, at(days)))
            return cid, account

        def sample(last_text):
            return [(90, '客户下单了，合同已签', 'two_way', '合同', 'manual'),
                    (80, '跟进：确认交期和包装', 'outbound', '跟进', 'manual'),
                    (70, '跟进：发送生产进度', 'outbound', '跟进', 'manual'),
                    (60, last_text, 'inbound', '客户回复', 'sela_reply_engine')]

        db.set_db_user('hamid')
        conn = db.get_db()
        stopped_cid = None
        try:
            conn.execute('DELETE FROM trosa.followup_suggestions')
            stopped_cid, stopped_account = make_customer(
                conn, 'hamid', 'Stop Demo', '同名测试公司', sample('请停止联系，不要再发邮件了'))
            control_cid, control_account = make_customer(
                conn, 'hamid', 'Control Demo', '对照测试公司', sample('Thanks for the update.'))
            hint_cid, hint_account = make_customer(
                conn, 'hamid', 'Hint Demo', '提示演示公司',
                [(30, '已发报价 单价 3.2 USD/kg，含运费', 'outbound', '报价', 'manual')])
            conn.execute(
                "INSERT INTO trosa.agent_prospect_profiles "
                "(organization_id, legacy_user_id, source, source_id, customer_id, contact_permission) "
                "VALUES (trosa.compat_org_id(), 'hamid', 'sela', ?, ?, 'allowed'), "
                "(trosa.compat_org_id(), 'hamid', 'sela', ?, ?, 'allowed'), "
                "(trosa.compat_org_id(), 'hamid', 'sela', ?, ?, 'allowed')",
                (f'stop-{stopped_cid}', stopped_cid, f'control-{control_cid}', control_cid,
                 f'hint-{hint_cid}', hint_cid))

            first = job.run_for_member(conn, 'hamid', today, params=wide)
            self.assertEqual(first['inserted'], 3)
            self.assertEqual({r['account_id'] for r in store.list_visible(conn, today)},
                             {stopped_account, control_account, hint_account})
            self.assertIsNotNone(store.open_hint(conn, hint_account, today))

            conn.execute(
                "UPDATE trosa.agent_prospect_profiles SET contact_permission='do_not_contact', "
                "suppression_reason='客户明确要求停止联系' "
                "WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid' "
                "AND source='sela' AND customer_id IN (?, ?)", (stopped_cid, hint_cid))
            self.assertEqual(store.do_not_contact_account_ids(conn, 'hamid'),
                             {stopped_account, hint_account})
            self.assertIsNone(store.open_hint(conn, hint_account, today))
            self.assertEqual({r['account_id'] for r in store.list_visible(conn, today)},
                             {control_account})

            second = job.run_for_member(conn, 'hamid', today, params=wide)
            self.assertEqual((second['released'], second['inserted'], second['voided']), (1, 0, 2))
            self.assertEqual(second['stopped_accounts'], 2)
            self.assertEqual({r['account_id'] for r in store.list_by_status(conn, 'voided')},
                             {stopped_account, hint_account})
            self.assertEqual([r['account_id'] for r in store.list_by_status(conn, 'new')],
                             [control_account])
            third = job.run_for_member(conn, 'hamid', today, params=wide)
            self.assertEqual((third['inserted'], third['voided']), (0, 0))
            self.assertEqual(len(store.list_by_status(conn, 'new'))
                             + len(store.list_by_status(conn, 'voided')), 3)

            # A same-name, same-numbered profile in another organization never applies.
            other_org = str(uuid.uuid4())
            conn.execute("INSERT INTO identity.organizations (id, name) VALUES (?, 'Other Org')", (other_org,))
            conn.execute(
                "INSERT INTO trosa.agent_prospect_profiles "
                "(organization_id, legacy_user_id, source, source_id, customer_id, contact_permission) "
                "VALUES (?, 'hamid', 'sela-other', 'other-org-stop', ?, 'do_not_contact')",
                (other_org, control_cid))
            self.assertEqual(store.do_not_contact_account_ids(conn, 'hamid'),
                             {stopped_account, hint_account})
        finally:
            conn.rollback()
            conn.close()

        # Another member's profile (even with the same legacy customer number and a
        # same-name company) neither suppresses nor is suppressed by hamid's rows.
        db.set_db_user('amy')
        amy_conn = db.get_db()
        try:
            for _ in range(int(stopped_cid)):
                make_customer(amy_conn, 'amy', 'Amy Extra', f'艾米其他公司 {uuid.uuid4().hex[:6]}', [])
            amy_same_number_account = str(amy_conn.execute(
                'SELECT account_id FROM trosa.account_legacy_refs '
                'WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=? AND legacy_customer_id=?',
                ('amy', stopped_cid)).fetchone()[0])
            amy_conn.execute(
                "INSERT INTO trosa.agent_prospect_profiles "
                "(organization_id, legacy_user_id, source, source_id, customer_id, contact_permission) "
                "VALUES (trosa.compat_org_id(), 'amy', 'sela', 'amy-stop', ?, 'do_not_contact')",
                (stopped_cid,))
            amy_cid, amy_account = make_customer(
                amy_conn, 'amy', 'Amy Same Name', '同名测试公司', sample('Thanks for the update.'))
            self.assertNotEqual(amy_cid, stopped_cid)
            self.assertEqual(store.do_not_contact_account_ids(amy_conn, 'amy'),
                             {amy_same_number_account})
            amy_summary = job.run_for_member(amy_conn, 'amy', today, params=wide)
            self.assertEqual(amy_summary['inserted'], 1)
            self.assertEqual([r['account_id'] for r in store.list_by_status(amy_conn, 'new')],
                             [amy_account])
        finally:
            amy_conn.rollback()
            amy_conn.close()
            db.set_db_user(None)


class FollowupTransferPostgresTest(unittest.TestCase):
    """A stop fact stays attached to the customer across an owner transfer."""

    @classmethod
    def setUpClass(cls):
        dsn = _dsn()
        if not dsn:
            raise unittest.SkipTest('run tools/postgres_rehearsal.py test')
        if not _loopback(dsn):
            raise unittest.SkipTest('rehearsal tests only accept a loopback DSN')
        os.environ['TRADE_OS_DATA_BACKEND'] = 'postgres'
        os.environ['TRADE_OS_DATABASE_URL'] = dsn
        import db
        db.init_postgres_store()

    @classmethod
    def tearDownClass(cls):
        for name in ('TRADE_OS_DATA_BACKEND', 'TRADE_OS_DATABASE_URL'):
            os.environ.pop(name, None)

    def setUp(self):
        import db
        from tests import pg_isolation
        pg_isolation.fresh_database()
        db.init_all_dbs()

    def tearDown(self):
        import db
        db.set_db_user(None)

    TODAY = date(2027, 1, 4)
    WIDE = {'r3': {'weekly_cap': 5}, 'limits': {'daily_cap': 5, 'launch_cap': 5}}

    def _events(self, conn, account, last_text):
        from datetime import timedelta
        for days, content, direction, etype, source in [
                (90, '客户下单了，合同已签', 'two_way', '合同', 'manual'),
                (80, '跟进：确认交期和包装', 'outbound', '跟进', 'manual'),
                (70, '跟进：发送生产进度', 'outbound', '跟进', 'manual'),
                (60, last_text, 'inbound', '客户回复', 'sela_reply_engine')]:
            conn.execute(
                'INSERT INTO trosa.timeline_events '
                '(id, account_id, event_type, direction, content, source_module, occurred_at) '
                'VALUES (gen_random_uuid(), ?, ?, ?, ?, ?, trosa.compat_time(?))',
                (account, etype, direction, content, source,
                 (self.TODAY - timedelta(days=days)).isoformat()))

    def _account(self, conn, member, cid):
        return str(conn.execute(
            'SELECT account_id FROM trosa.account_legacy_refs '
            'WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=? AND legacy_customer_id=?',
            (member, cid)).fetchone()[0])

    def _profile(self, conn, member, source_id, cid, permission='do_not_contact'):
        conn.execute(
            "INSERT INTO trosa.agent_prospect_profiles "
            "(organization_id, legacy_user_id, source, source_id, customer_id, "
            "contact_permission, suppression_reason) "
            "VALUES (trosa.compat_org_id(), ?, 'sela', ?, ?, ?, ?)",
            (member, source_id, cid, permission,
             '客户明确要求停止联系' if permission == 'do_not_contact' else ''))

    def _outreach(self, conn, account, source_id):
        conn.execute(
            'INSERT INTO trosa.outreach_messages '
            '(id, account_id, subject, body, sent_at, reply_status, legacy_payload) '
            "VALUES (gen_random_uuid(), ?, '报价', '正文', now(), 'replied', ?::jsonb)",
            (account, json.dumps({'external_source': 'sela', 'external_id': source_id})))

    def test_transfer_moves_stop_profile_without_outreach_and_reused_id_is_not_stopped(self):
        import uuid

        import db
        import followup_job as job
        import followup_store as store
        import trosa_domain

        source_id = 'cand-' + uuid.uuid4().hex[:8]
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            cid = trosa_domain.create_customer(conn, values={
                'name': 'Transfer Demo', 'company': '转移同名公司', 'country': 'US', 'website': ''})
            account = self._account(conn, 'hamid', cid)
            self._events(conn, account, '请停止联系，不要再发邮件了')
            self._profile(conn, 'hamid', source_id, cid)
            before = job.run_for_member(conn, 'hamid', self.TODAY, params=self.WIDE)
            self.assertEqual((before['released'], before['stopped_accounts']), (0, 1))
            new_cid = trosa_domain.transfer_customer(conn, customer_id=cid, to_user='amy')
            self.assertEqual(self._account(conn, 'amy', new_cid), account)
            moved = dict(conn.execute(
                'SELECT legacy_user_id, customer_id, contact_permission FROM trosa.agent_prospect_profiles '
                'WHERE organization_id=trosa.compat_org_id() AND source=? AND source_id=?',
                ('sela', source_id)).fetchone())
            self.assertEqual((moved['legacy_user_id'], moved['customer_id'],
                              moved['contact_permission']),
                             ('amy', new_cid, 'do_not_contact'))
            self.assertEqual(conn.execute(
                'SELECT count(*) FROM trosa.agent_prospect_profiles '
                'WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=? AND customer_id=?',
                ('hamid', cid)).fetchone()[0], 0)
            conn.commit()
        finally:
            conn.close()

        db.set_db_user('amy')
        aconn = db.get_db()
        try:
            same_name_cid = trosa_domain.create_customer(aconn, values={
                'name': 'Amy Same Name', 'company': '转移同名公司', 'country': 'US', 'website': ''})
            same_name_account = self._account(aconn, 'amy', same_name_cid)
            self._events(aconn, same_name_account, 'Thanks for the update.')
            self.assertEqual(store.do_not_contact_account_ids(aconn, 'amy'), {account})
            after = job.run_for_member(aconn, 'amy', self.TODAY, params=self.WIDE)
            self.assertEqual((after['released'], after['stopped_accounts']), (1, 1))
            self.assertEqual([r['account_id'] for r in store.list_by_status(aconn, 'new')],
                             [same_name_account])
            aconn.commit()
        finally:
            aconn.close()

        db.set_db_user('hamid')
        hconn = db.get_db()
        try:
            reuse_cid = trosa_domain.create_customer(hconn, values={
                'name': 'Reuse Demo', 'company': '复用编号公司', 'country': 'US', 'website': ''})
            self.assertEqual(reuse_cid, cid)
            reuse_account = self._account(hconn, 'hamid', reuse_cid)
            self._events(hconn, reuse_account, 'Thanks for the update.')
            self.assertEqual(store.do_not_contact_account_ids(hconn, 'hamid'), set())
            after_reuse = job.run_for_member(hconn, 'hamid', self.TODAY, params=self.WIDE)
            self.assertEqual((after_reuse['released'], after_reuse['stopped_accounts']), (1, 0))
            self.assertEqual([r['account_id'] for r in store.list_by_status(hconn, 'new')],
                             [reuse_account])
            hconn.commit()
        finally:
            hconn.close()
            db.set_db_user(None)

    def test_historical_transfer_source_key_only_reaches_transferred_accounts(self):
        import uuid

        import db
        import followup_job as job
        import followup_store as store
        import trosa_domain

        source_a = 'cand-' + uuid.uuid4().hex[:8]
        source_b = 'cand-' + uuid.uuid4().hex[:8]
        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            cid_a = trosa_domain.create_customer(conn, values={
                'name': 'Stale Profile', 'company': '陈旧档案公司', 'country': 'US', 'website': ''})
            account_a = self._account(conn, 'hamid', cid_a)
            self._events(conn, account_a, '请停止联系，不要再发邮件了')
            self._outreach(conn, account_a, source_a)
            self._profile(conn, 'hamid', source_a, cid_a)

            cid_b = trosa_domain.create_customer(conn, values={
                'name': 'Other Org Collision', 'company': '跨组织碰撞公司', 'country': 'US', 'website': ''})
            account_b = self._account(conn, 'hamid', cid_b)
            self._events(conn, account_b, 'Thanks for the update.')
            self._outreach(conn, account_b, source_b)

            new_cid_a = int(conn.execute(
                'SELECT trosa.transfer_customer_account(?, ?)', (cid_a, 'amy')).fetchone()[0])
            new_cid_b = int(conn.execute(
                'SELECT trosa.transfer_customer_account(?, ?)', (cid_b, 'amy')).fetchone()[0])
            self.assertEqual(self._account(conn, 'amy', new_cid_a), account_a)
            self.assertEqual(self._account(conn, 'amy', new_cid_b), account_b)
            other_org = str(uuid.uuid4())
            conn.execute("INSERT INTO identity.organizations (id, name) VALUES (?, 'Other Org')", (other_org,))
            conn.execute(
                "INSERT INTO trosa.agent_prospect_profiles "
                "(organization_id, legacy_user_id, source, source_id, customer_id, contact_permission) "
                "VALUES (?, 'amy', 'sela', ?, ?, 'do_not_contact')",
                (other_org, source_b, new_cid_b))
            conn.commit()
        finally:
            conn.close()

        db.set_db_user('amy')
        aconn = db.get_db()
        try:
            collision_cid = trosa_domain.create_customer(aconn, values={
                'name': 'Same Source Collision', 'company': '同来源碰撞公司', 'country': 'US', 'website': ''})
            collision_account = self._account(aconn, 'amy', collision_cid)
            self._events(aconn, collision_account, 'Thanks for the update.')
            self._outreach(aconn, collision_account, source_a)
            self.assertEqual(store.do_not_contact_account_ids(aconn, 'amy'), {account_a})
            summary = job.run_for_member(aconn, 'amy', self.TODAY, params=self.WIDE)
            self.assertEqual((summary['released'], summary['stopped_accounts']), (2, 1))
            self.assertEqual({r['account_id'] for r in store.list_by_status(aconn, 'new')},
                             {account_b, collision_account})
            aconn.commit()
        finally:
            aconn.close()
            db.set_db_user(None)

    def test_transfer_conflict_without_outreach_refuses_and_keeps_both_stop_facts(self):
        import uuid

        import db
        import trosa_domain

        source_id = 'cand-' + uuid.uuid4().hex[:8]
        db.set_db_user('amy')
        aconn = db.get_db()
        try:
            target_cid = trosa_domain.create_customer(aconn, values={
                'name': 'Amy Stopped', 'company': '艾米停联公司', 'country': 'US', 'website': ''})
            self._events(aconn, self._account(aconn, 'amy', target_cid), 'Thanks for the update.')
            self._profile(aconn, 'amy', source_id, target_cid)
            aconn.commit()
        finally:
            aconn.close()

        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            cid = trosa_domain.create_customer(conn, values={
                'name': 'Transfer Refused', 'company': '拒绝转交公司', 'country': 'US', 'website': ''})
            self._events(conn, self._account(conn, 'hamid', cid), '请停止联系，不要再发邮件了')
            self._profile(conn, 'hamid', source_id, cid)
            conn.commit()
            with self.assertRaises(ValueError):
                trosa_domain.transfer_customer(conn, customer_id=cid, to_user='amy')
            conn.rollback()
            self.assertIsNotNone(conn.execute(
                'SELECT 1 FROM trosa.account_legacy_refs WHERE organization_id=trosa.compat_org_id() '
                "AND legacy_user_id='hamid' AND legacy_customer_id=?", (cid,)).fetchone(),
                'the refused transfer leaves the customer with its original owner')
            self.assertEqual(conn.execute(
                'SELECT count(*) FROM trosa.agent_prospect_profiles '
                'WHERE organization_id=trosa.compat_org_id() AND source=? AND source_id=?',
                ('sela', source_id)).fetchone()[0], 2,
                'neither stop fact is dropped when the transfer is refused')
            self.assertEqual(conn.execute(
                "SELECT count(*) FROM trosa.account_legacy_refs WHERE organization_id=trosa.compat_org_id() "
                "AND legacy_user_id='amy' AND COALESCE(source_db, '') LIKE '%+transfer'").fetchone()[0], 0)
        finally:
            conn.close()
            db.set_db_user(None)

    def test_transfer_conflicting_stopped_source_keeps_both_stop_facts(self):
        import uuid

        import db
        import followup_job as job
        import followup_store as store
        import trosa_domain

        source_id = 'cand-' + uuid.uuid4().hex[:8]
        db.set_db_user('amy')
        aconn = db.get_db()
        try:
            target_cid = trosa_domain.create_customer(aconn, values={
                'name': 'Amy Stopped', 'company': '艾米停联公司', 'country': 'US', 'website': ''})
            target_account = self._account(aconn, 'amy', target_cid)
            self._events(aconn, target_account, 'Thanks for the update.')
            self._profile(aconn, 'amy', source_id, target_cid)
            aconn.commit()
        finally:
            aconn.close()

        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            cid = trosa_domain.create_customer(conn, values={
                'name': 'Transfer Both Stopped', 'company': '双方停联公司', 'country': 'US', 'website': ''})
            account = self._account(conn, 'hamid', cid)
            self._events(conn, account, '请停止联系，不要再发邮件了')
            self._outreach(conn, account, source_id)
            self._profile(conn, 'hamid', source_id, cid)
            trosa_domain.transfer_customer(conn, customer_id=cid, to_user='amy')
            rows = [dict(item) for item in conn.execute(
                'SELECT legacy_user_id, customer_id, contact_permission '
                'FROM trosa.agent_prospect_profiles '
                'WHERE organization_id=trosa.compat_org_id() AND source=? AND source_id=? '
                'ORDER BY legacy_user_id', ('sela', source_id)).fetchall()]
            self.assertEqual(len(rows), 2)
            self.assertEqual({(r['legacy_user_id'], r['contact_permission']) for r in rows},
                             {('amy', 'do_not_contact'), ('hamid', 'do_not_contact')})
            self.assertEqual({r['customer_id'] for r in rows}, {target_cid, cid})
            conn.commit()
        finally:
            conn.close()

        db.set_db_user('amy')
        aconn = db.get_db()
        try:
            self.assertEqual(store.do_not_contact_account_ids(aconn, 'amy'),
                             {target_account, account})
            summary = job.run_for_member(aconn, 'amy', self.TODAY, params=self.WIDE)
            self.assertEqual((summary['released'], summary['stopped_accounts']), (0, 2))
            self.assertEqual(len(store.list_by_status(aconn, 'new')), 0)
            aconn.commit()
        finally:
            aconn.close()
            db.set_db_user(None)

    def test_transfer_duplicate_source_keeps_stop_fact_on_transferred_customer(self):
        import uuid

        import db
        import followup_job as job
        import followup_store as store
        import trosa_domain

        source_id = 'cand-' + uuid.uuid4().hex[:8]
        db.set_db_user('amy')
        aconn = db.get_db()
        try:
            target_cid = trosa_domain.create_customer(aconn, values={
                'name': 'Amy Existing', 'company': '艾米已有公司', 'country': 'US', 'website': ''})
            target_account = self._account(aconn, 'amy', target_cid)
            self._events(aconn, target_account, 'Thanks for the update.')
            self._profile(aconn, 'amy', source_id, target_cid, permission='allowed')
            aconn.commit()
        finally:
            aconn.close()

        db.set_db_user('hamid')
        conn = db.get_db()
        try:
            cid = trosa_domain.create_customer(conn, values={
                'name': 'Transfer Duplicate', 'company': '重复来源公司', 'country': 'US', 'website': ''})
            account = self._account(conn, 'hamid', cid)
            self._events(conn, account, '请停止联系，不要再发邮件了')
            self._profile(conn, 'hamid', source_id, cid)
            new_cid = trosa_domain.transfer_customer(conn, customer_id=cid, to_user='amy')
            rows = conn.execute(
                'SELECT legacy_user_id, customer_id, contact_permission, suppression_reason '
                'FROM trosa.agent_prospect_profiles '
                'WHERE organization_id=trosa.compat_org_id() AND source=? AND source_id=?',
                ('sela', source_id)).fetchall()
            self.assertEqual(len(rows), 1)
            merged = dict(rows[0])
            self.assertEqual((merged['legacy_user_id'], merged['customer_id'],
                              merged['contact_permission']),
                             ('amy', new_cid, 'do_not_contact'))
            self.assertTrue(merged['suppression_reason'])
            self.assertEqual(conn.execute(
                'SELECT count(*) FROM trosa.agent_prospect_profiles '
                'WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=? AND customer_id=?',
                ('hamid', cid)).fetchone()[0], 0)
            conn.commit()
        finally:
            conn.close()

        db.set_db_user('amy')
        aconn = db.get_db()
        try:
            self.assertEqual(self._account(aconn, 'amy', new_cid), account)
            self.assertEqual(store.do_not_contact_account_ids(aconn, 'amy'), {account})
            summary = job.run_for_member(aconn, 'amy', self.TODAY, params=self.WIDE)
            self.assertEqual((summary['released'], summary['stopped_accounts']), (1, 1))
            self.assertEqual([r['account_id'] for r in store.list_by_status(aconn, 'new')],
                             [target_account])
            aconn.commit()
        finally:
            aconn.close()
            db.set_db_user(None)


if __name__ == '__main__':
    unittest.main()
