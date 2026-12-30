"""PostgreSQL rehearsal for the Inbox dialogue backend.

Skipped unless explicitly pointed at the isolated loopback rehearsal database
(``tools/postgres_rehearsal.py test``).  Covers the §6.1 migration rehearsal on
constructed legacy requests and the §4.4 concurrent confirmation arbitration.
"""

from __future__ import annotations

import json
import os
from tools.postgres_rehearsal import rehearsal_port as _rehearsal_port
import sys
import threading
import unittest
import uuid
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _dsn() -> str:
    if os.environ.get('TROSA_REHEARSAL') != '1':
        return ''
    return os.environ.get('TROSA_REHEARSAL_DATABASE_URL', '').strip()


def _loopback(dsn: str) -> bool:
    parsed = urlparse(dsn)
    expected_port = _rehearsal_port()
    expected_database = os.environ.get('TROSA_REHEARSAL_DB', 'trosa_rehearsal')
    return (
        parsed.scheme in {'postgres', 'postgresql'}
        and parsed.hostname in {'127.0.0.1', 'localhost', '::1'}
        and (parsed.port or 5432) == expected_port
        and parsed.path.lstrip('/') == expected_database
    )


class InboxDialoguePostgresTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        dsn = _dsn()
        if not dsn:
            raise unittest.SkipTest('run tools/postgres_rehearsal.py test')
        if not _loopback(dsn):
            raise unittest.SkipTest('rehearsal tests only accept a loopback DSN')
        try:
            import psycopg
            with psycopg.connect(dsn) as connection:
                connection.execute('SELECT 1')
        except Exception as exc:  # pragma: no cover - local service dependent
            raise unittest.SkipTest(f'local PostgreSQL is unavailable: {exc}')
        names = ('TRADE_OS_DATA_BACKEND', 'TRADE_OS_DATABASE_URL',
                 'TRADE_OS_INBOX_DIALOGUE_MIGRATION')
        cls._saved_env = {name: os.environ.get(name) for name in names}
        os.environ['TRADE_OS_DATA_BACKEND'] = 'postgres'
        os.environ['TRADE_OS_DATABASE_URL'] = dsn
        os.environ['TRADE_OS_INBOX_DIALOGUE_MIGRATION'] = '1'
        import db
        from tests import pg_isolation
        # A throwaway database per class: rows written by other modules in the
        # same run must never reach these assertions.
        pg_isolation.fresh_database()
        cls.dsn = os.environ['TRADE_OS_DATABASE_URL']

    @classmethod
    def tearDownClass(cls):
        """Put the environment back exactly as found; popping would drop later modules to SQLite."""
        for name, value in getattr(cls, '_saved_env', {}).items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value

    def setUp(self):
        import db
        db.set_db_user('hamid')

    def tearDown(self):
        import db
        db.set_db_user(None)

    def test_migration_rehearsal_is_repeatable(self):
        import db
        import trosa_domain
        from tools import migrate_inbox_dialogue as migration

        conn = db.get_db()
        legacy_ids = []
        try:
            for index in range(11):
                legacy_ids.append(trosa_domain.create_inbox_item(
                    conn, item_type='sela_agent_request',
                    title=f'历史请求 {index}',
                    content=f'第 {index} 条历史内容',
                    dedupe_key=f'sela:rehearsal:{index}',
                    status='open',
                    created_at=f'2026-09-{10 + index:02d} 09:00:00',
                ))
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(len(set(legacy_ids)), 11)

        seeded = set(legacy_ids)
        first = migration.run(apply=True, user='hamid')
        self.assertTrue(first['applied'])
        self.assertGreaterEqual(first['legacy_open_requests'], 11)
        self.assertEqual(
            first['threads_created'] + first['threads_skipped'],
            first['legacy_open_requests'])
        created_ids = {m['legacy_id'] for m in first['mapping'] if m['created']}
        self.assertTrue(seeded.issubset(created_ids))
        self.assertEqual(
            first['before']['open'],
            first['after']['open'] - first['threads_created'])

        second = migration.run(apply=True, user='hamid')
        self.assertEqual(second['threads_created'], 0)
        self.assertEqual(second['threads_skipped'], second['legacy_open_requests'])
        self.assertEqual(second['after']['open'], first['after']['open'])
        self.assertEqual({m['legacy_id'] for m in second['mapping']},
                         {m['legacy_id'] for m in first['mapping']})

        # Each seeded thread reused the legacy canonical uuid and kept the content.
        conn = db.get_db()
        try:
            for entry in first['mapping']:
                if entry['legacy_id'] not in seeded:
                    continue
                row = conn.execute(
                    "SELECT content FROM trosa.inbox_items WHERE id=%s::uuid",
                    (entry['thread_id'],),
                ).fetchone()
                self.assertIsNotNone(row)
                thread = conn.execute(
                    'SELECT t.id, m.text FROM trosa.inbox_threads t '
                    'JOIN trosa.inbox_messages m ON m.thread_id=t.id AND m.seq=1 '
                    'WHERE t.id=%s::uuid',
                    (entry['thread_id'],),
                ).fetchone()
                self.assertEqual(str(thread[1]), str(row[0]))
        finally:
            conn.close()

    def test_concurrent_confirmation_consumption(self):
        import db
        import inbox_dialogue as dialogue

        conn = db.get_db()
        try:
            conn.execute('BEGIN IMMEDIATE')
            created = dialogue.create_thread(
                conn, payload={'title': '并发确认', 'text': '请确认合并身份',
                               'subject': 'prospect:concurrent'})
            thread_id = created['thread']['id']
            proposal = dialogue.append_message(
                conn, thread_id=thread_id, payload={'text': '提议合并身份'})
            proposal_id = proposal['thread']['messages'][-1]['id']
            confirmation = dialogue.reply_human(
                conn, thread_id=thread_id,
                payload={'text': '确认', 'seen_revision': proposal['thread']['revision']})
            confirmation_id = confirmation['message']['id']
            conn.execute(
                'CREATE TABLE IF NOT EXISTS trosa.dialogue_test_markers '
                '(id serial PRIMARY KEY, payload text)')
            conn.execute('DELETE FROM trosa.dialogue_test_markers')
            conn.commit()
        finally:
            conn.close()

        barrier = threading.Barrier(2)
        outcomes = []
        lock = threading.Lock()

        def _run(key):
            thread_conn = db.get_db()
            try:
                thread_conn.execute('BEGIN IMMEDIATE')

                def handler(inner_conn, arguments, now):
                    inner_conn.execute(
                        'INSERT INTO trosa.dialogue_test_markers (payload) VALUES (%s)',
                        (key,))
                    return {'key': key}

                barrier.wait(timeout=10)
                try:
                    dialogue.irreversible_action(
                        thread_conn, thread_id=thread_id, action='merge_identity',
                        arguments={'op': 'merge'}, proposal_message_id=proposal_id,
                        confirmed_by_message_id=confirmation_id, handler=handler,
                        idempotency_key=key)
                    thread_conn.commit()
                    result = 'ok'
                except dialogue.DialogueError as error:
                    thread_conn.rollback()
                    result = error.code
                except Exception as error:  # pragma: no cover - diagnostic
                    thread_conn.rollback()
                    result = f'error:{error}'
            finally:
                thread_conn.close()
            with lock:
                outcomes.append(result)

        threads = [threading.Thread(target=_run, args=(f'concurrent-{uuid.uuid4().hex}',))
                   for i in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)

        self.assertEqual(sorted(outcomes), ['confirmation_required', 'ok'])
        conn = db.get_db()
        try:
            markers = conn.execute(
                'SELECT count(*) FROM trosa.dialogue_test_markers').fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(int(markers), 1, 'the losing transaction must roll back')

    def test_malformed_thread_id_and_time_are_refused_not_a_server_error(self):
        """A thread id that is not a uuid names no thread (404), and a malformed
        ``updated_after`` is a readable 400; neither reaches the typed column."""
        import db
        import inbox_dialogue as dialogue

        bad_ids = ('bebl5489-380b-4786-955a-a1d6dd19b99d', 'agent-nguan-kee-malaysia', '')
        conn = db.get_db()
        try:
            for bad in bad_ids:
                with self.assertRaises(dialogue.DialogueError) as caught:
                    dialogue.get_thread(conn, thread_id=bad)
                self.assertEqual(caught.exception.code, 'not_found')
                conn.execute('BEGIN IMMEDIATE')
                with self.assertRaises(dialogue.DialogueError) as caught:
                    dialogue.append_message(conn, thread_id=bad, payload={'text': 'x'})
                self.assertEqual(caught.exception.code, 'not_found')
                with self.assertRaises(dialogue.DialogueError) as caught:
                    dialogue.irreversible_action(
                        conn, thread_id=bad, action='merge_identity', arguments={},
                        proposal_message_id=str(uuid.uuid4()),
                        confirmed_by_message_id=str(uuid.uuid4()),
                        handler=lambda *_: {}, idempotency_key=f'bad-{uuid.uuid4().hex}')
                self.assertEqual(caught.exception.code, 'not_found')
                conn.rollback()
            with self.assertRaises(dialogue.DialogueError) as caught:
                dialogue.list_threads(conn, updated_after='yesterday')
            self.assertEqual(caught.exception.code, 'invalid_request')
            listed = dialogue.list_threads(conn, updated_after='2026-01-01T00:00:00Z')
            self.assertTrue(listed['success'])
        finally:
            conn.close()

    def test_concurrent_customer_open_creates_only_one_permanent_thread(self):
        import db
        import inbox_dialogue as dialogue

        customer_id = 900000 + int(uuid.uuid4().hex[:6], 16)
        barrier = threading.Barrier(2)
        outcomes = []
        lock = threading.Lock()

        def _run():
            conn = db.get_db()
            try:
                conn.execute('BEGIN IMMEDIATE')
                barrier.wait(timeout=10)
                body = dialogue.open_customer_thread(
                    conn, customer_id=customer_id, title='Concurrent Customer')
                conn.commit()
                result = (body['created'], body['thread']['id'])
            except Exception as exc:
                conn.rollback()
                result = ('error', str(exc))
            finally:
                conn.close()
            with lock:
                outcomes.append(result)

        threads = [threading.Thread(target=_run) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        self.assertEqual(len(outcomes), 2)
        self.assertFalse(any(item[0] == 'error' for item in outcomes), outcomes)
        self.assertEqual(sorted(item[0] for item in outcomes), [False, True])
        self.assertEqual(outcomes[0][1], outcomes[1][1])

        conn = db.get_db()
        try:
            count = conn.execute(
                'SELECT count(*) FROM trosa.inbox_threads WHERE subject=%s', (f'customer:{customer_id}',)
            ).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(int(count), 1)

    def test_concurrent_suggestion_confirmation_consumes_once(self):
        import db
        import inbox_dialogue as dialogue

        conn = db.get_db()
        try:
            conn.execute('BEGIN IMMEDIATE')
            opened = dialogue.open_customer_thread(
                conn, customer_id=910000 + int(uuid.uuid4().hex[:6], 16), title='Suggestion Customer')
            thread_id = opened['thread']['id']
            reply = dialogue.append_message(conn, thread_id=thread_id, payload={'text': '建议记忆'})
            source_id = reply['thread']['messages'][-1]['id']
            suggestion = dialogue.create_customer_suggestions(
                conn, thread_id=thread_id,
                customer_id=dialogue.customer_id_from_subject(opened['thread']['subject']),
                source_message_id=source_id,
                suggestions=[{'type': 'memory', 'payload': {'content': '偏好邮件', 'memory_key': 'channel'},
                              'idempotency_key': 'suggest-' + uuid.uuid4().hex}])[0]
            conn.commit()
        finally:
            conn.close()

        barrier = threading.Barrier(2)
        outcomes = []
        lock = threading.Lock()

        def _run(index):
            conn = db.get_db()
            try:
                conn.execute('BEGIN IMMEDIATE')
                barrier.wait(timeout=10)
                dialogue.mark_customer_suggestion(
                    conn, thread_id=thread_id, customer_id=suggestion['customer_id'],
                    suggestion_id=suggestion['id'], status='confirmed', actor='hamid',
                    idempotency_key='confirm-' + uuid.uuid4().hex,
                    request_hash='hash-' + str(index))
                conn.commit()
                result = 'ok'
            except dialogue.DialogueError as exc:
                conn.rollback()
                result = exc.code
            except Exception as exc:
                conn.rollback()
                result = 'error:' + str(exc)
            finally:
                conn.close()
            with lock:
                outcomes.append(result)

        threads = [threading.Thread(target=_run, args=(index,)) for index in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        self.assertEqual(sorted(outcomes), ['ok', 'suggestion_already_consumed'])

    def test_import_rejects_wrong_customer_binding_and_never_rewinds_state(self):
        import psycopg
        from tools.unified_postgres_import import Importer, ORG_ID

        thread_id = uuid.uuid4()
        message_id = uuid.uuid4()
        memory_id = uuid.uuid4()
        suggestion_id = uuid.uuid4()
        customer_id = 920000 + int(uuid.uuid4().hex[:6], 16)
        now = "2026-11-30T00:00:00Z"
        with psycopg.connect(self.dsn) as raw:
            raw.execute("select set_config('trade_os.user', 'hamid', true)")
            raw.execute(
                """insert into trosa.inbox_threads
                   (id,organization_id,legacy_user_id,subject,title,status,awaiting,revision)
                   values (%s,%s,'hamid',%s,'Import Demo','open','human',1)""",
                (thread_id, ORG_ID, f"customer:{customer_id}"))
            raw.execute(
                """insert into trosa.inbox_messages
                   (id,thread_id,seq,role,text) values (%s,%s,1,'sela','建议')""",
                (message_id, thread_id))
            importer = Importer(self.dsn, ROOT, ROOT)
            importer.batch_id = uuid.uuid4().hex
            importer.cur = raw.cursor()
            importer.issue = lambda *args, **kwargs: importer.report["issues"].append(args)
            base = {
                "inbox_threads": [{
                    "id": str(thread_id), "subject": f"customer:{customer_id}",
                    "title": "Import Demo", "status": "open", "awaiting": "human",
                    "revision": 1, "opened_at": now, "updated_at": now}],
                "inbox_customer_memories": [{
                    "id": str(memory_id), "thread_id": str(thread_id), "customer_id": customer_id + 1,
                    "memory_key": "channel", "content": "wrong customer", "active": 1,
                    "created_at": now, "updated_at": now}],
                "inbox_customer_summaries": [{
                    "thread_id": str(thread_id), "customer_id": customer_id,
                    "summarized_seq": 20, "summary": "newer", "updated_at": now}],
                "inbox_customer_suggestions": [{
                    "id": str(suggestion_id), "thread_id": str(thread_id), "customer_id": customer_id,
                    "source_message_id": str(message_id), "type": "task",
                    "payload": {"title": "newer", "due_date": "2026-12-02"},
                    "status": "confirmed", "idempotency_key": "import-suggestion",
                    "confirmed_at": now, "confirmed_by": "hamid", "created_at": now}],
                "inbox_customer_ai_audit": [],
            }
            importer.import_trosa_dialogue_rows("hamid", base)
            self.assertEqual(raw.execute(
                "select summarized_seq, summary from trosa.inbox_customer_summaries where thread_id=%s",
                (thread_id,)).fetchone(), (20, "newer"))
            transferred_customer_id = customer_id + 100
            raw.execute(
                "update trosa.inbox_threads set legacy_user_id='amy', subject=%s where id=%s",
                (f"customer:{transferred_customer_id}", thread_id))
            raw.execute("update trosa.inbox_messages set text='new message' where id=%s", (message_id,))
            older = {
                "inbox_threads": [{
                    "id": str(thread_id), "subject": f"customer:{customer_id}",
                    "title": "Import Demo", "status": "open", "awaiting": "human",
                    "revision": 1, "opened_at": now, "updated_at": now}],
                "inbox_messages": [{
                    "id": str(message_id), "thread_id": str(thread_id), "seq": 1,
                    "role": "sela", "text": "old message", "created_at": now}],
                "inbox_customer_memories": [],
                "inbox_customer_summaries": [{
                    "thread_id": str(thread_id), "customer_id": customer_id,
                    "summarized_seq": 10, "summary": "older", "updated_at": now}],
                "inbox_customer_suggestions": [{
                    "id": str(suggestion_id), "thread_id": str(thread_id), "customer_id": customer_id,
                    "source_message_id": str(message_id), "type": "task",
                    "payload": {"title": "older", "due_date": "2026-12-02"},
                    "status": "pending", "idempotency_key": "import-suggestion", "created_at": now}],
                "inbox_customer_ai_audit": [],
            }
            importer.import_trosa_dialogue_rows("hamid", older)
            self.assertIsNone(raw.execute(
                "select id from trosa.inbox_customer_memories where id=%s", (memory_id,)).fetchone())
            self.assertEqual(raw.execute(
                "select summarized_seq, summary from trosa.inbox_customer_summaries where thread_id=%s",
                (thread_id,)).fetchone(), (20, "newer"))
            self.assertEqual(raw.execute(
                "select status, payload->>'title' from trosa.inbox_customer_suggestions where id=%s",
                (suggestion_id,)).fetchone(), ("confirmed", "newer"))
            self.assertEqual(raw.execute(
                "select legacy_user_id, subject from trosa.inbox_threads where id=%s",
                (thread_id,)).fetchone(), ("amy", f"customer:{transferred_customer_id}"))
            self.assertEqual(raw.execute(
                "select text from trosa.inbox_messages where id=%s", (message_id,)).fetchone()[0],
                "new message")

    def test_customer_transfer_moves_dialogue_and_state_to_new_owner(self):
        import importlib.util
        import db
        import inbox_dialogue as dialogue
        import trosa_domain
        from tools.unified_postgres_import import ORG_ID

        conn = db.get_db()
        try:
            customer_id = trosa_domain.create_customer(conn, values={
                'name': 'Transfer Demo', 'company': 'Transfer Demo ' + uuid.uuid4().hex[:8],
                'country': 'US', 'website': ''})
            account_row = conn.execute(
                "SELECT account_id FROM trosa.account_legacy_refs WHERE legacy_user_id='hamid' AND legacy_customer_id=%s",
                (customer_id,)).fetchone()
            account_id = account_row['account_id']
            company_id = conn.execute(
                'SELECT company_id FROM trosa.accounts WHERE id=%s', (account_id,)).fetchone()[0]
            task_id = trosa_domain.merge_open_task(
                conn, customer_id=customer_id, title='Confirm spec', content='Confirm spec',
                reason='', due_on='2026-12-02', now='2026-11-30 00:00:00')
            task_target = conn.execute(
                "SELECT target_id FROM trosa.legacy_row_refs WHERE table_name='reminders' AND legacy_id=%s",
                (task_id,)).fetchone()[0]
            opened = dialogue.open_customer_thread(
                conn, customer_id=customer_id, title='Transfer Demo')
            thread_id = opened['thread']['id']
            dialogue.append_message(conn, thread_id=thread_id, payload={'text': '转移前对话'})
            undo_token = 'transfer-undo-' + uuid.uuid4().hex
            entities = [
                {'table': 'inbox_customer_memories', 'id': str(uuid.uuid4()),
                 'before': {'customer_id': customer_id, 'legacy_user_id': 'hamid', 'content': 'old'},
                 'after': {'customer_id': customer_id, 'legacy_user_id': 'hamid', 'content': 'new'}},
                {'table': 'reminders', 'id': task_id,
                 'before': {'customer_id': customer_id, 'legacy_user_id': 'hamid',
                            'related_task_id': task_id, 'title': 'old'},
                 'after': {'customer_id': customer_id, 'legacy_user_id': 'hamid',
                           'related_task_id': task_id, 'title': 'new'}},
            ]
            conn.execute(
                """insert into trosa.inbox_customer_ai_audit
                   (id,organization_id,legacy_user_id,thread_id,customer_id,operation,actor,
                    idempotency_key,request_hash,after_json)
                   values (%s,%s,'hamid',%s,%s,'memory','hamid','audit-1','hash',%s::jsonb)""",
                (uuid.uuid4(), ORG_ID, thread_id, customer_id,
                 json.dumps({'undo_token': undo_token})))
            conn.execute(
                """insert into audit.undo_snapshots
                   (id,organization_id,legacy_user_id,token,operation,target_type,target_id,
                    entities,status)
                   values (trosa.compat_uuid(%s),%s,'hamid',%s,'CUSTOMER_AI_MEMORY',
                    'inbox_customer_memory','memory-1',%s::jsonb,'available')""",
                (f'undo:{undo_token}', ORG_ID, undo_token, json.dumps(entities)))
            conn.execute(
                '''INSERT INTO trade_os_compat.undo_action_rows
                   (legacy_user_id,id,token,operation,target_type,target_id,entities,status)
                   VALUES ('hamid',65,?,'CUSTOMER_AI_MEMORY','inbox_customer_memory',NULL,?,'available')''',
                (undo_token, json.dumps(entities)))
            conn.execute(
                '''INSERT INTO trade_os_compat.undo_action_rows
                   (legacy_user_id,id,token,operation,target_type,target_id,entities,status)
                   VALUES ('amy',65,'existing-amy-undo','OTHER','customer',NULL,'[]','available')''')
            conn.execute(
                """insert into audit.undo_snapshots
                   (id,organization_id,legacy_user_id,token,operation,target_type,target_id,
                    entities,status)
                   values (trosa.compat_uuid(%s),%s,'amy',%s,'EXISTING','customer','existing-target','[]'::jsonb,'available')""",
                (f'undo:amy:{undo_token}', ORG_ID, undo_token))
            conn.execute(
                '''INSERT INTO trade_os_compat.undo_action_rows
                   (legacy_user_id,id,token,operation,target_type,target_id,entities,status)
                   VALUES ('amy',66,?,'EXISTING','customer',NULL,'[]','available')''',
                (undo_token,))
            conn.commit()
            spec = importlib.util.spec_from_file_location('trosa_customer_transfer_test', ROOT / 'app.py')
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            old_map = module._capture_legacy_transfer_map(conn)
            new_customer_id = trosa_domain.transfer_customer(
                conn, customer_id=customer_id, to_user='amy')
            legacy_map = module._remap_legacy_transfer_map(conn, old_map, 'amy')
            module._transfer_customer_ai_thread(conn, customer_id, new_customer_id, 'amy', legacy_map)
            conn.commit()
        finally:
            conn.close()

        db.set_db_user('amy')
        conn = db.get_db()
        try:
            moved = dialogue.require_customer_thread(
                conn, thread_id, customer_id=new_customer_id)
            self.assertEqual(moved['subject'], f'customer:{new_customer_id}')
            self.assertEqual(moved['legacy_user_id'], 'amy')
            moved = conn.execute(
                "SELECT token, entities FROM audit.undo_snapshots "
                "WHERE legacy_user_id='amy' AND token LIKE %s",
                (f'{undo_token}-transfer-%',)).fetchone()
            self.assertIsNotNone(moved)
            snapshot = moved
            self.assertEqual(snapshot['entities'][0]['before']['customer_id'], new_customer_id)
            self.assertEqual(snapshot['entities'][0]['after']['customer_id'], new_customer_id)
            self.assertEqual(snapshot['entities'][0]['before']['legacy_user_id'], 'amy')
            self.assertEqual(snapshot['entities'][1]['after']['legacy_user_id'], 'amy')
            new_task_id = conn.execute(
                "SELECT legacy_id FROM trosa.legacy_row_refs WHERE table_name='reminders' AND target_id=%s",
                (task_target,)).fetchone()[0]
            self.assertEqual(snapshot['entities'][1]['id'], new_task_id)
            self.assertEqual(snapshot['entities'][1]['before']['related_task_id'], new_task_id)
            adapter = conn.execute(
                "SELECT legacy_user_id,id FROM trade_os_compat.undo_action_rows WHERE token=%s",
                (moved['token'],)).fetchone()
            self.assertEqual(adapter[0], 'amy')
            self.assertNotEqual(adapter[1], 65)
        finally:
            conn.close()
            db.set_db_user('hamid')
        conn = db.get_db()
        try:
            with self.assertRaises(dialogue.DialogueError) as caught:
                dialogue.require_customer_thread(conn, thread_id)
            self.assertEqual(caught.exception.code, 'not_found')
        finally:
            conn.close()

        db.set_db_user('amy')
        conn = db.get_db()
        try:
            conn.execute('DELETE FROM audit.undo_snapshots WHERE token=%s OR token LIKE %s',
                         (undo_token, f'{undo_token}-%'))
            conn.execute('DELETE FROM trade_os_compat.undo_action_rows WHERE token=%s OR token LIKE %s '
                         "OR token='existing-amy-undo'", (undo_token, f'{undo_token}-%'))
            for table in ('inbox_customer_ai_audit', 'inbox_customer_suggestions',
                          'inbox_customer_memories', 'inbox_customer_summaries',
                          'inbox_action_receipts'):
                conn.execute(f'DELETE FROM trosa.{table} WHERE thread_id=%s', (thread_id,))
            conn.execute('DELETE FROM trosa.inbox_messages WHERE thread_id=%s', (thread_id,))
            conn.execute('DELETE FROM trosa.inbox_threads WHERE id=%s', (thread_id,))
            conn.execute('DELETE FROM trosa.tasks WHERE id=%s', (task_target,))
            conn.execute('DELETE FROM trosa.legacy_row_refs WHERE target_id=%s', (task_target,))
            conn.execute('DELETE FROM trosa.customer_states WHERE account_id=%s', (account_id,))
            conn.execute('DELETE FROM trosa.account_legacy_refs WHERE account_id=%s', (account_id,))
            conn.execute('DELETE FROM trosa.accounts WHERE id=%s', (account_id,))
            conn.execute('DELETE FROM core.companies WHERE id=%s', (company_id,))
            conn.commit()
        finally:
            conn.close()
            db.set_db_user('hamid')

    def test_cross_user_customer_thread_is_not_found(self):
        import db
        import inbox_dialogue as dialogue
        import trosa_domain

        conn = db.get_db()
        try:
            customer_id = trosa_domain.create_customer(conn, values={
                'name': 'Owner Demo', 'company': 'Owner Demo ' + uuid.uuid4().hex[:8],
                'country': 'US', 'website': ''})
            conn.commit()
            opened = dialogue.open_customer_thread(
                conn, customer_id=customer_id, title='Owner Demo')
            conn.commit()
        finally:
            conn.close()
        db.set_db_user('amy')
        conn = db.get_db()
        try:
            with self.assertRaises(dialogue.DialogueError) as caught:
                dialogue.require_customer_thread(conn, opened['thread']['id'])
            self.assertEqual(caught.exception.code, 'not_found')
        finally:
            conn.close()
            db.set_db_user('hamid')


class CustomerAiStatePostgresTest(unittest.TestCase):
    """Customer AI memory/summary/suggestion/audit SQL under real PostgreSQL.

    Regression for the 2026-12-01 incident: the memory table's ``active``
    column is boolean in PostgreSQL, and integer literals (``active=1`` /
    ``SET active=0``) raise ``UndefinedFunction``.  SQLite accepts them, so
    the SQLite unit suite stayed green while every customer context read
    failed in production.
    """

    @classmethod
    def setUpClass(cls):
        InboxDialoguePostgresTest.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        InboxDialoguePostgresTest.tearDownClass.__func__(cls)

    setUp = InboxDialoguePostgresTest.setUp
    tearDown = InboxDialoguePostgresTest.tearDown

    def test_memory_summary_suggestion_and_audit_round_trip(self):
        import db
        import inbox_dialogue as dialogue

        conn = db.get_db()
        try:
            customer_id = 930000 + int(uuid.uuid4().hex[:6], 16)
            opened = dialogue.open_customer_thread(
                conn, customer_id=customer_id, title='State Round Trip')
            thread_id = opened['thread']['id']
            reply = dialogue.append_message(
                conn, thread_id=thread_id, payload={'text': '客户上下文快照'})
            source_id = reply['thread']['messages'][-1]['id']

            first, old = dialogue.create_customer_memory(
                conn, thread_id=thread_id, customer_id=customer_id,
                content='偏好邮件', memory_key='channel', source_message_id=source_id)
            self.assertIsNone(old)
            second, previous = dialogue.create_customer_memory(
                conn, thread_id=thread_id, customer_id=customer_id,
                content='偏好邮件，周二上午', memory_key='channel', source_message_id=source_id)
            self.assertEqual(second['supersedes_memory_id'], first['id'])
            self.assertTrue(previous['active'])

            # Reading the boolean filter is the path that failed in production.
            active = dialogue.list_customer_memories(
                conn, thread_id=thread_id, customer_id=customer_id, active_only=True)
            self.assertEqual([row['id'] for row in active], [second['id']])
            everything = dialogue.list_customer_memories(
                conn, thread_id=thread_id, customer_id=customer_id, active_only=False)
            status = {row['id']: row['active'] for row in everything}
            self.assertTrue(status[second['id']])
            self.assertFalse(status[first['id']])

            updated, before = dialogue.update_customer_memory(
                conn, thread_id=thread_id, customer_id=customer_id,
                memory_id=second['id'], content='偏好邮件，周三上午')
            self.assertEqual(updated['content'], '偏好邮件，周三上午')
            self.assertEqual(before['content'], '偏好邮件，周二上午')
            deleted, _ = dialogue.deactivate_customer_memory(
                conn, thread_id=thread_id, customer_id=customer_id, memory_id=second['id'])
            self.assertFalse(deleted['active'])
            self.assertEqual(dialogue.list_customer_memories(
                conn, thread_id=thread_id, customer_id=customer_id, active_only=True), [])

            dialogue.append_message(conn, thread_id=thread_id, payload={'text': '补充一句'})
            summary, previous_summary = dialogue.update_customer_summary(
                conn, thread_id=thread_id, customer_id=customer_id,
                summarized_seq=2, summary='客户已回复，等待报价')
            self.assertIsNone(previous_summary)
            self.assertEqual(summary['summarized_seq'], 2)
            self.assertEqual(dialogue.get_customer_summary(
                conn, thread_id=thread_id, customer_id=customer_id)['summary'],
                '客户已回复，等待报价')

            key = 'state-' + uuid.uuid4().hex
            suggestion = dialogue.create_customer_suggestions(
                conn, thread_id=thread_id, customer_id=customer_id,
                source_message_id=source_id,
                suggestions=[{'type': 'memory', 'payload': {'content': '偏好邮件'},
                              'idempotency_key': key}])[0]
            self.assertEqual(suggestion['status'], 'pending')
            self.assertEqual([row['id'] for row in dialogue.list_customer_suggestions(
                conn, thread_id=thread_id, customer_id=customer_id)], [suggestion['id']])
            confirmed = dialogue.mark_customer_suggestion(
                conn, thread_id=thread_id, customer_id=customer_id,
                suggestion_id=suggestion['id'], status='confirmed', actor='hamid',
                idempotency_key=key, request_hash='state-hash')
            self.assertEqual(confirmed['status'], 'confirmed')
            replay = dialogue.customer_audit_replay(
                conn, thread_id=thread_id, customer_id=customer_id,
                operation='suggestion:confirm', idempotency_key=key,
                request_hash='state-hash')
            self.assertEqual(replay['id'], suggestion['id'])
            self.assertEqual(replay['status'], 'confirmed')
            conn.rollback()
        finally:
            conn.close()


    def test_task_suggestions_supersede_same_task_in_postgres(self):
        import db
        import inbox_dialogue as dialogue

        conn = db.get_db()
        try:
            customer_id = 940000 + int(uuid.uuid4().hex[:6], 16)
            opened = dialogue.open_customer_thread(
                conn, customer_id=customer_id, title='PG Supersede')
            thread_id = opened['thread']['id']
            reply = dialogue.append_message(
                conn, thread_id=thread_id, payload={'text': '改期'})
            source_id = reply['thread']['messages'][-1]['id']
            suffix = uuid.uuid4().hex
            first, second = dialogue.create_customer_suggestions(
                conn, thread_id=thread_id, customer_id=customer_id,
                source_message_id=source_id,
                suggestions=[
                    {'type': 'task', 'idempotency_key': 'pg-sup-1-' + suffix,
                     'payload': {'title': '改到 1 月 4 日', 'due_date': '2027-01-04', 'task_id': 42}},
                    {'type': 'task', 'idempotency_key': 'pg-sup-2-' + suffix,
                     'payload': {'title': '改到 1 月 5 日', 'due_date': '2027-01-05', 'task_id': '42'}},
                ])
            self.assertEqual(first['status'], 'ignored')
            self.assertEqual(second['status'], 'pending')
            listed = {row['id']: row for row in dialogue.list_customer_suggestions(
                conn, thread_id=thread_id, customer_id=customer_id)}
            self.assertEqual(listed[first['id']]['status'], 'ignored')
            self.assertEqual(listed[second['id']]['status'], 'pending')
            conn.rollback()
        finally:
            conn.close()


class CustomerAiContextRoutePostgresTest(unittest.TestCase):
    """The exact route Sela calls before answering; it 500'd on production PostgreSQL."""

    @classmethod
    def setUpClass(cls):
        InboxDialoguePostgresTest.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        InboxDialoguePostgresTest.tearDownClass.__func__(cls)

    setUp = InboxDialoguePostgresTest.setUp
    tearDown = InboxDialoguePostgresTest.tearDown

    def test_context_suggestions_and_memory_confirmation(self):
        import importlib.util
        import tempfile

        spec = importlib.util.spec_from_file_location(
            'trosa_customer_ai_context_pg_app', ROOT / 'app.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.app.config.update(TESTING=True)
        with tempfile.TemporaryDirectory() as data_dir:
            module.DB_DIR = data_dir
            client = module.app.test_client()
            self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
            created = client.post('/api/customers', json={
                'name': 'Context Demo', 'company': 'Context Demo ' + uuid.uuid4().hex[:8],
                'country': 'US'})
            self.assertIn(created.status_code, (200, 201), created.get_json())
            customer_id = (created.get_json().get('id')
                           or created.get_json().get('customer', {}).get('id'))

            opened = client.post(f'/api/inbox/customers/{customer_id}/thread', json={})
            self.assertEqual(opened.status_code, 200, opened.get_json())
            thread_id = opened.get_json()['thread']['id']

            reply = client.post(f'/api/integrations/sela/threads/{thread_id}/messages',
                                json={'text': '这个客户最近怎么样'})
            self.assertEqual(reply.status_code, 200, reply.get_json())
            source_id = reply.get_json()['thread']['messages'][-1]['id']

            made = client.post(
                f'/api/integrations/sela/customer-threads/{thread_id}/suggestions',
                json={'source_message_id': source_id, 'suggestions': [{
                    'type': 'memory',
                    'payload': {'content': '偏好邮件联系', 'memory_key': 'channel'},
                    'idempotency_key': 'context-' + uuid.uuid4().hex}]})
            self.assertEqual(made.status_code, 200, made.get_json())
            suggestion_id = made.get_json()['suggestions'][0]['id']

            context = client.get(f'/api/integrations/sela/customer-threads/{thread_id}/context')
            self.assertEqual(context.status_code, 200, context.get_json())
            body = context.get_json()
            self.assertEqual(body['mode'], 'customer_restricted')
            self.assertEqual(body['customer']['id'], customer_id)
            self.assertEqual(body['active_memories'], [])
            self.assertIsNone(body['rolling_summary'])
            self.assertIsInstance(body['attachment_manifest'], list)

            decided = client.post(
                f'/api/inbox/customer-threads/{thread_id}/suggestions/{suggestion_id}/decision',
                json={'action': 'confirm', 'idempotency_key': 'decide-' + uuid.uuid4().hex})
            self.assertEqual(decided.status_code, 200, decided.get_json())
            self.assertTrue(decided.get_json()['undo_token'])

            memories = client.get(f'/api/inbox/customer-threads/{thread_id}/memories')
            self.assertEqual(memories.status_code, 200, memories.get_json())
            rows = memories.get_json()['memories']
            self.assertEqual([row['content'] for row in rows], ['偏好邮件联系'])
            self.assertTrue(rows[0]['active'])

            context = client.get(f'/api/integrations/sela/customer-threads/{thread_id}/context')
            self.assertEqual(context.status_code, 200, context.get_json())
            self.assertEqual([row['content'] for row in context.get_json()['active_memories']],
                             ['偏好邮件联系'])

            # These writes went through the real routes and committed.  Remove the
            # fixture rows so repeated runs against the same rehearsal database do
            # not accumulate customers, dialogues and memories.
            conn = module.get_db()
            try:
                account = conn.execute(
                    "SELECT account_id FROM trosa.account_legacy_refs "
                    "WHERE legacy_user_id='hamid' AND legacy_customer_id=%s",
                    (customer_id,)).fetchone()
                account_id = account['account_id'] if account else None
                company_id = None
                if account_id:
                    company = conn.execute(
                        'SELECT company_id FROM trosa.accounts WHERE id=%s',
                        (account_id,)).fetchone()
                    company_id = company['company_id'] if company else None
                undo_token = decided.get_json().get('undo_token')
                if undo_token:
                    conn.execute('DELETE FROM audit.undo_snapshots WHERE token=%s', (undo_token,))
                    conn.execute('DELETE FROM trade_os_compat.undo_action_rows WHERE token=%s',
                                 (undo_token,))
                for table in ('inbox_customer_ai_audit', 'inbox_customer_suggestions',
                              'inbox_customer_memories', 'inbox_customer_summaries',
                              'inbox_action_receipts'):
                    conn.execute(f'DELETE FROM trosa.{table} WHERE thread_id=%s', (thread_id,))
                conn.execute('DELETE FROM trosa.inbox_messages WHERE thread_id=%s', (thread_id,))
                conn.execute('DELETE FROM trosa.inbox_threads WHERE id=%s', (thread_id,))
                if account_id:
                    conn.execute('DELETE FROM trosa.customer_states WHERE account_id=%s',
                                 (account_id,))
                    conn.execute('DELETE FROM trosa.account_legacy_refs WHERE account_id=%s',
                                 (account_id,))
                    conn.execute('DELETE FROM trosa.accounts WHERE id=%s', (account_id,))
                if company_id:
                    conn.execute('DELETE FROM core.companies WHERE id=%s', (company_id,))
                conn.commit()
            finally:
                conn.close()


if __name__ == '__main__':
    unittest.main()


class InboxNoteAttachmentPostgresTest(unittest.TestCase):
    """"记一笔" screenshots: uploaded without a customer, readable only through their thread."""

    @classmethod
    def setUpClass(cls):
        InboxDialoguePostgresTest.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        InboxDialoguePostgresTest.tearDownClass.__func__(cls)

    setUp = InboxDialoguePostgresTest.setUp
    tearDown = InboxDialoguePostgresTest.tearDown

    def test_note_screenshot_round_trip(self):
        import importlib.util
        import io
        import tempfile

        spec = importlib.util.spec_from_file_location('trosa_inbox_note_pg_app', ROOT / 'app.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.app.config.update(TESTING=True)
        with tempfile.TemporaryDirectory() as data_dir:
            module.DB_DIR = data_dir
            client = module.app.test_client()
            self.assertEqual(client.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
            upload = client.post('/api/inbox/uploads',
                                 data={'file': (io.BytesIO(b'\x89PNG fake screenshot'), 'wa.png')},
                                 content_type='multipart/form-data')
            self.assertEqual(upload.status_code, 200, upload.get_json())
            file_id = upload.get_json()['file_object_id']
            created = client.post('/api/inbox/threads', json={'text': '', 'attachment_ids': [file_id]})
            self.assertEqual(created.status_code, 200, created.get_json())
            thread_id = created.get_json()['thread']['id']
            thread = client.get(f'/api/inbox/threads/{thread_id}').get_json()['thread']
            self.assertEqual(thread['messages'][0]['attachments'][0]['mime_type'], 'image/png')
            got = client.get(f'/api/inbox/threads/{thread_id}/attachments/{file_id}')
            self.assertEqual(got.status_code, 200)
            self.assertEqual(got.data, b'\x89PNG fake screenshot')
            got.close()
            other = client.get(f'/api/inbox/threads/{thread_id}/attachments/{uuid.uuid4()}')
            self.assertEqual(other.status_code, 404)


    def test_gateway_customer_search_finds_a_contact_name_from_a_chat(self):
        """An agent reading a WhatsApp screenshot only sees "Carlos": search must reach contacts."""
        import importlib.util

        spec = importlib.util.spec_from_file_location('trosa_inbox_note_pg_app2', ROOT / 'app.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.app.config.update(TESTING=True)
        session = module.app.test_client()
        self.assertEqual(session.post('/api/auth/login', json={'user': 'hamid'}).status_code, 200)
        created = session.post('/api/customers', json={'name': 'Acrilicos Lima Note', 'company': 'Acrilicos Lima Note',
                                                       'country': '秘鲁'})
        self.assertIn(created.status_code, (200, 201), created.get_json())
        customer_id = (created.get_json().get('id') or created.get_json().get('customer', {}).get('id'))
        contact = session.post(f'/api/customers/{customer_id}/contacts',
                               json={'name': 'Carlosnote Quispe', 'phone': '+51 987 654 321'})
        self.assertIn(contact.status_code, (200, 201), contact.get_json())
        token = session.post('/api/agent-gateway/tokens', json={'scopes': ['crm:read']}).get_json()['data']['token']
        gateway = module.app.test_client()
        found = gateway.get('/api/gateway/customers?query=Carlosnote',
                            headers={'Authorization': 'Bearer ' + token})
        self.assertEqual(found.status_code, 200, found.get_json())
        customers = found.get_json()['data']['customers']
        self.assertEqual([c['id'] for c in customers], [customer_id])
        self.assertEqual(customers[0]['match'].get('contact_name'), 'Carlosnote Quispe')
