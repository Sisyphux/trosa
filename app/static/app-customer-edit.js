// @ts-check
// ========== CUSTOMER EDIT MODAL ==========
var _customerDetailCache = null;
var _editingContactId = null;
var _editingContactOriginal = null;
var _customerDetailLoadToken = 0;
var _customerDetailLoadingId = null;
var _customerDetailController = null;
var _customerTimelinePage = 1;
var _customerTimelinePerPage = 3;
var _customerTimelineLoading = false;
var _customerSectionLoads = {};
var _customerWorkspaceCache = {};
var _customerWorkspaceCacheTtl = 15000;
// 从今天页打开客户详情时记住返回位置：关闭后回到今天页原来的选中客户和滚动。
var _customerWorkspaceReturn = null;
// 从阅读页的概况/联系人入口进入编辑时，保存或取消后回到原阅读位置。
var _cwOverviewReturn = null;
var _cwProfileBaseline = null;
var _cwProfileSaving = false;

// ---- 客户工作区 scope ----
// “哪个客户的工作区正开着”用 generation 表达：openEditModal 每次装载（新开或
// 重开同一客户）以及关闭工作区都会递增。异步操作在第一个 await 之前用
// beginCustomerScope() 捕获 scope，await 之后只允许通过 liveCustomerCache(scope)
// 触碰共享的工作区状态；期间切换、重开或关闭客户都会让 scope 失效，旧响应自然
// 被丢弃。逐点位的 id 比较（旧方案）有一个盲区：同一客户关闭后立刻重开时 id
// 相同，旧加载的响应仍会覆盖新一次加载的数据 —— generation 不受此影响。
var _customerScopeGeneration = 0;
function beginCustomerScope(customerId) {
  return {
    generation: _customerScopeGeneration,
    customerId: Number(customerId || (_customerDetailCache && _customerDetailCache.id) || 0)
  };
}
function customerScopeIsActive(scope) {
  return !!scope && !!_customerDetailCache &&
    scope.generation === _customerScopeGeneration &&
    Number(_customerDetailCache.id) === scope.customerId;
}

// await 之后触碰共享工作区状态的唯一合法入口：scope 已失效时返回 null，
// 调用方拿到 null 就直接丢弃这次响应。
function liveCustomerCache(scope) {
  return customerScopeIsActive(scope) ? _customerDetailCache : null;
}

function normalizeCustomerTimelineItems(items) {
  return (items || []).map(function(item) {
    if (item.type === 'outreach') {
      return Object.assign({}, item, {
        sent_date: item.sent_date || item.date || '',
        subject: item.subject || item.content || '开发邮件',
        content: item.content || '',
        reply_content: item.reply_content || item.result || ''
      });
    }
    return Object.assign({}, item, {
      follow_date: item.follow_date || item.date || ''
    });
  });
}

function customerWebsiteParts(customer) {
  var website = String((customer && customer.website) || '').trim();
  var url = website && !/^https?:\/\//i.test(website) ? 'https://' + website : website;
  var host = website;
  try { host = url ? new URL(url).hostname.replace(/^www\./, '') : ''; } catch (ignore) {}
  return { url: url, host: host };
}

// The identity reads as two quiet lines under the company name. A field that
// is not recorded is simply left out, never padded with "未记录".
// sela is a tool, never a customer source. Unknown channels read as the Google /
// website search the owner standardised on; raw import tags get plain wording.
var CW_IMPORT_SOURCE_LABELS = {
  sela: 'Google / 官网搜索', 'sela-v2': 'Google / 官网搜索', manual: '手动录入',
  excel: 'Excel / 历史导入', daily_recommendation: '每日推荐', gmail: '邮件', 'chat-attachment': '聊天附件'
};
function customerSourceLabel(value) {
  var raw = String(value == null ? '' : value).trim();
  if (/^(sela|自动开发)$/i.test(raw)) return 'Google / 官网搜索';
  return CW_IMPORT_SOURCE_LABELS[raw.toLowerCase()] || raw;
}

function updateCustomerWorkspaceIdentity(customer) {
  customer = customer || {};
  var title = document.getElementById('customerEditTitle');
  var meta = document.getElementById('customerWorkspaceMeta');
  var number = document.getElementById('cwMeta');
  if (title) title.textContent = customer.company || customer.name || '客户详情';
  if (window.trosaDesktop?.isDesktop && title && customer.id) document.title = title.textContent + ' - 操作台';
  if (number) number.textContent = '客户详情' + (customer.id ? ' ' + String(customer.id).padStart(3, '0') : '');
  var aiButton = document.getElementById('customerAiInboxButton');
  if (aiButton) {
    aiButton.hidden = !(currentUser && currentUser.id && customer.id);
  }
  if (!meta) return;
  var site = customerWebsiteParts(customer);
  var level = customer.level ? customerLevelForDisplay(customer.level) : '';
  var first = [window.trosaDesktop?.isDesktop ? countryDisplayName(customer.country) : customer.country, customer.industry || customer.field, level].filter(Boolean).map(escapeHtml).join(' · ');
  var second = [customer.source_detail, customerSourceLabel(customer.source)].filter(Boolean).map(escapeHtml);
  if (site.url) second.push('<a class="cw-site" href="' + escapeHtml(site.url) + '" target="_blank" rel="noopener" title="在新窗口访问 ' + escapeHtml(site.host) + '">' + escapeHtml(site.host) + '</a>');
  var aliases = (customer.aliases || []).filter(Boolean);
  if (aliases.length) {
    var names = [customer.company || customer.name].concat(aliases).filter(Boolean);
    second.unshift('名称：' + names.map(escapeHtml).join('、'));
  }
  setHtmlIfChanged(meta, (first ? '<b>' + first + '</b>' : '') + (first && second.length ? '<br>' : '') + second.join(' · '), { silent: true });
}

function setCustomerWorkspaceState(state, title, message, progress) {
  var modal = document.getElementById('customerEditModal');
  var loading = document.getElementById('customerWorkspaceLoading');
  var titleEl = document.getElementById('customerWorkspaceLoadingTitle');
  var messageEl = document.getElementById('customerWorkspaceLoadingMessage');
  var retryButton = document.getElementById('customerWorkspaceRetryButton');
  if (!modal || !loading) return;
  var wasBlocked = modal.classList.contains('is-loading') || modal.classList.contains('is-error');
  var blocked = state === 'loading' || state === 'error';
  modal.classList.toggle('is-loading', blocked);
  modal.classList.toggle('is-error', state === 'error');
  modal.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
  loading.hidden = !blocked;
  var artEl = loading.querySelector('.cw-state-art');
  if (artEl && state === 'loading' && !artEl.firstChild) artEl.innerHTML = '<span class="wait-in">' + _WAIT_PAGE + '</span>';
  if (titleEl) titleEl.textContent = title || (state === 'error' ? '客户资料暂时无法加载' : '正在读取…');
  if (messageEl) messageEl.textContent = message || (state === 'error' ? '可以重试；当前不会覆盖你正在查看的其他客户。' : '');
  if (retryButton) retryButton.hidden = state !== 'error';
  var app = modal.querySelector('.cw-app');
  if (app) {
    if (blocked) {
      if (app._dlReadyTimer) { clearTimeout(app._dlReadyTimer); app._dlReadyTimer = null; }
      app.classList.remove('cw-ready-in');
    } else if (state === 'ready' && wasBlocked && !_motionReduced && !isMotionLite()) {
      // Loading placeholder → real record: let the content arrive instead of
      // snapping in all at once. The class cleans up after the fade finishes.
      if (app._dlReadyTimer) clearTimeout(app._dlReadyTimer);
      app.classList.remove('cw-ready-in');
      void app.offsetWidth;
      app.classList.add('cw-ready-in');
      app._dlReadyTimer = setTimeout(function() {
        app._dlReadyTimer = null;
        app.classList.remove('cw-ready-in');
      }, 320);
    }
  }
}

function retryCustomerDetail() {
  var id = _customerDetailLoadingId || Number(document.getElementById('editCustomerId').value || 0);
  if (id) openEditModal(id);
}

function customerWorkspaceShellKey(customerId) {
  return 'tradeos.customer-shell.v1:' + String(currentUser && currentUser.id || '') + ':' + Number(customerId);
}

function readCustomerWorkspaceShell(customerId) {
  try {
    var cached = JSON.parse(sessionStorage.getItem(customerWorkspaceShellKey(customerId)) || 'null');
    return cached && cached.id === Number(customerId) ? cached : null;
  } catch (ignore) { return null; }
}

function writeCustomerWorkspaceShell(customer) {
  if (!customer || !customer.id) return;
  var shell = {
    id: Number(customer.id), name: customer.name || '', company: customer.company || '',
    country: customer.country || '', field: customer.field || customer.industry || '',
    website: customer.website || '', owner: customer.owner || ''
  };
  try { sessionStorage.setItem(customerWorkspaceShellKey(customer.id), JSON.stringify(shell)); } catch (ignore) {}
}

// ---- Customer workspace memory: current tab, profile draft ----
// Both are local conveniences only: they never leave this browser, they are
// keyed by account and customer id, and they are dropped once saved/discarded.
var CUSTOMER_TAB_IDS = ['editTabOutreach', 'editTabBasic', 'editTabContacts', 'editTabFiles', 'editTabTasks'];
var CUSTOMER_DRAFT_FIELDS = ['editName', 'editCompany', 'editCountry', 'editLevel', 'editBusinessRole',
  'editField', 'editBusinessStage', 'editSource', 'editSourceDetail', 'editNextFollowUp', 'editWebsite',
  'editTags', 'editProfile', 'editNotes'];
var _customerDraftTimer = null;

function customerStateUid() {
  return currentUser && (typeof currentUser === 'object' ? currentUser.id : currentUser) || '';
}

function customerTabStorageKey(customerId) {
  var uid = customerStateUid();
  if (!uid || !customerId) return '';
  return 'tradeos.cw-tab:' + uid + ':' + Number(customerId);
}

// ---- 客户工作区分区：当前分区的细线 ----
// 标签自己不再带底边；一条独立的线跟在当前标签下面。切换分区时滑过去（约 0.2 秒）；
// 初次打开、关闭后重开、直接打开客户地址时直接到位，不播滑入。
var _cwIndicatorTarget = null;
var _cwIndicatorSwitchedAt = 0;

function customerSectionIndicatorGeometry() {
  var modal = document.getElementById('customerEditModal');
  var nav = modal && modal.querySelector('.cw-nav');
  var active = nav && nav.querySelector('.cw-tab.active');
  if (!nav || !active) return null;
  var navRect = nav.getBoundingClientRect();
  var rect = active.getBoundingClientRect();
  // 工作区还没显示出来时量不到尺寸：等它显示后再定位。
  if (!navRect.width || !rect.width) return null;
  // 标签栏自身被缩放（页面整体缩放、祖先元素的缩放变换）时，屏幕像素要先换算回
  // 标签栏自己的坐标，否则线的位移会被放大两次。
  var navWidth = parseFloat(window.getComputedStyle(nav).width);
  var scale = navWidth > 0 && navRect.width > 0 ? navRect.width / navWidth : 1;
  if (!(scale > 0)) scale = 1;
  // 线的两端落在设备像素上：线只有 1px 高，落在半像素上会发虚。底边保持标签原来的
  // 差值不取整：标签底边本来就在半像素上，浏览器画原来的底边时也是先贴到设备像素再画。
  var ratio = window.devicePixelRatio || 1;
  var snap = function(value) { return Math.round(value * ratio) / ratio; };
  // 线是标签栏内容里的绝对定位元素：标签栏横向滚动时，线跟着内容一起走，
  // 所以要把滚动量加回去。
  var originLeft = navRect.left + nav.clientLeft - nav.scrollLeft;
  var left = (snap(rect.left) - originLeft) / scale;
  var right = (snap(rect.right) - originLeft) / scale;
  return {
    nav: nav, key: active.dataset.customerTab,
    x: left, w: Math.max(0, right - left), bottom: Math.max(0, (navRect.bottom - rect.bottom) / scale)
  };
}

function positionCustomerSectionIndicator() {
  var geometry = customerSectionIndicatorGeometry();
  if (!geometry) return;
  var nav = geometry.nav;
  var line = nav.querySelector('.cw-nav-indicator');
  if (!line) {
    line = document.createElement('span');
    line.className = 'cw-nav-indicator';
    line.setAttribute('aria-hidden', 'true');
    nav.appendChild(line);
  }
  _cwIndicatorTarget = { key: geometry.key, x: geometry.x, w: geometry.w };
  nav.classList.add('has-indicator');
  nav.style.setProperty('--cw-ind-x', geometry.x + 'px');
  nav.style.setProperty('--cw-ind-w', geometry.w + 'px');
  nav.style.setProperty('--cw-ind-b', geometry.bottom + 'px');
}

// 只有用户切换分区时才允许滑动；打开、重开、恢复上次分区时直接到位。
function armCustomerSectionIndicator(on) {
  var nav = document.querySelector('#customerEditModal .cw-nav');
  if (nav) nav.classList.toggle('is-armed', !!on);
  _cwIndicatorSwitchedAt = on ? performance.now() : 0;
}

// 标签宽度会随数量数字变化，窗口尺寸变化也会改标签位置：变了就重新对齐，不滑。
function initCustomerSectionIndicator() {
  var nav = document.querySelector('#customerEditModal .cw-nav');
  if (!nav) return;
  var reposition = function() {
    var geometry = customerSectionIndicatorGeometry();
    if (!geometry) return;
    var target = _cwIndicatorTarget;
    if (target && target.key === geometry.key && target.x === geometry.x && target.w === geometry.w) return;
    // 用户刚切到这一分区、滑动还没结束或刚结束：数量数字这时才加载出来，标签会变宽变窄，
    // 线继续滑到新位置，不跳。其它情况（窗口变化、打开时对齐）一律直接到位。
    var sliding = geometry.nav.classList.contains('is-armed') && target && target.key === geometry.key &&
      performance.now() - _cwIndicatorSwitchedAt < 1500;
    // 重新对齐一律直接到位，不滑。
    if (!sliding) geometry.nav.classList.remove('is-armed');
    positionCustomerSectionIndicator();
  };
  if (window.ResizeObserver) {
    var observer = new ResizeObserver(reposition);
    observer.observe(nav);
    Array.prototype.forEach.call(nav.querySelectorAll('.cw-tab'), function(tab) { observer.observe(tab); });
  }
  window.addEventListener('resize', reposition, { passive: true });
}

function rememberCustomerSection(tabId) {
  var id = (document.getElementById('editCustomerId') || {}).value;
  var key = customerTabStorageKey(id);
  if (!key || CUSTOMER_TAB_IDS.indexOf(tabId) < 0) return;
  try { sessionStorage.setItem(key, tabId); } catch (e) {}
}

function restoreCustomerSection(customerId) {
  var key = customerTabStorageKey(customerId);
  if (!key) return;
  var saved = '';
  try { saved = sessionStorage.getItem(key) || ''; } catch (e) {}
  if (saved && saved !== 'editTabOutreach' && CUSTOMER_TAB_IDS.indexOf(saved) >= 0) switchCustomerSection(saved, { instant: true });
}

// 从今天页打开的客户详情：关闭时回今天，并把被点的那条沟通记录滚进视野、点亮。
function customerWorkspaceReturnsToday() {
  return !!(_customerWorkspaceReturn && _customerWorkspaceReturn.page === 'dashboard');
}

function syncCustomerWorkspaceBrand() {
  var brand = document.querySelector('#customerEditModal .cw-brand');
  if (!brand) return;
  var label = customerWorkspaceReturnsToday() ? '返回今天' : '返回客户列表';
  if (window.trosaDesktop?.isDesktop) {
    brand.innerHTML = uiIcon('back');
    brand.setAttribute('aria-label', label);
  } else brand.textContent = label;
  brand.title = label;
}

function locateCustomerTimelineRecord(key) {
  if (!key) return false;
  var modal = document.getElementById('customerEditModal');
  var list = document.getElementById('outreachList');
  var row = list && list.querySelector('.cw-row[data-motion-key="' + key + '"]');
  if (!modal || !row) return false;
  if (modal.dataset.section !== 'editTabOutreach') {
    showCustomerSection('editTabOutreach');
    rememberCustomerSection('editTabOutreach');
  }
  Array.prototype.forEach.call(list.querySelectorAll('.cw-row.is-lit'), function(node) {
    if (node !== row) node.classList.remove('is-lit');
  });
  row.classList.add('is-lit');
  var body = row.closest('.cw-pbody');
  var scroller = null;
  if (body && body.clientHeight > 0 && body.scrollHeight > body.clientHeight + 1) scroller = body;
  else if (modal.clientHeight > 0 && modal.scrollHeight > modal.clientHeight + 1) scroller = modal;
  if (scroller) {
    var rowBox = row.getBoundingClientRect();
    var box = scroller.getBoundingClientRect();
    var target = rowBox.top - box.top + scroller.scrollTop - Math.max(0, (scroller.clientHeight - rowBox.height) / 2);
    scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, target));
  } else if (typeof row.scrollIntoView === 'function') {
    row.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  if (typeof row.focus === 'function') row.focus({ preventScroll: true });
  return true;
}

function customerDraftStorageKey(customerId) {
  var uid = customerStateUid();
  if (!uid || !customerId) return '';
  return 'tradeos.cw-draft:' + uid + ':' + Number(customerId);
}

