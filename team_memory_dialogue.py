"""Natural-language memory from the customer dialogue.

Everything a person says in the permanent customer conversation is already a
Trosa record.  This module reads the newest human message for the memory moves
the design allows without any review queue:

* a customer fact —「客户主要做透明板」「客户要求短邮件」— recorded as a shared
  customer trait (a stated correction replaces the old version);
* a personal preference —「以后别用 Following 开头」— recorded as that member's
  own habit, optionally bound to one customer (「以后给这家客户写短一点」);
* a this-round instruction —「这封控制在 80 词」— reported back so the UI can
  show it was understood, but never stored: a one-off limit is not a habit.

The parser is deliberately conservative.  Customer mail quoted into the
conversation never instructs the system (the caller passes only the human's own
message); a question, a guess or an uncertain statement is skipped; a bare
「好像换采购了」 keeps its uncertainty and is not written as fact.  Nothing
here sends email or changes a customer field: traits feed drafts, habits feed
style, and a run-local limit only applies to the message that carries it.
"""

from __future__ import annotations

import re

import team_memory

MAX_NOTES = 8

# 「记住」「记一下」「记下来」「别忘」 and the correction forms「记错了」「纠正」
_REMEMBER = re.compile(r'(记住|记一下|记下来|记下|帮我记|请记|要记得|别忘了)')
_CORRECT = re.compile(r'(记错|记错了|不对|改成|纠正|应该不是|说错了|改一下这个记忆|已转做|转做|不再做)')
_DELETE = re.compile(r'(忘掉|忘了吧|删掉这条记忆|删除这条记忆|别记住这个|不要记这个)')
_HABIT_CUE = re.compile(
    r'(以后|今后|下次|往后|别再|不要再用|不用再|不要再写|别用|不要用|别写|不要写|开头|署名|称(呼)?我|'
    r'邮件别|回信别|写短|写长|短一点|长一点|更短|更长|语气|口吻|称呼|落款|签名)',
    re.IGNORECASE)
_CUSTOMER_CUE = re.compile(
    r'(客户|这家|那家|他们|对方|采购|老板|主要做|主营|主要生产|主做|只做|专做|也做|要找|需要|想要|'
    r'询过|问过|说过|要求|偏好|习惯用|市场|国家|产品)')
_MY_CUE = re.compile(r'(^我|我们|给我|帮我|我的|本人)')
#「给这家客户写短一点」/「对他们回信简短些」: a personal rule limited to one customer.
_CUSTOMER_SCOPED_HABIT = re.compile(
    r'(?:给|对|跟|帮)(?:这家|该|这个|那家|此)?客户(?:写|回|发|回复|写邮件)?')
#「客户主要做透明板」「客户要求短邮件」: a plain, certain statement of customer fact.
_CUSTOMER_STATEMENT = re.compile(
    r'(?:^|[，,、])(?:客户|他们|对方|这家|那家)(?:主要|只|专|也)?'
    r'(?:做|生产|主营|采购|要求|需要|想要|偏好|在|位于|是)')
# 「已转做磨砂板，不再做透明板」: the old subject value leaves use, it is not
# an additional fact beside the old one.
_REPLACES = re.compile(r'(不再做|已经不做|已不|转做|已转|改做|换成|不做)')
_UNCERTAIN = re.compile(r'(好像|可能|似乎|大概|不确定|听说|但不确定|记不清|\?)')
_QUESTION = re.compile(r'[?？]\s*$|(?:是不是|吗\s*$|呢\s*$)')
# A whole-sentence acknowledgement of a human correction.  It changes no
# value by itself; the corrected content comes in another clause or message.
_BARE_CORRECTION = re.compile(r'^(?:你|那)?(?:记错|记错了|不对|说错|纠正)[了啦吧啊]?$')

