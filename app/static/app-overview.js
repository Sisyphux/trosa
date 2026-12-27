// @ts-check
// ========== OVERVIEW（全新设计：周报为主体 + 可展开客户表）==========
/**
 * @typedef {{
 *   colors: Record<string, string>,
 *   labels: Record<string, string>,
 *   _custOpen: boolean,
 *   _allCusts: any[],
 *   _weeklyLoadToken: number,
 *   _detailToken: number,
 *   _detailController: AbortController | null,
 *   _weekData: Record<string, any>,
 *   _status: Record<string, string>,
 *   _usersLoaded: boolean,
 *   _lit: string
 * }} OverviewState
 */
/** @type {OverviewState} */
var OV = {
  colors: { hamid: '#8B9DAF', amy: '#C4877A', kelley: '#8BA88A' },
  labels: { hamid: 'Hamid', amy: 'Amy', kelley: 'Kelley' },
  _custOpen: false,
  _allCusts: [],
  _weeklyLoadToken: 0,
  _detailToken: 0,
  _detailController: null,
  _weekData: {},
  _status: {},
  _usersLoaded: false,
  _lit: ''
};

function getWeekStart(offset) {
  var d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + offset * 7);
  var day = d.getDay();
  d.setDate(d.getDate() - day + (day === 0 ? -6 : 1));
  return localDateString(d);
}

function formatWeekLabel(ws) {
  var parts = String(ws).split('-');
  var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12);
  var e = new Date(d);
  e.setDate(e.getDate() + 6);
  return (d.getMonth() + 1) + '月' + d.getDate() + '日—' + (e.getMonth() + 1) + '月' + e.getDate() + '日';
}

function weeklyMemberIds() {
  return Object.keys(OV.labels);
}

function defaultWeeklyMember() {
  var memberIds = weeklyMemberIds();
  // currentUser is the signed-in user object; the board is keyed by its id.
  var me = typeof currentUser !== 'undefined' && currentUser
    ? (typeof currentUser === 'object' ? currentUser.id : currentUser) : '';
  if (me && OV.labels[me]) return me;
  return memberIds[0] || '';
}

function weeklyLocalCacheKey(uid, weekStart) {
  return 'tradeos.weekly-summary.v5:' + weekStart + ':' + uid;
}

function readWeeklyLocalCache(uid, weekStart) {
  try {
    var raw = localStorage.getItem(weeklyLocalCacheKey(uid, weekStart));
    if (!raw) return null;
    var cached = JSON.parse(raw);
    return cached && cached.data ? cached.data : null;
  } catch (e) {
    return null;
  }
}

function writeWeeklyLocalCache(uid, weekStart, data) {
  try { localStorage.setItem(weeklyLocalCacheKey(uid, weekStart), JSON.stringify({ savedAt: Date.now(), data: data })); } catch (e) {}
}

function weeklyCustomerText(customer, field) {
  return customer && customer[field] || '';
}

// ---- Week data: every member loads in parallel and stays in memory per week,
// so switching weeks or members never blanks the screen or refetches.
function weeklyWeekBucket(ws) {
  return OV._weekData[ws] || (OV._weekData[ws] = {});
}

function weeklyCurrentData(uid) {
  var ws = getWeekStart(overviewWeekOffset);
  var bucket = OV._weekData[ws] || {};
  return bucket[uid] || null;
}

function weeklyShortRange(ws) {
  var parts = String(ws).split('-');
  var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12);
  var e = new Date(d);
  e.setDate(e.getDate() + 6);
  return (d.getMonth() + 1) + '/' + d.getDate() + '–' + (e.getMonth() + 1) + '/' + e.getDate();
}

function renderWeekStrip() {
  var root = document.getElementById('overviewWeekStrip');
  if (!root) return;
  var end = Math.min(0, overviewWeekOffset + 1);
  var html = '<button type="button" class="wk-week-nav" onclick="overviewPrevWeek()" aria-label="上一周">' + uiIcon('left') + '</button>';
  for (var o = end - 3; o <= end; o++) {
    var selected = o === overviewWeekOffset;
    var sub = o === 0 ? '本周' : (-o) + ' 周前';
    html += '<button type="button" class="wk-week-cell' + (o === 0 ? ' wk-week-current' : '') + (selected ? ' is-selected' : '') + '"' +
      (selected ? ' aria-current="date"' : '') + ' onclick="overviewGoWeek(' + o + ')"><b>' + weeklyShortRange(getWeekStart(o)) + '</b><span>' + sub + '</span></button>';
  }
  html += '<button type="button" class="wk-week-nav" onclick="overviewNextWeek()" aria-label="下一周"' + (overviewWeekOffset >= 0 ? ' disabled' : '') + '>' + uiIcon('right') + '</button>';
  root.innerHTML = html;
  var label = document.getElementById('overviewDateLabel');
  if (label) label.textContent = formatWeekLabel(getWeekStart(overviewWeekOffset));
}

