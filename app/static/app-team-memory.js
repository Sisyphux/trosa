// @ts-check
// ========== 团队记忆：客户特点（共享）与个人写作习惯（私有） ==========
var memberHabits = [];
var memberHabitsLoaded = false;
var memberHabitsRequest = 0;

function teamMemoryKindLabel(kind) {
  return kind === 'customer_trait' ? '客户特点' : kind === 'member_habit' ? '写作习惯' : '记忆';
}

function teamMemorySourceText(item) {
  var source = item.source_kind === 'human_correction' ? '你纠正过'
    : item.source_kind === 'customer_committed' ? '客户来信里说过'
    : item.source_kind === 'suggestion_confirmed' ? '已确认的 AI 建议'
    : item.source_kind === 'system_observed' ? '系统观察'
    : '你记下的';
  return source;
}

function teamMemoryStatusLabel(status) {
  return status === 'active' ? '生效中' : status === 'candidate' ? '弱偏好'
    : status === 'retired' ? '已删除' : status === 'superseded' ? '已被新版本取代' : status;
}

function teamMemoryEvidenceText(item) {
  var evidence = Array.isArray(item.evidence) ? item.evidence : [];
  var quotes = evidence.filter(function(entry) { return entry && entry.quote; }).map(function(entry) { return entry.quote; });
  if (quotes.length) return quotes[0];
  var message = evidence.find(function(entry) { return entry && entry.type === 'message' && entry.id; });
  return message ? '来自对话消息 ' + message.id : '';
}

async function loadCustomerTraits(customerId) {
  var list = document.getElementById('customerTraitsList');
  if (!list || !customerId) return;
  var scope = beginCustomerScope(customerId);
  var count = document.getElementById('customerTraitsCount');
  if (!list.dataset.loaded) {
    if (count) count.textContent = '';
    setHtmlIfChanged(list, waitHtml('正在读取客户特点…', 'block'), { silent: true });
  }
  try {
    var data = await api('/api/team-memory/traits?customer_id=' + encodeURIComponent(customerId) + '&status=all');
    if (liveCustomerCache(scope)) renderCustomerTraits(data.traits || []);
  } catch (error) {
    if (!liveCustomerCache(scope)) return;
    if (count) count.textContent = '';
    setHtmlIfChanged(list, '<p class="cw-empty cw-error">客户特点暂时无法加载。<button class="cw-link" type="button" onclick="loadCustomerTraits(' + Number(customerId) + ')">重新加载</button></p>', { silent: true });
  }
}

function renderCustomerTraits(traits) {
  var list = document.getElementById('customerTraitsList');
  if (!list) return;
  list.dataset.loaded = '1';
  var active = traits.filter(function(item) { return item.status === 'active'; });
  var history = traits.filter(function(item) { return item.status !== 'active'; });
  var html = active.length ? active.map(function(item) {
    var id = escapeHtml(item.id);
    var source = teamMemorySourceText(item);
    var quote = teamMemoryEvidenceText(item);
    return '<div class="customer-trait-row" data-trait-id="' + id + '">' +
      '<div class="customer-trait-text">' + escapeHtml(item.content) + '</div>' +
      '<div class="settings-help">' + escapeHtml(source) + (item.updated_at ? ' · ' + escapeHtml(String(item.updated_at).slice(0, 10)) : '') +
        (quote ? ' · 原话：' + escapeHtml(quote) : '') + '</div>' +
      '<div class="customer-trait-actions">' +
        '<button type="button" class="cw-link" onclick="correctCustomerTrait(\'' + id + '\')">纠正</button>' +
        '<button type="button" class="cw-link" onclick="deleteCustomerTrait(\'' + id + '\')">删除</button>' +
      '</div></div>';
  }).join('') : '';
  var count = document.getElementById('customerTraitsCount');
  if (count) count.textContent = active.length ? active.length + ' 条' : '';
  if (history.length) {
    html += '<details class="customer-trait-history"><summary>历史版本 ' + history.length + '</summary>' +
      history.map(function(item) {
        return '<div class="customer-trait-row is-history"><div class="customer-trait-text">' + escapeHtml(item.content) + '</div>' +
          '<div class="settings-help">' + escapeHtml(teamMemoryStatusLabel(item.status)) +
          (item.supersedes_id ? ' · 替代 ' + escapeHtml(item.supersedes_id) : '') + '</div></div>';
      }).join('') + '</details>';
  }
  setHtmlIfChanged(list, html, { silent: true });
}

async function createCustomerTrait() {
  var customer = _customerDetailCache;
  var input = document.getElementById('newCustomerTrait');
  var content = input ? input.value.trim() : '';
  if (!customer || !customer.id) { showToast('先打开一位客户', 'warning'); return; }
  if (content.length < 2) { if (input) input.focus(); return; }
  try {
    var result = await api('/api/team-memory/traits', { method: 'POST', body: JSON.stringify({
      customer_id: customer.id, content: content }) });
    if (input) input.value = '';
    if (result && result.undo_token) showToastAction('已记住，下次写信会用上', 'success', '撤销', async function() {
      await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
      loadCustomerTraits(customer.id);
    });
    loadCustomerTraits(customer.id);
  } catch (error) { showToast((error && error.message) || '保存客户特点失败', 'error'); }
}

