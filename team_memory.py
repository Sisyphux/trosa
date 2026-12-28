"""Customer traits and member habits: the second half of the memory system.

``company_memories`` (see ``company_memories.py``) holds the company line:
rules, prices and strategies confirmed by an administrator.  This module owns
the two other kinds of "remembered" content described in
``docs/team-memory.md``:

* ``customer_traits`` — a fact about a real customer account, shared inside the
  organization with the members who may work that account.  The row is keyed
  by the canonical ``account_id`` so a customer inherited by a colleague
  carries exactly the same traits; the per-member legacy customer id is never
  stored.  One active row per (account, topic).  A correction supersedes the
  old row instead of editing it, so history and undo stay truthful.
* ``member_habits`` — a preference of one member (writing style, tone, a
  temporary "write shorter for this customer").  Strictly private: every read
  path takes the member from the server-side session, never from a request
  parameter, and no product route can read another member's rows.

The module also owns the two supporting tables from migration 0154:

* ``memory_suppressions`` — after a delete, the topic cannot be revived from
  the same source (a delayed retry, an old message, a cached summary).
* ``memory_run_usage`` — per run, which memory of every kind was injected,
  which the model declared it used and what the program verified.

It never commits or rolls back.  Callers open one transaction, call one public
operation and commit, or roll everything back.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
import uuid
from datetime import date, datetime, timedelta, timezone

import db

ORG_ID = '859a998d-1b48-589b-8035-34dc65c01440'
TRAIT_STATUSES = ('active', 'candidate', 'superseded', 'retired', 'rejected')
TRAIT_SOURCES = ('human_statement', 'customer_committed', 'human_correction',
                 'system_observed', 'suggestion_confirmed')
HABIT_TASK_SCOPES = ('any', 'writer', 'reply', 'inbox', 'followup', 'quote')
HABIT_STRENGTHS = ('explicit', 'observed')
HABIT_STATUSES = ('active', 'candidate', 'retired', 'rejected')
MEMORY_KINDS = ('company', 'customer_trait', 'member_habit')
VALIDATION = ('not_checked', 'passed', 'failed', 'unverifiable')
SCOPE_TRAIT = 'customer_trait'
SCOPE_HABIT = 'member_habit'
TRAIT_ID_PREFIX = 'TRAIT'
HABIT_ID_PREFIX = 'HABIT'
MAX_TOPIC_KEY = 80
MAX_TRAIT_CONTENT = 2000
MAX_HABIT_CONTENT = 1000
MAX_STRUCTURED = 20000
MAX_EVIDENCE = 50
# A weak (observed) habit needs this many independent edits before it is used.
OBSERVED_THRESHOLD = 2
# ``structured`` keys a habit may carry.  Only the features needed to honour
# the preference are kept — never the whole private draft.
_HABIT_FEATURES = (
    'max_words', 'min_words', 'avoid_openings', 'prefer_openings', 'tone',
    'avoid_phrases', 'prefer_phrases', 'length_delta', 'no_price', 'greeting_style',
)
_TOPIC_KEY_RE = re.compile(r'^[a-z0-9][a-z0-9_\-]{0,79}$')


class TeamMemoryError(Exception):
    def __init__(self, code, message, status=400, details=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details

    def body(self):
        payload = {'error': self.message, 'code': self.code}
        if self.details is not None:
            payload['details'] = self.details
        return payload


class ValidationError(TeamMemoryError):
    def __init__(self, message, details=None):
        super().__init__('invalid_request', message, 400, details)


class NotFound(TeamMemoryError):
    def __init__(self, message='记忆不存在'):
        super().__init__('not_found', message, 404)


class Conflict(TeamMemoryError):
    def __init__(self, message, details=None):
        super().__init__('memory_conflict', message, 409, details)


class Forbidden(TeamMemoryError):
    def __init__(self, message='没有权限'):
        super().__init__('forbidden', message, 403)


class Unavailable(TeamMemoryError):
    def __init__(self, message='记忆读取失败，已停止'):
        super().__init__('memory_unavailable', message, 503)


# ---------------------------------------------------------------------------
# Backend helpers (same contract as company_memories)
# ---------------------------------------------------------------------------

def is_postgres():
    return db.postgres_mode()


def _t(name):
    return 'trosa.' + name if is_postgres() else name


def _scope(alias=''):
    prefix = (alias + '.') if alias else ''
    if is_postgres():
        return f'{prefix}organization_id=trosa.compat_org_id()', []
    return f'{prefix}organization_id=?', [ORG_ID]


def _json_ph():
    return '?::jsonb' if is_postgres() else '?'


def _ts_ph():
    return '?::timestamptz' if is_postgres() else '?'


def _uuid_ph():
    return '?::uuid' if is_postgres() else '?'


def _now_text():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _today():
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo('Asia/Shanghai')
    except Exception:
        tz = timezone(timedelta(hours=8))
    return datetime.now(tz).date().isoformat()


def _row(row):
    if row is None:
        return None
    try:
        return dict(row)
    except Exception:
        return {}


def _load(value, fallback):
    if value is None:
        return fallback
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, (bytes, bytearray)):
        value = value.decode('utf-8')
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return fallback


def _dump(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)


def _iso(value):
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _text(value, *, field, minimum=1, maximum):
    if not isinstance(value, str):
        raise ValidationError(f'{field} 必须是文字')
    text = value.strip()
    if len(text) < minimum or len(text) > maximum:
        raise ValidationError(f'{field} 长度需要在 {minimum}–{maximum} 字之间')
    return text


def normalize_key(value, *, fallback=''):
    """A stable topic key: lowercase ASCII words joined by ``_``.

    The server derives the key itself when a caller omits it, so a model that
    forgets the key and a caller that supplies it in a different spelling can
    never create two rows for one topic.
    """
    text = unicodedata.normalize('NFKC', str(value or '')).strip().lower()
    if not text:
        return fallback
    text = re.sub(r'[^a-z0-9\u4e00-\u9fff\- ]+', ' ', text)
    text = re.sub(r'\s+', '_', text.strip()).strip('_')
    text = text.replace('_', '_')[:MAX_TOPIC_KEY]
    return text or fallback


def _slug(value):
    text = unicodedata.normalize('NFKC', str(value or '')).strip().lower()
    text = re.sub(r'[^a-z0-9\u4e00-\u9fff]+', '_', text).strip('_')
    return text[:40].strip('_')


def derive_topic_key(content, *, kind='fact', hint=''):
    """A deterministic-ish topic key for content with no explicit key.

    A caller that knows the topic (the dialogue parser, a confirmed
    suggestion) supplies a key of its own; this fallback keeps free-form
    notes deduplicated instead of piling up: ``<hint or kind>_<sha8>`` over
    the normalised content, so the same sentence always lands on the same row
    while two different ones do not overwrite each other by accident.
    """
    text = unicodedata.normalize('NFKC', str(content or '')).strip().lower()
    text = re.sub(r'\s+', ' ', text)
    digest = hashlib.sha1(text.encode('utf-8')).hexdigest()[:8]
    prefix = _slug(hint) or kind
    return (prefix + '_' + digest)[:MAX_TOPIC_KEY]


def _validate_key(value, *, required=False):
    key = str(value or '').strip()
    if not key:
        if required:
            raise ValidationError('主题键不能为空')
        return ''
    if not _TOPIC_KEY_RE.match(key):
        raise ValidationError('主题键只能用小写字母、数字、下划线和连字符，最长 80 字')
    return key


def _normalize_structured(value, *, allowed=None):
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValidationError('结构化字段必须是对象')
    if len(_dump(value)) > MAX_STRUCTURED:
        raise ValidationError('结构化字段过长')
    if allowed is not None:
        return {key: value[key] for key in value if key in allowed}
    return dict(value)


def _normalize_evidence(value):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_EVIDENCE:
        raise ValidationError('依据列表无效')
    out = []
    for item in value:
        if not isinstance(item, dict):
            raise ValidationError('依据条目必须是对象')
        if len(_dump(item)) > 4000:
            raise ValidationError('依据条目过长')
        out.append({str(key): item[key] for key in item})
    return out


def _uuid_or_none(value):
    if value in (None, ''):
        return None
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, AttributeError, TypeError):
        raise ValidationError('来源 id 无效')


# ---------------------------------------------------------------------------
# Account identity: who may see a customer's traits
# ---------------------------------------------------------------------------

def account_id_for_customer(conn, customer_id):
    """The canonical account (organization-wide customer identity) of a legacy customer.

    Returns ``(account_id, customer_row)`` or ``(None, None)`` when the
    customer does not exist for the current member.  In PostgreSQL the
    per-member id is resolved through ``trosa.customer_records`` which already
    filters by member; in SQLite the customer file holds only that member's
    own rows.
    """
    try:
        customer_id = int(customer_id)
    except (TypeError, ValueError):
        return None, None
    if customer_id < 1:
        return None, None
    import trosa_domain
    customer = trosa_domain.customer_record(conn, customer_id)
    if not customer:
        return None, None
    account = customer.get('account_id')
    if not account:
        # SQLite development store: one customer file per member, so the
        # legacy id itself is already unique inside the organization.
        return f'legacy:{customer_id}', customer
    try:
        return str(uuid.UUID(str(account))), customer
    except (ValueError, AttributeError, TypeError):
        return f'legacy:{customer_id}', customer


def _account_uuid(account_id):
    """The value stored in the ``account_id`` column for one account key.

    PostgreSQL stores the real account UUID.  The SQLite development store has
    no account table; it keeps the member-local key as text (``legacy:<id>``)
    so a stored row can still be traced back to the customer that owns it —
    that reverse lookup is what the product routes use to answer "is this my
    customer?".
    """
    if account_id and not str(account_id).startswith('legacy:'):
        return str(account_id)
    return str(account_id or '')


def members_with_account(conn, account_id):
    """Organization members whose own customer list contains this account.

    This is the "shared with anyone who works this customer" fact, read
    without inventing an identity: under PostgreSQL each member's own scoped
    relation is asked, exactly as the product screens would.  In the SQLite
    development store only the connected member exists.
    """
    target = _account_uuid(account_id)
    current = db.get_current_user()
    if not is_postgres():
        return [current] if current in db.USERS else []
    members = []
    for user in db.USERS:
        members.extend(account_members(conn, target, user))
    return members


def account_members(conn, account_id, user):
    """``[user]`` when ``user``'s own scoped customer list holds the account."""
    try:
        row = conn.execute(
            """SELECT 1 FROM trosa.customer_records
                WHERE account_id = ?::uuid AND deleted_at IS NULL
                  AND trosa.compat_current_user() = ?
                LIMIT 1""",
            (_account_uuid(account_id), user),
        ).fetchone()
    except Exception:  # noqa: BLE001 - an unavailable scope check is "not a member"
        return []
    return [user] if row else []