# Split on sentence punctuation, keeping a clause that still contains the cue.
_CLAUSE_SPLIT = re.compile(r'[。！？!?；;\n]+')
_COMMA_SPLIT = re.compile(r'[，,]')
# The start of a clause that is its own move (a new habit/instruction), so a
# comma before it splits instead of joining.
_NEW_MOVE = re.compile(
    r'^(?:以后|今后|下次|往后|记住|记一下|记下|帮我记|请记|你记错|记错了|那记错|不对|说错|纠正|'
    r'别再|不要|不用|这封|这次|确认)')
#「客户做透明板，客户在巴西」: a fresh customer subject after a comma starts a
# new fact, not a continuation of the previous one.
_CUSTOMER_SUBJECT_MOVE = re.compile(r'^(?:客户|他们|对方|这家|那家|它)')
_CUSTOMER_SUBJECT_ANY = re.compile(r'(?:客户|他们|对方|这家|那家)')

# Personal preferences that also have a program-side check in Sela's
# ``lean_rules``.  The key is the habitual topic so repeated statements
# replace rather than pile up.
_AVOID_OPENING_RULES = (
    ('following', re.compile(r'(?:别|不要|不用|别再|不要再用|不用再)(?:用|以|拿)?\s*following|following\s*(?:开头|begin)', re.I),
     '不要用 Following 开头', {'avoid_openings': ['Following']}),
    ('hope_this_finds_you', re.compile(r'(?:别|不要|不用|别再)(?:用|写)?\s*hope this finds you', re.I),
     '不要用 Hope this finds you well 开头', {'avoid_openings': ['Hope this finds you well']}),
    ('i_am_writing_to', re.compile(r'(?:别|不要|不用)(?:用|写)?\s*i am writing to', re.I),
     '不要用 I am writing to 开头', {'avoid_openings': ['I am writing to']}),
    ('we_are_a_manufacturer', re.compile(r'(?:别|不要|不用)(?:用|写)?\s*we are a manufacturer', re.I),
     '不要用 We are a manufacturer 开头', {'avoid_openings': ['We are a manufacturer']}),
)
_WORD_LIMIT = re.compile(r'(\d{2,4})\s*(?:个)?\s*(?:词|words?)\s*(?:以内|以下|之内|左右)?')
_SHORTEN = re.compile(r'(?:写|回)?(?:短一点|更短|简短|短些|写短)')
_LONGER = re.compile(r'(?:写|回)?(?:长一点|更长|详细一点|写长)')
#「这封」「这次」「本轮」: the instruction is about this draft only.
_RUN_LOCAL = re.compile(r'(这封|这次|本轮|这一封|这一版|这份|这篇)')


def _clauses(text):
    for part in _CLAUSE_SPLIT.split(str(text or '')):
        part = part.strip()
        if not part:
            continue
        # Commas join one thought ("客户主要做透明板，只做超市渠道"); a comma is
        # a boundary only where the next piece starts a new move.
        pieces = [piece.strip() for piece in _COMMA_SPLIT.split(part) if piece.strip()]
        buffer = ''
        for piece in pieces:
            starts_new = bool(_NEW_MOVE.search(piece)) or (
                bool(_CUSTOMER_SUBJECT_MOVE.search(piece))
                and bool(_CUSTOMER_SUBJECT_ANY.search(buffer)))
            if buffer and not starts_new:
                buffer = buffer + '，' + piece
            else:
                if buffer:
                    yield buffer
                buffer = piece
        if buffer:
            yield buffer


def _strip_punct(value):
    return re.sub(r'^[\s，,。.;；:：\-—、]+|[\s，,。.;；:：\-—、]+$', '', str(value or ''))


