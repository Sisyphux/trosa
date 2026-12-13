"""
LLM 分析引擎 - 所有 AI 功能共用一个当前生效的连接

支持 LM Studio / Ollama / DeepSeek / 通义千问 / 智谱 GLM / OpenAI 兼容 API。
"""
import os
import sys
import json
import re
import http.client
import socket
import urllib.request
import urllib.error
import ssl
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from urllib.parse import urljoin, urlparse
from html.parser import HTMLParser

import requests


EXA_MCP_URL = 'https://mcp.exa.ai/mcp'
EXA_MCP_PROTOCOL_VERSION = '2025-06-18'
_WEBSITE_SSL_CONTEXT = None

# Cloudflare drops an origin that stays silent for about 100 seconds (error 524).
# A web request shares one budget for its model, website and Exa calls, so a
# slow provider falls back instead of holding the request open.  Background
# jobs open no budget and keep their own, longer timeouts.
_OUTBOUND_BUDGET = threading.local()


@contextmanager
def outbound_budget(seconds):
    """Cap the outbound calls made inside the block to ``seconds`` in total.

    Blocks nest, and an inner block can only tighten the deadline.  The state is
    per thread, so concurrent Waitress requests never share a budget.
    """
    previous = getattr(_OUTBOUND_BUDGET, 'deadline', None)
    deadline = time.monotonic() + float(seconds)
    if previous is not None:
        deadline = min(previous, deadline)
    _OUTBOUND_BUDGET.deadline = deadline
    try:
        yield
    finally:
        _OUTBOUND_BUDGET.deadline = previous


def budget_timeout(timeout):
    """Return ``timeout`` capped by what is left of the open budget.

    With no budget open the value passes through unchanged.  An exhausted budget
    yields a near-zero timeout, so the call fails through its normal timeout path.
    """
    deadline = getattr(_OUTBOUND_BUDGET, 'deadline', None)
    if deadline is None:
        return timeout
    return max(0.1, min(float(timeout), deadline - time.monotonic()))


def _resolve_public_addresses(host: str):
    """Resolve ``host`` once and return only its globally routable addresses.

    The CRM fetches a URL supplied by a signed-in member (``smart-import``), so
    an unguarded fetch would let that member's request reach loopback, the
    office LAN, or a cloud metadata endpoint from inside the server.  A name
    that answers with any private, loopback, link-local, reserved or otherwise
    non-global address is rejected outright rather than tried.

    Returns ``None`` for a non-public target and ``[]`` when the name does not
    resolve.  The two are kept apart on purpose: nothing can be connected to
    for an unresolvable name, so it is left to fail the ordinary way (and to
    keep the ``www.``/Exa fallbacks), while a name that answers with a private
    address is a policy refusal.
    """
    import ipaddress
    import socket

    name = str(host or '').strip().strip('[]').rstrip('.').lower()
    if not name:
        return None
    if name in {'localhost', 'localhost.localdomain'} or name.endswith(('.local', '.internal', '.localhost')):
        return None
    try:
        literal = ipaddress.ip_address(name.split('%', 1)[0])
    except ValueError:
        literal = None
    if literal is not None:
        candidates = [literal]
    else:
        try:
            infos = socket.getaddrinfo(name, None, socket.AF_UNSPEC, socket.SOCK_STREAM)
        except (OSError, UnicodeError):
            return []
        candidates = []
        for info in infos:
            try:
                candidates.append(ipaddress.ip_address(str(info[4][0]).split('%', 1)[0]))
            except ValueError:
                return None
        if not candidates:
            return []
    public = []
    for candidate in candidates:
        if candidate.version == 6 and candidate.ipv4_mapped is not None:
            candidate = candidate.ipv4_mapped
        if not candidate.is_global:
            return None
        if candidate not in public:
            public.append(candidate)
    return public


def _resolve_checked(parsed):
    """Return ``(host, port, [addresses])`` for a URL whose host is public.

    ``None`` means the URL cannot be connected to at all (bad scheme, no host,
    credentials in the URL, or a name that does not resolve).  The returned
    addresses are the only ones the caller may connect to: resolving here and
    connecting to a freshly resolved name would leave a DNS-rebinding window
    between the check and the request.
    """
    try:
        host = parsed.hostname or ''
        scheme = (parsed.scheme or '').lower()
        port = parsed.port or (443 if scheme == 'https' else 80)
    except (TypeError, ValueError):
        return None
    if scheme not in ('http', 'https') or not host or parsed.username or parsed.password:
        return None
    addresses = _resolve_public_addresses(host)
    if not addresses:
        return None
    return host, port, addresses


def _connect_any(addresses, port, timeout):
    """Connect to the first checked address that accepts the connection.

    ``addresses`` is the list validated for this host.  Trying each in turn
    keeps the multi-address behaviour ``create_connection`` used to provide
    (dual-stack hosts whose first address has no working route), without ever
    resolving the name again.
    """
    candidates = addresses if isinstance(addresses, (list, tuple)) else [addresses]
    last_error = None
    for candidate in candidates:
        try:
            return socket.create_connection((str(candidate), port), timeout)
        except OSError as error:
            last_error = error
    raise last_error or OSError('no checked address to connect to')


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """Plain HTTP to one validated address, keeping the real name in Host."""

    def __init__(self, host, port, *, address, host_header, timeout=None):
        super().__init__(host, port, timeout=timeout)
        self._address = address
        self._host_header = host_header

    def connect(self):
        self.sock = _connect_any(self._address, self.port, self.timeout)

    def putrequest(self, method, url, *args, **kwargs):
        # http.client would otherwise write the address literal as Host.
        self.host = self._host_header
        return super().putrequest(method, url, *args, **kwargs)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """TLS to one validated address.

    The socket connects to the checked IP, while SNI and certificate
    verification keep using the real hostname — an address literal there would
    break every certificate that names a domain, which is all of them.
    """

    def __init__(self, host, port, *, address, host_header, context=None, timeout=None):
        super().__init__(host, port, context=context, timeout=timeout)
        self._address = address
        self._host_header = host_header

    def connect(self):
        sock = _connect_any(self._address, self.port, self.timeout)
        self._tunnel_host = getattr(self, '_tunnel_host', None) or None
        if self._tunnel_host:
            self.sock = sock
            self._tunnel()
            sock = self.sock
        # SNI and the certificate check use the real name, not the address.
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def req_port(host: str, default: int = 80) -> int:
    """Port from a ``host:port`` request host, or the scheme default."""
    _, _, tail = str(host or '').partition(':')
    if tail.isdigit():
        return int(tail)
    return default


class _PinnedHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, host_header, address):
        super().__init__()
        self._host_header = host_header
        self._address = address

    def http_open(self, req):
        return self.do_open(self._connection_factory, req)

    def _connection_factory(self, host, timeout=None, **kwargs):
        return _PinnedHTTPConnection(
            host, req_port(host), address=self._address,
            host_header=self._host_header, timeout=timeout)


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, host_header, address, context=None):
        super().__init__(context=context)
        self._host_header = host_header
        self._address = address

    def https_open(self, req):
        return self.do_open(self._connection_factory, req)

    def _connection_factory(self, host, timeout=None, **kwargs):
        return _PinnedHTTPSConnection(
            host, req_port(host, 443), address=self._address,
            host_header=self._host_header,
            context=self._context or _website_ssl_context(),
            timeout=timeout)


def _redirect_base(req, default_host: str) -> str:
    """The original absolute URL a relative ``Location`` is resolved against."""
    real = getattr(req, '_pinned_original_url', '')
    if real:
        return real
    return req.full_url


class _CheckedRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow a redirect only to another public address.

    urllib follows 3xx by itself, so validating just the URL the member typed
    would let any public site send the CRM on to the cloud metadata endpoint.
    Every hop is re-resolved, and the next request is opened through the same
    pinned handler, so a hop can never land on an unchecked address.
    """

    def __init__(self, timeout=None):
        self._timeout = timeout

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # urllib has already resolved ``newurl`` against the pinned URL, which
        # would turn a relative Location into an IP-form address and lose the
        # real hostname for the next Host/SNI.  Resolve it against the original
        # absolute URL instead.
        raw_location = ''
        if headers is not None:
            raw_location = str(headers.get('Location') or headers.get('location') or '')
        if raw_location and not urlparse(raw_location).scheme:
            newurl = urljoin(_redirect_base(req, ''), raw_location)
        pinned = _pin_request(newurl)
        if pinned is None:
            # Raised as URLError so callers treat it as "could not read the
            # site" rather than a redirect status they might retry.
            raise urllib.error.URLError('blocked_url: 重定向到非公开地址，已拒绝')
        target, host_header, address = pinned
        new_request = super().redirect_request(req, fp, code, msg, headers, target)
        if new_request is not None:
            setattr(new_request, '_pinned_original_url', newurl)
            setattr(new_request, '_pinned_address', address)
            setattr(new_request, '_pinned_host_header', host_header)
        return new_request


def _pin_request(url: str):
    """Return ``(absolute_url, host_header, address)`` for a public URL.

    ``absolute_url`` keeps the real hostname so TLS sees the right name; the
    caller's connection handler connects to ``address`` instead of resolving.
    """
    parsed = urlparse(str(url or '').strip())
    checked = _resolve_checked(parsed)
    if checked is None:
        return None
    host, port, addresses = checked
    default_port = 443 if (parsed.scheme or '').lower() == 'https' else 80
    host_header = host if port == default_port else f'{host}:{port}'
    return parsed.geturl(), host_header, tuple(addresses)


class _PinnedOpener(urllib.request.OpenerDirector):
    """An opener that keeps one op's checked address for the whole exchange."""

    def open(self, fullurl, data=None, timeout=socket._GLOBAL_DEFAULT_TIMEOUT):
        request = fullurl if isinstance(fullurl, urllib.request.Request) else urllib.request.Request(fullurl)
        pinned = _pin_request(request.full_url)
        if pinned is None:
            raise urllib.error.URLError('blocked_url: 只允许访问公开网站')
        target, host_header, address = pinned
        # The redirect handler feeds the next hop back through a plain
        # ``Request``; its URL is already checked, so keep the pin it carries.
        carried = getattr(request, '_pinned_address', None)
        setattr(request, '_pinned_original_url', target)
        setattr(request, '_pinned_address', carried or address)
        setattr(request, '_pinned_host_header',
                getattr(request, '_pinned_host_header', '') or host_header)
        return super().open(request, data=data, timeout=timeout)


