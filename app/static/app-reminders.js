// @ts-check
// ========== COMPLETE REMINDER ==========
// ---- 完成跟进弹窗：沟通方式菜单、内联校验、局部刷新 -------------------------
// 沟通方式仍写回 #completeActivityType（现在是隐藏字段），值语义与旧 <select> 完全一致。
var _COMPLETE_ACTIVITY_OPTIONS = [
  { value: 'whatsapp', label: 'WhatsApp', icon: 'message' },
  { value: 'email', label: '邮件', icon: 'mail' },
  { value: 'phone', label: '电话' },
  { value: 'meeting', label: '会议', icon: 'users' },
  { value: 'quote', label: '报价' },
  { value: 'sample', label: '寄样' },
  { value: 'follow_up', label: '其他跟进' }
];
uiMenuRegister('completeActivity', _COMPLETE_ACTIVITY_OPTIONS, 'completeActivityType');

var _completeAnalyzeBusy = false;
var _completeSubmitting = false;
var _calendarDetailDate = '';

function completeDirectionRowHtml() {
  return '<div class="complete-direction-row" id="completeDirectionRow" hidden>' +
    '<span id="completeDirectionHint"></span>' +
    '<details><summary>识别有误？</summary><select class="form-control" id="completeDirectionOverride" onchange="updateAutoDirectionPreview(\'complete\')">' +
    '<option value="auto">自动识别</option><option value="outbound">我发给客户</option><option value="inbound">客户发给我</option><option value="two_way">双方沟通</option>' +
    '</select></details></div>';
}

function syncCompleteAiButton() {
  var button = document.getElementById('completeAiBtn');
  if (!button) return;
  var textarea = document.getElementById('completeResult');
  // `整理中…` belongs to an actual analysis; while the record is being saved the
  // button only needs to go quiet (disabled), not claim it is analysing (U-05).
  var busy = _completeAnalyzeBusy;
  button.disabled = busy || _completeSubmitting || !(textarea && textarea.value.trim());
  button.textContent = busy ? '整理中…' : 'AI 帮我整理';
  if (busy) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy');
}

// 小型弹窗共用的字段级内联校验：错误句贴在字段下方（role=alert），
// 字段下划线转为危险色；不用 toast，也不与金色聚焦线混用。
function setFieldInlineError(inputId, errorId, message) {
  var input = document.getElementById(inputId);
  var error = document.getElementById(errorId);
  if (error) { error.textContent = message || ''; error.hidden = !message; }
  if (input) {
    if (message) {
      input.setAttribute('aria-invalid', 'true');
      input.classList.add('is-invalid');
    } else {
      input.removeAttribute('aria-invalid');
      input.classList.remove('is-invalid');
    }
  }
}

function showCompleteResultError(message) {
  setFieldInlineError('completeResult', 'completeResultError', message);
}
function showCompleteNextError(message) {
  var el = document.getElementById('completeNextError');
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}
function showCompleteSubmitError(message) {
  var el = document.getElementById('completeSubmitError');
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}
function clearCompleteErrors() {
  showCompleteResultError('');
  showCompleteNextError('');
  showCompleteSubmitError('');
  var taskInput = document.getElementById('completeNextTask');
  if (taskInput) {
    taskInput.removeAttribute('aria-invalid');
    taskInput.classList.remove('is-invalid');
  }
  var dateChoices = document.getElementById('completeDateChoices');
  if (dateChoices) dateChoices.classList.remove('is-invalid');
}

function completeRelativeDateLabel(days) {
  var date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + Number(days || 0));
  return days + ' 天后';
}

function setCompleteDateChoiceLabels() {
  var customValue = document.getElementById('completeNextFollow').value;
  document.querySelectorAll('#completeDateChoices .date-choice').forEach(function(choice) {
    var days = choice.getAttribute('data-days');
    if (days) { choice.textContent = completeRelativeDateLabel(days); return; }
    choice.textContent = (choice.classList.contains('active') && customValue) ? formatChineseDate(customValue) : '选日期';
  });
}

function selectedTodayScheduleDate() {
  var day = document.querySelector('#todayScheduleGrid [data-schedule-date].selected');
  return day ? day.dataset.scheduleDate : '';
}

function onCompleteResultInput() {
  showCompleteResultError('');
  updateAutoDirectionPreview('complete');
  syncCompleteAiButton();
}

function onCompleteResultKeydown(event) {
  if ((event.metaKey || event.ctrlKey) && (event.key === 'Enter' || event.key === 'Return')) {
    event.preventDefault();
    submitComplete();
  }
}

function onCompleteNextDateInputChange() {
  var input = document.getElementById('completeNextFollow');
  var custom = document.getElementById('completeCustomDateBtn');
  if (input.value && custom) {
    document.querySelectorAll('#completeDateChoices .date-choice').forEach(function(choice) {
      choice.classList.toggle('active', choice === custom);
    });
  }
  setCompleteDateChoiceLabels();
  syncCompleteSeg();
  renderCompleteWhen();
  updateCompleteSaveLabel();
  showCompleteNextError('');
}

function onCompleteReportedChange() {
  var checked = document.getElementById('completeIsReported').checked;
  var section = document.getElementById('reportCatSection');
  if (section) section.style.display = checked ? 'block' : 'none';
}

function setCompleteSubmitting(on) {
  var modal = document.querySelector('#completeModal .modal');
  if (modal) modal.classList.toggle('is-submitting', !!on);
  var submit = document.getElementById('completeSubmitBtn');
  if (submit) {
    submit.disabled = !!on;
    if (on) { submit.textContent = '保存中…'; submit.setAttribute('aria-busy', 'true'); }
    else { submit.removeAttribute('aria-busy'); }
  }
  var cancel = document.getElementById('completeCancelBtn');
  if (cancel) cancel.disabled = !!on;
  var trigger = document.getElementById('completeActivityTrigger');
  if (trigger) trigger.disabled = !!on;
  if (on) uiMenuClose('completeActivity', false);
  syncCompleteAiButton();
  if (!on) updateCompleteSaveLabel();
}

// 保存成功后只动这一行和它去处的局部数据，避免整页重新拉取。
function refreshSourceListsAfterComplete(reminderId, nextEntry) {
  var rid = Number(reminderId);
  var keep = function(r) { return Number(r.id) !== rid; };
  if (Array.isArray(dashboardReminders)) dashboardReminders = dashboardReminders.filter(keep);
  if (Array.isArray(_tideActiveReminders)) _tideActiveReminders = _tideActiveReminders.filter(keep);
  if (Array.isArray(_tideUpcomingCache)) _tideUpcomingCache = _tideUpcomingCache.filter(keep);
  if (todayScheduleData) Object.keys(todayScheduleData).forEach(function(k) { todayScheduleData[k] = (todayScheduleData[k] || []).filter(keep); });
  if (calendarData) Object.keys(calendarData).forEach(function(k) { calendarData[k] = (calendarData[k] || []).filter(keep); });
  if (nextEntry && nextEntry.remind_date) {
    if (!Array.isArray(_tideUpcomingCache)) _tideUpcomingCache = [];
    _tideUpcomingCache.push(nextEntry);
    _tideUpcomingCache.sort(function(a, b) { return String(a.remind_date || '').localeCompare(String(b.remind_date || '')); });
    var day = String(nextEntry.remind_date).substring(0, 10);
    if (!calendarData) calendarData = {};
    if (!calendarData[day]) calendarData[day] = [];
    calendarData[day].push(nextEntry);
  }
  if (currentPage === 'dashboard') {
    var keepDate = selectedTodayScheduleDate();
    renderTodayTasks(_tideActiveReminders || []);
    if (document.getElementById('todayScheduleGrid')) {
      renderTodaySchedule((dashboardReminders || []).concat(_tideUpcomingCache || []), keepDate);
    }
  } else if (currentPage === 'calendar') {
    var detailDate = _calendarDetailDate || '';
    if (document.getElementById('calendarGrid')) {
      renderCalendar();
      if (detailDate) showCalendarDetail(detailDate);
    }
  }
}

// 完成待办是可撤销的业务动作：服务端在完成时返回 undo_token，撤销会把待办、随之写入的
// 时间线记录和客户快照一起回滚。这里统一给出撤销入口，并在撤销后刷新 Today 与已打开的
// 客户工作区，避免「撤销了但客户仍从今日待办里消失」的观感。
function refreshAfterCompleteUndo() {
  if (currentPage === 'dashboard') loadDashboard();
  var workspace = document.getElementById('customerEditModal');
  if (workspace && workspace.classList.contains('show') && _customerDetailCache && _customerDetailCache.id) {
    Promise.all([refreshCustomerTimeline(), refreshCustomerWorkspace()]).catch(function() {});
  }
}

function undoCompletedTasks(tokens) {
  tokens = (tokens || []).filter(Boolean);
  if (!tokens.length) return Promise.resolve();
  // 多个完成各有一条独立撤销，按完成的相反顺序回滚，避免同日合并的待办互相盖回。
  return tokens.slice().reverse().reduce(function(chain, token) {
    return chain.then(function() {
      return api('/api/undo/' + encodeURIComponent(token), { method: 'POST', body: '{}' });
    });
  }, Promise.resolve()).then(function() {
    showToast('已撤销完成，待办已恢复', 'success');
    refreshAfterCompleteUndo();
  }).catch(function() {
    showToast('撤销失败，请刷新后重试', 'error');
    refreshAfterCompleteUndo();
  });
}

// Use the spare space in the desktop toolbar, never the reading surface.
function desktopReceipt(message, undo) {
  if (!window.trosaDesktop?.isDesktop || !['dashboard','dialogue'].includes(currentPage) ||
      document.querySelector('.modal-overlay.show')) return false;
  var slot = document.querySelector('#roomTop .room-top-spacer');
  if (!slot || !slot.offsetWidth) return false;
  slot.querySelector('.desk-receipt:not(:has(button))')?.remove();
  var note = document.createElement('span');
  note.className = 'desk-receipt';
  note.setAttribute('role','status');
  slot.append(note);
  var label = document.createElement('span');
  label.textContent = message;
  label.title = message;
  note.append(label);
  if (undo) {
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = '撤销';
    button.onclick = function() { note.remove(); undo(); };
    note.append(button);
  }
  setTimeout(function() { note.remove(); }, undo ? 6000 : 3000);
  return true;
}

