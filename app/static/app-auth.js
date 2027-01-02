// @ts-check
// ========== AUTH ==========
function invitationTokenFromLocation() {
  var match = /^\/invite\/([^/]+)\/?$/.exec(window.location.pathname || '');
  return match ? decodeURIComponent(match[1]) : '';
}

// 启动时的会话探测：服务重启、Cloudflare 502/52x、网络瞬断都只是“暂时没答复”，
// 不能当成“你被登出了”，否则刷新一下就掉到账号界面。只有真正的答复才决定去留：
// 200（logged_in / logged_in:false）或明确的 401。
var _loginCheckInFlight = null;
var _loginRetryTimer = null;
var LOGIN_RETRY_DELAYS = [800, 1600];
var LOGIN_RETRY_INTERVAL = 5000;

function isLoginProbeRetryable(error) {
  if (!error) return false;
  if (isApiNetworkError(error) || error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  if (error.name === 'SyntaxError') return true;   // 代理返回的 HTML 错误页
  return isTransientApiStatus(error.status);
}

async function fetchSessionProbe() {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var timeout = setTimeout(function() { if (controller) controller.abort(); }, 8000);
  try {
    var response = await fetch('/api/auth/me', {
      credentials: 'include', cache: 'no-store', signal: controller ? controller.signal : undefined
    });
    if (response.status === 401) return { loggedOut: true };
    if (!response.ok) {
      var httpError = new Error('HTTP ' + response.status);
      httpError.status = response.status;
      throw httpError;
    }
    return { data: await response.json() };
  } finally {
    clearTimeout(timeout);
  }
}

function scheduleLoginReconnectRetry() {
  clearTimeout(_loginRetryTimer);
  _loginRetryTimer = setTimeout(function() {
    _loginRetryTimer = null;
    checkLogin();
  }, LOGIN_RETRY_INTERVAL);
}

// 服务还没回来：停在重连状态，给一个可点的「重试」，但不进账号界面，也不把
// #appLayout 藏掉。之后每次自动重试成功就原地进入用户原来打开的地址。
function stayDisconnectedWhileLogin() {
  var overlay = document.getElementById('loginOverlay');
  if (overlay) overlay.style.display = 'none';
  setConnectionStatus('offline', '服务暂时不可用，正在重连…', function() {
    clearTimeout(_loginRetryTimer);
    _loginRetryTimer = null;
    checkLogin();
  });
  scheduleLoginReconnectRetry();
}

// 服务确实答复了：把重连提示条（带着「重试」按钮的那个）收起来。它不会自己
// 超时消失，所以每条成功路径都必须走这里。
function leaveLoginReconnect() {
  clearTimeout(_loginRetryTimer);
  _loginRetryTimer = null;
  _networkFailureCount = 0;
  if (_connectionState === 'offline') setConnectionStatus('restored');
  else setConnectionStatus('online');
}

async function checkLogin() {
  var invitationToken = invitationTokenFromLocation();
  if (invitationToken) {
    showInvitationAcceptance(invitationToken);
    return;
  }
  if (_loginCheckInFlight) return _loginCheckInFlight;
  _loginCheckInFlight = (async function() {
    for (var attempt = 0; ; attempt++) {
      try {
        var probe = await fetchSessionProbe();
        // 拿到真正的答复就走人：重连提示条不能留在屏幕上。
        leaveLoginReconnect();
        if (probe.loggedOut) { showLogin(); return; }
        var data = probe.data || {};
        // An address that names a personal page is a request for that page, even on
        // the office LAN where visitors normally land on the shared weekly board.
        var bootRoute = appRouteFromLocation();
        var wantsPersonalPage = !!bootRoute.page && bootRoute.page !== 'overview';
        if (data.logged_in && data.user && wantsPersonalPage) {
          _sessionExpiryHandled = false;
          _loginReturnUrl = '';
          currentUser = data.user;
          showApp();
          return;
        }
        if (data.weekly_viewer || data.internal_viewer) {
          _sessionExpiryHandled = false;
          _loginReturnUrl = '';
          enterOverview();
          return;
        }
        if (data.logged_in && data.user) {
          _sessionExpiryHandled = false;
          _loginReturnUrl = '';
          currentUser = data.user;
          showApp();
          return;
        }
        // 服务答复“没有登录”：这是正常的未登录，不是故障。
        showLogin();
        return;
      } catch (error) {
        // 只有“暂时不可用”才重试；别把正常的未登录答复也拖进重试。
        if (!isLoginProbeRetryable(error)) { showLogin(); return; }
        var overlay = document.getElementById('loginOverlay');
        if (overlay) overlay.style.display = 'none';
        if (attempt < LOGIN_RETRY_DELAYS.length) {
          setConnectionStatus('offline', '正在重连…');
          await waitForApiRetry(LOGIN_RETRY_DELAYS[attempt]);
          continue;
        }
        stayDisconnectedWhileLogin();
        return;
      }
    }
  })();
  try { await _loginCheckInFlight; } finally { _loginCheckInFlight = null; }
}

async function showInvitationAcceptance(token) {
  var overlay = document.getElementById('invitationOverlay');
  var form = document.getElementById('invitationForm');
  var desc = document.getElementById('invitationDesc');
  var errorEl = document.getElementById('invitationError');
  var loginOverlay = document.getElementById('loginOverlay');
  if (loginOverlay) loginOverlay.style.display = 'none';
  if (overlay) { overlay.hidden = false; overlay.style.display = 'flex'; }
  if (form) form.hidden = true;
  if (errorEl) errorEl.textContent = '';
  if (desc) desc.textContent = '正在验证邀请链接…';
  try {
    var response = await fetch('/api/invitations/' + encodeURIComponent(token), {cache: 'no-store'});
    var data = await response.json();
    if (!response.ok || !data.valid) throw new Error((data && data.error) || '邀请链接无效');
    if (desc) desc.textContent = '请设置姓名与密码。';
    if (form) {
      form.hidden = false;
      form.dataset.token = token;
      var nameInput = document.getElementById('invitationName');
      if (nameInput) nameInput.focus();
    }
  } catch (error) {
    if (desc) desc.textContent = '这个邀请链接无法使用';
    if (errorEl) errorEl.textContent = error.message || '邀请链接无效、已过期或已被使用';
  }
}

function returnToStandardLogin() {
  // An invite can be opened accidentally in an already-used browser.  It must
  // never become a dead end for an existing member or administrator.
  window.history.replaceState({}, '', '/');
  var overlay = document.getElementById('invitationOverlay');
  if (overlay) { overlay.hidden = true; overlay.style.display = 'none'; }
  checkLogin();
}

document.getElementById('invitationForm').addEventListener('submit', async function(event) {
  event.preventDefault();
  var form = event.currentTarget;
  var errorEl = document.getElementById('invitationError');
  var name = document.getElementById('invitationName').value.trim();
  var password = document.getElementById('invitationPassword').value;
  var passwordConfirm = document.getElementById('invitationPasswordConfirm').value;
  if (password !== passwordConfirm) {
    if (errorEl) errorEl.textContent = '两次输入的密码不一致';
    return;
  }
  if (!/^\d{6}$/.test(password)) {
    if (errorEl) errorEl.textContent = '请输入 6 位数字密码';
    return;
  }
  try {
    var data = await api('/api/invitations/' + encodeURIComponent(form.dataset.token || '') + '/accept', {
      method: 'POST', body: JSON.stringify({name: name, password: password})
    });
    if (!data || !data.success) throw new Error('账号创建失败');
    currentUser = data.user;
    window.history.replaceState({}, '', '/');
    document.getElementById('invitationOverlay').style.display = 'none';
    showApp();
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || '暂时无法创建账号，请稍后重试';
  }
});

function switchCustomerCompose(mode) {
  var composer = document.getElementById('followCompose');
  if (!composer) return;
  composer.querySelectorAll('[data-compose-mode]').forEach(function(button) {
    var active = button.dataset.composeMode === mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  composer.querySelectorAll('[data-compose-panel]').forEach(function(panel) {
    panel.hidden = panel.dataset.composePanel !== mode;
  });
}

// Account selection and access gate — 01B V3.
// Left: a 9x9 dot canvas that redraws itself as the chosen letter. Right: the
// account rows and, once one is picked, the access-code gate. Nothing here
// decides identity or permissions; it only drives the real /api/auth flow.
var _entryLaunch = { field: null, entered: false, busy: false, users: [], requiresPin: false };
var _loginArt = null;   // dot-matrix state; built lazily by loginDots().

function entryOverlayEl() { return document.getElementById('loginOverlay'); }
function entryFieldEls() { return Array.prototype.slice.call(document.querySelectorAll('#loginOverlay .entry-field')); }

/** @param {Element} field @returns {boolean} */
function entryIsVisible(field) {
  return field.style.display !== 'none' && !field.hidden;
}

function entryUserFields() {
  return entryFieldEls().filter(function(field) {
    return field.hasAttribute('data-user-id') && entryIsVisible(field);
  });
}

function entryVisibleFields() {
  return entryFieldEls().filter(entryIsVisible);
}

/** @param {Element} field */
function entrySelect(field) {
  entryVisibleFields().forEach(function(item) {
    item.setAttribute('aria-current', item === field ? 'true' : 'false');
    item.tabIndex = item === field ? 0 : -1;
  });
  if (_entryLaunch.entered) return;
  // The shared weekly board is not an account: it keeps whatever letter is up.
  if (!field.hasAttribute('data-user-id')) return;
  var glyph = loginGlyphForField(field);
  // Only a change of letter redraws it; moving between accounts that share an
  // initial must not restart the animation on every pointer event.
  if (!_loginArt || _loginArt.target !== glyph) loginDotsMorph(glyph);
}

/** @param {Element} field */
function entryUserForField(field) {
  var userId = field && field.dataset ? field.dataset.userId : '';
  if (!userId) return null;
  return _entryLaunch.users.find(function(item) {
    return String(item.id) === String(userId);
  }) || null;
}

/** @param {any} user */
function entryAccountInitial(user) {
  var source = String((user && (user.name || user.label || user.id)) || '').trim();
  var first = Array.from(source)[0] || '';
  return first.toUpperCase();
}

/* ---------- dot matrix ----------
   A 9x9 field of beads plus one orange bead. Each account morphs the field into
   the first letter of its own name, so selecting a row always shows that
   account's initial instead of whatever sat at that row number. The orange
   bead rests on the letter's last stroke. Unknown initials (CJK names, digits)
   fall back to the brand mark; the same mark confirms a successful sign-in.
   Pointers push the beads aside for a moment and every keystroke rings out
   from the centre. When the OS asks for reduced motion the field settles into
   its final state with no animation at all. */
var LOGIN_GLYPH_THRESHOLD = 0.92;
/** @type {Record<string, number[][][]>} */
var LOGIN_GLYPH_STROKES = {
  A: [[[0, 8], [4, 0], [8, 8]], [[1.7, 4.8], [6.3, 4.8]]],
  B: [[[1, 8], [1, 0], [5.8, 0], [7.4, 1.4], [7.4, 2.9], [5.8, 4.2], [1, 4.2]], [[5.8, 4.2], [7.8, 5.4], [7.8, 6.8], [6, 8], [1, 8]]],
  C: [[[7.4, 1.5], [5.5, 0], [2.8, 0], [1, 1.4], [0.4, 4], [1, 6.6], [2.8, 8], [5.5, 8], [7.4, 6.5]]],
  D: [[[1, 0], [1, 8], [4.8, 8], [7.4, 6.3], [8, 4], [7.4, 1.7], [4.8, 0], [1, 0]]],
  E: [[[7.5, 0], [1, 0], [1, 8], [7.5, 8]], [[1, 4], [6.2, 4]]],
  F: [[[7.5, 0], [1, 0], [1, 8]], [[1, 4], [6.2, 4]]],
  G: [[[7.4, 1.5], [5.5, 0], [2.8, 0], [1, 1.4], [0.4, 4], [1, 6.6], [2.8, 8], [5.5, 8], [7.4, 6.6], [7.8, 4.8], [4.4, 4.8]]],
  H: [[[1, 0], [1, 8]], [[7, 0], [7, 8]], [[1, 4], [7, 4]]],
  I: [[[1, 0], [7, 0]], [[4, 0], [4, 8]], [[1, 8], [7, 8]]],
  J: [[[3.5, 0], [7.2, 0]], [[6, 0], [6, 6], [4.6, 7.7], [3, 8], [1.4, 7.6], [0.8, 6.2]]],
  K: [[[1, 0], [1, 8]], [[7.4, 0], [1, 4.4]], [[3.1, 3.2], [7.8, 8]]],
  L: [[[1, 0], [1, 8], [7.5, 8]]],
  M: [[[0.8, 8], [0.8, 0], [4, 4.8], [7.2, 0], [7.2, 8]]],
  N: [[[1, 8], [1, 0], [7, 8], [7, 0]]],
  O: [[[4, 0], [5.8, 0.6], [7.4, 2], [8, 4], [7.4, 6], [5.8, 7.4], [4, 8], [2.2, 7.4], [0.6, 6], [0, 4], [0.6, 2], [2.2, 0.6], [4, 0]]],
  P: [[[1, 8], [1, 0], [5.8, 0], [7.4, 1.4], [7.4, 3], [5.8, 4.4], [1, 4.4]]],
  Q: [[[4, 0], [5.8, 0.6], [7.4, 2], [8, 4], [7.4, 6], [5.8, 7.4], [4, 8], [2.2, 7.4], [0.6, 6], [0, 4], [0.6, 2], [2.2, 0.6], [4, 0]], [[5, 5], [8, 8]]],
  R: [[[1, 8], [1, 0], [5.8, 0], [7.4, 1.4], [7.4, 3], [5.8, 4.4], [1, 4.4]], [[4.2, 4.4], [8, 8]]],
  S: [[[7.4, 1.4], [5.8, 0], [2.8, 0], [1.2, 1.4], [1.2, 2.8], [2.8, 3.9], [5.4, 4.2], [7.2, 5.3], [7.2, 6.8], [5.6, 8], [2.8, 8], [1, 6.6]]],
  T: [[[0.5, 0], [7.5, 0]], [[4, 0], [4, 8]]],
  U: [[[1, 0], [1, 5.6], [1.8, 7.2], [3.2, 8], [4.8, 8], [6.2, 7.2], [7, 5.6], [7, 0]]],
  V: [[[0.5, 0], [4, 8], [7.5, 0]]],
  W: [[[0.2, 0], [2.1, 8], [4, 2.8], [5.9, 8], [7.8, 0]]],
  X: [[[0.8, 0], [7.2, 8]], [[7.2, 0], [0.8, 8]]],
  Y: [[[0.8, 0], [4, 4.4], [7.2, 0]], [[4, 4.4], [4, 8]]],
  Z: [[[0.8, 0], [7.2, 0], [0.8, 8], [7.2, 8]]]
};
var LOGIN_GLYPH_MARK = loginGlyphFromRows([
  '.........', '........#', '.......##', '......##.', '#....##..', '##..##...', '.####....', '..##.....', '.........'
]);
/** @type {Record<string, { rows: string[], active: number[] }>} */
var _loginGlyphCache = {};

function loginSegmentDistance(/** @type {number} */ px, /** @type {number} */ py, /** @type {number[]} */ a, /** @type {number[]} */ b) {
  var dx = b[0] - a[0];
  var dy = b[1] - a[1];
  var len = dx * dx + dy * dy;
  var t = len ? ((px - a[0]) * dx + (py - a[1]) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

/** @param {number[][][]} strokes */
function loginGlyphRaster(strokes) {
  var rows = [];
  for (var y = 0; y < 9; y++) {
    var row = '';
    for (var x = 0; x < 9; x++) {
      var on = false;
      for (var s = 0; s < strokes.length && !on; s++) {
        var points = strokes[s];
        for (var i = 0; i < points.length - 1; i++) {
          if (loginSegmentDistance(x, y, points[i], points[i + 1]) <= LOGIN_GLYPH_THRESHOLD) { on = true; break; }
        }
      }
      row += on ? '#' : '.';
    }
    rows.push(row);
  }
  return loginGlyphFromRows(rows);
}

/** @param {string[]} rows */
function loginGlyphFromRows(rows) {
  // Orange bead goes on the final stroke: the lowest row's rightmost bead.
  var active = [8, 0];
  for (var y = rows.length - 1; y >= 0; y--) {
    var x = rows[y].lastIndexOf('#');
    if (x >= 0) { active = [x, y]; break; }
  }
  return { rows: rows, active: active };
}

/** @param {string} initial */
function loginGlyphForInitial(initial) {
  if (!initial || !LOGIN_GLYPH_STROKES[initial]) return LOGIN_GLYPH_MARK;
  if (!_loginGlyphCache[initial]) _loginGlyphCache[initial] = loginGlyphRaster(LOGIN_GLYPH_STROKES[initial]);
  return _loginGlyphCache[initial];
}

/** @param {any} user */
function loginGlyphForUser(user) {
  return loginGlyphForInitial(entryAccountInitial(user));
}

/** @param {Element} field */
function loginGlyphForField(field) {
  return loginGlyphForUser(entryUserForField(field));
}
var LOGIN_RADII = [2.85, 3.15, 3.5, 4, 4.5, 5.1, 5.7, 5.9, 7.6];

function loginDots() {
  if (_loginArt) return _loginArt;
  var canvas = document.getElementById('loginDots');
  var art = canvas && canvas.parentElement;
  if (!canvas || !art || !canvas.getContext) return null;
  var ctx = canvas.getContext('2d');
  if (!ctx) return null;
  var state = {
    canvas: canvas,
    art: art,
    ctx: ctx,
    motion: window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null,
    beads: [],
    orange: { X: 0, Y: 0, r: 0, sx: 0, sy: 0, sr: 0, tx: 0, ty: 0, tr: 0, t: 0 },
    target: /** @type {null | { rows: string[], active: number[] }} */ (null),
    start: 0,
    frame: 0,
    pulse: -1e5,
    pulses: [],
    px: -1000,
    py: 0,
    moved: 0,
    invalid: -10000,
    bound: false
  };
  for (var y = 0; y < 9; y++) {
    for (var x = 0; x < 9; x++) {
      var u = 64 + (x - 4) * 10;
      var v = 64 + (y - 4) * 10;
      state.beads.push({
        x: x, y: y, a: x % 2 === 0 && y % 2 === 0,
        X: u, Y: v, r: 0, tx: u, ty: v, tr: 0,
        sx: u, sy: v, sr: 0, t: 0, on: false
      });
    }
  }
  _loginArt = state;
  loginDotsBind(state);
  return state;
}

function loginDotsBind(state) {
  if (state.bound) return;
  state.bound = true;
  if (window.ResizeObserver) {
    var observer = new ResizeObserver(function() { loginDotsSize(state); });
    observer.observe(state.art);
  } else {
    window.addEventListener('resize', function() { loginDotsSize(state); });
  }
  state.art.addEventListener('pointermove', function(event) {
    var box = state.art.getBoundingClientRect();
    if (!box.width || !box.height) return;
    state.px = (event.clientX - box.left) * 128 / box.width;
    state.py = (event.clientY - box.top) * 128 / box.height;
    state.moved = performance.now();
    loginDotsWake(state);
  });
}

function loginDotsSize(state) {
  var dpr = Math.max(2, window.devicePixelRatio || 1);
  var side = Math.ceil(state.art.clientWidth * dpr);
  if (!side) return;
  if (state.canvas.width !== side || state.canvas.height !== side) {
    state.canvas.width = state.canvas.height = side;
  }
  loginDotsWake(state);
}

function loginDotsWake(state) {
  if (!state.frame) state.frame = window.requestAnimationFrame(function(t) { loginDotsDraw(state, t); });
}

function loginDotsReset(dot, x, y, r, t) {
  dot.sx = dot.X;
  dot.sy = dot.Y;
  dot.sr = dot.r;
  dot.tx = x;
  dot.ty = y;
  dot.tr = r;
  dot.t = t;
}

// Glyph to draw, or null for the resting arrangement of concentric dots.
/** @param {{ rows: string[], active: number[] } | null} glyph */
function loginDotsMorph(glyph) {
  var state = loginDots();
  if (!state) return;
  loginDotsSize(state);
  state.target = glyph;
  var t = performance.now();
  var rows = glyph ? glyph.rows : null;
  var rest = !rows;
  var active = glyph ? glyph.active : [8, 0];
  for (var i = 0; i < state.beads.length; i++) {
    var dot = state.beads[i];
    var x = dot.x;
    var y = dot.y;
    var u = 64 + (x - 4) * 10;
    var v = 64 + (y - 4) * 10;
    var high = !rest && x === active[0] && y === active[1];
    var on = !rest && rows[y] && rows[y][x] === '#';
    var X = rest ? 64 + (x - 4) * 9 : u;
    var Y = rest ? 64 + (y - 4) * 9 : v;
    var R = rest ? (dot.a ? LOGIN_RADII[(x + 8 - y) / 2] * 1.2 : 0) : (on ? 4.35 : 0.74);
    loginDotsReset(dot, X, Y, high ? 0 : R, t + 9 * (8 - y + x * .55));
    dot.on = rest || on;
  }
  loginDotsReset(state.orange, rest ? 100 : 64 + (active[0] - 4) * 10, rest ? 28 : 64 + (active[1] - 4) * 10, rest ? 9.12 : 4.85, t);
  state.start = t;
  loginDotsWake(state);
}

function loginDotsPulse() {
  var state = loginDots();
  if (!state) return;
  state.pulse = performance.now();
  state.pulses = state.pulses.filter(function(q) { return state.pulse - q < 430; });
  state.pulses.push(state.pulse);
  loginDotsWake(state);
}

function loginDotsInvalid() {
  var state = loginDots();
  if (!state) return;
  state.invalid = performance.now();
  loginDotsWake(state);
}

function loginDotsTween(dot, t, duration, reduced) {
  var k = reduced ? 1 : Math.min(1, Math.max(0, (t - dot.t) / duration));
  var s = 1 - Math.pow(1 - k, 4) * (1 + 4 * k);
  dot.X = dot.sx + (dot.tx - dot.sx) * s;
  dot.Y = dot.sy + (dot.ty - dot.sy) * s;
  dot.r = dot.sr + (dot.tr - dot.sr) * (s - .075 * Math.sin(2 * Math.PI * s));
  return s;
}

function loginDotsDraw(state, t) {
  state.frame = 0;
  var canvas = state.canvas;
  var ctx = state.ctx;
  if (!canvas.width) { loginDotsSize(state); return; }
  var reduced = !!(state.motion && state.motion.matches);
  var pi = Math.PI;
  var scale = canvas.width / 230.4;
  ctx.setTransform(scale, 0, 0, scale, canvas.width * 2 / 9, canvas.width * 2 / 9);
  ctx.clearRect(-52, -52, 232, 232);
  var tm = reduced ? 10000 : t - state.start;
  var sw = tm / 5 - 20;
  var wave = reduced ? 2 : (t - state.pulse) / 470;
  var bad = reduced ? 2 : (t - state.invalid) / 380;
  var spread = Math.min(1, Math.max(0, tm / 480));
  function dot(x, y, r, color) {
    if (r < .025) return;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * pi);
    ctx.fill();
  }
  // Surrounding dust: a soft halo that fades out with distance.
  for (var j = -11; j <= 11; j++) {
    for (var i = -11; i <= 11; i++) {
      var edge = Math.max(Math.abs(i), Math.abs(j));
      if (edge < 5) continue;
      var d = Math.hypot(i, j);
      var fade = Math.min(1, Math.max(0, 1 - (d - 5) / 6));
      if (!fade) continue;
      var spark = Math.exp(-Math.pow(tm / 65 - d, 2) / 2.8);
      var wakeup = reduced ? 0 : Math.min(1, Math.max(0, 1 - (t - state.moved) / 530)) *
        Math.exp(-Math.pow(Math.hypot(64 + i * 10 - state.px, 64 + j * 10 - state.py) / 16, 2));
      var size = (.46 + .17 * fade + .36 * spark + .52 * wakeup) * Math.min(1, Math.max(0, spread * 2 - d / 11 + .05));
      dot(64 + i * 10, 64 + j * 10, size, 'rgba(23,23,23,' + fade * (.22 + .21 * spark + .26 * wakeup) + ')');
    }
  }
  for (var b = 0; b < state.beads.length; b++) {
    var bead = state.beads[b];
    var k = loginDotsTween(bead, t, 355, reduced);
    var x = bead.X;
    var y = bead.Y;
    var r = bead.r;
    if (r < .02) continue;
    var dist = Math.hypot(x - state.px, y - state.py);
    var hover = reduced ? 0 : Math.exp(-dist * dist / 240) * Math.min(1, Math.max(0, 1 - (t - state.moved) / 580));
    var rip = 0;
    if (!reduced) {
      for (var q = 0; q < state.pulses.length; q++) {
        var age = (t - state.pulses[q]) / 430;
        if (age < 1) rip += Math.exp(-Math.pow(Math.hypot(x - 64, y - 64) - age * 70, 2) / 86) * (1 - age);
      }
    }
    // Fast typing stacks several rings; cap the sum so the field ripples
    // instead of ballooning into one blob.
    rip = Math.min(rip, 2);
    var crest = Math.exp(-Math.pow((x + 128 - y) * .5 - sw, 2) / 125);
    var lift = Math.sin(k * pi) * 1.1;
    x += (x - state.px) * hover * .16 + lift * (bead.y - 4) / 3;
    y += (y - state.py) * hover * .16 - lift * (bead.x - 4) / 3;
    r *= 1 + .10 * hover + .144 * rip + .055 * crest;
    var color = (!bead.on && r < 1.3) ? '#c6c6c6' : '#161616';
    if (bad < 1 && Math.abs(bead.x + bead.y - 8) < 1) color = '#f45120';
    dot(x, y, r, color);
  }
  var s = loginDotsTween(state.orange, t, 430, reduced);
  var arc = Math.sin(s * pi);
  var ox = state.orange.X + arc * 5;
  var oy = state.orange.Y - arc * 8;
  var power = reduced ? 0 : Math.max(arc, wave < 1 ? Math.sin(wave * pi) : 0);
  if (power > .02) {
    var glow = ctx.createRadialGradient(ox, oy, 0, ox, oy, 17);
    glow.addColorStop(0, 'rgba(255,103,35,' + (.24 * power) + ')');
    glow.addColorStop(1, 'rgba(255,90,20,0)');
    dot(ox, oy, 17, glow);
  }
  dot(ox, oy, state.orange.r * (1 + power * .14), '#f45120');
  if (!reduced && (tm < 830 || wave < 1.1 || t - state.moved < 650 || bad < 1.1)) loginDotsWake(state);
}

/* ---------- gate ----------
   The six-line strip is the visual layer; the real input sits on top of it and
   stays focusable. A password account swaps the strip for a plain underlined
   field of any length, so long passwords remain typeable. */
function loginPinEl() { return /** @type {HTMLInputElement} */ (document.getElementById('loginPin')); }

function loginGateMode() {
  var form = document.getElementById('loginPinForm');
  return form && form.dataset.mode ? form.dataset.mode : 'login';
}

function loginGateRender() {
  var input = loginPinEl();
  if (!input) return;
  var panel = document.getElementById('loginCodePanel');
  var mode = loginGateMode();
  // Signing in with a code and creating one both use the six-line strip and
  // submit as soon as six digits land; only a password needs the button.
  var digitMode = mode !== 'password';
  var value = input.value;
  // Codes — signing in or creating one — are six digits; passwords keep any text.
  if (mode !== 'password') input.value = value.replace(/\D/g, '').slice(0, 6);
  var length = input.value.length;
  if (panel) {
    Array.prototype.forEach.call(panel.querySelectorAll('i'), function(cell, index) {
      cell.className = index < length ? 'full' : (index === length ? 'next' : '');
    });
  }
  if (length) {
    loginDotsPulse();
    var errorEl = document.getElementById('loginError');
    if (errorEl && errorEl.textContent) errorEl.textContent = '';
  }
  var submit = document.getElementById('loginPinSubmit');
  // PIN and setup codes submit as soon as six digits land; passwords wait for Enter.
  if (submit) submit.hidden = digitMode;
  if (digitMode && length === 6 && !_entryLaunch.busy && window._selectedLoginUser) loginGateSubmit();
}

function loginGateBind() {
  var input = loginPinEl();
  var form = document.getElementById('loginPinForm');
  if (!input || !form || form.dataset.v3Bound === '1') return;
  form.dataset.v3Bound = '1';
  input.addEventListener('input', loginGateRender);
  input.addEventListener('keydown', function(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      loginGateSubmit();
    }
  });
  // Clicking anywhere on the strip focuses the real input.
  var panel = document.getElementById('loginCodePanel');
  if (panel) panel.addEventListener('click', function() { input.focus({ preventScroll: true }); });
}

function loginGateSubmit() {
  var form = /** @type {HTMLFormElement | null} */ (document.getElementById('loginPinForm'));
  if (!form) return;
  if (form.requestSubmit) form.requestSubmit();
  else form.dispatchEvent(new Event('submit', { cancelable: true }));
}

function loginGateClear() {
  var input = loginPinEl();
  if (input) input.value = '';
  var errorEl = document.getElementById('loginError');
  if (errorEl) errorEl.textContent = '';
  var panel = document.getElementById('loginCodePanel');
  if (panel) {
    Array.prototype.forEach.call(panel.querySelectorAll('i'), function(cell) { cell.className = ''; });
  }
}

function entryReset() {
  var overlay = entryOverlayEl();
  if (overlay) overlay.classList.remove('is-launching');
  var launch = document.getElementById('entryLaunch');
  if (launch) {
    launch.setAttribute('aria-hidden', 'true');
    launch.classList.remove('is-done');
  }
  var launchName = document.getElementById('entryLaunchName');
  if (launchName) launchName.textContent = '';
  var form = document.getElementById('loginPinForm');
  if (form) { form.hidden = true; delete form.dataset.mode; }
  var label = document.getElementById('loginPinLabel');
  if (label) label.textContent = '个人访问码';
  var submit = document.getElementById('loginPinSubmit');
  if (submit) submit.textContent = '进入';
  loginGateClear();
  var success = document.querySelector('#loginOverlay .v3-success');
  if (success) success.remove();
  window._selectedLoginUser = null;
  _entryLaunch.field = null;
  _entryLaunch.entered = false;
  _entryLaunch.busy = false;
}

function entryOpen(field) {
  if (!field || _entryLaunch.entered || _entryLaunch.busy) return;
  if (field.hasAttribute('data-login-overview')) { enterOverview(); return; }
  var user = _entryLaunch.users.find(function(item) {
    return String(item.id) === field.dataset.userId;
  });
  if (!user) return;
  _entryLaunch.field = field;
  _entryLaunch.entered = true;
  var overlay = entryOverlayEl();
  if (overlay) overlay.classList.add('is-launching');
  var launch = document.getElementById('entryLaunch');
  if (launch) launch.setAttribute('aria-hidden', 'false');
  var launchName = document.getElementById('entryLaunchName');
  if (launchName) launchName.textContent = user.name || user.label || user.id;
  var errorEl = document.getElementById('loginError');
  if (errorEl) errorEl.textContent = '';
  loginDotsMorph(loginGlyphForUser(user));
  if (_entryLaunch.requiresPin || user.password_login) {
    selectLoginUser(user, true);
  } else {
    submitEntry(loginUser(user.id, ''));
  }
}

async function submitEntry(request) {
  var submit = document.getElementById('loginPinSubmit');
  var back = document.getElementById('entryLaunchBack');
  _entryLaunch.busy = true;
  if (submit) submit.disabled = true;
  if (back) back.disabled = true;
  try { await request; }
  finally {
    _entryLaunch.busy = false;
    if (submit) submit.disabled = false;
    if (back) back.disabled = false;
  }
}

function entryFinish(name) {
  var launch = document.getElementById('entryLaunch');
  if (!launch) return;
  var errorEl = document.getElementById('loginError');
  if (errorEl) errorEl.textContent = '';
  launch.classList.add('is-done');
  var success = document.createElement('div');
  success.className = 'v3-success';
  success.setAttribute('role', 'status');
  var strong = document.createElement('b');
  strong.textContent = name || '';
  var note = document.createElement('span');
  note.textContent = '验证通过';
  success.appendChild(strong);
  success.appendChild(note);
  launch.appendChild(success);
  loginDotsMorph(LOGIN_GLYPH_MARK);
}

function entryClose() {
  if (!_entryLaunch.entered || _entryLaunch.busy) return;
  var field = _entryLaunch.field;
  entryReset();
  loginDotsMorph(field ? loginGlyphForField(field) : null);
  if (field && field.focus) field.focus({ preventScroll: true });
}

document.getElementById('entryLaunchBack').addEventListener('click', entryClose);

// Other-device address. Quiet by default, stronger on hover, copied on click.
// The endpoint returns enabled:false in production, so the chip stays away there.
function entryLoadLan() {
  var chip = document.getElementById('loginNetwork');
  if (!chip) return;
  chip.hidden = true;
  if (window.trosaDesktop?.isDesktop) return;
  chip.classList.remove('is-copied');
  chip.textContent = '';
  chip.removeAttribute('data-address');
  fetch('/api/network/lan', { cache: 'no-store' }).then(function(r) {
    if (!r.ok) throw new Error('no lan hint');
    return r.json();
  }).then(function(data) {
    if (!data || !data.enabled || !data.local_ip) return;
    var address = data.local_ip + ':' + (data.port || window.location.port || '8080');
    var arrow = document.createElement('span');
    arrow.className = 'entry-lan-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    var text = document.createElement('span');
    text.className = 'entry-lan-text';
    text.textContent = address;
    chip.appendChild(arrow);
    chip.appendChild(text);
    chip.dataset.address = address;
    chip.setAttribute('aria-label', '复制其他设备访问地址 ' + address);
    chip.hidden = false;
  }).catch(function() { chip.hidden = true; });
}

function entryCopyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(function() { return true; })
      .catch(function() { return entryCopyTextFallback(text); });
  }
  return Promise.resolve(entryCopyTextFallback(text));
}

// execCommand is the only option on the plain http:// LAN address, where the
// async clipboard API is unavailable outside a secure context.
function entryCopyTextFallback(text) {
  try {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var copied = document.execCommand('copy');
    document.body.removeChild(area);
    return copied;
  } catch (error) {
    return false;
  }
}

function entryBindLan() {
  var chip = document.getElementById('loginNetwork');
  if (!chip || chip.dataset.entryBound === '1') return;
  chip.dataset.entryBound = '1';
  chip.addEventListener('click', function() {
    var address = chip.dataset.address;
    if (!address) return;
    entryCopyText(address).then(function(copied) {
      if (!copied) return;
      chip.classList.add('is-copied');
      var text = chip.querySelector('.entry-lan-text');
      if (text) text.textContent = '已复制';
      window.setTimeout(function() {
        chip.classList.remove('is-copied');
        var current = chip.querySelector('.entry-lan-text');
        if (current) current.textContent = address;
      }, 1200);
    });
  });
}

document.addEventListener('keydown', function(event) {
  var overlay = entryOverlayEl();
  if (!overlay || overlay.style.display === 'none') return;
  if (event.key === 'Escape') {
    var launch = document.getElementById('entryLaunch');
    // The success line means the session already exists; let showApp finish.
    if (_entryLaunch.entered && !(launch && launch.classList.contains('is-done'))) {
      event.preventDefault();
      entryClose();
    }
    return;
  }
  if (_entryLaunch.entered) return;
  // Number keys pick an account from anywhere on the sheet, as the prototype
  // did; arrows and Enter only steer the list itself.
  var candidates = entryUserFields();
  if (!candidates.length) return;
  if (/^[1-9]$/.test(event.key) && !event.altKey && !event.metaKey && !event.ctrlKey) {
    var numbered = candidates[Number(event.key) - 1];
    if (numbered) { event.preventDefault(); entryOpen(numbered); }
    return;
  }
  var current = candidates.indexOf(document.activeElement);
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault();
    candidates[current < 0 ? 0 : (current + 1) % candidates.length].focus();
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    event.preventDefault();
    candidates[current < 0 ? candidates.length - 1 : (current - 1 + candidates.length) % candidates.length].focus();
  } else if (event.key === 'Enter' && current >= 0) {
    event.preventDefault();
    entryOpen(candidates[current]);
  }
});

