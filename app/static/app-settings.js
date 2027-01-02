// @ts-check
// ========== CALENDAR ==========
var _calendarLoadFailed = false;
var _calendarLastError = null;

// 后台刷新失败时保留已显示的日历，只在网格上方留一条“上一次读取的结果”提示。
function calendarRefreshNotice(message) {
  var grid = document.getElementById('calendarGrid');
  if (!grid || !grid.parentNode) return;
  var el = document.getElementById('calendarRefreshNotice');
  if (!message) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'calendarRefreshNotice';
    el.className = 'empty-state';
    el.setAttribute('data-state', 'stale');
    el.setAttribute('role', 'status');
    grid.parentNode.insertBefore(el, grid);
  }
  el.textContent = message;
}

async function loadCalendar(options) {
  _pageDataLoadedAt = Date.now();
  options = options || {};
  var background = !!options.background;
  var grid = document.getElementById('calendarGrid');
  var hasData = Object.keys(calendarData).length > 0;
  if (grid && !hasData && !background) {
    grid.innerHTML = loadLoadingHtml('正在加载跟进日历…');
    grid._htmlSig = undefined;
  }
  try {
    var results = await Promise.all([api('/api/reminders/today', { silentError: !!window.trosaDesktop?.isDesktop }), api('/api/reminders/upcoming', { silentError: !!window.trosaDesktop?.isDesktop })]);
    // GET 命中 401 时 apiOnce 返回 null；那是登录过期，不是“这个月没有安排”。
    if (results[0] === null || results[1] === null) throw loadAuthError();
    var reminders = results[0] || [];
    var upcoming = results[1] || [];
    calendarData = {};
    reminders.concat(upcoming).forEach(function(r) {
      var d = r.remind_date ? r.remind_date.substring(0, 10) : '';
      if (!d) return;
      if (!calendarData[d]) calendarData[d] = [];
      calendarData[d].push(r);
    });
    _calendarLoadFailed = false;
    _calendarLastError = null;
    calendarRefreshNotice('');
    renderCalendar();
  } catch(e) {
    if (background && hasData) {
      // 后台刷新失败不能把已显示的日历替换成错误页：保留旧数据，只提示刷新失败。
      calendarRefreshNotice('刷新失败，显示的是上一次读取的结果。');
      return;
    }
    _calendarLoadFailed = true;
    _calendarLastError = e;
    renderCalendar();
  }
}

