// @ts-check
// ========== MODAL HELPERS ==========
var _modalCleanStates = {};
var _pendingCustomerModalClose = '';
var _modalCloseTimers = {};
var _modalReturnFocus = {};
var _unguardedModals = ['unsavedChangesModal', 'smartFillPreviewModal', 'memberTransferModal'];
var _modalSaveHandlers = {
  customerEditModal: saveCustomerWorkspaceAndExit,
  completeModal: submitComplete,
  batchCompleteModal: submitBatchComplete,
  addCustomerModal: submitExistCustomer,
  addNewCustomerModal: submitNewCustomer,
  customerTaskModal: createCustomerTask,
  inboxReplyModal: saveInboxReply,
  batchSetModal: submitBatchSet,
  todayQuickEditModal: submitTodayQuickEdit,
  followEditModal: saveFollowEdit
};

function customerModalState(id) {
  var modal = document.getElementById(id);
  if (!modal) return '';
  var fields = Array.from(modal.querySelectorAll('input, select, textarea, [contenteditable="true"]')).filter(function(field) {
    return field.id !== 'companyFind' && field.type !== 'hidden' && field.type !== 'button' && field.type !== 'submit' && !field.disabled &&
      !(field.closest && field.closest('.contact-edit-form'));
  });
  return JSON.stringify(fields.map(function(field) {
    // Rich-text composers are contenteditable, not form controls. Without this
    // branch a draft typed only into 沟通内容 / 结果 was invisible to the
    // unsaved-changes guard and was discarded silently on close.
    var editable = field.isContentEditable || field.getAttribute('contenteditable') === 'true' || field.getAttribute('contenteditable') === '';
    var value = editable
      ? String(field.innerHTML || '')
      : (field.type === 'checkbox' || field.type === 'radio' ? field.checked : field.value);
    return [field.id || field.name || field.className, value, field.files && field.files[0] ? field.files[0].name : ''];
  }));
}

function markModalClean(id) { _modalCleanStates[id] = customerModalState(id); }
function customerModalIsDirty(id) { return _modalCleanStates[id] !== undefined && _modalCleanStates[id] !== customerModalState(id); }
function modalNeedsUnsavedGuard(id) {
  var modal = document.getElementById(id);
  return !!modal && _unguardedModals.indexOf(id) < 0 && !!modal.querySelector('input:not([type="hidden"]), select, textarea');
}
// The topmost open overlay is the only interactive surface. `openModal` keeps
// overlays in DOM order, so the last `.show` overlay is the one on top (nested
// dialogs, e.g. the unsaved-changes prompt, sit after the composer they protect).
function modalTopOverlay() {
  var open = Array.prototype.slice.call(document.querySelectorAll('.modal-overlay.show'));
  var top = open[open.length - 1];
  // A split reader leaves the customer list interactive.
  if (top && top.matches('.desktop-customer-reader[aria-modal="false"]')) return null;
  return top || null;
}

// Every body child except the top overlay becomes inert: the page behind a
// dialog must not take clicks or focus, and a lower dialog in a nested stack is
// inert too. We remember exactly which elements we set so closing restores the
// stack without clobbering inert that another owner (the room index) applied.
var _modalInerted = [];
var _modalInertSkipTags = { SCRIPT: 1, STYLE: 1, LINK: 1, TEMPLATE: 1, META: 1, NOSCRIPT: 1 };
function syncModalInert() {
  _modalInerted.forEach(function(el) { el.removeAttribute('inert'); });
  _modalInerted = [];
  var top = modalTopOverlay();
  if (!top) return;
  Array.prototype.forEach.call(document.body.children, function(child) {
    if (child === top) return;
    if (_modalInertSkipTags[child.tagName]) return;
    // 标色菜单为弹窗里的选区服务，不属于“背后的页面”。
    if (child.hasAttribute('data-modal-exempt')) return;
    child.setAttribute('inert', '');
    _modalInerted.push(child);
  });
}

function syncModalBodyLock() {
  document.body.style.overflow = document.querySelector('.modal-overlay.show') ? 'hidden' : '';
  syncModalInert();
}

