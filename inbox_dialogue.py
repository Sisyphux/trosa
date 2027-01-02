"""Inbox dialogue backend (contract ``inbox-dialogue-contract.md`` v1.1).

This module owns the new, type-independent dialogue window between a human and
sela::

    inbox_threads            one conversation per subject
    inbox_messages           free-text messages in that conversation
    inbox_action_receipts    idempotency + "confirmation consumed once"
    inbox_legacy_route_hits  call counters for the routes being retired

Everything here is deterministic and server-side.  Free text comes in, typed
actions go out; guardrails never depend on a "question type".  The module never
commits or rolls back: an HTTP route opens ``BEGIN IMMEDIATE``, calls one of the
public operations below and commits, or rolls the whole thing back on error.

Works in both storage modes:

* PostgreSQL (production / rehearsal) uses the ``trosa`` schema and the
  ``trosa.compat_*`` scope helpers, exactly like ``_modern_inbox_rows``.
* SQLite (local tests) uses the mirrored tables created by ``db.py``.

No model calls, no customer email, no classification.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import sqlite3
import uuid
from datetime import datetime, timezone

import db

# ``trosa.compat_org_id()`` always returns this fixed organisation in this repo.
ORG_ID = '859a998d-1b48-589b-8035-34dc65c01440'
DAILY_NEW_THREAD_CAP = 200
IRREVERSIBLE_ACTIONS = ('stop_contact', 'merge_identity', 'overwrite_email')
# Reversible facts the human gave in a conversation (contract §4.4B).
FACT_KINDS = ('contact_email', 'additional_email', 'contact_person', 'contact_phone',
              'identity_different', 'note')
MAX_TEXT = 8000
MAX_TITLE = 200
MAX_SUBJECT = 200
MAX_SUMMARY = 2000
MAX_REFS = 50
MAX_ATTACHMENTS = 5
MAX_SUGGESTED = 3
MAX_QUOTE_TEXT = 500
MAX_QUOTE_AUTHOR = 40
REF_TYPES = ('prospect', 'customer', 'message', 'action_receipt', 'file', 'thread')
MAX_DRAFT_ATTACHMENTS = 10
DRAFT_CHANGE_FIELDS = ('to', 'subject', 'body', 'attachments')

# Canonical labels stored in ``inbox_legacy_route_hits.route``.
LEGACY_ROUTE_LABELS = {
    'respond_question': 'POST /api/inbox/questions/<id>/respond',
    'sela_needs_create': 'POST /api/integrations/sela/needs',
    'sela_resume_status': 'POST /api/integrations/sela/needs/<id>/resume-status',
    'sela_resolve_need': 'POST /api/integrations/sela/needs/<id>/resolve',
    'sela_continuations': 'GET /api/integrations/sela/continuations',
}


class DialogueError(Exception):
    """A deterministic dialogue failure carrying an error-envelope code."""

    def __init__(self, code, message, status=400, details=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details

    def body(self):
        error = {'code': self.code, 'message': self.message}
        if self.details is not None:
            error['details'] = self.details
        return {'error': error}


# ---------------------------------------------------------------------------
# Environment / small helpers
# ---------------------------------------------------------------------------

def is_postgres():
    return db.postgres_mode()


def scope_user():
    return db.get_current_user() or 'hamid'


def _t(name):
    return 'trosa.' + name if is_postgres() else name


def _now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _scope(alias=''):
    prefix = (alias + '.') if alias else ''
    if is_postgres():
        return (f'{prefix}organization_id=trosa.compat_org_id() '
                f'AND {prefix}legacy_user_id=trosa.compat_current_user()', [])
    return (f'{prefix}organization_id=? AND {prefix}legacy_user_id=?',
            [ORG_ID, scope_user()])


def _hash(value):
    text = json.dumps(value, sort_keys=True, ensure_ascii=False,
                      separators=(',', ':'), default=str)
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def _dump(value):
    return json.dumps(value, ensure_ascii=False)


def _load(value, fallback):
    if value is None:
        return fallback
    if isinstance(value, (list, dict)):
        return value
    if isinstance(value, (bytes, bytearray)):
        value = value.decode('utf-8')
    if isinstance(value, str):
        try:
            return json.loads(value)
        except Exception:
            return fallback
    return fallback


def _ts_val(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        aware = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return aware.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    return str(value)


def _utcnow():
    return datetime.now(timezone.utc)


def _parse_ts(text):
    try:
        return datetime.strptime(text, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)
    except Exception:
        pass
    try:
        return datetime.fromisoformat(text)
    except Exception:
        return _utcnow()


def _deterministic_uuid(seed):
    """Same md5-based uuid convention as ``trosa.compat_uuid`` / ``_canonical_uuid``."""
    return str(uuid.UUID(hashlib.md5(seed.encode('utf-8')).hexdigest()))


def _row_dict(row):
    if row is None:
        return None
    if isinstance(row, dict):
        return dict(row)
    try:
        return dict(row)
    except Exception:
        return {}


def _scalar(row):
    """First column of a row, tolerant of SQLite rows and PG CompatRow."""
    data = _row_dict(row)
    if not data:
        return None
    return next(iter(data.values()))


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------

def _text(value, *, field='text', minimum=1, maximum=MAX_TEXT, required=True):
    if value is None:
        if required:
            raise DialogueError('invalid_request', f'{field} 不能为空')
        return None
    if not isinstance(value, str):
        raise DialogueError('invalid_request', f'{field} 必须是字符串')
    if len(value) < minimum:
        raise DialogueError('invalid_request', f'{field} 长度不足')
    if len(value) > maximum:
        raise DialogueError('invalid_request', f'{field} 过长')
    return value


def _subject(value):
    if value is None:
        return None
    return _text(value, field='subject', maximum=MAX_SUBJECT, required=False)


def _suggested(value):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_SUGGESTED:
        raise DialogueError('invalid_request', 'suggested_replies 无效')
    out = []
    for item in value:
        if not isinstance(item, str) or not (1 <= len(item) <= 120):
            raise DialogueError('invalid_request', 'suggested_replies 无效')
        out.append(item)
    return out


def _refs(value):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_REFS:
        raise DialogueError('invalid_request', 'refs 无效')
    out = []
    for item in value:
        if not isinstance(item, dict) or set(item) != {'type', 'id'}:
            raise DialogueError('invalid_request', 'refs 无效')
        kind = item.get('type')
        ident = item.get('id')
        if kind not in REF_TYPES:
            raise DialogueError('invalid_request', 'refs.type 无效')
        if not isinstance(ident, str) or not (1 <= len(ident) <= 200):
            raise DialogueError('invalid_request', 'refs.id 无效')
        out.append({'type': kind, 'id': ident})
    return out


def _attachments(value):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_ATTACHMENTS:
        raise DialogueError('invalid_request', 'attachments 无效')
    out = []
    for item in value:
        if not isinstance(item, dict):
            raise DialogueError('invalid_request', 'attachments 无效')
        try:
            file_id = str(uuid.UUID(str(item.get('file_object_id'))))
        except Exception:
            raise DialogueError('invalid_request', 'attachments.file_object_id 无效')
        name = item.get('name')
        if not isinstance(name, str) or not (1 <= len(name) <= 300):
            raise DialogueError('invalid_request', 'attachments.name 无效')
        entry = {'file_object_id': file_id, 'name': name}
        mime = item.get('mime_type')
        if mime is not None:
            if not isinstance(mime, str) or len(mime) > 120:
                raise DialogueError('invalid_request', 'attachments.mime_type 无效')
            entry['mime_type'] = mime
        size = item.get('size_bytes')
        if size is not None:
            if isinstance(size, bool) or not isinstance(size, int) or size < 0:
                raise DialogueError('invalid_request', 'attachments.size_bytes 无效')
            entry['size_bytes'] = size
        out.append(entry)
    return out


def _hints(value):
    if value is None:
        return None
    if not isinstance(value, dict):
        raise DialogueError('invalid_request', 'hints 必须是对象')
    if len(_dump(value)) > 20000:
        raise DialogueError('invalid_request', 'hints 过长')
    return value


def _hint_text(value, *, field, minimum=1, maximum):
    if not isinstance(value, str) or not (minimum <= len(value) <= maximum):
        raise DialogueError('invalid_request', f'hints.{field} 无效')
    return value


def _hint_attachments(value):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_DRAFT_ATTACHMENTS:
        raise DialogueError('invalid_request', 'hints.attachments 无效')
    out = []
    for item in value:
        if not isinstance(item, str) or not (1 <= len(item) <= 300):
            raise DialogueError('invalid_request', 'hints.attachments 无效')
        out.append(item)
    return out


def _draft_fields(value):
    """Validate the editable email fields of one draft card (contract §3B.6)."""
    if not isinstance(value, dict):
        raise DialogueError('invalid_request', 'draft 必须是对象')
    to = _hint_text(value.get('to'), field='to', minimum=3, maximum=320)
    subject = _hint_text(value.get('subject'), field='subject', minimum=1, maximum=300)
    body = _hint_text(value.get('body'), field='body', minimum=1, maximum=20000)
    attachments = _hint_attachments(value.get('attachments'))
    out = {'to': to, 'subject': subject, 'body': body, 'attachments': attachments}
    if 'summary' in value:
        out['summary'] = _hint_text(value.get('summary'), field='summary', minimum=1, maximum=500)
    return out


def _draft_hints(value, *, customer_thread=False):
    """Normalise a sela draft annotation.  draft_id is filled with the stored message id."""
    hints = _hints(value)
    if hints is None:
        return None
    if 'draft' not in hints:
        return hints
    if not customer_thread:
        raise DialogueError('invalid_request', '草稿卡片只用于客户对话')
    draft = _draft_fields(hints.get('draft'))
    if 'summary' not in draft:
        raise DialogueError('invalid_request', 'hints.draft.summary 无效')
    draft_id = hints.get('draft', {}).get('draft_id')
    if draft_id is not None and not _is_uuid(draft_id):
        raise DialogueError('invalid_request', 'hints.draft.draft_id 无效')
    clean = dict(hints)
    clean['draft'] = draft
    return clean


MAX_QUOTES = 8


def _quote_item(value):
    if not isinstance(value, dict):
        raise DialogueError('invalid_request', 'quote 必须是对象')
    text = _hint_text(value.get('text'), field='quote.text', minimum=1, maximum=MAX_QUOTE_TEXT)
    author = value.get('author')
    if author is not None:
        author = _hint_text(author, field='quote.author', minimum=1, maximum=MAX_QUOTE_AUTHOR)
    # 落库前先确认能按 UTF-8 编码：客户端按 UTF-16 切出来的半个代理存不进去，
    # 放到这里报 invalid_request，别让整条回复在写库时炸成 500。
    for field_name, field_value in (('quote.text', text), ('quote.author', author)):
        if field_value is None:
            continue
        try:
            field_value.encode('utf-8')
        except UnicodeEncodeError:
            raise DialogueError('invalid_request', f'hints.{field_name} 无效') from None
    message_id = value.get('message_id')
    if message_id is not None and not _is_uuid(message_id):
        raise DialogueError('invalid_request', 'quote.message_id 无效')
    out = {'text': text}
    if author:
        out['author'] = author
    if message_id:
        out['message_id'] = str(message_id)
    return out


def _quote(value):
    """The excerpt(s) of earlier messages the human replied to (stored in hints.quote).

    Only short passages travel with the reply: the UI attaches them so sela knows
    which sentences the answer is about, and the thread keeps them for the human.
    One passage is stored as a single object (clients that predate multi-quote
    still read it); several are stored as a list.
    ``message_id`` names the quoted message when the client knows it; it is not
    required because the excerpt alone is what the assistant reads.
    """
    if value is None:
        return None
    if isinstance(value, list):
        if not value:
            raise DialogueError('invalid_request', 'quote 不能是空列表')
        if len(value) > MAX_QUOTES:
            raise DialogueError('invalid_request', f'quote 最多 {MAX_QUOTES} 段')
        return [_quote_item(item) for item in value]
    return _quote_item(value)


def _draft_confirmation(value):
    """Validate the human's draft confirmation sent with a reply (contract §3B.6)."""
    if value is None:
        return None
    if not isinstance(value, dict):
        raise DialogueError('invalid_request', 'draft 必须是对象')
    draft_id = value.get('draft_id')
    if not _is_uuid(draft_id):
        raise DialogueError('invalid_request', 'draft.draft_id 无效')
    fields = _draft_fields(value)
    return {'draft_id': str(draft_id), **fields}


def _draft_cards(messages):
    """Map draft_id -> {message_id, seq, fields} for sela draft cards in a thread."""
    cards = {}
    ordered = sorted(messages, key=lambda item: int(item.get('seq') or 0))
    for message in ordered:
        if message.get('role') != 'sela':
            continue
        hints = _load(message.get('hints'), None)
        if not isinstance(hints, dict):
            continue
        draft = hints.get('draft')
        if not isinstance(draft, dict):
            continue
        message_id = str(message.get('id'))
        draft_id = str(draft.get('draft_id') or message_id)
        cards[draft_id] = {
            'draft_id': draft_id,
            'message_id': message_id,
            'seq': int(message.get('seq') or 0),
            'fields': {
                'to': str(draft.get('to') or ''),
                'subject': str(draft.get('subject') or ''),
                'body': str(draft.get('body') or ''),
                'attachments': list(draft.get('attachments') or []),
            },
            'summary': str(draft.get('summary') or ''),
        }
    return cards


def _latest_draft_card(messages):
    ordered = sorted(messages, key=lambda item: int(item.get('seq') or 0))
    card = None
    for message in ordered:
        if message.get('role') != 'sela':
            continue
        hints = _load(message.get('hints'), None)
        if isinstance(hints, dict) and isinstance(hints.get('draft'), dict):
            draft = hints['draft']
            card = {
                'draft_id': str(draft.get('draft_id') or message.get('id')),
                'message_id': str(message.get('id')),
                'seq': int(message.get('seq') or 0),
                'fields': {
                    'to': str(draft.get('to') or ''),
                    'subject': str(draft.get('subject') or ''),
                    'body': str(draft.get('body') or ''),
                    'attachments': list(draft.get('attachments') or []),
                },
                'summary': str(draft.get('summary') or ''),
            }
    return card


def draft_changes(original, final):
    changed = []
    for field in DRAFT_CHANGE_FIELDS:
        left = original.get(field)
        right = final.get(field)
        if field == 'attachments':
            left = list(left or [])
            right = list(right or [])
        if left != right:
            changed.append(field)
    return changed


# Older Sela messages in customer-reply threads wrote a complete 5-line draft
# as plain text (Sela ``lean_rules.parse_draft``).  Readers synthesise the card
# annotation from that text in memory; the stored message is never rewritten.
_DRAFT_LABELS = ('收件人', '主题', '正文', '附件', '意思')
_DRAFT_LABEL_RE = re.compile(r'^\s*(收件人|主题|正文|附件|意思)\s*[：:]\s*(.*)$')
_DRAFT_ATTACHMENT_SPLIT_RE = re.compile(r'[\n,，、;；]+')
_DRAFT_NO_ATTACHMENTS = {'', '无', '没有', 'none', 'no', 'n/a', '-', '—', '–',
                         '（无）', '(无)', '[]'}
_DRAFT_EMAIL_RE = re.compile(r'^[^@\s]+@[^@\s]+\.[^@\s]+$')


def _parse_draft_text(text):
    fields = {}
    current = ''
    buffer = []

    def flush():
        if current:
            fields[current] = '\n'.join(buffer).strip()

    for line in str(text or '').splitlines():
        if line.strip().startswith('```'):
            continue
        match = _DRAFT_LABEL_RE.match(line)
        if match:
            flush()
            current = match.group(1)
            buffer = [match.group(2)]
        elif current:
            buffer.append(line)
    flush()
    if not all(label in fields for label in _DRAFT_LABELS):
        return None
    return fields


def _draft_attachment_names(value):
    text = str(value or '').strip()
    if (text.casefold() in _DRAFT_NO_ATTACHMENTS
            or text.strip('（）()[]【】 ').casefold() in _DRAFT_NO_ATTACHMENTS):
        return []
    return [item for item in (part.strip() for part in _DRAFT_ATTACHMENT_SPLIT_RE.split(text))
            if item and item.casefold() not in _DRAFT_NO_ATTACHMENTS]