function readCustomerDraft(customerId) {
  var key = customerDraftStorageKey(customerId);
  if (!key) return null;
  try {
    var raw = sessionStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

function clearCustomerDraft(customerId) {
  var key = customerDraftStorageKey(customerId);
  if (!key) return;
  try { sessionStorage.removeItem(key); } catch (e) {}
}

function collectCustomerProfileValues() {
  var values = {};
  CUSTOMER_DRAFT_FIELDS.forEach(function(fieldId) {
    var field = document.getElementById(fieldId);
    if (field) values[fieldId] = field.value;
  });
  return values;
}

function persistCustomerDraftNow() {
  clearTimeout(_customerDraftTimer);
  var id = (document.getElementById('editCustomerId') || {}).value;
  var modal = document.getElementById('customerEditModal');
  if (!id || !modal || !modal.classList.contains('show')) return;
  var key = customerDraftStorageKey(id);
  if (!key) return;
  try { sessionStorage.setItem(key, JSON.stringify({...collectCustomerProfileValues(), _before:_cwProfileBaseline, _server:_cwServerBaseline})); } catch (e) {}
}

function scheduleCustomerDraftSave() {
  clearTimeout(_customerDraftTimer);
  _customerDraftTimer = setTimeout(persistCustomerDraftNow, 400);
}

function applyCustomerDraft(customerId) {
  var draft = readCustomerDraft(customerId);
  if (!draft) return;
  CUSTOMER_DRAFT_FIELDS.forEach(function(fieldId) {
    if (!Object.prototype.hasOwnProperty.call(draft, fieldId)) return;
    var key = CW_PROFILE_FIELDS.find(pair=>pair[1]===fieldId)?.[0];
    if (key && draft._before && _cwProfileBaseline) {
      if (String(draft[fieldId]).trim() === String(draft._before[key] ?? '').trim()) return;
      _cwProfileBaseline[key] = draft._before[key];
      if (draft._server && _cwServerBaseline) _cwServerBaseline[key] = draft._server[key];
    }
    var field = document.getElementById(fieldId);
    if (field) field.value = draft[fieldId];
  });
}

document.addEventListener('input', function(event) {
  var target = event.target;
  if (!(target instanceof Element) || !target.closest('#customerEditModal')) return;
  if (CUSTOMER_DRAFT_FIELDS.indexOf(target.id) < 0) return;
  scheduleCustomerDraftSave();
}, true);
document.addEventListener('change', function(event) {
  var target = event.target;
  if (!(target instanceof Element) || !target.closest('#customerEditModal')) return;
  if (CUSTOMER_DRAFT_FIELDS.indexOf(target.id) < 0) return;
  scheduleCustomerDraftSave();
}, true);

function fillCustomerProfileForm(c) {
  _cwServerBaseline = c?.edit_baseline ? {...c.edit_baseline} : null;
  c = c || {};
  document.getElementById('editName').value = c.name || '';
  document.getElementById('editCompany').value = c.company || '';
  document.getElementById('editCountry').value = c.country || '';
  setCustomerLevelFieldValue(c.level || 'C');
  document.getElementById('editBusinessRole').value = c.business_role || '';
  document.getElementById('editField').value = c.field || '';
  document.getElementById('editBusinessStage').value = c.business_stage || '';
  document.getElementById('editSource').value = c.source || '';
  document.getElementById('editSourceDetail').value = c.source_detail || '';
  document.getElementById('editNextFollowUp').value = (c.next_follow_up || '').substring(0, 10);
  document.getElementById('editWebsite').value = c.website || '';
  document.getElementById('editTags').value = c.tags || '';
  document.getElementById('editProfile').value = c.profile || '';
  document.getElementById('editNotes').value = c.notes || '';
  _cwProfileBaseline = collectCustomerProfilePayload();
}

var CW_PROFILE_FIELDS = [
  ['name', 'editName'], ['company', 'editCompany'], ['country', 'editCountry'], ['level', 'editLevel'],
  ['business_role', 'editBusinessRole'], ['field', 'editField'], ['business_stage', 'editBusinessStage'],
  ['source', 'editSource'], ['source_detail', 'editSourceDetail'], ['website', 'editWebsite'],
  ['tags', 'editTags'], ['profile', 'editProfile'], ['notes', 'editNotes']
];

function collectCustomerProfilePayload() {
  var values = {};
  CW_PROFILE_FIELDS.forEach(function(pair) {
    var field = document.getElementById(pair[1]);
    values[pair[0]] = field ? String(field.value || '').trim() : '';
  });
  if (!window.trosaDesktop?.isDesktop) {
    var next = document.getElementById('editNextFollowUp');
    values.next_follow_up = next ? String(next.value || '').trim() : '';
  }
  return values;
}

function buildCustomerProfileSaveData() {
  var baseline = _cwProfileBaseline || {};
  var current = collectCustomerProfilePayload();
  var data = {};
  Object.keys(current).forEach(function(key) {
    var before = baseline[key] === undefined ? '' : String(baseline[key]).trim();
    if (current[key] !== before) data[key] = current[key];
  });
  return data;
}

// 一次保存只清掉“已经发出去的那份”。保存期间继续打的字要留着，作为下一份草稿；
// 长备注在保存前后都被改过时按字拼接，已经保存的前缀不丢、也不重复。
function settleCustomerProfileSave(id, snapshot, saved, scope) {
  clearTimeout(_customerDraftTimer);
  if (!scope || !customerScopeIsActive(scope)) {
    // 已经换到别的客户：不回写界面，只清掉这位客户自己那份旧草稿。
    clearCustomerDraft(id);
    return;
  }
  var pending = false;
  CW_PROFILE_FIELDS.forEach(function(pair) {
    var key = pair[0], field = document.getElementById(pair[1]);
    if (!field) return;
    var before = snapshot[key] === undefined ? '' : String(snapshot[key]);
    var now = String(field.value || '');
    if (now === before) return;
    if ((key === 'profile' || key === 'notes') && before && now.indexOf(before) === 0) {
      // 保存期间接着往后写：已保存的一段照旧，新写的一段接在后面。服务端会去掉
      // 首尾空白，原来结尾的换行要补回来，否则新段落会粘在上一段末尾。
      var tail = now.slice(before.length);
      field.value = String(saved[key] || '') + (tail && /\s$/.test(before) ? '\n' : '') + tail;
    }
    pending = true;
  });
  _cwProfileBaseline = saved;
  if (!pending) {
    markModalClean('customerEditModal');
    clearCustomerDraft(id);
    return;
  }
  // 干净状态对应“已保存的内容”，新输入仍算未保存：先把字段换成已保存的值记下
  // 干净快照，再换回带新内容的当前值。
  var live = {};
  CW_PROFILE_FIELDS.forEach(function(pair) {
    var field = document.getElementById(pair[1]);
    if (field) live[pair[1]] = field.value;
  });
  CW_PROFILE_FIELDS.forEach(function(pair) {
    var field = document.getElementById(pair[1]);
    if (field) field.value = saved[pair[0]] === undefined ? '' : String(saved[pair[0]]);
  });
  markModalClean('customerEditModal');
  CW_PROFILE_FIELDS.forEach(function(pair) {
    var field = document.getElementById(pair[1]);
    if (field) field.value = live[pair[1]];
  });
  persistCustomerDraftNow();
  setProfileEditStatus('已保存，保存时新写的内容还没保存', false);
}

function cwOverviewReturnMatches(tab) {
  return !!(_cwOverviewReturn && _cwOverviewReturn.tab === tab);
}

function returnToOverviewAfterEdit(focusTitle) {
  var state = _cwOverviewReturn;
  _cwOverviewReturn = null;
  var modal = document.getElementById('customerEditModal');
  if (!state || !modal || !modal.classList.contains('show')) return false;
  var currentId = Number(document.getElementById('editCustomerId').value);
  if (state.customerId && currentId !== state.customerId) return false;
  var home = modal.querySelector('.co-home');
  if (!home || home.hidden) return false;
  home.click();
  if (focusTitle) {
    var titles = focusTitle === '管理概况' ? ['管理概况', '管理补充资料'] : [focusTitle];
    for (var i = 0; i < titles.length; i++) {
      var button = modal.querySelector('#companyInfo .co-subhead button[aria-label="' + titles[i] + '"]');
      if (button) { button.focus({ preventScroll: true }); break; }
    }
  }
  return true;
}

function scheduleReturnToOverview(focusTitle) {
  setTimeout(function() { returnToOverviewAfterEdit(focusTitle); }, 0);
}

function setProfileEditStatus(message, isError) {
  var status = document.getElementById('cwProfileStatus');
  if (!status) return;
  status.textContent = message || '';
  status.classList.toggle('is-error', !!isError);
}

function autosizeCustomerTextarea(field) {
  if (!field) return;
  field.style.height = 'auto';
  var next = field.scrollHeight;
  if (next > 0) field.style.height = next + 'px';
}

function autosizeProfileFields() {
  var form = document.getElementById('cwProfileForm');
  if (!form || form.hidden) return;
  autosizeCustomerTextarea(document.getElementById('editProfile'));
  autosizeCustomerTextarea(document.getElementById('editNotes'));
}

function revealProfileTarget(target) {
  if (!target) return;
  var form = document.getElementById('cwProfileForm');
  var actions = form && form.querySelector('.cw-form-actions');
  var scroller = target.parentElement;
  while (scroller && scroller !== document.body) {
    var style = window.getComputedStyle(scroller);
    if (/(auto|scroll)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight + 1) break;
    scroller = scroller.parentElement;
  }
  if (!scroller || scroller === document.body) return;
  var targetBox = target.getBoundingClientRect();
  var box = scroller.getBoundingClientRect();
  var limit = box.bottom;
  if (actions) {
    var actionBox = actions.getBoundingClientRect();
    if (actionBox.height && actionBox.top >= box.top && actionBox.top < box.bottom) limit = Math.min(limit, actionBox.top);
  }
  if (targetBox.bottom > limit - 8) scroller.scrollTop += targetBox.bottom - limit + 16;
}

function focusProfileEditor() {
  var notes = document.getElementById('editNotes');
  var profile = document.getElementById('editProfile');
  var target = notes && notes.value.trim() ? notes : profile;
  if (!target || target.offsetParent === null) return;
  try {
    target.focus({ preventScroll: true });
    var end = target.value.length;
    target.setSelectionRange(end, end);
  } catch (e) { try { target.focus(); } catch (e2) {} }
  if (target === notes && notes.value.trim()) revealProfileTarget(target);
}

// Before a customer's data arrives the room keeps its shape but holds nothing
// from the previous customer: the focal and the column show a quiet placeholder.
function resetCustomerWorkspaceRoom() {
  var aiButton = document.getElementById('customerAiInboxButton');
  if (aiButton) aiButton.hidden = true;
  var who = document.getElementById('cwWho');
  if (who) who.textContent = currentUser && (currentUser.name || currentUser.label || currentUser.id) || '';
  ['customerNextTask', 'customerTraitsList', 'customerTraitsCount', 'cwFocusActions', 'cwProfileView', 'contactsList', 'customerFilesList', 'customerTasksList', 'cwWaiting', 'cwDate'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) {
      if (window.trosaDesktop?.isDesktop) delete el._htmlSig;
      el.innerHTML = '';
    }
  });
  ['contactsList', 'customerFilesList', 'customerTasksList', 'customerTraitsList'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) delete el.dataset.loaded;
  });
  var quick = document.getElementById('customerTaskQuickActions');
  if (quick) quick.hidden = true;
  var list = document.getElementById('outreachList');
  if (list) list.innerHTML = '<div class="cw-empty cw-wait">' + waitHtml('正在读取沟通记录…', 'block') + '</div>';
  var more = document.getElementById('customerTimelineMore');
  if (more) { more.hidden = true; more.innerHTML = ''; }
  _cwOverviewReturn = null;
  _cwProfileBaseline = null;
  _cwProfileSaving = false;
  setProfileEditStatus('', false);
  ['cwCountTimeline', 'cwCountTasks', 'cwCountFiles', 'cwCountContacts'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.textContent = '—';
  });
  closeCwForms();
  armCustomerSectionIndicator(false);
  showCustomerSection('editTabOutreach');
}

// The tray is local to this computer. Its pins are separate from the web
// priority light, and the bridge only reports the state after a toggle.
async function runDesktopCustomerAction(action, customerId) {
  var desktop = window.trosaDesktop;
  var id = Number(customerId);
  if (!desktop?.isDesktop || !currentUser?.id || !Number.isSafeInteger(id) || id <= 0) return;
  try {
    if (action === 'pin') {
      var customer = _customerDetailCache;
      var name = Number(customer?.id) === id ? customer.company || customer.name : '';
      var result = await desktop.togglePin(id, name);
      if (!result?.ok || typeof result.pinned !== 'boolean') throw new Error();
      showToast(result.pinned ? '已固定到桌面托盘' : '已取消托盘固定', 'success');
    } else if (await desktop.openCustomerWindow(id) === false) throw new Error();
  } catch (error) {
    showToast(action === 'pin' ? '未能切换托盘固定状态' :
      '未能打开客户窗口', 'error');
  }
}

if (window.trosaDesktop?.isDesktop) {
  // Older shells inject a second open-customer listener after page load.
  window.addEventListener('trosa-desktop:open-customer', function(event) {
    event.stopImmediatePropagation();
    runDesktopCustomerAction('open', /** @type {CustomEvent} */ (event).detail?.customerId);
  }, true);
  window.addEventListener('trosa-desktop:toggle-pin', function(event) {
    runDesktopCustomerAction('pin', /** @type {CustomEvent} */ (event).detail?.customerId);
  });

  var desktopTools = document.getElementById('cwExportTools');
  if (desktopTools) {
    desktopTools.classList.add('cw-desktop-tools');
    desktopActionMenu(desktopTools, desktopTools.querySelectorAll('button'), 'desktopCustomerActions', '客户操作');
    [['open', 'external', '在独立窗口打开'], ['pin', 'bookmark', '固定到托盘或取消固定']].forEach(function(item) {
      if (!(item[0] === 'pin' ? window.trosaDesktop.togglePin : window.trosaDesktop.openCustomerWindow)) return;
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'cw-link cw-link-ic cw-desktop-action';
      button.title = item[2];
      button.setAttribute('aria-label', item[2]);
      button.innerHTML = typeof handIcon === 'function' ? handIcon(item[1], { cls: 'cw-ic' }) : uiIcon(item[1]);
      button.onclick = async function() {
        button.disabled = true;
        try { await runDesktopCustomerAction(item[0], _customerDetailCache?.id); }
        finally { button.disabled = false; }
      };
      desktopTools.prepend(button);
    });
  }
}