// A control is reachable by Tab only when it is visible enough to focus. The
// attribute checks work in jsdom (used by the regression harness); the browser
// additionally skips `display:none` subtrees on its own.
function modalControlVisible(el) {
  var node = el;
  while (node && node.nodeType === 1) {
    if (node.hidden) return false;
    if (node.hasAttribute('inert')) return false;
    if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return false;
    if (node.style && node.style.display === 'none') return false;
    node = node.parentElement;
  }
  return true;
}

function modalFocusableElements(container) {
  if (!container) return [];
  var selector = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
  return Array.prototype.filter.call(container.querySelectorAll(selector), function(el) {
    var tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && Number(tabindex) < 0) return false;
    return modalControlVisible(el);
  });
}

function focusFirstModalControl(modal) {
  if (!modal || !modal.classList.contains('show')) return;
  var preferred = modal.getAttribute('data-initial-focus');
  if (preferred) {
    var target = modal.querySelector(preferred);
    if (target && !target.disabled && !target.hidden) { target.focus({ preventScroll: true }); return; }
  }
  // The close × comes first in the DOM but is never where a person starts: prefer the first control, then the × as a last resort.
  var focusable = modal.querySelector('input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]):not(.modal-close), [tabindex]:not([tabindex="-1"])')
    || modal.querySelector('.modal-close:not([disabled])');
  if (focusable) focusable.focus({ preventScroll: true });
}

var _appDialogResolver = null;
var _appDialogSettling = false;
var _appDialogMode = 'prompt';
function showAppPrompt(options) {
  options = options || {};
  return new Promise(function(resolve) {
    var modal = document.getElementById('appDialogModal');
    var input = document.getElementById('appDialogInput');
    if (!modal || !input) { resolve(null); return; }
    // 对话框只有一个 resolver 槽位。新的对话框必须先用“取消”结算掉上一次
    // 请求，否则前一个 Promise 永远 pending，调用它的流程就此挂死。
    if (_appDialogResolver) finishAppDialog(_appDialogMode === 'confirm' ? false : null);
    _appDialogResolver = resolve;
    _appDialogMode = 'prompt';
    document.getElementById('appDialogTitle').textContent = options.title || '输入信息';
    document.getElementById('appDialogMessage').textContent = options.message || '';
    document.getElementById('appDialogLabel').textContent = options.label || '内容';
    document.getElementById('appDialogSubmit').textContent = options.submitLabel || '确定';
    document.getElementById('appDialogInputGroup').style.display = '';
    input.type = options.type === 'date' ? 'date' : 'text';
    input.value = options.value == null ? '' : String(options.value);
    input.readOnly = !!options.readonly;
    input.onkeydown = function(event) {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && !options.readonly) {
        event.preventDefault();
        submitAppDialog();
      }
    };
    modal.querySelector('.modal').classList.toggle('is-readonly', !!options.readonly);
    openModal('appDialogModal');
    setTimeout(function() {
      input.focus({ preventScroll: true });
      if (options.readonly) input.select();
    }, 0);
  });
}

function showAppConfirm(options) {
  options = options || {};
  return new Promise(function(resolve) {
    var modal = document.getElementById('appDialogModal');
    if (!modal) { resolve(false); return; }
    // 同 showAppPrompt：先用取消结算掉被覆盖的上一个对话框请求。
    if (_appDialogResolver) finishAppDialog(_appDialogMode === 'confirm' ? false : null);
    _appDialogResolver = resolve;
    _appDialogMode = 'confirm';
    document.getElementById('appDialogTitle').textContent = options.title || '确认操作';
    document.getElementById('appDialogMessage').textContent = options.message || '';
    document.getElementById('appDialogSubmit').textContent = options.submitLabel || '确认';
    document.getElementById('appDialogInputGroup').style.display = 'none';
    modal.querySelector('.modal').classList.remove('is-readonly');
    openModal('appDialogModal');
  });
}

function finishAppDialog(value) {
  var resolve = _appDialogResolver;
  _appDialogResolver = null;
  _appDialogSettling = true;
  closeModal('appDialogModal', true);
  _appDialogSettling = false;
  if (resolve) resolve(value);
}

function submitAppDialog() {
  var input = document.getElementById('appDialogInput');
  finishAppDialog(_appDialogMode === 'confirm' ? true : (input ? input.value : ''));
}

function dismissAppDialog() { finishAppDialog(_appDialogMode === 'confirm' ? false : null); }