def _legacy_draft_hints(text):
    """Draft-card hints parsed from a pre-card customer reply message, or None."""
    fields = _parse_draft_text(text)
    if fields is None:
        return None
    draft = {
        'to': fields['收件人'].strip(),
        'subject': fields['主题'].strip(),
        'body': fields['正文'].strip(),
        'attachments': _draft_attachment_names(fields['附件']),
        'summary': fields['意思'].strip(),
    }
    if not draft['summary'] or not _DRAFT_EMAIL_RE.match(draft['to']):
        return None
    try:
        clean = _draft_fields(draft)
    except DialogueError:
        return None
    if not clean.get('summary'):
        return None
    return {'draft': clean}


def _with_legacy_draft(message):
    if message.get('role') != 'sela':
        return message
    hints = _load(message.get('hints'), None)
    if isinstance(hints, dict) and isinstance(hints.get('draft'), dict):
        return message
    legacy = _legacy_draft_hints(message.get('text'))
    if legacy is None:
        return message
    draft = dict(legacy['draft'])
    if _is_uuid(message.get('id')):
        draft['draft_id'] = str(message['id'])
    merged = dict(hints) if isinstance(hints, dict) else {}
    merged['draft'] = draft
    return {**message, 'hints': merged}


def _attachment_ids(value):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_ATTACHMENTS:
        raise DialogueError('invalid_request', 'attachment_ids 无效')
    out = []
    for item in value:
        try:
            out.append(str(uuid.UUID(str(item))))
        except Exception:
            raise DialogueError('invalid_request', 'attachment_ids 无效')
    return out


def _awaiting(value):
    if value is None:
        return None
    if value not in ('human', 'sela'):
        raise DialogueError('invalid_request', 'awaiting 无效')
    return value


def _reply_notice_flag(payload):
    """Sela's reply-handoff notice marker (contract v2.1).

    It is sent only by Sela's own reply sync when it wakes the Inbox agent on
    a mapped customer-reply thread.  The agent's thread-post path never
    forwards it, so an agent reply cannot use it to skip the human.
    """
    value = payload.get('customer_reply_notice')
    if value is None or value is False:
        return False
    if value is not True:
        raise DialogueError('invalid_request', 'customer_reply_notice 无效')
    return True


def _seen_revision(value, *, required=False):
    if value is None:
        if required:
            raise DialogueError('invalid_request', '缺少 seen_revision')
        return None
    if isinstance(value, bool):
        raise DialogueError('invalid_request', 'seen_revision 无效')
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise DialogueError('invalid_request', 'seen_revision 无效')
    if number < 0:
        raise DialogueError('invalid_request', 'seen_revision 无效')
    return number


# ---------------------------------------------------------------------------
# Serialization
# ---------------------------------------------------------------------------

def _msg_dict(row):
    data = _row_dict(row)
    out = {
        'id': str(data['id']),
        'thread_id': str(data['thread_id']),
        'seq': int(data['seq']),
        'role': data['role'],
        'text': data['text'],
    }
    if data.get('actor'):
        out['actor'] = data['actor']
    out['suggested_replies'] = _load(data.get('suggested_replies'), [])
    out['refs'] = _load(data.get('refs'), [])
    out['hints'] = _load(data.get('hints'), None)
    out['attachments'] = _load(data.get('attachments'), [])
    if data.get('awaiting_after'):
        out['awaiting_after'] = data['awaiting_after']
    if data.get('idempotency_key'):
        out['idempotency_key'] = data['idempotency_key']
    out['created_at'] = _ts_val(data.get('created_at'))
    return out


def _thread_dict(conn, row):
    data = _row_dict(row)
    messages = _messages(conn, str(data['id']), row=data)
    out = {
        'id': str(data['id']),
        'subject': data.get('subject'),
        'title': data['title'],
        'status': data['status'],
        'awaiting': data['awaiting'],
        'revision': int(data['revision']),
        'opened_at': _ts_val(data.get('opened_at')),
        'updated_at': _ts_val(data.get('updated_at')),
        'closed_at': _ts_val(data.get('closed_at')),
        'closed_by': data.get('closed_by'),
        'closed_summary': data.get('closed_summary'),
        'messages': [_msg_dict(message) for message in messages],
    }
    legacy = _legacy_id_for_thread(conn, str(data['id']))
    if legacy is not None:
        out['legacy_id'] = int(legacy)
    out.update(customer_dialogue_fields(conn, data))
    return out


def _summary_dict(conn, row):
    data = _row_dict(row)
    last = _last_message(conn, str(data['id']))
    preview = None
    if last:
        preview = {
            'role': last['role'],
            'text': (last['text'] or '')[:500],
            'created_at': _ts_val(last.get('created_at')),
        }
    out = {
        'id': str(data['id']),
        'subject': data.get('subject'),
        'title': data['title'],
        'status': data['status'],
        'awaiting': data['awaiting'],
        'revision': int(data['revision']),
        'opened_at': _ts_val(data.get('opened_at')),
        'updated_at': _ts_val(data.get('updated_at')),
        'closed_at': _ts_val(data.get('closed_at')),
        'closed_by': data.get('closed_by'),
        'closed_summary': data.get('closed_summary'),
        'last_message_preview': preview,
    }
    out.update(customer_dialogue_fields(conn, data))
    return out


# ---------------------------------------------------------------------------
# Low-level storage
# ---------------------------------------------------------------------------

def _thread_row(conn, thread_id, *, for_update=False):
    if not _is_uuid(thread_id):
        return None  # a malformed id names no thread (never reaches the uuid column)
    where, params = _scope()
    sql = f'SELECT * FROM {_t("inbox_threads")} WHERE id=? AND {where}'
    if for_update and is_postgres():
        sql += ' FOR UPDATE'
    row = conn.execute(sql, [thread_id] + params).fetchone()
    return _row_dict(row)


def _lock_subject(conn, subject):
    """Serialize opening/reopening threads that share one subject (PostgreSQL).

    Callers take the row lock first when they have a thread row, so every path
    that opens or reopens by subject uses the same lock order.  This closes the
    race between reply confirmation, resume, unarchive and Sela's new thread
    create against ``inbox_threads_open_subject_idx``.
    """
    if subject and is_postgres():
        conn.execute(
            'SELECT pg_advisory_xact_lock(hashtext(?))',
            [f'inbox_reopen:{ORG_ID}:{scope_user()}:{subject}'],
        )


def _lock_thread(conn, thread_id):
    if not _is_uuid(thread_id):
        return None
    where, params = _scope()
    sql = f'SELECT * FROM {"trosa.inbox_threads" if is_postgres() else "inbox_threads"} WHERE id=? AND {where}'
    if is_postgres():
        sql += ' FOR SHARE'
    row = conn.execute(sql, [thread_id] + params).fetchone()
    return _row_dict(row)


def _is_uuid(value):
    try:
        uuid.UUID(str(value))
        return True
    except (ValueError, AttributeError, TypeError):
        return False


def _message_row(conn, message_id):
    if not _is_uuid(message_id):
        return None  # a malformed id names no message (never reaches the uuid column)
    row = conn.execute(
        f'SELECT * FROM {_t("inbox_messages")} WHERE id=?', [message_id],
    ).fetchone()
    return _row_dict(row)


def _messages(conn, thread_id, row=None):
    rows = conn.execute(
        f'SELECT * FROM {_t("inbox_messages")} WHERE thread_id=? ORDER BY seq ASC',
        [thread_id],
    ).fetchall()
    messages = [_row_dict(row) for row in rows]
    if row is None:
        row = _thread_row(conn, thread_id)
    if not row or is_customer_subject(row.get('subject')):
        return messages
    if customer_reply_customer_id(conn, row.get('subject'), row.get('title')) is None:
        return messages
    return [_with_legacy_draft(message) for message in messages]


def _last_message(conn, thread_id):
    row = conn.execute(
        f'SELECT * FROM {_t("inbox_messages")} WHERE thread_id=? ORDER BY seq DESC LIMIT 1',
        [thread_id],
    ).fetchone()
    return _row_dict(row)


def _next_seq(conn, thread_id):
    row = conn.execute(
        f'SELECT COALESCE(MAX(seq), 0) FROM {_t("inbox_messages")} WHERE thread_id=?',
        [thread_id],
    ).fetchone()
    thread_row = conn.execute(
        f'SELECT revision FROM {_t("inbox_threads")} WHERE id=?',
        [thread_id],
    ).fetchone()
    # Editing / rolling back bumps revision without reusing old sequence numbers,
    # so the next message must clear both the old tail and the last revision.
    return max(int(_scalar(row)), int(_scalar(thread_row) or 0)) + 1


def _legacy_id_for_thread(conn, thread_id):
    where, params = _scope()
    row = conn.execute(
        f"SELECT legacy_id FROM {_t('legacy_row_refs')} "
        f"WHERE table_name='inbox_items' AND target_id=? AND {where}",
        [thread_id] + params,
    ).fetchone()
    return int(_scalar(row)) if row else None


def _find_open_thread_by_subject(conn, subject):
    where, params = _scope()
    row = conn.execute(
        f'SELECT * FROM {_t("inbox_threads")} WHERE subject=? AND status=\'open\' AND {where}',
        [subject] + params,
    ).fetchone()
    return _row_dict(row)


def _insert_thread(conn, *, thread_id, subject, title, now, awaiting='human',
                   revision=0, status='open', opened_at=None, updated_at=None,
                   closed_at=None, closed_by=None, closed_summary=None):
    opened_at = opened_at or now
    updated_at = updated_at or now
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("inbox_threads")} '
            '(id, subject, title, status, awaiting, revision, opened_at, updated_at, '
            ' closed_at, closed_by, closed_summary) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (thread_id, subject, title, status, awaiting, revision, opened_at,
             updated_at, closed_at, closed_by, closed_summary),
        )
    else:
        conn.execute(
            'INSERT INTO inbox_threads '
            '(id, organization_id, legacy_user_id, subject, title, status, awaiting, '
            ' revision, opened_at, updated_at, closed_at, closed_by, closed_summary) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (thread_id, ORG_ID, scope_user(), subject, title, status, awaiting,
             revision, opened_at, updated_at, closed_at, closed_by, closed_summary),
        )


def _insert_message(conn, *, thread_id, seq, role, text, actor=None,
                    suggested_replies=None, refs=None, hints=None, attachments=None,
                    awaiting_after=None, idempotency_key=None, created_at=None,
                    message_id=None, decorate=None):
    message_id = str(message_id or uuid.uuid4())
    created_at = created_at or _now()
    if decorate is not None:
        # A hook may add to the hints (for example the memory notice).  It runs
        # inside the caller's transaction and must never break the message
        # itself: a failed hook leaves the hints exactly as sent.
        try:
            extra = decorate(message_id) or {}
        except Exception:  # noqa: BLE001 - decoration is best effort by design
            extra = {}
        if isinstance(extra, dict) and extra:
            hints = {**(hints or {}), **extra}
    suggested = _dump(suggested_replies or [])
    refs_json = _dump(refs or [])
    attachments_json = _dump(attachments or [])
    hints_json = _dump(hints) if hints is not None else None
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("inbox_messages")} '
            '(id, thread_id, seq, role, actor, text, suggested_replies, refs, hints, '
            ' attachments, awaiting_after, idempotency_key, created_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?, ?)',
            (message_id, thread_id, seq, role, actor, text, suggested, refs_json,
             hints_json, attachments_json, awaiting_after, idempotency_key, created_at),
        )
    else:
        conn.execute(
            'INSERT INTO inbox_messages '
            '(id, thread_id, seq, role, actor, text, suggested_replies, refs, hints, '
            ' attachments, awaiting_after, idempotency_key, created_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (message_id, thread_id, seq, role, actor, text, suggested, refs_json,
             hints_json, attachments_json, awaiting_after, idempotency_key, created_at),
        )
    return message_id


def _touch_thread(conn, thread_id, *, revision, awaiting, updated_at):
    clear_progress(conn, thread_id)
    conn.execute(
        f'UPDATE {_t("inbox_threads")} SET revision=?, awaiting=?, updated_at=? WHERE id=?',
        (revision, awaiting, updated_at, thread_id),
    )


def _receipt_replay(conn, operation, key, request_hash):
    if not key:
        return None
    where, params = _scope()
    row = conn.execute(
        f'SELECT request_hash, response FROM {_t("inbox_action_receipts")} '
        f'WHERE operation=? AND idempotency_key=? AND {where}',
        [operation, key] + params,
    ).fetchone()
    if not row:
        return None
    data = _row_dict(row)
    if data.get('request_hash') != request_hash:
        raise DialogueError('idempotency_conflict', '幂等键已用于另一份请求', 409)
    return _load(data.get('response'), {})


def _receipt_write(conn, *, thread_id, operation, key, request_hash, response,
                   message_id=None, consumed_message_id=None):
    if not key:
        return
    receipt_id = str(uuid.uuid4())
    now = _now()
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("inbox_action_receipts")} '
            '(id, thread_id, operation, idempotency_key, request_hash, response, '
            ' message_id, consumed_message_id, created_at) '
            'VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?)',
            (receipt_id, thread_id, operation, key, request_hash, _dump(response),
             message_id, consumed_message_id, now),
        )
    else:
        conn.execute(
            'INSERT INTO inbox_action_receipts '
            '(id, organization_id, legacy_user_id, thread_id, operation, idempotency_key, '
            ' request_hash, response, message_id, consumed_message_id, created_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (receipt_id, ORG_ID, scope_user(), thread_id, operation, key, request_hash,
             _dump(response), message_id, consumed_message_id, now),
        )


def _confirmation_consumed(conn, message_id):
    where, params = _scope()
    row = conn.execute(
        f'SELECT 1 FROM {_t("inbox_action_receipts")} '
        f'WHERE consumed_message_id=? AND {where} LIMIT 1',
        [message_id] + params,
    ).fetchone()
    return bool(row)


def _is_consumed_conflict(exc):
    diag = getattr(exc, 'diag', None)
    name = getattr(diag, 'constraint_name', None)
    if name == 'inbox_receipts_consumed_idx':
        return True
    return 'inbox_receipts_consumed_idx' in str(exc)


def _enforce_daily_cap(conn):
    where, params = _scope()
    if is_postgres():
        condition = "opened_at >= date_trunc('day', now())"
    else:
        condition = "date(opened_at) = date('now')"
    row = conn.execute(
        f'SELECT COUNT(*) FROM {_t("inbox_threads")} WHERE {where} AND {condition}',
        params,
    ).fetchone()
    if int(_scalar(row)) >= DAILY_NEW_THREAD_CAP:
        raise DialogueError(
            'rate_limited',
            f'当天新建对话已达上限（{DAILY_NEW_THREAD_CAP}），请追加到已有对话',
            429,
        )


# ---------------------------------------------------------------------------
# Public operations (no commit / rollback here)
# ---------------------------------------------------------------------------

def create_thread(conn, *, payload, idempotency_key=None, actor='sela'):
    subject = _subject(payload.get('subject'))
    if is_customer_subject(subject):
        raise DialogueError('customer_restricted', '客户对话只能从客户详情打开', 409)
    title = _text(payload.get('title'), field='title', maximum=MAX_TITLE, required=False)
    if not title:
        title = subject or '对话'
    text = _text(payload.get('text'), field='text')
    suggested = _suggested(payload.get('suggested_replies'))
    refs = _refs(payload.get('refs'))
    attachments = _attachments(payload.get('attachments'))
    customer_thread = is_customer_reply_thread(subject, title) and (
        customer_reply_customer_id(conn, subject, title) is not None)
    hints = _draft_hints(payload.get('hints'), customer_thread=is_customer_subject(subject) or customer_thread)
    awaiting = _awaiting(payload.get('awaiting')) or 'human'
    reply_notice = _reply_notice_flag(payload)
    if customer_thread and awaiting != 'human':
        # Only Sela's own reply-handoff notice may wake the Inbox agent; an
        # agent reply (a draft card or plain text) must wait for the human.
        if not (reply_notice and awaiting == 'sela' and hints is None):
            raise DialogueError('customer_restricted', '客户对话的 AI 回复必须等待人确认', 409)
    hash_payload = {
        'op': 'create', 'subject': subject, 'title': title, 'text': text,
        'suggested_replies': suggested, 'refs': refs, 'attachments': attachments,
        'awaiting': awaiting,
    }
    if hints is not None:
        hash_payload['hints'] = hints
    if reply_notice:
        hash_payload['customer_reply_notice'] = True
    request_hash = _hash(hash_payload)
    if subject:
        _lock_subject(conn, subject)
    replay = _receipt_replay(conn, 'create', idempotency_key, request_hash)
    if replay is not None:
        return replay
    if subject:
        existing = _find_open_thread_by_subject(conn, subject)
        if existing:
            body = {'success': True, 'created': False,
                    'thread': _thread_dict(conn, existing)}
            _receipt_write(conn, thread_id=str(existing['id']), operation='create',
                           key=idempotency_key, request_hash=request_hash, response=body)
            return body
    _enforce_daily_cap(conn)
    thread_id = str(uuid.uuid4())
    now = _now()
    _insert_thread(conn, thread_id=thread_id, subject=subject, title=title, now=now,
                   awaiting=awaiting, revision=1)
    message_id = str(uuid.uuid4())
    if hints is not None and isinstance(hints.get('draft'), dict):
        hints = {**hints, 'draft': {**hints['draft'], 'draft_id': message_id}}
    message_id = _insert_message(
        conn, thread_id=thread_id, seq=1, role='sela', text=text, actor=actor,
        suggested_replies=suggested, refs=refs, hints=hints, attachments=attachments,
        awaiting_after=awaiting, idempotency_key=idempotency_key, created_at=now,
        message_id=message_id,
    )
    body = {'success': True, 'created': True,
            'thread': _thread_dict(conn, _thread_row(conn, thread_id))}
    _receipt_write(conn, thread_id=thread_id, operation='create', key=idempotency_key,
                   request_hash=request_hash, response=body, message_id=message_id)
    return body


