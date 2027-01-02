// @ts-check
// ========== CUSTOMERS LIST ==========
var customerView = 'all';
var customerSort = 'recent';
var customerPage = 1;
var _customerSearchTimer = null;
var _customerLoadToken = 0;

function getCustomerSearchQuery() {
  var input = document.getElementById('globalPageSearch');
  return input ? input.value.trim() : '';
}

function setCustomerView(view) {
  customerView = view || 'all';
  customerPage = 1;
  if (LD.ready && isLedgerView(customerView)) ledgerRenderViews();
  document.querySelectorAll('.customer-view-chip').forEach(function(chip) {
    chip.classList.toggle('active', chip.dataset.view === customerView);
  });
  updateFilterIndicator(document.querySelector('.customer-view-chips'));
  loadCustomers();
}

function setCustomerSort(sort) {
  customerSort = isLedgerSort(sort) ? sort : 'recent';
  customerPage = 1;
  syncLedgerSortControl();
  loadCustomers();
}

function getSavedCustomerViews() {
  return (userPreferences && userPreferences.saved_customer_views) || [];
}

function renderSavedCustomerViews() {
  var el = document.getElementById('savedCustomerViews');
  if (!el) return;
  var views = getSavedCustomerViews();
  el.innerHTML = views.map(function(view, index) {
    return '<button onclick="applySavedCustomerView(' + index + ')">' + escapeHtml(view.name) + '</button><button class="remove" title="删除视图" aria-label="删除视图" onclick="removeSavedCustomerView(' + index + ')">' + uiIcon('close') + '</button>';
  }).join('');
}

async function saveCurrentCustomerView() {
  var search = getCustomerSearchQuery();
  var suggested = search || ({uncontacted:'未获回复',communicated:'已有联系',waiting:'等待回复',silent:'长期未联系',no_next:'尚无下一步',data_quality:'资料待整理',archived:'已归档'}[customerView] || '我的客户视图');
  var name = await showAppPrompt({ title: '保存客户视图', message: '为这组筛选条件起一个方便回看的名字。', label: '视图名称', value: suggested, submitLabel: '保存' });
  if (!name) return;
  var views = getSavedCustomerViews();
  views.push({ name: name.trim(), view: customerView, sort: customerSort, search: search, filters: getCustomerFilterValues() });
  userPreferences.saved_customer_views = views;
  persistUserPreferences(true);
  renderSavedCustomerViews();
  showToast('视图已保存', 'success');
}

function applySavedCustomerView(index) {
  var view = getSavedCustomerViews()[index];
  if (!view) return;
  var globalSearch = document.getElementById('globalPageSearch');
  if (globalSearch) globalSearch.value = view.search || '';
  customerFilters = view.filters || {};
  setCustomerFilterInputs(customerFilters);
  customerSort = isLedgerSort(view.sort) ? view.sort : 'recent';
  syncLedgerSortControl();
  setCustomerView(view.view || 'all');
}

function removeSavedCustomerView(index) {
  var views = getSavedCustomerViews();
  views.splice(index, 1);
  userPreferences.saved_customer_views = views;
  persistUserPreferences(true);
  renderSavedCustomerViews();
}

function toggleCustomerFilters() {
  var panel = document.getElementById('customerAdvancedFilters');
  if (panel) {
    panel.hidden = !panel.hidden;
    if (window.trosaDesktop?.isDesktop) {
      if (panel.hidden) {
        document.querySelector('[popovertarget="desktopListActions"]')?.focus({ preventScroll: true });
      } else {
        var slot = document.getElementById('ledgerToolsSlot');
        if (slot) slot.scrollTop = 0;
        document.getElementById('filterCountry').focus({ preventScroll: true });
      }
    }
    document.querySelectorAll('[onclick="toggleCustomerFilters()"]').forEach(function(button) {
      button.setAttribute('aria-expanded', String(!panel.hidden));
    });
  }
}

function customerFilterKeydown(event) {
  if (!window.trosaDesktop?.isDesktop || event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    toggleCustomerFilters();
  } else if (event.key === 'Enter' && event.target.matches('input[type=text], input[type=number]')) {
    event.preventDefault();
    applyCustomerFilters();
  }
}

function getCustomerFilterValues() {
  var mapping = {
    country: 'filterCountry', business_role: 'filterBusinessRole', field: 'filterField', level: 'filterLevel',
    has_judgment: 'filterJudgment', next_state: 'filterNextState', days_min: 'filterDaysMin',
    days_max: 'filterDaysMax', last_from: 'filterLastFrom', last_to: 'filterLastTo', tag: 'filterTag',
    source: 'filterSource'
  };
  var filters = {};
  Object.keys(mapping).forEach(function(key) {
    var element = document.getElementById(mapping[key]);
    var value = element ? String(element.value || '').trim() : '';
    if (value) filters[key] = value;
  });
  return filters;
}

function setCustomerFilterInputs(filters) {
  var mapping = {
    country: 'filterCountry', business_role: 'filterBusinessRole', field: 'filterField', level: 'filterLevel',
    has_judgment: 'filterJudgment', next_state: 'filterNextState', days_min: 'filterDaysMin',
    days_max: 'filterDaysMax', last_from: 'filterLastFrom', last_to: 'filterLastTo', tag: 'filterTag',
    source: 'filterSource'
  };
  Object.keys(mapping).forEach(function(key) {
    var element = document.getElementById(mapping[key]);
    if (element) element.value = (filters || {})[key] || '';
  });
}

function applyCustomerFilters() {
  customerFilters = getCustomerFilterValues();
  customerPage = 1;
  if (window.trosaDesktop?.isDesktop && !document.getElementById('customerAdvancedFilters').hidden) toggleCustomerFilters();
  loadCustomers();
}

function clearCustomerFilters() {
  customerFilters = {};
  setCustomerFilterInputs({});
  customerPage = 1;
  loadCustomers();
}

function renderCustomerActiveFilters(filters) {
  var element = document.getElementById('customerActiveFilters');
  if (!element) return;
  var query = getCustomerSearchQuery();
  var searchChip = query
    ? '<span class="customer-search-chip">搜索：' + escapeHtml(query) +
      '<button type="button" class="customer-search-chip-clear" aria-label="清除搜索" onclick="clearCustomerSearch()">×</button></span>'
    : '';
  var filterChips = (filters || []).map(function(item) { return '<span>' + escapeHtml(item) + '</span>'; }).join('');
  var filterCount = Object.keys(customerFilters || {}).filter(function(key) { return customerFilters[key] !== ''; }).length;
  if (window.trosaDesktop?.isDesktop && filterCount && !filterChips) filterChips = '<span>筛选 · ' + filterCount + '</span>';
  var clearButton = window.trosaDesktop?.isDesktop && filterCount
    ? '<button type="button" class="customer-clear-filters" aria-label="清除筛选" title="清除筛选" onclick="clearCustomerFilters()">' + uiIcon('close') + '</button>' : '';
  element.innerHTML = searchChip + filterChips + clearButton;
}

function clearCustomerSearch() {
  var input = document.getElementById('globalPageSearch');
  if (input) input.value = '';
  customerPage = 1;
  loadCustomers();
}

async function loadCustomers(options) {
  if (isLedgerView(customerView)) {
    setCustomerMode('ledger');
    return loadLedger(options);
  }
  setCustomerMode('legacy');
  _pageDataLoadedAt = Date.now();
  options = options || {};
  syncCustomersRoute();
  var loadToken = ++_customerLoadToken;
  var requestedView = customerView;
  var scrollY = options.preservePosition ? window.scrollY : null;
  var search = getCustomerSearchQuery();
  var customerTable = document.getElementById('customerTableBody');
  setListPending(customerTable, true);
  try {
    renderSavedCustomerViews();
    var params = new URLSearchParams({ search: search, view: customerView, page: String(customerPage), per_page: customerView === 'priority' ? '100' : '30', sort: 'updated_at', order: 'desc' });
    var debugParams = new URLSearchParams(window.location.search);
    var debugRowCount = debugParams.has('motion_debug') ? Math.min(300, Math.max(0, Number(debugParams.get('motion_rows')) || 0)) : 0;
    if (debugRowCount) {
      params.set('page', '1');
      params.set('per_page', String(Math.min(100, debugRowCount)));
    }
    Object.keys(customerFilters || {}).forEach(function(key) { if (customerFilters[key] !== '') params.set(key, customerFilters[key]); });
    if (debugParams.get('motion_state') === 'customer_error') throw new Error('QA simulated customer failure');
    var data = await api('/api/customers?' + params.toString());
    if (debugRowCount > 100 && Number(data.total || 0) > 100) {
      var pageRequests = [];
      for (var debugPage = 2; debugPage <= Math.ceil(debugRowCount / 100); debugPage++) {
        var pageParams = new URLSearchParams(params);
        pageParams.set('page', String(debugPage));
        pageRequests.push(api('/api/customers?' + pageParams.toString()));
      }
      var extraPages = await Promise.all(pageRequests);
      extraPages.forEach(function(pageData) { data.customers = data.customers.concat(pageData.customers || []); });
      data.customers = data.customers.slice(0, debugRowCount);
      data.total = data.customers.length;
      data.page = 1;
      data.pages = 1;
    }
    if (loadToken !== _customerLoadToken || requestedView !== customerView) return;
    await renderCustomerTable('customerTableBody', data.customers, 'existing');
    initCustomerPrioritySorting();
    renderCustomerActiveFilters(data.interpreted_filters || []);
    renderCustomerPagination(data);
    applyCustomerColumnVisibility();
    if (scrollY !== null) requestAnimationFrame(function() { window.scrollTo(0, scrollY); });
  } catch(e) {
    if (loadToken === _customerLoadToken && customerTable) {
      customerTable.innerHTML = '<div class="empty-state list-error-state"><p>客户列表暂时无法加载</p><button class="btn btn-sm" type="button" onclick="loadCustomers()">重新加载</button></div>';
      renderCustomerPagination({ total: 0 });
    }
  } finally {
    if (loadToken === _customerLoadToken) {
      setListPending(customerTable, false);
      setTimeout(function() { updateFilterIndicator(document.querySelector('.customer-view-chips')); }, 60);
    }
  }
}

// ========== CUSTOMER LEDGER (账页) ==========
// One long scroll ordered by 最近发生, or by 添加时间 when the sort control asks
// for it (design/rooms/customers.md).  Everything here is read-only:
// GET /api/customers/ledger gives counts, segment subtotals and a light index
// (id, days, flags) for the ruler; GET /api/customers/ledger/rows returns the
// fixed-height rows currently in view.  The classic list is kept for the
// manual-order and archived views only.
var LEDGER_VIEWS = [
  { id: 'all', label: '全部' }, { id: 'uncontacted', label: '未获回复' }, { id: 'communicated', label: '已有联系' },
  { id: 'waiting', label: '等待回复' }, { id: 'silent', label: '长期未联系' }, { id: 'no_next', label: '尚无下一步' }
];
var LEDGER_SORTS = [
  { id: 'recent', label: '最近发生' },
  { id: 'created_desc', label: '最新添加' },
  { id: 'created_asc', label: '最早添加' }
];
var LEDGER_FLAG_OVERDUE = 1, LEDGER_FLAG_NO_NEXT = 2, LEDGER_FLAG_WAITING = 4, LEDGER_FLAG_SILENT = 8, LEDGER_FLAG_CONTACT = 16;
var LEDGER_BLOCK = 50;
var LEDGER_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
var ledgerController;
var LD = {
  ready: false, state: 'loading', error: null, view: 'all', query: '', token: 0, appliedToken: 0,
  total: 0, counts: null, segments: [], today: '', hints: {}, addedSort: false,
  order: [], flags: [], days: [], pos: {},
  items: [], offs: new Float64Array(1), itemOfPos: [], segOfItem: [],
  rows: {}, blocks: {}, cur: null, nodes: {}, erow: 70, hrow: 76,
  raf: 0, fetchTimer: 0, lensTimer: 0, lensPos: -1, dragging: false, refreshing: false,
  inflight: null, returnState: null
};

function isLedgerView(view) {
  return LEDGER_VIEWS.some(function(item) { return item.id === view; });
}

function isLedgerSort(sort) {
  return LEDGER_SORTS.some(function(item) { return item.id === sort; });
}

function syncLedgerSortControl() {
  document.querySelectorAll('#ledgerSort button[data-sort]').forEach(function(button) {
    button.setAttribute('aria-pressed', button.dataset.sort === customerSort ? 'true' : 'false');
  });
}

function ledgerEl(id) { return document.getElementById(id); }

function setCustomerMode(mode) {
  var page = ledgerEl('page-customers');
  if (page) page.dataset.customerMode = mode;
  document.documentElement.dataset.customerMode = mode;
  var shared = ledgerEl('customerSharedTools');
  var slot = ledgerEl('ledgerToolsSlot');
  var legacyList = ledgerEl('customerLegacyList');
  // 添加客户与列表操作坐在台账工具栏里；手动排序 / 已归档沿用页头。
  var shelf = page && page.querySelector('.customer-command-shelf');
  var workbar = page && page.querySelector('.customer-page-workbar');
  var head = ledgerEl('ledgerRoom') && ledgerEl('ledgerRoom').querySelector('.ld-head');
  var viewsRow = head && head.querySelector('.ld-views-row');
  if (shelf && workbar && head) {
    if (mode === 'ledger' && shelf.parentNode !== head) head.insertBefore(shelf, viewsRow || null);
    else if (mode !== 'ledger' && shelf.parentNode !== workbar) workbar.appendChild(shelf);
  }
  if (!shared || !slot || !legacyList) return;
  if (mode === 'ledger' && shared.parentNode !== slot) slot.appendChild(shared);
  else if (mode !== 'ledger' && shared.parentNode !== legacyList.parentNode) legacyList.parentNode.insertBefore(shared, legacyList);
}