// Every `.modal-overlay` covers the whole viewport and shares one z-index, so the
// browser paints and hit-tests open overlays in DOM order: whatever sits last in
// the body receives the click. A modal opened on top of an already-open dialog
// (the unsaved-changes prompt over 安排下一步 / 记录沟通 / 批量操作, an in-app
// confirm over a composer) must therefore move to the end of the body, otherwise
// it is painted behind the dialog it belongs to and cannot be used at all.
function raiseModalAboveOpenDialogs(modal) {
  if (!modal || !modal.parentNode) return;
  var openOverlays = Array.prototype.slice.call(document.querySelectorAll('.modal-overlay.show'));
  var topOverlay = openOverlays[openOverlays.length - 1];
  if (topOverlay && topOverlay !== modal) document.body.appendChild(modal);
}

// ---- 弹层从触发它的地方展开 ----
// openModal 按触发按钮的方位给弹层定起点（transform-origin）：缩放 0.97 → 1 加淡入，
// 位移不超过 4px。触发元素离弹层很远、已滚出视口或不存在时，起点退回 50% 48%。
// 客户工作区是整屏（没有 .modal），不参与。
var _lastPointerTrigger = null;
var _lastPointerAt = 0;

function initModalOriginTracking() {
  // 触屏和 Safari 点按钮不转移焦点：记下刚被按下的控件，作为触发元素的备选。
  document.addEventListener('pointerdown', function(event) {
    var target = event.target && event.target.closest
      ? event.target.closest('button, a[href], [role="button"], input, select, textarea, [tabindex]')
      : null;
    _lastPointerTrigger = target || null;
    _lastPointerAt = Date.now();
  }, { capture: true, passive: true });
}

function modalOriginTrigger(modal) {
  var active = document.activeElement;
  if (active && active !== document.body && !modal.contains(active)) return active;
  var recent = _lastPointerTrigger;
  if (recent && recent.isConnected && !modal.contains(recent) && Date.now() - _lastPointerAt < 500) return recent;
  return null;
}

function setModalOrigin(modal) {
  var card = modal.querySelector(':scope > .modal');
  if (!card) return;
  ['--dl-modal-origin-x', '--dl-modal-origin-y', '--dl-modal-from-x', '--dl-modal-from-y'].forEach(function(name) {
    card.style.removeProperty(name);
  });
  var trigger = modalOriginTrigger(modal);
  if (!trigger) return;
  var box = trigger.getBoundingClientRect();
  var rect = card.getBoundingClientRect();
  if (!rect.width || !rect.height || !box.width || !box.height) return;
  var viewportWidth = window.innerWidth;
  var viewportHeight = window.innerHeight;
  if (box.bottom <= 0 || box.top >= viewportHeight || box.right <= 0 || box.left >= viewportWidth) return;
  var centerX = box.left + box.width / 2;
  var centerY = box.top + box.height / 2;
  // 触发元素到弹层的距离（与弹层重叠时为 0）；超过视口短边的 40% 视为很远。
  var gapX = Math.max(rect.left - box.right, box.left - rect.right, 0);
  var gapY = Math.max(rect.top - box.bottom, box.top - rect.bottom, 0);
  if (Math.sqrt(gapX * gapX + gapY * gapY) > Math.min(viewportWidth, viewportHeight) * 0.4) return;
  var originX = Math.max(0, Math.min(1, (centerX - rect.left) / rect.width));
  var originY = Math.max(0, Math.min(1, (centerY - rect.top) / rect.height));
  var towardX = centerX - (rect.left + rect.width / 2);
  var towardY = centerY - (rect.top + rect.height / 2);
  var distance = Math.sqrt(towardX * towardX + towardY * towardY);
  var reach = distance > 1 ? Math.min(4, distance) / distance : 0;
  card.style.setProperty('--dl-modal-origin-x', (originX * 100).toFixed(1) + '%');
  card.style.setProperty('--dl-modal-origin-y', (originY * 100).toFixed(1) + '%');
  // 起点朝触发元素一侧偏一点（不超过 4px），缩放从那一侧展开。
  card.style.setProperty('--dl-modal-from-x', (towardX * reach).toFixed(2) + 'px');
  card.style.setProperty('--dl-modal-from-y', (towardY * reach).toFixed(2) + 'px');
}