// Hovering or focusing a row previews its letter on the canvas; the list keeps
// a single tab stop so Tab moves on to the next control, not through 3+ rows.
document.addEventListener('focusin', function(event) {
  var field = event.target && event.target.closest ? event.target.closest('#loginOverlay .entry-field') : null;
  if (field) entrySelect(field);
});
document.addEventListener('mouseover', function(event) {
  if (_entryLaunch.entered) return;
  var field = event.target && event.target.closest ? event.target.closest('#loginOverlay .entry-field') : null;
  if (field && entryCanHover()) entrySelect(field);
});

function entryCanHover() {
  return !window.matchMedia || window.matchMedia('(hover: hover)').matches;
}

// 下面这些状态都属于“当前登录身份”。身份结束（退出、切换账号、401）的那一刻必须
// 全部丢弃，否则下一位使用者会在缓存期内读到上一位的客户、时间线和私密备注，
// 旧身份还在途的请求也可能写进新会话。新增任何按用户分域的缓存都要加到这里。
function resetUserScopedState() {
  stopWhatsNewDemo();
  _whatsNewState.updates = [];
  _whatsNewState.seen = [];
  _whatsNewState.autoChecked = false;
  _whatsNewState.activeId = '';
  _customerScopeGeneration++;
  if (_customerDetailController) {
    try { _customerDetailController.abort(); } catch (ignore) {}
  }
  _customerDetailController = null;
  _customerDetailLoadToken++;
  _customerDetailLoadingId = null;
  _customerDetailCache = null;
  _customerWorkspaceCache = {};
  _customerWorkspaceReturn = null;
  _customerSectionLoads = {};
  _customerTimelinePage = 1;
  _customerTimelinePerPage = 3;
  _customerTimelineLoading = false;
  _editingContactId = null;
  _editingContactOriginal = null;
  _customerSearchResultById = {};
  _customerPickerRegistry = {};
  _globalSearchResults = [];
  _globalSearchTotal = 0;
  _globalSearchActiveIndex = 0;
  _searchRecentRowsCache = {};
  hideGlobalSearchPreview();
  _customerLoadToken++;
  _followTimelineCache = {};
  _followCache = {};
  _pendingMutations = {};
  _inboxReplyAnalysis = null;
  _inboxReplyRawContent = '';
  _inboxReplyAnalysisToken++;
  _inboxLoadToken++;
  _inboxQuestionsContractLoaded = false;
  inboxItems = [];
  inboxQuestions = [];
  inboxState.questions = [];
  inboxState.counts = {};
  inboxState.expandedQuestionId = '';
  inboxState.draftResponses = {};
  inboxState.pendingQuestionId = '';
  inboxState.uploadStates = {};
  inboxState.analysisStates = {};
  inboxState.inlineErrors = {};
  inboxState.responseAttempts = {};
  inboxState.contactEmailSaveAttempts = {};
  inboxState.contactEmailSaveResults = {};
  inboxState.contactEmailSavePendingId = '';
  inboxState.selaRuns = [];
  inboxState.tray = [];
  inboxState.questionIndex = null;
  inboxState.loadError = '';
  desktopInboxLoading = false;
  dialogueThreads = [];
  dialogueCounts = { awaiting_human: 0, awaiting_sela: 0, open: 0 };
  dialogueSelectedId = null;
  dialogueThread = null;
  dialogueListError = null;
  dialogueThreadError = null;
  dialogueDraft = '';
  dialogueAttachments = [];
  dialogueConflictNote = null;
  dialogueMobileView = 'list';
  dialogueListToken++;
  dialogueThreadToken++;
  if (dialogueSearchTimer) { clearTimeout(dialogueSearchTimer); dialogueSearchTimer = null; }
  dialogueDrafts = {};
  // 换身份不继承上一身份挂在回复框上的引用，连那块 DOM 一起清掉。
  dialogueQuotes = [];
  dialogueQuotesScope = null;
  renderDialogueComposerQuote();
  dialogueSearchQuery = '';
  dialogueFilter = 'all';
  dialogueNextCursor = null;
  _dialoguePageCacheAt = 0;
  _dialoguePageCacheMutationAt = -1;
  _dialoguePageCacheOwner = '';
  _dialoguePageCacheQuery = '';
  _dialoguePageCacheFilter = 'all';
  dialogueLoadingMore = false;
  dialogueSeen = null;
  dialogueReadMap = null;
  dialogueReadScope = null;
  stopDialogueWorkbuddyPoll();
  dialogueWorkbuddyLoginToken++;
  dialogueWorkbuddyStatusToken++;
  dialogueWorkbuddyStatus = null;
  dialogueWorkbuddyStatusUser = '';
  dialogueWorkbuddyStatusLoading = false;
  dialogueWorkbuddyStatusError = null;
  dialogueWorkbuddyLogin = { realm: '', url: '', state: '', busy: false, error: '', popupBlocked: false };
  dialogueWorkbuddyPollStarted = 0;
  var searchInput = document.getElementById('dialogueSearchInput');
  if (searchInput) searchInput.value = '';
  var searchClear = document.getElementById('dialogueSearchClear');
  if (searchClear) searchClear.hidden = true;
  try { syncDialogueFilterButtons(); } catch (ignore) {}
  syncDialogueNotifyButton();
  window.deskAgenda?.reset();
  _deskDate = '';
  _tidePreview = null;
  _todayRendered = false;
  _dashboardLoadToken++;
  _dashboardLoadInFlight = null;
  _dashboardCacheAt = 0;
  _dashboardCacheMutationAt = -1;
  _dashboardCacheOwner = '';
  _dashboardCacheDay = '';
  resetDashboardExtras();
  if (window.trosaDesktop?.isDesktop) {
    closeDeskContext();
    setInboxOtherCount(0);
    renderSelaInboxRuns([]);
    renderInboxLower();
    var detailPane = document.getElementById('dialogueThreadPane');
    delete detailPane._htmlSig;
    detailPane.replaceChildren();
    document.getElementById('dialogueList').replaceChildren();
    document.getElementById('desktopInboxError').hidden = true;
    ['todayScheduleGrid', 'todayReminders', 'todayWideDetail', 'todayFocus', 'weeklyFollowList', 'recentActivity'].forEach(function(id) {
      document.getElementById(id)?.replaceChildren();
    });
    clearTodayStale();
  }
  dashboardReminders = [];
  todayScheduleData = {};
  calendarData = {};
  _todayFactsToken++;
  _todayFactsCache = {};
  _tideWindowsCache = {};
  _tideActiveReminders = [];
  _tideUpcomingCache = [];
  _batchCompleteTargets = [];
  selectedCustomers.clear();
  selectedNewPool.clear();
  selectedTodayCustomers.clear();
  customerFilters = {};
  _pageDataLoadedAt = 0;
  if (LD.ready) {
    // 账页行与行缓存带着上一身份的客户；清空后下一次进入只会显示“正在读取”。
    LD.token++;
    LD.refreshing = false;
    LD.total = 0;
    LD.counts = null;
    LD.segments = [];
    LD.rows = {};
    LD.blocks = {};
    LD.query = '';
    try { ledgerShowState('loading'); } catch (ignore) {}
  }
}

