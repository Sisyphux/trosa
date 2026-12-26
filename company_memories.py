"""Company-level business memories (step 1: rules, prices and strategies).

The module owns the storage semantics for ``company_memories``,
``memory_sources`` and ``memory_usage``.  It works in both storage modes:

* PostgreSQL (production / rehearsal) uses the ``trosa`` schema and the
  ``trosa.compat_org_id()`` scope helper.
* SQLite (isolated development / tests) uses the mirrored tables created by
  ``db.py``.

It never commits or rolls back: HTTP routes and the migration script open one
transaction, call one public operation and commit, or roll the whole thing
back on error.  Every write returns the before/after row snapshots so the
caller can reuse the existing ``undo_actions`` and ``operation_logs`` audit
machinery.
"""

from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta, timezone

import db

ORG_ID = '859a998d-1b48-589b-8035-34dc65c01440'
KINDS = ('rule', 'price', 'strategy', 'precedent')
WRITABLE_KINDS = ('rule', 'price', 'strategy')
STATUSES = ('draft', 'active', 'superseded', 'retired', 'rejected')
SOURCES = ('manual', 'proposal', 'inbox_decision', 'migration')
TASKS = ('writer', 'reply', 'inbox', 'followup', 'analyst', 'quote')
TASK_ALIASES = {'quote_sheet': 'quote'}
MAX_TITLE = 200
MAX_BODY = 8000
MAX_TOPIC_KEY = 80
MAX_JSON = 20000
MAX_SOURCE_REFS = 50
ID_PREFIX = {'rule': 'RULE', 'price': 'PRICE', 'strategy': 'STRAT', 'precedent': 'CASE'}
_TOPIC_KEY_RE = re.compile(r'^[a-z0-9][a-z0-9_\-]{0,79}$')
_DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')


class MemoryError(Exception):
    """A deterministic memory failure carrying an HTTP-friendly envelope."""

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


class MemoryValidationError(MemoryError):
    def __init__(self, message, details=None):
        super().__init__('invalid_request', message, 400, details)


class MemoryNotFoundError(MemoryError):
    def __init__(self, message='记忆不存在'):
        super().__init__('not_found', message, 404)


class MemoryConflictError(MemoryError):
    def __init__(self, message, details=None):
        super().__init__('memory_conflict', message, 409, details)


# ---------------------------------------------------------------------------
# Environment / small helpers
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


def _date_ph():
    return '?::date' if is_postgres() else '?'


def _ts_ph():
    return '?::timestamptz' if is_postgres() else '?'


def _now_text():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _today():
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo('Asia/Shanghai')
    except Exception:
        tz = timezone(timedelta(hours=8))
    return datetime.now(tz).date().isoformat()


def _load(value, fallback):
    if value is None:
        return fallback
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, (bytes, bytearray)):
        value = value.decode('utf-8')
    if isinstance(value, str):
        try:
            return json.loads(value)
        except (TypeError, ValueError):
            return fallback
    return fallback


def _dump(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)


def _row_dict(row):
    if row is None:
        return None
    if isinstance(row, dict):
        return dict(row)
    try:
        return dict(row)
    except Exception:
        return {}


