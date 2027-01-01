// @ts-check
// ---- 日期输入：中文日期表达 ------------------------------------------------
// 原生 <input type=date> 的显示语言跟随浏览器界面语言（英文界面显示
// 12/18/2026、mm/dd/yyyy，日期选择器也是英文），lang 属性改不了它。这里保留
// 原生输入框和它的 ISO 值（表单、校验、日期选择器都不变），只把原生文字设为
// 透明，在上面盖一层始终可见的中文日期“2026年12月18日”；聚焦时也不会露出
// 英文日期。键盘编辑按年 / 月 / 日分段：数字键替换当前段、←→ 换段、
// ↑↓ 加减、Backspace / Delete 清除；右侧原生日历图标照旧打开日期选择器。
var _zhDateParts = ['y', 'm', 'd'];
var _zhDateNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
var _zhDateFocusBound = false;

function zhDateFieldText(value) {
  var match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '选择日期';
  return Number(match[1]) + '年' + Number(match[2]) + '月' + Number(match[3]) + '日';
}

function zhDateDaysInMonth(year, month) {
  var lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) return 29;
  return lengths[month - 1] || 31;
}

function zhDatePartsFromIso(value) {
  var match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  return { y: match[1], m: String(Number(match[2])), d: String(Number(match[3])) };
}

function zhDateIsoFromDraft(draft) {
  if (!draft || !draft.y || !draft.m || !draft.d) return '';
  var year = Number(draft.y);
  var month = Number(draft.m);
  var day = Number(draft.d);
  if (!(year >= 1 && year <= 9999) || !(month >= 1 && month <= 12)) return '';
  if (!(day >= 1 && day <= zhDateDaysInMonth(year, month))) return '';
  return String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
}

function zhDateDraftFromValue(input, value) {
  input._zhDateDraft = zhDatePartsFromIso(value) || { y: '', m: '', d: '' };
  input._zhDateBuffer = '';
  input._zhDateLastValue = value;
}

function renderZhDateField(input) {
  var text = input._zhDateText;
  if (!text) return;
  var wrap = input._zhDateWrap;
  var draft = input._zhDateDraft || { y: '', m: '', d: '' };
  var editing = !!input._zhDateEditing;
  var hasParts = !!(draft.y || draft.m || draft.d);
  if (wrap) wrap.classList.toggle('is-empty', !hasParts && !input._zhDateBuffer);
  if (!editing && !hasParts) {
    text.textContent = '选择日期';
    return;
  }
  text.textContent = '';
  var activeKey = editing ? _zhDateParts[input._zhDateActive] : '';
  _zhDateParts.forEach(function(key) {
    var seg = document.createElement('span');
    seg.className = 'zh-date-seg';
    seg.setAttribute('data-seg', key);
    var value = key === activeKey && input._zhDateBuffer ? input._zhDateBuffer : draft[key];
    if (value) seg.textContent = String(value);
    else seg.classList.add('is-blank');
    if (key === activeKey) seg.classList.add('is-active');
    text.appendChild(seg);
    var sep = document.createElement('span');
    sep.className = 'zh-date-sep';
    sep.textContent = key === 'y' ? '年' : key === 'm' ? '月' : '日';
    text.appendChild(sep);
  });
}

function syncZhDateField(input) {
  if (!input || !input._zhDateText) return;
  var value = _zhDateNativeValue.get.call(input);
  if (input._zhDateEditing) {
    // 编辑中只有在原生值被外部改掉（日期选择器、粘贴、脚本赋值）时才重读，
    // 否则保留正在输入的分段和草稿。
    if (value !== input._zhDateLastValue) {
      zhDateDraftFromValue(input, value);
      renderZhDateField(input);
    }
    return;
  }
  zhDateDraftFromValue(input, value);
  renderZhDateField(input);
}

function zhDateSyncFromDraft(input) {
  var iso = zhDateIsoFromDraft(input._zhDateDraft);
  var changed = false;
  if (input._zhDateLastValue !== iso) {
    _zhDateNativeValue.set.call(input, iso);
    input._zhDateLastValue = _zhDateNativeValue.get.call(input);
    changed = true;
  }
  renderZhDateField(input);
  if (changed) {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

function zhDateClampDraft(input) {
  var draft = input._zhDateDraft;
  if (!draft.y || !draft.m || !draft.d) return;
  var maxDay = zhDateDaysInMonth(Number(draft.y), Number(draft.m));
  if (Number(draft.d) > maxDay) draft.d = String(maxDay);
}

function zhDateCommitBuffer(input) {
  var raw = input._zhDateBuffer || '';
  if (!raw) return false;
  var key = _zhDateParts[input._zhDateActive];
  var draft = input._zhDateDraft;
  input._zhDateBuffer = '';
  var number = Number(raw);
  var value = '';
  if (key === 'y') {
    if (raw.length === 4 && number >= 1) value = raw;
  } else if (key === 'm') {
    if (number >= 1 && number <= 12) value = String(number);
    else if (number > 12) value = '12';
  } else {
    var maxDay = (draft.y && draft.m) ? zhDateDaysInMonth(Number(draft.y), Number(draft.m)) : 31;
    if (number >= 1 && number <= maxDay) value = String(number);
    else if (number > maxDay) value = String(maxDay);
  }
  if (!value) {
    renderZhDateField(input);
    return false;
  }
  draft[key] = value;
  zhDateClampDraft(input);
  zhDateSyncFromDraft(input);
  return true;
}

function zhDateSetSegment(input, index) {
  var next = Math.max(0, Math.min(2, index));
  if (next !== input._zhDateActive && input._zhDateBuffer) zhDateCommitBuffer(input);
  input._zhDateActive = next;
  input._zhDateBuffer = '';
  renderZhDateField(input);
}

function zhDateTypeDigit(input, digit) {
  var key = _zhDateParts[input._zhDateActive];
  var buffer = input._zhDateBuffer || '';
  if (key === 'y') {
    if (buffer.length >= 4) buffer = '';
    buffer += digit;
    input._zhDateBuffer = buffer;
    if (buffer.length === 4) {
      if (zhDateCommitBuffer(input)) zhDateSetSegment(input, 1);
    } else {
      renderZhDateField(input);
    }
    return;
  }
  if (buffer.length >= 2) buffer = '';
  buffer += digit;
  input._zhDateBuffer = buffer;
  var number = Number(buffer);
  if (key === 'm') {
    if (buffer.length === 2 || number >= 2) {
      if (zhDateCommitBuffer(input)) zhDateSetSegment(input, 2);
    } else {
      renderZhDateField(input);
    }
    return;
  }
  if (buffer.length === 2 || number >= 4) {
    zhDateCommitBuffer(input);
  } else {
    renderZhDateField(input);
  }
}

function zhDateBackspace(input) {
  if (input._zhDateBuffer) {
    input._zhDateBuffer = input._zhDateBuffer.slice(0, -1);
    renderZhDateField(input);
    return;
  }
  var key = _zhDateParts[input._zhDateActive];
  if (input._zhDateDraft[key]) {
    input._zhDateDraft[key] = '';
    zhDateSyncFromDraft(input);
    return;
  }
  if (input._zhDateActive > 0) {
    input._zhDateActive -= 1;
    renderZhDateField(input);
  }
}

function zhDateDelete(input) {
  var key = _zhDateParts[input._zhDateActive];
  input._zhDateBuffer = '';
  if (input._zhDateDraft[key]) {
    input._zhDateDraft[key] = '';
    zhDateSyncFromDraft(input);
  } else {
    renderZhDateField(input);
  }
}

function zhDateAdjust(input, direction) {
  zhDateCommitBuffer(input);
  var draft = input._zhDateDraft;
  if (!draft.y && !draft.m && !draft.d) {
    var today = new Date();
    input._zhDateDraft = { y: String(today.getFullYear()), m: String(today.getMonth() + 1), d: String(today.getDate()) };
    zhDateSyncFromDraft(input);
    return;
  }
  if (!zhDateIsoFromDraft(draft)) {
    // 只填了部分分段时先用今天补齐空缺，再加减当前段。
    var base = new Date();
    input._zhDateDraft = {
      y: draft.y || String(base.getFullYear()),
      m: draft.m || String(base.getMonth() + 1),
      d: draft.d || String(base.getDate())
    };
    draft = input._zhDateDraft;
  }
  var key = _zhDateParts[input._zhDateActive];
  var year = Number(draft.y);
  var month = Number(draft.m);
  var day = Number(draft.d);
  if (key === 'y') {
    year += direction;
    if (year < 1 || year > 9999) return;
  } else if (key === 'm') {
    month += direction;
    if (month < 1) { month = 12; year -= 1; }
    else if (month > 12) { month = 1; year += 1; }
    if (year < 1 || year > 9999) return;
  } else {
    var date = new Date(2000, 0, 1, 12);
    date.setFullYear(year, month - 1, day);
    date.setDate(date.getDate() + direction);
    year = date.getFullYear();
    month = date.getMonth() + 1;
    day = date.getDate();
  }
  var maxDay = zhDateDaysInMonth(year, month);
  if (day > maxDay) day = maxDay;
  input._zhDateDraft = { y: String(year).padStart(4, '0'), m: String(month), d: String(day) };
  zhDateSyncFromDraft(input);
}

function zhDateDigitFromKey(key) {
  if (!key || key.length !== 1) return '';
  var code = key.charCodeAt(0);
  if (code >= 48 && code <= 57) return key;
  if (code >= 0xFF10 && code <= 0xFF19) return String.fromCharCode(code - 0xFF10 + 48);
  return '';
}

function zhDateIsoFromText(text) {
  var match = String(text || '').trim().match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/);
  if (!match) return '';
  return zhDateIsoFromDraft({ y: match[1], m: String(Number(match[2])), d: String(Number(match[3])) });
}

function zhDateSegmentAt(input, clientX) {
  var text = input._zhDateText;
  var segs = text ? text.querySelectorAll('.zh-date-seg') : [];
  if (!segs.length) return input._zhDateActive;
  var firstBlank = -1;
  var best = input._zhDateActive;
  var bestDist = Infinity;
  /** @type {number | null} */
  var lastRight = null;
  Array.prototype.forEach.call(segs, function(seg, index) {
    if (firstBlank < 0 && seg.classList.contains('is-blank')) firstBlank = index;
    var rect = seg.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return;
    lastRight = rect.right;
    var dist = clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
    if (dist < bestDist) { bestDist = dist; best = index; }
  });
  // 点在文字右边（空白区域或日历图标附近）：有空缺段先补空缺，否则不换段。
  if (lastRight !== null && clientX > lastRight + 4) {
    return firstBlank >= 0 ? firstBlank : input._zhDateActive;
  }
  return best;
}

function bindZhDateInput(input) {
  input._zhDateBound = true;
  var wrap = document.createElement('span');
  wrap.className = 'zh-date' + (input.classList.contains('form-control') ? ' is-block' : '');
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);
  var text = document.createElement('span');
  text.className = 'zh-date-text';
  text.setAttribute('aria-hidden', 'true');
  wrap.appendChild(text);
  input._zhDateWrap = wrap;
  input._zhDateText = text;
  input._zhDateDraft = { y: '', m: '', d: '' };
  input._zhDateBuffer = '';
  input._zhDateActive = 0;
  input._zhDateEditing = false;
  input._zhDateLastValue = _zhDateNativeValue.get.call(input);
  // Programmatic writes (`input.value = iso`) do not fire events; keep the
  // Chinese text in step without polling.
  try {
    Object.defineProperty(input, 'value', {
      configurable: true,
      enumerable: true,
      get: function() { return _zhDateNativeValue.get.call(this); },
      set: function(value) { _zhDateNativeValue.set.call(this, value); syncZhDateField(this); }
    });
  } catch (error) {}
  input.addEventListener('input', function() { syncZhDateField(input); });
  input.addEventListener('change', function() { syncZhDateField(input); });
  input.addEventListener('focus', function() {
    input._zhDateEditing = true;
    var value = _zhDateNativeValue.get.call(input);
    zhDateDraftFromValue(input, value);
    input._zhDateActive = value ? 2 : 0;
    wrap.classList.add('is-editing');
    renderZhDateField(input);
  });
  input.addEventListener('blur', function() {
    if (!input._zhDateEditing) return;
    zhDateCommitBuffer(input);
    input._zhDateEditing = false;
    input._zhDateBuffer = '';
    wrap.classList.remove('is-editing');
    syncZhDateField(input);
  });
  input.addEventListener('click', function(event) {
    if (input.disabled || input.readOnly || !input._zhDateEditing) return;
    if (!event.detail) return;
    var index = zhDateSegmentAt(input, event.clientX);
    if (index !== input._zhDateActive) zhDateSetSegment(input, index);
  });
  input.addEventListener('keydown', function(event) {
    if (input.disabled || input.readOnly) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    var key = event.key;
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      event.preventDefault();
      zhDateSetSegment(input, input._zhDateActive + (key === 'ArrowLeft' ? -1 : 1));
      return;
    }
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      event.preventDefault();
      zhDateAdjust(input, key === 'ArrowUp' ? 1 : -1);
      return;
    }
    if (key === 'Backspace') {
      event.preventDefault();
      zhDateBackspace(input);
      return;
    }
    if (key === 'Delete') {
      event.preventDefault();
      zhDateDelete(input);
      return;
    }
    var digit = zhDateDigitFromKey(key);
    if (digit) {
      event.preventDefault();
      zhDateTypeDigit(input, digit);
      return;
    }
    // 其它可打印字符交给我们的分段逻辑吞掉，避免原生控件在透明文字后面
    // 悄悄改值。
    if (key && key.length === 1 && key !== ' ') event.preventDefault();
  });
  input.addEventListener('paste', function(event) {
    if (input.disabled || input.readOnly) return;
    var clipboard = event.clipboardData || window.clipboardData;
    if (!clipboard) return;
    var iso = zhDateIsoFromText(clipboard.getData('text'));
    if (!iso) return;
    event.preventDefault();
    input._zhDateDraft = zhDatePartsFromIso(iso);
    input._zhDateBuffer = '';
    zhDateSyncFromDraft(input);
  });
  renderZhDateField(input);
  var computed = window.getComputedStyle(input);
  text.style.fontFamily = computed.fontFamily;
  text.style.fontSize = computed.fontSize;
  text.style.fontWeight = computed.fontWeight;
  text.style.lineHeight = computed.lineHeight;
  text.style.letterSpacing = computed.letterSpacing;
  text.style.paddingLeft = computed.paddingLeft || '10px';
}

function syncAllZhDateFields() {
  Array.prototype.slice.call(document.querySelectorAll('input[type="date"]')).forEach(function(input) {
    if (input.hasAttribute('data-native')) return;
    if (!input._zhDateBound) bindZhDateInput(input);
    syncZhDateField(input);
  });
}