function openModal(id) {
  var modal = document.getElementById(id);
  if (!modal) return;
  var active = document.activeElement;
  if (active && active !== document.body && !modal.contains(active)) _modalReturnFocus[id] = active;
  if (_modalCloseTimers[id]) {
    clearTimeout(_modalCloseTimers[id]);
    delete _modalCloseTimers[id];
  }
  raiseModalAboveOpenDialogs(modal);
  modal.classList.remove('is-closing');
  modal.classList.add('show');
  setModalOrigin(modal);
  if (modalNeedsUnsavedGuard(id)) markModalClean(id);
  syncModalBodyLock();
  requestAnimationFrame(function() { focusFirstModalControl(modal); syncAllZhDateFields(); });
}

function closeModal(id, force) {
  if (id === 'appDialogModal' && !force && !_appDialogSettling) {
    dismissAppDialog();
    return true;
  }
  // 批量转交正在逐个提交时不许关闭弹窗（按钮、遮罩和 Esc 都走这里），避免后台残留批次。
  if (id === 'memberTransferModal' && !force && typeof _memberTransfer !== 'undefined' && _memberTransfer.busy) return false;
  var modal = document.getElementById(id);
  if (!modal || !modal.classList.contains('show') || modal.classList.contains('is-closing')) return true;
  // While a customer record is still loading there are no user edits to
  // protect.  Do not let the unsaved-changes layer consume the first close
  // tap on a slow phone or LAN connection.
  var customerLoading = id === 'customerEditModal' &&
    (modal.classList.contains('is-loading') || modal.classList.contains('is-error') || modal.getAttribute('aria-busy') === 'true');
  if (!force && id === 'customerEditModal' && contactEditIsDirty()) {
    var editingContactId = _editingContactId;
    showAppConfirm({
      title: '联系人修改未保存',
      message: '联系人资料有修改，关闭会放弃这些修改。',
      submitLabel: '放弃修改'
    }).then(function(confirmed) {
      if (!confirmed || Number(_editingContactId) !== Number(editingContactId)) return;
      cancelContactEdit(editingContactId);
      closeModal(id);
    });
    return false;
  }
  if (!force && !customerLoading && modalNeedsUnsavedGuard(id) && customerModalIsDirty(id) && !(id === 'completeModal' && _completeSubmitting)) {
    _pendingCustomerModalClose = id;
    var title = document.querySelector('#' + id + ' .modal-header h3, #' + id + ' .cw-ident h1');
    var name = title && title.textContent.trim();
    document.getElementById('unsavedChangesModalTitle').textContent =
      name ? '「' + name + '」有未保存的修改' : '有未保存的修改';
    var saveButton = document.getElementById('unsavedSaveButton');
    if (saveButton) saveButton.style.display = _modalSaveHandlers[id] ? '' : 'none';
    // Show the prompt through openModal so it is raised above the modal it
    // protects and receives focus; otherwise it is unreachable and the user is
    // trapped in the composer with no way back to 继续编辑 / 放弃修改.
    openModal('unsavedChangesModal');
    return false;
  }
  if (id === 'customerEditModal') {
    window.desktopCompany?.leaving();
    if (!_applyingPopState) closeCustomerRouteToList();
    if (window.trosaDesktop?.isDesktop) document.title = (ROOM_PAGE_NAMES[currentPage] || '工作台') + ' - 操作台';
    _customerWorkspaceReturn = null;
    syncCustomerWorkspaceBrand();
    _customerDetailLoadToken++;
    _customerDetailLoadingId = null;
    // Closing the workspace ends every in-flight echo that captured its scope.
    _customerScopeGeneration++;
    if (_customerDetailController) { _customerDetailController.abort(); _customerDetailController = null; }
    var customerLoadingModal = document.getElementById('customerEditModal');
    if (customerLoadingModal) {
      customerLoadingModal.classList.remove('is-loading', 'is-error');
      customerLoadingModal.setAttribute('aria-busy', 'false');
    }
  }
  modal.classList.remove('show');
  if (!_motionReduced) modal.classList.add('is-closing');
  delete _modalCleanStates[id];
  syncModalBodyLock();
  if (id === 'customerEditModal' && window.trosaDesktop?.isDesktop &&
      modalTopOverlay()?.id === 'inboxReplyModal') {
    document.getElementById('inboxReplyContent')?.focus({preventScroll:true});
  }
  // Leaving the workspace hands the light back to the page underneath.
  if (id === 'customerEditModal' && window.refreshDaylightRest) window.refreshDaylightRest(true);
  var finishClose = function() {
    modal.classList.remove('is-closing');
    delete _modalCloseTimers[id];
    var returnFocus = _modalReturnFocus[id];
    delete _modalReturnFocus[id];
    if (!document.querySelector('.modal-overlay.show') && returnFocus && returnFocus.isConnected && !returnFocus.disabled) {
      returnFocus.focus({ preventScroll: true });
    }
    // Closing the last dialog must not reload the page; it is only a quiet
    // moment where a pending new build may offer itself.
    if (_pendingVersionRefresh) maybeShowVersionRefresh();
  };
  if (_motionReduced) finishClose();
  else _modalCloseTimers[id] = setTimeout(finishClose, 170);
  return true;
}