function weeklyDateLabel(dateStr) {
  var parts = String(dateStr || '').split('-');
  if (parts.length < 3) return '';
  var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12);
  var year = d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + ' ' : '';
  return year + '周' + '日一二三四五六'.charAt(d.getDay()) + ' ' + (d.getMonth() + 1) + '/' + d.getDate();
}

// Sela writes “客户回复了邮件：……” in front of every captured reply. Say who spoke
// once, in a small label, and leave the sentence itself clean.
// The hard facts in a sentence — prices, quantities, sizes, dates, weekdays — are what a
// reader scans for, so set them in bold. Only text outside tags is touched.
var _WK_KEY_RE = new RegExp([
  '(?:US\\$|\\$|¥|€|USD|RMB|EUR)\\s?\\d[\\d,.]*(?:\\s?/\\s?(?:kg|KG|吨|pcs|件|个|张))?',
  '\\d[\\d,.]*\\s?(?:usd|USD|美元|欧元|元|RMB)(?:\\s?/\\s?(?:kg|KG|吨|pcs|件|个|张))?',
  '\\d[\\d,.]*\\s?(?:kg|KG|吨|件|个|pcs|PCS|套|张|箱|柜|ft|FT|mm|MM|cm|CM|%|％)',
  '20\\d{2}年\\d{1,2}月\\d{1,2}日', '\\d{1,2}月\\d{1,2}日', '(?:下)?周[一二三四五六日]'
].join('|'), 'g');

function weeklyEmphasizeFacts(html) {
  return String(html).split(/(<[^>]+>)/).map(function(part) {
    if (part.charAt(0) === '<') return part;
    return part.replace(_WK_KEY_RE, '<b class="wk-key">$&</b>');
  }).join('');
}

// Hide internal delimiters only in weekly displays. Keep the
// enclosed text and leave API data, caches and ordinary communication views raw.
function weeklyDisplayText(source) {
  return String(source || '')
    .replace(/【客户背调(?:[ \t]+\d{4}-\d{2}-\d{2})?】|【\/客户背调】/g, '')
    .replace(/\[ticket:\d+\]/g, '');
}

// Profiles are plain reading text (including native title tooltips), unlike
// communication bodies which retain highlights. Reuse the safe rich-text parser.
function weeklyProfileText(source) {
  return richPlainText(weeklyDisplayText(source).replace(/<br\s*\/?\s*>|&lt;br\s*\/?\s*&gt;/gi, '\n'));
}

function weeklyTextLines(source) {
  return weeklyDisplayText(source).split(/\n+/).map(function(line) { return line.trim(); }).filter(Boolean).map(function(line) {
    var m = line.match(/^客户回复了邮件[:：]\s*/);
    var body = m ? line.slice(m[0].length) : line;
    return '<p>' + (m ? '<span class="wk-from">客户来信</span>' : '') + weeklyEmphasizeFacts(renderRichText(body)) + '</p>';
  }).join('');
}

// Business facts that let someone who has never met this customer place them:
// what they do, where they are, a website to check, how they were found.
function weeklyCustomerFacts(r) {
  var facts = [];
  var add = function(label, value) { facts.push('<div><dt>' + label + '</dt><dd>' + value + '</dd></div>'); };
  var site = String(r.customer_website || '').trim();
  if (site) {
    var url = /^https?:\/\//i.test(site) ? site : 'https://' + site;
    var host = url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '');
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) add('官网', '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(host) + '</a>');
  }
  var source = [customerSourceLabel(r.customer_source), String(r.customer_source_detail || '').trim()].filter(Boolean).join(' · ');
  if (source) add('来源', escapeHtml(source));
  if (r.customer_company_size) add('规模', escapeHtml(r.customer_company_size));
  if (r.customer_annual_revenue) add('年营收', escapeHtml(r.customer_annual_revenue));
  return facts.length ? '<dl class="wk-spec">' + facts.join('') + '</dl>' : '';
}