def append_message(conn, *, thread_id, payload, idempotency_key=None, actor='sela', role='sela'):
    if role not in ('sela', 'system'):
        raise DialogueError('invalid_request', '消息角色无效')
    text = _text(payload.get('text'), field='text')
    suggested = _suggested(payload.get('suggested_replies'))
    refs = _refs(payload.get('refs'))
    attachments = _attachments(payload.get('attachments'))
    awaiting = _awaiting(payload.get('awaiting'))
    seen = _seen_revision(payload.get('seen_revision'))
    hints = _hints(payload.get('hints'))
    reply_notice = _reply_notice_flag(payload)
    hash_payload = {
        'op': 'append', 'thread_id': thread_id, 'text': text,
        'suggested_replies': suggested, 'refs': refs, 'attachments': attachments,
        'awaiting': awaiting, 'seen_revision': seen, 'role': role,
    }
    if hints is not None:
        hash_payload['hints'] = hints
    if reply_notice:
        hash_payload['customer_reply_notice'] = True
    request_hash = _hash(hash_payload)
    replay = _receipt_replay(conn, 'append', idempotency_key, request_hash)
    if replay is not None:
        return replay
    row = _thread_row(conn, thread_id)
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    if row['status'] == 'closed':
        raise DialogueError('thread_closed', '对话已关闭', 409)
    customer_thread = is_customer_dialogue(conn, row)
    if hints is not None and 'draft' in hints:
        if not customer_thread or role != 'sela':
            raise DialogueError('invalid_request', '草稿卡片只用于客户对话的 AI 消息')
        hints = _draft_hints(hints, customer_thread=True)
    if customer_thread:
        if role != 'system':
            reply_thread = (not is_customer_subject(row.get('subject'))
                            and customer_reply_customer_id(
                                conn, row.get('subject'), row.get('title')) is not None)
            if awaiting == 'sela' and reply_notice and reply_thread and role == 'sela' and hints is None:
                # Sela's reply-handoff notice: wake the Inbox agent to draft a
                # reply; it is not an agent reply and carries no draft card.
                pass
            else:
                if awaiting not in (None, 'human'):
                    raise DialogueError('customer_restricted', '客户对话的 AI 回复必须等待人确认', 409)
                awaiting = 'human'
    if seen is not None and seen != int(row['revision']):
        raise DialogueError('thread_changed', '对话已被更新', 409, {
            'current_revision': int(row['revision']),
            'current_awaiting': row['awaiting'],
        })
    seq = _next_seq(conn, thread_id)
    awaiting_after = awaiting or 'human'
    now = _now()
    message_id = str(uuid.uuid4())
    if hints is not None and isinstance(hints.get('draft'), dict):
        hints = {**hints, 'draft': {**hints['draft'], 'draft_id': message_id}}
    message_id = _insert_message(
        conn, thread_id=thread_id, seq=seq, role=role, text=text, actor=actor,
        suggested_replies=suggested, refs=refs, hints=hints, attachments=attachments,
        awaiting_after=awaiting_after, idempotency_key=idempotency_key, created_at=now,
        message_id=message_id,
    )
    _touch_thread(conn, thread_id, revision=seq, awaiting=awaiting_after, updated_at=now)
    body = {'success': True, 'thread': _thread_dict(conn, _thread_row(conn, thread_id))}
    _receipt_write(conn, thread_id=thread_id, operation='append', key=idempotency_key,
                   request_hash=request_hash, response=body, message_id=message_id)
    return body


def close_thread(conn, *, thread_id, payload, idempotency_key=None, closed_by='sela',
                 require_member_reply=False):
    summary = _text(payload.get('summary'), field='summary', maximum=MAX_SUMMARY)
    seen = _seen_revision(payload.get('seen_revision'))
    request_hash = _hash({'op': 'close', 'thread_id': thread_id, 'summary': summary,
                          'seen_revision': seen, 'closed_by': closed_by})
    replay = _receipt_replay(conn, 'close', idempotency_key, request_hash)
    if replay is not None:
        return replay
    row = _thread_row(conn, thread_id, for_update=True)
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    if is_customer_dialogue(conn, row) and closed_by != 'human':
        raise DialogueError('customer_restricted', 'AI 不能关闭客户对话', 409)
    if row['status'] != 'closed':
        if seen is not None and seen != int(row['revision']):
            raise DialogueError('thread_changed', '对话已被更新', 409, {
                'current_revision': int(row['revision']),
                'current_awaiting': row['awaiting'],
            })
        if require_member_reply and (is_note_subject(row['subject']) or is_followup_subject(row['subject'])):
            if not _member_reply_at(conn, thread_id, row):
                raise DialogueError('reply_required', '先在本轮对话中回复成员，再关闭对话', 409)
        now = _now()
        clear_progress(conn, thread_id)
        conn.execute(
            f'UPDATE {_t("inbox_threads")} SET status=\'closed\', awaiting=\'none\', '
            'closed_at=?, closed_by=?, closed_summary=?, updated_at=? WHERE id=?',
            (now, closed_by, summary, now, thread_id),
        )
        row = _thread_row(conn, thread_id)
    body = {'success': True, 'thread': _thread_dict(conn, row)}
    _receipt_write(conn, thread_id=thread_id, operation='close', key=idempotency_key,
                   request_hash=request_hash, response=body)
    return body


def user_close(conn, *, thread_id, payload, idempotency_key=None, actor=''):
    seen = _seen_revision(payload.get('seen_revision'), required=True)
    note = payload.get('note')
    if note is not None:
        if not isinstance(note, str):
            raise DialogueError('invalid_request', 'note 无效')
        if len(note) > MAX_SUMMARY:
            raise DialogueError('invalid_request', 'note 过长')
    request_hash = _hash({'op': 'user_close', 'thread_id': thread_id,
                          'seen_revision': seen, 'note': note})
    replay = _receipt_replay(conn, 'user_close', idempotency_key, request_hash)
    if replay is not None:
        return replay
    row = _thread_row(conn, thread_id)
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    if row['status'] != 'closed':
        if seen != int(row['revision']):
            raise DialogueError('thread_changed', '对话已被更新', 409, {
                'current_revision': int(row['revision']),
                'current_awaiting': row['awaiting'],
            })
        now = _now()
        summary = '用户关闭：' + note.strip() if (note and note.strip()) else '用户关闭'
        clear_progress(conn, thread_id)
        conn.execute(
            f'UPDATE {_t("inbox_threads")} SET status=\'closed\', awaiting=\'none\', '
            "closed_at=?, closed_by='human', closed_summary=?, updated_at=? WHERE id=?",
            (now, summary, now, thread_id),
        )
        row = _thread_row(conn, thread_id)
    body = {'success': True, 'thread': _thread_dict(conn, row)}
    _receipt_write(conn, thread_id=thread_id, operation='user_close', key=idempotency_key,
                   request_hash=request_hash, response=body)
    return body


def reply_human(conn, *, thread_id, payload, idempotency_key=None, actor='',
                attachment_lookup=None, decorate=None):
    text = _text(payload.get('text'), field='text')
    seen = _seen_revision(payload.get('seen_revision'), required=True)
    attachment_ids = _attachment_ids(payload.get('attachment_ids'))
    draft = _draft_confirmation(payload.get('draft'))
    quote = _quote(payload.get('quote'))
    hash_payload = {'op': 'reply', 'thread_id': thread_id, 'text': text,
                    'seen_revision': seen, 'attachment_ids': attachment_ids}
    if draft is not None:
        hash_payload['draft'] = draft
    if quote is not None:
        hash_payload['quote'] = quote
    request_hash = _hash(hash_payload)
    # PostgreSQL row locks at this point: two draft confirmations on the same
    # (or same-subject) archived thread must serialize so revision, seq and the
    # one-open-thread-per-subject index stay correct.  Lock before the receipt
    # replay so a concurrent retry with the same key sees the winner's receipt.
    row = _thread_row(conn, thread_id, for_update=is_postgres())
    replay = _receipt_replay(conn, 'reply', idempotency_key, request_hash)
    if replay is not None:
        return replay
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    customer_dialogue = is_customer_dialogue(conn, row)
    reopen_after_confirm = False
    if row['status'] == 'closed':
        if draft is None or not customer_dialogue:
            raise DialogueError('thread_closed', '对话已关闭', 409)
        # A draft card in an archived customer dialogue stays actionable: the
        # person's click reopens the thread so sela can send the reply.
        reopen_after_confirm = True
    if seen != int(row['revision']):
        raise DialogueError('thread_changed', '对话已被更新', 409, {
            'current_revision': int(row['revision']),
            'current_awaiting': row['awaiting'],
        })
    hints = None
    if draft is not None:
        if not customer_dialogue:
            raise DialogueError('invalid_request', '只有客户对话可以确认邮件草稿')
        ordered = _messages(conn, thread_id, row=row)
        cards = _draft_cards(ordered)
        card = cards.get(draft['draft_id'])
        latest = _latest_draft_card(ordered)
        if not card:
            raise DialogueError('draft_not_found', '找不到这张邮件草稿', 409)
        if not latest or latest['draft_id'] != draft['draft_id']:
            raise DialogueError('draft_not_latest', '只能发送最新一张邮件草稿', 409)
        already = any(
            item.get('role') == 'human' and isinstance(_load(item.get('hints'), None), dict)
            and isinstance(_load(item.get('hints'), {}).get('draft_confirmation'), dict)
            and str(_load(item.get('hints'), {})['draft_confirmation'].get('draft_id')) == draft['draft_id']
            for item in ordered
        )
        if already:
            raise DialogueError('draft_already_confirmed', '这张邮件草稿已经确认过了', 409)
        fields = {key: draft[key] for key in ('to', 'subject', 'body', 'attachments')}
        hints = {'draft_confirmation': {
            'draft_id': draft['draft_id'], **fields,
            'changed': draft_changes(card['fields'], fields),
        }}
    if quote is not None:
        hints = {**(hints or {}), 'quote': quote}
    seq = _next_seq(conn, thread_id)
    now = _now()
    if reopen_after_confirm:
        subject = row.get('subject')
        if subject:
            _lock_subject(conn, subject)
            open_row = _find_open_thread_by_subject(conn, subject)
            if open_row and str(open_row['id']) != str(thread_id):
                raise DialogueError('subject_open', '这家已经有一条没归档的对话，去那条接着说',
                                    409, {'thread_id': str(open_row['id'])})
        conn.execute(
            f'UPDATE {_t("inbox_threads")} SET status=\'open\', awaiting=\'sela\', '
            'closed_at=NULL, closed_by=NULL, closed_summary=NULL, updated_at=? WHERE id=?',
            (now, thread_id),
        )
    attachments = []
    if attachment_ids and attachment_lookup is not None:
        attachments = attachment_lookup(conn, attachment_ids) or []
    message_id = _insert_message(
        conn, thread_id=thread_id, seq=seq, role='human', text=text,
        actor=actor or None, hints=hints, attachments=attachments, awaiting_after='sela',
        idempotency_key=idempotency_key, created_at=now,
        decorate=(lambda mid: decorate(mid, row, customer_dialogue)) if decorate else None,
    )
    _touch_thread(conn, thread_id, revision=seq, awaiting='sela', updated_at=now)
    message = _message_row(conn, message_id)
    # v1.3: the undo feature is not enabled, so the human reply response always
    # carries ``undo_token: null`` (the field is retained for forward
    # compatibility with the original design in the contract).
    body = {'success': True,
            'thread': _thread_dict(conn, _thread_row(conn, thread_id)),
            'message': _msg_dict(message),
            'undo_token': None}
    _receipt_write(conn, thread_id=thread_id, operation='reply', key=idempotency_key,
                   request_hash=request_hash, response=body, message_id=message_id)
    return body


def resume_thread(conn, *, thread_id, payload, idempotency_key=None, actor='',
                  attachment_lookup=None, decorate=None):
    """The human continues an archived conversation: reopen it and say the next thing.

    Archiving used to be one way: a closed thread had no composer, so a person
    who still had something to add had to open a new conversation and sela lost
    the thread of the exchange.  Resuming keeps the history in one place — the
    closing summary stays in the record as sela's last message, the thread
    reopens, and the human's message waits for sela exactly like a fresh reply.
    """
    text = _text(payload.get('text'), field='text')
    seen = _seen_revision(payload.get('seen_revision'), required=True)
    attachment_ids = _attachment_ids(payload.get('attachment_ids'))
    quote = _quote(payload.get('quote'))
    request_hash = _hash({'op': 'resume', 'thread_id': thread_id, 'text': text,
                          'seen_revision': seen, 'attachment_ids': attachment_ids,
                          **({'quote': quote} if quote is not None else {})})
    row = _thread_row(conn, thread_id, for_update=is_postgres())
    replay = _receipt_replay(conn, 'resume', idempotency_key, request_hash)
    if replay is not None:
        return replay
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    if seen != int(row['revision']):
        raise DialogueError('thread_changed', '对话已被更新', 409, {
            'current_revision': int(row['revision']),
            'current_awaiting': row['awaiting'],
        })
    reopened = row['status'] == 'closed'
    seq = _next_seq(conn, thread_id)
    now = _now()
    if reopened:
        # Only one open thread may carry a subject; point the person at the one
        # that is already open instead of failing on the unique index.
        subject = row.get('subject')
        if subject:
            _lock_subject(conn, subject)
            open_row = _find_open_thread_by_subject(conn, subject)
            if open_row and str(open_row['id']) != str(thread_id):
                raise DialogueError('subject_open', '这家已经有一条没归档的对话，去那条接着说',
                                    409, {'thread_id': str(open_row['id'])})
        # Keep sela's closing line in the transcript before the fields are cleared.
        summary = (row.get('closed_summary') or '').strip()
        last = _last_message(conn, thread_id)
        if (not is_customer_dialogue(conn, row) and summary
                and not (last and last.get('role') == 'sela'
                         and (last.get('text') or '').strip() == summary)):
            _insert_message(conn, thread_id=thread_id, seq=seq, role='sela', text=summary,
                            actor='sela', created_at=now)
            seq += 1
        conn.execute(
            f'UPDATE {_t("inbox_threads")} SET status=\'open\', awaiting=\'sela\', '
            'closed_at=NULL, closed_by=NULL, closed_summary=NULL, updated_at=? WHERE id=?',
            (now, thread_id),
        )
    attachments = []
    if attachment_ids and attachment_lookup is not None:
        attachments = attachment_lookup(conn, attachment_ids) or []
    customer_dialogue = is_customer_dialogue(conn, row)
    message_id = _insert_message(
        conn, thread_id=thread_id, seq=seq, role='human', text=text,
        actor=actor or None, hints=({'quote': quote} if quote is not None else None),
        attachments=attachments, awaiting_after='sela',
        idempotency_key=idempotency_key, created_at=now,
        decorate=(lambda mid: decorate(mid, row, customer_dialogue)) if decorate else None,
    )
    _touch_thread(conn, thread_id, revision=seq, awaiting='sela', updated_at=now)
    body = {'success': True, 'reopened': reopened,
            'thread': _thread_dict(conn, _thread_row(conn, thread_id)),
            'message': _msg_dict(_message_row(conn, message_id)),
            'undo_token': None}
    _receipt_write(conn, thread_id=thread_id, operation='resume', key=idempotency_key,
                   request_hash=request_hash, response=body, message_id=message_id)
    return body


