import importlib.util
import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db
from tests import pg_isolation


def load_app():
    spec = importlib.util.spec_from_file_location('trosa_email_panel_test', ROOT / 'app.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.app.config.update(TESTING=True)
    module.schedule_safety_backup = lambda *_args, **_kwargs: None
    return module


def dns_result(email, *, status='likely_deliverable', address_type='person',
               risk_flags=None, mx_host='mx.example.test', evidence=None):
    normalized = email.strip().casefold()
    result_status = 'valid' if status == 'likely_deliverable' else 'invalid'
    category = '可以尝试发送' if status == 'likely_deliverable' else '无法发送'
    return {
        'email': email.strip(),
        'normalized': normalized,
        'status': result_status,
        'category': category,
        'deliverability_status': status,
        'confidence': 'medium',
        'address_type': address_type,
        'risk_flags': risk_flags or [],
        'reasons': ['mock dns'],
        'reason': 'mock dns',
        'evidence': evidence or [{'type': 'local_check', 'outcome': 'passed', 'detail': '未发现明确无效证据'}],
        'mx': [{'priority': 10, 'host': mx_host}] if status == 'likely_deliverable' else [],
        'checked_at': '2026-12-16 12:00:00',
    }


class EmailVerificationPanelTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        pg_isolation.fresh_database()
        db.init_all_dbs()
        self.module = load_app()
        import email_verification
        self.email_verification = email_verification
        email_verification.reset_deep_probe_usage()
        self.client = self.module.app.test_client()
        self.client.post('/api/auth/login', json={'user': 'hamid'})

    def tearDown(self):
        import email_verification
        email_verification.reset_deep_probe_usage()
        db.cancel_safety_backup()
        db.set_db_user(None)
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

    def smtp_config(self, **overrides):
        config = {
            'smtp_probe_enabled': True,
            'smtp_helo_host': 'verifier.example.test',
            'smtp_mail_from': 'verify@verifier.example.test',
            'catchall_enabled': False,
            'catchall_secret': '',
        }
        config.update(overrides)
        return mock.patch.dict(self.module.EMAIL_VERIFICATION_CONFIG, config, clear=False)

    def db_conn(self):
        db.set_db_user('hamid')
        return db.get_db()

    def test_four_tier_plain_language_classification(self):
        from email_verification import panel_classification
        cases = [
            (dns_result('a@example.test'), 'possible', '域名可以收信'),
            ({**dns_result('a@example.test', address_type='free_provider'), 'evidence': []}, 'possible', '免费邮箱'),
            ({**dns_result('sales@example.test', address_type='role_account', risk_flags=['role_account']), 'evidence': []}, 'possible', '部门公共邮箱'),
            ({**dns_result('a@example.test'), 'deliverability_status': 'accepts_unknown_recipients'}, 'possible', 'catch-all'),
            ({**dns_result('a@example.test'), 'deliverability_status': 'policy_blocked'}, 'uncertain', '拒绝核验'),
            ({**dns_result('a@example.test'), 'deliverability_status': 'temporarily_unavailable'}, 'uncertain', '稍后'),
            ({**dns_result('a@example.test'), 'deliverability_status': 'invalid_mailbox'}, 'undeliverable', '不存在'),
            ({**dns_result('a@example.test'), 'deliverability_status': 'invalid_address'}, 'undeliverable', '格式'),
            ({**dns_result('a@example.test'), 'deliverability_status': 'invalid_domain'}, 'undeliverable', '域名'),
            ({**dns_result('a@example.test'), 'deliverability_status': 'domain_does_not_accept_mail'}, 'undeliverable', '不接收邮件'),
            ({**dns_result('a@example.test'), 'deliverability_status': 'likely_deliverable', 'confidence': 'high',
              'evidence': [{'type': 'smtp_rcpt', 'outcome': 'accepted', 'diagnostic_text': '250 ok'}]},
             'deliverable', '服务器确认'),
        ]
        for result, tier, phrase in cases:
            info = panel_classification(result)
            self.assertEqual(info['tier'], tier, (result, info))
            self.assertIn(phrase, info['reason'])

    def test_scan_runs_dns_only_never_queues_smtp_and_caches(self):
        calls = []

        def fake_verify(email):
            calls.append(email)
            return dns_result(email)

        with self.smtp_config(), mock.patch.object(self.module, '_verify_email_with_original_rules', side_effect=fake_verify):
            first = self.client.post('/api/emails/verify-panel/scan', json={
                'emails': ['A@One.test', 'b@two.test', 'a@one.test'],
            })
            self.assertEqual(first.status_code, 200, first.get_json())
            payload = first.get_json()
            self.assertEqual(len(payload['results']), 2)
            self.assertEqual(calls, ['A@One.test', 'b@two.test'])
            self.assertTrue(all(row['panel_label'] == '可能可发' for row in payload['results']))
            self.assertTrue(payload['smtp_configured'])
            conn = self.db_conn()
            try:
                self.assertEqual(conn.execute('SELECT COUNT(*) FROM email_verifications').fetchone()[0], 2)
                self.assertEqual(conn.execute('SELECT COUNT(*) FROM email_verification_jobs').fetchone()[0], 0)
            finally:
                conn.close()

            second = self.client.post('/api/emails/verify-panel/scan', json={'emails': ['a@one.test']})
            self.assertEqual(second.status_code, 200)
            self.assertEqual(calls, ['A@One.test', 'b@two.test'])

            forced = self.client.post('/api/emails/verify-panel/scan', json={'emails': ['a@one.test'], 'force': True})
            self.assertEqual(forced.status_code, 200)
            self.assertEqual(len(calls), 3)

    def test_scan_force_keeps_existing_smtp_conclusion(self):
        bad = dns_result('bad@example.test', mx_host='mx.example.test')
        with mock.patch.object(self.module, '_verify_email_with_original_rules', return_value=bad):
            self.client.post('/api/emails/verify-panel/scan', json={'emails': ['bad@example.test']})
        conn = self.db_conn()
        try:
            from email_verification import _save_email_verification
            smtp_bad = {**bad, 'deliverability_status': 'invalid_mailbox', 'confidence': 'high',
                        'evidence': [{'type': 'smtp_rcpt', 'outcome': 'invalid_mailbox',
                                      'diagnostic_text': '550 5.1.1 no such user'}]}
            _save_email_verification(conn.cursor(), smtp_bad)
            conn.commit()
        finally:
            conn.close()
        with mock.patch.object(self.module, '_verify_email_with_original_rules', return_value=bad):
            response = self.client.post('/api/emails/verify-panel/scan',
                                        json={'emails': ['bad@example.test'], 'force': True})
        self.assertEqual(response.status_code, 200)
        row = response.get_json()['results'][0]
        self.assertEqual(row['panel_tier'], 'undeliverable')
        self.assertEqual(row['panel_reason'], '服务器确认这个邮箱不存在')

    def test_scan_force_drops_temporary_smtp_failure_and_keeps_definitive(self):
        from email_verification import merge_saved_smtp_evidence, panel_classification
        fresh = dns_result('a@example.test')
        temp = {**fresh, 'deliverability_status': 'temporarily_unavailable',
                'evidence': [{'type': 'smtp_rcpt', 'outcome': 'temporarily_unavailable',
                              'diagnostic_text': '451 try later'}]}
        merged = merge_saved_smtp_evidence(fresh, temp)
        self.assertEqual(merged['deliverability_status'], 'likely_deliverable')
        accepted = {**fresh, 'deliverability_status': 'accepted',
                    'evidence': [{'type': 'smtp_rcpt', 'outcome': 'accepted',
                                  'diagnostic_text': '250 ok'}]}
        self.assertEqual(panel_classification(merge_saved_smtp_evidence(fresh, accepted))['tier'], 'deliverable')

    def test_free_provider_prefix_is_not_role_account(self):
        from email_verification import _verify_email_with_original_rules
        with mock.patch.object(self.email_verification, '_resolve_domain_addresses',
                               return_value=(['mx.gmail.com'], [])):
            result = _verify_email_with_original_rules('info@gmail.com')
        self.assertEqual(result['address_type'], 'free_provider')

    def test_deep_requires_smtp_configuration(self):
        response = self.client.post('/api/emails/verify-panel/deep', json={'emails': ['a@example.test']})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.get_json()['code'], 'smtp_not_configured')

    def test_deep_probes_one_representative_per_domain(self):
        probe_calls = []

        def fake_probe(email, mx_records):
            probe_calls.append(email)
            return {'outcome': 'accepted', 'smtp_code': '250', 'enhanced_status': '2.1.5',
                    'diagnostic_text': '250 accepted', 'remote_mta': 'mx.example.test'}

        with self.smtp_config(), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: dns_result(email)), \
                mock.patch.object(self.module.email_verifier, '_probe_mx', side_effect=fake_probe):
            response = self.client.post('/api/emails/verify-panel/deep', json={
                'emails': ['a@foo.test', 'b@foo.test'],
            })
            self.assertEqual(response.status_code, 200, response.get_json())
            payload = response.get_json()
            by_email = {row['email']: row for row in payload['results']}
            self.assertEqual(by_email['a@foo.test']['panel_tier'], 'deliverable')
            self.assertEqual(by_email['b@foo.test']['panel_tier'], 'possible')
            self.assertIn('同一域名已验证', by_email['b@foo.test']['panel_reason'])
            self.assertEqual(probe_calls, ['a@foo.test'])

            bar = self.client.post('/api/emails/verify-panel/deep', json={
                'emails': ['c@bar.test'],
            })
        self.assertEqual(bar.status_code, 200, bar.get_json())
        by_email = {row['email']: row for row in bar.get_json()['results']}
        self.assertEqual(by_email['c@bar.test']['panel_tier'], 'deliverable')
        self.assertEqual(sorted(probe_calls), ['a@foo.test', 'c@bar.test'])

        with self.smtp_config(), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: dns_result(email)), \
                mock.patch.object(self.module.email_verifier, '_probe_mx', side_effect=fake_probe):
            repeated = self.client.post('/api/emails/verify-panel/deep', json={
                'emails': ['a@foo.test', 'b@foo.test', 'c@bar.test'],
            })
        self.assertEqual(repeated.status_code, 200)
        self.assertEqual(len(probe_calls), 2)

    def test_deep_catchall_marks_domain_possible_and_uses_domain_cache(self):
        probe_calls = []

        def fake_probe(email, mx_records):
            probe_calls.append(email)
            return {'outcome': 'accepted', 'smtp_code': '250', 'enhanced_status': '2.1.5',
                    'diagnostic_text': '250 accepted', 'remote_mta': 'mx.example.test'}

        with self.smtp_config(catchall_enabled=True, catchall_secret='unit-test-secret'), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: dns_result(email)), \
                mock.patch.object(self.module.email_verifier, '_probe_mx', side_effect=fake_probe):
            response = self.client.post('/api/emails/verify-panel/deep', json={
                'emails': ['a@catch.test', 'b@catch.test'],
            })
        self.assertEqual(response.status_code, 200, response.get_json())
        rows = response.get_json()['results']
        self.assertTrue(all(row['panel_tier'] == 'possible' for row in rows))
        self.assertTrue(all('catch-all' in row['panel_reason'] for row in rows))
        self.assertEqual(len(probe_calls), 2)
        conn = self.db_conn()
        try:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM email_domain_probes').fetchone()[0], 1)
        finally:
            conn.close()

        with self.smtp_config(catchall_enabled=True, catchall_secret='unit-test-secret'), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: dns_result(email)), \
                mock.patch.object(self.module.email_verifier, '_probe_mx', side_effect=fake_probe):
            again = self.client.post('/api/emails/verify-panel/deep', json={
                'emails': ['a@catch.test', 'b@catch.test'],
            })
        self.assertEqual(again.status_code, 200)
        self.assertEqual(len(probe_calls), 2)

    def test_deep_policy_block_caches_for_same_domain(self):
        probe_calls = []

        def fake_probe(email, mx_records):
            probe_calls.append(email)
            return {'outcome': 'policy_blocked', 'smtp_code': '550', 'enhanced_status': '5.7.1',
                    'diagnostic_text': '550 5.7.1 blocked', 'remote_mta': 'mx.example.test'}

        with self.smtp_config(), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: dns_result(email)), \
                mock.patch.object(self.module.email_verifier, '_probe_mx', side_effect=fake_probe):
            response = self.client.post('/api/emails/verify-panel/deep', json={
                'emails': ['a@blocked.test', 'b@blocked.test'],
            })
        self.assertEqual(response.status_code, 200, response.get_json())
        rows = response.get_json()['results']
        self.assertTrue(all(row['panel_tier'] == 'uncertain' for row in rows))
        self.assertTrue(all('拒绝核验' in row['panel_reason'] for row in rows))
        self.assertEqual(len(probe_calls), 1)

        with self.smtp_config(), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: dns_result(email)), \
                mock.patch.object(self.module.email_verifier, '_probe_mx', side_effect=fake_probe):
            again = self.client.post('/api/emails/verify-panel/deep', json={
                'emails': ['a@blocked.test', 'b@blocked.test'],
            })
        self.assertEqual(again.status_code, 200)
        self.assertEqual(len(probe_calls), 1)

    def test_deep_rate_limited_per_member(self):
        with self.smtp_config(), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: dns_result(email)), \
                mock.patch.object(self.email_verification, 'DEEP_PROBE_DOMAIN_LIMIT', 0):
            self.email_verification.reset_deep_probe_usage()
            response = self.client.post('/api/emails/verify-panel/deep', json={'emails': ['a@limit.test']})
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.get_json()['code'], 'rate_limited')

    def test_deep_skips_free_provider_and_invalid(self):
        probe_calls = []
        results = {
            'a@gmail.com': dns_result('a@gmail.com', address_type='free_provider'),
            'bad@bad.test': dns_result('bad@bad.test', status='invalid_domain'),
        }
        with self.smtp_config(), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: results[email]), \
                mock.patch.object(self.module.email_verifier, '_probe_mx',
                                  side_effect=lambda email, mx: probe_calls.append(email) or {}):
            response = self.client.post('/api/emails/verify-panel/deep', json={
                'emails': ['a@gmail.com', 'bad@bad.test'],
            })
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(probe_calls, [])
        tiers = {row['email']: row['panel_tier'] for row in response.get_json()['results']}
        self.assertEqual(tiers, {'a@gmail.com': 'possible', 'bad@bad.test': 'undeliverable'})

    def test_contacts_endpoint_includes_verification_summary(self):
        conn = self.db_conn()
        try:
            conn.execute("INSERT INTO customers (name, company) VALUES (?, ?)", ('Buyer', 'Buyer Co'))
            customer_id = pg_isolation.last_id(conn, 'customers')
            conn.execute(
                "INSERT INTO contacts (customer_id, name, email, is_primary) VALUES (?, ?, ?, 1)",
                (customer_id, 'Ana', 'ana@contact.test'),
            )
            conn.commit()
            from email_verification import _save_email_verification
            _save_email_verification(conn.cursor(), {
                **dns_result('ana@contact.test', address_type='role_account', risk_flags=['role_account']),
                'checked_at': '2026-12-16 09:30:00', 'address_type': 'role_account',
            })
            conn.commit()
        finally:
            conn.close()
        response = self.client.get(f'/api/customers/{customer_id}/contacts')
        self.assertEqual(response.status_code, 200, response.get_json())
        contact = response.get_json()[0]
        self.assertEqual(contact['email_verification']['panel_label'], '可能可发')
        self.assertIn('部门公共邮箱', contact['email_verification']['panel_reason'])
        self.assertEqual(contact['email_verification']['checked_at'], '2026-12-16 09:30:00')

    def test_panel_does_not_log_email_or_audit_operation(self):
        with self.smtp_config(), \
                mock.patch.object(self.module, '_verify_email_with_original_rules',
                                  side_effect=lambda email: dns_result(email)), \
                mock.patch.object(self.module, 'logger') as logger_mock, \
                mock.patch.object(self.module, 'log_operation') as log_mock:
            response = self.client.post('/api/emails/verify-panel/scan', json={
                'emails': ['private-customer@secret.test'],
            })
        self.assertEqual(response.status_code, 200)
        for call in logger_mock.method_calls:
            self.assertNotIn('secret.test', repr(call))
        log_mock.assert_not_called()

    def test_cross_member_cache_is_not_shared(self):
        calls = []

        def fake_verify(email):
            calls.append(email)
            return dns_result(email)

        with mock.patch.object(self.module, '_verify_email_with_original_rules', side_effect=fake_verify):
            first = self.client.post('/api/emails/verify-panel/scan', json={'emails': ['other@member.test']})
            self.assertEqual(first.status_code, 200)
            other_client = self.module.app.test_client()
            other_client.post('/api/auth/login', json={'user': 'amy'})
            second = other_client.post('/api/emails/verify-panel/scan', json={'emails': ['other@member.test']})
        self.assertEqual(second.status_code, 200)
        self.assertEqual(len(calls), 2)