# ---------------------------------------------------------------------------
# Serialisation
# ---------------------------------------------------------------------------

def _serialize_trait(row):
    item = _row(row)
    if not item:
        return None
    item['structured'] = _load(item.get('structured'), {})
    item['evidence'] = _load(item.get('evidence'), [])
    for key in ('source_thread_id', 'source_message_id', 'supersedes_id'):
        if item.get(key) is not None:
            item[key] = str(item.get(key))
    for key in ('effective_from', 'effective_to', 'confirmed_at', 'created_at', 'updated_at'):
        item[key] = _iso(item.get(key))
    return item


def _serialize_habit(row):
    item = _row(row)
    if not item:
        return None
    item['structured'] = _load(item.get('structured'), {})
    item['evidence'] = _load(item.get('evidence'), [])
    if item.get('account_id') is not None:
        item['account_id'] = str(item['account_id'])
    for key in ('effective_from', 'effective_to', 'confirmed_at', 'created_at', 'updated_at'):
        item[key] = _iso(item.get(key))
    return item


def _trait_dict(row):
    item = _serialize_trait(row)
    if item:
        item['kind'] = 'customer_trait'
        item['memory_id'] = item['id']
    return item


def _habit_dict(row):
    item = _serialize_habit(row)
    if item:
        item['kind'] = 'member_habit'
        item['memory_id'] = item['id']
    return item


# ---------------------------------------------------------------------------
# Customer traits
# ---------------------------------------------------------------------------

def _trait_row(conn, trait_id, *, for_update=False):
    where, params = _scope()
    sql = f'SELECT * FROM {_t("customer_traits")} WHERE id=? AND {where}'
    if for_update and is_postgres():
        sql += ' FOR UPDATE'
    return _row(conn.execute(sql, [trait_id] + params).fetchone())


def _active_trait(conn, account_id, topic_key, *, exclude_id=None):
    where, params = _scope()
    sql = (f'SELECT * FROM {_t("customer_traits")} '
           f"WHERE {where} AND account_id={_uuid_ph()} AND topic_key=? AND status='active'")
    args = list(params) + [_account_uuid(account_id), topic_key]
    if exclude_id:
        sql += ' AND id<>?'
        args.append(exclude_id)
    if is_postgres():
        sql += ' FOR UPDATE'
    return _row(conn.execute(sql, args).fetchone())