// One customer's communication this week: who they are, what was said, and the next step only when one was written.
function weeklyRecordHtml(r, uid) {
  var nm = r.customer_company || r.customer_name || '客户', canOpen = !!r.customer_id;
  var industry = r.customer_industry_zh || r.customer_industry;
  var meta = [r.customer_name && r.customer_name !== nm ? r.customer_name : '', r.customer_country, industry].filter(Boolean).join(' · ');
  var title = canOpen
    ? '<button type="button" class="wk-record-name" onclick="overviewShowCustDetail(' + Number(r.customer_id) + ',\'' + escapeHtml(uid) + '\')">' + escapeHtml(nm) + '</button>'
    : '<span class="wk-record-name">' + escapeHtml(nm) + '</span>';
  return '<article class="wk-record"><header><h3>' + title + '</h3><time datetime="' + escapeHtml(r.date || '') + '">' + escapeHtml(weeklyDateLabel(r.date)) + '</time></header>' +
    (meta ? '<p class="wk-record-meta">' + escapeHtml(meta) + '</p>' : '') +
    (r.customer_profile ? '<p class="wk-record-profile"' + (r.customer_profile_zh ? ' title="原文：' + escapeHtml(weeklyProfileText(r.customer_profile)) + '"' : '') + '>' + escapeHtml(weeklyProfileText(r.customer_profile_zh || r.customer_profile)) + '</p>' : '') +
    weeklyCustomerFacts(r) +
    '<div class="wk-record-text">' + weeklyTextLines(weeklyCustomerText(r, 'actual_work')) + '</div>' +
    '<button type="button" class="wk-record-more" hidden onclick="toggleWeeklyRecord(this)" aria-expanded="false" aria-label="展开" data-tip="展开">' + rowGlyph('down', '展开') + '</button>' +
    (r.next_step ? '<p class="wk-record-next"><span>下一步</span>' + renderRichText(weeklyDisplayText(r.next_step)) + '</p>' : '') + '</article>';
}

function toggleWeeklyRecord(button) {
  var text = button.parentNode.querySelector('.wk-record-text');
  var open = text.classList.toggle('is-open');
  var label = open ? '收起' : '展开';
  button.setAttribute('aria-expanded', String(open));
  button.setAttribute('aria-label', label);
  button.dataset.tip = label;
  button.innerHTML = rowGlyph(open ? 'up' : 'down', label);
  if (button === _handTipOwner) showHandTip(button);
}

// Long entries are clamped; only those that really overflow get the 展开 button.
function markClampedWeeklyRecords() {
  Array.from(document.querySelectorAll('#weeklyMemberContent .wk-record-text')).forEach(function(text) {
    var button = text.parentNode.querySelector('.wk-record-more');
    if (button && !text.classList.contains('is-open')) button.hidden = text.scrollHeight <= text.clientHeight + 1;
  });
}

function weeklyBodyHtml(uid, data, status) {
  if (!data) {
    if (status === 'error') return '<div class="wk-error" role="alert"><strong>这位成员的周报加载失败</strong><p>不是这周没有沟通，只是这次没读到。</p><button type="button" onclick="retryWeeklyMember(\'' + escapeHtml(uid) + '\')">重试</button></div>';
    return '<div class="wk-state">' + waitHtml('正在读取', 'inline') + '</div>';
  }
  var reps = data.reported_customers || [], html = '';
  if (status === 'error') html += '<div class="wk-error wk-error-inline" role="alert"><span>更新失败，已保留最近一次内容。</span><button type="button" onclick="retryWeeklyMember(\'' + escapeHtml(uid) + '\')">重试</button></div>';
  if (!reps.length) html += '<p class="wk-person-empty">这周没有同步到周报的沟通</p>';
  html += reps.map(function(r) { return weeklyRecordHtml(r, uid); }).join('');
  var pg = data.reported_customer_pagination || {};
  if (pg.has_next) html += '<button class="wk-more" type="button" onclick="loadMoreWeeklyMembers(\'' + escapeHtml(uid) + '\')">显示更多客户</button>';
  return html;
}

