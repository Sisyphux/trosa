// @ts-check
// ========== TODAY MULTI-SELECT ==========
function enterTodaySelectionMode(initialRow) {
  var list = document.getElementById('todayReminders');
  if (!list) return;
  list.classList.add('is-selection-mode');
  if (initialRow) {
    var cb = initialRow.querySelector('.today-task-checkbox');
    if (cb) cb.checked = true;
  }
  updateTodaySelection();
}

function exitTodaySelectionMode() {
  var list = document.getElementById('todayReminders');
  if (list) list.classList.remove('is-selection-mode');
  clearTodaySelection();
}

function updateTodaySelection() {
  selectedTodayCustomers.clear();
  document.querySelectorAll('#todayReminders .today-task-checkbox').forEach(function(cb) {
    var row = cb.closest('.today-task-row');
    if (cb.checked) {
      selectedTodayCustomers.add(parseInt(cb.dataset.id));
      if (row) row.classList.add('is-multi-selected');
    } else {
      if (row) row.classList.remove('is-multi-selected');
    }
  });
  var bar = document.getElementById('todayBatchBar');
  if (!bar) return;
  if (selectedTodayCustomers.size > 0) {
    bar.classList.add('show');
    document.getElementById('todayBatchCount').textContent = '已选 ' + selectedTodayCustomers.size + ' 项';
  } else {
    bar.classList.remove('show');
  }
}

function clearTodaySelection() {
  selectedTodayCustomers.clear();
  document.querySelectorAll('#todayReminders .today-task-checkbox').forEach(function(cb) { cb.checked = false; });
  document.querySelectorAll('#todayReminders .today-task-row.is-multi-selected').forEach(function(row) { row.classList.remove('is-multi-selected'); });
  var list = document.getElementById('todayReminders');
  if (list) list.classList.remove('is-selection-mode');
  var bar = document.getElementById('todayBatchBar');
  if (bar) bar.classList.remove('show');
}

async function batchExportTodayEmails() {
  if (selectedTodayCustomers.size === 0) { showToast('请先选择客户', 'warning'); return; }
  await doExportEmails(Array.from(selectedTodayCustomers));
}

function openTodayQuickEdit() {
  if (selectedTodayCustomers.size === 0) { showToast('请先选择客户', 'warning'); return; }
  document.getElementById('todayQuickEditTitle').textContent = '将编辑 ' + selectedTodayCustomers.size + ' 个客户';
  document.getElementById('todayQuickEditLevel').value = '';
  document.getElementById('todayQuickEditBusinessStage').value = '';
  document.getElementById('todayQuickEditNextFollowUp').value = '';
  document.getElementById('todayQuickEditActivityType').value = 'follow_up';
  document.getElementById('todayQuickEditDirection').value = 'unknown';
  document.getElementById('todayQuickEditContent').value = '';
  document.getElementById('todayQuickEditResult').value = '';
  setFieldInlineError('', 'todayQuickEditError', '');
  openModal('todayQuickEditModal');
}