def _build_pinned_opener(address, host_header) -> urllib.request.OpenerDirector:
    handlers = []
    if address is not None:
        # The default error processor is part of the stock opener; without it
        # a 4xx/5xx comes back as a bare response and the handler chain breaks.
        handlers.append(urllib.request.HTTPErrorProcessor())
        handlers.append(_PinnedHTTPHandler(host_header, address))
        handlers.append(_PinnedHTTPSHandler(host_header, address, context=_website_ssl_context()))
    handlers.append(_CheckedRedirectHandler())
    opener = _PinnedOpener()
    for handler in handlers:
        opener.add_handler(handler)
    return opener


def _open_pinned(url: str, timeout: float, headers: dict):
    """Open ``url`` on an address checked here, following only checked hops."""
    pinned = _pin_request(url)
    if pinned is None:
        raise urllib.error.URLError('blocked_url: 只允许访问公开网站')
    target, host_header, address = pinned
    request = urllib.request.Request(target, headers=dict(headers))
    setattr(request, '_pinned_address', address)
    setattr(request, '_pinned_host_header', host_header)
    return _build_pinned_opener(address, host_header).open(request, timeout=timeout)


def _public_url_error(url: str) -> str:
    """Return an error message when ``url`` is not a public http(s) target."""
    import ipaddress

    try:
        parsed = urlparse(str(url or '').strip())
        _ = parsed.port
    except (TypeError, ValueError):
        return '网址格式无效'
    if (parsed.scheme or '').lower() not in ('http', 'https'):
        return '只支持 http / https 网址'
    if not (parsed.hostname or '') or parsed.username or parsed.password:
        return '只允许访问公开网站'
    host = parsed.hostname or ''
    addresses = _resolve_public_addresses(host)
    if addresses is None:
        return '只允许访问公开网站'
    if not addresses:
        # Nothing to connect to: the ordinary unreachable path reports it.
        return ''
    return ''


def _website_ssl_context():
    """Return a verified TLS context that also trusts Windows certificate stores.

    Python's bundled OpenSSL trust list can differ from the certificates trusted
    by browsers on Windows.  Importing the Windows ROOT and CA stores keeps HTTPS
    verification enabled while allowing sites that use an organisation-approved
    issuer to be read by the CRM as well.
    """
    global _WEBSITE_SSL_CONTEXT
    if _WEBSITE_SSL_CONTEXT is not None:
        return _WEBSITE_SSL_CONTEXT

    context = ssl.create_default_context()
    if os.name == 'nt' and hasattr(ssl, 'enum_certificates'):
        server_auth_oid = ssl.Purpose.SERVER_AUTH.oid
        for store_name in ('ROOT', 'CA'):
            try:
                certificates = ssl.enum_certificates(store_name)
            except OSError:
                continue
            for certificate, encoding, trust in certificates:
                if encoding != 'x509_asn':
                    continue
                if trust is not True and server_auth_oid not in trust:
                    continue
                try:
                    context.load_verify_locations(
                        cadata=ssl.DER_cert_to_PEM_cert(certificate)
                    )
                except ssl.SSLError:
                    # A malformed or unsupported system-store entry must not
                    # prevent other valid issuer certificates from loading.
                    continue

    _WEBSITE_SSL_CONTEXT = context
    return context


def _read_with_windows_curl(url: str, timeout: int, host_header: str = '') -> str:
    """Read an HTTPS page through Windows Schannel while retaining TLS checks.

    ``url`` is already pinned to a checked public address by the caller.  The
    Host header keeps the TLS SNI/name check working, and redirects are not
    followed because curl would not repeat the per-hop public-address check.
    """
    if os.name != 'nt':
        raise OSError('Windows Schannel is unavailable')
    timeout = budget_timeout(timeout)
    commands = [
            'curl.exe', '--fail', '--silent', '--show-error',
            '--compressed', '--max-time', str(timeout), '--connect-timeout', str(min(timeout, 10)),
            '--user-agent',
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            '--header', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            '--header', 'Accept-Language: zh-CN,zh;q=0.9,en;q=0.8',
            '--header', 'Upgrade-Insecure-Requests: 1',
        ]
    if host_header:
        commands.extend(['--header', f'Host: {host_header}'])
    commands.append(url)
    completed = subprocess.run(
        commands,
        capture_output=True,
        check=False,
    )
    if completed.returncode:
        error = completed.stderr.decode('utf-8', errors='replace').strip()
        raise urllib.error.URLError(error or 'Windows TLS request failed')
    return completed.stdout.decode('utf-8', errors='replace')


def _read_with_web_reader(url: str, timeout: int) -> str:
    """Read a public page through a text reader only after the site blocks direct access."""
    response = requests.get(
        'https://r.jina.ai/' + url,
        headers={
            'Accept': 'text/markdown, text/plain;q=0.9, */*;q=0.8',
            'User-Agent': 'Trade-OS website reader/1.0',
        },
        timeout=budget_timeout(max(timeout, 20)),
    )
    response.raise_for_status()
    return response.text


# ============ 加载 .env 文件（必须在读取环境变量之前执行）============
def _load_env_file():
    """从项目根目录加载 .env 文件到 os.environ（不覆盖已存在的变量）。

    支持源码运行与 PyInstaller 打包两种场景；解析失败不影响应用启动。
    """
    import sys
    if getattr(sys, 'frozen', False):
        # 打包后：.env 与可执行文件同级
        project_root = os.path.dirname(os.path.abspath(sys.argv[0]))
    else:
        # 源码运行：engine.py 位于 app/ 下，项目根目录是上一级
        project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env_path = os.path.join(project_root, '.env')
    if not os.path.exists(env_path):
        return
    try:
        with open(env_path, 'r', encoding='utf-8') as f:
            for raw_line in f:
                line = raw_line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                key, _, value = line.partition('=')
                key = key.strip()
                value = value.strip()
                # 去掉两端成对的引号
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
                    value = value[1:-1]
                # 不覆盖已在系统环境里显式设置的变量
                if key and key not in os.environ:
                    os.environ[key] = value
    except Exception:
        pass  # .env 加载失败不应阻止应用启动


_load_env_file()


# ============ 配置（按优先级排列）============

_AI_CONFIG_KEYS = (
    'LLM_BACKEND',
    'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_MODEL',
    'DASHSCOPE_API_KEY', 'DASHSCOPE_BASE_URL', 'DASHSCOPE_MODEL',
    'ZHIPU_API_KEY', 'ZHIPU_BASE_URL', 'ZHIPU_MODEL',
    'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL',
    'LM_STUDIO_URL', 'LM_STUDIO_MODEL',
    'OLLAMA_URL', 'OLLAMA_MODEL',
)
_AI_CONFIG_ENV_BASELINE = {key: os.environ.get(key) for key in _AI_CONFIG_KEYS}
_AI_CONFIG_FILE_LOADED_VALUES = {}


def _ai_config_file_path():
    """Return the private runtime config path used by the settings form."""
    configured = str(os.environ.get('CRM_AI_CONFIG_FILE') or '').strip()
    if configured:
        return os.path.realpath(os.path.abspath(os.path.expanduser(configured)))
    db_path = str(os.environ.get('CRM_DB_PATH') or '').strip()
    if db_path:
        return os.path.realpath(os.path.abspath(os.path.join(os.path.expanduser(db_path), 'ai-config.env')))
    if getattr(sys, 'frozen', False):
        project_root = os.path.dirname(os.path.abspath(sys.argv[0]))
    else:
        project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.realpath(os.path.abspath(os.path.join(project_root, 'data', 'ai-config.env')))


_AI_CONFIG_FILE = _ai_config_file_path()


def _read_ai_config_file():
    """Read only the allow-listed AI settings; never expose this file to HTTP."""
    values = {}
    if not os.path.isfile(_AI_CONFIG_FILE):
        return values
    try:
        with open(_AI_CONFIG_FILE, 'r', encoding='utf-8') as handle:
            for raw_line in handle:
                line = raw_line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                key, _, value = line.partition('=')
                key = key.strip()
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
                    value = value[1:-1]
                if key in _AI_CONFIG_KEYS:
                    values[key] = value
    except (OSError, UnicodeError):
        return {}
    return values