// 退出登录 / 切换账号 / 换成别人登录：关掉上一个身份的弹窗，别把资料留在屏幕上。
// 应用内确认框先按“取消”结算，否则它的 Promise 一直挂着，调用方停在那里。
function closeOverlaysForLogin() {
  var appDialog = document.getElementById('appDialogModal');
  if (appDialog && appDialog.classList.contains('show')) dismissAppDialog();
  Array.prototype.forEach.call(document.querySelectorAll('.modal-overlay.show'), function(modal) {
    closeModal(modal.id, true);
  });
}

function showLogin() {
  // 上一个身份打开的弹窗先关掉：账号界面才点得到，也不会把上一个身份的客户资料
  // 留在屏幕上（共享周报这类未登录页面也能看到）。未保存的输入会随之丢弃——保留
  // 弹窗会让它继续压住账号界面，代价更大。
  closeOverlaysForLogin();
  // The navigation index can sit underneath the sheet when login was opened
  // from it; close it there so Escape belongs to the sheet, not to the index.
  if (typeof isRoomIndexOpen === 'function' && isRoomIndexOpen()) closeRoomIndex({ skipFocus: true });
  if (window.trosaDesktop?.isDesktop) document.title = '操作台';
  // 兜底：关掉最后一个弹窗后 inert 已经清空，这里再确保账号界面本身可点。
  var loginOverlayEl = document.getElementById('loginOverlay');
  if (loginOverlayEl) loginOverlayEl.removeAttribute('inert');
  // Account-specific preferences must not affect the shared weekly overview
  // available from the account-selection screen.
  var loginViewToken = ++_loginViewToken;
  if (_loginUsersController) _loginUsersController.abort();
  _loginUsersController = typeof AbortController === 'function' ? new AbortController() : null;
  resetUserScopedState();
  currentUser = null;
  // 服务刚刚答复过，重连提示条可以收起了。
  clearTimeout(_loginRetryTimer);
  _loginRetryTimer = null;
  setConnectionStatus('online');
  resetActionStatus();
  var invitationOverlay = document.getElementById('invitationOverlay');
  if (invitationOverlay) { invitationOverlay.hidden = true; invitationOverlay.style.display = 'none'; }
  stopInboxAutoRefresh();
  userPreferences = null;
  document.getElementById('loginOverlay').style.display = 'flex';
  document.getElementById('appLayout').style.display = 'none';
  entryReset();
  loginGateBind();
  var container = document.getElementById('loginUsers');
  container.textContent = '正在加载账号…';
  var errorEl = document.getElementById('loginError');
  if (errorEl) errorEl.textContent = '';
  // Draw the resting mark while the account list is still in flight, so the
  // page never flashes an empty left column.
  loginDotsMorph(null);
  
  // Other-device address (local/LAN only; the API reports enabled:false in production).
  entryBindLan();
  entryLoadLan();
  
  fetch('/api/auth/users', {
    credentials: 'include',
    cache: 'no-store',
    signal: _loginUsersController ? _loginUsersController.signal : undefined
  }).then(function(r) {
    if (!r.ok) throw new Error('无法读取账号列表');
    return r.json();
  }).then(function(data) {
    // Several expired requests can arrive together. Only the latest account
    // screen is allowed to render, otherwise delayed responses append duplicate
    // weekly-report and account cards after the user has already navigated away.
    if (loginViewToken !== _loginViewToken || document.getElementById('loginOverlay').style.display === 'none') return;
    var requiresPin = Boolean(data.requires_pin);
    var users = Array.isArray(data.users) ? data.users.slice() : [];
    users.sort(function(a, b) { return a.name.localeCompare(b.name); });
    _entryLaunch.users = users;
    _entryLaunch.requiresPin = requiresPin;
    container.textContent = users.length ? '' : '暂无可用账号';
    users.forEach(function(user, index) {
      var field = document.createElement('button');
      field.type = 'button';
      field.className = 'entry-field';
      field.dataset.userId = user.id;
      field.tabIndex = -1;
      field.innerHTML = '<span class="entry-name">' + escapeHtml(user.name) + '</span>' +
        '<svg class="entry-arrow" viewBox="0 0 26 26" aria-hidden="true"><path d="M2 13H23M14 4L23 13L14 22"/></svg>';
      field.addEventListener('click', function() { entryOpen(field); });
      container.appendChild(field);
    });
    var firstField = container.querySelector('.entry-field');
    if (firstField) firstField.tabIndex = 0;
    // Only offer the shared board once this client is confirmed as an internal viewer.
    fetch('/api/auth/me', { credentials: 'include', cache: 'no-store' }).then(function(r) {
      return r.ok ? r.json() : null;
    }).then(function(me) {
      if (loginViewToken !== _loginViewToken || document.getElementById('loginOverlay').style.display === 'none') return;
      if (!me || !me.internal_viewer) return;
      var board = document.createElement('button');
      board.type = 'button';
      board.className = 'entry-field is-board';
      board.dataset.loginOverview = 'true';
      board.tabIndex = -1;
      board.textContent = '本周工作 ↗';
      board.addEventListener('click', enterOverview);
      container.appendChild(board);
      if (!container.querySelector('[data-user-id]')) board.tabIndex = 0;
    }).catch(function() {});
  }).catch(function(error) {
    if (error && error.name === 'AbortError') return;
    if (loginViewToken !== _loginViewToken) return;
    container.textContent = '';
    if (errorEl) errorEl.textContent = '账号列表暂时无法加载，请刷新后重试';
  });
}

