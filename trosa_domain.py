"""The small, explicit business read model used by current Trosa surfaces.

The PostgreSQL store has canonical tables and a compatibility projection for
historical identifiers.  This module is the boundary for the *business*
meaning of those records: callers receive interactions and tasks, never a
requirement to understand which transport table supplied them.  SQLite remains
available for isolated development and recovery, so the queries deliberately
use the same current relation names on both stores.

The module also owns the canonical Interaction and Task writes shared by
Gmail, Agent confirmation, and the human workflow.  Flask remains responsible
only for authentication, audit, undo, and HTTP contract adaptation.  SQLite
branches are isolated development/recovery adapters, never production
business implementations.
"""

from __future__ import annotations

import json
import re
import uuid
from typing import Any, Iterable

from communication_text import clean_legacy_sela_content, looks_like_legacy_sela_content, plain_outreach_subject, plain_reply_result
from db import postgres_mode


# Canonical business fact: "the customer really participated in this
# communication."  The UI relationship signals (``customer_facts.has_contact``),
# the interaction lifecycle rules and the external read surface must all agree
# on this one definition; keep them in sync here rather than re-deriving it.
CUSTOMER_SIDE_PREDICATE = (
    "(direction IN ('inbound', 'two_way') OR activity_type = 'customer_reply')"
)
OUR_SIDE_PREDICATE = "direction = 'outbound'"


def _ids(customer_ids: Iterable[int]) -> list[int]:
    return list(dict.fromkeys(int(value) for value in customer_ids if value is not None))


def customer_tasks(conn: Any, customer_id: int, *, include_done: bool = False, customer_ids=None) -> list[dict]:
    """Return human tasks in the one ordering used by Today and Customer.

    Retired outreach scheduler rows are delivery history, not tasks.  They
    remain accessible through history/recovery but cannot become a next step.
    """
    if postgres_mode():
        done_clause = '' if include_done else "AND status='open'"
        ids = _ids(customer_ids) if customer_ids is not None else [customer_id]
        if not ids:
            return []
        marks = ','.join('?' for _ in ids)
        rows = conn.execute(
            f'''SELECT id, customer_id, title, content, reason, due_date AS remind_date,
                       task_type AS reminder_type, source_activity_legacy_id AS source_activity_id,
                       CASE WHEN status='done' THEN 1 ELSE 0 END AS is_done,
                       completed_at, created_at
                  FROM trosa.customer_tasks
                 WHERE customer_id IN ({marks}) {done_clause}
                 ORDER BY CASE WHEN status='open' THEN 0 ELSE 1 END,
                          due_date ASC, manual_order ASC, id ASC''',
            ids,
        ).fetchall()
        return [dict(row) for row in rows]
    done_clause = '' if include_done else 'AND r.is_done=0'
    rows = conn.execute(
        f'''SELECT r.id, r.customer_id, r.title, r.content, r.reason,
                   r.remind_date, r.reminder_type, r.source_activity_id,
                   r.is_done, r.completed_at, r.created_at
              FROM reminders r
             WHERE r.customer_id=? {done_clause}
               AND COALESCE(r.reminder_type, 'follow_up') NOT LIKE 'outreach_%'
             ORDER BY CASE WHEN r.is_done=0 THEN 0 ELSE 1 END,
                      r.remind_date ASC, r.manual_order ASC, r.id ASC''',
        (customer_id,),
    ).fetchall()
    return [dict(row) for row in rows]


def customer_contacts(conn: Any, customer_id: int, *, customer_ids=None) -> list[dict]:
    """Return Contacts without making product callers depend on compat tables."""
    relation = 'trosa.customer_contacts' if postgres_mode() else 'contacts'
    ids = _ids(customer_ids) if customer_ids is not None else [customer_id]
    if not ids:
        return []
    marks = ','.join('?' for _ in ids)
    rows = conn.execute(
        f'''SELECT id, customer_id, name, title, email, phone, whatsapp, linkedin,
                   preferred_channel, contact_type, is_primary, notes, created_at
              FROM {relation} WHERE customer_id IN ({marks})
             ORDER BY is_primary DESC, created_at DESC, id DESC''', ids,
    ).fetchall()
    return [dict(row) for row in rows]


# --- Content-based relationship boundary (engaged / human_reminder / auto_follow)
#
# The Today/Sela boundary is a business-context judgment, never a single field
# (direction, source, event_type).  A Customer is human-owned when their real
# history shows they participated in a business exchange (inquiry, quote,
# price feedback, sample, order, payment, meeting) or at least expressed a
# concrete need / reply that a human should follow up.  Only pure one-way
# development (our letters, catalogues, greetings, show invitations, price
# blasts, delivery, auto-development nodes, bounces) stays with Sela.
_RE_STRONG_ORDER = re.compile(r"(订单|合同|付款|预付款|货款|水单|swift|定金|付款证明|签订|每年采购|万美元|采购计划|proforma|purchase order|invoice)", re.I)
_RE_WEAK_ORDER = re.compile(r"(下单|试单|首单|采购量|整柜|一柜|一个柜|吨)")
_RE_QUOTE = re.compile(r"(报价|价格反馈|反馈价格|目标价|太贵|贵了|价格太高|价格高|高出|价格优势|价格不错|价格可以|价格更低|单价|每公斤|每张价格|议价|价格对比)")
_RE_QUOTE_STRONG = re.compile(r"(报价反馈|价格反馈|反馈价格|目标价|太贵|贵了|价格太高|价格高|高出|价格优势|价格不错|价格可以|价格更低|单价|每公斤|每张价格|议价|价格对比|报价[：:0-9])")
_RE_NEG_QUOTE = re.compile(r"(是否|要不要|需不需要|想不想要|有没有|询问|问|寻求|想要|可|可以).{0,6}(要|需要|更新)?报价")
_RE_CUST = re.compile(r"((?<!历史)客户[\w\u4e00-\u9fff\.\-\s]{0,20}(回复|表示|问|要求|询问|确认|同意|拒绝|接受|反馈|说|称|发来|提供|给出|想要|需要|感兴趣|决定|下单|付款|采购|明确|告知|抱怨)|对方(回复|表示|问|要求)|回复[:：])")
_RE_SAMPLE_CUST = re.compile(r"(要.{0,6}样品|需要.{0,6}样品|索取.{0,6}样品|寄.{0,4}样|寄送.{0,4}样|样品(寄|到|收|测|反馈|已|确认)|已寄样|拿了.{0,6}样品|样品.{0,4}测试|测试.{0,4}样品|样品.{0,4}反馈)")
_RE_NEG_SAMPLE = re.compile(r"(是否|要不要|需不需要|有没有|询问|问|想要|可|可以).{0,6}(要|需要)?寄?样")
_RE_PI = re.compile(r'(?<![A-Za-z])PI(?![A-Za-z])|proforma|形式发票', re.I)
_RE_SAMPLE_SENT = re.compile(r"(样品(寄|到|收|测|反馈|已|确认)|已寄样|拿了.{0,6}样品|寄送.{0,4}样|寄出|送达)")
DEAL_EVENT_KINDS = ('quote', 'sample', 'pi')


def detect_deal_events(text: str) -> list[str]:
    """Business events (quote / sample / pi) a communication text is about.

    The one shared definition: the follow-up rules and the record writer both
    call it, so a saved mark and a rule decision can never disagree.
    """
    text = text or ''
    found: list[str] = []
    if _RE_QUOTE.search(text) and not (_RE_NEG_QUOTE.search(text) and not _RE_QUOTE_STRONG.search(text)):
        found.append('quote')
    if _RE_SAMPLE_CUST.search(text) and not (_RE_NEG_SAMPLE.search(text) and not _RE_SAMPLE_SENT.search(text)):
        found.append('sample')
    if _RE_PI.search(text):
        found.append('pi')
    return found


def normalize_deal_events(value: Any) -> list[str]:
    """Canonical, de-duplicated, ordered list; unknown values are dropped."""
    if isinstance(value, str):
        try:
            value = json.loads(value) if value.strip() else []
        except ValueError:
            value = [part for part in re.split(r'[,，\s]+', value) if part]
    if not isinstance(value, (list, tuple, set)):
        return []
    picked = set()
    for item in value:
        item = str(item).strip().lower()
        picked.add('pi' if item == 'proforma' else item)
    return [kind for kind in DEAL_EVENT_KINDS if kind in picked]


_RE_MEET = re.compile(r"(见面|会面|来访|参观|拜访|工厂参观|到访|来访工厂|会议上|面谈|约见)")
_RE_MEET_ONEWAY = re.compile(r"(展会邀请|邀请参展|是否.{0,4}去.{0,4}展会|是否参加.{0,4}展会|展会确认|参加本次展会|告知参与本次展会|询问.{0,6}展会)")
_RE_REJECT = re.compile(r"(暂时没有需求|没有需求|暂无需求|无需求|目前没有需求|忠于|保留.{0,6}信息|不匹配|not matching|不感兴趣|不需要|已转告采购|转告.{0,4}采购部门|等有需求|有需求会通知)")
_RE_AUTO = re.compile(r"(自动回复|automatic reply|auto[- ]?reply|auto[- ]?response|out of office|vacation|休假|放假|holiday|closed for|abwesenheit|automatisch|fuera de oficina|vacaciones|ha sido recibido|recibido correctamente|vacances|ferie|assenza|ausência|ausencia|工单|request number|ticket|no[- ]?reply|noreply)", re.I)
_RE_BOUNCE = re.compile(r"(退信|未递送|undeliverable|550|451|no such user|mailbox full|address not found|delivery status|delivery status notification)", re.I)
_RE_ONEWAY = re.compile(r"(开发信|二次开发|价格更新|价格跟进|价格通知|降价通知|市场波动|问候|祝福|展会邀请|邀请参展|已发送|投递|新客户开发第|开发节点|inbox 批量设为今天|批量完成|询问.{0,8}需求|问.{0,4}是否需要.{0,6}(报价|样品)|是否要.{0,4}(报价|样品))")
_RE_EXPO_PROFILE = re.compile(r"(现场备注|推荐日期|扫描APP|名片\+扫描|ISA Sign Expo|ISA2025|ISA2026|来源：.*Expo|来源：.*ISA)")
_RE_SYNC_LABEL = re.compile(r"(Gmail 同步|SYSTEM_FALLBACK|CODEX_REVIEW|本地 Gmail API|Gmail exact-thread|Gmail DSN|Gmail connector|历史 sela 外联)")
_RE_HR_CONTACT = re.compile(r"(给了.{0,8}采购.{0,4}(联系方式|邮箱|电话)|转告.{0,4}采购|给到.{0,4}部门|转给|forwarded|转内部|给.{0,6}采购的.{0,4}(邮箱|联系方式)|给.{0,6}采购.{0,4}(邮箱|联系方式|电话)|抄送.{0,12}(采购|buyer)|负责采购)")
_RE_HR_REFERRAL = re.compile(r"(转发给我|转介|推荐给|介绍给|带转发|飞姐)")
_RE_HR_SAMPLE_TAKEN = re.compile(r"(拿了.{0,8}样品|拿.{0,4}样品|对.{0,8}色号感兴趣|拿了.{0,8}名片|对.{0,10}(镜面|金色|马卡龙|色串|特殊板|抗冲击|7328|425|538|1777).{0,4}感兴趣)")
_RE_BOOTH_NEED = re.compile(r"(需要|需求|感兴趣|想要|有意向|意向|要.{0,4}样品)")
_RE_HR_INTENT = re.compile(r"(询问.{0,12}(价格|报价|样品|目录|规格|数量|厚度|颜色|认证|证书|ACM|PC板|PVC|铝合板|聚碳酸酯)|问.{0,6}(价格|报价|样品|目录|catalog|catalogue|price|sample)|要.{0,6}(价格|报价|样品|目录|catalog|认证|证书|规格)|需要.{0,6}(样品|报价|价格|目录|规格|数量)|确认.{0,6}(规格|数量|地址|需求)|要求.{0,20}(证书|认证|报价|价格|目录|样品|规格)|发来.{0,10}(规格|数量|截图|表格|需求|图片)|提供.{0,6}(规格|数量|地址|需求|目录|价格|报价|证书)|给了.{0,6}(地址|规格|数量)|指出.{0,10}感兴趣|拿.{0,6}(产品册|样品|名片)|负责采购|询问.{0,12}(ACM|PC板|PVC|铝合板|聚碳酸酯))")
_RE_NEG_HR = re.compile(r"(是否|要不要|需不需要|有没有|询问客户|问客户|询问其|询问一下).{0,8}(要|需要)?(样品|报价|价格|目录)")


def _has_real_interaction(events: list, mails: list) -> bool:
    """A customer-side communication fact, excluding delivery and auto replies.

    Notes, Inbox requests and one-way activity text cannot establish an inbound
    interaction.  Today and the Sela projection consume this same fact.
    """
    for event in events:
        if (str(event.get('direction') or '').lower() not in ('inbound', 'two_way')
                and str(event.get('activity_type') or '').lower() != 'customer_reply'):
            continue
        content = str(event.get('content') or '')
        result = str(event.get('result') or '')
        if not (content.strip() or result.strip()):
            continue
        evidence = content + ' ' + result
        if not _RE_SYNC_LABEL.sub('', evidence).strip(' :-'):
            continue
        if _RE_AUTO.search(evidence) or _RE_BOUNCE.search(evidence):
            continue
        return True
    for mail in mails:
        reply = str(mail.get('reply_content') or '')
        if (str(mail.get('reply_status') or '').lower() == 'replied' and reply.strip()
                and not _RE_AUTO.search(reply) and not _RE_BOUNCE.search(reply)):
            return True
    return False