def _load_ai_config_file():
    """Apply the private settings file over environment defaults."""
    global _AI_CONFIG_FILE_LOADED_VALUES
    missing = object()
    for key in _AI_CONFIG_FILE_LOADED_VALUES:
        baseline = _AI_CONFIG_ENV_BASELINE.get(key, missing)
        if baseline is missing or baseline is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = baseline
    values = _read_ai_config_file()
    for key, value in values.items():
        os.environ[key] = value
    _AI_CONFIG_FILE_LOADED_VALUES = values


_load_ai_config_file()

# --- 方案1：LM Studio（推荐，Windows 主机部署）---
# LM Studio 默认地址，Mac 访问时改为 Windows 的 IP
LM_STUDIO_URL = os.environ.get("LM_STUDIO_URL", "http://localhost:1234")
LM_STUDIO_MODEL = os.environ.get("LM_STUDIO_MODEL", "")  # 留空则使用 LM Studio 当前加载的模型

# --- 方案2：Ollama ---
OLLAMA_BASE_URL = os.environ.get("OLLAMA_URL", "http://localhost:11434")
OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "qwen2.5:7b")

# --- 方案3：OpenAI（云端备选）---
OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY", "")
OPENAI_BASE_URL = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1")
OPENAI_MODEL = os.environ.get("OPENAI_MODEL", "gpt-4o-mini")
# 选择使用哪个后端：lmstudio / ollama / openai / auto（自动检测）
LLM_BACKEND = os.environ.get("LLM_BACKEND", "auto")


_AI_PROVIDERS = {
    'deepseek': {
        'label': 'DeepSeek', 'key': 'DEEPSEEK_API_KEY',
        'base_url': 'DEEPSEEK_BASE_URL', 'model': 'DEEPSEEK_MODEL',
        'default_base_url': 'https://api.deepseek.com', 'default_model': 'deepseek-chat',
    },
    'qwen': {
        'label': '通义千问', 'key': 'DASHSCOPE_API_KEY',
        'base_url': 'DASHSCOPE_BASE_URL', 'model': 'DASHSCOPE_MODEL',
        'default_base_url': 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'default_model': 'qwen-plus',
    },
    'glm': {
        'label': '智谱 GLM', 'key': 'ZHIPU_API_KEY',
        'base_url': 'ZHIPU_BASE_URL', 'model': 'ZHIPU_MODEL',
        'default_base_url': 'https://open.bigmodel.cn/api/paas/v4', 'default_model': 'glm-4-flash',
    },
    'openai': {
        'label': 'OpenAI / 兼容接口', 'key': 'OPENAI_API_KEY',
        'base_url': 'OPENAI_BASE_URL', 'model': 'OPENAI_MODEL',
        'default_base_url': 'https://api.openai.com/v1', 'default_model': 'gpt-4o-mini',
    },
    'lmstudio': {
        'label': 'LM Studio（本地）', 'key': '',
        'base_url': 'LM_STUDIO_URL', 'model': 'LM_STUDIO_MODEL',
        'default_base_url': 'http://localhost:1234', 'default_model': 'local-model',
    },
    'ollama': {
        'label': 'Ollama（本地）', 'key': '',
        'base_url': 'OLLAMA_URL', 'model': 'OLLAMA_MODEL',
        'default_base_url': 'http://localhost:11434', 'default_model': 'qwen2.5:7b',
    },
}
_AI_PROVIDER_IDS = tuple(_AI_PROVIDERS.keys())


def _runtime_ai_config():
    """Refresh the small AI config surface so settings changes apply immediately."""
    global LLM_BACKEND, LM_STUDIO_URL, LM_STUDIO_MODEL, OLLAMA_BASE_URL, OLLAMA_MODEL
    global OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL
    global DEEPSEEK_API_KEY, DEEPSEEK_BASE_URL, DEEPSEEK_MODEL
    global DASHSCOPE_API_KEY, DASHSCOPE_BASE_URL, DASHSCOPE_MODEL
    global ZHIPU_API_KEY, ZHIPU_BASE_URL, ZHIPU_MODEL
    _load_ai_config_file()
    LM_STUDIO_URL = os.environ.get('LM_STUDIO_URL') or 'http://localhost:1234'
    LM_STUDIO_MODEL = os.environ.get('LM_STUDIO_MODEL') or ''
    OLLAMA_BASE_URL = os.environ.get('OLLAMA_URL') or 'http://localhost:11434'
    OLLAMA_MODEL = os.environ.get('OLLAMA_MODEL') or 'qwen2.5:7b'
    OPENAI_API_KEY = os.environ.get('OPENAI_API_KEY') or ''
    OPENAI_BASE_URL = os.environ.get('OPENAI_BASE_URL') or 'https://api.openai.com/v1'
    OPENAI_MODEL = os.environ.get('OPENAI_MODEL') or 'gpt-4o-mini'
    DEEPSEEK_API_KEY = os.environ.get('DEEPSEEK_API_KEY') or ''
    DEEPSEEK_BASE_URL = os.environ.get('DEEPSEEK_BASE_URL') or 'https://api.deepseek.com'
    DEEPSEEK_MODEL = os.environ.get('DEEPSEEK_MODEL') or 'deepseek-chat'
    DASHSCOPE_API_KEY = os.environ.get('DASHSCOPE_API_KEY') or ''
    DASHSCOPE_BASE_URL = os.environ.get('DASHSCOPE_BASE_URL') or 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    DASHSCOPE_MODEL = os.environ.get('DASHSCOPE_MODEL') or 'qwen-plus'
    ZHIPU_API_KEY = os.environ.get('ZHIPU_API_KEY') or ''
    ZHIPU_BASE_URL = os.environ.get('ZHIPU_BASE_URL') or 'https://open.bigmodel.cn/api/paas/v4'
    ZHIPU_MODEL = os.environ.get('ZHIPU_MODEL') or 'glm-4-flash'
    LLM_BACKEND = (os.environ.get('LLM_BACKEND') or 'auto').strip().lower()


def _ai_provider_values(provider):
    info = _AI_PROVIDERS[provider]
    key = os.environ.get(info['key'], '') if info['key'] else ''
    base_url = os.environ.get(info['base_url'], '') or info['default_base_url']
    model = os.environ.get(info['model'], '') or info['default_model']
    return key, base_url.rstrip('/'), model


def _resolve_ai_provider():
    """Resolve the one provider shared by all AI features in this process."""
    _runtime_ai_config()
    if LLM_BACKEND in _AI_PROVIDER_IDS:
        return LLM_BACKEND
    for provider in ('deepseek', 'qwen', 'glm', 'openai', 'lmstudio', 'ollama'):
        key, _, _ = _ai_provider_values(provider)
        if key or provider in ('lmstudio', 'ollama'):
            return provider
    return ''


def get_ai_config_status():
    """Return model connection metadata without returning any secret."""
    _runtime_ai_config()
    providers = []
    for provider in _AI_PROVIDER_IDS:
        info = _AI_PROVIDERS[provider]
        key, base_url, model = _ai_provider_values(provider)
        providers.append({
            'id': provider,
            'label': info['label'],
            'configured': bool(key) if info['key'] else True,
            'api_key_configured': bool(key) if info['key'] else False,
            'base_url': base_url,
            'model': model,
            'local': provider in ('lmstudio', 'ollama'),
        })
    selected = LLM_BACKEND if LLM_BACKEND in _AI_PROVIDER_IDS else 'auto'
    selected_info = next((item for item in providers if item['id'] == selected), None)
    any_configured = any(item['configured'] for item in providers)
    active_backend = _resolve_ai_provider()
    shared_configured = bool(active_backend)
    active_info = next((item for item in providers if item['id'] == active_backend), None)
    return {
        'backend': LLM_BACKEND if LLM_BACKEND in _AI_PROVIDER_IDS or LLM_BACKEND == 'auto' else 'auto',
        'backend_label': '自动选择' if LLM_BACKEND == 'auto' else (selected_info['label'] if selected_info else '自动选择'),
        'active_backend': active_backend,
        'active_backend_label': active_info['label'] if active_info else '',
        'configured': selected_info['configured'] if selected_info else any_configured,
        'api_key_configured': selected_info['api_key_configured'] if selected_info else any(
            item['api_key_configured'] for item in providers
        ),
        'base_url': selected_info['base_url'] if selected_info else '',
        'model': selected_info['model'] if selected_info else '',
        # Screenshot recognition uses the same selected connection. The
        # model still has to support image input; the status deliberately
        # describes configuration, not capability.
        'vision_configured': shared_configured,
        'config_source': '快速接入配置' if os.path.isfile(_AI_CONFIG_FILE) else '环境变量',
        'providers': providers,
    }


def _validate_ai_url(value):
    value = str(value or '').strip().rstrip('/')
    if not value or len(value) > 2048 or '\n' in value or '\r' in value:
        raise ValueError('Base URL 必须是合法的 http/https 地址，且不能包含账号密码')
    parsed = urlparse(value)
    if parsed.scheme not in ('http', 'https') or not parsed.netloc or parsed.username or parsed.password:
        raise ValueError('Base URL 必须是合法的 http/https 地址，且不能包含账号密码')
    return value