function showCompleteUndoToast(saved, message) {
  var token = saved && saved.undo_token;
  if (desktopReceipt(message, token && function() { undoCompletedTasks([token]); })) return;
  if (!token) { showToast(message, 'success'); return; }
  showToastAction(message, 'success', '撤销', function() { undoCompletedTasks([token]); });
}

// 连续打开两次“记录沟通”时（比如快速点两条今日待办），先打开的那次读取返回
// 较慢会重新 fillCompleteModal，把用户已经在第二次弹窗里输入的内容整个清掉。
// fillToken 保证只有最后一次 openCompleteModal 的响应才能填充表单。
var _completeModalFillToken = 0;
function openCompleteModal(reminderId) {
  var fillToken = ++_completeModalFillToken;
  api('/api/reminders/today').then(function(reminders) {
    var r = (reminders || []).find(function(r) { return r.id === reminderId; });
    if (r) {
      if (fillToken === _completeModalFillToken) fillCompleteModal(r);
      return;
    }
    // also try upcoming
    api('/api/reminders/upcoming').then(function(upcoming) {
      r = (upcoming || []).find(function(r) { return r.id === reminderId; });
      if (!r || fillToken !== _completeModalFillToken) return;
      fillCompleteModal(r);
    });
  });
}

function fillCompleteModal(r) {
  document.getElementById('completeReminderId').value = r.id;
  document.getElementById('completeModal').dataset.customerId = r.customer_id || '';
  document.getElementById('completeCustomerName').textContent = r.customer_name || '';
  document.getElementById('completeContent').textContent = r.task_title || r.title || r.content || '';
  document.getElementById('completeDue').textContent = completeDueText(r.remind_date);
  _completeTimezone = r.timezone || '';
  uiMenuSetValue('completeActivity', 'whatsapp');
  document.getElementById('completeResult').value = '';
  _communicationAnalyses.complete = null;
  _completeAnalyzeBusy = false;
  _completeSubmitting = false;
  clearCompleteErrors();
  var analysisPanel = document.getElementById('completeAnalysis');
  if (analysisPanel) { analysisPanel.hidden = true; analysisPanel.innerHTML = ''; }
  document.getElementById('completeOutcome').value = '';
  document.getElementById('completeNextTask').value = '';
  setAiFieldTag('completeNextTask', 'completeNextTaskAi', false);
  document.getElementById('completeHasNext').checked = false;
  document.getElementById('completeNextSection').hidden = true;
  var minDate = new Date();
  minDate.setHours(12, 0, 0, 0);
  minDate.setDate(minDate.getDate() + 1);
  document.getElementById('completeNextFollow').min = localDateString(minDate);
  document.getElementById('completeNextFollow').value = '';
  document.querySelectorAll('#completeDateChoices .date-choice').forEach(function(choice) { choice.classList.remove('active'); });
  syncCompleteSeg();
  renderCompleteWhen();
  var submit = document.getElementById('completeSubmitBtn');
  if (submit) submit.disabled = false;
  var cancel = document.getElementById('completeCancelBtn');
  if (cancel) cancel.disabled = false;
  var modalCard = document.querySelector('#completeModal .modal');
  if (modalCard) modalCard.classList.remove('is-submitting');
  document.getElementById('completeIsReported').checked = false;
  var moreOptions = document.querySelector('#completeModal .complete-more-options');
  if (moreOptions) moreOptions.open = false;
  document.getElementById('reportCatSection').style.display = 'none';
  document.querySelectorAll('#reportCatPills .cat-pill').forEach(function(p,i){
    p.style.background = i===0 ? 'var(--brand-500)' : '';
    p.style.color = i===0 ? '#fff' : 'var(--text-500)';
    p.style.border = i===0 ? 'none' : '1px solid var(--border-200)';
    p.classList.toggle('active', i===0);
  });
  setCompleteDateChoiceLabels();
  syncCompleteAiButton();
  updateCompleteSaveLabel();
  openModal('completeModal');
  markModalClean('completeModal');
}

function parseOutreachPaste() {
  var paste = document.getElementById('outreachPaste');
  if (!paste || !paste.value.trim()) return;
  var raw = paste.value.replace(/\r\n/g, '\n').trim();
  var subjectMatch = raw.match(/^(?:subject|主题)\s*[:：]\s*(.+)$/im);
  var dateMatch = raw.match(/^(?:date|sent|发送时间|发送日期|日期)\s*[:：]\s*(.+)$/im);
  var subject = subjectMatch ? subjectMatch[1].trim() : '';
  var lines = raw.split('\n');
  var bodyStart = lines.findIndex(function(line) { return !line.trim(); });
  var body = bodyStart >= 0 ? lines.slice(bodyStart + 1).join('\n').trim() : raw;
  if (!subject) {
    var firstContent = lines.find(function(line) { return line.trim() && !/^(?:to|from|cc|date|sent|主题|发送时间|发送日期|日期)\s*[:：]/i.test(line); });
    subject = (firstContent || '开发邮件').trim().substring(0, 160);
  }
  var date = dateMatch ? new Date(dateMatch[1]) : null;
  var dateInput = document.getElementById('outreachDate');
  if (date && !isNaN(date.getTime()) && dateInput) dateInput.value = localDateString(date);
  document.getElementById('outreachSubject').value = subject;
  document.getElementById('outreachContent').value = body || raw;
  var status = /(?:undeliverable|delivery[\s-]?failed|退信|投递失败)/i.test(raw) ? 'bounced'
    : /^(?:re|回复)\s*[:：]/im.test(raw) || /(?:客户回复|回复内容)/.test(raw) ? 'replied' : 'pending';
  document.getElementById('outreachReply').value = status;
}

function toggleCompleteNext() {
  var enabled = document.getElementById('completeHasNext').checked;
  document.getElementById('completeNextSection').hidden = !enabled;
  if (enabled) {
    if (!document.getElementById('completeNextFollow').value) {
      var defaultChoices = document.querySelectorAll('#completeDateChoices .date-choice');
      if (defaultChoices.length >= 2) setCompleteNextDate(15, defaultChoices[1]);
    }
    var taskInput = document.getElementById('completeNextTask');
    var analysis = _communicationAnalyses.complete || {};
    if (!taskInput.value && analysis.suggested_next_action) {
      taskInput.value = analysis.suggested_next_action;
      setAiFieldTag('completeNextTask', 'completeNextTaskAi', true);
    }
    setCompleteDateChoiceLabels();
    taskInput.focus();
  } else {
    document.getElementById('completeNextTask').value = '';
    setAiFieldTag('completeNextTask', 'completeNextTaskAi', false);
    document.getElementById('completeNextFollow').value = '';
    setCompleteDateChoiceLabels();
  }
  syncCompleteSeg();
  renderCompleteWhen();
  showCompleteNextError('');
  updateCompleteSaveLabel();
}

// “接下来”是一行文字选项：先不安排 / 7·15·30 天后 / 选日期。复选框仍是唯一事实来源，这里只驱动它。
function syncCompleteSeg() {
  var hasNext = document.getElementById('completeHasNext').checked;
  var none = document.getElementById('completeNoNextBtn');
  if (none) none.classList.toggle('active', !hasNext);
  document.querySelectorAll('#completeDateChoices button').forEach(function(button) {
    button.setAttribute('aria-pressed', button.classList.contains('active') ? 'true' : 'false');
  });
  if (!hasNext) document.querySelectorAll('#completeDateChoices .date-choice').forEach(function(choice) { choice.classList.remove('active'); });
}

function clearCompleteNext() {
  var box = document.getElementById('completeHasNext');
  if (!box.checked) return;
  box.checked = false;
  toggleCompleteNext();
}

function pickCompleteNext(days, button) {
  var box = document.getElementById('completeHasNext');
  if (!box.checked) { box.checked = true; toggleCompleteNext(); }
  setCompleteNextDate(days, button);
  document.getElementById('completeNextTask').focus();
}

function pickCompleteCustomDate(button) {
  var box = document.getElementById('completeHasNext');
  if (!box.checked) { box.checked = true; toggleCompleteNext(); }
  chooseCompleteCustomDate(button);
}

function completeDueText(remindDate) {
  var due = String(remindDate || '').substring(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return '';
  var today = localDateString(new Date());
  if (due === today) return ' · 今天到期';
  if (due > today) return ' · ' + formatChineseDate(due) + '到期';
  var days = Math.round((new Date(today + 'T12:00:00').getTime() - new Date(due + 'T12:00:00').getTime()) / 86400000);
  return ' · 原定 ' + formatChineseDate(due) + ' · 逾期 ' + days + ' 天';
}

// 选定日期的大字读数；客户有推断时区时，只说明“那天对方是不是工作日”，不改任何数据。
var _completeTimezone = '';
function renderCompleteWhen() {
  var value = document.getElementById('completeNextFollow').value;
  var dateEl = document.getElementById('completeWhenDate');
  var weekEl = document.getElementById('completeWhenWeek');
  var tzEl = document.getElementById('completeTz');
  if (!dateEl || !weekEl || !tzEl) return;
  tzEl.hidden = true;
  tzEl.classList.remove('is-warn');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) { dateEl.textContent = '选择日期'; weekEl.textContent = ''; return; }
  var day = new Date(value + 'T12:00:00');
  var ahead = Math.round((day.getTime() - new Date(localDateString(new Date()) + 'T12:00:00').getTime()) / 86400000);
  dateEl.textContent = formatChineseDate(value);
  weekEl.textContent = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][day.getDay()] + (ahead > 0 ? ' · ' + ahead + ' 天后' : '');
  if (!_completeTimezone) return;
  try {
    var weekend = ['Sat', 'Sun'].indexOf(tideDateParts(_completeTimezone, day.getTime()).wd) >= 0;
    tzEl.textContent = weekend ? '那天是对方的周末，建议换一天（时区为系统推断）' : '那天是对方的工作日（时区为系统推断）';
    tzEl.classList.toggle('is-warn', weekend);
    tzEl.hidden = false;
  } catch (e) { /* 时区无效：不显示提示 */ }
}