def _next_trait_id(conn):
    if is_postgres():
        conn.execute("SELECT pg_advisory_xact_lock(hashtext('customer_traits_id'))")
    rows = conn.execute(
        f'SELECT id FROM {_t("customer_traits")} WHERE id LIKE ?', (TRAIT_ID_PREFIX + '-%',)
    ).fetchall()
    highest = 0
    for row in rows:
        match = re.fullmatch(re.escape(TRAIT_ID_PREFIX) + r'-(\d+)', str(row['id']))
        if match:
            highest = max(highest, int(match.group(1)))
    return f'{TRAIT_ID_PREFIX}-{highest + 1:04d}'


def _suppression_marker(scope, scope_key, topic_key, source_ref):
    """The suppression row's ``source_ref`` for one topic and source.

    A source suppresses the topic it created, not the whole source message:
    deleting「客户做透明板」must not block a later「客户在巴西」quoted from the
    same message forever.  With no source (a hand-entered row, or a habit) the
    mark is the whole topic.
    """
    return f'{source_ref or "*"}:{scope_key}:{topic_key}'


def _suppression_exists(conn, scope, scope_key, topic_key, source_ref):
    # A source suppresses only the topic it created: a new message that states
    # the fact again is a new source and is allowed to remember it.
    markers = [_suppression_marker(scope, scope_key, topic_key, source_ref)]
    where, params = _scope()
    for marker in markers:
        row = conn.execute(
            f'SELECT 1 FROM {_t("memory_suppressions")} WHERE {where} AND scope=? '
            'AND scope_key=? AND topic_key=? AND source_ref=? LIMIT 1',
            list(params) + [scope, scope_key, topic_key, marker],
        ).fetchone()
        if row:
            return True
    return False


def _add_suppression(conn, *, scope, scope_key, topic_key, source_ref, reason, actor):
    marker = _suppression_marker(scope, scope_key, topic_key, source_ref)
    if not marker:
        return ''
    where, params = _scope()
    exists = conn.execute(
        f'SELECT id FROM {_t("memory_suppressions")} WHERE {where} AND scope=? '
        'AND scope_key=? AND topic_key=? AND source_ref=? LIMIT 1',
        list(params) + [scope, scope_key, topic_key, marker],
    ).fetchone()
    if exists:
        return str(_row(exists).get('id') or '')
    suppression_id = str(uuid.uuid4())
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("memory_suppressions")} '
            '(id, organization_id, scope, scope_key, topic_key, source_ref, reason, '
            ' created_by, created_at) '
            'VALUES (?, trosa.compat_org_id(), ?, ?, ?, ?, ?, ?, ?::timestamptz)',
            (suppression_id, scope, scope_key, topic_key, marker, reason, actor, _now_text()),
        )
    else:
        conn.execute(
            'INSERT INTO memory_suppressions '
            '(id, organization_id, scope, scope_key, topic_key, source_ref, reason, '
            ' created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (suppression_id, ORG_ID, scope, scope_key, topic_key, marker, reason,
             actor, _now_text()),
        )
    return suppression_id


def remove_suppression(conn, suppression_id, *, scope_key=''):
    """Drop one suppression record (undo of a delete).

    Scoped like the row itself: a caller can only clear a suppression of the
    topic/account they are undoing, never an arbitrary one.
    """
    if not suppression_id:
        return 0
    where, params = _scope()
    sql = f'DELETE FROM {_t("memory_suppressions")} WHERE id=? AND {where}'
    args = [suppression_id] + params
    if scope_key:
        sql += ' AND scope_key=?'
        args.append(scope_key)
    return conn.execute(sql, args).rowcount


def suppression_rows(conn, *, scope, scope_key):
    where, params = _scope()
    rows = conn.execute(
        f'SELECT * FROM {_t("memory_suppressions")} WHERE {where} AND scope=? AND scope_key=? '
        'ORDER BY created_at DESC', list(params) + [scope, scope_key],
    ).fetchall()
    return [_row(row) for row in rows]


def list_traits(conn, *, customer_id, status='active', limit=200):
    """Traits of one customer, visible to the current member.

    Raises :class:`NotFound` when the customer is not in the member's own
    records; a customer id the member cannot see is never answered with an
    empty list (that would read as "no traits").
    """
    account_id, customer = account_id_for_customer(conn, customer_id)
    if not account_id:
        raise NotFound('客户不存在')
    where, params = _scope()
    sql = f'SELECT * FROM {_t("customer_traits")} WHERE {where} AND account_id={_uuid_ph()}'
    args = list(params) + [_account_uuid(account_id)]
    if status and status != 'all':
        sql += ' AND status=?'
        args.append(status)
    sql += ' ORDER BY effective_from DESC, created_at DESC, id DESC LIMIT ?'
    args.append(max(1, min(int(limit or 200), 500)))
    rows = conn.execute(sql, args).fetchall()
    return [_trait_dict(row) for row in rows]


def get_trait(conn, trait_id):
    item = _serialize_trait(_trait_row(conn, trait_id))
    if not item:
        return None
    return item


def _public_source(item, viewer=None):
    """Trim evidence to what a member may see.

    A trait's evidence names the message that created it.  A member who may
    work the account may see that it came from a conversation; they may not
    read the private text of another member's dialogue, so evidence keeps ids
    and a short quote only when the entry explicitly marks it visible to the
    team, or the row was written by the member asking.
    """
    evidence = []
    for entry in item.get('evidence') or []:
        if not isinstance(entry, dict):
            continue
        clean = {key: entry[key] for key in ('type', 'id', 'thread_id') if entry.get(key)}
        if entry.get('quote'):
            visible = entry.get('quote_visible')
            if visible is None:
                visible = bool(viewer) and str(item.get('created_by') or '') == str(viewer)
            if visible is True:
                clean['quote'] = str(entry.get('quote'))[:400]
        evidence.append(clean)
    item = dict(item)
    item['evidence'] = evidence
    return item


