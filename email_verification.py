"""Email address verification: local format, DNS routing and persisted results."""

import json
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