async function submitTodayQuickEdit() {
  if (!beginWrite('todayQuickEdit')) return;
  var todayButton = document.getElementById('todayQuickEditSubmit');
  var resetToday = setActionFeedback(todayButton, 'pending', '保存中…');
  try {
    var ids = Array.from(selectedTodayCustomers);
    if (ids.length === 0) { closeModal('todayQuickEditModal'); return; }
    var level = document.getElementById('todayQuickEditLevel').value;
    var businessStage = document.getElementById('todayQuickEditBusinessStage').value;
    var nextFollowUp = document.getElementById('todayQuickEditNextFollowUp').value;
    var content = document.getElementById('todayQuickEditContent').value.trim();
    var result = document.getElementById('todayQuickEditResult').value.trim();
    var activityType = document.getElementById('todayQuickEditActivityType').value;
    var direction = document.getElementById('todayQuickEditDirection').value;
    setFieldInlineError('', 'todayQuickEditError', '');
    if (!level && !businessStage && !nextFollowUp && !content) {
      setFieldInlineError('', 'todayQuickEditError', '请至少选择一项要修改的字段，或填写跟进内容');
      return;
    }
    if (window.deskAgenda && (nextFollowUp || content)) {
      const warning = nextFollowUp ? '将结束所选客户的所有普通跟进，并按新日期重新安排。' : '每位客户最近到期的一条普通跟进可能同时完成。';
      if (!window.confirm(warning + '继续更新 ' + ids.length + ' 个客户？')) return;
    }
    try {
      if (level) {
        await api('/api/customers/batch/level', { method: 'POST', body: JSON.stringify({ ids: ids, value: level }) });
      }
      if (businessStage) {
        await api('/api/customers/batch/business-stage', { method: 'POST', body: JSON.stringify({ ids: ids, value: businessStage }) });
      }
      if (nextFollowUp) {
        await api('/api/customers/batch/next_follow_up', { method: 'POST', body: JSON.stringify({ ids: ids, value: nextFollowUp }) });
      }
      if (content) {
        await api('/api/customers/batch/follow_history', {
          method: 'POST',
          body: JSON.stringify({ ids: ids, content: content, result: result, activity_type: activityType, direction: direction })
        });
      }
      showToast('已更新 ' + ids.length + ' 个客户', 'success');
      closeModal('todayQuickEditModal', true);
      clearTodaySelection();
      loadDashboard();
    } catch(e) {}
  } finally {
    endWrite('todayQuickEdit');
    resetToday(0);
  }
}

// ========== PERSONAL PREFERENCES ==========
var MODULE_LABELS = {
  ai_assistant: ['沟通整理'],
  email_validation: ['邮箱验证'],
  calendar_sync: ['完整日历'],
  weekly_overview: ['本周工作'],
  outreach: ['开发邮件'],
  excel_import: ['导入 Excel']
};
var NAV_LABELS = { dashboard: '今天', inbox: 'Inbox', customers: '客户', overview: '本周工作' };
var CUSTOMER_COLUMN_LABELS = { country: '国家', type: '客户类型', field: '行业领域', level: '客户等级', last_activity: '最近发生', next_step: '下一步', website: '网站' };

function defaultUserPreferences() {
  var modules = {};
  Object.keys(MODULE_LABELS).forEach(function(key) { modules[key] = true; });
  return {
    modules: modules,
    nav_order: ['dashboard', 'inbox', 'customers', 'overview'],
    default_page: 'dashboard',
    customer_columns: ['country', 'last_activity', 'next_step', 'website'],
    saved_customer_views: [],
    font_size: 'standard',
    interface_performance: 'auto',
    performance_probe: null,
    inbox: { priority_silent_days: 45, regular_silent_days: 75, max_reactivation_items: 5 }
  };
}

var FONT_SIZE_CLASSES = { small: 'font-size-small', standard: 'font-size-standard', large: 'font-size-large', xl: 'font-size-xl' };
function applyFontSize(fontSize) {
  var html = document.documentElement;
  Object.values(FONT_SIZE_CLASSES).forEach(function(cls) { html.classList.remove(cls); });
  html.classList.add(FONT_SIZE_CLASSES[fontSize] || FONT_SIZE_CLASSES.standard);
}

async function loadUserPreferences() {
  try {
    userPreferences = await api('/api/preferences');
  } catch(e) {
    userPreferences = defaultUserPreferences();
  }
  var oldViews = [];
  try { oldViews = JSON.parse(localStorage.getItem('tradeos_saved_customer_views') || '[]'); } catch(e) {}
  if (oldViews.length && !(userPreferences.saved_customer_views || []).length) {
    userPreferences.saved_customer_views = oldViews;
    await persistUserPreferences(true);
    localStorage.removeItem('tradeos_saved_customer_views');
  }
  applyUserPreferences();
  return userPreferences;
}

async function persistUserPreferences(silent) {
  try {
    var result = await api('/api/preferences', {
      method: 'PUT', skipGlobalSync: true,
      body: JSON.stringify(userPreferences || defaultUserPreferences())
    });
    userPreferences = result.preferences || userPreferences;
    applyUserPreferences();
    if (!silent) showToast('个人设置已保存', 'success');
    return true;
  } catch(e) { return false; }
}