// Everyone on one page, one band per person, so the meeting reads top to bottom
// and nobody has to be “switched to”.
function renderWeeklyBoard() {
  var host = document.getElementById('ovReports');
  if (!host) return;
  if (!host.querySelector('#weeklyMemberContent')) {
    host.innerHTML = '<div class="wk-board" id="weeklyMemberContent"></div>';
  }
  if (!OV.labels[OV._lit]) OV._lit = weeklyMemberIds()[0] || '';
  document.getElementById('weeklyMemberContent').innerHTML = weeklyMemberIds().map(function(uid) {
    var status = OV._status[uid], data = weeklyCurrentData(uid), lit = uid === OV._lit;
    return '<section class="wk-person' + (lit ? ' is-lit' : '') + (status === 'loading' && data ? ' is-loading' : '') + '" data-weekly-member="' + escapeHtml(uid) + '" onclick="setWeeklyLit(\'' + escapeHtml(uid) + '\')"><h2 class="wk-person-name">' + weeklyNameHtml(uid, lit) + '</h2>' +
      '<div class="wk-person-body">' + weeklyBodyHtml(uid, data, status) + '</div></section>';
  }).join('');
  markClampedWeeklyRecords();
}

// One person is “speaking”: their band stays in full ink and their name gets the
// page's single hand-drawn stroke; the others step back to grey. No state, just focus.
function weeklyNameHtml(uid, lit) {
  var name = escapeHtml(OV.labels[uid]);
  return lit ? handUnderlined(name) : name;
}

function setWeeklyLit(uid) {
  if (!OV.labels[uid] || uid === OV._lit) return;
  OV._lit = uid;
  Array.from(document.querySelectorAll('#weeklyMemberContent .wk-person')).forEach(function(section) {
    var id = section.getAttribute('data-weekly-member'), lit = id === uid;
    section.classList.toggle('is-lit', lit);
    section.querySelector('.wk-person-name').innerHTML = weeklyNameHtml(id, lit);
  });
  var target = document.querySelector('#weeklyMemberContent .wk-person.is-lit');
  if (target && target.scrollIntoView) target.scrollIntoView({ block: 'nearest', behavior: shouldAnimateLists() ? 'smooth' : 'auto' });
}

function stepWeeklyLit(step) {
  var ids = weeklyMemberIds();
  if (!ids.length) return;
  var i = Math.max(0, ids.indexOf(OV._lit)) + step;
  setWeeklyLit(ids[Math.min(ids.length - 1, Math.max(0, i))]);
}

async function loadWeeklyMember(uid, ws, loadToken, options) {
  options = options || {};
  var bucket = weeklyWeekBucket(ws);
  var showing = function() { return ws === getWeekStart(overviewWeekOffset) && loadToken === OV._weeklyLoadToken; };
  try {
    var data = await api('/api/weekly-summary/' + encodeURIComponent(uid) + '?week_start=' + encodeURIComponent(ws) + '&limit=30&offset=0');
    if (!data || data.error) throw new Error('weekly');
    writeWeeklyLocalCache(uid, ws, data);
    bucket[uid] = data;
    if (showing()) { OV._status[uid] = ''; renderWeeklyBoard(); }
    if (showing()) { loadRemainingWeeklyMembers(uid, ws, loadToken); refreshWeeklyTranslations(uid, ws, loadToken, 0); }
  } catch (e) {
    if (!showing()) return;
    OV._status[uid] = 'error';
    renderWeeklyBoard();
  }
}

function retryWeeklyMember(uid) {
  var ws = getWeekStart(overviewWeekOffset);
  OV._status[uid] = 'loading';
  renderWeeklyBoard();
  loadWeeklyMember(uid, ws, OV._weeklyLoadToken);
}

// Profiles written in English are translated in the background on the server.
// Read again a few seconds later, and only copy the Chinese readings across.
function weeklyHasUntranslated(data) {
  if (!data || !data.translation_pending) return false;
  var need = function(text) { return /[A-Za-z]{3}/.test(text || '') && !/[\u4e00-\u9fff]/.test(text || ''); };
  return ((data && data.reported_customers) || []).some(function(r) {
    return (need(r.customer_profile) && !r.customer_profile_zh) || (need(r.customer_industry) && !r.customer_industry_zh);
  });
}

function refreshWeeklyTranslations(uid, ws, loadToken, tries) {
  var cur = weeklyWeekBucket(ws)[uid];
  if (tries >= 3 || !weeklyHasUntranslated(cur)) return;
  setTimeout(async function() {
    if (loadToken !== OV._weeklyLoadToken || ws !== getWeekStart(overviewWeekOffset)) return;
    try {
      var fresh = await api('/api/weekly-summary/' + encodeURIComponent(uid) + '?week_start=' + encodeURIComponent(ws) + '&limit=30&offset=0');
      var now = weeklyWeekBucket(ws)[uid];
      if (!fresh || !now || loadToken !== OV._weeklyLoadToken) return;
      var byId = {};
      (fresh.reported_customers || []).forEach(function(r) { byId[r.customer_id] = r; });
      (now.reported_customers || []).forEach(function(r) {
        var f = byId[r.customer_id];
        if (f) { r.customer_profile_zh = f.customer_profile_zh; r.customer_industry_zh = f.customer_industry_zh; }
      });
      now.translation_pending = fresh.translation_pending;
      writeWeeklyLocalCache(uid, ws, now);
      renderWeeklyBoard();
    } catch (e) { /* the original text stays; nothing to report */ }
    refreshWeeklyTranslations(uid, ws, loadToken, tries + 1);
  }, 5000);
}