function setCompleteNextDate(days, button) {
  var date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + Number(days || 0));
  document.getElementById('completeNextFollow').value = localDateString(date);
  document.querySelectorAll('#completeDateChoices .date-choice').forEach(function(choice) {
    choice.classList.toggle('active', choice === button);
  });
  setCompleteDateChoiceLabels();
  syncCompleteSeg();
  renderCompleteWhen();
  updateCompleteSaveLabel();
  showCompleteNextError('');
}

function chooseCompleteCustomDate(button) {
  document.querySelectorAll('#completeDateChoices .date-choice').forEach(function(choice) {
    choice.classList.toggle('active', choice === button);
  });
  var input = document.getElementById('completeNextFollow');
  input.focus();
  if (typeof input.showPicker === 'function') {
    try { input.showPicker(); } catch(e) { input.click(); }
  } else {
    input.click();
  }
  setCompleteDateChoiceLabels();
}

function updateCompleteSaveLabel() {
  var button = document.getElementById('completeSubmitBtn');
  if (!button) return;
  if (_completeSubmitting) return; // 保存中由 setCompleteSubmitting 接管文案
  var date = document.getElementById('completeNextFollow').value;
  var task = document.getElementById('completeNextTask').value.trim();
  var hasNext = document.getElementById('completeHasNext').checked;
  // One stable width: the chosen date already reads large in `.complete-when`,
  // so the pill keeps a constant two-state verb instead of growing with it (U-05).
  button.textContent = hasNext && task && date ? '完成并安排下一步' : '完成跟进';
}

// 周报分类面板：勾选“同步到周报”时展开，并在折叠标题旁亮出小标记。
document.addEventListener('DOMContentLoaded', function(){
  var pills = document.getElementById('reportCatPills');
  if(pills){
    pills.addEventListener('click', function(e){
      var p = e.target.closest('.cat-pill');
      if(!p) return;
      pills.querySelectorAll('.cat-pill').forEach(function(el){
        el.classList.remove('active');
        el.style.background = ''; el.style.color = 'var(--text-500)';
        el.style.border = '1px solid var(--border-200)';
      });
      p.classList.add('active');
      p.style.background = 'var(--brand-500)'; p.style.color = '#fff';
      p.style.border = 'none';
    });
  }
});

async function submitComplete() {
  if (_completeSubmitting) return;
  if (!beginWrite('complete')) return;
  try {
    await runSubmitComplete();
  } finally {
    endWrite('complete');
  }
}

async function runSubmitComplete() {
  var id = document.getElementById('completeReminderId').value;
  var content = document.getElementById('completeResult').value.trim();
  var direction = resolvedCommunicationDirection('complete');
  var hasNext = document.getElementById('completeHasNext').checked;
  var nextTask = hasNext ? document.getElementById('completeNextTask').value.trim() : '';
  var nextDate = hasNext ? document.getElementById('completeNextFollow').value.trim() : '';
  clearCompleteErrors();
  if (!content) {
    showCompleteResultError('请写下这次发生了什么');
    var textarea = document.getElementById('completeResult');
    if (textarea) textarea.focus();
    return;
  }
  if (hasNext && (!nextTask || !nextDate)) {
    showCompleteNextError('请填写下一步动作和日期');
    if (!nextTask) {
      setFieldInlineError('completeNextTask', 'completeNextError', '请填写下一步动作和日期');
      var taskInput = document.getElementById('completeNextTask');
      if (taskInput) taskInput.focus();
    } else {
      var dateChoices = document.getElementById('completeDateChoices');
      if (dateChoices) dateChoices.classList.add('is-invalid');
    }
    return;
  }
  var data = {
    activity_type: document.getElementById('completeActivityType').value,
    direction: direction,
    activity_content: content,
    activity_result: document.getElementById('completeOutcome').value.trim(),
    next_task: nextTask,
    next_follow_up: nextTask ? nextDate : '',
    is_reported: document.getElementById('completeIsReported').checked ? 1 : 0,
  };
  _completeSubmitting = true;
  setCompleteSubmitting(true);
  try {
    var saved = await api('/api/reminders/' + id, { method: 'PUT', body: JSON.stringify(data), silentError: true });
    if (!saved) {
      showCompleteSubmitError('没有保存成功，请检查登录状态后重试');
      return;
    }
    var nextEntry = null;
    if (saved.task_id && nextTask && nextDate) {
      nextEntry = {
        id: saved.task_id,
        customer_id: document.getElementById('completeModal').dataset.customerId || '',
        customer_name: document.getElementById('completeCustomerName').textContent || '',
        task_title: nextTask,
        content: nextTask,
        remind_date: nextDate
      };
    }
    closeModal('completeModal', true);
    try { refreshSourceListsAfterComplete(id, nextEntry); } catch (e) {}
    showCompleteUndoToast(saved, '已记录' + (nextTask && nextDate ? ' · 下一步 ' + formatChineseDate(nextDate) : ''));
  } catch (e) {
    showCompleteSubmitError((e && e.message) ? ('保存失败：' + e.message) : '保存失败，请稍后重试');
  } finally {
    _completeSubmitting = false;
    setCompleteSubmitting(false);
  }
}

// ========== ADD CUSTOMER MODALS ==========
function draftContactHtml(prefix, index) {
  var primary = index === 0;
  var fieldId = function(name) { return prefix + 'DraftContact' + index + '-' + name; };
  return '<div class="draft-contact-card" data-index="' + index + '"><div class="draft-contact-title"><strong>' + (primary ? '主要联系人' : '联系人 ' + (index + 1)) + '</strong>' +
    (!primary ? '<button type="button" class="text-action danger" onclick="this.closest(\'.draft-contact-card\').remove()">移除</button>' : '') + '</div>' +
    '<div class="form-row"><div class="form-group"><label class="form-label" for="' + fieldId('name') + '">姓名</label><input class="form-control draft-contact-name" id="' + fieldId('name') + '" placeholder="联系人姓名"></div><div class="form-group"><label class="form-label" for="' + fieldId('email') + '">邮箱</label><input type="email" class="form-control draft-contact-email" id="' + fieldId('email') + '" placeholder="name@company.com" onblur="dedupeDraftContactCards(\'' + prefix + '\')"></div></div>' +
    '<div class="form-group"><label class="form-label" for="' + fieldId('whatsapp') + '">WhatsApp</label><input class="form-control draft-contact-whatsapp" id="' + fieldId('whatsapp') + '" placeholder="含国家区号"></div>' +
    '<details class="draft-contact-more"><summary>更多联系方式</summary><div class="form-row"><div class="form-group"><label class="form-label" for="' + fieldId('title') + '">职位</label><input class="form-control draft-contact-title-input" id="' + fieldId('title') + '" placeholder="采购、负责人、技术等"></div><div class="form-group"><label class="form-label" for="' + fieldId('phone') + '">电话</label><input class="form-control draft-contact-phone" id="' + fieldId('phone') + '" placeholder="含国家区号"></div></div>' +
    '<div class="form-group"><label class="form-label" for="' + fieldId('linkedin') + '">LinkedIn</label><input class="form-control draft-contact-linkedin" id="' + fieldId('linkedin') + '" placeholder="个人主页链接"></div>' +
    '<div class="form-group"><label class="form-label" for="' + fieldId('channel') + '">首选联系方式</label><select class="form-control draft-contact-channel" id="' + fieldId('channel') + '"><option value="">暂不确定</option><option value="email">邮件</option><option value="whatsapp">WhatsApp</option><option value="phone">电话</option><option value="linkedin">LinkedIn</option></select></div></details></div>';
}

function resetDraftContacts(prefix) {
  var container = document.getElementById(prefix + 'DraftContacts');
  if (container) container.innerHTML = draftContactHtml(prefix, 0);
}

function toggleAddCustomerAdvanced(prefix) {
  var modal = document.getElementById(prefix === 'new' ? 'addNewCustomerModal' : 'addCustomerModal');
  if (!modal) return;
  var showing = modal.classList.toggle('show-add-advanced');
  var button = modal.querySelector('.add-more-toggle');
  if (button) {
    button.textContent = showing ? '收起' : '更多资料';
    button.setAttribute('aria-expanded', String(showing));
  }
}

function normalizeEmailList(text) {
  return Array.from(new Set(String(text || '').split(/[\s,;]+/).map(function(value) {
    return value.trim().toLowerCase();
  }).filter(Boolean)));
}

var _emailImportTimers = {};
var _emailVerificationPollers = {};
var _smartFillTimer = null;
function scheduleSmartFillCustomer(type) {
  clearTimeout(_smartFillTimer);
  _smartFillTimer = setTimeout(function() { smartFillCustomer(type); }, 250);
}
function scheduleEmailImport(prefix) {
  clearTimeout(_emailImportTimers[prefix]);
  _emailImportTimers[prefix] = setTimeout(function() {
    if (prefix === 'bulk') addBulkContacts();
    else importDraftEmails(prefix);
  }, 350);
}

function renderEmailValidation(panelId, result) {
  var panel = document.getElementById(panelId);
  if (!panel) return;
  var counts = result.counts || {};
  var items = result.results || [];
  panel.hidden = false;
  panel.innerHTML = '<strong>邮箱可发送性检查：可尝试发送 ' + Number(counts.valid || 0) + ' · 需核对 ' + Number(counts.suspicious || 0) + ' · 无法发送 ' + Number(counts.invalid || 0) + ' · 已存在 ' + Number(counts.duplicate || 0) + '</strong>' +
    '<div class="email-validation-items">' + items.map(function(item) {
      var meta = [item.confidence === 'high' ? '高置信' : item.confidence === 'medium' ? '中等置信' : '', item.address_type === 'role_account' ? '部门邮箱' : item.address_type === 'free_provider' ? '免费邮箱' : ''].filter(Boolean).join(' · ');
      return '<div class="email-validation-item email-' + escapeHtml(item.status) + '"><span class="email-status">' + escapeHtml(item.category || item.status) + '</span><div><b>' + escapeHtml(item.normalized || item.email) + '</b><small>' + escapeHtml([meta, (item.reasons || [item.reason]).join('；')].filter(Boolean).join('：')) + '</small></div></div>';
    }).join('') + '</div>';
}