def _relationship_bucket(events: list, mails: list, inbox: list, notes: str, sysnotes: str, impsrc: str) -> str:
    """Classify one Customer from content.  Never a single field."""
    note_blob = f"{notes} {sysnotes}"
    reply_text = " ".join(str(m.get('reply_content') or '') for m in mails if m.get('reply_content'))
    event_text = " ".join(" ".join(str(x) for x in (e.get('content'), e.get('result'), e.get('next_plan')) if x) for e in events)
    inbox_text = " ".join(f"{i.get('title')} {i.get('content')}" for i in inbox)
    all_mail_text = " ".join(str(x) for m in mails for x in (m.get('subject'), m.get('body'), m.get('reply_content')) if x)
    auto_hit = bool(_RE_AUTO.search(reply_text) or _RE_AUTO.search(event_text)
                    or _RE_AUTO.search(note_blob) or _RE_AUTO.search(inbox_text))
    bounce = bool(_RE_BOUNCE.search(all_mail_text) or _RE_BOUNCE.search(event_text))

    docs = []
    if not _RE_EXPO_PROFILE.search(note_blob) and not _RE_AUTO.search(note_blob):
        docs.append(note_blob)
    for e in events:
        txt = " ".join(str(x) for x in (e.get('content'), e.get('result'), e.get('next_plan')) if x)
        if not txt:
            continue
        if _RE_AUTO.search(txt) or _RE_SYNC_LABEL.search(txt):
            continue  # auto-reply or a sync provenance label; real text lives elsewhere
        if not _RE_CUST.search(txt) and _RE_ONEWAY.search(txt) and not (
                _RE_REJECT.search(txt) or _RE_STRONG_ORDER.search(txt)
                or (_RE_HR_INTENT.search(txt) and not _RE_NEG_HR.search(txt))):
            continue
        docs.append(txt)
    for m in mails:
        rc = str(m.get('reply_content') or '')
        if not rc or _RE_AUTO.search(rc) or _RE_BOUNCE.search(rc):
            continue
        if _RE_SYNC_LABEL.search(rc) and len(rc) < 220:
            continue
        docs.append(rc)
    clean_inbox = [i for i in inbox if not _RE_AUTO.search(str(i.get('content') or '')) and not _RE_BOUNCE.search(str(i.get('content') or ''))]
    if clean_inbox:
        docs.append(" ".join(f"{i.get('title')} {i.get('content')}" for i in clean_inbox))
    trusted = " ".join(docs)

    order_strong = _RE_STRONG_ORDER.search(trusted)
    order_weak = _RE_WEAK_ORDER.search(trusted)
    cust_ctx = _RE_CUST.search(trusted)
    quote = _RE_QUOTE.search(trusted)
    if quote and _RE_NEG_QUOTE.search(trusted) and not _RE_QUOTE_STRONG.search(trusted):
        quote = None
    sample_cust = _RE_SAMPLE_CUST.search(trusted)
    if sample_cust and _RE_NEG_SAMPLE.search(trusted) and not re.search(r"(样品(寄|到|收|测|反馈|已|确认)|已寄样|拿了.{0,6}样品|寄送.{0,4}样|寄出|送达)", trusted):
        sample_cust = None
    meet = _RE_MEET.search(trusted)
    reject = _RE_REJECT.search(trusted)
    real_interaction = _has_real_interaction(events, mails)
    genuine = bool(cust_ctx or real_interaction)

    engaged = bool(order_strong or (order_weak and cust_ctx) or quote or sample_cust
                   or (meet and not _RE_MEET_ONEWAY.search(trusted)) or reject)
    if engaged:
        return "engaged"
    referral_only = bool(_RE_HR_REFERRAL.search(trusted)) and not bool(cust_ctx or order_strong or reject or sample_cust or real_interaction)
    if referral_only:
        return "human_reminder"
    strong_hr = bool(_RE_HR_CONTACT.search(trusted) or _RE_HR_REFERRAL.search(trusted) or _RE_HR_SAMPLE_TAKEN.search(trusted)
                     or ((_RE_EXPO_PROFILE.search(note_blob) or impsrc in ("manual", "daily_recommendation")) and _RE_BOOTH_NEED.search(note_blob)))
    hr = bool(strong_hr or genuine or (_RE_HR_INTENT.search(trusted) and not _RE_NEG_HR.search(trusted)))
    if hr and not (auto_hit and not strong_hr and not (_RE_HR_INTENT.search(trusted) and not _RE_NEG_HR.search(trusted))):
        return "human_reminder"
    if auto_hit and not bounce:
        return "needs_info"
    return "auto_follow"


def customer_relationship_facts(conn: Any, customer_ids: Iterable[int] | None = None) -> dict[int, dict]:
    """Return the shared real-interaction and Today ownership facts.

    Human-owned = engaged, human_reminder or needs_info, decided from content
    (see :func:`_relationship_bucket`).  Pure one-way development (auto_follow)
    is Sela's and must not enter Today.
    """
    ids = _ids(customer_ids) if customer_ids is not None else None
    wanted = set(ids) if ids is not None else None
    if wanted == set():
        return {}
    where_ids = sorted(wanted) if wanted is not None else None

    def marks(column: str) -> tuple[str, list]:
        if where_ids is None:
            return '', []
        return ' AND ' + column + ' IN (' + ','.join('?' for _ in where_ids) + ')', list(where_ids)

    def gather(events, mails, inbox, details) -> dict:
        per = {}
        for e in events:
            per.setdefault(int(e['customer_id']), {"events": [], "mails": [], "inbox": [], "notes": "", "sysnotes": "", "impsrc": ""})["events"].append(dict(e))
        for m in mails:
            per.setdefault(int(m['customer_id']), {"events": [], "mails": [], "inbox": [], "notes": "", "sysnotes": "", "impsrc": ""})["mails"].append(dict(m))
        for i in inbox:
            per.setdefault(int(i['customer_id']), {"events": [], "mails": [], "inbox": [], "notes": "", "sysnotes": "", "impsrc": ""})["inbox"].append(dict(i))
        for d in details:
            dd = dict(d)
            entry = per.setdefault(int(dd['customer_id']), {"events": [], "mails": [], "inbox": [], "notes": "", "sysnotes": "", "impsrc": ""})
            entry["notes"] = dd.get('notes') or ''
            entry["sysnotes"] = dd.get('system_notes') or ''
            entry["impsrc"] = str(dd.get('import_source') or '')
        return per

    per = {}
    if postgres_mode():
        clause, params = marks('ar.legacy_customer_id')
        account_to_customer = {}
        for row in conn.execute(
            '''SELECT ar.legacy_customer_id AS customer_id, ar.account_id
                 FROM trosa.account_legacy_refs ar
                WHERE ar.organization_id=trosa.compat_org_id()
                  AND ar.legacy_user_id=trosa.compat_current_user()''' + clause,
            params,
        ).fetchall():
            account_to_customer.setdefault(row['account_id'], int(row['customer_id']))
        accounts = sorted(account_to_customer)
        if not accounts:
            return {}
        amarks = ' IN (' + ','.join('?' for _ in accounts) + ')'
        events = conn.execute('''SELECT account_id, content, result, next_plan, direction, event_type AS activity_type
                                   FROM trosa.timeline_events WHERE account_id''' + amarks, accounts).fetchall()
        mails = conn.execute('''SELECT account_id, reply_status, subject, body, reply_content FROM trosa.outreach_messages WHERE account_id''' + amarks, accounts).fetchall()
        inbox = conn.execute('''SELECT account_id, title, content FROM trosa.inbox_items WHERE account_id''' + amarks, accounts).fetchall()
        details = conn.execute('''SELECT account_id, notes, system_notes, import_source FROM trosa.customer_details WHERE account_id''' + amarks, accounts).fetchall()
        per = gather(
            [{'customer_id': account_to_customer.get(e['account_id'], -1), **{k: e[k] for k in ('content', 'result', 'next_plan', 'direction', 'activity_type')}} for e in events],
            [{'customer_id': account_to_customer.get(m['account_id'], -1), **{k: m[k] for k in ('reply_status', 'subject', 'body', 'reply_content')}} for m in mails],
            [{'customer_id': account_to_customer.get(i['account_id'], -1), **{k: i[k] for k in ('title', 'content')}} for i in inbox],
            [{'customer_id': account_to_customer.get(d['account_id'], -1), **{k: d[k] for k in ('notes', 'system_notes', 'import_source')}} for d in details],
        )
    else:
        clause, params = marks('customer_id')
        events = conn.execute('''SELECT customer_id, content, result, next_plan, direction, activity_type FROM follow_up_logs
                                  WHERE (is_deleted=0 OR is_deleted IS NULL)''' + clause, params).fetchall()
        mails = conn.execute('''SELECT customer_id, reply_status, subject, content AS body, reply_content
                                 FROM outreach_emails WHERE 1=1''' + clause, params).fetchall()
        inbox = conn.execute('''SELECT customer_id, title, content FROM inbox_items WHERE customer_id IS NOT NULL''' + clause, params).fetchall()
        details = conn.execute('''SELECT id AS customer_id, notes, system_notes, import_source FROM customers WHERE 1=1''' + clause, params).fetchall()
        per = gather(events, mails, inbox, details)

    found: dict[int, dict] = {}
    for cid, entry in per.items():
        bucket = _relationship_bucket(entry["events"], entry["mails"], entry["inbox"], entry["notes"], entry["sysnotes"], entry["impsrc"])
        found[cid] = {'real_interaction': _has_real_interaction(entry['events'], entry['mails']),
                      'human_owned': bucket != 'auto_follow', 'bucket': bucket}
    return found


def human_owned_customer_ids(conn: Any, customer_ids: Iterable[int] | None = None) -> set[int]:
    """Return Customers whose follow-ups belong to a human (not Sela)."""
    return {cid for cid, facts in customer_relationship_facts(conn, customer_ids).items()
            if facts['human_owned']}





def today_tasks(conn: Any, *, due_on_or_before: str, limit: int | None = None) -> list[dict]:
    """The one Today work view.  It is a projection of open Tasks, never a second queue.

    Same-customer same-date open follow-ups are a write-path bug (see
    ``merge_open_task``), never two real commitments.  The read collapses them
    to the earliest row so Today shows one entry per customer per date even
    when legacy data still holds duplicates.  The canonical task id is the
    first key because one account can still have multiple legacy customer
    aliases; a view fan-out must never turn one task into multiple Today cards.

    Prospect-stage Customers are filtered out: their new-customer development
    and unreplied development follow-ups are Sela's responsibility.  In
    PostgreSQL the ``trosa.today_tasks`` view enforces the same relationship
    fact; the SQLite adapter filters here so isolated development/recovery
    reads agree.
    """
    if postgres_mode():
        query = '''SELECT id, customer_id, title, content, reason, due_date AS remind_date,
                          task_type AS reminder_type, manual_order, customer_name, customer_company
                     FROM trosa.today_tasks WHERE due_date<=?
                    ORDER BY due_date, manual_order, id'''
    else:
        query = '''SELECT r.id, r.customer_id, r.title, r.content, r.reason,
                          r.remind_date, r.reminder_type, r.manual_order,
                          c.name AS customer_name, c.company AS customer_company
                     FROM reminders r JOIN customers c ON c.id=r.customer_id
                    WHERE r.is_done=0 AND r.remind_date<=?
                      AND COALESCE(r.reminder_type, 'follow_up') NOT LIKE 'outreach_%'
                      AND (c.is_deleted=0 OR c.is_deleted IS NULL)
                    ORDER BY r.remind_date, r.manual_order, r.id'''
    params: list[Any] = [due_on_or_before]
    rows = [dict(row) for row in conn.execute(query, params).fetchall()]
    if rows:
        owned = human_owned_customer_ids(conn, {int(row['customer_id']) for row in rows})
        rows = [row for row in rows if int(row['customer_id']) in owned]
    seen_task_ids: set[Any] = set()
    seen_customer_days: set[tuple[Any, str]] = set()
    collapsed: list[dict] = []
    for row in rows:
        task_id = row.get('id')
        customer_day = (row.get('customer_id'), str(row.get('remind_date') or '')[:10])
        if customer_day in seen_customer_days:
            continue
        if task_id not in (None, ''):
            if task_id in seen_task_ids:
                continue
            seen_task_ids.add(task_id)
        seen_customer_days.add(customer_day)
        collapsed.append(row)
    if limit is not None:
        collapsed = collapsed[:max(1, int(limit))]
    return collapsed


def customer_record(conn: Any, customer_id: int) -> dict | None:
    """Return the modern Customer identity and state used by all adapters."""
    relation = 'trosa.customer_records' if postgres_mode() else 'customers'
    row = conn.execute(f'''SELECT * FROM {relation}
                            WHERE id=? AND ({'deleted_at IS NULL' if postgres_mode() else '(is_deleted=0 OR is_deleted IS NULL)'})''',
                       (customer_id,)).fetchone()
    return dict(row) if row else None


def active_customers(conn: Any, *, include_deleted: bool = False) -> list[dict]:
    """List the modern Customer records used by reporting and search surfaces."""
    if postgres_mode():
        where = '' if include_deleted else 'WHERE deleted_at IS NULL'
        rows = conn.execute(f'SELECT * FROM trosa.customer_records {where} ORDER BY updated_at DESC, id DESC').fetchall()
    else:
        where = '' if include_deleted else 'WHERE (is_deleted=0 OR is_deleted IS NULL)'
        rows = conn.execute(f'SELECT * FROM customers {where} ORDER BY updated_at DESC, id DESC').fetchall()
    return [dict(row) for row in rows]


def weekly_interactions(conn: Any, *, from_date: str, to_date: str) -> list[dict]:
    """Return reportable Interaction facts; weekly is a view, never its own history.

    A bounce is a delivery fact, never weekly work, whatever its flag says.
    """
    if postgres_mode():
        rows = conn.execute(
            '''SELECT i.*, c.name AS customer_name, c.company AS customer_company, c.country AS customer_country,
                  c.source AS customer_source, c.source_detail AS customer_source_detail,
                  c.website AS customer_website, c.profile AS customer_profile, c.field AS customer_field,
                  c.industry AS customer_industry, c.company_size AS customer_company_size,
                  c.annual_revenue AS customer_annual_revenue, c.created_at AS customer_created_at
                 FROM trosa.customer_interactions i
                 JOIN trosa.customer_records c ON c.id=i.customer_id
                WHERE i.occurred_on>=? AND i.occurred_on<=? AND i.is_reported=true
                  AND coalesce(i.activity_type,'')<>'outreach_bounced'
                  AND c.deleted_at IS NULL
                ORDER BY i.occurred_on DESC, i.created_at DESC, i.id DESC''',
            (from_date, to_date),
        ).fetchall()
        return [dict(row) for row in rows]
    rows = conn.execute(
        '''SELECT i.*, c.name AS customer_name, c.company AS customer_company, c.country AS customer_country,
                  c.source AS customer_source, c.source_detail AS customer_source_detail,
                  c.website AS customer_website, c.profile AS customer_profile, c.field AS customer_field,
                  c.industry AS customer_industry, c.company_size AS customer_company_size,
                  c.annual_revenue AS customer_annual_revenue, c.created_at AS customer_created_at FROM (
             SELECT 'communication' AS kind, f.id, f.customer_id, f.follow_date AS occurred_on,
                    f.created_at, f.content, f.result, f.next_plan, f.activity_type,
                    f.direction, f.source, f.is_reported
               FROM follow_up_logs f WHERE f.follow_date>=? AND f.follow_date<=?
                    AND f.is_reported=1 AND (f.is_deleted=0 OR f.is_deleted IS NULL)
                    AND COALESCE(f.activity_type,'')<>'outreach_bounced'
             UNION ALL
             SELECT 'email', o.id, o.customer_id, o.sent_date, o.created_at, o.content,
                    o.reply_content, '', 'outreach_email', 'outbound', 'gmail_delivery', o.is_reported
               FROM outreach_emails o WHERE o.sent_date>=? AND o.sent_date<=? AND o.is_reported=1
            ) i JOIN customers c ON c.id=i.customer_id
           WHERE (c.is_deleted=0 OR c.is_deleted IS NULL)
           ORDER BY occurred_on DESC, created_at DESC, id DESC''',
        (from_date, to_date, from_date, to_date),
    ).fetchall()
    return [dict(row) for row in rows]