function ledgerInit() {
  if (LD.ready) return;
  LD.ready = true;
  var scroll = ledgerEl('ledgerScroll');
  var ruler = ledgerEl('ledgerRuler');
  var room = ledgerEl('ledgerRoom');
  ['erow', 'hrow'].forEach(function(name) {
    var probe = document.createElement('div');
    probe.className = 'ld-probe';
    probe.dataset.probe = name;
    probe.style.height = 'var(--ld-' + name + ')';
    room.appendChild(probe);
  });
  scroll.addEventListener('scroll', function() { ledgerSchedulePaint(); }, { passive: true });
  scroll.addEventListener('keydown', ledgerKeydown);
  scroll.addEventListener('pointermove', function(event) {
    if (event.pointerType === 'touch' || event.pointerType === 'pen') return;
    if (window.trosaDesktop?.isDesktop) return;
    var node = event.target.closest && event.target.closest('.ld-ent');
    if (node && Number(node.dataset.id) !== LD.cur) ledgerSetCursor(Number(node.dataset.id), { noReveal: true });
  });
  scroll.addEventListener('click', function(event) {
    var open = event.target.closest('[data-ld-open]');
    if (open) { ledgerOpen(Number(open.dataset.ldOpen)); return; }
    var archive = event.target.closest('[data-ld-archive]');
    if (archive) { ledgerArchive(Number(archive.dataset.ldArchive)); return; }
    var node = event.target.closest('.ld-ent');
    if (!node) return;
    ledgerSetCursor(Number(node.dataset.id), { noReveal: true });
    scroll.focus({ preventScroll: true });
    if (window.trosaDesktop?.isDesktop) ledgerOpen(Number(node.dataset.id));
  });
  scroll.addEventListener('dblclick', function(event) {
    var node = event.target.closest('.ld-ent');
    if (node && !window.trosaDesktop?.isDesktop) ledgerOpen(Number(node.dataset.id));
  });
  // 标尺在页面隐藏时可能被画在 0 宽的画布上；拿到尺寸后补画，否则会拉伸成一整块色。
  if (window.ResizeObserver) new ResizeObserver(function() { drawLedgerRuler(); }).observe(ruler);
  ruler.addEventListener('pointerdown', function(event) {
    LD.dragging = true;
    try { ruler.setPointerCapture(event.pointerId); } catch (ignore) {}
    ledgerScrub(event);
  });
  ruler.addEventListener('pointermove', ledgerScrub);
  ruler.addEventListener('pointerleave', function() { if (!LD.dragging) ledgerEl('ledgerLens').classList.remove('is-on'); });
  var endDrag = function(event) {
    LD.dragging = false;
    ledgerEl('ledgerLens').classList.remove('is-on');
    try { ruler.releasePointerCapture(event.pointerId); } catch (ignore) {}
  };
  ruler.addEventListener('pointerup', endDrag);
  ruler.addEventListener('pointercancel', endDrag);
  room.addEventListener('click', function(event) {
    var action = event.target.closest('[data-ld-act]');
    if (!action) return;
    var name = action.dataset.ldAct;
    if (name === 'retry') {
      var retried = loadLedger();
      if (retried && retried.then) retried.then(function() {
        if (currentPage !== 'customers') return;
        var again = ledgerEl('ledgerState').querySelector('[data-ld-act="retry"]');
        if (again) again.focus({ preventScroll: true });
        else if (LD.state === 'ok' && ledgerEl('ledgerScroll')) ledgerEl('ledgerScroll').focus({ preventScroll: true });
      });
    }
    else if (name === 'retry-rows') {
      var keepFocus = document.activeElement === action;
      LD.blocks = {}; ledgerNotice(''); ledgerEnsureRows();
      if (keepFocus) ledgerEl('ledgerScroll').focus({ preventScroll: true });
    }
    else if (name === 'clear-search') { clearCustomerSearch(); var box = ledgerEl('ledgerSearch'); if (box) box.focus(); }
    else if (name === 'clear-filters') clearCustomerFilters();
    else if (name === 'all-view') {
      setCustomerView('all');
      ledgerEl('ledgerScroll').focus({ preventScroll: true });
    }
    else if (name === 'add') openAddCustomerModal();
    else if (name === 'open') ledgerOpen(Number(action.dataset.id));
    else if (name === 'archive') ledgerArchive(Number(action.dataset.id));
  });
  ledgerEl('ledgerViews').addEventListener('click', function(event) {
    var button = event.target.closest('button[data-view]');
    if (button) setCustomerView(button.dataset.view);
  });
  syncLedgerSortControl();
  var input = ledgerEl('ledgerSearch');
  var timer = 0;
  var composing = false;
  var intent = 0, pending;
  function cancelSearch() {
    ++intent;
    clearTimeout(timer);
    if (pending && pending.token === LD.token) ledgerController?.abort();
    pending = null;
  }
  function searchNow() {
    clearTimeout(timer);
    var query = input.value.trim();
    var global = ledgerEl('globalPageSearch');
    if (global) global.value = input.value;
    customerPage = 1;
    if (pending && pending.query === query && pending.token === LD.token) return pending.promise;
    // 视图切换或回车已经为同一个词发起读取：等它的结果，不再重复取一次。
    if (LD.inflight && LD.inflight.token === LD.token && LD.inflight.query === query && LD.inflight.view === customerView) return LD.inflight.promise;
    if (LD.appliedToken === LD.token && LD.state === 'ok' && LD.query === query && LD.view === customerView && !LD.refreshing) {
      ledgerEnsureRows();
      return Promise.resolve(LD.order[0]);
    }
    var promise = loadLedger();
    pending = { query: query, token: LD.token, promise: promise };
    promise.finally(function() { if (pending?.promise === promise) pending = null; });
    return promise;
  }
  function schedule() {
    cancelSearch();
    // 词一改就同步给路由和列表状态：紧接着切筛选、回车，读到的都是最新的词。
    var global = ledgerEl('globalPageSearch');
    if (global) global.value = input.value;
    ledgerEl('ledgerSearchBox').classList.toggle('has-text', !!input.value);
    if (!composing) timer = setTimeout(searchNow, window.trosaDesktop?.isDesktop ? 130 : 220);
  }
  input.addEventListener('blur', function() { ++intent; });
  input.addEventListener('compositionstart', function() { composing = true; cancelSearch(); });
  input.addEventListener('compositionend', function() { composing = false; schedule(); });
  input.addEventListener('input', function(event) {
    if (event.isComposing) composing = true;
    schedule();
  });
  input.addEventListener('keydown', function(event) {
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      scroll.focus({ preventScroll: true });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (event.repeat) return;
      // Searching for a name and pressing Enter opens the best match; with an empty box it just enters the list.
      var openIntent = ++intent;
      var query = input.value.trim();
      if (!query) { scroll.focus({ preventScroll: true }); return; }
      rememberRecentSearchTerm(input.value);
      clearTimeout(timer);
      var global = ledgerEl('globalPageSearch');
      if (global) global.value = input.value;
      // The list already answers this exact query: open the best match without searching again.
      if (LD.appliedToken === LD.token && LD.query === query && LD.state === 'ok' && !LD.refreshing && ledgerEl('ledgerNotice').hidden && LD.order.length) {
        ledgerOpen(LD.order[0]);
        return;
      }
      var result = searchNow();
      var token = LD.token;
      result.then(function(firstId) {
        if (firstId != null && openIntent === intent && token === LD.token &&
            input.value.trim() === query && LD.query === query) ledgerOpen(firstId);
      });
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (input.value) { input.value = ''; input.dispatchEvent(new Event('input')); }
      else scroll.focus({ preventScroll: true });
    }
  });
  ledgerEl('ledgerSearchClear').addEventListener('click', function() {
    input.value = '';
    input.dispatchEvent(new Event('input'));
    input.focus();
  });
  window.addEventListener('resize', function() {
    if (currentPage !== 'customers' || !isLedgerView(customerView)) return;
    ledgerReflow();
  });
  // 详情关掉后把列表接回原处：同一行、同一个滚动锚点、同一个焦点。
  var modal = document.getElementById('customerEditModal');
  if (modal && window.MutationObserver) {
    var wasOpen = modal.classList.contains('show');
    new MutationObserver(function() {
      var open = modal.classList.contains('show');
      if (wasOpen && !open) requestAnimationFrame(function() { requestAnimationFrame(ledgerRestoreReturn); });
      wasOpen = open;
    }).observe(modal, { attributes: true, attributeFilter: ['class'] });
  }
}

// 以“顶部可见条目 + 行内偏移”记滚动锚点：行高或窗口高度变化后仍落在同一行。
function ledgerAnchor(top) {
  if (!LD.items.length) return null;
  var at = ledgerFind(Math.max(0, top));
  return { item: at, offset: Math.max(0, top - LD.offs[at]) };
}

function ledgerReflow() {
  var scroll = ledgerEl('ledgerScroll');
  if (!LD.items.length) { ledgerFit(); ledgerLayout(true, 0); return; }
  var top = scroll.scrollTop;
  var anchor = ledgerAnchor(top);
  var erow = LD.erow, hrow = LD.hrow;
  ledgerFit();
  ledgerMeasure();
  ledgerLayout(true, 0);
  var target = LD.erow === erow && LD.hrow === hrow ? top : LD.offs[anchor.item] + anchor.offset;
  scroll.scrollTop = Math.max(0, Math.min(target, Math.max(0, LD.offs[LD.items.length] - scroll.clientHeight)));
  ledgerPaint();
  if (LD.returnState) {
    LD.returnState.top = scroll.scrollTop;
    LD.returnState.anchor = ledgerAnchor(scroll.scrollTop);
    LD.returnState.height = scroll.clientHeight;
  }
}

function ledgerRememberReturn(id) {
  var scroll = ledgerEl('ledgerScroll');
  if (!scroll) return;
  var active = document.activeElement;
  LD.returnState = {
    id: id, view: customerView, query: LD.query, cur: LD.cur,
    top: scroll.scrollTop, anchor: ledgerAnchor(scroll.scrollTop), height: scroll.clientHeight,
    erow: LD.erow, hrow: LD.hrow,
    focus: active && active !== document.body && active !== document.documentElement ? active : null
  };
}

function ledgerRestoreReturn() {
  var state = LD.returnState;
  LD.returnState = null;
  if (!state || currentPage !== 'customers' || !isLedgerView(customerView) || LD.state !== 'ok') return;
  if (customerView !== state.view) return;
  var scroll = ledgerEl('ledgerScroll');
  if (!scroll || !LD.items.length) return;
  var target = state.erow === LD.erow && state.hrow === LD.hrow && state.height === scroll.clientHeight
    ? state.top
    : (state.anchor && LD.offs[state.anchor.item] != null ? LD.offs[state.anchor.item] + state.anchor.offset : state.top);
  target = Math.max(0, Math.min(target, Math.max(0, LD.offs[LD.items.length] - scroll.clientHeight)));
  if (Math.abs(scroll.scrollTop - target) > 1) {
    scroll.scrollTop = target;
    ledgerPaint();
  }
  if (LD.pos[state.cur] != null && LD.cur !== state.cur) ledgerSetCursor(state.cur, { noReveal: true });
  if (state.focus && state.focus.isConnected && document.activeElement !== state.focus &&
      !document.querySelector('.modal-overlay.show')) {
    state.focus.focus({ preventScroll: true });
  }
}

function ledgerFit() {
  var room = ledgerEl('ledgerRoom');
  if (!room || room.offsetParent === null) return;
  var bot = ledgerEl('roomBot');
  var top = room.getBoundingClientRect().top + window.scrollY;
  var height = Math.floor(window.innerHeight - top - (bot ? bot.offsetHeight : 0) - 12);
  // Very short windows (200% zoom, landscape phones): keep a usable list and let
  // the page scroll instead of squeezing the sheet.
  room.classList.toggle('is-clamped', height < 420);
  room.style.setProperty('--ld-h', Math.max(420, height) + 'px');
}

function ledgerMeasure() {
  var erow = document.querySelector('#ledgerRoom .ld-probe[data-probe="erow"]');
  var hrow = document.querySelector('#ledgerRoom .ld-probe[data-probe="hrow"]');
  LD.erow = (erow && erow.offsetHeight) || 70;
  LD.hrow = (hrow && hrow.offsetHeight) || 76;
}

function ledgerCriteria() {
  return !!(getCustomerSearchQuery() || Object.keys(customerFilters || {}).some(function(key) { return customerFilters[key] !== ''; }));
}

function loadLedger(options) {
  options = options || {};
  ledgerInit();
  _pageDataLoadedAt = Date.now();
  syncCustomersRoute();
  var token = ++LD.token;
  ledgerController?.abort();
  ledgerController = new AbortController();
  var signal = ledgerController.signal;
  LD.view = customerView;
  LD.query = getCustomerSearchQuery();
  var scroll = ledgerEl('ledgerScroll');
  var input = ledgerEl('ledgerSearch');
  if (input && document.activeElement !== input && input.value !== LD.query) input.value = LD.query;
  ledgerEl('ledgerSearchBox').classList.toggle('has-text', !!(input && input.value));
  renderSavedCustomerViews();
  ledgerFit();
  var keep = options.preservePosition && LD.state === 'ok' ? { cur: LD.cur, top: scroll.scrollTop } : null;
  var hadContent = LD.state === 'ok' && LD.items.length > 0;
  if (!hadContent) ledgerShowState('loading');
  else LD.refreshing = true;
  scroll.setAttribute('aria-busy', 'true');
  ledgerNotice('');
  var promise = ledgerFetch(token, signal, keep, hadContent);
  LD.inflight = { token: token, query: LD.query, view: LD.view, promise: promise };
  return promise;
}