// Saved order wins; a page the saved list has never heard of keeps its place
// after the page that precedes it by default (otherwise it floats to the top).
var _defaultNavOrder = null;
function applyNavOrder(saved) {
  var container = document.querySelector('.nav-personal');
  if (!container) return;
  var items = {};
  container.querySelectorAll('[data-nav-page]').forEach(function(el) { items[el.dataset.navPage] = el; });
  if (!_defaultNavOrder) {
    _defaultNavOrder = Object.keys(items);
  }
  var order = (saved || []).filter(function(page, i, all) { return items[page] && all.indexOf(page) === i; });
  _defaultNavOrder.forEach(function(page, index) {
    if (order.indexOf(page) >= 0) return;
    var at = 0;
    for (var i = index - 1; i >= 0; i--) {
      var previous = order.indexOf(_defaultNavOrder[i]);
      if (previous >= 0) { at = previous + 1; break; }
    }
    order.splice(at, 0, page);
  });
  order.forEach(function(page) { container.appendChild(items[page]); });
  if (window.trosaDesktop?.isDesktop) {
    var desktopNav = document.querySelector('.desktop-nav');
    if (desktopNav) order.forEach(function(page) {
      var key = page === 'inbox' ? 'dialogue' : page;
      var button = desktopNav.querySelector('[data-desktop-page="' + key + '"]');
      if (button) desktopNav.appendChild(button);
    });
  }
}

function applyUserPreferences() {
  if (!userPreferences) userPreferences = defaultUserPreferences();
  var modules = userPreferences.modules || {};
  document.querySelectorAll('[data-module]').forEach(function(element) {
    element.classList.toggle('module-hidden', modules[element.dataset.module] === false);
  });
  document.querySelectorAll('[onclick*="analyzeCommunication"]').forEach(function(element) {
    element.classList.toggle('module-hidden', modules.ai_assistant === false);
  });
  document.querySelectorAll('.draft-email-import').forEach(function(element) {
    element.classList.toggle('module-hidden', modules.email_validation === false);
  });
  applyNavOrder(userPreferences.nav_order || []);
  applyCustomerColumnVisibility();
  applyFontSize(userPreferences.font_size);
  applyInterfacePerformance(configuredInterfacePerformanceMode());
  // Switching an optional module off hides its settings card; refresh the nav
  // so the entry disappears with it instead of staying as a dead link.
  if (typeof initSettingsSectionNav === 'function') initSettingsSectionNav();
}

function performanceModeHelpText(mode) {
  if (window.trosaDesktop?.isDesktop) {
    if (mode === 'full') return '始终使用完整视觉。';
    if (mode === 'lite') return '减少模糊和循环动画，保留主要视觉效果。';
    if (mode === 'performance') return '关闭材质效果，适合老旧电脑或远程桌面。';
    return '卡顿时自动切换轻量模式，流畅后恢复。';
  }
  if (mode === 'full') return '始终使用完整视觉，不做任何自动降级。';
  if (mode === 'lite') return '去掉毛玻璃、模糊和循环动画，保留光、渐变与细线阴影，外观接近完整视觉。';
  if (mode === 'performance') return '关闭光与所有材质效果，只保留层级和文字，适合老旧电脑或远程桌面。';
  return '默认完整视觉。操作明显卡顿时自动切到轻量，持续流畅后自动恢复。';
}

function previewInterfacePerformance(mode) {
  applyInterfacePerformance(mode);
  var help = document.getElementById('performanceProbeStatus');
  if (help) help.textContent = performanceModeHelpText(mode);
}

function applyCustomerColumnVisibility() {
  if (!userPreferences) return;
  var visible = userPreferences.customer_columns || [];
  var workspace = document.getElementById('customerCardWorkspace');
  if (!workspace) return;
  var tracks = ['38px', 'minmax(250px, 1.8fr)'];
  var trackMap = { country: 'minmax(88px, .7fr)', type: 'minmax(88px, .72fr)', field: 'minmax(110px, .86fr)', level: '58px', last_activity: 'minmax(150px, 1fr)', next_step: 'minmax(178px, 1.2fr)', website: '66px' };
  Object.keys(CUSTOMER_COLUMN_LABELS).forEach(function(column) {
    var isVisible = visible.indexOf(column) >= 0;
    workspace.classList.toggle('customer-hide-' + column, !isVisible);
    if (isVisible) tracks.push(trackMap[column]);
  });
  tracks.push('116px');
  workspace.style.setProperty('--customer-grid-template', tracks.join(' '));
}