def find_external_interaction(
    conn: Any, *, customer_id: int, source: str, source_reference: str,
) -> int | None:
    """Return the legacy interaction id already stored for a source reference.

    The lookup mirrors the dedupe rule inside :func:`record_external_interaction`
    so callers can short-circuit a retried write before any side effects run.
    """
    reference = str(source_reference or '').strip()
    if not reference:
        return None
    if postgres_mode():
        row = conn.execute(
            '''SELECT ref.legacy_id
                 FROM trosa.legacy_row_refs ref
                 JOIN trosa.timeline_events event ON event.id=ref.target_id
                 JOIN trosa.account_legacy_refs acc ON acc.account_id=event.account_id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id=trosa.compat_current_user()
                  AND ref.table_name='follow_up_logs'
                  AND acc.organization_id=ref.organization_id
                  AND acc.legacy_user_id=ref.legacy_user_id
                  AND acc.legacy_customer_id=?
                  AND event.source_module=?
                  AND event.source_reference=?
                ORDER BY event.created_at DESC LIMIT 1''',
            (int(customer_id), str(source or ''), reference),
        ).fetchone()
        return int(row[0]) if row else None
    row = conn.execute(
        '''SELECT id FROM follow_up_logs
            WHERE customer_id=? AND source=? AND source_reference=?
            ORDER BY id DESC LIMIT 1''',
        (int(customer_id), str(source or ''), reference),
    ).fetchone()
    return int(row[0]) if row else None


def find_recent_duplicate_interaction(
    conn: Any, *, customer_id: int, source: str, content: str, result: str,
    next_plan: str, direction: str, occurred_on: str, minutes: int = 10,
) -> int | None:
    """Find an identical recent interaction with no caller-supplied key.

    Desktop quick capture may retry without an idempotency key.  A short window
    of exact-field matching stops that retry from recording the same fact (and
    completing another overdue task) twice.
    """
    window = max(1, int(minutes))
    if postgres_mode():
        rows = conn.execute(
            f'''SELECT ref.legacy_id AS id, event.content, event.result, event.next_plan,
                       event.direction,
                       trosa.compat_local_date(event.occurred_at) AS occurred_on
                  FROM trosa.timeline_events event
                  JOIN trosa.account_legacy_refs acc ON acc.account_id=event.account_id
                  JOIN trosa.legacy_row_refs ref ON ref.target_id=event.id
                   AND ref.organization_id=acc.organization_id
                   AND ref.legacy_user_id=acc.legacy_user_id
                   AND ref.table_name='follow_up_logs'
                 WHERE acc.organization_id=trosa.compat_org_id()
                   AND acc.legacy_user_id=trosa.compat_current_user()
                   AND acc.legacy_customer_id=?
                   AND event.source_module=?
                   AND event.created_at >= now() - interval '{window} minutes'
                   AND COALESCE(event.payload->>'is_deleted', '0') NOT IN ('1', 'true')
                 ORDER BY event.created_at DESC LIMIT 20''',
            (int(customer_id), str(source or '')),
        ).fetchall()
    else:
        rows = conn.execute(
            '''SELECT id, content, result, next_plan, direction, follow_date AS occurred_on
                 FROM follow_up_logs
                WHERE customer_id=? AND source=? AND COALESCE(is_deleted, 0)=0
                  AND created_at >= datetime('now', 'localtime', ?)
                ORDER BY id DESC LIMIT 20''',
            (int(customer_id), str(source or ''), f'-{window} minutes'),
        ).fetchall()
    for row in rows:
        if ((row['content'] or '') == content
                and (row['result'] or '') == result
                and (row['next_plan'] or '') == next_plan
                and (row['direction'] or '') == direction
                and str(row['occurred_on'] or '')[:10] == str(occurred_on or '')[:10]):
            return int(row['id'])
    return None


def record_external_interaction(
    conn: Any, *, customer_id: int, content: str, occurred_on: str,
    direction: str, source: str, activity_type: str = 'email', result: str = '',
    next_plan: str = '', source_reference: str = '', contact_id: int | None = None,
    is_reported: bool = False, related_task_id: int | None = None,
    deal_events: Any = None,
) -> int:
    """Persist an adapter-observed fact as one Interaction.

    Gmail and sela call this boundary instead of inventing an independent
    follow-up-log implementation.  The SQLite branch exists only for local
    recovery fixtures; production writes the canonical event first.

    Any retired Sela import envelope is stripped before it is stored, so the
    residual provenance that older imports wrote never reaches a read surface
    again even if such a payload is replayed.
    """
    if content and looks_like_legacy_sela_content(content):
        content = clean_legacy_sela_content(content)
    if result and looks_like_legacy_sela_content(result):
        result = clean_legacy_sela_content(result)
    # A caller-supplied list (even an empty one) is the human's decision and is
    # kept as is; callers that pass nothing get server-side detection.
    events = (detect_deal_events(f'{content or ""}\n{result or ""}')
              if deal_events is None else normalize_deal_events(deal_events))
    if postgres_mode():
        account = conn.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id=trosa.compat_current_user()
                  AND legacy_customer_id=?''', (customer_id,),
        ).fetchone()
        if not account:
            raise ValueError('customer is not visible to the current user')
        if source_reference:
            existing = conn.execute(
                '''SELECT ref.legacy_id FROM trosa.legacy_row_refs ref
                     JOIN trosa.timeline_events event ON event.id=ref.target_id
                    WHERE ref.organization_id=trosa.compat_org_id()
                      AND ref.legacy_user_id=trosa.compat_current_user()
                      AND ref.table_name='follow_up_logs' AND event.account_id=?
                      AND event.source_module=? AND event.source_reference=?''',
                (account['account_id'], source, source_reference),
            ).fetchone()
            if existing:
                return int(existing[0])
        legacy_id = conn.execute(
            "SELECT trosa.compat_next_id('follow_up_logs', trosa.compat_current_user())",
        ).fetchone()[0]
        # Identity includes organization, user and owning account so two
        # customers can share a source reference (or two users can share a
        # per-user legacy id) without addressing the same UUID.
        target_id = conn.execute(
            '''SELECT trosa.compat_uuid(
                   'interaction:' || trosa.compat_org_id()::text || ':'
                   || trosa.compat_current_user() || ':' || ?::text || ':'
                   || ? || ':' || ?::text)''',
            (str(account['account_id']), source, str(source_reference or legacy_id)),
        ).fetchone()[0]
        contact_method_id = None
        if contact_id:
            contact = conn.execute(
                '''SELECT contact_method_id FROM trosa.contact_legacy_refs
                    WHERE organization_id=trosa.compat_org_id()
                      AND legacy_user_id=trosa.compat_current_user() AND legacy_contact_id=?
                      AND legacy_customer_id=?''', (contact_id, customer_id),
            ).fetchone()
            contact_method_id = contact['contact_method_id'] if contact else None
            if not contact:
                contact_id = None
        payload = {
            'customer_id': int(customer_id),
            'is_reported': bool(is_reported),
            **({'contact_id': int(contact_id)} if contact_id else {}),
            **({'related_task_id': int(related_task_id)} if related_task_id else {}),
            **({'deal_events': events} if events else {}),
        }
        conn.execute(
            '''INSERT INTO trosa.timeline_events
               (id, account_id, contact_method_id, event_type, direction, content, result, next_plan,
                source_module, source_reference, occurred_at, payload)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, trosa.compat_time(?), ?::jsonb)
               ON CONFLICT (id) DO UPDATE SET
                   contact_method_id=excluded.contact_method_id,
                   event_type=excluded.event_type, direction=excluded.direction,
                   content=excluded.content, result=excluded.result,
                   next_plan=excluded.next_plan, source_reference=excluded.source_reference,
                   occurred_at=excluded.occurred_at, payload=excluded.payload''',
            (target_id, account['account_id'], contact_method_id, activity_type, direction, content, result,
             next_plan, source, source_reference, occurred_on, json.dumps(payload)),
        )
        conn.execute(
            '''INSERT INTO trosa.legacy_row_refs
               (organization_id, legacy_user_id, table_name, legacy_id, target_id)
               VALUES (trosa.compat_org_id(), trosa.compat_current_user(), 'follow_up_logs', ?, ?)
               ON CONFLICT (organization_id, legacy_user_id, table_name, legacy_id) DO NOTHING''',
            (legacy_id, target_id),
        )
        return int(legacy_id)
    reference = str(source_reference or '').strip()[:1000]
    if reference:
        existing = conn.execute(
            '''SELECT id FROM follow_up_logs
                WHERE customer_id=? AND source=? AND source_reference=?
                ORDER BY id DESC LIMIT 1''',
            (int(customer_id), source, reference),
        ).fetchone()
        if existing:
            return int(existing[0])
    cursor = conn.execute(
        '''INSERT INTO follow_up_logs
           (customer_id, content, follow_date, result, next_plan, activity_type, direction, contact_id,
            related_task_id, is_reported, source, source_reference, deal_events, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))''',
        (customer_id, content, occurred_on, result, next_plan, activity_type, direction, contact_id,
         related_task_id, 1 if is_reported else 0, source, reference,
         json.dumps(events) if events else ''),
    )
    return int(cursor.lastrowid)


def merge_task_text(*parts: Any) -> str:
    """Join distinct non-empty ' / '-separated segments, preserving order.

    Same-day follow-ups merge into one open task; combining title/content/reason
    this way keeps both actions instead of silently dropping the older one.
    Splitting on the merge separator makes repeated merges idempotent, and no
    hard length cap is applied so a new action is never silently truncated away.
    """
    merged: list[str] = []
    for part in parts:
        text = str(part or '').strip()
        if not text:
            continue
        for segment in text.split(' / '):
            piece = segment.strip()
            if piece and piece not in merged:
                merged.append(piece)
    return ' / '.join(merged)


def merge_open_task(
    conn: Any, *, customer_id: int, title: str, content: str, reason: str,
    due_on: str, task_type: str = 'follow_up', source_interaction_id: int | None = None,
    now: str = '',
) -> int:
    """Create or merge the one Customer Task for a due date.

    This is the production write boundary for the normal follow-up task.  It
    writes ``trosa.tasks`` directly; the integer row reference is created only
    so legacy HTTP clients and undo snapshots can address the same Task.
    """
    if not postgres_mode():
        if task_type != 'follow_up':
            cursor = conn.execute(
                '''INSERT INTO reminders
                   (customer_id, title, content, reason, remind_date, is_done,
                    reminder_type, source_activity_id, created_at)
                   VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)''',
                (customer_id, title, content, reason, due_on, task_type,
                 source_interaction_id, now),
            )
            return int(cursor.lastrowid)
        existing = conn.execute(
            '''SELECT id, title, content, reason FROM reminders
                 WHERE customer_id=? AND is_done=0 AND COALESCE(reminder_type, 'follow_up')='follow_up'
                   AND remind_date=? ORDER BY id ASC LIMIT 1''',
            (customer_id, due_on),
        ).fetchone()
        if existing:
            merged_title = merge_task_text(existing['title'], title) or existing['title'] or title
            merged_content = merge_task_text(existing['content'], content) or merged_title
            merged_reason = merge_task_text(existing['reason'], reason)
            conn.execute(
                '''UPDATE reminders SET title=?, content=?, reason=?, updated_at=? WHERE id=?''',
                (merged_title, merged_content, merged_reason, now, existing['id']),
            )
            return int(existing['id'])
        cursor = conn.execute(
            '''INSERT INTO reminders
               (customer_id, title, content, reason, remind_date, is_done,
                reminder_type, source_activity_id, created_at)
               VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)''',
            (customer_id, title, content, reason, due_on, task_type, source_interaction_id, now),
        )
        return int(cursor.lastrowid)

    account = conn.execute(
        '''SELECT account_id FROM trosa.account_legacy_refs
            WHERE organization_id=trosa.compat_org_id()
              AND legacy_user_id=trosa.compat_current_user()
              AND legacy_customer_id=?''',
        (customer_id,),
    ).fetchone()
    if not account:
        raise ValueError('customer is not visible to the current user')
    account_id = account['account_id']
    if task_type == 'follow_up':
        # Serialize the check-then-insert on this account and date.  Without
        # the lock two concurrent writers both observe no open task and each
        # insert their own row, leaving duplicate same-day entries in Today.
        # The lock is transaction-scoped, so it is held until the caller's
        # commit or rollback and only serializes writers for one due date.
        conn.execute(
            "SELECT pg_advisory_xact_lock(hashtext(%s), hashtext(%s))",
            ('trosa:merge-task', f'{account_id}:{due_on}'),
        )
        existing = conn.execute(
            '''SELECT row_ref.legacy_id, task.id, task.title, task.content, task.reason
                 FROM trosa.tasks task
                 JOIN trosa.legacy_row_refs row_ref ON row_ref.target_id=task.id
                  AND row_ref.organization_id=trosa.compat_org_id()
                  AND row_ref.legacy_user_id=trosa.compat_current_user()
                  AND row_ref.table_name='reminders'
                WHERE task.account_id=? AND task.status='open'
                  AND task.task_type='follow_up'
                  AND trosa.compat_local_date(task.due_at)=?
                ORDER BY row_ref.legacy_id ASC LIMIT 1''',
            (account_id, due_on),
        ).fetchone()
        if existing:
            merged_title = merge_task_text(existing['title'], title) or existing['title'] or title
            merged_content = merge_task_text(existing['content'], content) or merged_title
            merged_reason = merge_task_text(existing['reason'], reason)
            conn.execute(
                '''UPDATE trosa.tasks SET title=?, content=?, reason=?, updated_at=now()
                    WHERE id=?''',
                (merged_title, merged_content, merged_reason, existing['id']),
            )
            return int(existing['legacy_id'])
    legacy_id = conn.execute(
        "SELECT trosa.compat_next_id('reminders', trosa.compat_current_user())",
    ).fetchone()[0]
    task_id = conn.execute(
        'SELECT trosa.compat_uuid(?)', (f'modern-task:{account_id}:{legacy_id}',),
    ).fetchone()[0]
    conn.execute(
        '''INSERT INTO trosa.tasks
           (id, account_id, title, content, reason, due_at, status, task_type,
            source_activity_legacy_id, manual_order, legacy_payload, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, trosa.compat_time(?), 'open', ?, ?, 0,
                   ?::jsonb, coalesce(trosa.compat_time(?), now()), now())''',
        (task_id, account_id, title, content, reason, due_on, task_type,
         str(source_interaction_id or ''), json.dumps({'customer_id': int(customer_id)}), now),
    )
    conn.execute(
        '''INSERT INTO trosa.legacy_row_refs
           (organization_id, legacy_user_id, table_name, legacy_id, target_id)
           VALUES (trosa.compat_org_id(), trosa.compat_current_user(), 'reminders', ?, ?)''',
        (legacy_id, task_id),
    )
    return int(legacy_id)


def complete_task(
    conn: Any, *, task_id: int, completed_at: str, source_interaction_id: int | None = None,
) -> None:
    """Complete a Task through its canonical fact, retaining only its API id."""
    if not postgres_mode():
        conn.execute(
            '''UPDATE reminders SET is_done=1, completed_at=?, source_activity_id=coalesce(?, source_activity_id)
               WHERE id=?''',
            (completed_at, source_interaction_id, task_id),
        )
        return
    changed = conn.execute(
        '''UPDATE trosa.tasks task SET status='done', completed_at=trosa.compat_time(?),
               source_activity_legacy_id=coalesce(nullif(?::text, ''), source_activity_legacy_id), updated_at=now()
             FROM trosa.legacy_row_refs ref
            WHERE ref.organization_id=trosa.compat_org_id()
              AND ref.legacy_user_id=trosa.compat_current_user()
              AND ref.table_name='reminders' AND ref.legacy_id=?
              AND task.id=ref.target_id''',
        (completed_at, source_interaction_id, task_id),
    )
    if not changed.rowcount:
        raise ValueError('task is not visible to the current user')


def complete_open_follow_up_tasks(conn: Any, *, customer_ids: Iterable[int], completed_at: str) -> int:
    """Close the current open follow-up Tasks for Customers in one formal write."""
    ids = _ids(customer_ids)
    if not ids:
        return 0
    placeholders = ','.join('?' for _ in ids)
    if not postgres_mode():
        cursor = conn.execute(
            f'''UPDATE reminders SET is_done=1, completed_at=?
                 WHERE customer_id IN ({placeholders}) AND is_done=0 AND reminder_type='follow_up' ''',
            [completed_at, *ids],
        )
        return int(cursor.rowcount or 0)
    cursor = conn.execute(
        f'''UPDATE trosa.tasks task SET status='done', completed_at=trosa.compat_time(?), updated_at=now()
              FROM trosa.account_legacy_refs ref
             WHERE ref.organization_id=trosa.compat_org_id()
               AND ref.legacy_user_id=trosa.compat_current_user()
               AND ref.account_id=task.account_id
               AND ref.legacy_customer_id IN ({placeholders})
               AND task.status='open' AND task.task_type='follow_up' ''',
        [completed_at, *ids],
    )
    return int(cursor.rowcount or 0)


def create_contact(conn: Any, *, customer_id: int, values: dict[str, Any], created_at: str = '') -> int:
    """Create one Contact directly in core/Trosa relations.

    ``contact_legacy_refs`` holds only the stable compatibility identifier;
    person, contact method, and customer ownership are canonical facts.
    """
    if not postgres_mode():
        cursor = conn.execute(
            '''INSERT INTO contacts
               (customer_id, name, title, email, phone, whatsapp, linkedin,
                preferred_channel, contact_type, is_primary, notes, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
            (customer_id, values.get('name', ''), values.get('title', ''), values.get('email', ''),
             values.get('phone', ''), values.get('whatsapp', ''), values.get('linkedin', ''),
             values.get('preferred_channel', ''), values.get('contact_type', 'person'),
             values.get('is_primary', 0), values.get('notes', ''), created_at),
        )
        return int(cursor.lastrowid)
    account = conn.execute(
        '''SELECT ref.account_id, account.company_id FROM trosa.account_legacy_refs ref
             JOIN trosa.accounts account ON account.id=ref.account_id
            WHERE ref.organization_id=trosa.compat_org_id()
              AND ref.legacy_user_id=trosa.compat_current_user() AND ref.legacy_customer_id=?''',
        (customer_id,),
    ).fetchone()
    if not account:
        raise ValueError('customer is not visible to the current user')
    contact_id = conn.execute(
        "SELECT trosa.compat_next_id('contacts', trosa.compat_current_user())",
    ).fetchone()[0]
    email = str(values.get('email') or '').strip().lower()
    person_id = conn.execute(
        'SELECT trosa.compat_uuid(?)', (f'modern-person:email:{email}' if email else f'modern-person:{account["account_id"]}:{contact_id}',),
    ).fetchone()[0]
    conn.execute(
        '''INSERT INTO core.people (id, organization_id, full_name, normalized_name)
           VALUES (?, trosa.compat_org_id(), ?, trosa.compat_normalized_name(?))
           ON CONFLICT (id) DO UPDATE SET full_name=CASE WHEN core.people.full_name IN ('', 'UNKNOWN')
             THEN excluded.full_name ELSE core.people.full_name END, updated_at=now()''',
        (person_id, str(values.get('name') or '').strip() or 'UNKNOWN', str(values.get('name') or '')),
    )
    conn.execute(
        '''INSERT INTO core.company_people (id, company_id, person_id, title, source)
           VALUES (trosa.compat_uuid(?), ?, ?, ?, 'trosa') ON CONFLICT DO NOTHING''',
        (f'modern-company-person:{account["company_id"]}:{person_id}:{values.get("title", "")}',
         account['company_id'], person_id, str(values.get('title') or '')),
    )
    method_id = None
    if email:
        method_id = conn.execute('SELECT trosa.compat_uuid(?)', (f'modern-email:{email}',)).fetchone()[0]
        conn.execute(
            '''INSERT INTO core.contact_methods
               (id, organization_id, person_id, kind, value, normalized_value)
               VALUES (?, trosa.compat_org_id(), ?, 'email', ?, ?)
               ON CONFLICT (organization_id, kind, normalized_value) DO UPDATE
                 SET person_id=coalesce(core.contact_methods.person_id, excluded.person_id),
                     -- exactly one owner (CHECK num_nonnulls(company_id, person_id)=1): when a person
                     -- takes an address that was a company-level method, the company side is released
                     -- (same rule as the legacy-contact trigger and the unified import).
                     company_id=CASE WHEN coalesce(core.contact_methods.person_id, excluded.person_id) IS NULL
                                     THEN core.contact_methods.company_id ELSE NULL END,
                     updated_at=now()''',
            (method_id, person_id, email, email),
        )
        method = conn.execute(
            '''SELECT id FROM core.contact_methods WHERE organization_id=trosa.compat_org_id()
                 AND kind='email' AND normalized_value=?''', (email,),
        ).fetchone()
        method_id = method['id']
    conn.execute(
        '''INSERT INTO trosa.contact_legacy_refs
           (organization_id, legacy_user_id, legacy_contact_id, legacy_customer_id, account_id,
            person_id, contact_method_id, name, title, phone, whatsapp, linkedin,
            preferred_channel, contact_type, is_primary, notes, legacy_payload, created_at, updated_at)
           VALUES (trosa.compat_org_id(), trosa.compat_current_user(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                   ?, ?, ?, ?, '{}'::jsonb, coalesce(trosa.compat_time(?), now()), now())''',
        (contact_id, customer_id, account['account_id'], person_id, method_id,
         str(values.get('name') or ''), str(values.get('title') or ''), str(values.get('phone') or ''),
         str(values.get('whatsapp') or ''), str(values.get('linkedin') or ''),
         str(values.get('preferred_channel') or ''), str(values.get('contact_type') or 'person'),
         bool(values.get('is_primary')), str(values.get('notes') or ''), created_at),
    )
    return int(contact_id)