def _write_ai_config_file(values):
    directory = os.path.dirname(_AI_CONFIG_FILE) or os.curdir
    os.makedirs(directory, mode=0o700, exist_ok=True)
    try:
        os.chmod(directory, 0o700)
    except OSError:
        pass
    temporary_path = ''
    try:
        with tempfile.NamedTemporaryFile(
            mode='w', encoding='utf-8', dir=directory, prefix='.ai-config-', suffix='.tmp', delete=False
        ) as handle:
            temporary_path = handle.name
            handle.write('# Trade OS private AI connection settings. Managed by the Settings page.\n')
            for key in _AI_CONFIG_KEYS:
                if key in values:
                    handle.write(f'{key}={values[key]}\n')
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary_path, 0o600)
        os.replace(temporary_path, _AI_CONFIG_FILE)
        os.chmod(_AI_CONFIG_FILE, 0o600)
    finally:
        if temporary_path and os.path.exists(temporary_path):
            try:
                os.remove(temporary_path)
            except OSError:
                pass


def save_ai_config(config):
    """Save one provider's settings in a private, non-SQLite runtime file."""
    _runtime_ai_config()
    config = config if isinstance(config, dict) else {}
    provider = str(config.get('backend') or config.get('provider') or '').strip().lower()
    if provider not in _AI_PROVIDER_IDS and provider != 'auto':
        raise ValueError('请选择支持的 AI 服务商')
    # The settings page intentionally keeps one active connection. Existing
    # provider-specific environment variables remain supported as deployment
    # fallbacks, but the private settings file does not accumulate old Keys.
    values = {'LLM_BACKEND': provider}
    if provider != 'auto':
        info = _AI_PROVIDERS[provider]
        api_key = str(config.get('api_key') or '').strip()
        if '\n' in api_key or '\r' in api_key or len(api_key) > 4096:
            raise ValueError('API Key 格式或长度不正确')
        current_key = os.environ.get(info['key'], '') if info['key'] else ''
        if info['key'] and not api_key:
            api_key = current_key
        if info['key'] and not api_key:
            raise ValueError('请输入 API Key')
        if info['key']:
            values[info['key']] = api_key
        base_url = str(config.get('base_url') or '').strip()
        if not base_url:
            base_url = os.environ.get(info['base_url'], '') or info['default_base_url']
        values[info['base_url']] = _validate_ai_url(base_url)
        model = str(config.get('model') or '').strip()
        if not model:
            model = os.environ.get(info['model'], '') or info['default_model']
        if '\n' in model or '\r' in model or len(model) > 200:
            raise ValueError('模型名格式或长度不正确')
        values[info['model']] = model
    _write_ai_config_file(values)
    _runtime_ai_config()
    return get_ai_config_status()


def clear_ai_config():
    """Remove only the settings-page file; deployment environment variables remain intact."""
    if os.path.isfile(_AI_CONFIG_FILE):
        os.remove(_AI_CONFIG_FILE)
    # Reloading restores the environment values that existed before the
    # settings-page overlay, so clearing takes effect without a restart.
    _runtime_ai_config()
    return get_ai_config_status()


def test_ai_connection(config=None):
    """Send a minimal non-CRM probe to a configured backend."""
    _runtime_ai_config()
    config = config if isinstance(config, dict) else {}
    provider = str(config.get('backend') or config.get('provider') or LLM_BACKEND or 'auto').strip().lower()
    if provider == 'auto':
        provider = next((item['id'] for item in get_ai_config_status()['providers'] if item['configured']), '')
    if provider not in _AI_PROVIDER_IDS:
        raise ValueError('请选择具体的 AI 服务商后再测试')
    info = _AI_PROVIDERS[provider]
    current_key, current_base_url, current_model = _ai_provider_values(provider)
    api_key = str(config.get('api_key') or '').strip() or current_key
    base_url = str(config.get('base_url') or '').strip() or current_base_url
    model = str(config.get('model') or '').strip() or current_model
    if info['key'] and not api_key:
        raise ValueError('请输入 API Key')
    base_url = _validate_ai_url(base_url)
    try:
        if provider == 'ollama':
            response = requests.post(
                f'{base_url}/api/generate',
                json={'model': model, 'prompt': '只回复：连接成功', 'stream': False, 'options': {'num_predict': 8}},
                timeout=20,
            )
        else:
            headers = {'Content-Type': 'application/json'}
            if provider == 'lmstudio':
                headers['Authorization'] = 'Bearer lm-studio'
            else:
                headers['Authorization'] = f'Bearer {api_key}'
            response = requests.post(
                f'{base_url}/v1/chat/completions' if provider == 'lmstudio' else f'{base_url}/chat/completions',
                headers=headers,
                # A tiny budget is enough for connectivity; disable thinking so
                # the reasoning trace cannot swallow the whole probe.
                json={'model': model, 'messages': [{'role': 'user', 'content': '只回复：连接成功'}],
                      'temperature': 0, 'max_tokens': 32, **_provider_payload_options(provider)},
                timeout=30,
            )
        response.raise_for_status()
        payload = response.json()
        if provider == 'ollama':
            ok = bool(payload.get('response'))
        else:
            ok = bool((payload.get('choices') or [{}])[0].get('message', {}).get('content'))
        if not ok:
            return {'success': False, 'error': '接口已响应，但没有返回可用模型内容'}
        return {'success': True, 'provider': provider, 'model': model}
    except requests.exceptions.Timeout:
        return {'success': False, 'error': '连接超时，请检查 Base URL 或本地模型服务状态'}
    except requests.exceptions.RequestException:
        return {'success': False, 'error': 'API 请求失败，请检查 Key、Base URL 和模型名'}
    except (TypeError, ValueError, KeyError, IndexError):
        return {'success': False, 'error': '接口返回格式无法识别，请检查服务商和模型类型'}


_AI_MODEL_LIST_LIMIT = 200


def _ai_model_list_request(provider, base_url, api_key):
    """Return the model-list endpoint and headers for one provider."""
    headers = {'Accept': 'application/json'}
    if provider == 'ollama':
        return f'{base_url}/api/tags', headers
    if provider == 'lmstudio':
        headers['Authorization'] = 'Bearer lm-studio'
        return f'{base_url}/v1/models', headers
    headers['Authorization'] = f'Bearer {api_key}'
    return f'{base_url}/models', headers


def _normalize_ai_model_list(payload):
    """Extract safe, unique model IDs from common provider response shapes."""
    if isinstance(payload, list):
        items = payload
    elif isinstance(payload, dict):
        items = []
        for key in ('data', 'models'):
            candidate = payload.get(key)
            if isinstance(candidate, list):
                items = candidate
                break
    else:
        items = []

    models = []
    seen = set()
    for item in items:
        if len(models) >= _AI_MODEL_LIST_LIMIT:
            break
        if isinstance(item, str):
            model_id = item.strip()
        elif isinstance(item, dict):
            model_id = str(item.get('id') or item.get('name') or item.get('model') or '').strip()
        else:
            model_id = ''
        if not model_id or len(model_id) > 200 or any(ord(char) < 32 for char in model_id):
            continue
        if model_id in seen:
            continue
        seen.add(model_id)
        models.append({'id': model_id})
    return models, len(models) >= _AI_MODEL_LIST_LIMIT and len(items) > _AI_MODEL_LIST_LIMIT


def list_ai_models(config=None):
    """Read model IDs without sending CRM content or returning credentials."""
    _runtime_ai_config()
    config = config if isinstance(config, dict) else {}
    provider = str(config.get('backend') or config.get('provider') or '').strip().lower()
    if provider == 'auto':
        raise ValueError('请先选择具体的 AI 服务商后再读取模型')
    if provider not in _AI_PROVIDER_IDS:
        raise ValueError('请选择支持的 AI 服务商')

    info = _AI_PROVIDERS[provider]
    current_key, current_base_url, _ = _ai_provider_values(provider)
    api_key = str(config.get('api_key') or '').strip() or current_key
    if '\n' in api_key or '\r' in api_key or len(api_key) > 4096:
        raise ValueError('API Key 格式或长度不正确')
    if info['key'] and not api_key:
        raise ValueError('请输入 API Key')
    base_url = str(config.get('base_url') or '').strip() or current_base_url
    base_url = _validate_ai_url(base_url)
    url, headers = _ai_model_list_request(provider, base_url.rstrip('/'), api_key)
    request_kwargs = {'headers': headers, 'timeout': 20}
    # Local model servers should be reachable even when the desktop has a
    # system HTTP proxy configured. Keep proxy bypass limited to loopback.
    if provider in ('lmstudio', 'ollama') and urlparse(url).hostname in ('localhost', '127.0.0.1', '::1'):
        request_kwargs['proxies'] = {'http': None, 'https': None}
    try:
        response = requests.get(url, **request_kwargs)
        response.raise_for_status()
        payload = response.json()
        models, truncated = _normalize_ai_model_list(payload)
        if not models:
            return {
                'success': False,
                'error': '接口已响应，但没有发现可用模型；请确认服务状态或手动填写模型名',
            }
        return {
            'success': True,
            'provider': provider,
            'models': models,
            'truncated': truncated,
        }
    except requests.exceptions.Timeout:
        return {'success': False, 'error': '读取模型列表超时，请检查 Base URL 或本地模型服务状态'}
    except requests.exceptions.HTTPError as error:
        status_code = getattr(getattr(error, 'response', None), 'status_code', None)
        if status_code in (401, 403):
            message = '读取模型列表被拒绝，请检查 API Key'
        elif status_code == 404:
            message = '当前接口没有提供模型列表，请手动填写模型名'
        else:
            message = '读取模型列表失败，请检查 Base URL、API Key 或服务状态'
        return {'success': False, 'error': message}
    except requests.exceptions.RequestException:
        return {'success': False, 'error': '读取模型列表失败，请检查 Base URL、API Key 或服务状态'}
    except (TypeError, ValueError, KeyError, IndexError):
        return {'success': False, 'error': '接口返回的模型列表格式无法识别，请手动填写模型名'}