NOTE_SUBJECT_PREFIX = 'note:'
NOTE_TITLE_CHARS = 40
NOTE_ATTACHMENT_ONLY_TEXT = '（见截图）'


def _note_title(text):
    if text == NOTE_ATTACHMENT_ONLY_TEXT:
        return '和助手说（截图）'
    first_line = text.splitlines()[0].strip() if text.strip() else ''
    return (first_line[:NOTE_TITLE_CHARS] + ('…' if len(first_line) > NOTE_TITLE_CHARS else '')) or '和助手说'


def create_human_thread(conn, *, payload, idempotency_key=None, actor='',
                        attachment_lookup=None):
    """The human opens a conversation ("和助手说"): free text and/or screenshots for the assistant.

    The thread starts with the human message and waits for sela.  Its subject is
    ``note:<uuid>`` so it never collides with sela's per-prospect conversations.
    """
    attachment_ids = _attachment_ids(payload.get('attachment_ids'))
    raw_text = payload.get('text')
    if (raw_text is None or (isinstance(raw_text, str) and not raw_text.strip())) and attachment_ids:
        raw_text = NOTE_ATTACHMENT_ONLY_TEXT
    text = _text(raw_text.strip() if isinstance(raw_text, str) else raw_text, field='text')
    request_hash = _hash({'op': 'human_create', 'text': text, 'attachment_ids': attachment_ids})
    replay = _receipt_replay(conn, 'human_create', idempotency_key, request_hash)
    if replay is not None:
        return replay
    _enforce_daily_cap(conn)
    attachments = []
    if attachment_ids and attachment_lookup is not None:
        attachments = attachment_lookup(conn, attachment_ids) or []
    thread_id = str(uuid.uuid4())
    title = _note_title(text)
    now = _now()
    _insert_thread(conn, thread_id=thread_id, subject=NOTE_SUBJECT_PREFIX + thread_id,
                   title=title, now=now, awaiting='sela', revision=1)
    message_id = _insert_message(
        conn, thread_id=thread_id, seq=1, role='human', text=text, actor=actor or None,
        attachments=attachments, awaiting_after='sela', idempotency_key=idempotency_key,
        created_at=now,
    )
    body = {'success': True, 'created': True,
            'thread': _thread_dict(conn, _thread_row(conn, thread_id))}
    _receipt_write(conn, thread_id=thread_id, operation='human_create', key=idempotency_key,
                   request_hash=request_hash, response=body, message_id=message_id)
    return body


def _rewind_receipt_guard(conn, row, message_ids):
    """Refuse to rewrite or remove messages an irreversible action / recorded fact cites."""
    if is_customer_dialogue(conn, row):
        raise DialogueError('customer_restricted', '客户对话不支持编辑或回退', 409)
    ids = [str(item) for item in message_ids if item]
    if not ids:
        return
    placeholders = ','.join(['?'] * len(ids))
    where, params = _scope()
    # An irreversible action already executed in this conversation makes the
    # whole transcript immutable; a recorded fact only pins its source message.
    blocked = conn.execute(
        f'SELECT 1 FROM {_t("inbox_action_receipts")} WHERE thread_id=? AND {where} AND ('
        f"operation LIKE 'irreversible:%' OR consumed_message_id IN ({placeholders}) OR ("
        f"message_id IN ({placeholders}) AND operation LIKE 'fact:%')) LIMIT 1",
        [str(row['id'])] + params + ids + ids,
    ).fetchone()
    if blocked:
        raise DialogueError('action_already_done', '这条对话里已经有确认执行的动作，不能编辑或回退', 409)


def _rewind_thread(conn, *, thread_id, message_id, payload, idempotency_key=None,
                   operation, actor=''):
    """Shared implementation for editing, rolling back and retrying a message.

    Only open, non-customer threads are rewritable, and only while waiting on a
    human: rewriting while sela is mid-run would let a stale answer land on the
    new context.  Removed messages are deleted; existing receipts stay as the
    audit trail and protect consumed confirmations / recorded facts.
    """
    seen = _seen_revision(payload.get('seen_revision'), required=True)
    text = _text(payload.get('text'), field='text') if operation == 'edit' else None
    hash_payload = {'op': operation, 'thread_id': thread_id, 'message_id': message_id,
                    'seen_revision': seen}
    if text is not None:
        hash_payload['text'] = text
    request_hash = _hash(hash_payload)
    row = _thread_row(conn, thread_id, for_update=is_postgres())
    replay = _receipt_replay(conn, operation, idempotency_key, request_hash)
    if replay is not None:
        return replay
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    if row['status'] == 'closed':
        raise DialogueError('thread_closed', '对话已关闭', 409)
    if is_customer_dialogue(conn, row):
        raise DialogueError('customer_restricted', '客户对话不支持编辑或回退', 409)
    if seen != int(row['revision']):
        raise DialogueError('thread_changed', '对话已被更新', 409, {
            'current_revision': int(row['revision']),
            'current_awaiting': row['awaiting'],
        })
    if row['awaiting'] == 'sela':
        raise DialogueError('sela_working', '助手还在处理，等它回完再改', 409, {
            'current_revision': int(row['revision']),
            'current_awaiting': row['awaiting'],
        })
    target = _message_row(conn, message_id)
    if not target or str(target['thread_id']) != str(thread_id):
        raise DialogueError('not_found', '消息不存在', 404)
    ordered = _messages(conn, thread_id, row=row)
    target_seq = int(target['seq'])
    delete_from = None
    if operation == 'edit':
        if target['role'] != 'human':
            raise DialogueError('invalid_request', '只能编辑你发出的消息')
        removed = [item for item in ordered if int(item['seq']) > target_seq]
        affected = [target['id']] + [item['id'] for item in removed]
        if removed:
            delete_from = target_seq + 1
    elif operation == 'retry':
        if target['role'] != 'sela':
            raise DialogueError('invalid_request', '只能重试助手的回复')
        if not ordered or int(ordered[-1]['seq']) != target_seq:
            raise DialogueError('invalid_request', '只能重试最后一条回复')
        removed = [item for item in ordered if int(item['seq']) >= target_seq]
        if not any(item['role'] == 'human' for item in ordered if int(item['seq']) < target_seq):
            raise DialogueError('invalid_request', '前面没有可以重试的消息')
        affected = [item['id'] for item in removed]
        if removed:
            delete_from = target_seq
    else:
        if target['role'] not in ('human', 'sela'):
            raise DialogueError('invalid_request', '这条消息不能回退')
        removed = [item for item in ordered if int(item['seq']) >= target_seq]
        kept = [item for item in ordered if int(item['seq']) < target_seq]
        if not kept:
            raise DialogueError('invalid_request', '第一条消息不能回退，可以直接编辑')
        affected = [item['id'] for item in removed]
        if removed:
            delete_from = target_seq
    _rewind_receipt_guard(conn, row, affected)
    now = _now()
    if delete_from is not None:
        conn.execute(
            f'DELETE FROM {_t("inbox_messages")} WHERE thread_id=? AND seq>=?',
            [thread_id, delete_from],
        )
    message = None
    if operation == 'edit':
        hints = _load(target.get('hints'), None)
        hints = dict(hints) if isinstance(hints, dict) else {}
        hints['edited_at'] = now
        if is_postgres():
            conn.execute(
                f'UPDATE {_t("inbox_messages")} SET text=?, hints=?::jsonb WHERE id=?',
                [text, _dump(hints), target['id']],
            )
        else:
            conn.execute(
                f'UPDATE {_t("inbox_messages")} SET text=?, hints=? WHERE id=?',
                [text, _dump(hints), target['id']],
            )
        if is_note_subject(row.get('subject')) and target_seq == 1:
            last = conn.execute(
                f'SELECT COALESCE(MAX(seq), 0) FROM {_t("inbox_messages")} WHERE thread_id=?',
                [thread_id],
            ).fetchone()
            # Only the edited opening message is left, so the thread title follows it.
            if int(_scalar(last) or 0) <= target_seq:
                title = _note_title(text)
                conn.execute(
                    f'UPDATE {_t("inbox_threads")} SET title=? WHERE id=?',
                    [title, thread_id],
                )
        message = _msg_dict(_message_row(conn, target['id']))
        awaiting = 'sela'
    elif operation == 'retry':
        awaiting = 'sela'
    else:
        kept = [item for item in ordered if int(item['seq']) < target_seq]
        awaiting = 'sela' if kept and kept[-1]['role'] == 'human' else 'human'
    revision = _next_seq(conn, thread_id)
    _touch_thread(conn, thread_id, revision=revision, awaiting=awaiting, updated_at=now)
    body = {'success': True, 'removed': len(removed), 'awaiting': awaiting,
            'thread': _thread_dict(conn, _thread_row(conn, thread_id)),
            'undo_token': None}
    if message is not None:
        body['message'] = message
    _receipt_write(conn, thread_id=thread_id, operation=operation, key=idempotency_key,
                   request_hash=request_hash, response=body, message_id=target['id'])
    return body


def edit_human_message(conn, *, thread_id, message_id, payload, idempotency_key=None, actor=''):
    """Edit one of the human's messages; anything after it is rolled back and sela is re-asked."""
    return _rewind_thread(conn, thread_id=thread_id, message_id=message_id, payload=payload,
                          idempotency_key=idempotency_key, operation='edit', actor=actor)


def rollback_thread(conn, *, thread_id, message_id, payload, idempotency_key=None, actor=''):
    """Remove this message and everything after it; the remaining tail decides who answers."""
    return _rewind_thread(conn, thread_id=thread_id, message_id=message_id, payload=payload,
                          idempotency_key=idempotency_key, operation='rollback', actor=actor)


def retry_message(conn, *, thread_id, message_id, payload, idempotency_key=None, actor=''):
    """Drop the assistant's last reply and queue the thread for another answer."""
    return _rewind_thread(conn, thread_id=thread_id, message_id=message_id, payload=payload,
                          idempotency_key=idempotency_key, operation='retry', actor=actor)


def thread_attachment_ids(conn, *, thread_id):
    """Every ``file_object_id`` attached to a message of this thread (scoped)."""
    if not _thread_row(conn, thread_id):
        raise DialogueError('not_found', '对话不存在', 404)
    ids = []
    for message in _messages(conn, thread_id):
        for item in _load(message.get('attachments'), []) or []:
            file_id = str((item or {}).get('file_object_id') or '')
            if file_id and file_id not in ids:
                ids.append(file_id)
    return ids


# ---------------------------------------------------------------------------
# Live progress: the one-line "what sela is doing now" (temporary, not a record)
# ---------------------------------------------------------------------------

PROGRESS_TTL_SECONDS = 30
PROGRESS_MAX_TEXT = 80
PROGRESS_MAX_MARKS = 4
PROGRESS_MAX_MARK = 80
PROGRESS_MAX_RUN_ID = 80
_CONTROL = re.compile(r'[\x00-\x1f\x7f\u2028\u2029\s]+')


def _clean_line(value, limit):
    if not isinstance(value, str):
        return ''
    return _CONTROL.sub(' ', value).strip()[:limit].strip()


def clear_progress(conn, thread_id):
    conn.execute(f'DELETE FROM {_t("inbox_thread_progress")} WHERE thread_id=?', (thread_id,))


def set_progress(conn, *, thread_id, payload):
    """Store or clear the live progress line.  Never touches revision or messages."""
    row = _thread_row(conn, thread_id)
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    run_id = _clean_line(payload.get('run_id'), PROGRESS_MAX_RUN_ID)
    if payload.get('clear') is True:
        clear_progress(conn, thread_id)
        return {'success': True, 'stored': False}
    if row['status'] != 'open' or row['awaiting'] != 'sela':
        clear_progress(conn, thread_id)
        return {'success': True, 'stored': False}
    text = _clean_line(payload.get('text'), PROGRESS_MAX_TEXT)
    if not text:
        raise DialogueError('invalid_request', 'text 不能为空')
    raw_marks = payload.get('marks')
    if raw_marks is None:
        raw_marks = []
    if not isinstance(raw_marks, list):
        raise DialogueError('invalid_request', 'marks 必须是列表')
    marks = []
    for item in raw_marks:
        mark = _clean_line(item, PROGRESS_MAX_MARK)
        if mark and mark not in marks:
            marks.append(mark)
        if len(marks) >= PROGRESS_MAX_MARKS:
            break
    seq = payload.get('seq')
    if isinstance(seq, bool) or not isinstance(seq, int) or seq < 0:
        raise DialogueError('invalid_request', 'seq 必须是非负整数')
    current = conn.execute(
        f'SELECT run_id, seq FROM {_t("inbox_thread_progress")} WHERE thread_id=?',
        (thread_id,),
    ).fetchone()
    current = _row_dict(current) if current else None
    if current and current['run_id'] == run_id and seq < int(current['seq']):
        return {'success': True, 'stored': False}
    now = _now()
    marks_json = _dump(marks)
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("inbox_thread_progress")} (thread_id, run_id, seq, text, marks, at) '
            'VALUES (?, ?, ?, ?, ?::jsonb, ?) '
            'ON CONFLICT (thread_id) DO UPDATE SET run_id=EXCLUDED.run_id, seq=EXCLUDED.seq, '
            'text=EXCLUDED.text, marks=EXCLUDED.marks, at=EXCLUDED.at',
            (thread_id, run_id, seq, text, marks_json, now),
        )
    else:
        conn.execute(
            'INSERT INTO inbox_thread_progress (thread_id, run_id, seq, text, marks, at) '
            'VALUES (?, ?, ?, ?, ?, ?) '
            'ON CONFLICT (thread_id) DO UPDATE SET run_id=excluded.run_id, seq=excluded.seq, '
            'text=excluded.text, marks=excluded.marks, at=excluded.at',
            (thread_id, run_id, seq, text, marks_json, now),
        )
    return {'success': True, 'stored': True}


def attach_progress(conn, threads):
    """Add ``progress`` to thread dicts (human read routes only).

    Only a still-open thread waiting for sela, with a line younger than the TTL,
    shows one; everything else gets ``None``.
    """
    items = [t for t in threads if t]
    for thread in items:
        thread['progress'] = None
    ids = [t['id'] for t in items if t.get('status') == 'open' and t.get('awaiting') == 'sela']
    if not ids:
        return
    where, params = _scope('th')
    rows = conn.execute(
        f'SELECT p.thread_id, p.text, p.marks, p.at FROM {_t("inbox_thread_progress")} p '
        f'JOIN {_t("inbox_threads")} th ON th.id=p.thread_id '
        f'WHERE {where} AND p.thread_id IN (' + ','.join('?' * len(ids)) + ')',
        params + ids,
    ).fetchall()
    by_id = {t['id']: t for t in items}
    cutoff = _utcnow().timestamp() - PROGRESS_TTL_SECONDS
    for row in rows:
        data = _row_dict(row)
        at = _ts_val(data.get('at'))
        if not at or _parse_ts(at).timestamp() < cutoff:
            continue
        marks = _load(data.get('marks'), [])
        by_id[str(data['thread_id'])]['progress'] = {
            'text': data['text'],
            'marks': marks if isinstance(marks, list) else [],
            'at': at,
        }


def get_thread_brief(conn, *, thread_id):
    """Cheap poll body: state + live progress only (no messages)."""
    row = _thread_row(conn, thread_id)
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    thread = {
        'id': str(row['id']), 'status': row['status'], 'awaiting': row['awaiting'],
        'revision': int(row['revision']), 'updated_at': _ts_val(row.get('updated_at')),
    }
    attach_progress(conn, [thread])
    return {'success': True, 'thread': thread}


def get_thread(conn, *, thread_id):
    row = _thread_row(conn, thread_id)
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    return {'success': True, 'thread': _thread_dict(conn, row)}