function initZhDateFields() {
  if (!_zhDateFocusBound) {
    document.addEventListener('focusin', syncAllZhDateFields, true);
    _zhDateFocusBound = true;
  }
  syncAllZhDateFields();
}

// Inbox 其他事项的日期：同年写“10月21日”，跨年才带年份（完整日期留在悬停提示里）。
function inboxDateLabel(value) {
  var text = String(value || '').trim();
  var match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return formatDate(value);
  var label = formatChineseDate(text);
  return Number(match[1]) === new Date().getFullYear() ? label : match[1] + '年' + label;
}

const captureButton = document.getElementById('desktopCapture');
if (captureButton && window.trosaDesktop?.isDesktop) {
  document.querySelector('#roomTop .room-key')?.after(captureButton);
  captureButton.innerHTML = '<svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path pathLength="1" d="M3 16.8L4 13.1L14.8 2.5Q15.7 1.7 17.2 3.3Q18.6 4.6 17.7 5.5L6.9 16.1L3 16.8M13 4.5L16 7.3M10 17.2Q14 16.6 18 17.1"/></svg>';
  captureButton.title = '记录';
  captureButton.setAttribute('aria-label', '记录');
  captureButton.hidden = false;
  window.trosaDesktop.onCaptureSaved?.(function(id, token, completed, label) {
    if (!currentUser) return;
    // A capture writes outside this window's api(). Invalidate both the
    // ten-second snapshot and any reminder read begun before the save.
    _dashboardCacheAt = 0;
    _dashboardLoadToken++;
    var saved = window.deskAgenda?.todayReturn;
    if (saved && +saved.customer === +id && +saved.id === +completed?.id) window.deskAgenda.todayReturn = null;
    if (completed?.id) window.deskAgenda?.recorded(id,completed);
    delete _todayFactsCache[id];
    delete _customerWorkspaceCache[id];
    window.deskAgenda?.refresh();
    if (currentPage === 'dashboard') loadDashboard();
    if (currentPage === 'calendar') loadCalendar({ background: true });
    if (currentPage === 'customers' && !document.querySelector('.modal-overlay.show')) loadCustomers({preservePosition:true});
    if (currentPage === 'dialogue' && !document.querySelector('.modal-overlay.show') &&
        !(typeof dialogueNoteMode !== 'undefined' && dialogueNoteMode) &&
        typeof reloadDialogueThread === 'function') {
      // 小窗确认/忽略建议后，主窗口停在对话页时要换掉旧卡片；草稿由 selectDialogueThread 保留。
      reloadDialogueThread();
    }
    if (Number(_customerDetailCache?.id) === Number(id) && document.querySelector('#customerEditModal.show') &&
        !customerModalIsDirty('customerEditModal')) {
      Promise.all([refreshCustomerTimeline(),refreshCustomerWorkspace()]).catch(() => showToast('客户资料刷新失败','error'));
    }
    if (!document.hidden) showCompleteUndoToast({undo_token:token}, label || '已记录');
  });
  captureButton.addEventListener('click', function() {
    const customerId = currentPage === 'dialogue' && !dialogueNoteMode ? dialogueLinkCustomerId() : null;
    window.trosaDesktop.openQuickCapture(customerId ? {customerId:Number(customerId)} : {});
  });
}

function formatChineseToday(date) {
  var value = date || new Date();
  var weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return (value.getMonth() + 1) + '月' + value.getDate() + '日 · ' + weekdays[value.getDay()];
}


function overdueForRescheduling() {
  var today = localDateString();
  var overdue = (dashboardReminders || []).filter(function(item) {
    return !item.is_done && String(item.reminder_type || '').indexOf('outreach_') !== 0 &&
      String(item.remind_date || '').substring(0, 10) < today;
  });
  return overdue;
}

function arrangeOverdueReminders(button) {
  var overdue = overdueForRescheduling();
  if (!overdue.length) { showToast('没有需要重新安排的逾期待办', 'success'); return; }
  if (!window.confirm('将 ' + overdue.length + ' 项逾期待办按顺序安排到后续工作日，每天最多 5 项？')) return;
  if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); button.dataset.tip = '正在整理'; }
  var nextDate = new Date();
  var businessDates = [];
  while (businessDates.length < Math.ceil(overdue.length / 5)) {
    nextDate.setDate(nextDate.getDate() + 1);
    if (nextDate.getDay() !== 0 && nextDate.getDay() !== 6) businessDates.push(localDateString(nextDate));
  }
  (async function() {
    var changed = 0;
    var failed = [];
    for (var index = 0; index < overdue.length; index++) {
      var item = overdue[index];
      try {
        if (window.deskAgenda) await window.deskAgenda.check(item.customer_id,businessDates[Math.floor(index/5)],item.id);
        await api('/api/reminders/' + item.id + '/reschedule', {
          method: 'POST',
          body: JSON.stringify({ remind_date: businessDates[Math.floor(index / 5)], customer_id: item.customer_id })
        });
        changed++;
      } catch (error) {
        failed.push(item.customer_company || item.customer_name || ('#' + item.id));
      }
    }
    if (button) { button.disabled = false; button.removeAttribute('aria-busy'); button.dataset.tip = '整理逾期'; }
    await loadDashboard();
    if (failed.length) showToast('已安排 ' + changed + ' 项，' + failed.length + ' 项未能改期，请核对', 'warning');
    else showToast('已按工作日安排 ' + changed + ' 项逾期待办', 'success');
  })().catch(function() {
    if (button) { button.disabled = false; button.removeAttribute('aria-busy'); button.dataset.tip = '整理逾期'; }
    showToast('批量安排未完成，请重新加载后重试', 'error');
  });
}

/* ============================================================================
   Today — the tide: our one day, and where each customer's working hours fall.
   The chart is the page's only instrument; the gold "now" line runs through it
   and the table below. Nothing here is written back to the server: the timezone
   is the one already stored on the customer, shown as inferred or manual.
   ============================================================================ */
var TIDE_WORK_START = 9;
var TIDE_WORK_END = 18;
var TIDE_WD_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
var TIDE_GROUP_LABELS = window.trosaDesktop?.isDesktop
  ? { open: '上班中', later: '稍后上班', none: '已下班或休息', unknown: '时区未知' }
  : { open: '窗口已开', later: '稍后开窗', none: '今天没有窗口', unknown: '时区未知' };
var TIDE_GROUP_ORDER = ['open', 'later', 'none', 'unknown'];
var _tidePreview = null;          // minutes into our day, or null for "now"
var _tideWindowsCache = {};       // tz@dayStart -> [{start,end,rawStart,rawEnd}]
var _tideActiveReminders = [];
var _tideUpcomingCache = [];
var _tideBound = false;
var _todayRendered = false;
var _todayLastSuccessAt = 0;

// An empty date tracks the real current day, including overdue tasks.
var _deskDate = '';
function tideDayStartMs() {
  var d = _deskDate ? new Date(_deskDate + 'T00:00:00') : new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function tideNowMin() {
  var d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}
function tideActiveMin() { return _tidePreview == null ? tideNowMin() : _tidePreview; }

// Intl is the only source of truth for offsets: DST is whatever the IANA zone
// says it is at that instant. We never add our own DST rules.
function tideDateParts(tz, ms) {
  var p = {};
  var parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short'
  }).formatToParts(new Date(ms));
  for (var i = 0; i < parts.length; i++) p[parts[i].type] = parts[i].value;
  return {
    y: Number(p.year), mo: Number(p.month), d: Number(p.day),
    hh: parseInt(p.hour, 10) % 24, mm: Number(p.minute), ss: Number(p.second),
    wd: p.weekday
  };
}
function tideOffsetMs(tz, ms) {
  var p = tideDateParts(tz, ms);
  var asUTC = Date.UTC(p.y, p.mo - 1, p.d, p.hh, p.mm, p.ss);
  return asUTC - Math.floor(ms / 1000) * 1000;
}
function tideWallToMs(tz, y, mo, d, hh, mm) {
  var guess = Date.UTC(y, mo - 1, d, hh, mm, 0);
  var off = tideOffsetMs(tz, guess);
  var ms = guess - off;
  var off2 = tideOffsetMs(tz, ms);
  if (off2 !== off) ms = guess - off2;
  return ms;
}
// Every Mon–Fri 09:00–18:00 local interval that touches our day, in minutes
// from our midnight. Weekends are skipped; windows that cross our midnight are
// clamped but keep their raw edges for honest labels.
function tideWindowsForDay(tz, dayStartMs) {
  var out = [];
  var seen = {};
  for (var k = -2; k <= 2; k++) {
    var lp = tideDateParts(tz, dayStartMs + k * 86400000 + 12 * 3600000);
    var key = lp.y + '-' + lp.mo + '-' + lp.d;
    if (seen[key]) continue;
    seen[key] = 1;
    if (lp.wd === 'Sat' || lp.wd === 'Sun') continue;
    var s = (tideWallToMs(tz, lp.y, lp.mo, lp.d, TIDE_WORK_START, 0) - dayStartMs) / 60000;
    var e = (tideWallToMs(tz, lp.y, lp.mo, lp.d, TIDE_WORK_END, 0) - dayStartMs) / 60000;
    if (e <= 0 || s >= 1440) continue;
    out.push({ start: Math.max(0, s), end: Math.min(1440, e), rawStart: s, rawEnd: e });
  }
  out.sort(function(a, b) { return a.start - b.start; });
  return out;
}
function tideWindows(tz) {
  if (!tz) return [];
  var key = tz + '@' + tideDayStartMs();
  if (!_tideWindowsCache[key]) _tideWindowsCache[key] = tideWindowsForDay(tz, tideDayStartMs());
  return _tideWindowsCache[key];
}
function tideIsWorking(tz, ms) {
  var p = tideDateParts(tz, ms);
  if (p.wd === 'Sat' || p.wd === 'Sun') return false;
  var h = p.hh + p.mm / 60;
  return h >= TIDE_WORK_START && h < TIDE_WORK_END;
}
function tideStateAt(tz, t) {
  var wins = tideWindows(tz);
  for (var i = 0; i < wins.length; i++) {
    if (t >= wins[i].start && t < wins[i].end) {
      return { k: 'open', left: wins[i].end - t, openAt: wins[i].start, closeAt: wins[i].end };
    }
  }
  for (var j = 0; j < wins.length; j++) {
    if (wins[j].start > t) return { k: 'later', inMin: wins[j].start - t, openAt: wins[j].start };
  }
  return { k: 'none' };
}
// The next window strictly after `fromMin`, searching our day then the next 8
// days. s is the day offset from today (0 today, 1 tomorrow…).
function tideNextWindow(tz, fromMin) {
  var wins = tideWindows(tz);
  for (var i = 0; i < wins.length; i++) if (wins[i].start > fromMin) return { s: 0, startMin: wins[i].start };
  for (var s = 1; s <= 8; s++) {
    var w = tideWindowsForDay(tz, tideDayStartMs() + s * 86400000);
    if (w.length) return { s: s, startMin: w[0].start + s * 1440 };
  }
  return null;
}
function tideNextAfter(tz, closeAt) {
  var wins = tideWindows(tz);
  for (var i = 0; i < wins.length; i++) if (wins[i].start >= closeAt) return { s: 0, startMin: wins[i].start };
  for (var s = 1; s <= 8; s++) {
    var w = tideWindowsForDay(tz, tideDayStartMs() + s * 86400000);
    if (w.length) return { s: s, startMin: w[0].start + s * 1440 };
  }
  return null;
}
function tideDayLabel(s) {
  if (s === 0) return '今天';
  if (s === 1) return '明天';
  if (s === 2) return '后天';
  return TIDE_WD_LABELS[new Date(tideDayStartMs() + s * 86400000).getDay()];
}
function tideClock(minutes) {
  var m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  var h = Math.floor(m / 60), mm = m % 60;
  return (h < 10 ? '0' : '') + h + ':' + (mm < 10 ? '0' : '') + mm;
}
function tideDuration(min) {
  min = Math.max(0, Math.round(min));
  var h = Math.floor(min / 60), m = min % 60;
  if (h && m) return h + ' 小时 ' + m + ' 分';
  if (h) return h + ' 小时';
  return m + ' 分';
}
function tideGroupOf(r, t) {
  if (!r.timezone) return 'unknown';
  return tideStateAt(r.timezone, t).k;
}
// A 窗口已开 (soonest to close first) → B 稍后开窗 (soonest to open first)
// → C 今天没有窗口 (priority) → D 时区未知 (due date, never guessed).
function tideOrderedGroups(reminders, t) {
  var groups = { open: [], later: [], none: [], unknown: [] };
  for (var i = 0; i < reminders.length; i++) {
    var r = reminders[i];
    var g = tideGroupOf(r, t);
    var st = r.timezone ? tideStateAt(r.timezone, t) : null;
    var next = (r.timezone && g === 'none') ? tideNextWindow(r.timezone, t) : null;
    groups[g].push({ r: r, st: st, next: next });
  }
  var pr = function(x) { return Number(x.priority_score) || 0; };
  groups.open.sort(function(a, b) { return (a.st.left - b.st.left) || (pr(b.r) - pr(a.r)); });
  groups.later.sort(function(a, b) { return (a.st.inMin - b.st.inMin) || (pr(b.r) - pr(a.r)); });
  groups.none.sort(function(a, b) { return (pr(b.r) - pr(a.r)) || String(a.r.remind_date || '').localeCompare(String(b.r.remind_date || '')); });
  groups.unknown.sort(function(a, b) { return String(a.r.remind_date || '').localeCompare(String(b.r.remind_date || '')) || (pr(b.r) - pr(a.r)); });
  return groups;
}
function tideStatusInfo(r, t) {
  if (!r.timezone) return { cls: 'is-unknown', main: '时区未知', sub: '到客户资料里补时区' };
  var st = tideStateAt(r.timezone, t);
  if (st.k === 'open') {
    var sub = '还剩 ' + tideDuration(st.left);
    if (st.left <= 120) {
      var nx = tideNextAfter(r.timezone, st.closeAt);
      if (nx) sub += ' · 错过则等到 ' + tideDayLabel(nx.s) + ' ' + tideClock(nx.startMin);
    }
    return { cls: 'is-open', main: '开窗中', sub: sub };
  }
  if (st.k === 'later') return { cls: 'is-later', main: tideClock(st.openAt) + ' 开窗', sub: '还有 ' + tideDuration(st.inMin) };
  var n = tideNextWindow(r.timezone, t);
  return { cls: 'is-none', main: '今天没有窗口', sub: n ? (tideDayLabel(n.s) + ' ' + tideClock(n.startMin) + ' 开窗') : '' };
}
function tideBandHtml(r, t) {
  if (!r.timezone) return '';
  var wins = tideWindows(r.timezone);
  var html = '';
  for (var i = 0; i < wins.length; i++) {
    var w = wins[i];
    var left = (w.start / 1440) * 100;
    var width = ((w.end - w.start) / 1440) * 100;
    var cls = 'tide-win';
    if (t >= w.end) cls += ' is-gone';
    var style = 'left:' + left.toFixed(3) + '%;width:' + width.toFixed(3) + '%';
    if (t >= w.end) { /* closed */ }
    else if (t >= w.start) {
      cls += ' is-open';
      style += ';--done:' + (((t - w.start) / (w.end - w.start)) * 100).toFixed(2) + '%';
    }
    html += '<span class="' + cls + '" style="' + style + '"></span>';
  }
  return html;
}
function tideTrackHtml(r, t) {
  return tideBandHtml(r, t) + '<span class="tide-nowtick" aria-hidden="true"></span>';
}
function tideC3Html(r, t) {
  var info = tideStatusInfo(r, t);
  if (window.trosaDesktop?.isDesktop && r.timezone) {
    var at = tideDateParts(r.timezone, tideDayStartMs() + t * 60000);
    var place = r.country || r.timezone.split('/').pop().replace(/_/g, ' ');
    return '<span class="desk-local" title="' + escapeHtml(info.main + ' · ' + info.sub) + '">' +
      tideClock(at.hh * 60 + at.mm) + '<small>' + escapeHtml(place) + '</small></span>';
  }
  if (window.deskAgenda && !r.timezone) return statusGlyph('globe','时区未知');
  var glyph = { '时区未知': 'globe', '开窗中': 'today', '今天没有窗口': 'none' }[info.main];
  var mainHtml = glyph ? statusGlyph(glyph, info.main) : (/ 开窗$/.test(info.main) ? statusGlyph('clock', info.main, info.main.replace(/ 开窗$/, '')) : escapeHtml(info.main));
  return '<b class="tide-status ' + info.cls + '">' + mainHtml + '</b>' +
    (info.sub ? '<span class="tide-count">' + escapeHtml(info.sub) + '</span>' : '');
}
function tideWorkingCount(t) {
  var rems = _tideActiveReminders || [];
  var ms = tideDayStartMs() + t * 60000;
  var total = 0, working = 0;
  for (var i = 0; i < rems.length; i++) {
    if (!rems[i].timezone) continue;
    total++;
    if (tideIsWorking(rems[i].timezone, ms)) working++;
  }
  return { total: total, working: working };
}