def _call_lm_studio(prompt: str, model: str = None) -> str:
    """
    调用 LM Studio（OpenAI 兼容 API）
    LM Studio 默认运行在 http://localhost:1234/v1
    无需 API Key，或随意填写如 "lm-studio"
    """
    url = f"{LM_STUDIO_URL}/v1/chat/completions"
    headers = {
        "Authorization": "Bearer lm-studio",
        "Content-Type": "application/json",
    }
    payload = {
        "model": model or LM_STUDIO_MODEL or "local-model",
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.3,
        "max_tokens": 2048,
    }
    try:
        resp = requests.post(url, headers=headers, json=payload, timeout=budget_timeout(180))
        resp.raise_for_status()
        return resp.json()["choices"][0]["message"]["content"]
    except requests.exceptions.ConnectionError:
        return "[ERROR_LM_STUDIO]"
    except Exception as e:
        return f"[ERROR_LM_STUDIO] {str(e)}"


def _call_ollama(prompt: str, model: str = None) -> str:
    """调用 Ollama 本地模型"""
    url = f"{OLLAMA_BASE_URL}/api/generate"
    payload = {
        "model": model or OLLAMA_MODEL,
        "prompt": prompt,
        "stream": False,
        "options": {"temperature": 0.3, "num_predict": 2048},
    }
    try:
        resp = requests.post(url, json=payload, timeout=budget_timeout(180))
        resp.raise_for_status()
        return resp.json().get("response", "")
    except requests.exceptions.ConnectionError:
        return "[ERROR_OLLAMA]"
    except Exception as e:
        return f"[ERROR_OLLAMA] {str(e)}"


def _call_openai(prompt: str, model: str = None) -> str:
    """调用 OpenAI API"""
    if not OPENAI_API_KEY:
        return "[ERROR_OPENAI] 未配置 OPENAI_API_KEY"
    url = f"{OPENAI_BASE_URL}/chat/completions"
    headers = {
        "Authorization": f"Bearer {OPENAI_API_KEY}",
        "Content-Type": "application/json",
    }
    payload = {
        "model": model or OPENAI_MODEL,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.3,
        "max_tokens": 2048,
    }
    try:
        resp = requests.post(url, headers=headers, json=payload, timeout=budget_timeout(60))
        resp.raise_for_status()
        return resp.json()["choices"][0]["message"]["content"]
    except Exception as e:
        return f"[ERROR_OPENAI] {str(e)}"


def extract_text_from_image(image_data_url: str) -> str:
    """Use the shared AI connection to transcribe a CRM conversation screenshot."""
    _runtime_ai_config()
    if not image_data_url.startswith('data:image/') or ';base64,' not in image_data_url:
        return "[ERROR_VISION] 图片格式无效"
    provider = _resolve_ai_provider()
    if provider:
        api_key, base_url, model = _ai_provider_values(provider)
    else:
        return "[ERROR_VISION] 未配置共享 AI 接口。请先在设置中完成 AI API 快速接入。"
    if provider not in ('lmstudio', 'ollama') and not api_key:
        return "[ERROR_VISION] 当前共享 AI 接口未配置 API Key。"
    try:
        if provider == 'ollama':
            image_base64 = image_data_url.split(';base64,', 1)[1]
            response = requests.post(
                f"{base_url.rstrip('/')}/api/chat",
                json={
                    'model': model,
                    'messages': [{
                        'role': 'user',
                        'content': '请逐行识别这张客户沟通截图中的文字。保留联系人/公司、日期时间、邮箱电话、消息正文和数字规格。只输出识别出的文字，不要分析或补充。',
                        'images': [image_base64],
                    }],
                    'stream': False,
                    'options': {'temperature': 0, 'num_predict': 3000},
                },
                timeout=budget_timeout(120),
            )
            response.raise_for_status()
            payload = response.json()
            content = (payload.get('message') or {}).get('content') or payload.get('response')
        else:
            headers = {'Authorization': 'Bearer lm-studio' if provider == 'lmstudio' else f'Bearer {api_key}',
                       'Content-Type': 'application/json'}
            endpoint = f"{base_url.rstrip('/')}/v1/chat/completions" if provider == 'lmstudio' \
                else f"{base_url.rstrip('/')}/chat/completions"
            response = requests.post(
                endpoint,
                headers=headers,
                json={
                    'model': model,
                    'messages': [{
                        'role': 'user',
                        'content': [
                            {'type': 'text', 'text': '请逐行识别这张客户沟通截图中的文字。保留联系人/公司、日期时间、邮箱电话、消息正文和数字规格。只输出识别出的文字，不要分析或补充。'},
                            {'type': 'image_url', 'image_url': {'url': image_data_url}},
                        ],
                    }],
                    'temperature': 0,
                    'max_tokens': 3000,
                    **_provider_payload_options(provider),
                },
                timeout=budget_timeout(120),
            )
            response.raise_for_status()
            payload = response.json()
            content, _reason = _chat_message_content(payload)
        if not content:
            return "[ERROR_VISION] 当前共享模型没有返回识别文字；请确认模型支持图片输入。"
        return str(content)
    except requests.exceptions.ConnectionError:
        return "[ERROR_VISION] 无法连接当前共享 AI 接口。"
    except requests.exceptions.Timeout:
        return "[ERROR_VISION] 视觉识别连接超时，请检查接口或模型状态。"
    except Exception as exc:
        return f"[ERROR_VISION] {exc}"


# --- 方案4：DeepSeek（国产，推荐）---
DEEPSEEK_API_KEY = os.environ.get("DEEPSEEK_API_KEY", "")
DEEPSEEK_BASE_URL = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com")
DEEPSEEK_MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-chat")

# --- 方案5：通义千问 Qwen（阿里云百炼）---
DASHSCOPE_API_KEY = os.environ.get("DASHSCOPE_API_KEY", "")
DASHSCOPE_BASE_URL = os.environ.get("DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1")
DASHSCOPE_MODEL = os.environ.get("DASHSCOPE_MODEL", "qwen-plus")

# --- 方案6：智谱 GLM ---
ZHIPU_API_KEY = os.environ.get("ZHIPU_API_KEY", "")
ZHIPU_BASE_URL = os.environ.get("ZHIPU_BASE_URL", "https://open.bigmodel.cn/api/paas/v4")
ZHIPU_MODEL = os.environ.get("ZHIPU_MODEL", "glm-4-flash")


# DeepSeek V4 models enable thinking by default.  The shared CRM connection is
# used for evidence-bound extraction (summaries, JSON facts, screenshots), and
# the reasoning trace is spent from the same output budget as the answer.  With
# the previous 3072-token cap a longer input could exhaust the budget on
# ``reasoning_content`` and return an empty ``content``, which every caller
# silently treated as “AI 没有反应”.  Opt out explicitly for this provider.
_DEEPSEEK_THINKING_DISABLED = {'type': 'disabled'}


def _provider_payload_options(provider):
    """Return provider-specific request options shared by every AI call."""
    if provider == 'deepseek':
        return {'thinking': dict(_DEEPSEEK_THINKING_DISABLED)}
    return {}


def _chat_message_content(payload):
    """Read ``content`` from an OpenAI-compatible response, tolerating reasoning."""
    choices = payload.get('choices') or [{}]
    message = choices[0].get('message') or {}
    content = message.get('content')
    if content:
        return str(content), ''
    if message.get('reasoning_content'):
        return '', 'reasoning_only'
    if choices[0].get('finish_reason') == 'length':
        return '', 'truncated'
    return '', 'empty'


def _call_deepseek(prompt: str, model: str = None) -> str:
    """调用 DeepSeek API（OpenAI 兼容）"""
    if not DEEPSEEK_API_KEY:
        return "[ERROR_DEEPSEEK] 未配置 DEEPSEEK_API_KEY"
    url = f"{DEEPSEEK_BASE_URL}/chat/completions"
    headers = {
        "Authorization": f"Bearer {DEEPSEEK_API_KEY}",
        "Content-Type": "application/json",
    }
    payload = {
        "model": model or DEEPSEEK_MODEL,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.3,
        "max_tokens": 3072,
        **_provider_payload_options('deepseek'),
    }
    try:
        resp = requests.post(url, headers=headers, json=payload, timeout=budget_timeout(180))
        resp.raise_for_status()
        content, reason = _chat_message_content(resp.json())
        if content:
            return content
        if reason == 'reasoning_only':
            return "[ERROR_DEEPSEEK] 模型只返回了思考过程，未返回整理结果，请更换非思考模型"
        if reason == 'truncated':
            return "[ERROR_DEEPSEEK] 模型输出被截断，请缩短本次沟通内容后重试"
        return "[ERROR_DEEPSEEK] 模型没有返回任何内容"
    except requests.exceptions.ConnectionError:
        return "[ERROR_DEEPSEEK]"
    except Exception as e:
        return f"[ERROR_DEEPSEEK] {str(e)}"


