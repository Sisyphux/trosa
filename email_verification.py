"""Email address verification: local format, DNS routing and persisted results."""

import json
import threading
import time
from datetime import datetime, timedelta, timezone

import dns.resolver
from email_validator import validate_email as validate_email_address, EmailNotValidError

from config import EMAIL_VERIFICATION_CONFIG
from db import postgres_mode

_CALENDAR_TZ = timezone(timedelta(hours=8))


def _calendar_now_text():
    return datetime.now(_CALENDAR_TZ).strftime('%Y-%m-%d %H:%M:%S')


def _canonical_email(value):
    return (value or '').strip().casefold()


def _email_input_value(value):
    """Preserve the local part entered by the user for SMTP-aware normalization."""
    return (value or '').strip()


def _sela_json_value(value, fallback):
    if isinstance(value, (dict, list)):
        return value
    try:
        parsed = json.loads(value or '')
    except (TypeError, ValueError, json.JSONDecodeError):
        return fallback
    return parsed if isinstance(parsed, type(fallback)) else fallback

_DISPOSABLE_EMAIL_DOMAINS = {
    'mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com', 'temp-mail.org',
    'yopmail.com', 'throwaway.email', 'sharklasers.com', 'trashmail.com', 'maildrop.cc',
    'getairmail.com', 'moakt.com', 'dispostable.com', 'mytemp.email', 'fakeinbox.com',
    'emailondeck.com', 'spamgourmet.com', 'spambox.us', 'mintemail.com', 'temporary-mail.net',
    'grr.la', 'guerrillamail.info', 'guerrillamail.biz', 'guerrillamail.org',
    'guerrillamail.net', 'guerrillamail.de', 'pokemail.net', 'spam4.me', 'wegwerfmail.de',
    'wegwerfmail.net', 'wegwerfmail.org', 'fake-mail.com', 'tempinbox.com', 'mailnesia.com',
    'mailcatch.com', 'trash-can-mail.com', 'nwytg.com', 'nwytg.net',
}

_ROLE_EMAIL_PREFIXES = {
    'info', 'sales', 'support', 'admin', 'contact', 'hello', 'office', 'service', 'enquiry',
    'inquiry', 'marketing', 'help', 'team', 'billing', 'accounting', 'hr', 'career', 'jobs',
    'media', 'press', 'webmaster', 'postmaster', 'abuse', 'hostmaster', 'noreply', 'no-reply',
    'nobody', 'root', 'test', 'mailer-daemon',
}

_FREE_EMAIL_DOMAINS = {
    'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
    'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
    'qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', 'sina.com', 'sohu.com',
    'proton.me', 'protonmail.com', 'zoho.com', 'gmx.com', 'mail.com',
}


def _email_result(email):
    return {
        'email': _email_input_value(email),
        'normalized': '',
        'status': 'suspicious',
        'category': '需要人工核对',
        'deliverability_status': 'unknown',
        'confidence': 'low',
        'address_type': 'person',
        'risk_flags': [],
        'reasons': [],
        'evidence': [],
        'mx': [],
        'checked_at': _calendar_now_text(),
    }


def _add_email_evidence(result, evidence_type, outcome, detail):
    result['evidence'].append({
        'type': evidence_type,
        'outcome': outcome,
        'detail': detail,
        'checked_at': result['checked_at'],
    })
    result['reasons'].append(detail)


def _set_email_outcome(result, status, category, deliverability_status, confidence):
    result['status'] = status
    result['category'] = category
    result['deliverability_status'] = deliverability_status
    result['confidence'] = confidence


def _resolve_domain_addresses(resolver, domain):
    """Return A/AAAA addresses without treating the absence of one family as failure."""
    addresses = []
    transient_error = None
    for record_type in ('A', 'AAAA'):
        try:
            answers = resolver.resolve(domain, record_type)
            addresses.extend(str(answer) for answer in answers)
        except dns.resolver.NoAnswer:
            continue
        except dns.resolver.NXDOMAIN:
            raise
        except Exception as exc:
            transient_error = transient_error or exc
    return addresses, transient_error