function selectLoginUser(user, requiresPin) {
  if (!requiresPin) {
    loginUser(user.id, '');
    return;
  }
  window._selectedLoginUser = user;
  loginGateBind();
  var form = document.getElementById('loginPinForm');
  var pinInput = loginPinEl();
  var errorEl = document.getElementById('loginError');
  var pinLabel = document.getElementById('loginPinLabel');
  var submit = document.getElementById('loginPinSubmit');
  var isSetup = Boolean(user.pin_setup_required);
  var isPassword = Boolean(user.password_login);
  var mode = isSetup ? 'setup' : (isPassword ? 'password' : 'login');
  if (form) form.hidden = false;
  if (form) form.dataset.mode = mode;
  if (pinLabel) pinLabel.textContent = isSetup ? '创建 6 位个人访问码' : (isPassword ? '密码' : '个人访问码');
  if (submit) submit.textContent = isSetup ? '创建并进入' : '进入';
  if (pinInput) {
    pinInput.value = '';
    // A password is not a six-digit code: let it be typed, switched and pasted
    // like any other field, and hide the hint that only applies to codes.
    pinInput.inputMode = isPassword ? 'text' : 'numeric';
    pinInput.maxLength = isPassword ? 256 : 6;
    pinInput.placeholder = isSetup ? '设置你的 6 位数字' : (isPassword ? '' : '');
    pinInput.type = 'password';
  }
  if (errorEl) errorEl.textContent = '';
  loginGateRender();
  if (pinInput) pinInput.focus({ preventScroll: true });
  // Reveal the gate before measuring anything that depends on layout.
  var launch = document.getElementById('entryLaunch');
  if (launch) launch.classList.remove('is-done');
}