// ========== Email verify panel ==========
var _emailVerifyTiers = [
  { key: 'deliverable', label: '确定可发' },
  { key: 'possible', label: '可能可发' },
  { key: 'uncertain', label: '不确定' },
  { key: 'undeliverable', label: '不可发' }
];
var _emailVerifyRows = {};
var _emailVerifyOrder = [];
var _emailVerifyPending = {};
var _emailVerifyScanned = [];
var _emailVerifySmtpConfigured = false;
var _emailVerifyBusy = '';
var _emailVerifyToken = 0;
var _emailVerifyMax = 500;
var _emailVerifyChunkSize = 40;

function emailVerifyTierLabel(tier) {
  for (var i = 0; i < _emailVerifyTiers.length; i++) {
    if (_emailVerifyTiers[i].key === tier) return _emailVerifyTiers[i].label;
  }
  return '不确定';
}

function emailVerifyIsSendable(tier) {
  return tier === 'deliverable' || tier === 'possible';
}

function emailVerifyShortTime(value) {
  var text = String(value || '').trim();
  if (!text) return '';
  return text.length > 16 ? text.slice(0, 16) : text;
}

function parseEmailVerifyInput(text) {
  var seen = {};
  var pairs = [];
  var uniqueCount = 0;
  String(text || '').split(/[\s,;]+/).forEach(function(value) {
    var entered = String(value || '').trim();
    var key = entered.toLowerCase();
    if (!key || seen[key]) return;
    seen[key] = true;
    uniqueCount += 1;
    if (pairs.length < _emailVerifyMax) pairs.push({ key: key, email: entered });
  });
  return { pairs: pairs, uniqueCount: uniqueCount, truncated: uniqueCount > _emailVerifyMax };
}

function emailVerifyFriendlyError(error) {
  if (!error) return '未知错误';
  if (error.kind === 'network') return '网络中断，无法连接服务器';
  if (error.kind === 'permission' || error.status === 403) return '当前账号没有权限使用邮箱核验';
  if (error.kind === 'parse') return '服务返回的数据不完整';
  if (error.kind === 'auth' || error.status === 401) return '登录已过期，请重新登录';
  if (error.status && error.status >= 500) return '服务暂时不可用，请稍后再试';
  return error.message || '请求失败';
}

function setEmailVerifyStatus(message, isError) {
  var el = document.getElementById('emailVerifyStatus');
  if (!el) return;
  el.textContent = message || '';
  el.classList.toggle('is-error', !!isError);
}

function openEmailVerifyPanel() {
  if (!document.getElementById('emailVerifyModal')) return;
  updateEmailVerifyControls();
  openModal('emailVerifyModal');
}

function clearEmailVerifyPanel() {
  if (_emailVerifyBusy) return;
  _emailVerifyToken++;
  var input = document.getElementById('emailVerifyInput');
  if (input) {
    input.value = '';
    input.focus();
  }
  _emailVerifyRows = {};
  _emailVerifyOrder = [];
  _emailVerifyPending = {};
  _emailVerifyScanned = [];
  _emailVerifySmtpConfigured = false;
  updateEmailVerifyControls();
  renderEmailVerifyResults();
  setEmailVerifyStatus('', false);
}

function onEmailVerifyInputChange() {
  if (_emailVerifyBusy) return;
  if (!_emailVerifyOrder.length && !_emailVerifyScanned.length) return;
  var input = document.getElementById('emailVerifyInput');
  var parsed = parseEmailVerifyInput(input ? input.value : '');
  var currentKeys = parsed.pairs.map(function(pair) { return pair.key; });
  var scannedKeys = _emailVerifyScanned.map(function(pair) { return pair.key; });
  if (currentKeys.length === scannedKeys.length && currentKeys.every(function(key, index) { return key === scannedKeys[index]; })) return;
  _emailVerifyToken++;
  _emailVerifyRows = {};
  _emailVerifyOrder = [];
  _emailVerifyPending = {};
  _emailVerifyScanned = [];
  _emailVerifySmtpConfigured = false;
  updateEmailVerifyControls();
  renderEmailVerifyResults();
  setEmailVerifyStatus('', false);
}

function emailVerifyRowsForTier(tier) {
  return _emailVerifyOrder.map(function(key) { return _emailVerifyRows[key]; }).filter(function(row) {
    return row && row.state === 'done' && row.tier === tier;
  });
}

function emailVerifyPendingRows() {
  return _emailVerifyOrder.map(function(key) { return _emailVerifyRows[key]; }).filter(function(row) {
    return row && row.state !== 'done';
  });
}

function emailVerifySelectedSendable() {
  return _emailVerifyOrder.map(function(key) { return _emailVerifyRows[key]; }).filter(function(row) {
    return row && row.state === 'done' && emailVerifyIsSendable(row.tier) && row.checked !== false;
  });
}

function updateEmailVerifyGroupCopyButtons() {
  _emailVerifyTiers.forEach(function(tier) {
    var button = document.querySelector('#emailVerifyResults .ev-group-copy[data-tier="' + tier.key + '"]');
    if (!button) return;
    var rows = emailVerifyRowsForTier(tier.key);
    if (emailVerifyIsSendable(tier.key)) {
      rows = rows.filter(function(row) { return row.checked !== false; });
    }
    button.disabled = !!_emailVerifyBusy || !rows.length;
    button.textContent = '复制本组（' + rows.length + '）';
  });
}

function updateEmailVerifyControls() {
  var runButton = document.getElementById('emailVerifyRunButton');
  var deepButton = document.getElementById('emailVerifyDeepButton');
  var clearButton = document.getElementById('emailVerifyClearButton');
  var copyButton = document.getElementById('emailVerifyCopySendable');
  var csvButton = document.getElementById('emailVerifyExportCsv');
  var summary = document.getElementById('emailVerifySummary');
  var countsEl = document.getElementById('emailVerifyCounts');
  var input = document.getElementById('emailVerifyInput');
  var hasCompleted = _emailVerifyOrder.some(function(key) {
    return _emailVerifyRows[key] && _emailVerifyRows[key].state === 'done';
  });
  var selected = emailVerifySelectedSendable().length;
  if (input) input.readOnly = !!_emailVerifyBusy;
  if (runButton) {
    runButton.disabled = !!_emailVerifyBusy;
    runButton.textContent = _emailVerifyBusy === 'scan' ? '正在核验…' : '核验邮箱';
    runButton.classList.toggle('btn-primary', !hasCompleted);
  }
  if (deepButton) {
    deepButton.disabled = !!_emailVerifyBusy || !hasCompleted || !_emailVerifySmtpConfigured;
    deepButton.textContent = _emailVerifyBusy === 'deep' ? '正在深度核验…' : '深度核验（SMTP）';
    deepButton.title = !_emailVerifySmtpConfigured ? '深度核验尚未配置 SMTP 探测' : (!hasCompleted ? '先核验邮箱后使用' : '');
  }
  if (clearButton) clearButton.disabled = !!_emailVerifyBusy;
  if (summary) summary.hidden = !_emailVerifyOrder.length;
  if (countsEl) {
    var counts = { deliverable: 0, possible: 0, uncertain: 0, undeliverable: 0 };
    _emailVerifyOrder.forEach(function(key) {
      var row = _emailVerifyRows[key];
      if (row && row.state === 'done' && counts[row.tier] !== undefined) counts[row.tier] += 1;
    });
    countsEl.innerHTML = _emailVerifyTiers.map(function(tier) {
      return '<span class="ev-count-item">' + tier.label + ' <b>' + counts[tier.key] + '</b></span>';
    }).join('');
  }
  if (copyButton) {
    copyButton.disabled = !selected || !!_emailVerifyBusy;
    copyButton.textContent = '复制可发送地址（' + selected + '）';
    copyButton.classList.toggle('btn-primary', hasCompleted);
  }
  if (csvButton) csvButton.disabled = !!_emailVerifyBusy || !hasCompleted;
  updateEmailVerifyGroupCopyButtons();
}

function emailVerifyRowHtml(row) {
  if (!row || row.state !== 'done') {
    var failed = row && row.state === 'failed';
    return '<div class="ev-row ev-row-pending">' +
      '<span class="ev-check-slot" aria-hidden="true"></span>' +
      '<div class="ev-main"><button type="button" class="ev-email" data-email="' + escapeHtml(row ? row.email : '') + '" onclick="copyEmailVerifyRow(this)" title="点击复制这个邮箱">' + escapeHtml(row ? row.email : '') + '</button>' +
      '<p class="ev-reason">' + (failed ? '未完成核验，请重新核验' : '正在核验…') + '</p></div>' +
      '<div class="ev-side"><span class="ev-tier ev-tier-pending">' + (failed ? '未完成' : '核验中') + '</span></div></div>';
  }
  var sendable = emailVerifyIsSendable(row.tier);
  var checkHtml = sendable
    ? '<label class="ev-check-wrap" title="勾选后会包含在复制结果里"><input type="checkbox" class="ev-check" data-key="' + escapeHtml(row.key) + '" onchange="toggleEmailVerifyRow(this)"' + (row.checked !== false ? ' checked' : '') + ' aria-label="包含 ' + escapeHtml(row.email) + '"></label>'
    : '<span class="ev-check-slot" aria-hidden="true"></span>';
  var metaParts = [];
  if (row.smtp_checked) metaParts.push('SMTP 已核验');
  var time = emailVerifyShortTime(row.checked_at);
  if (time) metaParts.push(time);
  var note = row.deep_status === 'rate_limited' ? (row.deep_message || '本小时深度核验次数已用完，稍后再试') : '';
  return '<div class="ev-row" data-email-row="' + escapeHtml(row.key) + '">' +
    checkHtml +
    '<div class="ev-main"><button type="button" class="ev-email" data-email="' + escapeHtml(row.email) + '" onclick="copyEmailVerifyRow(this)" title="点击复制这个邮箱">' + escapeHtml(row.email) + '</button>' +
    '<p class="ev-reason">' + escapeHtml(row.reason || '') + '</p>' +
    (note ? '<p class="ev-note">' + escapeHtml(note) + '</p>' : '') +
    '</div>' +
    '<div class="ev-side"><span class="ev-tier ev-tier-' + escapeHtml(row.tier) + '">' + escapeHtml(row.label || emailVerifyTierLabel(row.tier)) + '</span>' +
    (metaParts.length ? '<span class="ev-meta">' + escapeHtml(metaParts.join(' · ')) + '</span>' : '') +
    '</div></div>';
}

