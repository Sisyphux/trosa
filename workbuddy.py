"""Per-member WorkBuddy gateway binding for customer AI dialogues.

Every Trosa member (including Hamid) authorizes their own WorkBuddy account
through the local standalone gateway, using the domestic realm only.  The
gateway isolates accounts with one group and one client key per member; this
module is the only place that stores the member→key binding.  Secrets never
leave the server: the browser only sees the linked nickname, realm and model
choices, while Sela's service route receives the short-lived HTTP config for
one run.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import db

MODEL_DEFS = {
    'hy4.1-flash': {
        'id': 'hy4.1-flash',
        'label': '混元 Hy4.1 Flash',
        'note': '免费',
        'credits': 'x0.00',
    },
    'deepseek-v4.1-flash': {
        'id': 'deepseek-v4.1-flash',
        'label': 'DeepSeek V4.1 Flash',
        'note': '消耗积分',
    },
}
# WorkBuddy 把免费的 cn:hy4flash-free 换成了 cn:hy4.1-flash（同为 x0.00 免费）。
# 已选旧模型的老成员读到时按下表换到现役 id，否则密钥白名单和路由都会对不上。
MODEL_ALIASES = {
    'hy4flash-free': 'hy4.1-flash',
}
DEFAULT_REALM = 'cn'
REALM_MODELS = {
    'cn': ['hy4.1-flash', 'deepseek-v4.1-flash'],
}
DEFAULT_MODEL = {
    'cn': 'hy4.1-flash',
}
REALM_LABELS = {'cn': '国内版'}
KEY_MODELS = ['hy4.1-flash', 'deepseek-v4.1-flash']
KEY_TARGETS = ['workbuddy:cn']
UID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
LOGIN_STATE_TTL_SECONDS = 15 * 60

_lock = threading.Lock()
_pending_logins = {}


class WorkBuddyError(Exception):
    def __init__(self, code, message, status=400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status

    def body(self):
        return {'success': False, 'error': {'code': self.code, 'message': self.message}}


def _data_dir():
    return os.environ.get('CRM_DB_PATH') or db.DB_DIR


def gateway_config_path():
    return os.environ.get('WORKBUDDY_GATEWAY_CONFIG') or os.path.join(
        _data_dir(), 'workbuddy-gateway.json')


def members_path():
    return os.environ.get('WORKBUDDY_MEMBERS_FILE') or os.path.join(
        _data_dir(), 'workbuddy-members.json')


def _gateway_config():
    try:
        with open(gateway_config_path(), 'r', encoding='utf-8') as handle:
            config = json.load(handle)
    except (OSError, ValueError):
        config = {}
    url = str((config or {}).get('url') or '').strip().rstrip('/')
    key = str((config or {}).get('admin_key') or '').strip()
    if not url or not key:
        raise WorkBuddyError('not_configured', '服务器尚未配置 WorkBuddy 网关', 503)
    return {'url': url, 'admin_key': key}


def _gateway_request(method, path, payload=None, timeout=20.0):
    config = _gateway_config()
    data = None
    headers = {
        'Authorization': 'Bearer ' + config['admin_key'],
        'Accept': 'application/json',
    }
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    request = urllib.request.Request(
        config['url'] + path, data=data, method=method, headers=headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            raw = response.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as error:
        raw = error.read().decode('utf-8', 'replace')
        message = ''
        try:
            body = json.loads(raw)
            if isinstance(body, dict):
                err = body.get('error')
                message = err.get('message') if isinstance(err, dict) else (err or body.get('message') or '')
        except ValueError:
            pass
        raise WorkBuddyError(
            'gateway_error', str(message or f'WorkBuddy 网关返回 {error.code}'), 502)
    except (urllib.error.URLError, TimeoutError, OSError):
        raise WorkBuddyError('gateway_unavailable', 'WorkBuddy 网关暂时不可用，请稍后重试', 502)
    try:
        body = json.loads(raw)
    except ValueError:
        raise WorkBuddyError('gateway_error', 'WorkBuddy 网关返回了无法识别的内容', 502)
    if not isinstance(body, dict):
        raise WorkBuddyError('gateway_error', 'WorkBuddy 网关返回了无法识别的内容', 502)
    return body


def _now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _load_members():
    try:
        with open(members_path(), 'r', encoding='utf-8') as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        data = {}
    users = data.get('users') if isinstance(data, dict) else None
    return dict(users) if isinstance(users, dict) else {}


def _save_members(users):
    path = members_path()
    folder = os.path.dirname(path)
    if folder:
        os.makedirs(folder, exist_ok=True)
    temporary = path + '.tmp'
    raw = json.dumps({'users': users}, ensure_ascii=False, indent=2).encode('utf-8')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, raw)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(temporary, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def _normalize_model(model_id, realm):
    """Selected model for this realm, with retired ids mapped to the live one."""
    model_id = MODEL_ALIASES.get(str(model_id or ''), str(model_id or ''))
    if model_id not in REALM_MODELS.get(realm, []):
        model_id = DEFAULT_MODEL[realm]
    return model_id


def _model_options(realm):
    options = []
    for model_id in REALM_MODELS.get(realm, []):
        definition = MODEL_DEFS[model_id]
        options.append({
            'id': model_id,
            'label': definition['label'],
            'note': definition['note'],
        })
    return options


def _safe_binding(username):
    users = _load_members()
    binding = users.get(username)
    return dict(binding) if isinstance(binding, dict) else None


def _public_status(username, binding, configured=True, gateway_ok=True, message='',
                   needs_relogin=False):
    if not binding:
        return {
            'success': True,
            'configured': configured,
            'gateway_ok': gateway_ok,
            'username': username,
            'linked': False,
            'message': message,
            'models': [],
            'selected_model': None,
        }
    if needs_relogin:
        # The gateway disabled this account (e.g. 12153 session dead).  Treat it
        # as not linked on the web so the member sees a re-login button; never
        # expose the stale key.
        return {
            'success': True,
            'configured': configured,
            'gateway_ok': gateway_ok,
            'username': username,
            'linked': False,
            'needs_relogin': True,
            'uid': binding.get('uid'),
            'nickname': binding.get('nickname') or '',
            'message': message,
            'models': [],
            'selected_model': None,
        }
    realm = binding.get('realm') if binding.get('realm') in REALM_MODELS else 'cn'
    selected = _normalize_model(binding.get('selected_model'), realm)
    return {
        'success': True,
        'configured': configured,
        'gateway_ok': gateway_ok,
        'username': username,
        'linked': True,
        'uid': binding.get('uid'),
        'nickname': binding.get('nickname') or '',
        'realm': realm,
        'realm_label': REALM_LABELS.get(realm, ''),
        'models': _model_options(realm),
        'selected_model': selected,
        'credits': binding.get('credits'),
        'credits_total': binding.get('credits_total'),
        'linked_at': binding.get('linked_at'),
        'message': message,
    }


def _gateway_account(binding):
    """Find the gateway overview row for this member's bound account (or None)."""
    uid = str(binding.get('uid') or '')
    if not uid:
        return None
    overview = _gateway_request('GET', '/panel/api/overview', timeout=3.0)
    for account in overview.get('accounts') or []:
        if str(account.get('uid') or '') == uid:
            return account
    return None