def _counts(conn):
    where, params = _scope()

    def count(extra):
        row = conn.execute(
            f'SELECT COUNT(*) FROM {_t("inbox_threads")} WHERE {where} AND {extra}',
            params,
        ).fetchone()
        return int(_scalar(row))

    return {
        'awaiting_human': count("status='open' AND awaiting='human'"),
        'awaiting_sela': count("status='open' AND awaiting='sela'"),
        'open': count("status='open'"),
    }


def _like_term(value):
    """Escape ``%``/``_``/``\\`` so a search term matches literally (case-folded)."""
    text = str(value).strip().lower()
    text = text.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
    return '%' + text + '%'


def unarchive_thread(conn, *, thread_id, payload, idempotency_key=None, actor=''):
    """Put an archived conversation back in the queue (undo archive / 取消归档).

    Only the thread state changes: no message is written, so the history stays
    exactly as it was.  The conversation returns waiting for the human, which is
    where an undo is expected to land.
    """
    seen = _seen_revision(payload.get('seen_revision'), required=False)
    request_hash = _hash({'op': 'unarchive', 'thread_id': thread_id, 'seen_revision': seen})
    row = _thread_row(conn, thread_id, for_update=is_postgres())
    replay = _receipt_replay(conn, 'unarchive', idempotency_key, request_hash)
    if replay is not None:
        return replay
    if not row:
        raise DialogueError('not_found', '对话不存在', 404)
    reopened = False
    if row['status'] == 'closed':
        if seen is not None and seen != int(row['revision']):
            raise DialogueError('thread_changed', '对话已被更新', 409, {
                'current_revision': int(row['revision']),
                'current_awaiting': row['awaiting'],
            })
        subject = row.get('subject')
        if subject:
            _lock_subject(conn, subject)
            open_row = _find_open_thread_by_subject(conn, subject)
            if open_row and str(open_row['id']) != str(thread_id):
                raise DialogueError('subject_open', '这家已经有一条没归档的对话，去那条接着说',
                                    409, {'thread_id': str(open_row['id'])})
        now = _now()
        summary = (row.get('closed_summary') or '').strip()
        last = _last_message(conn, thread_id)
        revision = int(row['revision'])
        if (row.get('closed_by') != 'human' and summary
                and not (last and last.get('role') == 'sela'
                         and (last.get('text') or '').strip() == summary)):
            seq = _next_seq(conn, thread_id)
            _insert_message(conn, thread_id=thread_id, seq=seq,
                            role='sela', text=summary, actor='sela', created_at=now)
            revision = seq
        clear_progress(conn, thread_id)
        conn.execute(
            f'UPDATE {_t("inbox_threads")} SET status=\'open\', awaiting=\'human\', '
            'closed_at=NULL, closed_by=NULL, closed_summary=NULL, revision=?, updated_at=? WHERE id=?',
            (revision, now, thread_id),
        )
        row = _thread_row(conn, thread_id)
        reopened = True
    body = {'success': True, 'reopened': reopened, 'thread': _thread_dict(conn, row)}
    _receipt_write(conn, thread_id=thread_id, operation='unarchive', key=idempotency_key,
                   request_hash=request_hash, response=body)
    return body


def list_threads(conn, *, awaiting=None, status='open', subject=None,
                 updated_after=None, limit=50, cursor=None,
                 q=None, extra_subjects=None, prioritize_open=False):
    if awaiting not in (None, 'human', 'sela', 'none'):
        raise DialogueError('invalid_request', 'awaiting 无效')
    if status not in ('open', 'closed', 'all'):
        raise DialogueError('invalid_request', 'status 无效')
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        raise DialogueError('invalid_request', 'limit 无效')
    limit = max(1, min(limit, 200))
    where, params = _scope('th')
    if status in ('open', 'closed'):
        where += ' AND status=?'
        params.append(status)
    if awaiting:
        where += ' AND awaiting=?'
        params.append(awaiting)
    if subject:
        where += ' AND subject=?'
        params.append(subject)
    if updated_after:
        try:
            datetime.fromisoformat(str(updated_after).replace('Z', '+00:00'))
        except ValueError:
            raise DialogueError('invalid_request', 'updated_after 需要 ISO 时间，例如 2026-10-01T00:00:00Z')
        where += ' AND updated_at>=?'
        params.append(updated_after)
    if q is not None and not isinstance(q, str):
        raise DialogueError('invalid_request', 'q 无效')
    query = (q or '').strip()
    if len(query) > 200:
        raise DialogueError('invalid_request', 'q 过长')
    if query:
        pattern = _like_term(query)
        condition = (
            '(LOWER(COALESCE(th.title, \'\')) LIKE ? ESCAPE \'\\\''
            ' OR LOWER(COALESCE(th.closed_summary, \'\')) LIKE ? ESCAPE \'\\\''
            f' OR EXISTS (SELECT 1 FROM {_t("inbox_messages")} m'
            ' WHERE m.thread_id=th.id'
            ' AND LOWER(COALESCE(m.text, \'\')) LIKE ? ESCAPE \'\\\'))'
        )
        params.extend([pattern, pattern, pattern])
        subject_hits = [str(item) for item in (extra_subjects or ()) if item][:1000]
        if subject_hits:
            condition = ('(' + condition + ' OR th.subject IN (' +
                         ','.join('?' * len(subject_hits)) + '))')
            params.extend(subject_hits)
        where += ' AND ' + condition
    if awaiting == 'sela':
        order_sql = 'th.updated_at ASC, th.id ASC'
    elif prioritize_open:
        order_sql = (
            "CASE WHEN th.status='open' AND th.awaiting='human' THEN 0 "
            "WHEN th.status='open' THEN 1 ELSE 2 END, "
            'th.updated_at DESC, th.id DESC'
        )
    else:
        order_sql = 'th.updated_at DESC, th.id DESC'
    offset = 0
    if cursor:
        try:
            offset = int(base64.urlsafe_b64decode(cursor.encode('utf-8')).decode('utf-8'))
        except Exception:
            raise DialogueError('invalid_request', 'cursor 无效')
    rows = conn.execute(
        f'SELECT th.* FROM {_t("inbox_threads")} th WHERE {where} '
        f'ORDER BY {order_sql} LIMIT ? OFFSET ?',
        params + [limit + 1, offset],
    ).fetchall()
    rows = [_row_dict(row) for row in rows]
    has_more = len(rows) > limit
    rows = rows[:limit]
    next_cursor = None
    if has_more:
        next_cursor = base64.urlsafe_b64encode(
            str(offset + limit).encode('utf-8')).decode('utf-8')
    return {
        'success': True,
        'threads': [_summary_dict(conn, row) for row in rows],
        'next_cursor': next_cursor,
        'counts': _counts(conn),
    }


def observability(conn):
    counts = _counts(conn)
    where, params = _scope()
    oldest = None
    row = conn.execute(
        f'SELECT MIN(updated_at) FROM {_t("inbox_threads")} '
        f"WHERE {where} AND status='open' AND awaiting='sela'",
        params,
    ).fetchone()
    if row and _scalar(row) is not None:
        delta = _utcnow() - _parse_ts(_ts_val(_scalar(row)))
        oldest = max(0, int(delta.total_seconds()))
    if is_postgres():
        day_condition = "day >= (CURRENT_DATE - INTERVAL '30 days')::date"
    else:
        day_condition = "day >= date('now', '-30 days')"
    hits = conn.execute(
        f'SELECT route, SUM(hits) FROM {_t("inbox_legacy_route_hits")} '
        f'WHERE {where} AND {day_condition} GROUP BY route',
        params,
    ).fetchall()
    legacy = {}
    for item in hits:
        values = _row_dict(item)
        keys = list(values.keys())
        legacy[str(values[keys[0]])] = int(values[keys[1]] or 0)
    return {
        'waiting_human': counts['awaiting_human'],
        'waiting_sela': counts['awaiting_sela'],
        'oldest_wait_seconds': oldest,
        'last_poll_at': None,
        'last_ok_at': None,
        'last_poll_error': None,
        'waiting_session': None,
        'blocked_reason': None,
        'last_agent_run': None,
        'legacy_route_hits_30d': legacy,
    }


# ---------------------------------------------------------------------------
# Idempotency-free helpers
# ---------------------------------------------------------------------------

def record_legacy_hit(conn, route):
    """Best-effort legacy-route counter; never breaks the legacy route itself."""
    try:
        conn.execute('SAVEPOINT legacy_hit')
        if is_postgres():
            conn.execute(
                f'INSERT INTO {_t("inbox_legacy_route_hits")} '
                '(organization_id, legacy_user_id, route, day, hits) '
                'VALUES (trosa.compat_org_id(), trosa.compat_current_user(), ?, CURRENT_DATE, 1) '
                'ON CONFLICT (organization_id, legacy_user_id, route, day) '
                'DO UPDATE SET hits = trosa.inbox_legacy_route_hits.hits + 1',
                (route,),
            )
        else:
            conn.execute(
                'INSERT INTO inbox_legacy_route_hits '
                '(organization_id, legacy_user_id, route, day, hits) '
                "VALUES (?, ?, ?, date('now'), 1) "
                'ON CONFLICT (organization_id, legacy_user_id, route, day) '
                'DO UPDATE SET hits = hits + 1',
                (ORG_ID, scope_user(), route),
            )
        conn.execute('RELEASE SAVEPOINT legacy_hit')
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT legacy_hit')
            conn.execute('RELEASE SAVEPOINT legacy_hit')
        except Exception:
            pass


def resolve_legacy_thread_id(conn, legacy_id):
    where, params = _scope()
    row = conn.execute(
        f'SELECT target_id FROM {_t("legacy_row_refs")} '
        f"WHERE table_name='inbox_items' AND legacy_id=? AND {where}",
        [legacy_id] + params,
    ).fetchone()
    return str(_scalar(row)) if row else None


def _ensure_legacy_ref(conn, thread_id, legacy_id):
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("legacy_row_refs")} '
            '(organization_id, legacy_user_id, table_name, legacy_id, target_id, created_at) '
            "VALUES (trosa.compat_org_id(), trosa.compat_current_user(), 'inbox_items', ?, ?, ?) "
            'ON CONFLICT (organization_id, legacy_user_id, table_name, legacy_id) DO NOTHING',
            (legacy_id, thread_id, _now()),
        )
    else:
        conn.execute(
            'INSERT OR IGNORE INTO legacy_row_refs '
            '(organization_id, legacy_user_id, table_name, legacy_id, target_id, created_at) '
            "VALUES (?, ?, 'inbox_items', ?, ?, ?)",
            (ORG_ID, scope_user(), legacy_id, thread_id, _now()),
        )


def ensure_thread_for_legacy_item(conn, *, legacy_id, title, content, subject=None,
                                  refs=None, hints=None, created_at=None):
    """Materialise an open legacy request as a thread (on-demand migration).

    Reuses the legacy row's canonical uuid when the identifier adapter knows it.
    """
    thread_id = resolve_legacy_thread_id(conn, legacy_id)
    if thread_id and _thread_row(conn, thread_id):
        return thread_id
    if not thread_id:
        thread_id = _deterministic_uuid('inbox:' + scope_user() + ':' + str(legacy_id))
    if _thread_row(conn, thread_id) is None:
        now = created_at or _now()
        _insert_thread(conn, thread_id=thread_id, subject=subject,
                       title=title or f'历史请求 {legacy_id}', now=now,
                       awaiting='human', revision=1, opened_at=now, updated_at=now)
        _insert_message(conn, thread_id=thread_id, seq=1, role='sela',
                        text=content or title or f'历史请求 {legacy_id}',
                        actor='sela', refs=refs or [], hints=hints,
                        awaiting_after='human', created_at=now)
    _ensure_legacy_ref(conn, thread_id, legacy_id)
    return thread_id


def dual_write_legacy_answer(conn, *, legacy_id, title, content, human_text,
                             subject=None, refs=None, hints=None, created_at=None):
    """Mirror a legacy human answer into its thread and push awaiting to sela."""
    thread_id = ensure_thread_for_legacy_item(
        conn, legacy_id=legacy_id, title=title, content=content,
        subject=subject, refs=refs, hints=hints, created_at=created_at,
    )
    row = _thread_row(conn, thread_id)
    if not row or row['status'] == 'closed':
        return thread_id
    seq = _next_seq(conn, thread_id)
    now = _now()
    _insert_message(conn, thread_id=thread_id, seq=seq, role='human',
                    text=human_text, awaiting_after='sela', created_at=now)
    _touch_thread(conn, thread_id, revision=seq, awaiting='sela', updated_at=now)
    return thread_id


# ---------------------------------------------------------------------------
# Irreversible action framework (§4.4)
# ---------------------------------------------------------------------------

def irreversible_action(conn, *, thread_id, action, arguments,
                        proposal_message_id, confirmed_by_message_id,
                        handler, idempotency_key=None, actor='sela'):
    """Run an irreversible action gated by a human confirmation message.

    ``handler(conn, arguments, now)`` performs the business write inside the same
    transaction.  Any guardrail failure raises ``confirmation_required``; the
    "confirmation consumed once" claim is arbitrated atomically by the partial
    unique index ``inbox_receipts_consumed_idx``.
    """
    if action not in IRREVERSIBLE_ACTIONS:
        raise DialogueError('invalid_request', '未知的不可逆动作')
    if not isinstance(arguments, dict):
        raise DialogueError('invalid_request', 'arguments 必须是对象')
    if not proposal_message_id or not confirmed_by_message_id:
        raise DialogueError('confirmation_required', '缺少确认消息', 409,
                            {'reason': 'missing_confirmation_ids'})
    operation = 'irreversible:' + action
    if not idempotency_key:
        idempotency_key = 'auto:' + uuid.uuid4().hex
    request_hash = _hash({
        'op': operation, 'thread_id': thread_id, 'action': action,
        'arguments': arguments, 'proposal_message_id': proposal_message_id,
        'confirmed_by_message_id': confirmed_by_message_id,
    })
    replay = _receipt_replay(conn, operation, idempotency_key, request_hash)
    if replay is not None:
        return replay
    locked = _lock_thread(conn, thread_id)
    if not locked:
        raise DialogueError('not_found', '对话不存在', 404)
    if is_customer_dialogue(conn, locked):
        raise DialogueError('customer_restricted', '客户对话不允许直接执行业务动作', 409)
    proposal = _message_row(conn, proposal_message_id)
    if (not proposal or str(proposal['thread_id']) != str(thread_id)
            or proposal['role'] != 'sela'):
        raise DialogueError('confirmation_required', '提议消息无效', 409,
                            {'reason': 'proposal_message_invalid'})
    confirmation = _message_row(conn, confirmed_by_message_id)
    if (not confirmation or str(confirmation['thread_id']) != str(thread_id)
            or confirmation['role'] != 'human'):
        raise DialogueError('confirmation_required', '确认消息无效', 409,
                            {'reason': 'confirmation_message_invalid'})
    if int(confirmation['seq']) <= int(proposal['seq']):
        raise DialogueError('confirmation_required', '确认必须晚于提议', 409,
                            {'reason': 'confirmation_not_later_than_proposal'})
    if _confirmation_consumed(conn, confirmed_by_message_id):
        raise DialogueError('confirmation_required', '确认消息已被使用', 409,
                            {'reason': 'already_consumed'})
    now = _now()
    result = handler(conn, arguments, now) if handler is not None else {}
    body = {
        'success': True,
        'action': action,
        'thread': _thread_dict(conn, _thread_row(conn, thread_id)),
        'result': result,
    }
    try:
        _receipt_write(conn, thread_id=thread_id, operation=operation,
                       key=idempotency_key, request_hash=request_hash, response=body,
                       message_id=confirmed_by_message_id,
                       consumed_message_id=confirmed_by_message_id)
    except Exception as exc:
        if _is_consumed_conflict(exc):
            raise DialogueError('confirmation_required', '确认消息已被使用', 409,
                                {'reason': 'already_consumed'})
        raise
    return body


def _digits(text):
    return ''.join(ch for ch in str(text or '') if ch.isdigit())


