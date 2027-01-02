"""Read-only customer ledger endpoints: counts, segment subtotals, ruler index, rows.

The ledger room (design/DESIGN_WORLD.md §3) only *reads* the relationship facts
that ``GET /api/customers`` already projects.  These tests pin the aggregation
(paging window, per-view counts, segment buckets), the ruler flags, the field
whitelist and per-user isolation, and that the legacy list keeps its shape.
"""

import importlib.util
import os
import sqlite3
import sys
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db
from tests import pg_isolation
from tests.app_js_source import read_app_js

ROW_KEYS = {
    'id', 'company', 'person', 'country', 'timezone', 'timezone_source', 'field', 'source', 'website',
    'event_date', 'days', 'flags', 'created_date', 'first_contact_date',
    'has_contact', 'waiting_reply', 'activity_kind', 'activity_snippet', 'next_task_title',
    'next_task_date', 'next_task_days', 'match',
}


class CustomerLedgerTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        pg_isolation.fresh_database()
        db.init_all_dbs()
        spec = importlib.util.spec_from_file_location('crm_app_customer_ledger_test', ROOT / 'app.py')
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)
        self.today = self.module._calendar_today()
        self.client = self.module.app.test_client()
        self.assertEqual(self.client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

    def tearDown(self):
        db.cancel_safety_backup()
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

    # -- fixtures ---------------------------------------------------------
    def _day(self, offset):
        return (self.today - timedelta(days=offset)).isoformat()

    def _month_key(self, offset):
        year, month = self.today.year, self.today.month - offset
        while month <= 0:
            year -= 1
            month += 12
        return f'{year:04d}-{month:02d}', f'{year:04d}.{month:02d}'

    def _month_moment(self, offset, hour=10):
        year, month = self.today.year, self.today.month - offset
        while month <= 0:
            year -= 1
            month += 12
        return f'{year:04d}-{month:02d}-15 {hour:02d}:00:00'

    def _add(self, user, company, *, country='德国', field='包装', reply_days=None, sent_days=None,
             reply_status='pending', next_in=None, snippet='讨论了报价', created_days=400, created_at=None):
        """Seed one customer. ``reply_days`` = inbound communication that many days ago,
        ``sent_days`` = outreach email that many days ago, ``next_in`` = open task in N days,
        ``created_days`` / ``created_at`` = when the customer was added."""
        conn = pg_isolation.user_conn(user)
        try:
            added = created_at if created_at is not None else self._day(created_days) + ' 09:00:00'
            cursor = conn.execute(
                "INSERT INTO customers (name, company, country, field, created_at, updated_at) VALUES (?,?,?,?,?,?)",
                (company + ' Buyer', company, country, field, added, self._day(400)))
            customer_id = cursor.lastrowid
            if reply_days is not None:
                conn.execute(
                    """INSERT INTO follow_up_logs (customer_id, content, follow_date, activity_type, direction, source, created_at)
                       VALUES (?,?,?,?,?,?,?)""",
                    (customer_id, snippet, self._day(reply_days), 'whatsapp', 'inbound', 'test', self._day(reply_days) + ' 09:00:00'))
            if sent_days is not None:
                conn.execute(
                    """INSERT INTO outreach_emails (customer_id, subject, sent_date, reply_status, created_at)
                       VALUES (?,?,?,?,?)""",
                    (customer_id, '开发邮件', self._day(sent_days), reply_status, self._day(sent_days) + ' 09:00:00'))
            if next_in is not None:
                due = (self.today + timedelta(days=next_in)).isoformat()
                conn.execute(
                    """INSERT INTO reminders (customer_id, title, remind_date, is_done, reminder_type, created_at)
                       VALUES (?,?,?,0,'follow_up',?)""",
                    (customer_id, '发送新款目录', due, self._day(1)))
            conn.commit()
            return customer_id
        finally:
            conn.close()

    def _seed_spread(self):
        """One customer per segment plus one without any event."""
        ids = {}
        ids['today'] = self._add('hamid', 'Aaa Today', reply_days=0, next_in=-2)      # overdue
        ids['yesterday'] = self._add('hamid', 'Bbb Yesterday', reply_days=1, next_in=3)
        ids['week'] = self._add('hamid', 'Ccc Week', reply_days=5)                     # no next
        ids['month'] = self._add('hamid', 'Ddd Month', sent_days=20, next_in=10)       # waiting, uncontacted
        ids['quarter'] = self._add('hamid', 'Eee Quarter', reply_days=60, next_in=1)
        ids['older'] = self._add('hamid', 'Fff Older', reply_days=200)
        ids['none'] = self._add('hamid', 'Ggg Nothing')
        return ids

    def _ledger(self, query=''):
        response = self.client.get('/api/customers/ledger' + query)
        self.assertEqual(response.status_code, 200, response.get_json())
        return response.get_json()

    # -- tests ------------------------------------------------------------
    def test_requires_login(self):
        anonymous = self.module.app.test_client()
        self.assertEqual(anonymous.get('/api/customers/ledger').status_code, 401)
        self.assertEqual(anonymous.get('/api/customers/ledger/rows?ids=1').status_code, 401)

    def test_empty_ledger_has_zero_counts_and_no_segments(self):
        payload = self._ledger()
        self.assertEqual(payload['total'], 0)
        self.assertEqual(payload['index'], [])
        self.assertEqual(payload['segments'], [])
        self.assertEqual(set(payload['counts'].values()), {0})
        rows = self.client.get('/api/customers/ledger/rows?ids=1,2,3')
        self.assertEqual(rows.status_code, 200)
        self.assertEqual(rows.get_json()['rows'], [])

    def test_index_is_ordered_by_latest_event_with_segment_subtotals(self):
        ids = self._seed_spread()
        payload = self._ledger()
        self.assertEqual(payload['total'], 7)
        self.assertEqual([entry[0] for entry in payload['index']],
                         [ids[key] for key in ('today', 'yesterday', 'week', 'month', 'quarter', 'older', 'none')])
        self.assertEqual([entry[1] for entry in payload['index']], [0, 1, 5, 20, 60, 200, None])
        self.assertEqual([(s['key'], s['start'], s['count']) for s in payload['segments']],
                         [('today', 0, 1), ('yesterday', 1, 1), ('week', 2, 1), ('month', 3, 1),
                          ('quarter', 4, 1), ('older', 5, 1), ('none', 6, 1)])
        by_key = {segment['key']: segment for segment in payload['segments']}
        self.assertEqual(by_key['today']['overdue'], 1)
        self.assertEqual(by_key['week']['no_next'], 1)
        self.assertEqual(by_key['month']['waiting'], 1)
        self.assertEqual(by_key['yesterday']['overdue'], 0)
        self.assertEqual(payload['today'], self.today.isoformat())

    def test_segment_boundaries_and_multiple_customers_share_one_segment(self):
        for offset in (2, 7, 8, 30, 31, 90, 91):
            self._add('hamid', f'Edge {offset:03d}', reply_days=offset)
        segments = {s['key']: s['count'] for s in self._ledger()['segments']}
        self.assertEqual(segments, {'week': 2, 'month': 2, 'quarter': 2, 'older': 1})

    def test_counts_cover_every_view_and_ignore_the_selected_view(self):
        self._seed_spread()
        everything = self._ledger()
        waiting_view = self._ledger('?view=waiting')
        self.assertEqual(everything['counts'], waiting_view['counts'])
        counts = everything['counts']
        self.assertEqual(counts['all'], 7)
        self.assertEqual(counts['communicated'], 5)      # inbound communications
        self.assertEqual(counts['uncontacted'], 2)       # outreach only + nothing at all
        self.assertEqual(counts['waiting'], 1)
        self.assertEqual(counts['no_next'], 3)           # week, older, none
        self.assertEqual(counts['communicated'] + counts['uncontacted'], counts['all'])
        self.assertEqual(waiting_view['total'], 1)
        self.assertEqual(len(waiting_view['index']), 1)

    def test_view_filters_reuse_the_list_definitions(self):
        ids = self._seed_spread()
        no_next = self._ledger('?view=no_next')
        self.assertEqual({entry[0] for entry in no_next['index']}, {ids['week'], ids['older'], ids['none']})
        legacy = self.client.get('/api/customers?view=no_next').get_json()
        self.assertEqual({item['id'] for item in legacy['customers']}, {entry[0] for entry in no_next['index']})
        uncontacted = self._ledger('?view=uncontacted')
        legacy = self.client.get('/api/customers?view=uncontacted').get_json()
        self.assertEqual({item['id'] for item in legacy['customers']}, {entry[0] for entry in uncontacted['index']})
        self.assertEqual(self.client.get('/api/customers/ledger?view=archived').status_code, 400)
        self.assertEqual(self.client.get('/api/customers/ledger?view=bogus').status_code, 400)

    def test_ruler_flags_express_urgency(self):
        ids = self._seed_spread()
        flags = {entry[0]: entry[2] for entry in self._ledger()['index']}
        overdue, no_next, waiting, contact = (
            self.module.LEDGER_FLAG_OVERDUE, self.module.LEDGER_FLAG_NO_NEXT,
            self.module.LEDGER_FLAG_WAITING, self.module.LEDGER_FLAG_CONTACT)
        self.assertTrue(flags[ids['today']] & overdue)
        self.assertFalse(flags[ids['today']] & no_next)
        self.assertTrue(flags[ids['today']] & contact)
        self.assertTrue(flags[ids['week']] & no_next)
        self.assertTrue(flags[ids['month']] & waiting)
        self.assertFalse(flags[ids['month']] & contact)
        self.assertFalse(flags[ids['yesterday']] & (overdue | no_next))

    def test_search_narrows_counts_and_index_together(self):
        self._seed_spread()
        self._add('hamid', 'Zeta Plastics', country='日本', reply_days=4, next_in=2)
        payload = self._ledger('?search=Zeta')
        self.assertEqual(payload['total'], 1)
        self.assertEqual(payload['counts']['all'], 1)
        self.assertEqual(payload['counts']['communicated'], 1)
        self.assertEqual(self._ledger('?search=没有这个客户')['total'], 0)

    def test_search_ranks_by_relevance_as_one_flat_list(self):
        # The best name match is the oldest customer: recency must not bury it.
        buried = self._add('hamid', 'Asta Graphics')
        word = self._add('hamid', 'Bright Asta Signs', reply_days=2)
        inside = self._add('hamid', 'Pasta Packaging', reply_days=0)
        note = self._add('hamid', 'Quiet Co', reply_days=1, snippet='确认付款方式 asta')
        payload = self._ledger('?search=asta')
        self.assertTrue(payload['ranked'])
        self.assertEqual([entry[0] for entry in payload['index']], [buried, word, inside, note])
        self.assertEqual([(s['key'], s['label'], s['count']) for s in payload['segments']],
                         [('search', '最相关', 4)])
        self.assertEqual(payload['total'], 4)

    def test_search_ties_fall_back_to_most_recent_activity(self):
        old = self._add('hamid', 'Orbit Alpha', reply_days=30)
        new = self._add('hamid', 'Orbit Beta', reply_days=1)
        payload = self._ledger('?search=orbit')
        self.assertEqual([entry[0] for entry in payload['index']], [new, old])

    def test_browsing_without_search_keeps_recency_segments(self):
        self._seed_spread()
        payload = self._ledger()
        self.assertFalse(payload['ranked'])
        self.assertEqual(len(payload['segments']), 7)

    def test_added_sort_orders_newest_first_with_month_segments(self):
        this_month, this_label = self._month_key(0)
        prev_month, prev_label = self._month_key(1)
        old_month, old_label = self._month_key(3)
        ids = {
            'this_late': self._add('hamid', 'Added This Late',
                                   created_at=self.today.isoformat() + ' 12:00:00'),
            'this_early': self._add('hamid', 'Added This Early',
                                    created_at=self.today.isoformat() + ' 09:00:00'),
            'prev': self._add('hamid', 'Added Prev', created_at=self._month_moment(1)),
            'old': self._add('hamid', 'Added Old', created_at=self._month_moment(3)),
            'last_year': self._add('hamid', 'Added Last Year',
                                   created_at=f'{self.today.year - 1}-06-15 10:00:00'),
        }
        ids['unknown'] = self._add('hamid', 'Added Unknown', created_at='')
        payload = self._ledger('?sort=created_at&order=desc')
        self.assertEqual(payload['sort'], 'created_at')
        self.assertEqual(payload['order'], 'desc')
        self.assertFalse(payload['ranked'])
        self.assertEqual([entry[0] for entry in payload['index']],
                         [ids[key] for key in ('this_late', 'this_early', 'prev', 'old', 'last_year', 'unknown')])
        self.assertEqual([entry[1] for entry in payload['index']], [None] * 6)
        last_year_key = f'{self.today.year - 1}-06'
        last_year_label = f'{self.today.year - 1}.06'
        self.assertEqual([(s['key'], s['label'], s['start'], s['count']) for s in payload['segments']],
                         [(this_month, this_label, 0, 2), (prev_month, prev_label, 2, 1),
                          (old_month, old_label, 3, 1), (last_year_key, last_year_label, 4, 1),
                          ('none', '无添加时间', 5, 1)])
        self.assertEqual(payload['counts']['all'], 6)

    def test_added_sort_oldest_first_reverses_dated_order_and_keeps_unknown_last(self):
        old = self._add('hamid', 'Asc Old', created_at=self._month_moment(3))
        mid = self._add('hamid', 'Asc Mid', created_at=self._month_moment(1))
        new_early = self._add('hamid', 'Asc New Early', created_at=self.today.isoformat() + ' 09:00:00')
        new_late = self._add('hamid', 'Asc New Late', created_at=self.today.isoformat() + ' 12:00:00')
        unknown = self._add('hamid', 'Asc Unknown', created_at='')
        payload = self._ledger('?sort=created_at&order=asc')
        self.assertEqual(payload['order'], 'asc')
        self.assertEqual([entry[0] for entry in payload['index']], [old, mid, new_early, new_late, unknown])
        self.assertEqual([(s['key'], s['count']) for s in payload['segments']],
                         [(self._month_key(3)[0], 1), (self._month_key(1)[0], 1),
                          (self._month_key(0)[0], 2), ('none', 1)])

    def test_added_sort_ties_use_customer_id_in_the_same_direction(self):
        first = self._add('hamid', 'Tie First', created_at='2026-01-02 10:00:00')
        second = self._add('hamid', 'Tie Second', created_at='2026-01-02 10:00:00')
        self.assertEqual([entry[0] for entry in self._ledger('?sort=created_at&order=desc')['index']], [second, first])
        self.assertEqual([entry[0] for entry in self._ledger('?sort=created_at&order=asc')['index']], [first, second])

    def test_search_with_added_sort_orders_matches_by_added_time(self):
        old_best = self._add('hamid', 'Asta Graphics', created_at=self._month_moment(6))
        new_match = self._add('hamid', 'Bright Asta Signs', created_at=self.today.isoformat() + ' 09:00:00')
        default_payload = self._ledger('?search=asta')
        self.assertTrue(default_payload['ranked'])
        self.assertEqual([entry[0] for entry in default_payload['index']], [old_best, new_match])
        added_payload = self._ledger('?search=asta&sort=created_at&order=desc')
        self.assertFalse(added_payload['ranked'])
        self.assertEqual([entry[0] for entry in added_payload['index']], [new_match, old_best])
        self.assertEqual([s['label'] for s in added_payload['segments']],
                         [self._month_key(0)[1], self._month_key(6)[1]])
        self.assertEqual(added_payload['total'], 2)

    def test_added_sort_respects_the_selected_view(self):
        older_waiting = self._add('hamid', 'Wait Old', sent_days=30, reply_status='pending', created_days=30)
        newer_waiting = self._add('hamid', 'Wait New', sent_days=1, reply_status='pending', created_days=2)
        other_newer = self._add('hamid', 'Other New', reply_days=1, created_days=1)
        payload = self._ledger('?view=waiting&sort=created_at&order=desc')
        self.assertEqual([entry[0] for entry in payload['index']], [newer_waiting, older_waiting])
        self.assertEqual(payload['total'], 2)
        self.assertEqual(payload['counts']['all'], 3)
        self.assertNotIn(other_newer, [entry[0] for entry in payload['index']])

    def test_unknown_sort_falls_back_to_recent_order(self):
        ids = self._seed_spread()
        payload = self._ledger('?sort=bogus&order=bogus')
        self.assertEqual(payload['sort'], 'recent')
        self.assertEqual(payload['order'], '')
        self.assertEqual([entry[0] for entry in payload['index']],
                         [ids[key] for key in ('today', 'yesterday', 'week', 'month', 'quarter', 'older', 'none')])

    def test_rows_carry_first_contact_and_created_dates(self):
        recent = self._add('hamid', 'Recent Add Co', reply_days=5, created_days=2)
        undated = self._add('hamid', 'Undated Co', reply_days=1, created_at='')
        rows = self.client.get(f'/api/customers/ledger/rows?ids={recent},{undated}').get_json()['rows']
        self.assertEqual(rows[0]['created_date'], self._day(2))
        self.assertEqual(rows[0]['first_contact_date'], self._day(5))
        self.assertEqual(rows[0]['days'], 5)
        self.assertEqual(rows[1]['created_date'], '')
        self.assertEqual(rows[1]['first_contact_date'], self._day(1))

    def test_added_sort_prefers_first_contact_and_falls_back_to_added_time(self):
        late_added_early_contact = self._add(
            'hamid', 'Late Added Early Contact', reply_days=120,
            created_at=self.today.isoformat() + ' 12:00:00')
        early_added_late_contact = self._add(
            'hamid', 'Early Added Late Contact', reply_days=50, sent_days=10,
            created_at=self._month_moment(3))
        no_contact_old = self._add('hamid', 'No Contact Old', created_at=self._month_moment(6))
        deleted_only_old = self._add(
            'hamid', 'Deleted Old Contact', reply_days=10,
            created_at=self.today.isoformat() + ' 15:00:00')
        no_contact_new = self._add(
            'hamid', 'No Contact New', created_at=self.today.isoformat() + ' 09:00:00')
        conn = pg_isolation.user_conn('hamid')
        try:
            conn.execute(
                """INSERT INTO follow_up_logs (customer_id, content, follow_date, activity_type, direction,
                                               source, is_deleted, created_at)
                   VALUES (?,?,?,?,?,?,1,?)""",
                (deleted_only_old, '已删除旧记录', self._day(300), 'whatsapp', 'inbound', 'test',
                 self._day(300) + ' 09:00:00'))
            conn.commit()
        finally:
            conn.close()
        desc = self._ledger('?sort=created_at&order=desc')
        self.assertEqual([entry[0] for entry in desc['index']],
                         [no_contact_new, deleted_only_old, early_added_late_contact,
                          late_added_early_contact, no_contact_old])
        asc = self._ledger('?sort=created_at&order=asc')
        self.assertEqual([entry[0] for entry in asc['index']],
                         [no_contact_old, late_added_early_contact, early_added_late_contact,
                          deleted_only_old, no_contact_new])
        rows = self.client.get(
            '/api/customers/ledger/rows?ids=' +
            ','.join(str(value) for value in (late_added_early_contact, early_added_late_contact,
                                              no_contact_old, deleted_only_old))).get_json()['rows']
        by_id = {row['id']: row for row in rows}
        self.assertEqual(by_id[late_added_early_contact]['first_contact_date'], self._day(120))
        self.assertEqual(by_id[late_added_early_contact]['created_date'], self.today.isoformat())
        self.assertEqual(by_id[early_added_late_contact]['first_contact_date'], self._day(50))
        self.assertEqual(by_id[early_added_late_contact]['created_date'], self._month_moment(3)[:10])
        self.assertEqual(by_id[no_contact_old]['first_contact_date'], '')
        self.assertEqual(by_id[no_contact_old]['created_date'], self._month_moment(6)[:10])
        self.assertEqual(by_id[deleted_only_old]['first_contact_date'], self._day(10))
        expected_keys = []
        for sort_date in (self.today.isoformat(), self._day(10), self._day(50),
                          self._day(120), self._month_moment(6)[:10]):
            key = sort_date[:7]
            if not expected_keys or expected_keys[-1] != key:
                expected_keys.append(key)
        self.assertEqual([segment['key'] for segment in desc['segments']], expected_keys)
        self.assertEqual([segment['label'] for segment in desc['segments']],
                         [key.replace('-', '.') for key in expected_keys])
        self.assertEqual(sum(segment['count'] for segment in desc['segments']), 5)

    def test_added_sort_uses_shanghai_calendar_month(self):
        # 17:30 UTC on the previous Shanghai day is already 01:30 today in Shanghai.
        utc = self._add('hamid', 'Late UTC Co', created_at=self._day(1) + 'T17:30:00Z')
        row = self.client.get(f'/api/customers/ledger/rows?ids={utc}').get_json()['rows'][0]
        self.assertEqual(row['created_date'], self.today.isoformat())
        self.assertEqual(row['first_contact_date'], '')
        payload = self._ledger('?sort=created_at&order=desc')
        self.assertEqual(payload['segments'][0]['label'], self.today.strftime('%Y.%m'))

    def test_search_score_never_leaks_into_rows_or_legacy_list(self):
        customer_id = self._add('hamid', 'Orbit Alpha', reply_days=3)
        row = self.client.get(f'/api/customers/ledger/rows?ids={customer_id}&search=orbit').get_json()['rows'][0]
        self.assertEqual(set(row), ROW_KEYS)
        self.assertEqual(row['source'], '')
        legacy = self.client.get('/api/customers?search=orbit').get_json()['customers'][0]
        self.assertNotIn('_search_score', legacy)

    def test_rows_return_only_whitelisted_fields_in_requested_order(self):
        ids = self._seed_spread()
        wanted = [ids['older'], ids['today'], ids['none']]
        response = self.client.get('/api/customers/ledger/rows?ids=' + ','.join(map(str, wanted)))
        self.assertEqual(response.status_code, 200)
        rows = response.get_json()['rows']
        self.assertEqual([row['id'] for row in rows], wanted)
        for row in rows:
            self.assertEqual(set(row), ROW_KEYS)
        today_row = rows[1]
        self.assertEqual(today_row['company'], 'Aaa Today')
        self.assertEqual(today_row['days'], 0)
        self.assertEqual(today_row['activity_kind'], 'WhatsApp')
        self.assertEqual(today_row['activity_snippet'], '讨论了报价')
        self.assertEqual(today_row['next_task_title'], '发送新款目录')
        self.assertEqual(today_row['next_task_days'], -2)
        self.assertEqual(rows[2]['days'], None)
        self.assertEqual(rows[2]['next_task_date'], '')

    def test_rows_reject_bad_or_oversized_id_lists(self):
        for query in ('', '?ids=', '?ids=abc', '?ids=1,,x', '?ids=' + ','.join(str(i) for i in range(1, 102))):
            response = self.client.get('/api/customers/ledger/rows' + query)
            self.assertEqual(response.status_code, 400, query)
        exactly_max = ','.join(str(i) for i in range(1, 101))
        self.assertEqual(self.client.get('/api/customers/ledger/rows?ids=' + exactly_max).status_code, 200)

    def test_rows_page_through_a_long_ledger(self):
        for number in range(120):
            self._add('hamid', f'Bulk {number:03d}', reply_days=number % 40)
        payload = self._ledger()
        self.assertEqual(payload['total'], 120)
        ordered = [entry[0] for entry in payload['index']]
        fetched = []
        for start in range(0, len(ordered), 100):
            chunk = ordered[start:start + 100]
            rows = self.client.get('/api/customers/ledger/rows?ids=' + ','.join(map(str, chunk))).get_json()['rows']
            self.assertEqual([row['id'] for row in rows], chunk)
            fetched.extend(rows)
        self.assertEqual([row['days'] for row in fetched], sorted(row['days'] for row in fetched))

    def test_long_company_names_and_snippets_are_bounded(self):
        long_name = '超长公司名 ' * 40
        customer_id = self._add('hamid', long_name, reply_days=1, snippet='很长的沟通内容 ' * 50)
        row = self.client.get(f'/api/customers/ledger/rows?ids={customer_id}').get_json()['rows'][0]
        self.assertEqual(row['company'].strip(), long_name.strip())
        self.assertLessEqual(len(row['activity_snippet']), 91)
        self.assertTrue(row['activity_snippet'].endswith('…'))

    def test_other_users_customers_never_appear(self):
        mine = self._add('hamid', 'Mine Co', reply_days=1)
        theirs = self._add('amy', 'Amy Secret Co', reply_days=1, next_in=1)
        payload = self._ledger()
        self.assertEqual([entry[0] for entry in payload['index']], [mine])
        self.assertEqual(payload['counts']['all'], 1)
        rows = self.client.get(f'/api/customers/ledger/rows?ids={mine},{theirs}').get_json()['rows']
        self.assertEqual([row['company'] for row in rows], ['Mine Co'])
        self.assertEqual(self._ledger('?search=Amy+Secret')['total'], 0)
        amy = self.module.app.test_client()
        self.assertEqual(amy.post('/api/auth/login', json={'user': 'amy'}).status_code, 200)
        amy_payload = amy.get('/api/customers/ledger').get_json()
        self.assertEqual(amy_payload['counts']['all'], 1)
        self.assertEqual(amy.get(f'/api/customers/ledger/rows?ids={mine},{theirs}').get_json()['rows'][0]['company'],
                         'Amy Secret Co')

    def test_search_rows_explain_hidden_matches(self):
        customer_id = self._add('hamid', 'Quiet Co', reply_days=3, snippet='独特唯一暗号 已报价')
        row = self.client.get(f'/api/customers/ledger/rows?ids={customer_id}&search=独特唯一暗号').get_json()['rows'][0]
        self.assertIn('独特唯一暗号', row['match'])

    def test_same_name_records_show_one_row_that_holds_the_communication(self):
        """Searching a duplicated company must not hide the record with the facts."""
        self._add('hamid', 'Twin Plastics')
        talking = self._add('hamid', 'Twin Plastics', reply_days=3, snippet='确认了样品与报价')
        payload = self._ledger('?search=Twin+Plastics')
        self.assertEqual(payload['total'], 1)
        self.assertEqual([entry[0] for entry in payload['index']], [talking])
        # The shown row is the one holding the communication; the hidden shell adds nothing.
        self.assertEqual(payload['same_name_hints'][str(talking)], {'count': 1, 'has_activity': False})
        self.assertEqual([entry[0] for entry in self._ledger('?search=Plastics')['index']], [talking])
        row = self.client.get(f'/api/customers/ledger/rows?ids={talking}&search=Twin+Plastics').get_json()['rows'][0]
        self.assertEqual(set(row), ROW_KEYS)
        self.assertEqual(row['activity_snippet'], '确认了样品与报价')

    def test_hidden_same_name_record_with_its_own_communication_is_flagged(self):
        self._add('hamid', 'Both Talk', reply_days=9, snippet='第一次沟通')
        self._add('hamid', 'Both Talk', reply_days=3, snippet='第二次沟通')
        payload = self._ledger('?search=Both+Talk')
        self.assertEqual(payload['total'], 1)
        self.assertEqual(len(payload['same_name_hints']), 1)
        self.assertEqual(list(payload['same_name_hints'].values())[0], {'count': 1, 'has_activity': True})

    def test_same_name_without_any_communication_still_says_how_many(self):
        self._add('hamid', 'Quiet Twins')
        self._add('hamid', 'Quiet Twins')
        payload = self._ledger('?search=Quiet+Twins')
        self.assertEqual(payload['total'], 1)
        self.assertEqual(len(payload['same_name_hints']), 1)
        self.assertEqual(list(payload['same_name_hints'].values())[0], {'count': 1, 'has_activity': False})

    def test_search_without_duplicates_reports_no_same_name_hints(self):
        self._add('hamid', 'Solo Plastics', reply_days=2)
        payload = self._ledger('?search=Solo')
        self.assertEqual(payload['total'], 1)
        self.assertEqual(payload['same_name_hints'], {})

    def test_multi_word_search_needs_every_word(self):
        both = self._add('hamid', 'Zeta Acrylic Sheets', reply_days=2)
        self._add('hamid', 'Zeta Trading', reply_days=1)
        payload = self._ledger('?search=Zeta+Acrylic')
        self.assertEqual([entry[0] for entry in payload['index']], [both])
        self.assertEqual(self._ledger('?search=Zeta')['total'], 2)

    def test_legacy_customer_list_keeps_its_shape(self):
        self._seed_spread()
        payload = self.client.get('/api/customers?page=1&per_page=5').get_json()
        for key in ('customers', 'total', 'page', 'per_page', 'pages', 'interpreted_filters'):
            self.assertIn(key, payload)
        self.assertEqual(payload['total'], 7)
        self.assertEqual(len(payload['customers']), 5)
        unpaged = self.client.get('/api/customers').get_json()
        self.assertEqual(len(unpaged['customers']), 7)
        for key in ('next_task_date', 'has_contact', 'waiting_reply', 'days_since_contact', 'match_reasons'):
            self.assertIn(key, unpaged['customers'][0])

    def test_row_carries_recorded_customer_source(self):
        customer_id = self._add('hamid', 'Source Fair Co', reply_days=2)
        conn = db.get_db()
        try:
            conn.execute("UPDATE customers SET source='展会', source_detail='SIGN CHINA 2026' WHERE id=?", (customer_id,))
            conn.commit()
        finally:
            conn.close()
        row = self.client.get(f'/api/customers/ledger/rows?ids={customer_id}').get_json()['rows'][0]
        self.assertEqual(row['source'], '展会')


class CustomerLedgerContractTest(unittest.TestCase):
    """Static guards for the ledger room (design/DESIGN_WORLD.md §3)."""

    @classmethod
    def setUpClass(cls):
        static = ROOT / 'app' / 'static'
        cls.js = read_app_js()
        cls.css = (static / 'visual-v5.css').read_text(encoding='utf-8')
        cls.html = (static / 'index.html').read_text(encoding='utf-8')
        start = cls.js.index('// ========== CUSTOMER LEDGER (账页) ==========')
        cls.ledger_js = cls.js[start:cls.js.index('function renderCustomerPagination(data) {')]
        css_start = cls.css.index('6b. CUSTOMER LEDGER')
        cls.ledger_css = cls.css[css_start:cls.css.index('7. FORMS')]

    def test_ledger_routes_are_get_only(self):
        spec = importlib.util.spec_from_file_location('crm_app_ledger_contract_test', ROOT / 'app.py')
        module = importlib.util.module_from_spec(spec)
        tempdir = tempfile.TemporaryDirectory()
        original = db.DB_DIR
        db.DB_DIR = tempdir.name
        try:
            spec.loader.exec_module(module)
            rules = [rule for rule in module.app.url_map.iter_rules() if rule.rule.startswith('/api/customers/ledger')]
            self.assertEqual({rule.rule for rule in rules}, {'/api/customers/ledger', '/api/customers/ledger/rows'})
            for rule in rules:
                self.assertEqual(set(rule.methods) - {'HEAD', 'OPTIONS'}, {'GET'}, rule.rule)
        finally:
            db.DB_DIR = original
            tempdir.cleanup()

    def test_ledger_front_end_only_reads(self):
        for verb in ("method: 'POST'", "method: 'PUT'", "method: 'DELETE'", "method: 'PATCH'"):
            self.assertNotIn(verb, self.ledger_js)
        self.assertIn("/api/customers/ledger?", self.ledger_js)
        self.assertIn("/api/customers/ledger/rows?", self.ledger_js)

    def test_ledger_is_windowed_with_fixed_rows_and_keyboard_activedescendant(self):
        self.assertIn("aria-activedescendant", self.ledger_js)
        self.assertIn('role="listbox"', self.html)
        self.assertIn('id="ledgerScroll" tabindex="0"', self.html)
        self.assertIn('LEDGER_BLOCK = 50', self.ledger_js)
        self.assertIn('function ledgerFind(px)', self.ledger_js)
        # Rows are absolutely positioned at computed offsets, never one node per customer.
        self.assertIn("node.style.top = LD.offs[i] + 'px'", self.ledger_js)
        self.assertIn("case 'Enter': ledgerOpen(LD.cur)", self.ledger_js)

    def test_ledger_states_tell_failure_from_emptiness(self):
        for kind in ("'loading'", "'empty'", "'error'", "'none'", "'none-view'"):
            self.assertIn(kind, self.ledger_js)
        for phrase in ('这不是「没有客户」', '网络 · 无法连接服务', '解析 · 服务返回的数据不完整', '权限 · HTTP 403', '服务 · 服务暂无响应'):
            self.assertIn(phrase, self.ledger_js)
        self.assertIn('data-ld-act="retry"', self.ledger_js)

    def test_ledger_css_uses_tokens_and_the_focus_token(self):
        self.assertNotRegex(self.ledger_css, r'#[0-9a-fA-F]{3,8}\b')
        self.assertIn('outline: 2px solid var(--dl-focus)', self.ledger_css)
        self.assertNotIn('var(--dl-gold)', self.ledger_css.replace('text-decoration-color: var(--dl-gold)', ''))
        # Only one solid ink control: the open action.
        self.assertEqual(self.ledger_css.count('background: var(--dl-ink)'), 1)

    def test_narrow_screens_shrink_the_ruler_and_move_open_to_the_dock(self):
        narrow = self.ledger_css[self.ledger_css.index('@media (max-width: 900px)'):]
        self.assertIn('--ld-rw: 26px', narrow)
        self.assertIn('.ld-dock { display: flex', narrow)
        self.assertIn('.ld-row-acts { display: none !important; }', narrow)
        self.assertIn('data-ld-act="open"', self.ledger_js)

    def test_same_name_collapse_is_disclosed_not_silently_hidden(self):
        """A search row stands for every same-name record, and says so."""
        self.assertIn('same_name_hints', self.ledger_js)
        self.assertIn('function ledgerDuplicateHtml(id)', self.ledger_js)
        self.assertIn('条同名记录', self.ledger_js)
        self.assertIn('（含沟通）', self.ledger_js)
        self.assertIn('.ld-dup {', self.ledger_css)

    def test_customer_time_zone_filter_is_not_built(self):
        self.assertNotIn('此刻可联系', self.ledger_js)
        self.assertNotIn('此刻可联系', self.html)

    def test_ledger_offers_added_time_sort_control(self):
        self.assertIn('id="ledgerSort"', self.html)
        self.assertIn('aria-label="客户排序"', self.html)
        for sort in ('recent', 'created_desc', 'created_asc'):
            self.assertIn(f'data-sort="{sort}"', self.html)
        self.assertIn('function setCustomerSort(sort)', self.js)
        self.assertIn("id: 'created_desc'", self.ledger_js)
        self.assertIn("id: 'created_asc'", self.ledger_js)
        self.assertIn("params.set('sort', 'created_at')", self.ledger_js)
        self.assertIn("if (customerSort && customerSort !== 'recent') params.set('sort', customerSort);", self.js)
        self.assertIn('function ledgerRowWhen(row)', self.ledger_js)
        self.assertIn("'首次联系 ' + row.first_contact_date", self.ledger_js)
        self.assertIn("'添加于 ' + row.created_date", self.ledger_js)
        self.assertIn('.ld-sort button', self.ledger_css)


if __name__ == '__main__':
    unittest.main()