async function openEditModal(id, options) {
  id = Number(id);
  if (!id) return;
  options = options || {};
  var locateKey = String(options.locateKey || '');
  var modal = document.getElementById('customerEditModal');
  if (!modal) return;
  var workspaceAlreadyOpen = modal.classList.contains('show');
  var desktopList = !!(window.trosaDesktop?.isDesktop && currentPage === 'customers' && !options.fromRoute && !locateKey);
  if (desktopList && workspaceAlreadyOpen && _customerDetailCache?.id === id) return;
  if (desktopList && workspaceAlreadyOpen && Number(document.getElementById('editCustomerId').value) !== id &&
      (contactEditIsDirty() || customerModalIsDirty('customerEditModal'))) {
    closeModal('customerEditModal');
    return;
  }
  if (desktopList && window.desktopCompany) {
    // The overview already has two panes. Keep the list mounted underneath.
    modal.classList.remove('desktop-customer-reader');
    modal.setAttribute('aria-modal', 'true');
    if (workspaceAlreadyOpen) persistCustomerDraftNow();
  } else if (desktopList) {
    modal.classList.add('desktop-customer-reader');
    modal.setAttribute('aria-modal', window.innerWidth >= 1100 ? 'false' : 'true');
    if (workspaceAlreadyOpen) persistCustomerDraftNow();
  } else if (!workspaceAlreadyOpen) {
    modal.classList.remove('desktop-customer-reader');
    modal.setAttribute('aria-modal', 'true');
  }
  // A direct route must render here, otherwise the child window opens itself.
  // Today and timeline jumps keep their position under the in-page reader.
  if (window.trosaDesktop?.isDesktop && window.trosaDesktop.openCustomerWindow &&
      !desktopList && options.returnTo !== 'dashboard' && !options.fromRoute && !locateKey && !workspaceAlreadyOpen) {
    return runDesktopCustomerAction('open', id);
  }
  if (!workspaceAlreadyOpen) {
    // Today keeps its own page underneath the workspace so closing lands back on
    // the same selected customer, scroll position and page contents.
    if (!options.fromRoute && options.returnTo === 'dashboard') {
      _customerWorkspaceReturn = { page: 'dashboard' };
      saveAppScrollNow();
    } else {
      _customerWorkspaceReturn = null;
    }
    syncCustomerWorkspaceBrand();
  }
  _editingContactId = null;
  _editingContactOriginal = null;
  if (_customerDetailLoadingId === id && modal.classList.contains('is-loading') && !modal.classList.contains('is-error')) return;
  if (!options.fromRoute) {
    // The workspace has its own address.  The customer page sits behind it, so
    // closing (or Back) lands on the list the workspace belongs to.  The address
    // is pushed first: the customers loader must not replace it with the list.
    // A remembered shell already knows the name; otherwise the id stands in
    // until the detail arrives and the address becomes the name.
    var cachedAddressShell = readCustomerWorkspaceShell(id);
    pushAppRoute(cachedAddressShell && cachedAddressShell.name
      ? customerAddressUrl(cachedAddressShell) : '/customers/' + id);
    if (!customerWorkspaceReturnsToday() && currentPage !== 'customers') switchPage('customers', { fromRoute: true });
  }

  var requestToken = ++_customerDetailLoadToken;
  _customerDetailLoadingId = id;
  window.desktopCompany?.reset();
  // A new workspace load supersedes every in-flight echo of the previous one —
  // including a reload of the same customer, whose id would be identical.
  _customerScopeGeneration++;
  if (_customerDetailController) _customerDetailController.abort();
  _customerDetailController = typeof AbortController === 'function' ? new AbortController() : null;
  _customerDetailCache = null;
  document.getElementById('customerEditTitle').textContent = '客户详情';
  document.getElementById('customerWorkspaceMeta').textContent = '';
  resetCustomerWorkspaceRoom();
  var cachedShell = readCustomerWorkspaceShell(id);
  if (cachedShell) updateCustomerWorkspaceIdentity(cachedShell);
  setCustomerWorkspaceState('loading', '正在读取…', '', 24);
  openModal('customerEditModal');
  positionCustomerSectionIndicator();
  // Focus enters the room itself (not the brand button), so Tab starts from the
  // top bar without drawing a ring on arrival.
  requestAnimationFrame(function() {
    var room = document.querySelector('#customerEditModal .cw-app');
    if (room && modal.classList.contains('show')) room.focus({ preventScroll: true });
  });
  if (window.refreshDaylightRest) window.refreshDaylightRest(true);
  var detailTimedOut = false;
  var detailSlowNotice = setTimeout(function() {
    if (requestToken !== _customerDetailLoadToken || !_customerDetailController) return;
    setCustomerWorkspaceState('loading', '正在连接本地服务…', '响应时间较长，系统会自动重试，请先保持这个窗口打开。', 58);
  }, 4500);
  var detailTimeout = setTimeout(function() {
    if (requestToken !== _customerDetailLoadToken || !_customerDetailController) return;
    detailTimedOut = true;
    setCustomerWorkspaceState('error', '客户资料加载时间较长', '服务响应超过 15 秒。可以重试，或先关闭这个窗口。', 100);
    _customerDetailController.abort();
  }, 15000);

  try {
    var requestOptions = {
      signal: _customerDetailController ? _customerDetailController.signal : undefined,
      silentError: true,
      retryAttempts: 3,
      retryDelayMs: 500
    };
    var cachedWorkspace = _customerWorkspaceCache[id];
    var useCachedWorkspace = cachedWorkspace && (Date.now() - cachedWorkspace.savedAt < _customerWorkspaceCacheTtl);
    if (window.desktopCompany) _customerTimelinePerPage = 20;
    var primary = Promise.all([
      useCachedWorkspace ? Promise.resolve(cachedWorkspace.summary) : api('/api/customers/' + id + '/summary', requestOptions),
      useCachedWorkspace ? Promise.resolve(cachedWorkspace.timeline) : api('/api/customers/' + id + '/timeline?page=1&per_page=' + _customerTimelinePerPage, requestOptions)
    ]);
    // The desktop reader always shows these sections. Start them now, but
    // only the scoped section renderer may apply their results or retry.
    var sections = window.desktopCompany?.prefetch(id, requestOptions.signal);
    var parts = await primary;
    if (requestToken !== _customerDetailLoadToken) return;
    if (locateKey) {
      // The clicked record can be older than the workspace's first page (which
      // holds 3 records by default). Widen the first page until it is included,
      // using the same steps as refreshCustomerTimeline's ensureKey.
      var locatedItems = normalizeCustomerTimelineItems((parts[1] && parts[1].items) || []);
      var locatePagination = parts[1] && parts[1].pagination;
      var locatePerPage = Number(locatePagination && locatePagination.per_page) || _customerTimelinePerPage;
      var locateFound = locatedItems.some(function(item) { return customerTimelineKey(item) === locateKey; });
      var locateSteps = [10, 20, 50];
      for (var locateStep = 0; !locateFound && locatePagination && locatePagination.has_next && locateStep < locateSteps.length; locateStep++) {
        var nextPerPage = locateSteps[locateStep];
        if (nextPerPage <= locatePerPage) continue;
        parts[1] = await api('/api/customers/' + id + '/timeline?page=1&per_page=' + nextPerPage, requestOptions);
        if (requestToken !== _customerDetailLoadToken) return;
        locatePagination = parts[1] && parts[1].pagination;
        locatePerPage = Number(locatePagination && locatePagination.per_page) || nextPerPage;
        locatedItems = normalizeCustomerTimelineItems((parts[1] && parts[1].items) || []);
        locateFound = locatedItems.some(function(item) { return customerTimelineKey(item) === locateKey; });
      }
      if (locateFound && useCachedWorkspace && _customerWorkspaceCache[id]) {
        _customerWorkspaceCache[id].timeline = parts[1];
        _customerWorkspaceCache[id].savedAt = Date.now();
      }
    }
    if (!parts[0] || Number(parts[0].id) !== id) throw new Error('客户资料不匹配');
    if (!useCachedWorkspace) _customerWorkspaceCache[id] = { savedAt: Date.now(), summary: parts[0], timeline: parts[1] };
    var c = parts[0];
    var timelineItems = normalizeCustomerTimelineItems((parts[1] && parts[1].items) || []);
    if (!Array.isArray(c.recent_facts)) {
      c.recent_facts = timelineItems.slice(0, 3).map(function(item) {
        return {
          type: item.type, id: item.id, date: item.date || item.follow_date || item.sent_date || '',
          activity_type: item.activity_type || '', content: item.content || item.subject || '',
          result: item.result || item.reply_content || '', source: item.type === 'outreach' ? '开发邮件' : '沟通记录',
          source_detail: item.source || item.activity_type || ''
        };
      });
    }
    c.follow_history = timelineItems.filter(function(item) { return item.type === 'follow'; });
    c.outreach_emails = timelineItems.filter(function(item) { return item.type === 'outreach'; });
    c.timeline_items = timelineItems;
    c.timeline_pagination = (parts[1] && parts[1].pagination) || {};
    // Only the nearest task is part of the summary. Never reuse a previous
    // opening's section data as the result of a new read.
    c.reminders = c.next_task ? [c.next_task] : [];
    c.tasks = null;
    c.contacts = null;
    if (sections || !Array.isArray(c.files)) c.files = null;
    if (requestToken !== _customerDetailLoadToken) return;
    writeCustomerWorkspaceShell(c);
    rememberRecentCustomer(c.id);
    // Keep the numeric address in Electron for deep links and notifications.
    replaceAppRoute(customerAddressUrl(c));
    document.getElementById('editCustomerId').value = c.id;
    updateCustomerWorkspaceIdentity(c);
    fillCustomerProfileForm(c);
    applyCustomerDraft(c.id);
    ['contactName', 'contactTitle', 'contactEmail', 'contactPhone', 'contactWhatsapp', 'contactLinkedin',
     'bulkContactEmails', 'followHistoryContent', 'followHistoryResult', 'followHistoryNextTask', 'followHistoryNext']
      .forEach(function(fieldId) { var field = document.getElementById(fieldId); if (field) { if (field.isContentEditable) field.innerHTML = ''; else field.value = ''; } });
    document.getElementById('followHistoryDirectionOverride').value = 'auto';
    document.getElementById('followHistoryReport').checked = false;
    resetFollowHistoryDate();
    _communicationAnalyses.history = null;
    updateAutoDirectionPreview('history');
    var historyAnalysis = document.getElementById('followHistoryAnalysis');
    if (historyAnalysis) { historyAnalysis.hidden = true; historyAnalysis.innerHTML = ''; }
    var bulkValidation = document.getElementById('bulkContactEmailValidation');
    if (bulkValidation) { bulkValidation.hidden = true; bulkValidation.innerHTML = ''; }
    switchCustomerCompose('history');
    closeCwForms();
    renderFollowTimeline(c.follow_history || [], c.outreach_emails || []);
    renderCustomerFactsBrief(c);
    _customerFollowHint = c.follow_hint || null;
    _customerClockTz = c.timezone || '';
    _customerReplyHabit = c.reply_habit || '';
    renderCustomerNextTask(c.reminders || []);
    _customerDetailCache = c;
    _customerTimelinePage = 1;
    _customerTimelinePerPage = Number(c.timeline_pagination && c.timeline_pagination.per_page) || 3;
    _customerTimelineLoading = false;
    _customerSectionLoads = {};
    renderCustomerTimelineMore(c.timeline_pagination);
    showCustomerSection('editTabOutreach');
    if (!window.desktopCompany) loadCustomerTraits(c.id);
    if (!locateKey && !window.desktopCompany) restoreCustomerSection(c.id);

    // 摘要和往来到达后即可阅读，其他区块独立更新。
    setCustomerWorkspaceState('ready');
    window.desktopCompany?.open(c, locateKey, sections);
    markModalClean('customerEditModal');
    if (window.refreshDaylightRest) window.refreshDaylightRest(true);
    if (locateKey && !window.desktopCompany) {
      window.requestAnimationFrame(function() {
        if (requestToken === _customerDetailLoadToken) locateCustomerTimelineRecord(locateKey);
      });
    }
  } catch(e) {
    if (requestToken !== _customerDetailLoadToken || ((e && e.name === 'AbortError') && !detailTimedOut)) return;
    _customerDetailController?.abort();
    var detailErrorMessage = '网络或本地服务响应较慢。请点击“重新加载”再试一次。';
    if (detailTimedOut) detailErrorMessage = '服务响应超过 15 秒。请点击“重新加载”再试一次。';
    else if (e && e.status === 404) detailErrorMessage = '这条客户资料可能已被删除或当前数据源已变化。请刷新客户列表后再试。';
    else if (e && e.status >= 500) detailErrorMessage = '本地数据服务暂时繁忙或被系统占用。请点击“重新加载”，不会影响已保存的数据。';
    else if (e && e.kind === 'parse') detailErrorMessage = '收到的数据不完整，系统已自动重试仍未成功。请点击“重新加载”。';
    if (e && e.status === 404 && options.fromRoute) {
      // A bookmarked address whose customer was archived or removed later.
      showToast('客户不存在或已归档', 'error');
      closeModal('customerEditModal', true);
      closeCustomerRouteToList();
      return;
    }
    setCustomerWorkspaceState('error', '客户资料加载失败', detailErrorMessage, 100);
    showToast('客户资料加载失败，可以点击“重新加载”重试', 'error');
  } finally {
    clearTimeout(detailSlowNotice);
    clearTimeout(detailTimeout);
    // Desktop sections can still be in flight. Close/switch aborts the same controller.
    if (!sections && requestToken === _customerDetailLoadToken) _customerDetailController = null;
  }
}

async function copyEmailsToClipboard(emails) {
  var unique = Array.from(new Set((emails || []).map(function(email) {
    return String(email || '').trim().toLowerCase();
  }).filter(Boolean)));
  if (!unique.length) { showToast('该客户没有可复制的邮箱', 'info'); return false; }
  var text = unique.join('\n');
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制 ' + unique.length + ' 个邮箱到剪贴板', 'success');
    return true;
  } catch (e) {
    await showAppPrompt({ title: '复制邮箱', message: '未能自动复制，请从下方复制。', label: '邮箱地址', value: text, readonly: true, submitLabel: '完成' });
    return false;
  }
}
// CSV 导出走 fetch：直接导航到接口的话，401 会把浏览器带到一段 JSON 上，
// 用户既看不到提示，也回不到刚才的列表。
function csvFilenameFromResponse(response) {
  var header = response.headers && response.headers.get ? String(response.headers.get('Content-Disposition') || '') : '';
  var match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(header);
  if (!match) return '';
  try { return decodeURIComponent(match[1].trim()); } catch (error) { return match[1].trim(); }
}

function defaultCsvFilename() {
  var now = new Date();
  var stamp = now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
  return 'crm_contacts_' + stamp + '.csv';
}

async function exportAllContacts() {
  var response;
  try {
    response = await fetch('/api/contacts/export.csv', { credentials: 'include', cache: 'no-store' });
  } catch (error) {
    showToast('导出失败：无法连接服务，请检查网络后重试', 'error');
    return;
  }
  if (response.status === 401) {
    var payload = {};
    try { payload = await response.json(); } catch (bodyError) { payload = {}; }
    if (payload && payload.login_required === true) { handleSessionExpired(); return; }
    showToast('导出失败：' + ((payload && payload.error) || '服务没有接受这次请求'), 'error');
    return;
  }
  if (response.status === 403) { showToast('没有权限导出客户', 'error'); return; }
  if (!response.ok) { showToast('导出失败：服务暂时不可用，请稍后重试', 'error'); return; }
  var blob;
  try { blob = await response.blob(); } catch (error) {
    showToast('导出失败：文件没有下载完整，请重试', 'error');
    return;
  }
  var url = URL.createObjectURL(blob);
  var link = document.createElement('a');
  link.href = url;
  link.download = csvFilenameFromResponse(response) || defaultCsvFilename();
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
}

function switchCustomerTab(tabId) {
  var btn = document.querySelector('#customerEditModal [data-customer-tab="' + tabId + '"]');
  if (btn) switchTab(btn, tabId);
}

async function openCustomerAiInbox() {
  if (!currentUser || !currentUser.id) return;
  var customerId = (document.getElementById('editCustomerId') || {}).value || '';
  if (!customerId) return;
  var button = document.getElementById('customerAiInboxButton');
  if (button?.getAttribute('aria-busy') === 'true') return;
  var scope = beginCustomerScope(customerId);
  if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
  try {
    var opened = await api('/api/inbox/customers/' + encodeURIComponent(customerId) + '/thread', {
      method: 'POST', body: '{}'
    });
    if (!customerScopeIsActive(scope)) return;
    var threadId = opened && opened.thread && opened.thread.id;
    if (!threadId) throw new Error('没有打开客户对话');
    if (window.trosaDesktop?.isDesktop) {
      if (!closeModal('customerEditModal')) return;
      captureDialogueDraftFromInput();
      switchPage('dialogue', { dialogue:{ taskThread:opened.thread, taskText:'' } });
      return;
    }
    captureDialogueDraftFromInput();
    dialogueStoreDraft();
    dialogueNoteMode = false;
    closeModal('customerEditModal');
    switchPage('dialogue');
    await loadDialogue();
    await selectDialogueThread(threadId, { keepList: true });
  } catch (error) {
    showToast((error && error.message) || '客户对话打开失败，请重试', 'error');
  } finally {
    if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
  }
}

function openCustomerFollowComposer() {
  if (window.trosaDesktop?.isDesktop && _customerDetailCache?.id) {
    return window.trosaDesktop.openQuickCapture({customerId:Number(_customerDetailCache.id)});
  }
  var customerId = (document.getElementById('editCustomerId') || {}).value || '';
  var customerName = (document.getElementById('customerEditTitle') || {}).textContent || '当前客户';
  if (!customerId) { showToast('请先打开客户', 'warning'); return; }
  openCommunicationConfirm({ source: 'manual', sourceLabel: '客户详情', customerId: customerId, customerName: customerName,
    direction: 'unknown', activityType: 'follow_up' });
}

function openCustomerTaskModal(mode, taskId) {
  var customerName = document.getElementById('customerEditTitle').textContent || '当前客户';
  var modal = document.getElementById('customerTaskModal');
  var currentTask = mode === 'create' ? null : customerOpenTask(taskId);
  var isEditing = !!(currentTask && currentTask.id);
  document.getElementById('customerTaskModalCustomer').textContent = customerName;
  document.getElementById('customerTaskModalTitle').textContent = isEditing ? '调整下一步' : '安排下一步';
  document.getElementById('customerTaskTitle').value = isEditing ? (currentTask.title || currentTask.task_title || currentTask.content || '') : '';
  document.getElementById('customerTaskDate').value = isEditing ? (currentTask.remind_date || '').substring(0, 10) : '';
  // Bind this dialog to the customer it was opened for. The submit handler must
  // write to this captured id, never re-read editCustomerId at submit time —
  // otherwise a workspace switch while the dialog is open writes the next step
  // to whichever customer is on screen.
  if (modal) {
    modal.dataset.customerId = String((_customerDetailCache && _customerDetailCache.id) || document.getElementById('editCustomerId').value || '');
    modal.dataset.editTaskId = isEditing ? String(currentTask.id) : '';
  }
  var submit = document.getElementById('customerTaskSubmit');
  if (submit) {
    submit.textContent = window.trosaDesktop?.isDesktop ? (isEditing ? '保存' : '创建') : (isEditing ? '保存下一步' : '创建下一步');
    submit.dataset.editTaskId = isEditing ? String(currentTask.id) : '';
  }
  markCustomerTaskDate(null);
  setFieldInlineError('customerTaskTitle', 'customerTaskTitleError', '');
  setFieldInlineError('customerTaskDate', 'customerTaskDateError', '');
  openModal('customerTaskModal');
  setTimeout(function() { document.getElementById('customerTaskTitle').focus(); }, 0);
}

function setCustomerTaskDate(days, button) {
  var date = new Date();
  date.setDate(date.getDate() + days);
  var value = localDateString(date);
  document.getElementById('customerTaskDate').value = value;
  setFieldInlineError('customerTaskDate', 'customerTaskDateError', '');
  markCustomerTaskDate(button);
}

function markCustomerTaskDate(button) {
  document.querySelectorAll('#customerTaskModal .task-date-choices button').forEach(function(choice) {
    choice.classList.toggle('is-selected', choice === button);
    choice.setAttribute('aria-pressed', choice === button ? 'true' : 'false');
  });
}

// ---- 客户工作区：日期与计数 ----
var CW_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
/** @param {any} iso @returns {Date | null} */
function cwDate(iso) {
  var value = normalizeDateString(iso);
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}
function cwMonthDay(iso) {
  var date = cwDate(iso);
  return date ? String(date.getMonth() + 1).padStart(2, '0') + '/' + String(date.getDate()).padStart(2, '0') : '';
}
function cwDaysFromToday(iso) {
  var date = cwDate(iso);
  var today = cwDate(localDateString());
  return date && today ? Math.round((date.getTime() - today.getTime()) / 86400000) : null;
}
// "9 月 29 日 · 周二 · 2 天后"; an overdue step only says so in words.
function cwWhen(iso) {
  var date = cwDate(iso);
  if (!date) return '未安排日期';
  var days = cwDaysFromToday(iso);
  var relative = days === 0 ? '今天' : days === 1 ? '明天' : days > 1 ? days + ' 天后' : '已逾期 ' + (-days) + ' 天';
  return (date.getMonth() + 1) + ' 月 ' + date.getDate() + ' 日 · ' + CW_WEEKDAYS[date.getDay()] + ' · ' + relative;
}

// One quiet line from the daily scan; a newer record or a dated next step clears it.
var _customerFollowHint = null;
function customerFollowHintHtml() {
  var text = _customerFollowHint && _customerFollowHint.reason;
  return text ? '<p class="cw-reason" id="customerFollowHint">' + escapeHtml(text) + '</p>' : '';
}

// The same two clocks as the Today dock: the customer's local time (with working / off hours)
// and ours, so "is it a good moment to write" is clear at a glance.  Nothing renders without a timezone.
var _customerClockTz = '';
var _customerReplyHabit = '';
// 业务员自己手写的一句「一般什么时候回」；没填就什么都不显示，系统不推算。
function customerReplyHabitHtml() {
  var text = String(_customerReplyHabit || '').trim();
  return text ? '<p class="cw-clock-habit" id="customerReplyHabit"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5 2.5 7l4 3.5M2.5 7H10a3.5 3.5 0 0 1 3.5 3.5V12"/></svg>' + escapeHtml(text) + '</p>' : '';
}
function customerClockHtml() {
  var tz = _customerClockTz;
  if (!tz) { var only = customerReplyHabitHtml(); return only ? '<div class="cw-clock">' + only + '</div>' : ''; }
  function hm(p) { return (p.hh < 10 ? '0' : '') + p.hh + ':' + (p.mm < 10 ? '0' : '') + p.mm; }
  try {
    var now = Date.now();
    var theirs = tideDateParts(tz, now);
    var place = customerTimezonePlace(tz);
    var mine = new Date(now);
    var working = tideIsWorking(tz, now);
    var weekend = theirs.wd === 'Sat' || theirs.wd === 'Sun';
    // 一条色带 = 对方的一天（他们的 0–24 点），色段是上班时间，竖线是他们此刻。
    var t = theirs.hh * 60 + theirs.mm;
    var ws = TIDE_WORK_START * 60, we = TIDE_WORK_END * 60;
    var win = '<span class="tide-win' + (weekend ? ' is-gone' : (working ? ' is-open' : '')) + '" style="left:' + ((ws / 1440) * 100).toFixed(3) +
      '%;width:' + (((we - ws) / 1440) * 100).toFixed(3) + '%' + (working ? ';--done:' + (((t - ws) / (we - ws)) * 100).toFixed(2) + '%' : '') + '"></span>';
    var hrs = '';
    for (var h = 0; h <= 24; h += 6) hrs += '<span style="left:' + ((h / 24) * 100) + '%">' + (h < 10 ? '0' : '') + h + '</span>';
    return '<div class="cw-clock" id="customerClock">' +
      '<div class="cw-clock-row">' +
      '<div class="cw-clock-item"><span class="cw-clock-label">' + escapeHtml(place) + '</span><span class="cw-clock-time">' +
      '<i class="cw-clock-dot' + (working ? ' is-on' : '') + '"></i>' + hm(theirs) + '</span></div>' +
      '<div class="cw-clock-item"><span class="cw-clock-label">我们</span><span class="cw-clock-time">' +
      hm({ hh: mine.getHours(), mm: mine.getMinutes() }) + '</span></div></div>' +
      '<div class="cw-tide"><div class="cw-tide-track">' + win +
      '<span class="cw-tide-now" style="left:' + ((t / 1440) * 100).toFixed(3) + '%"></span></div>' +
      '<div class="cw-tide-hrs">' + hrs + '</div></div>' +
      customerReplyHabitHtml() + '</div>';
  } catch (err) { return ''; }
}