def habit_rules(text):
    """Habits the sentence asks for, as ``[(topic_key, content, structured)]``.

    A rule that names only *this* letter (「这封控制在 80 词」) is returned by
    ``run_rules`` instead.
    """
    out = []
    for key, pattern, content, structured in _AVOID_OPENING_RULES:
        if pattern.search(text):
            out.append((f'avoid_opening_{key}', content, structured))
    limit = _WORD_LIMIT.search(text)
    if limit and (_REMEMBER.search(text) or _HABIT_CUE.search(text)):
        value = int(limit.group(1))
        if 10 <= value <= 2000:
            out.append(('reply_max_words', f'回信控制在 {value} 词以内',
                        {'max_words': value}))
    if _SHORTEN.search(text) and (_REMEMBER.search(text) or _HABIT_CUE.search(text)):
        out.append(('reply_shorter', '回信写短一点', {'tone': 'short'}))
    if _LONGER.search(text) and (_REMEMBER.search(text) or _HABIT_CUE.search(text)):
        out.append(('reply_longer', '回信写详细一点', {'tone': 'detailed'}))
    return out


def run_rules(text):
    """Requirements for one run only (this letter), not remembered as a habit."""
    out = []
    limit = _WORD_LIMIT.search(text)
    if limit and _RUN_LOCAL.search(text):
        value = int(limit.group(1))
        if 10 <= value <= 2000:
            out.append({'kind': 'max_words', 'value': value,
                        'text': f'这封控制在 {value} 词以内'})
    return out


def _is_habit_clause(clause):
    if not _HABIT_CUE.search(clause):
        return False
    if _RUN_LOCAL.search(clause):
        return False
    if _CUSTOMER_SCOPED_HABIT.search(clause):
        return True
    if not (_MY_CUE.search(clause) or _REMEMBER.search(clause) or _CORRECT.search(clause)):
        # "别用 Following 开头" has no "我" but is still the member's own rule;
        # "客户说别用…" is the customer's rule, not a personal habit.
        return not _CUSTOMER_CUE.search(clause)
    return True


def _fact_subject(content):
    """A hint for the trait key: the statement's subject, not its value.

    「客户主要做透明板」→ ``fact_产品`` so the same subject said again (or
    corrected) lands on the same topic key instead of piling up rows.
    """
    text = str(content or '')
    if re.search(r'(做|生产|主营|产品|渠道|市场|采购|材质)', text):
        return 'fact_product'
    if re.search(r'(国家|位于|在[^ ]{1,6}(?:国|州|市)|地区|市场)', text):
        return 'fact_market'
    if re.search(r'(要求|偏好|习惯|喜欢|不喜欢|接受|不接受)', text):
        return 'fact_preference'
    return 'fact'


def _customer_fact(content):
    text = _strip_punct(content)
    text = re.sub(r'^(?:请|帮我|麻烦)?(?:记住|记一下|记下来|记下)[:：,，]?\s*', '', text)
    text = re.sub(r'^(?:你|那)?(?:记错|说错|纠正|不对)[了啦吧啊]?[:：,，]?\s*', '', text)
    # Normalise the subject to 「客户」 so a shared memory reads the same to a
    # colleague who never saw the pronoun; keep its qualifier (客户主要做…).
    text = re.sub(r'^(?:客户|这家|那家|他们|对方)(?:他们)?', '客户', text)
    # 「客户不做透明板，做磨砂板」 states the new value; the negated half only
    # says which old version it replaces, so it is dropped when a value remains.
    parts = [part.strip() for part in _COMMA_SPLIT.split(text) if part.strip()]
    kept = [part for part in parts
            if not re.match(r'^(?:客户)?(?:不再?|已经不|已不)(?:做|生产|主营)', part)
            or re.match(r'^(?:客户)?(?:已经不|已不|不)(?:再)?做', part) and len(parts) == 1]
    if kept and len(kept) < len(parts):
        text = '，'.join(kept)
    return _strip_punct(text)


