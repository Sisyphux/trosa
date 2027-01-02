// @ts-check
// ========== INBOX ==========
var _inboxLoadToken = 0;
var _inboxLoadInFlight = null;
var _dashboardLoadToken = 0;
var _dashboardLoadInFlight = null;
var _dashboardCacheAt = 0;
var _dashboardCacheMutationAt = -1;
var _dashboardCacheOwner = '';
var _dashboardCacheDay = '';
var _dashboardExtrasState = { key: '', logs: { loadedAt: 0, failed: false, promise: null }, weekly: { loadedAt: 0, failed: false, promise: null } };
var _DASHBOARD_CACHE_TTL_MS = 10000;
var _listPendingTimers = {};

function setListPending(element, pending) {
  if (!element || !element.id) return;
  if (_bgRefreshing && pending) return;
  clearTimeout(_listPendingTimers[element.id]);
  if (!pending) {
    element.classList.remove('is-refreshing');
    return;
  }
  _listPendingTimers[element.id] = setTimeout(function() {
    element.classList.add('is-refreshing');
  }, 180);
}

async function loadInbox() {
  _pageDataLoadedAt = Date.now();
  var mutationAt = _lastMutationAt;
  if (_inboxLoadInFlight && _inboxLoadInFlight.mutationAt === mutationAt) return _inboxLoadInFlight.promise;
  var token = ++_inboxLoadToken;
  var list = document.getElementById('inboxList');
  setListPending(list, true);
  var loadPromise = (async function() {
    try {
      if (new URLSearchParams(window.location.search).get('motion_state') === 'inbox_error') throw new Error('QA simulated Inbox failure');
      var data = await api('/api/inbox', { silentError: !!window.trosaDesktop?.isDesktop });
      if (token !== _inboxLoadToken) return;
      inboxItems = data.items || [];
      inboxQuestions = data.questions || [];
      _inboxQuestionsContractLoaded = Array.isArray(data.questions);
      inboxState.loadError = '';
      inboxState.selaRuns = Array.isArray(data.sela_resume_runs) ? data.sela_resume_runs : [];
      inboxState.selaRuns.forEach(function(run) {
        if (run && (run.status === 'queued' || run.status === 'running')) startSelaInboxHandoffWatch(run.inbox_id);
      });
      _captureMatches = {};
      // 服务端问题模型已带归属建议，直接种入行内一键归属，无需二次请求。
      inboxQuestions.forEach(function(question) {
        var suggested = question.suggested_customer;
        if (suggested && suggested.customer_id && question.primary_item_id) {
          _captureMatches[Number(question.primary_item_id)] = {
            item_id: question.primary_item_id,
            customer_id: suggested.customer_id,
            company: suggested.company || '',
            reason: suggested.reason || '',
          };
        }
      });
      renderInbox(data.counts || {});
    } catch (e) {
      if (token === _inboxLoadToken && list) {
        if (window.trosaDesktop?.isDesktop || (inboxState.questions && inboxState.questions.length)) {
          // 已经有可读内容：保留它，只在顶部显示可重试的错误横幅。
          inboxState.loadError = (e && e.message) ? e.message : '刷新失败';
          renderInboxQuestionWorkspace(inboxState.counts);
        } else {
          var pendingFilters = document.querySelector('#inboxFilters > .empty-state');
          if (pendingFilters) pendingFilters.remove();
          list.innerHTML = window.trosaDesktop?.isDesktop ? loadFailureHtml(e, 'Inbox', 'loadInbox()') : '<div class="empty-state list-error-state" role="status"><p>Inbox 暂时无法加载</p><button class="btn btn-sm" type="button" onclick="loadInbox()">重新加载</button></div>';
        }
      }
    } finally {
      if (token === _inboxLoadToken) {
        setListPending(list, false);
        setTimeout(function() { updateFilterIndicator(document.getElementById('inboxFilters')); }, 60);
      }
    }
  })();
  _inboxLoadInFlight = { mutationAt: mutationAt, promise: loadPromise };
  try {
    return await loadPromise;
  } finally {
    if (_inboxLoadInFlight && _inboxLoadInFlight.promise === loadPromise) _inboxLoadInFlight = null;
  }
}

// 待归属沟通的行内快速处理：服务端问题模型已给出归属建议，这里只缓存建议。
var _captureMatches = {};

// 无用信号（如自动通知邮件）直接删除：不写任何客户记录，从 Inbox 移除。
async function deleteInboxCapture(itemId) {
  var item = inboxItems.find(function(candidate) { return Number(candidate.id) === Number(itemId); });
  if (!isInboxCommunicationCapture(item)) { showToast('这条待归属沟通已不存在，请刷新 Inbox', 'warning'); loadInbox(); return; }
  var sender = item.capture_identity || item.capture_sender || item.customer_company || item.title || '这条沟通';
  var confirmed = await showAppConfirm({
    title: '删除待归属沟通',
    message: '来自 ' + sender + ' 的内容不会记到任何客户记录，直接从 Inbox 移除。',
    submitLabel: '删除'
  });
  if (!confirmed) return;
  try {
    await api('/api/inbox/archive', {
      method: 'POST',
      body: JSON.stringify({ dedupe_key: item.dedupe_key, customer_id: item.customer_id || null, item_type: item.item_type })
    });
    _captureMatches = {};
    inboxItems = inboxItems.filter(function(entry) { return Number(entry.id) !== Number(itemId); });
    renderInbox();
    loadInbox();
    showToast('已删除，不会记到任何记录', 'success');
  } catch (e) {
    loadInbox();
  }
}

async function quickConfirmCapture(itemId) {
  var item = inboxItems.find(function(candidate) { return Number(candidate.id) === Number(itemId); });
  if (!isInboxCommunicationCapture(item)) { showToast('这条待归属沟通已不存在，请刷新 Inbox', 'warning'); loadInbox(); return; }
  var match = _captureMatches[Number(itemId)];
  if (!match || !match.customer_id) return;
  var customerId = match.customer_id;
  var followDate = item.capture_date || localDateString();
  var remaining = inboxItems.filter(function(entry) { return isInboxCommunicationCapture(entry); }).length - 1;
  try {
    await api('/api/customers/' + customerId + '/follow_history', {
      method: 'POST',
      body: JSON.stringify({
        activity_content: item.capture_content || '', activity_result: '',
        activity_type: item.capture_activity_type || 'follow_up',
        direction: item.capture_direction || 'unknown',
        follow_date: followDate, source: item.item_type === 'gmail_capture' ? 'gmail' : 'browser_extension',
        inbox_item_id: item.id, contact_id: null
      })
    });
    _captureMatches = {};
    inboxItems = inboxItems.filter(function(entry) { return Number(entry.id) !== Number(itemId); });
    renderInbox();
    loadInbox();
    showToast(remaining > 0 ? '已归属 ' + (match.company || '客户') + '，待归属沟通还剩 ' + remaining + ' 条' : '已归属 ' + (match.company || '客户'), 'success');
  } catch (e) {
    loadInbox();
  }
}

async function refreshInboxManually() {
  await loadInbox();
  showToast('Inbox 已更新', 'success');
}

// 统一身份自动归属：只处理有唯一、无冲突确定性证据的待归属沟通。
// 返回的每条都带 undo_token，撤销即恢复时间线与 Inbox 条目。
async function autoAttributeInbox() {
  var button = document.querySelector('.inbox-auto-attribute');
  if (button) button.disabled = true;
  try {
    var data = await api('/api/inbox/auto-attribute', { method: 'POST', body: JSON.stringify({}) });
    var resolved = data.resolved || [];
    var held = data.held || [];
    await loadInbox();
    if (!resolved.length) {
      showToast(held.length ? '没有可自动确定的归属，仍需人工判断' : '没有待归属沟通', 'info');
      return;
    }
    var tokens = resolved.map(function(entry) { return entry.undo_token; }).filter(Boolean);
    showToastAction('已自动归属 ' + resolved.length + ' 条，Inbox 只剩需人工判断的项目', 'success', '撤销', async function() {
      for (var i = tokens.length - 1; i >= 0; i--) {
        try { await api('/api/undo/' + encodeURIComponent(tokens[i]), { method: 'POST', body: JSON.stringify({}) }); } catch (e) {}
      }
      showToast('已撤销自动归属', 'success');
      loadInbox();
    });
  } catch (e) {
    if (button) button.disabled = false;
  }
}

async function refreshInboxBadge() {
  try {
    var data = await api('/api/inbox/counts');
    setInboxOtherCount((data && (data.actionable == null ? data.all : data.actionable)) || 0);
  } catch (e) {}
}

// 更新筛选器滑动指示器位置（陶土色胶囊跟随 active 按钮）
function updateFilterIndicator(container) {
  if (!container) return;
  var active = container.querySelector('.inbox-filter.active, .customer-view-chip.active');
  if (!active) { container.classList.remove('has-indicator'); return; }
  var containerRect = container.getBoundingClientRect();
  var activeRect = active.getBoundingClientRect();
  var left = activeRect.left - containerRect.left - 5; // 减去容器 padding
  var width = activeRect.width;
  container.classList.add('has-indicator');
  container.style.setProperty('--indicator-x', left + 'px');
  container.style.setProperty('--indicator-w', width + 'px');
}

function setInboxFilter(filter) {
  inboxFilter = filter;
  runViewUpdate(function() {
    document.querySelectorAll('.inbox-filter').forEach(function(button) {
      button.classList.toggle('active', button.dataset.inboxFilter === filter);
    });
    updateFilterIndicator(document.getElementById('inboxFilters'));
    renderInbox();
  }, 'list');
}

// 按待办动作/情况分类，不按客户个体平铺。
function isInboxCommunicationCapture(item) {
  return !!item && (item.item_type === 'browser_capture' || item.item_type === 'gmail_capture');
}

function inboxQuestionTypeLabel(question) {
  if (!question) return 'Inbox';
  if (question.source_type === 'gmail') return '邮件';
  if (question.source_type === 'browser') return '浏览器采集';
  if (question.source_type === 'sela') return '自动开发';
  return 'Inbox';
}

var INBOX_QUESTION_FILTER_LABELS = {
  all: '全部',
  identity: '待归属',
  reply: '客户回复',
  fact_request: '补充资料',
  investigation_request: '提交调查',
  sela_request: '补充 / 判断',
  exclusion_review: '排除项',
  approval: '待批准',
  identity_review: '身份待确认',
};
var INBOX_QUESTION_FILTER_ORDER = ['all', 'identity', 'reply', 'fact_request', 'investigation_request', 'sela_request', 'exclusion_review', 'approval', 'identity_review'];

var _inboxExpanded = new Set();
var inboxState = { questions: [], counts: {}, activeFilter: 'all', expandedQuestionId: '', draftResponses: {}, pendingQuestionId: '', uploadStates: {}, analysisStates: {}, inlineErrors: {}, responseAttempts: {}, contactEmailSaveAttempts: {}, contactEmailSaveResults: {}, contactEmailSavePendingId: '', analysisResolved: false, selaRuns: [], tray: [], questionIndex: null, promiseHighlight: true, loadError: '' };

function toggleInboxItem(key) {
  if (_inboxExpanded.has(key)) _inboxExpanded.delete(key);
  else _inboxExpanded.add(key);
  renderInbox();
}

function renderInbox(counts) {
  if (_inboxQuestionsContractLoaded) return renderInboxQuestionWorkspace(counts || {});
  counts = counts || {};
  setInboxOtherCount(counts.all || inboxQuestions.length || 0);
  var overview = document.getElementById('inboxOverview');
  if (overview) {
    var identityCount = inboxQuestions.filter(function(question) { return question.kind === 'identity'; }).length;
    overview.innerHTML = '<strong>' + (counts.all || inboxQuestions.length || 0) + '</strong><span>项待确认</span>' +
      (identityCount ? '<button class="btn btn-sm inbox-auto-attribute" type="button" onclick="autoAttributeInbox()">自动归属可确定项</button>' : '');
  }
  var filtersEl = document.getElementById('inboxFilters');
  if (filtersEl) {
    var kinds = INBOX_QUESTION_FILTER_ORDER.filter(function(key) {
      return key === 'all' || (counts[key] || 0) > 0;
    });
    filtersEl.innerHTML = kinds.map(function(key) {
      var countText = key === 'all' ? inboxQuestions.length : (counts[key] || 0);
      var countBadge = key === 'all' || !countText ? '' : '<span class="inbox-filter-count">' + countText + '</span>';
      return '<button class="inbox-filter' + (key === inboxFilter ? ' active' : '') + '" data-inbox-filter="' + key +
        '" onclick="setInboxFilter(\'' + key + '\')">' + INBOX_QUESTION_FILTER_LABELS[key] +
        countBadge + '</button>';
    }).join('');
    updateFilterIndicator(filtersEl);
  }
  var list = document.getElementById('inboxList');
  if (!list) return;
  var questions = inboxQuestions.filter(function(question) {
    return inboxFilter === 'all' || question.kind === inboxFilter;
  });
  if (!questions.length) {
    if (window.trosaDesktop?.isDesktop) {
      list.innerHTML = '<div class="inbox-empty"><strong>暂无待处理事项</strong></div>';
      return;
    }
    list.innerHTML = '<div class="inbox-empty"><strong>' +
      (inboxQuestions.length ? '这个分类已清空' : 'Inbox 已清空') +
      '</strong><span>' + (inboxFilter === 'all' ? '新回复或待确认归属会出现在这里。' : '当前分类没有待处理事项。') + '</span></div>';
    return;
  }
  list.innerHTML = questions.map(renderInboxQuestionHtml).join('');
}

// One shared vocabulary for Inbox categories. Several distinct contracts share a
// single human label here (for example fact_request only ever means "supply the
// missing fact"), so the same sentence never appears next to itself with two
// different counts.
var INBOX_QUESTION_KIND_LABELS = {
  identity: '待归属',
  identity_review: '确认主体',
  reply: '客户回复',
  review_interaction: '整理沟通',
  match_customer: '确认归属',
  fact_request: '补充资料',
  investigation_request: '提交调查',
  sela_request: '补充 / 判断',
  agent_request: 'AI 建议',
  exclusion_review: '排除项',
  approval: '待批准',
};
// A short sentence that says what the group is for, so the list reads as a
// judgement queue instead of an undifferentiated notification stream.
var INBOX_QUESTION_KIND_HINTS = {
  fact_request: '缺少作出判断所需的事实，需要你补充或确认',
  review_interaction: '从邮件或 WhatsApp 捕获的沟通，需要整理成客户记录',
  match_customer: '无法唯一确定归属，需要你选择对应客户',
  identity_review: '仅凭名称或来源无法安全判定是否为同一主体',
  identity: '需要确认这条线索归属于哪个客户',
  reply: '客户已经回复，需要整理并安排下一步',
  sela_request: '补充或判断结果需要你确认',
  agent_request: 'AI 给出的内容，要你确认后才会生效',
  exclusion_review: '需要确认是否排除这个身份',
  approval: '需要你批准后才会执行',
  investigation_request: '需要提交调查才能继续判断',
};
function inboxQuestionFilter(kind) {
  return INBOX_QUESTION_KIND_LABELS[kind] || INBOX_QUESTION_FILTER_LABELS[kind] || '其他待处理';
}

// --- Inbox 灯箱（lightbox）形态 -------------------------------------------------
// 只改变呈现：底片带复用现有队列行，亮面板复用现有问题卡，键盘动作复用现有处理路径。
// 承诺高亮是纯前端正则，只是在原文里点亮已经出现的数量/价格/日期/交期，不新增事实。
var INBOX_PROMISE_RE = new RegExp([
  '[€$￥¥]\\s?\\d[\\d,]*(?:\\.\\d+)?',
  '\\d[\\d,]*(?:\\.\\d+)?\\s?(?:(?:pcs|units|kgs?|tons|tonnes|mm|cm|ml|m)\\b|%|套|件|个|张|片|吨|公斤|米)',
  '(?:周|星期)[一二三四五六日天]',
  '\\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b',
  '\\b(?:jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\b',
  '\\d{1,2}\\s?月(?:底|初|中)?',
  'Q[1-4]',
  '\\d{1,2}:\\d{2}\\s?(?:am|pm|CET|UTC)',
  '明天|后天|下周[一二三四五六日天]?',
].join('|'), 'gi');

function inboxPromiseHtml(text) {
  var raw = text == null ? '' : String(text);
  if (inboxState.promiseHighlight === false) return escapeHtml(raw);
  var out = '', last = 0, match;
  INBOX_PROMISE_RE.lastIndex = 0;
  while ((match = INBOX_PROMISE_RE.exec(raw)) !== null) {
    out += escapeHtml(raw.slice(last, match.index)) + '<mark class="inbox-promise">' + escapeHtml(match[0]) + '</mark>';
    last = match.index + match[0].length;
    if (match.index === INBOX_PROMISE_RE.lastIndex) INBOX_PROMISE_RE.lastIndex++;
  }
  return out + escapeHtml(raw.slice(last));
}

var INBOX_KEY_HINTS = 'J K 移动 · 1 2 3 处理方向 · Enter 主要动作 · A 查看分析 · H 承诺高亮 · Esc 收起';

function inboxQuestionFrameHtml(q, current) {
  var kind = inboxQuestionFilter(q.kind);
  var sourceType = inboxQuestionTypeLabel(q);
  var subjectData = q.subject || {};
  var customer = q.customer || {};
  var subject = subjectData.company || (q.kind === 'sela_request' ? '未命名潜在客户' : '待确认主体');
  // The card is recognised by the company and the pending decision, not by a
  // queue label. A trailing count ("待回复消息 6") belongs to the strip position,
  // not to the title.
  var itemText = String(q.headline || q.question || '').replace(/^Inbox\s*/, '').replace(/\s+\d{1,4}\s*$/, '').trim();
  if (subject) itemText = itemText.split(subject).join('').replace(/^[·,，\s]+|[·,，\s]+$/g, '');
  if (!itemText || itemText === '其他待处理') itemText = kind === '其他待处理' ? '需要你判断' : kind;
  var titleText = itemText ? subject + ' · ' + itemText : subject;
  var tags = '';
  if (kind && kind !== '其他待处理') tags += '<span class="inbox-kind-chip">' + escapeHtml(kind) + '</span>';
  if (sourceType && sourceType !== 'Inbox') tags += '<span class="inbox-source-chip" data-source="' + escapeHtml(sourceType) + '">' + escapeHtml(sourceType) + '</span>';
  var metaParts = [];
  if (subjectData.label) metaParts.push(subjectData.label);
  if (customer.country) metaParts.push(countryDisplayName(customer.country));
  if (customer.contact_name) metaParts.push(customer.contact_name);
  var subjectLine = metaParts.length ? '<span class="inbox-question-subjectline">' + escapeHtml(metaParts.join(' · ')) + '</span>' : '';
  return '<article class="inbox-question-row' + (current ? ' is-current' : '') + '" data-inbox-kind="' + escapeHtml(q.kind) + '" data-inbox-id="' + escapeHtml(q.id) + '">' +
    '<button type="button" class="inbox-question-open" data-inbox-id="' + escapeHtml(q.id) + '" aria-current="' + (current ? 'true' : 'false') + '" onclick="openInboxQuestion(\'' + escapeHtml(q.id) + '\')">' +
      '<span class="inbox-question-copy">' +
        (tags ? '<span class="inbox-question-tags">' + tags + '</span>' : '') +
        '<strong>' + escapeHtml(titleText) + '</strong>' +
        subjectLine +
      '</span>' +
      '<span class="inbox-question-side">' +
        (q.evidence_count ? '<span class="inbox-question-evidence">' + Number(q.evidence_count) + ' 条证据</span>' : '') +
        (q.updated_at || q.created_at ? '<time title="' + escapeHtml(formatDate(q.updated_at || q.created_at)) + '">' + escapeHtml(inboxDateLabel(q.updated_at || q.created_at)) + '</time>' : '') +
        '<span class="inbox-question-go" aria-hidden="true">' + uiIcon('right') + '</span></span>' +
    '</button></article>';
}

function inboxLightboxIdleHtml() {
  return '<div class="inbox-lightbox-idle" title="' + escapeHtml(INBOX_KEY_HINTS) + '"><h3>选择一条信息，查看详情</h3></div>';
}

function inboxFootHtml() {
  return '<p class="sr-only">键盘：' + escapeHtml(INBOX_KEY_HINTS) + '。</p>';
}

function inboxTrayHtml() {
  var tray = inboxState.tray || [];
  var items = tray.map(function(item, index) {
    return '<li class="inbox-tray-item"><div class="inbox-tray-copy"><strong>' + escapeHtml(item.title || '已处理') + '</strong><span>' + escapeHtml(item.detail || '') + '</span></div>' +
      (item.undoToken
        ? '<button type="button" class="text-action" aria-label="撤销：' + escapeHtml(item.title || '这一步') + '" onclick="undoInboxTray(' + index + ')">撤销</button>'
        : '<small class="inbox-tray-note">本步不可撤销</small>') +
      '</li>';
  }).join('');
  return '<aside class="inbox-tray" aria-label="最近处理"><div class="inbox-tray-head"><strong>最近处理</strong></div>' +
    (items ? '<ul>' + items + '</ul>' : '<p class="inbox-tray-empty">还没有处理过任何信息。</p>') + '</aside>';
}

function pushInboxTray(entry) {
  if (!entry || !entry.title) return;
  inboxState.tray = [entry].concat(inboxState.tray || []).slice(0, 2);
}

function undoInboxTray(index) {
  var item = (inboxState.tray || [])[index];
  if (!item || !item.undoToken) return;
  api('/api/undo/' + encodeURIComponent(item.undoToken), { method: 'POST', body: '{}' }).then(function() {
    inboxState.tray.splice(index, 1);
    loadInbox();
    showToast('已撤销上一步处理。', 'success');
  }).catch(function() { showToast('撤销失败，请刷新后重试。', 'error'); });
}

function centerInboxStrip() {
  var track = document.getElementById('inboxTrack');
  if (!track || window.trosaDesktop?.isDesktop) return;
  var current = track.querySelector('.inbox-question-row.is-current');
  if (!current) { track.style.transform = ''; return; }
  var wrap = track.parentElement;
  if (!wrap) return;
  var target = Math.min(0, wrap.clientWidth / 2 - current.offsetLeft - current.offsetWidth / 2);
  track.style.transform = 'translateX(' + target + 'px)';
}

function inboxActionableList() {
  return (inboxState.questions || []).filter(function(q) {
    return !isRetiredInboxSendApproval(q) && (inboxState.activeFilter === 'all' || q.kind === inboxState.activeFilter);
  });
}

function moveInboxSelection(step) {
  var items = inboxActionableList();
  if (!items.length) return;
  var ids = items.map(function(q) { return q.id; });
  var index = ids.indexOf(inboxState.expandedQuestionId);
  index = index === -1 ? 0 : Math.max(0, Math.min(items.length - 1, index + step));
  openInboxQuestion(items[index].id);
}

function inboxPanelButtons() {
  var panel = document.querySelector('#page-inbox .inbox-question-active');
  return panel ? Array.prototype.slice.call(panel.querySelectorAll('.inbox-options .btn')) : [];
}

function inboxPrimaryAction() {
  var panel = document.querySelector('#page-inbox .inbox-question-active');
  if (!panel) { var items = inboxActionableList(); if (items.length) openInboxQuestion(items[0].id); return; }
  var primary = panel.querySelector('.inbox-question-decision .btn-primary');
  if (primary) primary.click();
}

function selectInboxDirection(index) {
  var panel = document.querySelector('#page-inbox .inbox-question-active');
  if (!panel) return false;
  var buttons = inboxPanelButtons();
  if (buttons[index]) { buttons[index].click(); return true; }
  var choices = panel.querySelectorAll('.inbox-choice');
  if (choices[index]) { choices[index].click(); return true; }
  return false;
}

function viewInboxAnalysis() {
  var panel = document.querySelector('#page-inbox .inbox-question-active');
  if (!panel) return;
  var ai = panel.querySelector('.inbox-question-decision');
  if (!ai) return;
  ai.classList.add('is-flashed');
  if (ai.scrollIntoView) ai.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  window.setTimeout(function() { ai.classList.remove('is-flashed'); }, 1200);
}