function renderCalendar() {
  var grid = document.getElementById('calendarGrid');
  var title = document.getElementById('calendarTitle');
  title.textContent = calendarYear + '年' + (calendarMonth + 1) + '月';
  var detail = document.getElementById('calendarDetail');
  if (_calendarLoadFailed) {
    // 记住最近一次加载失败：翻月 / 局部刷新重画时不能被空月历覆盖。
    grid.setAttribute('data-state', 'error');
    setHtmlIfChanged(grid, loadFailureHtml(_calendarLastError, '跟进日历', 'loadCalendar()'), { silent: true });
    _calendarDetailDate = '';
    if (detail) setHtmlIfChanged(detail, '', { silent: true });
    return;
  }
  grid.removeAttribute('data-state');
  var dayNames = ['日','一','二','三','四','五','六'];
  var html = '';
  dayNames.forEach(function(d) { html += '<div class="calendar-day-header">' + d + '</div>'; });
  var firstDay = new Date(calendarYear, calendarMonth, 1).getDay();
  var daysInMonth = new Date(calendarYear, calendarMonth + 1, 0).getDate();
  var daysInPrevMonth = new Date(calendarYear, calendarMonth, 0).getDate();
  var today = new Date();
  var todayStr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  for (var i = firstDay - 1; i >= 0; i--) {
    var d = daysInPrevMonth - i;
    html += '<div class="calendar-day other-month"><div class="day-num">' + d + '</div></div>';
  }
  for (var d = 1; d <= daysInMonth; d++) {
    var dateStr = calendarYear + '-' + String(calendarMonth + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    var isToday = dateStr === todayStr;
    var tasks = calendarData[dateStr] || [];
    var hasOverdue = tasks.some(function(t) { return t.remind_date < todayStr; });
    var dateAttrs = window.trosaDesktop?.isDesktop
      ? ' role="button" tabindex="0" data-date="' + dateStr + '" aria-pressed="false" aria-label="' + dateStr + '，' + tasks.length + ' 项" onkeydown="if(event.key===&quot;Enter&quot;||event.key===&quot; &quot;){event.preventDefault();this.click()}"'
      : '';
    html += '<div class="calendar-day' + (isToday ? ' today' : '') + '"' + dateAttrs + ' onclick="showCalendarDetail(\'' + dateStr + '\')">' +
      '<div class="day-num">' + d + '</div>' +
      (tasks.length > 0 ? '<div class="day-tasks' + (hasOverdue ? ' overdue' : '') + '">' + tasks.length + ' 项</div>' : '') + '</div>';
  }
  var totalCells = firstDay + daysInMonth;
  var remaining = (7 - (totalCells % 7)) % 7;
  for (var d = 1; d <= remaining; d++) {
    html += '<div class="calendar-day other-month"><div class="day-num">' + d + '</div></div>';
  }
  setHtmlIfChanged(grid, html, { silent: true });
  // A background refresh must not clear the day the person is reading; keep it
  // in sync when it still belongs to the month on screen.
  var monthPrefix = calendarYear + '-' + String(calendarMonth + 1).padStart(2, '0');
  if (detail) {
    if (_calendarDetailDate && _calendarDetailDate.substring(0, 7) === monthPrefix) {
      showCalendarDetail(_calendarDetailDate, { silent: true });
    } else {
      setHtmlIfChanged(detail, '', { silent: true });
    }
  }
}

function showCalendarDetail(dateStr, options) {
  _calendarDetailDate = dateStr;
  if (window.trosaDesktop?.isDesktop) {
    document.querySelectorAll('#calendarGrid [data-date]').forEach(function(day) {
      day.setAttribute('aria-pressed', String(day.dataset.date === dateStr));
    });
  }
  var tasks = calendarData[dateStr] || [];
  var el = document.getElementById('calendarDetail');
  if (!el) return;
  if (tasks.length === 0) {
    setHtmlIfChanged(el, '<div class="card" style="margin-top:16px;"><div class="card-body">' + emptyStateHtml('day', formatChineseDate(dateStr) + '没有安排', window.trosaDesktop?.isDesktop ? '' : '在客户页确认下一步和日期后，会出现在这里。', '', { compact: true }) + '</div></div>', { silent: !!(options && options.silent) });
    return;
  }
  var html = '<div class="card" style="margin-top:16px;"><div class="card-header"><h3>' + formatChineseDate(dateStr) + ' · ' + tasks.length + ' 项</h3></div><div class="card-body">';
  tasks.forEach(function(r) {
    var overdue = r.remind_date < localDateString();
    var basicInfo = '<span style="color:var(--fg-secondary);font-size:0.85rem;font-weight:600;">' + (r.customer_company || r.customer_name || '客户') + '</span>';
    if (r.country) basicInfo += ' <span style="color:var(--fg-light);margin:0 4px;">·</span> <span style="color:var(--fg-secondary);font-size:0.82rem;">' + r.country + '</span>';
    if (r.business_role === '中间商' || r.business_role === '终端') basicInfo += ' <span class="badge" style="background:var(--bg-warm);color:var(--fg-muted);border-color:var(--border);padding:1px 6px;font-size:0.68rem;">' + r.business_role + '</span>';
    if (r.field) basicInfo += ' <span style="color:var(--fg-light);margin:0 4px;">·</span> <span style="color:var(--fg-muted);font-size:0.78rem;">' + r.field + '</span>';
    var profileHtml = r.profile ? '<div style="font-size:0.78rem;color:var(--fg-muted);margin-top:4px;line-height:1.5;">' + escapeHtml(r.profile) + '</div>' : '';
    var lastContactHtml = r.last_contact ? '<div style="font-size:0.75rem;color:var(--fg-light);margin-top:4px;">上次联系：<span style="color:var(--fg-muted);">' + formatDate(r.last_contact) + '</span></div>' : '';
    html += '<div class="reminder-item"><div class="reminder-info"><div>' + basicInfo + '</div>' + profileHtml + lastContactHtml + '<div style="margin-top:6px;"><span class="reminder-content">' + escapeHtml(r.content || '') + '</span></div></div>' +
      '<div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px;flex-shrink:0;">' +
      (overdue ? '<span class="badge badge-overdue">逾期</span>' : '') + (r.level ? levelBadge(r.level) : '') + '<button class="btn btn-sm" onclick="openCompleteModal(' + r.id + ')">记录沟通</button></div></div>';
  });
  html += '</div></div>';
  setHtmlIfChanged(el, html, { silent: !!(options && options.silent) });
}

function changeMonth(delta) {
  calendarMonth += delta;
  if (calendarMonth > 11) { calendarMonth = 0; calendarYear++; }
  if (calendarMonth < 0) { calendarMonth = 11; calendarYear--; }
  _calendarDetailDate = '';
  syncCalendarRoute();
  loadCalendar();
}

function goToday() {
  var now = new Date(); calendarYear = now.getFullYear(); calendarMonth = now.getMonth();
  _calendarDetailDate = '';
  syncCalendarRoute();
  loadCalendar();
}

var _ephemeralModalSeq = 0;

function showCustomModal(title, bodyHtml) {
  var overlay = document.createElement('div');
  overlay.className = 'modal-overlay show ephemeral-modal';
  var titleId = 'ephemeralModalTitle' + (++_ephemeralModalSeq);
  overlay.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="' + titleId + '" style="max-width:560px;">' +
    '<div class="modal-header"><h3 id="' + titleId + '">' + title + '</h3><button class="modal-close" aria-label="关闭" onclick="closeEphemeralModal(this.closest(\'.modal-overlay\'))">' + uiIcon('close') + '</button></div>' +
    '<div class="modal-body">' + bodyHtml + '</div>' +
    '<div class="modal-footer"><button class="btn" onclick="closeEphemeralModal(this.closest(\'.modal-overlay\'))">关闭</button></div>' +
    '</div>';
  overlay.addEventListener('click', function(e) { if (e.target === this) closeEphemeralModal(this); });
  var active = document.activeElement;
  overlay._returnFocus = (active && active !== document.body && !overlay.contains(active)) ? active : null;
  document.body.appendChild(overlay);
  syncModalBodyLock();
  requestAnimationFrame(function() { focusFirstModalControl(overlay); });
}

// ========== 客户时间线：沟通记录的编辑 / 移除 ==========
// 沟通记录的日期：同年写“10月21日”，跨年才带年份，和全站日期写法一致。
function historyDateLabel(dateStr) {
  var value = String(dateStr || '').trim();
  var match = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return escapeHtml(value);
  var text = formatChineseDate(value);
  return Number(match[1]) === new Date().getFullYear() ? text : match[1] + '年' + text;
}

// Follow-up history: edit & delete (stored in memory for modal use)
var _followCache = {};

async function openFollowEditModal(logId) {
  try {
    var log = _followTimelineCache[logId];
    if (!log) { showToast('记录未找到', 'error'); return; }
    _followCache = log;
    document.getElementById('followEditId').value = log.id;
    document.getElementById('followEditCustomer').value = log.customer_name || document.getElementById('customerEditTitle').textContent || '客户';
    document.getElementById('followEditDate').value = (log.follow_date || '').substring(0, 10);
    document.getElementById('followEditType').value = communicationTypeLabel(log.activity_type);
    document.getElementById('followEditDirection').value = log.direction || 'unknown';
    setRichText(document.getElementById('followEditContent'), log.content || '', true);
    setRichText(document.getElementById('followEditResult'), log.result || '', true);
    setRichText(document.getElementById('followEditNextPlan'), log.next_plan || '', true);
    openModal('followEditModal');
    setTimeout(function() {
      var el = document.getElementById('followEditContent');
      el.focus();
      var r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      var s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }, 80);
  } catch(e) {}
}

// 高亮工具栏：对当前选中文本套 mark.hl-{color}
var _highlightRange = null;
var _highlightTarget = null;
function persistHighlightTarget(target) {
  if (target && target.logId) saveTimelineHighlight(target);
}

function _hl_apply(color) {
  var sel = window.getSelection();
  var range = _highlightRange || (sel && sel.rangeCount ? sel.getRangeAt(0) : null);
  if (!range || range.collapsed) {
    showToast('请先选中要高亮的文字', 'info');
    return;
  }
  _highlightRange = null;
  if (color === 'clear') {
    var clearedFragment = _hl_strip_marks_in_range(range);
    if (clearedFragment !== null) {
      range.insertNode(clearedFragment);
    }
    if (sel) sel.removeAllRanges();
    persistHighlightTarget(_highlightTarget);
    _highlightTarget = null;
    return;
  }
  var strippedFragment = _hl_strip_marks_in_range(range);
  if (strippedFragment !== null) {
    var markNode = document.createElement('mark');
    markNode.className = 'hl-' + color;
    markNode.appendChild(strippedFragment);
    range.insertNode(markNode);
    if (sel) sel.removeAllRanges();
    var r2 = document.createRange();
    r2.selectNodeContents(markNode);
    if (sel) { sel.removeAllRanges(); sel.addRange(r2); }
    persistHighlightTarget(_highlightTarget);
    _highlightTarget = null;
    return;
  }
  var simpleMark = document.createElement('mark');
  simpleMark.className = 'hl-' + color;
  try {
    range.surroundContents(simpleMark);
  } catch (e) {
    var contents = range.extractContents();
    simpleMark.appendChild(contents);
    range.insertNode(simpleMark);
  }
  if (sel) sel.removeAllRanges();
  persistHighlightTarget(_highlightTarget);
  _highlightTarget = null;
}

async function saveTimelineHighlight(target) {
  var log = _followTimelineCache[target.logId];
  if (!log || !target.field || !target.element) return;
  var scope = beginCustomerScope();
  log[target.field] = richTextHtml(target.element);
  try {
    await api('/api/follow-history/' + target.logId, { method: 'PUT', body: JSON.stringify({
      follow_date: log.follow_date || '', activity_type: log.activity_type || 'follow_up',
      direction: log.direction || 'unknown', content: log.content || '', result: log.result || '', next_plan: log.next_plan || ''
    }) });
    var cache = liveCustomerCache(scope);
    if (cache) {
      (cache.timeline_items || []).forEach(function(item) {
        if (item.type === 'follow' && Number(item.id) === Number(target.logId)) item[target.field] = log[target.field];
      });
      cache.follow_history = (cache.timeline_items || []).filter(function(item) { return item.type === 'follow'; });
      cache.outreach_emails = (cache.timeline_items || []).filter(function(item) { return item.type === 'outreach'; });
      renderFollowTimeline(cache.follow_history, cache.outreach_emails,
        [customerTimelineKey({ type: 'follow', id: target.logId })]);
      if (_customerWorkspaceCache[cache.id]) {
        _customerWorkspaceCache[cache.id].timeline = Object.assign({}, _customerWorkspaceCache[cache.id].timeline || {}, {
          items: cache.timeline_items
        });
        _customerWorkspaceCache[cache.id].savedAt = Date.now();
      }
    }
    showToast('高亮已保存', 'success');
    reconcileCustomerTimeline().catch(function() {});
  } catch (e) { showToast('高亮保存失败', 'error'); }
}

function _hl_strip_marks_in_range(range) {
  try {
    var fragment = range.extractContents();
    var marks = fragment.querySelectorAll('mark');
    marks.forEach(function(m) {
      var parent = m.parentNode;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
    });
    return fragment;
  } catch (e) {
    return null;
  }
}

function initHighlightInteractions() {
  var menu = document.getElementById('highlightContextMenu');
  if (!menu) return;
  function showForSelection() {
    var selection = window.getSelection();
    var range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
    var node = range && range.commonAncestorContainer;
    var container = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
    var editor = container && container.closest('.rich-text-area[contenteditable="true"]');
    var savedField = container && container.closest('[data-rich-log-id][data-rich-field]');
    if (savedField && savedField.dataset.highlightReadonly === 'true') savedField = null;
    if ((!editor && !savedField) || !range || range.collapsed) { menu.hidden = true; return; }
    _highlightRange = range.cloneRange();
    _highlightTarget = savedField ? {
      logId: savedField.dataset.richLogId,
      field: savedField.dataset.richField,
      element: savedField
    } : { element: editor };
    var rect = range.getBoundingClientRect();
    menu.hidden = false;
    menu.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 12)) + 'px';
    menu.style.top = Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - menu.offsetHeight - 12)) + 'px';
  }
  // 选区变化是浏览器最稳定的信号：拖选、双击和键盘选字都会触发。
  var selectionFrame = null;
  document.addEventListener('selectionchange', function() {
    if (selectionFrame) return;
    selectionFrame = window.requestAnimationFrame(function() {
      selectionFrame = null;
      showForSelection();
    });
  });
  // 鼠标松开作为补充，覆盖少数浏览器延后更新选区的情况。
  document.addEventListener('mouseup', function() { window.setTimeout(showForSelection, 0); });
  document.addEventListener('keyup', function(event) {
    if (event.shiftKey || (event.ctrlKey && /^Arrow/.test(event.key))) showForSelection();
  });
  menu.addEventListener('click', function(event) {
    var button = event.target.closest('button[data-color]');
    if (!button) return;
    _hl_apply(button.dataset.color);
    menu.hidden = true;
  });
  document.addEventListener('pointerdown', function(event) { if (!menu.contains(/** @type {Node} */ (event.target))) menu.hidden = true; });
  document.querySelectorAll('.rich-text-area[contenteditable="true"]').forEach(function(editor) {
    editor.addEventListener('paste', function(event) {
      event.preventDefault();
      document.execCommand('insertText', false, (event.clipboardData || window.clipboardData).getData('text/plain'));
    });
    editor.addEventListener('keydown', function(event) {
      if (event.key === 'Enter') { event.preventDefault(); document.execCommand('insertHTML', false, '<br>'); }
    });
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initHighlightInteractions);
else initHighlightInteractions();

async function saveFollowEdit() {
  if (!beginWrite('followEdit')) return;
  var resetFollow = setActionFeedback(document.getElementById('followEditSubmit'), 'pending', '保存中…');
  var id = document.getElementById('followEditId').value;
  var data = {
    follow_date: document.getElementById('followEditDate').value,
    activity_type: document.getElementById('followEditType').value,
    direction: document.getElementById('followEditDirection').value,
    content: richTextHtml(document.getElementById('followEditContent')),
    result: richTextHtml(document.getElementById('followEditResult')),
    next_plan: richTextHtml(document.getElementById('followEditNextPlan'))
  };
  try {
    var saved = await api('/api/follow-history/' + id, { method: 'PUT', body: JSON.stringify(data) });
    var customerModal = document.getElementById('customerEditModal').classList.contains('show');
    // Ownership comes from the edited record itself. Reading the *currently*
    // open customer here made the guard compare B to B and let A's edit land
    // in B's timeline when the workspace was switched mid-request.
    var ownerId = (_followCache && _followCache.customer_id) || (_customerDetailCache && _customerDetailCache.id);
    var updated = Object.assign({ type: 'follow' }, _followCache || {}, data, saved || {}, { id: Number(id) });
    if (customerModal && liveCustomerCache(beginCustomerScope(ownerId))) {
      var changedKey = upsertCustomerTimelineEntry(updated);
      syncCustomerWorkspaceAfterCommunication(ownerId, updated, changedKey);
    } else {
      _followTimelineCache[id] = updated;
    }
    showToast('沟通记录已更新', 'success');
    closeModal('followEditModal', true);
    if (customerModal) reconcileCustomerTimeline({ includeSummary: true, ensureKey: changedKey }).catch(function() {});
  } catch(e) { showToast('更新失败', 'error'); }
  finally { endWrite('followEdit'); resetFollow(0); }
}

async function deleteFollowLog(logId) {
  if (!await showAppConfirm({ title: '移除沟通记录', message: '确认移除这条沟通记录？移除后仍可撤销。', submitLabel: '移除' })) return;
  var customerModal = document.getElementById('customerEditModal').classList.contains('show');
  var scope = beginCustomerScope();
  var removed = customerModal ? findCustomerTimelineEntry('follow', logId) : null;
  // 立即从时间线移除；失败时放回，成功后再给出撤销入口。
  if (customerModal && liveCustomerCache(scope)) removeCustomerTimelineEntry('follow', logId);
  var actionId = beginActionStatus('follow-delete-' + logId, '正在移除记录…');
  try {
    await api('/api/follow-history/' + logId, { method: 'DELETE', silentError: true });
    finishActionStatus(actionId, 'success', '记录已移除');
    showFollowUndoToast(logId, removed);
    if (customerModal) reconcileCustomerTimeline({ includeSummary: true }).catch(function() {});
  } catch(e) {
    if (customerModal && removed && liveCustomerCache(scope)) {
      var changedKey = upsertCustomerTimelineEntry(removed);
      syncCustomerWorkspaceAfterCommunication(removed.customer_id || scope.customerId, removed, changedKey);
    }
    showToast('记录未移除，请重试', 'error');
    finishActionStatus(actionId, 'error', '记录未移除', function() { deleteFollowLog(logId); });
  }
}

function showFollowUndoToast(logId, removed) {
  var container = document.getElementById('toastContainer');
  var toast = document.createElement('div');
  toast.className = 'toast success toast-with-action';
  toast.innerHTML = uiIcon('check') + '<span>记录已移除</span><button type="button">撤销</button>';
  toast.querySelector('button').onclick = async function() {
    var restoreScope = beginCustomerScope(removed && removed.customer_id);
    try {
      await api('/api/follow-history/' + logId + '/restore', { method: 'POST' });
      var customerModal = document.getElementById('customerEditModal').classList.contains('show');
      // Ownership comes from the removed record itself; comparing against the
      // *currently* open customer made the guard self-satisfying and restored
      // A's record into B's timeline.
      if (customerModal && removed && liveCustomerCache(restoreScope)) {
        var changedKey = upsertCustomerTimelineEntry(Object.assign({ type: 'follow' }, removed));
        syncCustomerWorkspaceAfterCommunication(removed.customer_id, removed, changedKey);
      }
      dismissToast(toast);
      showToast('记录已恢复', 'success');
      if (customerModal) reconcileCustomerTimeline({ includeSummary: true, ensureKey: changedKey }).catch(function() {});
    } catch(e) {}
  };
  container.appendChild(toast);
  setTimeout(function() { if (toast.isConnected) dismissToast(toast); }, 10000);
}

// ========== ACTIVITY LOGS ==========
// 操作类型的中文名；没收录的类型原样显示，不丢信息。
var _LOG_ACTION_LABELS = {
  CREATE: '创建', UPDATE: '更新', DELETE: '删除', SOFT_DELETE: '移除', PERMANENT_DELETE: '永久删除',
  RESTORE: '恢复', UNDO: '撤销', ARCHIVE: '归档', MERGE: '合并', TRANSFER: '转交',
  FOLLOW_UP: '跟进', RESCHEDULE: '改期', COMPLETE: '完成', SYNC: '同步',
  BATCH_UPDATE: '批量更新', BATCH_FOLLOW_UP: '批量跟进', BATCH_COMPLETE: '批量完成', BATCH_SOFT_DELETE: '批量移除',
  UPDATE_WAITING: '更新等待', REORDER_TODAY_TASKS: '调整今日顺序', UPLOAD_EXCEL: '导入表格',
  RECOVER_EXCEL_HISTORY: '恢复历史表格', EMPTY_RECYCLE_BIN: '清空回收站',
  INBOX_DECISION: '处理收件', CREATE_INBOX_REPLY: '记录回复', AUTO_LINK_INBOX: '自动关联收件',
  CREATE_AGENT_PROPOSAL: 'AI 提议', CONFIRM_AGENT_PROPOSAL: '确认提议', CANCEL_AGENT_PROPOSAL: '取消提议',
  CREATE_AGENT_GATEWAY_PROPOSAL: 'AI 提议', AGENT_GATEWAY_WRITE: 'AI 写入', UNDO_AGENT_GATEWAY_WRITE: '撤销AI 写入',
  CREATE_AGENT_GATEWAY_TOKEN: '创建AI 令牌', REVOKE_AGENT_GATEWAY_TOKEN: '撤销AI 令牌',
  REVOKE: '撤销', ROTATE: '更换', ACCEPT: '接受', CONNECT: '连接', DISCONNECT: '断开', DISABLE: '停用'
};
function logActionLabel(action) {
  var key = String(action || '');
  return _LOG_ACTION_LABELS[key.toUpperCase()] || key;
}
// 操作日志时间精确到分钟，写法同沟通记录（今年不带年份）。
function logTimeLabel(createdAt) {
  var value = String(createdAt || '').trim();
  if (!/^\d{4}-\d{1,2}-\d{1,2}/.test(value)) return escapeHtml(value);
  return historyDateLabel(value) + ' ' + value.substring(11, 16);
}
var _logsLoadToken = 0;
var _logsCache = {};
function syncLogFilterButtons(el, action) {
  if (!el) return;
  el.querySelectorAll('[data-log-action]').forEach(function(button) {
    var on = button.getAttribute('data-log-action') === action;
    button.classList.toggle('btn-primary', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}
async function loadLogs(action) {
  _pageDataLoadedAt = Date.now();
  var token = ++_logsLoadToken;
  var currentAction = action || 'all';
  syncLogsRoute(currentAction);
  var el = document.getElementById('logsList');
  if (!el) return;

  // 筛选按钮栏始终保留：失败后用户仍能切换筛选或重试。
  var actions_list = ['all', 'CREATE', 'UPDATE', 'DELETE', 'COMPLETE', 'SYNC'];
  var labels = ['全部', '创建', '更新', '已删除', '完成', '同步'];
  var filterHtml = '<div class="logs-filter-bar" style="margin-bottom:12px;display:flex;gap:6px;flex-wrap:wrap;">';
  actions_list.forEach(function(a, i) {
    var isActive = a === currentAction;
    filterHtml += '<button id="logsFilter-' + a + '" data-log-action="' + a + '" aria-pressed="' + (isActive ? 'true' : 'false') + '" class="btn btn-sm' + (isActive ? ' btn-primary' : '') + '" onclick="loadLogs(\'' + a + '\')" style="font-size:0.72rem;">' + labels[i] + '</button>';
  });
  filterHtml += '</div>';
  // The filter bar is the stable shell: once it is on screen (even over an
  // empty or loading state), keep it and its pressed button in place so focus
  // and the visible rows survive the request.
  var hasShell = !!el.querySelector('.logs-filter-bar');
  if (!hasShell) {
    el.innerHTML = filterHtml + loadLoadingHtml('正在加载操作日志…');
    delete el._htmlSig;
  } else {
    // Switching filters keeps the previous rows on screen until the new ones
    // arrive; only the pressed filter changes immediately.
    syncLogFilterButtons(el, currentAction);
    var cachedHtml = _logsCache[currentAction];
    if (cachedHtml) setHtmlIfChanged(el, cachedHtml);
  }
  try {
    var url = '/api/logs?limit=100';
    if (currentAction !== 'all') url += '&action=' + encodeURIComponent(currentAction);
    var logs = await api(url, { silentError: !!window.trosaDesktop?.isDesktop });
    // 快速切换筛选时，先发后到的响应不能覆盖新结果。
    if (token !== _logsLoadToken) return;
    // GET 命中 401 时 apiOnce 返回 null：那是登录过期，不是“暂无操作日志”。
    if (logs === null) throw loadAuthError();
    var html = filterHtml;
    if (!logs || logs.length === 0) {
      html += emptyStateHtml('log', '暂无操作日志', '');
    } else {
      var previousTime = '';
      logs.forEach(function(l) {
        var badgeClass = '';
        if (l.action === 'create') badgeClass = 'badge-today';
        else if (l.action === 'update') badgeClass = 'badge-info';
        else if (l.action === 'delete') badgeClass = 'badge-overdue';
        else if (l.action === 'complete') badgeClass = '';
        // 连续几条同一时刻只写一次时间；完整时间留在悬停提示里。
        var timeText = logTimeLabel(l.created_at);
        var shownTime = timeText === previousTime ? '' : timeText;
        previousTime = timeText;
        html += '<div class="log-item"><span class="log-time" title="' + escapeHtml(l.created_at || '') + '">' + shownTime + '</span><span class="badge' + (badgeClass ? ' ' + badgeClass : '') + '" style="font-size:0.68rem;" title="' + escapeHtml(l.action || '') + '">' + escapeHtml(logActionLabel(l.action)) + '</span><span class="log-detail">' + escapeHtml(l.details || '') + '</span></div>';
      });
    }
    _logsCache[currentAction] = html;
    el.dataset.logAction = currentAction;
    setHtmlIfChanged(el, html);
  } catch(e) {
    if (token !== _logsLoadToken) return;
    // 重试要带当前筛选值；action 只来自固定白名单，仍做一次净化避免引号注入。
    var safeAction = String(currentAction).replace(/[^A-Za-z_]/g, '') || 'all';
    setHtmlIfChanged(el, filterHtml + loadFailureHtml(e, '操作日志', "loadLogs('" + safeAction + "')"));
  }
}

// ========== SETTINGS ==========
// Desktop maintenance and mail sync are reserved for the session account used by
// the server's WorkBuddy routing. The server remains responsible for authorization.
function desktopSettingsPrivileged() {
  return !window.trosaDesktop?.isDesktop || !!(currentUser && currentUser.id === 'hamid');
}

function applyDesktopSettingsAccess() {
  if (!window.trosaDesktop?.isDesktop) return;
  document.getElementById('aiIntegrationSettingsCard').style.display = currentUser?.role === 'admin' ? '' : 'none';
  var allowed = desktopSettingsPrivileged();
  ['gmail', 'server', 'health', 'system'].forEach(function(key) {
    var panel = document.querySelector('[data-settings-section="' + key + '"]');
    if (panel) panel.style.display = allowed ? '' : 'none';
  });
}

function updateSettingsNavGroups() {
  if (!window.trosaDesktop?.isDesktop) return;
  var groups = document.querySelectorAll('#page-settings .settings-nav-group');
  groups.forEach(function(group) {
    group.hidden = !Array.prototype.some.call(group.querySelectorAll('[data-settings-target]'), function(button) {
      return !button.hidden;
    });
  });
}

function renderGmailIntegrationStatus(status) {
  var container = document.getElementById('gmailIntegrationStatus');
  if (!container) return;
  status = status || {};
  var state = status.status || (status.connected ? 'connected' : 'not_connected');
  var html = '';
  if (!status.configured) {
    var message = status.configuration_message;
    html = window.trosaDesktop?.isDesktop ? '<div class="gmail-integration-state">Gmail 未配置</div>' : '<div class="gmail-integration-state gmail-integration-unavailable"><strong>尚未配置</strong><span>' + escapeHtml(message || '请联系管理员完成 Gmail 配置。') + '</span></div>';
  } else if (!status.connected) {
    html = '<div class="gmail-integration-state"><strong>尚未连接 Gmail</strong><span>首次连接会同步最近 90 天的邮件，之后同步新邮件。</span><button class="btn btn-sm btn-primary" type="button" onclick="connectGmailIntegration()">连接 Gmail</button></div>';
  } else {
    var label = state === 'syncing' ? '正在同步…' : (state === 'needs_reconnect' ? '需要重新连接' : (state === 'error' ? '上次同步未完成' : '已连接'));
    var detail = [status.email || '已连接账号'];
    if (status.last_success_at) detail.push('上次同步成功于 ' + formatDate(status.last_success_at));
    if (state === 'syncing') detail.push('邮件正在加入沟通记录或 Inbox。');
    if (status.last_error) detail.push(status.last_error);
    var result = status.last_result || {};
    var counts = [];
    if (Number(result.matched || 0)) counts.push('已归档 ' + result.matched + ' 封');
    if (Number(result.unmatched || 0)) counts.push('待归属 ' + result.unmatched + ' 封');
    if (Number(result.ambiguous || 0)) counts.push('待确认 ' + result.ambiguous + ' 封');
    if (counts.length) detail.push(counts.join('，'));
    var syncLabel = state === 'syncing' ? '正在同步' : (state === 'needs_reconnect' ? '重新连接 Gmail' : '现在同步');
    var action = state === 'needs_reconnect'
      ? '<button class="btn btn-sm btn-primary" type="button" onclick="connectGmailIntegration()">' + syncLabel + '</button>'
      : '<button class="btn btn-sm btn-primary" type="button" onclick="syncGmailIntegration()" ' + (state === 'syncing' ? 'disabled' : '') + '>' + syncLabel + '</button>';
    html = '<div class="gmail-integration-state gmail-integration-' + escapeHtml(state) + '"><strong>' + escapeHtml(label) + '</strong><span>' + detail.map(function(line) { return escapeHtml(line); }).join('<br>') + '</span><div class="gmail-integration-actions">' + action + '<button class="text-action" type="button" onclick="disconnectGmailIntegration()">停止同步</button></div></div>';
  }
  setHtmlIfChanged(container, html, { silent: true });
  if (state === 'syncing') setTimeout(loadGmailIntegrationStatus, 1800);
}

async function loadGmailIntegrationStatus() {
  if (!desktopSettingsPrivileged()) return;
  try {
    var status = await api('/api/integrations/gmail/status', { skipGlobalSync: true, silentError: true, retryAttempts: 1 });
    if (status) renderGmailIntegrationStatus(status);
  } catch (error) {
    var container = document.getElementById('gmailIntegrationStatus');
    if (container) setHtmlIfChanged(container, '<div class="gmail-integration-state gmail-integration-error"><strong>无法读取 Gmail 状态</strong><button class="btn btn-sm" type="button" onclick="loadGmailIntegrationStatus()">重试</button></div>', { silent: true });
  }
}

async function connectGmailIntegration() {
  if (!window.trosaDesktop?.isDesktop) {
    window.location.assign('/api/integrations/gmail/authorize');
    return;
  }
  try {
    var result = await window.trosaDesktop.gmailAuthorize?.();
    if (!result?.ok) {
      showToast(result?.opened ? 'Gmail 授权未完成，请在浏览器中查看原因' : '无法启动 Gmail 授权，请稍后重试', 'error');
    }
  } catch (error) {
    showToast('无法启动 Gmail 授权，请稍后重试', 'error');
  }
}

async function syncGmailIntegration() {
  try {
    var result = await api('/api/integrations/gmail/sync', { method: 'POST', body: JSON.stringify({}), skipGlobalSync: true });
    if (result && result.already_running) showToast('Gmail 正在同步，请稍候', 'info');
    else showToast('已开始在后台同步 Gmail', 'success');
    loadGmailIntegrationStatus();
  } catch (error) {
    showToast((error && error.message) || '无法开始 Gmail 同步', 'error');
  }
}

async function disconnectGmailIntegration() {
  if (!await showAppConfirm({ title: '停止 Gmail 同步', message: '将停止读取此账号的新邮件，并删除本机保存的授权令牌；已经归档的沟通记录会保留。', submitLabel: '停止同步', danger: true })) return;
  try {
    await api('/api/integrations/gmail', { method: 'DELETE', body: JSON.stringify({}), skipGlobalSync: true });
    showToast('已停止 Gmail 同步并删除本地授权', 'success');
    loadGmailIntegrationStatus();
  } catch (error) {
    showToast((error && error.message) || '无法停止 Gmail 同步', 'error');
  }
}

function showGmailOAuthNotice() {
  var params = new URLSearchParams(window.location.search);
  var state = params.get('gmail');
  if (!state) return;
  var message = {
    connected: 'Gmail 已连接，正在后台同步最近邮件。',
    denied: '未完成 Gmail 授权，尚未读取任何邮件。',
    invalid_state: 'Gmail 授权已过期或不属于当前登录会话，请重新连接。',
    login_required: '此浏览器尚未登录 Trosa，请先在此浏览器登录，再重新连接 Gmail。',
    failed: 'Gmail 连接未完成，请检查设置后重试。'
  }[state];
  if (message) showToast(message, state === 'connected' ? 'success' : 'warning');
  params.delete('gmail');
  var query = params.toString();
  window.history.replaceState({}, '', window.location.pathname + (query ? '?' + query : '') + window.location.hash);
}

// 服务器状态：一句结论 + 按组列出的读数。出问题的行排在组内最前，状态靠符号加文字，不靠颜色。
function serverAgeText(seconds) {
  if (seconds < 90) return '刚刚';
  if (seconds < 3600) return Math.round(seconds / 60) + ' 分钟前';
  return Math.round(seconds / 3600) + ' 小时前';
}

async function loadServerStatus() {
  if (!desktopSettingsPrivileged()) return;
  var panel = document.getElementById('serverStatusPanel');
  if (!panel) return;
  if (!panel.firstChild) panel.innerHTML = waitHtml('正在读取服务器状态…', 'block');
  try {
    var data = await api('/api/server-status');
    if (!data.available) {
      panel.innerHTML = '<p class="srv-none">暂无自检结果</p>';
      return;
    }
    var bad = data.checks.filter(function(c) { return !c.ok; });
    var verdict = data.stale ? '自检停了' : (bad.length ? bad.length + ' 项需要处理' : '一切正常');
    var html = '<div class="srv-head"><b class="srv-verdict' + (data.ok ? '' : ' is-bad') + '">' + verdict + '</b>' +
      '<span class="srv-when tnum">' + serverAgeText(data.age_seconds) + '检查</span></div>';
    var groups = [];
    data.checks.forEach(function(c) {
      var g = groups.find(function(x) { return x.name === c.group; });
      if (!g) groups.push(g = { name: c.group, rows: [] });
      g.rows.push(c);
    });
    groups.forEach(function(g) {
      g.rows.sort(function(a, b) { return (a.ok ? 1 : 0) - (b.ok ? 1 : 0); });
      html += '<div class="srv-grp"><h4>' + escapeHtml(g.name) + '</h4>' + g.rows.map(function(c) {
        return '<div class="srv-row' + (c.ok ? '' : ' is-bad') + '"><span class="srv-n">' +
          statusGlyph(c.ok ? 'done' : 'alert', c.ok ? '正常' : '有问题') + escapeHtml(c.name) + '</span>' +
          '<span class="srv-d tnum">' + escapeHtml(c.detail) + '</span></div>';
      }).join('') + '</div>';
    });
    panel.innerHTML = html;
  } catch (e) {
    panel.innerHTML = '<p class="srv-none">服务器状态读取失败：' + escapeHtml(e.message || '网络错误') +
      ' <button class="btn btn-sm" onclick="loadServerStatus()">重试</button></p>';
  }
}

async function updateDesktopStartup(toggle) {
  var desktop = window.trosaDesktop;
  var button = document.getElementById('desktopStartup');
  if (!desktop?.isDesktop || !button || button.getAttribute('aria-busy') === 'true') return;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    var previous = button.getAttribute('aria-pressed');
    // 首次读取失败时只重试读取，不猜测系统当前设置。
    var changing = toggle && previous !== null;
    var desired = previous !== 'true';
    var enabled = changing ? await desktop.setOpenAtLogin(desired) : await desktop.openAtLoginStatus();
    if (typeof enabled !== 'boolean') throw new Error();
    button.setAttribute('aria-pressed', String(enabled));
    button.textContent = enabled ? '已开启' : '已关闭';
    if (changing && enabled !== desired) showToast('系统未应用更改，请检查登录项设置', 'error');
  } catch (error) {
    button.removeAttribute('aria-pressed');
    button.textContent = '重新读取';
    showToast('无法确认开机启动状态', 'error');
  } finally {
    button.removeAttribute('aria-busy');
    button.disabled = false;
  }
}

async function runDesktopAction(button, action) {
  var desktop = window.trosaDesktop;
  if (!desktop?.isDesktop || button.disabled) return;
  button.disabled = true;
  try {
    if (action === 'downloads') {
      // Electron shell.openPath 成功时返回空字符串。
      if (await desktop.openDownloadsFolder()) showToast('无法打开下载文件夹', 'error');
    } else if (action === 'updates') {
      var result = await desktop.checkForUpdates();
      if (!result?.ok) showToast(result?.message || '暂时无法检查更新', 'error');
      else if (result.ready) showDesktopUpdateBar(result.version);
      else if (result.message) showToast(result.message, 'info');
    } else if (action === 'refresh') {
      var snapshot = await desktop.refreshNow();
      var status = document.getElementById('desktopNotificationStatus');
      status.textContent = snapshot?.busy ? '自动刷新中，请稍后重试' : snapshot?.ok
        ? '待办 ' + snapshot.reminders + ' · Inbox 事项 ' + snapshot.pending
        : '刷新失败，请重试';
    }
  } catch (error) {
    showToast(button.textContent + '失败，请稍后重试', 'error');
  } finally {
    button.disabled = false;
  }
}

async function loadSettings() {
  var desktopPanel = document.getElementById('settings-section-desktop');
  if (desktopPanel && window.trosaDesktop?.isDesktop) {
    desktopPanel.style.display = '';
    updateDesktopStartup(false);
    Promise.resolve(window.trosaDesktop.version?.()).then(function(version) {
      var label = document.getElementById('desktopAppVersion');
      if (label && version) label.textContent = '应用版本 ' + version;
    }).catch(function() {});
  }
  applyDesktopSettingsAccess();
  if (!userPreferences) await loadUserPreferences();
  renderPersonalSettings();
  loadWhatsNewHistory();
  var teamCard = document.getElementById('teamMembersSettingsCard');
  if (teamCard) teamCard.style.display = currentUser && currentUser.role === 'admin' ? '' : 'none';
  if (typeof initSettingsSectionNav === 'function') initSettingsSectionNav();
  if (currentUser && currentUser.role === 'admin') loadTeamMembers();
  if (!window.trosaDesktop?.isDesktop || currentUser?.role === 'admin') loadAiConfig();
  if (desktopSettingsPrivileged()) {
    loadGmailIntegrationStatus();
    loadServerStatus();
  }
  loadCompanyMemories();
  loadMemberHabits();
  setHtmlIfChanged(document.getElementById('excelUploadResult'), '', { silent: true });
  if (desktopSettingsPrivileged()) await loadSystemInfo();
}

async function loadSystemInfo() {
  if (!desktopSettingsPrivileged()) return;
  var panel = document.getElementById('systemInfo');
  try {
    var sys = await api('/api/system');
    if (!sys) throw new Error();
    var scheduler = sys.scheduler_running == null ? '未知' : (sys.scheduler_running ? '运行中' : '未运行');
    setHtmlIfChanged(panel,
      '<div class="settings-row"><span class="label">客户总数（不含已删除）</span><strong>' +
      escapeHtml(String(sys.customer_count ?? '—')) + '</strong></div>' +
      '<div class="settings-row"><span class="label">调度器</span><span>' + scheduler + '</span></div>' +
      '<details><summary>数据库路径</summary><p>' + escapeHtml(sys.db_path || '—') + '</p></details>', { silent: true });
  } catch (error) {
    setHtmlIfChanged(panel, '<p role="alert">系统信息读取失败。 <button class="btn btn-sm" onclick="loadSystemInfo()">重试</button></p>');
  }
}

// ========== 公司业务记忆（设置页） ==========
var companyMemories = [];
var companyMemoriesCanEdit = false;
var companyMemoriesToday = '';
/** @type {Record<string, any>} */
var companyMemoryEditingApplies = {};

function memoryKindLabel(kind) {
  return {rule: '硬规则', price: '价格', strategy: '策略', precedent: '判例'}[kind] || kind || '';
}

function memoryStatusLabel(status) {
  return {draft: '草案', active: '生效中', superseded: '已被取代', retired: '已停用', rejected: '已拒绝'}[status] || status || '';
}

/** @param {any} value @returns {string[]} */
function memorySplitList(value) {
  return String(value || '').split(/[,，]/).map(function(item) { return item.trim(); }).filter(Boolean);
}

/** @param {any} value @returns {string[]} */
function memoryListValues(value) {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) return value.map(function(item) { return String(item).trim(); }).filter(Boolean);
  return [String(value).trim()].filter(Boolean);
}

function memoryAppliesSummary(appliesWhen, taskNames) {
  if (!appliesWhen || typeof appliesWhen !== 'object') return '';
  var parts = [];
  var tasks = memoryListValues(appliesWhen.task);
  if (tasks.length) parts.push('任务：' + tasks.map(function(task) { return taskNames[task] || task; }).join('、'));
  var market = memoryListValues(appliesWhen.market);
  if (market.length) parts.push('市场：' + market.join(' / '));
  var trigger = memoryListValues(appliesWhen.trigger);
  if (trigger.length) parts.push('触发：' + trigger.join(' / '));
  var stage = memoryListValues(appliesWhen.stage);
  if (stage.length) parts.push('阶段：' + stage.join(' / '));
  if (appliesWhen.text) parts.push(appliesWhen.text);
  return parts.join('；');
}

function memorySourceSummary(sources) {
  if (!sources || !sources.length) return '';
  return sources.map(function(source) {
    var path = source.source_path || '';
    var line = source.source_line ? ':' + source.source_line : '';
    var quote = source.source_quote || '';
    return '<div>' + escapeHtml(path + line) + (quote ? ' — ' + escapeHtml(quote) : '') + '</div>';
  }).join('');
}

async function loadCompanyMemories() {
  var list = document.getElementById('memoryList');
  if (!list) return;
  if (!companyMemories.length) {
    list.innerHTML = waitHtml('正在读取业务记忆…', 'block');
    delete list._htmlSig;
  }
  try {
    var data = await api('/api/memories', { silentError: true });
    if (!data) {
      setHtmlIfChanged(list, '<div class="empty-state"><p>登录后查看业务记忆。</p></div>');
      return;
    }
    companyMemories = data.memories || [];
    companyMemoriesCanEdit = !!data.can_edit;
    companyMemoriesToday = data.today || '';
    renderCompanyMemories();
  } catch (error) {
    setHtmlIfChanged(list, loadFailureHtml(error, '业务记忆', 'loadCompanyMemories()'));
  }
}

function renderCompanyMemories() {
  var list = document.getElementById('memoryList');
  if (!list) return;
  var statusFilter = (document.getElementById('memoryFilterStatus') || {}).value || 'all';
  var kindFilter = (document.getElementById('memoryFilterKind') || {}).value || '';
  var query = String((document.getElementById('memoryFilterQuery') || {}).value || '').trim().toLowerCase();
  var counts = {active: 0, draft: 0, retired: 0, superseded: 0};
  companyMemories.forEach(function(item) { if (counts[item.status] !== undefined) counts[item.status] += 1; });
  var filters = document.querySelector('#settings-section-memories .memory-filters');
  if (filters) filters.hidden = !companyMemories.length;
  var statusEl = document.getElementById('memoryListStatus');
  if (statusEl) {
    statusEl.textContent = (companyMemories.length ? '生效中 ' + counts.active + ' · 草案 ' + counts.draft + ' · 已停用 ' + counts.retired +
      (counts.superseded ? ' · 已被取代 ' + counts.superseded : '') : '') +
      (companyMemoriesCanEdit ? '' : (companyMemories.length ? ' · ' : '') + '只读');
  }
  var newButton = document.getElementById('memoryNewButton');
  if (newButton) {
    newButton.hidden = !companyMemoriesCanEdit;
    newButton.style.display = companyMemoriesCanEdit ? '' : 'none';
  }
  var importButton = document.getElementById('memoryImportDraftsButton');
  if (importButton) {
    importButton.hidden = !companyMemoriesCanEdit;
    importButton.style.display = companyMemoriesCanEdit ? '' : 'none';
  }
  var bulkButton = document.getElementById('memoryBulkActivateButton');
  if (bulkButton) {
    var showBulk = companyMemoriesCanEdit && counts.draft > 0;
    bulkButton.hidden = !showBulk;
    bulkButton.style.display = showBulk ? '' : 'none';
  }
  var filtered = companyMemories.filter(function(item) {
    if (statusFilter !== 'all' && item.status !== statusFilter) return false;
    if (kindFilter && item.kind !== kindFilter) return false;
    if (query) {
      var haystack = [item.title, item.body, item.topic_key, item.id].join(' ').toLowerCase();
      if (haystack.indexOf(query) < 0) return false;
    }
    return true;
  });
  if (!companyMemories.length) {
    setHtmlIfChanged(list, emptyStateHtml('memory', '暂无业务记忆', ''));
    return;
  }
  if (!filtered.length) {
    setHtmlIfChanged(list, emptyStateHtml('log', '未找到记忆', ''));
    return;
  }
  var taskNames = {};
  document.querySelectorAll('#memoryTaskChecks input').forEach(function(input) {
    taskNames[input.value] = input.parentElement.textContent.trim();
  });
  var html = filtered.map(function(item) {
    var id = escapeHtml(item.id);
    var actions = '';
    if (companyMemoriesCanEdit) {
      if (item.status === 'draft') {
        actions += '<button class="btn btn-sm" type="button" onclick="activateMemory(\'' + id + '\')">生效</button> ';
      }
      if (item.status === 'active' || item.status === 'draft') {
        actions += '<button class="btn btn-sm" type="button" onclick="openMemoryForm(\'' + id + '\')">编辑</button> ';
        actions += '<button class="btn btn-sm" type="button" onclick="retireMemory(\'' + id + '\')">停用</button>';
      }
    }
    var meta = [
      memoryKindLabel(item.kind),
      item.effective_from ? '生效日期 ' + item.effective_from : '',
      item.effective_to ? '失效 ' + item.effective_to : '',
      item.confirmed_by ? '确认人 ' + item.confirmed_by : '',
      item.superseded_by ? '已被 ' + item.superseded_by + ' 取代' : ''
    ].filter(Boolean).join(' · ');
    var appliesText = memoryAppliesSummary(item.applies_when, taskNames);
    var details = '<details><summary>适用条件与来源</summary>' +
      (item.topic_key ? '<div class="settings-help">主题键 ' + escapeHtml(item.topic_key) + '</div>' : '') +
      '<pre class="settings-help" style="white-space:pre-wrap;">' + escapeHtml(JSON.stringify(item.applies_when || {}, null, 2)) + '</pre>' +
      (item.structured && Object.keys(item.structured).length ? '<pre class="settings-help" style="white-space:pre-wrap;">' + escapeHtml(JSON.stringify(item.structured, null, 2)) + '</pre>' : '') +
      (item.sources && item.sources.length ? '<div class="settings-help">' + memorySourceSummary(item.sources) + '</div>' : '') +
      '</details>';
    return '<div class="settings-row" data-memory-id="' + id + '">' +
      '<div class="memory-item-head"><strong>' + escapeHtml(item.title) + '</strong>' +
      '<span class="memory-state">' + escapeHtml(memoryStatusLabel(item.status)) + '</span></div>' +
      '<div class="settings-help">' + escapeHtml(meta) + '</div>' +
      '<p>' + escapeHtml(item.body) + '</p>' +
      (appliesText ? '<div class="settings-help">' + escapeHtml(appliesText) + '</div>' : '') +
      '<div class="memory-item-foot">' + details + '<div class="memory-actions">' + actions + '</div></div></div>';
  }).join('');
  setHtmlIfChanged(list, html);
}

function openMemoryForm(memoryId) {
  var form = document.getElementById('memoryForm');
  if (!form) return;
  var memory = memoryId ? companyMemories.find(function(item) { return item.id === memoryId; }) : null;
  document.getElementById('memoryEditId').value = memory ? memory.id : '';
  document.getElementById('memoryFormTitle').textContent = memory ? '编辑记忆' : '新建记忆';
  var kindEl = document.getElementById('memoryKind');
  kindEl.value = memory ? memory.kind : 'rule';
  kindEl.disabled = !!memory;
  document.getElementById('memoryTopicKey').value = memory ? (memory.topic_key || '') : '';
  document.getElementById('memoryTitle').value = memory ? (memory.title || '') : '';
  document.getElementById('memoryBody').value = memory ? (memory.body || '') : '';
  var applies = memory && memory.applies_when && typeof memory.applies_when === 'object' ? memory.applies_when : {};
  companyMemoryEditingApplies = Object.assign({}, applies);
  var tasks = memoryListValues(applies.task);
  document.querySelectorAll('#memoryTaskChecks input[type="checkbox"]').forEach(function(box) {
    box.checked = tasks.indexOf(box.value) >= 0;
  });
  document.getElementById('memoryMarket').value = memoryListValues(applies.market).join(', ');
  document.getElementById('memoryTrigger').value = memoryListValues(applies.trigger).join(', ');
  document.getElementById('memoryStage').value = memoryListValues(applies.stage).join(', ');
  document.getElementById('memoryStructured').value = memory && memory.structured && Object.keys(memory.structured).length
    ? JSON.stringify(memory.structured, null, 2) : '';
  document.getElementById('memoryEffectiveFrom').value = memory ? (memory.effective_from || companyMemoriesToday) : companyMemoriesToday;
  document.getElementById('memoryStatus').value = 'active';
  var statusField = document.getElementById('memoryStatusField');
  statusField.hidden = !!memory;
  statusField.style.display = memory ? 'none' : '';
  document.getElementById('memoryReplaceActive').checked = false;
  document.getElementById('memoryFormError').textContent = '';
  form.hidden = false;
  form.style.display = '';
  document.getElementById('memoryTitle').focus({preventScroll: true});
  if (form.scrollIntoView) form.scrollIntoView({ behavior: 'instant', block: 'start' });
}

function closeMemoryForm() {
  var form = document.getElementById('memoryForm');
  if (form) {
    form.hidden = true;
    form.style.display = 'none';
  }
  companyMemoryEditingApplies = {};
  var kindEl = document.getElementById('memoryKind');
  if (kindEl) kindEl.disabled = false;
}

function collectMemoryForm() {
  var kind = document.getElementById('memoryKind').value;
  var topicKey = document.getElementById('memoryTopicKey').value.trim();
  var title = document.getElementById('memoryTitle').value.trim();
  var body = document.getElementById('memoryBody').value.trim();
  if (!title) throw new Error('请填写标题');
  if (!body) throw new Error('请填写正文');
  if ((kind === 'rule' || kind === 'price') && !topicKey) throw new Error('硬规则和价格必须填写主题键');
  var tasks = [];
  document.querySelectorAll('#memoryTaskChecks input[type="checkbox"]:checked').forEach(function(box) { tasks.push(box.value); });
  /** @type {Record<string, any>} */
  var appliesWhen = Object.assign({}, companyMemoryEditingApplies);
  if (tasks.length) appliesWhen.task = tasks; else delete appliesWhen.task;
  var market = memorySplitList(document.getElementById('memoryMarket').value);
  if (market.length) appliesWhen.market = market; else delete appliesWhen.market;
  var trigger = memorySplitList(document.getElementById('memoryTrigger').value);
  if (trigger.length) appliesWhen.trigger = trigger; else delete appliesWhen.trigger;
  var stage = memorySplitList(document.getElementById('memoryStage').value);
  if (stage.length) appliesWhen.stage = stage; else delete appliesWhen.stage;
  var structuredText = document.getElementById('memoryStructured').value.trim();
  var structured = {};
  if (structuredText) {
    try { structured = JSON.parse(structuredText); } catch (error) { throw new Error('结构化字段需要是有效的 JSON'); }
    if (!structured || typeof structured !== 'object' || Array.isArray(structured)) throw new Error('结构化字段需要是 JSON 对象');
  }
  if (kind === 'price' && !Object.keys(structured).length) throw new Error('价格记忆需要在结构化字段里写明数值、单位和计量方式');
  return {
    kind: kind,
    topic_key: topicKey,
    title: title,
    body: body,
    applies_when: appliesWhen,
    structured: structured,
    effective_from: document.getElementById('memoryEffectiveFrom').value,
    status: document.getElementById('memoryStatus').value,
    replace_active: document.getElementById('memoryReplaceActive').checked
  };
}

function setMemoryLastAction(description, token) {
  var el = document.getElementById('memoryLastAction');
  if (!el) return;
  if (!token) {
    el.hidden = true;
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.style.display = '';
  el.innerHTML = escapeHtml(description || '已保存') +
    ' <button class="btn btn-sm" type="button" onclick="undoMemoryAction(\'' + escapeHtml(token) + '\')">撤销</button>';
}

async function saveMemory() {
  var errorEl = document.getElementById('memoryFormError');
  var editId = document.getElementById('memoryEditId').value;
  var payload;
  try {
    payload = collectMemoryForm();
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message;
    showToast(error.message, 'error');
    return;
  }
  if (errorEl) errorEl.textContent = '';
  if (!editId && (payload.kind === 'rule' || payload.kind === 'price') && payload.status === 'active' && payload.topic_key) {
    var existing = companyMemories.find(function(item) {
      return item.status === 'active' && (item.kind === 'rule' || item.kind === 'price') && item.topic_key === payload.topic_key;
    });
    if (existing && !payload.replace_active) {
      var replace = await showAppConfirm({
        title: '替换同主题生效条目',
        message: '同主题已有生效条目《' + existing.title + '》。保存后会把它标为已被取代，新条目从生效日期起生效。',
        submitLabel: '替换并保存'
      });
      if (!replace) return;
      payload.replace_active = true;
    }
  }
  try {
    var result;
    if (editId) {
      result = await api('/api/memories/' + encodeURIComponent(editId), {
        method: 'PUT',
        body: JSON.stringify({
          title: payload.title,
          body: payload.body,
          applies_when: payload.applies_when,
          structured: payload.structured,
          effective_from: payload.effective_from,
          topic_key: payload.topic_key,
          replace_active: payload.replace_active
        })
      });
    } else {
      result = await api('/api/memories', { method: 'POST', body: JSON.stringify(payload) });
    }
    showToast(editId ? '记忆已保存' : '记忆已创建', 'success');
    setMemoryLastAction(result.undo_description || '已保存', result.undo_token);
    closeMemoryForm();
    await loadCompanyMemories();
  } catch (error) {
    var message = error.message || '保存失败';
    if (error.status === 409 && error.details && error.details.existing) {
      message = '同主题已有生效条目《' + (error.details.existing.title || error.details.existing.id) + '》，勾选“替换”后再保存。';
    }
    if (errorEl) errorEl.textContent = message;
    showToast(message, 'error');
  }
}

async function importMemoryDrafts() {
  var button = document.getElementById('memoryImportDraftsButton');
  if (button) {
    button.disabled = true;
    button.textContent = '正在生成…';
  }
  try {
    var result = await api('/api/memories/import-drafts', { method: 'POST', body: JSON.stringify({}) });
    var created = Number(result.created_count || 0);
    var skipped = Number(result.skipped_count || 0);
    var message = created
      ? ('已生成 ' + created + ' 条迁移草案' + (skipped ? '，跳过 ' + skipped + ' 条已存在' : ''))
      : ('没有新建草案，' + skipped + ' 条已存在');
    showToast(message, 'success');
    if (result.undo_token) setMemoryLastAction(result.undo_description || message, result.undo_token);
    await loadCompanyMemories();
  } catch (error) {
    showToast(error.message || '生成迁移草案失败', 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = '生成迁移草案';
    }
  }
}

async function activateMemory(memoryId) {
  var memory = companyMemories.find(function(item) { return item.id === memoryId; });
  if (!memory) return;
  var replaceActive = false;
  if (memory.kind === 'rule' || memory.kind === 'price') {
    var existing = companyMemories.find(function(item) {
      return item.id !== memoryId && item.status === 'active' && (item.kind === 'rule' || item.kind === 'price') && item.topic_key === memory.topic_key;
    });
    if (existing) {
      var confirmed = await showAppConfirm({
        title: '替换同主题生效条目',
        message: '同主题已有生效条目《' + existing.title + '》。生效后会把它标为已被取代。',
        submitLabel: '替换并生效'
      });
      if (!confirmed) return;
      replaceActive = true;
    }
  }
  try {
    var result = await api('/api/memories/' + encodeURIComponent(memoryId) + '/activate', {
      method: 'POST', body: JSON.stringify({ replace_active: replaceActive })
    });
    showToast('记忆已生效', 'success');
    setMemoryLastAction(result.undo_description || '已生效', result.undo_token);
    await loadCompanyMemories();
  } catch (error) {
    showToast(error.message || '生效失败', 'error');
  }
}

async function retireMemory(memoryId) {
  var memory = companyMemories.find(function(item) { return item.id === memoryId; });
  if (!memory) return;
  var confirmed = await showAppConfirm({
    title: '停用这条记忆',
    message: '停用后，自动写信、回信和 Inbox 不会再拿到它；历史仍可查看，也可以撤销。',
    submitLabel: '停用记忆'
  });
  if (!confirmed) return;
  try {
    var result = await api('/api/memories/' + encodeURIComponent(memoryId) + '/retire', { method: 'POST', body: JSON.stringify({}) });
    showToast('记忆已停用', 'success');
    setMemoryLastAction(result.undo_description || '已停用', result.undo_token);
    await loadCompanyMemories();
  } catch (error) {
    showToast(error.message || '停用失败', 'error');
  }
}

async function bulkActivateMemories() {
  var drafts = companyMemories.filter(function(item) { return item.status === 'draft'; });
  if (!drafts.length) return;
  var confirmed = await showAppConfirm({
    title: '全部草案生效',
    message: '将把 ' + drafts.length + ' 条草案全部生效。任一条与同主题生效条目冲突时整批不会生效，需要先处理冲突，不会自动覆盖。',
    submitLabel: '全部生效'
  });
  if (!confirmed) return;
  try {
    var result = await api('/api/memories/bulk-activate', {
      method: 'POST', body: JSON.stringify({ ids: drafts.map(function(item) { return item.id; }) })
    });
    showToast('草案已全部生效', 'success');
    setMemoryLastAction(result.undo_description || '已批量生效', result.undo_token);
    await loadCompanyMemories();
  } catch (error) {
    showToast(error.message || '批量生效失败', 'error');
  }
}

async function undoMemoryAction(token) {
  try {
    await api('/api/undo/' + encodeURIComponent(token), { method: 'POST', body: JSON.stringify({}) });
    showToast('已撤销', 'success');
    setMemoryLastAction('', '');
    await loadCompanyMemories();
  } catch (error) {
    showToast(error.message || '撤销失败', 'error');
  }
}

async function loadTeamMembers() {
  var list = document.getElementById('teamMembersList');
  if (!list) return;
  var hadRows = !!list.querySelector('.settings-row');
  if (!hadRows) {
    list.innerHTML = waitHtml('正在读取成员…', 'inline');
    delete list._htmlSig;
  }
  try {
    var data = await api('/api/team/members', { silentError: !!window.trosaDesktop?.isDesktop });
    var members = data.members || [];
    var html = (members.length ? '<div class="settings-row team-heading"><span>成员</span><span>状态</span><span>操作</span></div>' : '<p class="settings-help">暂无成员</p>') +
      members.map(function(member) {
        var active = Number(member.active) === 1 || member.active === true;
        var isSelf = member.username === currentUser.id;
        var actions = '';
        if (!isSelf) {
          actions += '<button class="btn btn-sm" type="button" onclick="openMemberTransfer(\'' + escapeHtml(member.username) + '\')">转交客户</button>';
        }
        if (active && !isSelf) {
          actions += '<button class="btn btn-sm" type="button" onclick="disableTeamMember(\'' + escapeHtml(member.username) + '\')">禁用</button>';
        }
        return '<div class="settings-row"><span class="label">' + escapeHtml(member.name || member.username) +
          (isSelf ? '（你）' : '') + '</span><span class="value">' +
          (active ? '已启用' : '已禁用') + '</span><span class="team-actions">' + actions + '</span></div>';
      }).join('');
    try {
      var invData = await api('/api/team/invitations');
      var invitations = ((invData && invData.invitations) || []).filter(function(invitation) {
        return !invitation.accepted_at && !invitation.revoked_at && new Date(invitation.expires_at) > new Date();
      });
      if (invitations.length) {
        html += '<div class="settings-row team-invites"><span class="label">待接受邀请</span><span class="value">' + invitations.map(function(invitation) {
          return '有效至 ' + escapeHtml(new Date(invitation.expires_at).toLocaleDateString()) +
            ' <button class="btn btn-sm" type="button" onclick="revokeTeamInvitation(\'' + escapeHtml(invitation.id) + '\')">撤销</button>';
        }).join('<br>') + '</span></div>';
      }
    } catch (ignore) {}
    setHtmlIfChanged(list, html, { silent: hadRows });
  } catch (error) {
    var previousError = list.querySelector('.team-load-error');
    if (previousError) previousError.remove();
    if (!hadRows) list.innerHTML = '';
    list.insertAdjacentHTML('beforeend', '<div class="team-load-error">' + loadFailureHtml(error, '成员列表', 'loadTeamMembers()') + '</div>');
    delete list._htmlSig;
  }
}

async function loadTeamInvitations() {
  var list = document.getElementById('teamMembersList');
  if (!list) return;
  try {
    var data = await api('/api/team/invitations');
    var invitations = (data.invitations || []).filter(function(invitation) {
      return !invitation.accepted_at && !invitation.revoked_at && new Date(invitation.expires_at) > new Date();
    });
    if (!invitations.length) return;
    list.innerHTML += '<div class="settings-row team-invites"><span class="label">待接受邀请</span><span class="value">' + invitations.map(function(invitation) {
      return '有效至 ' + escapeHtml(new Date(invitation.expires_at).toLocaleDateString()) +
        ' <button class="btn btn-sm" type="button" onclick="revokeTeamInvitation(\'' + escapeHtml(invitation.id) + '\')">撤销</button>';
    }).join('<br>') + '</span></div>';
  } catch (error) {
    // The member list remains useful if invitations happen to fail to load.
  }
}

async function createTeamInvitation(event) {
  event.preventDefault();
  var form = document.getElementById('teamInvitationForm');
  var result = document.getElementById('teamInvitationResult');
  try {
    var data = await api('/api/team/invitations', { method: 'POST', body: JSON.stringify({}) });
    var url = data && data.invitation && data.invitation.url;
    if (!url) throw new Error('邀请链接暂时无法生成');
    result.hidden = false;
    result.innerHTML = '<label class="form-label" for="teamInvitationUrl">请复制并发送给成员（只在此显示一次）</label>' +
      '<div style="display:flex; gap:8px; flex-wrap:wrap;"><input class="form-control" id="teamInvitationUrl" readonly value="' + escapeHtml(url) + '" style="min-width:280px; flex:1;"><button class="btn btn-sm" type="button" onclick="copyTeamInvitationUrl()">复制链接</button></div>';
    copyTeamInvitationUrl();
    showToast('邀请链接已生成并复制', 'success');
    loadTeamMembers();
  } catch (error) { showToast(error.message || '生成邀请失败', 'error'); }
}

async function copyTeamInvitationUrl() {
  var input = document.getElementById('teamInvitationUrl');
  if (!input) return;
  input.select();
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(input.value);
    else document.execCommand('copy');
  } catch (error) {
    // The selected, visible field is the intentional fallback for browsers
    // that deny clipboard access.
  }
}

async function revokeTeamInvitation(invitationId) {
  if (!await showAppConfirm({title: '撤销邀请', message: '撤销后，这个链接将不能再用于创建账号。', submitLabel: '撤销邀请'})) return;
  try {
    await api('/api/team/invitations/' + encodeURIComponent(invitationId) + '/revoke', {method: 'POST'});
    showToast('邀请已撤销', 'success');
    loadTeamMembers();
  } catch (error) { showToast(error.message || '撤销邀请失败', 'error'); }
}

async function disableTeamMember(username) {
  if (!await showAppConfirm({title: '禁用成员账号', message: '禁用后该成员将无法登录，但历史工作记录会保留。', submitLabel: '禁用成员'})) return;
  try {
    await api('/api/team/members/' + encodeURIComponent(username) + '/disable', {method: 'POST'});
    showToast('成员账号已禁用', 'success');
    loadTeamMembers();
  } catch (error) { showToast(error.message || '禁用失败', 'error'); }
}

// 管理员代成员把名下客户转交给另一位同事。只调用既有转交接口，附带原负责人。
// seq 标记当前这一份列表，busy 标记正在逐个提交（期间禁止关闭/重开弹窗，避免两批并发）。
var _memberTransfer = { fromUser: '', customers: [], seq: 0, busy: false };

async function openMemberTransfer(username) {
  if (_memberTransfer.busy) return;
  var seq = ++_memberTransfer.seq;
  _memberTransfer.fromUser = username;
  _memberTransfer.customers = [];
  var title = document.getElementById('memberTransferTitle');
  var list = document.getElementById('memberTransferList');
  var target = document.getElementById('memberTransferTarget');
  var submit = document.getElementById('memberTransferSubmit');
  if (!title || !list || !target || !submit) return;
  title.textContent = '转交 ' + username + ' 的客户';
  submit.disabled = true;
  list.innerHTML = waitHtml('正在读取客户…', 'inline');
  target.innerHTML = '<option value="">正在读取成员…</option>';
  openModal('memberTransferModal');
  try {
    var results = await Promise.all([
      api('/api/admin/members/' + encodeURIComponent(username) + '/customers'),
      api('/api/auth/users')
    ]);
    if (_memberTransfer.seq !== seq) return;
    var customers = (results[0] && results[0].customers) || [];
    var members = ((results[1] && results[1].users) || []).filter(function(user) {
      return user && user.id && user.id !== username;
    });
    _memberTransfer.customers = customers;
    target.innerHTML = members.length
      ? members.map(function(user) {
          return '<option value="' + escapeHtml(user.id) + '">' + escapeHtml(user.name || user.id) + '</option>';
        }).join('')
      : '<option value="">没有可选的同事</option>';
    if (!customers.length) {
      list.innerHTML = '<p class="transfer-empty">名下没有客户</p>';
      return;
    }
    list.innerHTML = customers.map(function(customer, index) {
      var meta = [];
      if (customer.country) meta.push(customer.country);
      if (customer.last_contact) meta.push('联系 ' + customer.last_contact);
      if (Number(customer.open_tasks)) meta.push('待办 ' + customer.open_tasks);
      return '<label class="transfer-customer-row">' +
        '<input type="checkbox" class="table-checkbox" data-transfer-customer="' + index + '" checked>' +
        '<span class="transfer-customer-name">' + escapeHtml(customer.name || customer.company || ('#' + customer.id)) + '</span>' +
        '<span class="transfer-customer-meta">' + escapeHtml(meta.join(' · ')) + '</span>' +
        '</label>';
    }).join('');
    submit.disabled = !members.length;
  } catch (error) {
    if (_memberTransfer.seq !== seq) return;
    list.innerHTML = '<p role="alert">' + escapeHtml(error.message || '读取失败') + '</p>';
    target.innerHTML = '';
  }
}

async function submitMemberTransfer() {
  if (_memberTransfer.busy) return;
  var fromUser = _memberTransfer.fromUser;
  var seq = _memberTransfer.seq;
  /** @type {HTMLSelectElement | null} */
  var target = /** @type {HTMLSelectElement | null} */ (document.getElementById('memberTransferTarget'));
  var toUser = target ? target.value : '';
  var checked = Array.prototype.slice.call(
    document.querySelectorAll('#memberTransferList input[data-transfer-customer]:checked'));
  if (!fromUser || !toUser) return;
  if (!checked.length) { showToast('请先选择要转交的客户', 'warning'); return; }
  var ids = checked.map(function(box) {
    return Number(_memberTransfer.customers[Number(box.dataset.transferCustomer)].id);
  });
  var targetName = target.options[target.selectedIndex] ? target.options[target.selectedIndex].textContent : toUser;
  var confirmed = await showAppConfirm({
    title: '转交客户',
    message: '把 ' + fromUser + ' 的 ' + ids.length + ' 个客户转交给 ' + targetName + '？客户、联系人、沟通、待办和附件会一起转移，原编号不再有效。',
    submitLabel: '转交'
  });
  // 确认期间弹窗可能被重开：只执行仍在屏幕上的这一份列表。
  if (!confirmed || _memberTransfer.seq !== seq || _memberTransfer.busy) return;
  _memberTransfer.busy = true;
  var submit = document.getElementById('memberTransferSubmit');
  if (submit) submit.disabled = true;
  var done = 0;
  var failed = [];
  try {
    for (var i = 0; i < ids.length; i++) {
      try {
        await api('/api/customers/' + ids[i] + '/transfer', {
          method: 'POST',
          body: JSON.stringify({ from_user: fromUser, to_user: toUser })
        });
        done++;
      } catch (error) {
        failed.push('#' + ids[i] + '：' + (error.message || '失败'));
      }
    }
  } finally {
    _memberTransfer.busy = false;
  }
  closeModal('memberTransferModal', true);
  if (failed.length) {
    showToast('已转交 ' + done + ' 个，' + failed.length + ' 个失败：' + failed.join('；'), 'error');
  } else {
    showToast('已转交 ' + done + ' 个客户', 'success');
  }
  loadTeamMembers();
}

function uploadExcel() {
  var input = document.getElementById('excelFileInput');
  if (!input.files || !input.files[0]) { showToast('请选择文件', 'warning'); return; }
  var file = input.files[0];
  var formData = new FormData();
  formData.append('file', file);
  var resultEl = document.getElementById('excelUploadResult');
  resultEl.innerHTML = '正在上传导入，请稍候...';
  fetch('/api/excel/upload', { method: 'POST', body: formData, credentials: 'include' })
    .then(function(r){return r.json();})
    .then(function(data){
      if (data.success) {
        resultEl.innerHTML = '<span style="color:var(--success);">' + data.message + '</span>';
        showToast('导入成功: ' + data.message, 'success');
      } else {
        resultEl.innerHTML = '<span style="color:var(--error);">' + (data.error || '导入失败') + '</span>';
      }
    })
    .catch(function(e){
      resultEl.innerHTML = '<span style="color:var(--error);">上传失败: ' + e.message + '</span>';
    });
}

async function recoverExcelHistory() {
  var resultEl = document.getElementById('excelUploadResult');
  if (!await showAppConfirm({ title: '恢复历史沟通记录', message: '系统将从已保存的历史 Excel 恢复沟通记录，自动跳过重复内容，并在开始前创建安全备份。', submitLabel: '开始恢复' })) return;
  resultEl.innerHTML = '正在恢复历史沟通记录，请稍候...';
  try {
    var data = await api('/api/excel/recover-history', { method: 'POST' });
    if (!data.success) throw new Error(data.error || '恢复失败');
    var unmatched = data.unmatched_customers || 0;
    resultEl.innerHTML = '<span style="color:var(--success);">已恢复 ' + data.imported + ' 条活动，跳过 ' + data.skipped + ' 条重复记录。' +
      (unmatched ? ' 另有 ' + unmatched + ' 个未匹配客户已保留待审阅，未自动创建。' : '') + '</span>';
    showToast('历史沟通记录已恢复 ' + data.imported + ' 条', 'success');
  } catch (e) {
    resultEl.innerHTML = '<span style="color:var(--error);">恢复失败：' + escapeHtml(e.message || '未知错误') + '</span>';
    showToast('恢复历史记录失败', 'error');
  }
}

async function runHealthCheck() {
  if (!desktopSettingsPrivileged()) return;
  var panel = document.getElementById('healthCheckPanel');
  var button = document.querySelector('#settings-section-health .card-header button');
  button.disabled = true;
  panel.innerHTML = waitHtml('正在检测系统状态…', 'inline');
  try {
    var health = await api('/api/health');
    var labels = {ok: '正常', warning: '警告', error: '错误', info: '信息'};
    var healthy = health.overall === 'healthy';
    var html = '<div class="srv-head"><b class="srv-verdict' + (healthy ? '' : ' is-bad') + '">' +
      (healthy ? '系统健康' : '存在问题') + '</b><span class="srv-when">' +
      escapeHtml(health.timestamp || '') + '</span></div>';
    health.checks.forEach(function(check) {
      var bad = check.status === 'warning' || check.status === 'error';
      html += '<div class="health-item' + (bad ? ' is-bad' : '') + '"><strong>' +
        escapeHtml(check.name) + '</strong><span>' + escapeHtml(labels[check.status] || check.status) +
        '</span><p>' + escapeHtml(check.detail || '') + '</p></div>';
    });
    panel.innerHTML = html;
  } catch(e) {
    panel.innerHTML = '<p role="alert">健康检测失败，' + escapeHtml(e.message || '网络错误') + '</p>';
  } finally {
    button.disabled = false;
    button.textContent = '重新检测';
  }
}

// ========== 新功能与教程 ==========
var _whatsNewState = {
  updates: [],
  seen: [],
  autoChecked: false,
  activeId: ''
};

function whatsNewById(id) {
  return _whatsNewState.updates.find(function(item) { return item.id === id; }) || null;
}

function whatsNewFormatDate(value) {
  var text = String(value || '');
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  return match ? match[1] + '年' + Number(match[2]) + '月' + Number(match[3]) + '日' : text;
}

function renderWhatsNewList(target, updates, seen) {
  if (!target) return;
  var seenSet = {};
  (seen || []).forEach(function(id) { seenSet[id] = true; });
  if (!updates || !updates.length) {
    target.innerHTML = '<p class="settings-help">还没有新功能记录。</p>';
    return;
  }
  target.innerHTML = '<div class="whats-new-history-list">' + updates.map(function(item) {
    var isUnread = !seenSet[item.id];
    return '<button type="button" class="whats-new-history-item" data-whats-new-id="' + escapeHtml(item.id) + '" onclick="openWhatsNew(this.dataset.whatsNewId)">' +
      '<span class="whats-new-history-copy"><span class="whats-new-history-title">' + escapeHtml(item.title) + '</span>' +
      '<span class="whats-new-history-summary">' + escapeHtml(item.summary || '') + '</span></span>' +
      '<span class="whats-new-history-meta"><span class="tnum">' + escapeHtml(whatsNewFormatDate(item.date)) + '</span>' +
      (isUnread ? '<span class="whats-new-unread">新</span>' : '') + '</span><span class="tutorial-open">查看教程' + uiIcon('right') + '</span></button>';
  }).join('') + '</div>';
}

function loadWhatsNewHistory() {
  var target = document.getElementById('whatsNewHistory');
  if (!target) return;
  target.innerHTML = '<p class="settings-help">正在读取新功能…</p>';
  api('/api/whats-new').then(function(data) {
    if (!data) return;
    _whatsNewState.updates = Array.isArray(data.updates) ? data.updates : [];
    _whatsNewState.seen = Array.isArray(data.seen) ? data.seen : [];
    renderWhatsNewList(target, _whatsNewState.updates, _whatsNewState.seen);
  }).catch(function() {
    target.innerHTML = '<p class="settings-help">新功能记录暂时无法读取。' +
      '<button type="button" class="btn btn-sm" onclick="loadWhatsNewHistory()">重试</button></p>';
  });
}

function renderWhatsNewDemo(item) {
  var demo = document.getElementById('whatsNewDemo');
  if (!demo) return;
  demo.innerHTML = '';
  demo.hidden = true;
  if (!item || !item.demo) return;
  var template = document.querySelector('template[data-whats-new-demo="' + item.demo + '"]');
  if (!template && item.demo === 'email-verify') template = document.getElementById('whatsNewDemoEmailVerify');
  if (!template) return;
  var node = template.content.cloneNode(true);
  demo.appendChild(node);
  demo.hidden = false;
  startWhatsNewDemo(demo);
}

var _whatsNewDemoTimer = null;
var _whatsNewWorkTimer = null;
var _whatsNewDemoNext = null;
function stopWhatsNewDemo() {
  if (_whatsNewDemoTimer) {
    clearTimeout(_whatsNewDemoTimer);
    _whatsNewDemoTimer = null;
  }
  if (_whatsNewWorkTimer) {
    clearTimeout(_whatsNewWorkTimer);
    _whatsNewWorkTimer = null;
  }
  _whatsNewDemoNext = null;
}

function whatsNewDemoNext() {
  if (typeof _whatsNewDemoNext === 'function') _whatsNewDemoNext();
}

function startWhatsNewDemo(container) {
  stopWhatsNewDemo();
  var demo = container && container.querySelector('.wn-demo');
  if (!demo) return;
  var captions = Array.prototype.slice.call(demo.querySelectorAll('.wn-demo-caption'));
  var phaseCount = captions.length || 1;
  var reduced = document.documentElement.classList.contains('motion-reduced') || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (reduced) demo.classList.add('is-reduced');
  var cursor = demo.querySelector('.wn-demo-cursor');
  var scenes = Array.prototype.slice.call(demo.querySelectorAll('[data-wn-scene]'));
  var phaseCursors = {};
  Array.prototype.forEach.call(demo.querySelectorAll('[data-wn-cursor]'), function(el) {
    phaseCursors[String(el.dataset.wnCursor)] = el;
  });
  var hasPhaseCursors = Object.keys(phaseCursors).length > 0;
  var dots = Array.prototype.slice.call(demo.querySelectorAll('.wn-demo-dot'));
  var stepEl = demo.querySelector('.wn-demo-step');
  var nextButton = demo.querySelector('.wn-demo-next');
  var progressInterval = Number(demo.dataset.wnProgressInterval) || 1000;
  var phase = 0;
  var renderedPhase = -1;
  var placeCursor = function() {
    if (!cursor || reduced) return;
    var target = hasPhaseCursors ? phaseCursors[String(phase)] : null;
    if (!target) { cursor.style.opacity = '0'; return; }
    var cursorBox = cursor.offsetParent || demo;
    var boxRect = cursorBox.getBoundingClientRect();
    var targetRect = target.getBoundingClientRect();
    if (!boxRect.width || !targetRect.width) { cursor.style.opacity = '0'; return; }
    var x = targetRect.left - boxRect.left + Math.min(targetRect.width / 2, 26);
    var y = targetRect.top - boxRect.top + targetRect.height / 2 - 2;
    cursor.style.left = x + 'px';
    cursor.style.top = y + 'px';
    cursor.style.opacity = '1';
  };
  var setNextEnabled = function(enabled) {
    if (nextButton) nextButton.disabled = !enabled;
  };
  var showProgress = function(working, step) {
    if (!working || !step) return;
    var textEl = working.querySelector('.wn-wb-progress-text');
    if (textEl) textEl.textContent = step.text;
    var ink = working.querySelector('.dialogue-ink');
    if (ink && typeof dialogueInkArt === 'function') {
      ink.dataset.ink = step.ink;
      ink.innerHTML = dialogueInkArt(step.ink);
    }
  };
  var runProgress = function(scene, working) {
    var spec = working.dataset.wnProgress || '';
    var steps = spec ? spec.split('|').map(function(part) {
      var at = part.indexOf(':');
      return at > 0 ? { ink: part.slice(0, at), text: part.slice(at + 1) } : { ink: 'idle', text: part };
    }) : [];
    var finish = function() {
      scene.classList.add('is-ready');
      setNextEnabled(true);
      placeCursor();
    };
    if (!steps.length) {
      _whatsNewWorkTimer = setTimeout(function() {
        _whatsNewWorkTimer = null;
        finish();
      }, Number(working.dataset.wnWorkDelay) || 1200);
      return;
    }
    showProgress(working, steps[0]);
    var index = 1;
    var advance = function() {
      if (index >= steps.length) {
        _whatsNewDemoTimer = setTimeout(function() {
          _whatsNewDemoTimer = null;
          finish();
        }, progressInterval);
        return;
      }
      _whatsNewDemoTimer = setTimeout(function() {
        _whatsNewDemoTimer = null;
        showProgress(working, steps[index]);
        index += 1;
        advance();
      }, progressInterval);
    };
    advance();
  };
  var apply = function(next) {
    phase = next % phaseCount;
    var phaseChanged = phase !== renderedPhase;
    renderedPhase = phase;
    demo.dataset.phase = String(phase);
    captions.forEach(function(caption) {
      caption.classList.toggle('is-current', Number(caption.dataset.phase) === phase);
    });
    dots.forEach(function(dot, index) {
      dot.classList.toggle('is-current', index === phase);
    });
    if (stepEl) stepEl.textContent = (phase + 1) + ' / ' + phaseCount;
    if (nextButton) nextButton.textContent = phase === phaseCount - 1 ? '再看一遍' : '下一步';
    if (phaseChanged) {
      if (_whatsNewDemoTimer) {
        clearTimeout(_whatsNewDemoTimer);
        _whatsNewDemoTimer = null;
      }
      if (_whatsNewWorkTimer) {
        clearTimeout(_whatsNewWorkTimer);
        _whatsNewWorkTimer = null;
      }
      setNextEnabled(false);
      scenes.forEach(function(scene) {
        var active = Number(scene.dataset.wnScene) === phase;
        scene.classList.toggle('is-shown', active);
        scene.classList.remove('is-ready');
        if (!active) return;
        var working = scene.querySelector('.wn-wb-working');
        if (!working || reduced) {
          scene.classList.add('is-ready');
          setNextEnabled(true);
          return;
        }
        runProgress(scene, working);
      });
    }
    placeCursor();
  };
  _whatsNewDemoNext = function() {
    if (nextButton && nextButton.disabled) return;
    apply(phase + 1);
  };
  apply(0);
  // 弹窗刚插入时可能还没完成布局，等一帧后再按实际位置放一次光标。
  setTimeout(function() {
    if (demo.isConnected) placeCursor();
  }, 360);
}

function renderWhatsNewModal(item) {
  if (!item) return;
  document.getElementById('whatsNewTitle').textContent = item.title || '新功能';
  document.getElementById('whatsNewDate').textContent = whatsNewFormatDate(item.date);
  document.getElementById('whatsNewSummary').textContent = item.summary || '';
  var demo = document.getElementById('whatsNewDemo');
  if (demo) renderWhatsNewDemo(item);
  var changes = Array.isArray(item.changes) ? item.changes : [];
  var steps = Array.isArray(item.steps) ? item.steps : [];
  var changesSection = document.getElementById('whatsNewChangesSection');
  var stepsSection = document.getElementById('whatsNewStepsSection');
  document.getElementById('whatsNewChanges').innerHTML = changes.map(function(line) {
    return '<li>' + escapeHtml(line) + '</li>';
  }).join('');
  document.getElementById('whatsNewSteps').innerHTML = steps.map(function(step) {
    return '<li>' + escapeHtml(step) + '</li>';
  }).join('');
  changesSection.hidden = !changes.length;
  stepsSection.hidden = !steps.length;
  var action = item.action && item.action.label && item.action.page ? item.action : null;
  var actionButton = document.getElementById('whatsNewActionButton');
  actionButton.hidden = !action;
  actionButton.textContent = action ? action.label : '';
  actionButton.dataset.page = action ? action.page : '';
}

var _whatsNewNextTimer = null;
function stopWhatsNewNext() {
  if (_whatsNewNextTimer) {
    clearTimeout(_whatsNewNextTimer);
    _whatsNewNextTimer = null;
  }
}

function openWhatsNew(id) {
  var item = whatsNewById(id);
  if (!item) return;
  stopWhatsNewNext();
  _whatsNewState.activeId = item.id;
  renderWhatsNewModal(item);
  openModal('whatsNewModal');
}

function nextUnreadWhatsNew(excludeId) {
  var seenSet = {};
  _whatsNewState.seen.forEach(function(id) { seenSet[id] = true; });
  if (excludeId) seenSet[excludeId] = true;
  return _whatsNewState.updates.find(function(item) { return !seenSet[item.id]; }) || null;
}

function checkWhatsNew() {
  if (!currentUser || _whatsNewState.autoChecked) return;
  _whatsNewState.autoChecked = true;
  var appEl = document.getElementById('appLayout');
  if (!appEl || appEl.style.display === 'none') { _whatsNewState.autoChecked = false; return; }
  // If the user starts working while the announcement loads, leave it unread.
  var viewer = currentUser;
  var startPage = currentPage;
  var interacted = false;
  function noteInteraction() { interacted = true; }
  document.addEventListener('pointerdown', noteInteraction, true);
  document.addEventListener('keydown', noteInteraction, true);
  api('/api/whats-new').then(function(data) {
    if (!data || currentUser !== viewer) return;
    _whatsNewState.updates = Array.isArray(data.updates) ? data.updates : [];
    _whatsNewState.seen = Array.isArray(data.seen) ? data.seen : [];
    var unread = nextUnreadWhatsNew();
    if (!unread || interacted || currentPage !== startPage || isRoomIndexOpen() ||
        document.querySelector('.modal-overlay.show')) return;
    _whatsNewState.activeId = unread.id;
    renderWhatsNewModal(unread);
    openModal('whatsNewModal');
  }).catch(function() {
    // 网络失败时下次登录再检查，不把一次错误当成“没有新功能”。
    if (currentUser === viewer) _whatsNewState.autoChecked = false;
  }).finally(function() {
    document.removeEventListener('pointerdown', noteInteraction, true);
    document.removeEventListener('keydown', noteInteraction, true);
  });
}

function markWhatsNewSeen(ids) {
  var targets = (ids || []).filter(function(id, index, list) { return list.indexOf(id) === index; });
  if (!targets.length) return;
  targets.forEach(function(id) { if (_whatsNewState.seen.indexOf(id) < 0) _whatsNewState.seen.push(id); });
  refreshWhatsNewHistory();
  api('/api/whats-new/seen', {
    method: 'POST', skipGlobalSync: true, silentError: true,
    body: JSON.stringify({ ids: targets })
  }).then(function(data) {
    if (data && Array.isArray(data.seen)) {
      data.seen.forEach(function(id) { if (_whatsNewState.seen.indexOf(id) < 0) _whatsNewState.seen.push(id); });
    }
    refreshWhatsNewHistory();
  }).catch(function() {
    refreshWhatsNewHistory();
  });
}

function refreshWhatsNewHistory() {
  var target = document.getElementById('whatsNewHistory');
  if (target && _whatsNewState.updates.length) renderWhatsNewList(target, _whatsNewState.updates, _whatsNewState.seen);
}

function closeWhatsNewModal(showNext) {
  var activeId = _whatsNewState.activeId;
  stopWhatsNewDemo();
  stopWhatsNewNext();
  closeModal('whatsNewModal', true);
  if (activeId) markWhatsNewSeen([activeId]);
  if (showNext === false) return;
  var next = nextUnreadWhatsNew(activeId);
  if (!next) return;
  _whatsNewNextTimer = setTimeout(function() {
    _whatsNewNextTimer = null;
    if (!currentUser) return;
    var overlay = document.getElementById('whatsNewModal');
    if (overlay && overlay.classList.contains('show')) return;
    _whatsNewState.activeId = next.id;
    renderWhatsNewModal(next);
    openModal('whatsNewModal');
  }, 260);
}

function followWhatsNewAction() {
  var button = document.getElementById('whatsNewActionButton');
  var page = button && button.dataset.page ? button.dataset.page : '';
  if (!page) return;
  closeWhatsNewModal(false);
  switchPage(page);
}