function closeEphemeralModal(element) {
  if (!element || !element.isConnected) return;
  var returnFocus = element._returnFocus;
  element.classList.remove('show');
  syncModalBodyLock();
  var finishClose = function() {
    if (element.isConnected) element.remove();
    syncModalBodyLock();
    if (!document.querySelector('.modal-overlay.show') && returnFocus && returnFocus.isConnected && !returnFocus.disabled) {
      returnFocus.focus({ preventScroll: true });
    }
  };
  if (_motionReduced) { finishClose(); return; }
  element.classList.add('is-closing');
  setTimeout(finishClose, 170);
}

function continueEditingCustomerForm() {
  closeModal('unsavedChangesModal', true);
  _pendingCustomerModalClose = '';
}

function discardCustomerFormChanges() {
  var target = _pendingCustomerModalClose;
  closeModal('unsavedChangesModal', true);
  _pendingCustomerModalClose = '';
  if (target === 'addCustomerModal' || target === 'addNewCustomerModal') {
    _smartFillRequestToken++;
    _pendingSmartFill = null;
  }
  if (target === 'customerEditModal') clearCustomerDraft((document.getElementById('editCustomerId') || {}).value);
  if (target) closeModal(target, true);
}

function savePendingCustomerForm() {
  var target = _pendingCustomerModalClose;
  closeModal('unsavedChangesModal', true);
  _pendingCustomerModalClose = '';
  var handler = _modalSaveHandlers[target];
  if (handler) handler();
}

document.querySelectorAll('.modal-overlay').forEach(function(overlay) {
  overlay.addEventListener('click', /** @this {HTMLElement} */ function(e) {
    if (e.target !== this || this.id === 'unsavedChangesModal') return;
    if (this.id === 'whatsNewModal') closeWhatsNewModal();
    else closeModal(this.id);
  });
});
document.addEventListener('keydown', function(e) {
  if (e.key !== 'Escape') return;
  if (window.trosaDesktop?.isDesktop && document.querySelector(':popover-open')) return;
  // Open modals are kept in DOM order by openModal, so the last `.show` overlay
  // is the topmost one. Escape must dismiss what the user actually sees: the
  // unsaved-changes prompt goes back to editing, every other modal is closed
  // normally (which re-raises the prompt when there are unsaved edits).
  var openModals = Array.from(document.querySelectorAll('.modal-overlay.show'));
  var top = openModals[openModals.length - 1];
  if (top) {
    if (top.id === 'unsavedChangesModal') continueEditingCustomerForm();
    else if (top.id === 'whatsNewModal') closeWhatsNewModal();
    else if (top.classList.contains('ephemeral-modal')) closeEphemeralModal(top);
    else closeModal(top.id);
  }
});
document.addEventListener('keydown', function(e) {
  if (e.key !== 'Tab' || (window.trosaDesktop?.isDesktop && isRoomIndexOpen())) return;
  // Keep keyboard focus inside the topmost dialog: tabbing past the last
  // control wraps to the first, Shift+Tab from the first wraps to the last.
  // Without this the browser hands focus to the (now inert) page behind.
  var top = modalTopOverlay();
  if (!top) return;
  var focusables = modalFocusableElements(top);
  if (!focusables.length) { e.preventDefault(); return; }
  var first = focusables[0];
  var last = focusables[focusables.length - 1];
  var active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || !top.contains(active)) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (active === last || !top.contains(active)) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
});
window.addEventListener('beforeunload', function(e) {
  var hasUnsaved = Array.from(document.querySelectorAll('.modal-overlay.show')).some(function(modal) {
    return modalNeedsUnsavedGuard(modal.id) && customerModalIsDirty(modal.id);
  });
  if (!hasUnsaved) return;
  e.preventDefault();
  e.returnValue = '';
});