function customerActionLabel(icon, label) {
  if (!window.trosaDesktop?.isDesktop) return label;
  return uiIcon(icon) + '<span class="sr-only">' + label + '</span>';
}

function renderCustomerNextTask(reminders) {
  var el = document.getElementById('customerNextTask');
  var quickActions = document.getElementById('customerTaskQuickActions');
  var actions = document.getElementById('cwFocusActions');
  var next = (reminders || [])[0];
  if (!el) return;
  el.hidden = false;
  if (!next) {
    // A record without a next step is a normal state, not a warning.
    setHtmlIfChanged(el, '<h2 class="cw-h2 is-empty">尚无下一步</h2>' + customerFollowHintHtml() + customerClockHtml(), { silent: true });
    if (actions) setHtmlIfChanged(actions,
      '<button type="button" class="cw-act cw-primary" id="customerTaskActionButton" onclick="openCustomerTaskModal(\'create\')" title="添加待办" data-tip="添加待办">' + customerActionLabel('plus', '安排下一步') + '</button>' +
      '<button type="button" class="cw-act" onclick="openCustomerFollowComposer()" title="记录" data-tip="记录">' + customerActionLabel('edit', '记录沟通') + '</button>', { silent: true });
    if (quickActions) quickActions.hidden = true;
    renderCustomerRoomCounts();
    return;
  }
  var title = next.task_title || next.title || next.content || '联系客户';
  setHtmlIfChanged(el, '<h2 class="cw-h2">' + (window.trosaDesktop?.isDesktop && title.length > 14 ? escapeHtml(title) : handUnderlined(escapeHtml(title))) + '</h2>' +
    '<p class="cw-when tnum">' + escapeHtml(cwWhen(next.remind_date)) + '</p>' +
    (next.reason ? '<p class="cw-reason">' + escapeHtml(next.reason) + '</p>' : '') + customerClockHtml(), { silent: true });
  if (actions) setHtmlIfChanged(actions,
    '<button type="button" class="cw-act cw-primary" onclick="openCustomerFollowComposer()" title="记录" data-tip="记录">' + customerActionLabel('edit', '记录沟通') + '</button>' +
    '<button type="button" class="cw-act" id="customerTaskActionButton" onclick="openCustomerTaskModal()" title="调整" data-tip="调整">' + customerActionLabel('calendar', '调整') + '</button>' +
    '<button type="button" class="cw-act" onclick="completeCustomerNextTask(this)" title="完成" data-tip="完成">' + customerActionLabel('check', '标记完成') + '</button>', { silent: true });
  if (quickActions) quickActions.hidden = false;
  renderCustomerRoomCounts();
}

// Readouts and the section header count only what is known. A number that has
// not been read yet is "—" (or "1+" when at least one is certain), never a guess.
function renderCustomerRoomCounts() {
  var c = _customerDetailCache;
  function set(id, value) { setWritten(document.getElementById(id), value); }
  if (!c) return;
  var pagination = c.timeline_pagination || {};
  var loadedFacts = (c.timeline_items || []).length;
  var timelineCount = pagination.total != null ? String(pagination.total) : (loadedFacts ? loadedFacts + (pagination.has_next ? '+' : '') : '0');
  var openTasks = Array.isArray(c.tasks) ? c.tasks.filter(function(task) { return !task.is_done; }).length : null;
  var taskCount = openTasks != null ? String(openTasks) : ((c.reminders || []).length ? '1+' : '0');
  var contactCount = Array.isArray(c.contacts) ? c.contacts.length : Number(c.contact_count || 0);
  var fileCount = Array.isArray(c.files) ? c.files.length : Number(c.file_count || 0);
  set('cwCountTimeline', timelineCount);
  set('cwCountTasks', taskCount);
  set('cwCountFiles', String(fileCount));
  set('cwCountContacts', String(contactCount));
  // 分区标签里的计数：只给有数量的分区（联系人 / 文件 / 待办）
  [['editTabContacts', contactCount], ['editTabFiles', fileCount], ['editTabTasks', taskCount]].forEach(function(pair) {
    var badge = document.querySelector('[data-tab-count="' + pair[0] + '"]');
    if (badge) badge.textContent = String(pair[1]) === '0' ? '' : String(pair[1]);
  });
  var modal = document.getElementById('customerEditModal');
  var section = modal && modal.dataset.section;
  var meta = {
    editTabOutreach: timelineCount + ' 条记录',
    editTabBasic: window.trosaDesktop?.isDesktop ? '' : '客户身份',
    editTabContacts: contactCount + ' 位',
    editTabFiles: fileCount + ' 个',
    editTabTasks: taskCount + ' 未完成'
  }[section] || '';
  set('cwPanelMeta', window.trosaDesktop?.isDesktop && /^0 /.test(meta) ? '' : meta);
}

function customerTaskMotionKey(task) {
  return task && task.id ? 'task-' + task.id : '';
}

function customerTaskHtml(task) {
  var date = (task.remind_date || '').substring(0, 10);
  var done = !!task.is_done;
  var overdue = !done && isOverdue(date);
  var first = _customerDetailCache && (_customerDetailCache.reminders || [])[0];
  var isNext = !done && first && Number(first.id) === Number(task.id);
  var id = Number(task.id) || 0;
  var sub = [escapeHtml(formatChineseDate(date) || '未安排日期'), isNext ? '下一步' : '', overdue ? statusGlyph('alert', '已逾期') : ''].filter(Boolean).join(' · ');
  var acts = done || !id ? '' : '<span class="cw-row-acts">' +
    '<button type="button" class="cw-link" onclick="completeCustomerNextTask(this, ' + id + ')" data-tip="完成待办" aria-label="完成待办" data-ink-action="done">' + rowGlyph('done', '完成') + '</button>' +
    '<button type="button" class="cw-link" onclick="postponeCustomerNextTask(1, this, ' + id + ')">明天</button>' +
    '<button type="button" class="cw-link" onclick="openCustomerTaskModal(\'edit\', ' + id + ')" data-tip="编辑待办" aria-label="编辑待办">' + rowGlyph('edit', '编辑') + '</button></span>';
  return '<div class="cw-prow lit-row' + (done ? ' is-done' : '') + (overdue ? ' is-overdue' : '') + '" tabindex="0">' +
    '<div class="cw-pmain"><b>' + escapeHtml(task.title || task.task_title || task.content || '待办') + '</b>' +
    '<span class="cw-sm">' + sub + '</span>' +
    (task.reason ? '<span class="cw-sm2">' + escapeHtml(task.reason) + '</span>' : '') + acts + '</div>' +
    '<time class="tnum">' + escapeHtml(cwMonthDay(date)) + '</time></div>';
}

function renderCustomerTaskEmpty(list) {
  var activeRows = list && list.querySelectorAll('.cw-prow:not([data-motion-leaving])');
  var rows = list && list.querySelectorAll('.cw-prow');
  var empty = '<div class="cw-empty">' + emptyStateHtml('todo', '没有未完成的待办', '确认下一步和日期后，会排在这里。',
    '<button type="button" class="cw-link" onclick="openCustomerTaskModal(\'create\')">安排下一步</button>', { compact: true }) + '</div>';
  if (list && rows && rows.length && shouldAnimateLists()) {
    var token = String(Date.now()) + '-' + Math.random();
    list.dataset.taskEmptyToken = token;
    if (activeRows && activeRows.length) reconcileKeyedElements(list, [], {
      selector: '.cw-prow', leave: true,
      key: customerTaskMotionKey, render: customerTaskHtml
    });
    window.setTimeout(function() {
      if (list.dataset.taskEmptyToken !== token || list.querySelector('.cw-prow')) return;
      delete list.dataset.taskEmptyToken;
      list.innerHTML = empty;
    }, 330);
    return;
  }
  delete list.dataset.taskEmptyToken;
  list.innerHTML = empty;
}

function renderCustomerTasks(tasks, changedKeys) {
  var list = document.getElementById('customerTasksList');
  if (!list) return;
  var explicit = tasks || [];
  if (!explicit.length) {
    renderCustomerTaskEmpty(list);
    return;
  }
  delete list.dataset.taskEmptyToken;
  if (!list.querySelector('.cw-prow')) list.textContent = '';
  var changed = {};
  (changedKeys || []).forEach(function(key) { if (key) changed[key] = true; });
  reconcileKeyedElements(list, explicit, {
    selector: '.cw-prow',
    leave: true,
    key: customerTaskMotionKey,
    render: customerTaskHtml,
    changed: function(task, node, isNew) {
      if (isNew || changed[customerTaskMotionKey(task)]) markElementConfirmed(node);
    }
  });
}

function focusCustomerGap(tabId) {
  var target = tabId || 'editTabBasic';
  switchCustomerTab(target);
  if (target === 'editTabBasic') openCustomerProfileEdit();
  else if (target === 'editTabContacts') setCwForm('cwContactForm', true);
  setTimeout(function() {
    var field = target === 'editTabContacts' ? 'contactName' : target === 'editTabBasic' ? 'editField' : '';
    var input = field && document.getElementById(field);
    if (input && !input.disabled) input.focus({ preventScroll: true });
  }, 60);
}

// The workspace's derived chrome — the 资料 definition list with its checks and
// sela research, the waiting line in the status bar, the readouts. Every write
// that changes customer facts calls this, so it stays one function.
function renderCustomerFactsBrief(customer) {
  customer = customer || {};
  var waitingText = customer.customer_judgment || '';
  var waitEl = document.getElementById('cwWaiting');
  if (waitEl) {
    var waitLabel = waitingText || (window.trosaDesktop?.isDesktop ? '等待' : '还没写在等什么，点此填写');
    var waitIcon = typeof handIcon === 'function' ? handIcon('edit', { cls: 'cw-wait-ic' }) : '';
    setHtmlIfChanged(waitEl, '<span class="cw-wait-text">' + escapeHtml(waitLabel) + '</span>' + waitIcon, { silent: true });
    waitEl.classList.toggle('is-empty', !waitingText);
  }
  var dateEl = document.getElementById('cwDate');
  if (dateEl) {
    var today = cwDate(localDateString());
    var last = customer.last_contact || ((customer.recent_facts || [])[0] || {}).date || '';
    var days = last ? cwDaysFromToday(last) : null;
    var lastText = days === null ? '尚无沟通记录' : days >= 0 ? '上次沟通 今天' : '上次沟通 ' + (-days) + ' 天前';
    dateEl.textContent = '今天 ' + localDateString() + ' · ' + CW_WEEKDAYS[today.getDay()] + ' · ' + lastText;
  }
  var view = document.getElementById('cwProfileView');
  if (view) setHtmlIfChanged(view, customerProfileHtml(customer), { silent: true });
  renderCustomerRoomCounts();
}

// name = 国家/地区（时钟上显示的就是它），city = 中文城市，en = 用来搜索的英文词。
// 不显示 IANA 代号，只在搜索时也能用英文城市名找到。
var CUSTOMER_TIMEZONE_OPTIONS = [
  ['Asia/Shanghai', '中国', '上海', 'china beijing shanghai'],
  ['Asia/Hong_Kong', '中国香港', '香港', 'hong kong hk'],
  ['Asia/Taipei', '中国台湾', '台北', 'taiwan taipei'],
  ['Asia/Tokyo', '日本', '东京', 'japan tokyo'],
  ['Asia/Seoul', '韩国', '首尔', 'korea seoul'],
  ['Asia/Singapore', '新加坡', '新加坡', 'singapore'],
  ['Asia/Kuala_Lumpur', '马来西亚', '吉隆坡', 'malaysia kuala lumpur'],
  ['Asia/Jakarta', '印度尼西亚', '雅加达', 'indonesia jakarta 印尼'],
  ['Asia/Bangkok', '泰国', '曼谷', 'thailand bangkok'],
  ['Asia/Ho_Chi_Minh', '越南', '胡志明市', 'vietnam ho chi minh hanoi 河内'],
  ['Asia/Manila', '菲律宾', '马尼拉', 'philippines manila'],
  ['Asia/Dhaka', '孟加拉国', '达卡', 'bangladesh dhaka'],
  ['Asia/Colombo', '斯里兰卡', '科伦坡', 'sri lanka colombo'],
  ['Asia/Kolkata', '印度', '孟买 · 新德里', 'india mumbai delhi kolkata'],
  ['Asia/Karachi', '巴基斯坦', '卡拉奇', 'pakistan karachi'],
  ['Asia/Dubai', '阿联酋', '迪拜', 'uae united arab emirates dubai abu dhabi'],
  ['Asia/Muscat', '阿曼', '马斯喀特', 'oman muscat'],
  ['Asia/Qatar', '卡塔尔', '多哈', 'qatar doha'],
  ['Asia/Bahrain', '巴林', '麦纳麦', 'bahrain manama'],
  ['Asia/Kuwait', '科威特', '科威特城', 'kuwait'],
  ['Asia/Riyadh', '沙特阿拉伯', '利雅得', 'saudi arabia ksa riyadh jeddah 沙特'],
  ['Asia/Tehran', '伊朗', '德黑兰', 'iran tehran'],
  ['Asia/Jerusalem', '以色列', '耶路撒冷', 'israel tel aviv jerusalem'],
  ['Europe/Istanbul', '土耳其', '伊斯坦布尔', 'turkey turkiye istanbul'],
  ['Europe/Moscow', '俄罗斯', '莫斯科', 'russia moscow'],
  ['Africa/Cairo', '埃及', '开罗', 'egypt cairo'],
  ['Africa/Nairobi', '肯尼亚', '内罗毕', 'kenya nairobi'],
  ['Africa/Johannesburg', '南非', '约翰内斯堡', 'south africa johannesburg'],
  ['Africa/Lagos', '尼日利亚', '拉各斯', 'nigeria lagos'],
  ['Africa/Accra', '加纳', '阿克拉', 'ghana accra'],
  ['Europe/London', '英国', '伦敦', 'uk united kingdom britain england london'],
  ['Europe/Dublin', '爱尔兰', '都柏林', 'ireland dublin'],
  ['Europe/Lisbon', '葡萄牙', '里斯本', 'portugal lisbon'],
  ['Europe/Madrid', '西班牙', '马德里', 'spain madrid'],
  ['Europe/Paris', '法国', '巴黎', 'france paris'],
  ['Europe/Brussels', '比利时', '布鲁塞尔', 'belgium brussels'],
  ['Europe/Amsterdam', '荷兰', '阿姆斯特丹', 'netherlands holland amsterdam'],
  ['Europe/Berlin', '德国', '柏林', 'germany deutschland berlin'],
  ['Europe/Zurich', '瑞士', '苏黎世', 'switzerland zurich'],
  ['Europe/Vienna', '奥地利', '维也纳', 'austria vienna'],
  ['Europe/Rome', '意大利', '罗马', 'italy rome milan'],
  ['Europe/Copenhagen', '丹麦', '哥本哈根', 'denmark copenhagen'],
  ['Europe/Oslo', '挪威', '奥斯陆', 'norway oslo'],
  ['Europe/Stockholm', '瑞典', '斯德哥尔摩', 'sweden stockholm'],
  ['Europe/Warsaw', '波兰', '华沙', 'poland warsaw'],
  ['Europe/Prague', '捷克', '布拉格', 'czech czechia prague'],
  ['Europe/Budapest', '匈牙利', '布达佩斯', 'hungary budapest'],
  ['Europe/Athens', '希腊', '雅典', 'greece athens'],
  ['Europe/Bucharest', '罗马尼亚', '布加勒斯特', 'romania bucharest'],
  ['Europe/Helsinki', '芬兰', '赫尔辛基', 'finland helsinki'],
  ['Europe/Vilnius', '立陶宛', '维尔纽斯', 'lithuania vilnius'],
  ['America/New_York', '美国东部', '纽约 · 迈阿密', 'usa us united states america east new york miami florida'],
  ['America/Chicago', '美国中部', '芝加哥 · 休斯顿', 'usa us united states america central chicago houston texas dallas'],
  ['America/Denver', '美国山地', '丹佛', 'usa us united states america mountain denver phoenix'],
  ['America/Los_Angeles', '美国西部', '洛杉矶', 'usa us united states america pacific west los angeles san francisco california'],
  ['America/Toronto', '加拿大东部', '多伦多', 'canada toronto montreal'],
  ['America/Vancouver', '加拿大西部', '温哥华', 'canada vancouver'],
  ['America/Mexico_City', '墨西哥', '墨西哥城', 'mexico'],
  ['America/Guatemala', '危地马拉', '危地马拉城', 'guatemala'],
  ['America/El_Salvador', '萨尔瓦多', '圣萨尔瓦多', 'el salvador'],
  ['America/Tegucigalpa', '洪都拉斯', '特古西加尔巴', 'honduras tegucigalpa'],
  ['America/Managua', '尼加拉瓜', '马那瓜', 'nicaragua managua'],
  ['America/Costa_Rica', '哥斯达黎加', '圣何塞', 'costa rica san jose'],
  ['America/Panama', '巴拿马', '巴拿马城', 'panama'],
  ['America/Jamaica', '牙买加', '金斯敦', 'jamaica kingston'],
  ['America/Santo_Domingo', '多米尼加', '圣多明各', 'dominican republic dominicana santo domingo'],
  ['America/Puerto_Rico', '波多黎各', '圣胡安', 'puerto rico san juan'],
  ['America/Port_of_Spain', '特立尼达和多巴哥', '西班牙港', 'trinidad tobago port of spain'],
  ['America/Bogota', '哥伦比亚', '波哥大', 'colombia bogota'],
  ['America/Guayaquil', '厄瓜多尔', '瓜亚基尔', 'ecuador guayaquil quito'],
  ['America/Lima', '秘鲁', '利马', 'peru lima'],
  ['America/Caracas', '委内瑞拉', '加拉加斯', 'venezuela caracas'],
  ['America/La_Paz', '玻利维亚', '拉巴斯', 'bolivia la paz'],
  ['America/Santiago', '智利', '圣地亚哥', 'chile santiago'],
  ['America/Asuncion', '巴拉圭', '亚松森', 'paraguay asuncion'],
  ['America/Argentina/Buenos_Aires', '阿根廷', '布宜诺斯艾利斯', 'argentina buenos aires'],
  ['America/Montevideo', '乌拉圭', '蒙得维的亚', 'uruguay montevideo'],
  ['America/Sao_Paulo', '巴西', '圣保罗', 'brazil sao paulo rio'],
  ['America/Paramaribo', '苏里南', '帕拉马里博', 'suriname paramaribo'],
  ['Australia/Perth', '澳大利亚西部', '珀斯', 'australia perth'],
  ['Australia/Sydney', '澳大利亚东部', '悉尼 · 墨尔本', 'australia sydney melbourne'],
  ['Pacific/Auckland', '新西兰', '奥克兰', 'new zealand auckland']
].map(function(r) { return { value: r[0], name: r[1], city: r[2], en: r[3] }; });