def member_status(username):
    """Safe view for the browser: no key, no WorkBuddy credentials."""
    try:
        config = _gateway_config()
    except WorkBuddyError as error:
        binding = _safe_binding(username)
        return _public_status(username, binding, configured=False, gateway_ok=False,
                              message=error.message)
    binding = _safe_binding(username)
    gateway_ok = True
    needs_relogin = False
    message = ''
    if binding and binding.get('uid'):
        try:
            account = _gateway_account(binding)
            if account:
                if account.get('credits') is not None:
                    binding['credits'] = account.get('credits')
                if account.get('credits_total') is not None:
                    binding['credits_total'] = account.get('credits_total')
                if account.get('disabled'):
                    needs_relogin = True
                    message = 'WorkBuddy 登录已失效，请重新登录'
        except WorkBuddyError:
            gateway_ok = False
        if gateway_ok and not needs_relogin:
            _sync_member_key(username, binding)
    return _public_status(username, binding, configured=bool(config), gateway_ok=gateway_ok,
                          message=message, needs_relogin=needs_relogin)


def _sync_member_key(username, binding):
    """Best-effort: keep an existing member key allowed to use the live models.

    A model rename must not require re-login: update the member's own gateway
    key (same id, secret kept) to the current KEY_MODELS.  Failures are ignored
    here; the member can still re-login, which rebuilds the key.
    """
    if binding.get('models_synced') == list(KEY_MODELS):
        return
    group_id = str(binding.get('group_id') or '')
    key_id = str(binding.get('key_id') or '')
    if not group_id or not key_id:
        return
    try:
        new_key_id, new_secret = _ensure_key(username, group_id)
    except WorkBuddyError:
        return
    with _lock:
        users = _load_members()
        saved = users.get(username)
        if isinstance(saved, dict) and str(saved.get('key_id') or '') == key_id:
            saved['key_id'] = new_key_id
            saved['api_key'] = new_secret
            saved['models_synced'] = list(KEY_MODELS)
            users[username] = saved
            _save_members(users)
    binding['key_id'] = new_key_id
    binding['api_key'] = new_secret
    binding['models_synced'] = list(KEY_MODELS)