def set_customer_judgment(conn: Any, *, customer_id: int, judgment: str, updated_at: str = '') -> bool:
    """Set the Customer's human judgment in its canonical state fact."""
    if not postgres_mode():
        cursor = conn.execute('UPDATE customers SET customer_judgment=?, updated_at=? WHERE id=?',
                              (judgment, updated_at, customer_id))
        return bool(cursor.rowcount)
    cursor = conn.execute(
        '''INSERT INTO trosa.customer_states
               (organization_id, legacy_user_id, legacy_customer_id, account_id, customer_judgment, updated_at)
           SELECT ref.organization_id, ref.legacy_user_id, ref.legacy_customer_id, ref.account_id, ?, now()
             FROM trosa.account_legacy_refs ref
            WHERE ref.organization_id=trosa.compat_org_id()
              AND ref.legacy_user_id=trosa.compat_current_user()
              AND ref.legacy_customer_id=?
           ON CONFLICT (organization_id, legacy_user_id, legacy_customer_id)
           DO UPDATE SET customer_judgment=excluded.customer_judgment, updated_at=now()''',
        (judgment, customer_id),
    )
    return bool(cursor.rowcount)


def resolve_inbox_item(
    conn: Any, *, inbox_item_id: int, resolved_at: str, resolution_note: str = '',
    resolution_reason: str = '', resolution_source: str = 'human', resolved_by: str = '',
) -> None:
    """Resolve an Inbox item through the canonical Inbox fact.

    ``resolution_source`` separates a human decision from an automatic close.
    Auto-closing never proves a business action happened; it only states that
    the question no longer needs a human.
    """
    if not postgres_mode():
        conn.execute(
            '''UPDATE inbox_items SET status='resolved', resolved_at=?, resolution_reason=?, resolution_note=?,
                   resolution_source=?, resolved_by=?
                 WHERE id=? AND status='open' ''',
            (resolved_at, resolution_reason, resolution_note, resolution_source, resolved_by, inbox_item_id),
        )
        return
    changed = conn.execute(
        '''UPDATE trosa.inbox_items item
              SET status='resolved', resolved_at=trosa.compat_time(?), resolution_reason=?, resolution_note=?,
                  resolution_source=?, resolved_by=?
             FROM trosa.legacy_row_refs ref
            WHERE ref.organization_id=trosa.compat_org_id()
              AND ref.legacy_user_id=trosa.compat_current_user()
              AND ref.table_name='inbox_items' AND ref.legacy_id=?
              AND item.id=ref.target_id AND item.status='open' ''',
        (resolved_at, resolution_reason, resolution_note, resolution_source, resolved_by, inbox_item_id),
    )
    if not changed.rowcount:
        raise ValueError('inbox item is not visible or already resolved')


def save_sela_inbox_response(conn: Any, *, inbox_item_id: int, request_json: str) -> None:
    """Persist the structured human response beside a Sela Inbox request.

    The response is part of the Inbox fact so Sela can read it on a later
    session.  It is not a trigger or proof that an Agent has resumed.
    """
    request_json = str(request_json or '')[:40000]
    if not postgres_mode():
        changed = conn.execute(
            '''UPDATE inbox_items SET request_json=?
                 WHERE id=? AND item_type='sela_agent_request' AND status='open' ''',
            (request_json, inbox_item_id),
        )
    else:
        changed = conn.execute(
            '''UPDATE trosa.inbox_items item
                  SET legacy_payload=coalesce(item.legacy_payload, '{}'::jsonb)
                      || jsonb_build_object('sela_request_json', ?::text)
                 FROM trosa.legacy_row_refs ref
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id=trosa.compat_current_user()
                  AND ref.table_name='inbox_items' AND ref.legacy_id=?
                  AND item.id=ref.target_id
                  AND item.item_type='sela_agent_request' AND item.status='open' ''',
            (request_json, inbox_item_id),
        )
    if not changed.rowcount:
        raise ValueError('Sela Inbox request is not visible or already resolved')


def save_inbox_response(conn: Any, *, inbox_item_id: int, request_json: str) -> None:
    """Persist the structured Sela request/continuation beside any Inbox item.

    ``save_sela_inbox_response`` is scoped to an open ``sela_agent_request``;
    identity/exclusion reviews and the continuation written after a question is
    resolved need the same storage without that status/type restriction.  The
    payload stays part of the Inbox fact (``request_json`` on SQLite,
    ``legacy_payload.sela_request_json`` on PostgreSQL).
    """
    request_json = str(request_json or '')[:40000]
    if not postgres_mode():
        changed = conn.execute(
            'UPDATE inbox_items SET request_json=? WHERE id=?',
            (request_json, inbox_item_id),
        )
    else:
        changed = conn.execute(
            '''UPDATE trosa.inbox_items item
                  SET legacy_payload=coalesce(item.legacy_payload, '{}'::jsonb)
                      || jsonb_build_object('sela_request_json', ?::text)
                 FROM trosa.legacy_row_refs ref
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id=trosa.compat_current_user()
                  AND ref.table_name='inbox_items' AND ref.legacy_id=?
                  AND item.id=ref.target_id''',
            (request_json, inbox_item_id),
        )
    if not changed.rowcount:
        raise ValueError('inbox item is not visible')


def set_inbox_status(conn: Any, *, inbox_item_id: int, status: str, changed_at: str,
                     resolution_source: str = '', resolved_by: str = '', resolution_note: str = '') -> None:
    """Set a canonical Inbox lifecycle status while preserving its content."""
    if not postgres_mode():
        conn.execute('''UPDATE inbox_items SET status=?, resolved_at=?,
                              resolution_source=CASE WHEN ?<>'' THEN ? ELSE resolution_source END,
                              resolved_by=CASE WHEN ?<>'' THEN ? ELSE resolved_by END,
                              resolution_note=CASE WHEN ?<>'' THEN ? ELSE resolution_note END
                         WHERE id=?''',
                     (status, changed_at, resolution_source, resolution_source,
                      resolved_by, resolved_by, resolution_note, resolution_note, inbox_item_id))
        return
    changed = conn.execute(
        '''UPDATE trosa.inbox_items item SET status=?, resolved_at=trosa.compat_time(?),
                  resolution_source=CASE WHEN ?<>'' THEN ? ELSE item.resolution_source END,
                  resolved_by=CASE WHEN ?<>'' THEN ? ELSE item.resolved_by END,
                  resolution_note=CASE WHEN ?<>'' THEN ? ELSE item.resolution_note END
             FROM trosa.legacy_row_refs ref
            WHERE ref.organization_id=trosa.compat_org_id() AND ref.legacy_user_id=trosa.compat_current_user()
              AND ref.table_name='inbox_items' AND ref.legacy_id=? AND item.id=ref.target_id''',
        (status, changed_at, resolution_source, resolution_source,
         resolved_by, resolved_by, resolution_note, resolution_note, inbox_item_id),
    )
    if not changed.rowcount:
        raise ValueError('inbox item is not visible to the current user')


def assign_inbox_customer(conn: Any, *, inbox_item_id: int, customer_id: int) -> None:
    """Associate an open Inbox fact with a Customer without reusing a view write."""
    if not postgres_mode():
        conn.execute(
            "UPDATE inbox_items SET customer_id=? WHERE id=? AND status='open'",
            (customer_id, inbox_item_id),
        )
        return
    changed = conn.execute(
        '''UPDATE trosa.inbox_items item SET account_id=account_ref.account_id
             FROM trosa.legacy_row_refs inbox_ref
             JOIN trosa.account_legacy_refs account_ref
               ON account_ref.organization_id=trosa.compat_org_id()
              AND account_ref.legacy_user_id=trosa.compat_current_user()
              AND account_ref.legacy_customer_id=?
            WHERE inbox_ref.organization_id=trosa.compat_org_id()
              AND inbox_ref.legacy_user_id=trosa.compat_current_user()
              AND inbox_ref.table_name='inbox_items' AND inbox_ref.legacy_id=?
              AND item.id=inbox_ref.target_id AND item.status='open' ''',
        (customer_id, inbox_item_id),
    )
    if not changed.rowcount:
        raise ValueError('inbox item or customer is not visible to the current user')