function toggleInboxPromiseHighlight() {
  inboxState.promiseHighlight = inboxState.promiseHighlight === false;
  var page = document.getElementById('page-inbox');
  if (page) page.classList.toggle('inbox-promises-off', inboxState.promiseHighlight === false);
  renderInboxQuestionWorkspace(inboxState.counts);
  showToast(inboxState.promiseHighlight ? '已点亮承诺词（数量 / 价格 / 日期 / 交期）。' : '已关闭承诺词高亮。', 'info');
}

function inboxLightboxKeydown(event) {
  var page = document.getElementById('page-inbox');
  if (!page || !page.classList.contains('active')) return;
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  if (document.querySelector('.modal-overlay.show')) return;
  var target = event.target || {};
  var tag = String(target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable) return;
  var buttonish = tag === 'button' || tag === 'a';
  var key = event.key;
  if (key === 'j' || key === 'J') { event.preventDefault(); moveInboxSelection(1); return; }
  if (key === 'k' || key === 'K') { event.preventDefault(); moveInboxSelection(-1); return; }
  if (key === '1' || key === '2' || key === '3') { if (selectInboxDirection(Number(key) - 1)) event.preventDefault(); return; }
  if (key === 'Enter') { if (buttonish) return; event.preventDefault(); inboxPrimaryAction(); return; }
  if (key === 'a' || key === 'A') { event.preventDefault(); viewInboxAnalysis(); return; }
  if (key === 'h' || key === 'H') { event.preventDefault(); toggleInboxPromiseHighlight(); return; }
  if (key === 'Escape') { if (inboxState.expandedQuestionId) { event.preventDefault(); closeInboxQuestion(); } return; }
}
document.addEventListener('keydown', inboxLightboxKeydown);
function renderInboxQuestionWorkspace(counts) {
  inboxState.questions = (inboxQuestions || []).map(function(q) { if (!q.id) q.id = String(q.primary_item_id || q.key); return q; }); inboxState.counts = counts || inboxState.counts;
  var inboxPage = document.getElementById('page-inbox');
  if (inboxPage) inboxPage.classList.toggle('inbox-question-expanded', inboxState.questions.some(function(q) { return q.id === inboxState.expandedQuestionId; }));
  renderSelaInboxRuns(inboxState.selaRuns || []);
  var overview = document.getElementById('inboxOverview');
  var retiredCount = inboxState.questions.filter(isRetiredInboxSendApproval).length;
  var activeCount = inboxState.questions.length - retiredCount;
  var actionableQuestions = inboxState.questions.filter(function(q) { return !isRetiredInboxSendApproval(q); });
  setInboxOtherCount(activeCount);
  if (window.trosaDesktop?.isDesktop) {
    var letterBefore = typeof desktopSelectedQuestion === 'function' ? desktopSelectedQuestion() : null;
    var letterCard = document.querySelector('#dialogueThreadPane .inbox-lightbox');
    var letterScroll = letterCard ? letterCard.scrollTop : 0;
    renderInboxLower();
    syncDesktopInboxQuestions();
    var letterAfter = typeof desktopSelectedQuestion === 'function' ? desktopSelectedQuestion() : null;
    if (letterCard && letterCard.isConnected && letterBefore && letterAfter &&
        Number(letterBefore.primary_item_id) === Number(letterAfter.primary_item_id) &&
        isDesktopInboxLetter(letterBefore) && isDesktopInboxLetter(letterAfter) &&
        letterCard.scrollTop !== letterScroll) {
      letterCard.scrollTop = letterScroll;
    }
    return;
  }
  if (overview) overview.innerHTML = '<strong>' + activeCount + '</strong><span>项待处理</span>';
  // Order the categories by the shared contract order first, then any kind the
  // server adds later, so the rail never reorders itself between refreshes.
  var kinds = ['all'].concat(INBOX_QUESTION_FILTER_ORDER.filter(function(kind) {
    return kind !== 'all' && actionableQuestions.some(function(q) { return q.kind === kind; });
  }), actionableQuestions.map(function(q) { return q.kind; }).filter(function(kind, index, all) {
    return INBOX_QUESTION_FILTER_ORDER.indexOf(kind) === -1 && all.indexOf(kind) === index;
  }));
  var filters = document.getElementById('inboxFilters');
  if (filters) filters.innerHTML = kinds.map(function(kind) { var n = kind === 'all' ? activeCount : actionableQuestions.filter(function(q) { return q.kind === kind; }).length; return '<button type="button" class="inbox-filter' + (inboxState.activeFilter === kind ? ' active' : '') + '" data-inbox-filter="' + escapeHtml(kind) + '" aria-pressed="' + (inboxState.activeFilter === kind ? 'true' : 'false') + '" onclick="setInboxQuestionFilter(\'' + escapeHtml(kind) + '\')"><span class="inbox-filter-label">' + (kind === 'all' ? '全部待处理' : inboxQuestionFilter(kind)) + '</span>' + (kind === 'all' ? '' : '<span class="inbox-filter-count">' + n + '</span>') + '</button>'; }).join('');
  updateFilterIndicator(filters);
  var list = document.getElementById('inboxList'); if (!list) return;
  var actionable = actionableQuestions.filter(function(q) { return inboxState.activeFilter === 'all' || q.kind === inboxState.activeFilter; });
  var retired = inboxState.activeFilter === 'all' ? inboxState.questions.filter(isRetiredInboxSendApproval) : [];
  if (!actionable.length && !retired.length) {
    replaceAfterRowsFade(list, '.inbox-question-row', '<div class="inbox-empty"><strong>' + (window.trosaDesktop?.isDesktop ? '暂无待处理事项' : '当前没有需要你判断的问题') + '</strong></div>');
    renderInboxLower();
    return;
  }
  var openQuestion = actionable.filter(function(q) { return q.id === inboxState.expandedQuestionId; })[0] || null;
  var banner = inboxState.loadError
    ? '<div class="inbox-load-banner" role="status"><span>' + escapeHtml(inboxState.loadError) + '</span><button type="button" class="text-action" onclick="refreshInboxManually()">重试</button></div>'
    : '';
  // 灯箱形态：上方一块亮面板（或未选中时的邀请），下方一条底片带（按到达顺序，
  // 当前那条居中并点亮）。收片盒与键位提示渲染在 #inboxList 之外的 #inboxLower，
  // 这样 #inboxList 的文本只反映队列本身，不会因为“已处理”的回显而干扰判定。
  // 刷新时整块不重画：外壳只在结构变了才建，条子按问题 id 复用，没变的原地不动。
  var workspace = list.querySelector(':scope > .inbox-workspace');
  if (!workspace) {
    list.innerHTML = '<div class="inbox-workspace"></div>';
    workspace = list.firstElementChild;
  }
  var restoreFocus = captureFocusWithin(list, '.inbox-question-row');
  if (!actionable.length) {
    // 条子都处理完了：最后几条在原处淡出，再换成空状态。
    replaceAfterRowsFade(workspace, '.inbox-question-row',
      '<div class="inbox-empty"><strong>暂无待处理事项</strong><span>关闭旧请求不会发信或执行操作。</span></div>');
  } else {
    var track = workspace.querySelector('#inboxTrack');
    if (!track) {
      workspace.innerHTML =
        '<section class="inbox-lightbox' + (openQuestion ? ' is-open' : ' is-idle') + '" aria-label="当前信息"></section>' +
        '<div class="inbox-cone" aria-hidden="true"></div>' +
        '<section class="inbox-strip" aria-label="待处理列表" title="' + escapeHtml(INBOX_KEY_HINTS) + '"><div class="inbox-track" id="inboxTrack"></div></section>';
      track = workspace.querySelector('#inboxTrack');
    }
    // 打开的那张卡片只在内容变了才换：没变就原样留着，输入到一半的内容和已加载的选择器不丢。
    var lightbox = workspace.querySelector(':scope > .inbox-lightbox');
    lightbox.className = 'inbox-lightbox ' + (openQuestion ? ' is-open' : ' is-idle');
    syncBlockElement(lightbox, openQuestion ? renderInboxQuestionCard(openQuestion) : inboxLightboxIdleHtml());
    reconcileKeyedElements(track, actionable, {
      selector: '.inbox-question-row',
      keepUnchanged: true,
      leave: true,
      leaveDetached: true,
      leaveList: function() { return list; },
      key: function(q) { return q.id; },
      render: function(q) { return inboxQuestionFrameHtml(q, !!openQuestion && q.id === openQuestion.id); },
      place: keyedRowPlacer(track, '.inbox-question-row')
    });
  }
  var shownBanner = workspace.querySelector(':scope > .inbox-load-banner');
  if (!banner) { if (shownBanner) shownBanner.remove(); }
  else if (shownBanner) syncBlockElement(shownBanner, banner);
  else workspace.insertAdjacentHTML('afterbegin', banner);
  var retiredSection = list.querySelector(':scope > .inbox-retired-requests');
  if (retired.length) {
    if (!retiredSection) {
      list.insertAdjacentHTML('beforeend', '<section class="inbox-retired-requests"><div class="inbox-retired-heading"><strong>已停用的旧发送请求</strong><span></span></div><div class="inbox-workspace"></div></section>');
      retiredSection = list.lastElementChild;
    }
    var retiredCountEl = retiredSection.querySelector('.inbox-retired-heading span');
    if (retiredCountEl) retiredCountEl.textContent = retired.length + ' 条 · 关闭后不会发送邮件，也不会自动处理';
    var retiredList = retiredSection.querySelector('.inbox-workspace');
    reconcileKeyedElements(retiredList, retired, {
      selector: '.inbox-question-row',
      keepUnchanged: true,
      leave: true,
      leaveDetached: true,
      leaveList: function() { return list; },
      key: function(q) { return q.id; },
      render: function(q) { return renderInboxQuestionCard(q); },
      place: keyedRowPlacer(retiredList, '.inbox-question-row')
    });
  } else if (retiredSection) {
    // 这一区收起来了：里面的行已在停靠处淡出，整块直接移除。
    retiredSection.remove();
  }
  if (restoreFocus) restoreFocus(list);
  if (inboxPage) inboxPage.classList.toggle('inbox-promises-off', inboxState.promiseHighlight === false);
  hydrateInboxPickers();
  renderInboxLower();
  centerInboxStrip();

}
function renderInboxLower() {
  // 收片盒（最近处理）与键盘提示放在 #inboxList 之外，避免污染队列文本判定。
  var lower = document.getElementById('inboxLower');
  if (!lower) return;
  if (window.trosaDesktop?.isDesktop) {
    lower.hidden = !inboxState.tray.length;
    lower.innerHTML = lower.hidden ? '' : inboxTrayHtml();
    return;
  }
  if (!(inboxState.questions || []).length) { lower.innerHTML = ''; lower.hidden = true; return; }
  lower.hidden = false;
  lower.innerHTML = inboxFootHtml() + inboxTrayHtml();
}
function setInboxQuestionFilter(kind) { inboxState.activeFilter = kind; renderInboxQuestionWorkspace(inboxState.counts); }
function isRetiredInboxSendApproval(question) {
  return !!(question && question.response_schema && question.response_schema.retired_send_approval);
}
function renderSelaInboxRuns(runs) {
  var section = document.getElementById('inboxSelaRuns');
  if (!section) return;
  var attentionRuns = (Array.isArray(runs) ? runs : []).filter(function(run) {
    var status = String(run.status || '').toLowerCase();
    return status === 'failed' || status === 'needs_review' ||
      (status === 'queued' && Date.now() - Date.parse(run.updated_at || '') > 120000);
  });
  section.hidden = !attentionRuns.length;
  if (!attentionRuns.length) { section.innerHTML = ''; return; }
  var labels = { queued: '等待过久', failed: '运行失败', needs_review: '需要复核' };
  function renderRun(run) {
    var status = String(run.status || '').toLowerCase();
    var detail = status === 'queued' ? '答案已保存，但超过 2 分钟未开始；请检查自动处理是否暂停。' :
      (run.error || run.summary || (status === 'needs_review' ? '需要人工复核后才能继续。' : '未能自动完成；答案已保存。'));
    return '<li class="inbox-sela-run" data-status="' + escapeHtml(status) + '"><div><strong>' + escapeHtml(run.company || '潜在客户') + '</strong><span class="inbox-sela-run-status">' + escapeHtml(labels[status] || '状态未知') + '</span></div><p>' + escapeHtml(detail) + '</p><small>' + escapeHtml(formatDate(run.updated_at || '')) + '</small></li>';
  }
  section.innerHTML = '<div class="inbox-sela-runs-heading"><strong>需要处理</strong></div><ul>' + attentionRuns.map(renderRun).join('') + '</ul>';
}
function desktopInboxLetterInfo(q) {
  var subject = (q && q.subject) || {};
  var customer = (q && q.customer) || {};
  var evidence = (q && Array.isArray(q.evidence)) ? q.evidence : [];
  var first = evidence[0] || {};
  var sourceLabel = String(first.source_label || q.source_label || '').trim();
  var parts = sourceLabel.split(/\s*[·•]\s*/).filter(Boolean);
  var channel = parts.length > 1 ? parts[0] : (q.source_type === 'gmail' ? '邮件' : (q.source_type === 'browser' ? '浏览器采集' : ''));
  var sender = parts.length > 1 ? parts.slice(1).join(' · ') : '';
  if (!sender) sender = first.identity || q.contact_name || customer.contact_name || subject.contact_name || '';
  var company = subject.company || customer.company || '';
  var customerId = Number(subject.customer_id || customer.id || 0) || 0;
  var known = !!(customerId && q.kind !== 'identity');
  if (!sender) sender = company || '未知发件人';
  var text = '';
  if (first.detail && !first.structured) text = String(first.detail);
  else if (q.summary) text = String(q.summary);
  else if (q.question) text = String(q.question);
  else text = String(q.headline || '');
  var preview = text.replace(/\s+/g, ' ').trim();
  if (preview.length > 150) preview = preview.slice(0, 148) + '…';
  var wait = typeof dialogueWaitShort === 'function' ? dialogueWaitShort(q.updated_at || q.created_at) : null;
  return {
    sender: sender, company: company, customerId: customerId, known: known,
    channel: channel, sourceLabel: sourceLabel, date: first.date || q.created_at || '',
    wait: wait, evidence: evidence, first: first, text: text, preview: preview,
    headline: q.headline || q.question || ''
  };
}

function isDesktopInboxLetter(q) {
  if (!window.trosaDesktop?.isDesktop || !q) return false;
  if (q.kind !== 'reply' && q.kind !== 'identity') return false;
  var schema = q.response_schema || {};
  // 服务端给待归属单封来信也带标准 response_schema；只有存在有效建议归属时才走信件视图，
  // 其余（无建议、已知客户、结构化或多证据）继续用原来的表单卡。
  if ((schema.fields || []).length && !desktopInboxAssignTarget(q)) return false;
  // A grouped decision can affect more than one message. Keep its full review controls.
  if (q.evidence_count > 1 || (q.item_ids || []).length > 1 || (q.evidence || []).length > 1) return false;
  if ((q.evidence || []).some(function(e) { return e && e.structured; })) return false;
  var options = q.options || [];
  if (options.length && !options.some(function(o) { return (o.action || o.key) === 'record'; })) return false;
  return true;
}

// The postmark carries the received date. Keep it legible throughout the stroke.
function inboxPostmark(dateText) {
  if (!dateText) return '';
  return '<span class="mail-postmark"><svg viewBox="0 0 116 62" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">' +
    '<path pathLength="1" d="M77 5C40 6 38 55 79 56 121 57 124 7 81 5L74 5"/>' +
    '<path pathLength="1" d="M60 19Q77 16 97 19M60 43Q77 41 97 43"/>' +
    '<path pathLength="1" d="M3 25C19 15 31 33 47 23M2 32C18 22 32 40 46 30M5 39C20 29 32 46 48 37"/>' +
    '</svg><time>' + escapeHtml(dateText) + '</time></span>';
}

// ---- 桌面单封来信：建议归属的快捷确认 ----
// 后端同时声明 task_completion_contract === 'explicit-v1' 与
// inbox_assign_contract === 'single-evidence-v1'（GET /api/customers/<id>/tasks）
// 才开放快捷写入；任一缺失保留原来的归档 / 选客户入口。
var _DESKTOP_INBOX_ASSIGN_CONTRACT = 'explicit-v1';
var _DESKTOP_INBOX_ASSIGN_SINGLE_EVIDENCE_CONTRACT = 'single-evidence-v1';
var _DESKTOP_INBOX_ASSIGN_CONTRACT_TTL_MS = 15000;
var _desktopInboxAssignContracts = {};
var _desktopInboxAssignStates = {};

function desktopInboxAssignOption(q) {
  var options = (q && Array.isArray(q.options)) ? q.options : [];
  for (var i = 0; i < options.length; i++) {
    var option = options[i] || {};
    if (option.key === 'assign_suggested' && (option.action || option.key) === 'record') return option;
  }
  return null;
}

function desktopInboxAssignTarget(q) {
  if (!q || q.kind !== 'identity') return null;
  if (q.subject && Number(q.subject.customer_id)) return null;
  if (q.customer && Number(q.customer.id)) return null;
  var option = desktopInboxAssignOption(q);
  if (!option) return null;
  var suggested = q.suggested_customer || null;
  var customerId = Number(suggested && suggested.customer_id);
  var itemId = Number(q.primary_item_id);
  if (!Number.isInteger(customerId) || customerId <= 0) return null;
  if (!Number.isInteger(itemId) || itemId <= 0) return null;
  var itemIds = Array.isArray(q.item_ids) ? q.item_ids : [];
  var evidence = Array.isArray(q.evidence) ? q.evidence : [];
  if (Number(q.evidence_count) !== 1 || itemIds.length !== 1 || Number(itemIds[0]) !== itemId || evidence.length !== 1) return null;
  return { option: option, suggested: suggested, customerId: customerId, itemId: itemId };
}

function desktopInboxAssignCandidate(q, item) {
  if (!window.trosaDesktop?.isDesktop || !q || !isDesktopInboxLetter(q)) return null;
  var target = desktopInboxAssignTarget(q);
  if (!target) return null;
  var option = target.option;
  var suggested = target.suggested;
  var customerId = target.customerId;
  var itemId = target.itemId;
  if (!item || Number(item.id) !== itemId || !isInboxCommunicationCapture(item)) return null;
  if (item.status && String(item.status) !== 'open') return null;
  if (item.customer_id) return null;
  var content = String(item.capture_content || '');
  if (!content.trim()) return null;
  if (q.key && item.question_key && String(q.key) !== String(item.question_key)) return null;
  var company = String(suggested.company || '').trim() || '建议客户';
  var label = String(option.label || '').trim() || ('归到 ' + company);
  return {
    option: option, suggested: suggested, customerId: customerId, itemId: itemId,
    company: company, label: label, reason: String(suggested.reason || '').trim(),
    content: content,
  };
}

function clearDesktopInboxAssignRetry(questionId) {
  var id = Number(questionId);
  var state = _desktopInboxAssignStates[id];
  if (!state || state.status !== 'retry') return false;
  delete _desktopInboxAssignStates[id];
  return true;
}

function findInboxItemById(itemId) {
  var id = Number(itemId);
  return (inboxItems || []).find(function(candidate) { return Number(candidate.id) === id; }) || null;
}

function findInboxQuestionByItem(itemId) {
  var id = Number(itemId);
  return (inboxQuestions || []).find(function(candidate) {
    return Number(candidate.primary_item_id) === id ||
      (Array.isArray(candidate.item_ids) && candidate.item_ids.some(function(member) { return Number(member) === id; }));
  }) || null;
}

function refreshDesktopInboxLetterView(questionId) {
  if (!window.trosaDesktop?.isDesktop || currentPage !== 'dialogue') return;
  var selected = typeof desktopSelectedQuestion === 'function' ? desktopSelectedQuestion() : null;
  if (questionId != null && (!selected || Number(selected.primary_item_id) !== Number(questionId))) return;
  var card = document.querySelector('#dialogueThreadPane .inbox-lightbox');
  var top = card ? card.scrollTop : 0;
  if (typeof renderDialogueThread === 'function') renderDialogueThread();
  else if (typeof syncDesktopInboxQuestions === 'function') syncDesktopInboxQuestions();
  if (card && card.isConnected && card.scrollTop !== top) card.scrollTop = top;
}

function desktopInboxAssignContractReady(data) {
  return !!(data &&
    data.task_completion_contract === _DESKTOP_INBOX_ASSIGN_CONTRACT &&
    data.inbox_assign_contract === _DESKTOP_INBOX_ASSIGN_SINGLE_EVIDENCE_CONTRACT);
}

function desktopInboxAssignContractState(customerId, questionId) {
  var key = String(customerId);
  var now = Date.now();
  var entry = _desktopInboxAssignContracts[key];
  if (entry && (entry.state === 'ready' || entry.state === 'checking' ||
      (now - Number(entry.checkedAt || 0)) < _DESKTOP_INBOX_ASSIGN_CONTRACT_TTL_MS)) return entry;
  var next = { state: 'checking', checkedAt: now, questionId: Number(questionId) };
  _desktopInboxAssignContracts[key] = next;
  api('/api/customers/' + Number(customerId) + '/tasks', { silentError: true, retryAttempts: 1 }).then(function(data) {
    if (_desktopInboxAssignContracts[key] !== next) return;
    next.state = desktopInboxAssignContractReady(data) ? 'ready' : 'unavailable';
    next.checkedAt = Date.now();
    if (next.state === 'ready') refreshDesktopInboxLetterView(next.questionId);
  }, function() {
    if (_desktopInboxAssignContracts[key] !== next) return;
    next.state = 'unavailable';
    next.checkedAt = Date.now();
  });
  return next;
}

async function recheckDesktopInboxAssignContract(customerId, questionId) {
  var key = String(customerId);
  var next = { state: 'checking', checkedAt: Date.now(), questionId: Number(questionId) };
  _desktopInboxAssignContracts[key] = next;
  var data = null, failed = false;
  try {
    data = await api('/api/customers/' + Number(customerId) + '/tasks', { silentError: true, retryAttempts: 1 });
  } catch (e) { failed = true; }
  next.state = (!failed && desktopInboxAssignContractReady(data)) ? 'ready' : 'unavailable';
  next.checkedAt = Date.now();
  return next;
}

function newDesktopInboxAssignKey(itemId) {
  var random = '';
  try {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') random = window.crypto.randomUUID();
  } catch (e) {}
  if (!random) random = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  return ('inbox-assign-' + Number(itemId) + '-' + random).replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 128);
}

function desktopInboxAssignBody(item) {
  return {
    activity_content: String(item.capture_content || ''),
    activity_result: '',
    activity_type: item.capture_activity_type || 'follow_up',
    direction: item.capture_direction || 'unknown',
    follow_date: item.capture_date || localDateString(),
    source: item.item_type === 'gmail_capture' ? 'gmail' : 'browser_extension',
    inbox_item_id: Number(item.id),
    contact_id: null,
    complete_task_id: null,
    inbox_assign_contract: _DESKTOP_INBOX_ASSIGN_SINGLE_EVIDENCE_CONTRACT,
  };
}

function desktopInboxAssignFingerprint(customerId, itemId, body) {
  return JSON.stringify([Number(customerId), Number(itemId), body.activity_content, body.follow_date,
    body.source, body.activity_type, body.direction, body.inbox_assign_contract]);
}

function validateDesktopInboxAssignFresh(data, expected) {
  var items = (data && Array.isArray(data.items)) ? data.items : [];
  var questions = (data && Array.isArray(data.questions)) ? data.questions : [];
  var item = items.find(function(entry) { return Number(entry && entry.id) === Number(expected.itemId); }) || null;
  if (!item) return { ok: false, message: '这封信已处理或不存在，未写入' };
  if (item.customer_id) return { ok: false, message: '这封信已归属客户，请刷新后查看' };
  var question = questions.find(function(entry) {
    return entry && (Number(entry.primary_item_id) === Number(expected.itemId) ||
      (Array.isArray(entry.item_ids) && entry.item_ids.some(function(member) { return Number(member) === Number(expected.itemId); })));
  }) || null;
  if (!question) return { ok: false, message: '这封信已处理或不存在，未写入' };
  var candidate = desktopInboxAssignCandidate(question, item);
  if (!candidate) {
    var multi = Number(question.evidence_count) > 1 ||
      (Array.isArray(question.item_ids) && question.item_ids.length > 1) ||
      (Array.isArray(question.evidence) && question.evidence.length > 1);
    if (multi) return { ok: false, message: '这封信已有新的相关证据，请查看完整审核' };
    if (!desktopInboxAssignOption(question) || !question.suggested_customer) {
      return { ok: false, message: '归属建议已更新，请重新查看' };
    }
    return { ok: false, message: '这封信当前不能快捷归属，请刷新后查看' };
  }
  if (candidate.customerId !== Number(expected.customerId)) {
    return { ok: false, message: '归属建议已更新，请重新查看' };
  }
  if (candidate.content !== expected.content) {
    return { ok: false, message: '来信内容已更新，请重新查看' };
  }
  return { ok: true, candidate: candidate, item: item, question: question };
}