def _verify_email_with_original_rules(email):
    """Run local format and DNS checks without overstating mailbox existence."""
    result = _email_result(email)
    resolver = dns.resolver.Resolver()
    resolver.lifetime = 5
    resolver.timeout = 3
    try:
        validated = validate_email_address(result['email'], check_deliverability=False)
        result['normalized'] = validated.normalized
    except EmailNotValidError as exc:
        _set_email_outcome(result, 'invalid', '无法发送', 'invalid_address', 'high')
        _add_email_evidence(result, 'format', 'invalid', f'格式错误: {exc}')
        return result

    local, domain = result['normalized'].rsplit('@', 1)
    domain = domain.lower()
    _add_email_evidence(result, 'format', 'passed', '邮箱格式通过')
    if domain in _DISPOSABLE_EMAIL_DOMAINS:
        result['risk_flags'].append('disposable_domain')
        _add_email_evidence(result, 'domain_type', 'risk', '一次性/临时邮箱域名')
    if domain in _FREE_EMAIL_DOMAINS:
        result['address_type'] = 'free_provider'
        _add_email_evidence(result, 'domain_type', 'free_provider', '免费邮箱服务商；仅使用本地和历史证据判断')

    try:
        answers = resolver.resolve(domain, 'MX')
        mx_records = sorted(
            [(record.preference, str(record.exchange).rstrip('.')) for record in answers],
            key=lambda item: item[0],
        )
        result['mx'] = [{'priority': priority, 'host': host} for priority, host in mx_records]
        if len(mx_records) == 1 and mx_records[0][1] == '':
            _set_email_outcome(result, 'invalid', '无法发送', 'domain_does_not_accept_mail', 'high')
            _add_email_evidence(result, 'mx', 'null_mx', '域名声明不接收邮件（Null MX）')
            return result
        _add_email_evidence(result, 'mx', 'available', 'MX: ' + ' | '.join(
            f'{host}(#{priority})' for priority, host in mx_records[:3]
        ))
    except dns.resolver.NXDOMAIN:
        _set_email_outcome(result, 'invalid', '无法发送', 'invalid_domain', 'high')
        _add_email_evidence(result, 'domain', 'nxdomain', '域名不存在')
        return result
    except dns.resolver.NoAnswer:
        try:
            addresses, transient_error = _resolve_domain_addresses(resolver, domain)
        except dns.resolver.NXDOMAIN:
            _set_email_outcome(result, 'invalid', '无法发送', 'invalid_domain', 'high')
            _add_email_evidence(result, 'domain', 'nxdomain', '域名不存在')
            return result
        if addresses:
            result['mx'] = [{'priority': 0, 'host': domain, 'implicit': True}]
            _add_email_evidence(result, 'mx', 'implicit_mx', '无 MX，使用域名 A/AAAA 作为隐式邮件路由')
        elif transient_error:
            _set_email_outcome(result, 'suspicious', '暂时无法确认', 'temporarily_unavailable', 'low')
            _add_email_evidence(result, 'dns', 'temporary_error', f'DNS 查询暂时失败: {transient_error}')
            return result
        else:
            _set_email_outcome(result, 'invalid', '无法发送', 'invalid_domain', 'high')
            _add_email_evidence(result, 'domain', 'no_mail_route', '域名没有 MX 或 A/AAAA 邮件路由')
            return result
    except Exception as exc:
        _set_email_outcome(result, 'suspicious', '暂时无法确认', 'temporarily_unavailable', 'low')
        _add_email_evidence(result, 'dns', 'temporary_error', f'MX 查询暂时失败: {exc}')
        return result

    local_lower = local.lower()
    if result['address_type'] != 'free_provider':
        for prefix in _ROLE_EMAIL_PREFIXES:
            if local_lower == prefix or local_lower.startswith(f'{prefix}-'):
                result['address_type'] = 'role_account'
                result['risk_flags'].append('role_account')
                _add_email_evidence(result, 'address_type', 'role_account', f'部门公共邮箱（{prefix}@），适合首次联系')
                break

    _set_email_outcome(result, 'valid', '可以尝试发送', 'likely_deliverable', 'medium')
    _add_email_evidence(result, 'local_check', 'passed', '未发现明确无效证据')
    return result