/** @param {string} tz @returns {{ value: string, name: string, city: string, en: string } | null} */
function customerTimezoneOption(tz) {
  return CUSTOMER_TIMEZONE_OPTIONS.filter(function(item) { return item.value === tz; })[0] || null;
}
// 时钟和按钮上只说“哪里”：已知的说国家，不认识的退回城市名（Asia/Almaty → Almaty）。
/** @param {string} tz @returns {string} */
function customerTimezonePlace(tz) {
  var o = customerTimezoneOption(tz);
  return o ? o.name : String(tz || '').split('/').pop().replace(/_/g, ' ');
}
/** @param {string} tz @param {number} ms @returns {{ time: string, utc: string, off: number } | null} */
function customerTimezoneNow(tz, ms) {
  try {
    var p = tideDateParts(tz, ms);
    var off = Math.round(tideOffsetMs(tz, ms) / 60000);
    var sign = off < 0 ? '−' : '+';
    var a = Math.abs(off);
    return {
      time: (p.hh < 10 ? '0' : '') + p.hh + ':' + (p.mm < 10 ? '0' : '') + p.mm,
      utc: 'UTC' + sign + Math.floor(a / 60) + (a % 60 ? ':' + (a % 60 < 10 ? '0' : '') + (a % 60) : ''),
      off: off
    };
  } catch (e) { return null; }
}

function customerTimezoneControl(customer) {
  var tz = customer.timezone || '';
  var source = customer.timezone_source || '';
  var now = tz ? customerTimezoneNow(tz, Date.now()) : null;
  var face = tz
    ? '<span class="cw-tz-place">' + escapeHtml(customerTimezonePlace(tz)) + '</span>' +
      (now ? '<span class="cw-tz-meta">' + now.time + ' · ' + now.utc + '</span>' : '')
    : '<span class="cw-tz-place is-empty">选择时区</span>';
  var badge = tz ? '<span class="cw-tz-badge' + (source === 'manual' ? ' is-manual' : '') + '">' + (source === 'manual' ? '手动' : '按国家') + '</span>' : '';
  var reset = (source === 'manual' && tz) ? '<button type="button" class="cw-link cw-tz-reset" onclick="resetCustomerTimezone()">恢复按国家</button>' : '';
  return '<span class="cw-tz">' +
    '<button type="button" class="cw-tz-trigger" aria-haspopup="listbox" aria-expanded="false" data-tz="' + escapeHtml(tz) + '" onclick="openCustomerTimezonePicker(this)">' + face + '</button>' +
    badge + reset +
    '<span class="cw-tz-feedback" aria-live="polite"></span></span>';
}