async function loadRemainingWeeklyMembers(uid, ws, loadToken) {
  // 周报应完整显示：首屏渲染后自动接着取完剩余客户；失败时保留“显示更多客户”按钮兜底。
  for (var i = 0; i < 50; i++) {
    var cur = weeklyWeekBucket(ws)[uid];
    if (loadToken !== OV._weeklyLoadToken || !cur || !cur.reported_customer_pagination || !cur.reported_customer_pagination.has_next) return;
    var before = (cur.reported_customers || []).length;
    if (!(await loadMoreWeeklyMembers(uid, true))) return;
    var after = weeklyWeekBucket(ws)[uid];
    if (!after || (after.reported_customers || []).length <= before) return;
  }
}

async function loadMoreWeeklyMembers(uid, silent) {
  var ws = getWeekStart(overviewWeekOffset);
  var current = weeklyWeekBucket(ws)[uid];
  if (!current || !current.reported_customer_pagination || !current.reported_customer_pagination.has_next) return false;
  var offset = (current.reported_customers || []).length;
  try {
    var next = await api('/api/weekly-summary/' + encodeURIComponent(uid) + '?week_start=' + encodeURIComponent(ws) + '&limit=30&offset=' + offset);
    if (ws !== getWeekStart(overviewWeekOffset) || !next || weeklyWeekBucket(ws)[uid] !== current) return false;
    current.reported_customers = (current.reported_customers || []).concat(next.reported_customers || []);
    current.reported_customer_count = next.reported_customer_count;
    current.reported_customer_pagination = next.reported_customer_pagination || {};
    current.cache_status = next.cache_status || current.cache_status;
    renderWeeklyBoard();
    return true;
  } catch (e) { if (!silent) showToast('更多周报客户暂时无法加载', 'error'); return false; }
}

// Show the week now: whatever is in memory or localStorage appears at once
// (marked “更新中”), the rest fills in as each member's request returns.
function showWeek() {
  _pageDataLoadedAt = Date.now();
  var loadToken = ++OV._weeklyLoadToken;
  var ws = getWeekStart(overviewWeekOffset);
  var bucket = weeklyWeekBucket(ws);
  renderWeekStrip();
  weeklyMemberIds().forEach(function(uid) {
    if (!bucket[uid]) {
      var cached = readWeeklyLocalCache(uid, ws);
      if (cached) bucket[uid] = cached;
    }
    OV._status[uid] = 'loading';
  });
  renderWeeklyBoard();
  var enterBoard = document.getElementById('weeklyMemberContent');
  if (enterBoard && shouldAnimateLists()) { enterBoard.classList.remove('wk-enter'); void enterBoard.offsetWidth; enterBoard.classList.add('wk-enter'); }
  weeklyMemberIds().forEach(function(uid) { loadWeeklyMember(uid, ws, loadToken); });
  // The previous week is the next likely click; have it ready.
  var prev = getWeekStart(overviewWeekOffset - 1);
  weeklyMemberIds().forEach(function(uid) {
    if (weeklyWeekBucket(prev)[uid]) return;
    api('/api/weekly-summary/' + encodeURIComponent(uid) + '?week_start=' + encodeURIComponent(prev) + '&limit=30&offset=0').then(function(data) {
      if (!data || data.error) return;
      weeklyWeekBucket(prev)[uid] = data;
    }).catch(function() {});
  });
}

async function loadOverview() {
  if (!OV._usersLoaded) {
    try {
      var userData = await api('/api/auth/users');
      var activeUsers = (userData.users || []).filter(function(user) { return user.id; });
      if (activeUsers.length) {
        OV.labels = {};
        OV.colors = {};
        activeUsers.forEach(function(user) {
          OV.labels[user.id] = user.name || user.id;
          OV.colors[user.id] = user.color || '#8B7355';
        });
        OV._usersLoaded = true;
      }
    } catch (error) { /* keep the three-member fallback when auth is unavailable */ }
  }
  showWeek();
}

