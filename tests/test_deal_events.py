"""Deal-event marks (quote / sample / pi) on communication records.

The marks live beside, never inside, the channel label (``activity_type``).
A human choice always wins; omitting the field falls back to server detection;
nothing is ever required.
"""

import importlib.util
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db
import trosa_domain as domain


class DetectionTest(unittest.TestCase):
    def test_positive_examples(self):
        self.assertEqual(domain.detect_deal_events('客户反馈价格太高，想要目标价'), ['quote'])
        self.assertEqual(domain.detect_deal_events('客户要样品，已寄样'), ['sample'])
        self.assertEqual(domain.detect_deal_events('请按 PI 付款'), ['pi'])
        self.assertEqual(domain.detect_deal_events('报价：12元/kg，另寄送样品，附 proforma'), ['quote', 'sample', 'pi'])

    def test_negative_examples(self):
        self.assertEqual(domain.detect_deal_events('询问是否需要报价'), [])
        self.assertEqual(domain.detect_deal_events('问候一下，祝节日快乐'), [])
        self.assertEqual(domain.detect_deal_events('Pilot project kickoff'), [])
        self.assertEqual(domain.detect_deal_events(''), [])

    def test_normalize(self):
        self.assertEqual(domain.normalize_deal_events(['PI', 'quote', 'quote', 'bogus']), ['quote', 'pi'])
        self.assertEqual(domain.normalize_deal_events('["sample"]'), ['sample'])
        self.assertEqual(domain.normalize_deal_events('proforma'), ['pi'])
        self.assertEqual(domain.normalize_deal_events(None), [])
        self.assertEqual(domain.normalize_deal_events(5), [])


class DealEventsApiTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        db.init_all_dbs()
        spec = importlib.util.spec_from_file_location('crm_app_deal_events_test', ROOT / 'app.py')
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)
        self.client = self.module.app.test_client()
        self.assertEqual(self.client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        conn = sqlite3.connect(db.get_user_db_path('hamid'))
        try:
            self.customer_id = conn.execute(
                'INSERT INTO customers (name, company, country, created_at, updated_at) VALUES (?,?,?,?,?)',
                ('Buyer', 'Acme', '德国', '2026-01-01', '2026-01-01')).lastrowid
            conn.commit()
        finally:
            conn.close()

    def tearDown(self):
        db.cancel_safety_backup()
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

    def _post(self, content, **extra):
        body = {'activity_type': '邮件', 'direction': 'inbound', 'activity_content': content}
        body.update(extra)
        response = self.client.post(f'/api/customers/{self.customer_id}/follow_history', json=body)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def _timeline(self):
        conn = sqlite3.connect(db.get_user_db_path('hamid'))
        conn.row_factory = sqlite3.Row
        try:
            return domain.customer_interactions(conn, self.customer_id)
        finally:
            conn.close()

    def _row(self, activity_id):
        return next(item for item in self._timeline() if item['id'] == activity_id)

    def _activity_id(self, saved):
        return saved.get('activity_id') or saved.get('id') or (saved.get('activity') or {}).get('id')

    def test_auto_detected_when_not_sent(self):
        saved = self._post('客户要样品，并反馈价格太高')
        row = self._row(self._activity_id(saved))
        self.assertEqual(row['deal_events'], ['quote', 'sample'])

    def test_human_choice_wins_including_empty(self):
        cleared = self._row(self._activity_id(self._post('客户反馈价格太高', deal_events=[])))
        self.assertEqual(cleared['deal_events'], [])
        added = self._row(self._activity_id(self._post('随便聊聊', deal_events=['pi', 'bogus'])))
        self.assertEqual(added['deal_events'], ['pi'])

    def test_saves_without_any_mark(self):
        row = self._row(self._activity_id(self._post('问候一下')))
        self.assertEqual(row['deal_events'], [])

    def test_no_ui_contract(self):
        """The mark is internal: forms never send it, and the API has no
        per-form detection endpoint. The server derives it on its own."""
        with open(ROOT / 'app' / 'static' / 'app.js', encoding='utf-8') as handle:
            script = handle.read()
        self.assertNotIn('deal_events', script)
        self.assertNotIn('这次涉及', script)
        self.assertNotEqual(self.client.post('/api/deal_events/detect', json={}).status_code, 200)

    def test_channel_label_unchanged(self):
        row = self._row(self._activity_id(self._post('客户要样品', deal_events=['sample'])))
        self.assertEqual(row['activity_type'], '邮件')

    def test_complete_task_accepts_marks(self):
        conn = sqlite3.connect(db.get_user_db_path('hamid'))
        try:
            reminder_id = conn.execute(
                "INSERT INTO reminders (customer_id, title, remind_date, is_done, reminder_type, created_at) VALUES (?,?,?,0,'follow_up',?)",
                (self.customer_id, '跟进', '2026-01-02', '2026-01-01')).lastrowid
            conn.commit()
        finally:
            conn.close()
        response = self.client.put(f'/api/reminders/{reminder_id}', json={
            'activity_content': '寄出样品', 'direction': 'outbound', 'deal_events': ['sample']})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        saved = response.get_json()
        self.assertEqual(self._row(saved['activity_id'])['deal_events'], ['sample'])

    def test_edit_can_change_marks(self):
        saved = self._post('客户要样品')
        activity_id = self._activity_id(saved)
        response = self.client.put(f'/api/follow-history/{activity_id}', json={
            'activity_type': '邮件', 'direction': 'inbound', 'content': '客户要样品，已报 PI',
            'result': '', 'next_plan': '', 'deal_events': ['pi', 'sample']})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(response.get_json()['deal_events'], ['sample', 'pi'])
        self.assertEqual(self._row(activity_id)['deal_events'], ['sample', 'pi'])

    def test_edit_without_marks_keeps_stored_ones(self):
        saved = self._post('客户要样品', deal_events=['sample'])
        activity_id = self._activity_id(saved)
        response = self.client.put(f'/api/follow-history/{activity_id}', json={
            'activity_type': '邮件', 'direction': 'inbound', 'content': '改了措辞', 'result': '', 'next_plan': ''})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(self._row(activity_id)['deal_events'], ['sample'])

    def test_follow_history_list_returns_lists(self):
        self._post('客户要样品')
        history = self.client.get(f'/api/customers/{self.customer_id}/follow_history').get_json()
        self.assertTrue(history)
        self.assertEqual(history[0]['deal_events'], ['sample'])

    def test_old_rows_read_as_empty(self):
        conn = sqlite3.connect(db.get_user_db_path('hamid'))
        try:
            conn.execute(
                "INSERT INTO follow_up_logs (customer_id, content, follow_date, activity_type, direction, source) VALUES (?,?,?,?,?,?)",
                (self.customer_id, '旧记录', '2026-01-01', 'follow_up', 'unknown', 'manual'))
            conn.commit()
        finally:
            conn.close()
        self.assertEqual([item['deal_events'] for item in self._timeline()], [[]])


if __name__ == '__main__':
    unittest.main()