// 小弹层：上面一个搜索框，下面按东西顺序排好的地点，每行带对方此刻的时间。
// 打字即筛选（中文、英文城市、UTC+4 都行），↑↓ 选，回车确定，Esc 关。
var _cwTzPop = null;
function closeCustomerTimezonePicker(focusTrigger) {
  if (!_cwTzPop) return;
  var pop = _cwTzPop;
  _cwTzPop = null;
  document.removeEventListener('mousedown', pop._outside, true);
  if (pop._trigger) {
    pop._trigger.setAttribute('aria-expanded', 'false');
    if (focusTrigger) pop._trigger.focus();
  }
  if (_motionReduced || isMotionLite()) { pop.remove(); return; }
  pop.classList.add('is-closing');
  pop.setAttribute('aria-hidden', 'true');
  setTimeout(function() { if (pop.isConnected) pop.remove(); }, 160);
}
function openCustomerTimezonePicker(trigger) {
  if (_cwTzPop) { var same = _cwTzPop._trigger === trigger; closeCustomerTimezonePicker(); if (same) return; }
  // A previous popover may still be fading out after a quick reopen; drop it now.
  document.querySelectorAll('#customerEditModal .cw-tz-pop.is-closing').forEach(function(old) { old.remove(); });
  var root = trigger.closest('.cw-tz');
  var current = trigger.getAttribute('data-tz') || '';
  var ms = Date.now();
  var options = CUSTOMER_TIMEZONE_OPTIONS.slice();
  if (current && !customerTimezoneOption(current)) options.push({ value: current, name: customerTimezonePlace(current), city: current, en: current });
  var rows = options.map(function(o) { return { o: o, now: customerTimezoneNow(o.value, ms) }; })
    .filter(function(r) { return r.now; })
    .sort(function(a, b) { return a.now.off - b.now.off; });
  var pop = document.createElement('div');
  pop.className = 'cw-tz-pop';
  pop.innerHTML = '<input type="search" class="cw-tz-search" role="combobox" aria-expanded="true" aria-controls="customerTzOptions" aria-autocomplete="list" placeholder="国家、城市、UTC" aria-label="搜索时区" autocomplete="off" spellcheck="false">' +
    '<ul class="cw-tz-list" id="customerTzOptions" role="listbox" aria-label="客户时区"></ul>';
  var input = pop.querySelector('.cw-tz-search');
  var list = pop.querySelector('.cw-tz-list');
  var shown = [];
  var active = 0;
  function norm(s) { return String(s || '').toLowerCase().replace(/[\s·_\/]+/g, ' ').trim(); }
  function mark(i) {
    var items = list.querySelectorAll('.cw-tz-opt');
    if (!items.length) { input.removeAttribute('aria-activedescendant'); return; }
    active = Math.max(0, Math.min(items.length - 1, i));
    items[active].id = 'customerTzOpt' + active;
    input.setAttribute('aria-activedescendant', items[active].id);
    for (var k = 0; k < items.length; k++) items[k].classList.toggle('is-active', k === active);
    items[active].scrollIntoView({ block: 'nearest' });
  }
  function render() {
    var q = norm(input.value);
    var qUtc = q.replace(/^(utc|gmt)\s*/, '').replace('−', '-');
    shown = rows.filter(function(r) {
      if (!q) return true;
      var hay = norm(r.o.name + ' ' + r.o.city + ' ' + r.o.en + ' ' + r.o.value);
      if (hay.indexOf(q) >= 0) return true;
      return /^[+-]\d/.test(qUtc) && r.now.utc.replace('−', '-').slice(3).indexOf(qUtc) === 0;
    });
    var html = shown.map(function(r, i) {
      var sel = r.o.value === current;
      return '<li class="cw-tz-opt' + (sel ? ' is-selected' : '') + '" role="option" aria-selected="' + sel + '" data-i="' + i + '">' +
        '<span class="cw-tz-opt-name">' + escapeHtml(r.o.name) + '<span class="cw-tz-opt-city">' + escapeHtml(r.o.city) + '</span></span>' +
        '<span class="cw-tz-opt-time">' + r.now.time + '<span>' + r.now.utc + '</span></span></li>';
    }).join('');
    if (!shown.length) html = '<li class="cw-tz-none">没有找到</li>';
    if (current && !q) html += '<li class="cw-tz-opt cw-tz-clear" role="option" aria-selected="false" data-i="clear">清除时区</li>';
    if (list.innerHTML !== html) list.innerHTML = html;
    var start = 0;
    if (!q && current) shown.forEach(function(r, i) { if (r.o.value === current) start = i; });
    mark(start);
  }
  function choose(el) {
    if (!el || !el.hasAttribute('data-i')) return;
    var key = el.getAttribute('data-i');
    var value = key === 'clear' ? '' : shown[Number(key)].o.value;
    closeCustomerTimezonePicker(true);
    quickUpdateCustomerTimezone(root, value);
  }
  list.addEventListener('mousedown', function(e) { e.preventDefault(); });
  list.addEventListener('click', function(e) { choose(e.target.closest('.cw-tz-opt')); });
  list.addEventListener('mousemove', function(e) {
    var el = e.target.closest('.cw-tz-opt');
    if (el && !el.classList.contains('is-active')) mark([].indexOf.call(list.querySelectorAll('.cw-tz-opt'), el));
  });
  input.addEventListener('input', render);
  input.addEventListener('keydown', function(e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); mark(active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); mark(active - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(list.querySelectorAll('.cw-tz-opt')[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeCustomerTimezonePicker(true); }
    else if (e.key === 'Tab') { closeCustomerTimezonePicker(); }
  });
  pop._trigger = trigger;
  pop._outside = function(e) { var target = /** @type {Node} */ (e.target); if (!pop.contains(target) && target !== trigger && !trigger.contains(target)) closeCustomerTimezonePicker(); };
  document.addEventListener('mousedown', pop._outside, true);
  // 资料栏会裁掉溢出的内容，所以弹层按屏幕定位：下面放不下就往上开。
  (trigger.closest('#customerEditModal') || document.body).appendChild(pop);
  _cwTzPop = pop;
  trigger.setAttribute('aria-expanded', 'true');
  render();
  placeCustomerTimezonePicker();
  input.focus();
}
function placeCustomerTimezonePicker() {
  var pop = _cwTzPop;
  if (!pop || !pop._trigger.isConnected) { closeCustomerTimezonePicker(); return; }
  var r = pop._trigger.getBoundingClientRect();
  var vw = window.innerWidth, vh = window.innerHeight, gap = 6, edge = 12;
  var h = pop.offsetHeight, w = pop.offsetWidth;
  var below = vh - r.bottom - gap - edge, above = r.top - gap - edge;
  var up = h > below && above > below;
  var room = up ? above : below;
  pop.style.maxHeight = Math.max(160, room) + 'px';
  h = Math.min(h, Math.max(160, room));
  pop.style.left = Math.max(edge, Math.min(r.left, vw - w - edge)) + 'px';
  pop.style.top = (up ? r.top - gap - h : r.bottom + gap) + 'px';
}
window.addEventListener('resize', placeCustomerTimezonePicker);
document.addEventListener('scroll', function(e) {
  if (_cwTzPop && !_cwTzPop.contains(e.target)) placeCustomerTimezonePicker();
}, true);

function customerProfileHtml(customer) {
  var site = customerWebsiteParts(customer);
  var gaps = customer.information_gaps || [];
  function row(label, value) { return '<dt>' + label + '</dt><dd>' + value + '</dd>'; }
  function text(value) { return value ? escapeHtml(value) : '<span class="cw-none">—</span>'; }
  var industry = customer.industry || customer.field || '';
  var sourceText = [customerSourceLabel(customer.source), customer.source_detail].filter(Boolean).join(' · ');
  var missing = [];
  if (!customer.country) missing.push('国家 / 地区');
  if (!industry) missing.push('行业领域');
  if (!sourceText) missing.push('客户来源');
  if (!site.url) missing.push('网站');
  if (!customer.profile) missing.push('简介');
  // 只铺有值的资料行，缺的收成一行轻量补资料入口；当前等待只在顶部显示一处。
  var html = '<dl class="cw-dlg">' +
    row('公司', text(customer.company || customer.name) + (customer.name && customer.company && customer.name !== customer.company ? '<span class="cw-none"> · ' + escapeHtml(customer.name) + '</span>' : '')) +
    (customer.country ? row('国家 / 地区', text(customer.country)) : '') +
    row('时区', customerTimezoneControl(customer)) +
    row(window.trosaDesktop?.isDesktop ? '回复习惯' : '一般什么时候回', '<input type="text" class="cw-habit-input" maxlength="200" aria-label="这个客户一般什么时候回复，自己写一句" value="' + escapeHtml(customer.reply_habit || '') + '" onchange="saveCustomerReplyHabit(this)">') +
    (industry ? row('行业领域', text(industry)) : '') +
    (sourceText ? row('客户来源', text(sourceText)) : '') +
    (site.url ? row('网站', '<a href="' + escapeHtml(site.url) + '" target="_blank" rel="noopener">' + escapeHtml(site.host) + '</a>') : '') +
    (customer.profile ? row('简介', text(customer.profile)) : '') +
    (customer.notes ? row('备注', escapeHtml(customer.notes)) : '') +
    (customer.tags ? row('标签', escapeHtml(customer.tags)) : '') +
  '</dl>';
  if (missing.length) {
    html += '<div class="cw-sub cw-fill"><span class="cw-subk">补资料</span><button type="button" class="cw-link cw-inline" onclick="openCustomerProfileEdit()" title="打开资料编辑补上">' + missing.map(escapeHtml).join(' · ') + '</button></div>';
  }
  if (gaps.length) {
    html += '<details class="cw-checks"><summary class="cw-subk">资料需检查 · ' + gaps.length + ' 项</summary><div class="cw-gaps">' + gaps.map(function(gap) {
      var gapLabel = gap.label || '资料待确认';
      var gapDetail = gap.detail || '需要人工确认';
      return '<button type="button" class="cw-link" title="' + escapeHtml(gapDetail) + '" aria-label="' + escapeHtml(gapLabel + '：' + gapDetail) + '" onclick="focusCustomerGap(\'' + escapeHtml(gap.target || 'editTabBasic') + '\')">' + escapeHtml(gapLabel) + '</button>';
    }).join('') + '</div></details>';
  }
  var agentProspect = customer.agent_prospect || null;
  if (agentProspect) {
    var researchTags = [agentProspect.qualification_status, agentProspect.research_status, agentProspect.confidence].filter(Boolean).join(' · ');
    var researchText = agentProspect.reason || agentProspect.research_reason || '已建立该客户的研究资料。';
    var researchSources = (agentProspect.source_urls || []).filter(function(url) {
      return /^https?:\/\//i.test(String(url || ''));
    }).slice(0, 3).map(function(url) {
      var label = String(url).replace(/^https?:\/\//i, '').replace(/\/$/, '');
      return '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener">' + escapeHtml(label) + '</a>';
    }).join(' · ');
    var isDnc = agentProspect.contact_permission === 'do_not_contact';
    var permission = isDnc ? '已停止联系' + (agentProspect.suppression_reason ? '：' + agentProspect.suppression_reason : '') : '';
    var exclusionReview = agentProspect.exclusion_review || null;
    html += '<div class="cw-sub"><span class="cw-subk">研究资料' + (researchTags ? ' · ' + escapeHtml(researchTags) : '') + '</span>' +
      '<p class="cw-subp">' + renderRichText(researchText.slice(0, 720)) + '</p>' +
      (agentProspect.angle ? '<p class="cw-subs">沟通角度：' + escapeHtml(agentProspect.angle) + '</p>' : '') +
      (permission ? '<p class="cw-subs">联系权限：' + escapeHtml(permission) + ' <button type="button" class="cw-link" onclick="setCustomerContactPermission(\'allowed\')">恢复联系（人工解禁）</button></p>' : '') +
      (exclusionReview ? '<p class="cw-subs">排除项待确认：可能与「' + escapeHtml(exclusionReview.canonical_name || exclusionReview.matched_value || '历史记录') + '」相同；当前仅名称相似。 <button type="button" class="cw-link" onclick="resolveCustomerSelaExclusionReview(\'accept\')">确认是新主体</button> <button type="button" class="cw-link" onclick="resolveCustomerSelaExclusionReview(\'reject\')">确认同一主体并停止联系</button></p>' : '') +
      (researchSources ? '<p class="cw-subs">公开来源：' + researchSources + '</p>' : '') +
    '</div>';
  }
  // 一键导出入口固定在客户工作台顶栏（#cwExportTools），不再只藏在「资料」分区底部。
  return html;
}

async function resolveCustomerSelaExclusionReview(decision) {
  var customer = _customerDetailCache || {};
  var customerId = Number(customer.id || (document.getElementById('editCustomerId') || {}).value || 0);
  var review = (customer.agent_prospect || {}).exclusion_review;
  if (!customerId || !review) { showToast('没有待确认的排除项', 'info'); return; }
  var accepting = decision === 'accept';
  if (!await showAppConfirm({
    title: accepting ? '确认是新主体' : '确认同一主体并停止联系',
    message: accepting
      ? '这会保留客户并记录“与历史名称不是同一主体”的决定。'
      : '这会记录停止联系，并让系统不再联系该客户。',
    submitLabel: accepting ? '确认新主体' : '停止联系', danger: !accepting,
  })) return;
  var note = await showAppPrompt({
    title: '补充决定依据（可选）', message: '这条说明会和决定一起保存。',
    label: '依据', value: '', submitLabel: '保存决定',
  });
  if (note === null) return;
  try {
    await api('/api/customers/' + customerId + '/agent-prospect/exclusion-decision', {
      method: 'POST', body: { decision: accepting ? 'accept' : 'reject', note: note }
    });
    delete _customerWorkspaceCache[customerId];
    await openEditModal(customerId);
    showToast('排除决定已保存', 'success');
  } catch (e) {
    showToast((e && e.message) || '保存排除决定失败', 'error');
  }
}

async function setCustomerContactPermission(permission) {
  var customer = _customerDetailCache || {};
  var customerId = Number(customer.id || (document.getElementById('editCustomerId') || {}).value || 0);
  if (!customerId) { showToast('缺少客户 ID', 'error'); return; }
  var unblocking = permission === 'allowed';
  if (!await showAppConfirm({
    title: unblocking ? '恢复联系（人工解禁）' : '停止联系',
    message: unblocking
      ? '这会解除停止联系标记，让系统可以继续联系该客户。请确认你已核实是误标，或客户已同意恢复联系。'
      : '这会记录停止联系，并让系统不再联系该客户。',
    submitLabel: unblocking ? '确认恢复联系' : '停止联系', danger: !unblocking,
  })) return;
  var note = await showAppPrompt({
    title: '填写原因（必填）', message: '解禁或停止联系的原因会记录下来，供以后核对。',
    label: '原因', value: '', submitLabel: unblocking ? '恢复联系' : '停止联系',
  });
  if (note === null) return;
  if (String(note).trim().length < 2) { showToast('请填写至少 2 个字的原因', 'error'); return; }
  try {
    await api('/api/customers/' + customerId + '/agent-prospect/contact-permission', {
      method: 'POST', body: { permission: permission, note: note }
    });
    delete _customerWorkspaceCache[customerId];
    await openEditModal(customerId);
    showToast(unblocking ? '已恢复联系，可以继续跟进' : '已记录停止联系', 'success');
  } catch (e) {
    showToast((e && e.message) || '保存联系权限失败', 'error');
  }
}

async function refreshCustomerWorkspace() {
  var customerId = document.getElementById('editCustomerId').value;
  if (!customerId) return;
  var scope = beginCustomerScope(customerId);
  var parts = await Promise.all([
    api('/api/customers/' + customerId + '/summary'),
    api('/api/customers/' + customerId + '/tasks')
  ]);
  var cache = liveCustomerCache(scope);
  if (!cache) return;
  var summary = parts[0] || {};
  var tasks = parts[1] || {};
  var customer = cache;
  Object.keys(summary).forEach(function(key) { customer[key] = summary[key]; });
  customer.reminders = tasks.tasks || summary.reminders || [];
  customer.tasks = customer.reminders;
  _customerDetailCache = customer;
  updateCustomerWorkspaceIdentity(customer);
  renderCustomerFactsBrief(customer);
  _customerFollowHint = customer.follow_hint || null;
  _customerClockTz = customer.timezone || '';
  _customerReplyHabit = customer.reply_habit || '';
  renderCustomerNextTask(customer.reminders || []);
  renderCustomerTasks(customer.tasks);
  window.desktopCompany?.refresh();
  document.getElementById('editNextFollowUp').value = customer.next_follow_up || '';
  if (_customerWorkspaceCache[customerId]) {
    _customerWorkspaceCache[customerId].summary = summary;
    _customerWorkspaceCache[customerId].savedAt = Date.now();
  }
}

async function copyCustomerContext(mode) {
  var customerId = document.getElementById('editCustomerId').value;
  if (!customerId) return;
  try {
    var result = await api('/api/customers/' + customerId + '/context?mode=' + encodeURIComponent(mode || 'compact'));
    await navigator.clipboard.writeText(result.content || '');
    showToast('已复制全部沟通与待办，可自行粘贴', 'success');
  } catch (e) {
    showToast('复制上下文失败：' + (e.message || '请稍后重试'), 'error');
  }
}

async function editCustomerWaiting() {
  var customerId = document.getElementById('editCustomerId').value;
  var scope = beginCustomerScope(customerId);
  var current = (_customerDetailCache && _customerDetailCache.customer_judgment) || '';
  var waiting = await showAppPrompt({ title: '更新当前等待', message: '写下正在等待的回复、文件或确认；留空即可清除。', label: '当前等待', value: current, submitLabel: '保存' });
  if (waiting === null) return;
  var cache = liveCustomerCache(scope);
  var previous = cache ? (cache.customer_judgment || '') : null;
  // 立即显示新的“当前等待”，失败再回滚；不依赖重新打开客户资料。
  if (cache) {
    cache.customer_judgment = waiting.trim();
    renderCustomerFactsBrief(cache);
  }
  var actionId = beginActionStatus('waiting-' + customerId, '正在保存当前等待…');
  try {
    var updated = await api('/api/customers/' + customerId + '/waiting', { method: 'PUT', body: JSON.stringify({ waiting: waiting.trim() }), silentError: true });
    if (cache) {
      cache.customer_judgment = updated.waiting || '';
      renderCustomerFactsBrief(cache);
    }
    showToast(waiting.trim() ? '当前等待已更新' : '当前等待已清除', 'success');
    finishActionStatus(actionId, 'success', waiting.trim() ? '当前等待已更新' : '当前等待已清除');
  } catch (e) {
    if (cache && previous !== null) {
      cache.customer_judgment = previous;
      renderCustomerFactsBrief(cache);
    }
    showToast('当前等待未保存，请重试', 'error');
    finishActionStatus(actionId, 'error', '当前等待未保存', function() { editCustomerWaiting(); });
  }
}

var CUSTOMER_LEVEL_BASE_OPTIONS = ['A', 'B', 'C', 'D'];
var CUSTOMER_LEVEL_VARIANT_OPTIONS = ['A+', 'A-', 'B+', 'B-', 'C+', 'C-', 'D+', 'D-'];
var CUSTOMER_LEVEL_OPTIONS = CUSTOMER_LEVEL_BASE_OPTIONS.concat(CUSTOMER_LEVEL_VARIANT_OPTIONS);

function customerLevelForDisplay(level) {
  var normalized = String(level || '').trim().toUpperCase();
  return /^[ABCD](?:[+-])?$/.test(normalized) ? normalized : 'C';
}

function setCustomerLevelFieldValue(level) {
  var field = document.getElementById('editLevel');
  if (!field) return;
  field.value = customerLevelForDisplay(level);
}

function setCustomerTimezoneFeedback(root, message, type) {
  var feedback = root && root.querySelector ? root.querySelector('.cw-tz-feedback') : null;
  if (!feedback) return;
  if (feedback._clearTimer) clearTimeout(feedback._clearTimer);
  feedback.textContent = message || '';
  feedback.classList.toggle('is-visible', !!message);
  feedback.classList.toggle('is-error', type === 'error');
  if (message && type !== 'saving') {
    feedback._clearTimer = setTimeout(function() {
      feedback.classList.remove('is-visible');
    }, 1800);
  }
}

// One-click manual timezone change. The server records source=manual, so this
// value is never replaced again by country inference until it is reset.
async function quickUpdateCustomerTimezone(root, next) {
  if (!root) return;
  var trigger = root.querySelector('.cw-tz-trigger');
  var idField = document.getElementById('editCustomerId');
  var id = Number(idField && idField.value || 0);
  if (!id) return;
  var previous = String((_customerDetailCache && _customerDetailCache.timezone) || '');
  next = String(next || '').trim();
  if (next === previous) return;
  if (trigger) { trigger.disabled = true; trigger.setAttribute('aria-busy', 'true'); }
  setCustomerTimezoneFeedback(root, '保存中…', 'saving');
  var scope = beginCustomerScope(id);
  try {
    await api('/api/customers/' + id, { method: 'PUT', body: JSON.stringify({ timezone: next }) });
    var cache = liveCustomerCache(scope);
    if (cache) {
      cache.timezone = next;
      cache.timezone_source = next ? 'manual' : '';
      renderCustomerFactsBrief(cache);
      markModalClean('customerEditModal');
    }
    showToast(next ? '时区已改为' + customerTimezonePlace(next) : '已清除客户时区', 'success');
  } catch (e) {
    setCustomerTimezoneFeedback(root, '未保存', 'error');
    showToast(e && e.message ? e.message : '时区更新失败', 'error');
    if (trigger && trigger.isConnected) { trigger.disabled = false; trigger.removeAttribute('aria-busy'); }
  }
}

// Drop a manual override and let the server re-infer from the country again.
async function saveCustomerReplyHabit(input) {
  if (!input) return;
  var id = Number((document.getElementById('editCustomerId') || {}).value || 0);
  if (!id) return;
  var previous = String((_customerDetailCache && _customerDetailCache.reply_habit) || '');
  var next = String(input.value || '').replace(/\s+/g, ' ').trim();
  if (next === previous) return;
  var scope = beginCustomerScope(id);
  try {
    await api('/api/customers/' + id, { method: 'PUT', body: JSON.stringify({ reply_habit: next }) });
    var cache = liveCustomerCache(scope);
    if (cache) {
      cache.reply_habit = next;
      _customerReplyHabit = next;
      renderCustomerFactsBrief(cache);
      renderCustomerNextTask(cache.reminders || []);
      markModalClean('customerEditModal');
    }
  } catch (e) {
    input.value = previous;
    showToast(e && e.message ? e.message : '没有保存成功，请重试', 'error');
  }
}

async function resetCustomerTimezone() {
  var idField = document.getElementById('editCustomerId');
  var id = Number(idField && idField.value || 0);
  if (!id) return;
  var scope = beginCustomerScope(id);
  try {
    await api('/api/customers/' + id, { method: 'PUT', body: JSON.stringify({ timezone: '' }) });
    var refreshed = await api('/api/customers/' + id);
    var cache = liveCustomerCache(scope);
    if (cache && refreshed && typeof refreshed === 'object') {
      Object.assign(cache, refreshed);
      renderCustomerFactsBrief(cache);
    }
    showToast('已恢复为按国家推断的时区', 'success');
  } catch (e) {
    showToast(e && e.message ? e.message : '恢复失败', 'error');
  }
}

// One user intent is one write. These handlers can be reached from a button, a
// form submit and the unsaved-changes 保存并退出 at the same time, and some are
// invoked without a button element, so a synchronous keyed guard is what keeps
// a double-click or Enter+click from creating duplicate records.
var _inflightWrites = {};
function beginWrite(key) {
  if (_inflightWrites[key]) return false;
  _inflightWrites[key] = true;
  return true;
}
function endWrite(key) { delete _inflightWrites[key]; }

function setActionFeedback(button, state, label) {
  if (!button) return function() {};
  var original = button.dataset.actionLabel || button.textContent.trim();
  button.dataset.actionLabel = original;
  button.disabled = state === 'pending';
  if (state === 'pending') button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
  button.classList.toggle('is-pending', state === 'pending');
  button.classList.toggle('is-confirmed', state === 'success');
  if (button.dataset.inkAction && label) button.setAttribute('aria-label', label);
  button.textContent = label || original;
  // 处理中是笔在写，成功是画出来的勾（按钮里只有线，不加浅灰片）。
  if (state === 'pending') button.insertAdjacentHTML('afterbegin', _WAIT_PEN.replace('class="wait-pen"', 'class="wait-pen wait-pen-btn"'));
  else if (state === 'success' && typeof handIcon === 'function') button.insertAdjacentHTML('afterbegin', handIcon('check', { cls: 'hi-draw hi-btn' }));
  return function resetActionFeedback(delay) {
    setTimeout(function() {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.classList.remove('is-pending', 'is-confirmed');
      if (button.dataset.inkAction) {
        button.innerHTML = rowGlyph(button.dataset.inkAction, original);
        button.setAttribute('aria-label', button.dataset.tip);
      } else button.textContent = original;
    }, delay || 0);
  };
}

function applyCustomerTaskSnapshot(tasks, changedKey) {
  var cache = _customerDetailCache;
  if (!cache) return;
  // Completing/postponing a task updates 下次跟进 programmatically. That is a
  // saved server change, not a user edit, so it must not raise the
  // unsaved-changes prompt on the next close when the form was otherwise clean.
  var workspaceModal = document.getElementById('customerEditModal');
  var workspaceOpen = !!(workspaceModal && workspaceModal.classList.contains('show'));
  var workspaceWasDirty = workspaceOpen && customerModalIsDirty('customerEditModal');
  var openTasks = (tasks || []).slice().sort(function(a, b) {
    return String(a.remind_date || '').localeCompare(String(b.remind_date || '')) || Number(a.id || 0) - Number(b.id || 0);
  });
  cache.reminders = openTasks;
  if (Array.isArray(cache.tasks)) cache.tasks = openTasks;
  cache.next_task = openTasks[0] || null;
  cache.next_follow_up = cache.next_task ? (cache.next_task.remind_date || '') : '';
  cache.current_next_step = cache.next_task ? {
    label: cache.next_task.title || cache.next_task.content || '尚无下一步',
    date: cache.next_task.remind_date || '', source: '待办记录'
  } : { label: '尚无下一步', date: '', source: '系统事实' };
  var nextDateInput = document.getElementById('editNextFollowUp');
  if (nextDateInput) nextDateInput.value = cache.next_follow_up;
  renderCustomerNextTask(openTasks);
  if (Array.isArray(cache.tasks)) renderCustomerTasks(cache.tasks, changedKey ? [changedKey] : []);
  renderCustomerFactsBrief(cache);
  markElementConfirmed(document.getElementById('customerNextTask'));
  if (workspaceOpen && !workspaceWasDirty) markModalClean('customerEditModal');
  var cachedWorkspace = _customerWorkspaceCache[cache.id];
  if (cachedWorkspace) {
    cachedWorkspace.summary = Object.assign({}, cachedWorkspace.summary || {}, {
      next_follow_up: cache.next_follow_up,
      next_task: cache.next_task,
      current_next_step: cache.current_next_step
    });
    cachedWorkspace.savedAt = Date.now();
  }
}

function customerOpenTask(taskId) {
  var cache = _customerDetailCache;
  if (!cache) return null;
  var pool = (cache.reminders || []).concat(Array.isArray(cache.tasks) ? cache.tasks : []);
  if (!taskId) return (cache.reminders || [])[0] || null;
  return pool.find(function(task) { return Number(task.id) === Number(taskId); }) || null;
}

async function completeCustomerNextTask(button, taskId) {
  var next = customerOpenTask(taskId);
  if (!next) return;
  var scope = beginCustomerScope();
  var reset = setActionFeedback(button, 'pending', '处理中…');
  // 点下去就划掉（不等服务端）；保存失败会撤回。操作本身不等动画。
  var undoStrikes = [
    strikeThrough(document.querySelector('#customerNextTask .cw-h2 .hand-under') || document.querySelector('#customerNextTask .cw-h2')),
    strikeThrough(document.querySelector('#customerTasksList .cw-prow[data-motion-key="' + customerTaskMotionKey(next) + '"] .cw-pmain > b'))
  ];
  try {
    var saved = await api('/api/reminders/' + next.id, { method: 'PUT', body: JSON.stringify({ result: '已完成', activity_type: 'task_completed' }) });
    var cache = liveCustomerCache(scope);
    if (cache) {
      var remaining = (Array.isArray(cache.tasks) ? cache.tasks : (cache.reminders || [])).filter(function(task) {
        return Number(task.id) !== Number(next.id) && !task.is_done;
      });
      applyCustomerTaskSnapshot(remaining);
      if (saved && saved.activity_id) {
        var activity = {
          type: 'follow', id: saved.activity_id, follow_date: localDateString(),
          content: '已完成', result: '', next_plan: '', activity_type: 'task_completed',
          direction: 'unknown', is_reported: false, source: 'manual'
        };
        var changedKey = upsertCustomerTimelineEntry(activity);
        syncCustomerWorkspaceAfterCommunication(scope.customerId, activity, changedKey);
      }
    }
    // The confirmed local echo is already painted. These reads repair any
    // server-derived rollups without making the visible response wait on them.
    Promise.all([refreshCustomerTimeline(), refreshCustomerWorkspace()]).catch(function() {});
    // 客户详情覆盖在 Today 之上；完成详情里的待办后同步刷新底层列表，
    // 避免关闭详情后仍看到已经完成的今日事项。
    if (currentPage === 'dashboard') loadDashboard();
    // The panel itself changes to the next state. The only thing the user
    // cannot see for themselves is how to take the completion back, so the
    // toast exists purely to carry the 撤销 action and restore the customer to Today.
    reset();
    showCompleteUndoToast(saved, '已标记完成');
  } catch (e) {
    undoStrikes.forEach(function(undo) { undo(); });
    setActionFeedback(button, 'error', '保存失败');
    showToast('完成操作未保存，请重试', 'error');
    reset(1800);
  }
}

async function postponeCustomerNextTask(days, button, taskId) {
  var next = customerOpenTask(taskId);
  if (!next) return;
  var scope = beginCustomerScope();
  var due = new Date();
  due.setDate(due.getDate() + days);
  var reset = setActionFeedback(button, 'pending', '正在调整…');
  // 旧日期被划掉，新日期稍后写上去；保存失败则撤回划线。
  var undoPostponeStrike = strikeThrough(document.querySelector('#customerNextTask .cw-when'));
  try {
    if (window.deskAgenda) await window.deskAgenda.check(scope.customerId,localDateString(due),next.id);
    var saved = await api('/api/reminders/' + next.id + '/reschedule', { method: 'POST', body: JSON.stringify({ remind_date: localDateString(due) }) });
    var cache = liveCustomerCache(scope);
    if (cache) {
      var updatedTask = saved && saved.reminder ? saved.reminder : Object.assign({}, next, {
        remind_date: (saved && saved.remind_date) || localDateString(due)
      });
      var remaining = (Array.isArray(cache.tasks) ? cache.tasks : (cache.reminders || [])).filter(function(task) {
        return Number(task.id) !== Number(next.id) && !task.is_done &&
          Number(task.id) !== Number(saved && saved.merged_into || 0);
      });
      if (!updatedTask.is_done) remaining.push(updatedTask);
      applyCustomerTaskSnapshot(remaining, customerTaskMotionKey(updatedTask));
      writeNewDate();
    }
    Promise.all([refreshCustomerWorkspace(), refreshCustomerTimeline()]).catch(function() {});
    // 客户详情会覆盖在今日待办之上；延后后同步刷新底层列表，
    // 让已移到未来的提醒立刻离开今日待办。
    loadDashboard();
    // The refreshed next-step card now shows the new date; keep the feedback
    // local to the button and let the changed card be the confirmation.
    reset();
  } catch (e) {
    undoPostponeStrike();
    setActionFeedback(button, 'error', '保存失败');
    showToast(escapeHtml(e.message || '日期没有保存，请检查网络后重试'), 'error');
    reset(1800);
  }
}

// 新日期“写上去”：重新渲染后的日期自左向右揭开一次。
function writeNewDate() {
  if (!shouldAnimateLists()) return;
  var when = document.querySelector('#customerNextTask .cw-when');
  if (!when) return;
  when.classList.add('hand-write');
  window.setTimeout(function() { when.classList.remove('hand-write'); }, 450);
}

async function createCustomerTask(button) {
  // The customer this dialog was opened for is bound at open time
  // (openCustomerTaskModal stamps dataset.customerId). Never re-read the
  // workspace DOM here: a workspace switch while the dialog is open must not
  // redirect the write.
  var modal = document.getElementById('customerTaskModal');
  var customerId = (modal && modal.dataset.customerId) || document.getElementById('editCustomerId').value;
  var title = document.getElementById('customerTaskTitle').value.trim();
  var dueDate = document.getElementById('customerTaskDate').value;
  setFieldInlineError('customerTaskTitle', 'customerTaskTitleError', '');
  setFieldInlineError('customerTaskDate', 'customerTaskDateError', '');
  if (!title || !dueDate) {
    if (!title) {
      setFieldInlineError('customerTaskTitle', 'customerTaskTitleError', '请填写具体动作');
      document.getElementById('customerTaskTitle').focus();
    }
    if (!dueDate) setFieldInlineError('customerTaskDate', 'customerTaskDateError', '请选择日期');
    return;
  }
  // The unsaved-changes 保存并退出 path calls this without a button, so the
  // visual disable alone cannot stop a second write.
  if (!beginWrite('customerTask')) return;
  var scope = beginCustomerScope(customerId);
  var editTaskId = Number((button && button.dataset.editTaskId) || (modal && modal.dataset.editTaskId) || 0);
  var reset = setActionFeedback(button, 'pending', editTaskId ? '正在保存…' : '正在创建…');
  try {
    if (window.deskAgenda) await window.deskAgenda.check(customerId,dueDate,editTaskId);
    var created;
    if (editTaskId) {
      created = await api('/api/reminders/' + editTaskId, {
        method: 'PATCH',
        body: JSON.stringify({ title: title, content: title, remind_date: dueDate })
      });
    } else created = await api('/api/customers/' + customerId + '/tasks', {
      method: 'POST',
      body: JSON.stringify({ title: title, due_date: dueDate })
    });
    document.getElementById('customerTaskTitle').value = '';
    document.getElementById('customerTaskDate').value = '';
    closeModal('customerTaskModal', true);
    // This task covers the Inbox signal that opened the scheduling flow. Refresh
    // immediately so the handled customer leaves the current list.
    if (currentPage === 'inbox') await loadInbox();
    var cache = liveCustomerCache(scope);
    if (cache) {
      var task = created && (created.task || created.next_task || created.reminder);
      var mergedInto = Number(created && created.merged_into || 0);
      var visibleTasks = Array.isArray(cache.tasks)
        ? cache.tasks.slice()
        : (cache.reminders || []).slice();
      if (task) {
        visibleTasks = visibleTasks.filter(function(item) {
          return Number(item.id) !== editTaskId && Number(item.id) !== mergedInto && Number(item.id) !== Number(task.id);
        });
        if (!task.is_done) visibleTasks.push(task);
        visibleTasks.sort(function(a, b) { return String(a.remind_date || '').localeCompare(String(b.remind_date || '')); });
      }
      applyCustomerTaskSnapshot(visibleTasks, task ? customerTaskMotionKey(task) : '');
      document.getElementById('editNextFollowUp').value = cache.next_follow_up || '';
      renderCustomerNextTask(cache.reminders || []);
      markElementConfirmed(document.getElementById('customerNextTask'));
      renderCustomerFactsBrief(cache);
      // The customer workspace may be reopened from its short-lived summary
      // cache. Keep that cache aligned with the durable write as well, or the
      // newly created task disappears again when the detail modal is opened.
      var cachedWorkspace = _customerWorkspaceCache[customerId];
      if (cachedWorkspace) {
        cachedWorkspace.summary = Object.assign({}, cachedWorkspace.summary || {}, {
          next_follow_up: cache.next_follow_up || '',
          next_task: cache.next_task || null,
          current_next_step: cache.current_next_step || (cache.next_task ? {
            label: cache.next_task.title || cache.next_task.content || '尚无下一步',
            date: cache.next_task.remind_date || '', source: '待办记录'
          } : { label: '尚无下一步', date: '', source: '系统事实' })
        });
        cachedWorkspace.savedAt = Date.now();
      }
    }
    // Closing the composer and rendering the new card is sufficient success
    // feedback. Toasts are reserved for problems or non-visible outcomes.
    reset();
  } catch(e) {
    setActionFeedback(button, 'error', '创建失败');
    showToast(escapeHtml(e.message || '下一步没有创建，请重试'), 'error');
    reset(1800);
  } finally {
    endWrite('customerTask');
  }
}

var _cwServerBaseline = null;
async function reviewProfileConflict(scope, fields) {
  var latest = await api('/api/customers/' + scope.customerId + '/summary', {silentError:true, cache:'no-store'});
  if (!customerScopeIsActive(scope) || !latest?.edit_baseline) return;
  var dlg = document.createElement('dialog');
  dlg.id = 'cwReviewChanges';
  dlg.style.cssText = 'margin:auto;width:min(560px,90vw);max-height:82vh;overflow:auto;padding:24px;border:1px solid #ddd;border-radius:12px;color:#171717;background:white;box-shadow:0 12px 54px #0002';
  dlg.innerHTML = '<h3 style="margin:0 0 16px;font-size:17px">资料有更新</h3><div></div><footer style="display:flex;gap:12px;justify-content:flex-end;margin-top:18px"><button type="button" style="background:transparent;border:0;color:#444;padding:9px 10px;cursor:pointer;font-size:14px">返回编辑</button><button type="button" style="font-size:14px;background:#171717;color:white;padding:9px 16px;border:0;border-radius:5px;cursor:pointer">核对后继续</button></footer>';
  var choices = [];
  CW_PROFILE_FIELDS.forEach(function(pair) {
    var key = pair[0], field = document.getElementById(pair[1]);
    if (!field || !fields.includes(key)) return;
    var box = document.createElement('div');
    box.innerHTML = '<strong></strong><div style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:21vh;overflow:auto;background:#f6f6f5;padding:10px;margin:6px 0 12px;font-size:14px"></div><label>我的草稿<textarea style="display:block;width:100%;height:110px;margin:6px 0 14px;padding:10px;line-height:1.6;font-size:14px;border:1px solid #ccc;border-radius:4px"></textarea></label>';
    var value = String(latest.edit_baseline[key] ?? '');
    var label = document.querySelector('label[for="'+pair[1]+'"]')?.textContent.trim();
    box.querySelector('strong').textContent = (label || ({notes:'备注',profile:'简介',name:'名称',company:'公司'})[key] || key)+' · 最新内容';
    box.querySelector('div').textContent = value || '（空）';
    var edit = box.querySelector('textarea');
    edit.value = field.value;
    edit.oninput = function(){
      if (!customerScopeIsActive(scope)) return;
      field.value = edit.value;
      persistCustomerDraftNow();
      autosizeProfileFields();
    };
    if (field.tagName === 'SELECT') edit.readOnly = true;
    choices.push({key,field,edit,value});
    dlg.querySelector('div').append(box);
  });
  if (!choices.length) return;
  var buttons = dlg.querySelectorAll('button');
  buttons[0].onclick = function(){dlg.close()};
  buttons[1].onclick = function(){
    if (customerScopeIsActive(scope)) {
      choices.forEach(function(c) {
        _cwServerBaseline[c.key] = latest.edit_baseline[c.key];
        _cwProfileBaseline[c.key] = c.value;
        c.field.value = c.edit.value;
        if (_customerDetailCache) _customerDetailCache[c.key] = c.value;
      });
      delete _customerWorkspaceCache[scope.customerId];
      persistCustomerDraftNow();
      autosizeProfileFields();
      setProfileEditStatus('已核对，点保存后生效', false);
    }
    dlg.close();
  };
  dlg.onclose = function(){dlg.remove()};
  document.body.append(dlg);
  dlg.showModal();
}

async function saveCustomer() {
  if (_cwProfileSaving) return false;
  var id = document.getElementById('editCustomerId').value;
  var data = buildCustomerProfileSaveData();
  if (Object.prototype.hasOwnProperty.call(data, 'name') && !data.name) {
    var more = document.getElementById('cwProfileMore');
    if (more) more.open = true;
    var nameField = document.getElementById('editName');
    if (nameField) nameField.focus({ preventScroll: true });
    showToast('名称不能为空', 'warning');
    return false;
  }
  if (!Object.keys(data).length) {
    clearTimeout(_customerDraftTimer);
    clearCustomerDraft(id);
    markModalClean('customerEditModal');
    if (cwOverviewReturnMatches('editTabBasic')) scheduleReturnToOverview('管理概况');
    return true;
  }
  var scope = beginCustomerScope(id);
  var button = document.getElementById('saveCustomerFooterBtn');
  // 发出去的是此刻的这份；保存期间继续输入的另算下一份。
  var snapshot = collectCustomerProfilePayload();
  _cwProfileSaving = true;
  setProfileEditStatus('正在保存…', false);
  var reset = setActionFeedback(button, 'pending', '保存中…');
  try {
    var previousNextFollowUp = _customerDetailCache && _customerDetailCache.next_follow_up;
    var payload = _cwServerBaseline ? {...data, edit_baseline:{..._cwServerBaseline}} : data;
    await api('/api/customers/' + id, {method:'PUT', body:JSON.stringify(payload), silentError:true});
    if (!customerScopeIsActive(scope)) {
      delete _customerWorkspaceCache[id];
      return true;
    }
    if (_cwServerBaseline) Object.assign(_cwServerBaseline, data);
    clearTimeout(_customerDraftTimer);
    var cache = liveCustomerCache(scope);
    if (cache) {
      Object.keys(data).forEach(function(key) { cache[key] = data[key]; });
      if (_cwServerBaseline) cache.edit_baseline = {..._cwServerBaseline};
      updateCustomerWorkspaceIdentity(cache);
      // Renaming a customer renames the address that opens it.
      if (cache.name) replaceAppRoute(customerAddressUrl(cache));
      renderCustomerFactsBrief(cache);
      var workspace = _customerWorkspaceCache[id];
      if (workspace && workspace.summary) {
        Object.keys(data).forEach(function(key) { workspace.summary[key] = data[key]; });
        workspace.savedAt = Date.now();
      }
      window.desktopCompany?.refresh();
      if ('next_follow_up' in data && previousNextFollowUp !== data.next_follow_up) await refreshCustomerWorkspace();
    }
    showToast('已保存', 'success');
    reset(0);
    settleCustomerProfileSave(id, snapshot, {..._cwProfileBaseline, ...data}, scope);
    if (currentPage === 'customers') loadCustomers({ preservePosition: true });
    else if (currentPage === 'dashboard') loadDashboard();
    // 保存期间又写了新内容：表单还停在编辑状态，人要继续能看见、接着改。
    if (!customerModalIsDirty('customerEditModal') && cwOverviewReturnMatches('editTabBasic')) scheduleReturnToOverview('管理概况');
    return true;
  } catch(e) {
    reset(0);
    if (!customerScopeIsActive(scope)) return false;
    if (e.status === 409 && e.conflicting_fields?.length) {
      persistCustomerDraftNow();
      setProfileEditStatus('资料有更新，草稿已保留',true);
      try { await reviewProfileConflict(scope,e.conflicting_fields); }
      catch (_) { if (customerScopeIsActive(scope)) setProfileEditStatus('未取到最新内容，草稿已保留',true); }
      return false;
    }
    setProfileEditStatus('未保存，请重试', true);
    setTimeout(function() {
      if (button && !button.disabled) button.focus({ preventScroll: true });
    }, 0);
    return false;
  } finally {
    _cwProfileSaving = false;
  }
}

async function deleteCustomer(id) {
  if (!await showAppConfirm({ title: '归档客户', message: '将这个客户归档？归档后 Sela 不再联系它，之后仍可恢复。', submitLabel: '归档' })) return false;
  // 确认之后立刻划掉这一行的公司名（账页里）；保存失败撤回。
  var archiveButton = document.querySelector('[data-ld-archive="' + id + '"]');
  var archiveRow = archiveButton && archiveButton.closest('.ld-ent');
  var undoArchiveStrike = strikeThrough(archiveRow && archiveRow.querySelector('.ld-co'));
  try {
    await api('/api/customers/' + id, { method: 'DELETE' });
    showToast('客户已归档', 'success');
    if (currentPage === 'customers') loadCustomers({ preservePosition: true });
    else if (currentPage === 'dashboard') loadDashboard();
    return true;
  } catch(e) { undoArchiveStrike(); return false; }
}

// 客户详情顶部的归档：同一个确认与可恢复流程，成功后回到列表。
async function archiveCurrentCustomer() {
  var field = document.getElementById('editCustomerId');
  var id = field && field.value;
  if (!id) return;
  if (await deleteCustomer(id)) closeModal('customerEditModal', true);
}

// Contacts
var CONTACT_EDIT_FIELDS = [
  { key: 'name', label: '姓名', type: 'text' },
  { key: 'title', label: '职位', type: 'text' },
  { key: 'email', label: '邮箱', type: 'email' },
  { key: 'phone', label: '电话', type: 'tel' },
  { key: 'whatsapp', label: 'WhatsApp', type: 'tel' },
  { key: 'linkedin', label: '领英', type: 'text' }
];

function contactFieldValue(contact, field) {
  if (!contact) return '';
  if (field.key === 'title') return contact.title || contact.role || contact.position || '';
  return contact[field.key] || '';
}

function contactEditCard(contactId) {
  var id = Number(contactId);
  return Array.from(document.querySelectorAll('#contactsList [data-contact-id]')).find(function(card) {
    return Number(card.getAttribute('data-contact-id')) === id;
  }) || null;
}

function contactEditInputHtml(contact, contactId, field) {
  var inputId = 'contactEdit' + field.key.charAt(0).toUpperCase() + field.key.slice(1) + contactId;
  return '<div class="form-group contact-edit-field"><label class="form-label" for="' + inputId + '">' + field.label + '</label>' +
    '<input class="form-control" id="' + inputId + '" type="' + field.type + '" autocomplete="off" data-contact-field="' + field.key + '" value="' + escapeHtml(contactFieldValue(contact, field)) + '"></div>';
}

function contactEditFormHtml(contact) {
  var contactId = Number(contact.id);
  var firstRow = CONTACT_EDIT_FIELDS.slice(0, 2).map(function(field) { return contactEditInputHtml(contact, contactId, field); }).join('');
  var secondRow = CONTACT_EDIT_FIELDS.slice(2, 4).map(function(field) { return contactEditInputHtml(contact, contactId, field); }).join('');
  var thirdRow = CONTACT_EDIT_FIELDS.slice(4, 6).map(function(field) { return contactEditInputHtml(contact, contactId, field); }).join('');
  return '<div class="cw-contact-edit" data-contact-id="' + contactId + '">' +
    '<form class="contact-edit-form" autocomplete="off" onsubmit="return saveContact(event,' + contactId + ')">' +
      '<div class="contact-edit-header"><div><strong>编辑联系人</strong></div></div>' +
      '<div class="form-row">' + firstRow + '</div>' +
      '<div class="form-row">' + secondRow + '</div>' +
      '<div class="form-row">' + thirdRow + '</div>' +
      '<div class="contact-edit-actions"><button class="cw-link contact-edit-cancel" type="button" onclick="cancelContactEdit(' + contactId + ')">取消</button><button class="btn btn-primary cw-act cw-primary btn-sm" type="submit">保存</button><span class="contact-edit-status" role="status" aria-live="polite"></span></div>' +
  '</form>' +
  '</div>';
}

function syncContactEditInputValues(contact) {
  if (!contact) return;
  var card = contactEditCard(contact.id);
  if (!card) return;
  CONTACT_EDIT_FIELDS.forEach(function(field) {
    var input = card.querySelector('[data-contact-field="' + field.key + '"]');
    if (input) input.value = contactFieldValue(contact, field);
  });
}

function whatsappLinkDigits(value) {
  if (!value) return '';
  var digits = String(value).replace(/\D/g, '');
  if (digits.indexOf('00') === 0) digits = digits.slice(2);
  return digits.length >= 7 && digits.length <= 15 ? digits : '';
}

// 电话号码清洗成 tel: 可用的号码：只接受单一号码，去掉允许的分隔符（空格、短横线、括号、点）；
// 含分机、多个号码（/ , ;）或多余字母的一律返回空，保持纯文本。清洗后 7–15 位数字才生成链接。
function phoneLinkNumber(value) {
  var text = String(value || '').trim();
  if (!text) return '';
  if (!/^\+?[0-9\s().-]+$/.test(text)) return '';
  if (/[().-]\s*$/.test(text)) return '';
  // +44 (0)2476 641210 这类带国内长途前缀 (0) 的写法，直接拼成国际号码会拨不通。
  if (/\(\s*0\s*\)/.test(text)) return '';
  var digits = text.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return '';
  // 没有国际区号、以 0 开头的国内格式（0438…、021…）无法确定国家，不硬转。
  if (digits.charAt(0) === '0') return '';
  return text.charAt(0) === '+' ? '+' + digits : digits;
}

// LinkedIn 字段只有是 http/https 链接（或像域名的值，补 https://）时才生成链接；
// javascript:、mailto: 等协议和普通文字都返回空，保持纯文本。
function linkedinLinkUrl(value) {
  var text = String(value || '').trim();
  if (!text || /\s/.test(text)) return '';
  var raw = text;
  if (/^www\./i.test(raw)) raw = 'https://' + raw;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    // 裸域名：后缀至少两位小写字母，避免把 "John.Doe" 这类纯文本当成域名。
    if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:[/?#]\S*)?$/i.test(raw)) return '';
    var hostPart = raw.split(/[/?#]/)[0];
    var tld = hostPart.slice(hostPart.lastIndexOf('.') + 1);
    if (tld !== tld.toLowerCase()) return '';
    raw = 'https://' + raw;
  }
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    var parsed = new URL(raw);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.hostname.indexOf('.') === -1) return '';
    return parsed.href;
  } catch (error) {
    return '';
  }
}

// 列表里的重复操作共用静态线稿；保留短名称，按钮另外标出作用对象。
function rowGlyph(icon, label) {
  return uiIcon(icon) + '<span class="sr-only">' + escapeHtml(label) + '</span>';
}

function contactCopyButtonHtml(value, label) {
  var text = String(value || '').trim();
  if (!text) return '';
  return '<button type="button" class="cw-copy" data-copy="' + escapeHtml(text) + '" aria-label="复制' + escapeHtml(label) + '" title="复制' + escapeHtml(label) + '">' + rowGlyph('copy', '复制') + '</button>';
}

function copyContactValue(button) {
  var text = button && button.getAttribute ? button.getAttribute('data-copy') : '';
  if (!text) return Promise.resolve(false);
  return entryCopyText(text).then(function(copied) {
    if (copied) {
      showToast('已复制', 'success');
      return true;
    }
    // 与 copyEmailsToClipboard 相同的降级：浏览器复制失败时给出只读输入框让人手动复制。
    showAppPrompt({ title: '复制', message: '未能自动复制，请从下方复制。', label: '内容', value: text, readonly: true, submitLabel: '完成' });
    return false;
  });
}

document.addEventListener('click', function(event) {
  var button = event.target && event.target.closest ? event.target.closest('#contactsList .cw-copy') : null;
  if (!button) return;
  event.preventDefault();
  copyContactValue(button);
});

function renderContacts(contacts) {
  var el = document.getElementById('contactsList');
  if (!el) return;
  if (!contacts || contacts.length === 0) {
    setHtmlIfChanged(el, '<div class="cw-empty">' + emptyStateHtml('contacts', '还没有联系人', '记录沟通时填写邮箱或电话，也可以直接添加。',
      '<button type="button" class="cw-link" onclick="setCwForm(\'cwContactForm\', true)">添加联系人</button>', { compact: true }) + '</div>', { silent: true });
    return;
  }
  var html = '';
  contacts.forEach(function(c) {
    var contactId = Number(c.id);
    if (!contactId) return;
    if (Number(_editingContactId) === contactId) {
      html += contactEditFormHtml(c);
      return;
    }
    var displayName = escapeHtml(c.name || c.email || '(未命名)');
    var sub = [contactFieldValue(c, { key: 'title' }), c.is_primary ? '主要联系人' : ''].filter(Boolean).map(escapeHtml).join(' · ');
    var whatsappDigits = whatsappLinkDigits(c.whatsapp);
    var whatsappHtml = c.whatsapp
      ? (whatsappDigits
          ? '<a class="cw-contact-whatsapp" href="https://wa.me/' + whatsappDigits + '" target="_blank" rel="noopener noreferrer">' + escapeHtml('WhatsApp ' + c.whatsapp) + '</a>'
          : escapeHtml('WhatsApp ' + c.whatsapp)) + contactCopyButtonHtml(c.whatsapp, 'WhatsApp')
      : '';
    var phoneNumber = phoneLinkNumber(c.phone);
    var phoneHtml = c.phone
      ? (phoneNumber
          ? '<a class="cw-contact-phone" href="tel:' + escapeHtml(phoneNumber) + '">' + escapeHtml('电话 ' + c.phone) + '</a>'
          : escapeHtml('电话 ' + c.phone)) + contactCopyButtonHtml(c.phone, '电话')
      : '';
    var linkedinUrl = linkedinLinkUrl(c.linkedin);
    var linkedinHtml = c.linkedin
      ? (linkedinUrl
          ? '<a class="cw-contact-linkedin" href="' + escapeHtml(linkedinUrl) + '" target="_blank" rel="noopener noreferrer">' + (window.trosaDesktop?.isDesktop ? 'LinkedIn' : escapeHtml(c.linkedin)) + '</a>'
          : escapeHtml(c.linkedin))
      : '';
    var channels = [phoneHtml, whatsappHtml, linkedinHtml].filter(Boolean).join(' · ');
    var emailBlock = c.email
      ? '<div class="cw-pemail"><span class="cw-pemail-line"><a href="mailto:' + escapeHtml(c.email) + '">' + escapeHtml(c.email) + '</a>' + contactCopyButtonHtml(c.email, '邮箱') + '</span>' + contactEmailVerificationHtml(c) + '</div>'
      : '';
    html += '<div class="cw-prow lit-row' + (c.email ? ' has-email' : '') + '" data-contact-id="' + contactId + '" tabindex="0"><div class="cw-pmain"><b>' + displayName + '</b>' +
      (sub ? '<span class="cw-sm">' + sub + '</span>' : '') +
      (channels ? '<span class="cw-sm2">' + channels + '</span>' : '') +
      '<span class="cw-row-acts"><button class="cw-link" type="button" onclick="startContactEdit(' + contactId + ')" aria-label="编辑联系人 ' + displayName + '" data-tip="编辑联系人">' + rowGlyph('edit', '编辑') + '</button>' +
      '<button class="cw-link" type="button" onclick="deleteContact(' + contactId + ')" aria-label="删除联系人 ' + displayName + '" data-tip="删除联系人">' + rowGlyph('trash', '删除') + '</button></span></div>' +
      emailBlock + '</div>';
  });
  setHtmlIfChanged(el, html, { silent: true });
  if (_editingContactId) {
    var editingContact = contacts.find(function(contact) { return Number(contact.id) === Number(_editingContactId); });
    syncContactEditInputValues(editingContact);
  }
}

function setContactEditStatus(card, message, isError) {
  var status = card && card.querySelector('.contact-edit-status');
  if (!status) return;
  status.textContent = message || '';
  status.classList.toggle('is-error', !!isError);
}

function contactEditIsDirty() {
  if (!_editingContactId || !_editingContactOriginal) return false;
  var card = contactEditCard(_editingContactId);
  if (!card) return false;
  return CONTACT_EDIT_FIELDS.some(function(field) {
    var input = card.querySelector('[data-contact-field="' + field.key + '"]');
    return input && input.value.trim() !== String(contactFieldValue(_editingContactOriginal, field)).trim();
  });
}

function startContactEdit(contactId) {
  var id = Number(contactId);
  if (!id || !_customerDetailCache || !Array.isArray(_customerDetailCache.contacts)) return;
  if (_editingContactId && Number(_editingContactId) !== id) {
    showToast('请先保存或取消当前联系人编辑', 'info');
    return;
  }
  var contact = _customerDetailCache.contacts.find(function(item) { return Number(item.id) === id; });
  if (!contact) return;
  _editingContactId = id;
  _editingContactOriginal = Object.assign({}, contact);
  renderContacts(_customerDetailCache.contacts);
  setTimeout(function() {
    var card = contactEditCard(id);
    var firstInput = card && card.querySelector('[data-contact-field="name"]');
    if (firstInput) firstInput.focus({ preventScroll: true });
  }, 0);
}

function cancelContactEdit(contactId) {
  var id = Number(contactId);
  if (!_editingContactId || Number(_editingContactId) !== id) return;
  var card = contactEditCard(id);
  if (card && card.classList.contains('is-saving')) return;
  _editingContactId = null;
  _editingContactOriginal = null;
  if (_customerDetailCache && Array.isArray(_customerDetailCache.contacts)) renderContacts(_customerDetailCache.contacts);
  if (cwOverviewReturnMatches('editTabContacts')) scheduleReturnToOverview('管理联系人');
}

async function saveContact(event, contactId) {
  if (event && event.preventDefault) event.preventDefault();
  var id = Number(contactId);
  var card = contactEditCard(id);
  if (!id || !card || Number(_editingContactId) !== id || card.classList.contains('is-saving')) return false;
  var original = _editingContactOriginal || {};
  var data = {};
  var nextValues = {};
  CONTACT_EDIT_FIELDS.forEach(function(field) {
    var input = card.querySelector('[data-contact-field="' + field.key + '"]');
    var next = input ? input.value.trim() : '';
    nextValues[field.key] = next;
    if (next !== String(contactFieldValue(original, field)).trim()) data[field.key] = next;
  });
  if (!nextValues.name && !nextValues.email) {
    setContactEditStatus(card, '姓名和邮箱至少填一项', true);
    showToast('姓名和邮箱至少填一项', 'warning');
    var nameInput = card.querySelector('[data-contact-field="name"]');
    if (nameInput) nameInput.focus();
    return false;
  }
  if (!Object.keys(data).length) {
    _editingContactId = null;
    _editingContactOriginal = null;
    if (_customerDetailCache && Array.isArray(_customerDetailCache.contacts)) renderContacts(_customerDetailCache.contacts);
    if (cwOverviewReturnMatches('editTabContacts')) scheduleReturnToOverview('管理联系人');
    return false;
  }
  var customerId = document.getElementById('editCustomerId').value;
  var scope = beginCustomerScope(customerId);
  var saveButton = card.querySelector('button[type="submit"]');
  card.classList.add('is-saving');
  card.setAttribute('aria-busy', 'true');
  if (saveButton) { saveButton.disabled = true; saveButton.textContent = '保存中…'; }
  card.querySelectorAll('input, button').forEach(function(control) { control.disabled = true; });
  setContactEditStatus(card, '正在保存…', false);
  try {
    var saved = await api('/api/contacts/' + id, { method: 'PUT', body: JSON.stringify(data) });
    if (!saved) throw new Error('未保存，请重试');
    _editingContactId = null;
    _editingContactOriginal = null;
    var cache = liveCustomerCache(scope);
    if (!cache) { showToast('联系人已保存', 'success'); return false; }
    var current = Array.isArray(cache.contacts)
      ? cache.contacts.find(function(item) { return Number(item.id) === id; }) : null;
    var updated = Object.assign({}, current || {}, data, { id: id });
    if (saved && saved.contact) updated = saved.contact;
    patchCustomerWorkspaceContact(updated);
    var workspace = _customerWorkspaceCache[cache.id];
    if (workspace && workspace.summary) {
      workspace.summary.contacts = cache.contacts;
      workspace.summary.contact_count = cache.contact_count;
      workspace.summary.primary_contact = cache.primary_contact;
      workspace.savedAt = Date.now();
    }
    showToast('联系人已保存', 'success');
    if (cwOverviewReturnMatches('editTabContacts')) scheduleReturnToOverview('管理联系人');
  } catch (e) {
    card.classList.remove('is-saving');
    card.removeAttribute('aria-busy');
    card.querySelectorAll('input, button').forEach(function(control) { control.disabled = false; });
    if (saveButton) { saveButton.textContent = '保存'; }
    setContactEditStatus(card, e.message || '未保存，请重试', true);
    setTimeout(function() {
      if (saveButton && !saveButton.disabled) saveButton.focus({ preventScroll: true });
    }, 0);
  }
  return false;
}

function patchCustomerWorkspaceContact(contact, options) {
  if (!_customerDetailCache || !contact) return;
  options = options || {};
  var contactsLoaded = Array.isArray(_customerDetailCache.contacts);
  if (contactsLoaded) {
    var existingContact = _customerDetailCache.contacts.find(function(item) { return Number(item.id) === Number(contact.id); });
    if (existingContact && existingContact.email_verification && !Object.prototype.hasOwnProperty.call(contact, 'email_verification') &&
        String(existingContact.email || '').trim().toLowerCase() === String(contact.email || '').trim().toLowerCase()) {
      contact = Object.assign({}, contact, { email_verification: existingContact.email_verification });
    }
    var nextContacts = _customerDetailCache.contacts.filter(function(item) { return Number(item.id) !== Number(contact.id); });
    if (!options.remove) nextContacts.push(contact);
    nextContacts.sort(function(a, b) { return Number(b.is_primary || 0) - Number(a.is_primary || 0) || Number(a.id || 0) - Number(b.id || 0); });
    _customerDetailCache.contacts = nextContacts;
    _customerDetailCache.contact_count = nextContacts.length;
    _customerDetailCache.primary_contact = nextContacts[0] || null;
    if (!options.deferRender) renderContacts(nextContacts);
  } else if (options.remove) {
    _customerDetailCache.contact_count = Math.max(0, Number(_customerDetailCache.contact_count || 0) - 1);
    if (_customerDetailCache.primary_contact && Number(_customerDetailCache.primary_contact.id) === Number(contact.id)) {
      _customerDetailCache.primary_contact = null;
    }
  } else {
    _customerDetailCache.contact_count = Math.max(Number(_customerDetailCache.contact_count || 0), 0) + (options.merged ? 0 : 1);
    if (!_customerDetailCache.primary_contact || contact.is_primary) _customerDetailCache.primary_contact = contact;
  }
  if (!options.deferRender) renderCustomerFactsBrief(_customerDetailCache);
}

async function addContact() {
  var id = document.getElementById('editCustomerId').value;
  var name = document.getElementById('contactName').value.trim();
  var email = document.getElementById('contactEmail').value.trim();
  if (!name && !email) { showToast('姓名和邮箱至少填一项', 'warning'); return false; }
  var data = { name: name, title: document.getElementById('contactTitle').value.trim(), email: email, phone: document.getElementById('contactPhone').value.trim(), whatsapp: document.getElementById('contactWhatsapp').value.trim(), linkedin: document.getElementById('contactLinkedin').value.trim() };
  var scope = beginCustomerScope(id);
  var button = document.getElementById('addContactSubmit');
  var reset = setActionFeedback(button, 'pending', '添加中…');
  var actionId = beginActionStatus('contact-add-' + id, '正在添加联系人…');
  try {
    var saved = await api('/api/customers/' + id + '/contacts', { method: 'POST', body: JSON.stringify(data), silentError: true });
    showToast('联系人已添加', 'success');
    finishActionStatus(actionId, 'success', '联系人已添加');
    if (liveCustomerCache(scope)) {
      document.getElementById('contactName').value = ''; document.getElementById('contactTitle').value = '';
      document.getElementById('contactEmail').value = ''; document.getElementById('contactPhone').value = ''; document.getElementById('contactWhatsapp').value = ''; document.getElementById('contactLinkedin').value = '';
      patchCustomerWorkspaceContact(saved && saved.contact, { merged: !!(saved && saved.merged) });
    }
    setActionFeedback(button, 'success', '已添加');
    reset(1200);
    return true;
  } catch(e) {
    // 保留已填内容，用户可以直接重试，不必重新输入。
    setActionFeedback(button, 'error', '添加失败');
    showToast('联系人未添加，请重试', 'error');
    finishActionStatus(actionId, 'error', '联系人未添加', function() { addContact(); });
    reset(1800);
    return false;
  }
}

async function addBulkContacts() {
  var id = document.getElementById('editCustomerId').value;
  var text = document.getElementById('bulkContactEmails').value.trim();
  if (!text) { showToast('请输入邮箱', 'warning'); return false; }
  var emails = normalizeEmailList(text);
  if (!emails.length) { showToast('未找到有效邮箱', 'warning'); return false; }
  var validationPanel = document.getElementById('bulkContactEmailValidation');
  validationPanel.hidden = false;
  validationPanel.innerHTML = '<strong>正在检查邮箱可发送性…</strong><span>检查格式、邮件路由、一次性邮箱、免费邮箱和部门邮箱</span>';
  var scope = beginCustomerScope(id);
  try {
    var validation = await api('/api/emails/validate', { method: 'POST', body: JSON.stringify({ emails: emails }) });
    var accepted = (validation.results || []).filter(function(item) { return item.status === 'valid' || item.status === 'suspicious'; });
    var added = 0;
    for (var i = 0; i < accepted.length; i++) {
      var email = accepted[i].normalized || accepted[i].email;
      var response = await api('/api/customers/' + id + '/contacts', { method: 'POST', body: JSON.stringify({ name: email.split('@')[0], email: email }) });
      if (!response.duplicate) added++;
      if (liveCustomerCache(scope)) {
        patchCustomerWorkspaceContact(response && response.contact, { merged: !!(response && response.merged), deferRender: true });
      }
    }
    if (liveCustomerCache(scope)) {
      renderEmailValidation('bulkContactEmailValidation', validation);
      document.getElementById('bulkContactEmails').value = '';
      if (Array.isArray(_customerDetailCache.contacts)) renderContacts(_customerDetailCache.contacts);
      renderCustomerFactsBrief(_customerDetailCache);
    }
    showToast('已验证并导入 ' + added + ' 个联系人', 'success');
    return true;
  } catch(e) {
    validationPanel.innerHTML = '<strong>邮箱验证失败</strong><span>' + escapeHtml(e.message || '请稍后重试') + '</span>';
    return false;
  }
}

async function deleteContact(contactId) {
  if (!await showAppConfirm({ title: '删除联系人', message: '确认删除该联系人？', submitLabel: '删除' })) return;
  var id = Number(contactId);
  var customerId = document.getElementById('editCustomerId').value;
  var scope = beginCustomerScope(customerId);
  var cache = liveCustomerCache(scope);
  var previous = cache && Array.isArray(cache.contacts)
    ? cache.contacts.find(function(item) { return Number(item.id) === id; }) : null;
  // 联系人列表可见时立即移除；服务端拒绝（如仍被引用）则回滚，保证前后端一致。
  if (previous) patchCustomerWorkspaceContact(previous, { remove: true });
  var actionId = beginActionStatus('contact-delete-' + id, '正在删除联系人…');
  try {
    await api('/api/contacts/' + id, { method: 'DELETE', silentError: true });
    showToast('联系人已删除', 'success');
    finishActionStatus(actionId, 'success', '联系人已删除');
  } catch(e) {
    if (previous) patchCustomerWorkspaceContact(previous);
    showToast('联系人未删除，请重试', 'error');
    finishActionStatus(actionId, 'error', '联系人未删除', function() { deleteContact(id); });
  }
}

(function initCustomerEditPolish() {
  function init() {
    var modal = document.getElementById('customerEditModal');
    var form = document.getElementById('cwProfileForm');
    if (!modal || !form) return;
    ['editProfile', 'editNotes'].forEach(function(id) {
      var field = document.getElementById(id);
      if (!field) return;
      field.addEventListener('input', function() {
        autosizeCustomerTextarea(field);
        if (document.activeElement === field) revealProfileTarget(field);
      });
    });
    window.addEventListener('resize', function() {
      if (!form.hidden) autosizeProfileFields();
    });
    var wasHidden = form.hidden;
    new MutationObserver(function() {
      if (form.hidden) {
        wasHidden = true;
        if (!_cwProfileSaving) _cwProfileBaseline = null;
        setProfileEditStatus('', false);
        return;
      }
      if (!wasHidden) return;
      wasHidden = false;
      const owner = form.querySelector('.cw-form-owner');
      if (owner) owner.textContent = document.getElementById('customerEditTitle').textContent.trim();
      if (!_cwProfileBaseline) _cwProfileBaseline = collectCustomerProfilePayload();
      setProfileEditStatus('', false);
      setTimeout(function() {
        if (form.hidden) return;
        autosizeProfileFields();
        focusProfileEditor();
      }, 0);
    }).observe(form, { attributes: true, attributeFilter: ['hidden'] });
    new MutationObserver(function() {
      if (modal.classList.contains('show')) return;
      _cwOverviewReturn = null;
      _cwProfileBaseline = null;
      _cwProfileSaving = false;
      setProfileEditStatus('', false);
    }).observe(modal, { attributes: true, attributeFilter: ['class'] });

    document.addEventListener('click', function(event) {
      var target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      var manageButton = target.closest('#companyInfo .co-subhead button:not(.co-read-note)');
      if (manageButton) {
        var label = String(manageButton.getAttribute('aria-label') || manageButton.getAttribute('data-tip') || manageButton.getAttribute('title') || '').replace(/^管理/, '');
        var tab = /概况|补充资料|资料/.test(label) ? 'editTabBasic' : /联系人/.test(label) ? 'editTabContacts' : '';
        if (!tab) return;
        _cwOverviewReturn = {
          customerId: (_customerDetailCache && _customerDetailCache.id) || Number(document.getElementById('editCustomerId').value) || 0,
          tab: tab
        };
        if (tab === 'editTabBasic') {
          setTimeout(function() {
            if (!modal.classList.contains('show') || modal.dataset.section !== 'editTabBasic') return;
            if (!cwOverviewReturnMatches('editTabBasic')) return;
            openCustomerProfileEdit();
          }, 0);
        }
        return;
      }
      if (target.closest('#customerEditModal .cw-nav .cw-tab, #customerEditModal .co-home, #companyBack')) {
        _cwOverviewReturn = null;
      }
    }, true);

    document.addEventListener('click', function(event) {
      var target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (!target.closest('#cwProfileForm .cw-form-actions .cw-link, #cwProfileForm .cw-back')) return;
      clearTimeout(_customerDraftTimer);
      _cwProfileBaseline = null;
      setProfileEditStatus('', false);
      if (cwOverviewReturnMatches('editTabBasic')) scheduleReturnToOverview('管理概况');
    });

    document.addEventListener('keydown', function(event) {
      if (event.defaultPrevented || !modal.classList.contains('show')) return;
      var openModals = document.querySelectorAll('.modal-overlay.show');
      if (openModals[openModals.length - 1] !== modal) return;
      var profileOpen = !form.hidden;
      var contactId = _editingContactId;
      var contactCard = contactId ? contactEditCard(contactId) : null;
      if (!profileOpen && !contactCard) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (profileOpen) {
          if (_cwProfileSaving) return;
          cancelCustomerProfileEdit();
          clearTimeout(_customerDraftTimer);
          _cwProfileBaseline = null;
          setProfileEditStatus('', false);
          if (cwOverviewReturnMatches('editTabBasic')) scheduleReturnToOverview('管理概况');
        } else if (contactCard) {
          cancelContactEdit(contactId);
        }
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (profileOpen) { if (!_cwProfileSaving) saveCustomerProfile(); }
        else if (contactCard && !contactCard.classList.contains('is-saving')) saveContact(null, contactId);
      }
    }, true);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

if (window.trosaDesktop?.isDesktop) {
  window.matchMedia('(min-width: 1100px)').addEventListener('change', function(event) {
    var reader = document.querySelector('#customerEditModal.desktop-customer-reader.show');
    if (!reader) return;
    reader.setAttribute('aria-modal', String(!event.matches));
    syncModalInert();
  });
}