function renderEmailVerifyResults() {
  var container = document.getElementById('emailVerifyResults');
  if (!container) return;
  if (!_emailVerifyOrder.length) {
    container.innerHTML = '';
    updateEmailVerifyGroupCopyButtons();
    return;
  }
  var html = '';
  var pendingRows = emailVerifyPendingRows();
  if (pendingRows.length) {
    var allFailed = pendingRows.every(function(row) { return row.state === 'failed'; });
    html += '<section class="ev-group ev-group-pending"><div class="ev-group-head"><h4>' + (allFailed ? '未完成' : '正在核验') +
      '<span class="ev-group-count">' + pendingRows.length + '</span></h4></div>' +
      pendingRows.map(emailVerifyRowHtml).join('') + '</section>';
  }
  _emailVerifyTiers.forEach(function(tier) {
    var rows = emailVerifyRowsForTier(tier.key);
    if (!rows.length) return;
    html += '<section class="ev-group" data-tier="' + tier.key + '"><div class="ev-group-head"><h4>' + tier.label +
      '<span class="ev-group-count">' + rows.length + '</span></h4>' +
      '<button type="button" class="ev-group-copy" data-tier="' + tier.key + '" onclick="copyEmailVerifyGroup(this)">复制本组</button></div>' +
      rows.map(emailVerifyRowHtml).join('') + '</section>';
  });
  container.innerHTML = html;
  updateEmailVerifyGroupCopyButtons();
}

function applyEmailVerifyResults(keys, results) {
  results = results || [];
  keys.forEach(function(key, index) {
    var item = results[index];
    if (!item) return;
    var tier = item.panel_tier || 'uncertain';
    var prev = _emailVerifyRows[key] || { email: key };
    var sendable = emailVerifyIsSendable(tier);
    var keepChecked = prev && emailVerifyIsSendable(prev.tier) ? prev.checked !== false : true;
    delete _emailVerifyPending[key];
    _emailVerifyRows[key] = {
      key: key,
      email: item.email || prev.email || key,
      state: 'done',
      tier: tier,
      label: item.panel_label || emailVerifyTierLabel(tier),
      reason: item.panel_reason || '',
      checked_at: item.checked_at || '',
      smtp_checked: !!item.panel_smtp_checked,
      deep_status: item.deep_status || '',
      deep_message: item.panel_deep_message || '',
      checked: sendable ? keepChecked : false
    };
  });
}

async function runEmailVerifyScan() {
  if (_emailVerifyBusy) return;
  var input = document.getElementById('emailVerifyInput');
  var parsed = parseEmailVerifyInput(input ? input.value : '');
  if (!parsed.pairs.length) {
    setEmailVerifyStatus('请先粘贴至少一个邮箱地址', true);
    showToast('请先粘贴至少一个邮箱地址', 'warning');
    if (input) input.focus();
    return;
  }
  var token = ++_emailVerifyToken;
  var enteredByKey = {};
  _emailVerifyOrder = parsed.pairs.map(function(pair) {
    enteredByKey[pair.key] = pair.email;
    return pair.key;
  });
  _emailVerifyRows = {};
  _emailVerifyPending = {};
  _emailVerifyScanned = parsed.pairs.slice();
  parsed.pairs.forEach(function(pair) {
    _emailVerifyRows[pair.key] = { key: pair.key, email: pair.email, state: 'pending', checked: false };
    _emailVerifyPending[pair.key] = true;
  });
  _emailVerifySmtpConfigured = false;
  _emailVerifyBusy = 'scan';
  updateEmailVerifyControls();
  renderEmailVerifyResults();
  var total = _emailVerifyOrder.length;
  var done = 0;
  var failed = false;
  var failureMessage = '';
  setEmailVerifyStatus(parsed.truncated
    ? ('一次最多核验 ' + _emailVerifyMax + ' 个地址，已保留前 ' + _emailVerifyMax + ' 个。正在核验 0/' + total + '…')
    : ('正在核验 0/' + total + '…'), false);
  for (var start = 0; start < _emailVerifyOrder.length; start += _emailVerifyChunkSize) {
    if (token !== _emailVerifyToken) return;
    var keys = _emailVerifyOrder.slice(start, start + _emailVerifyChunkSize);
    try {
      var data = await api('/api/emails/verify-panel/scan', {
        method: 'POST',
        body: JSON.stringify({ emails: keys.map(function(key) { return enteredByKey[key]; }) }),
        silentError: true
      });
      if (token !== _emailVerifyToken) return;
      _emailVerifySmtpConfigured = !!(data && data.smtp_configured);
      applyEmailVerifyResults(keys, (data && data.results) || []);
      done += keys.length;
      updateEmailVerifyControls();
      renderEmailVerifyResults();
      if (done < total) setEmailVerifyStatus('正在核验 ' + done + '/' + total + '…', false);
    } catch (e) {
      if (token !== _emailVerifyToken) return;
      failed = true;
      failureMessage = emailVerifyFriendlyError(e);
      Object.keys(_emailVerifyPending).forEach(function(key) {
        if (_emailVerifyRows[key] && _emailVerifyRows[key].state === 'pending') _emailVerifyRows[key].state = 'failed';
      });
      _emailVerifyPending = {};
      break;
    }
  }
  if (token !== _emailVerifyToken) return;
  _emailVerifyBusy = '';
  updateEmailVerifyControls();
  renderEmailVerifyResults();
  if (failed) {
    var remaining = Math.max(0, total - done);
    setEmailVerifyStatus('核验中断：' + failureMessage + '。已完成 ' + done + '/' + total + ' 个，剩余 ' + remaining + ' 个未完成，请重试。', true);
    showToast('邮箱核验中断：' + escapeHtml(failureMessage), 'error');
  } else if (parsed.truncated) {
    setEmailVerifyStatus('已核验 ' + done + ' 个地址（超出上限的未核验）。', false);
  } else {
    setEmailVerifyStatus('已核验 ' + done + ' 个地址。', false);
  }
}

async function runEmailVerifyDeep() {
  if (_emailVerifyBusy) return;
  if (!_emailVerifyScanned.length) {
    setEmailVerifyStatus('请先核验邮箱', true);
    return;
  }
  if (!_emailVerifySmtpConfigured) {
    setEmailVerifyStatus('深度核验尚未配置 SMTP 探测。', true);
    return;
  }
  var token = ++_emailVerifyToken;
  _emailVerifyBusy = 'deep';
  updateEmailVerifyControls();
  var groups = [];
  var byDomain = {};
  _emailVerifyScanned.forEach(function(pair) {
    var email = String(pair.email || '').trim();
    var at = email.lastIndexOf('@');
    var domain = at >= 0 ? email.slice(at + 1).toLowerCase() : '';
    if (!byDomain[domain]) {
      byDomain[domain] = [];
      groups.push(domain);
    }
    byDomain[domain].push(pair);
  });
  var total = groups.length;
  var done = 0;
  var remaining = 0;
  var rateLimited = false;
  var failure = '';
  try {
    for (var i = 0; i < groups.length; i++) {
      if (token !== _emailVerifyToken) return;
      var pairs = byDomain[groups[i]];
      setEmailVerifyStatus('正在深度核验（SMTP） ' + done + '/' + total + '…', false);
      var data;
      try {
        data = await api('/api/emails/verify-panel/deep', {
          method: 'POST',
          body: JSON.stringify({ emails: pairs.map(function(pair) { return pair.email; }) }),
          silentError: true
        });
      } catch (e) {
        if (token !== _emailVerifyToken) return;
        if (e && e.code === 'rate_limited') {
          rateLimited = true;
          var minutes = Math.max(1, Math.ceil(Number(e.retry_after_seconds || 3600) / 60));
          var limitText = e.limit ? ('每个成员每小时最多 ' + e.limit + ' 个域名') : '本小时上限';
          failure = '深度核验次数已达上限（' + limitText + '），约 ' + minutes + ' 分钟后再试。';
          showToast('深度核验次数已达上限，请稍后再试', 'warning');
        } else if (e && e.code === 'smtp_not_configured') {
          _emailVerifySmtpConfigured = false;
          updateEmailVerifyControls();
          failure = '深度核验尚未配置 SMTP 探测。';
        } else {
          var friendly = emailVerifyFriendlyError(e);
          failure = '深度核验失败：' + friendly + '。';
          showToast('深度核验失败：' + escapeHtml(friendly), 'error');
        }
        break;
      }
      if (token !== _emailVerifyToken) return;
      _emailVerifySmtpConfigured = !!(data && data.smtp_configured);
      applyEmailVerifyResults(pairs.map(function(pair) { return pair.key; }), (data && data.results) || []);
      if (data && data.remaining_domain_probes != null) remaining = data.remaining_domain_probes;
      done += 1;
      renderEmailVerifyResults();
      if (data && data.rate_limited) {
        rateLimited = true;
        failure = '本小时深度核验次数已用完，部分地址未深度核验。';
        break;
      }
    }
    _emailVerifyBusy = '';
    updateEmailVerifyControls();
    renderEmailVerifyResults();
    if (failure) {
      if (rateLimited && remaining === 0 && done === 0) {
        setEmailVerifyStatus(failure, true);
      } else if (rateLimited) {
        setEmailVerifyStatus(failure + ' 已完成 ' + done + '/' + total + ' 组，剩余 ' + remaining + ' 次。', false);
      } else {
        setEmailVerifyStatus(failure + ' 已完成 ' + done + '/' + total + ' 组。', true);
      }
    } else {
      setEmailVerifyStatus('深度核验完成，本小时还可核验 ' + remaining + ' 个域名。', false);
    }
  } finally {
    if (token === _emailVerifyToken && _emailVerifyBusy === 'deep') {
      _emailVerifyBusy = '';
      updateEmailVerifyControls();
    }
  }
}