async function ledgerFetch(token, signal, keep, hadContent) {
  var scroll = ledgerEl('ledgerScroll');
  try {
    var params = new URLSearchParams({ view: customerView });
    if (customerSort === 'created_desc' || customerSort === 'created_asc') {
      params.set('sort', 'created_at');
      params.set('order', customerSort === 'created_asc' ? 'asc' : 'desc');
    }
    if (LD.query) params.set('search', LD.query);
    Object.keys(customerFilters || {}).forEach(function(key) { if (customerFilters[key] !== '') params.set(key, customerFilters[key]); });
    if (new URLSearchParams(window.location.search).get('motion_state') === 'customer_error') throw new Error('QA simulated customer failure');
    var data = await api('/api/customers/ledger?' + params.toString(), { silentError: true, signal: signal });
    if (token !== LD.token || signal.aborted) return;
    if (data === null) {
      var expired = new Error('登录已过期');
      expired.kind = 'auth';
      throw expired;
    }
    ledgerApply(data, keep);
    LD.appliedToken = token;
    return LD.order[0];
  } catch (error) {
    if (token !== LD.token || signal.aborted) return;
    LD.refreshing = false;
    if (hadContent) {
      ledgerNotice('刷新失败，显示的是上一次读取的客户。', true);
    } else {
      LD.error = ledgerDescribeError(error);
      ledgerShowState('error');
    }
    scroll.setAttribute('aria-busy', 'false');
  } finally {
    if (LD.inflight && LD.inflight.token === token) LD.inflight = null;
  }
}

function ledgerDescribeError(error) {
  var kind = (error && error.kind) || '';
  var status = Number(error && error.status) || 0;
  if (kind === 'auth') return { code: '登录 · 登录已过期', title: '需要重新登录', text: '登录后回到客户列表即可，已保存的客户都还在。' };
  if (kind === 'network' || isApiNetworkError(error)) return { code: '网络 · 无法连接服务', title: '客户列表暂时无法加载', text: '这不是「没有客户」：网络出了问题，已保存的客户都还在。请检查网络后重试。' };
  if (kind === 'parse') return { code: '解析 · 服务返回的数据不完整', title: '客户列表暂时无法加载', text: '这不是「没有客户」：服务返回的内容无法读取，已保存的客户都还在。' };
  if (status === 403) return { code: '权限 · HTTP 403', title: '没有权限查看客户列表', text: '当前账号不能读取客户。请联系管理员，或换一个有权限的账号。' };
  if (status) return { code: '服务 · 服务暂无响应（HTTP ' + status + '）', title: '客户列表暂时无法加载', text: '这不是「没有客户」：服务出了问题，已保存的客户都还在。' };
  return { code: '错误 · ' + ((error && error.message) || '未知错误'), title: '客户列表暂时无法加载', text: '这不是「没有客户」：读取没有完成，已保存的客户都还在。' };
}

function ledgerApply(data, keep) {
  LD.counts = data.counts || null;
  LD.total = Number(data.total || 0);
  LD.today = data.today || '';
  LD.segments = data.segments || [];
  LD.hints = data.same_name_hints || {};
  LD.addedSort = data.sort === 'created_at';
  ledgerEl('ledgerRoom').classList.toggle('is-added-sort', LD.addedSort);
  var index = data.index || [];
  LD.order = index.map(function(entry) { return entry[0]; });
  LD.days = index.map(function(entry) { return entry[1]; });
  LD.flags = index.map(function(entry) { return entry[2]; });
  LD.pos = {};
  LD.order.forEach(function(id, position) { LD.pos[id] = position; });
  LD.rows = {};
  LD.blocks = {};
  LD.refreshing = false;
  ledgerEl('ledgerScroll').setAttribute('aria-busy', 'false');
  renderCustomerActiveFilters(data.interpreted_filters || []);
  ledgerRenderViews();
  syncLedgerSortControl();
  var selectedView = LEDGER_VIEWS.filter(function(item) { return item.id === LD.view; })[0];
  var sortLabel = LD.addedSort ? (data.order === 'asc' ? '最早添加' : '最新添加') : '';
  ledgerEl('ledgerLive').textContent = (selectedView ? selectedView.label : '客户') +
    (sortLabel ? '，按' + sortLabel : '') + '，共 ' + LD.total + ' 位客户';
  if (!LD.total) {
    LD.cur = null;
    LD.items = [];
    var kind = ledgerCriteria() ? 'none' : (LD.view !== 'all' ? 'none-view' : 'empty');
    ledgerShowState(kind);
    ledgerLayout(true);
    return;
  }
  ledgerHideState();
  ledgerBuildItems();
  var fallback = LD.archiveFallback != null && LD.pos[LD.archiveFallback] != null ? LD.archiveFallback : LD.order[0];
  LD.cur = keep && keep.cur != null && LD.pos[keep.cur] != null ? keep.cur : (keep ? fallback : LD.order[0]);
  LD.archiveFallback = null;
  ledgerLayout(true, keep ? keep.top : 0);
  if (LD.query && window.trosaDesktop?.isDesktop) {
    clearTimeout(LD.fetchTimer);
    ledgerEnsureRows();
  }
}

function ledgerBuildItems() {
  LD.items = [];
  LD.itemOfPos = [];
  LD.segOfItem = [];
  LD.segments.forEach(function(segment, segmentIndex) {
    LD.items.push({ g: segmentIndex });
    LD.segOfItem.push(segmentIndex);
    for (var position = segment.start; position < segment.start + segment.count; position++) {
      LD.itemOfPos[position] = LD.items.length;
      LD.items.push({ p: position });
      LD.segOfItem.push(segmentIndex);
    }
  });
}

function ledgerLayout(reset, top) {
  ledgerFit();
  ledgerMeasure();
  var host = ledgerEl('ledgerHost');
  var scroll = ledgerEl('ledgerScroll');
  Object.keys(LD.nodes).forEach(function(key) { LD.nodes[key].remove(); });
  LD.nodes = {};
  LD.offs = new Float64Array(LD.items.length + 1);
  for (var i = 0; i < LD.items.length; i++) LD.offs[i + 1] = LD.offs[i] + (LD.items[i].g != null ? LD.hrow : LD.erow);
  host.style.height = LD.offs[LD.items.length] + 'px';
  if (reset) scroll.scrollTop = Math.min(top || 0, Math.max(0, LD.offs[LD.items.length] - scroll.clientHeight));
  ledgerPaint();
}

function ledgerFind(px) {
  var lo = 0, hi = LD.items.length - 1;
  while (lo < hi) {
    var mid = (lo + hi + 1) >> 1;
    if (LD.offs[mid] <= px) lo = mid; else hi = mid - 1;
  }
  return Math.max(0, lo);
}

function ledgerSchedulePaint() {
  if (LD.raf) return;
  LD.raf = requestAnimationFrame(function() { LD.raf = 0; ledgerPaint(); });
}

function ledgerPaint() {
  var host = ledgerEl('ledgerHost');
  var scroll = ledgerEl('ledgerScroll');
  if (!LD.items.length) { drawLedgerRuler(); ledgerRunning(); return; }
  var over = 420, top = scroll.scrollTop, height = scroll.clientHeight;
  var first = ledgerFind(Math.max(0, top - over)), last = ledgerFind(top + height + over);
  Object.keys(LD.nodes).forEach(function(key) {
    if (Number(key) < first || Number(key) > last) { LD.nodes[key].remove(); delete LD.nodes[key]; }
  });
  for (var i = first; i <= last; i++) {
    if (LD.nodes[i]) continue;
    var node = ledgerRenderItem(i);
    node.style.top = LD.offs[i] + 'px';
    node.style.height = (LD.offs[i + 1] - LD.offs[i]) + 'px';
    host.appendChild(node);
    LD.nodes[i] = node;
  }
  ledgerSyncActive();
  ledgerRunning();
  drawLedgerRuler();
  clearTimeout(LD.fetchTimer);
  LD.fetchTimer = setTimeout(ledgerEnsureRows, LD.dragging ? 90 : 20);
}

function ledgerRelative(days) {
  if (days === null || days === undefined) return '尚无记录';
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 14) return days + ' 天前';
  if (days < 60) return Math.round(days / 7) + ' 周前';
  if (days < 365) return Math.round(days / 30) + ' 个月前';
  return Math.floor(days / 365) + ' 年前';
}

function ledgerRowWhen(row) {
  if (LD.addedSort) {
    var when = row.first_contact_date ? '首次联系 ' + row.first_contact_date
      : (row.created_date ? '添加于 ' + row.created_date : '无添加时间');
    return { text: when, title: when };
  }
  return {
    text: ledgerRelative(row.days),
    title: row.event_date || '尚无沟通记录'
  };
}

function ledgerDue(row) {
  if (!row.next_task_date) return { text: '尚无下一步', cls: 'none' };
  var days = row.next_task_days;
  var parts = String(row.next_task_date).split('-');
  var date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  var short = window.trosaDesktop?.isDesktop ? (date.getMonth() + 1) + '月' + date.getDate() + '日' : (date.getMonth() + 1) + '/' + date.getDate();
  if (days === null || days === undefined) return { text: short, cls: 'later' };
  if (days < 0) return { text: '逾期 ' + (-days) + ' 天', cls: 'over' };
  if (days === 0) return { text: '今天', cls: 'soon' };
  if (days === 1) return { text: '明天', cls: 'soon' };
  if (days < 7) return { text: LEDGER_WEEKDAYS[date.getDay()], cls: 'soon' };
  return { text: short, cls: 'later' };
}

function ledgerGroupHtml(segment) {
  var parts = ['<b>' + segment.count + (window.trosaDesktop?.isDesktop ? '' : ' 家') + '</b>'];
  if (segment.overdue) parts.push('<span class="ld-over">' + statusGlyph('alert', '逾期 ' + segment.overdue + ' 家', segment.overdue) + '</span>');
  if (segment.waiting) parts.push(statusGlyph('wait', '等待回复 ' + segment.waiting + ' 家', segment.waiting));
  if (segment.no_next && !window.trosaDesktop?.isDesktop) parts.push(statusGlyph('none', '尚无下一步 ' + segment.no_next + ' 家', segment.no_next));
  if (segment.silent) parts.push(statusGlyph('clock', '长期未联系 ' + segment.silent + ' 家', segment.silent));
  if (window.trosaDesktop?.isDesktop) {
    var group = segment.label === '最近联系' && LD.segments.length === 1 ? '客户' : segment.label;
    return '<span class="ld-identity"><span class="ld-gl">' + escapeHtml(group) + '</span><span class="ld-gr">' + parts.join(' · ') +
      '</span></span><span class="ld-col-next">下一步</span><span class="ld-col-last">' + (LD.addedSort ? '首次 / 添加' : '最近联系') + '</span>';
  }
  return '<span class="ld-gl">' + escapeHtml(segment.label) + '</span><span class="ld-gr">' + parts.join(' · ') + '</span>';
}

function ledgerDuplicateHtml(id) {
  // A search shows one row per same-name company; say what it stands for.
  var hint = LD.hints[id];
  if (!hint || !hint.count) return '';
  var tail = hint.has_activity ? '<em>（含沟通）</em>' : '';
  return '<span class="ld-dup">另有 ' + hint.count + ' 条同名记录' + tail + '</span>';
}

// 选中行公司名下的那一笔：起笔略重、行笔轻提、收笔出锋。只在选中移动时从左写到右。
var LEDGER_INK = '<svg class="ld-ink" viewBox="0 0 120 8" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="M1.4 4.6C3.6 2.2 9.5 1.7 19 2.4C40 3.6 62 2.3 84 2.7C98 2.9 110 2.6 119 1.9C112 3.9 100 4.6 86 4.8C62 5.1 40 5.4 22 5.3C13 5.2 5.5 5.9 1.4 4.6Z"/></svg>';

function ledgerRowHtml(row) {
  var due = ledgerDue(row);
  var query = LD.query;
  var company = row.company || '未命名公司';
  var when = ledgerRowWhen(row);
  var what = LD.addedSort
    ? (row.waiting_reply ? statusGlyph('wait', '等待回复') : (row.has_contact ? statusGlyph('done', '已有联系') : statusGlyph('none', '未获回复')))
    : (row.days === null ? '' : (row.waiting_reply ? statusGlyph('wait', '等待回复') : (row.has_contact ? statusGlyph('done', '已有联系') : statusGlyph('none', '未获回复'))));
  if (window.trosaDesktop?.isDesktop && !LD.addedSort && row.has_contact && !row.waiting_reply) what = '';
  var whenText = window.trosaDesktop?.isDesktop && !LD.addedSort && row.days == null ? '' : when.text;
  var shownCountry = countryDisplayName(row.country);
  var cf = [shownCountry, row.field, customerSourceLabel(row.source)].filter(Boolean).join(' · ') || (window.trosaDesktop?.isDesktop ? '' : '—');
  var cfTitle = row.country && shownCountry !== String(row.country).trim() ? ' title="' + escapeHtml(row.country) + '"' : '';
  var dup = ledgerDuplicateHtml(row.id);
  var snippet = '';
  var isHit = false;
  // A company-name hit is already shown (and marked) on the line above; say where else it matched.
  if (row.match && query && row.match.indexOf('公司名称 · ') !== 0) {
    var cut = row.match.indexOf(' · ');
    var hitKind = cut > 0 ? row.match.slice(0, cut) : '';
    var hitValue = cut > 0 ? row.match.slice(cut + 3) : row.match;
    snippet = '<span class="ld-hit-k">' + escapeHtml(window.trosaDesktop?.isDesktop ? hitKind || '匹配' : '匹配' + hitKind) + '</span><span class="ld-hit-v">' + highlightSearchText(hitValue, query) + '</span>';
    isHit = true;
  } else if (row.activity_snippet || row.activity_kind) {
    snippet = escapeHtml([row.activity_kind, row.activity_snippet].filter(Boolean).join(' · '));
  } else if (!window.trosaDesktop?.isDesktop) {
    snippet = '尚无沟通记录';
  }
  var next = row.next_task_date
    ? '<span class="ld-nx ' + (due.cls === 'over' ? 'is-over' : '') + '"><em>' +
        (due.cls === 'over' ? statusGlyph('alert', due.text, due.text) : escapeHtml(due.text)) +
        '</em><span class="ld-nx-t" title="' + escapeHtml(row.next_task_title || '') + '">' + escapeHtml(row.next_task_title || '已安排') + '</span></span>'
    : '<span class="ld-nx is-none">' + statusGlyph('none', '尚无下一步') + '</span>';
  return '<i class="ld-lit"></i>' +
    '<div class="ld-l1"><span class="ld-name"><span class="ld-co" title="' + escapeHtml(company) + '">' + highlightSearchText(company, query) + '</span>' + LEDGER_INK + '</span>' + dup +
    (cf ? '<span class="ld-cf"' + cfTitle + '>' + highlightSearchText(cf, query) + '</span>' : '') +
    '<i class="ld-lead"></i>' +
    '<span class="ld-wh" title="' + escapeHtml(when.title) + '">' + escapeHtml(whenText) + (what ? '<i>' + what + '</i>' : '') + '</span></div>' +
    '<div class="ld-l2">' + (snippet ? '<span class="ld-sn' + (isHit ? ' is-hit' : '') + '">' + snippet + '</span>' : '') + next + '</div>' +
    '<div class="ld-row-acts"><button class="ld-open" type="button" tabindex="-1" data-ld-open="' + row.id + '">打开 <kbd>↵</kbd></button>' +
    '<button class="ld-quiet" type="button" tabindex="-1" aria-label="归档客户" data-tip="归档客户" data-ld-archive="' + row.id + '">' + rowGlyph('archive', '归档') + '</button></div>';
}