document.addEventListener('keydown', function(event) {
  if (typeof currentPage === 'undefined' || currentPage !== 'overview') return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (document.getElementById('ovDetailModal')) return;
  var tag = event.target && event.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (event.key === 'ArrowLeft') { event.preventDefault(); overviewPrevWeek(); }
  else if (event.key === 'ArrowRight') { event.preventDefault(); overviewNextWeek(); }
  else if (event.key === 't' || event.key === 'T') { overviewGoWeek(0); }
  else if (event.key === 'ArrowDown' || event.key === 'j') { event.preventDefault(); stepWeeklyLit(1); }
  else if (event.key === 'ArrowUp' || event.key === 'k') { event.preventDefault(); stepWeeklyLit(-1); }
});

function showOverviewCustomerLoading(owner) {
  var existing = document.getElementById('ovDetailModal');
  if (existing) existing.remove();
  var div = document.createElement('div');
  div.innerHTML = '<div class="modal-overlay show" id="ovDetailModal" role="dialog" aria-modal="true" aria-labelledby="ovDetailTitle" onclick="if(event.target===this)overviewCloseCustDetail()"><div class="modal ov-customer-workspace"><div class="modal-header ov-customer-header"><div><h3 id="ovDetailTitle">正在加载客户详情…</h3><div class="workspace-meta"><span>' + escapeHtml(OV.labels[owner] || owner || '') + '</span></div></div><button type="button" class="modal-close" aria-label="返回本周工作" onclick="event.preventDefault();event.stopPropagation();overviewCloseCustDetail()">' + uiIcon('close') + '</button></div><div class="modal-body ov-customer-body"><div class="ov-customer-loading">' + waitHtml('正在读取本周进展和最近沟通…', 'block') + '</div></div></div></div>';
  document.body.appendChild(div.firstElementChild);
  var close = document.getElementById('ovDetailModal').querySelector('.modal-close');
  if (close) close.focus({preventScroll:true});
}

function showOverviewCustomerError(message, custId, owner, timelinePage) {
  var modal = document.getElementById('ovDetailModal');
  if (!modal) return;
  var body = modal.querySelector('.ov-customer-body');
  if (!body) return;
  setHtmlIfChanged(body, '<div class="ov-customer-loading ov-customer-loading-error" role="alert"><strong>客户详情加载失败</strong><p>' + escapeHtml(message || '请检查连接后重试。') + '</p><button class="btn btn-sm btn-primary" type="button" onclick="overviewShowCustDetail(' + Number(custId) + ',\'' + escapeHtml(owner) + '\',' + Number(timelinePage || 1) + ')">重试</button></div>');
}

// ---- Customer dossier (opened from the weekly board): the same language as the board.
function weeklyDossierMeta(customer) {
  var nm = customer.company || customer.name || '';
  return [customer.name && customer.name !== nm ? customer.name : '', customer.country, customer.industry_zh || customer.industry || customer.field].filter(Boolean).join(' · ');
}

function weeklyDossierHeadHtml(customer) {
  var specs = [];
  var add = function(label, value) { if (value) specs.push('<div><dt>' + label + '</dt><dd>' + value + '</dd></div>'); };
  var site = String(customer.website || '').trim();
  if (site) {
    var url = /^https?:\/\//i.test(site) ? site : 'https://' + site;
    var host = url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '');
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) add('官网', '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(host) + '</a>');
  }
  add('归属', escapeHtml(customer.owner_label || customer.owner || ''));
  add('来源', escapeHtml([customerSourceLabel(customer.source || customer.import_source), String(customer.source_detail || '').trim()].filter(Boolean).join(' · ')));
  add('规模', escapeHtml(customer.company_size || ''));
  add('年营收', escapeHtml(customer.annual_revenue || ''));
  add('角色', escapeHtml(customer.business_role || ''));
  add('阶段', escapeHtml(customer.business_stage || ''));
  add('最近联系', escapeHtml(customer.last_actual_contact ? formatDate(customer.last_actual_contact) : ''));
  var profile = weeklyProfileText(customer.profile_zh || customer.profile);
  return '<header class="wk-dossier-head"><p class="wk-dossier-kicker">客户详情 · 只读</p><h3 id="ovDetailTitle">' + escapeHtml(customer.company || customer.name || '客户详情') + '</h3>' +
    '<p class="wk-record-meta" data-dossier-meta>' + escapeHtml(weeklyDossierMeta(customer)) + '</p>' +
    (profile ? '<p class="wk-record-profile wk-dossier-profile" data-dossier-profile' + (customer.profile_zh ? ' title="原文：' + escapeHtml(weeklyProfileText(customer.profile)) + '"' : '') + '>' + escapeHtml(profile) + '</p>' : '') +
    (specs.length ? '<dl class="wk-spec">' + specs.join('') + '</dl>' : '') + '</header>';
}