// The chart: how many counterparts are in working hours at each moment.
function renderTideChart() {
  var svg = document.getElementById('todayTideSvg');
  if (!svg) return;
  var rems = _tideActiveReminders || [];
  var byZone = new Map();
  rems.forEach(function(item) {
    if (item.timezone) byZone.set(item.timezone, (byZone.get(item.timezone) || 0) + 1);
  });
  var tzs = Array.from(byZone.keys());
  var dayStart = tideDayStartMs();
  var N = 145, step = 10;
  var counts = [];
  for (var s = 0; s < N; s++) {
    var ms = dayStart + s * step * 60000;
    var c = 0;
    for (var z = 0; z < tzs.length; z++) if (tideIsWorking(tzs[z], ms)) c += byZone.get(tzs[z]);
    counts.push(c);
  }
  var smooth = [];
  for (var s2 = 0; s2 < N; s2++) {
    var acc = 0, n = 0;
    for (var k = -4; k <= 4; k++) { var j = s2 + k; if (j >= 0 && j < N) { acc += counts[j]; n++; } }
    smooth.push(acc / n);
  }
  var peak = 0;
  for (var s3 = 0; s3 < N; s3++) if (smooth[s3] > peak) peak = smooth[s3];
  if (peak <= 0) peak = 1;
  var pts = [];
  for (var s4 = 0; s4 < N; s4++) pts.push((s4 * step).toFixed(1) + ' ' + (92 - (smooth[s4] / peak) * 78).toFixed(2));
  var line = 'M' + pts.join(' L');
  var area = line + ' L1440 96 L0 96 Z';
  var nowX = Math.max(0, Math.min(1440, tideNowMin()));
  var gridv = '';
  for (var h = 0; h <= 24; h += 3) gridv += '<line class="tide-gridv" x1="' + (h * 60) + '" y1="6" x2="' + (h * 60) + '" y2="92"></line>';
  svg.innerHTML =
    '<defs>' +
      '<linearGradient id="tideFill" x1="0" y1="0" x2="0" y2="1">' +
        '<stop class="tide-grad-a" offset="0"></stop>' +
        '<stop class="tide-grad-b" offset="1"></stop>' +
      '</linearGradient>' +
      '<clipPath id="tideFutureClip"><rect x="' + nowX.toFixed(1) + '" y="0" width="' + Math.max(0, 1440 - nowX).toFixed(1) + '" height="96"></rect></clipPath>' +
      '<clipPath id="tidePastClip"><rect x="0" y="0" width="' + nowX.toFixed(1) + '" height="96"></rect></clipPath>' +
    '</defs>' +
    gridv +
    '<path class="tide-fill" clip-path="url(#tideFutureClip)" d="' + area + '"></path>' +
    '<path class="tide-curve" clip-path="url(#tideFutureClip)" d="' + line + '"></path>' +
    '<path class="tide-curve tide-ebb" clip-path="url(#tidePastClip)" d="' + line + '"></path>' +
    '<line class="tide-base" x1="0" y1="92" x2="1440" y2="92"></line>';
  if (window.trosaDesktop?.isDesktop) {
    svg.insertAdjacentHTML('afterbegin', '<defs><pattern id="deskDots" width="12" height="5" patternUnits="userSpaceOnUse"><ellipse cx="5" cy="2" rx="2" ry=".85" fill="#777"/></pattern></defs><path d="' + area + '" fill="url(#deskDots)" opacity=".55"/>');
  }
  var hrs = document.querySelector('#todayTideChart .tide-hrs');
  if (hrs) {
    var html = '';
    for (var hh = 0; hh <= 24; hh += 3) html += '<span style="left:' + ((hh / 24) * 100).toFixed(2) + '%">' + (hh < 10 ? '0' : '') + hh + (window.trosaDesktop?.isDesktop ? '' : ':00') + '</span>';
    hrs.innerHTML = html;
  }
  updateTideLines();
}

function updateTideLines() {
  var nowX = Math.max(0, Math.min(1, tideNowMin() / 1440));
  var pvX = Math.max(0, Math.min(1, tideActiveMin() / 1440));
  var nowEl = document.getElementById('todayTideNowline');
  if (nowEl) nowEl.style.left = 'calc(var(--c1) + (100% - var(--c1) - var(--c3)) * ' + nowX.toFixed(5) + ')';
  var pvEl = document.getElementById('todayTidePreviewline');
  // While leaving a preview the dashed line fades where it stood instead of
  // snapping back under the now line first; the next drag places it fresh.
  if (pvEl && _tidePreview != null) pvEl.style.left = 'calc(var(--c1) + (100% - var(--c1) - var(--c3)) * ' + pvX.toFixed(5) + ')';
  var root = document.getElementById('todayRoom');
  if (root) {
    root.classList.toggle('is-previewing', _tidePreview != null);
    if (window.deskAgenda) root.style.setProperty('--cursor-time', (pvX * 100).toFixed(3) + '%');
  }
  var ticks = document.querySelectorAll('#todayReminders .tide-nowtick');
  for (var i = 0; i < ticks.length; i++) ticks[i].style.left = (nowX * 100).toFixed(3) + '%';
}

function updateTideCaption() {
  var t = tideActiveMin();
  var w = tideWorkingCount(t);
  var label = (_deskDate || _tidePreview != null ? '预演 ' : '现在 ') + tideClock(t);
  var tideRoom = document.getElementById('todayRoom');
  var text = w.total ? (label + ' · ' + w.working + ' / ' + w.total + ' 位对方在工作时间')
    : (tideRoom && tideRoom.classList.contains('is-clear') ? (label + ' · 今天没有要跟进的客户') : (label + ' · 还没有客户设置时区'));
  var el = document.getElementById('todayTideCaption');
  if (el) el.textContent = text;
  var deskClock = document.querySelector('#todayTideGrid .desk-clock time');
  if (deskClock) {
    deskClock.textContent = tideClock(t);
    deskClock.nextElementSibling.textContent = _deskDate ? '预演' : '本地时间';
    deskClock.parentNode.querySelector('button').textContent = _deskDate ? '重置时间' : '返回现在';
    var deskWorking = document.querySelector('#todayTideGrid .desk-working');
    deskWorking.querySelector('span').textContent = w.working + ' 项';
    deskWorking.toggleAttribute('disabled', !w.working && deskWorking.getAttribute('aria-pressed') !== 'true');
  }
  var chart = document.getElementById('todayTideChart');
  if (chart) {
    chart.setAttribute('aria-valuenow', String(Math.round(t)));
    chart.setAttribute('aria-valuetext', label + '，' + w.working + ' 位在工作时间');
  }
  updateTideLines();
}

function setTidePreview(minutes) {
  var m = Math.max(0, Math.min(1439, Math.round(minutes)));
  if (_tidePreview === m) return;
  _tidePreview = m;
  updateTideCaption();
  applyTodayGroups();
  updateTodayFocusClock();
}
function clearTidePreview() {
  if (_tidePreview == null) return;
  _tidePreview = null;
  updateTideCaption();
  applyTodayGroups();
  updateTodayFocusClock();
}
function tideMinFromX(clientX) {
  var chart = document.getElementById('todayTideChart');
  if (!chart) return 0;
  var rect = chart.getBoundingClientRect();
  if (!rect.width) return 0;
  var x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return Math.round((x * 1440) / 15) * 15;
}
function showTideGhost(clientX) {
  var el = document.getElementById('todayTideGhostline');
  var root = document.getElementById('todayRoom');
  if (!el) return;
  el.style.left = 'calc(var(--c1) + (100% - var(--c1) - var(--c3)) * ' + Math.max(0, Math.min(1, tideMinFromX(clientX) / 1440)).toFixed(5) + ')';
  if (root) root.classList.add('is-ghosting');
}
function hideTideGhost() {
  var root = document.getElementById('todayRoom');
  if (root) root.classList.remove('is-ghosting');
}
function tideSyncNarrow() {
  var chart = document.getElementById('todayTideChart');
  if (!chart) return;
  var narrow = !window.trosaDesktop?.isDesktop && !!(window.matchMedia && window.matchMedia('(max-width: 820px)').matches);
  chart.setAttribute('tabindex', narrow ? '-1' : '0');
  chart.setAttribute('aria-hidden', narrow ? 'true' : 'false');
  if (narrow) clearTidePreview();
}
function initTodayTide() {
  if (_tideBound) return;
  var chart = document.getElementById('todayTideChart');
  if (!chart) return;
  _tideBound = true;
  if (window.trosaDesktop?.isDesktop) {
    var room = document.getElementById('todayRoom');
    // Rebuild groups only when a working window opens or closes. Avoid
    // detaching focused controls or moving the reader every minute.
    setInterval(function() {
      if (document.hidden || currentPage !== 'dashboard') return;
      if (room.dataset.localDay !== localDateString()) { loadDashboard(); return; }
      if (_tidePreview != null || !_tideActiveReminders.length) return;
      var rows = Array.from(document.querySelectorAll('#todayReminders .tide-row'));
      var byId = new Map(_tideActiveReminders.map(function(r) { return [String(r.id), r]; }));
      var t = tideActiveMin();
      var regroup = false;
      rows.forEach(function(row) {
        var task = byId.get(row.dataset.reminderId);
        if (!task?.timezone) return;
        if (row.dataset.tideState !== tideGroupOf(task, t)) regroup = true;
        row.querySelector('.tide-c3').innerHTML = tideC3Html(task, t);
      });
      if (regroup && !room.contains(document.activeElement)) applyTodayGroups();
      updateTideCaption();
      updateTodayFocusClock();
    }, 60000);
    var body = room.querySelector('.tide-body');
    const picker = document.createElement('input');
    picker.type = 'date';
    picker.setAttribute('data-native','');
    picker.className = 'agenda-picker';
    picker.setAttribute('aria-label','选择日期');
    picker.onchange = () => { if (picker.value) showTodayScheduleDetail(picker.value); };
    const header = document.getElementById('dashDate');
    header.after(picker);
    header.role = 'button';
    header.tabIndex = 0;
    header.title = '选择日期';
    header.onclick = () => { picker.value = _deskDate || localDateString(); picker.showPicker(); };
    header.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); header.click(); } };
    var strip = document.getElementById('todayScheduleGrid');
    strip.className = 'desk-dates';
    strip.setAttribute('aria-label', '今天和接下来两周');
    body.before(document.getElementById('todayUpcomingError'));
    room.querySelector('.day-title').insertAdjacentHTML('beforeend',
      '<button type="button" class="desk-today" hidden>' +
      (typeof handIcon === 'function' ? handIcon('back', {cls: 'desk-today-ic'}) : '') +
      '<span>回到今天</span></button>');
    room.querySelector('.desk-today').onclick = function() { showTodayScheduleDetail(localDateString()); };
    chart.title = '拖动预演客户工作时段，双击重置';
    chart.addEventListener('dblclick', clearTidePreview);
    chart.insertAdjacentHTML('beforebegin', '<div class="desk-clock"><time></time><span>本地时间</span><button type="button">返回现在</button></div>');
    chart.insertAdjacentHTML('afterend', '<button type="button" class="desk-working" aria-pressed="false"><span></span><small>工作时段内</small></button>');
    if (window.deskAgenda) window.deskAgenda.layout(room, strip, chart);
    else body.before(strip);
    var grid = document.getElementById('todayTideGrid');
    grid.querySelector('.desk-clock button').addEventListener('click', clearTidePreview);
    grid.querySelector('.desk-working').addEventListener('click', function() {
      if (grid.querySelector('.is-selection-mode')) return;
      var limited = grid.classList.toggle('desk-filter');
      this.setAttribute('aria-pressed', String(limited));
      this.querySelector('small').textContent = limited ? '显示全部' : '工作时段内';
      this.title = limited ? '显示全部待办' : '只看处于客户工作时段的待办';
      window.deskAgenda.counts();
    });
  }
  var dragging = false;
  chart.addEventListener('pointerdown', function(e) {
    dragging = true;
    if (chart.setPointerCapture) { try { chart.setPointerCapture(e.pointerId); } catch (err) {} }
    setTidePreview(tideMinFromX(e.clientX));
    if (e.cancelable) e.preventDefault();
  });
  chart.addEventListener('pointermove', function(e) {
    if (dragging) setTidePreview(tideMinFromX(e.clientX));
    else showTideGhost(e.clientX);
  });
  chart.addEventListener('pointerup', function() { dragging = false; hideTideGhost(); });
  chart.addEventListener('pointercancel', function() { dragging = false; hideTideGhost(); });
  chart.addEventListener('pointerleave', function() { if (!dragging) hideTideGhost(); });
  chart.addEventListener('keydown', function(e) {
    var base = _tidePreview == null ? tideNowMin() : _tidePreview;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      var step = e.shiftKey ? 180 : 30;
      setTidePreview(base + (e.key === 'ArrowRight' ? step : -step));
      e.preventDefault();
    } else if (e.key === 'Home' || e.key === 'Escape') {
      clearTidePreview();
      e.preventDefault();
    }
  });
  tideSyncNarrow();
  window.addEventListener('resize', tideSyncNarrow);
  if (window.matchMedia) {
    try { window.matchMedia('(max-width: 820px)').addEventListener('change', tideSyncNarrow); } catch (err) {}
  }
}
function updateTodayFocusClock(r) {
  var el = document.getElementById('todayDockClock');
  if (!el) return;
  var focusId = document.getElementById('todayFocus')?.dataset.reminderId;
  var rem = r || _tideActiveReminders.find(function(item) { return String(item.id) === focusId; }) || _tideActiveReminders[0];
  if (!rem) { el.innerHTML = ''; return; }
  if (!rem.timezone) {
    el.innerHTML = '<span class="micro">对方当地时间</span><span class="tide-clock">—</span><span class="tide-clock-note">时区未知，可到客户资料补充</span>';
    return;
  }
  var ms = tideDayStartMs() + tideActiveMin() * 60000;
  var p = tideDateParts(rem.timezone, ms);
  var working = tideIsWorking(rem.timezone, ms);
  el.innerHTML = '<span class="micro">对方当地时间</span><span class="tide-clock">' +
    (p.hh < 10 ? '0' : '') + p.hh + ':' + (p.mm < 10 ? '0' : '') + p.mm + '</span>' +
    '<span class="tide-clock-note">' + (working ? '工作时间' : '非工作时间') + ' · ' + escapeHtml(rem.timezone) + '</span>';
}