function classifyDesktopInboxAssignResponse(data, state) {
  if (!data || typeof data !== 'object' || data.success !== true) return 'mismatch';
  if (data.completed_task) return 'mismatch';
  var activity = data.activity || {};
  if (Number(activity.customer_id) !== Number(state.customerId)) return 'mismatch';
  if (data.duplicate === true) return 'success';
  if (Number(data.resolved_inbox_item_id) !== Number(state.itemId)) return 'mismatch';
  return 'success';
}

function isDefiniteDesktopInboxAssignFailure(error) {
  if (!error) return false;
  if (error.kind === 'auth' || error.kind === 'permission') return true;
  if (error.kind === 'network' || error.kind === 'parse') return false;
  var status = Number(error.status || 0);
  if (!status) return false;
  if (status === 408 || status === 429) return false;
  return status >= 400 && status < 500;
}

function desktopInboxAssignFailureCode(error) {
  if (!error) return '';
  if (error.code) return String(error.code);
  if (error.data && error.data.code) return String(error.data.code);
  return '';
}

function desktopInboxAssignFailureMessage(error) {
  error = error || {};
  var status = Number(error.status || 0);
  var code = desktopInboxAssignFailureCode(error);
  if (error.kind === 'auth' || status === 401) return '登录已过期，未写入';
  if (error.kind === 'permission' || status === 403) return '没有权限归到这个客户，未写入';
  if (status === 404) return '客户或来信已不存在，未写入';
  if (code === 'inbox_evidence_changed') return '这封信已有新的相关证据，未写入';
  if (status === 409) {
    var text = String(error.message || '').trim();
    if (/已归属其他客户|归属不符/.test(text)) return '这封信已归属其他客户，未写入';
    if (/已有新的相关证据/.test(text)) return '这封信已有新的相关证据，未写入';
    if (/已处理|不存在/.test(text)) return '这封信已处理或不存在，未写入';
    return text ? ('未写入：' + text) : '这封信已处理或变更，未写入';
  }
  var message = String(error.message || '').trim();
  return message ? ('未写入：' + message) : '未写入，请重试';
}

async function undoDesktopInboxAssign(token) {
  try {
    await api('/api/undo/' + encodeURIComponent(token), { method: 'POST', body: '{}' });
    showToast('已撤销归属，来信回到待归属', 'success');
    await loadInbox();
  } catch (e) {
    showToast((e && e.message) ? ('撤销失败：' + e.message) : '撤销失败，请刷新后重试', 'error');
    loadInbox();
  }
}

function showDesktopInboxAssignReceipt(message, token) {
  if (!token) {
    if (typeof showMailReceipt === 'function') showMailReceipt(message);
    else showToast(message, 'success');
    return;
  }
  var undo = function() { undoDesktopInboxAssign(token); };
  if (typeof desktopReceipt === 'function' && desktopReceipt(message, undo)) return;
  showToastAction(message, 'success', '撤销', undo);
}

function finishDesktopInboxAssignSuccess(state, data) {
  delete _desktopInboxAssignStates[state.itemId];
  inboxItems = (inboxItems || []).filter(function(entry) { return Number(entry.id) !== Number(state.itemId); });
  inboxQuestions = (inboxQuestions || []).filter(function(q) {
    return Number(q.primary_item_id) !== Number(state.itemId) &&
      !(Array.isArray(q.item_ids) && q.item_ids.length === 1 && Number(q.item_ids[0]) === Number(state.itemId));
  });
  renderInbox();
  loadInbox();
  showDesktopInboxAssignReceipt('已归到 ' + (state.company || '客户'), data && data.undo_token);
}

async function verifyDesktopInboxAssign(state, options) {
  options = options || {};
  if (!state || state.verifying || state.status === 'submitting') return;
  state.verifying = true;
  state.message = '归属结果尚未确认，正在核实…';
  refreshDesktopInboxLetterView(state.itemId);
  var fresh = null;
  try {
    fresh = await api('/api/inbox', { silentError: true, retryAttempts: 1 });
  } catch (e) { fresh = null; }
  if (_desktopInboxAssignStates[state.itemId] !== state) return;
  if (!fresh || !Array.isArray(fresh.items)) {
    state.verifying = false;
    state.status = 'unknown';
    state.message = '网络中断，归属结果尚未确认，请恢复网络后重试核实';
    refreshDesktopInboxLetterView(state.itemId);
    return;
  }
  var stillOpen = fresh.items.some(function(entry) { return Number(entry && entry.id) === Number(state.itemId); });
  if (stillOpen) {
    if (!options.retryIfOpen) {
      state.verifying = false;
      state.status = 'retry';
      state.message = '上次提交未写入，可重试';
      refreshDesktopInboxLetterView(state.itemId);
      return;
    }
    var retryCheck = validateDesktopInboxAssignFresh(fresh, {
      itemId: state.itemId, customerId: state.customerId, content: state.content,
    });
    var retryBody = retryCheck.ok ? desktopInboxAssignBody(retryCheck.item) : null;
    var retryFingerprint = retryCheck.ok
      ? desktopInboxAssignFingerprint(retryCheck.candidate.customerId, retryCheck.candidate.itemId, retryBody) : '';
    if (!retryCheck.ok || (state.fingerprint && retryFingerprint !== state.fingerprint)) {
      delete _desktopInboxAssignStates[state.itemId];
      showToast(retryCheck.ok ? '来信内容已更新，请重新查看' : retryCheck.message, 'warning');
      refreshDesktopInboxLetterView(state.itemId);
      loadInbox();
      return;
    }
    state.verifying = false;
    state.company = retryCheck.candidate.company;
    state.body = retryBody;
    await submitDesktopInboxAssign(state);
    return;
  }
  if (!options.allowReplay) {
    state.verifying = false;
    state.status = 'unknown';
    state.message = '来信已离开待处理列表，归属结果尚未确认；请点「刷新核实」取回回执';
    refreshDesktopInboxLetterView(state.itemId);
    return;
  }
  var response = null, error = null;
  try {
    response = await api('/api/customers/' + state.customerId + '/follow_history', {
      method: 'POST', silentError: true,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': state.key },
      body: JSON.stringify(state.body),
    });
  } catch (e) { error = e; }
  if (_desktopInboxAssignStates[state.itemId] !== state) return;
  if (error) {
    if (isDefiniteDesktopInboxAssignFailure(error)) {
      delete _desktopInboxAssignStates[state.itemId];
      showToast(desktopInboxAssignFailureMessage(error),
        (error.kind === 'permission' || Number(error.status) === 403 || Number(error.status) === 409) ? 'warning' : 'error');
      await loadInbox();
      return;
    }
    markDesktopInboxAssignUnknown(state, '归属结果尚未确认，请刷新核实');
    return;
  }
  await handleDesktopInboxAssignResponse(state, response);
}

function markDesktopInboxAssignUnknown(state, message, options) {
  options = options || {};
  state.verifying = false;
  state.status = 'unknown';
  state.message = message || '归属结果尚未确认，请刷新核实';
  refreshDesktopInboxLetterView(state.itemId);
  if (options.autoVerify && !state.autoVerifyUsed) {
    state.autoVerifyUsed = true;
    state.message = '归属结果尚未确认，正在核实…';
    refreshDesktopInboxLetterView(state.itemId);
    verifyDesktopInboxAssign(state, { auto: true, allowReplay: false, retryIfOpen: false });
  }
}

async function handleDesktopInboxAssignResponse(state, data) {
  if (classifyDesktopInboxAssignResponse(data, state) === 'success') {
    finishDesktopInboxAssignSuccess(state, data);
    return;
  }
  var token = data && data.undo_token ? String(data.undo_token) : '';
  if (token) state.undoToken = token;
  state.mismatch = true;
  if (token) {
    try {
      await api('/api/undo/' + encodeURIComponent(token), { method: 'POST', body: '{}' });
      if (_desktopInboxAssignStates[state.itemId] !== state) return;
      delete _desktopInboxAssignStates[state.itemId];
      showToast('未能安全归属，已撤销本次记录', 'error');
      await loadInbox();
      return;
    } catch (e) {}
  }
  if (_desktopInboxAssignStates[state.itemId] !== state) return;
  state.verifying = false;
  state.status = 'unknown';
  state.message = '回执异常且未能自动撤销，请勿重复提交；可手动撤销或刷新核实';
  refreshDesktopInboxLetterView(state.itemId);
}

async function desktopInboxAssignManualUndo(questionId) {
  var state = _desktopInboxAssignStates[Number(questionId)];
  if (!state || !state.undoToken || state.undoBusy || state.verifying || state.contractChecking || state.status === 'submitting') return;
  state.undoBusy = true;
  refreshDesktopInboxLetterView(state.itemId);
  var error = null;
  try {
    await api('/api/undo/' + encodeURIComponent(state.undoToken), { method: 'POST', body: '{}' });
  } catch (e) { error = e; }
  if (_desktopInboxAssignStates[state.itemId] !== state) return;
  state.undoBusy = false;
  if (!error) {
    delete _desktopInboxAssignStates[state.itemId];
    showToast('已撤销本次记录', 'success');
    await loadInbox();
    return;
  }
  showToast((error && error.message) ? ('手动撤销失败：' + error.message) : '手动撤销失败，请稍后重试', 'error');
  refreshDesktopInboxLetterView(state.itemId);
}

async function submitDesktopInboxAssign(state) {
  state.status = 'submitting';
  state.verifying = false;
  state.message = '';
  refreshDesktopInboxLetterView(state.itemId);
  var response = null, error = null;
  try {
    response = await api('/api/customers/' + state.customerId + '/follow_history', {
      method: 'POST', silentError: true,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': state.key },
      body: JSON.stringify(state.body),
    });
  } catch (e) { error = e; }
  if (_desktopInboxAssignStates[state.itemId] !== state) return;
  if (error) {
    if (isDefiniteDesktopInboxAssignFailure(error)) {
      delete _desktopInboxAssignStates[state.itemId];
      showToast(desktopInboxAssignFailureMessage(error),
        (error.kind === 'permission' || Number(error.status) === 403 || Number(error.status) === 409) ? 'warning' : 'error');
      await loadInbox();
      return;
    }
    markDesktopInboxAssignUnknown(state, '归属结果尚未确认，请刷新核实', { autoVerify: true });
    return;
  }
  await handleDesktopInboxAssignResponse(state, response);
}

async function retryDesktopInboxAssignLetter(questionId, state) {
  if (!state || state.status === 'submitting' || state.verifying || state.contractChecking || state.undoBusy) return;
  if (_desktopInboxAssignStates[state.itemId] !== state) return;
  state.contractChecking = true;
  refreshDesktopInboxLetterView(state.itemId);
  var contract = null;
  try {
    contract = await recheckDesktopInboxAssignContract(state.customerId, state.itemId);
  } catch (e) { contract = null; }
  if (_desktopInboxAssignStates[state.itemId] !== state) return;
  state.contractChecking = false;
  if (!contract || contract.state !== 'ready') {
    delete _desktopInboxAssignStates[state.itemId];
    showToast('当前服务未声明安全归属能力，已保留原入口', 'warning');
    refreshDesktopInboxLetterView(state.itemId);
    return;
  }
  return verifyDesktopInboxAssign(state, {
    allowReplay: true,
    retryIfOpen: state.status === 'retry',
  });
}

async function quickAssignDesktopInboxLetter(questionId) {
  var itemId = Number(questionId);
  var existing = _desktopInboxAssignStates[itemId];
  if (existing && (existing.status === 'submitting' || existing.verifying || existing.contractChecking)) return;
  if (existing && (existing.status === 'unknown' || existing.status === 'retry')) {
    return retryDesktopInboxAssignLetter(itemId, existing);
  }
  var question = findInboxQuestionByItem(itemId);
  var item = findInboxItemById(itemId);
  var candidate = desktopInboxAssignCandidate(question, item);
  if (!candidate) {
    showToast('这封信的归属建议已变化，请刷新后重试', 'warning');
    loadInbox();
    return;
  }
  var nextState = {
    status: 'submitting', itemId: itemId, customerId: candidate.customerId,
    company: candidate.company, content: candidate.content, key: '', fingerprint: '',
    body: null, message: '', verifying: false, contractChecking: false,
    undoToken: '', mismatch: false, autoVerifyUsed: false, undoBusy: false,
  };
  _desktopInboxAssignStates[itemId] = nextState;
  refreshDesktopInboxLetterView(itemId);
  var contract = null;
  try {
    contract = await recheckDesktopInboxAssignContract(candidate.customerId, itemId);
  } catch (e) { contract = null; }
  if (_desktopInboxAssignStates[itemId] !== nextState) return;
  if (!contract || contract.state !== 'ready') {
    delete _desktopInboxAssignStates[itemId];
    showToast('当前服务未声明安全归属能力，已保留原入口', 'warning');
    refreshDesktopInboxLetterView(itemId);
    return;
  }
  var fresh = null;
  try {
    fresh = await api('/api/inbox', { silentError: true, retryAttempts: 1 });
  } catch (e) { fresh = null; }
  if (_desktopInboxAssignStates[itemId] !== nextState) return;
  if (!fresh || !Array.isArray(fresh.items) || !Array.isArray(fresh.questions)) {
    delete _desktopInboxAssignStates[itemId];
    showToast('无法核实最新状态，未写入，请检查网络后重试', 'error');
    refreshDesktopInboxLetterView(itemId);
    return;
  }
  var check = validateDesktopInboxAssignFresh(fresh, candidate);
  if (!check.ok) {
    delete _desktopInboxAssignStates[itemId];
    showToast(check.message, 'warning');
    refreshDesktopInboxLetterView(itemId);
    loadInbox();
    return;
  }
  var freshCandidate = check.candidate;
  var body = desktopInboxAssignBody(check.item);
  nextState.customerId = freshCandidate.customerId;
  nextState.company = freshCandidate.company;
  nextState.content = freshCandidate.content;
  nextState.body = body;
  nextState.fingerprint = desktopInboxAssignFingerprint(freshCandidate.customerId, freshCandidate.itemId, body);
  nextState.key = newDesktopInboxAssignKey(freshCandidate.itemId);
  await submitDesktopInboxAssign(nextState);
}

function desktopInboxAssignAction(questionId) {
  var itemId = Number(questionId);
  var state = _desktopInboxAssignStates[itemId];
  if (state && (state.status === 'unknown' || state.status === 'retry')) {
    return retryDesktopInboxAssignLetter(itemId, state);
  }
  return quickAssignDesktopInboxLetter(itemId);
}

function renderDesktopInboxLetter(q) {
  var info = desktopInboxLetterInfo(q);
  var qid = Number(q.primary_item_id);
  var titleText = info.sender;
  var isEmail = /@/.test(titleText);
  var dateText = info.date ? formatChineseDate(info.date) : '';
  var kickerParts = [];
  if (info.channel && info.channel !== '邮件') kickerParts.push(info.channel);

  var companyHtml = info.known && info.company && info.company !== info.sender
    ? '<button type="button" class="inbox-company-link" onclick="openDialogueCustomerById(' + info.customerId + ')" title="查看客户资料与报价">' + escapeHtml(info.company) + ' ↗</button>'
    : '';
  var tag = info.known ? '' : '待归属';
  var blocks = '<p class="inbox-letter-text">' + inboxPromiseHtml(info.text || '') + '</p>';
  var primaryLabel = info.known ? '记录' : '选客户';
  var back = typeof handIcon === 'function' ? handIcon('back') : uiIcon('back');
  var item = findInboxItemById(qid);
  var assign = desktopInboxAssignCandidate(q, item);
  var contract = assign ? desktopInboxAssignContractState(assign.customerId, qid) : null;
  var canAssign = !!(assign && contract && contract.state === 'ready');
  var assignState = canAssign ? _desktopInboxAssignStates[qid] : null;
  if (assignState && assignState.status === 'retry' && Number(assignState.customerId) !== Number(assign.customerId)) {
    delete _desktopInboxAssignStates[qid];
    assignState = null;
  }
  var assignBusy = !!(assignState && (assignState.status === 'submitting' || assignState.verifying || assignState.contractChecking || assignState.undoBusy));
  var assignUnknown = !!(assignState && (assignState.status === 'unknown' || assignState.status === 'retry'));
  var decideHtml;
  if (!canAssign) {
    decideHtml = '<footer class="inbox-letter-decide">' +
      '<div class="inbox-decide-actions">' +
        '<button type="button" class="inbox-quiet-action" onclick="archiveInboxQuestion(' + qid + ')" title="不写入时间线">归档</button>' +
        '<button type="button" class="inbox-record-btn" title="打开记录 · Enter" onclick="openDesktopInboxRecord(' + qid + ')">' + primaryLabel + '</button>' +
      '</div>' +
    '</footer>';
  } else {
    var suggestText;
    if (assignState && assignState.status === 'submitting') {
      suggestText = '<span class="inbox-letter-suggest-status" role="status">正在归到 <strong>' + escapeHtml(assign.company) + '</strong>…</span>';
    } else if (assignUnknown) {
      suggestText = '<span class="inbox-letter-suggest-status" role="status">' + escapeHtml(assignState.message || '归属结果尚未确认') + '</span>';
    } else {
      suggestText = '<span class="inbox-letter-suggest-main">建议归到 <strong title="' + escapeHtml(assign.company) + '">' + escapeHtml(assign.company) + '</strong></span>' +
        (assign.reason ? '<span class="inbox-letter-suggest-reason">依据：' + escapeHtml(assign.reason) + '</span>' : '');
    }
    var assignLabel = assign.label;
    if (assignState && assignState.status === 'submitting') assignLabel = '正在归属…';
    else if (assignState && (assignState.verifying || assignState.contractChecking)) assignLabel = '正在核实…';
    else if (assignState && assignState.status === 'retry') assignLabel = '重试归属';
    else if (assignState && assignState.status === 'unknown') assignLabel = '刷新核实';
    var actionDisabled = (assignBusy || (assignState && assignState.status === 'unknown')) ? ' disabled' : '';
    var assignDisabled = assignBusy ? ' disabled' : '';
    var assignBusyAttr = assignBusy ? ' aria-busy="true"' : '';
    var manualUndoHtml = '';
    if (assignUnknown && assignState.undoToken) {
      var undoDisabled = (assignBusy || assignState.undoBusy) ? ' disabled' : '';
      manualUndoHtml = '<button type="button" class="inbox-quiet-action inbox-assign-undo-btn" data-assign-undo="1" title="撤销本次已写入的记录"' + undoDisabled + ' onclick="desktopInboxAssignManualUndo(' + qid + ')">撤销</button>';
    }
    decideHtml = '<footer class="inbox-letter-decide has-suggestion" data-assign-state="' + escapeHtml(assignState ? assignState.status : 'idle') + '">' +
      '<div class="inbox-decide-prompt inbox-letter-suggest">' +
        '<span class="inbox-decide-mark" aria-hidden="true"></span>' +
        suggestText +
      '</div>' +
      '<div class="inbox-decide-actions">' +
        '<button type="button" class="inbox-quiet-action" onclick="archiveInboxQuestion(' + qid + ')" title="不写入时间线"' + actionDisabled + '>归档</button>' +
        '<button type="button" class="inbox-record-btn is-secondary" title="改选客户并记录 · Enter" onclick="openDesktopInboxRecord(' + qid + ')"' + actionDisabled + '>' + primaryLabel + '</button>' +
        manualUndoHtml +
        '<button type="button" class="inbox-assign-btn" data-assign-customer="' + assign.customerId + '" title="记入时间线，不完成待办"' + assignDisabled + assignBusyAttr + ' onclick="desktopInboxAssignAction(' + qid + ')">' + escapeHtml(assignLabel) + '</button>' +
      '</div>' +
    '</footer>';
  }
  return '<article class="inbox-question-active inbox-letter" id="inbox-question-' + escapeHtml(q.id) + '" data-inbox-kind="' + escapeHtml(q.kind) + '">' +
    '<header class="inbox-letter-head">' +
      '<button type="button" class="inbox-letter-back" onclick="showDialogueList()" aria-label="返回列表" title="返回列表">' + back + '</button>' +
      '<div class="inbox-letter-who">' +
        '<div class="inbox-letter-kicker">' + kickerParts.map(function(p) { return '<span>' + escapeHtml(p) + '</span>'; }).join('') + '</div>' +
        '<div class="inbox-letter-title-row">' +
          '<h3 class="inbox-letter-sender' + (isEmail ? ' is-email' : '') + '">' + escapeHtml(titleText) + '</h3>' +
          companyHtml +
          (tag ? '<span class="inbox-letter-tag is-unknown">' + tag + '</span>' : '') +
        '</div>' +
      '</div>' + inboxPostmark(dateText) +
    '</header>' +
    '<div class="inbox-letter-body">' + blocks + '</div>' +
    decideHtml +
  '</article>';
}

function openDesktopInboxRecord(questionId) {
  var q = (inboxQuestions || []).find(function(candidate) { return Number(candidate.primary_item_id) === Number(questionId); });
  if (!q) { showToast('这条来信已处理，请刷新 Inbox', 'warning'); return; }
  var item = (inboxItems || []).find(function(candidate) { return Number(candidate.id) === Number(questionId); });
  if (clearDesktopInboxAssignRetry(questionId)) refreshDesktopInboxLetterView(Number(questionId));
  if (q.kind === 'reply' && item && item.customer_id) return recordInboxReply(Number(questionId));
  if (item && isInboxCommunicationCapture(item)) return recordInboxCapture(Number(questionId));
  return recordInboxReply(Number(questionId));
}

function showMailReceipt(message) {
  if (desktopReceipt(message)) return;
  var container = document.getElementById('toastContainer');
  container.querySelector('.mail-receipt')?.remove();
  showToast(escapeHtml(message), 'success');
  container.lastElementChild?.classList.add('mail-receipt');
}

async function archiveInboxQuestion(questionId) {
  var question = (inboxQuestions || []).find(function(candidate) { return Number(candidate.primary_item_id) === Number(questionId); });
  if (!question) { showToast('这条来信已处理，请刷新 Inbox', 'warning'); return; }
  var ok = await showAppConfirm({
    title: '归档这封信？',
    message: '不会写入客户时间线。',
    submitLabel: '归档'
  });
  if (!ok) return;
  if (clearDesktopInboxAssignRetry(questionId)) refreshDesktopInboxLetterView(Number(questionId));
  try {
    await api('/api/inbox/' + Number(questionId) + '/decide', { method: 'POST', body: JSON.stringify({ decision: 'archive' }) });
    delete _desktopInboxAssignStates[Number(questionId)];
    showMailReceipt('已归档');
    loadInbox();
  } catch (e) {
    showToast((e && e.message) ? ('处理失败：' + e.message) : '处理失败，请重试', 'error');
  }
}