function toggleEmailVerifyRow(checkbox) {
  var key = checkbox && checkbox.getAttribute('data-key');
  var row = key && _emailVerifyRows[key];
  if (!row) return;
  row.checked = !!checkbox.checked;
  updateEmailVerifyControls();
}

function emailVerifyCopyWithToast(text, message) {
  return entryCopyText(text).then(function(copied) {
    if (copied) showToast(message, 'success');
    else showToast('复制失败，请手动选择地址', 'error');
    return copied;
  });
}

function copyEmailVerifyRow(button) {
  var email = button && button.getAttribute('data-email');
  if (!email) return;
  emailVerifyCopyWithToast(email, '已复制 ' + escapeHtml(email));
}

function copyEmailVerifySendable() {
  var rows = emailVerifySelectedSendable();
  if (!rows.length) {
    showToast('没有勾选可发送的地址', 'warning');
    return;
  }
  var seen = {};
  var list = [];
  rows.forEach(function(row) {
    var address = String(row.email || '').trim();
    var key = address.toLowerCase();
    if (!key || seen[key]) return;
    seen[key] = true;
    list.push(address);
  });
  if (!list.length) return;
  emailVerifyCopyWithToast(list.join('\n'), '已复制 ' + list.length + ' 个可发送地址');
}

function copyEmailVerifyGroup(button) {
  var tier = button && button.getAttribute('data-tier');
  if (!tier) return;
  var rows = emailVerifyRowsForTier(tier);
  if (emailVerifyIsSendable(tier)) {
    rows = rows.filter(function(row) { return row.checked !== false; });
  }
  if (!rows.length) {
    showToast(emailVerifyIsSendable(tier) ? '本组没有勾选地址' : '本组没有地址', 'warning');
    return;
  }
  var seen = {};
  var list = [];
  rows.forEach(function(row) {
    var address = String(row.email || '').trim();
    var key = address.toLowerCase();
    if (!key || seen[key]) return;
    seen[key] = true;
    list.push(address);
  });
  if (!list.length) return;
  emailVerifyCopyWithToast(list.join('\n'), '已复制「' + escapeHtml(emailVerifyTierLabel(tier)) + '」' + list.length + ' 个地址');
}

function emailVerifyCsvCell(value) {
  var text = String(value == null ? '' : value);
  return '"' + text.replace(/"/g, '""') + '"';
}

function exportEmailVerifyCsv() {
  var rows = _emailVerifyOrder.map(function(key) { return _emailVerifyRows[key]; }).filter(function(row) {
    return row && row.state === 'done';
  });
  if (!rows.length) {
    showToast('还没有可导出的核验结果', 'warning');
    return;
  }
  var lines = ['邮箱,结论,理由,核验时间'];
  rows.forEach(function(row) {
    lines.push([row.email, row.label || emailVerifyTierLabel(row.tier), row.reason || '', row.checked_at || '']
      .map(emailVerifyCsvCell).join(','));
  });
  var blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  var url = URL.createObjectURL(blob);
  var link = document.createElement('a');
  var now = new Date();
  var pad = function(value) { return (value < 10 ? '0' : '') + value; };
  link.href = url;
  link.download = '邮箱核验-' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + '.csv';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
  showToast('已导出 ' + rows.length + ' 条核验结果', 'success');
}

function contactEmailVerificationHtml(contact) {
  var contactId = Number(contact && contact.id);
  var verification = contact && contact.email_verification;
  if (!verification) {
    return '<div class="cw-ev" data-contact-ev="' + contactId + '">' +
      '<span class="cw-ev-tier cw-ev-none">未核验</span>' +
      '<span class="cw-ev-meta"><button type="button" class="cw-link cw-ev-recheck" onclick="recheckContactEmail(' + contactId + ', this)">核验</button></span></div>';
  }
  var tier = String(verification.panel_tier || 'uncertain');
  var time = emailVerifyShortTime(verification.checked_at);
  return '<div class="cw-ev" data-contact-ev="' + contactId + '">' +
    '<span class="cw-ev-tier cw-ev-' + escapeHtml(tier) + '">' + escapeHtml(verification.panel_label || emailVerifyTierLabel(tier)) + '</span>' +
    '<span class="cw-ev-reason">' + escapeHtml(verification.panel_reason || '') + '</span>' +
    '<span class="cw-ev-meta">' + (time ? '<time title="上次核验时间">' + escapeHtml(time) + '</time>' : '') +
    '<button type="button" class="cw-link cw-ev-recheck" onclick="recheckContactEmail(' + contactId + ', this)">重新核验</button></span></div>';
}

async function recheckContactEmail(contactId, button) {
  if (!_customerDetailCache || !Array.isArray(_customerDetailCache.contacts)) return;
  contactId = Number(contactId);
  var contact = _customerDetailCache.contacts.find(function(item) { return Number(item.id) === contactId; });
  if (!contact) return;
  var email = String(contact.email || '').trim();
  if (!email) {
    showToast('这个联系人没有邮箱', 'warning');
    return;
  }
  var hadVerification = !!contact.email_verification;
  if (button) {
    button.disabled = true;
    button.textContent = '核验中…';
  }
  var scope = beginCustomerScope(_customerDetailCache.id);
  try {
    var data = await api('/api/emails/verify-panel/scan', {
      method: 'POST',
      body: JSON.stringify({ emails: [email], force: true }),
      silentError: true
    });
    if (!liveCustomerCache(scope)) return;
    var fresh = data && data.results && data.results[0];
    if (!fresh) throw new Error('没有返回核验结果');
    var cache = liveCustomerCache(scope);
    var target = (cache.contacts || []).find(function(item) { return Number(item.id) === contactId; });
    if (!target) return;
    target.email_verification = fresh;
    var node = document.querySelector('#contactsList .cw-ev[data-contact-ev="' + contactId + '"]');
    if (node) node.outerHTML = contactEmailVerificationHtml(target);
    else if (!_editingContactId) renderContacts(cache.contacts);
    showToast('已完成核验', 'success');
  } catch (e) {
    if (button && button.isConnected) {
      button.disabled = false;
      button.textContent = hadVerification ? '重新核验' : '核验';
    }
    showToast('核验失败：' + escapeHtml(emailVerifyFriendlyError(e)), 'error');
  }
}

function removeDraftContactsByEmail(prefix, emails) {
  var blocked = new Set((emails || []).map(function(email) { return String(email || '').toLowerCase(); }));
  if (!blocked.size) return 0;
  var container = document.getElementById(prefix + 'DraftContacts');
  if (!container) return 0;
  var removed = 0;
  container.querySelectorAll('.draft-contact-card').forEach(function(card) {
    var input = card.querySelector('.draft-contact-email');
    if (input && blocked.has(String(input.value || '').trim().toLowerCase())) {
      card.remove();
      removed += 1;
    }
  });
  return removed;
}

function watchDraftEmailVerification(prefix, emails, attempts) {
  var pending = Array.from(new Set((emails || []).filter(Boolean)));
  if (!pending.length || attempts >= 12) return;
  clearTimeout(_emailVerificationPollers[prefix]);
  _emailVerificationPollers[prefix] = setTimeout(async function() {
    try {
      var query = pending.map(function(email) { return 'email=' + encodeURIComponent(email); }).join('&');
      var progress = await api('/api/emails/verification-jobs?' + query);
      var invalid = (progress.jobs || []).filter(function(job) {
        return ['invalid_address', 'invalid_domain', 'domain_does_not_accept_mail', 'invalid_mailbox'].indexOf(job.deliverability_status) >= 0;
      }).map(function(job) { return job.email; });
      var removed = removeDraftContactsByEmail(prefix, invalid);
      if (removed) showToast('已自动移除 ' + removed + ' 个无法发送的邮箱', 'warning');
      var stillPending = (progress.jobs || []).filter(function(job) {
        return job.job_status === 'queued' || job.job_status === 'running';
      }).map(function(job) { return job.email; });
      if (stillPending.length) watchDraftEmailVerification(prefix, stillPending, attempts + 1);
    } catch (e) {}
  }, 3000);
}

async function importDraftEmails(prefix) {
  var input = document.getElementById(prefix + 'DraftEmailImport');
  if (!input) return;
  var emails = normalizeEmailList(input.value);
  if (!emails.length) { showToast('没有找到有效邮箱', 'warning'); return; }
  var validationPanel = document.getElementById(prefix + 'EmailValidation');
  validationPanel.hidden = false;
  validationPanel.innerHTML = '<strong>正在检查邮箱可发送性…</strong><span>检查格式、邮件路由、一次性邮箱、免费邮箱和部门邮箱</span>';
  try {
    var result = await api('/api/emails/validate', { method: 'POST', body: JSON.stringify({ emails: emails }) });
    var accepted = (result.results || []).filter(function(item) {
      return item.status === 'valid' || item.status === 'suspicious';
    });
    var invalidEmails = (result.results || []).filter(function(item) {
      return item.status === 'invalid';
    }).map(function(item) { return item.normalized || item.email; });
    var existing = collectDraftContacts(prefix);
    var existingEmails = existing.map(function(contact) { return String(contact.email || '').toLowerCase(); });
    accepted.forEach(function(item) {
      var normalized = item.normalized || item.email;
      if (existingEmails.indexOf(normalized) >= 0) return;
      existing.push({ name: normalized.split('@')[0], email: normalized, preferred_channel: 'email', contact_type: 'person' });
      existingEmails.push(normalized);
    });
    applyDraftContacts(prefix, existing);
    var removed = removeDraftContactsByEmail(prefix, invalidEmails);
    input.value = '';
    renderEmailValidation(prefix + 'EmailValidation', result);
    var queuedCount = (result.results || []).filter(function(item) { return item.smtp_job_status === 'queued' || item.smtp_job_status === 'running'; }).length;
    var queuedEmails = (result.results || []).filter(function(item) { return item.smtp_job_status === 'queued' || item.smtp_job_status === 'running'; }).map(function(item) { return item.normalized || item.email; });
    if (queuedEmails.length) watchDraftEmailVerification(prefix, queuedEmails, 0);
    showToast((accepted.length ? ('已自动添加 ' + accepted.length + ' 个邮箱') : '未添加可用邮箱') + (removed ? ('；已移除 ' + removed + ' 个无效邮箱') : '') + (queuedCount ? ('；' + queuedCount + ' 个继续后台复核') : ''), accepted.length ? 'success' : 'warning');
  } catch (e) {
    validationPanel.innerHTML = '<strong>邮箱验证失败</strong><span>' + escapeHtml(e.message || '请稍后重试') + '</span>';
  }
}

function addDraftContact(prefix) {
  var container = document.getElementById(prefix + 'DraftContacts');
  if (!container) return;
  var index = container.querySelectorAll('.draft-contact-card').length;
  container.insertAdjacentHTML('beforeend', draftContactHtml(prefix, index));
}

function collectDraftContacts(prefix) {
  var container = document.getElementById(prefix + 'DraftContacts');
  if (!container) return [];
  var contacts = Array.from(container.querySelectorAll('.draft-contact-card')).map(function(card) {
    return {
      name: card.querySelector('.draft-contact-name').value.trim(),
      title: card.querySelector('.draft-contact-title-input').value.trim(),
      email: card.querySelector('.draft-contact-email').value.trim(),
      phone: card.querySelector('.draft-contact-phone').value.trim(),
      whatsapp: card.querySelector('.draft-contact-whatsapp').value.trim(),
      linkedin: card.querySelector('.draft-contact-linkedin').value.trim(),
      preferred_channel: card.querySelector('.draft-contact-channel').value,
      contact_type: 'person'
    };
  }).filter(function(contact) { return contact.name || contact.email || contact.phone || contact.whatsapp || contact.linkedin; });
  return mergeDraftContactsByEmail(contacts);
}

function mergeDraftContactsByEmail(contacts) {
  var merged = [];
  var byEmail = {};
  var genericNames = ['公司公共邮箱', '公共邮箱', '联系人', 'contact', 'info'];
  (contacts || []).forEach(function(contact) {
    var copy = Object.assign({}, contact);
    copy.email = String(copy.email || '').trim().toLowerCase();
    var key = copy.email;
    if (!key || !byEmail[key]) {
      merged.push(copy);
      if (key) byEmail[key] = copy;
      return;
    }
    var target = byEmail[key];
    ['name', 'title', 'phone', 'whatsapp', 'linkedin', 'preferred_channel', 'contact_type'].forEach(function(field) {
      if (!target[field] && copy[field]) target[field] = copy[field];
    });
    if (copy.name && genericNames.indexOf(String(target.name || '').toLowerCase()) >= 0 && genericNames.indexOf(copy.name.toLowerCase()) < 0) target.name = copy.name;
  });
  return merged;
}

function dedupeDraftContactCards(prefix) {
  var container = document.getElementById(prefix + 'DraftContacts');
  if (!container) return;
  var emails = Array.from(container.querySelectorAll('.draft-contact-email')).map(function(input) {
    return String(input.value || '').trim().toLowerCase();
  }).filter(Boolean);
  var hasDuplicate = (new Set(emails)).size < emails.length;
  if (!hasDuplicate) return;
  var contacts = collectDraftContacts(prefix);
  applyDraftContacts(prefix, contacts);
  showToast('相同邮箱已合并为一个联系人', 'success');
}

function validateDraftContacts(contacts) {
  var invalid = (contacts || []).find(function(contact) {
    return contact.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email);
  });
  if (invalid) {
    showToast('联系人邮箱格式不正确：' + invalid.email, 'warning');
    return false;
  }
  return true;
}