def login_start(username, realm=None):
    # Domestic realm only: the international realm has no useful free quota.
    realm = DEFAULT_REALM
    result = _gateway_request('POST', '/panel/api/login/start', {'realm': realm}, timeout=20.0)
    url = str(result.get('url') or '').strip()
    state = str(result.get('state') or '').strip()
    if not url or not state:
        raise WorkBuddyError('gateway_error', 'WorkBuddy 登录地址获取失败', 502)
    now = time.monotonic()
    with _lock:
        for key, (_user, expiry) in list(_pending_logins.items()):
            if expiry <= now:
                _pending_logins.pop(key, None)
        _pending_logins[state] = (username, now + LOGIN_STATE_TTL_SECONDS)
    return {'success': True, 'url': url, 'state': state, 'realm': realm}


def _group_name(username):
    # Hash the exact username: sanitising/truncating display names collided for
    # Chinese names, punctuation and shared prefixes, which would put two members
    # on the same gateway group and key (shared quota).
    digest = hashlib.sha256(str(username or '').encode('utf-8')).hexdigest()[:12]
    return 'trosa-' + digest


def _key_input(username, group_id):
    return {
        'name': _group_name(username),
        'note': 'Trosa 成员 ' + str(username),
        'enabled': True,
        'daily_limit': {},
        'total_limit': {},
        'models': list(KEY_MODELS),
        'groups': [group_id],
        'allowed_targets': list(KEY_TARGETS),
        'default_target': '',
    }


def _ensure_group(username):
    name = _group_name(username)
    groups = (_gateway_request('GET', '/panel/api/groups').get('groups') or [])
    for group in groups:
        if group.get('name') == name:
            return str(group.get('id'))
    created = _gateway_request('POST', '/panel/api/groups', {
        'name': name,
        'note': 'Trosa member ' + str(username),
    })
    group = created.get('group') or {}
    group_id = str(group.get('id') or '')
    if not group_id:
        raise WorkBuddyError('gateway_error', 'WorkBuddy 分组创建失败', 502)
    return group_id