def parse(text, *, has_customer=True):
    """Turn one human message into ``{"traits": [...], "habits": [...]}``.

    Each entry carries ``content``, ``topic_key``, ``structured`` and the
    flags the writer needs (``correction`` for traits, ``customer_scoped`` for
    habits).  ``parse`` never writes anything.
    """
    raw = str(text or '').strip()
    if not raw:
        return {'traits': [], 'habits': [], 'run': [], 'delete': False, 'notes': []}
    traits = []
    habits = []
    run = run_rules(raw)
    noted_correction = False
    for clause in list(_clauses(raw))[:MAX_NOTES]:
        if _BARE_CORRECTION.search(_strip_punct(clause)):
            noted_correction = True
            continue
        if _UNCERTAIN.search(clause) or _QUESTION.search(clause):
            # A guess keeps its uncertainty and never becomes a fact; a
            # question asks, it does not state.
            continue
        matched = habit_rules(clause)
        if _RUN_LOCAL.search(clause):
            # 「这封控制在 80 词」is this round's limit, not a standing habit.
            matched = [rule for rule in matched if rule[0] != 'reply_max_words']
            run_scoped = run_rules(clause)
            seen = {item['kind'] for item in run}
            run.extend(item for item in run_scoped if item['kind'] not in seen)
        if matched and (_is_habit_clause(clause) or _REMEMBER.search(clause)):
            scoped = bool(_CUSTOMER_SCOPED_HABIT.search(clause))
            for key, content, structured in matched:
                habits.append({'content': content, 'topic_key': key, 'structured': structured,
                               'customer_scoped': scoped,
                               'evidence': [{'type': 'dialogue_clause', 'quote': clause[:400]}]})
            continue
        if not has_customer:
            continue
        if _is_habit_clause(clause):
            # A general instruction in the member's own words ("以后开头直接说事")
            # is still a personal habit; keep the clause as its content.
            body = _strip_punct(clause)
            body = re.sub(r'^(?:以后|今后|下次|往后)[，,]?\s*', '', body)
            if len(body) >= 2:
                habits.append({'content': body[:400],
                               'topic_key': team_memory.derive_topic_key(body, kind='habit'),
                               'structured': {}, 'customer_scoped': False,
                               'evidence': [{'type': 'dialogue_clause', 'quote': clause[:400]}]})
            continue
        stated = bool(_CUSTOMER_CUE.search(clause)) and (
            _REMEMBER.search(clause) or _CORRECT.search(clause)
            or _CUSTOMER_STATEMENT.search(clause))
        if stated:
            content = _customer_fact(clause)
            if len(content) >= 2:
                correction = bool(_CORRECT.search(clause) or noted_correction)
                noted_correction = False
                traits.append({
                    'content': content,
                    'topic_key': team_memory.derive_topic_key(
                        content, kind='fact', hint=_fact_subject(content)).lower(),
                    'evidence': [{'type': 'dialogue_clause', 'quote': clause[:400]}],
                    'correction': correction,
                    'replaces': bool(_REPLACES.search(clause)),
                })
            continue
    if _DELETE.search(raw):
        pass
    return {'traits': traits[:MAX_NOTES], 'habits': habits[:MAX_NOTES],
            'run': run, 'delete': bool(_DELETE.search(raw)),
            'notes': ['delete'] if _DELETE.search(raw) else []}


def _grams(value):
    text = re.sub(r'[\s，,。.;；:：\-—、！!？?]', '', str(value or ''))
    return {text[i:i + 2] for i in range(max(0, len(text) - 1))} or ({text} if text else set())


def _similarity(left, right):
    """Shared character bigrams, as ``(count, ratio_of_shorter)``."""
    a, b = _grams(left), _grams(right)
    if not a or not b:
        return 0, 0.0
    shared = len(a & b)
    return shared, shared / max(1, min(len(a), len(b)))


def _same_topic(existing, content):
    shared, ratio = _similarity(existing.get('content'), content)
    return shared >= 2 and ratio >= 0.4


def _latest_subject_trait(active, topic_key):
    """The newest active row of the same subject (``fact_product_…`` → product)."""
    prefix = str(topic_key or '').split('_')[0]
    subject = '_'.join(str(topic_key or '').split('_')[:2])
    candidates = [row for row in active
                  if str(row.get('topic_key') or '').startswith(subject + '_')
                  or str(row.get('topic_key') or '') == subject]
    if not candidates and prefix:
        candidates = [row for row in active
                      if str(row.get('topic_key') or '').startswith(prefix + '_')]
    if not candidates:
        return None
    return max(candidates, key=lambda row: str(row.get('updated_at') or ''))