def _verification_expiry(status):
    lifetime = {
        'invalid_address': timedelta(days=30),
        'invalid_domain': timedelta(days=30),
        'domain_does_not_accept_mail': timedelta(days=30),
        'likely_deliverable': timedelta(days=7),
        'temporarily_unavailable': timedelta(hours=1),
    }.get(status, timedelta(days=3))
    return (datetime.now(_CALENDAR_TZ) + lifetime).strftime('%Y-%m-%d %H:%M:%S')


def _save_email_verification(cursor, result):
    normalized = result.get('normalized') or result.get('email') or ''
    domain = normalized.rsplit('@', 1)[-1].lower() if '@' in normalized else ''
    if postgres_mode():
        # Email verification is a Trosa fact.  The compatibility view remains
        # available for old clients, but normal validation writes the scoped
        # canonical row directly so PostgreSQL runtime code does not depend on
        # the historical SQLite-shaped relation.
        cursor.execute('''INSERT INTO trosa.email_verifications
                          (organization_id, legacy_user_id, legacy_id, email,
                           normalized_email, domain, deliverability_status,
                           confidence, address_type, risk_flags, evidence,
                           mx_records, checked_at, expires_at)
                          VALUES (trosa.compat_org_id(), trosa.compat_current_user(),
                                  trosa.compat_next_id('email_verifications', trosa.compat_current_user()),
                                  ?, ?, ?, ?, ?, ?,
                                  ?::jsonb, ?::jsonb, ?::jsonb, ?, ?)
                          ON CONFLICT (organization_id, legacy_user_id, normalized_email)
                          DO UPDATE SET email=excluded.email, domain=excluded.domain,
                              deliverability_status=excluded.deliverability_status,
                              confidence=excluded.confidence, address_type=excluded.address_type,
                              risk_flags=excluded.risk_flags, evidence=excluded.evidence,
                              mx_records=excluded.mx_records, checked_at=excluded.checked_at,
                              expires_at=excluded.expires_at''',
                       (_canonical_email(normalized), normalized, domain,
                        result.get('deliverability_status', 'unknown'), result.get('confidence', 'low'),
                        result.get('address_type', 'person'),
                        json.dumps(result.get('risk_flags', []), ensure_ascii=False),
                        json.dumps(result.get('evidence', []), ensure_ascii=False),
                        json.dumps(result.get('mx', [])),
                        result.get('checked_at', _calendar_now_text()),
                        _verification_expiry(result.get('deliverability_status'))))
        return
    cursor.execute('''INSERT INTO email_verifications
                      (email, normalized_email, domain, deliverability_status, confidence,
                       address_type, risk_flags, evidence, mx_records, checked_at, expires_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT(email) DO UPDATE SET
                          normalized_email=excluded.normalized_email,
                          domain=excluded.domain,
                          deliverability_status=excluded.deliverability_status,
                          confidence=excluded.confidence,
                          address_type=excluded.address_type,
                          risk_flags=excluded.risk_flags,
                          evidence=excluded.evidence,
                          mx_records=excluded.mx_records,
                          checked_at=excluded.checked_at,
                          expires_at=excluded.expires_at''',
                   (_canonical_email(normalized), normalized, domain,
                    result.get('deliverability_status', 'unknown'), result.get('confidence', 'low'),
                    result.get('address_type', 'person'), json.dumps(result.get('risk_flags', []), ensure_ascii=False),
                    json.dumps(result.get('evidence', []), ensure_ascii=False), json.dumps(result.get('mx', [])),
                    result.get('checked_at', _calendar_now_text()),
                    _verification_expiry(result.get('deliverability_status'))))