function resetDashboardExtras() {
  _dashboardExtrasState = {
    key: '',
    logs: { loadedAt: 0, failed: false, promise: null },
    weekly: { loadedAt: 0, failed: false, promise: null },
  };
}

function dashboardExtrasStateForCurrentContext() {
  var key = JSON.stringify([String(currentUser && currentUser.id || ''), localDateString(), _lastMutationAt]);
  if (_dashboardExtrasState.key !== key) {
    _dashboardExtrasState = {
      key: key,
      logs: { loadedAt: 0, failed: false, promise: null },
      weekly: { loadedAt: 0, failed: false, promise: null },
    };
  }
  return _dashboardExtrasState;
}

function renderDashboardRecentActivity(logs) {
  var actEl = document.getElementById('recentActivity');
  if (!actEl) return;
  actEl.innerHTML = logs.length ? logs.map(function(l) {
    return '<div class="log-item"><span class="log-time">' + (window.trosaDesktop?.isDesktop ? logTimeLabel(l.created_at) : escapeHtml(l.created_at || '')) + '</span><span class="log-action">' + escapeHtml(window.trosaDesktop?.isDesktop ? logActionLabel(l.action) : l.action || '') + '</span><span class="log-detail">' + renderRichText(l.details || '') + '</span></div>';
  }).join('') : window.trosaDesktop?.isDesktop ? '<p class="desk-empty-log">暂无动态</p>' : '<div class="empty-state"><p>暂无最近动态</p></div>';
}

function todayWeeklyMemberId() {
  if (typeof currentUser !== 'undefined' && currentUser) {
    var id = typeof currentUser === 'object' ? currentUser.id : currentUser;
    if (id) return String(id);
  }
  return typeof defaultWeeklyMember === 'function' ? defaultWeeklyMember() : '';
}

function todayWeeklySummaryUrl(uid, offset) {
  var weekStart = typeof getWeekStart === 'function' ? getWeekStart(0) : localDateString();
  return '/api/weekly-summary/' + encodeURIComponent(uid) + '?week_start=' + encodeURIComponent(weekStart) +
    '&limit=30&offset=' + (offset || 0);
}

function loadDashboardExtra(kind, retry) {
  if (kind !== 'logs' && kind !== 'weekly') return Promise.resolve();
  var state = dashboardExtrasStateForCurrentContext();
  var section = state[kind];
  var isCurrent = function() { return _dashboardExtrasState === state && state[kind] === section; };
  var now = Date.now();
  if (!retry && section.loadedAt && now >= section.loadedAt && now - section.loadedAt < _DASHBOARD_CACHE_TTL_MS) return Promise.resolve();
  if (!retry && section.failed) return Promise.resolve();
  if (section.promise) return section.promise;
  var el = document.getElementById(kind === 'logs' ? 'recentActivity' : 'weeklyFollowList');
  if (el && !section.loadedAt) {
    el.innerHTML = '<div class="empty-state"><p>' + (kind === 'logs' ? '正在加载最近动态…' : '正在加载本周记录…') + '</p></div>';
  }
  var weeklyUid = kind === 'weekly' ? todayWeeklyMemberId() : '';
  var url = kind === 'logs' ? '/api/logs?limit=8' : todayWeeklySummaryUrl(weeklyUid, 0);
  var operation = api(url, { silentError: !!window.trosaDesktop?.isDesktop }).then(function(data) {
    if (!isCurrent()) return;
    if (kind === 'logs') {
      if (!Array.isArray(data)) throw new Error('最近动态格式无效');
      renderDashboardRecentActivity(data);
      return;
    }
    if (!data || typeof data !== 'object') throw new Error('本周记录格式无效');
    return loadTodayWeeklyReport(data, weeklyUid);
  }).then(function() {
    if (!isCurrent()) return;
    section.loadedAt = Date.now();
    section.failed = false;
  }).catch(function() {
    if (!isCurrent()) return;
    section.failed = true;
    var target = document.getElementById(kind === 'logs' ? 'recentActivity' : 'weeklyFollowList');
    if (target) {
      var label = kind === 'logs' ? '最近动态' : '本周记录';
      target.innerHTML = '<div class="empty-state list-error-state" role="status"><p>' + label + '暂时无法加载</p><button class="btn btn-sm" type="button">重新加载</button></div>';
      target.querySelector('button')?.addEventListener('click', function() { loadDashboardExtra(kind, true); });
    }
  }).finally(function() {
    if (isCurrent() && section.promise === operation) section.promise = null;
  });
  section.promise = operation;
  return operation;
}

function loadDashboardExtras() {
  var details = document.querySelector('#todayRoom .today-more');
  if (!details || !details.open) return Promise.resolve();
  dashboardExtrasStateForCurrentContext();
  var weekly = loadDashboardExtra('weekly');
  return document.getElementById('recentActivity') ? Promise.all([loadDashboardExtra('logs'), weekly]) : weekly;
}

function bindDashboardExtrasToggle() {
  var details = document.querySelector('#todayRoom .today-more');
  if (!details || details.dataset.dashboardExtrasBound === '1') return;
  details.dataset.dashboardExtrasBound = '1';
  details.addEventListener('toggle', function() {
    if (details.open) loadDashboardExtras();
  });
}

async function loadDashboard() {
  var startedAt = Date.now();
  var owner = String(currentUser && currentUser.id || '');
  var pageDay = localDateString();
  _pageDataLoadedAt = startedAt;
  bindDashboardExtrasToggle();
  if (document.querySelector('#todayRoom .today-more')?.open) loadDashboardExtras();
  if (owner && _dashboardCacheAt && startedAt >= _dashboardCacheAt &&
      startedAt - _dashboardCacheAt < _DASHBOARD_CACHE_TTL_MS &&
      _dashboardCacheMutationAt === _lastMutationAt && _dashboardCacheOwner === owner &&
      _dashboardCacheDay === pageDay) return;
  var mutationAtStart = _lastMutationAt;
  var loadKey = JSON.stringify([owner, pageDay, mutationAtStart]);
  if (owner && _dashboardLoadInFlight && _dashboardLoadInFlight.key === loadKey &&
      _dashboardLoadInFlight.token === _dashboardLoadToken) return _dashboardLoadInFlight.promise;
  _todayFactsCache = {};
  initTodayTide();
  window.deskAgenda?.refresh();
  if (window.deskAgenda) document.getElementById('todayRoom').dataset.localDay = localDateString();
  var loadToken = ++_dashboardLoadToken;
  var errorEl = document.getElementById('todayDashboardError');
  var showError = function(message) {
    if (!errorEl) return;
    errorEl.hidden = false;
    if (window.trosaDesktop?.isDesktop) {
      errorEl.innerHTML = loadFailureHtml(null, todayFailed ? '今日待办' : '统计', 'loadDashboard()');
      return;
    }
    errorEl.innerHTML = '<span>' + escapeHtml(message || '今天数据暂时无法加载') + '</span><button type="button" class="btn btn-sm" onclick="loadDashboard()">重新加载</button>';
  };
  var clearError = function() { if (errorEl) { errorEl.hidden = true; errorEl.innerHTML = ''; } };
  clearError();
  if (!_deskDate) {
    if (window.deskAgenda) window.deskAgenda.dateTitle(new Date());
    else document.getElementById('dashDate').textContent = formatChineseToday();
  }

  // Keep the core Today requests independent. Secondary history is loaded only
  // when its folded panel opens; the two reminder reads still decide the
  // 14-day schedule together so a failed upcoming read never blanks the table.
  var dashboardRead = { silentError: !!window.trosaDesktop?.isDesktop };
  var todayRequest = api('/api/reminders/today', dashboardRead);
  var upcomingRequest = api('/api/reminders/upcoming', dashboardRead);
  var todaySettled = false;
  var todaySucceeded = false;
  var upcomingSettled = false;
  var upcomingResult = null;
  var todayFailed = false;
  var cacheResults = { today: false, upcoming: false };

  // A slower earlier read must not repaint today's stats/reminders over a newer
  // one (e.g. completing a task then returning to Today).
  var isStale = function() { return loadToken !== _dashboardLoadToken; };
  var renderTodayScheduleIfReady = function() {
    if (isStale() || !todaySettled || !upcomingSettled) return;
    if (upcomingResult && upcomingResult.ok) {
      clearTodayUpcomingError();
      renderTodaySchedule((dashboardReminders || []).concat(upcomingResult.value));
      if (window.deskAgenda && todaySucceeded) window.deskAgenda.sync();
    } else {
      renderTodayUpcomingError();
    }
    // The empty-day line (“下一件：…”) reads _tideUpcomingCache, so refresh it
    // once the upcoming read has settled too.
    if (!window.trosaDesktop?.isDesktop && todaySucceeded && !(dashboardReminders || []).length) renderTodayTasks(dashboardReminders);
  };

  var todayDone = todayRequest.then(function(reminders) {
    if (isStale()) return;
    cacheResults.today = Array.isArray(reminders);
    dashboardReminders = reminders || [];
    _todayRendered = true;
    _todayLastSuccessAt = Date.now();
    todaySucceeded = true;
    clearTodayStale();
    if (!_deskDate && !(window.trosaDesktop?.isDesktop && upcomingSettled && upcomingResult?.ok)) renderTodayTasks(dashboardReminders);
    todaySettled = true;
    renderTodayScheduleIfReady();
  }, function() {
    if (isStale()) return;
    todaySettled = true;
    if (_todayRendered) {
      // Keep what is already on screen; say that the refresh failed instead of
      // painting an empty day.
      renderTodayStale();
    } else {
      clearTodayStale();
      todayFailed = true;
      dashboardReminders = [];
      renderTodayError();
      showError('今日跟进暂时无法加载；待办没有被标记完成，客户数据也没有被清空。');
    }
    renderTodayScheduleIfReady();
  });

  var upcomingDone = upcomingRequest.then(function(upcoming) {
    if (isStale()) return;
    cacheResults.upcoming = Array.isArray(upcoming);
    _tideUpcomingCache = upcoming || [];
    upcomingResult = { ok: true, value: _tideUpcomingCache };
    upcomingSettled = true;
    renderTodayScheduleIfReady();
  }, function() {
    if (isStale()) return;
    _tideUpcomingCache = [];
    upcomingResult = { ok: false, value: [] };
    upcomingSettled = true;
    renderTodayScheduleIfReady();
  });

  var loadFlight;
  var loadCompletion = Promise.allSettled([todayDone, upcomingDone]).then(function() {
    if (!isStale() && _lastMutationAt === mutationAtStart && cacheResults.today && cacheResults.upcoming) {
      _dashboardCacheAt = Date.now();
      _dashboardCacheMutationAt = mutationAtStart;
      _dashboardCacheOwner = owner;
      _dashboardCacheDay = pageDay;
    }
  }).finally(function() {
    if (_dashboardLoadInFlight === loadFlight) _dashboardLoadInFlight = null;
  });
  loadFlight = { key: loadKey, token: loadToken, promise: loadCompletion };
  if (owner) _dashboardLoadInFlight = loadFlight;
  await loadCompletion;
}

function renderTodayError() {
  setTodayWorkspaceEmpty(true);
  updateTodayQueueLabel([]);
  var remEl = document.getElementById('todayReminders');
  if (remEl) {
    if (window.trosaDesktop?.isDesktop) {
      document.getElementById('todayRoom').classList.add('is-clear', 'no-timezones');
      remEl.replaceChildren();
    } else remEl.innerHTML = '<div class="today-load-error" role="status"><strong>今天的待办没有加载出来</strong><span>这可能是网络或服务问题，不是「今天没有待办」。待办没有被标记完成，客户数据也没有被清空。</span></div>';
  }
  var focus = document.getElementById('todayFocus');
  if (focus) {
    focus.innerHTML = '';
    delete focus.dataset.reminderId;
    delete focus.dataset.customerId;
  }
  var wide = document.getElementById('todayWideDetail');
  if (wide) {
    wide.innerHTML = '';
    delete wide.dataset.reminderId;
    delete wide.dataset.customerId;
  }
  renderTideChart();
  updateTideCaption();
}

function renderTodayStale() {
  var el = document.getElementById('todayStaleBanner');
  if (!el) return;
  var at = _todayLastSuccessAt ? new Date(_todayLastSuccessAt) : null;
  var hhmm = at ? (('0' + at.getHours()).slice(-2) + ':' + ('0' + at.getMinutes()).slice(-2)) : '';
  el.hidden = false;
  if (window.trosaDesktop?.isDesktop) {
    el.innerHTML = '<div class="desk-load-error">刷新失败 · ' + (hhmm ? escapeHtml(hhmm) : '上次') + ' 的待办<button type="button" title="重试" aria-label="重试" onclick="loadDashboard()">' + uiIcon('refresh') + '</button></div>';
    return;
  }
  el.innerHTML = '<span>刷新失败 · 显示的是 ' + escapeHtml(hhmm) + ' 加载的内容，没有丢失任何待办</span><button type="button" class="btn btn-sm" onclick="loadDashboard()">重试</button>';
}