// What is open right now. Only what exists is shown; no “暂无” placeholders.
function weeklyDossierNowHtml(customer, tasks) {
  var items = [];
  if (customer.current_waiting) items.push('<div><dt>当前等待</dt><dd>' + escapeHtml(customer.current_waiting) + '</dd></div>');
  if (customer.next_confirmed_action) items.push('<div><dt>下一步</dt><dd>' + escapeHtml(customer.next_confirmed_action) + '</dd></div>');
  var open = (tasks || []).map(function(t) {
    return escapeHtml(t.title || t.content || '待办') + (t.remind_date ? '<span> · ' + escapeHtml(formatDate(t.remind_date)) + '</span>' : '');
  });
  if (open.length) items.push('<div><dt>待办</dt><dd>' + open.join('<br>') + '</dd></div>');
  return items.length ? '<dl class="wk-dossier-now">' + items.join('') + '</dl>' : '';
}

function weeklyDossierItemHtml(item) {
  var raw = communicationDisplayText(item.result || item.content || '已记录工作', item.activity_type, item.direction);
  var fromReply = /^客户回复了邮件[:：]/.test(String(raw).trim());
  var kind = item.type === 'outreach' ? '开发邮件' : communicationTypeLabel(item.activity_type);
  return '<article class="wk-dossier-item"><time datetime="' + escapeHtml(item.date || '') + '">' + escapeHtml(weeklyDateLabel(item.date)) + '</time><div>' +
    (!fromReply && kind ? '<p class="wk-dossier-kind">' + escapeHtml(kind) + '</p>' : '') +
    '<div class="wk-record-text is-open">' + weeklyTextLines(raw) + '</div>' +
    (item.next_plan ? '<p class="wk-record-next"><span>下一步</span>' + renderRichText(weeklyDisplayText(item.next_plan)) + '</p>' : '') + '</div></article>';
}

// One timeline. This week's records are the first group; they are no longer
// printed a second time under “earlier”.
function weeklyDossierTimelineHtml(c, custId, owner, timelinePage) {
  var key = function(item) { return (item.type || '') + ':' + (item.id == null ? item.date + (item.content || '') : item.id); };
  var week = (c.week_activity || []).slice();
  var weekKeys = {};
  week.forEach(function(item) { weekKeys[key(item)] = true; });
  var earlier = (c.recent_timeline || []).filter(function(item) { return !weekKeys[key(item)]; });
  var pagination = c.timeline_pagination || {};
  var html = '';
  if (week.length) html += '<section class="wk-dossier-group"><h4>本周</h4>' + week.map(weeklyDossierItemHtml).join('') + '</section>';
  if (earlier.length) html += '<section class="wk-dossier-group"><h4>更早</h4>' + earlier.map(weeklyDossierItemHtml).join('') +
    (pagination.has_next ? '<button class="wk-more" type="button" onclick="overviewShowCustDetail(' + Number(custId) + ',\'' + escapeHtml(owner) + '\',' + (timelinePage + 1) + ')">查看更早记录</button>' : '') + '</section>';
  if (!html) html = '<p class="wk-person-empty">还没有可展示的沟通记录</p>';
  return '<div class="wk-dossier-timeline">' + html + '</div>';
}