def _queue_smtp_verification(cursor, result):
    """Queue enterprise-address SMTP verification only after explicit operator enablement."""
    if not (EMAIL_VERIFICATION_CONFIG.get('smtp_probe_enabled')
            and EMAIL_VERIFICATION_CONFIG.get('smtp_helo_host')
            and EMAIL_VERIFICATION_CONFIG.get('smtp_mail_from')):
        return False
    if result.get('deliverability_status') != 'likely_deliverable' or result.get('address_type') == 'free_provider':
        return False
    normalized = _canonical_email(result.get('normalized') or result.get('email'))
    if not normalized or '@' not in normalized:
        return False
    domain = normalized.rsplit('@', 1)[1]
    now = _calendar_now_text()
    if postgres_mode():
        cursor.execute('''INSERT INTO trosa.email_verification_jobs
                          (organization_id, legacy_user_id, legacy_id, email, domain,
                           status, attempts, next_run_at, last_error, created_at, updated_at)
                          VALUES (trosa.compat_org_id(), trosa.compat_current_user(),
                                  trosa.compat_next_id('email_verification_jobs', trosa.compat_current_user()),
                                  ?, ?, 'queued', 0, ?, '', ?, ?)
                          ON CONFLICT (organization_id, legacy_user_id, email)
                          DO UPDATE SET status='queued', attempts=0,
                              next_run_at=excluded.next_run_at, last_error='',
                              updated_at=excluded.updated_at''',
                       (normalized, domain, now, now, now))
        result['smtp_job_status'] = 'queued'
        _add_email_evidence(result, 'smtp_rcpt', 'queued', 'SMTP 收件人复核已加入后台队列')
        return True
    cursor.execute('''INSERT INTO email_verification_jobs
                      (email, domain, status, attempts, next_run_at, last_error, created_at, updated_at)
                      VALUES (?, ?, 'queued', 0, ?, '', ?, ?)
                      ON CONFLICT(email) DO UPDATE SET status='queued', attempts=0,
                          next_run_at=excluded.next_run_at, last_error='', updated_at=excluded.updated_at''',
                   (normalized, domain, now, now, now))
    result['smtp_job_status'] = 'queued'
    _add_email_evidence(result, 'smtp_rcpt', 'queued', 'SMTP 收件人复核已加入后台队列')
    return True


def _result_from_saved_verification(row, job_status=''):
    """Restore a persisted result without discarding stronger SMTP evidence on re-check."""
    deliverability = row['deliverability_status']
    invalid = {'invalid_address', 'invalid_domain', 'domain_does_not_accept_mail', 'invalid_mailbox'}
    if deliverability in invalid:
        status, category = 'invalid', '无法发送'
    elif deliverability == 'likely_deliverable':
        status, category = 'valid', '可以尝试发送'
    elif deliverability == 'accepts_unknown_recipients':
        status, category = 'suspicious', '需要人工核对'
    elif deliverability == 'temporarily_unavailable':
        status, category = 'suspicious', '暂时无法确认'
    elif deliverability == 'policy_blocked':
        status, category = 'suspicious', '服务器不允许验证'
    else:
        status, category = 'suspicious', '需要人工核对'
    evidence = _sela_json_value(row.get('evidence') if isinstance(row, dict) else row['evidence'], [])
    reasons = [item.get('detail') or item.get('diagnostic_text') or item.get('outcome', '')
               for item in evidence if isinstance(item, dict)]
    result = {
        'email': row['email'], 'normalized': row['normalized_email'] or row['email'],
        'status': status, 'category': category, 'deliverability_status': deliverability,
        'confidence': row['confidence'], 'address_type': row['address_type'],
        'risk_flags': _sela_json_value(row.get('risk_flags') if isinstance(row, dict) else row['risk_flags'], []),
        'reasons': [reason for reason in reasons if reason],
        'evidence': evidence,
        'mx': _sela_json_value(row.get('mx_records') if isinstance(row, dict) else row['mx_records'], []),
        'checked_at': row['checked_at'],
    }
    if job_status in ('queued', 'running'):
        result['smtp_job_status'] = job_status
        result['reasons'].append('SMTP 收件人复核正在后台进行')
    result['reason'] = '；'.join(result['reasons'])
    return result


PANEL_TIER_LABELS = {
    'deliverable': '确定可发',
    'possible': '可能可发',
    'uncertain': '不确定',
    'undeliverable': '不可发',
}

_INVALID_STATUSES = {
    'invalid_address', 'invalid_domain', 'domain_does_not_accept_mail', 'invalid_mailbox',
}
_SMTP_CHECKED_OUTCOMES = {
    'accepted', 'invalid_mailbox', 'policy_blocked', 'temporarily_unavailable',
    'unknown', 'unsupported_smtputf8',
}