// ========== TAB HELPER ==========
function switchTab(btn, tabId) {
  if (btn.closest('#customerEditModal')) { switchCustomerSection(tabId); return; }
  var parent = btn.closest('.modal-body');
  var nextPanel = document.getElementById(tabId);
  if (!parent || !nextPanel) return;
  parent.querySelectorAll('.tab-btn').forEach(function(t) { t.classList.remove('active'); });
  btn.classList.add('active');
  parent.querySelectorAll('.tab-content').forEach(function(t) { t.classList.remove('active'); });
  nextPanel.classList.add('active');
}

// ---- 客户工作区分区 ----
// The top bar is the section navigation. A section changes in place inside the
// record column: nothing scrolls, the focal (next step) stays where it is.
var CUSTOMER_SECTIONS = {
  editTabOutreach: { title: '最近沟通', action: '+ 手动录入', run: "setCwForm('followCompose', true)" },
  editTabBasic: { title: '资料', action: '编辑资料', run: 'openCustomerProfileEdit()' },
  editTabContacts: { title: '联系人', action: '+ 添加联系人', run: "setCwForm('cwContactForm', true)" },
  editTabFiles: { title: '文件', action: '+ 添加文件', run: "setCwForm('customerFileCompose', true)" },
  editTabTasks: { title: '待办', action: '+ 新增待办', run: "openCustomerTaskModal('create')" }
};
var CUSTOMER_SECTION_KEYS = { '1': 'editTabOutreach', '2': 'editTabBasic', '3': 'editTabContacts', '4': 'editTabFiles', '5': 'editTabTasks', '0': 'editTabOutreach' };

function showCustomerSection(tabId) {
  var modal = document.getElementById('customerEditModal');
  var section = CUSTOMER_SECTIONS[tabId];
  if (!modal || !section) return;
  modal.dataset.section = tabId;
  modal.querySelectorAll('.cw-tab').forEach(function(tab) {
    var on = tab.dataset.customerTab === tabId;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.tabIndex = on ? 0 : -1;
  });
  modal.querySelectorAll('.cw-section').forEach(function(panel) {
    var on = panel.id === tabId;
    panel.classList.toggle('active', on);
    panel.setAttribute('aria-hidden', on ? 'false' : 'true');
  });
  var title = document.getElementById('cwPanelTitle');
  if (title) title.textContent = section.title;
  var action = document.getElementById('cwPanelAction');
  if (action && window.trosaDesktop?.isDesktop) {
    var label = section.action.replace(/^\+ /, '');
    action.innerHTML = '<button type="button" class="cw-link" aria-label="' + label + '" data-tip="' + label +
      '" onclick="' + section.run + '">' + uiIcon(tabId === 'editTabBasic' ? 'edit' : 'plus') + '</button>';
  } else if (action) action.innerHTML = '<button type="button" class="cw-link" onclick="' + section.run + '">' + section.action + '</button>';
  renderCustomerRoomCounts();
  positionCustomerSectionIndicator();
}

function switchCustomerSection(tabId, options) {
  var modal = document.getElementById('customerEditModal');
  if (!modal || !CUSTOMER_SECTIONS[tabId]) return;
  if (modal.dataset.section === tabId) return;
  armCustomerSectionIndicator(!(options && options.instant));
  loadCustomerSection(tabId);
  showCustomerSection(tabId);
  if (window.trosaDesktop?.isDesktop) {
    modal.scrollTop = 0;
    modal.querySelector('.cw-pbody').scrollTop = 0;
  }
  rememberCustomerSection(tabId);
  if (window.refreshDaylightRest) window.refreshDaylightRest();
}