function ledgerRenderItem(itemIndex) {
  var item = LD.items[itemIndex];
  var node = document.createElement('div');
  if (item.g != null) {
    node.className = 'ld-grp';
    node.setAttribute('role', 'presentation');
    node.innerHTML = ledgerGroupHtml(LD.segments[item.g]);
    return node;
  }
  var id = LD.order[item.p];
  node.className = 'ld-ent';
  node.id = 'ld-e-' + id;
  node.dataset.id = id;
  node.dataset.pos = item.p;
  node.setAttribute('role', 'option');
  node.setAttribute('aria-posinset', String(item.p + 1));
  node.setAttribute('aria-setsize', String(LD.total));
  ledgerFillRow(node, id);
  return node;
}

function ledgerFillRow(node, id) {
  var row = LD.rows[id];
  var current = id === LD.cur;
  node.classList.toggle('is-cur', current);
  node.setAttribute('aria-selected', current ? 'true' : 'false');
  if (!row) {
    node.classList.add('is-pending');
    node.setAttribute('aria-label', '正在读取客户');
    node.innerHTML = '<div class="ld-l1"><span class="ld-sk ld-sk-name"></span><i class="ld-lead"></i><span class="ld-sk ld-sk-when"></span></div><div class="ld-l2"><span class="ld-sk ld-sk-line"></span></div>';
    return;
  }
  node.classList.remove('is-pending');
  if (row.missing) {
    node.classList.add('is-missing');
    node.setAttribute('aria-label', '这位客户已变化，请刷新');
    node.innerHTML = '<div class="ld-l1"><span class="ld-co">这位客户已变化</span><i class="ld-lead"></i><span class="ld-wh">刷新后可见</span></div>';
    return;
  }
  var due = ledgerDue(row);
  var hint = LD.hints[row.id];
  node.setAttribute('aria-label', [row.company,
    hint && hint.count ? '另有 ' + hint.count + ' 条同名记录' : '',
    countryDisplayName(row.country), ledgerRowWhen(row).text, due.text, row.next_task_title].filter(Boolean).join('，'));
  node.innerHTML = ledgerRowHtml(row);
}

function ledgerNotice(message, withRetry) {
  var notice = ledgerEl('ledgerNotice');
  if (!notice) return;
  notice.hidden = !message;
  notice.innerHTML = message ? '<span>' + escapeHtml(message) + '</span><button type="button" class="ld-link" data-ld-act="' + (withRetry === 'rows' ? 'retry-rows' : 'retry') + '">重试</button>' : '';
}

function ledgerEnsureRows() {
  if (!LD.items.length || LD.refreshing) return;
  var scroll = ledgerEl('ledgerScroll');
  var top = scroll.scrollTop, height = scroll.clientHeight;
  var first = ledgerFind(Math.max(0, top - 200)), last = ledgerFind(top + height + 200);
  var wanted = {};
  for (var i = first; i <= last; i++) {
    var item = LD.items[i];
    if (item && item.p != null) wanted[Math.floor(item.p / LEDGER_BLOCK)] = true;
  }
  Object.keys(wanted).forEach(function(block) { ledgerLoadBlock(Number(block)); });
}

async function ledgerLoadBlock(block) {
  if (LD.refreshing || LD.blocks[block]) return;
  var ids = LD.order.slice(block * LEDGER_BLOCK, (block + 1) * LEDGER_BLOCK);
  if (!ids.length) return;
  LD.blocks[block] = 'loading';
  var token = LD.token;
  var params = new URLSearchParams({ ids: ids.join(',') });
  if (LD.query) params.set('search', LD.query);
  try {
    var data = await api('/api/customers/ledger/rows?' + params.toString(), { silentError: true, signal: ledgerController?.signal });
    if (token !== LD.token) return;
    var rows = (data && data.rows) || [];
    rows.forEach(function(row) { LD.rows[row.id] = row; });
    ids.forEach(function(id) { if (!LD.rows[id]) LD.rows[id] = { id: id, missing: true }; });
    LD.blocks[block] = 'done';
    ledgerRefreshNodes();
    if (LD.lensPos >= 0) ledgerShowLens(LD.lensPos, null);
  } catch (error) {
    if (token !== LD.token) return;
    LD.blocks[block] = 'failed';
    ledgerNotice('部分客户没有读取成功。', 'rows');
  }
}

function ledgerRefreshNodes() {
  Object.keys(LD.nodes).forEach(function(key) {
    var node = LD.nodes[key];
    if (node.classList.contains('ld-ent') && node.classList.contains('is-pending')) {
      var id = Number(node.dataset.id);
      if (LD.rows[id]) ledgerFillRow(node, id);
    }
  });
  ledgerDockUpdate();
  ledgerSyncActive();
}

function ledgerSyncActive() {
  var scroll = ledgerEl('ledgerScroll');
  var node = LD.cur != null ? ledgerEl('ld-e-' + LD.cur) : null;
  if (node) scroll.setAttribute('aria-activedescendant', node.id);
  else scroll.removeAttribute('aria-activedescendant');
}

function ledgerSetCursor(id, options) {
  options = options || {};
  if (id == null || LD.pos[id] == null) return;
  var previous = LD.cur;
  LD.cur = id;
  [previous, id].forEach(function(value) {
    var node = value != null ? ledgerEl('ld-e-' + value) : null;
    if (node) {
      node.classList.toggle('is-cur', value === id);
      node.setAttribute('aria-selected', value === id ? 'true' : 'false');
    }
  });
  if (previous !== id) ledgerInkCursor(ledgerEl('ld-e-' + id));
  if (!options.noReveal) ledgerReveal(LD.itemOfPos[LD.pos[id]]);
  ledgerSyncActive();
  ledgerRunning();
  drawLedgerRuler();
  ledgerDockUpdate();
}

// 选中移动时，公司名下的那一笔从左到右重新写一遍；快速连按只保留最后一笔，滚动重建的条目直接是写好的终态。
function ledgerInkCursor(node) {
  if (!node) return;
  var scroll = ledgerEl('ledgerScroll');
  if (scroll) scroll.querySelectorAll('.ld-ink.is-inking').forEach(function(ink) { ink.classList.remove('is-inking'); });
  var ink = node.querySelector('.ld-ink');
  if (!ink || !shouldAnimateLists()) return;
  void ink.getBoundingClientRect();
  ink.classList.add('is-inking');
}

function ledgerReveal(itemIndex) {
  var scroll = ledgerEl('ledgerScroll');
  var top = LD.offs[itemIndex], length = LD.offs[itemIndex + 1] - top;
  var start = scroll.scrollTop, height = scroll.clientHeight, target = start, pad = LD.hrow;
  if (top - pad < start) target = top - pad;
  else if (top + length + 8 > start + height) target = top + length + 8 - height;
  else return;
  scroll.scrollTo({ top: Math.max(0, target), behavior: shouldAnimateLists() ? 'smooth' : 'auto' });
}

function ledgerOpen(id) {
  if (id == null || isNaN(id)) return;
  var reader = document.getElementById('customerEditModal');
  if (window.trosaDesktop?.isDesktop && reader.classList.contains('show') &&
      _customerDetailCache && Number(_customerDetailCache.id) !== Number(id) &&
      (contactEditIsDirty() || customerModalIsDirty('customerEditModal'))) {
    ledgerSetCursor(Number(_customerDetailCache.id), { noReveal: true });
  }
  if (!reader.classList.contains('show') && LD.ready && LD.state === 'ok') ledgerRememberReturn(Number(id));
  openEditModal(id);
}

// Archiving stays a confirmed, recoverable single action (deleteCustomer); the
// cursor then lands on the neighbour instead of jumping back to the top.
async function ledgerArchive(id) {
  if (id == null || isNaN(id) || LD.pos[id] == null) return;
  var at = LD.pos[id];
  LD.archiveFallback = LD.order[at + 1] != null ? LD.order[at + 1] : LD.order[at - 1];
  // deleteCustomer reloads without awaiting, so the fallback is consumed by the
  // next ledgerApply (or expires) rather than cleared here.
  setTimeout(function() { LD.archiveFallback = null; }, 8000);
  await deleteCustomer(id);
}

function ledgerKeydown(event) {
  // ⌘F / Ctrl+F 与桌面搜索框同义：直接把光标放进列表内的搜索，不抢全局搜索的 / 和 ⌘K。
  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
    var box = ledgerEl('ledgerSearch');
    if (box) { event.preventDefault(); box.focus(); box.select(); }
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  var scroll = ledgerEl('ledgerScroll');
  if (event.key === 'Escape') {
    var search = ledgerEl('ledgerSearch');
    if (search && search.value) {
      event.preventDefault();
      search.value = '';
      search.dispatchEvent(new Event('input'));
    }
    return;
  }
  if (!LD.items.length) return;
  var perPage = Math.max(4, Math.floor(scroll.clientHeight / LD.erow) - 1);
  var at = LD.cur != null ? LD.pos[LD.cur] : 0;
  var to = null;
  switch (event.key) {
    case 'ArrowDown': case 'j': to = at + 1; break;
    case 'ArrowUp': case 'k': to = at - 1; break;
    case 'PageDown': to = at + perPage; break;
    case 'PageUp': to = at - perPage; break;
    case 'Home': to = 0; break;
    case 'End': to = LD.order.length - 1; break;
    case 'Enter': ledgerOpen(LD.cur); event.preventDefault(); return;
    case 'Delete': case 'Backspace': ledgerArchive(LD.cur); event.preventDefault(); return;
    default:
      if (/^[1-6]$/.test(event.key)) { setCustomerView(LEDGER_VIEWS[Number(event.key) - 1].id); event.preventDefault(); }
      return;
  }
  event.preventDefault();
  to = Math.max(0, Math.min(LD.order.length - 1, to));
  ledgerSetCursor(LD.order[to]);
}

function ledgerRenderViews() {
  var nav = ledgerEl('ledgerViews');
  if (!nav) return;
  nav.innerHTML = LEDGER_VIEWS.map(function(view, index) {
    var count = LD.counts && LD.counts[view.id] != null ? LD.counts[view.id] : '–';
    // 空视图不占位置；当前选中的视图即使为空也留着，让人看得见筛选停在哪。
    var zero = (count === 0 || count === '–') && view.id !== customerView;
    var duplicate = window.trosaDesktop?.isDesktop && (count === '–' ||
      (LD.segments.length === 1 && count === LD.total && (view.id === customerView || count === LD.counts?.all)));
    return '<button type="button" data-view="' + view.id + '" aria-pressed="' + (view.id === customerView ? 'true' : 'false') + '" title="' + escapeHtml(view.label) + ' · 按 ' + (index + 1) + '"' + (zero ? ' hidden' : '') + '>' +
      escapeHtml(view.label) + (duplicate ? '' : ' <i>' + count + '</i>') + '</button>';
  }).join('');
}

function ledgerRunning() {
  var label = ledgerEl('ledgerRunningLabel');
  var totals = ledgerEl('ledgerRunningTotals');
  var position = ledgerEl('ledgerRunningPosition');
  if (!label) return;
  if (!LD.items.length) { label.textContent = '—'; delete label.dataset.segment; totals.textContent = ''; position.textContent = ''; return; }
  var scroll = ledgerEl('ledgerScroll');
  var itemIndex = ledgerFind(scroll.scrollTop + 4);
  var segment = LD.segments[LD.segOfItem[itemIndex]];
  if (label.dataset.segment !== segment.label) {
    label.dataset.segment = segment.label;
    label.innerHTML = '<span class="hand-under">' + escapeHtml(segment.label) + _HAND_UL + '</span>';
  }
  var bits = [escapeHtml(segment.count + ' 家')];
  if (segment.overdue) bits.push(statusGlyph('alert', '逾期 ' + segment.overdue + ' 家', segment.overdue));
  if (segment.waiting) bits.push(statusGlyph('wait', '等待回复 ' + segment.waiting + ' 家', segment.waiting));
  if (segment.no_next) bits.push(statusGlyph('none', '尚无下一步 ' + segment.no_next + ' 家', segment.no_next));
  totals.innerHTML = bits.join('<br>');
  var item = LD.items[itemIndex];
  var at = LD.cur != null ? LD.pos[LD.cur] : (item.p != null ? item.p : segment.start);
  position.innerHTML = '第 ' + (at + 1) + ' 条 <i>/ ' + LD.total + '</i>';
}