def create_trait(conn, *, actor, customer_id, topic_key='', content, source_kind='human_statement',
                 structured=None, evidence=None, source_thread_id=None, source_message_id=None,
                 supersedes_id=None, confirmed=False, effective_from=None):
    """Record one customer trait.

    ``confirmed`` is the caller's answer to "did a human say this?".  A human
    statement or correction is confirmed by definition; an observed note waits
    for a human.  Only confirmed rows become ``active``; an active row for the
    same topic is superseded atomically so two versions can never both be
    what the next letter sees.
    """
    account_id, customer = account_id_for_customer(conn, customer_id)
    if not account_id:
        raise NotFound('客户不存在')
    content = _text(content, field='content', maximum=MAX_TRAIT_CONTENT)
    if source_kind not in TRAIT_SOURCES:
        raise ValidationError('记忆来源类型无效')
    is_human = source_kind in ('human_statement', 'human_correction', 'suggestion_confirmed')
    confirmed = bool(confirmed or is_human)
    topic_key = _validate_key(topic_key or derive_topic_key(content), required=True)
    structured = _normalize_structured(structured)
    evidence = _normalize_evidence(evidence)
    source_thread_id = _uuid_or_none(source_thread_id)
    source_message_id = _uuid_or_none(source_message_id)
    account_uuid = _account_uuid(account_id)
    source_ref = source_message_id or source_thread_id or ''
    if source_ref and _suppression_exists(conn, SCOPE_TRAIT, account_uuid, topic_key, source_ref):
        raise Conflict('这条来源已被明确删除，不能再次记住', {'suppressed': True})
    effective = str(effective_from or _today())
    now = _now_text()

    old = _active_trait(conn, account_id, topic_key)
    if supersedes_id:
        old = _trait_row(conn, supersedes_id)
        if not old:
            raise NotFound('要纠正的记忆不存在')
        if str(old.get('account_id')) != account_uuid:
            raise Conflict('这条记忆不属于该客户')
        if old.get('status') != 'active':
            raise Conflict('这条记忆已经不在使用中，不能再次纠正')
    status = 'active' if confirmed else 'candidate'

    entities = []
    if old is not None:
        before = _trait_row(conn, old['id'])
        conn.execute(
            f'UPDATE {_t("customer_traits")} SET status=\'superseded\', updated_at={_ts_ph()}, '
            f'updated_by=? WHERE id=? AND {_scope()[0]}',
            [_now_text(), actor, old['id']] + _scope()[1],
        )
        entities.append({'table': 'customer_traits', 'id': old['id'], 'before': before,
                         'after': _trait_row(conn, old['id'])})

    trait_id = _next_trait_id(conn)
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("customer_traits")} '
            '(id, organization_id, account_id, topic_key, content, structured, status, '
            ' source_kind, source_thread_id, source_message_id, evidence, effective_from, '
            ' effective_to, supersedes_id, created_by, confirmed_by, confirmed_at, '
            ' updated_by, created_at, updated_at) '
            'VALUES (?, trosa.compat_org_id(), ?::uuid, ?, ?, ?::jsonb, ?, ?, ?::uuid, ?::uuid, '
            ' ?::jsonb, ?::date, NULL, ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz)',
            (trait_id, account_uuid, topic_key, content, _dump(structured), status,
             source_kind, source_thread_id, source_message_id, _dump(evidence), effective,
             old['id'] if old else supersedes_id, actor,
             actor if confirmed else None, now if confirmed else None,
             actor, now, now),
        )
    else:
        conn.execute(
            'INSERT INTO customer_traits '
            '(id, organization_id, account_id, topic_key, content, structured, status, '
            ' source_kind, source_thread_id, source_message_id, evidence, effective_from, '
            ' effective_to, supersedes_id, created_by, confirmed_by, confirmed_at, '
            ' updated_by, created_at, updated_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)',
            (trait_id, ORG_ID, account_uuid, topic_key, content, _dump(structured), status,
             source_kind, source_thread_id, source_message_id, _dump(evidence), effective,
             old['id'] if old else supersedes_id, actor,
             actor if confirmed else None, now if confirmed else None,
             actor, now, now),
        )
    entities.append({'table': 'customer_traits', 'id': trait_id, 'before': None,
                     'after': _trait_row(conn, trait_id)})
    return _trait_dict(_trait_row(conn, trait_id)), entities


def confirm_trait(conn, trait_id, *, actor):
    """A human confirmed a pending (rejected) candidate: activate it."""
    row = _trait_row(conn, trait_id, for_update=True)
    if not row:
        raise NotFound()
    if row.get('status') == 'active':
        return _trait_dict(row), []
    if row.get('status') != 'candidate':
        raise Conflict('这条记忆已经不在候选状态')
    account_id = str(row.get('account_id'))
    old = _active_trait(conn, account_id, row['topic_key'], exclude_id=trait_id)
    entities = []
    now = _now_text()
    if old is not None:
        before = _trait_row(conn, old['id'])
        where, params = _scope()
        conn.execute(
            f'UPDATE {_t("customer_traits")} SET status=\'superseded\', updated_at={_ts_ph()}, '
            f'updated_by=? WHERE id=? AND {where}',
            [now, actor, old['id']] + params,
        )
        entities.append({'table': 'customer_traits', 'id': old['id'], 'before': before,
                         'after': _trait_row(conn, old['id'])})
    before = _trait_row(conn, trait_id)
    where, params = _scope()
    conn.execute(
        f'UPDATE {_t("customer_traits")} SET status=\'active\', confirmed_by=?, '
        f'confirmed_at={_ts_ph()}, updated_by=?, updated_at={_ts_ph()} WHERE id=? AND {where}',
        [actor, now, actor, now, trait_id] + params,
    )
    entities.append({'table': 'customer_traits', 'id': trait_id, 'before': before,
                     'after': _trait_row(conn, trait_id)})
    return _trait_dict(_trait_row(conn, trait_id)), entities


def retire_trait(conn, trait_id, *, actor, reason='', suppress_sources=True):
    """Stop using a trait and remember the suppression so it cannot come back."""
    row = _trait_row(conn, trait_id, for_update=True)
    if not row:
        raise NotFound()
    if row.get('status') != 'active':
        raise Conflict('这条记忆已经不在使用中')
    before = dict(row)
    now = _now_text()
    where, params = _scope()
    conn.execute(
        f'UPDATE {_t("customer_traits")} SET status=\'retired\', updated_by=?, '
        f'updated_at={_ts_ph()} WHERE id=? AND {where}',
        [actor, now, trait_id] + params,
    )
    suppression_id = ''
    if suppress_sources:
        source_ref = row.get('source_message_id') or row.get('source_thread_id') or ''
        suppression_id = _add_suppression(
            conn, scope=SCOPE_TRAIT, scope_key=str(row['account_id']),
            topic_key=row['topic_key'], source_ref=str(source_ref) if source_ref else '',
            reason=reason or 'deleted', actor=actor)
    entity = {'table': 'customer_traits', 'id': trait_id, 'before': before,
              'after': _trait_row(conn, trait_id)}
    if suppression_id:
        entity['suppression_id'] = suppression_id
        entity['suppression_scope_key'] = str(row['account_id'])
    return _trait_dict(_trait_row(conn, trait_id)), entity


def suppress_source(conn, *, scope, scope_key, topic_key, source_ref, reason, actor):
    _add_suppression(conn, scope=scope, scope_key=scope_key, topic_key=topic_key,
                     source_ref=source_ref, reason=reason, actor=actor)


def _published_source(item):
    """Evidence as another member may read it once the row is shared."""
    return _public_source(item)