// Forms never sit on the first screen. A text action opens one in place of the
// section's rows (with a back arrow); the fields and their ids are unchanged.
function setCwForm(id, open) {
  var form = document.getElementById(id);
  if (!form) return;
  var section = form.closest('.cw-section');
  if (open && section) section.querySelectorAll('.cw-form').forEach(function(other) { if (other !== form) other.hidden = true; });
  form.hidden = !open;
  if (section) section.classList.toggle('is-form', !!section.querySelector('.cw-form:not([hidden])'));
  if (open) {
    var modal = document.getElementById('customerEditModal');
    if (section && modal && section.id !== modal.dataset.section) switchCustomerSection(section.id);
    var field = form.querySelector('input:not([type="hidden"]):not([disabled]), textarea, select, [contenteditable="true"]');
    if (field) setTimeout(function() { field.focus({ preventScroll: true }); }, 0);
  }
}

function closeCwForms() {
  document.querySelectorAll('#customerEditModal .cw-form').forEach(function(form) { form.hidden = true; });
  document.querySelectorAll('#customerEditModal .cw-section').forEach(function(section) { section.classList.remove('is-form'); });
}

function openCustomerProfileEdit() {
  if (_customerDetailCache) fillCustomerProfileForm(_customerDetailCache);
  setCwForm('cwProfileForm', true);
}

function cancelCustomerProfileEdit() {
  clearCustomerDraft((document.getElementById('editCustomerId') || {}).value);
  if (_customerDetailCache) fillCustomerProfileForm(_customerDetailCache);
  setCwForm('cwProfileForm', false);
}

async function saveCustomerProfile() {
  var saved = await saveCustomer();
  if (saved) {
    // 保存期间又写的新内容还留着（表单仍是未保存状态），表单就别关，让人接着改、接着保存。
    if (!customerModalIsDirty('customerEditModal')) setCwForm('cwProfileForm', false);
  }
  return saved;
}

// 1–5 switch sections, 0 returns to 最近沟通 — only when the workspace is the
// top layer and the keystroke is not typing into a field.
document.addEventListener('keydown', function(event) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
  var modal = document.getElementById('customerEditModal');
  if (!modal || !modal.classList.contains('show')) return;
  var open = document.querySelectorAll('.modal-overlay.show');
  if (open[open.length - 1] !== modal) return;
  var target = event.target instanceof Element ? event.target : null;
  if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    if (!target || !target.classList || !target.classList.contains('cw-tab')) return;
    var tabs = Array.from(modal.querySelectorAll('.cw-tab'));
    var next = tabs[(tabs.indexOf(target) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    event.preventDefault();
    switchCustomerSection(next.dataset.customerTab);
    next.focus();
    return;
  }
  var tabId = CUSTOMER_SECTION_KEYS[event.key];
  if (!tabId || modal.classList.contains('is-loading')) return;
  event.preventDefault();
  switchCustomerSection(tabId);
});

function setCustomerSectionLoading(section, message) {
  var targets = {
    editTabContacts: 'contactsList', editTabFiles: 'customerFilesList',
    editTabTasks: 'customerTasksList'
  };
  var targetId = targets[section];
  var target = targetId && document.getElementById(targetId);
  if (target && !target.dataset.loaded) {
    target.innerHTML = '<div class="cw-empty cw-wait">' + waitHtml(message || '正在读取…', 'block') + '</div>';
    delete target._htmlSig;
    target.dataset.waiting = '1';
  }
}

function settleCustomerSection(section) {
  var ids = { editTabContacts: 'contactsList', editTabFiles: 'customerFilesList', editTabTasks: 'customerTasksList' };
  var target = document.getElementById(ids[section] || '');
  if (!target || target.dataset.waiting !== '1') return;
  delete target.dataset.waiting;
  // Rows rendered from raw HTML carry no entrance class; tasks are keyed and
  // leave the wait placeholder empty, so settle them here once.
  if (section === 'editTabTasks' && target.querySelector('.cw-prow')) {
    Array.prototype.forEach.call(target.querySelectorAll('.cw-prow'), function(row) { playListEnter(row); });
    return;
  }
  playContentReveal(target);
}