def record_fact(conn, *, thread_id, fact, arguments, source_message_id, handler,
                needles=(), digit_needles=(), idempotency_key=None, actor='sela'):
    """Record a fact the human supplied in this thread (contract §4.4B, reversible).

    No confirmation is consumed (one human message can carry several facts), but
    the cited message must be a ``role=human`` message of this thread, and every
    value that must come from the human appears **verbatim** in it (case-insensitive;
    phone numbers compare as digit strings).  ``note`` carries the agent's own
    words, so it only needs the human source message.
    """
    if fact not in FACT_KINDS:
        raise DialogueError('invalid_request', '未知的事实类型')
    if not isinstance(arguments, dict):
        raise DialogueError('invalid_request', 'arguments 必须是对象')
    if not source_message_id:
        raise DialogueError('invalid_request', '缺少 source_message_id')
    operation = 'fact:' + fact
    if not idempotency_key:
        idempotency_key = 'auto:' + uuid.uuid4().hex
    request_hash = _hash({'op': operation, 'thread_id': thread_id, 'fact': fact,
                          'arguments': arguments, 'source_message_id': source_message_id})
    replay = _receipt_replay(conn, operation, idempotency_key, request_hash)
    if replay is not None:
        return replay
    locked = _lock_thread(conn, thread_id)
    if not locked:
        raise DialogueError('not_found', '对话不存在', 404)
    if is_customer_dialogue(conn, locked):
        raise DialogueError('customer_restricted', '客户对话不允许直接改写客户资料', 409)
    source = _message_row(conn, source_message_id)
    if not source or str(source['thread_id']) != str(thread_id) or source['role'] != 'human':
        raise DialogueError('provenance_mismatch', '来源消息必须是这个对话里人写的消息', 409,
                            {'reason': 'source_message_invalid'})
    text = str(source.get('text') or '')
    # A value sela proposed and the human then agreed to ("可以用这个邮箱") is human-supplied:
    # the human read it and answered it.  Only the sela message immediately before the human's
    # message counts, so an old or unrelated proposal can never vouch for a value.
    previous = conn.execute(
        f'SELECT * FROM {_t("inbox_messages")} WHERE thread_id=? AND seq<? ORDER BY seq DESC LIMIT 1',
        [thread_id, source['seq']],
    ).fetchone()
    previous = _row_dict(previous)
    if previous and previous.get('role') == 'sela':
        text = text + '\n' + str(previous.get('text') or '')
    lowered = text.lower()
    for needle in needles:
        if str(needle or '').strip().lower() not in lowered:
            raise DialogueError('provenance_mismatch', '这个值没有出现在你引用的那条消息里', 409,
                                {'reason': 'value_not_in_message'})
    for number in digit_needles:
        wanted = _digits(number)
        if not wanted or wanted not in _digits(text):
            raise DialogueError('provenance_mismatch', '这个号码没有出现在你引用的那条消息里', 409,
                                {'reason': 'value_not_in_message'})
    now = _now()
    result = handler(conn, arguments, now) if handler is not None else {}
    body = {'success': True, 'fact': fact, 'thread': _thread_dict(conn, _thread_row(conn, thread_id)),
            'result': result, 'already_present': bool(isinstance(result, dict) and result.get('already_present'))}
    _receipt_write(conn, thread_id=thread_id, operation=operation, key=idempotency_key,
                   request_hash=request_hash, response=body, message_id=source_message_id)
    return body


# ---------------------------------------------------------------------------
# Permanent customer dialogue and its structured state (contract v1.8 §3B)
# ---------------------------------------------------------------------------

CUSTOMER_SUBJECT_RE = re.compile(r'^customer:([1-9][0-9]*)$')
CUSTOMER_SUGGESTION_TYPES = ('memory', 'communication', 'task', 'contact', 'profile')
CUSTOMER_REPLY_TITLE_SUFFIX = '客户回信了'
PROSPECT_SUBJECT_RE = re.compile(r'^prospect:([A-Za-z0-9_-]{1,128})$')


def is_customer_subject(subject):
    return str(subject or '').startswith('customer:')


def is_note_subject(subject):
    return str(subject or '').startswith(NOTE_SUBJECT_PREFIX)


def is_followup_subject(subject):
    return str(subject or '').startswith('followup:')


def customer_id_from_subject(subject):
    match = CUSTOMER_SUBJECT_RE.fullmatch(str(subject or ''))
    return int(match.group(1)) if match else None


def _prospect_source_id(subject):
    match = PROSPECT_SUBJECT_RE.fullmatch(str(subject or ''))
    return match.group(1) if match else None


def _existing_customer_id(conn, customer_id):
    try:
        customer_id = int(customer_id)
    except (TypeError, ValueError):
        return None
    if customer_id < 1:
        return None
    if is_postgres():
        row = conn.execute(
            'SELECT id FROM trosa.customer_records WHERE id=? AND deleted_at IS NULL',
            [customer_id],
        ).fetchone()
    else:
        row = conn.execute(
            'SELECT id FROM customers WHERE id=? AND (is_deleted=0 OR is_deleted IS NULL)',
            [customer_id],
        ).fetchone()
    return customer_id if row is not None else None


def is_customer_reply_thread(subject, title):
    """A Sela "客户回信了" notification thread that maps to one Trosa customer (v2.1)."""
    return (_prospect_source_id(subject) is not None
            and str(title or '').strip().endswith(CUSTOMER_REPLY_TITLE_SUFFIX))


def customer_reply_customer_id(conn, subject, title):
    """The live Trosa customer of a mapped Sela customer-reply thread, or None."""
    source_id = _prospect_source_id(subject)
    if source_id is None or not str(title or '').strip().endswith(CUSTOMER_REPLY_TITLE_SUFFIX):
        return None
    if is_postgres():
        row = conn.execute(
            "SELECT customer_id FROM trosa.agent_prospect_profiles "
            "WHERE organization_id=trosa.compat_org_id() "
            "AND legacy_user_id=trosa.compat_current_user() "
            "AND source='sela' AND source_id=? LIMIT 1",
            [source_id],
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT customer_id FROM agent_prospect_profiles "
            "WHERE legacy_user_id=? AND source='sela' AND source_id=? LIMIT 1",
            [scope_user(), source_id],
        ).fetchone()
    data = _row_dict(row)
    if not data:
        return None
    return _existing_customer_id(conn, data.get('customer_id'))


def thread_customer_id(conn, row):
    """Customer id a dialogue belongs to (fixed customer:<id> or mapped reply thread)."""
    if not row:
        return None
    fixed = customer_id_from_subject(row.get('subject'))
    if fixed is not None:
        return fixed
    return customer_reply_customer_id(conn, row.get('subject'), row.get('title'))


def is_customer_dialogue(conn, row):
    """True for the permanent customer dialogue and mapped customer-reply threads."""
    if not row:
        return False
    if is_customer_subject(row.get('subject')):
        return True
    return customer_reply_customer_id(conn, row.get('subject'), row.get('title')) is not None


def is_customer_thread_identity(subject, title):
    """Cheap, DB-free test for a customer dialogue thread identity."""
    return is_customer_subject(subject) or is_customer_reply_thread(subject, title)


def is_member_dialogue_identity(subject, title):
    """Customer dialogue, human-opened note or daily follow-up thread."""
    return (is_customer_thread_identity(subject, title)
            or is_note_subject(subject) or is_followup_subject(subject))


def _member_reply_at(conn, thread_id, data):
    """Readback is limited to a real reply, never the initial follow-up notice."""
    subject = data.get('subject')
    if data.get('awaiting') == 'sela' or not (is_note_subject(subject) or is_followup_subject(subject)):
        return None
    last = _last_message(conn, thread_id)
    if last and last.get('role') == 'sela' and int(last['seq']) > 1:
        return _ts_val(last.get('created_at'))
    return None