def _evidence_items(result):
    raw = result.get('evidence') if isinstance(result, dict) else []
    if isinstance(raw, str):
        raw = _sela_json_value(raw, [])
    return [item for item in (raw or []) if isinstance(item, dict)]


def latest_smtp_event(result):
    for item in reversed(_evidence_items(result)):
        if item.get('type') == 'smtp_rcpt' and item.get('outcome') != 'queued':
            return item
    return None


def latest_catchall_event(result):
    for item in reversed(_evidence_items(result)):
        if item.get('type') == 'catchall':
            return item
    return None


def panel_classification(result):
    """Translate detailed verification evidence into four plain-language tiers."""
    result = result or {}
    status = result.get('deliverability_status') or ''
    smtp = latest_smtp_event(result)
    outcome = (smtp or {}).get('outcome') or ''
    catchall = latest_catchall_event(result)
    catchall_status = (catchall or {}).get('status') or ''
    address_type = result.get('address_type') or 'person'
    risk_flags = result.get('risk_flags') or []
    smtp_checked = outcome in _SMTP_CHECKED_OUTCOMES

    if status == 'invalid_address':
        tier, reason = 'undeliverable', '邮箱格式不正确'
    elif status == 'domain_does_not_accept_mail':
        tier, reason = 'undeliverable', '域名声明不接收邮件'
    elif status == 'invalid_domain':
        details = ' '.join(str(item.get('detail') or '') for item in _evidence_items(result))
        if '没有 MX 或 A/AAAA' in details:
            reason = '域名没有可用的收信服务器'
        else:
            reason = '域名不存在，无法收信'
        tier = 'undeliverable'
    elif status == 'invalid_mailbox' or outcome == 'invalid_mailbox':
        tier, reason = 'undeliverable', '服务器确认这个邮箱不存在'
    elif status == 'accepts_unknown_recipients' or catchall_status == 'accepts_unknown_recipients':
        tier, reason = 'possible', '域名对任意地址都收信（catch-all），无法确认这个邮箱是否存在'
    elif status == 'policy_blocked' or outcome == 'policy_blocked':
        tier, reason = 'uncertain', '对方服务器拒绝核验（反垃圾策略），不代表邮箱不存在'
    elif status == 'temporarily_unavailable' or outcome == 'temporarily_unavailable':
        if smtp:
            reason = '对方服务器暂时没有回应（限流、灰名单或超时），稍后可重试'
        else:
            reason = 'DNS 查询暂时失败，稍后可以重试'
        tier = 'uncertain'
    elif smtp and outcome in ('unknown', 'unsupported_smtputf8'):
        tier, reason = 'uncertain', '对方服务器没有给出明确答复，暂时无法确认'
    elif outcome == 'accepted':
        if address_type == 'role_account' or 'role_account' in risk_flags:
            tier, reason = 'possible', '部门公共邮箱，服务器确认可收信，建议另找具体负责人'
        elif address_type == 'free_provider':
            tier, reason = 'possible', '免费邮箱服务商，无法核验收件箱是否存在'
        elif 'disposable_domain' in risk_flags:
            tier, reason = 'possible', '一次性或临时邮箱域名，不建议作为客户主邮箱'
        else:
            tier, reason = 'deliverable', '服务器确认这个邮箱可以收信'
    elif status in ('likely_deliverable', 'valid'):
        if address_type == 'free_provider':
            tier, reason = 'possible', '免费邮箱服务商，无法验证这个地址是否存在'
        elif address_type == 'role_account' or 'role_account' in risk_flags:
            tier, reason = 'possible', '部门公共邮箱，适合首次联系'
        elif 'disposable_domain' in risk_flags:
            tier, reason = 'possible', '一次性或临时邮箱域名，不建议作为客户主邮箱'
        else:
            tier, reason = 'possible', '域名可以收信，尚未确认这个邮箱是否存在'
    else:
        tier, reason = 'uncertain', '信息还不够，建议稍后重新核验'

    return {
        'tier': tier,
        'label': PANEL_TIER_LABELS[tier],
        'reason': reason,
        'smtp_checked': smtp_checked,
    }