function clearTodayStale() {
  var el = document.getElementById('todayStaleBanner');
  if (el) { el.hidden = true; el.innerHTML = ''; }
}

function renderTodayUpcomingError() {
  if (_deskDate && !_todayRendered) showTodayScheduleDetail(localDateString());
  var el = document.getElementById('todayUpcomingError');
  if (el) {
    el.hidden = false;
    el.innerHTML = window.trosaDesktop?.isDesktop ? loadFailureHtml(null, '后续待办', 'reloadTodayUpcoming()') : '<span>未来 14 天暂时无法加载。</span><button type="button" class="btn btn-sm" onclick="reloadTodayUpcoming()">重试</button>';
  }
  var grid = document.getElementById('todayScheduleGrid');
  if (grid && !window.deskAgenda) grid.innerHTML = '';
  var detail = document.getElementById('todayScheduleDetail');
  if (detail) detail.textContent = '加载失败后这里暂不显示';
}

function clearTodayUpcomingError() {
  var el = document.getElementById('todayUpcomingError');
  if (el) { el.hidden = true; el.innerHTML = ''; }
}

function reloadTodayUpcoming() {
  clearTodayUpcomingError();
  return api('/api/reminders/upcoming', { silentError: !!window.trosaDesktop?.isDesktop }).then(function(upcoming) {
    _tideUpcomingCache = upcoming || [];
    renderTodaySchedule((dashboardReminders || []).concat(_tideUpcomingCache));
  }).catch(function() {
    renderTodayUpcomingError();
  });
}

function setTodayWorkspaceEmpty(isEmpty) {
  var workspace = document.querySelector('#page-dashboard .today-workspace');
  var shell = document.querySelector('#page-dashboard .today-fullscreen-shell');
  if (workspace) workspace.classList.toggle('is-empty', !!isEmpty);
  if (shell) shell.classList.toggle('is-empty', !!isEmpty);
}

function renderTodayTasks(reminders, resume) {
  var remEl = document.getElementById('todayReminders');
  if (!remEl) return;
  var focused = remEl.querySelector(':focus');
  var expanded = remEl.querySelector('.today-task-row.selected');
  var expandedId = expanded?.dataset.reminderId;
  var reading = window.deskAgenda && currentPage === 'dashboard' && !document.querySelector('.modal-overlay.show');
  var anchor = reading && expanded ? expanded.getBoundingClientRect().top : null;
  var rowIndex = expanded ? Array.from(remEl.querySelectorAll('.tide-row')).indexOf(expanded) : -1;
  function afterRemoval() {
    if (!reading || !expanded || (document.activeElement !== document.body && !focused &&
        document.activeElement.id !== 'desktopCapture')) return;
    var rows = Array.from(remEl.querySelectorAll('.tide-row')).filter(row => row.offsetHeight);
    var next = rows[Math.min(rowIndex, rows.length - 1)];
    // A short list returns to the date. In a long queue keep the next task in view.
    var y = next ? next.getBoundingClientRect().bottom + scrollY + 12 - innerHeight : 0;
    window.scrollTo({top: Math.min(scrollY, Math.max(0, y)), behavior:'instant'});
    (next || document.querySelector('.desk-day.selected'))?.focus({preventScroll:true});
  }
  if (window.trosaDesktop?.isDesktop) {
    closeDeskContext();
    var room = document.getElementById('todayRoom');
    room.classList.toggle('desk-future', !!_deskDate);
    room.querySelector('.desk-today').hidden = !_deskDate;
    if (window.deskAgenda) window.deskAgenda.dateTitle(new Date(tideDayStartMs()));
    else document.getElementById('dashDate').textContent = formatChineseToday(new Date(tideDayStartMs()));
  }
  _tideActiveReminders = reminders || [];
  _tideWindowsCache = {};
  var isEmpty = !reminders || reminders.length === 0;
  setTodayWorkspaceEmpty(isEmpty);
  // Nothing due: the empty day chart and its time controls carry no meaning
  // (a brand-new member has no customers at all), so the room drops them.
  var tideRoom = document.getElementById('todayRoom');
  if (tideRoom) tideRoom.classList.toggle('is-clear', isEmpty);
  if (window.trosaDesktop?.isDesktop && tideRoom) {
    if (isEmpty || !reminders.some(r => r.timezone)) tideRoom.querySelector('.desk-filter .desk-working')?.click();
    tideRoom.classList.toggle('no-timezones', !isEmpty && !reminders.some(function(item) { return item.timezone; }));
    tideRoom.classList.toggle('has-overdue', overdueForRescheduling().length > 0);
    tideRoom.classList.toggle('has-batch', reminders.filter(r => todayDueGroup(r.remind_date) === 'today').length > 1);
  }
  updateTodayQueueLabel(reminders);
  if (isEmpty) {
    toggleTodayQueue(false);
    clearTidePreview();
    // 日程数据稍后到达时只更新说明，保留正在画的日出。
    var clearHint = remEl.querySelector('.today-clear > span');
    if (!clearHint) {
      remEl.innerHTML = '<div class="today-clear">' + emptyIllustration('clear') +
        '<strong>今天已经处理完了</strong><span></span></div>';
      clearHint = remEl.querySelector('.today-clear > span');
    }
    if (window.trosaDesktop?.isDesktop) {
      clearHint.previousElementSibling.textContent = _deskDate ? '暂无待办' : '暂无待办';
      var next = _tideUpcomingCache.find(function(r) {
        var key = String(r.remind_date).slice(0, 10);
        return key > (_deskDate || localDateString()) && document.querySelector('[data-schedule-date="' + CSS.escape(key) + '"]');
      });
      clearHint.replaceChildren();
      if (next) {
        var nextDay = next.remind_date.slice(0, 10);
        var jump = document.createElement('button');
        jump.type = 'button';
        jump.textContent = '' + formatChineseDate(nextDay) + '　' + (next.customer_company || next.customer_name || '') + ' →';
        jump.onclick = function() { showTodayScheduleDetail(nextDay); };
        clearHint.append(jump);
      }
    }
    if (!window.trosaDesktop?.isDesktop) clearHint.textContent = tideEmptyNextText();
    var focusEmpty = document.getElementById('todayFocus');
    if (focusEmpty) {
      focusEmpty.innerHTML = '<div class="empty-state"><p>今天没有待处理事项</p></div>';
      delete focusEmpty.dataset.reminderId;
      delete focusEmpty.dataset.customerId;
    }
    updateTodayRoomStatus();
    var wideEmpty = document.getElementById('todayWideDetail');
    if (wideEmpty) {
      wideEmpty.innerHTML = '';
      delete wideEmpty.dataset.reminderId;
      delete wideEmpty.dataset.customerId;
    }
    renderTideChart();
    updateTideCaption();
    window.deskAgenda?.drawDay();
    afterRemoval();
    return;
  }

  var selectedRow = remEl.querySelector('.today-task-row.selected');
  var selectedId = selectedRow ? Number(selectedRow.dataset.reminderId) : Number(reminders[0].id);
  var hadSelection = !!selectedRow && reminders.some(function(item) { return Number(item.id) === selectedId; });
  if (!reminders.some(function(item) { return Number(item.id) === selectedId; })) selectedId = Number(reminders[0].id);
  reconcileKeyedElements(remEl, reminders, {
    selector: '.today-task-row',
    // API order is temporary. Only the final time-zone groups are visible.
    reflow: !window.deskAgenda,
    key: function(item) { return 'reminder-' + item.id; },
    render: function(item, index) { return buildTodayTaskRow(item, index, Number(item.id) === selectedId); }
  });
  applyTodayGroups(true);
  if (!hadSelection) {
    // Rows are regrouped by who is reachable now, so the default pick is the first row on screen,
    // not the first item the API returned; otherwise the side card describes a row nobody can see.
    var firstRow = remEl.querySelector('.today-task-row');
    if (firstRow) selectedId = Number(firstRow.dataset.reminderId);
    remEl.querySelectorAll('.today-task-row').forEach(function(row) {
      row.classList.toggle('selected', Number(row.dataset.reminderId) === selectedId);
    });
  }
  renderTideChart();
  updateTideCaption();
  if (window.trosaDesktop?.isDesktop) {
    window.deskAgenda?.drawDay();
    // Fetch history only when a row is expanded, not on every date change.
    remEl.querySelectorAll('.today-task-row').forEach(function(row) {
      row.classList.remove('selected');
      row.setAttribute('aria-expanded','false');
    });
    var back = resume && Array.from(remEl.querySelectorAll('.tide-row')).find(row =>
      row.dataset.reminderId === resume.id && row.dataset.customerId === resume.customer && row.offsetHeight);
    if (back || (expandedId && hadSelection)) {
      var target = back || expanded;
      window.deskAgenda.reflow = true;
      try { selectTodayReminder(Number(target.dataset.reminderId)); } finally { window.deskAgenda.reflow = false; }
      if (back) {
        var history = remEl.querySelector('details.room-panel');
        if (history) history.open = resume.history;
        var facts = document.getElementById('todayFacts');
        if (facts) facts.scrollTop = resume.facts;
      }
      if (reading && target.offsetHeight) {
        // offsetTop is unaffected by the day-entry animation.
        var top = target.getBoundingClientRect().top + scrollY;
        var y = back ? resume.scroll + target.offsetTop - resume.offset : top - anchor;
        window.scrollTo({top:y, behavior:'instant'});
        if (back || document.activeElement === document.body) target.focus({preventScroll:true});
      }
    } else afterRemoval();
    if (focused?.isConnected && focused.offsetHeight && remEl.contains(focused)) focused.focus({preventScroll:true});
    return;
  }
  renderTodayFocus(reminders.filter(function(item) { return Number(item.id) === selectedId; })[0] || reminders[0]);
}

// One last thing to look forward to, when the day itself is clear.
function tideEmptyNextText() {
  var up = _tideUpcomingCache || [];
  if (!up.length) return window.trosaDesktop?.isDesktop ? '' : '接下来 14 天也没有安排。';
  var first = up[0];
  var date = String(first.remind_date || '').substring(0, 10);
  var who = first.customer_company || first.customer_name || '客户';
  return '下一件：' + formatChineseDate(date) + ' · ' + who;
}

function buildTodayTaskRow(r, index, selected) {
  var today = localDateString();
  var date = String(r.remind_date || '').substring(0, 10);
  var overdueDays = date ? Math.round((new Date(today + 'T00:00:00').getTime() - new Date(date + 'T00:00:00').getTime()) / 86400000) : 0;
  var overdueLabel = overdueDays > 0 ? ('逾期 ' + overdueDays + ' 天') : '';
  var name = r.customer_company || r.customer_name || '未命名客户';
  var action = r.task_title || r.title || r.content || '联系客户';
  var customerId = Number(r.customer_id);
  var isMultiSelected = selectedTodayCustomers.has(customerId);
  var t = tideActiveMin();
  var recordId = window.trosaDesktop?.isDesktop ? 'todayRecord' + Number(r.id) : '';
  return '<div class="today-task-row tide-row' + (selected ? ' selected' : '') + (isMultiSelected ? ' is-multi-selected' : '') + '" data-reminder-id="' + r.id + '" data-customer-id="' + customerId + '" data-remind-date="' + escapeHtml(date) + '" data-due-group="' + todayDueGroup(r.remind_date) + '" data-tide-state="' + (r.timezone ? tideGroupOf(r, t) : 'unknown') + '" role="button" tabindex="0" onclick="selectTodayReminder(' + r.id + ')" onkeydown="if(event.target===this&&(event.key===\'Enter\'||event.key===\' \')){event.preventDefault();selectTodayReminder(' + r.id + ')}">' +
    '<div class="tide-c1"' + (recordId ? ' id="' + recordId + 'Task"' : '') + '>' +
      '<div class="tide-c1-top">' +
        '<span class="today-task-index-wrap">' +
          '<span class="today-task-index">' + (index + 1) + '</span>' +
          '<input type="checkbox" class="table-checkbox today-task-checkbox" data-id="' + customerId + '" onclick="event.stopPropagation()" onchange="updateTodaySelection()"' + (isMultiSelected ? ' checked' : '') + ' aria-label="选择 ' + escapeHtml(name) + '">' +
        '</span>' +
        '<span class="tide-name"><button type="button" title="' + escapeHtml(name) + '" onclick="event.stopPropagation();openEditModal(' + customerId + ',{returnTo:\'dashboard\'})">' + escapeHtml(name) + '</button></span>' +
        (overdueLabel ? '<span class="tide-overdue">' + statusGlyph('alert', overdueLabel, overdueDays + ' 天') + '</span>' : '') +
      '</div>' +
      '<div class="tide-c1-bot"><span class="tide-action">' + escapeHtml(action) + '</span></div>' +
    '</div>' +
    '<div class="tide-track">' + tideTrackHtml(r, t) + '</div>' +
    '<div class="tide-c3">' + tideC3Html(r, t) + '</div>' +
    (recordId ? '<button type="button" class="desk-chat" id="' + recordId + '" aria-labelledby="' + recordId + ' ' + recordId + 'Task" onclick="event.stopPropagation();openTaskRecord(' + Number(r.id) + ')">记录</button>' : '') +
  '</div>';
}

function todayTaskIdsFromDom() {
  return Array.from(document.querySelectorAll('#todayReminders .today-task-row')).map(function(row) {
    return Number(row.dataset.reminderId);
  });
}

function refreshTodayTaskIndexes() {
  document.querySelectorAll('#todayReminders .today-task-row').forEach(function(row, index) {
    var indexEl = row.querySelector('.today-task-index');
    if (indexEl) indexEl.textContent = String(index + 1);
  });
}

// The day a task belongs to is still the first thing a person reads.
function todayDueGroup(remindDate) {
  var date = String(remindDate || '').substring(0, 10);
  if (!date) return 'unscheduled';
  var today = localDateString();
  if (date < today) return 'overdue';
  if (date === today) return 'today';
  return 'later';
}

var TODAY_DUE_GROUP_LABELS = { overdue: '已逾期', today: '今天', later: '稍后', unscheduled: '未安排日期' };