def _ensure_key(username, group_id):
    expected = _key_input(username, group_id)
    keys = (_gateway_request('GET', '/panel/api/keys').get('keys') or [])
    existing = None
    for key in keys:
        if key.get('name') == expected['name']:
            existing = key
            break
    if existing:
        same = (
            existing.get('enabled') is True
            and list(existing.get('models') or []) == expected['models']
            and list(existing.get('groups') or []) == [group_id]
            and set(existing.get('allowed_targets') or []) == set(KEY_TARGETS)
            and str(existing.get('secret') or '')
        )
        if same:
            return str(existing['id']), str(existing['secret'])
        updated = _gateway_request(
            'POST', '/panel/api/keys/' + urllib.parse.quote(str(existing['id']), safe=''),
            expected, timeout=20.0)
        key = updated.get('key') or {}
        secret = str(key.get('secret') or existing.get('secret') or '')
        if not key.get('id') or not secret:
            raise WorkBuddyError('gateway_error', 'WorkBuddy 密钥更新失败', 502)
        return str(key['id']), secret
    created = _gateway_request('POST', '/panel/api/keys', expected, timeout=20.0)
    key = created.get('key') or {}
    key_id = str(key.get('id') or '')
    secret = str(key.get('secret') or '')
    if not key_id or not secret:
        raise WorkBuddyError('gateway_error', 'WorkBuddy 密钥创建失败', 502)
    return key_id, secret


def _bind_account(username, login_result):
    uid = str(login_result.get('uid') or '')
    if not UID_RE.fullmatch(uid):
        raise WorkBuddyError('gateway_error', 'WorkBuddy 返回的账号标识无效', 502)
    realm = DEFAULT_REALM
    with _lock:
        users = _load_members()
        for other, binding in users.items():
            if other != username and isinstance(binding, dict) and str(binding.get('uid') or '') == uid:
                raise WorkBuddyError(
                    'account_in_use',
                    '这个 WorkBuddy 账号已绑定给其他成员，请用自己的账号登录', 409)
        group_id = _ensure_group(username)
        previous = users.get(username) if isinstance(users.get(username), dict) else {}
        old_uid = str(previous.get('uid') or '')
        if old_uid and old_uid != uid:
            # Remove the previous WorkBuddy account from this member's group
            # before saving the new binding: otherwise it could still receive
            # requests and spend its quota.  A failure leaves the old binding
            # intact so the member can retry.
            _gateway_request(
                'POST', '/panel/api/accounts/' + urllib.parse.quote(old_uid, safe='') + '/groups',
                {'groups': []}, timeout=10.0)
        _gateway_request(
            'POST', '/panel/api/accounts/' + urllib.parse.quote(uid, safe='') + '/groups',
            {'groups': [group_id]}, timeout=20.0)
        key_id, secret = _ensure_key(username, group_id)
        selected = _normalize_model(previous.get('selected_model'), realm)
        binding = {
            'username': username,
            'uid': uid,
            'nickname': str(login_result.get('nickname') or ''),
            'realm': realm,
            'group_id': group_id,
            'key_id': key_id,
            'api_key': secret,
            'selected_model': selected,
            'available_models': list(REALM_MODELS[realm]),
            'models_synced': list(KEY_MODELS),
            'credits': login_result.get('credits'),
            'credits_total': login_result.get('credits_total'),
            'linked_at': previous.get('linked_at') if old_uid == uid and previous.get('linked_at') else _now_iso(),
            'updated_at': _now_iso(),
        }
        users[username] = binding
        _save_members(users)
        if old_uid and old_uid != uid:
            # The old account is already out of the member's group; removing the
            # account record from the gateway is best-effort cleanup.
            try:
                _gateway_request(
                    'POST', '/panel/api/accounts/' + urllib.parse.quote(old_uid, safe='') + '/remove',
                    {}, timeout=10.0)
            except WorkBuddyError:
                pass
    return binding