def enrich_panel_result(result):
    info = panel_classification(result)
    enriched = dict(result)
    enriched['panel_tier'] = info['tier']
    enriched['panel_label'] = info['label']
    enriched['panel_reason'] = info['reason']
    enriched['panel_smtp_checked'] = info['smtp_checked']
    enriched['checked_at'] = result.get('checked_at') or _calendar_now_text()
    return enriched


def apply_probe_outcome(base_result, probe, catchall=None):
    """Merge one SMTP probe result into a base result and persistable status."""
    result = dict(base_result)
    evidence = [item for item in _evidence_items(result)
                if item.get('type') not in ('smtp_rcpt', 'catchall')]
    checked_at = _calendar_now_text()
    probe_event = {
        'type': 'smtp_rcpt',
        'outcome': probe.get('outcome') or '',
        'smtp_code': probe.get('smtp_code') or '',
        'enhanced_status': probe.get('enhanced_status') or '',
        'diagnostic_text': probe.get('diagnostic_text') or '',
        'remote_mta': probe.get('remote_mta') or '',
        'checked_at': checked_at,
    }
    evidence.append(probe_event)
    if catchall:
        evidence.append({'type': 'catchall', **catchall, 'checked_at': checked_at})
    result['evidence'] = evidence
    result['checked_at'] = checked_at
    outcome = probe_event['outcome']
    if outcome == 'accepted':
        if catchall and catchall.get('status') == 'accepts_unknown_recipients':
            result['deliverability_status'] = 'accepts_unknown_recipients'
            result['confidence'] = 'medium'
        else:
            result['deliverability_status'] = 'likely_deliverable'
            result['confidence'] = 'high'
    elif outcome == 'invalid_mailbox':
        result['deliverability_status'] = 'invalid_mailbox'
        result['confidence'] = 'high'
    elif outcome == 'policy_blocked':
        result['deliverability_status'] = 'policy_blocked'
        result['confidence'] = 'low'
    elif outcome == 'temporarily_unavailable':
        result['deliverability_status'] = 'temporarily_unavailable'
        result['confidence'] = 'low'
    else:
        result['deliverability_status'] = 'unknown'
        result['confidence'] = 'low'
    result['reasons'] = [
        item.get('detail') or item.get('diagnostic_text') or item.get('outcome') or ''
        for item in _evidence_items(result)
    ]
    result['reasons'] = [reason for reason in result['reasons'] if reason]
    result['reason'] = '；'.join(result['reasons']) or result.get('reason', '')
    return result


def apply_catchall_evidence(base_result, catchall):
    result = dict(base_result)
    evidence = [item for item in _evidence_items(result) if item.get('type') != 'catchall']
    checked_at = _calendar_now_text()
    evidence.append({'type': 'catchall', **catchall, 'checked_at': checked_at})
    result['evidence'] = evidence
    result['deliverability_status'] = 'accepts_unknown_recipients'
    result['confidence'] = 'medium'
    result['checked_at'] = checked_at
    return result


def merge_saved_smtp_evidence(fresh_result, old_result):
    """Keep a definitive existing SMTP conclusion when refreshing DNS facts."""
    if fresh_result.get('deliverability_status') != 'likely_deliverable':
        return fresh_result
    old_smtp = latest_smtp_event(old_result)
    if not old_smtp or old_smtp.get('outcome') not in ('accepted', 'invalid_mailbox'):
        return fresh_result
    old_catchall = latest_catchall_event(old_result)
    return apply_probe_outcome(fresh_result, old_smtp, old_catchall)