// Rebuild the table at the active moment: the three tide groups plus the quiet
// "timezone unknown" group, then reflow with FLIP so the movement reads.
function applyTodayGroups(refresh = false) {
  var list = document.getElementById('todayReminders');
  if (!list) return;
  var t = tideActiveMin();
  var rowEls = Array.prototype.slice.call(list.querySelectorAll('.today-task-row'));
  if (!rowEls.length) return;
  var byId = {};
  rowEls.forEach(function(row) { byId[row.dataset.reminderId] = row; });
  var groups = tideOrderedGroups(_tideActiveReminders, t);
  if (window.deskAgenda) return window.deskAgenda.group(groups,byId,t,refresh);
  var reduceMotion = window.trosaDesktop?.isDesktop || document.documentElement.classList.contains('reduce-motion') ||
    !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var before = {};
  if (!reduceMotion) rowEls.forEach(function(row) { before[row.dataset.reminderId] = row.getBoundingClientRect().top; });

  var frag = document.createDocumentFragment();
  TIDE_GROUP_ORDER.forEach(function(key) {
    var entries = groups[key];
    if (!entries || !entries.length) return;
    var label = document.createElement('div');
    label.className = 'today-group-label' + (key === 'open' ? ' is-open' : '');
    label.setAttribute('role', 'presentation');
    label.innerHTML = '<span>' + TIDE_GROUP_LABELS[key] + ' · ' + entries.length + '</span>';
    frag.appendChild(label);
    entries.forEach(function(entry) {
      var row = byId[entry.r.id];
      if (!row) return;
      row.dataset.tideState = entry.r.timezone ? entry.st.k : 'unknown';
      row.dataset.dueGroup = todayDueGroup(entry.r.remind_date);
      var c3 = row.querySelector('.tide-c3');
      if (c3) c3.innerHTML = tideC3Html(entry.r, t);
      var track = row.querySelector('.tide-track');
      if (track) track.innerHTML = tideTrackHtml(entry.r, t);
      frag.appendChild(row);
    });
  });
  var expanded = list.querySelector('#todayDock');
  list.textContent = '';
  list.appendChild(frag);
  if (expanded) list.querySelector('.today-task-row.selected').after(expanded);
  refreshTodayTaskIndexes();

  if (!reduceMotion) {
    rowEls.forEach(function(row) {
      var from = before[row.dataset.reminderId];
      if (from == null || !row.animate) return;
      var dy = from - row.getBoundingClientRect().top;
      if (!dy) return;
      row.animate(
        [{ transform: 'translateY(' + dy + 'px)' }, { transform: 'translateY(0)' }],
        { duration: 520, easing: 'cubic-bezier(.22,.61,.36,1)' }
      );
    });
  }
  updateTideLines();
}

var _todaySortRetryIds = null;
var _todaySortStatusTimer = null;
var _todaySortSaveTimer = null;
var _todaySortSaveToken = 0;
var _todaySortEscapeHandler = null;
var _todaySortDocumentMoveHandler = null;
var _todaySortDocumentUpHandler = null;
var _todaySortWindowBlurHandler = null;
var _todaySortVisibilityHandler = null;
var _cancelTodayTaskDrag = null;

function setTodaySortStatus(state, message) {
  var status = document.getElementById('todaySortStatus');
  if (!status) return;
  clearTimeout(_todaySortStatusTimer);
  status.className = 'today-sort-status' + (state ? ' ' + state : '');
  if (state === 'error') {
    status.innerHTML = '<span>!</span><span>' + escapeHtml(message || '顺序保存失败') + '</span><button type="button" onclick="retryTodayTaskOrder()">重试</button>';
    return;
  }
  var icon = state === 'saving' ? '<i></i>' : (state === 'success' ? uiIcon('check') : '');
  status.innerHTML = icon + '<span>' + escapeHtml(message || '') + '</span>';
  if (state === 'success') {
    _todaySortStatusTimer = setTimeout(function() {
      status.classList.add('is-hiding');
      setTimeout(function() { status.className = 'today-sort-status'; status.innerHTML = ''; }, 220);
    }, 1500);
  }
}

async function persistTodayTaskOrder(explicitIds) {
  var ids = explicitIds || todayTaskIdsFromDom();
  if (!ids.length) return;
  var byId = {};
  dashboardReminders.forEach(function(reminder) { byId[Number(reminder.id)] = reminder; });
  dashboardReminders = ids.map(function(id) { return byId[id]; }).filter(Boolean);
  refreshTodayTaskIndexes();
  var saveToken = ++_todaySortSaveToken;
  setTodaySortStatus('saving', '正在保存顺序…');
  try {
    var result = await api('/api/reminders/today/order', {
      method: 'POST', skipGlobalSync: true, body: JSON.stringify({ ids: ids })
    });
    if (!result || !result.success) throw new Error('保存未完成');
    if (saveToken !== _todaySortSaveToken) return;
    _todaySortRetryIds = null;
    setTodaySortStatus('success', '顺序已保存');
  } catch (e) {
    if (saveToken !== _todaySortSaveToken) return;
    _todaySortRetryIds = ids.slice();
    setTodaySortStatus('error', '保存失败');
  }
}

function retryTodayTaskOrder() {
  if (_todaySortRetryIds) persistTodayTaskOrder(_todaySortRetryIds.slice());
}

function captureTodayTaskPositions(list) {
  var positions = {};
  list.querySelectorAll('.today-task-row').forEach(function(row) {
    positions[row.dataset.reminderId] = row.getBoundingClientRect();
  });
  return positions;
}

function animateTodayTaskReflow(list, previousPositions) {
  list.querySelectorAll('.today-task-row').forEach(function(row) {
    var previous = previousPositions[row.dataset.reminderId];
    if (!previous) return;
    var current = row.getBoundingClientRect();
    var deltaY = previous.top - current.top;
    if (!deltaY) return;
    row.style.transition = 'none';
    row.style.transform = 'translateY(' + deltaY + 'px)';
    requestAnimationFrame(function() {
      requestAnimationFrame(function() {
        row.style.transition = 'transform 190ms cubic-bezier(.2,.8,.2,1)';
        row.style.transform = '';
        setTimeout(function() { row.style.transition = ''; }, 210);
      });
    });
  });
}

function scheduleTodayTaskSave(message) {
  clearTimeout(_todaySortSaveTimer);
  clearTimeout(_globalSyncTimer);
  _todaySortSaveToken++;
  _todaySortRetryIds = null;
  setTodaySortStatus('saving', message || '正在保存顺序…');
  _todaySortSaveTimer = setTimeout(function() { persistTodayTaskOrder(); }, 260);
}

function initTodayTaskSorting() {
  if (_cancelTodayTaskDrag) _cancelTodayTaskDrag();
  var list = document.getElementById('todayReminders');
  if (!list) return;
  var drag = null;
  var lightPress = null;
  var longPressTimer = null;
  var longPressStart = null;
  var autoScrollFrame = null;

  function beginDrag(row, handle, e) {
    clearTimeout(_globalSyncTimer);
    var rect = row.getBoundingClientRect();
    var placeholder = document.createElement('div');
    placeholder.className = 'today-task-placeholder';
    placeholder.style.height = rect.height + 'px';
    list.insertBefore(placeholder, row);
    drag = { row: row, handle: handle, placeholder: placeholder, pointerId: e.pointerId,
      pointerOffsetY: e.clientY - rect.top, initialIds: todayTaskIdsFromDom(), scrollVelocity: 0,
      lastClientX: e.clientX, lastClientY: e.clientY };
    row.classList.add('is-dragging');
    row.style.position = 'fixed'; row.style.left = Math.round(rect.left) + 'px'; row.style.top = Math.round(rect.top) + 'px';
    row.style.width = Math.round(rect.width) + 'px'; row.style.height = Math.round(rect.height) + 'px'; row.style.zIndex = '10000';
    document.body.appendChild(row);
    document.body.classList.add('today-is-sorting');
    if (navigator.vibrate && e.pointerType !== 'mouse') navigator.vibrate(18);
    setTodaySortStatus('sorting', '拖动到想要的位置');
    if (!autoScrollFrame) autoScrollFrame = requestAnimationFrame(runAutoScroll);
  }

  function runAutoScroll() {
    if (!drag) { autoScrollFrame = null; return; }
    if (drag.scrollVelocity) {
      window.scrollBy(0, drag.scrollVelocity);
      updatePlaceholder(drag.lastClientX, drag.lastClientY);
    }
    autoScrollFrame = requestAnimationFrame(runAutoScroll);
  }

  function updatePlaceholder(clientX, clientY) {
    if (!drag) return;
    var target = document.elementFromPoint(clientX, clientY);
    target = target && target.closest('.today-task-row');
    if (!target || target.parentElement !== list) return;
    var rect = target.getBoundingClientRect();
    var before = clientY < rect.top + rect.height / 2;
    var reference = before ? target : target.nextSibling;
    if (reference === drag.placeholder || drag.placeholder.nextSibling === reference) return;
    var previousPositions = captureTodayTaskPositions(list);
    list.insertBefore(drag.placeholder, reference);
    animateTodayTaskReflow(list, previousPositions);
    refreshTodayTaskIndexes();
  }

  function moveFloatingRow(clientY) {
    if (!drag) return;
    drag.lastClientY = clientY;
    drag.row.style.top = Math.round(clientY - drag.pointerOffsetY) + 'px';
    var edge = 72;
    if (clientY < edge) drag.scrollVelocity = -Math.ceil((edge - clientY) / edge * 14);
    else if (clientY > window.innerHeight - edge) drag.scrollVelocity = Math.ceil((clientY - (window.innerHeight - edge)) / edge * 14);
    else drag.scrollVelocity = 0;
  }

  function finishDrag(cancelled) {
    if (!drag) return;
    var active = drag;
    drag = null;
    if (autoScrollFrame) { cancelAnimationFrame(autoScrollFrame); autoScrollFrame = null; }
    document.body.classList.remove('today-is-sorting');
    var floatingRect = active.row.getBoundingClientRect();
    list.insertBefore(active.row, active.placeholder);
    active.placeholder.remove();
    active.row.removeAttribute('style');
    active.row.classList.remove('is-dragging');
    if (cancelled) {
      var rowMap = {};
      list.querySelectorAll('.today-task-row').forEach(function(item) { rowMap[Number(item.dataset.reminderId)] = item; });
      active.initialIds.forEach(function(id) { if (rowMap[id]) list.appendChild(rowMap[id]); });
    }
    refreshTodayTaskIndexes();
    var landingRect = active.row.getBoundingClientRect();
    active.row.style.transition = 'none';
    active.row.style.transform = 'translate(' + (floatingRect.left - landingRect.left) + 'px,' + (floatingRect.top - landingRect.top) + 'px) scale(1.018)';
    requestAnimationFrame(function() {
      requestAnimationFrame(function() {
        active.row.classList.add('is-settling');
        active.row.style.transform = '';
        active.row.style.transition = '';
        setTimeout(function() { active.row.classList.remove('is-settling'); active.row.removeAttribute('style'); }, 280);
      });
    });
    if (active.handle.hasPointerCapture && active.handle.hasPointerCapture(active.pointerId)) active.handle.releasePointerCapture(active.pointerId);
    var finalIds = todayTaskIdsFromDom();
    if (!cancelled && finalIds.join(',') !== active.initialIds.join(',')) {
      if (navigator.vibrate) navigator.vibrate(16);
      var finalIndex = finalIds.indexOf(Number(active.row.dataset.reminderId));
      var badge = active.row.querySelector('.today-task-index');
      if (badge) {
        badge.classList.remove('rank-changed');
        void badge.offsetWidth;
        badge.classList.add('rank-changed');
      }
      scheduleTodayTaskSave('已移动到第 ' + (finalIndex + 1) + ' 位…');
    } else if (cancelled) {
      setTodaySortStatus('success', '已取消移动');
    } else {
      setTodaySortStatus('success', '顺序未改变');
    }
  }

  _cancelTodayTaskDrag = function() { if (drag) finishDrag(true); };

  function onDocumentKeydown(e) {
    if (drag && e.key === 'Escape') { e.preventDefault(); finishDrag(true); }
  }
  if (_todaySortEscapeHandler) document.removeEventListener('keydown', _todaySortEscapeHandler);
  _todaySortEscapeHandler = onDocumentKeydown;
  document.addEventListener('keydown', onDocumentKeydown);

  if (_todaySortDocumentMoveHandler) document.removeEventListener('pointermove', _todaySortDocumentMoveHandler);
  if (_todaySortDocumentUpHandler) {
    document.removeEventListener('pointerup', _todaySortDocumentUpHandler);
    document.removeEventListener('pointercancel', _todaySortDocumentUpHandler);
  }
  if (_todaySortWindowBlurHandler) window.removeEventListener('blur', _todaySortWindowBlurHandler);
  if (_todaySortVisibilityHandler) document.removeEventListener('visibilitychange', _todaySortVisibilityHandler);
  _todaySortDocumentMoveHandler = function(e) {
    if (longPressTimer && longPressStart && longPressStart.pointerId === e.pointerId) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
      longPressStart = null;
    }
    if (lightPress && lightPress.pointerId === e.pointerId) {
      var moved = Math.abs(e.clientX - lightPress.startX) + Math.abs(e.clientY - lightPress.startY) > 7;
      if (moved) {
        var press = lightPress;
        lightPress = null;
        press.handle.classList.remove('is-pressing');
        beginDrag(press.row, press.handle, e);
      }
    }
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    drag.lastClientX = e.clientX;
    moveFloatingRow(e.clientY);
    updatePlaceholder(e.clientX, e.clientY);
  };
  _todaySortDocumentUpHandler = function(e) {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; longPressStart = null; }
    if (lightPress && lightPress.pointerId === e.pointerId) {
      var press = lightPress;
      lightPress = null;
      press.handle.classList.remove('is-pressing');
      if (press.toggle && e.type !== 'pointercancel') {
        e.preventDefault();
        e.stopPropagation();
        updateCustomerPriority(Number(press.handle.dataset.customerLight), press.handle.classList.contains('is-on') ? 'unpin' : 'pin');
      }
      return;
    }
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    finishDrag(e.type === 'pointercancel');
  };
  _todaySortWindowBlurHandler = function() { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; longPressStart = null; } if (lightPress) { lightPress.handle.classList.remove('is-pressing'); lightPress = null; } if (drag) finishDrag(true); };
  _todaySortVisibilityHandler = function() { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; longPressStart = null; } if (document.hidden && lightPress) { lightPress.handle.classList.remove('is-pressing'); lightPress = null; } if (document.hidden && drag) finishDrag(true); };
  document.addEventListener('pointermove', _todaySortDocumentMoveHandler, { passive: false });
  document.addEventListener('pointerup', _todaySortDocumentUpHandler, { passive: false });
  document.addEventListener('pointercancel', _todaySortDocumentUpHandler, { passive: false });
  window.addEventListener('blur', _todaySortWindowBlurHandler);
  document.addEventListener('visibilitychange', _todaySortVisibilityHandler);

  list.querySelectorAll('.today-task-row').forEach(function(row) {
    if (row._todaySortCleanup) row._todaySortCleanup();
    var onRowPointerDown = function(e) {
      if (e.button !== undefined && e.button !== 0) return;
      if (e.target.closest('button, input, textarea, select, a')) return;
      if (list.classList.contains('is-selection-mode')) return;
      lightPress = { row: row, handle: row, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, toggle: false };
      if (e.pointerType === 'touch') {
        clearTimeout(longPressTimer);
        longPressStart = { row: row, pointerId: e.pointerId };
        longPressTimer = setTimeout(function() {
          longPressTimer = null;
          if (longPressStart) {
            var targetRow = longPressStart.row;
            longPressStart = null;
            lightPress = null;
            enterTodaySelectionMode(targetRow);
            if (navigator.vibrate) navigator.vibrate(15);
          }
        }, 500);
      }
    };
    row.addEventListener('pointerdown', onRowPointerDown);
    row._todaySortCleanup = function() {
      row.removeEventListener('pointerdown', onRowPointerDown);
      row._todaySortCleanup = null;
    };
  });
}

