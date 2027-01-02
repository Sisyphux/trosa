"""Acceptance tests for the local PostgreSQL rehearsal.

The normal unit-test suite skips this module when no explicitly configured
rehearsal DSN is present.  ``python3 tools/postgres_rehearsal.py test`` starts
the isolated server, creates a fresh database, loads the fixture, and runs the
same tests with real PostgreSQL and the production compatibility adapter.
"""

from __future__ import annotations

import os
from tools.postgres_rehearsal import rehearsal_port as _rehearsal_port
import uuid
import sys
import unittest
import base64
import importlib.util
import io
import json
from pathlib import Path
from unittest import mock
from urllib.parse import urlparse


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _dsn() -> str:
    if os.environ.get("TROSA_REHEARSAL") != "1":
        return ""
    return os.environ.get("TROSA_REHEARSAL_DATABASE_URL", "").strip()


def _loopback(dsn: str) -> bool:
    parsed = urlparse(dsn)
    expected_port = _rehearsal_port()
    expected_database = os.environ.get("TROSA_REHEARSAL_DB", "trosa_rehearsal")
    return (
        parsed.scheme in {"postgres", "postgresql"}
        and parsed.hostname in {"127.0.0.1", "localhost", "::1"}
        and (parsed.port or 5432) == expected_port
        and parsed.path.lstrip("/") == expected_database
    )



def _seed_inbox_reply(module, customer_id, content):
    """Create an open customer_reply Inbox item the way the retired paste route did."""
    import hashlib as _hashlib
    from datetime import datetime as _datetime
    module.set_db_user('hamid')
    now = _datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    dedupe_key = 'customer_reply:' + _hashlib.sha256(f'{customer_id}|{content}|{now}'.encode('utf-8')).hexdigest()
    conn = module.get_db()
    try:
        item_id = module._create_inbox_item(
            conn, item_type='customer_reply', customer_id=customer_id,
            title='客户回复待记录', content=content, dedupe_key=dedupe_key,
            status='open', created_at=now,
            **module._inbox_question_meta('customer_reply', dedupe_key, str(customer_id)),
        )
        conn.commit()
    finally:
        conn.close()
    return item_id