def delete_trait(conn, trait_id, *, actor, reason=''):
    """Retire a trait and stop its source from reviving it.

    The deletion is what a person means by 「忘掉」: the row leaves every
    generation immediately, and the suppression keyed on its source blocks a
    delayed retry or a replayed message from writing it back.  Saying the fact
    again in a *new* message creates a new source and is therefore allowed.
    """
    item, entity = retire_trait(conn, trait_id, actor=actor, reason=reason or 'deleted',
                                suppress_sources=True)
    return item, {'entities': [entity], 'suppression': True}


def restore_trait(conn, trait_id, *, actor, to_status='active'):
    """Undo a delete/correction: put a row back and clear one suppression.

    Called from the generic undo path, so it must be conservative: only a row
    that is not already active returns to use, and any other active row for
    the same topic is superseded first so the unique index still holds.
    ``created_by`` is left as it was; ``updated_by`` records who undid it.
    """
    row = _trait_row(conn, trait_id, for_update=True)
    if not row:
        raise NotFound()
    entities = []
    now = _now_text()
    where, params = _scope()
    if to_status == 'active' and row.get('status') != 'active':
        old = _active_trait(conn, str(row['account_id']), row['topic_key'], exclude_id=trait_id)
        if old is not None:
            if str(old.get('supersedes_id') or '') != str(trait_id):
                raise Conflict('已有更新的内容，不能恢复旧版本')
            before = _trait_row(conn, old['id'])
            conn.execute(
                f'UPDATE {_t("customer_traits")} SET status=\'superseded\', updated_at={_ts_ph()}, '
                f'updated_by=? WHERE id=? AND {where}',
                [now, actor, old['id']] + params,
            )
            entities.append({'table': 'customer_traits', 'id': old['id'], 'before': before,
                             'after': _trait_row(conn, old['id'])})
        before = _trait_row(conn, trait_id)
        conn.execute(
            f'UPDATE {_t("customer_traits")} SET status=?, updated_by=?, updated_at={_ts_ph()} '
            f'WHERE id=? AND {where}',
            [to_status, actor, now, trait_id] + params,
        )
        entities.append({'table': 'customer_traits', 'id': trait_id, 'before': before,
                         'after': _trait_row(conn, trait_id)})
    return _trait_dict(_trait_row(conn, trait_id)), entities


# ---------------------------------------------------------------------------
# Member habits (private)
# ---------------------------------------------------------------------------

def _habit_row(conn, habit_id, *, for_update=False):
    where, params = _scope()
    sql = f'SELECT * FROM {_t("member_habits")} WHERE id=? AND {where}'
    if for_update and is_postgres():
        sql += ' FOR UPDATE'
    return _row(conn.execute(sql, [habit_id] + params).fetchone())


def _active_habit(conn, member, task_scope, account_id, topic_key, *, exclude_id=None):
    where, params = _scope()
    sql = (f'SELECT * FROM {_t("member_habits")} WHERE {where} AND legacy_user_id=? '
           f"AND task_scope=? AND topic_key=? AND status='active'")
    args = list(params) + [member, task_scope, topic_key]
    if account_id:
        sql += f' AND account_id={_uuid_ph()}'
        args.append(_account_uuid(account_id))
    else:
        sql += ' AND account_id IS NULL'
    if exclude_id:
        sql += ' AND id<>?'
        args.append(exclude_id)
    if is_postgres():
        sql += ' FOR UPDATE'
    return _row(conn.execute(sql, args).fetchone())


def _next_habit_id(conn):
    if is_postgres():
        conn.execute("SELECT pg_advisory_xact_lock(hashtext('member_habits_id'))")
    rows = conn.execute(
        f'SELECT id FROM {_t("member_habits")} WHERE id LIKE ?', (HABIT_ID_PREFIX + '-%',)
    ).fetchall()
    highest = 0
    for row in rows:
        match = re.fullmatch(re.escape(HABIT_ID_PREFIX) + r'-(\d+)', str(row['id']))
        if match:
            highest = max(highest, int(match.group(1)))
    return f'{HABIT_ID_PREFIX}-{highest + 1:04d}'


def list_habits(conn, *, member, task_scope=None, customer_id=None, status='active', limit=200):
    """One member's own habits.

    ``member`` must be the authenticated member (the route passes
    ``g.current_user``); the storage also has no route that accepts another
    member's name.  A ``customer_id`` limits the answer to habits that apply to
    that customer plus unbound ones.
    """
    account_id = None
    if customer_id not in (None, ''):
        account_id, _customer = account_id_for_customer(conn, customer_id)
        if not account_id:
            raise NotFound('客户不存在')
    where, params = _scope()
    sql = f'SELECT * FROM {_t("member_habits")} WHERE {where} AND legacy_user_id=?'
    args = list(params) + [member]
    if task_scope and task_scope != 'all':
        sql += " AND task_scope IN (?, 'any')"
        args.append(task_scope)
    if status and status != 'all':
        sql += ' AND status=?'
        args.append(status)
    sql += ' ORDER BY updated_at DESC, id DESC LIMIT ?'
    args.append(max(1, min(int(limit or 200), 500)))
    rows = conn.execute(sql, args).fetchall()
    items = [_habit_dict(row) for row in rows]
    if account_id:
        target = _account_uuid(account_id)
        items = [item for item in items if not item.get('account_id') or item['account_id'] == target]
    return items


def get_habit(conn, habit_id):
    return _habit_dict(_habit_row(conn, habit_id))