def _call_qwen(prompt: str, model: str = None) -> str:
    """调用通义千问 API（阿里云百炼，OpenAI 兼容）"""
    if not DASHSCOPE_API_KEY:
        return "[ERROR_QWEN] 未配置 DASHSCOPE_API_KEY"
    url = f"{DASHSCOPE_BASE_URL}/chat/completions"
    headers = {
        "Authorization": f"Bearer {DASHSCOPE_API_KEY}",
        "Content-Type": "application/json",
    }
    payload = {
        "model": model or DASHSCOPE_MODEL,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.3,
        "max_tokens": 3072,
    }
    try:
        resp = requests.post(url, headers=headers, json=payload, timeout=budget_timeout(180))
        resp.raise_for_status()
        return resp.json()["choices"][0]["message"]["content"]
    except requests.exceptions.ConnectionError:
        return "[ERROR_QWEN]"
    except Exception as e:
        return f"[ERROR_QWEN] {str(e)}"


def _call_glm(prompt: str, model: str = None) -> str:
    """调用智谱 GLM API"""
    if not ZHIPU_API_KEY:
        return "[ERROR_GLM] 未配置 ZHIPU_API_KEY"
    url = f"{ZHIPU_BASE_URL}/chat/completions"
    headers = {
        "Authorization": f"Bearer {ZHIPU_API_KEY}",
        "Content-Type": "application/json",
    }
    payload = {
        "model": model or ZHIPU_MODEL,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.3,
        "max_tokens": 3072,
    }
    try:
        resp = requests.post(url, headers=headers, json=payload, timeout=budget_timeout(180))
        resp.raise_for_status()
        return resp.json()["choices"][0]["message"]["content"]
    except requests.exceptions.ConnectionError:
        return "[ERROR_GLM]"
    except Exception as e:
        return f"[ERROR_GLM] {str(e)}"


def ask_llm(prompt: str) -> str:
    """
    统一调用入口

    后端选择逻辑（国产优先）：
    - LLM_BACKEND=deepseek → 只用 DeepSeek
    - LLM_BACKEND=qwen     → 只用通义千问
    - LLM_BACKEND=glm      → 只用智谱 GLM
    - LLM_BACKEND=openai   → 只用 OpenAI
    - LLM_BACKEND=lmstudio → 只用 LM Studio
    - LLM_BACKEND=ollama   → 只用 Ollama
    - LLM_BACKEND=auto     → 自动选择一套可用连接，并让所有 AI 功能共用它
    """
    _runtime_ai_config()
    if LLM_BACKEND == "deepseek":
        return _call_deepseek(prompt)
    if LLM_BACKEND == "qwen":
        return _call_qwen(prompt)
    if LLM_BACKEND == "glm":
        return _call_glm(prompt)
    if LLM_BACKEND == "openai":
        return _call_openai(prompt)
    if LLM_BACKEND == "lmstudio":
        result = _call_lm_studio(prompt)
        if not result.startswith("[ERROR"):
            return result
        return result.replace("[ERROR_LM_STUDIO]", "[错误] 无法连接到 LM Studio。请确认 LM Studio 已启动并加载了模型。")
    if LLM_BACKEND == "ollama":
        result = _call_ollama(prompt)
        if not result.startswith("[ERROR"):
            return result
        return result.replace("[ERROR_OLLAMA]", "[错误] 无法连接到 Ollama。请确认 Ollama 已启动。")

    # === auto 模式：只解析出一套共享连接，不在不同 AI 功能之间轮换服务商 ===
    provider = _resolve_ai_provider()
    if provider == "deepseek":
        return _call_deepseek(prompt)
    if provider == "qwen":
        return _call_qwen(prompt)
    if provider == "glm":
        return _call_glm(prompt)
    if provider == "openai":
        return _call_openai(prompt)
    if provider == "lmstudio":
        result = _call_lm_studio(prompt)
        if not result.startswith("[ERROR"):
            return result
        return result.replace("[ERROR_LM_STUDIO]", "[错误] 无法连接到 LM Studio。请确认 LM Studio 已启动并加载了模型。")
    if provider == "ollama":
        result = _call_ollama(prompt)
        if not result.startswith("[ERROR"):
            return result
        return result.replace("[ERROR_OLLAMA]", "[错误] 无法连接到 Ollama。请确认 Ollama 已启动。")

    return (
        "[错误] 尚未配置共享 AI 接口。\n\n"
        "请在「设置 → AI API 快速接入」选择一套 API，或启动 LM Studio / Ollama。"
    )


def ask_ai_text(prompt: str) -> str:
    """直接把完整提示词交给模型。整理类任务自带规则，不套 quick_chat 的“只读问答”外壳。"""
    return ask_llm(prompt)


def quick_chat(question: str, customer_context: str = "") -> str:
    """Evidence-bound CRM question answering; never invent a sales strategy."""
    context_section = ""
    if customer_context:
        context_section = f"\n\n参考的客户背景信息：\n{customer_context}\n"

    prompt = f"""你是 Trade OS 的只读 CRM 助手。你的职责是准确恢复系统记录，不能用通用销售经验填补缺失信息。
{context_section}
用户问题：{question}

只使用提供的 CRM 资料。不要把客户画像、行业常识或过去 AI 分析当成客户当前需求；除非资料明确记录，否则不要推荐产品、报价、交期、物流、样品、竞争策略或联系人。资料不足时直接说明“CRM 中未找到该信息”。"""

    return ask_llm(prompt)


# ==================== 官网内容抓取模块 ====================

class WebsiteContentParser(HTMLParser):
    """自定义 HTML 解析器，提取标题、meta description 和正文文本"""
    def __init__(self):
        super().__init__()
        self.title = ""
        self.description = ""
        self.text = []
        self.in_title = False
        self.in_body = False
        self.skip_tags = {'script', 'style', 'noscript', 'footer', 'header', 'nav', 'sidebar'}
        self.current_tag_stack = []

    def handle_starttag(self, tag, attrs):
        self.current_tag_stack.append(tag)
        if tag == 'title':
            self.in_title = True
        elif tag == 'body':
            self.in_body = True
        elif tag == 'meta' and self.in_body:
            attr_dict = dict(attrs)
            if attr_dict.get('name') == 'description' and 'content' in attr_dict:
                self.description = attr_dict['content']

    def handle_endtag(self, tag):
        if tag == 'title':
            self.in_title = False
        elif tag == 'body':
            self.in_body = False
        if self.current_tag_stack and self.current_tag_stack[-1] == tag:
            self.current_tag_stack.pop()

    def handle_data(self, data):
        data = data.strip()
        if not data:
            return

        # Check if we're inside any skipped tag
        for tag in self.current_tag_stack[-3:]:
            if tag in self.skip_tags:
                return

        if self.in_title:
            self.title += data
        elif self.in_body:
            self.text.append(data)

    def get_clean_text(self) -> str:
        """整合提取的所有文本"""
        parts = []
        if self.title:
            parts.append(self.title)
        if self.description:
            parts.append(self.description)
        if self.text:
            parts.append(' '.join(self.text))
        return ' '.join(parts).strip()