function closeDeskContext() {
  window.deskAgenda?.cancelMotion?.();
  var dock = document.getElementById('todayDock');
  document.querySelector('#todayRoom .tide-side').prepend(dock);
  dock.hidden = true;
  delete document.getElementById('todayFocus').dataset.reminderId;
}

function openTaskRecord(id) {
  const task = _tideActiveReminders.find(r => Number(r.id) === id);
  if (task?.customer_id) window.trosaDesktop.openQuickCapture({customerId:Number(task.customer_id), taskId:Number(task.id)});
}

function selectTodayReminder(reminderId) {
  var list = document.getElementById('todayReminders');
  if (list && list.classList.contains('is-selection-mode')) {
    var row = list.querySelector('.today-task-row[data-reminder-id="' + reminderId + '"]');
    if (row) {
      var cb = row.querySelector('.today-task-checkbox');
      if (cb) { cb.checked = !cb.checked; updateTodaySelection(); }
    }
    return;
  }
  var selected = _tideActiveReminders.find(function(r) { return Number(r.id) === Number(reminderId); });
  if (!selected) return;
  if (window.trosaDesktop?.isDesktop) {
    var target = list.querySelector('[data-reminder-id="' + Number(reminderId) + '"]');
    if (!target) return;
    var reveal = window.deskAgenda?.transition(target);
    var previous = list.querySelector('.today-task-row.selected');
    if (previous === target) {
      // Collapse: the dock stays in place while deskAgenda folds it away, so
      // the rows below ride its lower edge up instead of closing a blank gap.
      delete document.getElementById('todayFocus').dataset.reminderId;
      previous.classList.remove('selected');
      previous.setAttribute('aria-expanded','false');
      if (reveal) reveal();
      else closeDeskContext();
      return;
    }
    if (previous) {
      previous.classList.remove('selected');
      previous.setAttribute('aria-expanded','false');
    }
    var dock = document.getElementById('todayDock');
    target.after(dock);
    dock.hidden = false;
    target.classList.add('selected');
    target.setAttribute('aria-expanded','true');
  } else {
    list.querySelectorAll('.today-task-row').forEach(function(row) {
      row.classList.toggle('selected', Number(row.dataset.reminderId) === Number(reminderId));
    });
  }
  renderTodayFocus(selected);
  window.deskAgenda?.open(selected);
  reveal?.();
  toggleTodayQueue(false);
}