def create_habit(conn, *, member, task_scope='any', customer_id=None, topic_key='', content,
                 structured=None, strength='explicit', evidence=None,
                 observation_count=1, confirmed=True):
    """Record one habit for ``member`` (the caller's own member identity)."""
    if not member:
        raise Forbidden('需要登录')
    if task_scope not in HABIT_TASK_SCOPES:
        raise ValidationError('习惯适用范围无效')
    if strength not in HABIT_STRENGTHS:
        raise ValidationError('习惯强度无效')
    account_id = None
    if customer_id not in (None, ''):
        account_id, _customer = account_id_for_customer(conn, customer_id)
        if not account_id:
            raise NotFound('客户不存在')
    content = _text(content, field='content', maximum=MAX_HABIT_CONTENT)
    structured = _normalize_structured(structured, allowed=_HABIT_FEATURES)
    evidence = _normalize_evidence(evidence)
    topic_key = _validate_key(topic_key or derive_topic_key(content, kind='habit'), required=True)
    effective = _today()
    now = _now_text()
    if strength == 'observed' and _suppression_exists(conn, SCOPE_HABIT, str(member), topic_key, ''):
        # The member deleted this topic on purpose; a retried observation, an
        # old draft or a cached context must not bring it back.  A member
        # stating it again by hand is a new instruction, not a replay: that
        # goes through ``strength='explicit'`` and is allowed.
        raise Conflict('这条习惯已被删除，不能从旧来源再次记住', {'suppressed': True})

    old = _active_habit(conn, member, task_scope, account_id, topic_key)
    if old is not None:
        before = dict(old)
        # A later identical observation strengthens rather than duplicates; a
        # different statement replaces the value and keeps both in evidence.
        if str(old.get('content')) == content and old.get('strength') == strength:
            where, params = _scope()
            merged = []
            for entry in (_load(old.get('evidence'), []) + evidence):
                if entry not in merged:
                    merged.append(entry)
            conn.execute(
                f'UPDATE {_t("member_habits")} SET observation_count=observation_count+1, '
                f'evidence={_json_ph()}, updated_at={_ts_ph()} WHERE id=? AND {where}',
                [_dump(merged[-MAX_EVIDENCE:]), now, old['id']] + params,
            )
            return _habit_dict(_habit_row(conn, old['id'])), [], False
        where, params = _scope()
        conn.execute(
            f'UPDATE {_t("member_habits")} SET status=\'retired\', updated_at={_ts_ph()} WHERE id=? AND {where}',
            [now, old['id']] + params,
        )
        before_after = _habit_row(conn, old['id'])
        entities = [{'table': 'member_habits', 'id': old['id'], 'before': before,
                     'after': before_after}]
    else:
        entities = []

    habit_id = _next_habit_id(conn)
    account_uuid = _account_uuid(account_id) if account_id else None
    status = 'active' if confirmed else 'candidate'
    if is_postgres():
        conn.execute(
            f'INSERT INTO {_t("member_habits")} '
            '(id, organization_id, legacy_user_id, task_scope, account_id, topic_key, content, '
            ' structured, strength, observation_count, status, evidence, effective_from, '
            ' effective_to, confirmed_by, confirmed_at, created_at, updated_at) '
            'VALUES (?, trosa.compat_org_id(), ?, ?, ?::uuid, ?, ?, ?::jsonb, ?, ?, ?, ?::jsonb, '
            ' ?::date, NULL, ?, ?::timestamptz, ?::timestamptz, ?::timestamptz)',
            (habit_id, member, task_scope, account_uuid, topic_key, content, _dump(structured),
             strength, max(0, int(observation_count)), status, _dump(evidence), effective,
             member if confirmed else None, now if confirmed else None, now, now),
        )
    else:
        conn.execute(
            'INSERT INTO member_habits '
            '(id, organization_id, legacy_user_id, task_scope, account_id, topic_key, content, '
            ' structured, strength, observation_count, status, evidence, effective_from, '
            ' effective_to, confirmed_by, confirmed_at, created_at, updated_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)',
            (habit_id, ORG_ID, member, task_scope, account_uuid, topic_key, content,
             _dump(structured), strength, max(0, int(observation_count)), status,
             _dump(evidence), effective, member if confirmed else None,
             now if confirmed else None, now, now),
        )
    entities.append({'table': 'member_habits', 'id': habit_id, 'before': None,
                     'after': _habit_row(conn, habit_id)})
    return _habit_dict(_habit_row(conn, habit_id)), entities, True


def observe_habit(conn, *, member, topic_key, content, task_scope='any', customer_id=None,
                  structured=None, evidence=None):
    """Record one observed edit; only repeated independent edits become a habit.

    A single temporary edit must not become a standing preference.  The first
    observation leaves a ``candidate`` (shown as a weak preference, never used
    by a generation); a second observation carrying a different source
    reference (``run_id`` or ``draft_id`` in the evidence) promotes it to an
    active, weak habit.  A replay of the same source is idempotent: it never
    promotes and never adds a second evidence entry.
    """
    if not member:
        raise Forbidden('需要登录')
    topic_key = _validate_key(topic_key or derive_topic_key(content, kind='habit'), required=True)
    evidence = _normalize_evidence(evidence)
    source = next((str(item.get(key) or '').strip()
                   for item in evidence
                   for key in ('run_id', 'draft_id', 'message_id')
                   if str(item.get(key) or '').strip()), '')
    account_uuid = None
    if customer_id not in (None, ''):
        account_id, _customer = account_id_for_customer(conn, customer_id)
        if account_id:
            account_uuid = _account_uuid(account_id)
    habits = list_habits(conn, member=member, task_scope=task_scope, status='all')
    same_topic = [item for item in habits
                  if item.get('topic_key') == topic_key
                  and item.get('task_scope') == task_scope
                  and (item.get('account_id') or None) == account_uuid]
    prior = max(same_topic, key=lambda item: str(item.get('updated_at') or ''),
                default=None)
    sources = set()
    for item in same_topic:
        for entry in item.get('evidence') or []:
            if isinstance(entry, dict):
                sources.update(str(entry[key]) for key in ('run_id', 'draft_id', 'message_id')
                               if str(entry.get(key) or '').strip())
    if source and source in sources:
        return prior, [], False              # a replay of a source we already saw
    if prior is not None and prior.get('status') == 'retired':
        # The member deleted this topic: create_habit raises on the
        # suppression, so neither a new run nor a replay can revive it.
        return create_habit(
            conn, member=member, task_scope=task_scope, customer_id=customer_id,
            topic_key=topic_key, content=content, structured=structured,
            strength='observed', evidence=evidence, observation_count=1,
            confirmed=False)[0], [], False
    if prior is not None and prior.get('strength') == 'explicit' \
            and prior.get('status') in ('active', 'candidate'):
        return prior, [], False              # an explicit statement already wins
    if prior is not None and prior.get('strength') == 'observed' \
            and prior.get('status') == 'candidate' and len(sources) >= 1:
        # The second independent edit turns the candidate into a weak habit.
        # The candidate leaves use first, so one topic never has two rows.
        where, params = _scope()
        conn.execute(
            f'UPDATE {_t("member_habits")} SET status=\'retired\', updated_at={_ts_ph()} '
            f'WHERE id=? AND {where}', [_now_text(), prior['id']] + params)
        habit, entities, _created = create_habit(
            conn, member=member, task_scope=task_scope, customer_id=customer_id,
            topic_key=topic_key, content=content, structured=structured,
            strength='observed', evidence=evidence,
            observation_count=(int(prior.get('observation_count') or 1) + 1),
            confirmed=True)
        return habit, entities, True
    if prior is not None and prior.get('strength') == 'observed' \
            and prior.get('status') == 'active':
        # Already a weak habit: one more edit updates the value or adds its
        # source, and it stays active.
        habit, entities, _created = create_habit(
            conn, member=member, task_scope=task_scope, customer_id=customer_id,
            topic_key=topic_key, content=content, structured=structured,
            strength='observed', evidence=evidence,
            observation_count=(int(prior.get('observation_count') or 1) + 1),
            confirmed=True)
        return habit, entities, False
    habit, entities, _created = create_habit(
        conn, member=member, task_scope=task_scope, customer_id=customer_id,
        topic_key=topic_key, content=content, structured=structured,
        strength='observed', evidence=evidence, observation_count=1, confirmed=False)
    return habit, entities, False