function ledgerDockUpdate() {
  var dock = ledgerEl('ledgerDock');
  if (!dock) return;
  var row = LD.cur != null ? LD.rows[LD.cur] : null;
  if (!row || row.missing || LD.state !== 'ok') { dock.innerHTML = ''; return; }
  var due = ledgerDue(row);
  dock.innerHTML = '<div class="ld-dock-n"><b>' + escapeHtml(row.company || '未命名公司') + '</b><span>' +
    escapeHtml([countryDisplayName(row.country), ledgerRowWhen(row).text, due.text].filter(Boolean).join(' · ')) + '</span></div>' +
    '<button class="ld-quiet" type="button" aria-label="归档客户" data-tip="归档客户" data-ld-act="archive" data-id="' + row.id + '">' + rowGlyph('archive', '归档') + '</button>' +
    '<button class="ld-open ld-open-dock" type="button" data-ld-act="open" data-id="' + row.id + '">打开客户</button>';
}

// -- ruler: every customer is a tick; drag to scrub the whole ledger -------
function drawLedgerRuler() {
  var canvas = ledgerEl('ledgerRulerCanvas');
  var ruler = ledgerEl('ledgerRuler');
  if (!canvas || !ruler) return;
  var rect = ruler.getBoundingClientRect();
  var ratio = window.devicePixelRatio || 1;
  var width = Math.max(1, rect.width), height = Math.max(1, rect.height);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  var g = canvas.getContext('2d');
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  var n = LD.order.length;
  if (!n) return;
  var style = getComputedStyle(document.documentElement);
  var color = function(name, fallback) { return (style.getPropertyValue(name) || '').trim() || fallback; };
  var pad = 14, span = height - pad * 2;
  var buckets = Math.max(1, Math.min(n, Math.floor(span)));
  var strongest = new Array(buckets);
  for (var i = 0; i < n; i++) {
    var bucket = Math.min(buckets - 1, Math.floor(i / n * buckets));
    var flags = LD.flags[i];
    var weight = flags & LEDGER_FLAG_OVERDUE ? 3 : (flags & LEDGER_FLAG_NO_NEXT ? 1 : 2);
    if (!strongest[bucket] || weight > strongest[bucket]) strongest[bucket] = weight;
  }
  var small = width < 40, base = small ? 5 : 10, longest = small ? 12 : 26;
  for (var b = 0; b < buckets; b++) {
    var w = strongest[b];
    if (!w) continue;
    var y = pad + (b + .5) / buckets * span;
    g.fillStyle = w === 3 ? color('--dl-danger', '#a4443a') : (w === 2 ? color('--dl-ink-3', '#6f6a5f') : color('--dl-mut', '#8a8478'));
    var length = w === 3 ? longest : (w === 2 ? base + 4 : base);
    g.fillRect(width - length - 4, y - .5, length, 1);
  }
  g.fillStyle = color('--dl-gold-ink', '#8a6224');
  LD.segments.forEach(function(segment) { g.fillRect(4, pad + segment.start / n * span, width - 8, 1); });
  var scroll = ledgerEl('ledgerScroll');
  var total = Math.max(1, LD.offs[LD.items.length]);
  var from = scroll.scrollTop / total, to = Math.min(1, (scroll.scrollTop + scroll.clientHeight) / total);
  g.fillRect(0, pad + from * span, 2, Math.max(4, (to - from) * span));
  if (LD.cur != null && LD.pos[LD.cur] != null) {
    g.fillStyle = color('--dl-ink', '#24221d');
    g.fillRect(width - 6, pad + (LD.pos[LD.cur] + .5) / n * span - 2, 6, 4);
  }
}

function ledgerPositionAt(clientY) {
  var rect = ledgerEl('ledgerRuler').getBoundingClientRect();
  var fraction = (clientY - rect.top - 14) / Math.max(1, rect.height - 28);
  return Math.max(0, Math.min(LD.order.length - 1, Math.floor(fraction * LD.order.length)));
}

function ledgerScrub(event) {
  if (!LD.order.length) return;
  var position = ledgerPositionAt(event.clientY);
  var rect = ledgerEl('ledgerRuler').getBoundingClientRect();
  LD.lensPos = position;
  ledgerShowLens(position, event.clientY - rect.top);
  if (LD.dragging) {
    var scroll = ledgerEl('ledgerScroll');
    scroll.scrollTop = Math.max(0, LD.offs[LD.itemOfPos[position]] - scroll.clientHeight / 3);
    ledgerPaint();
    ledgerSetCursor(LD.order[position], { noReveal: true });
  }
}

function ledgerShowLens(position, offsetY) {
  var lens = ledgerEl('ledgerLens');
  var id = LD.order[position];
  var row = LD.rows[id];
  if (offsetY !== null && offsetY !== undefined) lens.style.top = offsetY + 'px';
  if (row && !row.missing) {
    lens.innerHTML = '<b>' + escapeHtml((row.company || '').length > 46 ? row.company.slice(0, 44) + '…' : row.company) + '</b><i>' +
      escapeHtml([countryDisplayName(row.country), ledgerRowWhen(row).text].filter(Boolean).join(' · ')) + '</i>';
  } else {
    var fallbackText = LD.addedSort ? '按添加时间' : ledgerRelative(LD.days[position]);
    lens.innerHTML = '<i>' + escapeHtml(fallbackText) + ' · 第 ' + (position + 1) + ' 条</i>';
    clearTimeout(LD.lensTimer);
    var block = Math.floor(position / LEDGER_BLOCK);
    LD.lensTimer = setTimeout(function() { ledgerLoadBlock(block); }, 120);
  }
  lens.classList.add('is-on');
}

// -- states -----------------------------------------------------------------
function ledgerHideState() {
  LD.state = 'ok';
  var state = ledgerEl('ledgerState');
  state.className = 'ld-state';
  state.innerHTML = '';
  state.removeAttribute('data-kind');
  ledgerEl('page-customers').classList.remove('is-ld-empty');
  ledgerEl('ledgerHost').hidden = false;
}

function ledgerShowState(kind) {
  var state = ledgerEl('ledgerState');
  var scroll = ledgerEl('ledgerScroll');
  var query = LD.query;
  LD.state = kind === 'loading' ? 'loading' : kind;
  LD.items = [];
  LD.order = [];
  LD.flags = [];
  LD.days = [];
  LD.pos = {};
  LD.cur = null;
  Object.keys(LD.nodes).forEach(function(key) { LD.nodes[key].remove(); });
  LD.nodes = {};
  ledgerEl('ledgerHost').hidden = true;
  ledgerEl('ledgerHost').style.height = '0px';
  ledgerEl('page-customers').classList.toggle('is-ld-empty', kind === 'empty');
  state.className = 'ld-state is-on';
  state.dataset.kind = kind;
  var html = '';
  if (kind === 'loading') {
    var lines = '';
    for (var i = 0; i < 10; i++) lines += '<i class="ld-sk-row"></i>';
    html = '<div class="ld-st" role="status"><h3>正在读取客户…</h3><div class="ld-sks">' + lines + '</div></div>';
  } else if (kind === 'empty') {
    html = '<div class="ld-st">' + emptyIllustration('customers') + '<h3>这里还没有客户</h3><p>添加第一位客户，或导入 Excel 与邮件里的联系人。</p>' +
      '<div class="ld-acts"><button type="button" class="ld-open ld-open-solid" data-ld-act="add">添加客户</button></div></div>';
  } else if (kind === 'error') {
    var error = LD.error || ledgerDescribeError(null);
    html = '<div class="ld-st" role="alert"><p class="ld-code">' + escapeHtml(error.code) + '</p><h3>' + escapeHtml(error.title) + '</h3><p>' + escapeHtml(error.text) + '</p>' +
      '<div class="ld-acts"><button type="button" class="ld-open ld-open-solid" data-ld-act="retry">重新加载</button></div></div>';
  } else if (kind === 'none-view') {
    var view = LEDGER_VIEWS.filter(function(item) { return item.id === LD.view; })[0];
    html = '<div class="ld-st"><h3>「' + escapeHtml(view ? view.label : '') + '」里暂时没有客户</h3>' +
      '<div class="ld-acts"><button type="button" class="ld-ghost" data-ld-act="all-view">回到全部</button></div></div>';
  } else {
    var subject = query ? '没有找到「<em>' + escapeHtml(query) + '</em>」' : '没有客户符合当前筛选';
    html = '<div class="ld-st" role="status">' + emptyIllustration('search') + '<h3>' + subject + '</h3>' +
      '<div class="ld-acts">' + (query ? '<button type="button" class="ld-ghost" data-ld-act="clear-search">清除搜索</button>' : '') +
      (Object.keys(customerFilters || {}).some(function(key) { return customerFilters[key] !== ''; }) ? '<button type="button" class="ld-ghost" data-ld-act="clear-filters">清空筛选</button>' : '') + '</div></div>';
  }
  if (window.trosaDesktop?.isDesktop) {
    if (kind === 'loading') {
      html = '<div class="ld-st ld-st-wait">' + waitHtml('正在读取客户…', 'block') + '</div>';
    } else if (kind === 'error') {
      var message = error.title === '客户列表暂时无法加载' ? '加载失败' : error.title;
      var reason = error.code.replace(/^服务 · 服务/, '服务').replace(/^登录 · 登录/, '登录');
      html = '<div class="ld-st ld-st-error" role="alert" title="' + escapeHtml(error.code) + '"><h3>' + escapeHtml(message) + '</h3>' +
        '<p class="ld-code">' + escapeHtml(reason) + '</p>' +
        '<button type="button" class="ld-retry" data-ld-act="retry">' + uiIcon('refresh') + '<span>重新加载</span></button></div>';
    } else if (kind === 'empty') {
      html = '<div class="ld-st">' + emptyIllustration('customers') + '<h3>暂无客户</h3>' +
        '<button type="button" class="ld-retry" data-ld-act="add">' + uiIcon('plus') + '<span>添加客户</span></button></div>';
    }
  }
  state.innerHTML = html;
  scroll.scrollTop = 0;
  ledgerEl('ledgerDock').innerHTML = '';
  ledgerFit();
  ledgerRenderViews();
  ledgerRunning();
  drawLedgerRuler();
}

function renderCustomerPagination(data) {
  var el = document.getElementById('customerPagination');
  if (!el) return;
  var total = Number(data.total || 0), page = Number(data.page || 1), pages = Number(data.pages || 1);
  if (!total) { el.innerHTML = ''; return; }
  el.innerHTML = '<span>共 ' + total + ' 个客户 · 第 ' + page + '/' + pages + ' 页</span><div>' +
    '<button class="btn btn-sm" onclick="changeCustomerPage(-1)" ' + (page <= 1 ? 'disabled' : '') + '>上一页</button>' +
    '<button class="btn btn-sm" onclick="changeCustomerPage(1)" ' + (page >= pages ? 'disabled' : '') + '>下一页</button></div>';
}