class PostgreSQLRehearsalAcceptanceTest(unittest.TestCase):
    """Run canonical Trosa writes and compatibility boundary checks in PG."""

    @classmethod
    def setUpClass(cls):
        dsn = _dsn()
        if not dsn:
            raise unittest.SkipTest(
                "set TROSA_REHEARSAL_DATABASE_URL or run tools/postgres_rehearsal.py test"
            )
        if not _loopback(dsn):
            raise unittest.SkipTest("PostgreSQL rehearsal tests only accept a loopback DSN")
        try:
            import psycopg

            with psycopg.connect(dsn) as connection:
                connection.execute("SELECT 1")
        except Exception as exc:  # pragma: no cover - depends on local service
            raise unittest.SkipTest(f"local PostgreSQL is unavailable: {exc}")

        os.environ["TRADE_OS_DATA_BACKEND"] = "postgres"
        os.environ["TRADE_OS_DATABASE_URL"] = dsn
        import db
        from tools.unified_postgres_migration import verify_schema

        db.init_postgres_store()
        contract = verify_schema(dsn)
        if not contract["ok"]:
            raise AssertionError(f"schema contract is incomplete: {contract}")
        cls.dsn = dsn

    _clone_counter = 0

    def setUp(self):
        import db
        from tools import postgres_rehearsal as rehearsal

        # Every test runs on its own clone of the migrated fixture database, so
        # rows, sequences and uniqueness checks never leak between tests.
        type(self)._clone_counter += 1
        self._clone = f"{rehearsal.DEFAULT_DATABASE}_c{os.getpid()}_{type(self)._clone_counter}"
        rehearsal.clone_database(self._clone)
        self._saved_env = {k: os.environ.get(k) for k in ("TRADE_OS_DATABASE_URL", "TROSA_REHEARSAL_ACTIVE_DB")}
        os.environ["TROSA_REHEARSAL_ACTIVE_DB"] = self._clone
        os.environ["TRADE_OS_DATABASE_URL"] = rehearsal._dsn(self._clone)
        db.set_db_user("hamid")
        self.connection = db.get_db()

    def tearDown(self):
        from tools import postgres_rehearsal as rehearsal
        try:
            self.connection.close()
        finally:
            import db

            db.set_db_user(None)
            for key, value in self._saved_env.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
            rehearsal.drop_clone(self._clone)

    @classmethod
    def _app_module(cls):
        """Load the Flask surface after the rehearsal backend is configured."""
        module = getattr(cls, "_loaded_app", None)
        if module is None:
            spec = importlib.util.spec_from_file_location(
                "trosa_postgres_rehearsal_app", ROOT / "app.py"
            )
            module = importlib.util.module_from_spec(spec)
            assert spec.loader is not None
            spec.loader.exec_module(module)
            module.app.config.update(TESTING=True)
            cls._loaded_app = module
        return module

    def _insert_sela_account(self, connection, *, name, domains=(), aliases=()):
        """Insert a Sela-owned account directly to exercise the database guard."""
        company_id = str(uuid.uuid4())
        account_id = str(uuid.uuid4())
        organization_id = connection.execute(
            'SELECT trosa.compat_org_id() AS organization_id').fetchone()['organization_id']
        owner_id = connection.execute(
            '''SELECT id FROM identity.users
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid' ''',
        ).fetchone()['id']
        normalized_name = connection.execute(
            'SELECT trosa.sela_company_name_key(?) AS name_key', (name,)).fetchone()['name_key']
        connection.execute(
            '''INSERT INTO core.companies
               (id, organization_id, canonical_name, normalized_name, website)
               VALUES (?, ?, ?, ?, '')''',
            (company_id, organization_id, name, normalized_name),
        )
        for domain in domains:
            connection.execute(
                '''INSERT INTO core.company_domains
                   (id, company_id, normalized_domain, is_primary, verification_status)
                   VALUES (?, ?, ?, false, 'verified')''',
                (str(uuid.uuid4()), company_id, domain),
            )
        for alias in aliases:
            alias_key = connection.execute(
                'SELECT trosa.sela_company_name_key(?) AS name_key', (alias,)).fetchone()['name_key']
            connection.execute(
                '''INSERT INTO core.company_aliases
                   (id, company_id, alias, normalized_alias, source, confidence)
                   VALUES (?, ?, ?, ?, 'rehearsal', 'confirmed')''',
                (str(uuid.uuid4()), company_id, alias, alias_key),
            )
        connection.execute(
            '''INSERT INTO trosa.accounts
               (id, organization_id, company_id, owner_user_id, legacy_payload)
               VALUES (?, ?, ?, ?, '{"import_source":"sela-v2","external_source":"sela"}'::jsonb)''',
            (account_id, organization_id, company_id, owner_id),
        )
        return account_id

    def test_duplicate_merge_respects_owner_with_colliding_legacy_ids(self):
        """Exercise the real merge against colliding owner IDs; roll back every write."""
        import db
        from tools import merge_customer_duplicate as merge

        self.connection.close()
        db.set_db_user('amy')
        self.connection = db.get_db()
        conn = self.connection
        accounts = {}
        try:
            for owner, customer_id in (('amy', 157), ('amy', 158), ('hamid', 157), ('hamid', 158)):
                company_id, account_id = str(uuid.uuid4()), str(uuid.uuid4())
                name = f'merge-owner-test-{owner}-{customer_id}'
                conn.execute(
                    '''INSERT INTO core.companies (id, organization_id, canonical_name, normalized_name)
                       VALUES (?, trosa.compat_org_id(), ?, ?)''', (company_id, name, name))
                conn.execute(
                    '''INSERT INTO trosa.accounts (id, organization_id, company_id, owner_user_id, display_name)
                       SELECT ?, trosa.compat_org_id(), ?, id, ? FROM identity.users
                        WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=?''',
                    (account_id, company_id, name, owner))
                conn.execute(
                    '''INSERT INTO trosa.account_legacy_refs
                       (organization_id, legacy_user_id, legacy_customer_id, account_id, source_db, legacy_payload)
                       VALUES (trosa.compat_org_id(), ?, ?, ?, ?, '{}'::jsonb)''',
                    (owner, customer_id, account_id, name))
                conn.execute(
                    '''INSERT INTO trosa.agent_prospect_profiles
                       (legacy_user_id, source_id, customer_id, contact_permission, suppression_reason, suppression_at)
                       VALUES (?, ?, ?, ?, ?, ?)''',
                    (owner, name, customer_id, 'do_not_contact' if owner == 'hamid' else 'allowed',
                     'Hamid original suppression' if owner == 'hamid' else '',
                     '2026-01-01' if owner == 'hamid' else ''))
                accounts[(owner, customer_id)] = account_id

            source, target = merge._customer(conn, 157), merge._customer(conn, 158)
            self.assertEqual(str(source['account_id']), accounts[('amy', 157)])
            self.assertEqual(str(target['account_id']), accounts[('amy', 158)])
            merge._validate_owner(conn, source, 'amy')
            with self.assertRaises(ValueError):
                merge._validate_owner(conn, source, 'hamid')
            with self.assertRaises(ValueError):
                merge._validate_owner(conn, {**source, 'account_id': accounts[('hamid', 157)]}, 'amy')

            # Simulate historical bad data that the current DB trigger prevents.
            conn.execute('SAVEPOINT shared_ref')
            conn.execute('ALTER TABLE trosa.account_legacy_refs DISABLE TRIGGER trosa_account_legacy_refs_owner_guard')
            conn.execute(
                '''INSERT INTO trosa.account_legacy_refs
                   (organization_id, legacy_user_id, legacy_customer_id, account_id, source_db)
                   VALUES (trosa.compat_org_id(), 'hamid', 159, ?, 'merge-shared-ref')''',
                (source['account_id'],))
            with self.assertRaises(ValueError):
                merge._validate_owner(conn, source, 'amy')
            conn.execute('ROLLBACK TO SAVEPOINT shared_ref')

            conn.execute('SAVEPOINT shared_company')
            conn.execute(
                '''INSERT INTO trosa.accounts (id, organization_id, company_id, owner_user_id)
                   SELECT ?, trosa.compat_org_id(), ?, id FROM identity.users
                    WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid' ''',
                (str(uuid.uuid4()), source['company_uuid']))
            with self.assertRaises(ValueError):
                merge._validate_owner(conn, source, 'amy')
            conn.execute('ROLLBACK TO SAVEPOINT shared_company')

            def profiles(owner):
                return [dict(row) for row in conn.execute(
                    '''SELECT * FROM trosa.agent_prospect_profiles
                        WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=?
                          AND customer_id IN (157, 158) ORDER BY customer_id''', (owner,)).fetchall()]

            before = profiles('hamid')
            self.assertEqual(len(before), 2)
            # Both branches: target profile exists, and only the other owner has one.
            for target_exists in (True, False):
                with self.subTest(target_profile_exists=target_exists):
                    conn.execute('SAVEPOINT merge_profiles')
                    if not target_exists:
                        conn.execute('''DELETE FROM trosa.agent_prospect_profiles
                                         WHERE organization_id=trosa.compat_org_id()
                                           AND legacy_user_id='amy' AND customer_id=158''')
                    merge._merge(conn, source, target, 'Amy merge suppression', 'amy')
                    amy = profiles('amy')
                    self.assertEqual(len(amy), 1)
                    self.assertEqual((amy[0]['customer_id'], amy[0]['contact_permission'], amy[0]['suppression_reason']),
                                     (158, 'do_not_contact', 'Amy merge suppression'))
                    self.assertEqual(profiles('hamid'), before)
                    conn.execute('ROLLBACK TO SAVEPOINT merge_profiles')
        finally:
            conn.rollback()

    def test_batch_customer_reads_preserve_results_with_constant_query_count(self):
        from trosa_domain import active_customers, customer_facts, customer_contacts, customer_tasks, customer_interactions

        ids = [row['id'] for row in active_customers(self.connection)]
        self.assertTrue(ids)
        ids = ids[:5] + [987654321]
        expected = {}
        for customer_id in ids:
            expected.update(customer_facts(self.connection, [customer_id]))
        with mock.patch.object(self.connection, 'execute', wraps=self.connection.execute) as execute:
            self.assertEqual(customer_facts(self.connection, ids), expected)
            self.assertEqual(execute.call_count, 2)
        for reader in (customer_contacts, customer_tasks, customer_interactions):
            batch = reader(self.connection, None, customer_ids=ids)
            for customer_id in ids:
                self.assertEqual([row for row in batch if row['customer_id'] == customer_id],
                                 reader(self.connection, customer_id))
        module = self._app_module()
        with mock.patch.object(self.connection, 'execute', wraps=self.connection.execute) as execute:
            module._customer_search_match_contexts(self.connection, ids, ['rehearsal'])
            # 6: the batch interaction read also carries the internal deal-event
            # marks, fetched with one statement for the whole id set (not one per
            # Customer), so the count still does not grow with the list.
            self.assertEqual(execute.call_count, 6)

    def test_deal_event_marks_round_trip_on_postgres(self):
        """The internal quote/sample/pi marks survive the canonical write and read.

        The read view carries no payload, so the marks are joined back by record
        id.  That join is PostgreSQL-specific (the placeholder and the jsonb
        operator must not collide), which is exactly what this rehearsal covers.
        """
        import trosa_domain

        customer_id = trosa_domain.create_customer(self.connection, values={
            'name': 'Deal Event Customer',
            'company': 'Deal Event Co',
        })
        self.connection.commit()
        detected = trosa_domain.record_external_interaction(
            self.connection, customer_id=customer_id, content='客户要样品，反馈价格太高',
            occurred_on='2026-08-11', direction='inbound', source='manual',
        )
        explicit = trosa_domain.record_external_interaction(
            self.connection, customer_id=customer_id, content='随便聊聊',
            occurred_on='2026-08-12', direction='inbound', source='manual',
            deal_events=['pi'],
        )
        self.connection.commit()

        rows = {row['id']: row for row in trosa_domain.customer_interactions(self.connection, customer_id)}
        self.assertEqual(rows[detected]['deal_events'], ['quote', 'sample'])
        self.assertEqual(rows[explicit]['deal_events'], ['pi'])
        # The marks never leak into the channel label.
        self.assertNotIn('sample', str(rows[detected]['activity_type']))
        # And an unrelated record reads as an empty list, not a missing key.
        plain = trosa_domain.record_external_interaction(
            self.connection, customer_id=customer_id, content='问候一下',
            occurred_on='2026-08-13', direction='inbound', source='manual',
        )
        self.connection.commit()
        rows = {row['id']: row for row in trosa_domain.customer_interactions(self.connection, customer_id)}
        self.assertEqual(rows[plain]['deal_events'], [])

    def test_sela_prospect_upsert_issues_the_same_statements_for_any_customer_count(self):
        """Matching a prospect must not read contacts once per Customer.

        The write path used to run one statement per active Customer
        (``_sela_match_customers`` and ``_sela_upsert_contact``), so a bulk sync
        was O(N^2).  The count of a brand-new prospect must be identical at two
        very different table sizes and stay small.
        """
        import postgres_compat

        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        run = uuid.uuid4().hex[:10]
        counted = []
        original = postgres_compat.CompatCursor.execute

        def counting(cursor, sql, params=None):
            counted.append(str(sql))
            return original(cursor, sql, params)

        def body(index, kind):
            sid = f'upsert-batch-{run}-{kind}-{index}'
            return {
                'source_id': sid, 'company': f'Upsert Batch {run} {kind} {index}',
                'website': f'https://{sid}.example/', 'country': 'US',
                'business_type': 'acrylic fabricator',
                'contact': {'name': f'Buyer {index}', 'email': f'buyer-{index}@{sid}.example'},
                'status': 'qualified', 'research_status': 'complete', 'confidence': 'high',
                'reason': 'rehearsal', 'source_urls': [f'https://{sid}.example/about'],
            }

        def probe(index, kind):
            with mock.patch.object(postgres_compat.CompatCursor, 'execute', counting):
                counted.clear()
                response = client.post(
                    '/api/integrations/sela/prospects',
                    json={'prospect': body(index, kind), 'idempotency_key': f'upsert-batch-{run}-{kind}-{index}'},
                )
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            self.assertEqual(response.get_json().get('status'), 'SYNCED')
            return len(counted)

        probe(-1, 'warm')  # first request on a fresh database pays one-time lazy setup
        small = probe(0, 'small')
        for index in range(1, 13):
            probe(index, 'grow')
        large = probe(99, 'large')
        self.assertEqual(small, large)
        # Creating the Customer aggregate is itself ~40 writes/reads; the bound
        # only guards against a per-Customer read coming back.
        self.assertLess(large, 60)

    def test_schema_contract_and_migration_ledger(self):
        import db
        from tools.unified_postgres_migration import SCHEMA_PATHS
        from tools.unified_postgres_migration import verify_schema

        result = verify_schema(os.environ['TRADE_OS_DATABASE_URL'])
        self.assertTrue(result["ok"], result)
        self.assertTrue(all(result["migrations"].values()), result["migrations"])
        # Keep the two startup/apply registries aligned with the migration
        # directory.  A new forward migration is not rehearsal-complete if
        # one runtime path silently omits it.
        migration_files = sorted(path.name for path in (ROOT / "migrations").glob("*.sql"))
        self.assertEqual(
            migration_files,
            sorted(Path(path).name for path in db._postgres_migration_paths()),
        )
        self.assertEqual(
            migration_files,
            sorted(Path(path).name for path in SCHEMA_PATHS),
        )
        self.assertEqual(result["data_integrity"], {
            "orphan_account_legacy_refs": 0,
            "orphan_contact_legacy_refs": 0,
        })

    def test_customer_timezone_inference_manual_and_reinference_in_postgres(self):
        """Timezone round-trips through the real PostgreSQL compat surface."""
        from trosa_domain import customer_record

        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        created = client.post('/api/customers', json={
            'name': 'Timezone Acceptance Customer',
            'company': 'Timezone Acceptance Co',
            'country': 'US',
            'level': 'C',
        })
        self.assertEqual(created.status_code, 201, created.get_json())
        customer_id = created.get_json()['id']

        detail = client.get(f'/api/customers/{customer_id}')
        self.assertEqual(detail.status_code, 200, detail.get_json())
        self.assertEqual(detail.get_json()['timezone'], 'America/New_York')
        self.assertEqual(detail.get_json()['timezone_source'], 'inferred')

        # A manual override is never replaced by country inference.
        manual = client.put(f'/api/customers/{customer_id}', json={'timezone': 'Europe/London'})
        self.assertEqual(manual.status_code, 200, manual.get_json())
        country_change = client.put(f'/api/customers/{customer_id}', json={'country': '德国'})
        self.assertEqual(country_change.status_code, 200, country_change.get_json())
        after = client.get(f'/api/customers/{customer_id}').get_json()
        self.assertEqual(after['timezone'], 'Europe/London')
        self.assertEqual(after['timezone_source'], 'manual')

        # An explicit empty value drops the manual override and re-infers.
        reset = client.put(f'/api/customers/{customer_id}', json={'timezone': ''})
        self.assertEqual(reset.status_code, 200, reset.get_json())
        self.assertEqual(client.get(f'/api/customers/{customer_id}').get_json()['timezone'], 'Europe/Berlin')

        # An illegal IANA name is rejected without changing the stored value.
        bad = client.put(f'/api/customers/{customer_id}', json={'timezone': 'Mars/Phobos'})
        self.assertEqual(bad.status_code, 400, bad.get_json())

        record = customer_record(self.connection, customer_id)
        self.assertEqual(record['timezone'], 'Europe/Berlin')
        self.assertEqual(record['timezone_source'], 'inferred')

    def test_canonical_customer_contact_interaction_task_inbox_and_state(self):
        import trosa_domain
        from tools.postgres_rehearsal import FIXTURE_KEY, load_fixture

        ids = load_fixture()
        customer_id = ids["customer_id"]
        contact_id = ids["contact_id"]
        interaction_id = ids["interaction_id"]
        task_id = ids["task_id"]
        inbox_id = ids["inbox_id"]

        record = trosa_domain.customer_record(self.connection, customer_id)
        self.assertIsNotNone(record)
        self.assertEqual(record["company"], "Rehearsal Acrylic Co")
        self.assertEqual(record["business_stage"], "成交")
        self.assertEqual(record["customer_judgment"], "fixture-qualified")
        self.assertEqual(record["last_interaction_on"], "2026-09-10")
        self.assertEqual(record["next_task_on"], "2026-09-12")

        contacts = trosa_domain.customer_contacts(self.connection, customer_id)
        self.assertTrue(any(item["id"] == contact_id and item["email"] == "buyer@rehearsal.example"
                            for item in contacts))

        interactions = trosa_domain.customer_interactions(self.connection, customer_id)
        interaction = next(item for item in interactions if item["id"] == interaction_id)
        self.assertEqual(interaction["kind"], "communication")
        self.assertEqual(interaction["direction"], "inbound")
        self.assertEqual(interaction["source"], "postgres-rehearsal")

        tasks = trosa_domain.customer_tasks(self.connection, customer_id)
        self.assertTrue(any(item["id"] == task_id and item["is_done"] == 0 for item in tasks))
        today = trosa_domain.today_tasks(self.connection, due_on_or_before="2026-09-12")
        self.assertTrue(any(item["id"] == task_id and item["customer_id"] == customer_id for item in today))

        facts = trosa_domain.customer_facts(self.connection, [customer_id])[customer_id]
        self.assertEqual(facts["contact_state"], "contacted")
        self.assertTrue(facts["has_contact"])
        self.assertEqual(facts["next_task_title"], "Send sample quotation")

        # Exercise the current canonical write paths, not just reads.
        trosa_domain.update_customer(
            self.connection,
            customer_id=customer_id,
            values={
                "name": "PostgreSQL Rehearsal Customer Updated",
                "company": "Rehearsal Acrylic Co Updated",
                "country": "US",
                "level": "B",
                "website": "https://rehearsal.example",
                "profile": "updated profile",
                "field": "acrylic sheet",
                "industry": "manufacturing",
                "company_size": "51-200",
                "annual_revenue": "2000000",
                "tags": "rehearsal,updated",
                "last_contact": "2026-09-11",
                "next_follow_up": "2026-09-13",
                "notes": "canonical update",
                "system_notes": "canonical system update",
                "import_source": "postgres-rehearsal",
                "manual_next_follow": True,
                "business_stage": "成交",
                "business_role": "终端",
                "customer_judgment": "approved",
            },
        )
        trosa_domain.update_contact(
            self.connection,
            contact_id=contact_id,
            values={
                "name": "Updated Rehearsal Buyer",
                "title": "Senior Purchasing Manager",
                "email": "buyer@rehearsal.example",
                "phone": "+1-555-0101",
                "preferred_channel": "email",
                "contact_type": "person",
                "is_primary": True,
                "notes": "updated contact",
            },
        )
        # A correction may be undone and later reapplied with another address.
        # Historic contact methods stay auditable, so a second correction must
        # receive a distinct canonical method id instead of colliding with the
        # first one for this contact.
        updated_contact = dict(trosa_domain.customer_contacts(self.connection, customer_id)[0])
        updated_contact["email"] = "buyer-second@rehearsal.example"
        trosa_domain.update_contact(
            self.connection, contact_id=contact_id, values=updated_contact,
        )
        self.assertEqual(
            trosa_domain.customer_contacts(self.connection, customer_id)[0]["email"],
            "buyer-second@rehearsal.example",
        )
        trosa_domain.update_interaction(
            self.connection,
            interaction_id=interaction_id,
            occurred_on="2026-09-11",
            activity_type="customer_reply",
            direction="inbound",
            content="Updated fixture reply",
            result="received",
            next_plan="send revised quotation",
        )
        trosa_domain.set_interaction_flag(
            self.connection, interaction_id=interaction_id, field="is_reported", value=True
        )
        trosa_domain.update_task(
            self.connection,
            task_id=task_id,
            title="Send revised quotation",
            content="Send the revised acrylic sheet quotation",
            reason="canonical update",
            due_on="2026-09-13",
            now="2026-09-11 10:00:00",
        )

        # The old view remains an adapter only: a compatibility write updates
        # canonical details, and must not create another Customer aggregate.
        before_accounts = self.connection.execute(
            "SELECT count(*) FROM trosa.accounts"
        ).fetchone()[0]
        before_details = self.connection.execute(
            "SELECT count(*) FROM trosa.customer_details"
        ).fetchone()[0]
        self.connection.execute(
            "UPDATE trade_os_compat.customers SET notes=?, system_notes=? WHERE id=?",
            ("compatibility note", "compatibility system note", customer_id),
        )
        detail = self.connection.execute(
            """SELECT d.notes, d.system_notes
                 FROM trosa.customer_details d
                 JOIN trosa.account_legacy_refs ref ON ref.account_id=d.account_id
                WHERE ref.legacy_user_id=? AND ref.legacy_customer_id=?""",
            ("hamid", customer_id),
        ).fetchone()
        self.assertEqual(detail["notes"], "compatibility note")
        self.assertEqual(detail["system_notes"], "compatibility system note")
        self.assertEqual(self.connection.execute("SELECT count(*) FROM trosa.accounts").fetchone()[0], before_accounts)
        self.assertEqual(self.connection.execute("SELECT count(*) FROM trosa.customer_details").fetchone()[0], before_details)

        compatibility_customer = self.connection.execute(
            "SELECT id, notes FROM trade_os_compat.customers WHERE id=?", (customer_id,)
        ).fetchone()
        self.assertEqual(compatibility_customer["notes"], "compatibility note")
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trade_os_compat.follow_up_logs WHERE customer_id=?",
                (customer_id,),
            ).fetchone()[0],
            1,
        )

        # Inbox and Task lifecycle actions still operate on canonical facts.
        trosa_domain.assign_inbox_customer(
            self.connection, inbox_item_id=inbox_id, customer_id=customer_id
        )
        trosa_domain.resolve_inbox_item(
            self.connection,
            inbox_item_id=inbox_id,
            resolved_at="2026-09-11",
            resolution_reason="accepted",
            resolution_note="fixture reviewed",
        )
        trosa_domain.complete_task(
            self.connection, task_id=task_id, completed_at="2026-09-11"
        )
        self.connection.commit()

        canonical = self.connection.execute(
            """SELECT a.display_name, a.priority_level, c.canonical_name,
                       d.notes, s.business_role, s.customer_judgment
                 FROM trosa.accounts a
                 JOIN core.companies c ON c.id=a.company_id
                 JOIN trosa.customer_details d ON d.account_id=a.id
                 JOIN trosa.account_legacy_refs ref ON ref.account_id=a.id
                 JOIN trosa.customer_states s
                   ON s.organization_id=ref.organization_id
                  AND s.legacy_user_id=ref.legacy_user_id
                  AND s.legacy_customer_id=ref.legacy_customer_id
                WHERE ref.legacy_user_id=? AND ref.legacy_customer_id=?""",
            ("hamid", customer_id),
        ).fetchone()
        self.assertEqual(canonical["display_name"], "PostgreSQL Rehearsal Customer Updated")
        self.assertEqual(canonical["priority_level"], "B")
        self.assertEqual(canonical["canonical_name"], "Rehearsal Acrylic Co Updated")
        self.assertEqual(canonical["notes"], "compatibility note")
        self.assertEqual(canonical["business_role"], "终端")
        self.assertEqual(canonical["customer_judgment"], "approved")

        self.assertEqual(
            self.connection.execute(
                "SELECT status FROM trosa.tasks task JOIN trosa.legacy_row_refs ref ON ref.target_id=task.id "
                "WHERE ref.table_name='reminders' AND ref.legacy_id=?", (task_id,)
            ).fetchone()[0],
            "done",
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT status FROM trosa.inbox_items item JOIN trosa.legacy_row_refs ref ON ref.target_id=item.id "
                "WHERE ref.table_name='inbox_items' AND ref.legacy_id=?", (inbox_id,)
            ).fetchone()[0],
            "resolved",
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT status FROM trade_os_compat.inbox_items WHERE id=?", (inbox_id,)
            ).fetchone()[0],
            "resolved",
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.account_legacy_refs "
                "WHERE legacy_payload->>'rehearsal_fixture'=?", (FIXTURE_KEY,)
            ).fetchone()[0],
            1,
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT jsonb_exists(legacy_payload, 'business_stage') OR "
                "jsonb_exists(legacy_payload, 'customer_judgment') "
                "FROM trosa.account_legacy_refs WHERE legacy_customer_id=?", (customer_id,)
            ).fetchone()[0],
            False,
        )

    def test_same_company_is_shared_but_ownership_stays_single(self):
        """Two users may share a canonical company; each account has one owner."""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        hamid_customer_id = ids['customer_id']
        hamid_account = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                  AND legacy_customer_id=?''', (hamid_customer_id,),
        ).fetchone()['account_id']
        company_id = self.connection.execute(
            'SELECT company_id FROM trosa.accounts WHERE id=?', (hamid_account,)).fetchone()[0]
        amy_customer_id = 900001
        amy_account = self.connection.execute(
            "SELECT trosa.compat_uuid(?)", ('owner-test:amy-account',)).fetchone()[0]
        amy_uid = self.connection.execute(
            "SELECT id FROM identity.users WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='amy'",
        ).fetchone()[0]
        try:
            self.connection.execute(
                '''INSERT INTO trosa.accounts (id, organization_id, company_id, owner_user_id, display_name)
                   VALUES (?, trosa.compat_org_id(), ?, ?, 'Amy original')''',
                (amy_account, company_id, amy_uid),
            )
            self.connection.execute(
                '''INSERT INTO trosa.account_legacy_refs
                       (organization_id, legacy_user_id, legacy_customer_id, account_id, source_db, legacy_payload)
                   VALUES (trosa.compat_org_id(), 'amy', ?, ?, 'owner-test-amy',
                           '{"name":"Amy original","company":"Amy Co","country":"CA","last_contact":"2026-01-01"}'::jsonb)''',
                (amy_customer_id, amy_account),
            )
            self.connection.commit()

            # One shared company, two accounts, one owner each.
            owner_rows = self.connection.execute(
                '''SELECT usr.legacy_user_id FROM trosa.accounts a
                    JOIN identity.users usr ON usr.id=a.owner_user_id
                   WHERE a.organization_id=trosa.compat_org_id() AND a.company_id=?''',
                (company_id,),
            ).fetchall()
            self.assertEqual({row['legacy_user_id'] for row in owner_rows}, {'hamid', 'amy'})

            trosa_domain.update_customer(self.connection, customer_id=hamid_customer_id, values={
                'name': 'Hamid changed', 'company': 'Hamid Co', 'country': 'US', 'level': 'A',
                'website': 'https://hamid.example', 'profile': 'hamid', 'field': 'hamid field',
                'industry': 'hamid industry', 'company_size': '51-200', 'annual_revenue': '20',
                'tags': 'hamid', 'status': 'Hamid status', 'notes': 'Hamid note',
                'system_notes': 'Hamid system', 'import_source': 'hamid', 'last_contact': '2026-02-01',
                'next_follow_up': '2026-02-02', 'manual_next_follow': True,
                'business_stage': '成交', 'business_role': '终端', 'customer_judgment': 'hamid judgment',
            })
            trosa_domain.set_customer_deleted(self.connection, customer_id=hamid_customer_id,
                                              deleted=True, changed_at='2026-02-04')
            self.connection.commit()

            db.set_db_user('amy')
            amy_connection = db.get_db()
            try:
                amy_record = trosa_domain.customer_record(amy_connection, amy_customer_id)
                self.assertIsNotNone(amy_record)
                self.assertEqual(amy_record['name'], 'Amy original')
                self.assertEqual(amy_record['company'], 'Amy Co')
                self.assertIsNotNone(trosa_domain.customer_record(amy_connection, amy_customer_id))
            finally:
                amy_connection.close()
                db.set_db_user('hamid')

            self.assertIsNone(trosa_domain.customer_record(self.connection, hamid_customer_id))
            trosa_domain.set_customer_deleted(self.connection, customer_id=hamid_customer_id, deleted=False)
            self.assertEqual(trosa_domain.customer_record(self.connection, hamid_customer_id)['name'], 'Hamid changed')
            self.connection.commit()
        finally:
            self.connection.execute('DELETE FROM trosa.customer_details WHERE account_id=?', (amy_account,))
            self.connection.execute('DELETE FROM trosa.account_legacy_refs WHERE account_id=?', (amy_account,))
            self.connection.execute('DELETE FROM trosa.accounts WHERE id=?', (amy_account,))
            self.connection.commit()

    def test_customer_history_binding_keeps_account_aliases_apart(self):
        """A bound fact must not fan out to a sibling alias of the same account."""
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        base_customer_id = ids['customer_id']
        account_id = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                  AND legacy_customer_id=?''', (base_customer_id,),
        ).fetchone()['account_id']
        alias_customer_id = 910001
        self.connection.execute(
            '''INSERT INTO trosa.account_legacy_refs
                   (organization_id, legacy_user_id, legacy_customer_id, account_id,
                    source_db, legacy_payload)
               VALUES (trosa.compat_org_id(), 'hamid', ?, ?, 'binding-test',
                       '{"name":"Historical alias","company":"Binding Alias Co"}'::jsonb)''',
            (alias_customer_id, account_id),
        )

        def ident(seed):
            return self.connection.execute("SELECT trosa.compat_uuid(?)", (seed,)).fetchone()[0]

        def bind(customer_id):
            payload = {'is_reported': True}
            if customer_id is not None:
                payload['customer_id'] = customer_id
            return json.dumps(payload)

        base_event = ident('binding-test:event:base')
        alias_event = ident('binding-test:event:alias')
        unbound_event = ident('binding-test:event:unbound')
        base_task = ident('binding-test:task:base')
        alias_task = ident('binding-test:task:alias')
        unbound_task = ident('binding-test:task:unbound')
        target_ids = [base_event, alias_event, unbound_event, base_task, alias_task, unbound_task]
        try:
            for target, content, customer_id in (
                (base_event, 'BASE BOUND', base_customer_id),
                (alias_event, 'ALIAS BOUND', alias_customer_id),
                (unbound_event, 'ALIAS UNBOUND', None),
            ):
                self.connection.execute(
                    '''INSERT INTO trosa.timeline_events
                           (id, account_id, event_type, direction, content, source_module,
                            source_reference, occurred_at, payload)
                       VALUES (?, ?, 'email', 'inbound', ?, 'binding-test', ?, trosa.compat_time('2026-08-01'), ?::jsonb)''',
                    (target, account_id, content, target, bind(customer_id)),
                )
            for idx, (target, content, customer_id) in enumerate((
                (base_task, 'BASE TASK', base_customer_id),
                (alias_task, 'ALIAS TASK', alias_customer_id),
                (unbound_task, 'UNBOUND TASK', None),
            )):
                self.connection.execute(
                    '''INSERT INTO trosa.tasks
                           (id, account_id, title, content, reason, due_at, status, task_type, legacy_payload)
                       VALUES (?, ?, ?, ?, 'binding test', trosa.compat_time(?), 'open',
                               'follow_up', ?::jsonb)''',
                    (target, account_id, content, content, '2026-09-%02d' % (2 + idx), bind(customer_id)),
                )
            for idx, target in enumerate((base_event, alias_event, unbound_event)):
                self.connection.execute(
                    '''INSERT INTO trosa.legacy_row_refs
                           (organization_id, legacy_user_id, table_name, legacy_id, target_id)
                       VALUES (trosa.compat_org_id(), 'hamid', 'follow_up_logs', ?, ?)''',
                    (950000 + idx, target),
                )
            for idx, target in enumerate((base_task, alias_task, unbound_task)):
                self.connection.execute(
                    '''INSERT INTO trosa.legacy_row_refs
                           (organization_id, legacy_user_id, table_name, legacy_id, target_id)
                       VALUES (trosa.compat_org_id(), 'hamid', 'reminders', ?, ?)''',
                    (960000 + idx, target),
                )
            self.connection.commit()

            base_interactions = {item['content'] for item in
                                 trosa_domain.customer_interactions(self.connection, base_customer_id)}
            self.assertIn('BASE BOUND', base_interactions)
            self.assertNotIn('ALIAS BOUND', base_interactions)
            self.assertNotIn('ALIAS UNBOUND', base_interactions)
            alias_interactions = {item['content'] for item in
                                  trosa_domain.customer_interactions(self.connection, alias_customer_id)}
            self.assertIn('ALIAS BOUND', alias_interactions)
            self.assertNotIn('BASE BOUND', alias_interactions)
            self.assertNotIn('ALIAS UNBOUND', alias_interactions)

            base_tasks = {item['title'] for item in
                          trosa_domain.customer_tasks(self.connection, base_customer_id)}
            self.assertIn('BASE TASK', base_tasks)
            self.assertNotIn('ALIAS TASK', base_tasks)
            self.assertNotIn('UNBOUND TASK', base_tasks)
            alias_tasks = {item['title'] for item in
                           trosa_domain.customer_tasks(self.connection, alias_customer_id)}
            self.assertIn('ALIAS TASK', alias_tasks)
            self.assertNotIn('BASE TASK', alias_tasks)
            self.assertNotIn('UNBOUND TASK', alias_tasks)
        finally:
            marks = ','.join('?' for _ in target_ids)
            self.connection.execute(f'DELETE FROM trosa.legacy_row_refs WHERE target_id IN ({marks})', target_ids)
            self.connection.execute(f'DELETE FROM trosa.timeline_events WHERE id IN ({marks})', target_ids)
            self.connection.execute(f'DELETE FROM trosa.tasks WHERE id IN ({marks})', target_ids)
            self.connection.execute(
                '''DELETE FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                      AND legacy_customer_id=?''', (alias_customer_id,))
            self.connection.commit()

    def test_timeline_identity_does_not_collide_across_customers_or_users(self):
        """A shared source reference or per-user legacy id must not share one UUID."""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        first_customer = ids['customer_id']
        second_customer = trosa_domain.create_customer(self.connection, values={
            'name': 'Second Identity Customer',
            'company': 'Second Identity Co',
            'website': 'https://second-identity.example',
        })
        self.connection.commit()

        first = trosa_domain.record_external_interaction(
            self.connection, customer_id=first_customer, content='FIRST SAME REF',
            occurred_on='2026-08-10', direction='inbound', source='gmail',
            source_reference='shared-message-id',
        )
        second = trosa_domain.record_external_interaction(
            self.connection, customer_id=second_customer, content='SECOND SAME REF',
            occurred_on='2026-08-10', direction='inbound', source='gmail',
            source_reference='shared-message-id',
        )
        # Replaying the same natural fact stays idempotent for its own customer.
        self.assertEqual(first, trosa_domain.record_external_interaction(
            self.connection, customer_id=first_customer, content='FIRST SAME REF',
            occurred_on='2026-08-10', direction='inbound', source='gmail',
            source_reference='shared-message-id',
        ))
        self.assertNotEqual(first, second)
        self.connection.commit()

        ref_rows = {
            row['legacy_customer_id']: row['account_id']
            for row in self.connection.execute(
                '''SELECT legacy_customer_id, account_id FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                      AND legacy_customer_id IN (?, ?)''', (first_customer, second_customer),
            ).fetchall()
        }
        first_account = ref_rows[first_customer]
        second_account = ref_rows[second_customer]

        def target_for(legacy_id):
            return self.connection.execute(
                '''SELECT target_id FROM trosa.legacy_row_refs
                    WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                      AND table_name='follow_up_logs' AND legacy_id=?''', (legacy_id,),
            ).fetchone()['target_id']

        first_target, second_target = target_for(first), target_for(second)
        self.assertNotEqual(first_target, second_target)
        # The canonical identity is derived from organization, user, account,
        # source and reference -- not source reference alone.
        expected_first = self.connection.execute(
            '''SELECT trosa.compat_uuid('interaction:' || trosa.compat_org_id()::text || ':hamid:'
                   || ?::text || ':gmail:shared-message-id')''', (str(first_account),),
        ).fetchone()[0]
        self.assertEqual(first_target, expected_first)

        first_items = {item['content'] for item in trosa_domain.customer_interactions(self.connection, first_customer)}
        self.assertIn('FIRST SAME REF', first_items)
        self.assertNotIn('SECOND SAME REF', first_items)
        second_items = {item['content'] for item in trosa_domain.customer_interactions(self.connection, second_customer)}
        self.assertIn('SECOND SAME REF', second_items)
        self.assertNotIn('FIRST SAME REF', second_items)

        # Two users whose per-user legacy id sequence both produce the same
        # integer must still get distinct canonical events.
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            amy_customer = trosa_domain.create_customer(amy_connection, values={
                'name': 'Amy Identity Customer',
                'company': 'Amy Identity Co',
                'website': 'https://amy-identity.example',
            })
            amy_legacy = trosa_domain.record_external_interaction(
                amy_connection, customer_id=amy_customer, content='AMY MANUAL',
                occurred_on='2026-08-10', direction='outbound', source='manual',
            )
            amy_connection.commit()
            amy_target = amy_connection.execute(
                '''SELECT target_id FROM trosa.legacy_row_refs
                    WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='amy'
                      AND table_name='follow_up_logs' AND legacy_id=?''', (amy_legacy,),
            ).fetchone()['target_id']
            amy_items = {item['content'] for item in trosa_domain.customer_interactions(amy_connection, amy_customer)}
            self.assertIn('AMY MANUAL', amy_items)
        finally:
            amy_connection.close()
            db.set_db_user('hamid')
        self.assertNotIn(amy_target, {first_target, second_target})

        # Direct database guard: a second event for the same natural identity
        # must be rejected instead of silently dropped.
        duplicate_id = self.connection.execute(
            "SELECT trosa.compat_uuid(?)", ('r2-duplicate',)
        ).fetchone()[0]
        with self.assertRaises(Exception):
            self.connection.execute(
                '''INSERT INTO trosa.timeline_events
                       (id, account_id, event_type, direction, content, source_module,
                        source_reference, occurred_at, payload)
                   VALUES (?, ?, 'email', 'inbound', 'DUPLICATE', 'gmail',
                           'shared-message-id', trosa.compat_time('2026-08-11'), '{}'::jsonb)''',
                (duplicate_id, first_account),
            )
        self.connection.rollback()

    def test_single_active_owner_and_explicit_transfer(self):
        """A Customer has one owner; transfer moves it explicitly."""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        customer_id = trosa_domain.create_customer(self.connection, values={
            'name': 'Single Owner Customer',
            'company': 'Single Owner Co',
            'website': 'https://single-owner.example',
        })
        self.connection.commit()
        owner = self.connection.execute(
            '''SELECT usr.legacy_user_id FROM trosa.account_legacy_refs ar
                JOIN trosa.accounts a ON a.id=ar.account_id
                JOIN identity.users usr ON usr.id=a.owner_user_id
               WHERE ar.organization_id=trosa.compat_org_id() AND ar.legacy_user_id='hamid'
                 AND ar.legacy_customer_id=?''', (customer_id,),
        ).fetchone()['legacy_user_id']
        self.assertEqual(owner, 'hamid')

        # A reference for a different user is rejected by the database.
        with self.assertRaises(Exception):
            self.connection.execute(
                '''INSERT INTO trosa.account_legacy_refs
                       (organization_id, legacy_user_id, legacy_customer_id, account_id, source_db)
                   SELECT organization_id, 'amy', 931001, account_id, 'guard-probe'
                     FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                      AND legacy_customer_id=?''', (customer_id,),
            )
        self.connection.rollback()

        moved = trosa_domain.transfer_customer(self.connection, customer_id=customer_id, to_user='amy')
        self.connection.commit()
        self.assertEqual(
            self.connection.execute(
                '''SELECT usr.legacy_user_id FROM trosa.account_legacy_refs ar
                    JOIN trosa.accounts a ON a.id=ar.account_id
                    JOIN identity.users usr ON usr.id=a.owner_user_id
                   WHERE ar.organization_id=trosa.compat_org_id() AND ar.legacy_user_id='amy'
                     AND ar.legacy_customer_id=?''', (moved,),
            ).fetchone()['legacy_user_id'],
            'amy',
        )
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            self.assertIsNotNone(trosa_domain.customer_record(amy_connection, moved))
        finally:
            amy_connection.close()
            db.set_db_user('hamid')
        self.assertIsNone(trosa_domain.customer_record(self.connection, customer_id))

    def test_transfer_moves_attachments_to_the_new_owner(self):
        """After a transfer the new owner can address the file; the old owner cannot."""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        customer_id = trosa_domain.create_customer(self.connection, values={
            'name': 'Attachment Transfer Customer',
            'company': 'Attachment Transfer Co',
            'website': 'https://attachment-transfer.example',
        })
        file_id = module._create_modern_file(
            self.connection, customer_id=customer_id, original_name='quote.pdf',
            stored_name='quote.pdf', file_path=f'uploads/customer_files/{customer_id}/quote.pdf',
            file_size=12, mime_type='application/pdf', category='quote',
            sha256='0' * 64, uploaded_by='hamid', created_at='2026-10-03 10:00:00',
        )
        self.connection.commit()
        before = module._modern_file_rows(self.connection, customer_id)
        self.assertEqual([row['id'] for row in before], [file_id])

        moved = trosa_domain.transfer_customer(self.connection, customer_id=customer_id, to_user='amy')
        self.connection.commit()

        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            rows = module._modern_file_rows(amy_connection, moved)
            self.assertEqual(len(rows), 1, rows)
            self.assertIsNotNone(rows[0]['id'], 'the new owner must be able to address the attachment')
            self.assertEqual(rows[0]['original_name'], 'quote.pdf')
            by_id = module._modern_file_rows(amy_connection, moved, file_id=rows[0]['id'])
            self.assertEqual(len(by_id), 1, 'preview/download/delete resolve the file by its integer id')
        finally:
            amy_connection.close()
            db.set_db_user('hamid')
        leftover = self.connection.execute(
            '''SELECT count(*) FROM trade_os_compat.customer_file_rows
                WHERE legacy_user_id='hamid' AND customer_id=?''', (customer_id,),
        ).fetchone()[0]
        self.assertEqual(leftover, 0, 'the previous owner keeps no attachment row for the transferred customer')

        # Moving the attachment away freed the previous owner's highest legacy id.
        # Their next upload must not derive the object id of the moved file.
        other_customer = trosa_domain.create_customer(self.connection, values={
            'name': 'Attachment After Transfer Customer',
            'company': 'Attachment After Transfer Co',
            'website': 'https://attachment-after-transfer.example',
        })
        next_file = module._create_modern_file(
            self.connection, customer_id=other_customer, original_name='next.pdf',
            stored_name='next.pdf', file_path=f'uploads/customer_files/{other_customer}/next.pdf',
            file_size=3, mime_type='application/pdf', category='quote',
            sha256='2' * 64, uploaded_by='hamid', created_at='2026-10-03 11:00:00',
        )
        self.connection.commit()
        self.assertEqual([row['id'] for row in module._modern_file_rows(self.connection, other_customer)], [next_file])
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            still = module._modern_file_rows(amy_connection, moved)
            self.assertEqual([row['original_name'] for row in still], ['quote.pdf'],
                             'the transferred attachment is untouched by the previous owner uploading again')
        finally:
            amy_connection.close()
            db.set_db_user('hamid')

    def test_admin_can_transfer_a_disabled_members_customer(self):
        """管理员可为已停用成员代办转交；普通成员不能指定别人为原负责人。"""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        module.schedule_safety_backup = lambda *_args, **_kwargs: None
        module.refresh_users_registry()
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            customer_id = trosa_domain.create_customer(amy_connection, values={
                'name': 'Admin Handover Customer',
                'company': 'Admin Handover Co ' + uuid.uuid4().hex[:8],
                'website': 'https://admin-handover.example',
            })
            stop_source = 'admin-stop-' + uuid.uuid4().hex[:8]
            amy_connection.execute(
                "INSERT INTO trosa.agent_prospect_profiles "
                "(organization_id, legacy_user_id, source, source_id, customer_id, "
                "contact_permission, suppression_reason) "
                "VALUES (trosa.compat_org_id(), 'amy', 'sela', ?, ?, 'do_not_contact', "
                "'客户明确要求停止联系')",
                (stop_source, customer_id))
            amy_connection.commit()
        finally:
            amy_connection.close()
            db.set_db_user('hamid')
        db.set_db_user('kelley')
        kelley_connection = db.get_db()
        try:
            kelley_customer_id = trosa_domain.create_customer(kelley_connection, values={
                'name': 'Kelley Owned Customer',
                'company': 'Kelley Owned Co ' + uuid.uuid4().hex[:8],
                'website': 'https://kelley-owned.example',
            })
            kelley_connection.commit()
        finally:
            kelley_connection.close()
            db.set_db_user('hamid')
        # 原成员已停用：管理员仍能列出并代办转交。
        self.connection.execute(
            "UPDATE identity.users SET active=false, status='inactive' WHERE legacy_user_id='amy'")
        self.connection.commit()

        kelley = module.app.test_client()
        self.assertEqual(kelley.post('/api/auth/login', json={'user': 'kelley'}).status_code, 200)
        self.assertEqual(kelley.get('/api/admin/members/amy/customers').status_code, 403)
        self.assertEqual(
            kelley.post(f'/api/customers/{customer_id}/transfer',
                        json={'from_user': 'amy', 'to_user': 'kelley'}).status_code, 403)

        admin = module.app.test_client()
        self.assertEqual(admin.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        listed = admin.get('/api/admin/members/amy/customers')
        self.assertEqual(listed.status_code, 200, listed.get_data(as_text=True))
        listed_customers = listed.get_json()['customers']
        listed_names = [row['name'] for row in listed_customers]
        self.assertEqual(listed_names, ['Admin Handover Customer'])
        listed_account_id = listed_customers[0].get('account_id')
        self.assertTrue(listed_account_id, '管理员客户列表必须返回稳定 account_id')
        self.assertNotIn('Kelley Owned Customer', listed_names,
                         '管理员看某成员客户时只应看到该成员自己的客户')
        self.assertGreater(int(kelley_customer_id), 0)
        self.assertNotEqual(
            admin.get('/api/admin/members/nobody/customers').status_code, 200)
        self.assertEqual(
            admin.post(f'/api/customers/{customer_id}/transfer',
                       json={'from_user': 'amy', 'to_user': 'nobody'}).status_code, 400)
        self.assertEqual(
            admin.post(f'/api/customers/{customer_id}/transfer',
                       json={'from_user': 'amy', 'to_user': 'amy'}).status_code, 400)
        module.USERS['kelley']['active'] = False
        try:
            self.assertEqual(
                admin.post(f'/api/customers/{customer_id}/transfer',
                           json={'from_user': 'amy', 'to_user': 'kelley'}).status_code, 400,
                '目标成员停用后不能再把客户转给他')
        finally:
            module.USERS['kelley']['active'] = True

        missing_identity = admin.post(
            f'/api/customers/{customer_id}/transfer',
            json={'from_user': 'amy', 'to_user': 'kelley'})
        self.assertEqual(missing_identity.status_code, 400,
                         missing_identity.get_data(as_text=True))
        self.assertIn('客户身份标识', missing_identity.get_json().get('error', ''))

        moved = admin.post(f'/api/customers/{customer_id}/transfer',
                           json={'from_user': 'amy', 'to_user': 'kelley',
                                 'expected_account_id': listed_account_id})
        self.assertEqual(moved.status_code, 200, moved.get_data(as_text=True))
        new_customer_id = int(moved.get_json()['customer_id'])
        owner = self.connection.execute(
            '''SELECT 1 FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='kelley' AND legacy_customer_id=?''',
            (new_customer_id,)).fetchone()
        self.assertIsNotNone(owner)
        gone = self.connection.execute(
            '''SELECT 1 FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='amy' AND legacy_customer_id=?''',
            (customer_id,)).fetchone()
        self.assertIsNone(gone)
        # The stop-contact profile follows the customer even when an admin
        # performs the transfer on the original member's behalf.
        moved_profile = self.connection.execute(
            '''SELECT legacy_user_id, customer_id, contact_permission
                 FROM trosa.agent_prospect_profiles
                WHERE organization_id=trosa.compat_org_id()
                  AND source='sela' AND source_id=?''',
            (stop_source,)).fetchone()
        self.assertEqual(
            (moved_profile['legacy_user_id'], int(moved_profile['customer_id']),
             moved_profile['contact_permission']),
            ('kelley', new_customer_id, 'do_not_contact'))

    def _transfer_profile_customer(self, member, *, name, company, source_id=None,
                                   permission='allowed', tag='', outreach=False):
        import db
        import trosa_domain

        db.set_db_user(member)
        conn = db.get_db()
        try:
            cid = trosa_domain.create_customer(conn, values={
                'name': name, 'company': company, 'country': 'US', 'website': ''})
            account = str(conn.execute(
                '''SELECT account_id FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id=? AND legacy_customer_id=?''', (member, cid)).fetchone()[0])
            if source_id:
                conn.execute(
                    "INSERT INTO trosa.agent_prospect_profiles "
                    "(organization_id, legacy_user_id, source, source_id, customer_id, research_json, "
                    "legal_name_key, registration_key, address_key, transport_json, contact_permission, "
                    "suppression_reason, suppression_at) "
                    "VALUES (trosa.compat_org_id(), ?, 'sela', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (member, source_id, cid, json.dumps({'company': tag, 'note': tag + ' research'}),
                     f'LEGAL-{tag}', f'REG-{tag}', f'ADDR-{tag}', json.dumps({'channel': tag}), permission,
                     f'{tag} stop reason' if permission == 'do_not_contact' else '',
                     '2026-12-01 10:00:00' if permission == 'do_not_contact' else ''))
            if outreach:
                conn.execute(
                    'INSERT INTO trosa.outreach_messages '
                    '(id, account_id, subject, body, sent_at, reply_status, legacy_payload) '
                    "VALUES (gen_random_uuid(), ?, '报价', '正文', now(), 'replied', ?::jsonb)",
                    (account, json.dumps({'external_source': 'sela', 'external_id': source_id})))
            conn.commit()
            return cid, account
        finally:
            conn.close()
            db.set_db_user('hamid')

    def _transfer_snapshot_for(self, source_id, account_ids):
        snapshot = {
            'profiles': [dict(row) for row in self.connection.execute(
                'SELECT * FROM trosa.agent_prospect_profiles '
                'WHERE organization_id=trosa.compat_org_id() AND source=? AND source_id=? '
                'ORDER BY legacy_user_id, id', ('sela', source_id)).fetchall()],
            'accounts': [],
            'refs': [],
        }
        for account_id in sorted(account_ids):
            snapshot['accounts'].append(dict(self.connection.execute(
                'SELECT id, owner_user_id, company_id, display_name, deleted_at, updated_at '
                'FROM trosa.accounts WHERE id=?', (account_id,)).fetchone()))
            snapshot['refs'].extend(dict(row) for row in self.connection.execute(
                'SELECT organization_id, legacy_user_id, legacy_customer_id, account_id, source_db, '
                'legacy_payload FROM trosa.account_legacy_refs WHERE account_id=? '
                'ORDER BY legacy_user_id, legacy_customer_id', (account_id,)).fetchall())
        return snapshot

    def _login_client(self, module, user):
        client = module.app.test_client()
        response = client.post('/api/auth/login', json={'user': user})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return client

    def test_transfer_conflict_http_keeps_both_profiles_and_does_not_leak(self):
        import db
        import trosa_domain

        module = self._app_module()
        module.schedule_safety_backup = lambda *_args, **_kwargs: None
        module.refresh_users_registry()
        source_id = 'conflict-' + uuid.uuid4().hex[:8]
        target_cid, target_account = self._transfer_profile_customer(
            'amy', name='Company B Contact', company='公司B 私密客户 ' + uuid.uuid4().hex[:6],
            source_id=source_id, permission='do_not_contact', tag='B', outreach=True)
        source_cid, source_account = self._transfer_profile_customer(
            'hamid', name='Company A Contact', company='公司A 私密客户 ' + uuid.uuid4().hex[:6],
            source_id=source_id, permission='do_not_contact', tag='A', outreach=True)
        before = self._transfer_snapshot_for(source_id, [source_account, target_account])

        hamid = self._login_client(module, 'hamid')
        conflict = hamid.post(f'/api/customers/{source_cid}/transfer',
                              json={'to_user': 'amy', 'expected_account_id': source_account})
        self.assertEqual(conflict.status_code, 409, conflict.get_data(as_text=True))
        body = json.dumps(conflict.get_json(), ensure_ascii=False)
        self.assertIn('冲突', body)
        self.assertIn('人工核对', body)
        for private in ('公司B 私密客户', 'B research', 'LEGAL-B', 'REG-B', 'ADDR-B',
                        'B stop reason', '{"channel": "B"}'):
            self.assertNotIn(private, body)
        self.assertEqual(self._transfer_snapshot_for(source_id, [source_account, target_account]), before)
        repeat = hamid.post(f'/api/customers/{source_cid}/transfer',
                            json={'to_user': 'amy', 'expected_account_id': source_account})
        self.assertEqual((repeat.status_code, repeat.get_json()), (409, conflict.get_json()))
        self.assertEqual(self._transfer_snapshot_for(source_id, [source_account, target_account]), before)

        # Admin proxy on behalf of amy transferring her customer to hamid: hamid
        # already owns the same source id, so this is the same identity conflict.
        admin = self._login_client(module, 'hamid')
        proxy_conflict = admin.post(f'/api/customers/{target_cid}/transfer',
                                    json={'from_user': 'amy', 'to_user': 'hamid',
                                          'expected_account_id': target_account})
        self.assertEqual(proxy_conflict.status_code, 409, proxy_conflict.get_data(as_text=True))
        proxy_body = json.dumps(proxy_conflict.get_json(), ensure_ascii=False)
        self.assertIn('冲突', proxy_body)
        for private in ('公司A 私密客户', 'A research', 'LEGAL-A', 'REG-A', 'ADDR-A', 'A stop reason'):
            self.assertNotIn(private, proxy_body)
        self.assertEqual(self._transfer_snapshot_for(source_id, [source_account, target_account]), before)

        kelley = self._login_client(module, 'kelley')
        denied = kelley.post(f'/api/customers/{target_cid}/transfer',
                             json={'from_user': 'amy', 'to_user': 'kelley'})
        self.assertEqual(denied.status_code, 403, denied.get_data(as_text=True))
        not_owned = kelley.post(f'/api/customers/{target_cid}/transfer', json={'to_user': 'hamid'})
        self.assertEqual(not_owned.status_code, 404, not_owned.get_data(as_text=True))
        self.assertEqual(self._transfer_snapshot_for(source_id, [source_account, target_account]), before)

    def test_transfer_conflict_resolved_retry_idempotent_and_old_id_reuse(self):
        import db
        import trosa_domain

        module = self._app_module()
        module.schedule_safety_backup = lambda *_args, **_kwargs: None
        module.refresh_users_registry()
        source_id = 'resolve-' + uuid.uuid4().hex[:8]
        target_cid, target_account = self._transfer_profile_customer(
            'amy', name='Amy Target', company='艾米目标公司 ' + uuid.uuid4().hex[:6],
            source_id=source_id, permission='allowed', tag='B')
        source_cid, source_account = self._transfer_profile_customer(
            'hamid', name='Company A Contact', company='公司A 转交公司 ' + uuid.uuid4().hex[:6],
            source_id=source_id, permission='do_not_contact', tag='A')
        before = self._transfer_snapshot_for(source_id, [source_account, target_account])

        hamid = self._login_client(module, 'hamid')
        key = '005a-resolve-retry-1'
        conflict = hamid.post(f'/api/customers/{source_cid}/transfer',
                              json={'to_user': 'amy', 'idempotency_key': key,
                                    'expected_account_id': source_account})
        self.assertEqual(conflict.status_code, 409, conflict.get_data(as_text=True))
        self.assertEqual(self._transfer_snapshot_for(source_id, [source_account, target_account]), before)

        # Isolated sample: a human removes the duplicate target profile, then retries.
        db.set_db_user('amy')
        aconn = db.get_db()
        try:
            aconn.execute(
                'DELETE FROM trosa.agent_prospect_profiles '
                'WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=? AND source_id=?',
                ('amy', source_id))
            aconn.commit()
        finally:
            aconn.close()
            db.set_db_user('hamid')

        moved = hamid.post(f'/api/customers/{source_cid}/transfer',
                           json={'to_user': 'amy', 'idempotency_key': key,
                                 'expected_account_id': source_account})
        self.assertEqual(moved.status_code, 200, moved.get_data(as_text=True))
        new_cid = int(moved.get_json()['customer_id'])
        self.assertEqual(str(self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='amy' AND legacy_customer_id=?''', (new_cid,)).fetchone()['account_id']),
            source_account)
        self.assertIsNone(self.connection.execute(
            '''SELECT 1 FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='hamid' AND legacy_customer_id=?''', (source_cid,)).fetchone())
        moved_profile = dict(self.connection.execute(
            'SELECT * FROM trosa.agent_prospect_profiles '
            'WHERE organization_id=trosa.compat_org_id() AND source_id=?', (source_id,)).fetchone())
        self.assertEqual((moved_profile['legacy_user_id'], moved_profile['customer_id'],
                          moved_profile['contact_permission'], moved_profile['research_json'],
                          moved_profile['legal_name_key'], moved_profile['transport_json']),
                         ('amy', new_cid, 'do_not_contact', '{"company": "A", "note": "A research"}',
                          'LEGAL-A', '{"channel": "A"}'))

        # Lost receipt retry: same key replays the original response, no second move.
        replay = hamid.post(f'/api/customers/{source_cid}/transfer',
                            json={'to_user': 'amy', 'idempotency_key': key,
                                  'expected_account_id': source_account})
        self.assertEqual((replay.status_code, replay.get_json()), (200, moved.get_json()))
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.agent_prospect_profiles '
            'WHERE organization_id=trosa.compat_org_id() AND source_id=?', (source_id,)).fetchone()[0], 1)
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.account_legacy_refs '
            'WHERE organization_id=trosa.compat_org_id() AND account_id=?', (source_account,)).fetchone()[0], 1)

        # Old customer id reused by a brand new customer: the replay must not move it.
        reuse_cid, reuse_account = self._transfer_profile_customer(
            'hamid', name='Reuse New Customer', company='复用编号新公司 ' + uuid.uuid4().hex[:6],
            tag='N')
        self.assertEqual(reuse_cid, source_cid)
        replay_after_reuse = hamid.post(f'/api/customers/{source_cid}/transfer',
                                        json={'to_user': 'amy', 'idempotency_key': key,
                                              'expected_account_id': source_account})
        self.assertEqual((replay_after_reuse.status_code, replay_after_reuse.get_json()),
                         (200, moved.get_json()))
        self.assertEqual(str(self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='hamid' AND legacy_customer_id=?''', (reuse_cid,)).fetchone()['account_id']),
            reuse_account)
        self.assertIsNone(self.connection.execute(
            '''SELECT 1 FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='amy' AND account_id=?''', (reuse_account,)).fetchone())
        auto_retry_after_reuse = hamid.post(f'/api/customers/{source_cid}/transfer',
                                            json={'to_user': 'amy'})
        self.assertEqual(auto_retry_after_reuse.status_code, 409,
                         auto_retry_after_reuse.get_data(as_text=True))
        self.assertEqual(str(self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='hamid' AND legacy_customer_id=?''', (reuse_cid,)).fetchone()['account_id']),
            reuse_account)

        # A fresh idempotency key is a new transfer request for the reused-id customer.
        new_key = '005a-new-customer-transfer-1'
        fresh = hamid.post(f'/api/customers/{reuse_cid}/transfer',
                           json={'to_user': 'amy', 'idempotency_key': new_key,
                                 'expected_account_id': reuse_account})
        self.assertEqual(fresh.status_code, 200, fresh.get_data(as_text=True))
        fresh_cid = int(fresh.get_json()['customer_id'])
        self.assertEqual(str(self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='amy' AND legacy_customer_id=?''', (fresh_cid,)).fetchone()['account_id']),
            reuse_account)

        # No-key transfer: lost-receipt retry replays; reused id retry is refused safely.
        no_key_cid, no_key_account = self._transfer_profile_customer(
            'hamid', name='No Key Customer', company='无幂等键公司 ' + uuid.uuid4().hex[:6], tag='K')
        first_no_key = hamid.post(f'/api/customers/{no_key_cid}/transfer',
                                  json={'to_user': 'kelley', 'expected_account_id': no_key_account})
        self.assertEqual(first_no_key.status_code, 200, first_no_key.get_data(as_text=True))
        retry_no_key = hamid.post(f'/api/customers/{no_key_cid}/transfer',
                                  json={'to_user': 'kelley', 'expected_account_id': no_key_account})
        self.assertEqual((retry_no_key.status_code, retry_no_key.get_json()),
                         (200, first_no_key.get_json()))
        reused_no_key_cid, reused_no_key_account = self._transfer_profile_customer(
            'hamid', name='No Key Reuse', company='无幂等键复用公司 ' + uuid.uuid4().hex[:6], tag='R')
        self.assertEqual(reused_no_key_cid, no_key_cid)
        blocked = hamid.post(f'/api/customers/{no_key_cid}/transfer',
                             json={'to_user': 'kelley', 'expected_account_id': no_key_account})
        self.assertEqual(blocked.status_code, 409, blocked.get_data(as_text=True))
        self.assertEqual(str(self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='hamid' AND legacy_customer_id=?''',
            (reused_no_key_cid,)).fetchone()['account_id']), reused_no_key_account)
        self.assertIsNone(self.connection.execute(
            '''SELECT 1 FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='kelley' AND account_id=?''', (reused_no_key_account,)).fetchone())

    def _prepare_stale_admin_transfer_fixture(self):
        import db
        import trosa_domain

        module = self._app_module()
        module.schedule_safety_backup = lambda *_args, **_kwargs: None
        module.refresh_users_registry()
        suffix = uuid.uuid4().hex[:6]
        name = 'Stable Identity Customer ' + suffix
        company = '稳定身份公司 ' + suffix
        old_cid, old_account = self._transfer_profile_customer(
            'amy', name=name, company=company, tag='S')
        admin = self._login_client(module, 'hamid')
        listed = admin.get('/api/admin/members/amy/customers')
        self.assertEqual(listed.status_code, 200, listed.get_data(as_text=True))
        listed_rows = [row for row in listed.get_json()['customers']
                       if int(row['id']) == old_cid]
        self.assertEqual(len(listed_rows), 1)
        self.assertEqual(listed_rows[0]['name'], name)
        self.assertEqual(listed_rows[0]['company'], company)
        self.assertEqual(listed_rows[0]['account_id'], old_account)

        old_key = '005a-stable-old-' + suffix
        moved = admin.post(
            f'/api/customers/{old_cid}/transfer',
            json={'from_user': 'amy', 'to_user': 'kelley', 'idempotency_key': old_key,
                  'expected_account_id': old_account})
        self.assertEqual(moved.status_code, 200, moved.get_data(as_text=True))
        moved_cid = int(moved.get_json()['customer_id'])
        self.assertEqual(str(self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='kelley' AND legacy_customer_id=?''',
            (moved_cid,)).fetchone()['account_id']), old_account)

        # Same name/company customer for amy reuses the old local customer id.
        new_cid, new_account = self._transfer_profile_customer(
            'amy', name=name, company=company, tag='T')
        self.assertEqual(new_cid, old_cid)
        self.assertNotEqual(new_account, old_account)
        return {
            'admin': admin, 'suffix': suffix, 'name': name, 'company': company,
            'old_cid': old_cid, 'old_account': old_account, 'old_key': old_key,
            'moved_response': moved.get_json(),
            'new_account': new_account,
        }

    def _amy_customer_account(self, customer_id):
        row = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='amy' AND legacy_customer_id=?''',
            (customer_id,)).fetchone()
        return str(row['account_id']) if row else None

    def test_transfer_old_request_replay_returns_original_receipt_after_id_reuse(self):
        fixture = self._prepare_stale_admin_transfer_fixture()
        replay = fixture['admin'].post(
            f"/api/customers/{fixture['old_cid']}/transfer",
            json={'from_user': 'amy', 'to_user': 'kelley',
                  'idempotency_key': fixture['old_key'],
                  'expected_account_id': fixture['old_account']})
        self.assertEqual(
            (replay.status_code, replay.get_json()),
            (200, fixture['moved_response']))
        self.assertEqual(
            self._amy_customer_account(fixture['old_cid']), fixture['new_account'])
        self.assertEqual(self.connection.execute(
            "SELECT count(*) FROM trosa.account_legacy_refs "
            "WHERE organization_id=trosa.compat_org_id() "
            "AND account_id=? AND legacy_user_id='kelley'",
            (fixture['new_account'],)).fetchone()[0], 0)

    def test_transfer_stale_admin_list_rejects_new_submission_and_requires_refresh(self):
        fixture = self._prepare_stale_admin_transfer_fixture()
        stale_key = '005a-stable-stale-' + fixture['suffix']
        stale = fixture['admin'].post(
            f"/api/customers/{fixture['old_cid']}/transfer",
            json={'from_user': 'amy', 'to_user': 'kelley',
                  'idempotency_key': stale_key,
                  'expected_account_id': fixture['old_account']})
        self.assertEqual(stale.status_code, 409, stale.get_data(as_text=True))
        self.assertIn('刷新客户列表', stale.get_json().get('error', ''))
        self.assertEqual(
            self._amy_customer_account(fixture['old_cid']), fixture['new_account'])
        self.assertEqual(self.connection.execute(
            "SELECT count(*) FROM audit.agent_gateway_idempotency "
            "WHERE organization_id=trosa.compat_org_id() "
            "AND action='customer_transfer' AND idempotency_key=?",
            (stale_key,)).fetchone()[0], 0)

    def test_transfer_refreshed_admin_list_moves_same_name_new_customer_independently(self):
        fixture = self._prepare_stale_admin_transfer_fixture()
        refreshed = fixture['admin'].get('/api/admin/members/amy/customers')
        self.assertEqual(refreshed.status_code, 200, refreshed.get_data(as_text=True))
        refreshed_rows = [row for row in refreshed.get_json()['customers']
                          if int(row['id']) == fixture['old_cid']]
        self.assertEqual(len(refreshed_rows), 1)
        self.assertEqual(
            (refreshed_rows[0]['name'], refreshed_rows[0]['company'],
             refreshed_rows[0]['account_id']),
            (fixture['name'], fixture['company'], fixture['new_account']))
        fresh_key = '005a-stable-fresh-' + fixture['suffix']
        fresh = fixture['admin'].post(
            f"/api/customers/{fixture['old_cid']}/transfer",
            json={'from_user': 'amy', 'to_user': 'kelley',
                  'idempotency_key': fresh_key,
                  'expected_account_id': fixture['new_account']})
        self.assertEqual(fresh.status_code, 200, fresh.get_data(as_text=True))
        fresh_cid = int(fresh.get_json()['customer_id'])
        self.assertEqual(str(self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='kelley' AND legacy_customer_id=?''',
            (fresh_cid,)).fetchone()['account_id']), fixture['new_account'])
        self.assertIsNone(self._amy_customer_account(fixture['old_cid']))
        self.assertEqual(self.connection.execute(
            '''SELECT legacy_user_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND account_id=?''',
            (fixture['old_account'],)).fetchone()['legacy_user_id'], 'kelley')
        self.assertEqual(self.connection.execute(
            "SELECT count(*) FROM audit.agent_gateway_idempotency "
            "WHERE organization_id=trosa.compat_org_id() "
            "AND action='customer_transfer' AND idempotency_key IN (?, ?)",
            (fixture['old_key'], fresh_key)).fetchone()[0], 2)

    def _member_customer_account(self, member, customer_id):
        row = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id=? AND legacy_customer_id=?''',
            (member, customer_id)).fetchone()
        return str(row['account_id']) if row else None

    def _transfer_receipt_snapshot(self, owner='amy'):
        rows = self.connection.execute(
            '''SELECT action, idempotency_key, request_sha256,
                      response_json::text AS response_json
                 FROM audit.agent_gateway_idempotency
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id=?
                  AND action IN ('customer_transfer', 'customer_transfer_auto')
                ORDER BY action, idempotency_key''', (owner,)).fetchall()
        return [dict(row) for row in rows]

    def _prepare_self_reused_identity_fixture(self):
        import db
        import trosa_domain

        module = self._app_module()
        module.schedule_safety_backup = lambda *_args, **_kwargs: None
        module.refresh_users_registry()
        suffix = uuid.uuid4().hex[:6]
        name = 'Self Stable Identity ' + suffix
        company = '本人稳定身份公司 ' + suffix
        old_cid, old_account = self._transfer_profile_customer(
            'amy', name=name, company=company, tag='S')
        amy = self._login_client(module, 'amy')
        listed = amy.get('/api/customers', query_string={'search': name})
        self.assertEqual(listed.status_code, 200, listed.get_data(as_text=True))
        listed_row = next((row for row in listed.get_json()['customers']
                           if int(row['id']) == old_cid), None)
        self.assertIsNotNone(listed_row, 'member customer list should include the customer')
        self.assertEqual(str(listed_row.get('account_id') or ''), old_account)
        summary = amy.get(f'/api/customers/{old_cid}/summary')
        self.assertEqual(summary.status_code, 200, summary.get_data(as_text=True))
        self.assertEqual(str(summary.get_json().get('account_id') or ''), old_account)

        setup_key = '005a-self-setup-' + suffix
        moved = amy.post(
            f'/api/customers/{old_cid}/transfer',
            json={'to_user': 'hamid', 'idempotency_key': setup_key,
                  'expected_account_id': old_account})
        self.assertEqual(moved.status_code, 200, moved.get_data(as_text=True))
        new_cid, new_account = self._transfer_profile_customer(
            'amy', name=name, company=company, tag='T')
        self.assertEqual(new_cid, old_cid)
        self.assertNotEqual(new_account, old_account)
        return {
            'amy': amy, 'suffix': suffix, 'old_cid': old_cid,
            'old_account': old_account, 'new_account': new_account,
            'setup_key': setup_key,
        }

    def test_self_transfer_reused_id_missing_identity_rejected_without_changes(self):
        fixture = self._prepare_self_reused_identity_fixture()
        receipts_before = self._transfer_receipt_snapshot()
        key = '005a-self-missing-' + fixture['suffix']
        response = fixture['amy'].post(
            f"/api/customers/{fixture['old_cid']}/transfer",
            json={'to_user': 'kelley', 'idempotency_key': key})
        self.assertEqual(response.status_code, 400, response.get_data(as_text=True))
        message = response.get_json().get('error', '')
        self.assertIn('客户身份标识', message)
        self.assertIn('刷新', message)
        self.assertEqual(
            self._amy_customer_account(fixture['old_cid']), fixture['new_account'])
        self.assertIsNone(self.connection.execute(
            '''SELECT 1 FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='kelley' AND account_id=?''',
            (fixture['new_account'],)).fetchone())
        self.assertEqual(self._transfer_receipt_snapshot(), receipts_before)

    def test_self_transfer_reused_id_old_identity_rejected_without_changes(self):
        fixture = self._prepare_self_reused_identity_fixture()
        receipts_before = self._transfer_receipt_snapshot()
        key = '005a-self-old-' + fixture['suffix']
        response = fixture['amy'].post(
            f"/api/customers/{fixture['old_cid']}/transfer",
            json={'to_user': 'kelley', 'idempotency_key': key,
                  'expected_account_id': fixture['old_account']})
        self.assertEqual(response.status_code, 409, response.get_data(as_text=True))
        self.assertIn('刷新客户列表', response.get_json().get('error', ''))
        self.assertEqual(
            self._amy_customer_account(fixture['old_cid']), fixture['new_account'])
        self.assertIsNone(self.connection.execute(
            '''SELECT 1 FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='kelley' AND account_id=?''',
            (fixture['new_account'],)).fetchone())
        self.assertEqual(self._transfer_receipt_snapshot(), receipts_before)

    def test_self_transfer_reused_id_new_identity_moves_customer(self):
        fixture = self._prepare_self_reused_identity_fixture()
        key = '005a-self-new-' + fixture['suffix']
        response = fixture['amy'].post(
            f"/api/customers/{fixture['old_cid']}/transfer",
            json={'to_user': 'kelley', 'idempotency_key': key,
                  'expected_account_id': fixture['new_account']})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        moved_cid = int(response.get_json()['customer_id'])
        self.assertEqual(
            self._member_customer_account('kelley', moved_cid),
            fixture['new_account'])
        self.assertIsNone(self._amy_customer_account(fixture['old_cid']))
        receipt_keys = {
            (row['action'], row['idempotency_key'])
            for row in self._transfer_receipt_snapshot()
        }
        self.assertIn(('customer_transfer', key), receipt_keys)
        self.assertIn(
            ('customer_transfer_auto', f"{fixture['old_cid']}:kelley"), receipt_keys)

    def test_self_transfer_same_key_replay_returns_original_receipt(self):
        fixture = self._prepare_self_reused_identity_fixture()
        key = '005a-self-replay-' + fixture['suffix']
        body = {
            'to_user': 'kelley', 'idempotency_key': key,
            'expected_account_id': fixture['new_account'],
        }
        first = fixture['amy'].post(
            f"/api/customers/{fixture['old_cid']}/transfer", json=body)
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        first_json = first.get_json()
        receipts_after_first = self._transfer_receipt_snapshot()
        replay = fixture['amy'].post(
            f"/api/customers/{fixture['old_cid']}/transfer", json=body)
        self.assertEqual((replay.status_code, replay.get_json()), (200, first_json))
        self.assertEqual(self._transfer_receipt_snapshot(), receipts_after_first)
        self.assertEqual(
            self.connection.execute(
                '''SELECT count(*) FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='kelley' AND account_id=?''',
                (fixture['new_account'],)).fetchone()[0], 1)
        self.assertIsNone(self._amy_customer_account(fixture['old_cid']))
        replay_without_identity = fixture['amy'].post(
            f"/api/customers/{fixture['old_cid']}/transfer",
            json={'to_user': 'kelley', 'idempotency_key': key})
        self.assertEqual(
            (replay_without_identity.status_code, replay_without_identity.get_json()),
            (200, first_json))
        self.assertEqual(self._transfer_receipt_snapshot(), receipts_after_first)
        self.assertEqual(
            self.connection.execute(
                '''SELECT count(*) FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='kelley' AND account_id=?''',
                (fixture['new_account'],)).fetchone()[0], 1)

    def test_transfer_midflight_failure_rolls_back_and_retry_succeeds(self):
        import db
        import trosa_domain

        module = self._app_module()
        module.schedule_safety_backup = lambda *_args, **_kwargs: None
        module.refresh_users_registry()
        source_id = 'midfail-' + uuid.uuid4().hex[:8]
        source_cid, source_account = self._transfer_profile_customer(
            'hamid', name='Midflight Customer', company='中途失败公司 ' + uuid.uuid4().hex[:6],
            source_id=source_id, permission='do_not_contact', tag='M')
        before = self._transfer_snapshot_for(source_id, [source_account])
        hamid = self._login_client(module, 'hamid')
        key = '005a-midflight-1'

        with mock.patch.object(module, '_transfer_customer_ai_thread',
                               side_effect=ValueError('模拟中途失败')):
            failed = hamid.post(f'/api/customers/{source_cid}/transfer',
                                json={'to_user': 'amy', 'idempotency_key': key,
                                      'expected_account_id': source_account})
        self.assertEqual(failed.status_code, 409, failed.get_data(as_text=True))
        self.assertEqual(self._transfer_snapshot_for(source_id, [source_account]), before)
        self.assertEqual(self.connection.execute(
            "SELECT count(*) FROM audit.agent_gateway_idempotency "
            "WHERE organization_id=trosa.compat_org_id() AND action IN "
            "('customer_transfer', 'customer_transfer_auto') AND idempotency_key IN (?, ?)",
            (key, f'{source_cid}:amy')).fetchone()[0], 0)

        with mock.patch.object(trosa_domain, '_move_prospect_profiles',
                               side_effect=RuntimeError('模拟档案迁移失败')):
            failed_move = hamid.post(f'/api/customers/{source_cid}/transfer',
                                     json={'to_user': 'amy', 'idempotency_key': key,
                                           'expected_account_id': source_account})
        self.assertEqual(failed_move.status_code, 500, failed_move.get_data(as_text=True))
        self.assertEqual(self._transfer_snapshot_for(source_id, [source_account]), before)

        retry = hamid.post(f'/api/customers/{source_cid}/transfer',
                           json={'to_user': 'amy', 'idempotency_key': key,
                                 'expected_account_id': source_account})
        self.assertEqual(retry.status_code, 200, retry.get_data(as_text=True))
        new_cid = int(retry.get_json()['customer_id'])
        self.assertEqual(str(self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='amy' AND legacy_customer_id=?''', (new_cid,)).fetchone()['account_id']),
            source_account)
        replay = hamid.post(f'/api/customers/{source_cid}/transfer',
                            json={'to_user': 'amy', 'idempotency_key': key,
                                  'expected_account_id': source_account})
        self.assertEqual((replay.status_code, replay.get_json()), (200, retry.get_json()))

    def test_attachment_transfer_migration_repairs_prior_transfers_and_replays(self):
        """Rows orphaned by an older transfer are re-keyed; replaying is a no-op."""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        customer_id = trosa_domain.create_customer(self.connection, values={
            'name': 'Attachment Repair Customer',
            'company': 'Attachment Repair Co',
            'website': 'https://attachment-repair.example',
        })
        module._create_modern_file(
            self.connection, customer_id=customer_id, original_name='spec.pdf',
            stored_name='spec.pdf', file_path=f'uploads/customer_files/{customer_id}/spec.pdf',
            file_size=7, mime_type='application/pdf', category='spec',
            sha256='1' * 64, uploaded_by='hamid', created_at='2026-10-03 10:00:00',
        )
        self.connection.commit()
        moved = trosa_domain.transfer_customer(self.connection, customer_id=customer_id, to_user='amy')
        # Recreate the pre-fix state: the attachment row is still keyed to the old owner.
        self.connection.execute(
            '''UPDATE trade_os_compat.customer_file_rows
                  SET legacy_user_id='hamid', id=(SELECT coalesce(max(id),0)+1
                        FROM trade_os_compat.customer_file_rows WHERE legacy_user_id='hamid'),
                      customer_id=?
                WHERE legacy_user_id='amy' AND customer_id=?''', (customer_id, moved),
        )
        self.connection.commit()
        migration = (ROOT / 'migrations' / '0113_transfer_customer_attachments.sql').read_text(encoding='utf-8')
        import psycopg

        # Apply the file exactly as the migrator does: raw driver, no parameter
        # translation (the compatibility layer rewrites ``%``, which PL/pgSQL
        # RAISE messages legitimately contain).
        for _ in range(2):  # the second pass proves replay is harmless
            with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL'], autocommit=True) as raw:
                raw.execute(migration)
        count_for = lambda user, customer: self.connection.execute(
            '''SELECT count(*) FROM trade_os_compat.customer_file_rows
                WHERE legacy_user_id=? AND customer_id=?''', (user, customer),
        ).fetchone()[0]
        self.assertEqual(count_for('hamid', customer_id), 0)
        self.assertEqual(count_for('amy', moved), 1)

    def test_owner_heal_splits_multi_user_accounts(self):
        """The drift heal gives each user their own account for a shared company."""
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        customer_id = ids['customer_id']
        hamid_account = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                  AND legacy_customer_id=?''', (customer_id,),
        ).fetchone()['account_id']
        company_id = self.connection.execute(
            'SELECT company_id FROM trosa.accounts WHERE id=?', (hamid_account,)).fetchone()[0]
        # Seed the pre-invariant drift, then let the heal split it.
        self.connection.execute(
            'ALTER TABLE trosa.account_legacy_refs DISABLE TRIGGER trosa_account_legacy_refs_owner_guard')
        self.connection.execute(
            '''INSERT INTO trosa.account_legacy_refs
                   (organization_id, legacy_user_id, legacy_customer_id, account_id, source_db, legacy_payload)
               VALUES (trosa.compat_org_id(), 'amy', 932001, ?, 'drift-probe', '{}'::jsonb)''',
            (hamid_account,),
        )
        self.connection.execute(
            'ALTER TABLE trosa.account_legacy_refs ENABLE TRIGGER trosa_account_legacy_refs_owner_guard')
        split_count = self.connection.execute(
            'SELECT trosa.enforce_single_account_owner()').fetchone()[0]
        self.assertGreaterEqual(split_count, 1)
        amy_account = self.connection.execute(
            '''SELECT a.id, a.owner_user_id FROM trosa.account_legacy_refs ar
                JOIN trosa.accounts a ON a.id=ar.account_id
               WHERE ar.organization_id=trosa.compat_org_id() AND ar.legacy_user_id='amy'
                 AND ar.legacy_customer_id=932001''',
        ).fetchone()
        self.assertIsNotNone(amy_account)
        self.assertNotEqual(amy_account['id'], hamid_account)
        owner_legacy = self.connection.execute(
            'SELECT legacy_user_id FROM identity.users WHERE id=?', (amy_account['owner_user_id'],),
        ).fetchone()[0]
        self.assertEqual(owner_legacy, 'amy')
        self.assertEqual(
            self.connection.execute(
                'SELECT company_id FROM trosa.accounts WHERE id=?', (amy_account['id'],),
            ).fetchone()[0],
            company_id,
        )
        self.connection.rollback()

    def test_compat_writer_creates_owner_scoped_accounts_for_shared_company(self):
        """The compatibility writer never merges two owners' accounts."""
        import db
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        self.connection.execute(
            '''INSERT INTO trade_os_compat.customers (name, company, country, website, level)
               VALUES ('Compat Owner A', 'Compat Owner Co', 'US', 'https://compat-owner.example', 'A')''')
        first = int(self.connection.execute(
            "SELECT current_setting('trade_os.lastrowid', true)").fetchone()[0])
        first_account = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                  AND legacy_customer_id=?''', (first,),
        ).fetchone()['account_id']
        self.connection.commit()

        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            amy_connection.execute(
                '''INSERT INTO trade_os_compat.customers (name, company, country, website, level)
                   VALUES ('Compat Owner B', 'Compat Owner Co', 'US', 'https://compat-owner.example', 'B')''')
            second = int(amy_connection.execute(
                "SELECT current_setting('trade_os.lastrowid', true)").fetchone()[0])
            second_account = amy_connection.execute(
                '''SELECT account_id FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='amy'
                      AND legacy_customer_id=?''', (second,),
            ).fetchone()['account_id']
            amy_connection.commit()
        finally:
            amy_connection.close()
            db.set_db_user('hamid')

        self.assertNotEqual(first_account, second_account)
        rows = self.connection.execute(
            '''SELECT a.company_id, usr.legacy_user_id FROM trosa.accounts a
                JOIN identity.users usr ON usr.id=a.owner_user_id
               WHERE a.id IN (?, ?)''', (first_account, second_account),
        ).fetchall()
        self.assertEqual(len({row['company_id'] for row in rows}), 1)
        self.assertEqual({row['legacy_user_id'] for row in rows}, {'hamid', 'amy'})

    def test_contact_delete_and_undo_restore_on_postgres(self):
        """Undo of a deleted contact must re-insert through the compat view."""
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(
            client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200
        )
        customer_id = load_fixture()['customer_id']
        contact_id = trosa_domain.create_contact(self.connection, customer_id=customer_id, values={
            'name': 'Undo Target Buyer',
            'title': 'Buyer',
            'email': 'undo-target@example.test',
            'phone': '+1-555-0177',
            'preferred_channel': 'email',
            'contact_type': 'person',
            'is_primary': False,
            'notes': 'created to be deleted and restored',
        })
        self.connection.commit()

        deleted = client.delete(f'/api/contacts/{contact_id}')
        self.assertEqual(deleted.status_code, 200, deleted.get_data(as_text=True))
        token = deleted.get_json()['undo_token']

        restored_response = client.post(f'/api/undo/{token}')
        self.assertEqual(restored_response.status_code, 200, restored_response.get_data(as_text=True))

        restored = trosa_domain.customer_contacts(self.connection, customer_id)
        match = next((item for item in restored if int(item['id']) == int(contact_id)), None)
        self.assertIsNotNone(match, restored)
        self.assertEqual(match['email'], 'undo-target@example.test')
        self.assertEqual(match['name'], 'Undo Target Buyer')

    def test_contact_with_history_can_be_removed_without_losing_the_record(self):
        """A dead mailbox could not be deleted once it had history (2026-11-24 PLEXIPOL).

        Deleting a contact on the canonical backend removes only this member's
        projection; the contact method and its timeline/outreach/delivery rows
        stay.  A bounced address must therefore be removable from the contact
        list, or every later letter is mailed to it again.
        """
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        customer_id = load_fixture()['customer_id']
        marker = 'dead-mailbox-' + uuid.uuid4().hex[:8]
        email = marker + '@example.test'
        contact_id = trosa_domain.create_contact(self.connection, customer_id=customer_id, values={
            'name': 'UNKNOWN', 'email': email, 'contact_type': 'person',
            'is_primary': False, 'notes': '',
        })
        self.connection.commit()
        ref = self.connection.execute(
            '''SELECT contact_method_id FROM trosa.contact_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=trosa.compat_current_user()
                  AND legacy_contact_id=?''', (contact_id,),
        ).fetchone()
        method_id = ref['contact_method_id']
        account_id = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=trosa.compat_current_user()
                  AND legacy_customer_id=?''', (customer_id,),
        ).fetchone()['account_id']

        def uid(name):
            return self.connection.execute("SELECT trosa.compat_uuid(?)", (name,)).fetchone()[0]

        timeline_id, outreach_id = uid(marker + ':timeline'), uid(marker + ':outreach')
        self.connection.execute(
            '''INSERT INTO trosa.timeline_events
                   (id, account_id, contact_method_id, event_type, direction, content, occurred_at)
               VALUES (?, ?, ?, 'communication', 'outbound', 'bounced letter', now())''',
            (timeline_id, account_id, method_id),
        )
        self.connection.execute(
            '''INSERT INTO trosa.outreach_messages
                   (id, account_id, contact_method_id, subject, body, provider_message_id, sent_at)
               VALUES (?, ?, ?, 'First letter', 'body', ?, now())''',
            (outreach_id, account_id, method_id, marker + '-msg'),
        )
        self.connection.execute(
            '''INSERT INTO trosa.email_delivery_events
                   (id, organization_id, contact_method_id, outreach_message_id, event_type, occurred_at)
               VALUES (?, trosa.compat_org_id(), ?, ?, 'bounced', now())''',
            (uid(marker + ':delivery'), method_id, outreach_id),
        )
        self.connection.commit()

        deleted = client.delete(f'/api/contacts/{contact_id}')
        self.assertEqual(deleted.status_code, 200, deleted.get_data(as_text=True))

        self.assertEqual([item for item in trosa_domain.customer_contacts(self.connection, customer_id)
                          if int(item['id']) == int(contact_id)], [])
        # The address and the history that names it survive the projection removal.
        self.assertEqual(self.connection.execute(
            'SELECT value FROM core.contact_methods WHERE id=?', (method_id,),
        ).fetchone()['value'], email)
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.timeline_events WHERE contact_method_id=?', (method_id,),
        ).fetchone()[0], 1)
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.outreach_messages WHERE contact_method_id=?', (method_id,),
        ).fetchone()[0], 1)
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.email_delivery_events WHERE contact_method_id=?', (method_id,),
        ).fetchone()[0], 1)

        restored = client.post('/api/undo/' + deleted.get_json()['undo_token'])
        self.assertEqual(restored.status_code, 200, restored.get_data(as_text=True))
        restored_contacts = [item for item in trosa_domain.customer_contacts(self.connection, customer_id)
                             if int(item['id']) == int(contact_id)]
        self.assertEqual(len(restored_contacts), 1, restored_contacts)
        self.assertEqual(restored_contacts[0]['email'], email)
        self.assertEqual(self.connection.execute(
            '''SELECT contact_method_id FROM trosa.contact_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=trosa.compat_current_user()
                  AND legacy_contact_id=?''', (contact_id,),
        ).fetchone()['contact_method_id'], method_id)

    def test_contact_email_already_held_by_the_company_moves_to_the_person(self):
        """An address that was a company-level method must not violate the one-owner CHECK.

        Production hit ``contact_methods_check`` when a prospect's contact email already
        existed as a company method: the person was added next to the company owner.
        """
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        customer_id = load_fixture()['customer_id']
        company = self.connection.execute(
            '''SELECT account.company_id FROM trosa.account_legacy_refs ref
                 JOIN trosa.accounts account ON account.id=ref.account_id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id=trosa.compat_current_user() AND ref.legacy_customer_id=?''',
            (customer_id,),
        ).fetchone()['company_id']
        email = f'company-held-{uuid.uuid4().hex[:8]}@example.test'
        self.connection.execute(
            '''INSERT INTO core.contact_methods
               (id, organization_id, company_id, kind, value, normalized_value)
               VALUES (trosa.compat_uuid(?), trosa.compat_org_id(), ?, 'email', ?, ?)''',
            (f'test-company-email:{email}', company, email, email),
        )
        self.connection.commit()
        contact_id = trosa_domain.create_contact(self.connection, customer_id=customer_id, values={
            'name': 'Company Mailbox Owner', 'title': 'Sales', 'email': email,
            'preferred_channel': 'email', 'contact_type': 'person', 'is_primary': False, 'notes': '',
        })
        self.connection.commit()
        row = self.connection.execute(
            "SELECT company_id, person_id FROM core.contact_methods WHERE kind='email' AND normalized_value=?",
            (email,),
        ).fetchone()
        self.assertIsNone(row['company_id'])
        self.assertIsNotNone(row['person_id'])
        listed = trosa_domain.customer_contacts(self.connection, customer_id)
        self.assertTrue(any(int(item['id']) == int(contact_id) and item['email'] == email for item in listed), listed)
    def test_sela_record_fact_writes_email_person_and_note_on_postgres(self):
        """Contract §4.4B on PostgreSQL: facts the human gave land on the cold prospect."""
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        source_id = f'fact-pg-{uuid.uuid4().hex[:8]}'
        created = client.post('/api/integrations/sela/prospects', json={'prospect': {
            'source_id': source_id, 'company': f'Fact PG {source_id}', 'country': 'Brazil',
            'website': f'https://{source_id}.example/', 'business_type': 'Acrylic sheet fabricator',
            'status': 'READY TO CONTACT', 'confidence': 'HIGH', 'reason': 'Public evidence.',
            'source_urls': [f'https://{source_id}.example/about'],
            'evidence': [{'type': 'website', 'text': 'Fabricates.', 'source_url': f'https://{source_id}.example/about'}],
            'contact': {}, 'email': '', 'outreach_status': '', 'subject': '', 'email_draft': '',
            'gmail_draft_id': '', 'gmail_thread_id': '', 'sent_at': ''},
            'idempotency_key': f'fact-pg:{source_id}'})
        self.assertEqual(created.status_code, 200, created.get_data(as_text=True))
        thread = client.post('/api/integrations/sela/threads', json={
            'title': 'fact pg', 'text': '找不到联系方式', 'subject': f'prospect:{source_id}'}).get_json()['thread']
        email = f'{source_id}@fact-pg.example'
        reply = client.post(f'/api/inbox/threads/{thread["id"]}/reply', json={
            'text': f'邮箱是 {email}，联系人 Ada Pg，先不排除', 'seen_revision': thread['revision']})
        self.assertEqual(reply.status_code, 200, reply.get_data(as_text=True))
        message_id = reply.get_json()['message']['id']

        def fact(name, arguments, key):
            return client.post(f'/api/integrations/sela/threads/{thread["id"]}/facts', json={
                'fact': name, 'arguments': arguments, 'source_message_id': message_id, 'idempotency_key': key})

        wrong = fact('contact_email', {'source_id': source_id, 'email': 'nobody@fact-pg.example'}, f'{source_id}:w')
        self.assertEqual(wrong.status_code, 409, wrong.get_data(as_text=True))
        ok = fact('contact_email', {'source_id': source_id, 'email': email}, f'{source_id}:e')
        self.assertEqual(ok.status_code, 200, ok.get_data(as_text=True))
        person = fact('contact_person', {'source_id': source_id, 'name': 'Ada Pg'}, f'{source_id}:p')
        self.assertEqual(person.status_code, 200, person.get_data(as_text=True))
        note = fact('note', {'source_id': source_id, 'text': '不排除，继续开发'}, f'{source_id}:n')
        self.assertEqual(note.status_code, 200, note.get_data(as_text=True))
        listed = client.get('/api/integrations/sela/prospects?limit=200').get_json()['prospects']
        row = next(item for item in listed if item['id'] == source_id)
        self.assertEqual(row['email'], email)

    def test_application_connections_cancel_runaway_statements(self):
        """The web connection has a statement timeout; a separate connection does not."""
        import psycopg
        import postgres_compat

        with mock.patch.dict(os.environ, {postgres_compat.STATEMENT_TIMEOUT_ENV: '1000'}):
            conn = postgres_compat.connect('hamid')
            try:
                shown = conn.execute('SHOW statement_timeout').fetchone()[0]
                self.assertEqual(shown, '1s')
                with self.assertRaises(psycopg.errors.QueryCanceled):
                    conn.execute('SELECT pg_sleep(3)')
                conn.rollback()
            finally:
                conn.close()
        with mock.patch.dict(os.environ, {postgres_compat.STATEMENT_TIMEOUT_ENV: '0'}):
            conn = postgres_compat.connect('hamid')
            try:
                self.assertEqual(conn.execute('SHOW statement_timeout').fetchone()[0], '0')
            finally:
                conn.close()
        # Backups, migrations and imports connect on their own and keep the server default.
        with psycopg.connect(os.environ['TRADE_OS_DATABASE_URL']) as own:
            self.assertEqual(own.execute('SHOW statement_timeout').fetchone()[0], '0')

    def test_customer_search_matches_display_source_label(self):
        """sela 不是客户来源：旧的 Sela 来源显示成真实渠道，搜索这个词也要能命中。"""
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(
            client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200
        )
        created = client.post('/api/customers', json={
            'name': 'Display Source Buyer',
            'company': 'Display Source Co',
            'source': 'Sela',
        })
        self.assertEqual(created.status_code, 201, created.get_json())
        customer_id = created.get_json()['id']
        try:
            # 旧客户端写入的 'Sela' 按未知渠道处理：存成并显示为 Google / 官网搜索。
            self.assertEqual(module.customer_source_display('Sela'), 'Google / 官网搜索')
            listed = client.get('/api/customers', query_string={'search': 'Google'})
            self.assertEqual(listed.status_code, 200, listed.get_json())
            payload = listed.get_json()
            self.assertIn(customer_id, [row['id'] for row in payload['customers']])
        finally:
            client.delete(f'/api/customers/{customer_id}')

    def test_flask_acceptance_routes_use_canonical_postgres(self):
        """Exercise the normal HTTP workflow against real PostgreSQL."""
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(
            client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200
        )

        created = client.post('/api/customers', json={
            'name': 'API Acceptance Customer',
            'company': 'API Acceptance Co',
            'country': 'US',
            'level': 'B',
            'website': 'https://api-acceptance.example',
            'field': 'acrylic sheet',
            'industry': 'manufacturing',
            'notes': 'HTTP acceptance fixture',
            'next_follow_up': '2026-09-15',
            'task_title': 'Confirm API acceptance sample',
            'contacts': [{
                'name': 'API Acceptance Buyer',
                'title': 'Purchasing Manager',
                'email': 'api-buyer@api-acceptance.example',
                'phone': '+1-555-0199',
                'preferred_channel': 'email',
                'is_primary': 1,
            }],
        })
        self.assertEqual(created.status_code, 201, created.get_json())
        customer_id = created.get_json()['id']

        detail = client.get(f'/api/customers/{customer_id}')
        self.assertEqual(detail.status_code, 200, detail.get_json())
        self.assertEqual(detail.get_json()['company'], 'API Acceptance Co')
        contact_id = detail.get_json()['contacts'][0]['id']

        updated = client.put(f'/api/customers/{customer_id}', json={
            'name': 'API Acceptance Customer Updated',
            'company': 'API Acceptance Co',
            'country': 'US',
            'level': 'B+',
            'website': 'https://api-acceptance.example',
            'field': 'acrylic sheet',
            'industry': 'manufacturing',
            'notes': 'updated through HTTP',
            'next_follow_up': '2026-09-16',
        })
        self.assertEqual(updated.status_code, 200, updated.get_json())
        contact_update = client.put(f'/api/contacts/{contact_id}', json={
            'name': 'API Acceptance Buyer Updated',
            'title': 'Senior Purchasing Manager',
            'email': 'api-buyer@api-acceptance.example',
            'phone': '+1-555-0198',
            'preferred_channel': 'email',
            'notes': 'updated contact',
        })
        self.assertEqual(contact_update.status_code, 200, contact_update.get_json())

        communication = client.post(f'/api/customers/{customer_id}/follow_history', json={
            'activity_content': 'Buyer confirmed the sample specification.',
            'activity_result': 'received',
            'activity_type': 'customer_reply',
            'direction': 'inbound',
            'follow_date': '2026-09-14',
            'next_plan': 'Confirm API acceptance sample',
            'next_follow_up': '2026-09-18',
            'contact_id': contact_id,
            'source': 'postgres-rehearsal-http',
            'is_reported': True,
        })
        self.assertEqual(communication.status_code, 200, communication.get_json())

        outreach = client.post(f'/api/customers/{customer_id}/outreach', json={
            'subject': 'API acceptance quotation',
            'content': 'Quotation sent from the rehearsal workflow.',
            'sent_date': '2026-09-13',
            'reply_status': 'pending',
        })
        self.assertEqual(outreach.status_code, 201, outreach.get_json())
        outreach_id = outreach.get_json()['outreach']['id']
        self.assertEqual(
            client.put(f'/api/outreach/{outreach_id}', json={
                'reply_status': 'replied', 'reply_content': 'Received', 'reply_date': '2026-09-14',
            }).status_code,
            200,
        )
        self.assertEqual(
            client.post(f'/api/customers/{customer_id}/priority', json={'action': 'pin'}).status_code,
            200,
        )

        browser_capture = client.post('/api/extension/communications', json={
            'customer_id': customer_id,
            'contact_id': contact_id,
            'content': 'Browser capture confirms the buyer conversation.',
            'direction': 'inbound',
            'follow_date': '2026-09-14',
            'channel': 'whatsapp',
            'source_url': 'https://chat.api-acceptance.example/thread/1',
            'account': 'api-buyer@api-acceptance.example',
            'conversation_identity': 'api-acceptance-thread',
            'adapter_version': 'rehearsal-extension',
            'messages': [{
                'fingerprint': 'api-acceptance-browser-1', 'time': '2026-09-14 12:00:00',
                'direction': 'inbound', 'sender': 'API Acceptance Buyer', 'text': 'Confirmed',
            }],
        })
        self.assertEqual(browser_capture.status_code, 200, browser_capture.get_json())
        module._INBOX_CACHE.clear()

        inbox_id = _seed_inbox_reply(module, customer_id, 'A pasted reply for API acceptance.')
        recorded = client.post(f'/api/inbox/{inbox_id}/record-reply')
        self.assertEqual(recorded.status_code, 200, recorded.get_json())
        module._INBOX_CACHE.clear()

        upload = client.post(
            f'/api/customers/{customer_id}/files',
            data={'category': 'quote', 'files': (io.BytesIO(b'postgres rehearsal file'), 'acceptance.txt')},
            content_type='multipart/form-data',
        )
        self.assertEqual(upload.status_code, 200, upload.get_json())
        file_id = upload.get_json()['created'][0]['id']
        files = client.get(f'/api/customers/{customer_id}/files')
        self.assertEqual(files.status_code, 200, files.get_json())
        self.assertTrue(any(item['id'] == file_id for item in files.get_json()['files']))
        download = client.get(f'/api/customers/{customer_id}/files/{file_id}/download')
        self.assertEqual(download.status_code, 200)
        download.close()
        self.assertEqual(client.delete(f'/api/customers/{customer_id}/files/{file_id}').status_code, 200)
        self.assertEqual(client.post(f'/api/customers/{customer_id}/files/{file_id}/restore').status_code, 200)

        get_routes = (
            f'/api/customers?search=API+Acceptance', f'/api/customers/{customer_id}/summary',
            f'/api/customers/{customer_id}/timeline', f'/api/customers/{customer_id}/tasks',
            f'/api/customers/{customer_id}/contacts', f'/api/customers/{customer_id}/outreach',
            f'/api/customers/{customer_id}/context', '/api/inbox', '/api/inbox/counts',
            '/api/agent/brief/today', f'/api/agent/customers/{customer_id}/workspace',
            f'/api/agent/customers/{customer_id}/timeline', '/api/agent/messages/search?q=Confirmed',
            '/api/stats', '/api/overview/stats', '/api/overview/all-customers',
            f'/api/overview/customers/hamid/{customer_id}',
            '/api/reminders/today', '/api/reminders/upcoming',
            '/api/system', '/api/health',
        )
        for route in get_routes:
            response = client.get(route)
            self.assertEqual(response.status_code, 200, (route, response.get_json(silent=True)))

        # Email validation is a normal Trosa fact and must persist in the
        # canonical verification relation, including the cached read path.
        verification_result = {
            'email': 'api-verify@api-acceptance.example',
            'normalized': 'api-verify@api-acceptance.example',
            'status': 'valid', 'category': '可以尝试发送',
            'deliverability_status': 'likely_deliverable', 'confidence': 'medium',
            'address_type': 'person', 'risk_flags': [], 'reasons': ['rehearsal'],
            'evidence': [], 'mx': [], 'checked_at': '2026-09-14 12:00:00',
        }
        with mock.patch.object(module, '_verify_email_with_original_rules', return_value=verification_result):
            first_validation = client.post('/api/emails/validate', json={'emails': [verification_result['email']]})
        self.assertEqual(first_validation.status_code, 200, first_validation.get_json())
        second_validation = client.post('/api/emails/validate', json={'emails': [verification_result['email']]})
        self.assertEqual(second_validation.status_code, 200, second_validation.get_json())
        self.assertEqual(second_validation.get_json()['results'][0]['deliverability_status'], 'likely_deliverable')

        row = self.connection.execute(
            '''SELECT customer.name, customer.company, customer.notes, customer.level,
                      count(DISTINCT event.id) AS interactions,
                      count(DISTINCT task.id) FILTER (WHERE task.status='open') AS open_tasks,
                      count(DISTINCT file_object.id) AS files
                 FROM trosa.account_legacy_refs ref
                 JOIN trosa.customer_records customer ON customer.id=ref.legacy_customer_id
                 LEFT JOIN trosa.timeline_events event ON event.account_id=ref.account_id
                 LEFT JOIN trosa.tasks task ON task.account_id=ref.account_id
                 LEFT JOIN core.entity_files entity_file ON entity_file.account_id=ref.account_id
                 LEFT JOIN core.file_objects file_object ON file_object.id=entity_file.file_object_id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id=? AND ref.legacy_customer_id=?
                GROUP BY customer.name, customer.company, customer.notes, customer.level''',
            ('hamid', customer_id),
        ).fetchone()
        self.assertEqual(row['name'], 'API Acceptance Customer Updated')
        self.assertEqual(row['company'], 'API Acceptance Co')
        self.assertEqual(row['level'], 'B+')
        self.assertGreaterEqual(row['interactions'], 3)
        self.assertGreaterEqual(row['open_tasks'], 1)
        self.assertEqual(row['files'], 1)
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.email_verifications WHERE email=?",
                (verification_result['email'],),
            ).fetchone()[0],
            1,
        )

    def test_gmail_and_smtp_worker_write_canonical_facts(self):
        """Exercise Gmail ingestion and the SMTP worker without external calls."""
        import email_verifier
        import gmail_sync
        from config import EMAIL_VERIFICATION_CONFIG

        encoded = base64.urlsafe_b64encode(b'Please confirm the rehearsal quotation.').decode().rstrip('=')
        raw = {
            'id': 'pg-rehearsal-gmail-1', 'threadId': 'pg-rehearsal-thread',
            'internalDate': '1780000000000',
            'payload': {'mimeType': 'multipart/alternative', 'headers': [
                {'name': 'From', 'value': 'Rehearsal Buyer <buyer@rehearsal.example>'},
                {'name': 'To', 'value': 'Owner <owner@rehearsal.example>'},
                {'name': 'Subject', 'value': 'Rehearsal quotation'},
            ], 'parts': [{'mimeType': 'text/plain', 'body': {'data': encoded}}]},
        }
        message = gmail_sync.normalize_gmail_message(raw, 'owner@rehearsal.example')
        stored = gmail_sync._store_message('hamid', 'owner@rehearsal.example', message, 'PG Gmail rehearsal')
        self.assertEqual(stored['state'], 'matched', stored)
        self.assertEqual(
            self.connection.execute(
                "SELECT match_status FROM trosa.email_message_receipts WHERE provider_message_id=?",
                ('pg-rehearsal-gmail-1',),
            ).fetchone()[0],
            'matched',
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.communication_sources WHERE channel='gmail'"
            ).fetchone()[0],
            1,
        )
        self.assertEqual(gmail_sync._store_message('hamid', 'owner@rehearsal.example', message, 'duplicate')['state'], 'duplicate')

        bounce = gmail_sync.normalize_gmail_message({
            'id': 'pg-rehearsal-gmail-bounce', 'threadId': 'pg-rehearsal-thread-bounce',
            'internalDate': '1780000000000',
            'payload': {'mimeType': 'multipart/alternative', 'headers': [
                {'name': 'From', 'value': 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>'},
                {'name': 'To', 'value': 'Owner <owner@rehearsal.example>'},
                {'name': 'Subject', 'value': 'Delivery Status Notification'},
            ], 'parts': [{'mimeType': 'text/plain', 'body': {'data': base64.urlsafe_b64encode((
                '由于系统找不到电子邮件地址 buyer@rehearsal.example，无法递送该邮件。'
                '响应如下：550 5.1.1 The email account that you tried to reach does not exist.'
            ).encode()).decode().rstrip('=')}}]},
        }, 'owner@rehearsal.example')
        bounce_result = gmail_sync._store_message('hamid', 'owner@rehearsal.example', bounce, 'PG Gmail bounce')
        self.assertEqual(bounce_result['state'], 'delivery_notice', bounce_result)
        self.assertIsNone(bounce_result.get('inbox_item_id'))
        bounce_rows = self.connection.execute(
            """SELECT event_type, source, count(*) FROM trosa.email_delivery_events
                WHERE source='gmail-bounce' GROUP BY event_type, source"""
        ).fetchall()
        normalized = [
            tuple(dict(row).values())
            if not isinstance(row, (tuple, list)) else tuple(row)
            for row in bounce_rows
        ]
        self.assertEqual(sorted(normalized), [('bounced', 'gmail-bounce', 1)])
        self.assertEqual(
            self.connection.execute(
                '''SELECT count(*) FROM trosa.inbox_items
                    WHERE item_type='gmail_capture' AND status='open' '''
            ).fetchone()[0],
            0,
        )
        # 历史上已 open 的同类噪声由 Inbox 重新判定自动关闭（写入/启动时，不在读取时）。
        module = self._app_module()
        module._create_inbox_item(
            self.connection, item_type='gmail_capture', title='待归属 Gmail 邮件：Mail Delivery Subsystem',
            content=json.dumps({'messages': [{
                'sender_email': 'mailer-daemon@googlemail.com',
                'sender': 'Mail Delivery Subsystem', 'subject': 'Delivery Status Notification',
                'text': '550 5.1.1 buyer@rehearsal.example does not exist.',
            }]}),
            dedupe_key='gmail:owner@rehearsal.example:legacy-noise-1',
            status='open', created_at='2026-09-17 09:00:00',
        )
        from inbox_reconcile import reconcile_inbox_connection
        stats = reconcile_inbox_connection(self.connection)
        self.assertGreaterEqual(stats['noise'], 1)
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.inbox_items WHERE item_type='gmail_capture' AND status='open'"
            ).fetchone()[0],
            0,
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.inbox_items WHERE item_type='gmail_capture'"
                " AND status='resolved' AND resolution_source='auto'"
            ).fetchone()[0],
            1,
        )

        verification = {
            'email': 'smtp-worker@rehearsal.example',
            'normalized': 'smtp-worker@rehearsal.example',
            'deliverability_status': 'likely_deliverable', 'confidence': 'medium',
            'address_type': 'person', 'risk_flags': [], 'reasons': [],
            'evidence': [], 'mx': [{'host': 'mx.rehearsal.example', 'priority': 10}],
            'checked_at': '2026-09-14 12:00:00',
        }
        module = self._app_module()
        with mock.patch.dict(EMAIL_VERIFICATION_CONFIG, {
            'smtp_probe_enabled': True, 'smtp_helo_host': 'rehearsal.local',
            'smtp_mail_from': 'verify@rehearsal.example',
        }, clear=False):
            connection = self.connection
            module._save_email_verification(connection, verification)
            module._queue_smtp_verification(connection, verification)
            connection.commit()
            with mock.patch.object(email_verifier, '_probe_mx', return_value={
                'outcome': 'accepted', 'smtp_code': '250', 'enhanced_status': '2.1.5',
                'diagnostic_text': 'accepted by rehearsal MTA', 'remote_mta': 'mx.rehearsal.example',
            }):
                worker = email_verifier.process_pending_email_verification_jobs(5)
        self.assertEqual(worker['processed'], 1)
        self.assertEqual(
            self.connection.execute(
                "SELECT status FROM trosa.email_verification_jobs WHERE email=?",
                (verification['email'],),
            ).fetchone()[0],
            'completed',
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.email_delivery_events WHERE source='smtp_worker'"
            ).fetchone()[0],
            1,
        )

    def test_sela_integrations_use_canonical_facts(self):
        """Exercise the complete Sela bridge against canonical PostgreSQL facts."""
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(
            client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200
        )

        source_id = 'pg-sela-canonical-acceptance'
        prospect = {
            'source_id': source_id,
            'company': 'Canonical Sela Prospect Co',
            'website': 'https://canonical-sela.example',
            'country': 'US',
            'business_type': 'acrylic signage manufacturer',
            'contact': {
                'name': 'Canonical Prospect Buyer',
                'title': 'Purchasing Manager',
                'email': 'canonical-prospect@canonical-sela.example',
                'phone': '+1-555-0201',
            },
            'status': 'qualified',
            'research_status': 'complete',
            'confidence': 'high',
            'reason': 'Public product catalogue confirms acrylic-sheet demand.',
            'evidence': [{
                'text': 'Acrylic sheet product catalogue',
                'source_url': 'https://canonical-sela.example/catalogue',
            }],
            'source_urls': ['https://canonical-sela.example/catalogue'],
            'subject': 'Acrylic sheet supply introduction',
            'email_draft': 'A reviewed introduction for the rehearsal only.',
            'outreach_status': 'SENT',
            'sent_at': '2026-09-20T10:00:00+08:00',
            'gmail_message_id': 'pg-sela-canonical-outbound-1',
        }
        prospect_headers = {
            'X-Idempotency-Key': 'pg-sela-canonical-prospect-1',
        }
        created = client.post(
            '/api/integrations/sela/prospects',
            headers=prospect_headers,
            json={'prospect': prospect},
        )
        self.assertEqual(created.status_code, 200, created.get_json())
        created_body = created.get_json()
        self.assertTrue(created_body['created'])
        prospect_customer_id = int(created_body['trosa_id'])
        replay = client.post(
            '/api/integrations/sela/prospects',
            headers=prospect_headers,
            json={'prospect': prospect},
        )
        self.assertEqual(replay.status_code, 200, replay.get_json())
        self.assertEqual(replay.get_json()['trosa_id'], prospect_customer_id)

        prospect_list = client.get('/api/integrations/sela/prospects?limit=100')
        self.assertEqual(prospect_list.status_code, 200, prospect_list.get_json())
        prospect_view = next(
            item for item in prospect_list.get_json()['prospects']
            if item['id'] == source_id
        )
        self.assertEqual(prospect_view['trosa_id'], prospect_customer_id)
        self.assertEqual(prospect_view['outreach_status'], 'SENT')
        self.assertEqual(prospect_view['first_touch_at'], '2026-09-20')

        # A confirmed outreach must close the prospect's legacy routine
        # development task instead of leaving it in Today as an overdue follow-up.
        import db
        db.set_db_user('hamid')
        dev_task_id = module._merge_open_task(
            self.connection, customer_id=prospect_customer_id,
            title='开发新客户: Canonical Sela Prospect Co',
            content='开发新客户。\n备注：新开发流程实验中。',
            reason='官网导入，待首次联系', due_on='2026-09-19', now='2026-08-04 10:00:00',
        )
        self.connection.commit()
        self.assertEqual(
            self.connection.execute(
                '''SELECT task.status FROM trosa.tasks task
                    JOIN trosa.legacy_row_refs ref ON ref.target_id=task.id
                   WHERE ref.table_name='reminders' AND ref.legacy_user_id='hamid'
                     AND ref.legacy_id=?''', (dev_task_id,)
            ).fetchone()['status'],
            'open',
        )
        # A one-way prospect with no customer-side signal must not project into
        # Today, even while its legacy follow-up row is still open.
        import trosa_domain as _trosa_domain
        visible = _trosa_domain.today_tasks(self.connection, due_on_or_before='2031-12-31')
        self.assertFalse(any(row['id'] == dev_task_id for row in visible))
        sent_again = dict(prospect)
        sent_again['sent_at'] = '2026-09-21T10:00:00+08:00'
        confirmed_again = client.post(
            '/api/integrations/sela/prospects',
            headers={'X-Idempotency-Key': 'pg-sela-canonical-prospect-2'},
            json={'prospect': sent_again},
        )
        self.assertEqual(confirmed_again.status_code, 200, confirmed_again.get_json())
        prospect_list = client.get('/api/integrations/sela/prospects?limit=100')
        prospect_view = next(
            item for item in prospect_list.get_json()['prospects']
            if item['id'] == source_id
        )
        self.assertEqual(prospect_view['sent_at'], '2026-09-21')
        self.assertEqual(prospect_view['first_touch_at'], '2026-09-20')
        self.assertEqual(
            self.connection.execute(
                '''SELECT task.status FROM trosa.tasks task
                    JOIN trosa.legacy_row_refs ref ON ref.target_id=task.id
                   WHERE ref.table_name='reminders' AND ref.legacy_user_id='hamid'
                     AND ref.legacy_id=?''', (dev_task_id,)
            ).fetchone()['status'],
            'done',
        )

        # Verification is a shared Trosa fact, not an Agent-side cache.
        verification_result = {
            'email': 'canonical-prospect@canonical-sela.example',
            'normalized': 'canonical-prospect@canonical-sela.example',
            'status': 'valid', 'category': '可以尝试发送',
            'deliverability_status': 'likely_deliverable', 'confidence': 'medium',
            'address_type': 'person', 'risk_flags': [], 'reasons': ['rehearsal'],
            'evidence': [], 'mx': [], 'checked_at': '2026-09-20 11:00:00',
        }
        with mock.patch.object(
            module, '_verify_email_with_original_rules', return_value=verification_result
        ):
            verified = client.post(
                f'/api/integrations/sela/prospects/{source_id}/email-verification',
                json={'email': verification_result['email']},
            )
        self.assertEqual(verified.status_code, 200, verified.get_json())
        self.assertEqual(
            self.connection.execute(
                "SELECT deliverability_status FROM trosa.email_verifications WHERE email=?",
                (verification_result['email'],),
            ).fetchone()['deliverability_status'],
            'likely_deliverable',
        )

        canonical = self.connection.execute(
            '''SELECT a.id AS account_id, a.display_name, c.canonical_name,
                      profile.source_id, message.subject, message.provider_message_id,
                      message.reply_status, count(delivery.id) AS delivery_events
                 FROM trosa.account_legacy_refs ref
                 JOIN trosa.accounts a ON a.id=ref.account_id
                 JOIN core.companies c ON c.id=a.company_id
                 JOIN trosa.agent_prospect_profiles profile
                   ON profile.organization_id=ref.organization_id
                  AND profile.legacy_user_id=ref.legacy_user_id
                  AND profile.customer_id=ref.legacy_customer_id
                 JOIN trosa.outreach_messages message ON message.account_id=a.id
                 LEFT JOIN trosa.email_delivery_events delivery
                   ON delivery.outreach_message_id=message.id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id=? AND ref.legacy_customer_id=?
                GROUP BY a.id, a.display_name, c.canonical_name,
                         profile.source_id, message.subject, message.provider_message_id,
                         message.reply_status''',
            ('hamid', prospect_customer_id),
        ).fetchone()
        self.assertEqual(canonical['display_name'], 'Canonical Sela Prospect Co')
        self.assertEqual(canonical['canonical_name'], 'Canonical Sela Prospect Co')
        self.assertEqual(canonical['source_id'], source_id)
        self.assertEqual(canonical['provider_message_id'], 'pg-sela-canonical-outbound-1')
        self.assertEqual(canonical['reply_status'], 'pending')
        self.assertEqual(canonical['delivery_events'], 1)

        # The Sela existing-customer follow-up interface is retired; its
        # endpoints must be gone and must not create proposal/Inbox state.
        # The SPA static catch-all answers 405 for an unmapped POST, so an
        # absent endpoint may surface as 404 (unmapped GET) or 405 (unmapped
        # POST) as well as the normal 401/403 auth rejection.
        for method, path in (('get', '/api/integrations/sela/customers/1/context'),
                             ('post', '/api/integrations/sela/follow-up')):
            response = getattr(client, method)(
                path, headers={'X-Idempotency-Key': 'pg-sela-follow-up-1'})
            self.assertIn(response.status_code, (401, 403, 404, 405), response.get_json())
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM audit.agent_proposals WHERE source='sela_follow_up'"
            ).fetchone()[0],
            0,
        )

        # Replies update the canonical timeline, outreach message, and the
        # integration receipt exactly once, even when replayed.
        reply_payload = {
            'candidate_id': source_id,
            'trosa_id': prospect_customer_id,
            'reply': {
                'body': 'Please send the acrylic sheet specification.',
                'subject': 'Re: Acrylic sheet supply introduction',
                'from': 'Canonical Prospect Buyer <canonical-prospect@canonical-sela.example>',
                'message_id': 'pg-sela-canonical-reply-1',
                'received_at': '2026-09-21T09:30:00+08:00',
            },
            'action': {
                'route': 'FOLLOW_UP',
                'intent': 'INTERESTED',
                'event': 'INTERESTED',
                'name': 'send specification',
                'reason': 'Prospect asked for the specification.',
                'next_task': {
                    'title': 'Send canonical prospect specification',
                    'due_date': '2026-09-27',
                },
            },
            'idempotency_key': 'pg-sela-reply-1',
        }
        replied = client.post(
            '/api/integrations/sela/reply',
            headers={'X-Idempotency-Key': 'pg-sela-reply-1'},
            json=reply_payload,
        )
        self.assertEqual(replied.status_code, 200, replied.get_json())
        replayed_reply = client.post(
            '/api/integrations/sela/reply',
            headers={'X-Idempotency-Key': 'pg-sela-reply-1'},
            json=reply_payload,
        )
        self.assertEqual(replayed_reply.status_code, 200, replayed_reply.get_json())
        self.assertEqual(replayed_reply.get_json()['activity_id'], replied.get_json()['activity_id'])
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.timeline_events event "
                "JOIN trosa.account_legacy_refs ref ON ref.account_id=event.account_id "
                "WHERE ref.legacy_user_id=? AND ref.legacy_customer_id=? "
                "AND event.event_type='customer_reply' AND event.source_reference=?",
                ('hamid', prospect_customer_id, 'pg-sela-canonical-reply-1'),
            ).fetchone()[0],
            1,
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT reply_status FROM trosa.outreach_messages WHERE provider_message_id=?",
                ('pg-sela-canonical-outbound-1',),
            ).fetchone()['reply_status'],
            'replied',
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM audit.integration_receipts WHERE integration=? AND idempotency_key=?",
                ('sela', 'hamid:pg-sela-reply-1'),
            ).fetchone()[0],
            1,
        )

        # Sela human needs are Inbox facts and their resolution is an explicit
        # timeline decision, not Agent-local state.
        need = client.post(
            '/api/integrations/sela/needs',
            headers={'X-Idempotency-Key': 'pg-sela-need-1'},
            json={
                'request': {
                    'source_id': source_id,
                    'customer_id': prospect_customer_id,
                    'need': 'Approve sending the requested specification.',
                    'context': 'The prospect replied with a concrete request.',
                    'proposal': 'Send the current specification PDF.',
                    'kind': 'DECISION',
                    'severity': 'AMBER',
                    'dedupe_key': 'pg-sela-need-dedupe-1',
                },
            },
        )
        self.assertEqual(need.status_code, 200, need.get_json())
        need_id = need.get_json()['item']['trosa_inbox_id']
        listed_needs = client.get('/api/integrations/sela/needs?status=open')
        self.assertEqual(listed_needs.status_code, 200, listed_needs.get_json())
        self.assertTrue(any(item['trosa_inbox_id'] == need_id for item in listed_needs.get_json()['needs']))
        resolved_need = client.post(
            f'/api/integrations/sela/needs/{need_id}/resolve',
            headers={'X-Idempotency-Key': 'pg-sela-need-resolve-1'},
            json={
                'action': 'approve',
                'resolution': 'Approved after reviewing the concrete request.',
            },
        )
        self.assertEqual(resolved_need.status_code, 200, resolved_need.get_json())
        self.assertEqual(
            self.connection.execute(
                "SELECT status FROM trosa.inbox_items item "
                "JOIN trosa.legacy_row_refs ref ON ref.target_id=item.id "
                "WHERE ref.table_name='inbox_items' AND ref.legacy_user_id=? AND ref.legacy_id=?",
                ('hamid', need_id),
            ).fetchone()['status'],
            'resolved',
        )
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.timeline_events event "
                "JOIN trosa.account_legacy_refs ref ON ref.account_id=event.account_id "
                "WHERE ref.legacy_user_id=? AND ref.legacy_customer_id=? "
                "AND event.event_type='agent_decision'",
                ('hamid', prospect_customer_id),
            ).fetchone()[0],
            0,
        )

        exclusion = client.post(
            '/api/integrations/sela/exclusions',
            headers={'X-Idempotency-Key': 'pg-sela-exclusion-1'},
            json={'record': {
                'source': 'sela_registry',
                'source_id': 'pg-sela-exclusion-1',
                'canonical_name': 'Canonical Excluded Supplier',
                'domains': ['excluded-supplier.example'],
                'reason': 'Supplier is outside the target market.',
            }},
        )
        self.assertEqual(exclusion.status_code, 200, exclusion.get_json())
        self.assertEqual(
            self.connection.execute(
                "SELECT count(*) FROM trosa.business_exclusions WHERE source=? AND source_id=?",
                ('sela_registry', 'pg-sela-exclusion-1'),
            ).fetchone()[0],
            1,
        )
        exclusions = client.get('/api/integrations/sela/exclusions')
        self.assertEqual(exclusions.status_code, 200, exclusions.get_json())
        self.assertTrue(any(item['source_id'] == 'pg-sela-exclusion-1'
                            for item in exclusions.get_json()['records']))

    def test_sela_ownership_coverage_includes_inactive_and_rejects_unresolved_accounts(self):
        module = self._app_module()
        user_id, company_id, account_id, other_org, other_user = (str(uuid.uuid4()) for _ in range(5))
        try:
            self.connection.execute(
                "INSERT INTO identity.users (id, organization_id, legacy_user_id, display_name, status) "
                "VALUES (?, trosa.compat_org_id(), ?, ?, 'inactive')",
                (user_id, 'rehearsal-inactive-owner', 'Inactive Owner'))
            self.connection.execute(
                "INSERT INTO core.companies (id, organization_id, canonical_name, normalized_name, website) "
                "VALUES (?, trosa.compat_org_id(), ?, ?, ?)",
                (company_id, 'Coverage Company', 'coverage company', 'https://coverage-owner.test'))
            self.connection.execute(
                "INSERT INTO trosa.accounts (id, organization_id, company_id, owner_user_id) "
                "VALUES (?, trosa.compat_org_id(), ?, ?)", (account_id, company_id, user_id))
            body = module._sela_company_ownership_snapshot(self.connection, domain='coverage-owner.test')
            self.assertIn('rehearsal-inactive-owner', body['checked_owners'])
            self.assertEqual(body['matches'][0]['accounts'][0]['owner_username'], 'rehearsal-inactive-owner')
            self.connection.execute('INSERT INTO identity.organizations (id, name) VALUES (?, ?)',
                                    (other_org, 'Other organization'))
            self.connection.execute(
                'INSERT INTO identity.users (id, organization_id, legacy_user_id, display_name) VALUES (?, ?, ?, ?)',
                (other_user, other_org, 'foreign-owner', 'Foreign Owner'))
            self.connection.execute('UPDATE trosa.accounts SET owner_user_id=? WHERE id=?', (other_user, account_id))
            with self.assertRaisesRegex(RuntimeError, '负责人'):
                module._sela_company_ownership_snapshot(self.connection, domain='unrelated.test')
            self.connection.execute('UPDATE trosa.accounts SET owner_user_id=? WHERE id=?', (user_id, account_id))
            self.connection.execute('UPDATE identity.users SET legacy_user_id=NULL WHERE id=?', (user_id,))
            with self.assertRaisesRegex(RuntimeError, '负责人'):
                module._sela_company_ownership_snapshot(self.connection, domain='unrelated.test')
        finally:
            self.connection.rollback()

    def test_sela_ownership_name_guard_matches_other_owner_without_domain(self):
        module = self._app_module()
        company_id, account_id = str(uuid.uuid4()), str(uuid.uuid4())
        unique = uuid.uuid4().hex
        try:
            self.connection.execute(
                "INSERT INTO core.companies (id, organization_id, canonical_name, normalized_name, website) "
                "VALUES (?, trosa.compat_org_id(), ?, ?, '')",
                (company_id, f'Acme {unique} Co', f'acme {unique} co'))
            self.connection.execute(
                "INSERT INTO trosa.accounts (id, organization_id, company_id, owner_user_id) "
                "SELECT ?, trosa.compat_org_id(), ?, id FROM identity.users "
                "WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='amy'",
                (account_id, company_id))
            with module.app.app_context():
                module.g.current_user = 'hamid'
                body = module._sela_company_ownership_snapshot(
                    self.connection, name=f'Acme {unique} & Co')
            match = next(row for row in body['matches'] if row['company_id'] == company_id)
            self.assertEqual(match['matched_by'], ['name'])
            self.assertEqual(match['accounts'][0]['owner_username'], 'amy')
        finally:
            self.connection.rollback()

    def test_sela_company_ownership_lookup_is_org_wide_audited_and_minimal(self):
        import db
        import trosa_domain

        module = self._app_module()
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            amy_id = trosa_domain.create_customer(amy_connection, values={
                'name': 'CRISTACRYL SAS', 'company': 'CRISTACRYL SAS',
                'website': 'https://www.cristacryl.com',
            })
            amy_connection.commit()
        finally:
            amy_connection.close()
            db.set_db_user('hamid')

        client = module.app.test_client()
        with mock.patch.object(module, '_integration_token_matches', return_value=True):
            found = client.get('/api/integrations/sela/company-ownership?domain=cristacryl.com&name=Cristacryl',
                               headers={'Authorization': 'Bearer rehearsal-only'})
            missing = client.get('/api/integrations/sela/company-ownership?domain=never-held.rehearsal')
        self.assertEqual(found.status_code, 200, found.get_json())
        body = found.get_json()
        self.assertEqual(body['scope'], 'org')
        self.assertIn('amy', body['checked_owners'])
        self.assertEqual(body['total_owners'], len(body['checked_owners']))
        self.assertTrue(body['matched'])
        account = next(account for company in body['matches'] for account in company['accounts']
                       if account['owner_username'] == 'amy')
        self.assertTrue(account['account_id'])
        self.assertNotIn('email', json.dumps(body).lower())
        self.assertNotIn('notes', json.dumps(body).lower())
        self.assertNotIn('amount', json.dumps(body).lower())
        self.assertEqual(missing.status_code, 200, missing.get_json())
        self.assertEqual(missing.get_json()['scope'], 'org')
        self.assertEqual(missing.get_json()['matches'], [])
        audit = self.connection.execute(
            "SELECT key_hash FROM audit.sela_company_ownership_lookups WHERE requested_by='hamid' "
            "ORDER BY created_at DESC LIMIT 1"
        ).fetchone()
        self.assertTrue(audit)
        self.assertNotIn('cristacryl.com', audit['key_hash'])
        self.assertNotEqual(int(amy_id), 0)

    def test_sela_prospect_create_cannot_make_second_owner_account(self):
        import db
        import trosa_domain

        module = self._app_module()
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            amy_id = trosa_domain.create_customer(amy_connection, values={
                'name': 'Cross Owner CRISTACRYL', 'company': 'CRISTACRYL SAS',
                'website': 'https://www.cristacryl.com',
            })
            amy_connection.execute(
                '''INSERT INTO core.company_domains
                   (id, company_id, normalized_domain, is_primary, verification_status)
                   SELECT ?, account.company_id, 'cristacryl.com', true, 'verified'
                     FROM trosa.account_legacy_refs ref
                     JOIN trosa.accounts account ON account.id=ref.account_id
                    WHERE ref.organization_id=trosa.compat_org_id()
                      AND ref.legacy_user_id='amy' AND ref.legacy_customer_id=?''',
                (str(uuid.uuid4()), amy_id),
            )
            amy_connection.commit()
        finally:
            amy_connection.close()
            db.set_db_user('hamid')

        with module.app.app_context():
            module.g.current_user = 'hamid'
            result = module._sela_upsert_prospect(self.connection, {
                'source_id': 'cross-owner-create-rehearsal',
                'company': 'Cristacryl', 'website': 'https://cristacryl.com/',
                'contact': {'email': 'buyer@cristacryl.com'},
            })
        self.assertEqual(result.get('status'), 'REVIEW', result)
        self.assertEqual(result.get('reason'), 'CROSS_OWNER_COMPANY', result)
        self.connection.rollback()
        company_count = self.connection.execute(
            "SELECT count(*) FROM core.company_domains WHERE normalized_domain='cristacryl.com'"
        ).fetchone()[0]
        self.assertEqual(company_count, 1)

    def test_sela_customer_creation_marks_account_before_database_guard(self):
        import trosa_domain

        customer_id = trosa_domain.create_customer(self.connection, values={
            'name': 'Sela Marker Regression', 'company': 'Sela Marker Regression',
            'website': 'https://marker-regression.example',
            'import_source': 'sela-v2', 'external_source': 'sela',
        })
        account = self.connection.execute(
            '''SELECT account.legacy_payload FROM trosa.account_legacy_refs ref
               JOIN trosa.accounts account ON account.id=ref.account_id
               WHERE ref.organization_id=trosa.compat_org_id()
                 AND ref.legacy_user_id='hamid' AND ref.legacy_customer_id=?''',
            (customer_id,),
        ).fetchone()
        self.assertEqual(account['legacy_payload'].get('import_source'), 'sela-v2')
        self.assertEqual(account['legacy_payload'].get('external_source'), 'sela')
        self.connection.rollback()

    def test_ownership_lookup_finds_website_without_domain_registry_and_alias(self):
        import db
        import trosa_domain

        module = self._app_module()
        db.set_db_user('amy')
        connection = db.get_db()
        try:
            customer_id = trosa_domain.create_customer(connection, values={
                'name': 'Website Only Legal', 'company': 'Website Only Legal',
                'website': 'https://www.website-only.example/path',
            })
            company_id = connection.execute(
                '''SELECT account.company_id FROM trosa.account_legacy_refs ref
                   JOIN trosa.accounts account ON account.id=ref.account_id
                   WHERE ref.organization_id=trosa.compat_org_id()
                     AND ref.legacy_user_id='amy' AND ref.legacy_customer_id=?''',
                (customer_id,),
            ).fetchone()['company_id']
            connection.execute('DELETE FROM core.company_domains WHERE company_id=?', (company_id,))
            connection.execute(
                '''INSERT INTO core.company_aliases
                   (id, company_id, alias, normalized_alias, source, confidence)
                   VALUES (?, ?, 'Website Alias', 'website alias', 'rehearsal', 'confirmed')''',
                (str(uuid.uuid4()), company_id),
            )
            with module.app.app_context():
                module.g.current_user = 'amy'
                by_domain = module._sela_company_ownership_snapshot(
                    connection, domain='unrelated.example', domains=['website-only.example'])
                by_alias = module._sela_company_ownership_snapshot(connection, name='Website Alias')
            for result in (by_domain, by_alias):
                match = next(row for row in result['matches'] if row['company_id'] == str(company_id))
                self.assertEqual(match['accounts'][0]['owner_username'], 'amy')
            self.assertIn('domain', next(row for row in by_domain['matches']
                                        if row['company_id'] == str(company_id))['matched_by'])
        finally:
            connection.rollback()
            connection.close()
            db.set_db_user('hamid')

    def test_sela_prospect_create_is_serialized_against_concurrent_owner_claim(self):
        import db
        import trosa_domain
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event

        module = self._app_module()
        amy_ready = Event()
        allow_amy_commit = Event()
        hamid_checked = Event()

        def amy_claim():
            db.set_db_user('amy')
            connection = db.get_db()
            try:
                customer_id = trosa_domain.create_customer(connection, values={
                    'name': 'Race Plastics', 'company': 'Race Plastics',
                    'website': 'https://raceplastics.example',
                })
                amy_ready.set()
                if not allow_amy_commit.wait(10):
                    raise RuntimeError('test did not release Amy transaction')
                connection.commit()
                return customer_id
            finally:
                connection.close()
                db.set_db_user('hamid')

        def hamid_sela_create():
            db.set_db_user('hamid')
            connection = db.get_db()
            try:
                with module.app.app_context():
                    module.g.current_user = 'hamid'
                    result = module._sela_upsert_prospect(connection, {
                        'source_id': 'cross-owner-race-rehearsal',
                        'company': 'Race Plastics', 'website': 'https://raceplastics.example',
                        'contact': {'email': 'buyer@raceplastics.example'},
                    })
                    connection.commit()
                    return result
            finally:
                connection.close()
                db.set_db_user('hamid')

        real_snapshot = module._sela_company_ownership_snapshot

        def snapshot_then_signal(*args, **kwargs):
            result = real_snapshot(*args, **kwargs)
            hamid_checked.set()
            return result

        with ThreadPoolExecutor(max_workers=2) as pool:
            amy_future = pool.submit(amy_claim)
            try:
                self.assertTrue(amy_ready.wait(10), 'Amy account was not staged in the rehearsal DB')
                with mock.patch.object(module, '_sela_company_ownership_snapshot', side_effect=snapshot_then_signal):
                    hamid_future = pool.submit(hamid_sela_create)
                    self.assertTrue(hamid_checked.wait(10), 'Sela did not complete its initial owner read')
                    allow_amy_commit.set()
                    amy_future.result(timeout=20)
                    result = hamid_future.result(timeout=20)
            finally:
                # Always release the staged owner transaction before the pool
                # waits for worker shutdown, including on assertion failure.
                allow_amy_commit.set()
        self.assertEqual(result.get('status'), 'REVIEW', result)
        self.assertEqual(result.get('reason'), 'CROSS_OWNER_COMPANY', result)
        self.connection.rollback()
        # Canonical customer creation stores the website on the company; a
        # corresponding company_domains row is not required.
        ownership = self.connection.execute(
            "SELECT count(*) FILTER (WHERE owner.legacy_user_id='amy') AS amy_count, "
            "count(*) FILTER (WHERE owner.legacy_user_id='hamid' "
            "AND account.legacy_payload->>'import_source'='sela-v2' "
            "AND account.legacy_payload->>'external_source'='sela') AS hamid_sela_count "
            "FROM trosa.accounts account "
            "JOIN core.companies company ON company.id=account.company_id "
            "JOIN identity.users owner ON owner.id=account.owner_user_id "
            "WHERE account.organization_id=trosa.compat_org_id() AND ("
            "trosa.sela_company_domain_key(company.website)='raceplastics.example' OR "
            "trosa.sela_company_name_key(company.canonical_name)="
            "trosa.sela_company_name_key('Race Plastics'))"
        ).fetchone()
        self.assertEqual(ownership['amy_count'], 1)
        self.assertEqual(ownership['hamid_sela_count'], 0)

    def test_sela_account_guard_matches_second_host_in_foreign_company_website(self):
        """A second website host must prevent a direct cross-owner Sela insert."""
        connection = self.connection
        suffix = uuid.uuid4().hex
        primary_host = f'primary-{suffix}.cross-owner.test'
        shared_host = f'shared-{suffix}.cross-owner.test'
        amy_company_id, candidate_company_id = str(uuid.uuid4()), str(uuid.uuid4())
        try:
            organization_id = connection.execute(
                'SELECT trosa.compat_org_id() AS organization_id',
            ).fetchone()['organization_id']
            owners = {
                row['legacy_user_id']: row['id']
                for row in connection.execute(
                    """SELECT legacy_user_id, id FROM identity.users
                       WHERE organization_id=trosa.compat_org_id()
                         AND legacy_user_id IN ('amy', 'hamid')"""
                ).fetchall()
            }
            self.assertEqual(set(owners), {'amy', 'hamid'})
            for company_id, name, website in (
                (amy_company_id, f'Amy Website Owner {suffix}',
                 f'https://{primary_host}; https://{shared_host}'),
                (candidate_company_id, f'Different Sela Candidate {suffix}',
                 f'https://{shared_host}'),
            ):
                connection.execute(
                    '''INSERT INTO core.companies
                       (id, organization_id, canonical_name, normalized_name, website)
                       VALUES (?, ?, ?, trosa.sela_company_name_key(?), ?)''',
                    (company_id, organization_id, name, name, website),
                )
            connection.execute(
                '''INSERT INTO trosa.accounts (id, organization_id, company_id, owner_user_id)
                   VALUES (?, ?, ?, ?)''',
                (str(uuid.uuid4()), organization_id, amy_company_id, owners['amy']),
            )
            with self.assertRaisesRegex(Exception, 'CROSS_OWNER_COMPANY'):
                connection.execute(
                    '''INSERT INTO trosa.accounts
                       (id, organization_id, company_id, owner_user_id, legacy_payload)
                       VALUES (?, ?, ?, ?, '{"import_source":"sela-v2","external_source":"sela"}'::jsonb)''',
                    (str(uuid.uuid4()), organization_id, candidate_company_id, owners['hamid']),
                )
        finally:
            connection.rollback()

    def test_sela_account_guard_matches_candidate_aliases_to_foreign_canonical_and_alias(self):
        import db
        import trosa_domain

        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            amy_id = trosa_domain.create_customer(amy_connection, values={
                'name': 'Alias Legal Name', 'company': 'Alias Legal Name', 'website': '',
            })
            company_id = amy_connection.execute(
                '''SELECT account.company_id FROM trosa.account_legacy_refs ref
                     JOIN trosa.accounts account ON account.id=ref.account_id
                    WHERE ref.organization_id=trosa.compat_org_id()
                      AND ref.legacy_user_id='amy' AND ref.legacy_customer_id=?''',
                (amy_id,),
            ).fetchone()['company_id']
            alias_key = amy_connection.execute(
                'SELECT trosa.sela_company_name_key(?) AS name_key', ('Existing Friendly Brand',),
            ).fetchone()['name_key']
            amy_connection.execute(
                '''INSERT INTO core.company_aliases
                   (id, company_id, alias, normalized_alias, source, confidence)
                   VALUES (?, ?, ?, ?, 'rehearsal', 'confirmed')''',
                (str(uuid.uuid4()), company_id, 'Existing Friendly Brand', alias_key),
            )
            amy_connection.commit()
        finally:
            amy_connection.close()
            db.set_db_user('hamid')

        for alias in ('Alias Legal Name', 'Existing Friendly Brand'):
            with self.subTest(alias=alias), self.assertRaisesRegex(Exception, 'CROSS_OWNER_COMPANY'):
                self._insert_sela_account(self.connection, name='Different Sela Display Name', aliases=[alias])
            self.connection.rollback()

    def test_secondary_domain_claim_is_serialized_before_sela_account_insert(self):
        import db
        import trosa_domain
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event

        amy_ready = Event()
        release_amy = Event()
        hamid_attempting = Event()
        hamid_done = Event()
        shared_domain = 'secondary-race.cross-owner.test'

        def amy_claim():
            db.set_db_user('amy')
            connection = db.get_db()
            try:
                customer_id = trosa_domain.create_customer(connection, values={
                    'name': 'Multi Host Owner', 'company': 'Multi Host Owner', 'website': '',
                })
                company_id = connection.execute(
                    '''SELECT account.company_id FROM trosa.account_legacy_refs ref
                         JOIN trosa.accounts account ON account.id=ref.account_id
                        WHERE ref.organization_id=trosa.compat_org_id()
                          AND ref.legacy_user_id='amy' AND ref.legacy_customer_id=?''',
                    (customer_id,),
                ).fetchone()['company_id']
                connection.execute(
                    '''INSERT INTO core.company_domains
                       (id, company_id, normalized_domain, is_primary, verification_status)
                       VALUES (?, ?, ?, false, 'verified')''',
                    (str(uuid.uuid4()), company_id, shared_domain),
                )
                amy_ready.set()
                if not release_amy.wait(10):
                    raise RuntimeError('test did not release Amy identity transaction')
                connection.commit()
                return 'committed'
            finally:
                connection.close()
                db.set_db_user('hamid')

        def sela_claim():
            db.set_db_user('hamid')
            connection = db.get_db()
            try:
                hamid_attempting.set()
                self._insert_sela_account(connection, name='Unrelated Sela Brand', domains=[shared_domain])
                connection.commit()
                return 'created'
            except Exception as exc:
                connection.rollback()
                return str(exc)
            finally:
                hamid_done.set()
                connection.close()
                db.set_db_user('hamid')

        with ThreadPoolExecutor(max_workers=2) as pool:
            amy_future = pool.submit(amy_claim)
            try:
                self.assertTrue(amy_ready.wait(10), 'Amy secondary domain was not staged')
                sela_future = pool.submit(sela_claim)
                self.assertTrue(hamid_attempting.wait(10), 'Sela did not attempt the secondary-domain claim')
                self.assertFalse(hamid_done.wait(0.25), 'Sela passed the uncommitted secondary-domain lock')
                release_amy.set()
                self.assertEqual(amy_future.result(timeout=20), 'committed')
                result = sela_future.result(timeout=20)
            finally:
                release_amy.set()
        self.assertIn('CROSS_OWNER_COMPANY', result)

    def test_alias_claim_is_serialized_before_sela_account_insert(self):
        import db
        import trosa_domain
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event

        amy_ready = Event()
        release_amy = Event()
        hamid_attempting = Event()
        hamid_done = Event()
        shared_alias = 'Shared Cross Owner Alias'

        def amy_claim():
            db.set_db_user('amy')
            connection = db.get_db()
            try:
                customer_id = trosa_domain.create_customer(connection, values={
                    'name': 'Alias Race Owner', 'company': 'Alias Race Owner', 'website': '',
                })
                company_id = connection.execute(
                    '''SELECT account.company_id FROM trosa.account_legacy_refs ref
                         JOIN trosa.accounts account ON account.id=ref.account_id
                        WHERE ref.organization_id=trosa.compat_org_id()
                          AND ref.legacy_user_id='amy' AND ref.legacy_customer_id=?''',
                    (customer_id,),
                ).fetchone()['company_id']
                alias_key = connection.execute(
                    'SELECT trosa.sela_company_name_key(?) AS name_key', (shared_alias,),
                ).fetchone()['name_key']
                connection.execute(
                    '''INSERT INTO core.company_aliases
                       (id, company_id, alias, normalized_alias, source, confidence)
                       VALUES (?, ?, ?, ?, 'rehearsal', 'confirmed')''',
                    (str(uuid.uuid4()), company_id, shared_alias, alias_key),
                )
                amy_ready.set()
                if not release_amy.wait(10):
                    raise RuntimeError('test did not release Amy alias transaction')
                connection.commit()
                return 'committed'
            finally:
                connection.close()
                db.set_db_user('hamid')

        def sela_claim():
            db.set_db_user('hamid')
            connection = db.get_db()
            try:
                hamid_attempting.set()
                self._insert_sela_account(connection, name='Unrelated Alias Candidate', aliases=[shared_alias])
                connection.commit()
                return 'created'
            except Exception as exc:
                connection.rollback()
                return str(exc)
            finally:
                hamid_done.set()
                connection.close()
                db.set_db_user('hamid')

        with ThreadPoolExecutor(max_workers=2) as pool:
            amy_future = pool.submit(amy_claim)
            try:
                self.assertTrue(amy_ready.wait(10), 'Amy alias was not staged')
                sela_future = pool.submit(sela_claim)
                self.assertTrue(hamid_attempting.wait(10), 'Sela did not attempt the alias claim')
                self.assertFalse(hamid_done.wait(0.25), 'Sela passed the uncommitted alias lock')
                release_amy.set()
                self.assertEqual(amy_future.result(timeout=20), 'committed')
                result = sela_future.result(timeout=20)
            finally:
                release_amy.set()
        self.assertIn('CROSS_OWNER_COMPANY', result)

    def test_sela_exclusion_snapshot_issues_the_same_reads_for_any_customer_count(self):
        """The snapshot build is a fixed set of batch reads, not one per contacted Customer."""
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        run = uuid.uuid4().hex[:8]
        created = []

        def remove_created():
            # The rehearsal DB is shared with the browser acceptance that follows
            # in the gate; leftover live customers push its fixture row off the
            # first ledger page.  Soft-delete what this test made.
            for customer_id in created:
                client.delete(f'/api/customers/{customer_id}')

        self.addCleanup(remove_created)

        def contacted(index, sent_on):
            source_id = f'pg-excl-{run}-{index}'
            published = client.post(
                '/api/integrations/sela/prospects',
                headers={'X-Idempotency-Key': f'pg-excl:{source_id}'},
                json={'prospect': {
                    'source_id': source_id, 'company': f'{source_id} Co',
                    'website': f'https://{source_id}.example/', 'country': 'US',
                    'business_type': 'acrylic fabricator', 'status': 'READY TO CONTACT',
                    'contact': {'name': 'Buyer', 'email': f'buyer@{source_id}.example'},
                    'subject': 'Intro', 'email_draft': 'Hello.',
                    'outreach_status': 'SENT', 'sent_at': sent_on,
                }},
            )
            self.assertEqual(published.status_code, 200, published.get_json())
            customer_id = published.get_json()['trosa_id']
            created.append(customer_id)
            recorded = client.post(f'/api/customers/{customer_id}/follow_history', json={
                'activity_content': '客户回复：请报价', 'direction': 'inbound',
                'follow_date': '2026-10-02',
            })
            self.assertEqual(recorded.status_code, 200, recorded.get_json())
            return customer_id

        def build():
            with mock.patch.object(self.connection, 'execute', wraps=self.connection.execute) as execute:
                with module.app.test_request_context():
                    records = module._sela_exclusion_snapshot_records(self.connection)
            return execute.call_count, records

        ids = [contacted(index, f'2026-10-0{index + 1}T10:00:00+08:00') for index in range(2)]
        small, small_records = build()
        ids += [contacted(index, f'2026-10-0{(index % 8) + 1}T10:00:00+08:00') for index in range(2, 6)]
        large, large_records = build()
        self.assertGreaterEqual(len(large_records), len(small_records) + 4)
        self.assertEqual(small, large)
        self.assertLess(large, 40)
        # Same latest outreach date the per-Customer reader reports.
        by_id = {record['id']: record for record in large_records if record.get('source') == 'trosa_customer'}
        for customer_id in ids:
            outreach = module._modern_outreach_rows(self.connection, customer_id=customer_id)
            expected = str((outreach[0] if outreach else {}).get('sent_date') or '')
            self.assertTrue(expected)
            self.assertEqual(by_id[customer_id]['latest_outreach_date'], expected)
        # Conditional read: unchanged -> 304 with no body; a new communication invalidates.
        first = client.get('/api/integrations/sela/exclusions')
        self.assertEqual(first.status_code, 200)
        cached = client.get('/api/integrations/sela/exclusions', headers={'If-None-Match': first.headers['ETag']})
        self.assertEqual((cached.status_code, cached.get_data()), (304, b''))
        extra = contacted(99, '2026-10-09T10:00:00+08:00')
        changed = client.get('/api/integrations/sela/exclusions', headers={'If-None-Match': first.headers['ETag']})
        self.assertEqual(changed.status_code, 200)
        self.assertIn(extra, {item.get('id') for item in changed.get_json()['records']})

    def test_z_archived_customer_blocks_sela_as_a_do_not_contact_record(self):
        """Archiving means "stop contacting": the block is derived, restore lifts it.

        Runs last (``_z_``) on purpose: it publishes a real prospect, and the
        legacy ids that allocates would otherwise shift the ids the
        customer-binding tests assert on.
        """
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        run = uuid.uuid4().hex[:8]
        source_id = f'pg-arch-{run}'
        published = client.post(
            '/api/integrations/sela/prospects',
            headers={'X-Idempotency-Key': f'pg-arch:{source_id}'},
            json={'prospect': {
                'source_id': source_id, 'company': f'{source_id} Co',
                'website': f'https://{source_id}.example/', 'country': 'US',
                'business_type': 'acrylic fabricator', 'status': 'READY TO CONTACT',
                'contact': {'name': 'Buyer', 'email': f'buyer@{source_id}.example'},
                'subject': 'Intro', 'email_draft': 'Hello.',
                'outreach_status': 'SENT', 'sent_at': '2026-10-03T10:00:00+08:00',
            }},
        )
        self.assertEqual(published.status_code, 200, published.get_json())
        customer_id = published.get_json()['trosa_id']

        def records():
            response = client.get('/api/integrations/sela/exclusions')
            self.assertEqual(response.status_code, 200)
            return response.get_json()['records']

        def archived_mine(items):
            return [record for record in items
                    if record.get('source') == 'trosa_archived_customer'
                    and record.get('source_id') == str(customer_id)]

        def live_mine(items):
            return [record for record in items
                    if record.get('source') == 'trosa_customer' and record.get('id') == customer_id]

        self.assertEqual(len(live_mine(records())), 1)
        self.assertEqual(client.delete(f'/api/customers/{customer_id}').status_code, 200)
        archived = archived_mine(records())
        self.assertEqual(len(archived), 1)
        self.assertEqual((archived[0]['status'], archived[0]['match_policy']), ('do_not_contact', 'hard'))
        self.assertIn(f'{source_id}.example', archived[0]['domains'])
        self.assertEqual(client.post(f'/api/customers/{customer_id}/restore').status_code, 200)
        back = records()
        self.assertEqual(archived_mine(back), [])
        self.assertEqual(len(live_mine(back)), 1)
        # Leave nothing live behind for the acceptance that shares this database.
        self.assertEqual(client.delete(f'/api/customers/{customer_id}').status_code, 200)

    def test_z_paste_only_bounce_is_a_soft_record_and_a_follow_up_is_hard(self):
        """A hand-recorded bounce must not vanish from the exclusion feed.

        Same reason as ``test_z_archived...`` for the ``_z_`` name: it creates
        real Customers, and the legacy ids that allocates would otherwise shift
        the ids the customer-binding tests assert on.
        """
        import trosa_domain

        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        def make(name):
            customer_id = self._create_pg_customer(name)
            self.addCleanup(lambda: client.delete(f'/api/customers/{customer_id}'))
            return customer_id

        def record(customer_id, content):
            trosa_domain.record_external_interaction(
                self.connection, customer_id=customer_id, content=content,
                occurred_on='2026-11-10', direction='outbound', source='manual',
                activity_type='follow_up')
            self.connection.commit()

        def record_for(customer_id):
            with module.app.test_request_context():
                records = module._sela_exclusion_snapshot_records(self.connection)
            return next((item for item in records
                         if item.get('source') == 'trosa_customer'
                         and str(item.get('source_id')) == str(customer_id)), None)

        paste_only = make('PG Paste Bounce')
        record(paste_only, '\n外联邮件退信：ventas@pg-paste.example')
        bounce = record_for(paste_only)
        self.assertIsNotNone(bounce)
        self.assertEqual((bounce['status'], bounce['match_policy']), ('trosa_customer', 'soft'))
        self.assertFalse(bounce['contacted'])
        self.assertEqual(bounce['contact_evidence'], 'bounce_only')

        followed_up = make('PG Bounced Then Called')
        record(followed_up,
               '外联邮件退信：ventas@pg-called.example\n'
               '电话联系上采购 Ana，改用 ana@pg-called.example')
        human = record_for(followed_up)
        self.assertIsNotNone(human)
        self.assertEqual((human['status'], human['match_policy']),
                         ('trosa_customer_contacted', 'hard'))
        self.assertTrue(human['contacted'])

    def test_human_restore_lifts_own_sela_exclusion_and_blocks_sela_reblock(self):
        """Restore deactivates only this prospect's source='sela' row; Sela may not re-block alone."""
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        run = uuid.uuid4().hex[:8]
        source_id = f'pg-restore-{run}'

        def publish(key, subject):
            response = client.post(
                '/api/integrations/sela/prospects',
                headers={'X-Idempotency-Key': key},
                json={'prospect': {
                    'source_id': source_id, 'company': f'{source_id} Co',
                    'website': f'https://{source_id}.example/', 'country': 'US',
                    'business_type': 'acrylic fabricator', 'status': 'READY TO CONTACT',
                    'subject': subject,
                }},
            )
            self.assertEqual(response.status_code, 200, response.get_json())
            return response.get_json()['trosa_id']

        customer_id = publish(f'pg-restore:{run}:one', 'Intro')
        self.addCleanup(lambda: client.delete(f'/api/customers/{customer_id}'))
        legacy = client.post(
            '/api/integrations/sela/exclusions',
            headers={'X-Idempotency-Key': f'pg-restore:{run}:legacy'},
            json={'record': {'source': 'legacy_exclusion_registry', 'source_id': f'cust-{run}',
                             'canonical_name': f'{source_id} Co', 'reason': 'history'}},
        )
        self.assertEqual(legacy.status_code, 200, legacy.get_json())

        def block(key):
            return client.post(
                f'/api/integrations/sela/prospects/{source_id}/contact-block',
                headers={'X-Idempotency-Key': key},
                json={'reason': 'Competitor, sells acrylic sheet', 'idempotency_key': key},
            )

        def active(source, sid):
            row = self.connection.execute(
                "SELECT is_active FROM trosa.business_exclusions "
                "WHERE organization_id=trosa.compat_org_id() AND source=? AND source_id=?",
                (source, sid),
            ).fetchone()
            self.connection.commit()
            return None if row is None else int(row['is_active'])

        self.assertEqual(block(f'pg-restore:{run}:block').status_code, 200)
        self.assertEqual(active('sela', source_id), 1)
        restored = client.post(
            f'/api/customers/{customer_id}/agent-prospect/contact-permission',
            json={'permission': 'allowed', 'note': 'human restore'},
        )
        self.assertEqual(restored.status_code, 200, restored.get_json())
        self.assertEqual(active('sela', source_id), 0)
        self.assertEqual(active('legacy_exclusion_registry', f'cust-{run}'), 1)
        records = client.get('/api/integrations/sela/exclusions').get_json()['records']
        self.assertFalse(any(r.get('source') == 'sela' and r.get('source_id') == source_id for r in records))

        publish(f'pg-restore:{run}:resave', 'Second draft')
        refused = block(f'pg-restore:{run}:again')
        self.assertEqual(refused.status_code, 409, refused.get_json())
        self.assertEqual(active('sela', source_id), 0)

        reblocked = client.post(
            f'/api/customers/{customer_id}/agent-prospect/contact-permission',
            json={'permission': 'do_not_contact', 'note': 'human block again'},
        )
        self.assertEqual(reblocked.status_code, 200, reblocked.get_json())
        self.assertEqual(active('sela', source_id), 1)

    def test_shared_address_or_legal_name_asks_a_person_instead_of_creating_a_customer(self):
        """Two brands with different names/hosts but one registered address go to REVIEW."""
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        run = uuid.uuid4().hex[:8]

        def publish(source_id, company, host, **hints):
            response = client.post(
                '/api/integrations/sela/prospects',
                headers={'X-Idempotency-Key': f'pg-identity-hints:{source_id}'},
                json={'prospect': {
                    'source_id': source_id, 'company': company,
                    'website': f'https://{host}/', 'country': 'TR',
                    'business_type': 'acrylic distributor', 'status': 'READY TO CONTACT',
                    'contact': {'name': 'Buyer', 'email': f'buyer@{host}'},
                    'subject': 'Intro', 'email_draft': 'Hello.',
                    **hints,
                }},
            )
            self.assertEqual(response.status_code, 200, response.get_json())
            return response.get_json()

        first = publish(f'pg-hint-{run}', f'Hint Market {run}', f'hint-market-{run}.example',
                        address=f'Ataturk Mah. 12. Sok. No:{run[:3]}5, Basaksehir, Istanbul',
                        legal_name=f'Hint Plastik {run} Ltd. Şti.')
        self.assertEqual(first['status'], 'SYNCED', first)
        customer_id = first['trosa_id']
        self.addCleanup(lambda: client.delete(f'/api/customers/{customer_id}'))
        second = publish(f'pg-hint-{run}-b', f'Ata Hint {run}', f'ata-hint-{run}.example',
                         address=f'ATATURK MAH 12 SOK NO {run[:3]}5 Basaksehir Istanbul')
        self.assertEqual(second['status'], 'REVIEW', second)
        self.assertEqual(second['reason'], 'COMPANY_IDENTITY_SHARED_ENTITY')
        self.assertEqual([c['customer_id'] for c in second['candidates']], [customer_id])
        self.assertEqual(second['candidates'][0]['matched_by'], ['address'])
        third = publish(f'pg-hint-{run}-c', f'Third Hint {run}', f'third-hint-{run}.example',
                        legal_name=f'HINT PLASTIK {run} LTD STI')
        self.assertEqual(third['reason'], 'COMPANY_IDENTITY_SHARED_ENTITY', third)
        # A prospect without clues is unaffected.
        plain = publish(f'pg-hint-{run}-d', f'Plain Hint {run}', f'plain-hint-{run}.example')
        self.assertEqual(plain['status'], 'SYNCED', plain)
        self.addCleanup(lambda: client.delete(f"/api/customers/{plain['trosa_id']}"))

    def test_registered_second_domain_is_the_same_company_and_blocks_outreach(self):
        """A host a person registered for a company identifies that company.

        The hyphen-variant incident: the same company was recorded as ``silverline-plastics``
        (real relationship) and ``silverlineplastic`` (sela prospect).  Once the
        second host is registered on the company, a prospect carrying it must
        reuse the existing Customer and the exclusion must list both hosts with
        the strong ``trosa_customer_contacted`` status.
        """
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        run = uuid.uuid4().hex[:8]
        first_source = f'pg-domain-registry-{run}'
        second_source = f'pg-domain-registry-{run}-b'
        first_host = f'{first_source}.example'
        second_host = f'{second_source}.example'

        def publish(source_id, host, email):
            response = client.post(
                '/api/integrations/sela/prospects',
                headers={'X-Idempotency-Key': f'pg-domain-registry:{source_id}'},
                json={'prospect': {
                    'source_id': source_id, 'company': 'Example Fixture Supply',
                    'website': f'https://{host}/', 'country': 'US',
                    'business_type': 'acrylic distributor', 'status': 'READY TO CONTACT',
                    'contact': {'name': 'Buyer', 'email': email},
                    'subject': 'Intro', 'email_draft': 'Hello.',
                    'outreach_status': 'SENT', 'sent_at': '2026-10-01T10:00:00+08:00',
                }},
            )
            self.assertEqual(response.status_code, 200, response.get_json())
            return response.get_json()

        first = publish(first_source, first_host, f'buyer@{first_host}')
        customer_id = first['trosa_id']
        self.addCleanup(lambda: client.delete(f'/api/customers/{customer_id}'))
        recorded = client.post(f'/api/customers/{customer_id}/follow_history', json={
            'activity_content': '客户回复：请报价', 'direction': 'inbound',
            'follow_date': '2026-10-02',
        })
        self.assertEqual(recorded.status_code, 200, recorded.get_json())

        company_id = self.connection.execute(
            '''SELECT account.company_id FROM trosa.accounts account
                 JOIN trosa.account_legacy_refs ref ON ref.account_id=account.id
                WHERE ref.legacy_customer_id=?''',
            (customer_id,),
        ).fetchone()[0]
        domain_id = str(uuid.uuid4())
        self.connection.execute(
            '''INSERT INTO core.company_domains
                   (id, company_id, normalized_domain, source_url, is_primary, verification_status)
               VALUES (?, ?, ?, '', false, 'verified')''',
            (domain_id, company_id, second_host),
        )
        self.connection.commit()

        second = publish(second_source, second_host, f'buyer@{second_host}')
        # A second sela prospect for the same company is sent back for review
        # instead of becoming a second Customer; identity resolution itself is
        # what this test proves below.
        self.assertEqual(second['status'], 'REVIEW', second)
        self.assertEqual([candidate['customer_id'] for candidate in second['candidates']], [customer_id])

        with module.app.test_request_context():
            matches, error = module._sela_match_customers(self.connection, {
                'company': 'Example Fixture Supply',
                'website': f'https://{second_host}/',
                'contact': {'name': 'Second Buyer', 'email': f'other@{second_host}'},
            })
        self.assertEqual(error, '')
        self.assertEqual([row['id'] for row in matches], [customer_id])
        self.assertIn('domain', matches[0]['matched_by'])

        exclusions = client.get('/api/integrations/sela/exclusions')
        self.assertEqual(exclusions.status_code, 200, exclusions.get_json())
        record = next(item for item in exclusions.get_json()['records']
                      if item.get('record_id') == f'trosa-customer:{customer_id}')
        self.assertEqual(record['status'], 'trosa_customer_contacted')
        self.assertIn(first_host, record['domains'])
        self.assertIn(second_host, record['domains'])

    def test_same_entity_answer_registers_other_brand_and_shows_it_on_the_customer(self):
        """A "same company" answer registers the other brand name and host.

        The next prospect that carries either must resolve to the same Customer,
        and the customer summary lists the other name for the page to show.
        """
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        run = uuid.uuid4().hex[:8]
        source_id = f'pg-same-entity-{run}'
        host = f'{source_id}.example'
        response = client.post(
            '/api/integrations/sela/prospects',
            headers={'X-Idempotency-Key': f'pg-same-entity:{source_id}'},
            json={'prospect': {
                'source_id': source_id, 'company': f'Ata Fixture {run}',
                'website': f'https://{host}/', 'country': 'TR',
                'business_type': 'acrylic distributor', 'status': 'READY TO CONTACT',
                'contact': {'name': 'Buyer', 'email': f'buyer@{host}'},
                'subject': 'Intro', 'email_draft': 'Hello.',
            }},
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        customer_id = response.get_json()['trosa_id']
        self.addCleanup(lambda: client.delete(f'/api/customers/{customer_id}'))

        brand = f'Pleksi Fixture {run}'
        brand_host = f'brand-{run}.example'
        with module.app.test_request_context():
            applied = module._sela_register_company_identity(
                self.connection, customer_id, [('name', brand), ('domain', brand_host)])
            self.connection.commit()
            self.assertEqual(len(applied), 2, applied)
            # Registering twice is harmless.
            module._sela_register_company_identity(
                self.connection, customer_id, [('name', brand), ('domain', brand_host)])
            self.connection.commit()
            # The registered brand name together with its registered host.
            matches, error = module._sela_match_customers(self.connection, {
                'company': brand, 'website': f'https://{brand_host}/',
                'contact': {'name': 'Other', 'email': f'other@{brand_host}'},
            })
            self.assertEqual(error, '')
            self.assertEqual([row['id'] for row in matches], [customer_id])
            # A different company that merely reuses the name stays separate.
            matches, error = module._sela_match_customers(self.connection, {
                'company': brand, 'website': 'https://unrelated-site.example/',
                'contact': {'name': 'Other', 'email': 'other@unrelated-site.example'},
            })
            self.assertEqual((matches, error), ([], ''))
            matches, error = module._sela_match_customers(self.connection, {
                'company': 'Something Else', 'website': f'https://{brand_host}/',
                'contact': {'name': 'Other', 'email': f'other@{brand_host}'},
            })
            self.assertEqual([row['id'] for row in matches], [customer_id])
        summary = client.get(f'/api/customers/{customer_id}/summary')
        self.assertEqual(summary.status_code, 200, summary.get_json())
        self.assertEqual(summary.get_json()['aliases'], [brand])
        # Searching the other brand finds the customer.
        found = client.get('/api/customers', query_string={'search': brand})
        self.assertEqual(found.status_code, 200, found.get_json())
        payload = found.get_json()
        records = payload['customers'] if isinstance(payload, dict) else payload
        self.assertIn(customer_id, [item['id'] for item in records])

    def test_every_registered_name_and_domain_ranks_as_the_same_customer_in_search(self):
        """All names and domains of one company search and rank as equals.

        A registered name must beat companies that only match the same words
        through other fields, and pasting either site host finds the customer.
        """
        import trosa_domain

        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        run = uuid.uuid4().hex[:8]
        company_name = f'Plastics Source {run}'
        brand = f'Acrylic Plexiglass Canada {run}'
        second_host = f'plexiglass-{run}.ca'
        created = []
        try:
            target_id = int(trosa_domain.create_customer(self.connection, values={
                'name': company_name, 'company': company_name, 'country': '加拿大',
                'field': 'PMMA / Acrylic', 'website': f'https://plasticssource-{run}.ca',
            }))
            created.append(target_id)
            for label in ('Acrylic Depot', 'Acrylics By Design'):
                distractor_id = int(trosa_domain.create_customer(self.connection, values={
                    'name': f'{label} {run}', 'company': f'{label} {run}', 'country': '加拿大',
                    'field': 'PMMA / Acrylic',
                }))
                created.append(distractor_id)
            self.connection.commit()
            with module.app.test_request_context():
                module._sela_register_company_identity(
                    self.connection, target_id, [('name', brand), ('domain', second_host)])
                self.connection.commit()

            payload = client.get('/api/customers', query_string={'search': brand}).get_json()
            records = payload['customers'] if isinstance(payload, dict) else payload
            self.assertEqual(records[0]['id'], target_id)
            self.assertEqual(records[0]['match_context']['content'], brand)
            self.assertEqual(records[0]['match_context']['label'], '公司名称')

            for query in (brand, company_name, f'https://{second_host}/', second_host,
                          f'plasticssource-{run}.ca'):
                payload = client.get('/api/customers', query_string={'search': query}).get_json()
                records = payload['customers'] if isinstance(payload, dict) else payload
                self.assertEqual(records[0]['id'], target_id, (query, [item['id'] for item in records[:3]]))
            domain_payload = client.get(
                '/api/customers', query_string={'search': f'https://{second_host}/'}).get_json()
            self.assertEqual(domain_payload['customers'][0]['match_context']['label'], '网站')

            gateway, headers = self._agent_gateway(module, scopes=('crm:read',))
            response = gateway.get('/api/gateway/customers', query_string={'query': brand, 'limit': 25},
                                   headers=headers)
            self.assertEqual(response.status_code, 200, response.get_json())
            customers = response.get_json()['data']['customers']
            self.assertEqual(customers[0]['id'], target_id)
            self.assertEqual(customers[0]['match']['content'], brand)
            self.assertEqual(customers[0]['match']['label'], '公司名称')
        finally:
            with module.app.test_request_context():
                for customer_id in created:
                    client.delete(f'/api/customers/{customer_id}')

    def test_sela_lifecycle_and_structured_request_are_canonical_in_postgres(self):
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        def publish(source_id):
            body = {
                'source_id': source_id, 'company': f'{source_id} Co',
                'website': f'https://{source_id}.example/', 'country': 'US',
                'business_type': 'acrylic fabricator', 'status': 'READY TO CONTACT',
                'contact': {'name': 'Buyer', 'email': f'buyer@{source_id}.example'},
                'subject': 'Intro', 'email_draft': 'Hello.',
            }
            return client.post(
                '/api/integrations/sela/prospects',
                headers={'X-Idempotency-Key': f'pg-live:{source_id}'},
                json={'prospect': body},
            )

        cold = publish('pg-cold-1').get_json()
        won = publish('pg-won-1').get_json()
        module._set_customer_stage(self.connection, customer_ids=[won['trosa_id']], stage='成交')
        self.connection.commit()

        rows = {
            row['id']: row
            for row in client.get('/api/integrations/sela/prospects?limit=100').get_json()['prospects']
        }
        self.assertEqual(rows['pg-cold-1']['lifecycle_stage'], 'cold_prospect')
        self.assertFalse(rows['pg-cold-1']['customer_linked'])
        self.assertEqual(rows['pg-won-1']['lifecycle_stage'], 'customer')
        self.assertTrue(rows['pg-won-1']['customer_linked'])

        # A manually recorded inbound communication uses the same relationship
        # fact in Today and in the Sela prospect projection.
        manual = publish('pg-manual-inbound-boundary').get_json()
        manual_id = manual['trosa_id']
        recorded = client.post(f'/api/customers/{manual_id}/follow_history', json={
            'activity_content': '客户回复：请提供规格资料', 'direction': 'inbound',
            'follow_date': '2026-09-02',
        })
        self.assertEqual(recorded.status_code, 200, recorded.get_json())
        task = client.post(f'/api/customers/{manual_id}/tasks', json={
            'title': '回复客户规格问题', 'due_date': '2026-09-03',
        })
        self.assertEqual(task.status_code, 201, task.get_json())
        task_id = task.get_json()['id']
        today = client.get('/api/reminders/today').get_json()
        self.assertIn(task_id, [item['id'] for item in today])
        rows = {
            row['id']: row
            for row in client.get('/api/integrations/sela/prospects?limit=100').get_json()['prospects']
        }
        self.assertEqual(rows['pg-manual-inbound-boundary']['lifecycle_stage'], 'engaged_lead')
        self.assertTrue(rows['pg-manual-inbound-boundary']['customer_linked'])

        key = 'pg-live:agent-request:1'
        request_body = {'request': {
            'candidate_id': 'pg-cold-1', 'customer_id': cold['trosa_id'], 'company': 'pg-cold-1 Co',
            'kind': 'FACT_GAP', 'severity': 'AMBER', 'need': '缺少关键邮箱',
            'context': '官网无公开邮箱。',
            'missing_facts': [{'field': 'contact_email', 'label': '关键邮箱',
                               'why': '无公开邮箱', 'blocking': True}],
            'decision': {'question': '优先产品线？', 'options': ['板材'], 'recommended': '板材'},
            'evidence': [{'source': '官网', 'quote': '联系我们'}],
            'resume': '补充后继续', 'dedupe_key': key,
        }, 'idempotency_key': key}
        created_need = client.post(
            '/api/integrations/sela/needs', json=request_body,
            headers={'X-Idempotency-Key': key},
        )
        self.assertEqual(created_need.status_code, 200, created_need.get_json())
        item = created_need.get_json()['item']
        self.assertEqual(item['kind'], 'FACT_GAP')
        self.assertEqual(item['missing_facts'][0]['field'], 'contact_email')
        self.assertEqual(item['decision']['options'], ['板材'])
        self.assertEqual(item['resume'], '补充后继续')
        stored = self.connection.execute(
            '''SELECT item.legacy_payload->>'sela_request_json' AS raw
                 FROM trosa.inbox_items item
                 JOIN trosa.legacy_row_refs ref ON ref.target_id=item.id
                WHERE ref.table_name='inbox_items' AND ref.legacy_id=?''',
            (item['trosa_inbox_id'],),
        ).fetchone()['raw']
        self.assertTrue(stored)
        listed = client.get('/api/integrations/sela/needs?status=open').get_json()['needs']
        returned = next(n for n in listed if n['trosa_inbox_id'] == item['trosa_inbox_id'])
        self.assertEqual(returned['missing_facts'][0]['field'], 'contact_email')

    def test_sela_auto_resume_writes_only_an_unsent_draft_and_existing_profile_in_postgres(self):
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        source_id = 'pg-auto-resume-draft'
        created = client.post(
            '/api/integrations/sela/prospects',
            headers={'X-Idempotency-Key': 'pg-auto-resume-prospect'},
            json={'prospect': {
                'source_id': source_id, 'company': 'Auto Resume Plastics',
                'website': 'https://auto-resume.example/', 'country': 'US',
                'business_type': 'acrylic fabricator', 'status': 'READY TO CONTACT',
            }},
        )
        self.assertEqual(created.status_code, 200, created.get_json())
        customer_id = int(created.get_json()['trosa_id'])

        need_key = 'pg-auto-resume-need'
        created_need = client.post(
            '/api/integrations/sela/needs', headers={'X-Idempotency-Key': need_key},
            json={'request': {
                'source_id': source_id, 'customer_id': customer_id,
                'company': 'Auto Resume Plastics', 'kind': 'FACT_GAP',
                'need': '需要确认联系邮箱', 'severity': 'AMBER',
                'missing_facts': [{'field': 'contact_email', 'label': '联系邮箱', 'why': '尚未确认'}],
                'resume': '补充后继续公开研究并准备草稿', 'dedupe_key': need_key,
            }},
        )
        self.assertEqual(created_need.status_code, 200, created_need.get_json())
        inbox_id = int(created_need.get_json()['item']['trosa_inbox_id'])
        question = next(row for row in client.get('/api/inbox').get_json()['questions']
                        if int(row['id']) == inbox_id)
        self.assertEqual(question['subject']['label'], '冷线索')
        answer = client.post(f'/api/inbox/questions/{inbox_id}/respond', json={
            'revision': question['revision'], 'answer': {'fact_0': 'buyer@auto-resume.example'},
            'idempotency_key': 'pg-auto-resume-answer',
        })
        self.assertEqual(answer.status_code, 200, answer.get_json())
        self.assertTrue(answer.get_json()['sela_handoff']['automatic_run'])
        needs = client.get('/api/integrations/sela/needs?status=resolved').get_json()['needs']
        resolved = next(row for row in needs if row['trosa_inbox_id'] == inbox_id)
        answer_hash = module._sela_hash(resolved['human_response'])
        prospects = client.get('/api/integrations/sela/prospects?limit=100').get_json()['prospects']
        target = next(row for row in prospects if row['id'] == source_id)

        result = client.post(
            f'/api/integrations/sela/prospects/{source_id}/resume',
            headers={'X-Idempotency-Key': f'sela:auto-resume:{inbox_id}:{answer_hash}'},
            json={
                'action': 'draft', 'source_id': source_id, 'inbox_id': inbox_id,
                'answer_sha256': answer_hash, 'expected_revision': target['trosa_revision'],
                'research': {
                    'research_reason': '官网公开资料确认其加工亚克力板材。',
                    'qualification_method': '官网公开资料',
                    'qualification_reason': '目标业务符合开发方向。',
                    'evidence': [{'url': 'https://auto-resume.example/about', 'quote': 'We fabricate acrylic sheets.'}],
                    'source_urls': ['https://auto-resume.example/about'],
                },
                'draft': {
                    'recipient_email': 'buyer@auto-resume.example',
                    'subject': 'Acrylic sheet inquiry', 'body': 'Hello, I would like to learn about your product range.',
                },
            },
        )
        self.assertEqual(result.status_code, 200, result.get_json())
        self.assertEqual(result.get_json()['status'], 'SYNCED')
        receipt = client.post(
            f'/api/integrations/sela/needs/{inbox_id}/resume-status',
            json={
                'status': 'completed', 'answer_sha256': answer_hash,
                'run_session_id': 'pg-auto-resume-run', 'summary': '公开研究已完成。',
            },
        )
        self.assertEqual(receipt.status_code, 200, receipt.get_json())
        resolved_need = client.get(
            f'/api/integrations/sela/needs?status=resolved&item_id={inbox_id}'
        ).get_json()['needs']
        self.assertEqual(len(resolved_need), 1)
        self.assertEqual(resolved_need[0]['trosa_inbox_id'], inbox_id)
        handoff = client.get(f'/api/inbox/questions/{inbox_id}/sela-handoff').get_json()
        self.assertEqual(handoff['status'], 'completed')
        recent_runs = client.get('/api/inbox').get_json()['sela_resume_runs']
        recent = next(row for row in recent_runs if row['inbox_id'] == inbox_id)
        self.assertEqual(recent['status'], 'completed')
        self.assertEqual(recent['summary'], '公开研究已完成。')
        profile = self.connection.execute(
            "SELECT research_json::jsonb->>'research_reason' AS reason FROM trosa.agent_prospect_profiles WHERE source_id=?",
            (source_id,),
        ).fetchone()
        self.assertEqual(profile['reason'], '官网公开资料确认其加工亚克力板材。')
        # The human answer commits the email to the Trosa contact before the
        # continuation runs; the draft itself still must not be sent.
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.customer_contacts WHERE customer_id=? '
            "AND lower(trim(email))='buyer@auto-resume.example'", (customer_id,),
        ).fetchone()[0], 1)
        outreach = self.connection.execute(
            '''SELECT message.sent_at, message.contact_method_id, message.subject, message.body,
                      message.legacy_payload->>'recipient_email' AS recipient
                 FROM trosa.outreach_messages message
                 JOIN trosa.legacy_row_refs ref ON ref.target_id=message.id
                WHERE ref.legacy_user_id='hamid' AND ref.table_name='outreach_emails'
                  AND message.legacy_payload->>'external_id'=?''',
            (source_id,),
        ).fetchone()
        self.assertIsNotNone(outreach)
        self.assertIsNone(outreach['sent_at'])
        # The unsent draft is linked to the human-confirmed contact, but it
        # still has no sent date or delivery event.
        self.assertIsNotNone(outreach['contact_method_id'])
        self.assertEqual(outreach['recipient'], 'buyer@auto-resume.example')
        self.assertEqual(self.connection.execute(
            '''SELECT count(*) FROM trosa.email_delivery_events event
                WHERE event.outreach_message_id=(
                    SELECT message.id FROM trosa.outreach_messages message
                    WHERE message.legacy_payload->>'external_id'=? LIMIT 1
                )''', (source_id,),
        ).fetchone()[0], 0)

    def test_sela_inbox_contact_email_save_is_separate_and_undoable_in_postgres(self):
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        source_id = 'pg-inbox-contact-save'
        created = client.post(
            '/api/integrations/sela/prospects',
            headers={'X-Idempotency-Key': 'pg-inbox-contact-save-prospect'},
            json={'prospect': {
                'source_id': source_id, 'company': 'Contact Save Plastics',
                'website': 'https://contact-save.example/', 'country': 'US',
                'business_type': 'acrylic fabricator', 'status': 'READY TO CONTACT',
            }},
        )
        self.assertEqual(created.status_code, 200, created.get_json())
        customer_id = int(created.get_json()['trosa_id'])
        need_key = 'pg-inbox-contact-save-need'
        need = client.post(
            '/api/integrations/sela/needs', headers={'X-Idempotency-Key': need_key},
            json={'request': {
                'source_id': source_id, 'customer_id': customer_id,
                'company': 'Contact Save Plastics', 'kind': 'FACT_GAP',
                'need': '确认联系人邮箱',
                'missing_facts': [{'field': 'contact_email', 'label': '联系邮箱', 'why': '待确认'}],
                'evidence': [{'source': '官网联系页',
                              'quote': '邮箱 buyer@contact-save.example',
                              'source_url': 'https://contact-save.example/contact'}],
                'dedupe_key': need_key,
            }},
        )
        self.assertEqual(need.status_code, 200, need.get_json())
        inbox_id = int(need.get_json()['item']['trosa_inbox_id'])
        question = next(item for item in client.get('/api/inbox').get_json()['questions']
                        if int(item['id']) == inbox_id)
        self.assertEqual(question['sela_contact_save']['customer_id'], customer_id)
        self.assertEqual(question['sela_contact_save']['candidate']['email'], 'buyer@contact-save.example')
        payload = {
            'revision': question['revision'], 'email': 'buyer@contact-save.example',
            'idempotency_key': 'pg-inbox-contact-save-1',
        }
        saved = client.post(f'/api/inbox/questions/{inbox_id}/save-contact-email', json=payload)
        self.assertEqual(saved.status_code, 200, saved.get_json())
        body = saved.get_json()
        self.assertEqual(body['status'], 'saved')
        self.assertFalse(body['email_verified'])
        self.assertTrue(body['undo_token'])
        self.connection.commit()
        contact = self.connection.execute(
            '''SELECT contact.email FROM trosa.contacts contact
                WHERE contact.customer_id=?
                  AND lower(contact.email)=lower(?)''',
            (customer_id, 'buyer@contact-save.example'),
        ).fetchone()
        self.assertEqual(contact['email'], 'buyer@contact-save.example')
        self.assertEqual(self.connection.execute(
            '''SELECT count(*) FROM trosa.email_verifications WHERE lower(email)=lower(?)''',
            ('buyer@contact-save.example',),
        ).fetchone()[0], 0)
        open_request = client.get(f'/api/integrations/sela/needs?status=open&item_id={inbox_id}').get_json()['needs']
        self.assertEqual(len(open_request), 1)
        self.assertIsNone(open_request[0]['human_response'])
        self.assertIsNone(open_request[0]['resume_run'])
        repeated = client.post(f'/api/inbox/questions/{inbox_id}/save-contact-email', json=payload)
        self.assertEqual(repeated.status_code, 200, repeated.get_json())
        self.assertEqual(repeated.get_json(), body)

        undone = client.post('/api/undo/' + body['undo_token'], json={})
        self.assertEqual(undone.status_code, 200, undone.get_json())
        self.connection.commit()
        remaining = self.connection.execute(
            '''SELECT count(*) FROM trosa.contacts contact
                WHERE contact.customer_id=?
                  AND lower(contact.email)=lower(?)''',
            (customer_id, 'buyer@contact-save.example'),
        ).fetchone()[0]
        self.assertEqual(remaining, 0)
        open_request = client.get(f'/api/integrations/sela/needs?status=open&item_id={inbox_id}').get_json()['needs']
        self.assertEqual(len(open_request), 1)

    def test_sela_non_cold_email_gap_response_stays_in_review_and_uses_structured_form(self):
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        source_id = 'pg-resume-review-email-gap'
        created = client.post(
            '/api/integrations/sela/prospects',
            headers={'X-Idempotency-Key': 'pg-resume-review-prospect'},
            json={'prospect': {
                'source_id': source_id, 'company': 'Review Plastics',
                'website': 'https://review-plastics.example/', 'country': 'US',
                'business_type': 'acrylic fabricator', 'status': 'READY TO CONTACT',
            }},
        )
        self.assertEqual(created.status_code, 200, created.get_json())
        customer_id = int(created.get_json()['trosa_id'])
        module._set_customer_stage(self.connection, customer_ids=[customer_id], stage='成交')
        self.connection.commit()

        need_key = 'pg-resume-review-need'
        created_need = client.post(
            '/api/integrations/sela/needs', headers={'X-Idempotency-Key': need_key},
            json={'request': {
                'source_id': source_id, 'customer_id': customer_id,
                'company': 'Review Plastics', 'kind': 'FACT_GAP',
                'need': '确认联系人邮箱', 'severity': 'AMBER',
                'missing_facts': [{'field': 'contact_email', 'label': '联系人邮箱', 'why': '尚未确认'}],
                'resume': '补充后继续研究', 'dedupe_key': need_key,
            }},
        )
        self.assertEqual(created_need.status_code, 200, created_need.get_json())
        inbox_id = int(created_need.get_json()['item']['trosa_inbox_id'])
        canonical = self.connection.execute(
            '''SELECT target_id FROM trosa.legacy_row_refs
                 WHERE legacy_user_id='hamid' AND table_name='inbox_items' AND legacy_id=?''',
            (inbox_id,),
        ).fetchone()['target_id']
        self.connection.execute(
            "UPDATE trosa.inbox_items SET question_kind='fact_request' WHERE id=?", (canonical,),
        )
        self.connection.commit()

        question = next(item for item in client.get('/api/inbox').get_json()['questions']
                        if int(item['id']) == inbox_id)
        self.assertEqual(question['kind'], 'sela_request')
        self.assertEqual(question['subject']['label'], '客户')
        self.assertIn('未互动冷线索', question['why'])
        email_field = next(field for field in question['response_schema']['fields'] if field['key'] == 'fact_0')
        self.assertEqual(email_field['label'], '联系邮箱（将保存为联系人）')
        self.assertIn('这个邮箱会加到该潜在客户的联系人里', email_field['help'])

        answered = client.post(f'/api/inbox/questions/{inbox_id}/respond', json={
            'revision': question['revision'], 'answer': {'fact_0': 'buyer@review-plastics.example'},
            'idempotency_key': 'pg-resume-review-answer',
        })
        self.assertEqual(answered.status_code, 200, answered.get_json())
        self.assertEqual(answered.get_json()['sela_handoff']['status'], 'needs_review')
        self.assertFalse(answered.get_json()['sela_handoff']['automatic_run'])
        self.assertEqual(answered.get_json()['sela_handoff']['action'], 'verify_email')
        self.assertIn('未自动继续，请人工处理', answered.get_json()['next_system_step'])
        self.assertIn('联系人邮箱已保存到联系人', answered.get_json()['next_system_step'])

        need_view = client.get(
            f'/api/integrations/sela/needs?status=resolved&item_id={inbox_id}'
        ).get_json()['needs'][0]
        self.assertEqual(need_view['resume_run']['status'], 'needs_review')
        self.assertEqual(need_view['resume_run']['reason'], 'prospect_not_cold')
        answer_hash = module._sela_hash(need_view['human_response'])
        target = next(row for row in client.get('/api/integrations/sela/prospects?limit=100').get_json()['prospects']
                      if row['id'] == source_id)
        blocked_result = client.post(
            f'/api/integrations/sela/prospects/{source_id}/resume',
            headers={'X-Idempotency-Key': f'sela:auto-resume:{inbox_id}:{answer_hash}'},
            json={
                'action': 'research', 'source_id': source_id, 'inbox_id': inbox_id,
                'answer_sha256': answer_hash, 'expected_revision': target['trosa_revision'], 'research': {},
            },
        )
        self.assertEqual(blocked_result.status_code, 200, blocked_result.get_json())
        self.assertEqual(blocked_result.get_json()['status'], 'REVIEW')
        self.assertEqual(blocked_result.get_json()['reason'], 'TROSA_STAGE_REQUIRES_TROSA')
        handoff = client.get(f'/api/inbox/questions/{inbox_id}/sela-handoff').get_json()
        self.assertEqual(handoff['status'], 'needs_review')
        self.assertFalse(handoff['automatic_run'])
        self.assertEqual(self.connection.execute(
            "SELECT count(*) FROM trosa.customer_contacts WHERE customer_id=? AND lower(trim(email))=?",
            (customer_id, 'buyer@review-plastics.example'),
        ).fetchone()[0], 1)
        self.assertEqual(self.connection.execute(
            "SELECT count(*) FROM trosa.email_verifications WHERE lower(trim(email))=?",
            ('buyer@review-plastics.example',),
        ).fetchone()[0], 0)

    def test_z_agent_gateway_undo_and_operation_audit_boundary(self):
        """Agent/audit writes stay canonical while old integer views remain projections."""
        from tools.postgres_rehearsal import load_fixture

        customer_id = load_fixture()['customer_id']
        module = self._app_module()
        session_client = module.app.test_client()
        self.assertEqual(session_client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        # The crm:propose scope and its proposal routes are retired.
        self.assertEqual(session_client.post(
            '/api/agent-gateway/tokens', json={'scopes': ['crm:propose']}
        ).status_code, 400)
        write_token = session_client.post(
            '/api/agent-gateway/tokens', json={'scopes': ['crm:write']}
        ).get_json()['data']['token']
        read_token = session_client.post(
            '/api/agent-gateway/tokens', json={'scopes': ['crm:read']}
        ).get_json()['data']['token']
        gateway = module.app.test_client()

        task_body = {
            'action': 'create_task', 'customer_id': 1,
            'payload': {'title': 'Agent audit rehearsal task', 'due_date': '2026-09-24'},
        }
        task_headers = {
            'Authorization': 'Bearer ' + write_token,
            'Idempotency-Key': 'agent-audit-write-1',
        }
        written = gateway.post('/api/gateway/actions', headers=task_headers, json=task_body)
        self.assertEqual(written.status_code, 201, written.get_json())
        action_id = written.get_json()['data']['action']['id']
        replay = gateway.post('/api/gateway/actions', headers=task_headers, json=task_body)
        self.assertEqual(replay.status_code, 200, replay.get_json())
        self.assertEqual(replay.get_json()['data']['action']['id'], action_id)
        recent = gateway.get(
            '/api/gateway/actions/recent', headers={'Authorization': 'Bearer ' + read_token}
        )
        self.assertEqual(recent.status_code, 200, recent.get_json())
        self.assertTrue(any(row['action_id'] == action_id for row in recent.get_json()['data']['actions']))

        undone = gateway.post(
            f'/api/gateway/actions/{action_id}/undo',
            headers={'Authorization': 'Bearer ' + write_token},
        )
        self.assertEqual(undone.status_code, 200, undone.get_json())

        # An old client write is still accepted, but the bridge records the
        # canonical operation fact and only then updates the integer adapter.
        self.connection.execute(
            '''INSERT INTO trade_os_compat.operation_logs
               (action, target_type, target_id, details, created_at)
               VALUES (?, ?, ?, ?, ?)''',
            ('COMPAT_AUDIT_REHEARSAL', 'customer', 1, 'compatibility boundary', '2026-09-24 10:00:00'),
        )
        self.connection.commit()
        operation = self.connection.execute(
            '''SELECT action, target_type, target_id, details
                 FROM audit.operation_log_events
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id=? AND action=?
                ORDER BY occurred_at DESC, legacy_id DESC LIMIT 1''',
            ('hamid', 'COMPAT_AUDIT_REHEARSAL'),
        ).fetchone()
        self.assertEqual(dict(operation), {
            'action': 'COMPAT_AUDIT_REHEARSAL', 'target_type': 'customer',
            'target_id': 1, 'details': 'compatibility boundary',
        })
        import psycopg
        compat_id = self.connection.execute(
            '''SELECT id FROM trade_os_compat.operation_logs
                WHERE user_id=? AND action=?
                ORDER BY id DESC LIMIT 1''',
            ('hamid', 'COMPAT_AUDIT_REHEARSAL'),
        ).fetchone()[0]

        with self.assertRaises(psycopg.errors.RaiseException):
            self.connection.execute(
                '''DELETE FROM trade_os_compat.operation_logs
                   WHERE id=?''',
                (compat_id,),
            )
        self.connection.rollback()
        self.assertIsNotNone(
            self.connection.execute(
                '''SELECT 1 FROM audit.operation_log_events
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id=? AND action=?''',
                ('hamid', 'COMPAT_AUDIT_REHEARSAL'),
            ).fetchone()
        )

        action_row = self.connection.execute(
            '''SELECT a.status AS action_status,
                      a.request_payload->'payload'->>'title' AS title,
                      a.request_payload->'payload'->>'source' AS source
                 FROM audit.agent_actions a
                WHERE a.organization_id=trosa.compat_org_id()
                  AND a.legacy_user_id=? AND a.action_id=?''',
            ('hamid', action_id),
        ).fetchone()
        self.assertIsNotNone(action_row)
        self.assertEqual(action_row['action_status'], 'undone')
        self.assertEqual(action_row['title'], 'Agent audit rehearsal task')
        self.assertEqual(action_row['source'], 'agent_gateway')
        self.assertEqual(
            self.connection.execute(
                "SELECT status FROM audit.undo_snapshots WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=? AND token=?",
                ('hamid', written.get_json()['data']['action']['undo_token']),
            ).fetchone()['status'],
            'undone',
        )
        # Audit storage keeps the old proposal table and its historical rows:
        # retiring the proposal layer must not delete data.
        self.assertIsNotNone(self.connection.execute(
            "SELECT to_regclass('audit.agent_proposals')"
        ).fetchone()[0])
        operation_logs = session_client.get('/api/logs?action=COMPAT_AUDIT_REHEARSAL')
        self.assertEqual(operation_logs.status_code, 200, operation_logs.get_json())
        self.assertTrue(operation_logs.get_json())

    def test_z_agent_gateway_write_reapplies_after_undo_in_postgres(self):
        """Undo then resend an identical gateway write must apply again, not replay.

        Production report: a deterministic CLI ``Idempotency-Key`` hit the cached
        gateway receipt after the action was undone and returned a stale
        ``completed`` while the server state stayed undone.
        """
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        session_client = module.app.test_client()
        self.assertEqual(session_client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        write_token = session_client.post(
            '/api/agent-gateway/tokens', json={'scopes': ['crm:write']}
        ).get_json()['data']['token']
        gateway = module.app.test_client()

        def act(body, key):
            return gateway.post('/api/gateway/actions', headers={
                'Authorization': 'Bearer ' + write_token,
                'Idempotency-Key': key,
            }, json=body)

        def is_archived(customer_id):
            row = self.connection.execute(
                'SELECT is_deleted FROM trade_os_compat.customers WHERE id=?',
                (customer_id,),
            ).fetchone()
            return bool(row and row['is_deleted'])

        def action_status(action_id):
            return self.connection.execute(
                '''SELECT status FROM audit.agent_actions
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id=? AND action_id=?''',
                ('hamid', action_id),
            ).fetchone()['status']

        create_body = {
            'action': 'create_customer',
            'payload': {'name': 'PG Replay', 'company': 'PG Replay Co',
                        'contacts': [{'email': 'pg-replay@example.test'}]},
        }
        created = act(create_body, 'pg-replay-create-1')
        self.assertEqual(created.status_code, 201, created.get_json())
        customer_id = created.get_json()['data']['action']['customer_id']
        create_action_id = created.get_json()['data']['action']['id']

        # Invariant 2: a live create still dedupes on an identical resend.
        create_replay = act(create_body, 'pg-replay-create-1')
        self.assertEqual(create_replay.status_code, 200, create_replay.get_json())
        self.assertEqual(create_replay.get_json()['data']['action']['id'], create_action_id)

        # create_task -> undo -> identical resend recreates the Task.
        task_body = {
            'action': 'create_task', 'customer_id': customer_id,
            'payload': {'title': 'PG Replay Task', 'due_date': '2026-10-28'},
        }
        task = act(task_body, 'pg-replay-task-1')
        self.assertEqual(task.status_code, 201, task.get_json())
        task_action_id = task.get_json()['data']['action']['id']
        task_undo = gateway.post('/api/gateway/actions/' + task_action_id + '/undo',
                                 headers={'Authorization': 'Bearer ' + write_token})
        self.assertEqual(task_undo.status_code, 200, task_undo.get_json())
        task_second = act(task_body, 'pg-replay-task-1')
        self.assertEqual(task_second.status_code, 201, task_second.get_json())
        self.assertNotEqual(task_second.get_json()['data']['action']['id'], task_action_id)

        # archive -> undo -> identical resend must re-apply and report the truth.
        archive_body = {'action': 'archive_customer', 'customer_id': customer_id, 'payload': {}}
        first = act(archive_body, 'pg-replay-archive-1')
        self.assertEqual(first.status_code, 201, first.get_json())
        first_action_id = first.get_json()['data']['action']['id']
        self.assertTrue(is_archived(customer_id))

        undone = gateway.post('/api/gateway/actions/' + first_action_id + '/undo',
                              headers={'Authorization': 'Bearer ' + write_token})
        self.assertEqual(undone.status_code, 200, undone.get_json())
        self.assertFalse(is_archived(customer_id))
        self.assertEqual(action_status(first_action_id), 'undone')

        second = act(archive_body, 'pg-replay-archive-1')
        self.assertEqual(second.status_code, 201, second.get_json())
        second_action = second.get_json()['data']['action']
        self.assertNotEqual(second_action['id'], first_action_id)
        self.assertEqual(second_action['status'], 'completed')
        self.assertTrue(is_archived(customer_id))
        self.assertEqual(action_status(second_action['id']), 'completed')

        # With a live action again, the same key still dedupes.
        third = act(archive_body, 'pg-replay-archive-1')
        self.assertEqual(third.status_code, 200, third.get_json())
        self.assertEqual(third.get_json()['data']['action']['id'], second_action['id'])

        # Undo itself stays idempotent: a second undo reports already-undone.
        repeat_undo = gateway.post('/api/gateway/actions/' + first_action_id + '/undo',
                                   headers={'Authorization': 'Bearer ' + write_token})
        self.assertEqual(repeat_undo.status_code, 404, repeat_undo.get_json())


    def test_concurrent_same_day_task_merge_creates_single_task(self):
        """Two writers racing on one due date must not duplicate the Task."""
        import threading

        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        customer_id = load_fixture()['customer_id']
        due_on = '2031-05-01'
        results, errors = [], []

        def merge(index):
            try:
                db.set_db_user('hamid')
                connection = db.get_db()
                try:
                    connection.execute('BEGIN')
                    results.append(trosa_domain.merge_open_task(
                        connection, customer_id=customer_id, title=f'race {index}',
                        content='race', reason='race', due_on=due_on,
                        now='2026-09-14 10:00:00',
                    ))
                    connection.commit()
                finally:
                    connection.close()
            except Exception as exc:  # pragma: no cover - serialized path
                errors.append(repr(exc))
            finally:
                db.set_db_user(None)

        threads = [threading.Thread(target=merge, args=(index,)) for index in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(results), 8)
        self.assertEqual(len(set(results)), 1, results)
        count = self.connection.execute(
            """SELECT count(*) FROM trosa.tasks task
                 JOIN trosa.account_legacy_refs ref ON ref.account_id=task.account_id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id='hamid' AND ref.legacy_customer_id=?
                  AND task.status='open' AND task.task_type='follow_up'
                  AND trosa.compat_local_date(task.due_at)=?""",
            (customer_id, due_on),
        ).fetchone()[0]
        self.assertEqual(count, 1)

    def test_merge_open_task_keeps_both_titles_and_content_in_postgres(self):
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        customer_id = load_fixture()['customer_id']
        due_on = '2031-05-02'
        first = trosa_domain.merge_open_task(
            self.connection, customer_id=customer_id,
            title='跟进 A', content='跟进 A 细节', reason='原因 A',
            due_on=due_on, now='2026-09-14 10:00:00',
        )
        second = trosa_domain.merge_open_task(
            self.connection, customer_id=customer_id,
            title='跟进 B', content='跟进 B 细节', reason='原因 B',
            due_on=due_on, now='2026-09-14 10:05:00',
        )
        self.assertEqual(second, first)
        row = self.connection.execute(
            '''SELECT task.title, task.content, task.reason FROM trosa.tasks task
                 JOIN trosa.legacy_row_refs ref ON ref.target_id=task.id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id='hamid' AND ref.table_name='reminders'
                  AND ref.legacy_id=%s''',
            (first,),
        ).fetchone()
        self.assertIn('跟进 A', row['title'])
        self.assertIn('跟进 B', row['title'])
        self.assertIn('跟进 A 细节', row['content'])
        self.assertIn('跟进 B 细节', row['content'])
        self.assertIn('原因 A', row['reason'])
        self.assertIn('原因 B', row['reason'])
        count = self.connection.execute(
            '''SELECT count(*) FROM trosa.tasks task
                 JOIN trosa.account_legacy_refs ref ON ref.account_id=task.account_id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id='hamid' AND ref.legacy_customer_id=%s
                  AND task.status='open' AND task.task_type='follow_up'
                  AND trosa.compat_local_date(task.due_at)=%s''',
            (customer_id, due_on),
        ).fetchone()[0]
        self.assertEqual(count, 1)

    def test_today_projection_dedupes_same_task_across_customer_aliases(self):
        """One canonical task must not fan out into two Today rows."""
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        customer_id = ids['customer_id']
        task_id = ids['task_id']
        alias_customer_id = 990001
        alias_task_id = 990001
        account = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='hamid' AND legacy_customer_id=?''',
            (customer_id,),
        ).fetchone()['account_id']
        try:
            self.connection.execute(
                '''INSERT INTO trosa.account_legacy_refs
                   (organization_id, legacy_user_id, legacy_customer_id, account_id,
                    source_db, legacy_payload)
                   VALUES (trosa.compat_org_id(), 'hamid', ?, ?,
                           'today-alias-probe', ?::jsonb)''',
                (alias_customer_id, account,
                 '{"name":"Historical alias","company":"Historical alias"}'),
            )
            self.connection.execute(
                '''INSERT INTO trosa.legacy_row_refs
                   (organization_id, legacy_user_id, table_name, legacy_id, target_id)
                   SELECT trosa.compat_org_id(), 'hamid', 'reminders', ?, target_id
                     FROM trosa.legacy_row_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid' AND table_name='reminders'
                      AND legacy_id=?''',
                (alias_task_id, task_id),
            )
            self.connection.commit()

            rows = self.connection.execute(
                '''SELECT id, customer_id FROM trosa.today_tasks
                    WHERE id IN (?, ?)''',
                (task_id, alias_task_id),
            ).fetchall()
            self.assertEqual(len(rows), 1, rows)
            self.assertEqual(rows[0]['id'], task_id)
            self.assertEqual(rows[0]['customer_id'], customer_id)
            module = self._app_module()
            self.assertEqual(
                module._reminder_with_customer(self.connection, task_id)['customer_id'],
                customer_id,
            )
            self.assertEqual(
                module._snapshot_entity(self.connection, 'reminders', task_id)['customer_id'],
                customer_id,
            )
            projected = [
                row for row in trosa_domain.today_tasks(
                    self.connection, due_on_or_before='2031-12-31'
                )
                if row['id'] in (task_id, alias_task_id)
            ]
            self.assertEqual(len(projected), 1, projected)
        finally:
            self.connection.execute(
                '''DELETE FROM trosa.legacy_row_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid' AND table_name='reminders'
                      AND legacy_id=?''',
                (alias_task_id,),
            )
            self.connection.execute(
                '''DELETE FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid' AND legacy_customer_id=?''',
                (alias_customer_id,),
            )
            self.connection.commit()

    def test_today_shows_callers_own_customer_name_on_shared_account(self):
        """Shared-account regression: the canonical name belongs to another member's customer."""
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        customer_id = ids['customer_id']
        task_id = ids['task_id']
        ref = self.connection.execute(
            '''SELECT account_id, legacy_payload::text AS payload
                 FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='hamid' AND legacy_customer_id=?''',
            (customer_id,),
        ).fetchone()
        account = self.connection.execute(
            '''SELECT a.display_name, c.id AS company_id, c.canonical_name
                 FROM trosa.accounts a JOIN core.companies c ON c.id=a.company_id
                WHERE a.id=?''',
            (ref['account_id'],),
        ).fetchone()
        try:
            self.connection.execute(
                '''UPDATE trosa.accounts SET display_name='Demo Global Solutions' WHERE id=?''',
                (ref['account_id'],),
            )
            self.connection.execute(
                '''UPDATE core.companies SET canonical_name='Demo Global Solutions' WHERE id=?''',
                (account['company_id'],),
            )
            self.connection.execute(
                '''UPDATE trosa.account_legacy_refs
                      SET legacy_payload = legacy_payload || ?::jsonb
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid' AND legacy_customer_id=?''',
                ('{"name":"My Own Customer Co.","company":"My Own Customer Co."}',
                 customer_id),
            )
            self.connection.commit()

            row = self.connection.execute(
                '''SELECT customer_name, customer_company FROM trosa.today_tasks WHERE id=?''',
                (task_id,),
            ).fetchone()
            self.assertEqual(row['customer_name'], 'My Own Customer Co.')
            self.assertEqual(row['customer_company'], 'My Own Customer Co.')
            customer = self.connection.execute(
                '''SELECT name, company FROM trosa.customers WHERE id=?''', (customer_id,),
            ).fetchone()
            projected = [
                item for item in trosa_domain.today_tasks(
                    self.connection, due_on_or_before='2031-12-31')
                if item['id'] == task_id
            ]
            self.assertEqual(
                [(item['customer_name'], item['customer_company']) for item in projected],
                [(customer['name'], customer['company'])],
            )
        finally:
            self.connection.execute(
                '''UPDATE trosa.accounts SET display_name=? WHERE id=?''',
                (account['display_name'], ref['account_id']),
            )
            self.connection.execute(
                '''UPDATE core.companies SET canonical_name=? WHERE id=?''',
                (account['canonical_name'], account['company_id']),
            )
            self.connection.execute(
                '''UPDATE trosa.account_legacy_refs SET legacy_payload=?::jsonb
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid' AND legacy_customer_id=?''',
                (ref['payload'], customer_id),
            )
            self.connection.commit()

    def test_archiving_customer_removes_its_task_from_today(self):
        """An archived Customer's open Task must leave 今日跟进 immediately.

        Archiving is the per-user soft delete in set_customer_deleted, so the
        Today view must honor that per-alias payload instead of only the
        shared accounts.deleted_at.
        """
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        customer_id = ids['customer_id']
        task_id = ids['task_id']
        try:
            today = trosa_domain.today_tasks(self.connection, due_on_or_before='2031-12-31')
            self.assertTrue(
                any(row['id'] == task_id and row['customer_id'] == customer_id for row in today)
            )

            trosa_domain.set_customer_deleted(
                self.connection, customer_id=customer_id, deleted=True,
                changed_at='2026-09-14T00:00:00',
            )
            self.connection.commit()

            rows = self.connection.execute(
                '''SELECT id, customer_id FROM trosa.today_tasks WHERE id=?''',
                (task_id,),
            ).fetchall()
            self.assertEqual(rows, [])
            today = trosa_domain.today_tasks(self.connection, due_on_or_before='2031-12-31')
            self.assertFalse(
                any(row['id'] == task_id and row['customer_id'] == customer_id for row in today)
            )

            trosa_domain.set_customer_deleted(
                self.connection, customer_id=customer_id, deleted=False,
                changed_at='2026-09-18T00:00:00',
            )
            self.connection.commit()
            today = trosa_domain.today_tasks(self.connection, due_on_or_before='2031-12-31')
            self.assertTrue(
                any(row['id'] == task_id and row['customer_id'] == customer_id for row in today)
            )
        finally:
            trosa_domain.set_customer_deleted(
                self.connection, customer_id=customer_id, deleted=False,
                changed_at='2026-09-18T00:00:00',
            )
            self.connection.commit()

    def test_customer_history_stays_bound_to_its_own_customer_on_merged_account(self):
        """A merged account must never leak history between Customer aliases.

        The Kaze regression: two legacy customers of the same user share one
        canonical account, and the customer history views used to fan every
        event out to both aliases.  Each interaction, outreach, and task must
        be attributed to the customer recorded in its own payload binding.
        """
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        customer_id = ids['customer_id']
        alias_customer_id = 990002
        account = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id='hamid' AND legacy_customer_id=?''',
            (customer_id,),
        ).fetchone()['account_id']
        try:
            self.connection.execute(
                '''INSERT INTO trosa.account_legacy_refs
                   (organization_id, legacy_user_id, legacy_customer_id, account_id,
                    source_db, legacy_payload)
                   VALUES (trosa.compat_org_id(), 'hamid', ?, ?,
                           'customer-binding-probe', '{"name":"Merged sibling"}')
                   ON CONFLICT (organization_id, legacy_user_id, legacy_customer_id)
                   DO NOTHING''',
                (alias_customer_id, account),
            )
            self.connection.commit()

            alias_interaction_id = trosa_domain.record_external_interaction(
                self.connection,
                customer_id=alias_customer_id,
                content='Alias customer own follow-up',
                occurred_on='2026-09-15',
                direction='outbound',
                source='customer-binding-probe',
                source_reference='customer-binding-probe:interaction',
                activity_type='follow_up',
            )
            alias_task_id = trosa_domain.merge_open_task(
                self.connection, customer_id=alias_customer_id,
                title='Alias customer next step', content='', reason='binding probe',
                due_on='2026-10-01', now='2026-09-15 09:00:00',
            )
            alias_outreach_id = trosa_domain.create_outreach_message(
                self.connection, customer_id=alias_customer_id,
                subject='Alias quote', content='Alias body',
                sent_on='2026-09-14', reply_status='pending',
                created_at='2026-09-15 09:00:00',
            )
            self.connection.commit()

            # New runtime writes carry the explicit customer binding.
            event_row = self.connection.execute(
                '''SELECT payload->>'customer_id' AS bound
                     FROM trosa.timeline_events event
                     JOIN trosa.legacy_row_refs r ON r.target_id=event.id
                      AND r.table_name='follow_up_logs'
                    WHERE r.legacy_user_id='hamid' AND r.legacy_id=?''',
                (alias_interaction_id,),
            ).fetchone()
            self.assertEqual(event_row['bound'], str(alias_customer_id))
            task_row = self.connection.execute(
                '''SELECT legacy_payload->>'customer_id' AS bound
                     FROM trosa.tasks task
                     JOIN trosa.legacy_row_refs r ON r.target_id=task.id
                      AND r.table_name='reminders'
                    WHERE r.legacy_user_id='hamid' AND r.legacy_id=?''',
                (alias_task_id,),
            ).fetchone()
            self.assertEqual(task_row['bound'], str(alias_customer_id))

            # Customer history contains no fan-out: each row lands under
            # exactly one customer, and never under the sibling alias.
            rows = self.connection.execute(
                '''SELECT id, customer_id FROM trosa.customer_interactions
                    WHERE id=?''', (alias_interaction_id,),
            ).fetchall()
            self.assertEqual(len(rows), 1, rows)
            self.assertEqual(rows[0]['customer_id'], alias_customer_id)
            outreach_rows = self.connection.execute(
                '''SELECT customer_id FROM trosa.customer_interactions
                    WHERE kind='email' AND id=?''', (alias_outreach_id,),
            ).fetchall()
            self.assertEqual([row['customer_id'] for row in outreach_rows],
                             [alias_customer_id])

            task_rows = self.connection.execute(
                '''SELECT customer_id FROM trosa.customer_tasks WHERE id=?''',
                (alias_task_id,),
            ).fetchall()
            self.assertEqual([row['customer_id'] for row in task_rows], [alias_customer_id])

            today_rows = self.connection.execute(
                '''SELECT customer_id FROM trosa.today_tasks WHERE id=?''',
                (alias_task_id,),
            ).fetchall()
            self.assertEqual([row['customer_id'] for row in today_rows], [alias_customer_id])

            # The sibling customer sees none of the alias customer's history.
            self.assertEqual(
                self.connection.execute(
                    '''SELECT count(*) FROM trosa.customer_interactions
                        WHERE customer_id=? AND id=?''',
                    (customer_id, alias_interaction_id),
                ).fetchone()[0], 0,
            )
            self.assertEqual(
                self.connection.execute(
                    '''SELECT count(*) FROM trosa.customer_tasks
                        WHERE customer_id=? AND id=?''',
                    (customer_id, alias_task_id),
                ).fetchone()[0], 0,
            )
            facts = trosa_domain.customer_facts(
                self.connection, [customer_id, alias_customer_id],
            )
            self.assertNotEqual(
                facts[customer_id]['next_task_title'], 'Alias customer next step',
            )
            self.assertEqual(
                facts[alias_customer_id]['next_task_title'], 'Alias customer next step',
            )
        finally:
            self.connection.execute(
                '''DELETE FROM trosa.timeline_events event
                     USING trosa.legacy_row_refs r
                    WHERE event.id=r.target_id AND r.table_name='follow_up_logs'
                      AND r.legacy_user_id='hamid' AND r.legacy_id=?''',
                (alias_interaction_id,),
            )
            self.connection.execute(
                '''DELETE FROM trosa.tasks task
                     USING trosa.legacy_row_refs r
                    WHERE task.id=r.target_id AND r.table_name='reminders'
                      AND r.legacy_user_id='hamid' AND r.legacy_id=?''',
                (alias_task_id,),
            )
            self.connection.execute(
                '''DELETE FROM trosa.outreach_messages message
                     USING trosa.legacy_row_refs r
                    WHERE message.id=r.target_id AND r.table_name='outreach_emails'
                      AND r.legacy_user_id='hamid' AND r.legacy_id=?''',
                (alias_outreach_id,),
            )
            self.connection.execute(
                '''DELETE FROM trosa.legacy_row_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid'
                      AND table_name='follow_up_logs' AND legacy_id=?''',
                (alias_interaction_id,),
            )
            self.connection.execute(
                '''DELETE FROM trosa.legacy_row_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid'
                      AND table_name='reminders' AND legacy_id=?''',
                (alias_task_id,),
            )
            self.connection.execute(
                '''DELETE FROM trosa.legacy_row_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid'
                      AND table_name='outreach_emails' AND legacy_id=?''',
                (alias_outreach_id,),
            )
            self.connection.execute(
                '''DELETE FROM trosa.account_legacy_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id='hamid' AND legacy_customer_id=?''',
                (alias_customer_id,),
            )
            self.connection.commit()

    def test_customer_boundary_audit_reports_clean_history(self):
        """The full-boundary audit must report zero view or binding issues."""
        from tools import customer_boundary_audit
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        issues = customer_boundary_audit.verify_views(self.connection, ['hamid', 'amy'])
        self.assertEqual(issues, [], issues)

    def test_compat_view_same_day_insert_merges_into_one_row(self):
        """Direct compat-view writes obey the same one-task invariant."""
        from tools.postgres_rehearsal import load_fixture

        customer_id = load_fixture()["customer_id"]
        due_on = "2031-06-15"
        self.connection.execute(
            """INSERT INTO trosa.reminders
                (customer_id, title, content, reason, remind_date, reminder_type)
               VALUES (%s, 'compat one', 'compat one', 'reason one', %s, 'follow_up')""",
            (customer_id, due_on),
        )
        first = int(self.connection.execute(
            "SELECT current_setting('trade_os.lastrowid', true)"
        ).fetchone()[0])
        self.connection.execute(
            """INSERT INTO trosa.reminders
                (customer_id, title, content, reason, remind_date, reminder_type)
               VALUES (%s, 'compat two', 'compat two', 'reason two', %s, 'follow_up')""",
            (customer_id, due_on),
        )
        second = int(self.connection.execute(
            "SELECT current_setting('trade_os.lastrowid', true)"
        ).fetchone()[0])
        self.assertEqual(second, first)
        count = self.connection.execute(
            """SELECT count(*) FROM trosa.tasks task
                 JOIN trosa.account_legacy_refs ref ON ref.account_id=task.account_id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id='hamid' AND ref.legacy_customer_id=%s
                  AND task.status='open' AND task.task_type='follow_up'
                  AND trosa.compat_local_date(task.due_at)=%s""",
            (customer_id, due_on),
        ).fetchone()[0]
        self.assertEqual(count, 1)
        reason = self.connection.execute(
            "SELECT reason FROM trosa.customer_tasks WHERE id=%s", (first,)
        ).fetchone()[0]
        self.assertIn("reason one", reason)
        self.assertIn("reason two", reason)

    def test_concurrent_inbox_dedupe_returns_single_item(self):
        """A replayed dedupe key must resolve to one row, never a 500."""
        import threading

        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        customer_id = load_fixture()['customer_id']
        dedupe_key = 'rehearsal-race-dedupe-1'
        results, errors = [], []

        def create(index):
            try:
                db.set_db_user('hamid')
                connection = db.get_db()
                try:
                    connection.execute('BEGIN')
                    results.append(trosa_domain.create_inbox_item(
                        connection, item_type='customer_reply', title=f'race {index}',
                        content='race', customer_id=customer_id, dedupe_key=dedupe_key,
                    ))
                    connection.commit()
                finally:
                    connection.close()
            except Exception as exc:  # pragma: no cover - dedupe must hold
                errors.append(repr(exc))
            finally:
                db.set_db_user(None)

        threads = [threading.Thread(target=create, args=(index,)) for index in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(set(results)), 1, results)
        count = self.connection.execute(
            """SELECT count(*) FROM trosa.inbox_items item
                 JOIN trosa.legacy_row_refs ref ON ref.target_id=item.id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id='hamid' AND ref.table_name='inbox_items'
                  AND item.legacy_payload->>'compat_dedupe_key'=?""",
            (dedupe_key,),
        ).fetchone()[0]
        self.assertEqual(count, 1)

    def test_inbox_archive_accepts_visible_dedupe_key(self):
        """The API-visible dedupe_key is the functional raw key and archives the row.

        Canonical storage namespaces the key as ``compat:<user>:<raw>`` for the
        unique index.  The API/UI must expose the same raw key the compatibility
        view exposes; otherwise the visible value cannot be matched on write
        (archive created a second, already-archived row) and raw-key consumers
        such as the Sela request parser and the frontend proposal regex break.
        """
        import db
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        raw_key = 'gmail:archive-visible-key@example.com:rehearsal-message-1'

        db.set_db_user('hamid')
        connection = db.get_db()
        try:
            connection.execute('BEGIN')
            item_id = module._create_inbox_item(
                connection, item_type='gmail_capture', title='待归属 Gmail 回复：Archive probe',
                content=json.dumps({'messages': [{'text': 'probe'}]}),
                dedupe_key=raw_key, status='open', created_at='2026-09-17 09:00:00',
            )
            connection.commit()
        finally:
            connection.close()
            db.set_db_user(None)

        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        visible = next(
            item for item in client.get('/api/inbox').get_json()['items']
            if item['id'] == item_id
        )
        self.assertEqual(visible['dedupe_key'], raw_key)
        archived = client.post('/api/inbox/archive', json={
            'dedupe_key': visible['dedupe_key'],
            'customer_id': visible['customer_id'],
            'item_type': visible['item_type'],
        })
        self.assertEqual(archived.status_code, 200, archived.get_json())

        module._INBOX_CACHE.clear()
        self.assertFalse(any(
            item['id'] == item_id for item in client.get('/api/inbox').get_json()['items']
        ))
        rows = self.connection.execute(
            """SELECT item.status, count(*) AS total FROM trosa.inbox_items item
                 JOIN trosa.legacy_row_refs ref ON ref.target_id=item.id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id='hamid' AND ref.table_name='inbox_items'
                  AND COALESCE(item.legacy_payload->>'compat_dedupe_key', item.dedupe_key)=?
                GROUP BY item.status""",
            (raw_key,),
        ).fetchall()
        self.assertEqual([(row['status'], row['total']) for row in rows], [('archived', 1)])

    def test_failed_write_leaves_no_partial_state(self):
        """A mid-transaction failure must roll back the whole business action."""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        customer_id = load_fixture()['customer_id']
        before_events = self.connection.execute('SELECT count(*) FROM trosa.timeline_events').fetchone()[0]
        before_tasks = self.connection.execute('SELECT count(*) FROM trosa.tasks').fetchone()[0]
        module = self._app_module()

        def boom(connection, cursor, result):
            raise RuntimeError('injected mid-transaction failure')

        db.set_db_user('hamid')
        try:
            with module.app.test_request_context('/'):
                module.g.current_user = 'hamid'
                with self.assertRaises(RuntimeError):
                    module.record_customer_communication(
                        customer_id,
                        {'activity_content': 'atomicity probe', 'follow_date': '2026-09-14'},
                        before_commit=boom,
                    )
        finally:
            db.set_db_user(None)
        self.assertEqual(
            self.connection.execute('SELECT count(*) FROM trosa.timeline_events').fetchone()[0],
            before_events,
        )
        self.assertEqual(
            self.connection.execute('SELECT count(*) FROM trosa.tasks').fetchone()[0],
            before_tasks,
        )
        # The rolled-back legacy id must be reusable without unique conflicts.
        db.set_db_user('hamid')
        retry_connection = db.get_db()
        try:
            retry_connection.execute('BEGIN')
            retry_id = trosa_domain.merge_open_task(
                retry_connection, customer_id=customer_id, title='after rollback',
                content='after rollback', reason='probe', due_on='2031-06-01',
                now='2026-09-14 10:00:00',
            )
            retry_connection.commit()
        finally:
            retry_connection.close()
            db.set_db_user(None)
        self.assertTrue(retry_id)

    def test_reschedule_completed_task_is_rejected_atomically(self):
        """Completing a task wins over a concurrent reschedule; no resurrection."""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        customer_id = load_fixture()['customer_id']
        db.set_db_user('hamid')
        connection = db.get_db()
        try:
            connection.execute('BEGIN')
            task_id = trosa_domain.merge_open_task(
                connection, customer_id=customer_id, title='reschedule guard',
                content='reschedule guard', reason='probe', due_on='2031-07-01',
                now='2026-09-14 10:00:00',
            )
            connection.commit()
            connection.execute('BEGIN')
            trosa_domain.complete_task(connection, task_id=task_id, completed_at='2026-09-14 10:00:00')
            connection.commit()
            connection.execute('BEGIN')
            with self.assertRaises(ValueError):
                trosa_domain.update_task(
                    connection, task_id=task_id, title='resurrected', content='resurrected',
                    reason='probe', due_on='2031-07-02', now='2026-09-14 10:00:00',
                )
            connection.rollback()
        finally:
            connection.close()
            db.set_db_user(None)
        status = self.connection.execute(
            """SELECT task.status FROM trosa.tasks task
                 JOIN trosa.legacy_row_refs ref ON ref.target_id=task.id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id='hamid' AND ref.table_name='reminders'
                  AND ref.legacy_id=?""",
            (task_id,),
        ).fetchone()[0]
        self.assertEqual(status, 'done')

    def test_permanent_delete_removes_children_and_protects_shared_account(self):
        """Permanent delete cascades in FK order; a shared account survives."""
        import db
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        created = client.post('/api/customers', json={
            'name': 'Delete Cascade Customer', 'company': 'Delete Cascade Co',
            'country': 'US', 'next_follow_up': '2026-10-01',
            'task_title': 'Cascade task',
            'contacts': [{'name': 'Cascade Buyer', 'email': 'cascade@delete.example'}],
        })
        self.assertEqual(created.status_code, 201, created.get_json())
        customer_id = created.get_json()['id']
        contact_id = client.get(f'/api/customers/{customer_id}').get_json()['contacts'][0]['id']
        self.assertEqual(client.post(f'/api/customers/{customer_id}/follow_history', json={
            'activity_content': 'Cascade fact', 'follow_date': '2026-09-14',
        }).status_code, 200)
        self.assertEqual(client.post(f'/api/customers/{customer_id}/outreach', json={
            'subject': 'Cascade quote', 'content': 'Cascade body', 'sent_date': '2026-09-13',
        }).status_code, 201)
        inbox_id = _seed_inbox_reply(module, customer_id, 'Cascade inbox reply.')
        hamid_account = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                  AND legacy_customer_id=?''', (customer_id,),
        ).fetchone()['account_id']
        company_id = self.connection.execute(
            'SELECT company_id FROM trosa.accounts WHERE id=?', (hamid_account,)).fetchone()[0]

        # Amy owns a separate account for the same shared company.
        amy_customer_id = 920001
        amy_account = self.connection.execute(
            "SELECT trosa.compat_uuid(?)", ('delete-cascade:amy-account',)).fetchone()[0]
        amy_uid = self.connection.execute(
            "SELECT id FROM identity.users WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='amy'",
        ).fetchone()[0]
        self.connection.execute(
            '''INSERT INTO trosa.accounts (id, organization_id, company_id, owner_user_id, display_name)
               VALUES (?, trosa.compat_org_id(), ?, ?, 'Amy same-company customer')''',
            (amy_account, company_id, amy_uid),
        )
        self.connection.execute(
            '''INSERT INTO trosa.account_legacy_refs
                   (organization_id, legacy_user_id, legacy_customer_id, account_id, source_db, legacy_payload)
               VALUES (trosa.compat_org_id(), 'amy', ?, ?, 'delete-cascade', '{}'::jsonb)''',
            (amy_customer_id, amy_account),
        )
        self.connection.execute(
            '''INSERT INTO trosa.customer_details (account_id, notes) VALUES (?, 'Amy detail')''',
            (amy_account,),
        )
        self.connection.execute(
            '''INSERT INTO trosa.tasks (id, account_id, title, due_at, status, task_type)
               VALUES (trosa.compat_uuid('delete-cascade:amy-task'), ?, 'Amy task',
                       trosa.compat_time('2026-10-02'), 'open', 'follow_up')''',
            (amy_account,),
        )
        self.connection.commit()

        deleted = client.delete(f'/api/customers/{customer_id}/permanent')
        self.assertEqual(deleted.status_code, 200, deleted.get_json())
        self.assertEqual(client.get(f'/api/customers/{customer_id}').status_code, 404)
        # Hamid's account is gone; Amy's same-company account and task survive.
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.accounts WHERE id=?', (hamid_account,)).fetchone()[0], 0)
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            self.assertIsNotNone(trosa_domain.customer_record(amy_connection, amy_customer_id))
            self.assertEqual(amy_connection.execute(
                'SELECT count(*) FROM trosa.tasks WHERE account_id=?', (amy_account,)).fetchone()[0], 1)
        finally:
            amy_connection.close()
            db.set_db_user('hamid')
        # The shared company and its identity rows survive Hamid's delete.
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM core.companies WHERE id=?', (company_id,)).fetchone()[0], 1)
        orphans = self.connection.execute(
            '''SELECT count(*) FROM trosa.account_legacy_refs ref
                 LEFT JOIN trosa.accounts account ON account.id=ref.account_id
                WHERE account.id IS NULL''',
        ).fetchone()[0]
        self.assertEqual(orphans, 0)

        # Amy's own permanent delete is exclusive and removes her rows.
        amy_client = module.app.test_client()
        self.assertEqual(amy_client.post('/api/auth/login', json={'user': 'amy'}).status_code, 200)
        self.assertEqual(
            amy_client.delete(f'/api/customers/{amy_customer_id}/permanent').status_code, 200,
        )
        self.assertEqual(
            self.connection.execute(
                'SELECT count(*) FROM trosa.accounts WHERE id=?', (amy_account,),
            ).fetchone()[0],
            0,
        )
        remaining = self.connection.execute(
            '''SELECT (SELECT count(*) FROM trosa.tasks WHERE account_id=?)
                    + (SELECT count(*) FROM trosa.timeline_events WHERE account_id=?)
                    + (SELECT count(*) FROM trosa.outreach_messages WHERE account_id=?)
                    + (SELECT count(*) FROM trosa.inbox_items WHERE account_id=?)''',
            (amy_account, amy_account, amy_account, amy_account),
        ).fetchone()[0]
        self.assertEqual(remaining, 0)
        orphans = self.connection.execute(
            '''SELECT count(*) FROM trosa.account_legacy_refs ref
                 LEFT JOIN trosa.accounts account ON account.id=ref.account_id
                WHERE account.id IS NULL''',
        ).fetchone()[0]
        self.assertEqual(orphans, 0)
        module._INBOX_CACHE.clear()

    def test_delete_outreach_keeps_delivery_fact_and_hides_record(self):
        """Deleting a sent record must not fail because delivery facts remain.

        Regression: ``delete_outreach_message`` hard-deleted the message while
        provider delivery events still referenced it, so the FK violation
        turned every retry into a 500 and the record stayed visible.
        """
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        created = client.post('/api/customers', json={
            'name': 'Delivery Fact Delete Customer', 'company': 'Delivery Fact Delete Co',
            'country': 'US',
            'contacts': [{'name': 'Delivery Buyer', 'email': 'buyer@delete-outreach.example'}],
        })
        self.assertEqual(created.status_code, 201, created.get_json())
        customer_id = created.get_json()['id']
        added = client.post(f'/api/customers/{customer_id}/outreach', json={
            'subject': 'Sent before delete', 'content': 'Body',
            'sent_date': '2026-10-01', 'reply_status': 'pending',
        })
        self.assertEqual(added.status_code, 201, added.get_json())
        outreach_id = added.get_json()['outreach']['id']

        target = self.connection.execute(
            '''SELECT ref.target_id, message.contact_method_id
                 FROM trosa.legacy_row_refs ref
                 JOIN trosa.outreach_messages message ON message.id=ref.target_id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id='hamid'
                  AND ref.table_name='outreach_emails' AND ref.legacy_id=?''',
            (outreach_id,),
        ).fetchone()
        self.assertIsNotNone(target)
        self.connection.execute(
            '''INSERT INTO trosa.email_delivery_events
                   (id, organization_id, contact_method_id, outreach_message_id, event_type, occurred_at)
               VALUES (trosa.compat_uuid(?), trosa.compat_org_id(), ?, ?, 'delivered', now())''',
            (f'delivery-delete-{outreach_id}', target['contact_method_id'], target['target_id']),
        )
        self.connection.commit()

        deleted = client.delete(f'/api/outreach/{outreach_id}')
        self.assertEqual(deleted.status_code, 200, deleted.get_json())
        self.assertEqual(self.connection.execute(
            '''SELECT count(*) FROM trosa.legacy_row_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                  AND table_name='outreach_emails' AND legacy_id=?''',
            (outreach_id,),
        ).fetchone()[0], 0)
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.email_delivery_events WHERE outreach_message_id=?',
            (target['target_id'],),
        ).fetchone()[0], 1)
        self.assertEqual(self.connection.execute(
            "SELECT legacy_payload->>'is_deleted' FROM trosa.outreach_messages WHERE id=?",
            (target['target_id'],),
        ).fetchone()[0], '1')

        detail = client.get(f'/api/customers/{customer_id}')
        self.assertEqual(detail.status_code, 200, detail.get_json())
        self.assertEqual(
            [row['id'] for row in detail.get_json()['outreach_emails']], [],
        )

        # The legacy id may be reused after a soft delete; the canonical row
        # must still be a new one instead of colliding with the retained row.
        again = client.post(f'/api/customers/{customer_id}/outreach', json={
            'subject': 'Sent after delete', 'content': 'Body',
            'sent_date': '2026-10-02', 'reply_status': 'pending',
        })
        self.assertEqual(again.status_code, 201, again.get_json())

    def test_permanent_delete_clears_contact_linked_communication_and_receipts(self):
        """Permanent delete must remove every child the contact method/account anchors.

        Regression: the delete removed ``core.contact_methods`` before the
        timeline/outreach/delivery/receipt rows that reference it, and removed
        ``trosa.accounts`` before its integration receipts.  A real customer
        with a contact-linked communication, an outreach message and a Sela
        receipt therefore returned 500 and removed nothing.
        """
        import db
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        marker = 'delete-fk-contact'
        created = client.post('/api/customers', json={
            'name': 'Contact Linked Delete Customer', 'company': 'Contact Linked Delete Co',
            'country': 'US',
            'contacts': [{'name': 'Linked Buyer', 'email': 'linked@delete-fk.example'}],
        })
        self.assertEqual(created.status_code, 201, created.get_json())
        customer_id = created.get_json()['id']
        contact_id = client.get(f'/api/customers/{customer_id}').get_json()['contacts'][0]['id']

        account_id = self.connection.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                  AND legacy_customer_id=?''', (customer_id,),
        ).fetchone()['account_id']
        contact = self.connection.execute(
            '''SELECT person_id, contact_method_id FROM trosa.contact_legacy_refs
                WHERE organization_id=trosa.compat_org_id() AND legacy_user_id='hamid'
                  AND legacy_contact_id=?''', (contact_id,),
        ).fetchone()
        contact_method_id = contact['contact_method_id']
        person_id = contact['person_id']
        self.assertTrue(contact_method_id)

        def uid(name):
            return self.connection.execute("SELECT trosa.compat_uuid(?)", (name,)).fetchone()[0]

        timeline_id = uid(marker + ':timeline')
        outreach_id = uid(marker + ':outreach')
        receipt_id = uid(marker + ':receipt')
        self.connection.execute(
            '''INSERT INTO trosa.timeline_events
                   (id, account_id, contact_method_id, event_type, direction, content, occurred_at)
               VALUES (?, ?, ?, 'communication', 'outbound', 'linked fact', now())''',
            (timeline_id, account_id, contact_method_id),
        )
        self.connection.execute(
            '''INSERT INTO trosa.outreach_messages
                   (id, account_id, contact_method_id, subject, body, provider_message_id, sent_at)
               VALUES (?, ?, ?, 'Linked quote', 'Linked body', ?, now())''',
            (outreach_id, account_id, contact_method_id, marker + '-msg'),
        )
        self.connection.execute(
            '''INSERT INTO trosa.email_delivery_events
                   (id, organization_id, contact_method_id, outreach_message_id, event_type, occurred_at)
               VALUES (?, trosa.compat_org_id(), ?, ?, 'delivered', now())''',
            (uid(marker + ':delivery'), contact_method_id, outreach_id),
        )
        self.connection.execute(
            '''INSERT INTO trosa.email_message_receipts
                   (id, organization_id, provider_message_id, account_id, contact_method_id, timeline_event_id)
               VALUES (?, trosa.compat_org_id(), ?, ?, ?, ?)''',
            (receipt_id, marker + '-receipt-msg', account_id, contact_method_id, timeline_id),
        )
        self.connection.execute(
            '''INSERT INTO audit.integration_receipts
                   (id, organization_id, integration, idempotency_key, request_sha256,
                    account_id, response_payload)
               VALUES (?, trosa.compat_org_id(), 'sela', ?, 'sha', ?, '{}'::jsonb)''',
            (uid(marker + ':integration'), marker + '-idem', account_id),
        )
        self.connection.commit()

        deleted = client.delete(f'/api/customers/{customer_id}/permanent')
        self.assertEqual(deleted.status_code, 200, deleted.get_json())

        for table in ('trosa.timeline_events', 'trosa.outreach_messages',
                      'trosa.email_message_receipts', 'audit.integration_receipts'):
            self.assertEqual(
                self.connection.execute(
                    f'SELECT count(*) FROM {table} WHERE account_id=?', (account_id,),
                ).fetchone()[0],
                0,
                table,
            )
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.email_delivery_events WHERE contact_method_id=?',
            (contact_method_id,)).fetchone()[0], 0)
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM core.contact_methods WHERE id=?', (contact_method_id,)).fetchone()[0], 0)
        if person_id:
            self.assertEqual(self.connection.execute(
                'SELECT count(*) FROM core.people WHERE id=?', (person_id,)).fetchone()[0], 0)
        self.assertEqual(self.connection.execute(
            'SELECT count(*) FROM trosa.accounts WHERE id=?', (account_id,)).fetchone()[0], 0)
        orphans = self.connection.execute(
            '''SELECT count(*) FROM trosa.account_legacy_refs ref
                 LEFT JOIN trosa.accounts account ON account.id=ref.account_id
                WHERE account.id IS NULL''',
        ).fetchone()[0]
        self.assertEqual(orphans, 0)
        module._INBOX_CACHE.clear()

    def test_sela_agent_request_visible_key_recovers_candidate_id(self):
        """A Sela human request keeps its source id through the PG Inbox projection.

        The canonical storage key is ``compat:<user>:<raw>``; if the API exposed
        that instead of the functional raw key, the anchored
        ``sela:agent-request:`` parser returned an empty candidate_id and the
        frontend review regex never matched.
        """
        import db
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        source_id = 'pg-sela-visible-key-source'
        created = client.post('/api/integrations/sela/needs', json={'request': {
            'source_id': source_id,
            'need': 'Confirm the visible Inbox key contract.',
            'context': 'The dedupe key must round-trip through the API.',
        }})
        self.assertEqual(created.status_code, 200, created.get_json())
        need_id = created.get_json()['item']['trosa_inbox_id']

        listed = client.get('/api/integrations/sela/needs?status=open')
        self.assertEqual(listed.status_code, 200, listed.get_json())
        view = next(item for item in listed.get_json()['needs'] if item['trosa_inbox_id'] == need_id)
        self.assertEqual(view['candidate_id'], source_id)

        row = next(item for item in client.get('/api/inbox').get_json()['items'] if item['id'] == need_id)
        self.assertTrue(row['dedupe_key'].startswith(f'sela:agent-request:{source_id}:'), row['dedupe_key'])
        self.assertFalse(row['dedupe_key'].startswith('compat:'), row['dedupe_key'])

    def test_customer_profile_update_preserves_external_identity_and_last_contact(self):
        """An ordinary profile save must not blank the Sela link or last contact.

        ``customer_records`` treats a present payload key as authoritative, so a
        partial update that defaulted ``external_source``/``external_id``/
        ``last_contact`` to '' silently erased canonical data.
        """
        import db
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        source_id = 'pg-profile-preserve-source'
        created = client.post(
            '/api/integrations/sela/prospects',
            headers={'X-Idempotency-Key': 'pg-profile-preserve-1'},
            json={'prospect': {
                'source_id': source_id, 'company': 'Profile Preserve Co',
                'website': 'https://profile-preserve.example', 'country': 'US',
                'business_type': 'acrylic', 'status': 'qualified',
                'outreach_status': 'SENT', 'sent_at': '2026-09-20T10:00:00+08:00',
                'gmail_message_id': 'pg-profile-preserve-outbound-1',
                'contact': {'email': 'preserve@profile-preserve.example'},
            }},
        )
        self.assertEqual(created.status_code, 200, created.get_json())
        customer_id = int(created.get_json()['trosa_id'])

        self.connection.execute(
            """UPDATE trosa.accounts SET last_contact_at=trosa.compat_time('2026-09-16 09:00:00')
                WHERE id=(SELECT account_id FROM trosa.account_legacy_refs
                           WHERE organization_id=trosa.compat_org_id()
                             AND legacy_user_id='hamid' AND legacy_customer_id=?)""",
            (customer_id,),
        )
        self.connection.commit()

        before = self.connection.execute(
            'SELECT external_source, external_id, last_interaction_on '
            'FROM trosa.customer_records WHERE id=?', (customer_id,),
        ).fetchone()
        self.assertEqual(before['external_source'], 'sela')
        self.assertEqual(before['external_id'], source_id)
        self.assertEqual(before['last_interaction_on'], '2026-09-16')

        updated = client.put(f'/api/customers/{customer_id}', json={'notes': 'profile edit probe'})
        self.assertEqual(updated.status_code, 200, updated.get_json())

        after = self.connection.execute(
            'SELECT external_source, external_id, last_interaction_on '
            'FROM trosa.customer_records WHERE id=?', (customer_id,),
        ).fetchone()
        self.assertEqual(after['external_source'], 'sela')
        self.assertEqual(after['external_id'], source_id)
        self.assertEqual(after['last_interaction_on'], '2026-09-16')

    def test_customer_source_is_a_durable_canonical_fact(self):
        """Source persists in PostgreSQL and is projected by every read surface."""
        import trosa_domain
        from tools.postgres_rehearsal import load_fixture

        ids = load_fixture()
        customer_id = ids['customer_id']
        record = trosa_domain.customer_record(self.connection, customer_id)
        self.assertEqual(record.get('source'), '')
        self.assertEqual(record.get('source_detail'), '')

        trosa_domain.update_customer(self.connection, customer_id=customer_id, values={
            'source': '展会', 'source_detail': 'SIGN CHINA 2026',
        })
        self.connection.commit()
        record = trosa_domain.customer_record(self.connection, customer_id)
        self.assertEqual(record['source'], '展会')
        self.assertEqual(record['source_detail'], 'SIGN CHINA 2026')

        # An unrelated partial update must not blank a recorded source.
        trosa_domain.update_customer(self.connection, customer_id=customer_id, values={'notes': 'probe'})
        self.connection.commit()
        self.assertEqual(trosa_domain.customer_record(self.connection, customer_id)['source'], '展会')

        # The compatibility adapter also exposes the appended columns.
        columns = {
            row[0] for row in self.connection.execute(
                """SELECT column_name FROM information_schema.columns
                    WHERE table_schema='trade_os_compat' AND table_name='customers'
                      AND column_name IN ('source', 'source_detail')""",
            ).fetchall()
        }
        self.assertEqual(columns, {'source', 'source_detail'})

    def test_compat_time_is_business_timezone_independent_of_session(self):
        """Naive compatibility timestamps mean Trosa business time on every server.

        The production PostgreSQL service runs with a UTC session while the
        rehearsal inherits Asia/Shanghai; ``compat_local_date`` is hardcoded to
        Asia/Shanghai.  A session-dependent ``compat_time`` shifted writes by
        eight hours and rolled the calendar day for late local times.
        """
        import db
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        db.set_db_user('hamid')
        connection = db.get_db()
        try:
            self.assertEqual(connection.execute('SHOW TimeZone').fetchone()[0], 'Asia/Shanghai')
            connection.raw.execute("SET TIME ZONE 'UTC'")
            connection.raw.commit()
            naive_date = connection.execute(
                "SELECT trosa.compat_local_date(trosa.compat_time('2026-09-17 23:30:00')) AS d"
            ).fetchone()['d']
            self.assertEqual(naive_date, '2026-09-17')
            offset_date = connection.execute(
                "SELECT trosa.compat_local_date(trosa.compat_time('2026-09-17T23:30:00+03:00')) AS d"
            ).fetchone()['d']
            self.assertEqual(offset_date, '2026-09-18')
        finally:
            connection.close()
            db.set_db_user(None)

    def test_outreach_modern_read_matches_compat_view_date_shape(self):
        """The modern Outreach read must return the same date-shaped value as the view."""
        import db
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)

        source_id = 'pg-outreach-date-shape'
        created = client.post(
            '/api/integrations/sela/prospects',
            headers={'X-Idempotency-Key': 'pg-outreach-date-shape-1'},
            json={'prospect': {
                'source_id': source_id, 'company': 'Outreach Date Shape Co',
                'website': 'https://outreach-date-shape.example', 'country': 'US',
                'business_type': 'acrylic', 'status': 'qualified',
                'outreach_status': 'SENT', 'sent_at': '2026-09-20T19:30:00+08:00',
                'gmail_message_id': 'pg-outreach-date-shape-outbound-1',
                'contact': {'email': 'date-shape@outreach-date-shape.example'},
            }},
        )
        self.assertEqual(created.status_code, 200, created.get_json())
        customer_id = int(created.get_json()['trosa_id'])

        db.set_db_user('hamid')
        connection = db.get_db()
        try:
            modern = next(row for row in module._modern_outreach_rows(connection, customer_id=customer_id)
                          if row['external_id'] == source_id or row['message_id'] == source_id)
            view = connection.execute(
                'SELECT sent_date FROM outreach_emails WHERE customer_id=? AND subject=?',
                (customer_id, modern['subject']),
            ).fetchone()
        finally:
            connection.close()
            db.set_db_user(None)
        self.assertEqual(modern['sent_date'], '2026-09-20')
        self.assertEqual(view['sent_date'], '2026-09-20')

    def test_concurrent_team_invitation_accept_has_single_winner(self):
        """The guarded canonical UPDATE admits exactly one concurrent winner.

        The compatibility view's INSTEAD OF trigger always upserts and
        PostgreSQL reports the number of matched view rows, so a rowcount gate
        on the view let two racing accepts both succeed.
        """
        import threading

        import db
        from tools.postgres_rehearsal import load_fixture

        load_fixture()
        invitation_id = 'pg-invite-race-1'
        token_hash = 'pg-invite-race-hash-1'
        self.connection.execute(
            """INSERT INTO identity.team_invitations
                   (id, organization_id, token_hash, created_by, created_at, expires_at,
                    accepted_at, accepted_user_id, revoked_at)
               VALUES (?, trosa.compat_org_id(), ?, 'hamid', '2099-01-01T00:00:00+00:00',
                       '2099-01-02T00:00:00+00:00', '', '', '')
               ON CONFLICT (id) DO UPDATE SET accepted_at='', accepted_user_id='', revoked_at=''""",
            (invitation_id, token_hash),
        )
        self.connection.commit()

        barrier = threading.Barrier(2)
        rowcounts, errors = [], []

        def attempt(index):
            try:
                connection = db.get_system_db()
                try:
                    connection.execute('BEGIN')
                    row = connection.execute(
                        """SELECT id FROM trade_os_compat.team_invitations
                            WHERE token_hash=? AND COALESCE(accepted_at,'')=''
                              AND COALESCE(revoked_at,'')=''""",
                        (token_hash,),
                    ).fetchone()
                    if row is None:
                        connection.rollback()
                        rowcounts.append(0)
                        return
                    barrier.wait(timeout=10)
                    updated = connection.execute(
                        """UPDATE identity.team_invitations SET accepted_at=?, accepted_user_id=?
                            WHERE organization_id=trosa.compat_org_id()
                              AND id=? AND COALESCE(accepted_at,'')=''""",
                        (f'2099-01-01T00:00:0{index}+00:00', f'user{index}', invitation_id),
                    )
                    rowcounts.append(updated.rowcount)
                    connection.commit()
                finally:
                    connection.close()
            except Exception as exc:  # pragma: no cover - concurrency must hold
                errors.append(repr(exc))

        threads = [threading.Thread(target=attempt, args=(index,)) for index in (1, 2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(sorted(rowcounts), [0, 1])
        accepted = self.connection.execute(
            "SELECT count(*) FROM identity.team_invitations WHERE id=? AND COALESCE(accepted_at,'')<>''",
            (invitation_id,),
        ).fetchone()[0]
        self.assertEqual(accepted, 1)


    def test_customer_ledger_reads_follow_the_list_facts_and_stay_isolated_in_postgres(self):
        """The read-only ledger index/rows agree with GET /api/customers on real PostgreSQL."""
        from datetime import timedelta

        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        today = module._calendar_today()

        def day(offset):
            return (today - timedelta(days=offset)).isoformat()

        def create(company):
            response = client.post('/api/customers', json={
                'name': company + ' Buyer', 'company': company, 'country': 'US', 'field': 'ledger pg',
            })
            self.assertEqual(response.status_code, 201, response.get_json())
            return response.get_json()['id']

        replied = create('Ledger PG Replied Co')
        waiting = create('Ledger PG Waiting Co')
        quiet = create('Ledger PG Quiet Co')
        self.assertEqual(client.post(f'/api/customers/{replied}/follow_history', json={
            'activity_content': 'Ledger PG inbound reply', 'activity_type': 'customer_reply',
            'direction': 'inbound', 'follow_date': day(1), 'source': 'postgres-rehearsal-ledger',
        }).status_code, 200)
        self.assertEqual(client.post(f'/api/customers/{replied}/tasks', json={
            'title': 'Ledger PG next step', 'due_date': (today + timedelta(days=3)).isoformat(),
        }).status_code, 201)
        self.assertEqual(client.post(f'/api/customers/{waiting}/outreach', json={
            'subject': 'Ledger PG quotation', 'content': 'Sent', 'sent_date': day(20), 'reply_status': 'pending',
        }).status_code, 201)

        ledger = client.get('/api/customers/ledger?search=Ledger+PG')
        self.assertEqual(ledger.status_code, 200, ledger.get_json())
        payload = ledger.get_json()
        order = [entry[0] for entry in payload['index']]
        self.assertEqual(order, [replied, waiting, quiet])
        self.assertEqual([entry[1] for entry in payload['index']], [1, 20, None])
        # A search is one flat relevance list; equal scores fall back to recent activity.
        self.assertTrue(payload['ranked'])
        self.assertEqual([(s['key'], s['start'], s['count']) for s in payload['segments']],
                         [('search', 0, 3)])
        self.assertEqual(payload['counts'], {
            'all': 3, 'communicated': 1, 'uncontacted': 2, 'waiting': 1, 'silent': payload['counts']['silent'],
            'no_next': 2,
        })

        # Same facts as the legacy list under every dynamic view.
        for view in ('uncontacted', 'communicated', 'waiting', 'silent', 'no_next'):
            legacy = client.get(f'/api/customers?search=Ledger+PG&view={view}').get_json()
            via_ledger = client.get(f'/api/customers/ledger?search=Ledger+PG&view={view}').get_json()
            self.assertEqual({item['id'] for item in legacy['customers']},
                             {entry[0] for entry in via_ledger['index']}, view)
            self.assertEqual(via_ledger['total'], payload['counts'][view] if view != 'all' else 3)

        rows = client.get('/api/customers/ledger/rows?ids=' + ','.join(map(str, order))).get_json()['rows']
        self.assertEqual([row['id'] for row in rows], order)
        self.assertEqual(set(rows[0]), {
            'id', 'company', 'person', 'country', 'timezone', 'timezone_source', 'field', 'source', 'website',
            'event_date', 'days', 'flags', 'created_date', 'first_contact_date',
            'has_contact', 'waiting_reply', 'activity_kind', 'activity_snippet', 'next_task_title',
            'next_task_date', 'next_task_days', 'match',
        })
        self.assertEqual(rows[0]['next_task_title'], 'Ledger PG next step')
        self.assertEqual(rows[0]['next_task_days'], 3)
        self.assertTrue(rows[1]['waiting_reply'])
        self.assertEqual(rows[0]['created_date'], today.isoformat())
        self.assertEqual(rows[0]['first_contact_date'], day(1))
        self.assertEqual(rows[1]['first_contact_date'], day(20))
        self.assertEqual(rows[2]['first_contact_date'], '')

        # Added-time sorting prefers first contact (replied day 1, waiting day 20)
        # and falls back to the PostgreSQL created_at for quiet customers (today).
        added_desc = client.get('/api/customers/ledger?search=Ledger+PG&sort=created_at&order=desc').get_json()
        self.assertEqual(added_desc['sort'], 'created_at')
        self.assertEqual(added_desc['order'], 'desc')
        self.assertFalse(added_desc['ranked'])
        self.assertEqual([entry[0] for entry in added_desc['index']], [quiet, replied, waiting])
        expected_segments = []
        for sort_date in (today.isoformat(), day(1), day(20)):
            key = sort_date[:7]
            if expected_segments and expected_segments[-1][0] == key:
                expected_segments[-1] = (key, expected_segments[-1][1] + 1)
            else:
                expected_segments.append((key, 1))
        self.assertEqual([(s['key'], s['count']) for s in added_desc['segments']], expected_segments)
        added_asc = client.get('/api/customers/ledger?search=Ledger+PG&sort=created_at&order=asc').get_json()
        self.assertEqual([entry[0] for entry in added_asc['index']], [waiting, replied, quiet])

        # Bounded ids and per-user isolation.
        self.assertEqual(client.get('/api/customers/ledger/rows?ids=' + ','.join(['1'] * 101)).status_code, 400)
        other = module.app.test_client()
        self.assertEqual(other.post('/api/auth/login', json={'user': 'amy'}).status_code, 200)
        foreign = other.get('/api/customers/ledger?search=Ledger+PG').get_json()
        self.assertEqual(foreign['index'], [])
        self.assertEqual(other.get('/api/customers/ledger/rows?ids=' + ','.join(map(str, order))).get_json()['rows'], [])

    def test_multi_word_search_and_same_name_collapse_on_real_postgres(self):
        """多词搜索要求每个词都命中；同名记录折叠时保留有沟通的那条并说明还有几条。"""
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        today = module._calendar_today()
        mark = uuid.uuid4().hex[:8]
        word_acrylic = 'Acrylic' + mark
        word_sourcing = 'Sourcing' + mark
        twins_a = 'Twins' + mark
        twins_b = 'Plastics' + mark

        def create(company):
            response = client.post('/api/customers', json={
                'name': company + ' Buyer', 'company': company, 'country': 'US', 'field': 'search pg',
            })
            self.assertEqual(response.status_code, 201, response.get_json())
            return response.get_json()['id']

        # 1) Every word of a multi-word query must match the same customer.
        both_words = create(f'Alpha{mark} {word_acrylic} {word_sourcing}')
        one_word = create(f'Beta{mark} {word_acrylic}')
        try:
            narrowed = client.get('/api/customers/ledger',
                                  query_string={'search': f'{word_acrylic} {word_sourcing}'}).get_json()
            self.assertEqual([entry[0] for entry in narrowed['index']], [both_words])
            broad = client.get('/api/customers/ledger', query_string={'search': word_acrylic}).get_json()
            self.assertEqual(sorted(entry[0] for entry in broad['index']), sorted([both_words, one_word]))

            # 2) A same-name pair shows one row: the one holding the communication.
            silent = create(f'{twins_a} {twins_b}')
            talking = create(f'{twins_a} {twins_b}')
            self.assertEqual(client.post(f'/api/customers/{talking}/follow_history', json={
                'activity_content': f'Twins reply {mark}', 'activity_type': 'customer_reply',
                'direction': 'inbound', 'follow_date': today.isoformat(),
                'source': 'postgres-rehearsal-search',
            }).status_code, 200)
            payload = client.get('/api/customers/ledger',
                                 query_string={'search': f'{twins_a} {twins_b}'}).get_json()
            self.assertEqual(payload['total'], 1)
            self.assertEqual([entry[0] for entry in payload['index']], [talking])
            self.assertEqual(payload['same_name_hints'], {str(talking): {'count': 1, 'has_activity': False}})
            legacy = client.get('/api/customers',
                                query_string={'search': f'{twins_a} {twins_b}'}).get_json()
            self.assertEqual([item['id'] for item in legacy['customers']], [talking])
            rows = client.get('/api/customers/ledger/rows',
                              query_string={'ids': str(talking)}).get_json()['rows']
            self.assertEqual([row['id'] for row in rows], [talking])
            self.assertTrue(rows[0]['activity_snippet'])
        finally:
            for customer_id in (both_words, one_word, silent, talking):
                client.delete(f'/api/customers/{customer_id}')

    def test_country_search_understands_chinese_and_english_on_real_postgres(self):
        """搜“瑞典”能找到存为 Sweden 的客户，反之亦然；“瑞”不扩展，公司名命中不变。"""
        module = self._app_module()
        module._INBOX_CACHE.clear()
        client = module.app.test_client()
        self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        mark = 'Ctry' + uuid.uuid4().hex[:8]

        def create(company, country):
            response = client.post('/api/customers', json={
                'name': company + ' Buyer', 'company': company, 'country': country, 'field': 'country pg',
            })
            self.assertEqual(response.status_code, 201, response.get_json())
            return response.get_json()['id']

        sweden_en = create(f'{mark} Nordic', 'Sweden')
        sweden_zh = create(f'{mark} Stockholm', '瑞典')
        united_states = create(f'{mark} Liberty', 'USA')  # saved as 美国 by normalize_country
        created = (sweden_en, sweden_zh, united_states)
        try:
            def ids(path, query):
                payload = client.get(path, query_string={'search': query}).get_json()
                if 'index' in payload:
                    return {entry[0] for entry in payload['index']} & set(created)
                return {item['id'] for item in payload['customers']} & set(created)

            for path in ('/api/customers', '/api/customers/ledger'):
                for query in ('瑞典', 'Sweden', 'sweden', f'{mark} 瑞典', f'{mark} Sweden'):
                    self.assertEqual(ids(path, query), {sweden_en, sweden_zh}, (path, query))
                for query in ('美国', 'USA', 'United States', f'{mark} usa'):
                    self.assertEqual(ids(path, query), {united_states}, (path, query))
                self.assertEqual(ids(path, f'{mark} 瑞'), {sweden_zh}, path)
                self.assertEqual(ids(path, f'{mark} Nordic'), {sweden_en}, path)
            row = client.get('/api/customers/ledger/rows',
                             query_string={'ids': str(sweden_en), 'search': '瑞典'}).get_json()['rows']
            self.assertEqual([item['id'] for item in row], [sweden_en])
            self.assertEqual(row[0]['country'], 'Sweden')
        finally:
            for customer_id in created:
                client.delete(f'/api/customers/{customer_id}')

    # -------------------------------------------- Agent gateway undo in PG
    #
    # Undo conflict detection compares the snapshot's business columns.  These
    # tests pin the PostgreSQL behaviour that a same-Customer batch advances the
    # auto-maintained ``updated_at`` between child restores, and that a real
    # business edit is still refused.

    # Auto-maintained columns excluded from the deterministic state signature.
    # Keep this in sync with ``app._UNDO_VOLATILE_COLUMNS``: the guard and the
    # test must ignore exactly the same set, no broad timestamp wildcard.
    _SIGNATURE_VOLATILE_COLUMNS = {
        'customers': frozenset({'updated_at'}),
        'reminders': frozenset({'updated_at'}),
        'follow_up_logs': frozenset({'updated_at'}),
    }

    def _agent_gateway(self, module, scopes=('crm:write',)):
        """Mint a write token and return (gateway client, auth headers)."""
        session = module.app.test_client()
        self.assertEqual(
            session.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200
        )
        created = session.post('/api/agent-gateway/tokens', json={'scopes': list(scopes)})
        self.assertEqual(created.status_code, 201, created.get_json())
        token = created.get_json()['data']['token']
        return module.app.test_client(), {'Authorization': 'Bearer ' + token}

    def _gateway_action(self, gateway, headers, action, payload, key, customer_id=None):
        body = {'action': action, 'payload': payload}
        if customer_id is not None:
            body['customer_id'] = customer_id
        return gateway.post(
            '/api/gateway/actions',
            headers={**headers, 'Idempotency-Key': key}, json=body,
        )

    def _undo_gateway_action(self, gateway, headers, action_id):
        return gateway.post(f'/api/gateway/actions/{action_id}/undo', headers=headers)

    @staticmethod
    def _gateway_key(label):
        """Idempotency keys must be unique per request and per test run."""
        return f'{label}-{os.urandom(8).hex()}'

    def _create_pg_customer(self, name):
        import trosa_domain

        customer_id = trosa_domain.create_customer(self.connection, values={
            'name': name, 'company': name + ' Co',
        })
        self.connection.commit()
        return int(customer_id)

    def _create_pg_task(self, customer_id, title, due_date):
        import trosa_domain

        task_id = trosa_domain.merge_open_task(
            self.connection, customer_id=customer_id, title=title, content=title,
            reason='gateway round trip', due_on=due_date, now='2026-11-01 09:00:00',
        )
        self.connection.commit()
        return int(task_id)

    def _create_pg_contact(self, customer_id, name, email):
        import trosa_domain

        contact_id = trosa_domain.create_contact(self.connection, customer_id=customer_id, values={
            'name': name, 'email': email, 'contact_type': 'person',
        }, created_at='2026-11-01 09:00:00')
        self.connection.commit()
        return int(contact_id)

    def _create_pg_inbox(self, customer_id, title, dedupe_key):
        import trosa_domain

        item_id = trosa_domain.create_inbox_item(
            self.connection, item_type=('browser_capture' if customer_id is None else 'rehearsal_review'),
            title=title, content='回归 gateway round trip', customer_id=customer_id,
            dedupe_key=dedupe_key, status='open', created_at='2026-11-01 09:00:00',
        )
        self.connection.commit()
        return int(item_id)

    def _open_task_titles(self, customer_id):
        self.connection.rollback()
        return sorted(
            row['title'] for row in self.connection.execute(
                "SELECT title FROM trade_os_compat.reminders WHERE customer_id=? AND is_done=0",
                (customer_id,),
            ).fetchall()
        )

    def _normalized_signature_row(self, table, row):
        volatile = self._SIGNATURE_VOLATILE_COLUMNS.get(table, frozenset())
        return {
            key: None if value is None else str(value)
            for key, value in dict(row).items() if key not in volatile
        }

    def _business_signature(self, customer_id):
        """Deterministic business state for one Customer, ignoring auto columns."""
        self.connection.rollback()
        signature = {}
        for table in ('customers', 'contacts', 'reminders', 'follow_up_logs',
                      'inbox_items', 'outreach_emails'):
            column = 'id' if table == 'customers' else 'customer_id'
            rows = self.connection.execute(
                f"SELECT * FROM trade_os_compat.{table} WHERE {column}=? ORDER BY id",
                (customer_id,),
            ).fetchall()
            signature[table] = [self._normalized_signature_row(table, row) for row in rows]
        activity_ids = [
            row['id'] for row in self.connection.execute(
                "SELECT id FROM trade_os_compat.follow_up_logs WHERE customer_id=?",
                (customer_id,),
            ).fetchall()
        ]
        for table in ('communication_sources', 'communication_source_items'):
            if activity_ids:
                marks = ','.join('?' for _ in activity_ids)
                rows = self.connection.execute(
                    f"SELECT * FROM trade_os_compat.{table} "
                    f"WHERE activity_id IN ({marks}) ORDER BY id", activity_ids,
                ).fetchall()
            else:
                rows = []
            signature[table] = [self._normalized_signature_row(table, row) for row in rows]
        return signature

    def _active_customer_ids(self):
        self.connection.rollback()
        return sorted(
            int(row['id']) for row in self.connection.execute(
                "SELECT id FROM trade_os_compat.customers WHERE COALESCE(is_deleted, 0)=0"
            ).fetchall()
        )

    def test_batch_two_tasks_same_customer_undo_on_postgres(self):
        """One Customer with two created tasks undoes as a whole in PostgreSQL."""
        module = self._app_module()
        gateway, headers = self._agent_gateway(module)
        customer_id = self._create_pg_customer('回归 批次撤销客户')
        created = self._gateway_action(gateway, headers, 'batch', {'actions': [
            {'action': 'create_task', 'customer_id': customer_id,
             'payload': {'title': '回归 批次待办甲', 'due_date': '2026-11-11'}},
            {'action': 'create_task', 'customer_id': customer_id,
             'payload': {'title': '回归 批次待办乙', 'due_date': '2026-11-12'}},
        ]}, self._gateway_key('pg-batch-undo'))
        self.assertEqual(created.status_code, 201, created.get_json())
        action_id = created.get_json()['data']['action']['id']
        self.assertEqual(
            set(self._open_task_titles(customer_id)), {'回归 批次待办甲', '回归 批次待办乙'}
        )

        undone = self._undo_gateway_action(gateway, headers, action_id)
        self.assertEqual(undone.status_code, 200, undone.get_json())
        self.assertEqual(self._open_task_titles(customer_id), [])

    def test_batch_failure_rolls_back_landed_children_on_postgres(self):
        """A failed batch leaves no residue, including a second landed child."""
        module = self._app_module()
        gateway, headers = self._agent_gateway(module)

        # First child valid, second child invalid: the first must not remain.
        customer_id = self._create_pg_customer('回归 批次失败甲')
        failed = self._gateway_action(gateway, headers, 'batch', {'actions': [
            {'action': 'create_task', 'customer_id': customer_id,
             'payload': {'title': '回归 残留甲', 'due_date': '2026-11-13'}},
            {'action': 'create_task', 'customer_id': 987654321,
             'payload': {'title': '回归 不存在客户', 'due_date': '2026-11-14'}},
        ]}, self._gateway_key('pg-batch-fail-1'))
        self.assertEqual(failed.status_code, 404, failed.get_json())
        self.assertEqual(self._open_task_titles(customer_id), [])

        # Two landed same-Customer children followed by a failure exercise the
        # reverse rollback path that advances the shared Customer updated_at.
        customer_id = self._create_pg_customer('回归 批次失败乙')
        failed = self._gateway_action(gateway, headers, 'batch', {'actions': [
            {'action': 'create_task', 'customer_id': customer_id,
             'payload': {'title': '回归 残留乙一', 'due_date': '2026-11-15'}},
            {'action': 'create_task', 'customer_id': customer_id,
             'payload': {'title': '回归 残留乙二', 'due_date': '2026-11-16'}},
            {'action': 'create_task', 'customer_id': 987654321,
             'payload': {'title': '回归 不存在客户二', 'due_date': '2026-11-17'}},
        ]}, self._gateway_key('pg-batch-fail-2'))
        self.assertEqual(failed.status_code, 404, failed.get_json())
        self.assertEqual(self._open_task_titles(customer_id), [])

    def test_single_undo_tolerates_updated_at_drift_on_postgres(self):
        """An unrelated write touching updated_at must not block a single undo."""
        module = self._app_module()
        gateway, headers = self._agent_gateway(module)
        customer_id = self._create_pg_customer('回归 updated_at 漂移')
        created = self._gateway_action(gateway, headers, 'create_task', {
            'title': '回归 漂移待办', 'due_date': '2026-11-18',
        }, self._gateway_key('pg-drift'), customer_id=customer_id)
        self.assertEqual(created.status_code, 201, created.get_json())
        action_id = created.get_json()['data']['action']['id']
        self.assertIn('回归 漂移待办', self._open_task_titles(customer_id))

        # An unrelated write advances the Customer's auto timestamp only.
        self.connection.rollback()
        self.connection.execute(
            '''UPDATE trosa.accounts
                  SET updated_at = now() + interval '1 hour'
                WHERE id = (SELECT account_id FROM trosa.account_legacy_refs
                             WHERE organization_id=trosa.compat_org_id()
                               AND legacy_user_id='hamid' AND legacy_customer_id=?)''',
            (customer_id,),
        )
        self.connection.commit()

        undone = self._undo_gateway_action(gateway, headers, action_id)
        self.assertEqual(undone.status_code, 200, undone.get_json())
        self.assertNotIn('回归 漂移待办', self._open_task_titles(customer_id))

    def test_undo_rejects_real_business_conflict_on_postgres(self):
        """A genuine edit to a snapshot business column is still refused (409)."""
        module = self._app_module()
        gateway, headers = self._agent_gateway(module)
        customer_id = self._create_pg_customer('回归 真冲突客户')
        created = self._gateway_action(gateway, headers, 'create_task', {
            'title': '回归 冲突待办', 'due_date': '2026-11-19',
        }, self._gateway_key('pg-conflict'), customer_id=customer_id)
        self.assertEqual(created.status_code, 201, created.get_json())
        action_id = created.get_json()['data']['action']['id']

        # A genuine concurrent edit to a business column in the undo snapshot.
        self.connection.rollback()
        self.connection.execute(
            "UPDATE trade_os_compat.customers SET notes=? WHERE id=?",
            ('人工端到端备注', customer_id),
        )
        self.connection.commit()

        undone = self._undo_gateway_action(gateway, headers, action_id)
        self.assertEqual(undone.status_code, 409, undone.get_json())
        self.connection.rollback()
        self.assertEqual(
            self.connection.execute(
                "SELECT notes FROM trade_os_compat.customers WHERE id=?", (customer_id,)
            ).fetchone()['notes'],
            '人工端到端备注',
        )
        self.assertIn('回归 冲突待办', self._open_task_titles(customer_id))

    def test_every_reversible_gateway_action_round_trips_on_postgres(self):
        """Every reversible=True action executes, undoes, and restores its data."""
        import trosa_domain

        module = self._app_module()
        gateway, headers = self._agent_gateway(module)
        tested = set()

        def key(label):
            return self._gateway_key('pg-roundtrip-' + label)

        def run(action, payload, customer_id, label):
            tested.add(action)
            before = self._business_signature(customer_id)
            response = self._gateway_action(
                gateway, headers, action, payload, key(label), customer_id=customer_id,
            )
            self.assertIn(response.status_code, (200, 201), (action, response.get_json()))
            action_id = response.get_json()['data']['action']['id']
            self.assertTrue(action_id, action)
            undone = self._undo_gateway_action(gateway, headers, action_id)
            self.assertEqual(undone.status_code, 200, (action, undone.get_json()))
            self.assertEqual(self._business_signature(customer_id), before, action)

        customer_id = self._create_pg_customer('回归 回环沟通')
        run('record_communication', {
            'activity_content': '回归 回环沟通内容', 'follow_date': '2026-11-21',
            'activity_type': 'follow_up', 'direction': 'outbound',
        }, customer_id, 'record-communication')

        customer_id = self._create_pg_customer('回归 回环联系人')
        run('create_contact', {
            'name': '回归 回环买家', 'email': 'pg-roundtrip-contact@example.test',
            'contact_type': 'person',
        }, customer_id, 'create-contact')

        customer_id = self._create_pg_customer('回归 回环待办')
        run('create_task', {'title': '回归 回环待办一', 'due_date': '2026-11-22'},
            customer_id, 'create-task')

        customer_id = self._create_pg_customer('回归 回环完成待办')
        task_id = self._create_pg_task(customer_id, '回归 回环完成一', '2026-11-23')
        run('complete_task', {'task_id': task_id, 'activity_content': '回归 回环完成'},
            customer_id, 'complete-task')

        customer_id = self._create_pg_customer('回归 回环修改待办')
        task_id = self._create_pg_task(customer_id, '回归 回环修改前', '2026-11-24')
        run('update_task', {'task_id': task_id, 'title': '回归 回环修改后',
                            'remind_date': '2026-11-25'}, customer_id, 'update-task')

        customer_id = self._create_pg_customer('回归 回环修改客户')
        run('update_customer', {'notes': '回归 回环新备注'}, customer_id, 'update-customer')

        customer_id = self._create_pg_customer('回归 回环修改联系人')
        contact_id = self._create_pg_contact(
            customer_id, '回归 回环联系人前', 'pg-roundtrip-update-contact@example.test')
        run('update_contact', {'contact_id': contact_id, 'name': '回归 回环联系人后',
                               'notes': '回归 回环联系人备注'}, customer_id, 'update-contact')

        customer_id = self._create_pg_customer('回归 回环修改沟通')
        recorded = self._gateway_action(gateway, headers, 'record_communication', {
            'activity_content': '回归 回环修改沟通原始内容', 'follow_date': '2026-11-29',
            'activity_type': 'follow_up', 'direction': 'outbound',
        }, key('update-communication-record'), customer_id=customer_id)
        self.assertIn(recorded.status_code, (200, 201), recorded.get_json())
        communication_id = recorded.get_json()['data']['action']['related_id']
        tested.add('update_communication')
        before = self._business_signature(customer_id)
        updated = self._gateway_action(gateway, headers, 'update_communication', {
            'log_id': communication_id, 'content': '回归 回环修改沟通新内容',
        }, key('update-communication-update'), customer_id=customer_id)
        self.assertIn(updated.status_code, (200, 201), updated.get_json())
        undone = self._undo_gateway_action(
            gateway, headers, updated.get_json()['data']['action']['id'])
        self.assertEqual(undone.status_code, 200, undone.get_json())
        self.assertEqual(self._business_signature(customer_id), before)

        customer_id = self._create_pg_customer('回归 回环处理 Inbox')
        inbox_id = self._create_pg_inbox(customer_id, '回归 回环待处理', 'pg-roundtrip-inbox-resolve')
        run('resolve_inbox', {'inbox_item_id': inbox_id, 'resolution_note': '回环处理'},
            customer_id, 'resolve-inbox')

        customer_id = self._create_pg_customer('回归 回环归属 Inbox')
        inbox_id = self._create_pg_inbox(None, '回归 回环待归属', 'pg-roundtrip-inbox-assign')
        run('assign_inbox_customer', {'inbox_item_id': inbox_id}, customer_id, 'assign-inbox')

        customer_id = self._create_pg_customer('回归 回环归档客户')
        run('archive_customer', {}, customer_id, 'archive-customer')

        customer_id = self._create_pg_customer('回归 回环恢复客户')
        trosa_domain.set_customer_deleted(
            self.connection, customer_id=customer_id, deleted=True,
            changed_at='2026-11-26 09:00:00',
        )
        self.connection.commit()
        run('restore_customer', {}, customer_id, 'restore-customer')

        # batch is itself reversible; its round trip is covered above too.
        tested.add('batch')
        customer_id = self._create_pg_customer('回归 回环批次')
        before = self._business_signature(customer_id)
        created = self._gateway_action(gateway, headers, 'batch', {'actions': [
            {'action': 'create_task', 'customer_id': customer_id,
             'payload': {'title': '回归 回环批次一', 'due_date': '2026-11-27'}},
            {'action': 'create_task', 'customer_id': customer_id,
             'payload': {'title': '回归 回环批次二', 'due_date': '2026-11-28'}},
        ]}, key('batch'))
        self.assertEqual(created.status_code, 201, created.get_json())
        undone = self._undo_gateway_action(
            gateway, headers, created.get_json()['data']['action']['id'])
        self.assertEqual(undone.status_code, 200, undone.get_json())
        self.assertEqual(self._business_signature(customer_id), before)

        # create_customer undo archives the new Customer, restoring visibility.
        tested.add('create_customer')
        active_before = self._active_customer_ids()
        created = self._gateway_action(gateway, headers, 'create_customer', {
            'name': '回归 回环新客户', 'company': '回归 回环新客户 Co',
        }, key('create-customer'))
        self.assertIn(created.status_code, (200, 201), created.get_json())
        created_data = created.get_json()['data']
        new_customer_id = int(created_data['action']['customer_id'])
        undone = self._undo_gateway_action(gateway, headers, created_data['action']['id'])
        self.assertEqual(undone.status_code, 200, undone.get_json())
        self.assertEqual(self._active_customer_ids(), active_before)
        self.connection.rollback()
        self.assertEqual(
            int(self.connection.execute(
                "SELECT is_deleted FROM trade_os_compat.customers WHERE id=?",
                (new_customer_id,),
            ).fetchone()['is_deleted']),
            1,
        )

        reversible = {
            name for name, entry in module._GATEWAY_ACTION_POLICY.items()
            if entry.get('reversible')
        }
        self.assertEqual(tested, reversible)


    def test_member_followup_thread_owner_and_gateway_scope_on_postgres(self):
        """Member note/followup threads resolve owner and thread-scoped CRM in PG."""
        import hashlib
        import json

        import db
        import inbox_dialogue as dialogue
        import trosa_domain

        module = self._app_module()
        amy = module.app.test_client()
        self.assertEqual(amy.post('/api/auth/login', json={'user': 'amy'}).status_code, 200)
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            customer_id = int(trosa_domain.create_customer(amy_connection, values={
                'name': 'Amy PG Buyer', 'company': 'Amy PG Plastics',
            }))
            amy_connection.commit()
            thread = dialogue.create_thread(
                amy_connection,
                payload={'subject': 'followup:2026-12-29', 'title': '今天可能该联系的客户',
                         'text': '今天这几位客户可能该联系了：\n· Amy PG Plastics'},
                idempotency_key='pg-member-followup-2026-12-29')['thread']
            amy_connection.commit()
        finally:
            amy_connection.close()
            db.set_db_user('hamid')
        replied = amy.post(f"/api/inbox/threads/{thread['id']}/reply", json={
            'text': '昨天和客户确认了寄送文件地址，今天文件发出', 'seen_revision': thread['revision']})
        self.assertEqual(replied.status_code, 200, replied.get_data(as_text=True))
        self.assertEqual(replied.get_json()['thread']['awaiting'], 'sela')
        token = 'trosa_sela_pg_member_test_token'
        system = db.get_system_db()
        try:
            system.execute(
                """INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
                   ON CONFLICT (key) DO UPDATE SET value=excluded.value""",
                ('integration_token:sela:hamid', json.dumps({
                    'token_sha256': hashlib.sha256(token.encode('utf-8')).hexdigest(),
                    'enabled': True, 'user': 'hamid',
                }), '2026-12-30 00:00:00'))
            system.commit()
        finally:
            system.close()
        service = module.app.test_client()
        headers = {'Authorization': 'Bearer ' + token}
        listed = service.get(
            '/api/integrations/sela/customer-threads?status=open&awaiting=sela&member_threads=1',
            headers=headers)
        self.assertEqual(listed.status_code, 200, listed.get_data(as_text=True))
        rows = listed.get_json()['threads']
        self.assertEqual([item['id'] for item in rows], [thread['id']])
        self.assertEqual(rows[0]['owner'], 'amy')
        read = service.get(f"/api/integrations/sela/threads/{thread['id']}", headers=headers)
        self.assertEqual(read.status_code, 200, read.get_data(as_text=True))
        route = service.get(
            f"/api/integrations/sela/customer-threads/{thread['id']}/model-route", headers=headers)
        self.assertEqual(route.status_code, 200, route.get_data(as_text=True))
        self.assertEqual(route.get_json()['owner'], 'amy')
        thread_headers = {**headers, 'X-Trosa-Thread-Id': thread['id']}
        self.assertEqual(service.get('/api/gateway/whoami', headers=thread_headers).status_code, 401)
        progress = service.post(
            f"/api/integrations/sela/threads/{thread['id']}/progress",
            json={'text': '正在处理', 'marks': [], 'run_id': 'pg-run-1', 'seq': 1},
            headers=headers)
        self.assertEqual(progress.status_code, 200, progress.get_data(as_text=True))
        who = service.get('/api/gateway/whoami', headers=thread_headers)
        self.assertEqual(who.status_code, 200, who.get_data(as_text=True))
        self.assertEqual(who.get_json()['data']['user'], 'amy')
        self.assertEqual(set(who.get_json()['data']['scopes']), {'crm:read', 'crm:write'})
        own = service.get('/api/gateway/customers?query=Amy PG', headers=thread_headers)
        self.assertEqual(own.status_code, 200, own.get_data(as_text=True))
        self.assertEqual([item['id'] for item in own.get_json()['data']['customers']], [customer_id])
        other = service.get('/api/gateway/customers?query=Hamid', headers=thread_headers)
        self.assertEqual(other.status_code, 200, other.get_data(as_text=True))
        self.assertEqual(other.get_json()['data']['customers'], [])
        body = {'action': 'record_communication', 'customer_id': customer_id,
                'payload': {'content': 'PG 成员线程记录沟通', 'type': 'whatsapp',
                            'direction': 'outbound', 'date': '2026-12-30'}}
        action_headers = {**thread_headers, 'Idempotency-Key': 'pg-member-followup-comm-1'}
        written = service.post('/api/gateway/actions', headers=action_headers, json=body)
        self.assertEqual(written.status_code, 201, written.get_data(as_text=True))
        action_id = written.get_json()['data']['action']['id']
        replay = service.post('/api/gateway/actions', headers=action_headers, json=body)
        self.assertEqual(replay.status_code, 200, replay.get_data(as_text=True))
        self.assertEqual(replay.get_json()['data']['action']['id'], action_id)
        db.set_db_user('amy')
        amy_connection = db.get_db()
        try:
            self.assertEqual(amy_connection.execute(
                'SELECT COUNT(*) FROM follow_up_logs WHERE customer_id=?', (customer_id,)).fetchone()[0], 1)
        finally:
            amy_connection.close()
            db.set_db_user('hamid')
        # No thread header, a customer thread or a closed thread never gets gateway scope.
        self.assertEqual(service.get('/api/gateway/whoami', headers=headers).status_code, 401)
        self.assertEqual(service.get(
            '/api/gateway/whoami',
            headers={**headers, 'X-Trosa-Thread-Id': '99999999-9999-4999-8999-999999999999'},
        ).status_code, 401)
        bad_id = str(uuid.uuid4())
        self.connection.execute(
            """INSERT INTO trosa.inbox_threads
               (id, legacy_user_id, subject, title, status, awaiting, revision)
               VALUES (?, '', 'followup:2026-12-30', '坏归属', 'open', 'sela', 1)""",
            (bad_id,))
        self.connection.commit()
        self.assertEqual(service.get(
            '/api/gateway/whoami', headers={**headers, 'X-Trosa-Thread-Id': bad_id},
        ).status_code, 401)
        posted = service.post(f"/api/integrations/sela/threads/{thread['id']}/messages",
                              json={'text': '已记到客户沟通记录'}, headers=headers)
        self.assertEqual(posted.status_code, 200, posted.get_data(as_text=True))
        closed = service.post(f"/api/integrations/sela/threads/{thread['id']}/close",
                              json={'summary': 'PG 成员线程已处理'}, headers=headers)
        self.assertEqual(closed.status_code, 200, closed.get_data(as_text=True))
        self.assertEqual(service.get('/api/gateway/whoami', headers=thread_headers).status_code, 401)


if __name__ == "__main__":  # pragma: no cover
    unittest.main(verbosity=2)