async function correctCustomerTrait(id) {
  var customer = _customerDetailCache;
  if (!customer || !customer.id) return;
  var row = document.querySelector('[data-trait-id="' + id + '"]');
  var current = row ? (row.querySelector('.customer-trait-text') || {}).textContent || '' : '';
  var content = await showAppPrompt({ title: '纠正这条客户特点', message: '改成正确的说法。旧版本会保留为历史，可以撤销。',
    label: '内容', value: current, submitLabel: '保存纠正' });
  if (content === null) return;
  content = String(content).trim();
  if (content.length < 2) { showToast('内容太短', 'warning'); return; }
  try {
    var result = await api('/api/team-memory/traits/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ content: content }) });
    if (result && result.undo_token) showToastAction('已纠正，下次写信按新的写法', 'success', '撤销', async function() {
      await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
      loadCustomerTraits(customer.id);
    });
    loadCustomerTraits(customer.id);
  } catch (error) { showToast((error && error.message) || '纠正失败', 'error'); }
}

async function deleteCustomerTrait(id) {
  var customer = _customerDetailCache;
  if (!customer || !customer.id) return;
  if (!await showAppConfirm({ title: '忘记这条客户特点？', message: '删除后立刻不再使用；旧对话、重试和缓存都不会把它带回来。可以撤销。',
    submitLabel: '删除', danger: true })) return;
  try {
    var result = await api('/api/team-memory/traits/' + encodeURIComponent(id) + '/delete', { method: 'POST', body: '{}' });
    showToastAction('已忘记这条客户特点', 'success', '撤销', async function() {
      await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
      loadCustomerTraits(customer.id);
    });
    loadCustomerTraits(customer.id);
  } catch (error) { showToast((error && error.message) || '删除失败', 'error'); }
}

function openHabitForm() {
  var form = document.getElementById('habitForm');
  if (!form) return;
  form.hidden = false;
  var field = document.getElementById('habitContent');
  if (field) setTimeout(function() { field.focus({ preventScroll: true }); }, 0);
}

function closeHabitForm() {
  var form = document.getElementById('habitForm');
  if (form) form.hidden = true;
}

async function saveHabit() {
  var content = (document.getElementById('habitContent') || {}).value || '';
  content = content.trim();
  var errorEl = document.getElementById('habitFormError');
  if (content.length < 2) { if (errorEl) errorEl.textContent = '写一句习惯内容'; return; }
  var structured = {};
  var maxWords = parseInt((document.getElementById('habitMaxWords') || {}).value || '', 10);
  if (maxWords >= 10 && maxWords <= 2000) structured.max_words = maxWords;
  var avoid = String((document.getElementById('habitAvoidOpenings') || {}).value || '').split(/[,，、]/)
    .map(function(item) { return item.trim(); }).filter(Boolean);
  if (avoid.length) structured.avoid_openings = avoid;
  var customerRaw = String((document.getElementById('habitCustomer') || {}).value || '').trim();
  var payload = {
    task_scope: (document.getElementById('habitTaskScope') || {}).value || 'any',
    content: content,
    structured: structured
  };
  if (/^\d+$/.test(customerRaw)) payload.customer_id = Number(customerRaw);
  if (errorEl) errorEl.textContent = '';
  try {
    var result = await api('/api/team-memory/habits', { method: 'POST', body: JSON.stringify(payload) });
    closeHabitForm();
    document.getElementById('habitContent').value = '';
    document.getElementById('habitMaxWords').value = '';
    document.getElementById('habitAvoidOpenings').value = '';
    document.getElementById('habitCustomer').value = '';
    if (result && result.undo_token) showToastAction('已记住你的习惯，只对你生效', 'success', '撤销', async function() {
      await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
      loadMemberHabits();
    });
    loadMemberHabits();
  } catch (error) { if (errorEl) errorEl.textContent = (error && error.message) || '保存失败'; }
}

async function loadMemberHabits() {
  var list = document.getElementById('habitList');
  if (!list) return;
  var status = (document.getElementById('habitFilterStatus') || {}).value || 'active';
  try {
    var token = ++memberHabitsRequest;
    if (!memberHabitsLoaded || list.dataset.status !== status) {
      list.dataset.status = status;
      document.getElementById('habitListStatus').textContent = '';
      setHtmlIfChanged(list, waitHtml('加载中…', 'inline'), { silent: true });
    }
    var data = await api('/api/team-memory/habits?status=' + encodeURIComponent(status), { silentError: true });
    if (token !== memberHabitsRequest) return;
    if (!data) throw loadAuthError();
    memberHabits = (data && data.habits) || [];
    memberHabitsLoaded = true;
    renderMemberHabits();
  } catch (error) {
    if (token !== memberHabitsRequest) return;
    document.getElementById('habitListStatus').textContent = '';
    setHtmlIfChanged(list, loadFailureHtml(error, '写作习惯', 'loadMemberHabits()'), { silent: true });
  }
}

function renderMemberHabits() {
  var list = document.getElementById('habitList');
  if (!list) return;
  var statusEl = document.getElementById('habitListStatus');
  if (statusEl) statusEl.textContent = memberHabits.length ? memberHabits.length + ' 条' : '';
  if (!memberHabits.length) {
    setHtmlIfChanged(list, emptyStateHtml('memory', '暂无习惯', ''), { silent: true });
    return;
  }
  var scopeNames = {any: '所有写作', writer: '开发信', reply: '客户回信', inbox: 'Inbox', followup: '跟进', quote: '报价'};
  var html = memberHabits.map(function(item) {
    var id = escapeHtml(item.id);
    var meta = [scopeNames[item.task_scope] || item.task_scope, item.strength === 'observed' ? (item.status === 'candidate' ? '' : '弱偏好') : '已指定',
      item.customer_id || item.account_id ? '只对一位客户' : '', teamMemoryStatusLabel(item.status),
      item.observation_count > 1 ? '出现 ' + item.observation_count + ' 次' : ''].filter(Boolean).join(' · ');
    return '<div class="habit-row" data-habit-id="' + id + '">' +
      '<div><div class="habit-text">' + escapeHtml(item.content) + '</div>' +
      '<div class="settings-help">' + escapeHtml(meta) + '</div></div>' +
      '<div class="habit-actions">' +
        (item.status === 'active' ? '<button type="button" class="cw-link" title="删除" aria-label="删除" onclick="deleteHabit(\'' + id + '\')">' + uiIcon('trash') + '</button>' : '') +
      '</div></div>';
  }).join('');
  setHtmlIfChanged(list, html, { silent: true });
}

async function deleteHabit(id) {
  if (!await showAppConfirm({ title: '删除这条写作习惯？', message: '删除后立刻不再应用，可以撤销。', submitLabel: '删除', danger: true })) return;
  try {
    var result = await api('/api/team-memory/habits/' + encodeURIComponent(id) + '/delete', { method: 'POST', body: '{}' });
    showToastAction('习惯已删除', 'success', '撤销', async function() {
      await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
      loadMemberHabits();
    });
    loadMemberHabits();
  } catch (error) { showToast((error && error.message) || '删除失败', 'error'); }
}

function memoryNoticeHtml(notice) {
  if (!notice || typeof notice !== 'object') return '';
  var text = String(notice.summary || '').trim();
  if (!text) return '';
  var token = String(notice.undo_token || '');
  return '<div class="dialogue-memory-notice">' +
    '<span class="dialogue-memory-notice-text">' + escapeHtml(text) + '</span>' +
    '<span class="dialogue-memory-notice-actions">' +
      '<button type="button" class="dialogue-memory-link" onclick="openDialogueCustomerMemoryPanel()">查看</button>' +
      (token ? '<button type="button" class="dialogue-memory-link" onclick="undoMemoryNotice(\'' + escapeHtml(token) + '\')">撤销</button>' : '') +
    '</span></div>';
}

// 撤销一条人消息记住的内容：后端一个 token 恢复这一句写下的所有行（含删掉的抑制标记）。
async function undoMemoryNotice(token) {
  if (!token) return;
  try {
    await api('/api/undo/' + encodeURIComponent(token), { method: 'POST', body: '{}' });
    showToast('已撤销这条消息记住的内容', 'success');
  } catch (error) {
    showToast((error && error.message) || '撤销失败', 'warning');
    return;
  }
  var customerId = dialogueThread && isCustomerDialogueThread(dialogueThread)
    ? dialogueCustomerIdFromSubject(dialogueThread) : null;
  if (customerId) loadCustomerTraits(customerId);
  loadMemberHabits();
  if (dialogueThread) loadDialogue({ quiet: true });
}

// 「查看」把这句记住的东西放在眼前：客户特点在客户资料里，习惯在设置里。
function openDialogueCustomerMemoryPanel() {
  var customerId = dialogueThread && isCustomerDialogueThread(dialogueThread)
    ? dialogueCustomerIdFromSubject(dialogueThread) : null;
  if (customerId) {
    openCustomerAddress(customerId, { fromRoute: true }).then(function() {
      switchCustomerSection('editTabBasic');
      var panel = document.getElementById('customerTraitsPanel');
      var details = panel && panel.querySelector('details.cw-traits-details');
      if (details) details.open = true;
      if (panel && panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest' });
    }).catch(function() {});
    return;
  }
  var nav = document.querySelector('[data-settings-target="habits"]');
  if (nav) {
    switchPage('settings');
    scrollToSettingsSection('habits');
  }
}