function renderPersonalSettings() {
  var save = document.querySelector('#settings-section-personal .btn-primary');
  if (save) save.textContent = window.trosaDesktop?.isDesktop ? '保存' : '保存设置';
  if (!userPreferences) userPreferences = defaultUserPreferences();
  var modules = userPreferences.modules || (userPreferences.modules = {});
  var moduleGrid = document.getElementById('moduleSettingsGrid');
  if (moduleGrid) moduleGrid.innerHTML = Object.keys(MODULE_LABELS).map(function(key) {
    return '<label class="module-setting"><span><strong>' + MODULE_LABELS[key][0] + '</strong></span><input type="checkbox" role="switch" data-setting-module="' + key + '" ' + (modules[key] !== false ? 'checked' : '') + '></label>';
  }).join('');
  renderNavOrderSettings();
  var defaultPage = document.getElementById('preferenceDefaultPage');
  if (defaultPage) defaultPage.value = userPreferences.default_page || 'dashboard';
  var columnGrid = document.getElementById('customerColumnSettings');
  if (columnGrid) columnGrid.innerHTML = Object.keys(CUSTOMER_COLUMN_LABELS).map(function(key) {
    return '<label class="column-setting"><span>' + CUSTOMER_COLUMN_LABELS[key] + '</span><input type="checkbox" data-setting-column="' + key + '" ' + ((userPreferences.customer_columns || []).indexOf(key) >= 0 ? 'checked' : '') + '></label>';
  }).join('');
  var inbox = userPreferences.inbox || {};
  document.getElementById('preferencePrioritySilentDays').value = inbox.priority_silent_days || 45;
  document.getElementById('preferenceRegularSilentDays').value = inbox.regular_silent_days || 75;
  document.getElementById('preferenceMaxReactivation').value = inbox.max_reactivation_items || 5;
  var fontSize = document.getElementById('preferenceFontSize');
  if (fontSize) fontSize.value = userPreferences.font_size || 'standard';
  var performance = document.getElementById('preferenceInterfacePerformance');
  if (performance) performance.value = configuredInterfacePerformanceMode();
  var modeHelp = document.getElementById('performanceProbeStatus');
  if (modeHelp) modeHelp.textContent = performanceModeHelpText(configuredInterfacePerformanceMode());
}

// Desktop reorders only the three pinned entries. Keep web-only slots intact.
function preferenceNavSlots() {
  var order = userPreferences.nav_order;
  if (!Array.isArray(order) || !order.length) order = userPreferences.nav_order = defaultUserPreferences().nav_order;
  return order.map(function(_, i) { return i; }).filter(function(i) {
    return !window.trosaDesktop?.isDesktop || ['dashboard','inbox','customers'].includes(order[i]);
  });
}

function renderNavOrderSettings() {
  var container = document.getElementById('navOrderSettings');
  if (!container || !userPreferences) return;
  var slots = preferenceNavSlots();
  container.innerHTML = slots.map(function(slot, index) {
    var page = userPreferences.nav_order[slot];
    var name = window.trosaDesktop?.isDesktop && page === 'dashboard' ? '今日' : NAV_LABELS[page] || page;
    function arrow(delta, label, icon) {
      var disabled = index + delta < 0 || index + delta >= slots.length;
      return '<button type="button" title="' + label + '" aria-label="' + label + name + '" ' +
        (disabled ? 'disabled ' : '') + 'onclick="movePreferenceNav(' + index + ',' + delta + ')">' + uiIcon(icon) + '</button>';
    }
    return '<div class="nav-order-item"><span>' + name + '</span>' +
      arrow(-1, '前移', 'left') + arrow(1, '后移', 'right') + '</div>';
  }).join('');
}