def _iso(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return str(value)


def _summary(item):
    text = str(item.get('body') or '').strip()
    for separator in ('。', '\n', '. '):
        if separator in text:
            text = text.split(separator, 1)[0] + ('。' if separator == '。' else '')
            break
    return text[:120] or str(item.get('title') or '')


def _serialize(row):
    item = _row_dict(row)
    if not item:
        return None
    item['applies_when'] = _load(item.get('applies_when'), {})
    item['structured'] = _load(item.get('structured'), {})
    item['source_refs'] = _load(item.get('source_refs'), [])
    for key in ('effective_from', 'effective_to', 'confirmed_at', 'created_at', 'updated_at'):
        item[key] = _iso(item.get(key))
    item['summary'] = _summary(item)
    return item


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------

def _text(value, *, field, minimum=1, maximum):
    if not isinstance(value, str):
        raise MemoryValidationError(f'{field} 必须是文字')
    text = value.strip()
    if len(text) < minimum or len(text) > maximum:
        raise MemoryValidationError(f'{field} 长度需要在 {minimum}–{maximum} 字之间')
    return text


def _validate_kind(kind, *, writable=False):
    value = str(kind or '').strip()
    allowed = WRITABLE_KINDS if writable else KINDS
    if value not in allowed:
        raise MemoryValidationError('记忆类型无效')
    return value


def _validate_topic_key(topic_key, kind):
    value = str(topic_key or '').strip()
    if kind in ('rule', 'price') and not value:
        raise MemoryValidationError('硬规则和价格必须填写主题键')
    if value and not _TOPIC_KEY_RE.match(value):
        raise MemoryValidationError('主题键只能用小写字母、数字、下划线和连字符，最长 80 字')
    return value


def _validate_date(value, *, field, default=None):
    if value in (None, ''):
        if default is not None:
            return default
        raise MemoryValidationError(f'{field} 不能为空')
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    text = str(value).strip()
    if not _DATE_RE.match(text):
        raise MemoryValidationError(f'{field} 需要是 YYYY-MM-DD 日期')
    try:
        date.fromisoformat(text)
    except ValueError:
        raise MemoryValidationError(f'{field} 不是有效日期')
    return text


def _normalize_applies_when(value):
    if value is None:
        return {}
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return {}
        if len(text) > 2000:
            raise MemoryValidationError('适用条件过长')
        return {'text': text}
    if not isinstance(value, dict):
        raise MemoryValidationError('适用条件必须是对象或短句')
    if len(_dump(value)) > MAX_JSON:
        raise MemoryValidationError('适用条件过长')
    return value


def _normalize_structured(value, kind):
    if value is None:
        value = {}
    if not isinstance(value, dict):
        raise MemoryValidationError('结构化字段必须是对象')
    if len(_dump(value)) > MAX_JSON:
        raise MemoryValidationError('结构化字段过长')
    if kind == 'price' and not value:
        raise MemoryValidationError('价格记忆需要在结构化字段里写明数值、单位和计量方式')
    return value


def _normalize_source_refs(value):
    if value is None:
        return []
    if not isinstance(value, list):
        raise MemoryValidationError('来源列表必须是数组')
    if len(value) > MAX_SOURCE_REFS:
        raise MemoryValidationError('来源条目过多')
    refs = []
    for item in value:
        if not isinstance(item, dict):
            raise MemoryValidationError('来源条目必须是对象')
        if len(_dump(item)) > 4000:
            raise MemoryValidationError('来源条目过长')
        refs.append(item)
    return refs


def _normalize_tasks(values):
    if values is None:
        return []
    if isinstance(values, str):
        values = [part.strip() for part in values.split(',') if part.strip()]
    if not isinstance(values, (list, tuple)):
        raise MemoryValidationError('task 参数无效')
    out = []
    for value in values:
        key = TASK_ALIASES.get(str(value or '').strip(), str(value or '').strip())
        if key not in TASKS:
            raise MemoryValidationError('task 参数无效')
        if key not in out:
            out.append(key)
    return out


# ---------------------------------------------------------------------------
# Storage helpers
# ---------------------------------------------------------------------------

def _fetch_row(conn, memory_id, *, for_update=False):
    where, params = _scope()
    sql = f'SELECT * FROM {_t("company_memories")} WHERE id=? AND {where}'
    if for_update and is_postgres():
        sql += ' FOR UPDATE'
    return _row_dict(conn.execute(sql, [memory_id] + params).fetchone())


def _snapshot(conn, memory_id):
    return _fetch_row(conn, memory_id)


def _next_id(conn, kind):
    prefix = ID_PREFIX[kind]
    if is_postgres():
        conn.execute("SELECT pg_advisory_xact_lock(hashtext('company_memories_id'))")
    rows = conn.execute(
        f'SELECT id FROM {_t("company_memories")} WHERE id LIKE ?',
        (prefix + '-%',),
    ).fetchall()
    highest = 0
    for row in rows:
        match = re.fullmatch(re.escape(prefix) + r'-(\d+)', str(row['id']))
        if match:
            highest = max(highest, int(match.group(1)))
    return f'{prefix}-{highest + 1:03d}'


def _insert_memory_row(conn, values):
    columns = [
        'id', 'organization_id', 'scope', 'topic_key', 'kind', 'title', 'body',
        'applies_when', 'structured', 'status', 'effective_from', 'effective_to',
        'supersedes_id', 'source', 'source_refs', 'migration_batch',
        'confirmed_by', 'confirmed_at', 'created_by', 'updated_by',
        'created_at', 'updated_at',
    ]
    if is_postgres():
        placeholders = [
            '?', 'trosa.compat_org_id()', '?', '?', '?', '?', '?',
            _json_ph(), _json_ph(), '?', _date_ph(), _date_ph(),
            '?', '?', _json_ph(), '?',
            '?', _ts_ph(), '?', '?',
            _ts_ph(), _ts_ph(),
        ]
        params = [
            values['id'], values['scope'], values['topic_key'], values['kind'],
            values['title'], values['body'], _dump(values['applies_when']),
            _dump(values['structured']), values['status'], values['effective_from'],
            values['effective_to'], values['supersedes_id'], values['source'],
            _dump(values['source_refs']), values['migration_batch'],
            values['confirmed_by'], values['confirmed_at'], values['created_by'],
            values['updated_by'], values['created_at'], values['updated_at'],
        ]
    else:
        placeholders = ['?'] * len(columns)
        params = [
            values['id'], ORG_ID, values['scope'], values['topic_key'], values['kind'],
            values['title'], values['body'], _dump(values['applies_when']),
            _dump(values['structured']), values['status'], values['effective_from'],
            values['effective_to'], values['supersedes_id'], values['source'],
            _dump(values['source_refs']), values['migration_batch'],
            values['confirmed_by'], values['confirmed_at'], values['created_by'],
            values['updated_by'], values['created_at'], values['updated_at'],
        ]
    conn.execute(
        f'INSERT INTO {_t("company_memories")} ({", ".join(columns)}) '
        f'VALUES ({", ".join(placeholders)})',
        params,
    )


def _insert_sources(conn, memory_id, source_refs):
    if not source_refs:
        return
    for ref in source_refs:
        source_type = str(ref.get('type') or 'manual')[:40]
        source_path = str(ref.get('path') or '')[:500]
        try:
            source_line = int(ref.get('line') or 0)
        except (TypeError, ValueError):
            source_line = 0
        source_quote = str(ref.get('quote') or ref.get('note') or '')[:4000]
        if is_postgres():
            sql = (
                f'INSERT INTO {_t("memory_sources")} '
                '(organization_id, memory_id, source_type, source_path, source_line, '
                ' source_quote, source_ref, created_at) '
                'VALUES (trosa.compat_org_id(), ?, ?, ?, ?, ?, ?::jsonb, ?::timestamptz) '
                'ON CONFLICT (organization_id, memory_id, source_type, source_path, source_line) '
                'DO NOTHING'
            )
            params = [memory_id, source_type, source_path, source_line, source_quote,
                      _dump(ref), _now_text()]
        else:
            sql = (
                f'INSERT INTO {_t("memory_sources")} '
                '(organization_id, memory_id, source_type, source_path, source_line, '
                ' source_quote, source_ref, created_at) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
                'ON CONFLICT (organization_id, memory_id, source_type, source_path, source_line) '
                'DO NOTHING'
            )
            params = [ORG_ID, memory_id, source_type, source_path, source_line,
                      source_quote, _dump(ref), _now_text()]
        conn.execute(sql, params)


def _active_conflict(conn, topic_key, *, exclude_id=None):
    where, params = _scope()
    sql = (
        f'SELECT * FROM {_t("company_memories")} '
        f"WHERE {where} AND status='active' AND kind IN ('rule', 'price') AND topic_key=?"
    )
    query_params = list(params) + [topic_key]
    if exclude_id:
        sql += ' AND id<>?'
        query_params.append(exclude_id)
    row = conn.execute(sql, query_params).fetchone()
    return _serialize(row) if row else None


def _supersede_row(conn, old_row, new_effective_from, actor, now):
    old_effective_from = _iso(old_row.get('effective_from'))
    if new_effective_from < old_effective_from:
        raise MemoryValidationError('新版本的生效日期不能早于被取代的条目')
    old_effective_to = (
        old_effective_from if new_effective_from == old_effective_from
        else (date.fromisoformat(new_effective_from) - timedelta(days=1)).isoformat()
    )
    before = _snapshot(conn, old_row['id'])
    where, params = _scope()
    conn.execute(
        f'UPDATE {_t("company_memories")} '
        f"SET status='superseded', effective_to={_date_ph()}, updated_by=?, updated_at={_ts_ph()} "
        f'WHERE id=? AND {where}',
        [old_effective_to, actor, now, old_row['id']] + params,
    )
    after = _snapshot(conn, old_row['id'])
    return {'table': 'company_memories', 'id': old_row['id'], 'before': before, 'after': after}


def _update_row(conn, memory_id, updates, actor, now):
    where, params = _scope()
    sets = []
    values = []
    for key, value in updates.items():
        if key in ('applies_when', 'structured', 'source_refs'):
            sets.append(f'{key}={_json_ph()}')
            values.append(_dump(value))
        elif key in ('effective_from', 'effective_to'):
            sets.append(f'{key}={_date_ph()}')
            values.append(value)
        else:
            sets.append(f'{key}=?')
            values.append(value)
    sets.append('updated_by=?')
    values.append(actor)
    sets.append(f'updated_at={_ts_ph()}')
    values.append(now)
    values.extend([memory_id] + params)
    conn.execute(
        f'UPDATE {_t("company_memories")} SET {", ".join(sets)} WHERE id=? AND {where}',
        values,
    )


def _attach_relations(conn, memories, *, include_usage=False):
    if not memories:
        return memories
    ids = [item['id'] for item in memories]
    where, params = _scope()
    marks = ','.join('?' for _ in ids)
    source_rows = conn.execute(
        f'SELECT * FROM {_t("memory_sources")} WHERE {where} AND memory_id IN ({marks}) '
        'ORDER BY id',
        list(params) + ids,
    ).fetchall()
    sources = {}
    for row in source_rows:
        item = _row_dict(row)
        item['source_ref'] = _load(item.get('source_ref'), {})
        item['created_at'] = _iso(item.get('created_at'))
        sources.setdefault(item['memory_id'], []).append(item)
    superseded_by = {}
    for row in conn.execute(
        f'SELECT id, supersedes_id FROM {_t("company_memories")} '
        f'WHERE {where} AND supersedes_id IS NOT NULL',
        list(params),
    ).fetchall():
        superseded_by[str(row['supersedes_id'])] = str(row['id'])
    usage = {}
    if include_usage:
        for row in conn.execute(
            f'SELECT memory_id, count(*) AS usage_count, max(used_at) AS last_used_at '
            f'FROM {_t("memory_usage")} WHERE {where} GROUP BY memory_id',
            list(params),
        ).fetchall():
            usage[str(row['memory_id'])] = {
                'usage_count': int(row['usage_count'] or 0),
                'last_used_at': _iso(row['last_used_at']),
            }
    for item in memories:
        item['sources'] = sources.get(item['id'], [])
        item['superseded_by'] = superseded_by.get(item['id'])
        if include_usage:
            item.update(usage.get(item['id'], {'usage_count': 0, 'last_used_at': None}))
    return memories


# ---------------------------------------------------------------------------
# Public reads
# ---------------------------------------------------------------------------

def get_memory(conn, memory_id, *, include_usage=False):
    row = _fetch_row(conn, memory_id)
    if not row:
        return None
    item = _serialize(row)
    _attach_relations(conn, [item], include_usage=include_usage)
    return item


def list_memories(conn, *, status='all', kind=None, q=None):
    where, params = _scope()
    clauses = [where, "scope='company'"]
    query_params = list(params)
    if status and status != 'all':
        if status not in STATUSES:
            raise MemoryValidationError('状态筛选无效')
        clauses.append('status=?')
        query_params.append(status)
    if kind:
        if kind not in KINDS:
            raise MemoryValidationError('类型筛选无效')
        clauses.append('kind=?')
        query_params.append(kind)
    if q:
        needle = '%' + str(q).strip().lower() + '%'
        clauses.append('(lower(title) LIKE ? OR lower(body) LIKE ? OR lower(topic_key) LIKE ?)')
        query_params.extend([needle, needle, needle])
    rows = conn.execute(
        f'SELECT * FROM {_t("company_memories")} WHERE ' + ' AND '.join(clauses) +
        " ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'draft' THEN 1 "
        "WHEN 'retired' THEN 2 WHEN 'superseded' THEN 3 ELSE 4 END, "
        'CASE kind WHEN \'rule\' THEN 0 WHEN \'price\' THEN 1 WHEN \'strategy\' THEN 2 ELSE 3 END, id',
        query_params,
    ).fetchall()
    memories = [_serialize(row) for row in rows]
    return _attach_relations(conn, memories, include_usage=True)


def _task_match(applies_when, requested, *, require_explicit=False):
    if not requested:
        return True
    raw = applies_when.get('task') if isinstance(applies_when, dict) else None
    if raw is None:
        return not require_explicit
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return not require_explicit
    values = {TASK_ALIASES.get(str(item).strip(), str(item).strip()).lower() for item in raw}
    if not values:
        return not require_explicit
    if values & {'all', 'global', 'any'}:
        return True
    return any(str(item).lower() in values for item in requested)


def _market_match(applies_when, market_line, country):
    raw = applies_when.get('market') if isinstance(applies_when, dict) else None
    if not raw:
        return True
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return True
    values = {str(item).strip().lower() for item in raw if str(item).strip()}
    if not values or values & {'global', '全球', 'all'}:
        return True
    requested = {str(item).strip().lower() for item in (market_line, country) if str(item or '').strip()}
    if not requested:
        return False
    return bool(values & requested)


def _trigger_match(applies_when, trigger):
    if not trigger:
        return True
    raw = applies_when.get('trigger') if isinstance(applies_when, dict) else None
    if not raw:
        return True
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return True
    needle = str(trigger).strip().lower()
    if not needle:
        return True
    for item in raw:
        text = str(item or '').strip().lower()
        if not text:
            continue
        if needle in text or text in needle:
            return True
    return False


def _stage_match(applies_when, stage):
    if not stage:
        return True
    raw = applies_when.get('stage') if isinstance(applies_when, dict) else None
    if not raw:
        return True
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return True
    values = {str(item).strip().lower() for item in raw if str(item).strip()}
    return not values or str(stage).strip().lower() in values


def _entity_match(applies_when, customer_id, prospect_source_id):
    if not isinstance(applies_when, dict):
        return True
    customer_ids = applies_when.get('customer_ids')
    if customer_ids:
        if customer_id in (None, ''):
            return False
        if str(customer_id) not in {str(item) for item in customer_ids}:
            return False
    prospect_ids = applies_when.get('prospect_source_ids')
    if prospect_ids:
        if not prospect_source_id:
            return False
        if str(prospect_source_id) not in {str(item) for item in prospect_ids}:
            return False
    return True


def query_memories(conn, *, for_service=None, tasks=None, member=None,
                   customer_id=None, prospect_source_id=None, country=None,
                   market_line=None, stage=None, trigger=None, as_of=None):
    """Return the active, effective memories for one Sela service call.

    Only ``status='active'`` rows whose ``effective_from`` has arrived (and
    whose ``effective_to`` has not passed) are considered.  Class 1 entries
    (rules and prices) are always returned in full; strategies and precedents
    are filtered by ``applies_when``.  Member habits are not part of step 1.
    """
    service = str(for_service or '').strip().lower() or None
    if service and service not in TASKS:
        raise MemoryValidationError('for 参数无效')
    requested_tasks = _normalize_tasks(tasks)
    today = _today()
    as_of_value = _validate_date(as_of, field='as_of', default=today)
    if as_of_value > today:
        raise MemoryValidationError('as_of 不能晚于今天')
    where, params = _scope()
    rows = conn.execute(
        f'SELECT * FROM {_t("company_memories")} '
        f"WHERE {where} AND scope='company' AND status='active' "
        f'AND effective_from <= {_date_ph()} '
        f'AND (effective_to IS NULL OR effective_to >= {_date_ph()}) '
        'ORDER BY id',
        list(params) + [as_of_value, as_of_value],
    ).fetchall()
    memories = [_serialize(row) for row in rows]

    seen_topics = {}
    for item in memories:
        if item['kind'] in ('rule', 'price'):
            key = item['topic_key']
            seen_topics.setdefault(key, []).append(item['id'])
    duplicates = {key: ids for key, ids in seen_topics.items() if len(ids) > 1}
    if duplicates:
        raise MemoryConflictError(
            '同一主题存在多条生效规则或价格，已停止返回',
            details={'duplicates': duplicates},
        )

    rules, strategies, precedents = [], [], []
    for item in memories:
        kind = item['kind']
        applies_when = item['applies_when'] if isinstance(item['applies_when'], dict) else {}
        if kind in ('rule', 'price'):
            if requested_tasks:
                if not _task_match(applies_when, requested_tasks, require_explicit=False):
                    continue
            elif service == 'followup':
                if not _task_match(applies_when, ['followup'], require_explicit=True):
                    continue
            rules.append(item)
            continue
        if requested_tasks:
            if not _task_match(applies_when, requested_tasks, require_explicit=False):
                continue
        elif service:
            if not _task_match(applies_when, [service], require_explicit=False):
                continue
        if not _market_match(applies_when, market_line, country):
            continue
        if not _trigger_match(applies_when, trigger):
            continue
        if not _stage_match(applies_when, stage):
            continue
        if not _entity_match(applies_when, customer_id, prospect_source_id):
            continue
        if kind == 'strategy':
            strategies.append(item)
        elif kind == 'precedent':
            precedents.append(item)

    rules.sort(key=lambda item: (0 if item['kind'] == 'rule' else 1, item['id']))
    strategies.sort(key=lambda item: item['id'])
    precedents.sort(key=lambda item: item['id'])
    index = [
        {'id': item['id'], 'kind': item['kind'], 'title': item['title'], 'summary': item['summary']}
        for item in rules
    ]
    return {
        'success': True,
        'as_of': as_of_value,
        'for': service,
        'member': member,
        'filters': {
            'task': requested_tasks,
            'customer_id': customer_id,
            'prospect_source_id': prospect_source_id,
            'country': country,
            'market_line': market_line,
            'stage': stage,
            'trigger': trigger,
        },
        'rules': rules,
        'strategies': strategies,
        'precedents': precedents,
        'habits': [],
        'index': index,
        'counts': {
            'rules': len(rules),
            'strategies': len(strategies),
            'precedents': len(precedents),
            'habits': 0,
        },
    }


# ---------------------------------------------------------------------------
# Public writes
# ---------------------------------------------------------------------------

def create_memory(conn, *, actor, kind, topic_key='', title, body, applies_when=None,
                  structured=None, effective_from=None, status='active', source='manual',
                  source_refs=None, migration_batch=None, supersedes_id=None,
                  replace_active=False, confirmed_by=None, confirmed_at=None):
    actor = _text(actor, field='操作人', maximum=80)
    kind = _validate_kind(kind, writable=True)
    topic_key = _validate_topic_key(topic_key, kind)
    title = _text(title, field='标题', maximum=MAX_TITLE)
    body = _text(body, field='正文', maximum=MAX_BODY)
    applies_when = _normalize_applies_when(applies_when)
    structured = _normalize_structured(structured, kind)
    source_refs = _normalize_source_refs(source_refs)
    effective_from = _validate_date(effective_from, field='生效日期', default=_today())
    status = str(status or 'active').strip().lower()
    if status not in ('draft', 'active'):
        raise MemoryValidationError('新建记忆只能是草案或生效状态')
    source = str(source or 'manual').strip().lower()
    if source not in SOURCES:
        raise MemoryValidationError('来源类型无效')
    now = _now_text()
    if status == 'active':
        confirmed_by = str(confirmed_by or actor).strip() or actor
        confirmed_at = str(confirmed_at or now)
    else:
        confirmed_by = None
        confirmed_at = None

    target = None
    if supersedes_id:
        target = _fetch_row(conn, str(supersedes_id), for_update=True)
        if not target:
            raise MemoryValidationError('被取代的记忆不存在')
        if target['kind'] != kind:
            raise MemoryValidationError('只能取代同类型的记忆')
        if target['status'] != 'active':
            raise MemoryValidationError('被取代的记忆不是生效状态')
        if target['topic_key'] and topic_key and target['topic_key'] != topic_key:
            raise MemoryValidationError('被取代的记忆主题键不一致')
        if not topic_key:
            topic_key = target['topic_key']
        if effective_from < _iso(target['effective_from']):
            raise MemoryValidationError('新版本的生效日期不能早于被取代的条目')

    changes = []
    supersede_target = target if (target and status == 'active') else None
    if status == 'active' and kind in ('rule', 'price'):
        existing = _active_conflict(conn, topic_key, exclude_id=supersede_target['id'] if supersede_target else None)
        if existing:
            if not replace_active:
                raise MemoryConflictError(
                    f'同主题已有生效条目 {existing["id"]}，确认替换后再保存',
                    details={'existing': existing},
                )
            if effective_from < existing['effective_from']:
                raise MemoryValidationError('新版本的生效日期不能早于被取代的条目')
            if supersede_target and supersede_target['id'] != existing['id']:
                raise MemoryConflictError(
                    f'同主题已有生效条目 {existing["id"]}，请先停用它或指定它作为被取代条目',
                    details={'existing': existing},
                )
            supersede_target = _fetch_row(conn, existing['id'], for_update=True)
            supersedes_id = supersede_target['id']

    if supersede_target:
        changes.append(_supersede_row(conn, supersede_target, effective_from, actor, now))
        supersedes_id = supersede_target['id']

    memory_id = _next_id(conn, kind)
    values = {
        'id': memory_id,
        'scope': 'company',
        'topic_key': topic_key,
        'kind': kind,
        'title': title,
        'body': body,
        'applies_when': applies_when,
        'structured': structured,
        'status': status,
        'effective_from': effective_from,
        'effective_to': None,
        'supersedes_id': supersedes_id or None,
        'source': source,
        'source_refs': source_refs,
        'migration_batch': migration_batch,
        'confirmed_by': confirmed_by,
        'confirmed_at': confirmed_at,
        'created_by': actor,
        'updated_by': actor,
        'created_at': now,
        'updated_at': now,
    }
    _insert_memory_row(conn, values)
    _insert_sources(conn, memory_id, source_refs)
    after = _snapshot(conn, memory_id)
    changes.append({'table': 'company_memories', 'id': memory_id, 'before': None, 'after': after})
    return {'memory': get_memory(conn, memory_id), 'changes': changes}


def update_memory(conn, memory_id, *, actor, changes, replace_active=False):
    actor = _text(actor, field='操作人', maximum=80)
    existing = _fetch_row(conn, memory_id, for_update=True)
    if not existing:
        raise MemoryNotFoundError()
    if existing['status'] not in ('draft', 'active'):
        raise MemoryConflictError('已停用或已被取代的记忆不能修改')
    if not isinstance(changes, dict):
        raise MemoryValidationError('修改内容必须是对象')
    allowed = {'title', 'body', 'applies_when', 'structured', 'effective_from', 'topic_key'}
    unknown = set(changes) - allowed
    if unknown:
        raise MemoryValidationError('包含不能修改的字段：' + ', '.join(sorted(unknown)))
    kind = existing['kind']
    updates = {}
    if 'title' in changes:
        updates['title'] = _text(changes['title'], field='标题', maximum=MAX_TITLE)
    if 'body' in changes:
        updates['body'] = _text(changes['body'], field='正文', maximum=MAX_BODY)
    if 'applies_when' in changes:
        updates['applies_when'] = _normalize_applies_when(changes['applies_when'])
    if 'structured' in changes:
        updates['structured'] = _normalize_structured(changes['structured'], kind)
    if 'effective_from' in changes:
        updates['effective_from'] = _validate_date(changes['effective_from'], field='生效日期')
    if 'topic_key' in changes:
        new_topic = _validate_topic_key(changes['topic_key'], kind)
        if new_topic != existing['topic_key']:
            if existing['status'] == 'active' and kind in ('rule', 'price'):
                raise MemoryValidationError('生效中的规则或价格不能改主题键，请新建一条替换')
            updates['topic_key'] = new_topic

    now = _now_text()
    change_list = []
    if 'effective_from' in updates and existing.get('supersedes_id'):
        target = _fetch_row(conn, existing['supersedes_id'], for_update=True)
        if target:
            if updates['effective_from'] < _iso(target['effective_from']):
                raise MemoryValidationError('新版本的生效日期不能早于被取代的条目')
            old_to = (
                _iso(target['effective_from']) if updates['effective_from'] == _iso(target['effective_from'])
                else (date.fromisoformat(updates['effective_from']) - timedelta(days=1)).isoformat()
            )
            if _iso(target.get('effective_to')) != old_to:
                before_target = _snapshot(conn, target['id'])
                where, params = _scope()
                conn.execute(
                    f'UPDATE {_t("company_memories")} '
                    f'SET effective_to={_date_ph()}, updated_by=?, updated_at={_ts_ph()} '
                    f'WHERE id=? AND {where}',
                    [old_to, actor, now, target['id']] + params,
                )
                after_target = _snapshot(conn, target['id'])
                change_list.append({
                    'table': 'company_memories', 'id': target['id'],
                    'before': before_target, 'after': after_target,
                })

    before = _snapshot(conn, memory_id)
    if updates:
        _update_row(conn, memory_id, updates, actor, now)
    else:
        where, params = _scope()
        conn.execute(
            f'UPDATE {_t("company_memories")} SET updated_by=?, updated_at={_ts_ph()} '
            f'WHERE id=? AND {where}',
            [actor, now, memory_id] + params,
        )
    after = _snapshot(conn, memory_id)
    change_list.append({'table': 'company_memories', 'id': memory_id, 'before': before, 'after': after})
    return {'memory': get_memory(conn, memory_id), 'changes': change_list}


def activate_memory(conn, memory_id, *, actor, effective_from=None, replace_active=False,
                    confirmed_by=None):
    actor = _text(actor, field='操作人', maximum=80)
    existing = _fetch_row(conn, memory_id, for_update=True)
    if not existing:
        raise MemoryNotFoundError()
    if existing['status'] == 'active':
        raise MemoryConflictError('这条记忆已经是生效状态')
    if existing['status'] != 'draft':
        raise MemoryConflictError('已停用或已被取代的记忆不能重新生效')
    kind = existing['kind']
    new_effective_from = _validate_date(
        effective_from if effective_from not in (None, '') else existing['effective_from'],
        field='生效日期',
    )
    now = _now_text()
    change_list = []
    supersedes_id = existing.get('supersedes_id')
    supersede_target = None
    if supersedes_id:
        target = _fetch_row(conn, supersedes_id, for_update=True)
        if not target:
            raise MemoryValidationError('被取代的记忆不存在')
        if target['status'] == 'active':
            supersede_target = target
        elif target['status'] == 'superseded':
            if new_effective_from < _iso(target['effective_from']):
                raise MemoryValidationError('新版本的生效日期不能早于被取代的条目')
            old_to = (
                _iso(target['effective_from']) if new_effective_from == _iso(target['effective_from'])
                else (date.fromisoformat(new_effective_from) - timedelta(days=1)).isoformat()
            )
            if _iso(target.get('effective_to')) != old_to:
                before_target = _snapshot(conn, target['id'])
                where, params = _scope()
                conn.execute(
                    f'UPDATE {_t("company_memories")} '
                    f'SET effective_to={_date_ph()}, updated_by=?, updated_at={_ts_ph()} '
                    f'WHERE id=? AND {where}',
                    [old_to, actor, now, target['id']] + params,
                )
                after_target = _snapshot(conn, target['id'])
                change_list.append({
                    'table': 'company_memories', 'id': target['id'],
                    'before': before_target, 'after': after_target,
                })
        else:
            raise MemoryValidationError('被取代的记忆不是生效状态')

    if kind in ('rule', 'price'):
        existing_active = _active_conflict(
            conn, existing['topic_key'],
            exclude_id=supersede_target['id'] if supersede_target else None,
        )
        if existing_active:
            if not replace_active:
                raise MemoryConflictError(
                    f'同主题已有生效条目 {existing_active["id"]}，确认替换后再生效',
                    details={'existing': existing_active},
                )
            if new_effective_from < existing_active['effective_from']:
                raise MemoryValidationError('新版本的生效日期不能早于被取代的条目')
            if supersede_target and supersede_target['id'] != existing_active['id']:
                raise MemoryConflictError(
                    f'同主题已有生效条目 {existing_active["id"]}，请先停用它',
                    details={'existing': existing_active},
                )
            supersede_target = _fetch_row(conn, existing_active['id'], for_update=True)
            supersedes_id = supersede_target['id']

    if supersede_target:
        change_list.append(_supersede_row(conn, supersede_target, new_effective_from, actor, now))

    before = _snapshot(conn, memory_id)
    updates = {
        'status': 'active',
        'effective_from': new_effective_from,
        'effective_to': None,
        'supersedes_id': supersedes_id or None,
        'confirmed_by': str(confirmed_by or actor).strip() or actor,
        'confirmed_at': now,
    }
    _update_row(conn, memory_id, updates, actor, now)
    after = _snapshot(conn, memory_id)
    change_list.append({'table': 'company_memories', 'id': memory_id, 'before': before, 'after': after})
    return {'memory': get_memory(conn, memory_id), 'changes': change_list}


def retire_memory(conn, memory_id, *, actor, effective_to=None, reason=''):
    actor = _text(actor, field='操作人', maximum=80)
    existing = _fetch_row(conn, memory_id, for_update=True)
    if not existing:
        raise MemoryNotFoundError()
    if existing['status'] not in ('active', 'draft'):
        raise MemoryConflictError('只有生效中或草案记忆可以停用')
    today = _today()
    end_date = _validate_date(effective_to, field='失效日期', default=today)
    if end_date < _iso(existing['effective_from']):
        end_date = _iso(existing['effective_from'])
    now = _now_text()
    before = _snapshot(conn, memory_id)
    _update_row(conn, memory_id, {
        'status': 'retired',
        'effective_to': end_date,
    }, actor, now)
    after = _snapshot(conn, memory_id)
    return {
        'memory': get_memory(conn, memory_id),
        'changes': [{'table': 'company_memories', 'id': memory_id, 'before': before, 'after': after}],
    }


def bulk_activate(conn, memory_ids, *, actor, replace_active=False):
    if not isinstance(memory_ids, (list, tuple)) or not memory_ids:
        raise MemoryValidationError('请选择要生效的草案')
    seen = []
    for memory_id in memory_ids:
        value = str(memory_id or '').strip()
        if value and value not in seen:
            seen.append(value)
    if not seen:
        raise MemoryValidationError('请选择要生效的草案')
    memories = []
    changes = []
    for memory_id in seen:
        result = activate_memory(
            conn, memory_id, actor=actor, replace_active=replace_active,
        )
        memories.append(result['memory'])
        changes.extend(result['changes'])
    return {'memories': memories, 'changes': changes}


def record_usage(conn, *, memory_ids, run_id, agent, member='', run_record_path='',
                 metadata=None):
    run_id = _text(run_id, field='run_id', maximum=200)
    agent = _text(agent, field='agent', maximum=40)
    if agent not in TASKS:
        raise MemoryValidationError('agent 参数无效')
    if not isinstance(memory_ids, (list, tuple)) or not memory_ids:
        raise MemoryValidationError('memory_ids 不能为空')
    if metadata is None:
        metadata = {}
    if not isinstance(metadata, dict):
        raise MemoryValidationError('metadata 必须是对象')
    if len(_dump(metadata)) > MAX_JSON:
        raise MemoryValidationError('metadata 过长')
    now = _now_text()
    inserted = 0
    for raw_id in memory_ids:
        memory_id = str(raw_id or '').strip()
        if not memory_id:
            continue
        if not _fetch_row(conn, memory_id):
            raise MemoryValidationError(f'记忆 {memory_id} 不存在')
        if is_postgres():
            sql = (
                f'INSERT INTO {_t("memory_usage")} '
                '(organization_id, memory_id, run_id, agent, member, run_record_path, '
                ' metadata, used_at) '
                'VALUES (trosa.compat_org_id(), ?, ?, ?, ?, ?, ?::jsonb, ?::timestamptz) '
                'ON CONFLICT (organization_id, run_id, memory_id) DO NOTHING'
            )
            params = [memory_id, run_id, agent, str(member or ''), str(run_record_path or ''),
                      _dump(metadata), now]
        else:
            sql = (
                f'INSERT INTO {_t("memory_usage")} '
                '(organization_id, memory_id, run_id, agent, member, run_record_path, '
                ' metadata, used_at) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
                'ON CONFLICT (organization_id, run_id, memory_id) DO NOTHING'
            )
            params = [ORG_ID, memory_id, run_id, agent, str(member or ''),
                      str(run_record_path or ''), _dump(metadata), now]
        cursor = conn.execute(sql, params)
        inserted += max(0, int(getattr(cursor, 'rowcount', 0) or 0))
    return {'inserted': inserted}