def _extract_website_facts(html: str, text: str, page_url: str) -> dict:
    """Extract deterministic, source-bound facts from a public page.

    This deliberately does not infer a person's identity from an email handle.
    It only returns values explicitly present in page metadata, JSON-LD, mailto,
    tel, LinkedIn links, or visible text.  The caller labels these as website
    facts so they can be reviewed before entering the CRM.
    """
    html = html or ''
    text = text or ''
    facts = {
        'name': '', 'description': '', 'emails': [], 'phones': [],
        'linkedin': [], 'contacts': [], 'source': '官网事实',
    }

    def unique(values, limit=8):
        result = []
        for value in values:
            value = str(value or '').strip()
            if value and value.casefold() not in {item.casefold() for item in result}:
                result.append(value)
            if len(result) >= limit:
                break
        return result

    title_match = re.search(r'(?is)<title[^>]*>(.*?)</title>', html)
    title = re.sub(r'<[^>]+>', ' ', title_match.group(1)) if title_match else ''
    title = re.sub(r'\s+', ' ', title).strip()

    meta_values = {}
    for match in re.finditer(
        r'''(?is)<meta\s+[^>]*(?:name|property)\s*=\s*["']([^"']+)["'][^>]*content\s*=\s*["']([^"']*)["'][^>]*>''',
        html,
    ):
        meta_values[match.group(1).casefold()] = re.sub(r'\s+', ' ', match.group(2)).strip()
    site_name = meta_values.get('og:site_name', '')
    description = meta_values.get('description') or meta_values.get('og:description', '')
    facts['description'] = description[:500]
    facts['title'] = title[:300]

    jsonld_values = []
    for match in re.finditer(r"""(?is)<script[^>]+type\s*=\s*["']application/ld\+json["'][^>]*>(.*?)</script>""", html):
        raw = match.group(1).strip()
        try:
            jsonld_values.append(json.loads(raw))
        except (TypeError, ValueError, json.JSONDecodeError):
            continue

    def walk(value):
        if isinstance(value, dict):
            yield value
            for child in value.values():
                yield from walk(child)
        elif isinstance(value, list):
            for child in value:
                yield from walk(child)

    organizations = []
    people = []
    for root in jsonld_values:
        for item in walk(root):
            item_type = item.get('@type', '')
            types = item_type if isinstance(item_type, list) else [item_type]
            types = {str(item_type).casefold() for item_type in types}
            if types & {'organization', 'corporation', 'localbusiness', 'store'}:
                organizations.append(item)
            if 'person' in types:
                people.append(item)

    organization = next((item for item in organizations if item.get('name')), None)
    facts['name'] = str((organization or {}).get('name') or site_name or '').strip()[:200]
    if not facts['name'] and title:
        title_parts = re.split(r'\s*[|·—–-]\s*', title)
        candidates = [part.strip() for part in title_parts if part.strip()]
        if candidates:
            facts['name'] = (candidates[-1] if len(candidates) > 1 else candidates[0])[:200]

    emails = re.findall(r'(?i)\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b', html + '\n' + text)
    phones = re.findall(r'(?<!\w)(?:\+?\d[\d .()/-]{6,}\d)(?!\w)', html + '\n' + text)
    linkedin = re.findall(r'(?i)https?://(?:[a-z]{2,3}\.)?linkedin\.com/[^\s"\'<>]+', html)
    facts['emails'] = unique(emails)
    facts['phones'] = unique(phones)
    facts['linkedin'] = unique(linkedin)

    def json_value(item, *keys):
        for key in keys:
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return ''

    for person in people[:6]:
        contact = {
            'name': json_value(person, 'name'),
            'title': json_value(person, 'jobTitle', 'roleName'),
            'email': json_value(person, 'email'),
            'phone': json_value(person, 'telephone'),
            'linkedin': '',
            'contact_type': 'person',
            'preferred_channel': 'email' if person.get('email') else '',
            'source': '官网事实（结构化数据）',
        }
        same_as = person.get('sameAs') or []
        same_as = same_as if isinstance(same_as, list) else [same_as]
        contact['linkedin'] = next((str(item) for item in same_as if 'linkedin.com/' in str(item).casefold()), '')
        if any(contact.get(key) for key in ('name', 'email', 'phone', 'linkedin')):
            facts['contacts'].append(contact)

    if organization:
        contact_point = organization.get('contactPoint') or []
        contact_point = contact_point if isinstance(contact_point, list) else [contact_point]
        for point in contact_point[:4]:
            if not isinstance(point, dict):
                continue
            contact = {
                'name': '公司公共邮箱',
                'title': json_value(point, 'contactType'),
                'email': json_value(point, 'email'),
                'phone': json_value(point, 'telephone'),
                'contact_type': 'company',
                'preferred_channel': 'email' if point.get('email') else 'phone' if point.get('telephone') else '',
                'source': '官网事实（结构化数据）',
            }
            if any(contact.get(key) for key in ('email', 'phone')):
                facts['contacts'].append(contact)

    return facts


def _browser_tools_content(url: str, timeout: int = 30):
    """Browser-tools fallback is not used for member-supplied URLs.

    The Skill drives an already-running Chrome and offers no way to hand it
    resolver rules, so that browser would resolve the name and follow redirects
    on its own — the rebinding and redirect windows the pinned client closes.
    Rather than leave an unpinnable second path, the fallback declines; a page
    the direct client could not read stays unread.  Production runs with this
    Skill disabled, so no working path is lost.

    Returns ``('', ...)`` so callers keep the ordinary "site could not be read"
    result instead of a policy refusal.
    """
    return '', {'attempted': False, 'error': '浏览器回退不用于成员填写的网址'}


def _mcp_response_message(response):
    """Read the JSON-RPC message from a JSON or Server-Sent Events response."""
    content_type = (response.headers.get('Content-Type') or '').casefold()
    if 'json' in content_type:
        try:
            payload = response.json()
            if isinstance(payload, dict):
                return payload
        except (TypeError, ValueError, json.JSONDecodeError):
            pass

    messages = []
    for line in (response.text or '').splitlines():
        line = line.strip()
        if not line.startswith('data:'):
            continue
        raw = line[5:].strip()
        if not raw or raw == '[DONE]':
            continue
        try:
            payload = json.loads(raw)
        except (TypeError, ValueError, json.JSONDecodeError):
            continue
        if isinstance(payload, dict):
            messages.append(payload)
    if messages:
        return messages[-1]
    raise RuntimeError('Exa MCP 未返回有效的 JSON-RPC 响应')


def _exa_mcp_call(tool_name: str, arguments: dict, timeout: int = 20):
    """Call one read-only Exa MCP tool through its streamable HTTP endpoint."""
    timeout_seconds = max(5, min(int(timeout), 60))
    base_headers = {
        'Accept': 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': EXA_MCP_PROTOCOL_VERSION,
        'User-Agent': 'Trade-OS Exa MCP client/1.0',
    }
    initialize_payload = {
        'jsonrpc': '2.0',
        'id': 1,
        'method': 'initialize',
        'params': {
            'protocolVersion': EXA_MCP_PROTOCOL_VERSION,
            'capabilities': {},
            'clientInfo': {'name': 'trade-os', 'version': '1.0'},
        },
    }

    with requests.Session() as client:
        initialize_response = client.post(
            EXA_MCP_URL,
            headers=base_headers,
            json=initialize_payload,
            timeout=budget_timeout(timeout_seconds),
        )
        initialize_response.raise_for_status()
        initialize_message = _mcp_response_message(initialize_response)
        if initialize_message.get('error'):
            raise RuntimeError(str(initialize_message['error'])[:240])

        session_id = initialize_response.headers.get('Mcp-Session-Id')
        if not session_id:
            raise RuntimeError('Exa MCP 未返回会话 ID')

        session_headers = dict(base_headers)
        session_headers['Mcp-Session-Id'] = session_id
        initialized_response = client.post(
            EXA_MCP_URL,
            headers=session_headers,
            json={'jsonrpc': '2.0', 'method': 'notifications/initialized'},
            timeout=budget_timeout(timeout_seconds),
        )
        initialized_response.raise_for_status()

        call_response = client.post(
            EXA_MCP_URL,
            headers=session_headers,
            json={
                'jsonrpc': '2.0',
                'id': 2,
                'method': 'tools/call',
                'params': {'name': tool_name, 'arguments': arguments},
            },
            timeout=budget_timeout(timeout_seconds),
        )
        call_response.raise_for_status()
        call_message = _mcp_response_message(call_response)

    if call_message.get('error'):
        raise RuntimeError(str(call_message['error'])[:240])
    result = call_message.get('result')
    if not isinstance(result, dict):
        raise RuntimeError('Exa MCP 返回了无法识别的工具结果')
    return result


def _mcp_text_content(result: dict) -> str:
    """Join text blocks returned by an MCP tool."""
    blocks = result.get('content') or []
    text_blocks = [
        str(block.get('text') or '').strip()
        for block in blocks
        if isinstance(block, dict) and block.get('type') == 'text' and block.get('text')
    ]
    return '\n\n'.join(text_blocks).strip()


def _parse_exa_search_results(text: str, limit: int):
    """Normalize Exa's text result blocks into the existing CRM result shape."""
    pattern = re.compile(
        r'(?ms)(?:^|\n)Title:\s*(?P<title>[^\n]+)\n'
        r'URL:\s*(?P<url>https?://[^\s]+)(?P<body>.*?)(?=\nTitle:\s|\Z)'
    )
    results = []
    for match in pattern.finditer(text or ''):
        link = match.group('url').strip().rstrip('.,);]')
        body = match.group('body')
        published_match = re.search(r'(?m)^Published:\s*(.+)$', body)
        highlights_match = re.search(
            r'(?ms)^Highlights:\s*(.*?)(?=\n(?:Author|Published|Title|URL):|\Z)',
            body,
        )
        snippet = highlights_match.group(1) if highlights_match else body
        snippet = re.sub(r'\s+', ' ', snippet).strip()[:800]
        results.append({
            'title': match.group('title').strip()[:240],
            'url': link[:1000],
            'snippet': snippet,
            'age': (published_match.group(1).strip() if published_match else '')[:80],
        })
        if len(results) >= limit:
            break

    if results:
        return results

    # Keep a usable source link if Exa changes its text labels in a future
    # response format. The raw text is still treated as a snippet only.
    urls = re.findall(r'''https?://[^\s)\]}>"']+''', text or '')
    for link in urls[:limit]:
        results.append({
            'title': 'Exa web search result',
            'url': link.rstrip('.,);]')[:1000],
            'snippet': re.sub(r'\s+', ' ', text or '').strip()[:800],
            'age': '',
        })
    return results


def _exa_query_with_filters(query: str, country: str = 'US', freshness: str = '') -> str:
    """Preserve the old country/freshness intent in Exa's natural-language query."""
    parts = [query.strip()]
    if country:
        parts.append(f'Prefer sources from {(country or "US").upper()}')
    if freshness:
        freshness_labels = {
            'pd': 'published within the past 24 hours',
            'pw': 'published within the past week',
            'pm': 'published within the past month',
            'py': 'published within the past year',
        }
        if freshness in freshness_labels:
            parts.append(freshness_labels[freshness])
        elif re.fullmatch(r'\d{4}-\d{2}-\d{2}to\d{4}-\d{2}-\d{2}', freshness):
            start, end = freshness.split('to', 1)
            parts.append(f'published between {start} and {end}')
        else:
            parts.append(f'published within {freshness}')
    return '; '.join(part for part in parts if part)