function applyDraftContacts(prefix, contacts) {
  if (!contacts || !contacts.length) return;
  var container = document.getElementById(prefix + 'DraftContacts');
  if (!container) return;
  contacts = mergeDraftContactsByEmail(contacts);
  resetDraftContacts(prefix);
  for (var i = 1; i < contacts.length; i++) addDraftContact(prefix);
  var cards = document.querySelectorAll('#' + prefix + 'DraftContacts .draft-contact-card');
  contacts.forEach(function(contact, index) {
    var card = cards[index];
    if (!card) return;
    card.querySelector('.draft-contact-name').value = contact.name || '';
    card.querySelector('.draft-contact-title-input').value = contact.title || '';
    card.querySelector('.draft-contact-email').value = contact.email || '';
    card.querySelector('.draft-contact-phone').value = contact.phone || '';
    card.querySelector('.draft-contact-whatsapp').value = contact.whatsapp || '';
    card.querySelector('.draft-contact-linkedin').value = contact.linkedin || '';
    card.querySelector('.draft-contact-channel').value = contact.preferred_channel || (contact.email ? 'email' : (contact.whatsapp ? 'whatsapp' : ''));
  });
  var manualEntry = container.closest('.manual-contact-entry');
  if (manualEntry) manualEntry.open = true;
}

function openAddCustomerModal() {
  document.getElementById('addCustomerModal').classList.remove('show-add-advanced');
  var advancedToggle = document.getElementById('addCustomerModal').querySelector('.add-more-toggle');
  if (advancedToggle) { advancedToggle.textContent = '更多资料'; advancedToggle.setAttribute('aria-expanded', 'false'); }
  document.getElementById('addExistName').value = '';
  document.getElementById('addExistWebsite').value = '';
  document.getElementById('addExistTags').value = '';
  document.getElementById('addExistLevel').value = 'C';
  document.getElementById('addExistType').value = '';
  document.getElementById('addExistField').value = '';
  document.getElementById('addExistBusinessStage').value = '';
  document.getElementById('addExistSource').value = '';
  document.getElementById('addExistSourceDetail').value = '';
  document.getElementById('addExistNextFollow').value = '';
  document.getElementById('addExistProfile').value = '';
  document.getElementById('addExistNotes').value = '';
  document.getElementById('addExistCountry').value = '';
  resetDraftContacts('exist');
  document.getElementById('existSmartFillReview').hidden = true;
  document.getElementById('existSmartFillReview').className = 'smart-fill-review';
  var recognitionSummary = document.getElementById('existRecognitionSummary');
  if (recognitionSummary) { recognitionSummary.hidden = true; recognitionSummary.innerHTML = ''; }
  _pendingSmartFill = null;
  // Invalidate any in-flight 自动识别 so its preview cannot pop up later over an
  // unrelated page (or a reopened modal for another customer).
  _smartFillRequestToken++;
  setFieldInlineError('addExistName', 'addExistNameError', '');
  openModal('addCustomerModal');
  markModalClean('addCustomerModal');
}

var _pendingSmartFill = null;
var _smartFillRequestToken = 0;

function renderSmartFillPreview(type, result) {
  var statusOk = result.website_status === 'read' || result.website_status === 'search_only';
  var pageCount = (result.website_pages || []).length;
  var websiteStatus = result.website_status === 'read'
    ? '<div class="smart-preview-status success"><strong>官网读取成功' + (pageCount > 1 ? ' · 已读取首页及 ' + (pageCount - 1) + ' 个介绍页面' : '') + '</strong><span>' + escapeHtml(result.website || '') + '</span></div>'
    : result.website_status === 'search_only'
      ? '<div class="smart-preview-status success"><strong>官网未能直接读取，已使用 Exa 公开摘要</strong><span>' + escapeHtml(result.website_error || result.website || '') + '</span></div>'
      : '<div class="smart-preview-status error"><strong>' + (result.website_status === 'not_provided' ? '未提供官网' : '官网未能读取') + '</strong><span>' + escapeHtml(result.website_error || '可以继续手动填写公司资料') + '</span></div>';
  function previewField(label, value, key) {
    var source = (result.sources || {})[key] || '待确认';
    return '<div><span>' + label + '</span><strong>' + escapeHtml(value || '未识别') + '</strong><small>' + escapeHtml(source) + '</small></div>';
  }
  var contacts = (result.contacts || []).map(function(contact) {
    return '<li><strong>' + escapeHtml(contact.name || contact.email || '联系人') + '</strong><span>' + escapeHtml([contact.title, contact.email, contact.phone || contact.whatsapp, contact.linkedin].filter(Boolean).join(' · ')) + '</span><small>' + escapeHtml(contact.source || '官网事实，待确认') + '</small></li>';
  }).join('');
  var profile = result.profile || (statusOk ? '官网中没有提取到可核实的公司简介。' : '网站未成功读取，暂时无法生成公司简介。');
  var profileSource = (result.sources || {}).profile || '待确认';
  var facts = (result.website_facts || []).map(function(item) {
    return '<li><strong>' + escapeHtml(item.field || '事实') + '</strong><span>' + escapeHtml(item.value || '') + '</span><small>' + escapeHtml(item.source || '官网事实') + '</small></li>';
  }).join('');
  var sourceLinks = (result.source_links || []).slice(0, 5).map(function(item) {
    return '<li><a href="' + escapeHtml(item.url || '#') + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(item.title || item.url || '来源页面') + '</a><span>' + escapeHtml(item.snippet || '') + '</span></li>';
  }).join('');
  var methodNote = result.website_read_method === 'web_fetch_exa'
    ? '网页正文由 Exa MCP 读取'
    : (result.browser_tools_used ? '动态页面由 browser-tools 读取' : (result.exa_used ? 'Exa MCP 已补充公开来源' : '当前未使用外部搜索摘要'));
  document.getElementById('smartFillPreviewContent').innerHTML = websiteStatus +
    '<div class="smart-preview-grid">' + previewField('公司', result.name, 'name') +
    previewField('国家 / 地区', result.country, 'country') +
    previewField('客户类型', result.type, 'type') +
    previewField('行业', result.field, 'field') + '</div>' +
    '<section class="smart-preview-profile"><span>' + (result.ai_used ? 'AI 整理的公司简介（待确认）' : '官网简介事实') + '</span><p>' + escapeHtml(profile) + '</p><small>' + escapeHtml(profileSource) + '</small></section>' +
    (facts ? '<section class="smart-preview-contacts smart-preview-facts"><span>官网直接提取的事实</span><ul>' + facts + '</ul></section>' : '') +
    (contacts ? '<section class="smart-preview-contacts"><span>识别到的联系方式</span><ul>' + contacts + '</ul></section>' : '') +
    (sourceLinks ? '<section class="smart-preview-contacts smart-preview-sources"><span>外部来源（只读）</span><ul>' + sourceLinks + '</ul></section>' : '') +
    '<p class="smart-preview-note">' + escapeHtml(methodNote) + '。填入后仍需保存。</p>';
  document.getElementById('smartFillApplyButton').textContent = statusOk ? '填入表单' : '填入可用信息';
  openModal('smartFillPreviewModal');
}