function renderInboxQuestionCard(q) {
  if (isDesktopInboxLetter(q)) return renderDesktopInboxLetter(q);
  var open = inboxState.expandedQuestionId === q.id, subjectData = q.subject || {};
  var subject = subjectData.company || (q.kind === 'sela_request' ? '未命名潜在客户' : '待确认主体');
  var subjectLabel = subjectData.label || '';
  var humanReason = String(q.why_human || q.why || '').trim();
  if (humanReason === '系统缺少作出安全判断所需的信息。') humanReason = '';
  var subjectLine = subjectData.company
    ? '<div class="inbox-question-subject"><span>' + escapeHtml(subjectLabel || (subjectData.customer_id ? '客户' : '关联')) + '</span><strong>' + escapeHtml(subjectData.company) + '</strong>' + (q.kind === 'sela_request' && !subjectData.customer_id ? '<small>尚未关联客户</small>' : '') + '</div>'
    : '';
  if (!open) {
    return inboxQuestionFrameHtml(q, false);
  }
  var evidence = (q.evidence || []).map(function(e, i) { return inboxEvidenceHtml(e, i); }).join('');
  var draft = inboxState.draftResponses[q.id] || {}, upload = inboxState.uploadStates[q.id] || {};
  var contactSave = q.sela_contact_save || null;
  var contactEmailField = ((q.response_schema || {}).fields || []).find(function(field) { return field.fact_field === 'contact_email'; });
  var candidate = contactSave && contactSave.candidate;
  if (contactEmailField && candidate && !Object.prototype.hasOwnProperty.call(draft, contactEmailField.key)) {
    draft[contactEmailField.key] = candidate.email;
    inboxState.draftResponses[q.id] = draft;
  }
  var contactEmailReady = !!(candidate && candidate.email) || !!(contactEmailField && String(draft[contactEmailField.key] || '').trim());
  var fields = ((q.response_schema || {}).fields || []).map(function(f) { return inboxResponseFieldHtml(q, f, draft); }).join('');
  var analyses = (inboxState.analysisStates[q.id] || []).map(function(a) { var citations = (a.citations || []).map(function(c) { return '<li>' + escapeHtml(c.source || '') + ' ' + escapeHtml(String(c.row_or_page || '')) + '：' + escapeHtml(c.excerpt || '') + '</li>'; }).join(''); return '<div class="inbox-analysis-result" data-analysis-status="' + escapeHtml(a.status || '') + '"><b>分析结论：' + escapeHtml(a.status || '') + '</b>' + (a.error ? '<p>' + escapeHtml(a.error) + '</p>' : '') + (citations ? '<ol>' + citations + '</ol>' : '') + '</div>'; }).join('');
  var attachment = q.response_schema && q.response_schema.attachments && q.response_schema.attachments.allowed && q.subject && q.subject.customer_id ? '<label>补充证据<input type="file" multiple accept=".xlsx,.xls,.csv,.pdf,.png,.jpg,.jpeg" onchange="uploadInboxEvidence(\'' + escapeHtml(q.id) + '\',' + Number(q.subject.customer_id) + ',this)"' + (upload.pending ? ' disabled' : '') + '></label><p class="inbox-upload-status" aria-live="polite">' + escapeHtml(upload.message || '') + (upload.error ? ' <button type="button" class="text-action" onclick="retryInboxEvidence(\'' + escapeHtml(q.id) + '\',' + Number(q.subject.customer_id) + ')">重试</button>' : '') + '</p>' + analyses : '';
  var savedContactEmail = inboxState.contactEmailSaveResults[q.id];
  var sourceLinks = candidate && Array.isArray(candidate.source_urls) ? candidate.source_urls.map(function(url, index) {
    return '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">查看证据 ' + (index + 1) + '</a>';
  }).join(' · ') : '';
  var contactSaveHtml = contactSave
    ? '<section class="inbox-contact-save"><h5>保存到联系人</h5><p>目标：<strong>' + escapeHtml(contactSave.company || '对应的客户') + '</strong>。保存邮箱是独立操作，不会提交回答、关闭 Inbox，也不会自动处理。</p>' +
      (candidate ? '<p class="inbox-contact-candidate"><span>公开证据候选（未验证）</span><strong>' + escapeHtml(candidate.email) + '</strong>' + (sourceLinks ? '<span>' + sourceLinks + '</span>' : '') + '</p>' : '<p>可先在上方填写邮箱；只从公开证据里的唯一地址预填候选。</p>') +
      (savedContactEmail ? '<p class="inbox-contact-save-status" role="status">' + escapeHtml(savedContactEmail.already_present ? '该邮箱已在此客户联系人中。' : '联系人邮箱已保存；Inbox 回答仍未提交。') + '</p>' :
        '<button id="inbox-contact-save-' + escapeHtml(q.id) + '" class="btn btn-sm" type="button" onclick="saveInboxContactEmail(\'' + escapeHtml(q.id) + '\')"' + (!contactEmailReady ? ' disabled' : '') + '>保存邮箱</button>') +
      '</section>' : '';
  var transactional = q.kind === 'identity' || q.kind === 'reply';
  var optionsHtml = (q.options || []).map(function(option) {
    var cls = 'btn btn-sm' + (option.style === 'primary' ? ' btn-primary' : (option.style === 'text' ? ' text-action' : ''));
    return '<button class="' + cls + '" onclick="runInboxOption(' + Number(q.primary_item_id) + ',\'' + escapeHtml(option.key) + '\')">' + escapeHtml(option.label) + '</button>';
  }).join('');
  var suggested = q.suggested_customer || null;
  var aiSuggestion = suggested && suggested.company
    ? '<p class="inbox-ai-suggestion"><span class="ai-tag">AI 建议</span>可能归属 <strong>' + escapeHtml(suggested.company) + '</strong>' + (suggested.reason ? '（依据：' + escapeHtml(suggested.reason) + '）' : '') + '。归属需要你确认后才会记录。</p>'
    : '';
  var desktop = window.trosaDesktop?.isDesktop;
  var effectsHtml = '<p class="inbox-effects"><b>会发生什么：</b>' + escapeHtml((q.completion_effects || []).join(' ')) + '<br><b>不会发生什么：</b>' + escapeHtml((q.will_not_do || []).join(' ')) + '</p>';
  if (desktop) {
    var effects = (q.completion_effects || []).concat(q.will_not_do || []);
    effectsHtml = effects.length ? '<p class="inbox-effects">' + effects.map(function(item) { return escapeHtml(item); }).join('<br>') + '</p>' : '';
  }
  var decision = transactional
    ? '<div class="inbox-options">' + optionsHtml + '</div>' + aiSuggestion + effectsHtml
    : (q.response_schema && q.response_schema.retired_send_approval
      ? '<div class="inbox-retired-request"><strong>旧发送审批类型已停用</strong><span>关闭这条旧请求不会发送邮件。</span></div>'
      : fields + attachment + contactSaveHtml) + effectsHtml + '<p class="inbox-inline-error" aria-live="polite"></p><button class="btn btn-primary" onclick="submitInboxQuestion(\'' + escapeHtml(q.id) + '\')">' + (q.response_schema && q.response_schema.retired_send_approval ? '关闭旧请求（不发送）' : desktop ? '保存' : '保存回答') + '</button>';
  var title = q.headline || q.question;
  var summary = q.summary && q.summary !== title ? '<p>' + escapeHtml(q.summary) + '</p>' : '';
  if (desktop && subjectData.company && Number.isSafeInteger(Number(subjectData.customer_id)) && Number(subjectData.customer_id) > 0) {
    subjectLine = '<div class="inbox-question-subject"><button type="button" class="inbox-company-link" title="查看客户详情" onclick="openDialogueCustomerById(' +
      Number(subjectData.customer_id) + ')">' + escapeHtml(subjectData.company) + ' ↗</button></div>';
  }
  var singleSource = desktop && q.evidence?.length === 1 && !q.evidence[0].structured && q.evidence[0].detail && q.evidence[0].detail === q.summary;
  if (singleSource) {
    summary = '<div class="inbox-original"><small>' + escapeHtml(q.evidence[0].source_label || '原文') + '</small><p>' + inboxPromiseHtml(q.summary) + '</p></div>';
    evidence = '';
  }
  var back = desktop ? uiIcon('back') : '返回队列';
  var reason = humanReason ? '<p>' + (desktop ? '' : '<b>为什么需要你：</b>') + escapeHtml(humanReason) + '</p>' : '';
  return '<article class="inbox-question-active" id="inbox-question-' + escapeHtml(q.id) + '">' +
    '<section class="inbox-question-queue"><button type="button" class="text-action" onclick="closeInboxQuestion()" aria-label="返回队列" title="返回队列">' +
      back + '</button><h3>' + escapeHtml(title) + '</h3>' + subjectLine + summary + reason + '</section>' +
    (desktop && !evidence ? '' : '<section class="inbox-question-evidence"><h4>' + (desktop ? '证据' : '相关证据') + '</h4><ol>' + evidence + '</ol></section>') +
    '<section class="inbox-question-decision">' + (desktop ? '' : '<h4>请你提供</h4>') + decision + '</section></article>';
}
var INBOX_MATCH_BASIS_LABELS = {
  email: '邮箱完全一致',
  phone: '手机号一致',
  external_id: '外部编号一致',
  domain: '官网域名一致',
  website: '官网域名一致',
  company: '公司名称一致',
  name: '公司名称一致',
};
function inboxMatchBasisLabel(value) {
  var key = String(value || '').trim().toLowerCase();
  if (!key) return '';
  return INBOX_MATCH_BASIS_LABELS[key] || key;
}
function inboxEvidenceHtml(e, index) {
  var ordinal = '<b>' + String(index + 1).padStart(2, '0') + '</b>';
  var source = '<small>' + escapeHtml(e.source_label || '来源') + '</small>';
  var s = e.structured || null;
  if (s) {
    var tags = [s.company, s.kind, s.severity].filter(function(v) { return v; }).map(function(v) {
      return '<span class="inbox-evidence-tag">' + escapeHtml(v) + '</span>';
    }).join('');
    var proposal = s.proposal ? '<p class="inbox-evidence-proposal"><span class="ai-tag">AI 建议</span>' + inboxPromiseHtml(s.proposal) + '</p>' : '';
    var fields = (s.fields || []).map(function(f) {
      return '<div class="inbox-evidence-field"><span>' + escapeHtml(f.label) + '</span><strong>' + inboxPromiseHtml(f.value) + '</strong></div>';
    }).join('');
    var candidates = (s.candidates || []).map(function(c) {
      var name = c.company || ('客户 #' + c.customer_id);
      var basis = (c.matched_by || []).map(inboxMatchBasisLabel).filter(function(v) { return v; }).join('、');
      return '<li><strong>' + escapeHtml(name) + '</strong>' +
        (c.website ? '<span>' + escapeHtml(c.website) + '</span>' : '') +
        (basis ? '<small>匹配依据：' + escapeHtml(basis) + '</small>' : '') + '</li>';
    }).join('');
    var matched = candidates
      ? '<section class="inbox-sela-block inbox-review-candidates"><span>匹配到的客户</span><ul>' + candidates + '</ul></section>'
      : '';
    var missing = (s.missing_facts || []).map(function(f) {
      return '<li><strong>' + escapeHtml(f.label || f.field || '待补充事实') + '</strong>' + (f.why ? '<span>' + escapeHtml(f.why) + '</span>' : '') + (f.blocking ? '<small>影响后续判断</small>' : '') + '</li>';
    }).join('');
    var need = s.decision || {};
    var decision = (need.question || (need.options || []).length || need.recommended)
      ? '<div class="inbox-sela-decision"><strong>' + escapeHtml(need.question || '需要你的业务判断') + '</strong>' + ((need.options || []).length ? '<span>可选：' + escapeHtml(need.options.join(' · ')) + '</span>' : '') + (need.recommended ? '<small>建议：' + escapeHtml(need.recommended) + '</small>' : '') + '</div>' : '';
    var evidence = (s.evidence || []).map(function(item) {
      var sourceName = escapeHtml(item.source || '来源');
      var sourceHtml = item.source_url
        ? '<a href="' + escapeHtml(item.source_url) + '" target="_blank" rel="noopener noreferrer">' + sourceName + '</a>'
        : sourceName;
      return '<li><strong>' + sourceHtml + '</strong><span>' + inboxPromiseHtml(item.quote || '') + '</span></li>';
    }).join('');
    var context = s.context ? '<details class="inbox-evidence-background"><summary>背景说明</summary><p class="inbox-evidence-context">' + escapeHtml(s.context) + '</p></details>' : '';
    var resume = s.resume && s.resume !== s.proposal ? '<p class="inbox-evidence-resume"><span>回答后的计划</span>' + escapeHtml(s.resume) + '</p>' : '';
    return '<li>' + ordinal + '<div class="inbox-evidence-body">' +
      (tags ? '<div class="inbox-evidence-tags">' + tags + '</div>' : '') + proposal +
      (fields ? '<div class="inbox-evidence-fields">' + fields + '</div>' : '') + matched + context +
      (missing ? '<section class="inbox-sela-block"><span>缺少的事实</span><ul>' + missing + '</ul></section>' : '') +
      decision +
      (evidence ? '<section class="inbox-sela-block"><span>已有证据</span><ul>' + evidence + '</ul></section>' : '') + resume +
      '</div>' + source + '</li>';
  }
  return '<li>' + ordinal + '<span>' + inboxPromiseHtml(e.detail || '原始证据') + '</span>' + source + '</li>';
}

function inboxResponseFieldHtml(q, f, draft) {
  var current = draft[f.key] || '';
  var required = f.required ? ' <em>*</em>' : '';
  var help = f.help ? '<small class="inbox-field-help">' + escapeHtml(f.help) + '</small>' : '';
  if (f.input_type === 'choice' || f.input_type === 'investigation_conclusion') {
    var buttons = (f.choices || []).map(function(choice) {
      var selected = String(current) === String(choice.value);
      return '<button type="button" class="inbox-choice' + (selected ? ' is-selected' : '') +
        '" data-inbox-choice="' + escapeHtml(choice.value) + '" aria-pressed="' + (selected ? 'true' : 'false') +
        '" onclick="selectInboxChoice(\'' + escapeHtml(q.id) + '\', this)">' + escapeHtml(choice.label) + '</button>';
    }).join('');
    return '<div class="inbox-field-block"><span class="inbox-field-label">' + escapeHtml(f.label) + required + '</span>' +
      '<input type="hidden" data-inbox-field="' + escapeHtml(f.key) + '" value="' + escapeHtml(current) + '">' +
      '<div class="inbox-choice-group" role="group" aria-label="' + escapeHtml(f.label) + '">' + buttons + '</div>' + help + '</div>';
  }
  if (f.input_type === 'customer_picker') {
    var source = (f.validation && f.validation.options_source) || (f.key === 'contact_id' ? 'contacts' : 'customers');
    var customerId = q.subject && q.subject.customer_id ? Number(q.subject.customer_id) : 0;
    var reviewCandidates = source === 'customers' && q.sela_review && Array.isArray(q.sela_review.candidates)
      ? q.sela_review.candidates : [];
    var candidateOptions = reviewCandidates.map(function(c) {
      return '<option value="' + escapeHtml(String(c.customer_id)) + '">' +
        escapeHtml(c.company || ('客户 #' + c.customer_id)) + '</option>';
    }).join('');
    var placeholder = source === 'contacts' ? '加载联系人…'
      : (candidateOptions ? '选择匹配到的客户，或输入名称查找' : '加载客户…');
    var search = source === 'customers'
      ? '<input type="search" class="inbox-customer-search" data-inbox-customer-search placeholder="输入客户名称查找" aria-label="搜索' + escapeHtml(f.label) + '" oninput="searchInboxCustomerPicker(this)">'
      : '';
    return '<label>' + escapeHtml(f.label) + required +
      search +
      '<select data-inbox-field="' + escapeHtml(f.key) + '" data-inbox-picker="' + escapeHtml(source) +
      '" data-customer-id="' + customerId + '" data-subject-company="' + escapeHtml((q.subject && q.subject.company) || '') +
      '" data-inbox-value="' + escapeHtml(current) + '"' + (candidateOptions ? ' data-has-candidates="1"' : '') +
      ' onchange="rememberInboxDraft(\'' + escapeHtml(q.id) + '\',this)"><option value="">' +
      escapeHtml(placeholder) + '</option>' + candidateOptions + '</select>' + help + '</label>';
  }
  var type = f.input_type === 'textarea' || f.input_type === 'investigation_conclusion' ? 'textarea' : 'input';
  var value = escapeHtml(current);
  var change = ' oninput="rememberInboxDraft(\'' + escapeHtml(q.id) + '\',this)' + (f.fact_field === 'contact_email' ? ';updateInboxContactSaveButton(\'' + escapeHtml(q.id) + '\')' : '') + '"';
  var control = type === 'textarea'
    ? '<textarea data-inbox-field="' + escapeHtml(f.key) + '" placeholder="' + escapeHtml(f.help || '') + '"' + change + '>' + value + '</textarea>'
    : '<input data-inbox-field="' + escapeHtml(f.key) + '" type="' + (f.input_type === 'email' ? 'email' : 'text') + '" value="' + value + '" placeholder="' + escapeHtml(f.label) + '"' + change + '>';
  return '<label>' + escapeHtml(f.label) + required + control + help + '</label>';
}

function selectInboxChoice(id, button) {
  var group = button.parentNode;
  if (!group) return;
  Array.prototype.forEach.call(group.querySelectorAll('.inbox-choice'), function(btn) {
    btn.classList.remove('is-selected');
    btn.setAttribute('aria-pressed', 'false');
  });
  button.classList.add('is-selected');
  button.setAttribute('aria-pressed', 'true');
  var input = group.parentNode ? group.parentNode.querySelector('input[data-inbox-field]') : null;
  if (input) { input.value = button.getAttribute('data-inbox-choice') || ''; rememberInboxDraft(id, input); }
}

function searchInboxCustomerPicker(input) {
  var select = input.parentNode.querySelector('select[data-inbox-picker="customers"]');
  if (!select) return;
  var query = input.value.trim();
  select.dataset.searchSequence = String(Number(select.dataset.searchSequence || 0) + 1);
  select.value = '';
  select.dataset.inboxValue = '';
  var card = input.closest('.inbox-question-active');
  if (card) rememberInboxDraft(card.id.slice('inbox-question-'.length), select);
  clearTimeout(input._inboxSearchTimer);
  if (!query) { select.innerHTML = '<option value="">输入客户名称查找</option>'; return; }
  select.innerHTML = '<option value="">正在查找客户…</option>';
  input._inboxSearchTimer = setTimeout(function() { loadInboxCustomerPicker(select, query); }, 250);
}
async function loadInboxCustomerPicker(select, query) {
  var sequence = Number(select.dataset.searchSequence || 0);
  try {
    var result = await api('/api/customers?view=all&per_page=10&search=' + encodeURIComponent(query));
    if (!select.isConnected || sequence !== Number(select.dataset.searchSequence || 0)) return;
    var list = (result && result.customers) || [];
    select.innerHTML = '<option value="">' + (list.length ? '选择匹配客户' : '没有找到客户，请换个关键词') + '</option>' + list.map(function(c) {
      return '<option value="' + escapeHtml(String(c.id)) + '">' +
        escapeHtml(c.company || c.name || ('客户 #' + c.id)) + (c.country ? ' · ' + c.country : '') + '</option>';
    }).join('');
    var current = select.dataset.inboxValue || '';
    if (current && list.some(function(c) { return String(c.id) === current; })) select.value = current;
  } catch (e) {
    if (select.isConnected && sequence === Number(select.dataset.searchSequence || 0))
      select.innerHTML = '<option value="">查找失败，请修改关键词重试</option>';
  }
}
async function hydrateInboxPickers() {
  var selects = document.querySelectorAll('.inbox-question-active select[data-inbox-picker]');
  for (var i = 0; i < selects.length; i++) {
    var select = selects[i];
    if (select.dataset.hydrated === '1') continue;
    select.dataset.hydrated = '1';
    var current = select.getAttribute('data-inbox-value') || '';
    try {
      if (select.dataset.inboxPicker === 'contacts') {
        var customerId = Number(select.dataset.customerId || 0);
        if (!customerId) { select.innerHTML = '<option value="">该问题暂未关联客户</option>'; continue; }
        var contacts = await api('/api/customers/' + customerId + '/contacts');
        select.innerHTML = '<option value="">选择联系人</option>' + (contacts || []).map(function(c) {
          return '<option value="' + escapeHtml(String(c.id)) + '">' +
            escapeHtml((c.name || '未命名联系人') + (c.email ? ' · ' + c.email : '')) + '</option>';
        }).join('');
      } else if (select.dataset.hasCandidates === '1') {
        // Matched candidates are already rendered from the review evidence;
        // keep them visible until the human searches for another customer.
        if (current && !Array.prototype.some.call(select.options, function(option) { return option.value === current; })) {
          var chosenCandidate = await api('/api/customers/' + encodeURIComponent(current));
          if (!select.isConnected) continue;
          select.insertAdjacentHTML('beforeend', '<option value="' + escapeHtml(current) + '">' +
            escapeHtml(chosenCandidate.company || chosenCandidate.name || ('客户 #' + current)) + '</option>');
        }
        if (current) select.value = current;
      } else {
        var initialSequence = Number(select.dataset.searchSequence || 0);
        var query = ((select.dataset.subjectCompany || '').trim().split(/\s+/)[0] || '').replace(/[.,]+$/, '');
        select.innerHTML = '<option value="">' + (query ? '正在查找相关客户…' : '输入客户名称查找') + '</option>';
        if (query) await loadInboxCustomerPicker(select, query);
        if (current && !Array.prototype.some.call(select.options, function(option) { return option.value === current; })) {
          var chosen = await api('/api/customers/' + encodeURIComponent(current));
          if (!select.isConnected || initialSequence !== Number(select.dataset.searchSequence || 0)) continue;
          select.insertAdjacentHTML('beforeend', '<option value="' + escapeHtml(current) + '">' +
            escapeHtml(chosen.company || chosen.name || ('客户 #' + current)) + '</option>');
        }
        if (current && initialSequence === Number(select.dataset.searchSequence || 0)) select.value = current;
      }
      if (current && select.dataset.inboxPicker === 'contacts') select.value = current;
    } catch (e) {
      select.innerHTML = '<option value="">加载失败，请重试</option>';
      select.dataset.hydrated = '';
    }
  }
}