def _write_traits(conn, *, customer_id, member, traits, active, thread_id,
                  source_message_id):
    """Write parsed customer facts: same topic replaces, same fact merges."""
    written, merged, blocked, entities = [], [], [], []
    for trait in traits:
        same = next((row for row in active if _same_topic(row, trait['content'])), None)
        if (same is not None
                and str(same.get('content') or '').strip() == trait['content'].strip()):
            # The same fact said again: one row, the source is kept.
            merged.append({'kind': 'customer_trait', 'id': same['id'],
                           'content': same['content'], 'deduplicated': True})
            continue
        supersedes = None
        topic_key = trait['topic_key']
        if same is None and trait.get('replaces'):
            # A stated replacement names the new value in words that do not
            # overlap the old one ("做磨砂板" vs "做透明板").  The subject is
            # the same, so the newest active row of that subject leaves use.
            same = _latest_subject_trait(active, topic_key)
        if same is not None:
            # A restatement/correction of the same subject replaces it; a new
            # version never lives beside the old one.
            supersedes = same['id']
            topic_key = same['topic_key']
        try:
            item, created_entities = team_memory.create_trait(
                conn, actor=member, customer_id=customer_id,
                topic_key=topic_key, content=trait['content'],
                source_kind='human_correction' if (trait['correction'] or supersedes)
                else 'human_statement',
                evidence=trait['evidence'] + [{'type': 'message', 'id': source_message_id,
                                               'thread_id': thread_id}],
                source_thread_id=thread_id,
                source_message_id=source_message_id,
                supersedes_id=supersedes,
                confirmed=True)
            entities.extend(created_entities or [])
            written.append({'kind': 'customer_trait', 'id': item['id'],
                            'content': item['content'], 'topic_key': item['topic_key']})
        except team_memory.Conflict as exc:
            blocked.append({'kind': 'customer_trait', 'reason': exc.message,
                            'topic_key': topic_key})
    return {'written': written, 'merged': merged, 'blocked': blocked,
            'entities': entities}