def retire_habit(conn, habit_id, *, member, reason='', suppress_sources=True):
    row = _habit_row(conn, habit_id, for_update=True)
    if not row:
        raise NotFound()
    if str(row.get('legacy_user_id')) != str(member):
        # Never disclose that the row exists: another member's habit is not
        # addressable through any product path.
        raise NotFound()
    before = dict(row)
    now = _now_text()
    where, params = _scope()
    conn.execute(
        f'UPDATE {_t("member_habits")} SET status=\'retired\', updated_at={_ts_ph()} '
        f'WHERE id=? AND {where}', [now, habit_id] + params)
    suppression_id = ''
    if suppress_sources:
        suppression_id = _add_suppression(
            conn, scope=SCOPE_HABIT, scope_key=str(member),
            topic_key=row['topic_key'], source_ref='', reason=reason or 'deleted',
            actor=member)
    entity = {'table': 'member_habits', 'id': habit_id, 'before': before,
              'after': _habit_row(conn, habit_id)}
    if suppression_id:
        entity['suppression_id'] = suppression_id
        entity['suppression_scope_key'] = str(member)
    return _habit_dict(_habit_row(conn, habit_id)), entity


def restore_habit(conn, habit_id, *, member):
    """Undo a habit delete for its owner only."""
    row = _habit_row(conn, habit_id, for_update=True)
    if not row or str(row.get('legacy_user_id')) != str(member):
        raise NotFound()
    if row.get('status') == 'active':
        return _habit_dict(row), []
    other = _active_habit(conn, member, row.get('task_scope'), row.get('account_id'),
                          row.get('topic_key'), exclude_id=habit_id)
    if other is not None:
        raise Conflict('已有更新的同类习惯，不能恢复旧版本')
    before = _row(conn.execute(
        f'SELECT * FROM {_t("member_habits")} WHERE id=? AND {_scope()[0]}',
        [habit_id] + _scope()[1]).fetchone())
    now = _now_text()
    conn.execute(
        f'UPDATE {_t("member_habits")} SET status=\'active\', updated_at={_ts_ph()} '
        f'WHERE id=? AND {_scope()[0]}', [now, habit_id] + _scope()[1])
    return _habit_dict(_habit_row(conn, habit_id)), [
        {'table': 'member_habits', 'id': habit_id, 'before': before,
         'after': _habit_row(conn, habit_id)}]


def active_habits_for(conn, *, member, task_scope='any', customer_id=None, limit=12,
                      unattended=False):
    """The habits a generation may use for ``member`` right now.

    Only active rows count, and only the ones whose scope fits: a task scope
    of ``any`` or the requested one, and a customer binding of none or the
    requested account.  A member with no habits gets ``[]`` — never another
    member's.
    """
    if not member:
        return []
    account_uuid = None
    if customer_id not in (None, ''):
        account_id, _customer = account_id_for_customer(conn, customer_id)
        if account_id:
            account_uuid = _account_uuid(account_id)
    where, params = _scope()
    if unattended:
        # An unattended company run never borrows a person's style, not even a
        # habit that names this task: nobody is present to stand behind it.
        return []
    elif task_scope in ('inbox', 'reply'):
        # The inbox reply screen and the reply generator are the same working
        # context: a reply-writing habit said in one must reach the other.
        sql = (f'SELECT * FROM {_t("member_habits")} WHERE {where} AND legacy_user_id=? '
               "AND status='active' AND task_scope IN ('inbox', 'reply', 'any')")
        args = list(params) + [member]
    else:
        sql = (f'SELECT * FROM {_t("member_habits")} WHERE {where} AND legacy_user_id=? '
               "AND status='active' AND task_scope IN (?, 'any')")
        args = list(params) + [member, task_scope]
    if account_uuid:
        sql += f' AND (account_id IS NULL OR account_id={_uuid_ph()})'
        args.append(account_uuid)
    else:
        sql += ' AND account_id IS NULL'
    sql += ' ORDER BY updated_at DESC, id DESC LIMIT ?'
    args.append(max(1, min(int(limit or 12), 50)))
    items = [_habit_dict(row) for row in conn.execute(sql, args).fetchall()]
    # An explicit habit outranks an observed one for the same topic.
    seen = {}
    for item in items:
        key = item['topic_key']
        if key in seen and seen[key]['strength'] == 'explicit':
            continue
        seen[key] = item
    return list(seen.values())


# ---------------------------------------------------------------------------
# Generation context: what a run may see, by task
# ---------------------------------------------------------------------------

def generation_context(conn, *, member, task='inbox', customer_id=None, habit_limit=12):
    """Customer traits and the member's own habits for one generation.

    Traits come from the customer account the member is allowed to see;
    habits come only from ``member`` and only when the task is one the habits
    were scoped for.  A batch/company task without a customer binding gets no
    personal habits: unattended work never borrows someone's style.
    """
    traits = []
    if customer_id not in (None, ''):
        traits = list_traits(conn, customer_id=customer_id, status='active')
    habits = active_habits_for(conn, member=member, task_scope=task,
                               customer_id=customer_id, limit=habit_limit) \
        if task in HABIT_TASK_SCOPES else []
    return {
        'customer_traits': [_public_source(item, viewer=member) for item in traits],
        'member_habits': habits,
    }


# ---------------------------------------------------------------------------
# Usage and validation (per run, every memory kind)
# ---------------------------------------------------------------------------