function rememberInboxDraft(id, input) { var draft = inboxState.draftResponses[id] || (inboxState.draftResponses[id] = {}); draft[input.dataset.inboxField] = input.value; }
function _inboxContactEmailInput(questionId) {
  var q = inboxState.questions.find(function(item) { return String(item.id) === String(questionId); });
  var field = q && ((q.response_schema || {}).fields || []).find(function(item) { return item.fact_field === 'contact_email'; });
  var card = document.getElementById('inbox-question-' + questionId);
  if (!field || !card) return null;
  return Array.prototype.find.call(card.querySelectorAll('[data-inbox-field]'), function(input) {
    return input.dataset.inboxField === field.key;
  }) || null;
}
function updateInboxContactSaveButton(questionId) {
  var button = document.getElementById('inbox-contact-save-' + questionId);
  if (!button) return;
  var q = inboxState.questions.find(function(item) { return String(item.id) === String(questionId); });
  var input = _inboxContactEmailInput(questionId);
  var candidate = q && q.sela_contact_save && q.sela_contact_save.candidate;
  button.disabled = inboxState.contactEmailSavePendingId === String(questionId) || !(input && input.value.trim()) && !candidate;
}
function _inboxContactSaveAttempt(questionId, email, revision) {
  var key = 'trosa-inbox-contact-save-' + questionId + '-' + revision;
  var saved;
  try { saved = JSON.parse(sessionStorage.getItem(key) || '{}'); } catch (_) { saved = {}; }
  if (saved.email !== email) {
    var previousAttempt = Number(saved.attempt);
    saved = { email: email, attempt: Number.isFinite(previousAttempt) ? previousAttempt + 1 : 0 };
    sessionStorage.setItem(key, JSON.stringify(saved));
  }
  return Math.max(0, Number(saved.attempt) || 0);
}
async function saveInboxContactEmail(questionId) {
  var id = String(questionId);
  var q = inboxState.questions.find(function(item) { return String(item.id) === id; });
  if (!q || !q.sela_contact_save || inboxState.contactEmailSavePendingId) return;
  var input = _inboxContactEmailInput(id);
  var candidate = q.sela_contact_save.candidate;
  var email = String(input && input.value || (candidate && candidate.email) || '').trim();
  if (!email) { showToast('请先填写要保存的联系人邮箱。', 'warning'); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showToast('邮箱格式看起来不正确，请检查后再保存。', 'warning'); return; }
  var target = q.sela_contact_save.company || '对应的客户';
  var confirmed = await showAppConfirm({
    title: '确认保存联系人邮箱',
    message: '将 ' + email + ' 保存到“' + target + '”的联系人。这一步不会验证该邮箱，也不会提交回答、关闭 Inbox 或自动处理。',
    submitLabel: '保存联系人邮箱'
  });
  if (!confirmed) return;
  inboxState.contactEmailSavePendingId = id;
  updateInboxContactSaveButton(id);
  var button = document.getElementById('inbox-contact-save-' + id);
  if (button) button.textContent = '正在保存…';
  try {
    var attempt = _inboxContactSaveAttempt(id, email, q.revision);
    var result = await api('/api/inbox/questions/' + encodeURIComponent(id) + '/save-contact-email', {
      method: 'POST', body: JSON.stringify({
        revision: q.revision, email: email,
        idempotency_key: 'inbox-contact-' + id + '-' + q.revision + '-' + attempt,
      })
    });
    inboxState.contactEmailSaveResults[id] = result;
    await loadInbox();
    if (result.undo_token) {
      showToastAction('联系人邮箱已保存到 ' + target + '；邮箱尚未验证，Inbox 回答仍未提交。', 'success', '撤销', async function() {
        try {
          await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
          delete inboxState.contactEmailSaveResults[id];
          await loadInbox();
          showToast('已撤销联系人邮箱保存；Inbox 请求仍保持打开。', 'success');
        } catch (e) { showToast('撤销失败：' + (e.message || '请刷新后检查联系人'), 'error'); }
      });
    } else {
      showToast(result.message || '该邮箱已在此客户联系人中。', 'info');
    }
  } catch (e) {
    var error = document.querySelector('#inbox-question-' + id + ' .inbox-inline-error');
    if (error) error.textContent = e.message || '联系人邮箱未保存，请重试。';
    showToast(e.message || '联系人邮箱未保存，请重试。', 'error');
  } finally {
    inboxState.contactEmailSavePendingId = '';
    updateInboxContactSaveButton(id);
  }
}
function inboxResponseAttempt(id) { var key = 'trosa-inbox-response-attempt-' + id; var saved = Number(sessionStorage.getItem(key) || 0); return Math.max(Number(inboxState.responseAttempts[id] || 0), saved); }
function advanceInboxResponseAttempt(id) { var next = inboxResponseAttempt(id) + 1; inboxState.responseAttempts[id] = next; sessionStorage.setItem('trosa-inbox-response-attempt-' + id, String(next)); }
function openInboxQuestion(id) {
  if (window.trosaDesktop?.isDesktop) return selectDialogueThread(desktopQuestionKey(id));
  inboxState.expandedQuestionId = String(id);
  renderInboxQuestionWorkspace(inboxState.counts);
}
function closeInboxQuestion() {
  if (window.trosaDesktop?.isDesktop) showDialogueList();
  else {
    inboxState.expandedQuestionId = '';
    renderInboxQuestionWorkspace(inboxState.counts);
  }
  if (inboxState.analysisResolved) { inboxState.analysisResolved = false; loadInbox(); }
}
var _selaInboxHandoffWatchers = {};
function startSelaInboxHandoffWatch(questionId) {
  var id = String(questionId || '');
  if (!id || _selaInboxHandoffWatchers[id]) return;
  _selaInboxHandoffWatchers[id] = true;
  watchSelaInboxHandoff(id).finally(function() { delete _selaInboxHandoffWatchers[id]; });
}
async function watchSelaInboxHandoff(questionId) {
  var lastStatus = 'queued';
  for (var attempt = 0; attempt < 48; attempt++) {
    await new Promise(function(resolve) { window.setTimeout(resolve, 15000); });
    try {
      var state = await api('/api/inbox/questions/' + encodeURIComponent(questionId) + '/sela-handoff', { retryAttempts: 1, retryDelayMs: 150 });
      if (state.status !== lastStatus) {
        lastStatus = state.status;
        if (state.status === 'running') showToast('已开始自动处理，正在做公开研究或准备未发送的草稿。', 'info');
        loadInbox();
      }
      if (state.status === 'completed' || state.status === 'failed' || state.status === 'needs_review') {
        var message = state.summary || (state.status === 'completed' ? '后续研究/准备已完成。' : '未能自动完成，仍可继续人工处理。');
        showToast(escapeHtml(message), state.status === 'completed' ? 'success' : state.status === 'needs_review' ? 'warning' : 'error');
        loadInbox();
        return;
      }
    } catch (_) {}
  }
  showToast('仍在排队或处理中；最新状态保留在 Inbox 的处理记录中。', 'info');
  loadInbox();
}
async function submitInboxQuestion(id) {
  var q = inboxState.questions.find(function(x) { return String(x.id) === String(id); });
  var card = document.getElementById('inbox-question-' + id);
  if (!q || !card || inboxState.pendingQuestionId) return;
  var answer = inboxState.draftResponses[id] || {};
  card.querySelectorAll('[data-inbox-field]').forEach(function(el) { answer[el.dataset.inboxField] = el.value.trim(); });
  inboxState.draftResponses[id] = answer;
  inboxState.pendingQuestionId = id;
  card.querySelectorAll('button,input,textarea').forEach(function(el) { el.disabled = true; });
  try {
    var result = await api('/api/inbox/questions/' + encodeURIComponent(id) + '/respond', {
      method: 'POST', body: JSON.stringify({
        revision: q.revision, answer: answer,
        attachment_ids: (inboxState.uploadStates[id] || {}).attachmentIds || [],
        idempotency_key: 'inbox-' + id + '-' + q.revision + '-' + inboxResponseAttempt(id),
      })
    });
    delete inboxState.draftResponses[id];
    inboxState.questions = inboxState.questions.filter(function(x) { return String(x.id) !== String(id); });
    inboxQuestions = inboxState.questions;
    inboxState.expandedQuestionId = '';
    inboxState.pendingQuestionId = '';
    pushInboxTray({ title: q.headline || q.question || '已处理', detail: result.undo_token ? '已记录，可撤销' : '回答已保存', undoToken: result.undo_token || '' });
    renderInboxQuestionWorkspace({ all: inboxState.questions.length });
    refreshInboxBadge();
    setTimeout(loadInbox, 250);
    if (result.undo_token) {
      showToastAction('邮箱已更正并记录；可撤销本次修改。', 'success', '撤销', async function() {
        await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
        advanceInboxResponseAttempt(id);
        await loadInbox();
        showToast('已恢复旧邮箱和 Inbox 问题。', 'success');
      });
    } else {
      var handoffStatus = result.sela_handoff && String(result.sela_handoff.status || '').toLowerCase();
      showToast(result.next_system_step || '回答已保存，问题已关闭。', handoffStatus === 'needs_review' ? 'warning' : 'success');
    }
    if (result.sela_handoff && result.sela_handoff.automatic_run) {
      startSelaInboxHandoffWatch(result.sela_handoff.trosa_inbox_id || result.resolved_question_id || id);
    }
  } catch (e) {
    inboxState.pendingQuestionId = '';
    card.querySelectorAll('button,input,textarea').forEach(function(el) { el.disabled = false; });
    var error = card.querySelector('.inbox-inline-error');
    if (error) error.textContent = e && e.message ? e.message : '提交失败，草稿已保留。';
  }
}
async function uploadInboxEvidence(questionId, customerId, input) { var files = Array.from(input.files || []); if (!files.length) return; inboxState.uploadStates[questionId] = { pending: true, files: files, message: '正在上传并分析证据…', attachmentIds: (inboxState.uploadStates[questionId] || {}).attachmentIds || [] }; renderInboxQuestionWorkspace(inboxState.counts); try { var form = new FormData(); files.forEach(function(file) { form.append('files', file); }); form.append('category', 'inbox_evidence'); var response = await fetch('/api/customers/' + customerId + '/files', { method: 'POST', body: form, credentials: 'same-origin' }); var uploaded = await response.json(); if (!response.ok) throw new Error(uploaded.error || '上传失败'); var ids = (uploaded.created || []).map(function(file) { return file.id; }), analyses = []; for (var i = 0; i < ids.length; i++) { var result = await api('/api/inbox/questions/' + questionId + '/attachments/' + ids[i] + '/analyze', { method: 'POST', body: '{}' }); analyses.push(result.analysis || {}); } inboxState.analysisStates[questionId] = analyses; inboxState.uploadStates[questionId] = { attachmentIds: ids, message: '证据已分析并附上可审计引用。' }; renderInboxQuestionWorkspace(inboxState.counts); if (analyses.some(function(a) { return a && (a.status === 'supported' || a.status === 'not_supported'); })) { inboxState.analysisResolved = true; _pageDataLoadedAt = Date.now(); } } catch (e) { inboxState.uploadStates[questionId] = { files: files, error: true, attachmentIds: (inboxState.uploadStates[questionId] || {}).attachmentIds || [], message: (e && e.message) || '上传或分析失败；文件已保留，可重试。' }; renderInboxQuestionWorkspace(inboxState.counts); } }
function retryInboxEvidence(questionId, customerId) { var state = inboxState.uploadStates[questionId] || {}; if (!state.files || !state.files.length) return; uploadInboxEvidence(questionId, customerId, { files: state.files }); }

function inboxQuestionCustomerName(question) {
  var customer = question.customer || null;
  if (customer) return customer.company || customer.name || '已关联客户';
  var suggested = question.suggested_customer || null;
  if (suggested && suggested.company) return suggested.company;
  var evidence = (question.evidence || [])[0] || {};
  return evidence.identity || question.source_label || '待确认';
}

function renderInboxEvidence(question) {
  var evidence = question.evidence || [];
  if (!evidence.length) return '';
  return '<div class="inbox-question-evidence">' + evidence.map(function(entry) {
    var detail = String(entry.detail || '').trim();
    return '<div class="inbox-evidence-item">' +
      '<div class="inbox-evidence-meta">' + escapeHtml(entry.source_label || '') +
        (entry.date ? ' · ' + escapeHtml(formatDate(entry.date)) : '') + '</div>' +
      (detail ? '<p>' + escapeHtml(detail) + '</p>' : '') +
    '</div>';
  }).join('') + '</div>';
}

function renderInboxSelaContext(review) {
  if (!review) return '';
  var rows = [];
  if (review.company) rows.push('<div><span>主体</span><strong>' + escapeHtml(review.company) + '</strong></div>');
  if (review.website) rows.push('<div><span>官网</span><strong>' + escapeHtml(review.website) + '</strong></div>');
  if (review.email) rows.push('<div><span>邮箱</span><strong>' + escapeHtml(review.email) + '</strong></div>');
  return '<div class="inbox-question-sela"><span>' + escapeHtml(review.reason_label || '身份待确认') + '</span>' +
    rows.join('') +
    (review.explanation ? '<p>' + escapeHtml(review.explanation) + '</p>' : '') + '</div>';
}

function renderInboxQuestionHtml(question) {
  var key = question.key;
  var expanded = _inboxExpanded.has(key);
  var questionId = Number(question.primary_item_id);
  var name = inboxQuestionCustomerName(question);
  var customer = question.customer || null;
  var customerId = customer ? Number(customer.id || 0) : 0;
  var nameHtml = customerId
    ? '<button type="button" class="inbox-customer-link" onclick="openInboxCustomer(' + customerId + ')">' + escapeHtml(name) + '</button>'
    : escapeHtml(name);
  var kindChip = '<span class="inbox-item-type-chip inbox-type-' + escapeHtml(question.kind) + '">' +
    escapeHtml(question.kind_label || '待处理') + '</span>';
  var typeChip = '<span class="inbox-item-type-chip">' + escapeHtml(inboxQuestionTypeLabel(question)) + '</span>';
  var metaParts = [];
  if (customer) {
    if (customer.country) metaParts.push(countryDisplayName(customer.country));
    if (customer.contact_name) metaParts.push(customer.contact_name);
  } else if (question.suggested_customer && question.suggested_customer.company) {
    metaParts.push('建议：' + question.suggested_customer.company);
  }
  var meta = metaParts.length ? '<span class="inbox-item-meta">' + escapeHtml(metaParts.join(' · ')) + '</span>' : '';
  var firstEvidence = (question.evidence || [])[0] || {};
  var identitySpan = (!customer && question.kind === 'identity' && firstEvidence.identity)
    ? '<span class="inbox-item-identity">' + escapeHtml(firstEvidence.identity) + '</span>' : '';
  var options = question.options || [];
  var primaryOption = options.filter(function(option) { return option.style === 'primary'; })[0] || options[0];
  var quickAction = '';
  if (primaryOption && !expanded) {
    quickAction = '<span class="inbox-item-quick-action">' +
      '<button class="btn btn-sm' + (primaryOption.style === 'primary' ? ' btn-primary' : '') +
      '" onclick="runInboxOption(' + questionId + ',\'' + escapeHtml(primaryOption.key) + '\')">' +
      escapeHtml(primaryOption.label) + '</button></span>';
  }
  var detail = '';
  if (expanded) {
    var known = (question.known_facts || []).map(function(fact) {
      return '<li>' + escapeHtml(fact) + '</li>';
    }).join('');
    detail = '<div class="inbox-item-detail">' +
      '<div class="inbox-question-why"><span>为什么需要你</span><p>' + escapeHtml(question.why || '') + '</p></div>' +
      (question.sela_review ? renderInboxSelaContext(question.sela_review) : '') +
      (known ? '<div class="inbox-question-known"><span>系统已知</span><ul>' + known + '</ul></div>' : '') +
      renderInboxEvidence(question) +
      '<div class="inbox-actions">' + options.map(function(option) {
        var cls = 'btn btn-sm' + (option.style === 'primary' ? ' btn-primary' : (option.style === 'text' ? ' text-action' : ''));
        return '<button class="' + cls + '" onclick="runInboxOption(' + questionId + ',\'' + escapeHtml(option.key) + '\')">' +
          escapeHtml(option.label) + '</button>';
      }).join('') + '</div>' +
    '</div>';
  }
  var toggleIcon = expanded ? '▾' : '▸';
  var toggleBtn = '<button class="inbox-toggle" onclick="toggleInboxItem(\'' + escapeHtml(key) + '\')" aria-label="' +
    (expanded ? '收起' : '展开') + '">' + toggleIcon + '</button>';
  return '<article class="inbox-item inbox-question inbox-' + escapeHtml(question.kind) +
    (expanded ? ' inbox-item-expanded' : ' inbox-item-collapsed') + '">' +
    '<div class="inbox-item-row">' +
      '<span class="inbox-item-date" title="' + escapeHtml(formatDate(question.created_at)) + '">' + escapeHtml(inboxDateLabel(question.created_at)) + '</span>' +
      '<div class="inbox-item-main">' +
        '<h3 class="inbox-item-name">' + nameHtml + '</h3>' +
        '<div class="inbox-item-meta-row">' + kindChip + typeChip + meta + identitySpan + '</div>' +
      '</div>' +
      '<span class="inbox-summary-why">' + escapeHtml(question.headline || '') + '</span>' +
      quickAction + toggleBtn +
    '</div>' + detail +
    '</article>';
}

async function runInboxOption(questionId, optionKey) {
  var question = inboxQuestions.find(function(candidate) {
    return Number(candidate.primary_item_id) === Number(questionId);
  });
  if (!question) { showToast('该问题已处理，请刷新 Inbox', 'warning'); loadInbox(); return; }
  var option = (question.options || []).filter(function(candidate) { return candidate.key === optionKey; })[0] || {};
  var action = option.action || optionKey;
  if (action === 'record') {
    if (question.kind === 'identity' && optionKey === 'assign_suggested') return quickConfirmCapture(questionId);
    if (question.kind === 'reply') return recordInboxReply(questionId);
    return recordInboxCapture(questionId);
  }
  if (action === 'archive') return decideInboxQuestion(questionId, 'archive');
  if (action === 'approve' || action === 'skip') return resolveSelaAgentRequest(questionId, action === 'skip' ? 'skip' : 'approve');
  if (action === 'identity_same') return decideInboxQuestion(questionId, 'same');
  if (action === 'identity_different') return decideInboxQuestion(questionId, 'different');
  return decideInboxQuestion(questionId, action);
}

async function decideInboxQuestion(questionId, decision) {
  var question = (inboxQuestions || []).find(function(candidate) { return Number(candidate.primary_item_id) === Number(questionId); });
  if (question) {
    // 本步的 decide 分支没有 undo：提交前必须说清会发生什么、不会发生什么，并由人确认。
    var will = (question.completion_effects || []).join(' ') || '按既有规则更新这条判断。';
    var wont = (question.will_not_do || []).join(' ') || '不会自动创建客户、联系人或待办。';
    var ok = await showAppConfirm({
      title: decision === 'archive' ? '确认不处理这条信息' : '确认这一步',
      message: '会发生什么：' + will + ' ｜ 不会发生什么：' + wont + ' ｜ 这一步在本版本不可撤销。',
      submitLabel: '保存决定'
    });
    if (!ok) return;
  }
  try {
    await api('/api/inbox/' + Number(questionId) + '/decide', {
      method: 'POST',
      body: JSON.stringify({ decision: decision })
    });
    pushInboxTray({ title: (question && (question.headline || question.question)) || '已处理', detail: decision === 'archive' ? '已确认不需要处理' : '已记录你的判断' });
    showToast(decision === 'archive' ? '已确认不需要处理' : '已记录你的判断', 'success');
    loadInbox();
  } catch (e) {}
}