def exa_search(query: str, count: int = 5, country: str = 'US', freshness: str = ''):
    """Search public web sources through Exa MCP; return only public snippets."""
    if not query.strip():
        return [], {'enabled': False, 'provider': 'exa', 'tool': 'web_search_exa', 'error': '搜索词为空'}
    search_query = _exa_query_with_filters(query, country, freshness)
    result_limit = min(max(int(count), 1), 20)
    try:
        payload = _exa_mcp_call(
            'web_search_exa',
            {'query': search_query, 'numResults': result_limit},
            timeout=20,
        )
        raw_text = _mcp_text_content(payload)
        results = _parse_exa_search_results(raw_text, result_limit)
        return results, {
            'enabled': True,
            'ok': True,
            'provider': 'exa',
            'tool': 'web_search_exa',
            'query': search_query,
        }
    except Exception as exc:
        return [], {
            'enabled': True,
            'ok': False,
            'provider': 'exa',
            'tool': 'web_search_exa',
            'error': str(exc)[:240],
        }


def exa_fetch(url: str, max_characters: int = 5000, timeout: int = 20):
    """Read a known public webpage through Exa MCP."""
    target_url = str(url or '').strip()
    if not target_url:
        return '', {'enabled': False, 'provider': 'exa', 'tool': 'web_fetch_exa', 'error': 'URL 为空'}
    try:
        payload = _exa_mcp_call(
            'web_fetch_exa',
            {
                'urls': [target_url],
                'maxCharacters': min(max(int(max_characters), 1), 10000),
            },
            timeout=timeout,
        )
        content = _mcp_text_content(payload)[:max(1, int(max_characters))]
        return content, {
            'enabled': True,
            'ok': bool(content),
            'provider': 'exa',
            'tool': 'web_fetch_exa',
        }
    except Exception as exc:
        return '', {
            'enabled': True,
            'ok': False,
            'provider': 'exa',
            'tool': 'web_fetch_exa',
            'error': str(exc)[:240],
        }


def fetch_website_content(url: str, timeout: int = 15, return_meta: bool = False, deep: bool = False):
    """
    抓取网页并提取纯文本内容
    - 自动添加 https:// 前缀（如果缺少协议）
    - 使用 HTMLParser 提取标题、meta description 和正文
    - 返回限制在 5000 字符以内
    - 出错返回空字符串，不抛出异常
    """
    # 自动补全协议
    if not url.startswith(('http://', 'https://')):
        url = 'https://' + url.lstrip('/')

    meta = {
        'ok': False, 'http_status': None, 'error_code': '', 'error_message': '',
        'pages_read': [], 'read_method': 'direct', 'website_facts': {},
        'browser_tools_attempted': False, 'exa_attempted': False, 'exa_used': False,
    }

    def finish(content):
        return (content, meta) if return_meta else content

    # Every exit path below (direct, redirect, About-page crawl, browser and
    # Exa fallbacks) talks to the same host, so validate it once up front and
    # return a normal empty result instead of raising: callers already treat
    # an empty read as "网站无法读取".
    blocked_reason = _public_url_error(url)
    if blocked_reason:
        meta.update(error_code='blocked_url', error_message=blocked_reason)
        return finish('')

    def read_page(target_url):
        blocked = _public_url_error(target_url)
        if blocked:
            meta.update(error_code='blocked_url', error_message=blocked)
            raise urllib.error.URLError(f'blocked_url: {blocked}')
        # ``_open_pinned`` checks the address and connects to it while keeping
        # the real hostname for Host and TLS; the check is repeated here so a
        # blocked page is reported without opening a connection first.
        request_headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Upgrade-Insecure-Requests': '1',
        }
        try:
            with _open_pinned(target_url, budget_timeout(timeout),
                              request_headers) as response:
                html = response.read().decode('utf-8', errors='replace')
                status = getattr(response, 'status', None)
        except urllib.error.HTTPError as exc:
            if exc.code not in (403, 429):
                raise
            try:
                html = _read_with_web_reader(target_url, timeout)
                status = 200
                meta['read_method'] = 'web_reader_fallback'
            except requests.RequestException:
                raise exc
        except urllib.error.URLError as exc:
            reason = str(getattr(exc, 'reason', '') or exc).lower()
            if 'certificate_verify_failed' not in reason:
                raise
            # Windows curl uses Schannel, the same system trust mechanism used
            # by Edge and Chrome. It remains certificate-verified and can build
            # chains that Python's OpenSSL cannot complete. It receives the
            # already-pinned address and does not follow redirects, so a hop
            # can never reach an address this guard did not check.
            html = _read_with_windows_curl(target_url, timeout)
            status = None
        if meta['read_method'] == 'web_reader_fallback':
            return html.strip(), '', status
        parser = WebsiteContentParser()
        parser.feed(html)
        return parser.get_clean_text(), html, status

    def browser_fallback():
        browser_text, browser_meta = _browser_tools_content(url, timeout=max(timeout, 20))
        meta['browser_tools_attempted'] = bool(browser_meta.get('attempted'))
        if browser_text:
            final_url = browser_meta.get('url') or url
            meta.update(ok=True, read_method='browser-tools', pages_read=[final_url], website_facts=_extract_website_facts('', browser_text, final_url))
            return browser_text
        return ''

    def exa_fallback():
        exa_text, exa_meta = exa_fetch(url, max_characters=5000, timeout=max(timeout, 20))
        meta['exa_attempted'] = True
        if exa_text:
            meta.update(
                ok=True,
                read_method='web_fetch_exa',
                pages_read=[url],
                website_facts=_extract_website_facts('', exa_text, url),
                exa_used=True,
            )
            return exa_text
        meta['exa_error'] = exa_meta.get('error', 'Exa MCP 未提取到正文')
        return ''

    def external_fallback():
        browser_text = browser_fallback()
        return browser_text or exa_fallback()

    try:
        try:
            clean_text, html_content, status = read_page(url)
        except urllib.error.URLError as original_error:
            # 有些小型官网只给 www 子域名配置了有效证书。识别时安全地
            # 尝试同域名的 www 版本与 HTTP 版本，避免首页因证书配置问题直接失败。
            parsed_url = urlparse(url)
            host = parsed_url.netloc
            fallback_urls = []
            if host and not host.lower().startswith('www.'):
                fallback_urls.append(parsed_url._replace(netloc='www.' + host).geturl())
            if parsed_url.scheme == 'https':
                fallback_urls.append(parsed_url._replace(scheme='http').geturl())
            fallback_success = None
            for fallback_url in fallback_urls:
                try:
                    fallback_success = (*read_page(fallback_url), fallback_url)
                    break
                except Exception:
                    continue
            if not fallback_success:
                raise original_error
            clean_text, html_content, status, url = fallback_success
        meta['http_status'] = status
        meta['pages_read'].append(url)
        if not clean_text:
            browser_text = external_fallback()
            if browser_text:
                return finish(browser_text)
            meta.update(error_code='empty_content', error_message='网站可以打开，但没有读取到有效正文')
            return finish('')

        # 公司介绍往往不在首页。智能识别时只读取同域名下最多两个 About / Company 类页面。
        extra_texts = []
        extra_html = []
        if deep:
            base_host = urlparse(url).netloc.lower().replace('www.', '')
            hrefs = re.findall(r'''(?is)<a[^>]+href\s*=\s*["']([^"'#?]+)["']''', html_content)
            about_words = ('about', 'about-us', 'aboutus', 'company', 'who-we-are', 'our-story', 'profile', 'corporate', '关于', '公司')
            candidates = []
            for href in hrefs:
                target = urljoin(url, href.strip())
                parsed = urlparse(target)
                host = parsed.netloc.lower().replace('www.', '')
                path = (parsed.path or '').lower()
                if host != base_host or not any(word in path for word in about_words):
                    continue
                if target not in candidates:
                    candidates.append(target)
            for target in candidates[:2]:
                try:
                    page_text, page_html, _ = read_page(target)
                    if page_text:
                        extra_texts.append(page_text[:2200])
                        if page_html:
                            extra_html.append(page_html)
                        meta['pages_read'].append(target)
                except Exception:
                    continue

        combined_text = '\n\n'.join([clean_text[:2600]] + extra_texts)[:5000]
        meta['website_facts'] = _extract_website_facts(html_content + ''.join(extra_html), combined_text, url)
        if deep and len(combined_text.strip()) < 180:
            browser_text = external_fallback()
            if browser_text:
                return finish(browser_text)
        meta['ok'] = True
        return finish(combined_text)

    except urllib.error.HTTPError as exc:
        browser_text = external_fallback()
        if browser_text:
            return finish(browser_text)
        meta.update(http_status=exc.code, error_code='http_error', error_message=f'网站返回 HTTP {exc.code}')
        return finish('')
    except urllib.error.URLError as exc:
        browser_text = external_fallback()
        if browser_text:
            return finish(browser_text)
        reason = str(getattr(exc, 'reason', '') or exc)
        if 'timed out' in reason.lower():
            meta.update(error_code='timeout', error_message='连接网站超时')
        else:
            meta.update(error_code='unreachable', error_message=f'网站无法连接：{reason[:120]}')
        return finish('')
    except TimeoutError:
        browser_text = external_fallback()
        if browser_text:
            return finish(browser_text)
        meta.update(error_code='timeout', error_message='连接网站超时')
        return finish('')
    except Exception as exc:
        browser_text = external_fallback()
        if browser_text:
            return finish(browser_text)
        meta.update(error_code='unknown', error_message=f'读取网站失败：{str(exc)[:120]}')
        return finish('')