async function smartFillCustomer(type) {
  var isNew = type === 'new';
  var company = document.getElementById(isNew ? 'newCustomerName' : 'addExistName').value.trim();
  var website = document.getElementById(isNew ? 'newCustomerWebsite' : 'addExistWebsite').value.trim();
  if (!company && !website) { showToast('请先输入公司名称或网站', 'warning'); return; }

  var prefix = isNew ? 'new' : 'exist';
  var button = document.getElementById(prefix + 'SmartFillButton');
  var review = document.getElementById(prefix + 'SmartFillReview');
  var progressStep = 0;
  var requestToken = ++_smartFillRequestToken;
  var progressMessages = ['正在连接网站…', '正在读取官网正文…', '正在整理可核实的官网事实…'];
  var idleLabel = (button.textContent || '').trim() || '从网站识别';
  button.disabled = true;
  button.textContent = '正在识别…';
  review.hidden = false;
  review.className = 'smart-fill-review is-loading';
  review.innerHTML = '<strong class="wait-line">' + _WAIT_PEN + '<i class="wait-text">' + escapeHtml(progressMessages[0]) + '</i></strong><span>通常需要几秒，请不要关闭窗口。</span>';
  var progressTimer = setInterval(function() {
    progressStep = Math.min(progressStep + 1, progressMessages.length - 1);
    var waitText = review.querySelector('.wait-text');
    if (waitText) waitText.textContent = progressMessages[progressStep];
  }, 2500);

  try {
    var result = await api('/api/customers/smart-import', {
      method: 'POST', body: JSON.stringify({ company: company, website: website, use_ai: false })
    });
    if (requestToken !== _smartFillRequestToken) return;
    var hostModal = document.getElementById(isNew ? 'addNewCustomerModal' : 'addCustomerModal');
    if (!hostModal || !hostModal.classList.contains('show')) return;
    _pendingSmartFill = { type: type, result: result, originalCompany: company, originalWebsite: website };
    review.className = 'smart-fill-review ' + (result.website_status === 'error' ? 'has-error' : 'is-ready');
    review.innerHTML = result.website_status === 'error'
      ? '<strong>识别完成，可应用已有信息</strong><span>' + escapeHtml(result.website_error || '请检查网址后重试') + '；结果仍需你确认。</span>'
      : '<strong>识别完成，等待确认</strong><span>结果尚未填入表单，确认后再补充并保存。</span>';
    renderSmartFillPreview(type, result);
  } catch(e) {
    review.className = 'smart-fill-review has-error';
    review.innerHTML = '<strong>识别失败</strong><span>' + escapeHtml(e.message || '服务暂时不可用') + '</span>';
  } finally {
    clearInterval(progressTimer);
    button.disabled = false;
    button.innerHTML = uiIcon('sparkle') + idleLabel;
  }
}

function applySmartFillResult(pending) {
  if (!pending) return;
  var result = pending.result;
  var isNew = pending.type === 'new';
  var nameEl = document.getElementById(isNew ? 'newCustomerName' : 'addExistName');
  var websiteEl = document.getElementById(isNew ? 'newCustomerWebsite' : 'addExistWebsite');
  if (result.name && !pending.originalCompany) nameEl.value = result.name;
  if (result.website && !pending.originalWebsite) websiteEl.value = result.website;
  if (result.country) document.getElementById(isNew ? 'newCustomerCountry' : 'addExistCountry').value = result.country;
  var typeEl = document.getElementById(isNew ? 'newCustomerType' : 'addExistType');
  if (typeEl && result.type) typeEl.value = result.type;
  var fieldEl = document.getElementById(isNew ? 'newCustomerField' : 'addExistField');
  if (result.field && !fieldEl.value) fieldEl.value = result.field;
  var profileEl = document.getElementById(isNew ? 'newCustomerProfile' : 'addExistProfile');
  if (result.profile) profileEl.value = result.profile;
  if (result.contacts && result.contacts.length) applyDraftContacts(isNew ? 'new' : 'exist', result.contacts);
  var summary = document.getElementById(isNew ? 'newRecognitionSummary' : 'existRecognitionSummary');
  if (summary) {
    var facts = [['国家', result.country], ['类型', result.type], ['行业', result.field]].filter(function(item) { return item[1]; });
    summary.hidden = facts.length === 0;
    summary.innerHTML = facts.map(function(item) { return '<span><b>' + item[0] + '：</b>' + escapeHtml(item[1]) + '</span>'; }).join('');
  }
  _pendingSmartFill = null;
}

function confirmSmartFillResult() {
  if (!_pendingSmartFill) { closeModal('smartFillPreviewModal', true); return; }
  applySmartFillResult(_pendingSmartFill);
  closeModal('smartFillPreviewModal', true);
  showToast('识别结果已应用', 'success');
}

async function submitExistCustomer(copyEmails) {
  if (!beginWrite('existCustomer')) return;
  var resetExist = setActionFeedback(document.getElementById('existCustomerSubmit'), 'pending', '保存中…');
  try {
    var name = document.getElementById('addExistName').value.trim();
    if (!name) {
      setFieldInlineError('addExistName', 'addExistNameError', '请填写公司名称');
      var existNameInput = document.getElementById('addExistName');
      if (existNameInput) existNameInput.focus();
      return;
    }

    var country = document.getElementById('addExistCountry').value.trim();

    var contacts = collectDraftContacts('exist');
    if (!validateDraftContacts(contacts)) return;
    var data = {
      name: name, company: name,
      country: country,
      level: document.getElementById('addExistLevel').value,
      business_role: document.getElementById('addExistType').value,
      field: document.getElementById('addExistField').value.trim(),
      business_stage: document.getElementById('addExistBusinessStage').value,
      source: document.getElementById('addExistSource').value,
      source_detail: document.getElementById('addExistSourceDetail').value.trim(),
      next_follow_up: document.getElementById('addExistNextFollow').value,
      website: document.getElementById('addExistWebsite').value.trim(),
      tags: document.getElementById('addExistTags').value.trim(),
      profile: document.getElementById('addExistProfile').value.trim(),
      notes: document.getElementById('addExistNotes').value.trim(),
      contacts: contacts
    };
    try {
      var saved = await api('/api/customers', { method: 'POST', body: JSON.stringify(data) });
      showToast(copyEmails ? '客户已保存' : '客户添加成功', 'success');
      markModalClean('addCustomerModal');
      closeModal('addCustomerModal', true);
      if (copyEmails) await copyEmailsToClipboard(contacts.map(function(contact) { return contact.email; }));
      if (currentPage === 'customers') loadCustomers(); else loadDashboard();
    } catch(e) {}
  } finally {
    endWrite('existCustomer');
    resetExist(0);
  }
}

function openAddNewCustomerModal() {
  document.getElementById('addNewCustomerModal').classList.remove('show-add-advanced');
  var advancedToggle = document.getElementById('addNewCustomerModal').querySelector('.add-more-toggle');
  if (advancedToggle) { advancedToggle.textContent = '更多资料'; advancedToggle.setAttribute('aria-expanded', 'false'); }
  document.getElementById('newCustomerName').value = '';
  document.getElementById('newCustomerCountry').value = '';
  document.getElementById('newCustomerField').value = '';
  document.getElementById('newCustomerType').value = '';
  document.getElementById('newCustomerSource').value = '';
  document.getElementById('newCustomerSourceDetail').value = '';
  document.getElementById('newCustomerWebsite').value = '';
  document.getElementById('newCustomerProfile').value = '';
  document.getElementById('newCustomerNotes').value = '';
  resetDraftContacts('new');
  document.getElementById('newSmartFillReview').hidden = true;
  document.getElementById('newSmartFillReview').className = 'smart-fill-review';
  _pendingSmartFill = null;
  // See openAddCustomerModal: retire any in-flight recognition for a modal that
  // is no longer (or no longer the same) open.
  _smartFillRequestToken++;
  setFieldInlineError('newCustomerName', 'newCustomerNameError', '');
  openModal('addNewCustomerModal');
  markModalClean('addNewCustomerModal');
}

async function submitNewCustomer() {
  if (!beginWrite('newCustomer')) return;
  var resetNew = setActionFeedback(document.getElementById('newCustomerSubmit'), 'pending', '保存中…');
  try {
    var name = document.getElementById('newCustomerName').value.trim();
    if (!name) {
      setFieldInlineError('newCustomerName', 'newCustomerNameError', '请填写公司名称');
      var newNameInput = document.getElementById('newCustomerName');
      if (newNameInput) newNameInput.focus();
      return;
    }
    var contacts = collectDraftContacts('new');
    if (!validateDraftContacts(contacts)) return;
    var data = {
      name: name, company: name,
      country: document.getElementById('newCustomerCountry').value.trim(),
      type: document.getElementById('newCustomerType').value,
      field: document.getElementById('newCustomerField').value.trim(),
      source: document.getElementById('newCustomerSource').value,
      source_detail: document.getElementById('newCustomerSourceDetail').value.trim(),
      website: document.getElementById('newCustomerWebsite').value.trim(),
      profile: document.getElementById('newCustomerProfile').value.trim(),
      notes: document.getElementById('newCustomerNotes').value.trim(),
      contacts: contacts
    };
    try {
      await api('/api/customers', { method: 'POST', body: JSON.stringify(data) });
      showToast('新客户已添加', 'success');
      markModalClean('addNewCustomerModal');
      closeModal('addNewCustomerModal', true);
      loadDashboard();
    } catch(e) {}
  } finally {
    endWrite('newCustomer');
    resetNew(0);
  }
}