function parseSelaIdentityReview(item) {
  if (!item || item.item_type !== 'sela_identity_review') return null;
  var raw = String(item.content || '').trim();
  if (!raw) return null;
  try {
    var parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

function selaIdentityReasonLabel(reason) {
  var labels = {
    CUSTOMER_ALREADY_LINKED: '可能已关联现有客户',
    CUSTOMER_ALREADY_HAS_SELA_PROSPECT: '已有潜在客户',
    TROSA_REVISION_CONFLICT: '客户资料或来源有冲突',
    SOURCE_IDENTITY_CONFLICT: '来源身份与客户资料不一致',
    EXTERNAL_IDENTITY_CONFLICT: '外部身份发生冲突',
    MULTIPLE_TROSA_MATCHES: '匹配到多个客户',
    MULTIPLE_EXTERNAL_LINKS: '匹配到多个外部线索',
  };
  return labels[String(reason || '').trim()] || '需要确认客户身份';
}

function selaIdentityQualificationLabel(status) {
  var labels = {
    READY_TO_CONTACT: '资料初步通过',
    'RESEARCH MORE': '需要补充核验',
  };
  return labels[String(status || '').trim()] || '尚未判断';
}

function selaIdentityConfidenceLabel(confidence) {
  var labels = { HIGH: '高', MEDIUM: '中', LOW: '低' };
  return labels[String(confidence || '').trim().toUpperCase()] || '未提供';
}

function selaIdentityMatchLabel(matchType) {
  var labels = { DOMAIN: '官网域名一致', NAME: '名称相似', NAME_VARIANT: '名称变体' };
  return labels[String(matchType || '').trim().toUpperCase()] || '存在匹配线索';
}

function renderSelaIdentityReview(review, item) {
  var research = review.research || {};
  var agentState = research.agent_state || {};
  var match = agentState.exclusion_match || {};
  var reason = selaIdentityReasonLabel(review.reason);
  var qualification = selaIdentityQualificationLabel(research.qualification_status);
  var confidence = selaIdentityConfidenceLabel(research.confidence);
  var hygiene = String(research.site_hygiene || '').toUpperCase();
  var hygieneLabel = hygiene === 'CONCERN' ? '官网或域名需复核' : hygiene === 'CLEAN' ? '官网资料正常' : '';
  var explanation = research.research_reason || research.reason || research.qualification_reason || '已暂停自动处理，等待人工确认。';
  var action = '先核对官网、邮箱与现有客户资料；确认无误后再决定是否进入联系准备。';
  if (review.reason === 'CUSTOMER_ALREADY_LINKED') action = '沿用现有客户档案，不要新建重复客户，也不要从这条线索直接发信。';
  if (review.reason === 'CUSTOMER_ALREADY_HAS_SELA_PROSPECT') action = '沿用已有潜在客户，不要重复建立或重复联系。';
  if (hygiene === 'CONCERN') action = '先核对官网和域名关系；在身份确认前不要联系。';
  var html = '<div class="sela-review-card">' +
    '<div class="sela-review-lead"><strong>这条记录需要判断，不是待发送邮件。</strong><span>系统没有自动新建客户或发送外联。</span></div>' +
    '<div class="sela-review-statuses"><span class="sela-review-status sela-review-status-reason">' + escapeHtml(reason) + '</span><span class="sela-review-status">' + escapeHtml(qualification) + '</span><span class="sela-review-status">置信度：' + escapeHtml(confidence) + '</span>' + (hygieneLabel ? '<span class="sela-review-status sela-review-status-warning">' + escapeHtml(hygieneLabel) + '</span>' : '') + '</div>' +
    '<div class="sela-review-facts">' +
      '<div><span>官网</span>' + (review.website ? '<a href="' + escapeHtml(review.website) + '" target="_blank" rel="noopener">' + escapeHtml(String(review.website).replace(/^https?:\/\//i, '').replace(/\/$/, '')) + '</a>' : '<strong>未提供</strong>') + '</div>' +
      '<div><span>邮箱</span><strong>' + escapeHtml(review.email || '未提供') + '</strong></div>' +
      (match.canonical_name ? '<div><span>匹配记录</span><strong>' + escapeHtml(match.canonical_name) + ' · ' + escapeHtml(selaIdentityMatchLabel(match.match_type)) + '</strong></div>' : '') +
    '</div>' +
    '<div class="sela-review-explanation"><span>为什么停在这里</span><p>' + escapeHtml(explanation) + '</p></div>' +
    '<div class="sela-review-next"><span>建议处理</span><p>' + escapeHtml(action) + '</p></div>' +
    '<details class="sela-review-raw"><summary>查看原始来源数据</summary><pre>' + escapeHtml(item.content || '') + '</pre></details>' +
  '</div>';
  return html;
}

async function createInboxTaskFromPanel(button, customerId) {
  var panel = button.closest('.inbox-inline-decision');
  if (!panel) return;
  var inputs = panel.querySelectorAll('input');
  var title = (inputs[0] && inputs[0].value || '').trim();
  var dueDate = inputs[1] && inputs[1].value;
  if (!title || !dueDate) { showToast('请填写具体动作和日期', 'warning'); return; }
  button.disabled = true;
  try {
    var result = await api('/api/customers/' + customerId + '/tasks', { method: 'POST', body: JSON.stringify({ title: title, due_date: dueDate }) });
    showInboxTaskUndoToast(result.id);
    await loadInbox();
  } catch (e) {
    button.disabled = false;
  }
}

function showInboxTaskUndoToast(taskId) {
  var container = document.getElementById('toastContainer');
  var toast = document.createElement('div');
  toast.className = 'toast success toast-with-action';
  toast.innerHTML = uiIcon('check') + '<span>下一步已安排，这条信息已从 Inbox 移除</span><button type="button">撤销</button>';
  var timer = setTimeout(function() { if (toast.isConnected) toast.remove(); }, 12000);
  toast.querySelector('button').onclick = async function() {
    try {
      toast.querySelector('button').disabled = true;
      await api('/api/reminders/' + taskId, { method: 'DELETE' });
      clearTimeout(timer);
      toast.remove();
      showToast('已撤销下一步安排', 'success');
      await loadInbox();
    } catch (e) {
      toast.querySelector('button').disabled = false;
    }
  };
  container.appendChild(toast);
}

async function archiveInboxItem(key, customerId, itemType) {
  try {
    await api('/api/inbox/archive', { method: 'POST', body: JSON.stringify({ dedupe_key: key, customer_id: customerId || null, item_type: itemType }) });
    showMailReceipt('已归档');
    loadInbox();
  } catch (e) {}
}

async function resolveSelaAgentRequest(itemId, action) {
  var item = inboxItems.find(function(candidate) { return Number(candidate.id) === Number(itemId); });
  if (!item) { showToast('这条 AI 建议已经不存在了，可能刚被处理过。请刷新 Inbox 再看。', 'warning'); return; }
  var resolution = '';
  if (action === 'skip') {
    resolution = '已跳过，本轮不决策';
  } else {
    var suggestion = item.content || item.title || '';
    resolution = window.prompt('请记录对这条 AI 建议的处理结果：', suggestion) || '';
    if (!resolution.trim()) return;
  }
  try {
    await api('/api/integrations/sela/needs/' + Number(itemId) + '/resolve', {
      method: 'POST',
      body: JSON.stringify({ action: action || 'edit', resolution: resolution.trim() })
    });
    showToast('已记录到 Inbox 和客户时间线', 'success');
    loadInbox();
  } catch (e) {}
}

async function recordInboxReply(itemId) {
  var item = inboxItems.find(function(candidate) { return Number(candidate.id) === Number(itemId); });
  if (!item || !item.customer_id) { showToast('这条回复缺少客户归属，请先重新关联', 'warning'); return; }
  openCommunicationConfirm({
    source: 'inbox', inboxItemId: item.id, customerId: item.customer_id,
    customerName: item.customer_company || item.customer_name || '当前客户',
    contactId: item.contact_id || '', contactName: item.contact_name || '',
    content: item.content || '', rawContent: item.content || '', followDate: item.follow_date || '',
    direction: item.direction || 'inbound', activityType: item.activity_type || 'customer_reply',
    sourceLabel: item.source_label || 'Inbox 客户回复',
    autoAnalyze: !window.trosaDesktop?.isDesktop,
    subtitle: window.trosaDesktop?.isDesktop ? '' : 'AI 摘要与原文一并保存，请核对后确认。'
  });
}

function desktopPendingCaptureNeedsManualAssignGuard(itemId) {
  if (!window.trosaDesktop?.isDesktop) return false;
  var item = findInboxItemById(itemId);
  if (!item || !isInboxCommunicationCapture(item) || item.customer_id) return false;
  var question = findInboxQuestionByItem(itemId);
  if (!question) return true;
  var multi = Number(question.evidence_count) > 1 ||
    (Array.isArray(question.item_ids) && question.item_ids.length > 1) ||
    (Array.isArray(question.evidence) && question.evidence.length > 1);
  return !multi;
}

function recordInboxCapture(itemId) {
  var item = inboxItems.find(function(candidate) { return Number(candidate.id) === Number(itemId); });
  if (!isInboxCommunicationCapture(item)) { showToast('这条待归属沟通已不存在，请刷新 Inbox', 'warning'); return; }
  var remaining = inboxItems.filter(function(entry) { return isInboxCommunicationCapture(entry); }).length;
  openCommunicationConfirm({
    source: item.item_type === 'gmail_capture' ? 'gmail' : 'browser_extension', inboxItemId: item.id,
    desktopManualAssign: desktopPendingCaptureNeedsManualAssignGuard(item.id),
    // A capture can remain open after its identity was reliably resolved.
    // Keep that confirmed context; only genuinely unassigned captures need the picker.
    customerId: item.customer_id || '', customerName: item.customer_company || item.customer_name || '',
    contactId: item.contact_id || '', contactName: item.contact_name || '',
    content: item.capture_content || '', rawContent: item.capture_content || '', followDate: item.capture_date || item.follow_date || '',
    direction: item.capture_direction || 'unknown', activityType: item.capture_activity_type || 'follow_up',
    sourceLabel: item.capture_platform || item.capture_channel || (item.item_type === 'gmail_capture' ? 'Gmail' : '浏览器采集'),
    sourceDetail: item.capture_source_url || item.capture_identity || '',
    autoPipeline: true, queueSize: remaining,
    autoAnalyze: !window.trosaDesktop?.isDesktop,
    subtitle: window.trosaDesktop?.isDesktop ? '' : 'AI 摘要与原文一并保存，请核对归属和内容。'
  });
}

async function openInboxCustomer(customerId) {
  await openEditModal(customerId);
}

var _communicationConfirmContext = null;
var _inboxReplyOriginal = '';
var _inboxReplyAiSummary = '';

function isInboxCommunicationSource(context) {
  context = context || {};
  return !!(context.inboxItemId || ['inbox', 'gmail', 'browser_extension'].indexOf(context.source) >= 0);
}

function revealInboxReplySection(el) {
  if (!el || el.hidden || !el.scrollIntoView) return;
  requestAnimationFrame(function() { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); });
}

function setInboxReplySaveError(message) {
  var box = document.getElementById('inboxReplySaveError');
  if (!box) return;
  box.textContent = message || '';
  box.hidden = !message;
}

function autoGrowInboxReplyContent() {
  var ta = document.getElementById('inboxReplyContent');
  if (!ta) return;
  ta.style.height = ta.closest('.mail-editor') ? '0px' : 'auto';
  ta.style.height = Math.max(96, Math.min(220, ta.scrollHeight || 96)) + 'px';
}

function syncInboxReplyOriginal() {
  var ta = document.getElementById('inboxReplyContent');
  var ref = document.getElementById('inboxReplyOriginalRef');
  var origText = document.getElementById('inboxReplyOriginalText');
  var state = document.getElementById('inboxReplyContentState');
  var text = ta ? ta.value : '';
  var original = _inboxReplyOriginal || '';
  var changed = !!original && text.trim() !== original.trim();
  if (ref) ref.hidden = !changed;
  if (origText && changed) origText.textContent = original;
  if (state && window.trosaDesktop?.isDesktop && isInboxCommunicationSource(_communicationConfirmContext)) {
    state.textContent = !changed ? '原话' : _inboxReplyAiSummary && text.trim() === _inboxReplyAiSummary.trim() ? 'AI 摘要' : '已编辑';
  } else if (state) {
    if (!changed) state.textContent = original ? '原话 · 可直接修改' : '';
    else if (_inboxReplyAiSummary && text.trim() === _inboxReplyAiSummary.trim()) state.textContent = 'AI 摘要 · 可修改';
    else state.textContent = '已改写 · 原话可核对';
  }
  var adopt = document.querySelector('#inboxReplyAnalysis [data-ai-action="summary"]');
  if (adopt) adopt.textContent = (_inboxReplyAiSummary && text.trim() === _inboxReplyAiSummary.trim()) ? '已采用' : '采用摘要';
}

function syncCommunicationConfirmCustomerLink() {
  var context = _communicationConfirmContext || {};
  var link = document.getElementById('communicationConfirmCustomerLink');
  var hidden = document.getElementById('inboxReplyCustomer');
  var id = context.customerId || (hidden && hidden.value) || '';
  var inbox = isInboxCommunicationSource(context);
  if (link) link.hidden = !(id && inbox);
  if (id) {
    var noMatch = document.querySelector('#inboxReplyAnalysis .quick-analysis-no-match');
    if (noMatch) noMatch.remove();
  }
  if (!context.customerId) {
    var label = document.getElementById('communicationConfirmContextCustomer');
    if (label && inbox) {
      var state = _customerPickerRegistry.inboxReplyCustomerPicker;
      var customer = id && state && state.customers.find(function(c) { return String(c.id) === String(id); });
      label.textContent = customer ? customerPickerLabel(customer) : '待选择';
    }
  }
  updateInboxReplySaveLabel();
}

function openCommunicationConfirmCustomer() {
  var context = _communicationConfirmContext || {};
  var id = context.customerId || (document.getElementById('inboxReplyCustomer') || {}).value;
  if (!id) return;
  if (typeof openEditModal === 'function') openEditModal(Number(id));
}

// Reuse modal focus trapping, dirty-state protection and the customer stack.
function fitInboxEditor() {
  var overlay = document.getElementById('inboxReplyModal');
  if (!overlay?.classList.contains('mail-editor')) return;
  var rect = document.getElementById('dialogueThreadPane').getBoundingClientRect();
  overlay.classList.toggle('in-pane', rect.width > 340 && rect.height > 300);
  for (var key of ['top', 'left', 'width', 'height']) overlay.style.setProperty('--mail-' + key, rect[key] + 'px');
}
var mailEditorObserver;
async function openCommunicationConfirm(options) {
  var context = Object.assign({ source: 'manual', direction: 'unknown', activityType: 'follow_up' }, options || {});
  _communicationConfirmContext = context;
  var freshSaveButton = document.getElementById('saveInboxReplyButton');
  if (freshSaveButton) {
    freshSaveButton.disabled = false;
    freshSaveButton.removeAttribute('aria-busy');
  }
  var desktop = !!window.trosaDesktop?.isDesktop;
  var inboxSource = isInboxCommunicationSource(context);
  var modal = document.querySelector('#inboxReplyModal .modal');
  if (modal) modal.classList.toggle('is-inbox-mail', inboxSource);
  var mail = desktop && inboxSource && currentPage === 'dialogue' && !!document.querySelector('#dialogueThreadPane .inbox-letter');
  var overlay = document.getElementById('inboxReplyModal');
  overlay.classList.toggle('mail-editor', mail);
  overlay.classList.remove('in-pane');
  if (mail) {
    if (!mailEditorObserver) {
      mailEditorObserver = new ResizeObserver(fitInboxEditor);
      mailEditorObserver.observe(document.getElementById('dialogueThreadPane'));
      window.addEventListener('resize', fitInboxEditor);
    }
    fitInboxEditor();
  }
  clearInboxReplyAnalysis();
  overlay.querySelector('.auto-direction-row details').open = false;
  var knownCustomer = document.getElementById('communicationConfirmKnownCustomer');
  var knownCustomerName = document.getElementById('communicationConfirmKnownCustomerName');
  var pickerWrap = document.getElementById('communicationConfirmCustomerPicker');
  var contextPanel = document.getElementById('communicationConfirmContext');
  var contextCustomer = document.getElementById('communicationConfirmContextCustomer');
  var contextContact = document.getElementById('communicationConfirmContextContact');
  var contextSource = document.getElementById('communicationConfirmContextSource');
  var contextDate = document.getElementById('communicationConfirmContextDate');
  var rawDetails = document.getElementById('inboxReplyRawSource');
  var rawText = document.getElementById('inboxReplyRawSourceText');
  var title = document.getElementById('communicationConfirmTitle');
  var subtitle = document.getElementById('communicationConfirmSubtitle');
  var contentLabel = document.getElementById('communicationConfirmContentLabel');
  if (title) title.textContent = context.source === 'today' ? '完成并记录' : inboxSource ? '记录来信' : '记录';
  if (subtitle) {
    subtitle.textContent = context.subtitle || '';
    subtitle.hidden = !context.subtitle;
  }
  if (contentLabel) contentLabel.innerHTML = (inboxSource ? '记录内容' : '沟通内容') + ' <span class="required" aria-hidden="true">*</span><span class="sr-only">必填</span>';
  document.getElementById('inboxReplyContent').value = context.content || '';
  _inboxReplyOriginal = context.rawContent || context.content || '';
  _inboxReplyRawContent = context.rawContent || context.content || '';
  _inboxReplyAiSummary = '';
  _inboxReplyAnalysis = null;
  document.getElementById('inboxReplyAnalysis').hidden = true;
  var directionSelect = document.getElementById('inboxReplyDirectionOverride');
  if (directionSelect) {
    directionSelect.value = ['outbound', 'inbound', 'two_way'].indexOf(context.direction) >= 0 ? context.direction : 'auto';
  }
  document.getElementById('inboxReplyDate').value = context.followDate || localDateString();
  document.getElementById('inboxReplyReport').checked = false;
  resetInboxReplyNextStep(true);
  if (rawDetails && rawText) {
    var hasRaw = !!context.rawContent && !desktop && context.rawContent !== context.content;
    rawDetails.hidden = !hasRaw;
    rawDetails.open = !!(desktop && hasRaw);
    rawText.textContent = context.rawContent || '';
  }
  var hasContext = context.source !== 'manual' || context.inboxItemId || context.contactId || context.sourceLabel || context.followDate;
  if (contextPanel) contextPanel.hidden = !hasContext;
  if (hasContext) {
    if (contextCustomer) contextCustomer.textContent = context.customerName || (context.customerId ? '当前客户' : '待选择');
    if (contextContact) contextContact.textContent = context.contactName || '未关联';
    // 联系人没有就不占位；日期在下面的“沟通日期”里可直接改，这里不再重复一份。
    var contactCell = contextContact && contextContact.parentElement;
    if (contactCell) contactCell.hidden = !context.contactName;
    var dateCell = contextDate && contextDate.parentElement;
    if (dateCell) dateCell.hidden = true;
    if (contextSource) contextSource.textContent = [context.sourceLabel || context.source || '手动记录', context.sourceDetail || ''].filter(Boolean).join(' · ');
    if (mail && contextSource && context.contactName && contextSource.textContent.endsWith(' · ' + context.contactName)) {
      contextSource.textContent = contextSource.textContent.slice(0, -(3 + context.contactName.length));
    }
    if (contextDate) contextDate.textContent = context.followDate ? formatChineseDate(context.followDate) : '未记录';
  }
  if (context.customerId) {
    // 上方的上下文摘要已经写了客户名，就不再重复一行。
    if (knownCustomer) knownCustomer.hidden = !!hasContext;
    if (knownCustomerName) knownCustomerName.textContent = context.customerName || '当前客户';
    if (pickerWrap) pickerWrap.hidden = true;
    document.getElementById('inboxReplyCustomer').value = context.customerId;
  } else {
    if (knownCustomer) knownCustomer.hidden = true;
    if (pickerWrap) pickerWrap.hidden = false;
    document.getElementById('inboxReplyCustomer').value = '';
    try {
      var data = await api('/api/customers?view=all&sort=updated_at&order=desc');
      if (context !== _communicationConfirmContext) return;
      if (mail && (currentPage !== 'dialogue' || Number(desktopSelectedQuestion()?.primary_item_id) !== Number(context.inboxItemId) || (desktopInboxNarrow() && dialogueMobileView === 'list'))) return;
      initializeCustomerPicker('inboxReplyCustomerPicker', data.customers || []);
      if (!desktop && context.inboxItemId) {
        var match = _captureMatches[Number(context.inboxItemId)];
        var suggested = match && (data.customers || []).find(function(c) { return Number(c.id) === Number(match.customer_id); });
        if (suggested) chooseInboxReplyCandidate(suggested.id);
      }
    } catch (e) { showToast('客户列表加载失败，请重试', 'warning'); return; }
  }
  setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '');
  setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', '');
  setInboxReplySaveError('');
  updateInboxReplyReportHint();
  var note = document.getElementById('inboxReplyModalNote');
  if (note) note.textContent = mail ? '仅记录，不发邮件' : inboxSource ? '只记时间线，不发信' : '';
  syncCommunicationConfirmCustomerLink();
  syncInboxReplyOriginal();
  updateInboxReplyDirectionPreview();
  updateInboxReplySaveLabel();
  if (_communicationConfirmContext !== context) return;
  openModal('inboxReplyModal');
  overlay.querySelector('.modal-body').scrollTop = 0;
  requestAnimationFrame(autoGrowInboxReplyContent);
  setTimeout(function() {
    var ta = document.getElementById('inboxReplyContent');
    if (!ta) return;
    if (_communicationConfirmContext !== context) return;
    if (mail && !context.customerId) {
      document.getElementById('inboxReplyCustomerSearch').focus();
      return;
    }
    ta.focus();
    ta.setSelectionRange(0, 0);
    ta.scrollTop = 0;
  }, 0);
  if (context.autoAnalyze && context.content) analyzeInboxReply(true, { autoFillSummary: true });
}

function openInboxReplyModal() {
  return openCommunicationConfirm({ source: 'manual', direction: 'inbound', activityType: 'customer_reply' });
}

function inboxReplyDirectionValue() {
  var select = document.getElementById('inboxReplyDirectionOverride');
  return select && select.value ? select.value : 'auto';
}

// The direction that will actually be saved: an explicit manual choice wins,
// then the AI/speaker result, then the context the dialog opened with, and
// finally the local text rules. Mirrors resolvedCommunicationDirection().
function resolvedInboxReplyDirection() {
  var override = inboxReplyDirectionValue();
  if (override !== 'auto') return override;
  var analysis = _inboxReplyAnalysis || {};
  if (['outbound', 'inbound', 'two_way'].indexOf(analysis.direction) >= 0) return analysis.direction;
  var context = _communicationConfirmContext || {};
  if (['outbound', 'inbound', 'two_way'].indexOf(context.direction) >= 0) return context.direction;
  var textarea = document.getElementById('inboxReplyContent');
  return inferCommunicationDirectionFromText(textarea ? textarea.value : '');
}

function updateInboxReplyDirectionPreview() {
  var hint = document.getElementById('inboxReplyDirectionHint');
  if (!hint) return;
  var override = inboxReplyDirectionValue();
  var direction = resolvedInboxReplyDirection();
  if (hint.closest('.mail-editor')) {
    hint.textContent = '';
    hint.nextElementSibling.querySelector('summary').textContent = ({ inbound:'来信', outbound:'发出', two_way:'双向' })[direction] || '方向';
  } else if (window.trosaDesktop?.isDesktop) {
    hint.nextElementSibling.querySelector('summary').textContent = '方向';
    hint.textContent = direction === 'unknown' ? '' : communicationDirectionLabel(direction);
  }
  else if (override !== 'auto') hint.textContent = '手动指定：' + communicationDirectionLabel(override);
  else if (direction !== 'unknown') hint.textContent = '系统识别：' + communicationDirectionLabel(direction);
  else hint.textContent = window.trosaDesktop?.isDesktop ? '' : '沟通方向会在 AI 整理后自动判断';
}

function clearInboxReplyAnalysis() {
  clearTimeout(_inboxReplyAnalysisTimer);
  _inboxReplyAnalysisToken++;
  _inboxReplyAnalysis = null;
  var panel = document.getElementById('inboxReplyAnalysis');
  if (panel) panel.hidden = true;
  var button = document.querySelector('#inboxReplyModal .inbox-ai-action');
  if (button) { button.disabled = false; button.textContent = 'AI 整理'; button.removeAttribute('aria-busy'); }
  setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '');
  updateInboxReplyDirectionPreview();
}

function onInboxReplyContentInput() {
  clearInboxReplyAnalysis();
  syncInboxReplyOriginal();
  updateInboxReplyDirectionPreview();
  autoGrowInboxReplyContent();
}

function restoreInboxReplyOriginal() {
  var ta = document.getElementById('inboxReplyContent');
  if (!ta) return;
  ta.value = _inboxReplyOriginal || '';
  _inboxReplyAiSummary = '';
  clearInboxReplyAnalysis();
  syncInboxReplyOriginal();
  updateInboxReplyDirectionPreview();
  autoGrowInboxReplyContent();
  ta.focus();
}

function applyInboxReplyAnalysis(field) {
  var analysis = _inboxReplyAnalysis || {};
  if (field === 'summary') {
    var summary = String(analysis.summary || '').trim();
    if (!summary) return;
    var ta = document.getElementById('inboxReplyContent');
    ta.value = summary;
    _inboxReplyAiSummary = summary;
    setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '');
    syncInboxReplyOriginal();
    updateInboxReplyDirectionPreview();
    autoGrowInboxReplyContent();
    ta.focus();
  } else if (field === 'next') {
    applyInboxReplyNextSuggestion();
  }
}

function extractInboxReplyImage(input) {
  var file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) { showToast('图片请控制在 8MB 以内', 'warning'); input.value = ''; return; }
  var panel = document.getElementById('inboxReplyAnalysis');
  panel.hidden = false;
  panel.innerHTML = '<div class="quick-analysis-loading">' + waitHtml('正在识别截图文字…', 'block') + '</div>';
  var reader = new FileReader();
  reader.onload = async function() {
    try {
      var result = await api('/api/inbox/extract-image', { method: 'POST', body: JSON.stringify({ image: reader.result }) });
      var textarea = document.getElementById('inboxReplyContent');
      textarea.value = result.text || '';
      showToast('截图文字已识别，请核对原文', 'success');
      analyzeInboxReply(false);
    } catch(e) {
      panel.innerHTML = '<div class="quick-analysis-error">截图识别暂不可用：' + escapeHtml(e.message || '请检查视觉模型配置') + '</div>';
    } finally {
      input.value = '';
    }
  };
  reader.readAsDataURL(file);
}

async function analyzeInboxReply(force, options) {
  var autoOptions = options || {};
  clearTimeout(_inboxReplyAnalysisTimer);
  var desktop = !!window.trosaDesktop?.isDesktop;
  var content = document.getElementById('inboxReplyContent').value.trim();
  if (!content) { if (force) showToast('请先粘贴客户回复', 'warning'); return; }
  var panel = document.getElementById('inboxReplyAnalysis');
  var token = ++_inboxReplyAnalysisToken;
  var button = document.querySelector('#inboxReplyModal .inbox-ai-action');
  panel.hidden = false;
  if (button) { button.disabled = true; button.textContent = '整理中…'; button.setAttribute('aria-busy', 'true'); }
  panel.innerHTML = '<div class="quick-analysis-loading">' + waitHtml('AI 正在整理这封来信…', 'block') + '</div>';
  revealInboxReplySection(panel);
  try {
    var context = _communicationConfirmContext || {};
    var directionOverride = inboxReplyDirectionValue();
    var requestedDirection = directionOverride !== 'auto' ? directionOverride
      : (['outbound', 'inbound', 'two_way'].indexOf(context.direction) >= 0 ? context.direction : 'auto');
    var result = await api('/api/inbox/analyze-reply', { method: 'POST', body: JSON.stringify({
      content: content, direction: requestedDirection, customer_id: context.customerId || ''
    }) });
    if (token !== _inboxReplyAnalysisToken) return;
    _inboxReplyAnalysis = result.analysis || null;
    renderInboxReplyAnalysis(result);
    var candidates = result.candidates || [];
    if (!desktop && candidates.length && candidates[0].score >= 70 && !context.customerId && !document.getElementById('inboxReplyCustomer').value) {
      chooseInboxReplyCandidate(candidates[0].id);
    }
    var analysis = result.analysis || {};
    if (analysis.message_date && /^\d{4}-\d{2}-\d{2}$/.test(analysis.message_date) && !document.getElementById('inboxReplyDate').value) {
      document.getElementById('inboxReplyDate').value = analysis.message_date;
      updateInboxReplyReportHint();
    }
    var summary = String(analysis.summary || '').trim();
    var textarea = document.getElementById('inboxReplyContent');
    if (!desktop && autoOptions.autoFillSummary && summary && textarea.value.trim() === _inboxReplyRawContent.trim()) {
      textarea.value = summary;
      _inboxReplyRawContent = context.rawContent || _inboxReplyRawContent;
    }
    updateInboxReplyDirectionPreview();
    if (desktop) syncInboxReplyOriginal();
  } catch(e) {
    if (token !== _inboxReplyAnalysisToken) return;
    panel.innerHTML = '<div class="quick-analysis-error">AI 整理暂不可用，原话已保留，可直接记录。</div>';
  } finally {
    if (token === _inboxReplyAnalysisToken && button) {
      button.disabled = false;
      button.textContent = 'AI 整理';
      button.removeAttribute('aria-busy');
    }
  }
}

function renderInboxReplyAnalysis(result) {
  var panel = document.getElementById('inboxReplyAnalysis');
  var analysis = result.analysis || {};
  var desktop = !!window.trosaDesktop?.isDesktop;
  var facts = communicationAnalysisFacts(analysis).slice(0, 12);
  var candidates = (_communicationConfirmContext && _communicationConfirmContext.customerId) ? [] : (result.candidates || []);
  var hasKnownCustomer = !!((_communicationConfirmContext && _communicationConfirmContext.customerId) ||
    (document.getElementById('inboxReplyCustomer') || {}).value);
  var html = '<div class="quick-analysis-head"><strong>AI 整理</strong>' + communicationIntentBadgeHtml(analysis.intent) + '</div>';
  html += '<p>' + escapeHtml(analysis.summary || '已读取原文') + '</p>';
  if (facts.length) {
    var factList = '<div class="quick-analysis-facts">' + facts.map(function(f) { return '<span>' + escapeHtml(f) + '</span>'; }).join('') + '</div>';
    html += panel.closest('.mail-editor') ? '<details class="mail-facts"><summary>要点 · ' + facts.length + '</summary>' + factList + '</details>' : factList;
  }
  if (desktop) {
    var actions = '';
    if (analysis.summary) actions += '<button type="button" class="text-action" data-ai-action="summary" onclick="applyInboxReplyAnalysis(\'summary\')">采用摘要</button>';
    if (analysis.suggested_next_action) actions += '<button type="button" class="text-action" data-ai-action="next" onclick="applyInboxReplyAnalysis(\'next\')">填入下一步</button>';
    if (analysis.suggested_next_action) html += '<div class="quick-analysis-next"><small>建议下一步</small><p>' + escapeHtml(analysis.suggested_next_action) + '</p></div>';
    if (actions) html += '<div class="quick-analysis-actions">' + actions + '</div>';
  } else {
    var nextSection = document.getElementById('communicationConfirmNext');
    if (analysis.suggested_next_action && nextSection && !nextSection.hidden) {
      html += '<div class="quick-analysis-next"><small>建议下一步</small><p>' + escapeHtml(analysis.suggested_next_action) + '</p>' +
        '<button type="button" class="text-action" onclick="applyInboxReplyNextSuggestion()">填入下一步</button></div>';
    }
  }
  if (candidates.length) {
    html += '<div class="quick-analysis-matches"><small>可能对应</small>' + candidates.map(function(c) {
      return '<button type="button" onclick="chooseInboxReplyCandidate(' + c.id + ')"><strong>' + escapeHtml(c.company || c.name) + '</strong><span>' + escapeHtml([c.contact_name, c.country, c.reason].filter(Boolean).join(' · ')) + '</span><em>' + c.score + '%</em></button>';
    }).join('') + '</div>';
  } else if (!hasKnownCustomer) html += '<div class="quick-analysis-no-match">未匹配到客户</div>';
  panel.innerHTML = html;
  if (desktop) syncInboxReplyOriginal();
  revealInboxReplySection(panel);
}

