"""PostgreSQL rehearsal for follow-up suggestions (run via tools/postgres_rehearsal.py test).

Proves the migration created the table and that one member cannot read or
change another member's suggestions.  Skipped outside the loopback rehearsal DB.
"""

from __future__ import annotations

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


if __name__ == '__main__':
    unittest.main()