def load_verification_rows(cursor, emails, *, include_expired=True):
    """Load this member's saved results keyed by canonical address."""
    keys = []
    for value in emails or []:
        key = _canonical_email(value)
        if key and key not in keys:
            keys.append(key)
    if not keys:
        return {}
    placeholders = ','.join('?' for _ in keys)
    relation = 'trosa.email_verifications' if postgres_mode() else 'email_verifications'
    scope = ('organization_id=trosa.compat_org_id() AND legacy_user_id=trosa.compat_current_user() AND '
             if postgres_mode() else '')
    sql = f'''SELECT * FROM {relation}
               WHERE {scope}lower(trim(email)) IN ({placeholders})'''
    params = list(keys)
    if not include_expired:
        sql += ' AND expires_at > ?'
        params.append(_calendar_now_text())
    rows = {}
    for row in cursor.execute(sql, params).fetchall():
        data = row if isinstance(row, dict) else dict(row)
        rows[_canonical_email(data.get('email'))] = data
    return rows


def load_domain_probe_rows(cursor, domains):
    keys = []
    for value in domains or []:
        domain = (value or '').strip().lower()
        if domain and domain not in keys:
            keys.append(domain)
    if not keys:
        return {}
    placeholders = ','.join('?' for _ in keys)
    relation = 'trosa.email_domain_probes' if postgres_mode() else 'email_domain_probes'
    scope = ('organization_id=trosa.compat_org_id() AND legacy_user_id=trosa.compat_current_user() AND '
             if postgres_mode() else '')
    sql = f'''SELECT * FROM {relation}
               WHERE {scope}domain IN ({placeholders}) AND next_check_at > ?'''
    rows = {}
    for row in cursor.execute(sql, [*keys, _calendar_now_text()]).fetchall():
        data = row if isinstance(row, dict) else dict(row)
        rows[(data.get('domain') or '').lower()] = data
    return rows


PANEL_DOMAIN_PROBE_PREFIX = 'panel:'
_DEEP_PROBE_DOMAIN_LOCKS = {}
_DEEP_PROBE_DOMAIN_LOCKS_GUARD = threading.Lock()


def deep_probe_domain_lock(domain):
    key = (domain or '').strip().lower()
    with _DEEP_PROBE_DOMAIN_LOCKS_GUARD:
        lock = _DEEP_PROBE_DOMAIN_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _DEEP_PROBE_DOMAIN_LOCKS[key] = lock
        return lock


def save_domain_probe_result(cursor, domain, probe, catchall=None, representative=''):
    """Persist one SMTP domain probe outcome for same-domain reuse and quota safety."""
    domain = (domain or '').strip().lower()
    if not domain:
        return
    probe = probe or {}
    outcome = probe.get('outcome') or 'unknown'
    catchall_status = (catchall or {}).get('status') or ''
    now = _calendar_now_text()
    probe_record = {key: probe.get(key) or '' for key in
                    ('outcome', 'smtp_code', 'enhanced_status', 'diagnostic_text', 'remote_mta')}
    cache_days = max(1, int(EMAIL_VERIFICATION_CONFIG.get('domain_probe_cache_days') or 7))
    if outcome == 'accepted' and catchall_status == 'accepts_unknown_recipients':
        status = 'accepts_unknown_recipients'
        evidence = (catchall or {}).get('evidence') or []
        lifetime = timedelta(days=cache_days)
    else:
        status = PANEL_DOMAIN_PROBE_PREFIX + outcome
        evidence = [{
            'type': 'panel_domain_probe',
            'outcome': outcome,
            'representative': _canonical_email(representative) if representative else '',
            'probe': probe_record,
            'catchall': catchall or None,
            'checked_at': now,
        }]
        if outcome == 'temporarily_unavailable':
            lifetime = timedelta(hours=1)
        elif outcome in ('accepted', 'invalid_mailbox'):
            lifetime = timedelta(days=cache_days)
        else:
            lifetime = timedelta(days=3)
    expires = (datetime.now(_CALENDAR_TZ) + lifetime).strftime('%Y-%m-%d %H:%M:%S')
    payload = json.dumps(evidence, ensure_ascii=False)
    if postgres_mode():
        cursor.execute('''INSERT INTO trosa.email_domain_probes
                          (organization_id, legacy_user_id, legacy_id, domain,
                           catchall_status, evidence, checked_at, next_check_at)
                          VALUES (trosa.compat_org_id(), trosa.compat_current_user(),
                                  trosa.compat_next_id('email_domain_probes', trosa.compat_current_user()),
                                  ?, ?, ?::jsonb, ?, ?)
                          ON CONFLICT (organization_id, legacy_user_id, domain)
                          DO UPDATE SET catchall_status=excluded.catchall_status,
                              evidence=excluded.evidence, checked_at=excluded.checked_at,
                              next_check_at=excluded.next_check_at''',
                       (domain, status, payload, now, expires))
    else:
        cursor.execute('''INSERT INTO email_domain_probes (domain, catchall_status, evidence, checked_at, next_check_at)
                          VALUES (?, ?, ?, ?, ?)
                          ON CONFLICT(domain) DO UPDATE SET catchall_status=excluded.catchall_status,
                              evidence=excluded.evidence, checked_at=excluded.checked_at, next_check_at=excluded.next_check_at''',
                       (domain, status, payload, now, expires))