var _communicationAnalyses = {};

// 面板标签：事实、客户顾虑、待答复问题合在一起显示，顾虑和问题带前缀好区分。
function communicationAnalysisFacts(analysis) {
  var tag = function(prefix) { return function(item) { return prefix + item; }; };
  return (analysis.key_facts || [])
    .concat((analysis.concerns || []).map(tag('顾虑：')))
    .concat((analysis.needs || []).map(tag('待答复：')))
    .filter(Boolean);
}

// 只有 AI 真的看出客户倾向时才露出标签；“未知/中性”对业务员没有信息量。
function communicationIntentBadgeHtml(intent) {
  var value = String(intent || '').trim();
  if (value !== '积极' && value !== '消极' && value !== '谨慎') return '';
  return '<span title="AI 根据客户是否明确要买、有顾虑或拒绝判断">客户倾向：' + escapeHtml(value) + '</span>';
}

function selectedCommunicationDirection(context) {
  var select = document.getElementById(context === 'complete' ? 'completeDirectionOverride' : 'followHistoryDirectionOverride');
  return select ? select.value : 'auto';
}

function communicationDirectionLabel(direction) {
  return { auto: '自动识别', outbound: '我发给客户', inbound: '客户发给我', two_way: '双方沟通', unknown: '方向不明确' }[direction] || '方向不明确';
}

function communicationDirectionClass(direction) {
  return { outbound: 'is-outbound', inbound: 'is-inbound', two_way: 'is-two-way', unknown: 'is-unknown' }[direction] || 'is-unknown';
}

function attentionStateMessage(attention) {
  if (!attention || attention.state === 'planned') return '';
  var labels = {
    waiting_reply: '等待客户回复', no_response: '日常跟进后仍未回复',
    no_near_term_need: '近期无需求', monitoring: '暂时观察',
    no_next_plan: '最近还没有下一步计划', custom: '按实际情况观察',
    not_investing_now: '当前不投入'
  };
  return '系统已判断为“' + (labels[attention.state] || '暂时观察') + '”' +
    (attention.review_date ? '，' + formatChineseDate(attention.review_date) + '再复查' : '');
}

function normalizeSpeakerName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9\u00c0-\u024f\u4e00-\u9fff]+/g, '');
}

// Ordinary body words that end in a colon on their own line ("update:").
// Counting them as a transcript speaker flips the inferred direction, so the
// client must reject them exactly like the server does.
var SPEAKER_LABEL_STOPWORDS = ['update', 'updates', 're', 'fwd', 'fw', 'subject', 'from', 'to', 'cc', 'bcc', 'date', 'sent', 'time', 'reply', 'regards', 'thanks', 'thank', 'note', 'notes', 'ps', 'pss', 'summary', 'status', 'hi', 'hello', 'dear', 'message', 'content', 'body', 'attachment', 'attachments', 'important', 'urgent', 'reminder', 'action', 'attention', 'fyi', 'info', 'details', 'question', 'answer', 'transcript', 'caption', 'description', 'title', 'label', 'name', 'email', 'phone', 'address', 'company', 'customer', 'buyer', 'seller', 'order', 'quote', 'quotation', 'invoice', 'payment', 'price', 'shipping', 'delivery', 'tracking', 'meeting', 'call', 'todo', 'task', 'agenda', 'minutes', 'intro', 'introduction', 'background', 'context', 'goal', 'next', 'previous', 'current', 'new', 'old', 'draft', 'pricing', 'moq', 'spec', 'specs'];

function looksLikeSpeakerLabel(label) {
  var text = String(label || '').trim();
  if (!text) return false;
  if (SPEAKER_LABEL_STOPWORDS.indexOf(normalizeSpeakerName(text)) >= 0) return false;
  if (/[\u4e00-\u9fff]/.test(text)) return true;          // CJK names carry no case
  if (/[^0-9A-Za-z\u00c0-\u024f]/.test(text)) return true; // dots, underscores, multi-word
  return /[A-Z\u00c0-\u00de]/.test(text);                  // capitalised names
}

function communicationContextData(context) {
  if (context === 'complete') {
    var modal = document.getElementById('completeModal');
    return {
      customer_id: modal ? modal.dataset.customerId || '' : '',
      customer_name: (document.getElementById('completeCustomerName') || {}).textContent || ''
    };
  }
  return {
    customer_id: (document.getElementById('editCustomerId') || {}).value || '',
    customer_name: [(document.getElementById('editName') || {}).value, (document.getElementById('editCompany') || {}).value].filter(Boolean).join(' / ')
  };
}

// Communication records state what happened; they never show the mail itself.
// Anything that reads like a pasted/captured message (header block, RFC date
// stamp, confidentiality footer, quoted thread, long Latin body with an address)
// is replaced by a one-line fact. The source text stays in the audit payload.
function looksLikeRawMessageText(content) {
  var text = String(content || '').trim();
  if (!text) return false;
  if (/^(?:客户通过 Gmail 回复|外联邮件退信)/.test(text)) return true;
  if (/^[A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{1,2}:\d{2}/.test(text)) return true;
  if (/(?:^|\n)\s*(?:subject|from|主题|发件人)\s*[:：]\s*\S/i.test(text) && /(?:^|\n)\s*(?:to|sent|date|收件人|发送时间|消息 ID)\s*[:：]/i.test(text)) return true;
  if (/notice of confidentiality|sent from my |wrote\s*:|原始邮件|-{3,}\s*(?:original|forwarded) message/i.test(text)) return true;
  var cjk = (text.match(/[一-鿿]/g) || []).length;
  return text.length > 160 && cjk < text.length * 0.1 && /[\w.+-]+@[\w-]+\.[\w.-]+/.test(text);
}

function communicationDisplayText(content, activityType, direction) {
  var text = String(content || '').trim();
  if (!looksLikeRawMessageText(text)) return text;
  var subjectMatch = text.match(/(?:^|\n)\s*(?:主题|subject)\s*[:：]\s*([^\n]{1,80})/i);
  var subject = subjectMatch ? subjectMatch[1].trim().replace(/^(?:re|回复)\s*[:：]\s*/i, '') : '';
  var label = /^外联邮件退信/.test(text) || activityType === 'outreach_bounced' ? '外联邮件退信'
    : direction === 'outbound' ? '我方发出邮件'
    : '客户回复了邮件';
  return label + (subject ? '：' + subject : '');
}

function inferCommunicationDirectionFromText(content) {
  var userName = currentUser && (currentUser.name || currentUser.label || currentUser.id);
  var userKey = normalizeSpeakerName(userName);
  var ours = false;
  var theirs = false;
  var pattern = /^\s*(?:\[[^\]\n]{1,100}\]\s*)?([^:\n]{1,60}?)\s*:\s+/gm;
  var match;
  while ((match = pattern.exec(String(content || ''))) !== null) {
    var speaker = normalizeSpeakerName(match[1]);
    if (!speaker) continue;
    if (userKey && (speaker === userKey || speaker.endsWith(userKey) || userKey.endsWith(speaker))) ours = true;
    else if (looksLikeSpeakerLabel(match[1])) theirs = true;
  }
  if (ours && theirs) return 'two_way';
  if (ours) return 'outbound';
  if (theirs) return 'inbound';

  var text = String(content || '').replace(/\s+/g, ' ').trim();
  var inboundPatterns = [
    /(?<!向)(?<!给)(?<!问)(?<!询)(?<!进)(?<!系)(?<!醒)(?<!复)(?:客户|买家|对方|联系人)[^。；;\n]{0,28}(?:回复|表示|确认|询问|问道|要求|希望|发送|提供|同意|拒绝|反馈|告知|提出|需要|接受)/i,
    /(?:收到|等待|暂无|暂未|没有|未有)(?:客户|买家|对方)[^。；;\n]{0,10}(?:回复|反馈|确认)/i
  ];
  var outboundPatterns = [
    /(?:我方|我们|本人|销售)[^。；;\n]{0,28}(?:回复|表示|确认|询问|问|提供|发送|报价|建议|告知|提醒|跟进|联系)/i,
    /(?:向|给)(?:客户|买家|对方|联系人)[^。；;\n]{0,28}(?:回复|确认|询问|提供|发送|报价|建议|告知|提醒)/i,
    /(?:询问|问|回复|提醒|跟进|联系)(?:了)?(?:客户|买家|对方|联系人)/i,
    /(?:二次|再次|继续)?(?:开发|跟进)(?:客户|需求)?/i,
    /(?:^|[。；;，,])(?:已|再次|继续)?(?:提供|发送|解释|介绍|询问|告知|提醒|跟进|报价|确认)(?:了)?/i,
    // Seller-only English phrasing (our side offering, thanking for an inquiry
    // or sending documents), mirroring the server-side rules.
    /please find (?:the|our|attached|below)/i,
    /thank you for your (?:interest|inquiry|enquiry|patience|understanding)/i,
    /would you (?:be interested|like us to|like a)/i
  ];
  var inbound = inboundPatterns.some(function(pattern) { return pattern.test(text); });
  var outbound = outboundPatterns.some(function(pattern) { return pattern.test(text); });
  if (inbound && outbound) return 'two_way';
  if (outbound) return 'outbound';
  if (inbound) return 'inbound';
  return 'unknown';
}

function resolvedCommunicationDirection(context) {
  var override = selectedCommunicationDirection(context);
  if (override !== 'auto') return override;
  var analysis = _communicationAnalyses[context] || {};
  if (['outbound', 'inbound', 'two_way'].indexOf(analysis.direction) >= 0) return analysis.direction;
  var input = document.getElementById(context === 'complete' ? 'completeResult' : 'followHistoryContent');
  return inferCommunicationDirectionFromText(input ? (input.isContentEditable ? richTextPlain(input) : input.value) : '');
}

function updateAutoDirectionPreview(context) {
  if (context === 'history') {
    var historyContent = document.getElementById('followHistoryContent');
  }
  var override = selectedCommunicationDirection(context);
  var direction = override === 'auto' ? resolvedCommunicationDirection(context) : override;
  var hint = document.getElementById(context === 'complete' ? 'completeDirectionHint' : 'historyDirectionHint');
  if (!hint) return;
  if (context === 'complete') {
    // 完成跟进弹窗里方向只在 AI 给出结果后才需要说明，结果之前保持安静。
    var row = document.getElementById('completeDirectionRow');
    var known = direction !== 'unknown';
    hint.textContent = known ? (override === 'auto' ? '系统识别：' : '手动指定：') + communicationDirectionLabel(direction) : '';
    hint.hidden = !known;
    if (row) row.hidden = !known;
    return;
  }
  hint.textContent = direction === 'unknown'
    ? '沟通方向会在 AI 整理后自动判断'
    : (override === 'auto' ? '系统识别：' : '手动指定：') + communicationDirectionLabel(direction);
}

async function analyzeCommunication(context) {
  var isComplete = context === 'complete';
  var contentId = isComplete ? 'completeResult' : 'followHistoryContent';
  var panelId = isComplete ? 'completeAnalysis' : 'followHistoryAnalysis';
  var contentEl = document.getElementById(contentId);
  var panel = document.getElementById(panelId);
  var button = document.querySelector('button[onclick="analyzeCommunication(\'' + context + '\')"]');
  var content = contentEl ? (contentEl.isContentEditable ? richTextPlain(contentEl) : contentEl.value.trim()) : '';
  var direction = selectedCommunicationDirection(context);
  if (!content) { showToast('请先粘贴或输入沟通内容', 'warning'); if (contentEl) contentEl.focus(); return; }
  if (!panel) return;
  if (button) { button.disabled = true; button.textContent = isComplete ? '整理中…' : 'AI 正在整理…'; button.setAttribute('aria-busy', 'true'); }
  if (isComplete) _completeAnalyzeBusy = true;
  panel.hidden = false;
  panel.innerHTML = '<div class="quick-analysis-loading">AI 正在后台整理沟通内容，你可以继续填写其他内容…</div>';
  // 整理结果写到共享槽位并渲染进当前表单，必须在响应回来时确认还是同一个
  // 上下文：客户工作区用 scope 校验，记录沟通弹窗用 fillToken 校验。
  var workspaceScope = context === 'history' ? beginCustomerScope() : null;
  var completeFillToken = _completeModalFillToken;
  try {
    var customerContext = communicationContextData(context);
    var result = await api('/api/inbox/analyze-reply', { method: 'POST', body: JSON.stringify({
      content: content,
      direction: direction,
      customer_id: customerContext.customer_id,
      customer_name: customerContext.customer_name
    }) });
    var contextChanged = workspaceScope ? !liveCustomerCache(workspaceScope) : completeFillToken !== _completeModalFillToken;
    if (contextChanged) return;
    var analysis = result.analysis || {};
    _communicationAnalyses[context] = analysis;
    var resolvedDirection = analysis.direction || resolvedCommunicationDirection(context);
    updateAutoDirectionPreview(context);
    var facts = communicationAnalysisFacts(analysis);
    panel.innerHTML = '<div class="quick-analysis-head"><strong>AI 整理草稿 · ' + escapeHtml(communicationDirectionLabel(resolvedDirection)) + '</strong>' + communicationIntentBadgeHtml(analysis.intent) + '</div>' +
      '<p>' + escapeHtml(analysis.summary || '已读取原文') + '</p>' +
      (facts.length ? '<div class="quick-analysis-facts">' + facts.map(function(item) { return '<span>' + escapeHtml(item) + '</span>'; }).join('') + '</div>' : '') +
      (analysis.suggested_next_action ? '<div class="quick-analysis-next"><small>建议下一步</small><p>' + escapeHtml(analysis.suggested_next_action) + '</p></div>' : '') +
      '<div class="quick-analysis-actions"><button type="button" class="text-action" onclick="applyCommunicationAnalysis(\'' + context + '\',\'summary\')">采用摘要</button>' +
      (analysis.suggested_next_action ? '<button type="button" class="text-action" onclick="applyCommunicationAnalysis(\'' + context + '\',\'next\')">填入下一步</button>' : '') + '</div>' +
      (isComplete ? completeDirectionRowHtml() : '');
    if (isComplete) updateAutoDirectionPreview(context);
  } catch (e) {
    panel.innerHTML = '<div class="quick-analysis-error">AI 暂时无法整理，原文已保留，可以继续手动保存。</div>';
  } finally {
    if (isComplete) {
      _completeAnalyzeBusy = false;
      syncCompleteAiButton();
    } else if (button) {
      button.disabled = false; button.textContent = 'AI 帮我整理'; button.removeAttribute('aria-busy');
    }
  }
}

function applyCommunicationAnalysis(context, field) {
  var analysis = _communicationAnalyses[context] || {};
  var isComplete = context === 'complete';
  if (field === 'summary') {
    var target = document.getElementById(isComplete ? 'completeResult' : 'followHistoryContent');
    if (target) {
      if (target.isContentEditable) setRichText(target, analysis.summary || '', false);
      else target.value = analysis.summary || '';
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.focus();
    }
    showToast('摘要已填入记录框，可继续修改后保存', 'success');
    return;
  }
  var suggestion = analysis.suggested_next_action || '';
  if (!suggestion) return;
  if (isComplete) {
    document.getElementById('completeHasNext').checked = true;
    toggleCompleteNext();
    document.getElementById('completeNextTask').value = suggestion;
    setAiFieldTag('completeNextTask', 'completeNextTaskAi', true);
    updateCompleteSaveLabel();
  } else {
    document.getElementById('followHistoryNextTask').value = suggestion;
    setAiFieldTag('followHistoryNextTask', 'followHistoryNextTaskAi', true);
    updateFollowHistorySaveLabel();
  }
  showToast('下一步建议已填入，请确认动作和日期', 'success');
}

// AI 预填的字段必须一直带着来源标记，直到用户改写它为止；不能把 AI 建议
// 无标注地当成用户自己写的事实（DESIGN_WORLD 1.7 / 1.8，UI_QUALITY_BASELINE §6）。
function setAiFieldTag(inputId, tagId, isAi) {
  var input = document.getElementById(inputId);
  var tag = document.getElementById(tagId);
  if (input) {
    if (isAi) input.dataset.aiSource = '1';
    else delete input.dataset.aiSource;
  }
  if (tag) tag.hidden = !isAi;
}

// 用户一旦改写预填内容，来源标记立刻消失：现在写的是他自己确认过的事实。
function onCompleteNextTaskInput() {
  setAiFieldTag('completeNextTask', 'completeNextTaskAi', false);
  setFieldInlineError('completeNextTask', 'completeNextError', '');
  updateCompleteSaveLabel();
}

function onFollowHistoryNextTaskInput() {
  setAiFieldTag('followHistoryNextTask', 'followHistoryNextTaskAi', false);
  updateFollowHistorySaveLabel();
}

function chooseInboxReplyCandidate(customerId) {
  var state = _customerPickerRegistry.inboxReplyCustomerPicker;
  var picker = document.getElementById('inboxReplyCustomerPicker');
  if (!state || !picker) return;
  var customer = state.customers.find(function(c) { return Number(c.id) === Number(customerId); });
  if (!customer) return;
  picker.querySelector('input[type="hidden"]').value = customer.id;
  picker.querySelector('input[type="search"]').value = customerPickerLabel(customer) + (customer.country ? ' · ' + customer.country : '');
  picker.querySelector('.customer-picker-results').classList.remove('show');
  setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', '');
  syncCommunicationConfirmCustomerLink();
}

function setInboxReplyBusy(button, busy) {
  if (!button) return;
  button.disabled = !!busy;
  if (busy) {
    button.textContent = '正在记录…';
    button.setAttribute('aria-busy', 'true');
  } else {
    button.removeAttribute('aria-busy');
    updateInboxReplySaveLabel();
  }
}

// 记录沟通时可顺手确认下一步：动作和日期都填才创建待办，都不填就只保存记录。
// 代理提案有自己确认过的内容，不在这里追加下一步。
function resetInboxReplyNextStep(available) {
  var section = document.getElementById('communicationConfirmNext');
  if (section) section.hidden = !available;
  var panel = document.getElementById('inboxReplyNextPanel');
  var toggle = document.getElementById('inboxReplyNextToggle');
  if (panel) panel.hidden = true;
  if (toggle) { toggle.setAttribute('aria-expanded', 'false'); toggle.classList.remove('is-open'); }
  document.getElementById('inboxReplyNextTask').value = '';
  document.getElementById('inboxReplyNextDate').value = '';
  setAiFieldTag('inboxReplyNextTask', 'inboxReplyNextTaskAi', false);
  markInboxReplyNextChip(null);
  setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', '');
  updateInboxReplySaveLabel();
}

function markInboxReplyNextChip(button) {
  document.querySelectorAll('#communicationConfirmNext .task-date-choices button').forEach(function(choice) {
    choice.classList.toggle('is-selected', choice === button);
    choice.setAttribute('aria-pressed', choice === button ? 'true' : 'false');
  });
}

function markInboxReplyNextChipForDate() {
  var dateInput = document.getElementById('inboxReplyNextDate');
  var buttons = document.querySelectorAll('#communicationConfirmNext .task-date-choices button');
  if (!dateInput || !buttons.length) return;
  var val = dateInput.value;
  var matched = null;
  [7, 15, 30].forEach(function(days, index) {
    var date = new Date();
    date.setDate(date.getDate() + days);
    if (val && localDateString(date) === val) matched = buttons[index];
  });
  markInboxReplyNextChip(matched || null);
}

function openInboxReplyNext(task, isAi) {
  var panel = document.getElementById('inboxReplyNextPanel');
  var toggle = document.getElementById('inboxReplyNextToggle');
  if (!panel || !toggle) return;
  panel.hidden = false;
  toggle.setAttribute('aria-expanded', 'true');
  toggle.classList.add('is-open');
  if (task != null) {
    document.getElementById('inboxReplyNextTask').value = task;
    setAiFieldTag('inboxReplyNextTask', 'inboxReplyNextTaskAi', !!isAi);
  }
  setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', '');
  updateInboxReplySaveLabel();
  revealInboxReplySection(panel);
}

function toggleInboxReplyNext() {
  var panel = document.getElementById('inboxReplyNextPanel');
  if (!panel) return;
  if (panel.hidden) {
    openInboxReplyNext();
    var task = document.getElementById('inboxReplyNextTask');
    if (task) task.focus();
  } else {
    if (panel.closest('.mail-editor')) {
      panel.hidden = true;
      var toggle = document.getElementById('inboxReplyNextToggle');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.classList.remove('is-open');
      updateInboxReplySaveLabel();
    } else clearInboxReplyNext();
  }
}

function clearInboxReplyNext() {
  var panel = document.getElementById('inboxReplyNextPanel');
  var toggle = document.getElementById('inboxReplyNextToggle');
  if (panel) panel.hidden = true;
  if (toggle) { toggle.setAttribute('aria-expanded', 'false'); toggle.classList.remove('is-open'); }
  document.getElementById('inboxReplyNextTask').value = '';
  document.getElementById('inboxReplyNextDate').value = '';
  setAiFieldTag('inboxReplyNextTask', 'inboxReplyNextTaskAi', false);
  markInboxReplyNextChip(null);
  setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', '');
  updateInboxReplySaveLabel();
}

function setInboxReplyNextDate(days, button) {
  var date = new Date();
  date.setDate(date.getDate() + days);
  var panel = document.getElementById('inboxReplyNextPanel');
  if (panel && panel.hidden) openInboxReplyNext();
  document.getElementById('inboxReplyNextDate').value = localDateString(date);
  markInboxReplyNextChip(button);
  setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', '');
  updateInboxReplySaveLabel();
}

function onInboxReplyNextInput(fromDate) {
  if (fromDate) markInboxReplyNextChipForDate();
  else setAiFieldTag('inboxReplyNextTask', 'inboxReplyNextTaskAi', false);
  setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', '');
  updateInboxReplySaveLabel();
}

function inboxReplyNextStep() {
  var section = document.getElementById('communicationConfirmNext');
  var panel = document.getElementById('inboxReplyNextPanel');
  if (!section || section.hidden || !panel || (panel.hidden && !panel.closest('.mail-editor'))) return { task: '', date: '' };
  return {
    task: document.getElementById('inboxReplyNextTask').value.trim(),
    date: document.getElementById('inboxReplyNextDate').value
  };
}

function updateInboxReplySaveLabel() {
  var button = document.getElementById('saveInboxReplyButton');
  if (!button || button.getAttribute('aria-busy') === 'true') return;
  var next = inboxReplyNextStep();
  var context = _communicationConfirmContext || {};
  var inbox = isInboxCommunicationSource(context);
  var hasCustomer = !!(context.customerId || (document.getElementById('inboxReplyCustomer') || {}).value);
  if (button.closest('.mail-editor')) {
    var preview = document.querySelector('#inboxReplyNextToggle .inbox-next-preview');
    preview.textContent = [next.date ? formatChineseDate(next.date) : '', next.task].filter(Boolean).join(' · ');
    button.textContent = !hasCustomer ? '先选客户' : next.task && next.date ? '记录并安排' : '记入时间线';
    return;
  }
  var label = context.reminderId ? '完成并记录' : inbox ? (hasCustomer ? '记录到时间线' : '选择归属并记录') : '保存';
  if (!window.trosaDesktop?.isDesktop) {
    button.textContent = next.task && next.date ? '保存并安排下一步' : '保存沟通记录';
    return;
  }
  button.textContent = next.task && next.date ? (context.reminderId ? '保存并安排下一步' : '记录并安排下一步') : label;
}

