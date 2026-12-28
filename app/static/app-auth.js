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

// Account selection and access gate.
var _entryLaunch = { field: null, entered: false, busy: false, users: [], requiresPin: false };
function entryOverlayEl() { return document.getElementById('loginOverlay'); }
function entryFieldEls() { return Array.prototype.slice.call(document.querySelectorAll('#loginOverlay .entry-field')); }

// Only a real colour may reach the field's custom property; anything unexpected
// falls back to the neutral tone instead of leaving the field unstyled.
function entryTone(color) {
  var text = String(color || '').trim();
  if (/^#(?:[0-9a-fA-F]{3,8})$/.test(text)) return text;
  if (/^rgba?\([0-9.,\s%]+\)$/.test(text)) return text;
  return '#d9d0c3';
}

function entryUserFields() {
  return entryFieldEls().filter(function(field) {
    return field.hasAttribute('data-user-id') && field.style.display !== 'none';
  });
}

function entryReset() {
  entryOverlayEl().classList.remove('is-launching');
  document.getElementById('entryLaunch').setAttribute('aria-hidden', 'true');
  document.getElementById('entryLaunchName').textContent = '';
  document.getElementById('loginPinForm').hidden = true;
  document.getElementById('loginPin').value = '';
  window._selectedLoginUser = null;
  _entryLaunch.field = null;
  _entryLaunch.entered = false;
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
  entryOverlayEl().classList.add('is-launching');
  document.getElementById('entryLaunch').setAttribute('aria-hidden', 'false');
  document.getElementById('entryLaunchName').textContent = user.name;
  document.getElementById('loginError').textContent = '';
  if (_entryLaunch.requiresPin || user.password_login) {
    selectLoginUser(user, true);
  } else {
    submitEntry(loginUser(user.id, ''));
  }
}

async function submitEntry(request) {
  var submit = document.getElementById('loginPinSubmit');
  var back = document.getElementById('entryLaunchBack');
  _entryLaunch.busy = submit.disabled = back.disabled = true;
  try { await request; }
  finally { _entryLaunch.busy = submit.disabled = back.disabled = false; }
}

function entryClose() {
  if (!_entryLaunch.entered || _entryLaunch.busy) return;
  var field = _entryLaunch.field;
  entryReset();
  document.getElementById('loginError').textContent = '';
  if (field) field.focus({ preventScroll: true });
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
    if (_entryLaunch.entered) { event.preventDefault(); entryClose(); }
    return;
  }
  if (_entryLaunch.entered) return;
  var candidates = entryUserFields();
  if (!candidates.length) return;
  var current = candidates.indexOf(document.activeElement);
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault();
    candidates[current < 0 ? 0 : (current + 1) % candidates.length].focus();
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    event.preventDefault();
    candidates[current < 0 ? candidates.length - 1 : (current - 1 + candidates.length) % candidates.length].focus();
  } else if (/^[1-9]$/.test(event.key)) {
    var target = candidates[Number(event.key) - 1];
    if (target) { event.preventDefault(); entryOpen(target); }
  }
});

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
  dialogueWorkbuddyLogin = { realm: '', url: '', state: '', busy: false, error: '' };
  dialogueWorkbuddyPollStarted = 0;
  var searchInput = document.getElementById('dialogueSearchInput');
  if (searchInput) searchInput.value = '';
  var searchClear = document.getElementById('dialogueSearchClear');
  if (searchClear) searchClear.hidden = true;
  try { syncDialogueFilterButtons(); } catch (ignore) {}
  syncDialogueNotifyButton();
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
  var container = document.getElementById('loginUsers');
  container.textContent = '正在加载账号…';
  var pinInput = document.getElementById('loginPin');
  var pinForm = document.getElementById('loginPinForm');
  var errorEl = document.getElementById('loginError');
  window._selectedLoginUser = null;
  if (pinInput) pinInput.value = '';
  if (pinForm) pinForm.hidden = true;
  if (pinForm) delete pinForm.dataset.mode;
  var pinLabel = document.getElementById('loginPinLabel');
  var pinSubmit = document.getElementById('loginPinSubmit');
  if (pinLabel) pinLabel.textContent = '个人访问码';
  if (pinSubmit) pinSubmit.textContent = '进入';
  if (errorEl) errorEl.textContent = '';
  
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
      field.style.setProperty('--tone', entryTone(user.color));
      field.innerHTML = '<span class="entry-name">' + escapeHtml(user.name) + '</span>' +
        (index < 9 ? '<kbd aria-hidden="true">' + (index + 1) + '</kbd>' : '');
      field.addEventListener('click', function() { entryOpen(field); });
      container.appendChild(field);
    });
    // Only offer the shared board once this client is confirmed as an internal viewer.
    fetch('/api/auth/me', { credentials: 'include', cache: 'no-store' }).then(function(r) {
      return r.ok ? r.json() : null;
    }).then(function(me) {
      if (loginViewToken !== _loginViewToken || document.getElementById('loginOverlay').style.display === 'none') return;
      if (!me || !me.internal_viewer) return;
      var board = document.createElement('button');
      board.type = 'button';
      board.className = 'entry-field';
      board.dataset.loginOverview = 'true';
      board.textContent = '本周工作 ↗';
      board.addEventListener('click', enterOverview);
      container.appendChild(board);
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
  var form = document.getElementById('loginPinForm');
  var pinInput = document.getElementById('loginPin');
  var errorEl = document.getElementById('loginError');
  var pinLabel = document.getElementById('loginPinLabel');
  var submit = document.getElementById('loginPinSubmit');
  var isSetup = Boolean(user.pin_setup_required);
  var isPassword = Boolean(user.password_login);
  if (form) form.hidden = false;
  if (form) form.dataset.mode = isSetup ? 'setup' : (isPassword ? 'password' : 'login');
  if (pinLabel) pinLabel.textContent = isSetup ? '创建 6 位个人访问码' : (isPassword ? '密码' : '个人访问码');
  if (submit) submit.textContent = isSetup ? '创建并进入' : '进入';
  if (pinInput) pinInput.placeholder = isSetup ? '设置你的 6 位数字' : (isPassword ? '输入密码' : '输入 6 位数字');
  if (pinInput) { pinInput.value = ''; pinInput.focus(); }
  if (errorEl) errorEl.textContent = '';
}

async function loginUser(userId, pin) {
  var errorEl = document.getElementById('loginError');
  try {
    var data = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ user: userId, pin: pin || '', password: pin || '' }) });
    if (data && data.success) {
      _sessionExpiryHandled = false;
      currentUser = data.user;
      // 被动失效前停在哪一页，登录后回到哪一页；没有记录时按原规则回今天。
      restoreLoginReturnUrl();
      showApp();
    }
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || '无法登录，请稍后重试';
  }
}