/** @param {string} userId @param {string} pin @param {string} [name] */
async function loginUser(userId, pin, name) {
  var errorEl = document.getElementById('loginError');
  try {
    var data = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ user: userId, pin: pin || '', password: pin || '' }) });
    if (data && data.success) {
      _sessionExpiryHandled = false;
      currentUser = data.user;
      // 账号界面先留一小段“验证通过”，再进入工作区；令牌已经生效，切页只是呈现。
      entryFinish(name || (data.user && data.user.name) || '');
      window.setTimeout(function() {
        // 被动失效前停在哪一页，登录后回到哪一页；没有记录时按原规则回今天。
        restoreLoginReturnUrl();
        showApp();
      }, 640);
    }
  } catch (error) {
    loginGateFailed(error && error.message ? error.message : '无法登录，请稍后重试');
  }
}

/** @param {string} userId @param {string} pin @param {string} [name] */
async function setupUserPin(userId, pin, name) {
  var errorEl = document.getElementById('loginError');
  try {
    var data = await api('/api/auth/setup-pin', { method: 'POST', body: JSON.stringify({ user: userId, pin: pin }) });
    if (data && data.success) {
      _sessionExpiryHandled = false;
      currentUser = data.user;
      entryFinish(name || (data.user && data.user.name) || '');
      window.setTimeout(function() {
        restoreLoginReturnUrl();
        showApp();
      }, 640);
    }
  } catch (error) {
    loginGateFailed(error && error.message ? error.message : '暂时无法创建访问码，请稍后重试');
    if (error && error.pin_setup_required === false) showLogin();
  }
}