def create_inbox_item(
    conn: Any, *, item_type: str, title: str, content: str = '', customer_id: int | None = None,
    dedupe_key: str = '', status: str = 'open', created_at: str = '', resolved_at: str = '',
    resolution_reason: str = '', resolution_note: str = '',
    question_kind: str = '', question_key: str = '', source_type: str = '',
    resolution_source: str = '', resolved_by: str = '', evidence: str = '',
    request_json: str = '',
) -> int:
    """Create or refresh a canonical Inbox item and return its stable API id.

    ``question_kind``/``question_key`` describe the human question this item
    raises; ``item_type`` stays the technical evidence type.  Automated writers
    pass the metadata so the Inbox never has to re-derive it from raw payloads.

    ``legacy_row_refs`` and the namespaced raw dedupe key are transport
    adapters only.  Inbox content and status are held by ``trosa.inbox_items``.
    ``request_json`` optionally carries a structured Agent request so the Sela
    API can return the same facts instead of re-parsing the human text.
    """
    request_json = str(request_json or '')[:20000]
    if not postgres_mode():
        existing = None
        if dedupe_key:
            existing = conn.execute('SELECT id FROM inbox_items WHERE dedupe_key=?', (dedupe_key,)).fetchone()
        if existing:
            conn.execute(
                '''UPDATE inbox_items SET customer_id=?, item_type=?, title=?, content=?, status=?,
                       resolved_at=?, resolution_reason=?, resolution_note=?,
                       question_kind=CASE WHEN ?<>'' THEN ? ELSE question_kind END,
                       question_key=CASE WHEN ?<>'' THEN ? ELSE question_key END,
                       source_type=CASE WHEN ?<>'' THEN ? ELSE source_type END,
                       evidence=CASE WHEN ?<>'' THEN ? ELSE evidence END,
                       request_json=?
                     WHERE id=?''',
                (customer_id, item_type, title, content, status, resolved_at, resolution_reason,
                 resolution_note, question_kind, question_kind, question_key, question_key,
                 source_type, source_type, evidence, evidence, request_json, existing['id']),
            )
            return int(existing['id'])
        cursor = conn.execute(
            '''INSERT INTO inbox_items
               (item_type, customer_id, title, content, dedupe_key, status, created_at,
                resolved_at, resolution_reason, resolution_note,
                question_kind, question_key, source_type, resolution_source, resolved_by, evidence,
                request_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
            (item_type, customer_id, title, content, dedupe_key, status, created_at,
             resolved_at, resolution_reason, resolution_note,
             question_kind, question_key, source_type, resolution_source, resolved_by,
             evidence or '[]', request_json),
        )
        return int(cursor.lastrowid)

    account_id = None
    if customer_id is not None:
        account = conn.execute(
            '''SELECT account_id FROM trosa.account_legacy_refs
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id=trosa.compat_current_user()
                  AND legacy_customer_id=?''', (customer_id,),
        ).fetchone()
        if not account:
            raise ValueError('customer is not visible to the current user')
        account_id = account['account_id']
    def _find_existing():
        """Resolve a dedupe key to its single Inbox fact.

        Callers and legacy rows may hold the functional transport key while
        canonical storage namespaces it as ``compat:<user>:<raw>``.  Match the
        payload key, the raw column and the canonical column so both the first
        lookup and the post-conflict recovery reach the same fact.
        """
        return conn.execute(
            '''SELECT ref.legacy_id, item.id FROM trosa.inbox_items item
                 JOIN trosa.legacy_row_refs ref ON ref.target_id=item.id
                WHERE ref.organization_id=trosa.compat_org_id()
                  AND ref.legacy_user_id=trosa.compat_current_user()
                  AND ref.table_name='inbox_items'
                  AND (item.legacy_payload->>'compat_dedupe_key'=?
                       OR item.dedupe_key=?
                       OR item.dedupe_key='compat:' || trosa.compat_current_user() || ':' || ?)
                ORDER BY item.created_at, ref.legacy_id LIMIT 1''',
            (dedupe_key, dedupe_key, dedupe_key),
        ).fetchone()

    existing = _find_existing() if dedupe_key else None
    if existing:
        conn.execute(
            '''UPDATE trosa.inbox_items
                  SET account_id=?, item_type=?, title=?, content=?, status=?,
                      resolved_at=trosa.compat_time(?), resolution_reason=?, resolution_note=?,
                      question_kind=CASE WHEN ?<>'' THEN ? ELSE question_kind END,
                      question_key=CASE WHEN ?<>'' THEN ? ELSE question_key END,
                      source_type=CASE WHEN ?<>'' THEN ? ELSE source_type END,
                      evidence=COALESCE(NULLIF(?, '')::jsonb, evidence),
                      legacy_payload=coalesce(legacy_payload, '{}'::jsonb)
                          || CASE WHEN ?::text='' THEN '{}'::jsonb
                                  ELSE jsonb_build_object('sela_request_json', ?::text) END
                WHERE id=?''',
            (account_id, item_type, title, content, status, resolved_at, resolution_reason,
             resolution_note, question_kind, question_kind, question_key, question_key,
             source_type, source_type, evidence, request_json, request_json, existing['id']),
        )
        return int(existing['legacy_id'])
    legacy_id = conn.execute(
        "SELECT trosa.compat_next_id('inbox_items', trosa.compat_current_user())",
    ).fetchone()[0]
    target_id = conn.execute(
        "SELECT trosa.compat_uuid('inbox:' || trosa.compat_current_user() || ':' || ?::text)",
        (legacy_id,),
    ).fetchone()[0]
    payload_map = {}
    if dedupe_key:
        payload_map['compat_dedupe_key'] = dedupe_key
    if request_json:
        payload_map['sela_request_json'] = request_json
    payload = json.dumps(payload_map)
    inserted = conn.execute(
        '''INSERT INTO trosa.inbox_items
           (id, account_id, item_type, title, content, dedupe_key, status, created_at,
            resolved_at, resolution_reason, resolution_note,
            question_kind, question_key, source_type, resolution_source, resolved_by, evidence,
            legacy_payload)
           VALUES (?, ?, ?, ?, ?, CASE WHEN ?='' THEN '' ELSE 'compat:' || trosa.compat_current_user() || ':' || ? END, ?, coalesce(trosa.compat_time(?), now()),
                   trosa.compat_time(?), ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb)
           ON CONFLICT (dedupe_key) WHERE dedupe_key <> '' DO NOTHING''',
        (target_id, account_id, item_type, title, content, dedupe_key, dedupe_key, status,
         created_at, resolved_at, resolution_reason, resolution_note,
         question_kind, question_key, source_type, resolution_source, resolved_by,
         evidence or '[]', payload),
    )
    if dedupe_key and not inserted.rowcount:
        # A concurrent writer won the dedupe race: fall back to its row
        # instead of failing the whole business action with a 500.
        existing = _find_existing()
        if existing:
            conn.execute(
                '''UPDATE trosa.inbox_items
                      SET account_id=?, item_type=?, title=?, content=?, status=?,
                          resolved_at=trosa.compat_time(?), resolution_reason=?, resolution_note=?,
                          question_kind=CASE WHEN ?<>'' THEN ? ELSE question_kind END,
                          question_key=CASE WHEN ?<>'' THEN ? ELSE question_key END,
                          source_type=CASE WHEN ?<>'' THEN ? ELSE source_type END,
                          evidence=COALESCE(NULLIF(?, '')::jsonb, evidence),
                          legacy_payload=coalesce(legacy_payload, '{}'::jsonb)
                              || CASE WHEN ?::text='' THEN '{}'::jsonb
                                      ELSE jsonb_build_object('sela_request_json', ?::text) END
                    WHERE id=?''',
                (account_id, item_type, title, content, status, resolved_at, resolution_reason,
                 resolution_note, question_kind, question_kind, question_key, question_key,
                 source_type, source_type, evidence, request_json, request_json, existing['id']),
            )
            return int(existing['legacy_id'])
        # Never fabricate a legacy ref that points at a row we did not insert.
        raise ValueError('inbox dedupe conflict could not be resolved')
    conn.execute(
        '''INSERT INTO trosa.legacy_row_refs
           (organization_id, legacy_user_id, table_name, legacy_id, target_id)
           VALUES (trosa.compat_org_id(), trosa.compat_current_user(), 'inbox_items', ?, ?)
           ON CONFLICT (organization_id, legacy_user_id, table_name, legacy_id) DO NOTHING''',
        (legacy_id, target_id),
    )
    return int(legacy_id)


def update_interaction(
    conn: Any, *, interaction_id: int, occurred_on: str, activity_type: str, direction: str,
    content: str, result: str, next_plan: str, deal_events: Any = None,
) -> None:
    """Edit one Interaction's canonical event fields.

    ``deal_events`` is only written when the caller passes it; an edit that does
    not touch the marks leaves the stored ones alone.
    """
    events = normalize_deal_events(deal_events) if deal_events is not None else None
    if not postgres_mode():
        if events is None:
            conn.execute(
                '''UPDATE follow_up_logs SET follow_date=?, activity_type=?, direction=?, content=?,
                       result=?, next_plan=?, updated_at=datetime('now','localtime') WHERE id=?''',
                (occurred_on, activity_type, direction, content, result, next_plan, interaction_id),
            )
        else:
            conn.execute(
                '''UPDATE follow_up_logs SET follow_date=?, activity_type=?, direction=?, content=?,
                       result=?, next_plan=?, deal_events=?, updated_at=datetime('now','localtime') WHERE id=?''',
                (occurred_on, activity_type, direction, content, result, next_plan,
                 json.dumps(events) if events else '', interaction_id),
            )
        return
    changed = conn.execute(
        '''UPDATE trosa.timeline_events event
              SET occurred_at=trosa.compat_time(?), event_type=?, direction=?, content=?, result=?, next_plan=?
             FROM trosa.legacy_row_refs ref
            WHERE ref.organization_id=trosa.compat_org_id() AND ref.legacy_user_id=trosa.compat_current_user()
              AND ref.table_name='follow_up_logs' AND ref.legacy_id=? AND event.id=ref.target_id''',
        (occurred_on, activity_type, direction, content, result, next_plan, interaction_id),
    )
    if not changed.rowcount:
        raise ValueError('interaction is not visible to the current user')
    if events is not None:
        conn.execute(
            '''UPDATE trosa.timeline_events event
                  SET payload=coalesce(payload, '{}'::jsonb) || jsonb_build_object('deal_events', ?::jsonb)
                 FROM trosa.legacy_row_refs ref
                WHERE ref.organization_id=trosa.compat_org_id() AND ref.legacy_user_id=trosa.compat_current_user()
                  AND ref.table_name='follow_up_logs' AND ref.legacy_id=? AND event.id=ref.target_id''',
            (json.dumps(events), interaction_id),
        )


def set_interaction_flag(conn: Any, *, interaction_id: int, field: str, value: bool) -> None:
    """Set a formal Interaction lifecycle/reporting flag in event payload."""
    if field not in {'is_deleted', 'is_reported'}:
        raise ValueError('unsupported interaction flag')
    if not postgres_mode():
        column = 'is_deleted' if field == 'is_deleted' else 'is_reported'
        conn.execute(f'UPDATE follow_up_logs SET {column}=? WHERE id=?', (1 if value else 0, interaction_id))
        return
    changed = conn.execute(
        '''UPDATE trosa.timeline_events event
              SET payload=coalesce(payload, '{}'::jsonb) || jsonb_build_object(?::text, ?::boolean)
             FROM trosa.legacy_row_refs ref
            WHERE ref.organization_id=trosa.compat_org_id() AND ref.legacy_user_id=trosa.compat_current_user()
              AND ref.table_name='follow_up_logs' AND ref.legacy_id=? AND event.id=ref.target_id''',
        (field, value, interaction_id),
    )
    if not changed.rowcount:
        raise ValueError('interaction is not visible to the current user')


def set_customer_deleted(conn: Any, *, customer_id: int, deleted: bool, changed_at: str = '') -> None:
    """Soft-delete or restore the current user's Customer projection."""
    if not postgres_mode():
        conn.execute(
            'UPDATE customers SET is_deleted=?, deleted_at=?, updated_at=? WHERE id=?',
            (1 if deleted else 0, changed_at if deleted else '', changed_at, customer_id),
        )
        return
    # An account can have more than one legacy reference; archive belongs to
    # the caller's Customer record, never to the shared account.
    changed = conn.execute(
        '''UPDATE trosa.account_legacy_refs
              SET legacy_payload=coalesce(legacy_payload, '{}'::jsonb)
                   || jsonb_build_object('is_deleted', ?::text, 'deleted_at', ?::text)
            WHERE organization_id=trosa.compat_org_id()
              AND legacy_user_id=trosa.compat_current_user()
              AND legacy_customer_id=?''',
        ('1' if deleted else '0', changed_at if deleted else '', customer_id),
    )
    if not changed.rowcount:
        raise ValueError('customer is not visible to the current user')


def update_customer_priority(conn: Any, *, customer_id: int, action: str, changed_at: str = '') -> None:
    """Apply a pin action to the current user's Customer projection."""
    if action not in {'pin', 'unpin', 'up', 'down'}:
        raise ValueError('unsupported priority action')
    if not postgres_mode():
        customer = conn.execute(
            'SELECT id, coalesce(is_pinned, 0) AS is_pinned, coalesce(pinned_order, 0) AS pinned_order '
            'FROM customers WHERE id=? AND coalesce(is_deleted,0)=0', (customer_id,),
        ).fetchone()
        if not customer:
            raise ValueError('customer is not visible to the current user')
        if action == 'pin':
            next_order = conn.execute('SELECT coalesce(max(pinned_order),0)+1 FROM customers WHERE coalesce(is_pinned,0)=1').fetchone()[0]
            conn.execute('UPDATE customers SET is_pinned=1, pinned_order=?, pinned_at=? WHERE id=?',
                         (next_order, changed_at, customer_id))
        elif action == 'unpin':
            conn.execute("UPDATE customers SET is_pinned=0, pinned_order=0, pinned_at='' WHERE id=?", (customer_id,))
        else:
            operator, ordering = ('<', 'DESC') if action == 'up' else ('>', 'ASC')
            neighbor = conn.execute(
                f'''SELECT id, pinned_order FROM customers WHERE coalesce(is_pinned,0)=1
                      AND pinned_order {operator} ? ORDER BY pinned_order {ordering} LIMIT 1''',
                (customer['pinned_order'],),
            ).fetchone()
            if neighbor:
                conn.execute('UPDATE customers SET pinned_order=? WHERE id=?', (neighbor['pinned_order'], customer_id))
                conn.execute('UPDATE customers SET pinned_order=? WHERE id=?', (customer['pinned_order'], neighbor['id']))
        return
    customer = conn.execute(
        '''SELECT id, pinned_order FROM trosa.customer_records
            WHERE id=? AND deleted_at IS NULL''', (customer_id,),
    ).fetchone()
    if not customer:
        raise ValueError('customer is not visible to the current user')

    def _sync_pin_payload(target_customer_id: int, *, is_pinned: bool, pinned_order: int, pinned_at: str) -> None:
        conn.execute(
            '''UPDATE trosa.account_legacy_refs
                  SET legacy_payload=coalesce(legacy_payload, '{}'::jsonb)
                       || jsonb_build_object('is_pinned', ?::text, 'pinned_order', ?::text,
                                             'pinned_at', ?::text)
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id=trosa.compat_current_user()
                  AND legacy_customer_id=?''',
            ('1' if is_pinned else '0', str(pinned_order), pinned_at, target_customer_id),
        )

    if action == 'pin':
        next_order = conn.execute(
            '''SELECT coalesce(max(pinned_order),0)+1 FROM trosa.customer_records
                WHERE is_pinned AND deleted_at IS NULL''',
        ).fetchone()[0]
        _sync_pin_payload(customer_id, is_pinned=True, pinned_order=int(next_order or 0),
                          pinned_at=changed_at or '')
    elif action == 'unpin':
        _sync_pin_payload(customer_id, is_pinned=False, pinned_order=0, pinned_at='')
    else:
        operator, ordering = ('<', 'DESC') if action == 'up' else ('>', 'ASC')
        neighbor = conn.execute(
            f'''SELECT id, pinned_order FROM trosa.customer_records
                WHERE is_pinned AND deleted_at IS NULL AND pinned_order {operator} ?
                ORDER BY pinned_order {ordering} LIMIT 1''',
            (customer['pinned_order'],),
        ).fetchone()
        if neighbor:
            _sync_pin_payload(customer_id, is_pinned=True,
                              pinned_order=int(neighbor['pinned_order'] or 0), pinned_at='')
            _sync_pin_payload(int(neighbor['id']), is_pinned=True,
                              pinned_order=int(customer['pinned_order'] or 0), pinned_at='')


def update_contact(conn: Any, *, contact_id: int, values: dict[str, Any]) -> None:
    """Update Contact identity and attributes without using a compatibility write."""
    if not postgres_mode():
        conn.execute(
            '''UPDATE contacts SET name=?, title=?, email=?, phone=?, whatsapp=?, linkedin=?,
                   preferred_channel=?, contact_type=?, is_primary=?, notes=? WHERE id=?''',
            (values.get('name', ''), values.get('title', ''), values.get('email', ''), values.get('phone', ''),
             values.get('whatsapp', ''), values.get('linkedin', ''), values.get('preferred_channel', ''),
             values.get('contact_type', 'person'), values.get('is_primary', 0), values.get('notes', ''), contact_id),
        )
        return
    ref = conn.execute(
        '''SELECT * FROM trosa.contact_legacy_refs WHERE organization_id=trosa.compat_org_id()
              AND legacy_user_id=trosa.compat_current_user() AND legacy_contact_id=?''', (contact_id,),
    ).fetchone()
    if not ref:
        raise ValueError('contact is not visible to the current user')
    # The ref supplies the visible name.  Do not update a deduplicated Person
    # or ContactMethod in place: both can be referenced by another user.
    email = values.get('email', '')
    method_id = None
    if email:
        existing_method = conn.execute(
            '''SELECT id FROM core.contact_methods
                WHERE organization_id=trosa.compat_org_id() AND kind='email'
                  AND normalized_value=lower(?) LIMIT 1''', (email,),
        ).fetchone()
        method_id = existing_method['id'] if existing_method else None
    if email and not method_id:
        # A contact can retain historic email methods for audit/undo.  The
        # canonical identifier must therefore include the normalized address,
        # rather than colliding with the previous method every time the same
        # contact is corrected a second time.
        method_id = conn.execute(
            "SELECT trosa.compat_uuid('contact-method:' || trosa.compat_current_user() || ':' || ?::text || ':' || lower(?))",
            (contact_id, email),
        ).fetchone()[0]
        conn.execute(
            '''INSERT INTO core.contact_methods
               (id, organization_id, person_id, kind, value, normalized_value)
               VALUES (?, trosa.compat_org_id(), ?, 'email', ?, lower(?))''',
            (method_id, ref['person_id'], values.get('email', ''), values.get('email', '')),
        )
    conn.execute(
        '''UPDATE trosa.contact_legacy_refs SET name=?, title=?, phone=?, whatsapp=?, linkedin=?,
               preferred_channel=?, contact_type=?, is_primary=?, notes=?, contact_method_id=?, updated_at=now()
             WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=trosa.compat_current_user()
               AND legacy_contact_id=?''',
        (values.get('name', ''), values.get('title', ''), values.get('phone', ''), values.get('whatsapp', ''),
         values.get('linkedin', ''), values.get('preferred_channel', ''), values.get('contact_type', 'person'),
         bool(values.get('is_primary')), values.get('notes', ''), method_id, contact_id),
    )


def delete_contact(conn: Any, *, contact_id: int) -> None:
    """Remove a Contact from its Customer without destroying shared identity facts."""
    if not postgres_mode():
        conn.execute('DELETE FROM contacts WHERE id=?', (contact_id,))
        return
    changed = conn.execute(
        '''DELETE FROM trosa.contact_legacy_refs
            WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=trosa.compat_current_user()
              AND legacy_contact_id=?''', (contact_id,),
    )
    if not changed.rowcount:
        raise ValueError('contact is not visible to the current user')


def create_outreach_message(conn: Any, *, customer_id: int, subject: str, content: str, sent_on: str, reply_status: str, created_at: str) -> int:
    """Record a canonical outbound delivery and return its API id."""
    if not postgres_mode():
        cursor = conn.execute('''INSERT INTO outreach_emails (customer_id,subject,content,sent_date,reply_status,created_at)
                                 VALUES (?,?,?,?,?,?)''',
                              (customer_id, subject, content, sent_on, reply_status, created_at))
        return int(cursor.lastrowid)
    account = conn.execute('''SELECT account_id FROM trosa.account_legacy_refs WHERE organization_id=trosa.compat_org_id()
                              AND legacy_user_id=trosa.compat_current_user() AND legacy_customer_id=?''', (customer_id,)).fetchone()
    if not account: raise ValueError('customer is not visible to the current user')
    legacy_id = conn.execute("SELECT trosa.compat_next_id('outreach_emails', trosa.compat_current_user())").fetchone()[0]
    # A soft-deleted message keeps its row (delivery facts still reference it)
    # but loses the member's legacy row ref, so ``compat_next_id`` may hand the
    # same legacy id back.  The canonical UUID must not be derived from that
    # reusable id alone, or the new record would collide with the retained row.
    message_id = conn.execute(
        "SELECT trosa.compat_uuid('outreach:' || trosa.compat_current_user() || ':' || ?::text || ':' || gen_random_uuid()::text)",
        (legacy_id,)).fetchone()[0]
    conn.execute('''INSERT INTO trosa.outreach_messages (id,account_id,subject,body,sent_at,reply_status,created_at,legacy_payload)
                    VALUES (?,?,?,?,trosa.compat_time(?),?,coalesce(trosa.compat_time(?),now()),?::jsonb)''',
                 (message_id, account['account_id'], subject, content, sent_on, reply_status, created_at,
                  json.dumps({'customer_id': int(customer_id)})))
    conn.execute('''INSERT INTO trosa.legacy_row_refs (organization_id,legacy_user_id,table_name,legacy_id,target_id)
                    VALUES (trosa.compat_org_id(),trosa.compat_current_user(),'outreach_emails',?,?)''', (legacy_id,message_id))
    return int(legacy_id)


def update_outreach_message(conn: Any, *, outreach_id: int, reply_status: str, reply_content: str, reply_on: str,
                            external_updated_at: str = '') -> None:
    """Record a reply on an outreach; ``external_updated_at`` stamps the source revision when given."""
    if not postgres_mode():
        conn.execute('UPDATE outreach_emails SET reply_status=?, reply_content=?, reply_date=? WHERE id=?',
                     (reply_status, reply_content, reply_on, outreach_id))
        if external_updated_at:
            conn.execute('UPDATE outreach_emails SET external_updated_at=? WHERE id=?',
                         (external_updated_at, outreach_id))
        return
    changed=conn.execute('''UPDATE trosa.outreach_messages message SET reply_status=?,reply_content=?,reply_at=trosa.compat_time(?),
                             legacy_payload=CASE WHEN ?::text='' THEN message.legacy_payload
                                 ELSE coalesce(message.legacy_payload,'{}'::jsonb)
                                      || jsonb_build_object('external_updated_at', ?::text) END
                             FROM trosa.legacy_row_refs ref WHERE ref.organization_id=trosa.compat_org_id()
                             AND ref.legacy_user_id=trosa.compat_current_user() AND ref.table_name='outreach_emails'
                             AND ref.legacy_id=? AND message.id=ref.target_id''',
                         (reply_status,reply_content,reply_on,external_updated_at,external_updated_at,outreach_id))
    if not changed.rowcount: raise ValueError('outreach is not visible')


def delete_outreach_message(conn: Any, *, outreach_id: int) -> None:
    if not postgres_mode():
        conn.execute('DELETE FROM outreach_emails WHERE id=?', (outreach_id,)); return
    ref = conn.execute('''DELETE FROM trosa.legacy_row_refs WHERE organization_id=trosa.compat_org_id()
                          AND legacy_user_id=trosa.compat_current_user() AND table_name='outreach_emails'
                          AND legacy_id=? RETURNING target_id''', (outreach_id,)).fetchone()
    if not ref: raise ValueError('outreach is not visible')
    target_id = ref['target_id']
    # Delivery events are provider facts (sent/bounced) and must survive the
    # member deleting the timeline entry; they point at the message without an
    # ON DELETE action. Keep the message row hidden instead of failing the
    # delete, matching the compatibility view trigger's behaviour.
    retained = conn.execute(
        '''SELECT 1 FROM trosa.legacy_row_refs WHERE target_id=?
           UNION ALL
           SELECT 1 FROM trosa.email_delivery_events WHERE outreach_message_id=?
           LIMIT 1''', (target_id, target_id)).fetchone()
    if retained:
        conn.execute(
            '''UPDATE trosa.outreach_messages
                  SET legacy_payload=coalesce(legacy_payload,'{}'::jsonb)
                      || jsonb_build_object('is_deleted','1','deleted_at',now()::text)
                WHERE id=?''', (target_id,))
    else:
        conn.execute('DELETE FROM trosa.outreach_messages WHERE id=?', (target_id,))


def set_outreach_reported(conn: Any, *, outreach_id: int, reported: bool) -> None:
    if not postgres_mode():
        conn.execute('UPDATE outreach_emails SET is_reported=? WHERE id=?', (1 if reported else 0, outreach_id)); return
    changed = conn.execute(
        '''UPDATE trosa.outreach_messages message
              SET legacy_payload=coalesce(legacy_payload,'{}'::jsonb) || jsonb_build_object('is_reported', ?::boolean)
             FROM trosa.legacy_row_refs ref WHERE ref.organization_id=trosa.compat_org_id()
               AND ref.legacy_user_id=trosa.compat_current_user() AND ref.table_name='outreach_emails'
               AND ref.legacy_id=? AND message.id=ref.target_id''', (reported, outreach_id))
    if not changed.rowcount: raise ValueError('outreach is not visible')


def set_customer_stage(conn: Any, *, customer_ids: Iterable[int], stage: str) -> int:
    """Set the formal user-scoped Customer business stage."""
    ids = _ids(customer_ids)
    if not ids:
        return 0
    placeholders = ','.join('?' for _ in ids)
    if not postgres_mode():
        return int(conn.execute(
            f'UPDATE customers SET business_stage=?, updated_at=datetime(\'now\',\'localtime\') WHERE id IN ({placeholders})',
            [stage, *ids],
        ).rowcount or 0)
    return int(conn.execute(
        f'''INSERT INTO trosa.customer_states
               (organization_id, legacy_user_id, legacy_customer_id, account_id, business_stage, updated_at)
           SELECT ref.organization_id, ref.legacy_user_id, ref.legacy_customer_id, ref.account_id, ?, now()
             FROM trosa.account_legacy_refs ref
            WHERE ref.organization_id=trosa.compat_org_id() AND ref.legacy_user_id=trosa.compat_current_user()
              AND ref.legacy_customer_id IN ({placeholders})
           ON CONFLICT (organization_id, legacy_user_id, legacy_customer_id)
           DO UPDATE SET business_stage=excluded.business_stage, updated_at=now()''',
        [stage, *ids],
    ).rowcount or 0)


def set_customer_level(conn: Any, *, customer_ids: Iterable[int], level: str) -> int:
    """Set the current user's Customer priority level."""
    ids = _ids(customer_ids)
    if not ids:
        return 0
    placeholders = ','.join('?' for _ in ids)
    if not postgres_mode():
        return int(conn.execute(
            f'UPDATE customers SET level=?, updated_at=datetime(\'now\',\'localtime\') WHERE id IN ({placeholders})',
            [level, *ids],
        ).rowcount or 0)
    return int(conn.execute(
        f'''UPDATE trosa.account_legacy_refs
               SET legacy_payload=coalesce(legacy_payload, '{{}}'::jsonb)
                    || jsonb_build_object('level', ?::text)
             WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=trosa.compat_current_user()
               AND legacy_customer_id IN ({placeholders})''',
        [level, *ids],
    ).rowcount or 0)


def update_customer(conn: Any, *, customer_id: int, values: dict[str, Any]) -> None:
    """Update the current user's Customer record without changing a shared Account."""
    if not postgres_mode():
        raise ValueError('SQLite callers retain their local aggregate adapter')
    ref = conn.execute(
        '''SELECT ref.account_id, account.company_id FROM trosa.account_legacy_refs ref
             JOIN trosa.accounts account ON account.id=ref.account_id
            WHERE ref.organization_id=trosa.compat_org_id() AND ref.legacy_user_id=trosa.compat_current_user()
              AND ref.legacy_customer_id=?''', (customer_id,),
    ).fetchone()
    if not ref:
        raise ValueError('customer is not visible to the current user')
    if any(key in values for key in ('business_stage', 'business_role', 'customer_judgment')):
        conn.execute(
            '''INSERT INTO trosa.customer_states
                   (organization_id, legacy_user_id, legacy_customer_id, account_id, business_stage, business_role, customer_judgment, updated_at)
               VALUES (trosa.compat_org_id(), trosa.compat_current_user(), ?, ?, ?, ?, ?, now())
               ON CONFLICT (organization_id, legacy_user_id, legacy_customer_id) DO UPDATE
               SET business_stage=excluded.business_stage, business_role=excluded.business_role,
                   customer_judgment=excluded.customer_judgment, updated_at=now()''',
            (customer_id, ref['account_id'], values.get('business_stage', ''), values.get('business_role', ''),
             values.get('customer_judgment', '')),
        )
    # Only persist the fields the caller actually supplied.  ``customer_records``
    # treats a present payload key as authoritative, so defaulting an absent key
    # to '' silently clears canonical data (external_source/external_id, status,
    # type, last_interaction_on) on any partial update.
    payload_fields = (
        ('name', ('name',)), ('company', ('company',)), ('country', ('country',)),
        ('level', ('level',)), ('type', ('customer_type', 'type')),
        ('website', ('website',)), ('profile', ('profile',)), ('field', ('field',)),
        ('industry', ('industry',)), ('company_size', ('company_size',)),
        ('annual_revenue', ('annual_revenue',)), ('tags', ('tags',)),
        ('status', ('status',)), ('notes', ('notes',)), ('system_notes', ('system_notes',)),
        ('import_source', ('import_source',)), ('external_source', ('external_source',)),
        ('external_id', ('external_id',)), ('last_contact', ('last_contact',)),
        ('next_follow_up', ('next_follow_up',)), ('source', ('source',)),
        ('source_detail', ('source_detail',)),
        ('timezone', ('timezone',)), ('timezone_source', ('timezone_source',)),
        ('reply_habit', ('reply_habit',)),
    )
    customer_payload: dict[str, Any] = {}
    for target, sources in payload_fields:
        for source in sources:
            if source in values:
                customer_payload[target] = values.get(source) or ''
                break
    if 'manual_next_follow' in values:
        customer_payload['manual_next_follow'] = bool(values.get('manual_next_follow'))
    elif 'manual_next_task' in values:
        customer_payload['manual_next_follow'] = bool(values.get('manual_next_task'))
    conn.execute(
        '''UPDATE trosa.account_legacy_refs
              SET legacy_payload=(coalesce(legacy_payload, '{}'::jsonb)
                                  - ARRAY['business_stage', 'business_role', 'customer_judgment'])
                                 || ?::jsonb
            WHERE organization_id=trosa.compat_org_id()
              AND legacy_user_id=trosa.compat_current_user()
              AND legacy_customer_id=?''',
        (json.dumps(customer_payload), customer_id),
    )


def create_customer(conn: Any, *, values: dict[str, Any]) -> int:
    """Create the complete canonical Customer aggregate and its API id."""
    if not postgres_mode():
        raise ValueError('SQLite callers retain their local aggregate adapter')
    customer_id = conn.execute(
        "SELECT trosa.compat_next_id('customers', trosa.compat_current_user())",
    ).fetchone()[0]
    # Fresh canonical identity per created customer.  A per-user customer id
    # can be reused after an explicit transfer, so the identity must not depend
    # on it.
    company_id = str(uuid.uuid4())
    account_id = str(uuid.uuid4())
    owner_user_id = conn.execute(
        '''SELECT id FROM identity.users
            WHERE organization_id=trosa.compat_org_id()
              AND legacy_user_id=trosa.compat_current_user()''',
    ).fetchone()[0]
    conn.execute(
        '''INSERT INTO core.companies
           (id, organization_id, canonical_name, normalized_name, website, country_code)
           VALUES (?, trosa.compat_org_id(), ?, lower(?), ?, ?)''',
        (company_id, values.get('company', ''), values.get('company', ''), values.get('website', ''), values.get('country', '')),
    )
    account_provenance = {}
    if values.get('import_source') == 'sela-v2' and values.get('external_source') == 'sela':
        account_provenance = {'import_source': 'sela-v2', 'external_source': 'sela'}
    conn.execute(
        '''INSERT INTO trosa.accounts
           (id, organization_id, company_id, owner_user_id, display_name, priority_level, profile, field, industry,
            company_size, annual_revenue, tags, last_contact_at, next_follow_up_at, legacy_payload)
           VALUES (?, trosa.compat_org_id(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, trosa.compat_time(?),
                   trosa.compat_time(?), ?::jsonb)''',
        (account_id, company_id, owner_user_id, values.get('name', ''), values.get('level', ''), values.get('profile', ''),
         values.get('field', ''), values.get('industry', ''), values.get('company_size', ''),
         values.get('annual_revenue', ''), values.get('tags', ''), values.get('last_contact', ''), values.get('next_follow_up', ''),
         json.dumps(account_provenance)),
    )
    conn.execute(
        '''INSERT INTO trosa.account_legacy_refs
           (organization_id, legacy_user_id, legacy_customer_id, account_id, source_db, legacy_payload)
           VALUES (trosa.compat_org_id(), trosa.compat_current_user(), ?, ?, 'modern-trosa', ?::jsonb)''',
        (customer_id, account_id, json.dumps(values)),
    )
    from customer_timezone import TIMEZONE_SOURCE_INFERRED, infer_timezone

    timezone = values.get('timezone') or infer_timezone(values.get('country', ''))
    timezone_source = values.get('timezone_source') or (TIMEZONE_SOURCE_INFERRED if timezone else '')
    conn.execute(
        '''INSERT INTO trosa.customer_details
           (account_id, notes, system_notes, import_source, external_source, external_id,
            source, source_detail, timezone, timezone_source, manual_next_task)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
        (account_id, values.get('notes', ''), values.get('system_notes', ''),
         values.get('import_source', 'manual'), values.get('external_source', ''),
         values.get('external_id', ''), values.get('source', ''),
         values.get('source_detail', ''), timezone, timezone_source,
         bool(values.get('manual_next_follow'))),
    )
    conn.execute(
        '''INSERT INTO trosa.customer_states
           (organization_id, legacy_user_id, legacy_customer_id, account_id, business_stage, business_role, customer_judgment)
           VALUES (trosa.compat_org_id(), trosa.compat_current_user(), ?, ?, ?, ?, ?)''',
        (customer_id, account_id, values.get('business_stage', ''), values.get('business_role', ''),
         values.get('customer_judgment', '')),
    )
    return int(customer_id)


def transfer_customer(conn: Any, *, customer_id: int, to_user: str) -> int:
    """Move an active Customer (account and history) to another owner.

    The database enforces a single active owner per account, so transfer is an
    explicit operation rather than a second shared owner.  A target that already
    owns a customer for the same shared company is reported instead of merged.
    """
    if not postgres_mode():
        raise ValueError('customer transfer is only available in PostgreSQL mode')
    from_user = str(conn.execute('SELECT trosa.compat_current_user() AS legacy_user').fetchone()[0])
    row = conn.execute(
        'SELECT trosa.transfer_customer_account(?, ?) AS customer_id',
        (int(customer_id), str(to_user)),
    ).fetchone()
    new_customer_id = int(row['customer_id'])
    _transfer_prospect_profiles(conn, from_user, int(customer_id), str(to_user), new_customer_id)
    return new_customer_id


def _transfer_prospect_profiles(conn: Any, from_user: str, customer_id: int,
                                to_user: str, new_customer_id: int) -> None:
    """Keep explicit stop-contact facts attached to the transferred Customer.

    ``agent_prospect_profiles`` is keyed by member + legacy customer id, which
    the transfer re-keys.  Move every profile row of this customer to the new
    owner; when the target already has a row for the same source or customer,
    keep the stricter contact permission and drop the stale row.  If the same
    Sela source already belongs to another target customer, a stop fact moves
    to the transferred customer instead of staying on the unrelated customer;
    when that other customer is stopped too, the transfer is refused unless the
    transferred account's own outreach rows still link the stop fact, so
    neither customer ever loses an explicit stop fact.
    """
    rows = conn.execute(
        '''SELECT id, source, source_id, contact_permission, suppression_reason, suppression_at
             FROM trosa.agent_prospect_profiles
            WHERE organization_id=trosa.compat_org_id()
              AND legacy_user_id=? AND customer_id=?
            ORDER BY id''',
        (from_user, customer_id)).fetchall()
    account_row = conn.execute(
        '''SELECT account_id FROM trosa.account_legacy_refs
            WHERE organization_id=trosa.compat_org_id()
              AND legacy_user_id=? AND legacy_customer_id=?''',
        (to_user, new_customer_id)).fetchone()
    account_id = account_row[0] if account_row else None
    for raw in rows:
        row = dict(raw)
        targets = [dict(item) for item in conn.execute(
            '''SELECT id, customer_id, contact_permission
                 FROM trosa.agent_prospect_profiles
                WHERE organization_id=trosa.compat_org_id()
                  AND legacy_user_id=? AND source=?
                  AND (source_id=? OR customer_id=?)
                ORDER BY id''',
            (to_user, row['source'], row['source_id'], new_customer_id)).fetchall()]
        if not targets:
            conn.execute(
                '''UPDATE trosa.agent_prospect_profiles
                      SET legacy_user_id=?, customer_id=?,
                          updated_at=to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
                    WHERE organization_id=trosa.compat_org_id() AND id=?''',
                (to_user, new_customer_id, row['id']))
            continue
        same_customer = [item for item in targets if item['customer_id'] == new_customer_id]
        target = same_customer[0] if same_customer else targets[0]
        stopped = row['contact_permission'] == 'do_not_contact'
        if stopped and target['customer_id'] != new_customer_id \
                and target['contact_permission'] == 'do_not_contact':
            # The target member already stopped the customer owning this Sela
            # source.  Only the transferred account's own matching outreach row
            # lets the stale profile keep suppressing it; without one no second
            # profile row may carry the same source id, so refuse the transfer
            # instead of dropping either explicit stop fact.
            linked = account_id is not None and bool(conn.execute(
                '''SELECT 1 FROM trosa.outreach_messages m
                    WHERE m.account_id=?
                      AND COALESCE(m.legacy_payload->>'external_source', '')=?
                      AND COALESCE(m.legacy_payload->>'external_id', '')=?''',
                (account_id, row['source'], row['source_id'])).fetchone())
            if linked:
                continue
            raise ValueError(
                '目标成员已有同一 Sela 来源编号的停联档案且指向另一客户，被转交客户也没有可关联的'
                '外联记录；请先合并重复客户或处理重复来源后再转交')
        if stopped and target['customer_id'] != new_customer_id:
            conn.execute(
                '''UPDATE trosa.agent_prospect_profiles
                      SET customer_id=?, contact_permission='do_not_contact',
                          suppression_reason=?, suppression_at=?,
                          updated_at=to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
                    WHERE organization_id=trosa.compat_org_id() AND id=?''',
                (new_customer_id, row['suppression_reason'] or '',
                 row['suppression_at'] or '', target['id']))
        elif stopped and target['contact_permission'] != 'do_not_contact':
            conn.execute(
                '''UPDATE trosa.agent_prospect_profiles
                      SET contact_permission='do_not_contact', suppression_reason=?,
                          suppression_at=?, updated_at=to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
                    WHERE organization_id=trosa.compat_org_id() AND id=?''',
                (row['suppression_reason'] or '', row['suppression_at'] or '', target['id']))
        conn.execute(
            'DELETE FROM trosa.agent_prospect_profiles '
            'WHERE organization_id=trosa.compat_org_id() AND id=?', (row['id'],))


def update_task(
    conn: Any, *, task_id: int, title: str, content: str, reason: str, due_on: str,
    now: str = '', manual_order: int | None = None,
) -> None:
    """Edit a Task through ``trosa.tasks`` without reopening a reminder model."""
    if not postgres_mode():
        assignments = 'title=?, content=?, reason=?, remind_date=?, updated_at=?'
        values: list[Any] = [title, content, reason, due_on, now]
        if manual_order is not None:
            assignments += ', manual_order=?'
            values.append(manual_order)
        values.append(task_id)
        conn.execute(f'UPDATE reminders SET {assignments} WHERE id=?', values)
        return
    assignments = '''title=?, content=?, reason=?, due_at=trosa.compat_time(?), updated_at=now()'''
    values = [title, content, reason, due_on]
    if manual_order is not None:
        assignments += ', manual_order=?'
        values.append(manual_order)
    values.append(task_id)
    # The status predicate makes the reschedule-vs-complete race atomic: a
    # task completed concurrently is reported as gone instead of being
    # silently resurrected as an open task.
    changed = conn.execute(
        f'''UPDATE trosa.tasks task SET {assignments}
              FROM trosa.legacy_row_refs ref
             WHERE ref.organization_id=trosa.compat_org_id()
               AND ref.legacy_user_id=trosa.compat_current_user()
               AND ref.table_name='reminders' AND ref.legacy_id=?
               AND task.id=ref.target_id AND task.status='open' ''',
        values,
    )
    if not changed.rowcount:
        raise ValueError('task is not visible to the current user')


def customer_interactions(
    conn: Any, customer_id: int, *, limit: int | None = None, offset: int = 0, customer_ids=None,
) -> list[dict]:
    """Return a single product-level timeline across communication and email.

    ``kind`` describes what happened, while ``source`` describes where the
    durable fact arrived.  Upper layers do not branch on historical table
    names.  An outbound delivery remains an interaction but does not by itself
    establish a customer relationship; that rule lives in ``customer_facts``.
    """
    if postgres_mode():
        ids = _ids(customer_ids) if customer_ids is not None else [customer_id]
        if not ids:
            return []
        marks = ','.join('?' for _ in ids)
        query = f'''SELECT id, customer_id, kind, occurred_on, activity_type,
                          direction, content, result, next_plan, source,
                          is_reported, delivery_status, reply_date, created_at
                     FROM trosa.customer_interactions
                    WHERE customer_id IN ({marks})
                    ORDER BY occurred_on DESC, created_at DESC, id DESC'''
        params: list[Any] = ids
        if limit is not None:
            query += ' LIMIT ? OFFSET ?'
            params.extend([max(1, int(limit)), max(0, int(offset))])
        items = [dict(row) for row in conn.execute(query, params).fetchall()]
        _add_compatibility_aliases(items)
        _attach_deal_events(conn, items)
        return items
    query = '''SELECT * FROM (
                   SELECT 'communication' AS kind, f.id, f.customer_id,
                          f.follow_date AS occurred_on, f.created_at,
                          f.activity_type, f.direction, f.content, f.result,
                          f.next_plan, f.source, COALESCE(f.is_reported, 0) AS is_reported,
                          '' AS delivery_status, '' AS reply_date
                     FROM follow_up_logs f
                    WHERE f.customer_id=? AND (f.is_deleted=0 OR f.is_deleted IS NULL)
                   UNION ALL
                   SELECT 'email' AS kind, o.id, o.customer_id,
                          o.sent_date AS occurred_on, o.created_at,
                          'outreach_email' AS activity_type, 'outbound' AS direction,
                          o.subject AS content, o.reply_content AS result,
                          '' AS next_plan, 'gmail_delivery' AS source,
                          COALESCE(o.is_reported, 0) AS is_reported,
                          COALESCE(o.reply_status, '') AS delivery_status,
                          COALESCE(o.reply_date, '') AS reply_date
                     FROM outreach_emails o WHERE o.customer_id=?
               ) interactions
              ORDER BY occurred_on DESC, created_at DESC, id DESC'''
    params: list[Any] = [customer_id, customer_id]
    if limit is not None:
        query += ' LIMIT ? OFFSET ?'
        params.extend([max(1, int(limit)), max(0, int(offset))])
    items = [dict(row) for row in conn.execute(query, params).fetchall()]
    # ``type`` and ``date`` keep existing API clients working during the
    # endpoint transition. New consumers use ``kind`` and ``occurred_on``.
    _add_compatibility_aliases(items)
    _attach_deal_events(conn, items)
    return items


def recent_interactions(
    conn: Any, *, kind: str | None = None, limit: int | None = None,
    offset: int = 0, customer_ids=None, direction: str | None = None,
    since: str | None = None, flow: str | None = None,
) -> list[dict]:
    """Return interactions ordered by newest first, optionally for a set of customers.

    Unlike :func:`customer_interactions` this does not require a single customer
    and does not load every row when a limit is supplied, so global history and
    search surfaces no longer issue one query per customer.

    ``direction`` filters the raw ``direction`` column.  ``flow`` filters by
    business side instead: ``flow='customer'`` uses
    :data:`CUSTOMER_SIDE_PREDICATE` (inbound/two-way contact or a recorded
    customer reply) and ``flow='us'`` uses :data:`OUR_SIDE_PREDICATE`.  ``flow``
    is the safe way to ask "did this customer really reply" without missing
    two-way or reply-typed rows, and it is the same definition the UI uses.
    ``since`` bounds the result to ``occurred_on >= since``.
    """
    if flow is not None and flow not in ('customer', 'us'):
        raise ValueError("flow must be 'customer' or 'us'")
    if postgres_mode():
        params: list[Any] = []
        where = []
        if customer_ids is not None:
            ids = _ids(customer_ids)
            if not ids:
                return []
            where.append('customer_id IN (' + ','.join('?' for _ in ids) + ')')
            params.extend(ids)
        if kind is not None:
            where.append('kind=?')
            params.append(kind)
        if direction is not None:
            where.append('direction=?')
            params.append(direction)
        if flow == 'customer':
            where.append(CUSTOMER_SIDE_PREDICATE)
        elif flow == 'us':
            where.append(OUR_SIDE_PREDICATE)
        if since is not None:
            where.append('CAST(occurred_on AS TEXT) >= ?')
            params.append(since)
        clause = (' WHERE ' + ' AND '.join(where)) if where else ''
        query = f'''SELECT id, customer_id, kind, occurred_on, activity_type, direction,
                           content, result, next_plan, source, is_reported,
                           delivery_status, reply_date, created_at
                      FROM trosa.customer_interactions{clause}
                     ORDER BY occurred_on DESC, created_at DESC, id DESC'''
        if limit is not None:
            query += ' LIMIT ? OFFSET ?'
            params.extend([max(1, int(limit)), max(0, int(offset))])
        items = [dict(row) for row in conn.execute(query, params).fetchall()]
        _add_compatibility_aliases(items)
        _attach_deal_events(conn, items)
        return items
    params = []
    where = []
    if customer_ids is not None:
        ids = _ids(customer_ids)
        if not ids:
            return []
        where.append('customer_id IN (' + ','.join('?' for _ in ids) + ')')
        params.extend(ids)
    if kind is not None:
        where.append('kind=?')
        params.append(kind)
    if direction is not None:
        where.append('direction=?')
        params.append(direction)
    if flow == 'customer':
        where.append(CUSTOMER_SIDE_PREDICATE)
    elif flow == 'us':
        where.append(OUR_SIDE_PREDICATE)
    if since is not None:
        where.append('CAST(occurred_on AS TEXT) >= ?')
        params.append(since)
    clause = (' WHERE ' + ' AND '.join(where)) if where else ''
    query = f'''SELECT * FROM (
                   SELECT 'communication' AS kind, f.id, f.customer_id,
                          f.follow_date AS occurred_on, f.created_at,
                          f.activity_type, f.direction, f.content, f.result,
                          f.next_plan, f.source, COALESCE(f.is_reported, 0) AS is_reported,
                          '' AS delivery_status, '' AS reply_date
                     FROM follow_up_logs f
                  UNION ALL
                   SELECT 'email' AS kind, o.id, o.customer_id,
                          o.sent_date AS occurred_on, o.created_at,
                          'outreach_email' AS activity_type, 'outbound' AS direction,
                          o.subject AS content, o.reply_content AS result,
                          '' AS next_plan, 'gmail_delivery' AS source,
                          COALESCE(o.is_reported, 0) AS is_reported,
                          COALESCE(o.reply_status, '') AS delivery_status,
                          COALESCE(o.reply_date, '') AS reply_date
                     FROM outreach_emails o
               ) interactions{clause}
              ORDER BY occurred_on DESC, created_at DESC, id DESC'''
    if limit is not None:
        query += ' LIMIT ? OFFSET ?'
        params.extend([max(1, int(limit)), max(0, int(offset))])
    items = [dict(row) for row in conn.execute(query, params).fetchall()]
    _add_compatibility_aliases(items)
    _attach_deal_events(conn, items)
    return items


def _attach_deal_events(conn: Any, items: list[dict]) -> None:
    """Add ``deal_events`` (list) to communication rows; one batched lookup.

    The read view carries no payload, so marks are fetched by record id.
    Channel labels (``activity_type``) are never touched.
    """
    ids = sorted({int(item['id']) for item in items if item.get('kind') == 'communication' and item.get('id')})
    marks: dict[int, list[str]] = {}
    if ids:
        holders = ','.join('?' for _ in ids)
        if postgres_mode():
            rows = conn.execute(
                f"""SELECT ref.legacy_id AS id, event.payload->'deal_events' AS deal_events
                      FROM trosa.legacy_row_refs ref
                      JOIN trosa.timeline_events event ON event.id=ref.target_id
                     WHERE ref.organization_id=trosa.compat_org_id()
                       AND ref.legacy_user_id=trosa.compat_current_user()
                       AND ref.table_name='follow_up_logs' AND ref.legacy_id IN ({holders})
                       AND jsonb_exists(event.payload, 'deal_events')""", ids).fetchall()
        else:
            rows = conn.execute(
                f"SELECT id, deal_events FROM follow_up_logs WHERE id IN ({holders}) AND deal_events<>''", ids,
            ).fetchall()
        for row in rows:
            marks[int(row['id'])] = normalize_deal_events(row['deal_events'])
    for item in items:
        item['deal_events'] = marks.get(int(item['id']), []) if item.get('kind') == 'communication' and item.get('id') else []


def _add_compatibility_aliases(items: list[dict]) -> None:
    """Keep response contracts stable while callers move to Interaction."""
    for item in items:
        # The single read choke point for every timeline/search/CLI surface:
        # strip retired Sela import provenance here so no read path can leak it.
        for field in ('content', 'result'):
            value = item.get(field)
            if isinstance(value, str) and value and looks_like_legacy_sela_content(value):
                item[field] = clean_legacy_sela_content(value)
        if isinstance(item.get('result'), str):
            item['result'] = plain_reply_result(item['result'])
        item['type'] = 'follow' if item['kind'] == 'communication' else 'outreach'
        item['date'] = item['occurred_on']
        if item['kind'] == 'communication':
            item['follow_date'] = item['occurred_on']
        else:
            item['sent_date'] = item['occurred_on']
            item['subject'] = plain_outreach_subject(item.get('content'))
            item['reply_status'] = item.get('delivery_status') or ''


def customer_interaction_count(conn: Any, customer_id: int) -> int:
    if postgres_mode():
        row = conn.execute(
            'SELECT COUNT(*) FROM trosa.customer_interactions WHERE customer_id=?', (customer_id,),
        ).fetchone()
        return int(row[0] if row else 0)
    row = conn.execute(
        '''SELECT COUNT(*) FROM (
               SELECT id FROM follow_up_logs
                WHERE customer_id=? AND (is_deleted=0 OR is_deleted IS NULL)
               UNION ALL SELECT id FROM outreach_emails WHERE customer_id=?
           ) history''',
        (customer_id, customer_id),
    ).fetchone()
    return int(row[0] if row else 0)


def customer_facts(conn: Any, customer_ids: Iterable[int]) -> dict[int, dict]:
    """Project the one shared definition of relationship and next-work facts."""
    ids = _ids(customer_ids)
    facts = {customer_id: {
        'contact_state': 'uncontacted', 'has_contact': False,
        'latest_communication_date': '', 'latest_activity': None,
        'first_contact_date': '',
        'next_task': None, 'next_task_date': '', 'next_task_title': '',
        'waiting_reply': False, 'latest_email_date': '', 'latest_email_status': '',
    } for customer_id in ids}
    if not ids:
        return facts

    if postgres_mode():
        marks = ','.join('?' for _ in ids)
        # One statement returns the newest communication and newest email per
        # customer together with the durable relationship signal, so the fact
        # projection stays two set-based queries (this + open tasks) instead of
        # one query per customer or loading full history into Python.
        rows = conn.execute(
            f'''SELECT ranked.customer_id, ranked.id, ranked.kind, ranked.occurred_on,
                       ranked.activity_type, ranked.direction, ranked.content, ranked.result,
                       ranked.next_plan, ranked.source, ranked.is_reported,
                       ranked.delivery_status, ranked.reply_date, ranked.created_at,
                       (signal.customer_id IS NOT NULL) AS has_contact,
                       ranked.first_contact_date
                  FROM (
                      SELECT customer_id, id, kind, occurred_on, activity_type, direction,
                             content, result, next_plan, source, is_reported,
                             delivery_status, reply_date, created_at,
                             ROW_NUMBER() OVER (
                                 PARTITION BY customer_id, kind
                                 ORDER BY occurred_on DESC, created_at DESC, id DESC
                             ) AS rn,
                             MIN(occurred_on) OVER (PARTITION BY customer_id) AS first_contact_date
                        FROM trosa.customer_interactions
                       WHERE customer_id IN ({marks})
                  ) ranked
                  LEFT JOIN (
                      SELECT DISTINCT customer_id FROM trosa.customer_interactions
                       WHERE customer_id IN ({marks}) AND (
                           (kind='communication' AND (direction IN ('inbound','two_way')
                                OR activity_type='customer_reply'))
                           OR (kind='email' AND delivery_status='replied'))
                  ) signal ON signal.customer_id = ranked.customer_id
                 WHERE ranked.rn=1''',
            ids + ids,
        ).fetchall()
        latest: dict[int, dict[str, dict]] = {}
        first_contacts: dict[int, str] = {}
        for row in rows:
            item = dict(row)
            _add_compatibility_aliases([item])
            customer_id = int(item['customer_id'])
            latest.setdefault(customer_id, {})[item['kind']] = item
            if item.get('first_contact_date'):
                first_contacts[customer_id] = str(item['first_contact_date'])[:10]

        def _sort_key(item: dict) -> tuple:
            return (str(item.get('occurred_on') or ''), str(item.get('created_at') or ''),
                    int(item.get('id') or 0))

        tasks_by_customer: dict[int, dict] = {}
        for row in conn.execute(
            f'''SELECT customer_id, id, title, content, reason, due_date AS remind_date,
                       task_type AS reminder_type, source_activity_legacy_id AS source_activity_id
                  FROM (
                      SELECT customer_id, id, title, content, reason, due_date, task_type,
                             source_activity_legacy_id, manual_order,
                             ROW_NUMBER() OVER (
                                 PARTITION BY customer_id
                                 ORDER BY due_date ASC, manual_order ASC, id ASC
                             ) AS rn
                        FROM trosa.customer_tasks
                       WHERE customer_id IN ({marks}) AND status='open'
                  ) ranked WHERE rn=1''',
            ids,
        ).fetchall():
            tasks_by_customer[int(row['customer_id'])] = dict(row)

        for customer_id in ids:
            fact = facts[customer_id]
            if customer_id in first_contacts:
                fact['first_contact_date'] = first_contacts[customer_id]
            by_kind = latest.get(customer_id, {})
            communication = by_kind.get('communication')
            email = by_kind.get('email')
            if communication:
                fact['latest_communication_date'] = communication.get('occurred_on') or ''
                fact['latest_activity'] = communication
            if email:
                fact['latest_email_date'] = email.get('occurred_on') or ''
                fact['latest_email_status'] = email.get('delivery_status') or ''
                # The newest interaction overall decides "waiting for reply";
                # an older pending email behind a newer real communication is
                # not waiting.
                if communication is None or _sort_key(email) > _sort_key(communication):
                    fact['waiting_reply'] = email.get('delivery_status') in ('pending', 'no_reply')
                if fact['latest_activity'] is None:
                    fact['latest_activity'] = email
            if any(item.get('has_contact') for item in by_kind.values()):
                fact['has_contact'] = True
            task = tasks_by_customer.get(customer_id)
            if task:
                fact['next_task'] = task
                fact['next_task_date'] = task.get('remind_date') or ''
                fact['next_task_title'] = task.get('title') or task.get('content') or ''
            fact['contact_state'] = 'contacted' if fact['has_contact'] else 'uncontacted'
        return facts

    marks = ','.join('?' for _ in ids)
    communications = conn.execute(
        f'''SELECT f.customer_id, f.id, f.follow_date, f.content, f.result,
                   f.activity_type, f.direction, f.source, f.created_at
              FROM follow_up_logs f
             WHERE f.customer_id IN ({marks})
               AND (f.is_deleted=0 OR f.is_deleted IS NULL)
             ORDER BY f.follow_date DESC, f.created_at DESC, f.id DESC''', ids,
    ).fetchall()
    for row in communications:
        item = dict(row)
        fact = facts[item['customer_id']]
        follow_date = str(item.get('follow_date') or '')[:10]
        if re.fullmatch(r'\d{4}-\d{2}-\d{2}', follow_date) and (
                not fact['first_contact_date'] or follow_date < fact['first_contact_date']):
            fact['first_contact_date'] = follow_date
        if not fact['latest_communication_date']:
            fact['latest_communication_date'] = item.get('follow_date') or ''
            fact['latest_activity'] = {
                'kind': 'communication', 'date': item.get('follow_date') or '',
                'content': item.get('content') or '', 'result': item.get('result') or '',
                'activity_type': item.get('activity_type') or '',
                'direction': item.get('direction') or '', 'source': item.get('source') or '',
            }
        if item.get('direction') in ('inbound', 'two_way') or item.get('activity_type') == 'customer_reply':
            fact['has_contact'] = True

    tasks = conn.execute(
        f'''SELECT r.customer_id, r.id, r.title, r.content, r.reason,
                   r.remind_date, r.reminder_type, r.source_activity_id
              FROM reminders r
             WHERE r.customer_id IN ({marks}) AND r.is_done=0
               AND COALESCE(r.reminder_type, 'follow_up') NOT LIKE 'outreach_%'
             ORDER BY r.customer_id, r.remind_date, r.manual_order, r.id''', ids,
    ).fetchall()
    for row in tasks:
        item = dict(row)
        fact = facts[item['customer_id']]
        if fact['next_task'] is None:
            fact['next_task'] = item
            fact['next_task_date'] = item.get('remind_date') or ''
            fact['next_task_title'] = item.get('title') or item.get('content') or ''

    emails = conn.execute(
        f'''SELECT o.customer_id, o.id, o.sent_date, o.subject, o.reply_status,
                   o.reply_date, o.reply_content, o.created_at
              FROM outreach_emails o WHERE o.customer_id IN ({marks})
             ORDER BY o.customer_id, o.sent_date DESC, o.created_at DESC, o.id DESC''', ids,
    ).fetchall()
    seen_email: set[int] = set()
    for row in emails:
        item = dict(row)
        customer_id = item['customer_id']
        fact = facts[customer_id]
        sent_date = str(item.get('sent_date') or '')[:10]
        if re.fullmatch(r'\d{4}-\d{2}-\d{2}', sent_date) and (
                not fact['first_contact_date'] or sent_date < fact['first_contact_date']):
            fact['first_contact_date'] = sent_date
        if item.get('reply_status') == 'replied':
            fact['has_contact'] = True
        if customer_id not in seen_email:
            seen_email.add(customer_id)
            fact['latest_email_date'] = item.get('sent_date') or ''
            fact['latest_email_status'] = item.get('reply_status') or ''
            fact['waiting_reply'] = item.get('reply_status') in ('pending', 'no_reply')
            if fact['latest_activity'] is None:
                fact['latest_activity'] = {
                    'kind': 'email', 'date': item.get('sent_date') or '',
                    'content': item.get('subject') or '', 'result': item.get('reply_content') or '',
                    'delivery_status': item.get('reply_status') or '', 'source': 'gmail_delivery',
                }
    for fact in facts.values():
        fact['contact_state'] = 'contacted' if fact['has_contact'] else 'uncontacted'
    return facts