def thread_owner_info(thread_id):
    """Service-only cross-member lookup of a thread's owner and identity.

    The application normally scopes every query to the signed-in member.  Sela's
    service credential has no member header; it names a thread id, so the owner
    must come from the row itself before the request is scoped to that member.
    Returns ``{'owner', 'subject', 'title', 'status', 'awaiting'}`` or ``None``.
    A missing row or the same id found in more than one member database fails
    closed instead of guessing an owner.
    """
    if not _is_uuid(thread_id):
        return None
    thread_id = str(uuid.UUID(str(thread_id)))
    if is_postgres():
        conn = db.get_db()
        try:
            row = conn.execute(
                "SELECT legacy_user_id, subject, title, status, awaiting FROM trosa.inbox_threads "
                "WHERE id=? AND organization_id=trosa.compat_org_id()",
                [thread_id],
            ).fetchone()
            data = _row_dict(row)
            progress_at = reply_at = None
            if data:
                reply_at = _member_reply_at(conn, thread_id, data)
                progress = conn.execute(
                    "SELECT at FROM trosa.inbox_thread_progress WHERE thread_id=?",
                    [thread_id],
                ).fetchone()
                progress_at = _row_dict(progress).get('at') if progress else None
        finally:
            conn.close()
        if not data:
            return None
        return {
            'owner': str(data.get('legacy_user_id') or ''),
            'subject': data.get('subject'),
            'title': data.get('title'),
            'status': data.get('status'),
            'awaiting': data.get('awaiting'),
            'progress_at': progress_at, 'reply_at': reply_at,
        }
    matches = []
    for user in db._known_user_ids():
        path = db.get_user_db_path(user)
        if not path or not os.path.exists(path):
            continue
        conn = sqlite3.connect(path, timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            row = conn.execute(
                "SELECT legacy_user_id, subject, title, status, awaiting FROM inbox_threads "
                "WHERE id=? AND organization_id=?",
                [thread_id, ORG_ID],
            ).fetchone()
            data = _row_dict(row)
            progress_at = reply_at = None
            if data:
                try:
                    reply_at = _member_reply_at(conn, thread_id, data)
                    progress = conn.execute(
                        "SELECT at FROM inbox_thread_progress WHERE thread_id=?",
                        [thread_id],
                    ).fetchone()
                    progress_at = _row_dict(progress).get('at') if progress else None
                except sqlite3.DatabaseError:
                    progress_at = None
        except sqlite3.DatabaseError:
            data = None
            progress_at = None
        finally:
            conn.close()
        if data:
            matches.append({
                'owner': str(data.get('legacy_user_id') or ''),
                'subject': data.get('subject'),
                'title': data.get('title'),
                'status': data.get('status'),
                'awaiting': data.get('awaiting'),
                'progress_at': progress_at, 'reply_at': reply_at,
            })
    return matches[0] if len(matches) == 1 else None


def service_member_ids():
    """Active Trosa usernames whose data Sela may scan for customer threads."""
    ids = []
    for user in list(db.USERS.keys()):
        if user not in ids:
            ids.append(user)
    for user in db._known_user_ids():
        if user not in ids:
            ids.append(user)
    return [user for user in ids if user in db.USERS]


def list_customer_threads_service(*, awaiting=None, status='open', limit=200, members_only=False,
                                  member_threads=False, member_only=False):
    """List member dialogue threads across all active members for Sela.

    Ordinary automation threads stay Hamid-only; each customer thread is read
    under its owner's own scope and tagged with ``owner`` so Sela can route the
    run without inventing a member identity.  ``member_threads`` also returns
    colleagues' ``note:`` and ``followup:`` threads (their own assistant
    conversations), which otherwise never reach Sela's queue; ``member_only``
    returns only those assistant threads so Sela can poll them separately
    without a large customer backlog hiding them.  ``members_only`` filters out
    Hamid before the limit is applied.
    """
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        raise DialogueError('invalid_request', 'limit 无效')
    limit = max(1, min(limit, 200))
    if awaiting not in (None, 'human', 'sela', 'none'):
        raise DialogueError('invalid_request', 'awaiting 无效')
    if status not in ('open', 'closed', 'all'):
        raise DialogueError('invalid_request', 'status 无效')
    original = db.get_current_user()
    customer_rows = []
    member_rows = []
    try:
        for user in service_member_ids():
            if members_only and user == 'hamid':
                continue
            db.set_db_user(user)
            try:
                conn = db.get_db()
                try:
                    body = list_threads(conn, awaiting=awaiting, status=status, limit=limit)
                finally:
                    conn.close()
            except Exception:
                # One member's bad DB row/path must not stop Sela's queue for everyone else.
                continue
            for item in body.get('threads') or []:
                subject = item.get('subject')
                customer = (is_customer_subject(subject)
                            or item.get('customer_dialogue') is True)
                member_extra = ((member_threads or member_only) and awaiting == 'sela'
                                and user != 'hamid'
                                and (is_note_subject(subject) or is_followup_subject(subject)))
                if member_only:
                    if not member_extra:
                        continue
                elif not (customer or member_extra):
                    continue
                enriched = dict(item)
                enriched['owner'] = user
                (customer_rows if customer and not member_only else member_rows).append(enriched)
    finally:
        db.set_db_user(original)
    reverse = awaiting != 'sela'
    customer_rows.sort(key=lambda item: str(item.get('updated_at') or ''), reverse=reverse)
    member_rows.sort(key=lambda item: str(item.get('updated_at') or ''), reverse=reverse)
    if member_only:
        return {'success': True, 'threads': member_rows[:limit], 'member_threads_supported': True}
    if len(customer_rows) >= limit:
        out = customer_rows[:limit]
    else:
        out = customer_rows + member_rows[:limit - len(customer_rows)]
    return {'success': True, 'threads': out, 'member_threads_supported': True}


def customer_dialogue_fields(conn, row):
    """``customer_dialogue``/``customer_id`` annotations for a mapped reply thread.

    Fixed ``customer:<id>`` threads keep their old shape; only Sela reply
    threads that map to a live Trosa customer carry these two fields.
    """
    if not row or is_customer_subject(row.get('subject')):
        return {}
    reply_customer = customer_reply_customer_id(conn, row.get('subject'), row.get('title'))
    if reply_customer is None:
        return {}
    return {'customer_dialogue': True, 'customer_id': int(reply_customer)}


def customer_thread_row(conn, thread_id, *, customer_id=None, for_update=False):
    row = _thread_row(conn, thread_id)
    resolved = thread_customer_id(conn, row)
    if not row or resolved is None:
        return None
    if customer_id is not None and resolved != int(customer_id):
        return None
    if for_update and is_postgres():
        where, params = _scope()
        locked = conn.execute(
            f'SELECT * FROM trosa.inbox_threads WHERE id=? AND {where} FOR UPDATE',
            [thread_id] + params,
        ).fetchone()
        row = _row_dict(locked)
        locked_customer = thread_customer_id(conn, row)
        if not row or locked_customer is None:
            return None
        if customer_id is not None and locked_customer != int(customer_id):
            return None
    return row


def require_customer_thread(conn, thread_id, *, customer_id=None, for_update=False):
    row = customer_thread_row(conn, thread_id, customer_id=customer_id, for_update=for_update)
    if not row:
        raise DialogueError('not_found', '客户对话不存在', 404)
    return row


def open_customer_thread(conn, *, customer_id, title, idempotency_key=None):
    """Create or reopen the one permanent dialogue for a customer.

    The caller must already have verified that the customer belongs to the
    current user.  The partial unique index is the final arbiter under
    concurrent PostgreSQL opens; SQLite callers serialize with BEGIN IMMEDIATE.
    """
    try:
        customer_id = int(customer_id)
    except (TypeError, ValueError):
        raise DialogueError('not_found', '客户不存在', 404)
    if customer_id < 1:
        raise DialogueError('not_found', '客户不存在', 404)
    title = _text(title, field='title', maximum=MAX_TITLE)
    subject = f'customer:{customer_id}'
    request_hash = _hash({'op': 'customer_open', 'customer_id': customer_id, 'title': title})
    replay = _receipt_replay(conn, 'customer_open', idempotency_key, request_hash)
    if replay is not None:
        return replay
    where, params = _scope()
    row = conn.execute(
        f'SELECT * FROM {_t("inbox_threads")} WHERE subject=? AND {where}',
        [subject] + params,
    ).fetchone()
    row = _row_dict(row)
    created = False
    reopened = False
    now = _now()
    if not row:
        thread_id = str(uuid.uuid4())
        if is_postgres():
            conn.execute(
                f'INSERT INTO {_t("inbox_threads")} '
                '(id, subject, title, status, awaiting, revision, opened_at, updated_at) '
                'VALUES (?, ?, ?, \'open\', \'human\', 0, ?, ?) '
                'ON CONFLICT DO NOTHING',
                (thread_id, subject, title, now, now),
            )
        else:
            conn.execute(
                'INSERT OR IGNORE INTO inbox_threads '
                '(id, organization_id, legacy_user_id, subject, title, status, awaiting, '
                ' revision, opened_at, updated_at) VALUES (?, ?, ?, ?, ?, \'open\', \'human\', 0, ?, ?)',
                (thread_id, ORG_ID, scope_user(), subject, title, now, now),
            )
        row = conn.execute(
            f'SELECT * FROM {_t("inbox_threads")} WHERE subject=? AND {where}',
            [subject] + params,
        ).fetchone()
        row = _row_dict(row)
        if not row:
            raise DialogueError('not_found', '客户对话不存在', 404)
        created = str(row['id']) == thread_id
    if row.get('title') != title:
        conn.execute(
            f'UPDATE {_t("inbox_threads")} SET title=?, updated_at=? WHERE id=?',
            (title, now, str(row['id'])),
        )
        row = _thread_row(conn, str(row['id']))
    if row['status'] == 'closed':
        conn.execute(
            f'UPDATE {_t("inbox_threads")} SET status=\'open\', awaiting=\'human\', '
            'closed_at=NULL, closed_by=NULL, closed_summary=NULL, updated_at=? WHERE id=?',
            (now, str(row['id'])),
        )
        row = _thread_row(conn, str(row['id']))
        reopened = True
    body = {'success': True, 'created': created, 'reopened': reopened,
            'thread': _thread_dict(conn, row)}
    _receipt_write(conn, thread_id=str(row['id']), operation='customer_open',
                   key=idempotency_key, request_hash=request_hash, response=body)
    return body


def _suggestion_dict(row):
    data = _row_dict(row)
    if not data:
        return None
    payload = _load(data.get('payload'), {})
    if not isinstance(payload, dict):
        payload = {}
    # 确认时人改过的内容另存在 ``_confirmed`` 里：payload 始终是助手原来提的那份，
    # confirmed_payload 是当初实际存下来的那份，处理过的卡片读后者。
    confirmed_payload = payload.get('_confirmed') if isinstance(payload.get('_confirmed'), dict) else None
    proposal = {key: value for key, value in payload.items() if key != '_confirmed'}
    return {
        'id': str(data['id']), 'thread_id': str(data['thread_id']),
        'customer_id': int(data['customer_id']), 'source_message_id': str(data['source_message_id']),
        'type': data['type'], 'payload': proposal,
        'confirmed_payload': confirmed_payload,
        'status': data['status'], 'created_at': _ts_val(data.get('created_at')),
        'confirmed_at': _ts_val(data.get('confirmed_at')),
    }


def list_customer_suggestions(conn, *, thread_id, customer_id=None, statuses=None):
    require_customer_thread(conn, thread_id, customer_id=customer_id)
    where, params = _scope()
    sql = f'SELECT * FROM {_t("inbox_customer_suggestions")} WHERE thread_id=? AND customer_id=? AND {where}'
    args = [thread_id, customer_id] + params
    if statuses:
        marks = ','.join('?' for _ in statuses)
        sql += f' AND status IN ({marks})'
        args.extend(statuses)
    sql += ' ORDER BY created_at ASC, id ASC'
    return [_suggestion_dict(row) for row in conn.execute(sql, args).fetchall()]


def get_customer_suggestion(conn, *, thread_id, suggestion_id, customer_id=None, for_update=False):
    require_customer_thread(conn, thread_id, customer_id=customer_id)
    if not _is_uuid(suggestion_id):
        return None
    where, params = _scope()
    sql = (f'SELECT * FROM {_t("inbox_customer_suggestions")} '
           f'WHERE id=? AND thread_id=? AND customer_id=? AND {where}')
    if for_update and is_postgres():
        sql += ' FOR UPDATE'
    row = conn.execute(sql, [suggestion_id, thread_id, customer_id] + params).fetchone()
    return _suggestion_dict(row)


_CARD_PROPOSAL_FIELDS = {
    'contact': ('name', 'title', 'email', 'phone', 'whatsapp', 'linkedin',
                'preferred_channel', 'contact_type', 'note', 'contact_id'),
    'profile': ('company', 'country', 'website', 'field', 'industry',
                'company_size', 'annual_revenue', 'profile'),
}


_MAX_TASK_ID = 2 ** 63 - 1


def _normalize_task_id_for_comparison(value):
    """Best-effort task_id normalization for idempotent proposal comparison."""
    if value is None:
        return None
    if isinstance(value, bool):
        # Keep booleans distinguishable from 1/0 in Python equality.
        return ('invalid-task-id', value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if not (text.isascii() and text.isdigit()):
            return value
        number = int(text)
    elif isinstance(value, int):
        number = value
    elif isinstance(value, float) and value.is_integer():
        number = int(value)
    else:
        return value
    return number if 0 < number <= _MAX_TASK_ID else value


def _canonical_suggestion_payload(payload, kind):
    """Canonical payload used for audit hashes: normalize valid task ids only."""
    if kind != 'task' or not isinstance(payload, dict) or 'task_id' not in payload:
        return payload
    value = payload.get('task_id')
    if value is None or (isinstance(value, str) and not value.strip()):
        return {key: item for key, item in payload.items() if key != 'task_id'}
    normalized = _normalize_task_id_for_comparison(value)
    if isinstance(normalized, int) and not isinstance(normalized, bool):
        result = dict(payload)
        result['task_id'] = normalized
        return result
    return payload


def _normalize_task_suggestion_payload(payload):
    """Validate and normalize a task suggestion's ``task_id`` at creation.

    Blank/None means "create a new task" and is stored without the key; any
    other value must be a positive integer (or its digit string) so malformed
    ids fail with a clear 400 instead of being silently ignored until confirm.
    """
    if 'task_id' not in payload:
        return payload
    value = payload.get('task_id')
    if value is None or (isinstance(value, str) and not value.strip()):
        return {key: item for key, item in payload.items() if key != 'task_id'}
    error = DialogueError('invalid_request', '待办编号 task_id 必须是正整数')
    if isinstance(value, bool):
        raise error
    if isinstance(value, str):
        text = value.strip()
        if not (text.isascii() and text.isdigit()):
            raise error
        task_id = int(text)
    elif isinstance(value, int):
        task_id = value
    elif isinstance(value, float) and value.is_integer():
        task_id = int(value)
    else:
        raise error
    if task_id <= 0 or task_id > _MAX_TASK_ID:
        raise error
    normalized = dict(payload)
    normalized['task_id'] = task_id
    return normalized


def _proposal_payload(payload, kind):
    """只比助手提的那几个字段，忽略确认时另存的改后值（``_confirmed``）。

    确认时人改过的内容另存一份，幂等重放同一份建议不该因此判成冲突。
    task 建议沿用原来的整份 payload 比较，只把 task_id 规范成正整数，新旧数据里
    数字和数字字符串都算同一份。
    """
    payload = payload if isinstance(payload, dict) else {}
    proposal = {key: value for key, value in payload.items() if key != '_confirmed'}
    if kind == 'task' and 'task_id' in proposal:
        normalized = _normalize_task_id_for_comparison(proposal.get('task_id'))
        if normalized is None:
            proposal.pop('task_id', None)
        else:
            proposal['task_id'] = normalized
    fields = _CARD_PROPOSAL_FIELDS.get(kind)
    if not fields:
        return proposal
    return {key: proposal.get(key) for key in fields}


def _supersede_pending_task_suggestions(conn, *, thread_id, customer_id,
                                        target_task_id, keep_suggestion_id):
    """Mark older pending task suggestions for the same task as ignored.

    A newer suggestion for the same task supersedes older pending ones so only
    one card can still move the task; the old card then fails with 409 instead
    of moving the task a second time.
    """
    if (not isinstance(target_task_id, int) or isinstance(target_task_id, bool)
            or target_task_id <= 0):
        return []
    where, params = _scope()
    rows = conn.execute(
        f'SELECT id, payload FROM {_t("inbox_customer_suggestions")} '
        f'WHERE thread_id=? AND customer_id=? AND type=\'task\' AND status=\'pending\' '
        f'AND id<>? AND {where}',
        [thread_id, customer_id, keep_suggestion_id] + params,
    ).fetchall()
    superseded = []
    for row in rows:
        data = _row_dict(row)
        if not data:
            continue
        payload = _load(data.get('payload'), {})
        if not isinstance(payload, dict):
            continue
        if _normalize_task_id_for_comparison(payload.get('task_id')) != target_task_id:
            continue
        conn.execute(
            f'UPDATE {_t("inbox_customer_suggestions")} SET status=\'ignored\' '
            f'WHERE id=? AND thread_id=? AND customer_id=? AND status=\'pending\' AND {where}',
            [data['id'], thread_id, customer_id] + params,
        )
        superseded.append(str(data['id']))
    return superseded


def create_customer_suggestions(conn, *, thread_id, customer_id, source_message_id, suggestions):
    require_customer_thread(conn, thread_id, customer_id=customer_id, for_update=True)
    source = _message_row(conn, source_message_id)
    if not source or str(source.get('thread_id')) != str(thread_id) or source.get('role') != 'sela':
        raise DialogueError('provenance_mismatch', '建议必须来自这条对话里的 AI 回复', 409)
    if not isinstance(suggestions, list) or not (1 <= len(suggestions) <= 20):
        raise DialogueError('invalid_request', '建议数量无效')
    where, params = _scope()
    out = []
    for item in suggestions:
        if not isinstance(item, dict):
            raise DialogueError('invalid_request', '建议格式无效')
        kind = item.get('type')
        payload = item.get('payload')
        key = _text(item.get('idempotency_key'), field='idempotency_key', maximum=200)
        if kind not in CUSTOMER_SUGGESTION_TYPES or not isinstance(payload, dict):
            raise DialogueError('invalid_request', '建议类型或内容无效')
        if len(_dump(payload)) > 20000:
            raise DialogueError('invalid_request', '建议内容过长')
        raw_payload = payload
        existing = conn.execute(
            f'SELECT * FROM {_t("inbox_customer_suggestions")} '
            f'WHERE thread_id=? AND customer_id=? AND idempotency_key=? AND {where}',
            [thread_id, customer_id, key] + params,
        ).fetchone()
        existing = _suggestion_dict(existing)
        if existing:
            if (existing['type'] != kind
                    or _proposal_payload(existing['payload'], kind) != _proposal_payload(payload, kind)
                    or existing['source_message_id'] != str(source_message_id)):
                raise DialogueError('idempotency_conflict', '幂等键已用于另一份建议', 409)
            canonical_payload = _canonical_suggestion_payload(raw_payload, kind)
            audit_hash = _hash({'op': 'suggest', 'thread_id': thread_id,
                                'source_message_id': source_message_id,
                                'type': kind, 'payload': canonical_payload})
            try:
                replay = customer_audit_replay(
                    conn, thread_id=thread_id, customer_id=customer_id, operation='suggest',
                    idempotency_key=key, request_hash=audit_hash)
            except DialogueError as error:
                if error.code != 'idempotency_conflict':
                    raise
                # Rows created before task_id normalization hashed their raw payload.
                stored_raw = {
                    field: value for field, value in existing['payload'].items()
                    if field != '_confirmed'
                }
                if stored_raw == canonical_payload:
                    raise
                legacy_hash = _hash({'op': 'suggest', 'thread_id': thread_id,
                                     'source_message_id': source_message_id,
                                     'type': kind, 'payload': stored_raw})
                replay = customer_audit_replay(
                    conn, thread_id=thread_id, customer_id=customer_id, operation='suggest',
                    idempotency_key=key, request_hash=legacy_hash)
            if replay is not None:
                out.append(replay)
                continue
            write_customer_audit(
                conn, thread_id=thread_id, customer_id=customer_id,
                operation='suggest', actor='sela', source_message_id=source_message_id,
                idempotency_key=key, request_hash=audit_hash,
                before=None, after=existing,
            )
            out.append(existing)
            continue
        if kind == 'task':
            payload = _normalize_task_suggestion_payload(payload)
        suggestion_id = str(uuid.uuid4())
        now = _now()
        if is_postgres():
            conn.execute(
                f'INSERT INTO {_t("inbox_customer_suggestions")} '
                '(id, thread_id, customer_id, source_message_id, type, payload, status, '
                ' idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?::jsonb, \'pending\', ?, ?) '
                'ON CONFLICT (thread_id, idempotency_key) DO NOTHING',
                (suggestion_id, thread_id, customer_id, source_message_id, kind,
                 _dump(payload), key, now),
            )
        else:
            conn.execute(
                'INSERT OR IGNORE INTO inbox_customer_suggestions '
                '(id, organization_id, legacy_user_id, thread_id, customer_id, source_message_id, '
                ' type, payload, status, idempotency_key, created_at) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'pending\', ?, ?)',
                (suggestion_id, ORG_ID, scope_user(), thread_id, customer_id,
                 source_message_id, kind, _dump(payload), key, now),
            )
        row = conn.execute(
            f'SELECT * FROM {_t("inbox_customer_suggestions")} '
            f'WHERE thread_id=? AND customer_id=? AND idempotency_key=? AND {where}',
            [thread_id, customer_id, key] + params,
        ).fetchone()
        suggestion = _suggestion_dict(row)
        if not suggestion:
            raise DialogueError('invalid_request', '建议保存失败')
        if (suggestion['type'] != kind
                or _proposal_payload(suggestion['payload'], kind) != _proposal_payload(payload, kind)
                or suggestion['source_message_id'] != str(source_message_id)):
            raise DialogueError('idempotency_conflict', '幂等键已用于另一份建议', 409)
        write_customer_audit(
            conn, thread_id=thread_id, customer_id=customer_id,
            operation='suggest', actor='sela', source_message_id=source_message_id,
            idempotency_key=key,
            request_hash=_hash({'op': 'suggest', 'thread_id': thread_id,
                                'source_message_id': source_message_id,
                                'type': kind, 'payload': payload}),
            before=None, after=suggestion,
        )
        target_task_id = suggestion['payload'].get('task_id') if kind == 'task' else None
        if suggestion['id'] == suggestion_id and target_task_id is not None:
            superseded_ids = set(_supersede_pending_task_suggestions(
                conn, thread_id=thread_id, customer_id=customer_id,
                target_task_id=target_task_id, keep_suggestion_id=suggestion_id,
            ))
            for earlier in out:
                if earlier.get('id') in superseded_ids:
                    earlier['status'] = 'ignored'
        out.append(suggestion)
    return out


def mark_customer_suggestion(conn, *, thread_id, customer_id, suggestion_id,
                             status, actor, idempotency_key, request_hash,
                             before=None, after=None, undo_token=None, payload=None):
    suggestion = get_customer_suggestion(
        conn, thread_id=thread_id, suggestion_id=suggestion_id,
        customer_id=customer_id, for_update=True,
    )
    if not suggestion:
        raise DialogueError('not_found', '建议不存在', 404)
    if suggestion['status'] != 'pending':
        raise DialogueError('suggestion_already_consumed', '建议已经被处理', 409)
    now = _now()
    where, params = _scope()
    # 确认时人可能改过内容。把改后的那份另存一份，这样处理过的卡片显示的是当初实际
    # 存下来的内容；助手原来提的那份留着不动，幂等重放仍按原样比对。
    if payload is not None and payload != suggestion['payload']:
        stored = dict(suggestion['payload'])
        stored['_confirmed'] = payload
        conn.execute(
            f'UPDATE {_t("inbox_customer_suggestions")} SET payload=? '
            f'WHERE id=? AND thread_id=? AND customer_id=? AND status=\'pending\' AND {where}',
            (_dump(stored), suggestion_id, thread_id, customer_id, *params),
        )
    changed = conn.execute(
        f'UPDATE {_t("inbox_customer_suggestions")} '
        'SET status=?, confirmed_at=?, confirmed_by=? '
        f'WHERE id=? AND thread_id=? AND customer_id=? AND status=\'pending\' AND {where}',
        (status, now if status == 'confirmed' else None, actor if status == 'confirmed' else None,
         suggestion_id, thread_id, customer_id, *params),
    ).rowcount
    if not changed:
        raise DialogueError('suggestion_already_consumed', '建议已经被处理', 409)
    write_customer_audit(
        conn, thread_id=thread_id, customer_id=customer_id,
        operation='suggestion:' + ('confirm' if status == 'confirmed' else 'ignore'), actor=actor,
        source_message_id=suggestion['source_message_id'], idempotency_key=idempotency_key,
        request_hash=request_hash, before=before or suggestion,
        after=after or _suggestion_dict(get_customer_suggestion(
            conn, thread_id=thread_id, suggestion_id=suggestion_id, customer_id=customer_id)),
        undo_token=undo_token,
    )
    return _suggestion_dict(get_customer_suggestion(
        conn, thread_id=thread_id, suggestion_id=suggestion_id, customer_id=customer_id))


def _memory_dict(row):
    data = _row_dict(row)
    if not data:
        return None
    return {
        'id': str(data['id']), 'thread_id': str(data['thread_id']),
        'customer_id': int(data['customer_id']), 'content': data['content'],
        'memory_key': data['memory_key'], 'source_message_id': (
            str(data['source_message_id']) if data.get('source_message_id') else None),
        'supersedes_memory_id': (
            str(data['supersedes_memory_id']) if data.get('supersedes_memory_id') else None),
        'active': bool(data['active']), 'created_at': _ts_val(data.get('created_at')),
        'updated_at': _ts_val(data.get('updated_at')),
    }


def list_customer_memories(conn, *, thread_id, customer_id, active_only=True):
    require_customer_thread(conn, thread_id, customer_id=customer_id)
    where, params = _scope()
    sql = f'SELECT * FROM {_t("inbox_customer_memories")} WHERE thread_id=? AND customer_id=? AND {where}'
    args = [thread_id, customer_id] + params
    if active_only:
        # Bound parameter, not a literal: PostgreSQL's column is boolean and
        # rejects `active=1`, while SQLite stores the same flag as 0/1.  A
        # Python bool adapts to both backends.
        sql += ' AND active=?'
        args.append(True)
    sql += ' ORDER BY updated_at DESC, id DESC'
    return [_memory_dict(row) for row in conn.execute(sql, args).fetchall()]


def get_customer_memory(conn, *, thread_id, customer_id, memory_id, for_update=False):
    require_customer_thread(conn, thread_id, customer_id=customer_id)
    if not _is_uuid(memory_id):
        return None
    where, params = _scope()
    sql = (f'SELECT * FROM {_t("inbox_customer_memories")} '
           f'WHERE id=? AND thread_id=? AND customer_id=? AND {where}')
    if for_update and is_postgres():
        sql += ' FOR UPDATE'
    return _memory_dict(conn.execute(sql, [memory_id, thread_id, customer_id] + params).fetchone())


def validate_memory_source(conn, *, thread_id, source_message_id):
    if not source_message_id:
        return
    source = _message_row(conn, source_message_id)
    if not source or str(source.get('thread_id')) != str(thread_id):
        raise DialogueError('provenance_mismatch', '记忆来源不属于当前对话', 409)


def create_customer_memory(conn, *, thread_id, customer_id, content, memory_key,
                           source_message_id=None, supersedes_memory_id=None):
    require_customer_thread(conn, thread_id, customer_id=customer_id, for_update=True)
    content = _text(content, field='content', maximum=4000)
    memory_key = _text(memory_key or ('manual:' + uuid.uuid4().hex),
                       field='memory_key', maximum=200)
    validate_memory_source(conn, thread_id=thread_id, source_message_id=source_message_id)
    where, params = _scope()
    old = None
    if supersedes_memory_id:
        old = get_customer_memory(conn, thread_id=thread_id, customer_id=customer_id,
                                  memory_id=supersedes_memory_id, for_update=True)
        if not old or not old['active']:
            raise DialogueError('not_found', '要覆盖的记忆不存在', 404)
    else:
        where, params = _scope()
        row = conn.execute(
            f'SELECT * FROM {_t("inbox_customer_memories")} '
            f'WHERE customer_id=? AND memory_key=? AND active=? AND {where}',
            [customer_id, memory_key, True] + params,
        ).fetchone()
        old = _memory_dict(row)
    now = _now()
    if old:
        conn.execute(
            f'UPDATE {_t("inbox_customer_memories")} SET active=?, updated_at=? WHERE id=? AND customer_id=? AND {where}',
            (False, now, old['id'], customer_id, *params),
        )
    memory_id = str(uuid.uuid4())
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("inbox_customer_memories")} '
            '(id, thread_id, customer_id, memory_key, content, source_message_id, '
            ' supersedes_memory_id, active, created_at, updated_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, true, ?, ?)',
            (memory_id, thread_id, customer_id, memory_key, content,
             source_message_id, supersedes_memory_id or (old['id'] if old else None), now, now),
        )
    else:
        conn.execute(
            'INSERT INTO inbox_customer_memories '
            '(id, organization_id, legacy_user_id, thread_id, customer_id, memory_key, content, '
            ' source_message_id, supersedes_memory_id, active, created_at, updated_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
            (memory_id, ORG_ID, scope_user(), thread_id, customer_id, memory_key, content,
             source_message_id, supersedes_memory_id or (old['id'] if old else None), now, now),
        )
    return get_customer_memory(conn, thread_id=thread_id, customer_id=customer_id,
                               memory_id=memory_id), old