def domain_probe_cache_entry(row):
    """Normalize a saved domain probe row into the outcome used by the panel."""
    if not row:
        return None
    status = str(row.get('catchall_status') or '')
    evidence = _sela_json_value(row.get('evidence') if isinstance(row, dict) else row['evidence'], [])
    if status == 'accepts_unknown_recipients':
        return {'kind': 'catchall', 'outcome': 'accepted', 'status': status,
                'evidence': evidence, 'catchall': {'status': status, 'evidence': evidence}}
    if status in ('not_detected', 'unknown'):
        return {'kind': 'panel', 'outcome': 'accepted', 'representative': '',
                'probe': {'outcome': 'accepted'},
                'catchall': {'status': status, 'evidence': evidence, 'cached': True}}
    if status.startswith(PANEL_DOMAIN_PROBE_PREFIX):
        payload = next((item for item in (evidence if isinstance(evidence, list) else [])
                        if isinstance(item, dict) and item.get('type') == 'panel_domain_probe'), None)
        outcome = (payload or {}).get('outcome') or status[len(PANEL_DOMAIN_PROBE_PREFIX):]
        return {'kind': 'panel', 'outcome': outcome,
                'representative': (payload or {}).get('representative') or '',
                'probe': (payload or {}).get('probe') or {'outcome': outcome},
                'catchall': (payload or {}).get('catchall')}
    return None


DEEP_PROBE_DOMAIN_LIMIT = 40
DEEP_PROBE_WINDOW_SECONDS = 3600
_DEEP_PROBE_LOCK = threading.Lock()
_DEEP_PROBE_USAGE = {}


def reset_deep_probe_usage():
    with _DEEP_PROBE_LOCK:
        _DEEP_PROBE_USAGE.clear()


def _deep_probe_user_key(user):
    return str(user or '').strip() or 'hamid'


def consume_deep_probe_domain(user, domain, now=None):
    """Allow a bounded number of new-domain probes per member per hour."""
    current = time.time() if now is None else now
    key = _deep_probe_user_key(user)
    domain = (domain or '').strip().lower()
    with _DEEP_PROBE_LOCK:
        entry = _DEEP_PROBE_USAGE.get(key)
        if not entry or current - entry['start'] >= DEEP_PROBE_WINDOW_SECONDS:
            entry = {'start': current, 'domains': set()}
            _DEEP_PROBE_USAGE[key] = entry
        if domain in entry['domains']:
            return True, max(0, DEEP_PROBE_DOMAIN_LIMIT - len(entry['domains'])), 0
        if len(entry['domains']) >= DEEP_PROBE_DOMAIN_LIMIT:
            retry = max(1, int(entry['start'] + DEEP_PROBE_WINDOW_SECONDS - current))
            return False, 0, retry
        entry['domains'].add(domain)
        return True, max(0, DEEP_PROBE_DOMAIN_LIMIT - len(entry['domains'])), 0


def deep_probe_remaining(user, now=None):
    current = time.time() if now is None else now
    key = _deep_probe_user_key(user)
    with _DEEP_PROBE_LOCK:
        entry = _DEEP_PROBE_USAGE.get(key)
        if not entry or current - entry['start'] >= DEEP_PROBE_WINDOW_SECONDS:
            return DEEP_PROBE_DOMAIN_LIMIT
        return max(0, DEEP_PROBE_DOMAIN_LIMIT - len(entry['domains']))