function renderTodayFocus(r) {
  var el = document.getElementById('todayFocus');
  if (!r) return;
  el.dataset.reminderId = r.id;
  el.dataset.customerId = r.customer_id;
  el.dataset.customerName = r.customer_company || r.customer_name || '当前客户';
  var name = r.customer_company || r.customer_name || '未命名客户';
  var contact = r.customer_company && r.customer_name && r.customer_company !== r.customer_name ? r.customer_name : '';
  var meta = [r.country, r.field].filter(Boolean).join(' · ');
  var website = r.website || '';
  if (website && !/^https?:\/\//i.test(website)) website = 'https://' + website;
  if (window.trosaDesktop?.isDesktop) {
    // The task row already carries the name, local time and record action.
    setHtmlIfChanged(el, '<div class="room-acts">' +
      '<button type="button" class="room-act" title="查看客户" aria-label="查看客户" onclick="openEditModal(' + Number(r.customer_id) + ',{returnTo:\'dashboard\'})">' + uiIcon('open') + '</button>' +
      (website ? '<a class="room-act" href="' + escapeHtml(website) + '" target="_blank" rel="noopener" title="网站" aria-label="网站">' + uiIcon('globe') + '</a>' : '') + '</div>' +
      (contact ? '<p class="room-hint">' + escapeHtml(contact) + '</p>' : ''));
  } else {
    setHtmlIfChanged(el, '<div class="room-acts">' +
      '<button type="button" class="room-act primary" onclick="openTodayCommunicationConfirm()" title="确认记录后，这条待办会一并完成，也可以顺手安排下一步">记录沟通</button>' +
      '<button type="button" class="room-act" onclick="openEditModal(' + Number(r.customer_id) + ',{returnTo:\'dashboard\'})">查看客户</button>' +
      (website ? '<a class="room-act" href="' + escapeHtml(website) + '" target="_blank" rel="noopener">访问网站</a>' : '') +
      '</div>' +
      (contact ? '<p class="room-hint">联系人：' + escapeHtml(contact) + '</p>' : ''));
  }
  renderTodayWideDetail(r, name, window.deskAgenda && r.timezone ? r.field : meta, website);
  updateTodayFocusClock(r);
  updateTodayRoomStatus();
  if (window.refreshDaylightRest) window.refreshDaylightRest();
}

// "9 月 29 日 · 2 天后" — the date and how far away it is, on one line.
function todayWhenText(dateValue) {
  var date = String(dateValue || '').substring(0, 10);
  if (!date) return '';
  var diff = Math.round((new Date(date + 'T00:00:00').getTime() - new Date(localDateString() + 'T00:00:00').getTime()) / 86400000);
  var base = formatChineseDate(date);
  if (isNaN(diff)) return base;
  if (diff < 0) return base + ' · 已逾期 ' + (-diff) + ' 天';
  if (diff === 0) return base + ' · 今天';
  return base + ' · ' + diff + ' 天后';
}

function updateTodayRoomStatus() {
  if (currentPage !== 'dashboard') return;
  var focus = document.getElementById('todayFocus');
  var reminderId = focus && focus.dataset.reminderId;
  var reminder = reminderId ? (dashboardReminders || []).find(function(item) { return Number(item.id) === Number(reminderId); }) : null;
  if (reminder) setRoomStatus('当前等待', reminder.why_today || '今天到期');
  else setRoomStatus('今天', '');
}

function updateTodayQueueLabel(reminders) {
  var label = document.getElementById('todayQueueLabel');
  var toggle = document.getElementById('todayQueueToggle');
  if (!label && !toggle) return;
  var count = (reminders || []).length;
  var today = localDateString();
  var overdue = (reminders || []).filter(function(item) { return String(item.remind_date || '').substring(0, 10) < today; }).length;
  if (label) label.textContent = count ? ('今天 ' + count + ' 项' + (overdue ? ' · 逾期 ' + overdue : '')) : '今天没有到期事项';
  if (toggle) toggle.disabled = !count;
}

function toggleTodayQueue(force) {
  var section = document.getElementById('todayQueue');
  var toggle = document.getElementById('todayQueueToggle');
  if (!section || !toggle) return;
  var open = typeof force === 'boolean' ? force : !section.classList.contains('is-open');
  section.classList.toggle('is-open', open);
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  toggle.classList.toggle('is-open', open);
}

// [ and ] step through today's due customers without opening the queue.
function stepTodayReminder(direction) {
  var ids = todayTaskIdsFromDom();
  if (ids.length < 2) return;
  var focus = document.getElementById('todayFocus');
  var current = ids.indexOf(Number(focus && focus.dataset.reminderId));
  var next = ids[(current + direction + ids.length) % ids.length];
  selectTodayReminder(next);
}

document.addEventListener('keydown', function(e) {
  if (currentPage !== 'dashboard' || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
  if (isRoomIndexOpen() || document.querySelector('.modal-overlay.show')) return;
  if (e.key === '[') { e.preventDefault(); stepTodayReminder(-1); }
  else if (e.key === ']') { e.preventDefault(); stepTodayReminder(1); }
  else if (e.key === 'Escape') { clearTidePreview(); toggleTodayQueue(false); }
});

var _todayFactsToken = 0;
var _todayFactsCache = {};
var _TODAY_FACTS_TTL = 60000;
var _TODAY_FACTS_LIMIT = 6;

function richPlainText(value, limit) {
  var holder = document.createElement('div');
  holder.innerHTML = renderRichText(value || '');
  var text = (holder.textContent || '').replace(/\s+/g, ' ').trim();
  return limit && text.length > limit ? text.substring(0, limit).trim() + '…' : text;
}

function todayFactDate(value) {
  var date = normalizeDateString(value || '');
  return date ? date.substring(5).replace('-', '/') : '';
}

// 稳定身份与客户工作区时间线一致：开发邮件用 outreach-<id>，沟通记录用 follow-<id>
//（两张表各自的 id 会撞，前缀把它们分开）。
function todayFactMotionKey(item) {
  return customerTimelineKey(item);
}

function openTodayFactRecord(button, customerId) {
  var key = button && button.dataset ? (button.dataset.commKey || button.dataset.motionKey || '') : '';
  openEditModal(Number(customerId), { returnTo: 'dashboard', locateKey: key });
}

function todayFactRowHtml(item, customerId) {
  var text = richPlainText(communicationDisplayText(item.content || item.subject || '', item.activity_type, item.direction), 150);
  var result = richPlainText(item.result || item.reply_content || '', 60);
  if (looksLikeRawMessageText(item.result || item.reply_content || '')) result = '';
  var kind = item.activity_type ? communicationTypeLabel(item.activity_type) : (item.type === 'outreach' ? '开发邮件' : '沟通');
  return '<button type="button" class="room-row lit-row" data-comm-key="' + escapeHtml(todayFactMotionKey(item)) + '" onclick="openTodayFactRecord(this,' + Number(customerId) + ')">' +
    '<span class="room-dt tnum">' + escapeHtml(todayFactDate(item.date || item.follow_date || item.sent_date)) + '</span>' +
    '<span class="room-row-copy"><span class="room-tx">' + escapeHtml(text || '（无正文）') + '</span>' +
    '<span class="room-rs">' + escapeHtml(kind) + (result ? ' · 结果 — ' + escapeHtml(result) : '') + '</span></span></button>';
}

function renderTodayFacts(items, customerId) {
  var body = document.getElementById('todayFacts');
  var meta = document.getElementById('todayFactsMeta');
  if (!body) return;
  var panel = body.closest('.room-panel');
  if (!items.length) {
    // 最后一条先在原处淡出，再换成空状态。
    body.classList.remove('lit-group--dim', 'has-lit');
    if (window.trosaDesktop?.isDesktop) {
      body.replaceChildren();
      if (panel) panel.hidden = true;
    } else {
      replaceAfterRowsFade(body, '.room-row',
        '<div class="room-note">' + emptyStateHtml('timeline', '还没有沟通记录', '第一次沟通发生后，会先出现在这里。', '', { compact: true }) + '</div>');
    }
    if (meta) meta.textContent = '';
    return;
  }
  if (panel) panel.hidden = false;
  body.classList.add('lit-group--dim');
  body.dataset.customerId = String(customerId);
  var restoreFocus = captureFocusWithin(body, '.room-row');
  var restoreLit = keepLitRow(body, '.room-row');
  reconcileKeyedElements(body, items.slice(0, _TODAY_FACTS_LIMIT), {
    selector: '.room-row',
    keepUnchanged: true,
    leave: true,
    leaveDetached: true,
    key: todayFactMotionKey,
    render: function(item) { return todayFactRowHtml(item, customerId); },
    place: keyedRowPlacer(body, '.room-row')
  });
  if (restoreLit) restoreLit();
  if (restoreFocus) restoreFocus(body);
  if (meta) meta.textContent = items.length > _TODAY_FACTS_LIMIT ? '最近 ' + _TODAY_FACTS_LIMIT + ' 条' : items.length + (window.deskAgenda ? ' 条' : ' 条记录');
}

// Recent communications for the customer the room is holding. Loading, empty and
// failed are three different states; a failure never reads as "no records".
async function loadTodayFacts(customerId) {
  var id = Number(customerId);
  var body = document.getElementById('todayFacts');
  if (!id || !body) return;
  var token = ++_todayFactsToken;
  var cached = _todayFactsCache[id];
  if (cached && Date.now() - cached.at < _TODAY_FACTS_TTL) {
    renderTodayFacts(cached.items, id);
    return;
  }
  // 刷新时已有的行留在原位等数据；只有没有可读内容时才显示等待。
  var hasRows = !!body.querySelector('.room-row') && body.dataset.customerId === String(id);
  var panel = body.closest('.room-panel');
  if (!hasRows) {
    if (panel) panel.hidden = false;
    body.classList.remove('lit-group--dim', 'has-lit');
    body.innerHTML = '<div class="room-note">' + waitHtml('正在读取最近沟通…', 'inline') + '</div>';
  }
  try {
    var data = await api('/api/customers/' + id + '/timeline?page=1&per_page=' + _TODAY_FACTS_LIMIT, { silentError: true });
    if (token !== _todayFactsToken) return;
    var items = normalizeCustomerTimelineItems((data && data.items) || []);
    _todayFactsCache[id] = { at: Date.now(), items: items };
    renderTodayFacts(items, id);
  } catch (error) {
    if (token !== _todayFactsToken || (error && error.name === 'AbortError')) return;
    var meta = document.getElementById('todayFactsMeta');
    if (hasRows) {
      // Keep the records already on screen; say only that refresh failed.
      showToast('最近沟通暂时无法读取，显示的是上一次的结果', 'error');
      return;
    }
    if (meta) meta.textContent = window.deskAgenda ? '读取失败' : '';
    if (panel) panel.hidden = false;
    body.innerHTML = window.trosaDesktop?.isDesktop
      ? '<div class="room-note is-error" role="alert">加载失败 <button type="button" class="room-act" title="重试" aria-label="重试" onclick="loadTodayFacts(' + id + ')">' + uiIcon('refresh') + '</button></div>'
      : '<div class="room-note is-error" role="alert"><span>最近沟通暂时无法读取，客户数据没有被清空。</span> <button type="button" class="room-act" onclick="loadTodayFacts(' + id + ')">重新加载</button></div>';
  }
}

function renderTodayWideDetail(r, name, meta, website) {
  var el = document.getElementById('todayWideDetail');
  if (!el) return;
  el.dataset.reminderId = r.id;
  el.dataset.customerId = r.customer_id;
  el.dataset.customerName = name;
  // 同一个客户、同一份抬头：右栏保持原样，最近沟通的列表容器不重建，刷新时行才能留在原位。
  var taskTitle = String(r.task_title || r.title || r.content || '').trim();
  var signature = JSON.stringify([r.customer_id, r.id, taskTitle, r.reason, name, meta, website]);
  if (el.dataset.shellSignature === signature && el.querySelector('#todayFacts')) { loadTodayFacts(r.customer_id); return; }
  el.dataset.shellSignature = signature;
  var panel = window.deskAgenda ? 'details' : 'section';
  var panelHead = window.deskAgenda ? 'summary' : 'div';
  var panelOpen = window.deskAgenda?.wide?.matches ? ' open' : '';
  setHtmlIfChanged(el,
    '<div class="room-ident"><h3 class="room-company">' + handUnderlined(escapeHtml(name)) + '</h3>' +
      (meta ? '<p class="room-lines">' + escapeHtml(meta) + '</p>' : '') +
      '<div class="tide-dock-clock" id="todayDockClock"></div></div>' +
    (window.deskAgenda && r.reason && String(r.reason).trim() !== taskTitle ? '<p class="agenda-source">' + escapeHtml(r.reason) + '</p>' : '') +
    '<' + panel + panelOpen + ' class="room-panel" aria-label="最近沟通">' +
      '<' + panelHead + ' class="room-panel-head"><span class="micro">最近沟通</span><span class="micro tnum" id="todayFactsMeta"></span></' + panelHead + '>' +
      '<div class="room-panel-body lit-group" id="todayFacts" aria-live="polite"></div>' +
    '</' + panel + '>', { silent: true });
  if (!window.deskAgenda) playContentReveal(el);
  loadTodayFacts(r.customer_id);
}

function focusTodayWideComposer() {
  openTodayCommunicationConfirm();
}

function openTodayCommunicationConfirm() {
  var detail = document.getElementById('todayWideDetail');
  if (!detail || !detail.dataset.reminderId || !detail.dataset.customerId) return;
  openReminderCommunicationConfirm({
    id: Number(detail.dataset.reminderId), customer_id: Number(detail.dataset.customerId),
    customer_company: detail.dataset.customerName || '当前客户'
  });
}

function openReminderCommunicationConfirm(reminder) {
  if (!reminder || !reminder.id || !reminder.customer_id) return;
  openCommunicationConfirm({
    source: 'today', sourceLabel: '今日待办', reminderId: Number(reminder.id), customerId: Number(reminder.customer_id),
    customerName: reminder.customer_company || reminder.customer_name || '当前客户', direction: 'unknown', activityType: 'follow_up',
    subtitle: ''
  });
}

function revealTodayWideNextPanel(panel, transitionToken) {
  if (!panel || panel.hidden || panel.dataset.transitionToken !== transitionToken || !panel.classList.contains('is-open')) return;
  var detail = panel.closest('.today-wide-detail');
  if (!detail) return;
  var panelRect = panel.getBoundingClientRect();
  var detailRect = detail.getBoundingClientRect();
  // Reveal the fields, but do not chase the footer. Keeping the customer name
  // and facts in view makes the expansion feel connected to the context.
  var contentBottom = panelRect.bottom;
  var visibleBottom = detailRect.bottom - 22;
  var needed = contentBottom - visibleBottom;
  if (needed <= 1) return;
  detail.scrollTo({
    top: Math.min(detail.scrollHeight - detail.clientHeight, detail.scrollTop + needed),
    behavior: document.documentElement.classList.contains('motion-reduced') || document.documentElement.classList.contains('motion-lite') ? 'auto' : 'smooth'
  });
}

function toggleTodayWideNext(button) {
  var panel = document.getElementById('todayWideNextPanel');
  if (!panel || !button) return;
  var shouldOpen = panel.hidden || !panel.classList.contains('is-open');
  var transitionToken = String((parseInt(panel.dataset.transitionToken || '0', 10) || 0) + 1);
  panel.dataset.transitionToken = transitionToken;
  button.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  button.classList.toggle('is-open', shouldOpen);
  var icon = button.querySelector('.ui-icon');
  if (icon) icon.className = 'ui-icon ui-icon-' + (shouldOpen ? 'close' : 'plus');
  button.setAttribute('aria-label', shouldOpen ? '关闭下一步' : '添加下一步');
  button.setAttribute('title', shouldOpen ? '关闭下一步' : '添加下一步');
  if (shouldOpen) {
    panel.hidden = false;
    panel.inert = false;
    panel.setAttribute('aria-hidden', 'false');
    window.requestAnimationFrame(function() {
      if (panel.dataset.transitionToken === transitionToken) panel.classList.add('is-open');
    });
    var task = document.getElementById('todayWideNextTask');
    if (task) task.focus({ preventScroll: true });
    window.setTimeout(function() { revealTodayWideNextPanel(panel, transitionToken); }, document.documentElement.classList.contains('motion-reduced') ? 0 : 240);
  } else {
    panel.setAttribute('aria-hidden', 'true');
    panel.inert = true;
    panel.classList.remove('is-open');
    var taskInput = document.getElementById('todayWideNextTask');
    var dateInput = document.getElementById('todayWideNextDate');
    if (taskInput) taskInput.value = '';
    if (dateInput) dateInput.value = '';
    var finishClose = function() {
      if (panel.dataset.transitionToken === transitionToken && !panel.classList.contains('is-open')) panel.hidden = true;
    };
    panel.addEventListener('transitionend', finishClose, { once: true });
    window.setTimeout(finishClose, 260);
  }
}

async function submitTodayWideNote(reminderId, button) {
  var note = document.getElementById('todayWideFeedback');
  var content = note && note.value.trim();
  if (!content) {
    if (note) note.focus();
    showToast('请先记录沟通内容', 'warning');
    return;
  }
  var nextPanel = document.getElementById('todayWideNextPanel');
  var nextTask = nextPanel && !nextPanel.hidden ? (document.getElementById('todayWideNextTask').value || '').trim() : '';
  var nextDate = nextPanel && !nextPanel.hidden ? (document.getElementById('todayWideNextDate').value || '').trim() : '';
  if (nextPanel && !nextPanel.hidden && (!nextTask || !nextDate)) {
    showToast('安排下一步时需要填写动作和日期', 'warning');
    if (!nextTask) document.getElementById('todayWideNextTask').focus();
    else document.getElementById('todayWideNextDate').focus();
    return;
  }
  var reset = setActionFeedback(button, 'pending', '正在记录…');
  try {
    await api('/api/reminders/' + reminderId, {
      method: 'PUT',
      body: JSON.stringify({ activity_type: 'follow_up', direction: 'unknown', activity_content: content, activity_result: '', next_task: nextTask, next_follow_up: nextTask ? nextDate : '', is_reported: 0 })
    });
    // The selected focus and the task list refresh immediately; that visible
    // state change is the confirmation, so no redundant success toast.
    await loadDashboard();
    reset();
  } catch (e) {
    setActionFeedback(button, 'error', '保存失败');
    showToast('这条更新没有保存，请重试', 'error');
    reset(1800);
  }
}

function renderTodaySchedule(reminders, preferDate) {
  todayScheduleData = {};
  calendarData = {};
  (reminders || []).forEach(function(r) {
    var dateStr = (r.remind_date || '').substring(0, 10);
    if (!dateStr) return;
    if (!todayScheduleData[dateStr]) todayScheduleData[dateStr] = [];
    if (!calendarData[dateStr]) calendarData[dateStr] = [];
    todayScheduleData[dateStr].push(r);
    calendarData[dateStr].push(r);
  });

  if (window.deskAgenda) {
    showTodayScheduleDetail(preferDate || _deskDate || localDateString());
    return;
  }
  var grid = document.getElementById('todayScheduleGrid');
  var weekdays = ['日','一','二','三','四','五','六'];
  var html = '';
  var firstTaskDate = '';
  for (var i = 1; i <= 14; i++) {
    var date = new Date();
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() + i);
    var dateStr = localDateString(date);
    var tasks = todayScheduleData[dateStr] || [];
    if (!firstTaskDate && tasks.length) firstTaskDate = dateStr;
    html += '<button type="button" class="today-schedule-day" data-schedule-date="' + dateStr + '" onclick="showTodayScheduleDetail(\'' + dateStr + '\')">' +
      '<span class="schedule-weekday">' + weekdays[date.getDay()] + '</span><strong>' + date.getDate() +
      '<svg class="hi date-ring" viewBox="0 0 48 32" aria-hidden="true"><path class="s" pathLength="1" d="M33 3.6C22 .7 3 6 2.5 17.5C2 27 15 30.9 28 28.8C39 27 47.3 20.2 45 12.7C42.8 5.5 32 2.7 23 4.8"/></svg></strong>' +
      (tasks.length ? '<span class="schedule-count">' + tasks.length + ' 项</span>' : '<span class="schedule-empty">—</span>') + '</button>';
  }
  setHtmlIfChanged(grid, html, { silent: true });
  var initialDate = preferDate || firstTaskDate || localDateString(new Date(Date.now() + 86400000));
  showTodayScheduleDetail(initialDate);
}

function showTodayScheduleDetail(dateStr) {
  window.deskAgenda?.week(dateStr);
  document.querySelectorAll('#todayScheduleGrid [data-schedule-date]').forEach(function(day) {
    var selected = day.dataset.scheduleDate === dateStr;
    day.classList.toggle('selected', selected);
    day.setAttribute('aria-pressed', String(selected));
    if (window.trosaDesktop?.isDesktop) {
      var date = day.dataset.scheduleDate;
      var count = (todayScheduleData[date] || []).length;
      day.setAttribute('aria-label', formatChineseToday(new Date(date + 'T12:00:00')) + '，' + count + ' 项');
    }
  });
  if (window.trosaDesktop?.isDesktop) {
    var nextDate = dateStr === localDateString() ? '' : dateStr;
    if (nextDate === _deskDate && !nextDate && _tideActiveReminders === dashboardReminders && dashboardReminders.length) return;
    var resume;
    if (nextDate !== _deskDate) {
      if (window.deskAgenda) {
        if (!_deskDate) {
          var row = document.querySelector('#todayReminders .tide-row.selected');
          window.deskAgenda.todayReturn = row && {
            day:localDateString(), id:row.dataset.reminderId, customer:row.dataset.customerId,
            offset:row.offsetTop, scroll:document.getElementById('todayScheduleGrid').getBoundingClientRect().bottom > 48
              ? (row._readingScroll ?? window.scrollY) : window.scrollY,
            history:!!document.querySelector('#todayDock details.room-panel[open]'),
            facts:document.getElementById('todayFacts')?.scrollTop || 0
          };
        } else if (!nextDate) {
          if (window.deskAgenda.todayReturn?.day === dateStr) resume = window.deskAgenda.todayReturn;
          window.deskAgenda.todayReturn = null;
        }
      }
      exitTodaySelectionMode();
      _tidePreview = null;
      _deskDate = nextDate;
      document.querySelector('#todayReminders .selected')?.classList.remove('selected');
    }
    if (!_deskDate && !_todayRendered) {
      closeDeskContext();
      if (window.deskAgenda) window.deskAgenda.dateTitle(new Date());
      else document.getElementById('dashDate').textContent = formatChineseToday();
      document.querySelector('#todayRoom .desk-today').hidden = true;
      renderTodayError();
      return;
    }
    renderTodayTasks(_deskDate ? todayScheduleData[dateStr] || [] : dashboardReminders, resume);
    return;
  }
  var tasks = todayScheduleData[dateStr] || [];
  var el = document.getElementById('todayScheduleDetail');
  if (!el) return;
  if (!tasks.length) {
    setHtmlIfChanged(el, '<strong>' + formatChineseDate(dateStr) + '</strong><span>没有安排</span>');
    return;
  }
  var html = '<strong>' + formatChineseDate(dateStr) + '</strong><div class="schedule-detail-items">';
  tasks.forEach(function(r) {
    html += '<div class="schedule-detail-item"><span><b>' + escapeHtml(r.customer_company || r.customer_name || '客户') + '</b>' + escapeHtml(' · ' + (r.task_title || r.title || r.content || '联系客户')) + '</span><button class="text-action" onclick="openCompleteModal(' + r.id + ')" aria-label="记录沟通" data-tip="记录沟通">' + rowGlyph('message', '记录') + '</button></div>';
  });
  setHtmlIfChanged(el, html + '</div>');
}

// Today's recap is the weekly report itself, not a separate list of every
// logged action: same records, facts and next steps that the 本周工作 page prints.
async function loadTodayWeeklyReport(prefetchedData, uid) {
  var el = document.getElementById('weeklyFollowList');
  if (!el) return;
  var data = prefetchedData;
  var records = Array.isArray(data.reported_customers) ? data.reported_customers.slice() : [];
  var guard = 0;
  while (data && data.reported_customer_pagination && data.reported_customer_pagination.has_next && guard++ < 50) {
    var next = await api(todayWeeklySummaryUrl(uid, records.length), { silentError: !!window.trosaDesktop?.isDesktop });
    if (!next || !Array.isArray(next.reported_customers) || !next.reported_customers.length) break;
    records = records.concat(next.reported_customers);
    data = next;
  }
  if (!records.length) {
    el.innerHTML = '<p class="wk-person-empty">本周暂无汇报</p>';
    return;
  }
  if (typeof weeklyRecordHtml !== 'function') throw new Error('周报渲染不可用');
  el.innerHTML = '<div class="wk-person-body today-weekly-list">' +
    records.map(function(r) { return weeklyRecordHtml(r, uid); }).join('') + '</div>';
  el.querySelectorAll('.wk-record-text').forEach(function(text) {
    var button = text.parentNode.querySelector('.wk-record-more');
    if (button && !text.classList.contains('is-open')) button.hidden = text.scrollHeight <= text.clientHeight + 1;
  });
}

async function toggleReportFromDashboard(type, id) {
  try {
    var url = type === 'follow'
      ? '/api/follow-history/' + id + '/report'
      : '/api/outreach/' + id + '/report';
    var res = await api(url, { method: 'POST' });
    showToast(res.is_reported ? '已加入本周工作' : '已从本周工作中移除', 'success');
    var state = dashboardExtrasStateForCurrentContext();
    state.weekly = { loadedAt: 0, failed: false, promise: null };
    if (document.querySelector('#todayRoom .today-more')?.open) loadDashboardExtra('weekly', true);
  } catch(e) {}
}

async function batchCompleteToday() {
  try {
    var reminders = await api('/api/reminders/today');
    if (window.deskAgenda) reminders = reminders.filter(r => todayDueGroup(r.remind_date) === 'today');
    if (reminders.length === 0) { showToast('今日暂无任务', 'info'); return; }
    _batchCompleteTargets = reminders;
    _batchCompleteMode = 'today';
    document.getElementById('batchCompleteGroup').value = 'today';
    document.getElementById('batchCompleteTitle').textContent = '将完成今日 ' + reminders.length + ' 条跟进提醒';
    document.getElementById('batchCompleteResult').value = '';
    document.getElementById('batchCompleteNext').value = '';
    markBatchCompleteNextChip(null);
    openModal('batchCompleteModal');
  } catch(e) {}
}