def apply(conn, *, thread_id, customer_id, member, text, source_message_id=None):
    """Record what the message says, inside the caller's transaction.

    ``member`` is the authenticated sender (never a model-supplied name).
    Returns a compact receipt: what was written, what was merged, what was
    skipped and why.
    """
    parsed = parse(text, has_customer=customer_id is not None)
    written = []
    blocked = []
    merged = []
    active = []
    if customer_id is not None:
        try:
            active = team_memory.list_traits(conn, customer_id=customer_id, status='active')
        except team_memory.TeamMemoryError:
            active = []
    if source_message_id:
        # The same message delivered twice (retry, replay, delayed event) is
        # one memory.  A row it already produced is reported as merged; the
        # update never runs twice and never doubles the evidence.
        try:
            all_traits = (team_memory.list_traits(conn, customer_id=customer_id, status='all')
                          if customer_id is not None else [])
        except team_memory.TeamMemoryError:
            all_traits = []
        # A row already produced by this message still counts as "handled",
        # even if a delete retired it: a replay must not resurrect it, and the
        # suppression is the second, independent guard for that.
        same_source = [row for row in all_traits
                       if str(row.get('source_message_id') or '') == str(source_message_id)]
        seen_habits = [row for row in team_memory.list_habits(
            conn, member=member, status='all', limit=200)
            if any(str((entry or {}).get('id') or '') == str(source_message_id)
                   for entry in row.get('evidence') or [] if isinstance(entry, dict))]
        parsed['habits'] = [habit for habit in parsed['habits']
                            if not any(_same_topic(row, habit['content']) for row in seen_habits)]
        if same_source and parsed['traits']:
            # The message is already handled.  Anything still matching one of
            # its rows is fully processed (including "then it was deleted");
            # only a clause it never produced may go through — where the
            # suppression still blocks a deleted topic.
            parsed['traits'] = [trait for trait in parsed['traits']
                                if not any(_same_topic(row, trait['content'])
                                           for row in same_source + all_traits)]
            for row in same_source:
                merged.append({'kind': 'customer_trait', 'id': row['id'],
                               'content': row['content']})
    entities = []
    if parsed.get('delete'):
        # A spoken「忘掉…」names the memory in words: only an active row whose
        # exact content is quoted is retired, never a guessed topic.
        needle = str(text or '').strip().lower()
        removed_ids = set()
        for row in list(active):
            content = str(row.get('content') or '').strip()
            if len(content) < 2 or content.lower() not in needle:
                continue
            item, outcome = team_memory.delete_trait(
                conn, row['id'], actor=member, reason='dialogue_delete')
            entities.extend(outcome.get('entities') or [])
            removed_ids.add(row['id'])
            written.append({'kind': 'customer_trait', 'id': item['id'],
                            'content': item['content'], 'deleted': True})
        if removed_ids:
            active = [row for row in active if row.get('id') not in removed_ids]
        for habit in team_memory.list_habits(conn, member=member, status='active', limit=200):
            content = str(habit.get('content') or '').strip()
            if len(content) < 2 or content.lower() not in needle:
                continue
            item, entity = team_memory.retire_habit(
                conn, habit['id'], member=member, reason='dialogue_delete')
            entities.append(entity)
            written.append({'kind': 'member_habit', 'id': item['id'],
                            'content': item['content'], 'deleted': True})
    if customer_id is not None:
        trait_receipts = _write_traits(conn, customer_id=customer_id, member=member,
                                       traits=parsed['traits'], active=active,
                                       thread_id=thread_id, source_message_id=source_message_id)
        written.extend(trait_receipts['written'])
        merged.extend(trait_receipts['merged'])
        blocked.extend(trait_receipts['blocked'])
        entities.extend(trait_receipts['entities'])
    for habit in parsed['habits']:
        item, created_entities, _created = team_memory.create_habit(
            # A rule stated while replying to a customer is a reply-writing
            # habit; it still reaches the next customer's letters because the
            # customer binding is only set for 「给这家客户…」.
            conn, member=member, task_scope='reply',
            customer_id=customer_id if (habit['customer_scoped'] and customer_id is not None) else None,
            topic_key=habit['topic_key'], content=habit['content'],
            structured=habit['structured'], strength='explicit',
            evidence=habit['evidence'] + [{'type': 'message', 'id': source_message_id,
                                           'thread_id': thread_id}],
            confirmed=True)
        entities.extend(created_entities or [])
        written.append({'kind': 'member_habit', 'id': item['id'], 'content': item['content']})
    notice = decorations(written, run=parsed['run'])
    if notice and entities:
        # The caller stores one undo record for everything this message wrote.
        notice['memory_notice']['entities'] = entities
    return {
        'written': written,
        'merged': merged,
        'blocked': blocked,
        'run': parsed['run'],
        'decorations': notice,
    }


def _short(content, limit=40):
    text = str(content or '').strip()
    return text if len(text) <= limit else text[:limit - 1] + '…'


def decorations(written, run=None):
    """The recoverable "已记住 · 查看 · 撤销" hints for a written message.

    Stored on the human message itself so the UI can show the light notice
    without a second request, and so a reload still shows it.  A run-local
    requirement is shown as understood but has nothing to undo.
    """
    run = run or []
    if not written and not run:
        return {}
    lines = [("已忘掉：" if item.get('deleted') else "已记住：") + _short(item.get('content'))
             for item in written]
    for item in run:
        lines.append(f"本次要求：{item['text']}")
    return {'memory_notice': {
        'items': [{'kind': item.get('kind'), 'id': item.get('id'),
                   'text': item.get('content')} for item in written],
        'run': run,
        'summary': '；'.join(lines)}}