def record_usage(conn, *, run_id, agent, member, items, thread_id=None, customer_id=None,
                 run_record_path='', metadata=None):
    """Record what a run was given and what the model said it used.

    ``items`` entries look like ``{"kind": "customer_trait", "id": "TRAIT-0001",
    "version": "...", "injected": True, "declared": False,
    "validation": "passed", "validation_detail": "..."}``.  A repeated
    ``(run_id, kind, id)`` is ignored, so a retried run never doubles a row.
    """
    if not run_id or not isinstance(run_id, str) or len(run_id) > 200:
        raise ValidationError('run_id 无效')
    if agent not in ('writer', 'reply', 'inbox', 'followup', 'analyst', 'quote'):
        raise ValidationError('agent 无效')
    written = 0
    for item in items or []:
        if not isinstance(item, dict):
            raise ValidationError('使用记录条目必须是对象')
        kind = str(item.get('kind') or '')
        if kind not in MEMORY_KINDS:
            raise ValidationError('记忆类型无效')
        memory_id = str(item.get('id') or '')[:200]
        if not memory_id:
            raise ValidationError('记忆 id 无效')
        validation = str(item.get('validation') or 'not_checked')
        if validation not in VALIDATION:
            validation = 'not_checked'
        payload = _dump(metadata or {})
        if is_postgres():
            sql = (
                f'INSERT INTO {_t("memory_run_usage")} '
                '(organization_id, run_id, agent, member, memory_kind, memory_id, '
                ' memory_version, thread_id, customer_id, injected, declared, validation, '
                ' validation_detail, run_record_path, metadata, used_at) '
                'VALUES (trosa.compat_org_id(), ?, ?, ?, ?, ?, ?, ?::uuid, ?, ?, ?, ?, ?, ?, '
                ' ?::jsonb, ?::timestamptz) '
                'ON CONFLICT (organization_id, run_id, memory_kind, memory_id) DO NOTHING'
            )
            args = [run_id, agent, member or '', kind, memory_id,
                    str(item.get('version') or '')[:120], _uuid_or_none(thread_id),
                    int(customer_id) if str(customer_id or '').isdigit() else None,
                    bool(item.get('injected', True)), bool(item.get('declared', False)),
                    validation, str(item.get('validation_detail') or '')[:2000],
                    str(run_record_path or '')[:500], payload, _now_text()]
        else:
            sql = (
                'INSERT INTO memory_run_usage '
                '(organization_id, run_id, agent, member, memory_kind, memory_id, '
                ' memory_version, thread_id, customer_id, injected, declared, validation, '
                ' validation_detail, run_record_path, metadata, used_at) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
                'ON CONFLICT (organization_id, run_id, memory_kind, memory_id) DO NOTHING'
            )
            args = [ORG_ID, run_id, agent, member or '', kind, memory_id,
                    str(item.get('version') or '')[:120], _uuid_or_none(thread_id),
                    int(customer_id) if str(customer_id or '').isdigit() else None,
                    1 if item.get('injected', True) else 0, 1 if item.get('declared', False) else 0,
                    validation, str(item.get('validation_detail') or '')[:2000],
                    str(run_record_path or '')[:500], payload, _now_text()]
        written += conn.execute(sql, args).rowcount or 0
    return written


def usage_for_run(conn, run_id, *, viewer=None):
    """One run's usage rows, without another member's personal habits.

    A run receipt names the member a habit belonged to.  Habits are private,
    so a colleague (or an administrator) reading the same run sees the company
    and customer rows but not somebody else's habit row — the receipt is still
    complete for what that caller may know.
    """
    where, params = _scope()
    rows = conn.execute(
        f'SELECT * FROM {_t("memory_run_usage")} WHERE {where} AND run_id=? ORDER BY id',
        list(params) + [run_id],
    ).fetchall()
    out = []
    for row in rows:
        item = _row(row)
        if (viewer is not None and item.get('memory_kind') == 'member_habit'
                and str(item.get('member') or '') != str(viewer)):
            continue
        item['metadata'] = _load(item.get('metadata'), {})
        for key in ('thread_id',):
            if item.get(key) is not None:
                item[key] = str(item[key])
        item['used_at'] = _iso(item.get('used_at'))
        item['injected'] = bool(item.get('injected'))
        item['declared'] = bool(item.get('declared'))
        # The storage column names (memory_kind/memory_id) are an implementation
        # detail; callers speak kind/id, the same names they posted.
        item['kind'] = item.get('memory_kind')
        item['id'] = item.get('memory_id')
        out.append(item)
    return out


def usage_for_memory(conn, kind, memory_id, limit=50):
    where, params = _scope()
    rows = conn.execute(
        f'SELECT run_id, agent, member, declared, validation, used_at '
        f'FROM {_t("memory_run_usage")} WHERE {where} AND memory_kind=? AND memory_id=? '
        'ORDER BY used_at DESC, id DESC LIMIT ?',
        list(params) + [kind, memory_id, max(1, min(int(limit or 50), 200))],
    ).fetchall()
    return [{**_row(row), 'used_at': _iso(_row(row).get('used_at'))} for row in rows]


# ---------------------------------------------------------------------------
# The one cursor a generation reads: effective company line + traits + habits
# ---------------------------------------------------------------------------

def _effective_on(item, today):
    start = str(item.get('effective_from') or '')
    end = str(item.get('effective_to') or '')
    if start and start > today:
        return False
    if end and end < today:
        return False
    return True


def memory_block(conn, *, member, task='inbox', customer_id=None, thread_id=None,
                 run_id=None, include_traits=True, unattended=False):
    """Everything a generation may use, already filtered to what is effective.

    Returns a dict with ``company`` (from ``company_memories.query_memories``),
    ``customer_traits`` and ``member_habits`` plus ``warnings`` (a failed
    section names itself rather than turning into "no restrictions").
    """
    today = _today()
    warnings = []
    company = {'rules': [], 'strategies': [], 'precedents': [], 'habits': [], 'index': {}, 'counts': {}}
    try:
        import company_memories
        company = company_memories.query_memories(
            conn, for_service=task, tasks=[task], member=member,
            customer_id=customer_id,
            as_of=today,
        )
    except company_memories.MemoryConflictError as exc:
        # Two active versions of one rule: never pick one silently.  The
        # client keeps every other section and stops only the affected send.
        warnings.append('公司口径存在同主题冲突，相关规则本次不能使用')
        company = {**company, 'conflict': True, 'conflict_details': exc.details}
    except Exception as exc:  # noqa: BLE001 - a read failure must be visible
        warnings.append(f'公司口径读取失败：{exc.__class__.__name__}')
        company = {**company, 'unavailable': True}
    traits = []
    habits = []
    if include_traits and customer_id not in (None, ''):
        try:
            traits = [
                _public_source(item, viewer=member) for item in
                list_traits(conn, customer_id=customer_id, status='active')
                if _effective_on(item, today)
            ]
        except NotFound:
            traits = []
        except Exception as exc:  # noqa: BLE001
            warnings.append(f'客户特点读取失败：{exc.__class__.__name__}')
    if task in HABIT_TASK_SCOPES:
        try:
            habits = [item for item in active_habits_for(
                conn, member=member, task_scope=task, customer_id=customer_id,
                unattended=unattended)
                if _effective_on(item, today)]
        except Exception as exc:  # noqa: BLE001
            warnings.append(f'个人习惯读取失败：{exc.__class__.__name__}')
    return {
        'success': True,
        'task': task,
        'member': member,
        'customer_id': customer_id,
        'thread_id': thread_id,
        'run_id': run_id,
        'as_of': today,
        'company': company,
        'customer_traits': traits,
        'member_habits': habits,
        'unattended': bool(unattended),
        'warnings': warnings,
    }