async function setupUserPin(userId, pin) {
  var errorEl = document.getElementById('loginError');
  try {
    var data = await api('/api/auth/setup-pin', { method: 'POST', body: JSON.stringify({ user: userId, pin: pin }) });
    if (data && data.success) {
      _sessionExpiryHandled = false;
      currentUser = data.user;
      restoreLoginReturnUrl();
      showApp();
    }
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || '暂时无法创建访问码，请稍后重试';
    if (error && error.pin_setup_required === false) showLogin();
  }
}

document.getElementById('loginPinForm').addEventListener('submit', function(event) {
  event.preventDefault();
  var selected = window._selectedLoginUser;
  var pin = document.getElementById('loginPin').value.trim();
  var errorEl = document.getElementById('loginError');
  if (!selected || _entryLaunch.busy) return;
  var form = document.getElementById('loginPinForm');
  var passwordMode = form && form.dataset.mode === 'password';
  if ((!passwordMode && !/^\d{6}$/.test(pin)) || (passwordMode && pin.length < 1)) {
    if (errorEl) errorEl.textContent = passwordMode ? '请输入密码' : '请输入 6 位数字访问码';
    return;
  }
  submitEntry(form.dataset.mode === 'setup' ? setupUserPin(selected.id, pin) : loginUser(selected.id, pin));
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
  var explicitRoute = window.location.pathname !== '/' && !fromOverviewBoard;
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
  if (!window.trosaDesktop?.isDesktop || !initialRoute.customerRef) checkWhatsNew();
}