function applyInboxReplyNextSuggestion() {
  var suggestion = String((_inboxReplyAnalysis && _inboxReplyAnalysis.suggested_next_action) || '').trim();
  var input = document.getElementById('inboxReplyNextTask');
  if (!suggestion || !input) return;
  if (input.closest('.mail-editor') && input.value.trim() && input.value.trim() !== suggestion) {
    var original = input.value, context = _communicationConfirmContext;
    showAppConfirm({title:'替换下一步？', message: original, submitLabel:'替换'}).then(function(ok) {
      if (ok && context === _communicationConfirmContext && input.value === original) openInboxReplyNext(suggestion, true);
    });
    return;
  }
  openInboxReplyNext(suggestion, true);
  var dateInput = document.getElementById('inboxReplyNextDate');
  if (dateInput && !dateInput.value) dateInput.focus();
}

// ---- 桌面待归属单封来信：手选客户只记时间线，不自动完成待办 ----
// 复用 003/007 的 explicit-v1 与 single-evidence-v1；旧服务或能力不明时拒绝危险提交。
var _desktopManualAssignPending = {};

function desktopManualAssignPendingState(itemId, context) {
  var key = String(Number(itemId));
  if (context && context.desktopManualAssignState &&
      Number(context.desktopManualAssignState.itemId) === Number(itemId)) {
    _desktopManualAssignPending[key] = context.desktopManualAssignState;
    return context.desktopManualAssignState;
  }
  return _desktopManualAssignPending[key] || null;
}

function clearDesktopManualAssignPending(itemId, context) {
  delete _desktopManualAssignPending[String(Number(itemId))];
  if (context) context.desktopManualAssignState = null;
}

function desktopManualAssignContextActive(context, skipSelectionCheck) {
  if (_communicationConfirmContext !== context) return false;
  var modal = document.getElementById('inboxReplyModal');
  if (!modal || !modal.classList.contains('show')) return false;
  if (!skipSelectionCheck && currentPage === 'dialogue' && typeof desktopSelectedQuestion === 'function') {
    var selected = desktopSelectedQuestion();
    if (!selected || Number(selected.primary_item_id) !== Number(context.inboxItemId)) return false;
  }
  return true;
}

function desktopManualAssignBody(context, fields) {
  return {
    activity_content: fields.content,
    activity_result: fields.resultText,
    activity_type: context.activityType || 'follow_up',
    direction: fields.savedDirection,
    follow_date: fields.followDate,
    next_task: fields.next.task,
    next_follow_up: fields.next.date,
    is_reported: fields.reportIt,
    source: context.source || 'manual',
    inbox_item_id: context.inboxItemId || '',
    contact_id: context.contactId || null,
    complete_task_id: null,
    inbox_assign_contract: _DESKTOP_INBOX_ASSIGN_SINGLE_EVIDENCE_CONTRACT,
  };
}

function desktopManualAssignFingerprint(customerId, itemId, body) {
  return JSON.stringify([Number(customerId), Number(itemId), body]);
}

async function desktopManualAssignContractCheck(customerId) {
  try {
    var data = await api('/api/customers/' + Number(customerId) + '/tasks', { silentError: true, retryAttempts: 1 });
    return { ready: desktopInboxAssignContractReady(data), failed: false, missing: false };
  } catch (e) {
    if (e && Number(e.status || 0) === 404) return { ready: false, failed: false, missing: true };
    return { ready: false, failed: true, missing: false };
  }
}

async function fetchDesktopManualAssignInbox() {
  try {
    var fresh = await api('/api/inbox', { silentError: true, retryAttempts: 1 });
    if (!fresh || !Array.isArray(fresh.items) || !Array.isArray(fresh.questions)) return { ok: false };
    return { ok: true, data: fresh };
  } catch (e) {
    return { ok: false };
  }
}

function validateDesktopManualAssignFresh(data, itemId) {
  var items = (data && Array.isArray(data.items)) ? data.items : [];
  var questions = (data && Array.isArray(data.questions)) ? data.questions : [];
  var item = items.find(function(entry) { return Number(entry && entry.id) === Number(itemId); }) || null;
  if (!item || !isInboxCommunicationCapture(item)) return { ok: false, message: '这封信已处理或不存在，未写入；已保留选择与草稿' };
  if (item.customer_id) return { ok: false, message: '这封信已归属客户，未写入；已保留选择与草稿' };
  var question = questions.find(function(entry) {
    return entry && (Number(entry.primary_item_id) === Number(itemId) ||
      (Array.isArray(entry.item_ids) && entry.item_ids.some(function(member) { return Number(member) === Number(itemId); })));
  }) || null;
  if (!question) return { ok: false, message: '这封信已处理或不存在，未写入；已保留选择与草稿' };
  var multi = Number(question.evidence_count) > 1 ||
    (Array.isArray(question.item_ids) && question.item_ids.length > 1) ||
    (Array.isArray(question.evidence) && question.evidence.length > 1);
  if (multi) return { ok: false, message: '这封信已有新的相关证据，未写入；已保留选择与草稿' };
  return { ok: true, item: item, question: question };
}

function desktopManualAssignFailureMessage(error) {
  var message = desktopInboxAssignFailureMessage(error);
  return /保留选择与草稿/.test(message) ? message : (message + '；已保留选择与草稿');
}

async function submitDesktopManualInboxAssign(context, fields) {
  var itemId = Number(context.inboxItemId);
  var customerId = Number(fields.customerId);
  var body = desktopManualAssignBody(context, fields);
  var fingerprint = desktopManualAssignFingerprint(customerId, itemId, body);
  var previous = desktopManualAssignPendingState(itemId, context);
  if (previous && (previous.status === 'submitting' || previous.status === 'verifying')) {
    return { ok: false, message: '正在提交，请稍候；已保留选择与草稿' };
  }
  if (previous && previous.fingerprint !== fingerprint) {
    if (previous.status === 'unknown') {
      return { ok: false, message: '上次提交结果尚未确认，请保持内容不变并再次保存核实；已保留选择与草稿' };
    }
    previous = null;
  }
  var unknownPending = !!(previous && previous.status === 'unknown');
  var inactiveResult = { ok: false, detached: true, message: '表单已切换，未写入' };
  if (!desktopManualAssignContextActive(context, unknownPending)) return inactiveResult;
  var contract = await desktopManualAssignContractCheck(customerId);
  if (!desktopManualAssignContextActive(context, unknownPending)) return inactiveResult;
  if (!contract.ready) {
    if (contract.missing) return { ok: false, message: unknownPending
      ? '客户不存在，归属结果尚未确认，已保留选择与草稿'
      : '客户不存在，未写入，已保留选择与草稿' };
    return { ok: false, message: contract.failed
      ? (unknownPending ? '无法核实当前服务能力，归属结果尚未确认，已保留选择与草稿，请检查网络后重试'
        : '无法核实当前服务能力，未写入，已保留选择与草稿，请检查网络后重试')
      : (unknownPending ? '当前服务未声明安全归属能力，归属结果尚未确认，已保留选择与草稿'
        : '当前服务未声明安全归属能力，未写入，已保留选择与草稿') };
  }
  var freshResult = await fetchDesktopManualAssignInbox();
  if (!desktopManualAssignContextActive(context, unknownPending)) return inactiveResult;
  if (!freshResult.ok) {
    return { ok: false, message: unknownPending
      ? '无法核实最新状态，归属结果尚未确认，已保留选择与草稿，请检查网络后重试'
      : '无法核实最新状态，未写入，已保留选择与草稿，请检查网络后重试' };
  }
  var state = null;
  if (previous && previous.status === 'unknown') {
    // 上次结果未知：只沿用原幂等键核对/重试，绝不换键新写。
    state = previous;
  } else {
    var currentCheck = validateDesktopManualAssignFresh(freshResult.data, itemId);
    if (!currentCheck.ok) {
      if (/已有新的相关证据/.test(currentCheck.message)) loadInbox();
      return { ok: false, message: currentCheck.message };
    }
  }
  if (!state) {
    state = {
      itemId: itemId, customerId: customerId, fingerprint: fingerprint,
      key: newDesktopInboxAssignKey(itemId), body: body,
      status: 'submitting', message: '', undoToken: '',
    };
  }
  state.status = 'submitting';
  state.itemId = itemId;
  state.customerId = customerId;
  state.body = body;
  state.fingerprint = fingerprint;
  context.desktopManualAssignState = state;
  _desktopManualAssignPending[String(itemId)] = state;
  var response = null, error = null;
  try {
    response = await api('/api/customers/' + customerId + '/follow_history', {
      method: 'POST', silentError: true,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': state.key },
      body: JSON.stringify(state.body),
    });
  } catch (e) { error = e; }
  if (_communicationConfirmContext !== context) {
    if (!error && classifyDesktopInboxAssignResponse(response, state) === 'success') {
      clearDesktopManualAssignPending(itemId, context);
      loadInbox();
    } else if (!error) {
      var detachedToken = response && response.undo_token ? String(response.undo_token) : '';
      var detachedUndone = false;
      if (detachedToken) {
        try {
          await api('/api/undo/' + encodeURIComponent(detachedToken), { method: 'POST', body: '{}', silentError: true });
          detachedUndone = true;
        } catch (e) {}
      }
      if (detachedUndone) {
        clearDesktopManualAssignPending(itemId, context);
      } else {
        state.status = 'unknown';
        if (detachedToken) state.undoToken = detachedToken;
        state.message = '回执异常且未能自动撤销，请勿重复提交；已保留选择与草稿，请刷新核实';
        context.desktopManualAssignState = state;
        _desktopManualAssignPending[String(itemId)] = state;
      }
      loadInbox();
    } else if (isDefiniteDesktopInboxAssignFailure(error)) {
      clearDesktopManualAssignPending(itemId, context);
    } else {
      state.status = 'unknown';
      state.message = '归属结果尚未确认，已保留选择与草稿；请再次保存核实原请求结果';
      context.desktopManualAssignState = state;
      _desktopManualAssignPending[String(itemId)] = state;
    }
    return { ok: false, detached: true, message: '表单已切换，归属结果请刷新核实' };
  }
  if (error) {
    if (isDefiniteDesktopInboxAssignFailure(error)) {
      clearDesktopManualAssignPending(itemId, context);
      if (Number(error.status || 0) === 409) loadInbox();
      return { ok: false, message: desktopManualAssignFailureMessage(error) };
    }
    state.status = 'unknown';
    state.message = '归属结果尚未确认，已保留选择与草稿；请再次保存核实原请求结果';
    context.desktopManualAssignState = state;
    _desktopManualAssignPending[String(itemId)] = state;
    var verified = await fetchDesktopManualAssignInbox();
    if (!verified.ok) {
      state.message = '网络中断，归属结果尚未确认，已保留选择与草稿；请恢复网络后再次保存核实';
    } else if (!validateDesktopManualAssignFresh(verified.data, itemId).ok) {
      loadInbox();
    }
    return { ok: false, message: state.message };
  }
  if (classifyDesktopInboxAssignResponse(response, state) === 'success') {
    clearDesktopManualAssignPending(itemId, context);
    return { ok: true, saved: response };
  }
  var token = response && response.undo_token ? String(response.undo_token) : '';
  if (token) {
    state.undoToken = token;
    try {
      await api('/api/undo/' + encodeURIComponent(token), { method: 'POST', body: '{}', silentError: true });
      clearDesktopManualAssignPending(itemId, context);
      loadInbox();
      return { ok: false, message: '未能安全归属，已撤销本次记录；已保留选择与草稿，可重试' };
    } catch (e) {}
  }
  state.status = 'unknown';
  state.message = '回执异常且未能自动撤销，请勿重复提交；已保留选择与草稿，请刷新核实';
  context.desktopManualAssignState = state;
  _desktopManualAssignPending[String(itemId)] = state;
  return { ok: false, message: state.message };
}

async function saveInboxReply() {
  var context = _communicationConfirmContext || {};
  var inbox = isInboxCommunicationSource(context);
  var customerId = context.customerId || document.getElementById('inboxReplyCustomer').value;
  var content = document.getElementById('inboxReplyContent').value.trim();
  var followDate = document.getElementById('inboxReplyDate').value || localDateString();
  var reportIt = document.getElementById('inboxReplyReport').checked;
  var savedDirection = resolvedInboxReplyDirection();
  setInboxReplySaveError('');
  if (!content) {
    setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '请先记录沟通内容');
    document.getElementById('inboxReplyContent').focus();
    return;
  }
  setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '');
  if (!customerId) {
    setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', inbox ? '请先选择归属客户' : '请搜索并选择客户');
    document.getElementById('inboxReplyCustomerSearch').focus();
    return;
  }
  setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', '');
  var next = inboxReplyNextStep();
  if (!!next.task !== !!next.date) {
    if (document.getElementById('inboxReplyNextPanel').hidden) openInboxReplyNext();
    setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', next.task ? '请选择下一步日期' : '请写下一步要做什么');
    document.getElementById(next.task ? 'inboxReplyNextDate' : 'inboxReplyNextTask').focus();
    return;
  }
  var button = document.getElementById('saveInboxReplyButton');
  if (button?.disabled) return;
  var manualAssignProtected = !!(context.desktopManualAssign && !context.reminderId);
  setInboxReplyBusy(button, true);
  try {
    // An AI preview isn't a second customer record. Persist only what was approved.
    var resultText = inbox && window.trosaDesktop?.isDesktop ? '' : (_inboxReplyAnalysis && _inboxReplyAnalysis.summary) || '';
    var saved = null;
    if (manualAssignProtected) {
      var manualResult = await submitDesktopManualInboxAssign(context, {
        customerId: customerId, content: content, resultText: resultText,
        followDate: followDate, reportIt: reportIt, savedDirection: savedDirection, next: next,
      });
      if (!manualResult || !manualResult.ok) {
        if (!manualResult || !manualResult.detached) {
          setInboxReplySaveError((manualResult && manualResult.message) || '未写入，已保留选择与草稿');
          revealInboxReplySection(document.getElementById('inboxReplySaveError'));
        }
        return;
      }
      saved = manualResult.saved;
    } else if (context.reminderId) {
      saved = await api('/api/reminders/' + context.reminderId, {
        method: 'PUT', body: JSON.stringify({
          activity_content: content, activity_result: resultText,
          activity_type: context.activityType || 'follow_up', direction: savedDirection,
          next_task: next.task, next_follow_up: next.date, is_reported: reportIt ? 1 : 0,
        })
      });
    } else {
      saved = await api('/api/customers/' + customerId + '/follow_history', {
        method: 'POST', silentError: !!(inbox && window.trosaDesktop?.isDesktop), body: JSON.stringify({
          activity_content: content, activity_result: resultText,
          activity_type: context.activityType || 'follow_up', direction: savedDirection,
          follow_date: followDate, next_task: next.task, next_follow_up: next.date, is_reported: reportIt,
          source: context.source || 'manual', inbox_item_id: context.inboxItemId || '', contact_id: context.contactId || null,
        })
      });
    }
    if (typeof _customerWorkspaceCache !== 'undefined') delete _customerWorkspaceCache[customerId];
    if (typeof _todayFactsCache !== 'undefined') delete _todayFactsCache[customerId];
    if (liveCustomerCache(beginCustomerScope(customerId))) {
      var activity = saved && saved.activity ? Object.assign({ type: 'follow' }, saved.activity) : Object.assign({
        type: 'follow', id: saved && (saved.activity_id || saved.id),
        follow_date: followDate, content: content,
        result: resultText,
        next_plan: next.task, activity_type: context.activityType || 'customer_reply',
        direction: savedDirection, is_reported: reportIt
      }, saved && saved.activity ? saved.activity : {});
      if (activity.id) {
        var changedKey = upsertCustomerTimelineEntry(activity);
        var reminders = (_customerDetailCache.reminders || []).slice();
        if (saved && saved.completed_task) reminders = reminders.filter(function(task) { return Number(task.id) !== Number(saved.completed_task.id); });
        if (saved && saved.next_step) reminders = reminders.filter(function(task) { return Number(task.id) !== Number(saved.next_step.id); }).concat([saved.next_step]);
        if (saved && (saved.completed_task || saved.next_step)) applyCustomerTaskSnapshot(reminders);
        syncCustomerWorkspaceAfterCommunication(customerId, activity, changedKey);
      }
      reconcileCustomerTimeline({ includeSummary: true, ensureKey: changedKey }).catch(function() {});
    }
    var pickerState = _customerPickerRegistry.inboxReplyCustomerPicker;
    var pickedCustomer = pickerState && pickerState.customers.find(function(c) { return String(c.id) === String(customerId); });
    var savedCustomerName = context.customerName || (pickedCustomer ? customerPickerLabel(pickedCustomer) : '') || '';
    var nextNote = next.task ? ' · 下一步 ' + formatChineseDate(next.date) : '';
    var savedMessage = inbox
      ? ((savedCustomerName ? '已记录到 ' + savedCustomerName + ' 的时间线' : '已记录到时间线') + nextNote)
      : ((next.task ? '沟通已保存' : '沟通已保存到时间线') + nextNote);
    if (inbox && window.trosaDesktop?.isDesktop) savedMessage = (savedCustomerName ? savedCustomerName + ' · ' : '') + '已记录' + nextNote;
    // 待归属沟通流水线：确认一条后直接载入下一条，不回列表。
    if (context.autoPipeline && !(window.trosaDesktop?.isDesktop && currentPage === 'dialogue')) {
      loadInbox();
      if (currentPage === 'dashboard') loadDashboard();
      var nextItem = inboxItems.find(function(entry) {
        return isInboxCommunicationCapture(entry) && Number(entry.id) !== Number(context.inboxItemId);
      });
      showToast(savedMessage, 'success');
      if (nextItem) {
        setInboxReplyBusy(button, false);
        recordInboxCapture(nextItem.id);
      } else {
        closeModal('inboxReplyModal', true);
        setInboxReplyBusy(button, false);
      }
      return;
    }
    closeModal('inboxReplyModal', true);
    if (context.reminderId && saved && saved.undo_token) {
      // 来自 Today 的「完成并记录」：待办已完成，给出撤销入口并可恢复回今日待办。
      showCompleteUndoToast(saved, '沟通已保存，待办已完成' + nextNote);
    } else if (manualAssignProtected && saved && saved.undo_token) {
      showDesktopInboxAssignReceipt(savedMessage, saved.undo_token);
    } else if (inbox && window.trosaDesktop?.isDesktop) {
      showMailReceipt(savedMessage);
    } else {
      showToast(savedMessage, 'success');
    }
    loadInbox();
    if (currentPage === 'dashboard') loadDashboard();
  } catch (e) {
    if (context === _communicationConfirmContext) {
      var message = (e && e.message) ? e.message : '请稍后重试';
      setInboxReplySaveError(message.includes('失败') ? message : '保存失败 · ' + message);
      revealInboxReplySection(document.getElementById('inboxReplySaveError'));
    }
    if (context.autoPipeline && context === _communicationConfirmContext) setInboxReplyBusy(button, false);
  } finally {
    if (context === _communicationConfirmContext && (!context.autoPipeline || window.trosaDesktop?.isDesktop)) {
      setInboxReplyBusy(button, false);
    }
  }
}

// 可复用的客户搜索选择器。使用隐藏 input 保持现有提交逻辑不变。
var _customerPickerRegistry = {};

function customerPickerLabel(customer) {
  return customer.company || customer.name || '未命名客户';
}

function closeCustomerPickerResults(results) {
  if (!results) return;
  var wasShown = results.classList.contains('show');
  results.classList.remove('show');
  if (results._dlCloseTimer) { clearTimeout(results._dlCloseTimer); results._dlCloseTimer = null; }
  if (!wasShown || _motionReduced || isMotionLite()) { results.classList.remove('is-closing'); return; }
  results.classList.remove('is-closing');
  void results.offsetWidth;
  results.classList.add('is-closing');
  results._dlCloseTimer = setTimeout(function() {
    results._dlCloseTimer = null;
    results.classList.remove('is-closing');
  }, 160);
}

function initializeCustomerPicker(pickerId, customers) {
  var picker = document.getElementById(pickerId);
  if (!picker) return;
  var hidden = picker.querySelector('input[type="hidden"]');
  var input = picker.querySelector('input[type="search"]');
  var results = picker.querySelector('.customer-picker-results');
  _customerPickerRegistry[pickerId] = { customers: customers || [], filtered: [] };
  hidden.value = '';
  input.value = '';
  if (results._dlCloseTimer) { clearTimeout(results._dlCloseTimer); results._dlCloseTimer = null; }
  results.innerHTML = '';
  results.classList.remove('show', 'is-closing');
  if (input.dataset.pickerReady === '1') return;
  input.dataset.pickerReady = '1';
  input.addEventListener('focus', function() { renderCustomerPicker(pickerId); });
  input.addEventListener('input', function() {
    hidden.value = '';
    if (pickerId === 'inboxReplyCustomerPicker') syncCommunicationConfirmCustomerLink();
    renderCustomerPicker(pickerId);
  });
  input.addEventListener('keydown', function(event) {
    var state = _customerPickerRegistry[pickerId];
    if (input.closest('.mail-editor')) {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape' && results.classList.contains('show')) {
        event.stopPropagation();
        event.preventDefault();
        closeCustomerPickerResults(results);
        return;
      }
      if (event.key === 'Enter' && (!input.value.trim() || state?.filtered.length !== 1 || !results.classList.contains('show'))) {
        event.preventDefault();
        return;
      }
    }
    if (event.key === 'Enter' && state && state.filtered.length) {
      event.preventDefault();
      selectCustomerPicker(pickerId, 0);
    }
    if (event.key === 'Escape') closeCustomerPickerResults(results);
  });
  input.addEventListener('blur', function() {
    setTimeout(function() { if (document.activeElement !== input) closeCustomerPickerResults(results); }, 120);
  });
}

function renderCustomerPicker(pickerId) {
  var picker = document.getElementById(pickerId);
  var state = _customerPickerRegistry[pickerId];
  if (!picker || !state) return;
  var input = picker.querySelector('input[type="search"]');
  var results = picker.querySelector('.customer-picker-results');
  var q = input.value.trim().toLowerCase();
  state.filtered = state.customers.filter(function(customer) {
    return [customer.company, customer.name, customer.primary_contact_name, customer.primary_contact_email, customer.country, customer.field, customer.tags]
      .some(function(value) { return String(value || '').toLowerCase().indexOf(q) >= 0; });
  }).slice(0, 8);
  var html;
  if (!state.filtered.length) {
    html = '<div class="customer-picker-empty">没有找到匹配的客户</div>';
  } else {
    html = state.filtered.map(function(customer, index) {
      var primary = customerPickerLabel(customer);
      var secondary = [customer.name !== primary ? customer.name : '', customer.primary_contact_name, customer.country, customer.field].filter(Boolean).join(' · ');
      return '<button type="button" class="customer-picker-option" onmousedown="event.preventDefault()" onclick="selectCustomerPicker(\'' + pickerId + '\',' + index + ')"><strong>' + escapeHtml(primary) + '</strong>' +
        (secondary ? '<span>' + escapeHtml(secondary) + '</span>' : '') + '</button>';
    }).join('');
  }
  if (results.innerHTML !== html) results.innerHTML = html;
  if (results._dlCloseTimer) { clearTimeout(results._dlCloseTimer); results._dlCloseTimer = null; }
  results.classList.remove('is-closing');
  results.classList.add('show');
}

function selectCustomerPicker(pickerId, index) {
  var picker = document.getElementById(pickerId);
  var state = _customerPickerRegistry[pickerId];
  var customer = state && state.filtered[index];
  if (!picker || !customer) return;
  picker.querySelector('input[type="hidden"]').value = customer.id;
  picker.querySelector('input[type="search"]').value = customerPickerLabel(customer) + (customer.country ? ' · ' + customer.country : '');
  closeCustomerPickerResults(picker.querySelector('.customer-picker-results'));
  if (pickerId === 'inboxReplyCustomerPicker') {
    setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', '');
    syncCommunicationConfirmCustomerLink();
  }
}

/** @param {any} dateStr @returns {string} */
function formatChineseDate(dateStr) {
  if (!dateStr) return '';
  var value = String(dateStr).trim();
  var match = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (match) return Number(match[2]) + '月' + Number(match[3]) + '日';
  var parsed = new Date(value);
  if (!isNaN(parsed.getTime()) && !/^\d{4}$/.test(value)) {
    return (parsed.getMonth() + 1) + '月' + parsed.getDate() + '日';
  }
  return value;
}