function movePreferenceNav(index, delta) {
  var slots = preferenceNavSlots();
  var order = userPreferences.nav_order.slice();
  var target = index + delta;
  if (target < 0 || target >= slots.length || slots[index] == null) return;
  var item = order[slots[index]];
  order[slots[index]] = order[slots[target]];
  order[slots[target]] = item;
  userPreferences.nav_order = order;
  markPreferenceChange();
  renderNavOrderSettings();
  var arrows = document.getElementById('navOrderSettings').children[target].querySelectorAll('button');
  var next = arrows[delta < 0 ? 0 : 1];
  (next.disabled ? arrows[delta < 0 ? 1 : 0] : next).focus();
}

async function savePersonalSettings() {
  document.querySelectorAll('[data-setting-module]').forEach(function(input) {
    userPreferences.modules[input.dataset.settingModule] = input.checked;
  });
  userPreferences.customer_columns = Array.from(document.querySelectorAll('[data-setting-column]:checked')).map(function(input) { return input.dataset.settingColumn; });
  userPreferences.default_page = document.getElementById('preferenceDefaultPage').value || 'dashboard';
  if (userPreferences.modules.weekly_overview === false && userPreferences.default_page === 'overview') userPreferences.default_page = 'dashboard';
  var fontSizeSelect = document.getElementById('preferenceFontSize');
  if (fontSizeSelect) userPreferences.font_size = fontSizeSelect.value;
  var performanceSelect = document.getElementById('preferenceInterfacePerformance');
  if (performanceSelect) userPreferences.interface_performance = performanceSelect.value;
  userPreferences.inbox = {
    priority_silent_days: Number(document.getElementById('preferencePrioritySilentDays').value || 45),
    regular_silent_days: Number(document.getElementById('preferenceRegularSilentDays').value || 75),
    max_reactivation_items: Number(document.getElementById('preferenceMaxReactivation').value || 5)
  };
  if (await persistUserPreferences(false)) {
    renderPersonalSettings();
    refreshInboxBadge();
  }
}