// A wrong code clears the strip, shakes the dot field and says so in place.
function loginGateFailed(message) {
  var errorEl = document.getElementById('loginError');
  var mode = loginGateMode();
  // Six-digit codes restart from an empty strip; a typed password stays put so
  // a one-character typo does not cost the whole field.
  if (mode !== 'password') loginGateClear();
  if (errorEl) errorEl.textContent = message;
  loginDotsInvalid();
  var input = loginPinEl();
  if (input) input.focus({ preventScroll: true });
}

document.getElementById('loginPinForm').addEventListener('submit', function(event) {
  event.preventDefault();
  var selected = window._selectedLoginUser;
  var input = loginPinEl();
  var pin = input ? input.value.trim() : '';
  var errorEl = document.getElementById('loginError');
  if (!selected || _entryLaunch.busy) return;
  var form = document.getElementById('loginPinForm');
  var passwordMode = form && form.dataset.mode === 'password';
  if ((!passwordMode && !/^\d{6}$/.test(pin)) || (passwordMode && pin.length < 1)) {
    if (errorEl) errorEl.textContent = passwordMode ? '请输入密码' : '请输入 6 位数字访问码';
    if (input) input.focus({ preventScroll: true });
    return;
  }
  var userId = String(selected.id);
  var name = String(selected.name || selected.label || selected.id);
  submitEntry(form.dataset.mode === 'setup' ? setupUserPin(userId, pin, name) : loginUser(userId, pin, name));
});