def login_poll(username, state):
    state = str(state or '').strip()
    if not state:
        raise WorkBuddyError('invalid_request', '缺少登录状态，请重新登录')
    now = time.monotonic()
    with _lock:
        pending = _pending_logins.get(state)
        if not pending or pending[1] <= now or pending[0] != username:
            raise WorkBuddyError('invalid_request', '登录状态已失效或不属于当前账号，请重新点击登录')
    result = _gateway_request(
        'GET', '/panel/api/login/poll?state=' + urllib.parse.quote(state, safe=''), timeout=20.0)
    if not result.get('done'):
        return {'success': True, 'done': False, 'message': result.get('message') or '等待完成授权'}
    with _lock:
        pending = _pending_logins.get(state)
        if not pending or pending[1] <= time.monotonic() or pending[0] != username:
            raise WorkBuddyError('invalid_request', '登录状态已失效或不属于当前账号，请重新点击登录')
        _pending_logins.pop(state, None)
    _bind_account(username, result)
    return {'success': True, 'done': True, 'status': member_status(username)}


def set_model(username, model_id):
    model_id = str(model_id or '').strip()
    if model_id not in MODEL_DEFS:
        raise WorkBuddyError('invalid_request', '不支持的模型')
    with _lock:
        users = _load_members()
        binding = users.get(username)
        if not isinstance(binding, dict):
            raise WorkBuddyError('not_linked', '请先登录 WorkBuddy', 400)
        realm = binding.get('realm') if binding.get('realm') in REALM_MODELS else 'cn'
        if model_id not in REALM_MODELS[realm]:
            raise WorkBuddyError('model_unavailable', '当前 WorkBuddy 账号不能使用这个模型', 400)
        binding['selected_model'] = model_id
        binding['updated_at'] = _now_iso()
        users[username] = binding
        _save_members(users)
    return {'success': True, 'status': member_status(username)}


def model_route(username):
    """Route for Sela's Inbox runner, scoped to the thread owner.

    Every member, Hamid included, runs customer AI on their own WorkBuddy
    account.  Only Hamid keeps the ability to send the customer reply directly;
    other members get read-only draft copying.
    """
    send_allowed = username == 'hamid'
    binding = _safe_binding(username)
    if not binding:
        return {
            'success': False,
            'mode': 'workbuddy',
            'owner': username,
            'can_send_email': False,
            'code': 'workbuddy_not_linked',
            'message': '该成员尚未登录 WorkBuddy',
        }
    try:
        config = _gateway_config()
    except WorkBuddyError as error:
        return {
            'success': False,
            'mode': 'workbuddy',
            'owner': username,
            'can_send_email': False,
            'code': error.code,
            'message': error.message,
        }
    realm = binding.get('realm') if binding.get('realm') in REALM_MODELS else 'cn'
    selected = _normalize_model(binding.get('selected_model'), realm)
    if not str(binding.get('api_key') or ''):
        return {
            'success': False,
            'mode': 'workbuddy',
            'owner': username,
            'can_send_email': False,
            'code': 'workbuddy_not_linked',
            'message': '该成员的 WorkBuddy 绑定不完整，请重新登录',
        }
    try:
        account = _gateway_account(binding)
    except WorkBuddyError as error:
        return {
            'success': False,
            'mode': 'workbuddy',
            'owner': username,
            'can_send_email': False,
            'code': error.code,
            'message': error.message,
        }
    if account and account.get('disabled'):
        return {
            'success': False,
            'mode': 'workbuddy',
            'owner': username,
            'can_send_email': False,
            'code': 'workbuddy_not_linked',
            'message': 'WorkBuddy 登录已失效，请重新登录',
        }
    _sync_member_key(username, binding)
    return {
        'success': True,
        'mode': 'workbuddy',
        'owner': username,
        'can_send_email': send_allowed,
        'base_url': config['url'] + '/v1',
        'api_key': str(binding.get('api_key') or ''),
        'model': realm + ':' + selected,
        'model_id': selected,
        'realm': realm,
        'label': MODEL_DEFS[selected]['label'],
    }