def update_customer_memory(conn, *, thread_id, customer_id, memory_id, content):
    memory = get_customer_memory(conn, thread_id=thread_id, customer_id=customer_id,
                                 memory_id=memory_id, for_update=True)
    if not memory:
        raise DialogueError('not_found', '记忆不存在', 404)
    content = _text(content, field='content', maximum=4000)
    now = _now()
    where, params = _scope()
    conn.execute(
        f'UPDATE {_t("inbox_customer_memories")} SET content=?, updated_at=? '
        f'WHERE id=? AND thread_id=? AND customer_id=? AND {where}',
        (content, now, memory_id, thread_id, customer_id, *params),
    )
    return get_customer_memory(conn, thread_id=thread_id, customer_id=customer_id,
                               memory_id=memory_id), memory


def deactivate_customer_memory(conn, *, thread_id, customer_id, memory_id):
    memory = get_customer_memory(conn, thread_id=thread_id, customer_id=customer_id,
                                 memory_id=memory_id, for_update=True)
    if not memory:
        raise DialogueError('not_found', '记忆不存在', 404)
    now = _now()
    where, params = _scope()
    conn.execute(
        f'UPDATE {_t("inbox_customer_memories")} SET active=?, updated_at=? '
        f'WHERE id=? AND thread_id=? AND customer_id=? AND {where}',
        (False, now, memory_id, thread_id, customer_id, *params),
    )
    return get_customer_memory(conn, thread_id=thread_id, customer_id=customer_id,
                               memory_id=memory_id), memory


def get_customer_summary(conn, *, thread_id, customer_id):
    require_customer_thread(conn, thread_id, customer_id=customer_id)
    where, params = _scope()
    row = conn.execute(
        f'SELECT * FROM {_t("inbox_customer_summaries")} WHERE thread_id=? AND customer_id=? AND {where}',
        [thread_id, customer_id] + params,
    ).fetchone()
    data = _row_dict(row)
    if not data:
        return None
    return {'summarized_seq': int(data['summarized_seq']), 'summary': data['summary'],
            'updated_at': _ts_val(data.get('updated_at'))}


def update_customer_summary(conn, *, thread_id, customer_id, summarized_seq, summary):
    require_customer_thread(conn, thread_id, customer_id=customer_id, for_update=True)
    current = get_customer_summary(conn, thread_id=thread_id, customer_id=customer_id)
    try:
        summarized_seq = int(summarized_seq)
    except (TypeError, ValueError):
        raise DialogueError('invalid_request', '摘要序号无效')
    summary = _text(summary, field='summary', maximum=12000)
    count_row = conn.execute(
        f'SELECT COUNT(*) AS count FROM {_t("inbox_messages")} '
        "WHERE thread_id=? AND role IN ('human','sela')", [thread_id],
    ).fetchone()
    available = int(_scalar(count_row) or 0)
    if summarized_seq < 1 or summarized_seq > available:
        raise DialogueError('invalid_request', '摘要序号超出当前对话')
    if current and summarized_seq <= int(current['summarized_seq']):
        raise DialogueError('summary_seq_conflict', '摘要只能向前更新', 409)
    now = _now()
    where, params = _scope()
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("inbox_customer_summaries")} '
            '(thread_id, customer_id, summarized_seq, summary, updated_at) '
            'VALUES (?, ?, ?, ?, ?) ON CONFLICT (thread_id) DO UPDATE SET '
            'customer_id=excluded.customer_id, summarized_seq=excluded.summarized_seq, '
            'summary=excluded.summary, updated_at=excluded.updated_at',
            (thread_id, customer_id, summarized_seq, summary, now),
        )
    else:
        conn.execute(
            'INSERT INTO inbox_customer_summaries '
            '(thread_id, organization_id, legacy_user_id, customer_id, summarized_seq, summary, updated_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET '
            'customer_id=excluded.customer_id, summarized_seq=excluded.summarized_seq, '
            'summary=excluded.summary, updated_at=excluded.updated_at',
            (thread_id, ORG_ID, scope_user(), customer_id, summarized_seq, summary, now),
        )
    return get_customer_summary(conn, thread_id=thread_id, customer_id=customer_id), current


def list_customer_drafts(conn, *, thread_id, customer_id=None):
    """Draft cards in a customer thread with confirmation and sent state."""
    require_customer_thread(conn, thread_id, customer_id=customer_id)
    row = _thread_row(conn, thread_id)
    messages = _messages(conn, thread_id, row=row)
    cards = _draft_cards(messages)
    confirmations = {}
    for message in sorted(messages, key=lambda item: int(item.get('seq') or 0)):
        if message.get('role') != 'human':
            continue
        hints = _load(message.get('hints'), None)
        if not isinstance(hints, dict):
            continue
        confirmation = hints.get('draft_confirmation')
        if not isinstance(confirmation, dict):
            continue
        draft_id = str(confirmation.get('draft_id') or '')
        if draft_id and draft_id not in confirmations:
            confirmations[draft_id] = {
                'message_id': str(message.get('id')),
                'confirmed_at': _ts_val(message.get('created_at')),
                'to': str(confirmation.get('to') or ''),
                'subject': str(confirmation.get('subject') or ''),
                'body': str(confirmation.get('body') or ''),
                'attachments': list(confirmation.get('attachments') or []),
                'changed': list(confirmation.get('changed') or []),
            }
    where, params = _scope()
    audit_rows = conn.execute(
        f'SELECT * FROM {_t("inbox_customer_ai_audit")} '
        f"WHERE thread_id=? AND operation='draft_sent' AND {where} ORDER BY created_at ASC, id ASC",
        [thread_id] + params,
    ).fetchall()
    sent = {}
    for raw in audit_rows:
        data = _row_dict(raw)
        after = _load(data.get('after_json'), {}) or {}
        draft_id = str(after.get('draft_id') or '')
        if draft_id:
            sent[draft_id] = after
    out = []
    for draft_id, card in cards.items():
        confirmation = confirmations.get(draft_id)
        final = confirmation or card['fields']
        record = {
            'draft_id': draft_id,
            'status': 'draft',
            'to': final['to'], 'subject': final['subject'], 'body': final['body'],
            'attachments': list(final['attachments']), 'summary': card['summary'],
            'confirmation_message_id': None,
            'confirmed_at': None,
            'edited': False,
            'changed': [],
            'sent_at': None,
            'gmail_message_id': None,
            'timeline_recorded': False,
            'activity_id': None,
            'undo_token': None,
            'follow_up': None,
        }
        if confirmation:
            record.update({
                'status': 'confirmed',
                'confirmation_message_id': confirmation['message_id'],
                'confirmed_at': confirmation['confirmed_at'],
                'edited': bool(confirmation['changed']),
                'changed': confirmation['changed'],
            })
        sent_record = sent.get(draft_id)
        if sent_record and confirmation:
            record.update({
                'status': 'sent',
                'sent_at': sent_record.get('sent_at') or None,
                'gmail_message_id': sent_record.get('gmail_message_id') or None,
                'timeline_recorded': sent_record.get('activity_id') is not None,
                'activity_id': sent_record.get('activity_id'),
                'undo_token': sent_record.get('undo_token'),
            })
        out.append(record)
    return out


def record_draft_sent(conn, *, thread_id, customer_id, idempotency_key, draft_id,
                      confirmed_by_message_id, gmail_message_id, sent_at,
                      activity_id, undo_token):
    """Attach the Gmail receipt of an outbound reply to the draft card it confirmed."""
    if not draft_id or not idempotency_key:
        return
    where, params = _scope()
    existing = conn.execute(
        f'SELECT id FROM {_t("inbox_customer_ai_audit")} '
        f"WHERE thread_id=? AND operation='draft_sent' AND idempotency_key=? AND {where}",
        [thread_id, idempotency_key] + params,
    ).fetchone()
    after = {
        'draft_id': str(draft_id),
        'confirmed_by_message_id': confirmed_by_message_id,
        'gmail_message_id': gmail_message_id,
        'sent_at': sent_at,
        'activity_id': activity_id,
        'undo_token': undo_token,
    }
    if existing:
        return
    write_customer_audit(
        conn, thread_id=thread_id, customer_id=customer_id, operation='draft_sent',
        actor='sela', source_message_id=confirmed_by_message_id,
        idempotency_key=idempotency_key,
        request_hash=_hash({'op': 'draft_sent', 'thread_id': thread_id, **after}),
        before=None, after=after, undo_token=undo_token)


def customer_audit_replay(conn, *, thread_id, customer_id, operation, idempotency_key, request_hash):
    if not idempotency_key:
        return None
    where, params = _scope()
    row = conn.execute(
        f'SELECT request_hash, after_json FROM {_t("inbox_customer_ai_audit")} '
        f'WHERE thread_id=? AND customer_id=? AND operation=? AND idempotency_key=? AND {where}',
        [thread_id, customer_id, operation, idempotency_key] + params,
    ).fetchone()
    data = _row_dict(row)
    if not data:
        return None
    if data.get('request_hash') != request_hash:
        raise DialogueError('idempotency_conflict', '幂等键已用于另一份请求', 409)
    return _load(data.get('after_json'), {})


def write_customer_audit(conn, *, thread_id, customer_id, operation, actor,
                         source_message_id, idempotency_key, request_hash,
                         before=None, after=None, undo_token=None):
    audit_id = str(uuid.uuid4())
    now = _now()
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("inbox_customer_ai_audit")} '
            '(id, thread_id, customer_id, operation, actor, source_message_id, '
            ' idempotency_key, request_hash, before_json, after_json, undo_token, created_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?)',
            (audit_id, thread_id, customer_id, operation, actor, source_message_id,
             idempotency_key, request_hash, _dump(before) if before is not None else None,
             _dump(after) if after is not None else None, undo_token, now),
        )
    else:
        conn.execute(
            'INSERT INTO inbox_customer_ai_audit '
            '(id, organization_id, legacy_user_id, thread_id, customer_id, operation, actor, '
            ' source_message_id, idempotency_key, request_hash, before_json, after_json, undo_token, created_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (audit_id, ORG_ID, scope_user(), thread_id, customer_id, operation, actor,
             source_message_id, idempotency_key, request_hash,
             _dump(before) if before is not None else None,
             _dump(after) if after is not None else None, undo_token, now),
        )
    return audit_id


def set_customer_audit_undo_token(conn, *, thread_id, operation, idempotency_key, undo_token):
    where, params = _scope()
    return conn.execute(
        f'UPDATE {_t("inbox_customer_ai_audit")} SET undo_token=? '
        f'WHERE thread_id=? AND operation=? AND idempotency_key=? AND {where}',
        (undo_token, thread_id, operation, idempotency_key, *params),
    ).rowcount


def rekey_customer_audit(conn, *, thread_id, customer_id, operation, idempotency_key):
    """Preserve an undone audit row while freeing its key for a deliberate retry."""
    where, params = _scope()
    replacement = idempotency_key + ':undone:' + uuid.uuid4().hex
    return conn.execute(
        f'UPDATE {_t("inbox_customer_ai_audit")} SET idempotency_key=? '
        f'WHERE thread_id=? AND customer_id=? AND idempotency_key=? AND {where}',
        (replacement, thread_id, customer_id, idempotency_key, *params),
    ).rowcount


def set_customer_audit_after(conn, *, thread_id, operation, idempotency_key, after):
    where, params = _scope()
    value = _dump(after)
    if is_postgres():
        return conn.execute(
            f'UPDATE {_t("inbox_customer_ai_audit")} SET after_json=?::jsonb '
            f'WHERE thread_id=? AND operation=? AND idempotency_key=? AND {where}',
            (value, thread_id, operation, idempotency_key, *params),
        ).rowcount
    return conn.execute(
        f'UPDATE {_t("inbox_customer_ai_audit")} SET after_json=? '
        f'WHERE thread_id=? AND operation=? AND idempotency_key=? AND {where}',
        (value, thread_id, operation, idempotency_key, *params),
    ).rowcount