function enterOverview() {
  _loginViewToken++;
  if (_loginUsersController) _loginUsersController.abort();
  document.getElementById('loginOverlay').style.display = 'none';
  document.getElementById('appLayout').style.display = 'flex';
  // 显示总览导航，隐藏个人导航
  var p = document.querySelector('.nav-personal');
  var o = document.querySelector('.nav-overview');
  if(p) p.style.display = 'none';
  if(o) o.style.display = '';
  // Personal tools need a signed-in account; without one they only bounce to login.
  document.querySelectorAll('.room-personal-tool').forEach(function(button) { button.hidden = true; });
  currentUser = null;
  userPreferences = null;
  _loginFromOverviewBoard = true;
  updateSidebarIdentity();
  applyRouteQuery(appRouteFromLocation());
  switchPage('overview', { fromRoute: true, restoreScroll: true });
  // `/share/weekly` 经 `/?weekly=1` 进来时保留这个参数，只把路径换成本周工作。
  if (window.location.pathname === '/') {
    replaceAppRoute('/weekly' + window.location.search + window.location.hash);
  }
}

async function showApp() {
  _loginViewToken++;
  if (_loginUsersController) _loginUsersController.abort();
  // 进入新身份时不继承上一身份的任何缓存。
  resetUserScopedState();
  document.getElementById('loginOverlay').style.display = 'none';
  document.getElementById('appLayout').style.display = 'flex';
  // 显示个人导航，隐藏总览导航
  var p = document.querySelector('.nav-personal');
  var o = document.querySelector('.nav-overview');
  if(p) p.style.display = '';
  if(o) o.style.display = 'none';
  document.querySelectorAll('.room-personal-tool').forEach(function(button) { button.hidden = false; });
  updateSidebarIdentity();
  // 先显示地址指向的页面，让手机用户可以立即开始工作；偏好设置在后台补齐。
  var now = new Date();
  calendarYear = now.getFullYear();
  calendarMonth = now.getMonth();
  var initialRoute = appRouteFromLocation();
  var fromOverviewBoard = _loginFromOverviewBoard && initialRoute.page === 'overview';
  _loginFromOverviewBoard = false;
  if (fromOverviewBoard) {
    initialRoute = { page: 'dashboard', customerId: 0, customerRef: '', search: window.location.search || '' };
  }
  var legacyHistoryRoute = window.location.pathname === '/history' || window.location.pathname === '/history/';
  var explicitRoute = window.location.pathname !== '/' && !fromOverviewBoard && !legacyHistoryRoute;
  applyRouteQuery(initialRoute);
  document.getElementById('dashDate').textContent = formatChineseToday(now);
  switchPage(initialRoute.page || 'dashboard', { fromRoute: true, restoreScroll: true });
  if (!explicitRoute) {
    // `/` 打开今天，然后把地址换成今天，不额外跳转。
    replaceAppRoute((initialRoute.page === 'overview' ? '/weekly' : '/today') + window.location.search + window.location.hash);
  }
  if (initialRoute.customerRef) {
    setTimeout(function() { openCustomerAddress(initialRoute.customerRef, { fromRoute: true }); }, 0);
  }
  showGmailOAuthNotice();
  loadUserPreferences().then(function(preferences) {
    if (!explicitRoute && preferences && preferences.default_page && preferences.default_page !== 'dashboard' && currentPage === 'dashboard') switchPage(preferences.default_page);
  }).catch(function(error) { console.warn('偏好设置稍后重试', error); });
  refreshInboxBadge();
  startInboxAutoRefresh();
  refreshDialogueBadge();
  if (!window.trosaDesktop?.isDesktop) checkWhatsNew();
}