function changeCustomerPage(delta) {
  customerPage = Math.max(1, customerPage + delta);
  loadCustomers();
  var page = document.getElementById('page-customers');
  if (page) page.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderCustomerTable(tbodyId, customers, type) {
  var tbody = document.getElementById(tbodyId);
  if (!customers || customers.length === 0) {
    var emptyText = '暂未找到客户';
    if (window.trosaDesktop?.isDesktop && type === 'existing' && !getCustomerSearchQuery() &&
        !Object.values(customerFilters || {}).some(Boolean)) {
      if (customerView === 'archived') emptyText = '暂无归档客户';
      if (customerView === 'priority') emptyText = '标记客户后可在此排序';
    }
    tbody.innerHTML = '<div class="empty-state"><p>' + emptyText + '</p></div>';
    return Promise.resolve([]);
  }
  if (type === 'existing') {
    customers.forEach(function(customer) {
      _customerSearchResultById[Number(customer.id)] = customer;
    });
  }
  var rows = [];
  var searchQuery = type === 'existing' ? getCustomerSearchQuery() : '';
  customers.forEach(function(c) {
    var selId = type === 'existing' ? 'custSel_' + c.id : 'newSel_' + c.id;
    var company = c.company || c.name || '未命名公司';
    var person = c.company && c.name && c.name !== c.company ? c.name : '';
    var hasContact = !!c.has_contact;
    var lastDate = c.last_contact || c.latest_outreach_date || '';
    var lastText = hasContact ? formatDate(lastDate) : (lastDate ? '开发邮件 ' + formatDate(lastDate) : '—');
    if (c.waiting_reply) lastText += ' · 等待回复';
    else if (c.days_since_contact !== null && c.days_since_contact >= 30) lastText += ' · ' + c.days_since_contact + '天未联系';
    var relationshipBadge = '<span class="customer-contact-state ' + (hasContact ? 'contacted' : 'uncontacted') + '">' + (hasContact ? '已有联系' : '未获回复') + '</span>';
    var updatedText = c.updated_at ? '<small class="customer-updated">更新于 ' + formatDate(c.updated_at) + '</small>' : '';
    var nextText = c.next_task_date ? (escapeHtml(c.next_task_title || '已安排') + '<small>' + formatDate(c.next_task_date) + '</small>') : '<span class="customer-no-next">尚未安排</span>';
    var tags = (c.tags || '').split(/[,，]/).map(function(tag){ return tag.trim(); }).filter(Boolean);
    var tagsHtml = tags.length ? '<div class="customer-tags">' + tags.slice(0, 4).map(function(tag){ return '<span>' + escapeHtml(tag) + '</span>'; }).join('') + '</div>' : '';
    var matchReasons = (c.match_reasons || []).length ? '<div class="customer-match-reasons">' + c.match_reasons.map(function(reason) { return '<span>' + escapeHtml(reason) + '</span>'; }).join('') + '</div>' : '';
    var qualityIssues = c.data_quality_issues || [];
    var missingIssues = qualityIssues.filter(function(issue) { return String(issue).indexOf('缺少') === 0; });
    var otherIssues = qualityIssues.filter(function(issue) { return String(issue).indexOf('缺少') !== 0; });
    var qualityBadges = [];
    if (missingIssues.length) {
      qualityBadges.push('<span class="customer-quality-summary" title="' + escapeHtml(missingIssues.join('、')) + '" aria-label="资料待检查：' + escapeHtml(missingIssues.join('、')) + '">资料待检查 · ' + missingIssues.length + '</span>');
    }
    otherIssues.forEach(function(issue) { qualityBadges.push('<span>' + escapeHtml(issue) + '</span>'); });
    var issuesHtml = qualityBadges.length ? '<div class="customer-quality-issues">' + qualityBadges.join('') + '</div>' : '';
    var matchContext = c.match_context || {};
    var matchContextText = matchContext.content || matchContext.title || matchContext.contact_name || '';
    var matchContextParts = [];
    if (matchContextText) matchContextParts.push(highlightSearchText(matchContextText, searchQuery));
    if (matchContext.date) matchContextParts.push(searchDateHtml(matchContext.date));
    var matchContextHtml = matchContextParts.length ? '<div class="customer-match-context"><span>' + matchContextParts.join(' · ') + '</span></div>' : '';
    var matchContextAction = matchContext.type === 'inbox' && matchContext.action === 'record'
      ? '<button type="button" class="text-action customer-search-context-action" onclick="openCustomerSearchContext(' + c.id + ')">记录进展</button>' : '';
    var selected = type === 'existing' && selectedCustomers.has(Number(c.id));
    var isPinned = Number(c.is_pinned || 0) === 1;
    var selectCell = customerView === 'archived' ? '<div class="customer-select-cell"></div>' : '<div class="customer-select-cell"><input type="checkbox" class="table-checkbox" id="' + selId + '" data-id="' + c.id + '" data-type="' + type + '" onchange="updateSelection(\'' + type + '\')"' + (selected ? ' checked' : '') + '></div>';
    var dragHandle = '';
    var actions = customerView === 'archived'
      ? '<button class="customer-action" onclick="restoreArchivedCustomer(' + c.id + ')" title="恢复" aria-label="恢复">' + uiIcon('archive') + '</button>'
      : '<button class="customer-action" onclick="openEditModal(' + c.id + ')" title="查看与编辑" aria-label="查看与编辑">' + uiIcon('open') + '</button><button class="customer-action customer-action-archive" onclick="deleteCustomer(' + c.id + ')" title="归档" aria-label="归档">' + uiIcon('archive') + '</button>';
    var companyHtml = searchQuery ? highlightSearchText(company, searchQuery) : escapeHtml(company);
    rows.push({ id: c.id, html: '<article class="customer-row-card' + (isPinned ? ' customer-row-priority customer-light-on' : ' customer-light-off') + '" data-customer-id="' + c.id + '" tabindex="0">' +
      selectCell +
      '<div class="customer-company-cell" data-label="客户"><div class="customer-company-heading">' + dragHandle + customerLightControl(c.id, isPinned, 'customer-list-light') + '<button class="customer-name-button" onclick="openEditModal(' + c.id + ')">' + companyHtml + '</button></div>' + relationshipBadge + (person ? '<small>' + (searchQuery ? highlightSearchText(person, searchQuery) : escapeHtml(person)) + '</small>' : '') + updatedText + tagsHtml + issuesHtml + matchReasons + matchContextHtml + matchContextAction + '</div>' +
      '<div class="customer-muted" data-label="国家" data-customer-column="country">' + countryCellHtml(c.country) + '</div>' +
      '<div class="customer-muted" data-label="类型" data-customer-column="type">' + escapeHtml(c.type || '-') + '</div>' +
      '<div class="customer-muted" data-label="行业" data-customer-column="field">' + escapeHtml(c.field || c.industry || '-') + '</div>' +
      '<div class="customer-muted" data-label="等级" data-customer-column="level">' + escapeHtml(c.level || '-') + '</div>' +
      '<div class="customer-recent" data-label="最近发生" data-customer-column="last_activity">' + lastText + '</div>' +
      '<div class="customer-next" data-label="下一步" data-customer-column="next_step">' + nextText + '</div>' +
      '<div data-label="网站" data-customer-column="website">' + (c.website ? '<a href="' + escapeHtml(c.website) + '" target="_blank" rel="noopener" class="customer-website-action" title="' + escapeHtml(c.website) + '" aria-label="访问网站">' + uiIcon('external') + '</a>' : '<span class="customer-no-website">暂无</span>') + '</div>' +
      '<div class="customer-actions-cell" data-label="操作"><div class="customer-action-group">' + actions + '</div></div></article>' });
  });
  return reconcileKeyedElements(tbody, rows, {
    selector: '.customer-row-card',
    // Keep large priority lists responsive without stretching first paint
    // across dozens of animation frames. Constrained devices use smaller,
    // predictable batches; ordinary pages stay a single DOM update.
    chunkSize: isMotionLite() && rows.length > 20 ? 10 : (rows.length > 60 ? 30 : 0),
    key: function(row) { return 'customer-' + row.id; },
    render: function(row) { return row.html; }
  });
}

function openCustomerSearchContext(customerId) {
  var customer = _customerSearchResultById[Number(customerId)];
  if (customer && customer.match_context) {
    openSearchMatchContext(customer);
    return;
  }
  openEditModal(customerId);
}

async function updateCustomerPriority(customerId, action) {
  document.querySelectorAll('[data-customer-light="' + customerId + '"]').forEach(function(control) {
    control.classList.remove('is-pressing', 'is-turning-on', 'is-turning-off');
    void control.offsetWidth;
    control.classList.add('is-pressing', action === 'pin' ? 'is-turning-on' : 'is-turning-off');
  });
  try {
    await api('/api/customers/' + customerId + '/priority', {
      method: 'POST',
      body: JSON.stringify({ action: action })
    });
    var messages = { pin: '已标记客户', unpin: '已取消标记', up: '客户顺序已调整', down: '客户顺序已调整' };
    showToast(messages[action] || '已更新', 'success');
    setTimeout(function() {
      if (currentPage === 'customers') loadCustomers({ preservePosition: true });
      else if (currentPage === 'dashboard') loadDashboard();
      else if (currentPage === 'inbox') loadInbox();
    }, 360);
  } catch (e) {}
}

function customerLightControl(customerId, isLit, extraClass) {
  if (!customerId) return '';
  var action = isLit ? 'unpin' : 'pin';
  var label = isLit ? '取消标记客户' : '标记客户';
  var isTodayControl = (extraClass || '').indexOf('today-customer-light') >= 0;
  var title = isTodayControl ? label + '；按住拖动可调整今日顺序' : label;
  var clickAction = isTodayControl ? '' : ' onclick="event.stopPropagation(); updateCustomerPriority(' + Number(customerId) + ', \'' + action + '\')"';
  return '<button type="button" data-customer-light="' + Number(customerId) + '" class="customer-light-toggle ' + (isLit ? 'is-on' : '') + ' ' + (extraClass || '') + '" title="' + title + '" aria-label="' + title + '"' + clickAction + '><span class="customer-light-lens"><i class="customer-light-filament"></i></span></button>';
}

function customerPriorityIdsFromDom() {
  return Array.from(document.querySelectorAll('#customerTableBody .customer-row-priority')).map(function(row) {
    return Number(row.querySelector('.table-checkbox').dataset.id);
  });
}

async function persistCustomerPriorityOrder() {
  var ids = customerPriorityIdsFromDom();
  if (!ids.length) return;
  try {
    await api('/api/customers/priority/order', {
      method: 'POST',
      body: JSON.stringify({ ids: ids })
    });
    showToast('客户顺序已保存', 'success');
  } catch (e) {
    loadCustomers({ preservePosition: true });
  }
}

function initCustomerPrioritySorting() {
  return initCustomerCardSorting();
  var body = document.getElementById('customerTableBody');
  if (!body) return;
  function capturePositions() {
    var positions = {};
    body.querySelectorAll('.customer-row-priority:not([style*="display: none"])').forEach(function(item) {
      positions[item.querySelector('.table-checkbox').dataset.id] = item.getBoundingClientRect();
    });
    return positions;
  }
  function animateReflow(previous) {
    body.querySelectorAll('.customer-row-priority:not([style*="display: none"])').forEach(function(item) {
      var id = item.querySelector('.table-checkbox').dataset.id;
      var before = previous[id];
      if (!before) return;
      var now = item.getBoundingClientRect();
      var offset = before.top - now.top;
      if (!offset) return;
      item.style.transition = 'none';
      item.style.transform = 'translateY(' + offset + 'px)';
      requestAnimationFrame(function() {
        requestAnimationFrame(function() {
          item.style.transition = 'transform 190ms cubic-bezier(.2,.8,.2,1)';
          item.style.transform = '';
          setTimeout(function() { item.style.transition = ''; }, 210);
        });
      });
    });
  }
  body.querySelectorAll('.customer-row-priority').forEach(function(row) {
    var handle = row;
    handle.addEventListener('keydown', function(e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      e.stopPropagation();
      var sibling = e.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
      if (!sibling || !sibling.classList.contains('customer-row-priority')) return;
      if (e.key === 'ArrowUp') body.insertBefore(row, sibling);
      else body.insertBefore(sibling, row);
      persistCustomerPriorityOrder();
      handle.focus();
    });
    handle.addEventListener('pointerdown', function(e) {
      if (e.button !== undefined && e.button !== 0) return;
      if (e.target.closest('button, input, textarea, select, a, label')) return;
      e.preventDefault();
      e.stopPropagation();
      if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
      var initialIds = customerPriorityIdsFromDom();
      var rowRect = row.getBoundingClientRect();
      var placeholder = document.createElement('tr');
      placeholder.className = 'customer-priority-placeholder';
      placeholder.innerHTML = '<td colspan="' + row.children.length + '"></td>';
      placeholder.querySelector('td').style.height = rowRect.height + 'px';
      body.insertBefore(placeholder, row);
      var ghost = document.createElement('div');
      ghost.className = 'customer-priority-drag-ghost';
      ghost.style.left = Math.round(rowRect.left) + 'px';
      ghost.style.top = Math.round(rowRect.top) + 'px';
      ghost.style.width = Math.round(rowRect.width) + 'px';
      ghost.style.height = Math.round(rowRect.height) + 'px';
      var dragHeading = /** @type {Element} */ (row.querySelector('.customer-company-heading').cloneNode(true));
      dragHeading.querySelectorAll('button').forEach(function(button) { button.removeAttribute('onclick'); button.tabIndex = -1; });
      ghost.appendChild(dragHeading);
      var dragHint = document.createElement('span');
      dragHint.className = 'customer-priority-drag-hint';
      dragHint.textContent = '调整关注顺序';
      ghost.appendChild(dragHint);
      document.body.appendChild(ghost);
      row.classList.add('is-dragging');
      row.style.display = 'none';
      document.body.classList.add('customer-is-sorting');
      var moveFrame = null;
      var pendingMove = null;
      function applyMove() {
        moveFrame = null;
        if (!pendingMove) return;
        var current = pendingMove;
        pendingMove = null;
        var target = document.elementFromPoint(current.clientX, current.clientY);
        target = target && target.closest('.customer-row-priority');
        if (!target || target.parentElement !== body) return;
        var rect = target.getBoundingClientRect();
        var reference = current.clientY < rect.top + rect.height / 2 ? target : target.nextSibling;
        if (reference === placeholder || placeholder.nextSibling === reference) return;
        var previous = capturePositions();
        body.insertBefore(placeholder, reference);
        animateReflow(previous);
      }
      function move(event) {
        if (event.pointerId !== e.pointerId) return;
        ghost.style.transform = 'translate3d(0,' + Math.round(event.clientY - e.clientY) + 'px,0) scale(1.006)';
        pendingMove = { clientX: event.clientX, clientY: event.clientY };
        if (!moveFrame) moveFrame = requestAnimationFrame(applyMove);
      }
      function finish(event) {
        if (event.pointerId !== e.pointerId) return;
        if (moveFrame) { cancelAnimationFrame(moveFrame); moveFrame = null; }
        if (pendingMove) applyMove();
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', finish);
        document.removeEventListener('pointercancel', finish);
        if (handle.hasPointerCapture && handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
        document.body.classList.remove('customer-is-sorting');
        var ghostRect = ghost.getBoundingClientRect();
        body.insertBefore(row, placeholder);
        placeholder.remove();
        ghost.remove();
        row.style.display = '';
        row.classList.remove('is-dragging');
        if (event.type === 'pointercancel') {
          var rowsById = {};
          body.querySelectorAll('.customer-row-priority').forEach(function(item) { rowsById[item.querySelector('.table-checkbox').dataset.id] = item; });
          initialIds.forEach(function(id) { if (rowsById[id]) body.appendChild(rowsById[id]); });
        }
        var landingRect = row.getBoundingClientRect();
        row.style.transition = 'none';
        row.style.transform = 'translate(' + (ghostRect.left - landingRect.left) + 'px,' + (ghostRect.top - landingRect.top) + 'px) scale(1.018)';
        requestAnimationFrame(function() {
          requestAnimationFrame(function() {
            row.classList.add('is-settling');
            row.style.transform = '';
            row.style.transition = '';
            setTimeout(function() { row.classList.remove('is-settling'); }, 300);
          });
        });
        var finalIds = customerPriorityIdsFromDom();
        if (event.type !== 'pointercancel' && finalIds.join(',') !== initialIds.join(',')) persistCustomerPriorityOrder();
      }
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', finish);
      document.addEventListener('pointercancel', finish);
    });
  });
}

var _customerCardSortMoveHandler = null;
var _customerCardSortUpHandler = null;
var _customerCardSortCancelHandler = null;
var _cancelCustomerCardDrag = null;

function initCustomerCardSorting() {
  if (_cancelCustomerCardDrag) _cancelCustomerCardDrag();
  var list = document.getElementById('customerTableBody');
  if (!list) return;
  var drag = null;
  var pendingPress = null;
  var autoScrollFrame = null;

  function visibleRows() { return Array.from(list.querySelectorAll('.customer-row-priority')); }
  function capturePositions() {
    var positions = {};
    visibleRows().forEach(function(item) { positions[item.dataset.customerId] = item.getBoundingClientRect(); });
    return positions;
  }
  function animateReflow(previous) {
    visibleRows().forEach(function(item) {
      var before = previous[item.dataset.customerId];
      if (!before) return;
      var now = item.getBoundingClientRect();
      var offset = before.top - now.top;
      if (!offset) return;
      item.style.transition = 'none';
      item.style.transform = 'translateY(' + offset + 'px)';
      requestAnimationFrame(function() {
        requestAnimationFrame(function() {
          item.style.transition = 'transform 190ms cubic-bezier(.18,.9,.24,1.08)';
          item.style.transform = '';
          setTimeout(function() { item.style.transition = ''; }, 220);
        });
      });
    });
  }
  function updatePlaceholder(clientX, clientY) {
    if (!drag) return;
    var target = document.elementFromPoint(clientX, clientY);
    target = target && target.closest('.customer-row-priority');
    if (!target || target.parentElement !== list) return;
    var rect = target.getBoundingClientRect();
    var reference = clientY < rect.top + rect.height / 2 ? target : target.nextSibling;
    if (reference === drag.placeholder || drag.placeholder.nextSibling === reference) return;
    var previous = capturePositions();
    list.insertBefore(drag.placeholder, reference);
    animateReflow(previous);
  }
  function moveFloatingCard(clientY) {
    if (!drag) return;
    drag.lastClientY = clientY;
    drag.row.style.top = Math.round(clientY - drag.pointerOffsetY) + 'px';
    var edge = 72;
    drag.scrollVelocity = clientY < edge ? -Math.ceil((edge - clientY) / edge * 14) : (clientY > window.innerHeight - edge ? Math.ceil((clientY - (window.innerHeight - edge)) / edge * 14) : 0);
  }
  function runAutoScroll() {
    if (!drag) { autoScrollFrame = null; return; }
    if (drag.scrollVelocity) {
      window.scrollBy(0, drag.scrollVelocity);
      updatePlaceholder(drag.lastClientX, drag.lastClientY);
    }
    autoScrollFrame = requestAnimationFrame(runAutoScroll);
  }
  function beginDrag(row, event) {
    var rect = row.getBoundingClientRect();
    var computed = window.getComputedStyle(row);
    var workspace = list.closest('.customer-card-workspace');
    var gridTemplate = workspace ? window.getComputedStyle(workspace).getPropertyValue('--customer-grid-template').trim() : '';
    var initialIds = visibleRows().map(function(item) { return Number(item.dataset.customerId); });
    var placeholder = document.createElement('div');
    placeholder.className = 'customer-card-placeholder';
    placeholder.style.height = Math.round(rect.height) + 'px';
    list.insertBefore(placeholder, row);
    drag = {
      row: row,
      placeholder: placeholder,
      pointerId: event.pointerId,
      pointerOffsetY: event.clientY - rect.top,
      initialIds: initialIds,
      scrollVelocity: 0,
      lastClientX: event.clientX,
      lastClientY: event.clientY
    };
    row.classList.add('is-dragging');
    // The card is temporarily mounted on body. Preserve its inherited grid
    // definition before leaving the customer workspace so every column stays put.
    row.style.setProperty('--customer-grid-template', gridTemplate || computed.gridTemplateColumns);
    row.style.gridTemplateColumns = computed.gridTemplateColumns;
    row.style.columnGap = computed.columnGap;
    row.style.position = 'fixed';
    row.style.left = Math.round(rect.left) + 'px';
    row.style.top = Math.round(rect.top) + 'px';
    row.style.width = Math.round(rect.width) + 'px';
    row.style.height = Math.round(rect.height) + 'px';
    row.style.zIndex = '10000';
    document.body.appendChild(row);
    document.body.classList.add('customer-is-sorting');
    if (navigator.vibrate && event.pointerType !== 'mouse') navigator.vibrate(18);
    if (!autoScrollFrame) autoScrollFrame = requestAnimationFrame(runAutoScroll);
  }
  function finishDrag(cancelled) {
    if (!drag) return;
    var active = drag;
    drag = null;
    if (autoScrollFrame) { cancelAnimationFrame(autoScrollFrame); autoScrollFrame = null; }
    document.body.classList.remove('customer-is-sorting');
    var floatingRect = active.row.getBoundingClientRect();
    list.insertBefore(active.row, active.placeholder);
    active.placeholder.remove();
    active.row.removeAttribute('style');
    active.row.classList.remove('is-dragging');
    if (cancelled) {
      var byId = {};
      visibleRows().forEach(function(item) { byId[item.dataset.customerId] = item; });
      active.initialIds.forEach(function(id) { if (byId[id]) list.appendChild(byId[id]); });
    }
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
    if (active.row.hasPointerCapture && active.row.hasPointerCapture(active.pointerId)) active.row.releasePointerCapture(active.pointerId);
    var finalIds = visibleRows().map(function(item) { return Number(item.dataset.customerId); });
    if (!cancelled && finalIds.join(',') !== active.initialIds.join(',')) persistCustomerPriorityOrder();
  }
  _cancelCustomerCardDrag = function() { pendingPress = null; if (drag) finishDrag(true); };

  list.querySelectorAll('.customer-row-priority').forEach(function(row) {
    if (row._customerSortCleanup) row._customerSortCleanup();
    var onRowKeydown = function(e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      var sibling = e.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
      if (!sibling || !sibling.classList.contains('customer-row-priority')) return;
      if (e.key === 'ArrowUp') list.insertBefore(row, sibling); else list.insertBefore(sibling, row);
      persistCustomerPriorityOrder();
    };
    var onRowPointerdown = function(e) {
      if (e.button !== undefined && e.button !== 0) return;
      // On touch screens, a card belongs to page scrolling. Reordering remains
      // a desktop mouse/keyboard action so ordinary swipes never become drags.
      var touchLayout = window.matchMedia && window.matchMedia('(hover: none), (pointer: coarse)').matches;
      if (touchLayout || e.pointerType !== 'mouse') return;
      if (e.target.closest('button, input, textarea, select, a, label')) return;
      pendingPress = { row: row, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY };
    };
    row.addEventListener('keydown', onRowKeydown);
    row.addEventListener('pointerdown', onRowPointerdown);
    row._customerSortCleanup = function() {
      row.removeEventListener('keydown', onRowKeydown);
      row.removeEventListener('pointerdown', onRowPointerdown);
      row._customerSortCleanup = null;
    };
  });
  if (_customerCardSortMoveHandler) document.removeEventListener('pointermove', _customerCardSortMoveHandler);
  if (_customerCardSortUpHandler) document.removeEventListener('pointerup', _customerCardSortUpHandler);
  if (_customerCardSortCancelHandler) document.removeEventListener('pointercancel', _customerCardSortCancelHandler);
  _customerCardSortMoveHandler = function(e) {
    if (pendingPress && pendingPress.pointerId === e.pointerId) {
      if (Math.abs(e.clientX - pendingPress.startX) + Math.abs(e.clientY - pendingPress.startY) > 7) {
        var press = pendingPress;
        pendingPress = null;
        e.preventDefault();
        beginDrag(press.row, e);
      }
    }
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    drag.lastClientX = e.clientX;
    moveFloatingCard(e.clientY);
    updatePlaceholder(e.clientX, e.clientY);
  };
  _customerCardSortUpHandler = function(e) {
    if (pendingPress && pendingPress.pointerId === e.pointerId) { pendingPress = null; return; }
    if (drag && drag.pointerId === e.pointerId) { e.preventDefault(); finishDrag(false); }
  };
  _customerCardSortCancelHandler = function(e) {
    if (pendingPress && pendingPress.pointerId === e.pointerId) pendingPress = null;
    if (drag && drag.pointerId === e.pointerId) finishDrag(true);
  };
  document.addEventListener('pointermove', _customerCardSortMoveHandler, { passive: false });
  document.addEventListener('pointerup', _customerCardSortUpHandler);
  document.addEventListener('pointercancel', _customerCardSortCancelHandler);
}

async function restoreArchivedCustomer(id) {
  try {
    await api('/api/customers/' + id + '/restore', { method: 'POST' });
    showToast('客户已恢复', 'success');
    loadCustomers();
  } catch(e) {}
}

// Selection management
function updateSelection(type) {
  if (type === 'existing') {
    selectedCustomers.clear();
    document.querySelectorAll('#customerTableBody input[type=checkbox]:checked').forEach(function(cb) { selectedCustomers.add(parseInt(cb.dataset.id)); });
    var bar = document.getElementById('customerBatchBar');
    if (selectedCustomers.size > 0) { bar.classList.add('show'); document.getElementById('customerBatchCount').textContent = '已选 ' + selectedCustomers.size + ' 项'; }
    else { bar.classList.remove('show'); }
  } else {
    selectedNewPool.clear();
    document.querySelectorAll('#newPoolTableBody input[type=checkbox]:checked').forEach(function(cb) { selectedNewPool.add(parseInt(cb.dataset.id)); });
    var bar = document.getElementById('newPoolBatchBar');
    if (selectedNewPool.size > 0) { bar.classList.add('show'); document.getElementById('newPoolBatchCount').textContent = '已选 ' + selectedNewPool.size + ' 项'; }
    else { bar.classList.remove('show'); }
  }
}
function toggleAllCustomers(cb) { document.querySelectorAll('#customerTableBody input[type=checkbox]').forEach(function(c) { c.checked = cb.checked; }); updateSelection('existing'); }
function clearCustomerSelection() { selectedCustomers.clear(); document.getElementById('customerSelectAll').checked = false; document.querySelectorAll('#customerTableBody input[type=checkbox]').forEach(function(c) { c.checked = false; }); document.getElementById('customerBatchBar').classList.remove('show'); }
function clearNewPoolSelection() { selectedNewPool.clear(); document.querySelectorAll('.pool-cb').forEach(function(c) { c.checked = false; }); document.querySelectorAll('.pool-group thead input[type=checkbox]').forEach(function(c) { c.checked = false; }); document.getElementById('newPoolBatchBar').classList.remove('show'); }

// Batch operations
function batchSetLevelNew() { openBatchSetModal('level', 'new'); }
function batchSetStatusNew() { openBatchSetModal('business-stage', 'new'); }

function openBatchSetModal(field, type) {
  document.getElementById('batchSetField').value = field;
  document.getElementById('batchSetType').value = type;
  var sel = document.getElementById('batchSetValue');
  sel.innerHTML = '';
  if (field === 'level') {
    document.getElementById('batchSetTitle').textContent = '设置等级';
    document.getElementById('batchSetLabel').textContent = '等级';
    CUSTOMER_LEVEL_OPTIONS.forEach(function(v) { sel.innerHTML += '<option value="' + v + '">' + v + '</option>'; });
  } else {
    document.getElementById('batchSetTitle').textContent = '设置业务阶段';
    document.getElementById('batchSetLabel').textContent = '业务阶段';
    ['','回复过','寄过样品','报过价','成交','流失'].forEach(function(v) { sel.innerHTML += '<option value="' + v + '">' + (v || '未标记') + '</option>'; });
  }
  openModal('batchSetModal');
}

async function submitBatchSet() {
  if (!beginWrite('batchSet')) return;
  try {
    var field = document.getElementById('batchSetField').value;
    var type = document.getElementById('batchSetType').value;
    var value = document.getElementById('batchSetValue').value;
    var ids = type === 'existing' ? Array.from(selectedCustomers) : Array.from(selectedNewPool);
    if (ids.length === 0) { showToast('请选择要操作的项', 'warning'); return; }
    var endpoint = field === 'level' ? '/api/customers/batch/level' : '/api/customers/batch/business-stage';
    var button = document.getElementById('batchSetSubmit');
    var reset = setActionFeedback(button, 'pending', '更新中…');
    var actionId = beginActionStatus('batch-set', '正在批量更新…');
    try {
      await api(endpoint, { method: 'POST', body: JSON.stringify({ ids: ids, value: value }), silentError: true });
      setActionFeedback(button, 'success', '已更新');
      showToast('批量更新成功', 'success');
      finishActionStatus(actionId, 'success', '批量更新已保存');
      closeModal('batchSetModal', true);
      if (type === 'existing') { clearCustomerSelection(); loadCustomers(); }
      else { clearNewPoolSelection(); loadNewPool(); }
    } catch(e) {
      // 批量写入失败时保持弹窗打开，让用户可以直接重试，而不是误报成功。
      setActionFeedback(button, 'error', '更新失败');
      showToast('批量更新未保存，请重试', 'error');
      finishActionStatus(actionId, 'error', '批量更新未保存', function() { submitBatchSet(); });
      reset(1800);
    }
  } finally {
    endWrite('batchSet');
  }
}

async function batchDeleteCustomers() {
  if (!await showAppConfirm({ title: '归档客户', message: '将 ' + selectedCustomers.size + ' 个客户归档？归档后 Sela 不再联系这些公司，之后仍可恢复。', submitLabel: '归档' })) return;
  try {
    await api('/api/customers/batch/delete', { method: 'POST', body: JSON.stringify({ ids: Array.from(selectedCustomers) }) });
    showToast('客户已归档', 'success');
    clearCustomerSelection(); loadCustomers();
  } catch(e) {}
}
async function batchDeleteNew() {
  if (!await showAppConfirm({ title: '归档选中客户', message: '确认归档 ' + selectedNewPool.size + ' 个选中客户？归档后 Sela 不再联系这些公司，之后仍可恢复。', submitLabel: '归档' })) return;
  try {
    await api('/api/customers/batch/delete', { method: 'POST', body: JSON.stringify({ ids: Array.from(selectedNewPool) }) });
    showToast('批量删除成功', 'success');
    clearNewPoolSelection(); loadNewPool();
  } catch(e) {}
}

async function batchExportEmails() {
  if (selectedCustomers.size === 0) { showToast('请先选择客户', 'warning'); return; }
  await doExportEmails(Array.from(selectedCustomers));
}
async function batchExportEmailsNew() {
  if (selectedNewPool.size === 0) { showToast('请先选择客户', 'warning'); return; }
  await doExportEmails(Array.from(selectedNewPool));
}
async function doExportEmails(customerIds) {
  var emails = [];
  for (var i = 0; i < customerIds.length; i++) {
    try {
      var c = await api('/api/customers/' + customerIds[i]);
      (c.contacts || []).forEach(function(ct) { if (ct.email) emails.push(ct.email); });
    } catch(e) {}
  }
  if (emails.length === 0) { showToast('所选客户暂无联系人邮箱', 'info'); return; }
  var unique = emails.filter(function(v, i, a) { return a.indexOf(v) === i; });
  var text = unique.join(', ');
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制 ' + unique.length + ' 个邮箱到剪贴板', 'success');
  } catch(e) {
    await showAppPrompt({ title: '客户邮箱', message: '未能自动复制，邮箱已整理在下方。', label: '邮箱地址', value: text, readonly: true, submitLabel: '完成' });
  }
}

async function exportCurrentCustomerEmails() {
  var customerId = Number((document.getElementById('editCustomerId') || {}).value || 0);
  if (!customerId) {
    showToast('请先打开一位客户', 'warning');
    return;
  }
  await doExportEmails([customerId]);
}

async function exportGroupEmails(groupKey) {
  var search = document.getElementById('newPoolSearch').value;
  var level = document.getElementById('newPoolLevelFilter').value;
  var businessStage = document.getElementById('newPoolStageFilter').value;
  try {
    var params = new URLSearchParams({ view: 'uncontacted', search: search, level: level, business_stage: businessStage });
    var data = await api('/api/customers?' + params.toString());
    var customers = data.customers || [];
    var today = new Date().toISOString().split('T')[0];
    var tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0];
    var dayAfter = new Date(Date.now() + 172800000).toISOString().split('T')[0];
    var weekEnd = getWeekEndDate();

    var ids = [];
    customers.forEach(function(c) {
      var nf = (c.next_follow_up || '').trim();
      var match = false;
      if (groupKey === 'overdue' && nf && nf < today) match = true;
      else if (groupKey === 'today' && nf === today) match = true;
      else if (groupKey === 'tomorrow' && nf === tomorrow) match = true;
      else if (groupKey === 'week' && nf >= dayAfter && nf <= weekEnd) match = true;
      else if (groupKey === 'none' && !nf) match = true;
      if (match) ids.push(c.id);
    });
    if (ids.length === 0) { showToast('该组暂无客户', 'info'); return; }
    await doExportEmails(ids);
  } catch(e) {}
}