async function loadCustomerSection(tabId, prefetched) {
  var customer = _customerDetailCache;
  var customerId = customer && customer.id;
  if (!customerId || _customerSectionLoads[tabId]) return;
  if (tabId === 'editTabBasic' && window.desktopCompany) {
    if (document.getElementById('customerTraitsList')?.dataset.loaded) return;
    var traitsScope = beginCustomerScope(customerId);
    _customerSectionLoads[tabId] = true;
    try { await loadCustomerTraits(customerId); }
    finally { if (liveCustomerCache(traitsScope)) _customerSectionLoads[tabId] = false; }
    return;
  }
  if (tabId === 'editTabContacts' && Array.isArray(customer.contacts)) {
    var contactsList = document.getElementById('contactsList');
    if (contactsList && (!contactsList.childElementCount || contactsList.dataset.waiting === '1')) {
      renderContacts(customer.contacts);
      settleCustomerSection(tabId);
      renderCustomerFactsBrief(customer);
    }
    return;
  }
  if (tabId === 'editTabFiles' && Array.isArray(customer.files)) {
    var filesList = document.getElementById('customerFilesList');
    if (filesList && (!filesList.childElementCount || filesList.dataset.waiting === '1')) {
      renderCustomerFiles(customer.files);
      settleCustomerSection(tabId);
      renderCustomerRoomCounts();
    }
    return;
  }
  if (tabId === 'editTabTasks' && Array.isArray(customer.tasks)) {
    var tasksList = document.getElementById('customerTasksList');
    if (tasksList && (!tasksList.childElementCount || tasksList.dataset.waiting === '1')) {
      renderCustomerTasks(customer.tasks);
      renderCustomerNextTask(customer.tasks);
      renderCustomerFactsBrief(customer);
    }
    return;
  }

  var scope = beginCustomerScope(customerId);
  _customerSectionLoads[tabId] = true;
  setCustomerSectionLoading(tabId, tabId === 'editTabContacts' ? '正在读取联系人…' : tabId === 'editTabFiles' ? '正在读取文件清单…' : '正在读取待办…');
  try {
    var ready = prefetched && await prefetched;
    if (ready?.error) throw ready.error;
    if (tabId === 'editTabContacts') {
      var contacts = ready ? ready.data : await api('/api/customers/' + customerId + '/contacts', { silentError: true });
      var contactsCache = liveCustomerCache(scope);
      if (contactsCache) {
        contactsCache.contacts = (contacts && (contacts.contacts || contacts)) || [];
        contactsCache.contact_count = contactsCache.contacts.length;
        contactsCache.primary_contact = contactsCache.contacts[0] || null;
        renderContacts(contactsCache.contacts);
        settleCustomerSection(tabId);
        renderCustomerFactsBrief(contactsCache);
        if (window.refreshDaylightRest) window.refreshDaylightRest();
      }
    } else if (tabId === 'editTabFiles') {
      var files = ready ? ready.data : await api('/api/customers/' + customerId + '/files', { silentError: true });
      var filesCache = liveCustomerCache(scope);
      if (filesCache) {
        filesCache.files = (files && (files.files || files)) || [];
        filesCache.file_count = filesCache.files.length;
        renderCustomerFiles(filesCache.files);
        settleCustomerSection(tabId);
        renderCustomerRoomCounts();
      }
    } else if (tabId === 'editTabTasks') {
      var tasks = ready ? ready.data : await api('/api/customers/' + customerId + '/tasks', { silentError: true });
      var tasksCache = liveCustomerCache(scope);
      if (tasksCache) {
        tasksCache.tasks = (tasks && tasks.tasks) || [];
        tasksCache.reminders = tasksCache.tasks;
        var taskList = document.getElementById('customerTasksList');
        var hadWait = !!(taskList && taskList.querySelector('.cw-wait'));
        renderCustomerTasks(tasksCache.tasks);
        if (hadWait) {
          delete taskList.dataset.waiting;
          playContentReveal(taskList);
        }
        renderCustomerNextTask(tasksCache.tasks);
        renderCustomerFactsBrief(tasksCache);
      }
    }
  } catch (e) {
    if (!liveCustomerCache(scope)) return;
    var targets = { editTabContacts: 'contactsList', editTabFiles: 'customerFilesList', editTabTasks: 'customerTasksList' };
    var target = document.getElementById(targets[tabId]);
    if (target) {
      setHtmlIfChanged(target, '<p class="cw-empty cw-error">加载失败 <button class="cw-link" aria-label="重试" title="重试" type="button" onclick="loadCustomerSection(\'' + tabId + '\')">' + uiIcon('refresh') + '</button></p>', { silent: true });
      settleCustomerSection(tabId);
    }
  } finally {
    if (liveCustomerCache(scope)) _customerSectionLoads[tabId] = false;
  }
}