var AI_CONFIG_PROVIDER_DEFAULTS = {
  auto: { label: '自动选择', base_url: '', model: '', local: false },
  deepseek: { label: 'DeepSeek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat', local: false },
  qwen: { label: '通义千问', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', local: false },
  glm: { label: '智谱 GLM', base_url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', local: false },
  openai: { label: 'OpenAI / 兼容接口', base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', local: false },
  lmstudio: { label: 'LM Studio（本地）', base_url: 'http://localhost:1234', model: 'local-model', local: true },
  ollama: { label: 'Ollama（本地）', base_url: 'http://localhost:11434', model: 'qwen2.5:7b', local: true }
};
var _aiConfigStatus = null;
var _aiConfigBusy = false;

function aiConfigProviderInfo(provider) {
  provider = provider || 'auto';
  var fallback = AI_CONFIG_PROVIDER_DEFAULTS[provider] || AI_CONFIG_PROVIDER_DEFAULTS.auto;
  var current = (_aiConfigStatus && _aiConfigStatus.providers || []).find(function(item) {
    return item.id === provider;
  });
  return Object.assign({}, fallback, current || {});
}

function renderAiConfigStatus(status) {
  var container = document.getElementById('aiConfigStatus');
  if (!container || !status) return;
  var provider = status.active_backend_label || status.backend_label || '自动选择';
  var configured = status.configured;
  var state = configured ? '已就绪' : '尚未配置';
  var stateClass = configured ? 'is-ready' : 'is-pending';
  if (status.backend === 'auto') {
    var active = (status.providers || []).find(function(item) { return item.id === status.active_backend; });
    state = active ? (active.local ? '共用当前本地连接 · 请测试' : '共用当前连接 · 已就绪') : '等待配置';
    stateClass = active && !active.local ? 'is-ready' : 'is-pending';
  } else if (status.providers) {
    var selected = status.providers.find(function(item) { return item.id === status.backend; });
    if (selected && selected.local) {
      state = '本地服务 · 无需 API Key，请测试连接';
      stateClass = 'is-pending';
    }
  }
  var keyState = status.api_key_configured ? 'API Key 已保存（不会显示明文）' :
    (status.backend === 'auto' ? '当前共享连接无需显示 Key' : 'API Key 尚未配置');
  var visionState = status.vision_configured ? '截图识别复用当前模型（需支持图片）' : '截图识别等待共享接口';
  container.innerHTML = '<div class="ai-config-status-main"><span class="ai-config-status-dot ' + stateClass + '" aria-hidden="true"></span><strong>' + (window.trosaDesktop?.isDesktop ? '共享接口：' : '当前接口：') + escapeHtml(provider) + '</strong><span>' + escapeHtml(state) + '</span></div>' +
    '<div class="ai-config-status-meta"><span>' + escapeHtml(keyState) + '</span><span>' + escapeHtml(visionState) + '</span><span>来源：' + escapeHtml(status.config_source || '环境变量') + '</span></div>' +
    (!status.can_edit ? '<p class="settings-help ai-config-admin-note">只有管理员可以修改共享 AI 接口配置。</p>' : '');
}

function setAiModelStatus(message, type) {
  var status = document.getElementById('aiConfigModelStatus');
  if (!status) return;
  status.className = 'ai-config-model-status' + (type ? ' is-' + type : '');
  status.textContent = message || '';
}

function clearAiModelPicker() {
  var picker = document.getElementById('aiConfigModelPicker');
  if (!picker) return;
  picker.innerHTML = '<option value="">读取后可选择模型</option>';
  picker.value = '';
  picker.hidden = true;
  setAiModelStatus('');
}

function syncAiModelPicker() {
  var model = document.getElementById('aiConfigModel');
  var picker = document.getElementById('aiConfigModelPicker');
  if (!model || !picker || picker.hidden) return;
  var value = (model.value || '').trim();
  picker.value = Array.prototype.some.call(picker.options, function(option) {
    return option.value === value;
  }) ? value : '';
}

function chooseAiModelFromList() {
  var model = document.getElementById('aiConfigModel');
  var picker = document.getElementById('aiConfigModelPicker');
  if (model && picker && picker.value) model.value = picker.value;
}

function updateAiConfigProviderFields() {
  var backend = document.getElementById('aiConfigBackend');
  var apiKey = document.getElementById('aiConfigApiKey');
  var apiKeyField = document.getElementById('aiConfigApiKeyField');
  var baseUrl = document.getElementById('aiConfigBaseUrl');
  var model = document.getElementById('aiConfigModel');
  var modelButton = document.getElementById('aiConfigModelsButton');
  var modelPicker = document.getElementById('aiConfigModelPicker');
  var help = document.getElementById('aiConfigHelp');
  if (!backend || !apiKey || !baseUrl || !model) return;
  var provider = backend.value || 'auto';
  var info = aiConfigProviderInfo(provider);
  var isAuto = provider === 'auto';
  clearAiModelPicker();
  apiKey.disabled = isAuto || !!info.local;
  baseUrl.disabled = isAuto;
  model.disabled = isAuto;
  if (modelButton) modelButton.disabled = _aiConfigBusy || isAuto;
  if (modelPicker) modelPicker.disabled = _aiConfigBusy || isAuto;
  if (apiKeyField) apiKeyField.hidden = isAuto || !!info.local;
  apiKey.value = '';
  apiKey.placeholder = info.local ? '本地服务无需 API Key' :
    (info.api_key_configured ? '已配置，留空表示保留现有 Key' : '粘贴服务商 API Key');
  baseUrl.value = isAuto ? '' : (info.base_url || AI_CONFIG_PROVIDER_DEFAULTS[provider].base_url);
  model.value = isAuto ? '' : (info.model || AI_CONFIG_PROVIDER_DEFAULTS[provider].model);
  if (help) {
    help.textContent = isAuto
      ? '选择服务商后可修改密钥、地址和模型。'
      : (info.local
        ? '本地服务不会离开当前设备；请先启动 ' + info.label.replace('（本地）', '') + '，再测试连接。'
        : 'API Key 只存在系统后台，不会显示在页面上。');
  }
}

function renderAiConfigForm(status) {
  var form = document.getElementById('aiConfigForm');
  var backend = document.getElementById('aiConfigBackend');
  if (!form || !backend || !status) return;
  form.hidden = !status.can_edit;
  backend.value = AI_CONFIG_PROVIDER_DEFAULTS[status.backend] ? status.backend : 'auto';
  updateAiConfigProviderFields();
}

function aiConfigFormValue() {
  return {
    backend: (document.getElementById('aiConfigBackend') || {}).value || 'auto',
    api_key: ((document.getElementById('aiConfigApiKey') || {}).value || '').trim(),
    base_url: ((document.getElementById('aiConfigBaseUrl') || {}).value || '').trim(),
    model: ((document.getElementById('aiConfigModel') || {}).value || '').trim()
  };
}

async function loadAiModels() {
  var backend = document.getElementById('aiConfigBackend');
  var provider = backend && backend.value || 'auto';
  if (provider === 'auto') {
    setAiModelStatus('请先选择具体的 AI 服务商，再读取模型列表。', 'error');
    return;
  }
  var picker = document.getElementById('aiConfigModelPicker');
  var model = document.getElementById('aiConfigModel');
  clearAiModelPicker();
  setAiModelStatus('正在读取模型列表…');
  setAiConfigBusy(true);
  try {
    var result = await api('/api/ai/config/models', {
      method: 'POST', silentError: true, body: JSON.stringify(aiConfigFormValue())
    });
    if (!result || !result.success) throw new Error((result && result.error) || '读取模型列表失败');
    var models = Array.isArray(result.models) ? result.models : [];
    if (!picker || !models.length) throw new Error('接口没有返回可用模型，请手动填写模型名');
    var currentModel = model && (model.value || '').trim();
    models.forEach(function(item) {
      var id = typeof item === 'string' ? item : item && item.id;
      if (!id) return;
      var option = document.createElement('option');
      option.value = String(id);
      option.textContent = String(id);
      picker.appendChild(option);
    });
    picker.hidden = false;
    if (currentModel && Array.prototype.some.call(picker.options, function(option) {
      return option.value === currentModel;
    })) picker.value = currentModel;
    var suffix = result.truncated ? '，仅显示前 200 个' : '';
    setAiModelStatus('已读取 ' + models.length + ' 个模型' + suffix + '；可从下拉框选择，也可继续手动填写。', 'success');
  } catch (error) {
    if (picker) picker.hidden = true;
    setAiModelStatus((error && error.message) || '读取模型列表失败，请手动填写模型名。', 'error');
  } finally {
    setAiConfigBusy(false);
  }
}

function setAiConfigFeedback(message, type) {
  var feedback = document.getElementById('aiConfigFeedback');
  if (!feedback) return;
  feedback.className = 'ai-config-feedback' + (type ? ' is-' + type : '');
  feedback.textContent = message || '';
}

function setAiConfigBusy(busy) {
  _aiConfigBusy = !!busy;
  var backend = document.getElementById('aiConfigBackend');
  var isAuto = !backend || (backend.value || 'auto') === 'auto';
  if (backend) backend.disabled = _aiConfigBusy;
  document.querySelectorAll('#aiConfigForm button').forEach(function(button) {
    button.disabled = _aiConfigBusy || (button.id === 'aiConfigModelsButton' && isAuto);
  });
  var picker = document.getElementById('aiConfigModelPicker');
  if (picker) picker.disabled = _aiConfigBusy || isAuto;
}

async function loadDesktopWorkbuddySettings() {
  if (!window.trosaDesktop?.isDesktop) return;
  var card = document.getElementById('aiIntegrationSettingsCard');
  var legacy = document.getElementById('aiConfigStatus');
  if (!card || !legacy) return;
  var description = card.querySelector('.card-header p');
  if (description) description.hidden = true;
  var panel = document.getElementById('desktopWorkbuddySettings');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'desktopWorkbuddySettings';
    panel.className = 'ai-config-status desktop-workbuddy-settings';
    panel.setAttribute('aria-live', 'polite');
    var other = document.createElement('details');
    other.className = 'desktop-shared-ai';
    other.innerHTML = '<summary>共享接口</summary>';
    legacy.before(panel, other);
    other.append(legacy, document.getElementById('aiConfigForm'));
  }
  panel.textContent = '读取中…';
  var userId = currentUser && currentUser.id;
  try {
    var status = await api('/api/workbuddy/status', { silentError: true });
    if (!currentUser || currentUser.id !== userId) return;
    if (!status || !status.success) throw new Error('WorkBuddy 状态读取失败');
    var model = (status.models || []).find(function(item) { return item.id === status.selected_model; });
    var state = !status.configured ? '网关尚未配置' :
      (!status.linked ? '尚未登录' : (status.gateway_ok === false ? '网关暂时无法连接' : '已登录'));
    panel.innerHTML = '<h4>Inbox · WorkBuddy</h4><p>' + escapeHtml(state) + '</p>' +
      (status.linked ? '<p>模型 · ' + escapeHtml((model && model.label) || status.selected_model || '未返回') + '</p>' : '');
  } catch (error) {
    if (!currentUser || currentUser.id !== userId) return;
    panel.textContent = 'Inbox WorkBuddy 状态暂时无法读取。';
  }
}

async function loadAiConfig() {
  loadDesktopWorkbuddySettings();
  var status = document.getElementById('aiConfigStatus');
  try {
    var result = await api('/api/ai/config', { silentError: true });
    _aiConfigStatus = result || null;
    renderAiConfigStatus(_aiConfigStatus);
    renderAiConfigForm(_aiConfigStatus);
  } catch (error) {
    if (status) status.textContent = (error && error.message) || 'AI 配置暂时无法读取';
    var form = document.getElementById('aiConfigForm');
    if (form) form.hidden = true;
  }
}

async function testAiConfig() {
  setAiConfigFeedback('正在发送最小连接测试，不会携带客户资料…');
  setAiConfigBusy(true);
  try {
    var result = await api('/api/ai/config/test', {
      method: 'POST', silentError: true, body: JSON.stringify(aiConfigFormValue())
    });
    if (!result || !result.success) throw new Error((result && result.error) || '连接测试失败');
    setAiConfigFeedback('连接成功：' + (result.provider || '接口') + ' · ' + (result.model || '模型已响应'), 'success');
  } catch (error) {
    setAiConfigFeedback((error && error.message) || '连接测试失败，请检查配置', 'error');
  } finally {
    setAiConfigBusy(false);
  }
}

async function saveAiConfig() {
  setAiConfigFeedback('正在保存并刷新 AI 运行时配置…');
  setAiConfigBusy(true);
  try {
    var result = await api('/api/ai/config', {
      method: 'PUT', body: JSON.stringify(aiConfigFormValue())
    });
    _aiConfigStatus = Object.assign({}, result && result.config || {}, { can_edit: true });
    var key = document.getElementById('aiConfigApiKey');
    if (key) key.value = '';
    renderAiConfigStatus(_aiConfigStatus);
    renderAiConfigForm(_aiConfigStatus);
    setAiConfigFeedback('已保存，新的 AI 请求会立即使用这套配置。', 'success');
    showToast('AI API 配置已保存并生效', 'success');
  } catch (error) {
    setAiConfigFeedback((error && error.message) || 'AI 配置保存失败', 'error');
  } finally {
    setAiConfigBusy(false);
  }
}

async function clearAiConfig() {
  if (!await showAppConfirm({
    title: '清除快速接入配置',
    message: '只删除设置页保存的独立配置文件；环境文件中的 AI 配置不受影响。确定继续？',
    submitLabel: '清除配置', danger: true
  })) return;
  setAiConfigBusy(true);
  try {
    var result = await api('/api/ai/config', { method: 'DELETE' });
    _aiConfigStatus = Object.assign({}, result && result.config || {}, { can_edit: true });
    renderAiConfigStatus(_aiConfigStatus);
    renderAiConfigForm(_aiConfigStatus);
    setAiConfigFeedback('已清除设置页配置；如仍有环境变量，系统会继续使用环境变量。', 'success');
    showToast('快速接入配置已清除', 'success');
  } catch (error) {
    setAiConfigFeedback((error && error.message) || 'AI 配置清除失败', 'error');
  } finally {
    setAiConfigBusy(false);
  }
}