async function overviewShowCustDetail(custId, owner, timelinePage) {
  custId = Number(custId);
  timelinePage = Math.max(1, Number(timelinePage) || 1);
  if (!custId || !owner) {
    showToast('无法识别该客户', 'warning');
    return;
  }
  var detailToken = ++OV._detailToken;
  if (OV._detailController) OV._detailController.abort();
  OV._detailController = typeof AbortController === 'function' ? new AbortController() : null;
  showOverviewCustomerLoading(owner);
  // Weekly reports already carry the owner and customer ID. Loading details
  // directly keeps the card usable even when the overview customer index is
  // incomplete or has not refreshed yet.
  var c;
  try {
    c = await api('/api/overview/customers/' + encodeURIComponent(owner) + '/' + Number(custId) + '?week_start=' + encodeURIComponent(getWeekStart(overviewWeekOffset)) + '&timeline_page=' + timelinePage, {
      signal: OV._detailController ? OV._detailController.signal : undefined,
      silentError: true
    });
  } catch (e) {
    if (detailToken === OV._detailToken) showOverviewCustomerError('请检查连接后重试。', custId, owner, timelinePage);
    return;
  }
  if (detailToken !== OV._detailToken) return;
  
  var customer = c.customer || {};
  var h = '<div class="modal-overlay show" id="ovDetailModal" role="dialog" aria-modal="true" aria-labelledby="ovDetailTitle" onclick="if(event.target===this)overviewCloseCustDetail()"><div class="modal ov-customer-workspace wk-dossier">' +
    '<button type="button" class="modal-close" aria-label="返回本周工作" onclick="event.preventDefault();event.stopPropagation();overviewCloseCustDetail()">' + uiIcon('close') + '</button>' +
    '<div class="modal-body wk-dossier-body">' + weeklyDossierHeadHtml(customer) + weeklyDossierNowHtml(customer, c.open_tasks) + weeklyDossierTimelineHtml(c, custId, owner, timelinePage) + '</div></div></div>';

  var div = document.createElement('div');
  div.innerHTML = h;
  // showOverviewCustomerLoading() already put a placeholder with the same id in
  // the body. Swap its inner modal in place: removing and re-appending the
  // overlay would replay the entrance and flicker the whole dialog.
  var placeholder = document.getElementById('ovDetailModal');
  if (placeholder) {
    var oldModal = placeholder.querySelector(':scope > .modal');
    var fresh = div.firstElementChild;
    var freshModal = fresh && fresh.querySelector(':scope > .modal');
    if (oldModal && freshModal) {
      placeholder.className = fresh.className;
      oldModal.className = freshModal.className;
      oldModal.innerHTML = freshModal.innerHTML;
      playContentReveal(oldModal.querySelector('.wk-dossier-body') || oldModal);
      var swappedClose = oldModal.querySelector('.modal-close');
      if (swappedClose) swappedClose.focus({preventScroll:true});
    } else {
      placeholder.remove();
      document.body.appendChild(fresh);
      document.getElementById('ovDetailModal').querySelector('.modal-close').focus({preventScroll:true});
    }
  } else {
    document.body.appendChild(div.firstElementChild);
    document.getElementById('ovDetailModal').querySelector('.modal-close').focus({preventScroll:true});
  }
  if (customer.translation_pending) refreshDossierTranslation(custId, owner, timelinePage, detailToken, 0);
}

// The Chinese reading of an English profile arrives a few seconds later; patch just those lines.
function refreshDossierTranslation(custId, owner, timelinePage, detailToken, tries) {
  if (tries >= 2) return;
  setTimeout(async function() {
    if (detailToken !== OV._detailToken) return;
    try {
      var fresh = await api('/api/overview/customers/' + encodeURIComponent(owner) + '/' + Number(custId) + '?week_start=' + encodeURIComponent(getWeekStart(overviewWeekOffset)) + '&timeline_page=' + timelinePage, { silentError: true });
      if (detailToken !== OV._detailToken || !fresh || !fresh.customer) return;
      var cu = fresh.customer, modal = document.getElementById('ovDetailModal');
      if (!modal) return;
      var meta = modal.querySelector('[data-dossier-meta]'), prof = modal.querySelector('[data-dossier-profile]');
      if (meta) meta.textContent = weeklyDossierMeta(cu);
      if (prof && cu.profile_zh) { prof.textContent = weeklyProfileText(cu.profile_zh); prof.title = '原文：' + weeklyProfileText(cu.profile); }
      if (!cu.translation_pending) return;
    } catch (e) { return; }
    refreshDossierTranslation(custId, owner, timelinePage, detailToken, tries + 1);
  }, 5000);
}

function overviewCloseCustDetail() {
  OV._detailToken++;
  if (OV._detailController) { OV._detailController.abort(); OV._detailController = null; }
  var modal = document.getElementById('ovDetailModal');
  if (!modal) return;
  modal.classList.remove('show');
  syncModalBodyLock();
  var finish = function() {
    if (modal.isConnected) modal.remove();
    syncModalBodyLock();
  };
  if (_motionReduced || isMotionLite()) { finish(); return; }
  modal.classList.add('is-closing');
  setTimeout(finish, 170);
}

function overviewGoWeek(offset) { overviewWeekOffset = Math.min(0, offset); showWeek(); }
function overviewPrevWeek() { overviewGoWeek(overviewWeekOffset - 1); }
function overviewNextWeek() { if (overviewWeekOffset < 0) overviewGoWeek(overviewWeekOffset + 1); }