// ========== NEW CLIENT POOL ==========
async function loadNewPool() {
  var search = document.getElementById('newPoolSearch').value;
  var level = document.getElementById('newPoolLevelFilter').value;
  var businessStage = document.getElementById('newPoolStageFilter').value;
  try {
    var params = new URLSearchParams({ view: 'uncontacted', search: search, level: level, business_stage: businessStage });
    var data = await api('/api/customers?' + params.toString());
    renderNewPoolGroups(data.customers || []);
  } catch(e) {}
}

function renderNewPoolGroups(customers) {
  var today = new Date().toISOString().split('T')[0];
  var tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0];
  var dayAfter = new Date(Date.now() + 172800000).toISOString().split('T')[0];
  var weekEnd = getWeekEndDate();

  var groups = { overdue: [], today: [], tomorrow: [], week: [], none: [] };

  customers.forEach(function(c) {
    var nf = (c.next_follow_up || '').trim();
    if (!nf) { groups.none.push(c); return; }
    if (nf < today) { groups.overdue.push(c); }
    else if (nf === today) { groups.today.push(c); }
    else if (nf === tomorrow) { groups.tomorrow.push(c); }
    else if (nf >= dayAfter && nf <= weekEnd) { groups.week.push(c); }
    else { groups.none.push(c); }
  });

  renderPoolGroup('overdue', groups.overdue, true);
  renderPoolGroup('today', groups.today, true);
  renderPoolGroup('tomorrow', groups.tomorrow, true);
  renderPoolGroup('week', groups.week, true);
  renderPoolGroup('none', groups.none, false);
}

function getWeekEndDate() {
  var d = new Date();
  var day = d.getDay(); // 0=Sun, 1=Mon
  var offset = day === 0 ? 0 : 7 - day;
  var end = new Date(d.getTime() + offset * 86400000);
  return end.toISOString().split('T')[0];
}

function renderPoolGroup(key, customers, showBatch) {
  var countEl = document.getElementById('poolCount' + key.charAt(0).toUpperCase() + key.slice(1));
  var bodyEl = document.getElementById('poolBody' + key.charAt(0).toUpperCase() + key.slice(1));
  var groupEl = document.getElementById('poolGroup' + key.charAt(0).toUpperCase() + key.slice(1));
  if (countEl) countEl.textContent = customers.length;
  if (groupEl) groupEl.style.display = customers.length === 0 ? 'none' : 'block';

  if (!customers || customers.length === 0) {
    if (bodyEl) bodyEl.innerHTML = '<div class="empty-state"><p>暂无客户</p></div>';
    return;
  }

  var html = '<table class="pool-table"><thead><tr><th style="width:30px;"><input type="checkbox" class="table-checkbox" onchange="toggleAllPoolGroup(\'' + key + '\', this)"></th><th>客户</th><th>公司</th><th>国家</th><th>等级</th><th>状态</th><th>下次跟进</th><th>操作</th></tr></thead><tbody>';
  customers.forEach(function(c) {
    var selId = 'poolSel_' + c.id;
    var checked = selectedNewPool.has(c.id) ? ' checked' : '';
    var nf = c.next_follow_up || '';
    var dateClass = '';
    if (key === 'overdue') dateClass = 'overdue';
    if (key === 'today') dateClass = 'today';
    html += '<tr>';
    html += '<td><input type="checkbox" class="table-checkbox pool-cb" id="' + selId + '" data-id="' + c.id + '"' + checked + ' onchange="updatePoolSelection()"></td>';
    html += '<td><span class="cust-name">' + escapeHtml(c.name || '') + '</span></td>';
    html += '<td><span class="cust-company">' + escapeHtml(c.company || '') + '</span></td>';
    html += '<td>' + escapeHtml(c.country || '') + '</td>';
    html += '<td>' + (c.level ? levelBadge(c.level) : '') + '</td>';
    html += '<td>' + statusBadge(c.business_stage || '未标记') + '</td>';
    html += '<td class="next-date ' + dateClass + '">' + (nf || '-') + '</td>';
    html += '<td><button class="btn btn-sm" onclick="openEditModal(' + c.id + ')">编辑</button></td>';
    html += '</tr>';
  });
  html += '</tbody></table>';
  if (bodyEl) bodyEl.innerHTML = html;
}

function toggleAllPoolGroup(key, masterCb) {
  var bodyEl = document.getElementById('poolBody' + key.charAt(0).toUpperCase() + key.slice(1));
  if (!bodyEl) return;
  bodyEl.querySelectorAll('input.pool-cb').forEach(function(cb) {
    cb.checked = masterCb.checked;
    var id = parseInt(cb.dataset.id);
    if (masterCb.checked) selectedNewPool.add(id);
    else selectedNewPool.delete(id);
  });
  updatePoolSelection();
}

function updatePoolSelection() {
  selectedNewPool.clear();
  document.querySelectorAll('.pool-cb:checked').forEach(function(cb) { selectedNewPool.add(parseInt(cb.dataset.id)); });
  var bar = document.getElementById('newPoolBatchBar');
  // The retired pool page no longer ships; keep the selection bookkeeping inert
  // instead of throwing if an old caller still runs.
  if (!bar) return;
  if (selectedNewPool.size > 0) { bar.classList.add('show'); document.getElementById('newPoolBatchCount').textContent = '已选 ' + selectedNewPool.size + ' 项'; }
  else { bar.classList.remove('show'); }
}

async function batchCompleteGroup(groupKey) {
  var search = document.getElementById('newPoolSearch').value;
  var level = document.getElementById('newPoolLevelFilter').value;
  var businessStage = document.getElementById('newPoolStageFilter').value;
  try {
    var params = new URLSearchParams({ view: 'uncontacted', search: search, level: level, business_stage: businessStage });
    var data = await api('/api/customers?' + params.toString());
    var customers = data.customers || [];
    var today = new Date().toISOString().split('T')[0];
    var tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0];
    var dayAfter = new Date(Date.now() + 172800000).toISOString().split('T')[0];
    var weekEnd = getWeekEndDate();

    var targets = [];
    customers.forEach(function(c) {
      var nf = (c.next_follow_up || '').trim();
      if (groupKey === 'overdue' && nf && nf < today) targets.push(c);
      if (groupKey === 'today' && nf === today) targets.push(c);
      if (groupKey === 'tomorrow' && nf === tomorrow) targets.push(c);
      if (groupKey === 'week' && nf >= dayAfter && nf <= weekEnd) targets.push(c);
    });

    if (targets.length === 0) { showToast('该组暂无客户', 'info'); return; }

    _batchCompleteTargets = targets;
    _batchCompleteMode = 'newpool';
    document.getElementById('batchCompleteGroup').value = groupKey;
    document.getElementById('batchCompleteTitle').textContent = '将完成 ' + targets.length + ' 个客户的跟进';
    document.getElementById('batchCompleteResult').value = '';
    document.getElementById('batchCompleteNext').value = '';
    markBatchCompleteNextChip(null);
    openModal('batchCompleteModal');
  } catch(e) {}
}

function markBatchCompleteNextChip(button) {
  document.querySelectorAll('#batchCompleteModal .task-date-choices button').forEach(function(choice) {
    choice.classList.toggle('is-selected', choice === button);
    choice.setAttribute('aria-pressed', choice === button ? 'true' : 'false');
  });
}

// 与“记录沟通”里的 7 / 15 / 30 天一致：点一下把日期填成今天 + N 天。
function setBatchCompleteNextDate(days, button) {
  var date = new Date();
  date.setDate(date.getDate() + days);
  document.getElementById('batchCompleteNext').value = localDateString(date);
  markBatchCompleteNextChip(button);
}

async function submitBatchComplete() {
  if (!beginWrite('batchComplete')) return;
  var resetBatch = setActionFeedback(document.getElementById('batchCompleteSubmit'), 'pending', '保存中…');
  try {
    var result = document.getElementById('batchCompleteResult').value.trim() || '继续跟进';
    var nextDate = document.getElementById('batchCompleteNext').value.trim();
    var targets = _batchCompleteTargets || [];
    if (targets.length === 0) { closeModal('batchCompleteModal'); return; }

    var today = new Date().toISOString().split('T')[0];
    var completed = 0;
    var undoTokens = [];

    for (var i = 0; i < targets.length; i++) {
      try {
        var item = targets[i];
        if (_batchCompleteMode === 'newpool') {
          var cid = item.id;
          await api('/api/customers/' + cid + '/follow_history', {
            method: 'POST',
            body: JSON.stringify({ content: result, follow_date: today, result: result, next_plan: nextDate, is_reported: false })
          });
          if (nextDate) {
            await api('/api/customers/' + cid, { method: 'PUT', body: JSON.stringify({ next_follow_up: nextDate }) });
          }
        } else if (_batchCompleteMode === 'today') {
          var savedItem = await api('/api/reminders/' + item.id, { method: 'PUT', body: JSON.stringify({ result: result, next_follow_up: nextDate }) });
          if (savedItem && savedItem.undo_token) undoTokens.push(savedItem.undo_token);
        }
        completed++;
      } catch(e) {}
    }
    closeModal('batchCompleteModal', true);
    if (undoTokens.length) {
      showToastAction('已完成 ' + completed + ' 条跟进', 'success', '撤销', function() { undoCompletedTasks(undoTokens); });
    } else {
      showToast('已完成 ' + completed + ' 条跟进', 'success');
    }
    if (_batchCompleteMode === 'newpool') loadNewPool();
    else loadDashboard();
    _batchCompleteTargets = [];
  } finally {
    endWrite('batchComplete');
    resetBatch(0);
  }
}


// A focused customer card opens the same workspace as its name button.
if (window.trosaDesktop?.isDesktop) {
  document.addEventListener('keydown', function(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    var row = event.target;
    if (event.defaultPrevented || event.isComposing || event.repeat) return;
    if (!(row instanceof HTMLElement) || !row.matches('.customer-row-card[data-customer-id]')) return;
    event.preventDefault();
    openEditModal(Number(row.dataset.customerId));
  });
}
