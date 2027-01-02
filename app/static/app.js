// @ts-check
// ========== 客户跟进提醒系统 - 应用逻辑 ==========
if (window.trosaDesktop?.isDesktop) {
  document.documentElement.dataset.desktop = window.trosaDesktop.platform || 'desktop';
  ['desktop', 'desktop-customers', 'desktop-inbox', 'desktop-secondary', 'desktop-today'].forEach(function(name) {
    var style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = '/' + name + '.css' + new URL(document.currentScript.getAttribute('src'), document.baseURI).search;
    document.head.appendChild(style);
  });
}
// ========== Utility ==========
/** @param {any} str @returns {string} */
function escapeHtml(str) {
  if (!str) return '';
  // 历史备注可能带有旗帜、星级等 Emoji。仅在显示层移除，数据库原文保持不变。
  return String(str).replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D]/gu, '').replace(/[&<>"']/g, function(m) {
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":"&#39;"}[m];
  });
}

// 富文本渲染：仅允许高亮 mark 与换行 br，其他标签全部转义。
// 用于沟通记录 content / result / next_plan 与周报正文的展示。
// 输入是数据库里原始的 HTML 字符串（可能含 <mark>），输出是可直接 innerHTML 的安全字符串。
var _RICH_TEXT_ALLOWED_COLORS = { yellow: 1, green: 1, pink: 1 };
/** @param {any} str @returns {string} */
function renderRichText(str) {
  if (!str) return '';
  var s = String(str);
  // 第一步：先移除 Emoji（与 escapeHtml 一致）
  s = s.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D]/gu, '');
  // 第二步：用占位符把合法的 <mark ...>、</mark> 暂存
  var marks = [];
  s = s.replace(/<mark\b[^>]*>/gi, function(m) {
    var colorMatch = /class=["']\s*hl-(yellow|green|pink)\s*["']/i.exec(m);
    var color = colorMatch ? colorMatch[1].toLowerCase() : 'yellow';
    if (!_RICH_TEXT_ALLOWED_COLORS[color]) color = 'yellow';
    marks.push('<mark class="hl-' + color + '">');
    return '\u0000MARK_OPEN_' + (marks.length - 1) + '\u0000';
  });
  s = s.replace(/<\/mark\s*>/gi, function() {
    return '\u0000MARK_CLOSE\u0000';
  });
  s = s.replace(/<br\s*\/?\s*>/gi, '\u0000RICH_BR\u0000');
  // 第三步：转义剩余 HTML（不转义 &：输入已是浏览器转义后的 entity，再转义会双重）
  s = s.replace(/[<>"']/g, function(m) {
    return { '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
  });
  // 第四步：还原占位符为合法 mark 标签
  s = s.replace(/\u0000MARK_OPEN_(\d+)\u0000/g, function(_, i) { return marks[+i]; });
  s = s.replace(/\u0000MARK_CLOSE\u0000/g, '</mark>');
  s = s.replace(/\u0000RICH_BR\u0000/g, '<br>');
  // 第五步：把被错误转义的 &lt;mark&gt; 也清理掉（旧数据可能存过 HTML）
  s = s.replace(/&lt;mark\b[^&]*?&gt;/gi, '').replace(/&lt;\/mark&gt;/gi, '');
  s = s.replace(/&lt;br\s*\/?\s*&gt;/gi, '<br>');
  return s;
}

// 把 textarea 文本转成可存 HTML（保留换行，不做任何高亮）
/** @param {any} str @returns {string} */
function plainTextToHtml(str) {
  if (!str) return '';
  return escapeHtml(str).replace(/\n/g, '<br>');
}

function richTextPlain(el) {
  return el ? (el.innerText || el.textContent || '').trim() : '';
}

function richTextHtml(el) {
  if (!el) return '';
  // Preview controls are presentation only. Keep the original token when saving highlights.
  if (el.querySelector('.capture-reference')) {
    el = el.cloneNode(true);
    el.querySelectorAll('.capture-reference').forEach(function(button) {
      button.replaceWith('[截图：客户文件 #' + button.dataset.file + ']');
    });
  }
  // contenteditable 在不同浏览器中会用 div/p 包裹换行；存储层只需要 br 与 mark。
  return el.innerHTML.replace(/<(?:div|p)\b[^>]*>/gi, '<br>').replace(/<\/(?:div|p)>/gi, '').trim();
}

function setRichText(el, value, isHtml) {
  if (!el) return;
  el.innerHTML = isHtml ? renderRichText(value || '') : plainTextToHtml(value || '');
}

// tier: 默认 16px 档（只有线）；'md' = 20px 档；'id' = 24px 档，带浅灰片，只给身份位置用。
/** @param {string} name @param {string} [tier] @returns {string} */
function uiIcon(name, tier) {
  return '<span class="ui-icon ui-icon-' + name + (tier ? ' ui-icon-' + tier : '') + '" aria-hidden="true"></span>';
}

// ---- 统一等待组件：「一笔」写字 ------------------------------------------------
// 三档：inline（按钮、状态条旁）、block（分区、列表、弹窗内）、page（打开客户这类整页）。
// 超过 300ms 才出现（CSS animation-delay，不靠定时器）；文案由调用方给，保持具体说法。
var _WAIT_PEN = '<svg class="wait-pen" viewBox="0 0 24 24" aria-hidden="true"><path pathLength="100" d="M3 13c3-5 5 5 8 0s5 5 8 0"/></svg>';
var _WAIT_PAPER = '<svg class="wait-paper" viewBox="0 0 38 46" aria-hidden="true"><path d="M4 3.5c10-.8 20-.8 30 0 .7 13 .7 26 0 39-10 .7-20 .7-30 0-.7-13-.7-26 0-39z"/>' +
  '<path class="ln ln1" pathLength="100" d="M10 14c3-2 6 2 9 0s6 2 9 0"/><path class="ln ln2" pathLength="100" d="M10 22c3-2 6 2 9 0s6 2 9 0"/>' +
  '<path class="ln ln3" pathLength="100" d="M10 30c3-2 6 2 9 0"/></svg>';
var _WAIT_PAGE = '<svg class="wait-page-art" viewBox="160 36 200 206" aria-hidden="true">' +
  '<path class="pt" d="M170 52c40-3 100-3 140 0 3 50 3 120 0 175-40 4-100 4-140 0-3-55-3-125 0-175z"/>' +
  '<g class="doc"><path class="sheet" pathLength="100" d="M170 52c40-3 100-3 140 0 3 50 3 120 0 175-40 4-100 4-140 0-3-55-3-125 0-175z"/>' +
  '<path class="line l1" pathLength="100" d="M192 98c8-5 16 5 24 0s16 5 24 0 16 5 24 0 16 5 24 0"/>' +
  '<path class="line l2" pathLength="100" d="M192 128c8-5 16 5 24 0s16 5 24 0 16 5 24 0"/>' +
  '<path class="line l3" pathLength="100" d="M192 158c8-5 16 5 24 0s16 5 24 0"/></g>' +
  '<g class="quill"><path class="leaf" d="M0 0c7-1 15-7 24-14 7-5 15-4 15 2 0 9-11 17-24 17-6 0-10-2-15-5z"/><path class="shaft" d="M1 -1L34 -13"/></g></svg>';

// ---- 动作回应与点睛（三期）：一笔下划线 / 划掉 / 墨迹 ---------------------------
// 都是被画出来一次、之后静止（墨迹淡去）；减少动态时下划线与划掉直接是终态，墨迹不出现。
var _HAND_UL = '<svg class="hand-ul" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path pathLength="100" d="M1 5c16-3 33-2 50-1s33 1 48-2"/></svg>';
var _HAND_STRIKE = '<svg class="hand-strike" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path pathLength="100" d="M1 4.6c18-1.6 36-.6 52-1.2S84 3 99 2.6"/></svg>';

// 文字下面一笔：用于页面里“此刻该做的事”。返回包好的 HTML。
function handUnderlined(html) {
  return '<span class="hand-under">' + html + _HAND_UL + '</span>';
}

// 新记录被写进时间线：行下方描一道墨迹再淡去（不依赖定时器之外的状态）。
function inkUnderNode(node) {
  if (!node || !node.appendChild || !shouldAnimateLists()) return;
  // 墨迹画在文字块下面（不是行的底边：只有一条记录时行会被拉满整列）。
  var host = node.querySelector(':scope > .cw-rmain') || node;
  if (host.querySelector(':scope > .hand-ink')) return;
  var inlinePosition = host.style.position;
  if (window.getComputedStyle(host).position === 'static') host.style.position = 'relative';
  var ink = document.createElement('span');
  ink.className = 'hand-ink';
  ink.setAttribute('aria-hidden', 'true');
  ink.innerHTML = _HAND_UL;
  host.appendChild(ink);
  window.setTimeout(function() {
    if (ink.parentNode) ink.parentNode.removeChild(ink);
    host.style.position = inlinePosition;
  }, 2000);
}

// 标记完成：一笔划掉。返回撤回函数（保存失败时调用，不留下假的“已完成”）。
function strikeThrough(el) {
  if (!el || !el.appendChild || el.querySelector(':scope > .hand-strike')) return function() {};
  el.classList.add('hand-struck');
  var holder = document.createElement('span');
  holder.innerHTML = _HAND_STRIKE;
  var mark = holder.firstChild;
  el.appendChild(mark);
  return function undoStrike() {
    el.classList.remove('hand-struck');
    if (mark.parentNode) mark.parentNode.removeChild(mark);
  };
}

// ---- 状态符号：图标 + 数字，悬停显示名称（五期）-----------------------------------
// 同一个状态在全站只用一个符号；名称在 data-tip（悬停 / 聚焦显示）和 aria-label（读屏）。
function statusGlyph(icon, label, text) {
  var art = typeof handIcon === 'function' ? handIcon(icon, { cls: 'hi-st' }) : '';
  if (!art) return escapeHtml(label);
  return '<span class="st st-' + icon + '" data-tip="' + escapeHtml(label) + '" role="img" aria-label="' + escapeHtml(label) + '">' + art +
    (text ? '<b class="st-n tnum">' + escapeHtml(text) + '</b>' : '') + '</span>';
}

// 数字变化：新值被“写上去”（左到右揭开）。第一次赋值与相同值不动。减少动态时只换文字。
function setWritten(el, value) {
  if (!el) return;
  var next = String(value);
  var changed = el.textContent !== next && el.textContent !== '' && el.textContent !== '—';
  el.textContent = next;
  if (!changed || !shouldAnimateLists()) return;
  el.classList.remove('hand-write');
  void el.offsetWidth;
  el.classList.add('hand-write');
  window.setTimeout(function() { el.classList.remove('hand-write'); }, 420);
}

// 悬停（或键盘聚焦）显示名称：自己的提示层，比原生 title 快，样式一致。
// 来源是 data-tip，或图标按钮上的 title / aria-label；原生 title 被接管，避免出现两层。
var _handTipEl = null, _handTipTimer = null, _handTipOwner = null;
function handTipText(el) {
  if (!el || el.nodeType !== 1) return '';
  if (el.dataset && el.dataset.tip) return el.dataset.tip;
  var title = el.getAttribute('title');
  var visible = (el.textContent || '').replace(/\s+/g, '');
  if (title) {
    el.dataset.tip = title;
    el.removeAttribute('title');
    if (!visible && !el.getAttribute('aria-label')) el.setAttribute('aria-label', title);
    return title;
  }
  if (!visible && el.getAttribute('aria-label') && el.matches('button,[role="button"],a,[role="tab"]')) return el.getAttribute('aria-label');
  return '';
}
function hideHandTip() {
  window.clearTimeout(_handTipTimer);
  _handTipTimer = null;
  _handTipOwner = null;
  if (_handTipEl) _handTipEl.classList.remove('is-on');
}
function showHandTip(el) {
  var text = handTipText(el);
  if (!text || !el.isConnected) return;
  if (!_handTipEl) {
    _handTipEl = document.createElement('div');
    _handTipEl.className = 'hand-tip';
    _handTipEl.setAttribute('role', 'tooltip');
    _handTipEl.id = 'handTip';
    document.body.appendChild(_handTipEl);
  }
  _handTipOwner = el;
  _handTipEl.textContent = text;
  _handTipEl.style.left = '0px';
  _handTipEl.style.top = '0px';
  var rect = el.getBoundingClientRect();
  var w = _handTipEl.offsetWidth, h = _handTipEl.offsetHeight;
  var top = rect.bottom + 8;
  if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 8);
  var left = Math.max(8, Math.min(window.innerWidth - w - 8, rect.left + rect.width / 2 - w / 2));
  _handTipEl.style.left = Math.round(left) + 'px';
  _handTipEl.style.top = Math.round(top) + 'px';
  _handTipEl.classList.add('is-on');
}
function initHandTips() {
  if (window.__handTipsReady) return;
  window.__handTipsReady = true;
  var SKIP = 'input,textarea,select,iframe';
  document.addEventListener('mouseover', function(event) {
    var owner = event.target.closest && event.target.closest('[data-tip],[title]');
    if (!owner || owner.matches(SKIP)) { if (_handTipOwner) hideHandTip(); return; }
    if (owner === _handTipOwner) return;
    hideHandTip();
    if (!handTipText(owner)) return;
    _handTipOwner = owner;
    _handTipTimer = window.setTimeout(function() { showHandTip(owner); }, 140);
  }, true);
  document.addEventListener('mouseout', function(event) {
    if (!_handTipOwner) return;
    var to = event.relatedTarget;
    if (!to || !_handTipOwner.contains(to)) hideHandTip();
  }, true);
  document.addEventListener('focusin', function(event) {
    var owner = event.target.closest && event.target.closest('[data-tip],[title]');
    if (!owner || owner.matches(SKIP)) return;
    var keyboard = true;
    try { keyboard = /** @type {Element} */ (event.target).matches(':focus-visible'); } catch (ignore) {}
    if (keyboard && handTipText(owner)) showHandTip(owner);
  });
  document.addEventListener('focusout', hideHandTip);
  document.addEventListener('mousedown', hideHandTip, true);
  document.addEventListener('keydown', function(event) { if (event.key === 'Escape') hideHandTip(); }, true);
  window.addEventListener('scroll', hideHandTip, true);
  window.addEventListener('blur', hideHandTip);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initHandTips);
else initHandTips();
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function() { initZhDateFields(); });
else setTimeout(initZhDateFields, 0);

// ---- 统一空状态：一张纸 + 一句话 ------------------------------------------------
// 文案回答三件事：这里是什么（title）、为什么空（hint 前半）、下一步做什么（hint 后半 / action），
// 不超过两句。action 是调用方已经拼好的按钮 HTML（需自行 escape）。
// 插画第一次出现时描一遍（hi-draw），之后重新渲染都是静止的，避免列表刷新时反复动。
var _emptyDrawn = {};
function emptyIllustration(kind) {
  if (typeof handIllus !== 'function') return '';
  var art = handIllus(kind, { cls: _emptyDrawn[kind] ? '' : 'hi-draw' });
  _emptyDrawn[kind] = true;
  return art;
}
function emptyStateHtml(kind, title, hint, action, opts) {
  opts = opts || {};
  var art = opts.noArt ? '' : emptyIllustration(kind);
  return '<div class="hand-empty' + (opts.compact ? ' is-compact' : '') + '" data-state="empty" data-empty-kind="' + escapeHtml(kind) + '" role="status">' +
    art + '<h3 class="hand-empty-title">' + escapeHtml(title) + '</h3>' +
    (hint && !opts.compact ? '<p>' + escapeHtml(hint) + '</p>' : '') + (action || '') + '</div>';
}

function waitHtml(text, tier) {
  var label = escapeHtml(text || '正在加载…');
  if (tier === 'page') return '<span class="wait wait-in wait-page" role="status">' + _WAIT_PAGE + '<span class="wait-text">' + label + '</span></span>';
  if (tier === 'inline') return '<span class="wait wait-in wait-inline" role="status">' + _WAIT_PEN + '<span class="wait-text">' + label + '</span></span>';
  return '<span class="wait wait-in wait-block" role="status">' + _WAIT_PAPER + '<span class="wait-text">' + label + '</span></span>';
}

// ---- reusable compact menu: a trigger button + a listbox -------------------
// A small, daylight-quiet select replacement for places where a native <select>
// reads as a form artifact. The chosen value is mirrored into a hidden input so
// existing read/write logic keeps working unchanged.
//
// HTML contract:
//   <div class="ui-menu" id="<ID>Menu">
//     <button type="button" class="ui-menu-trigger" id="<ID>Trigger" aria-haspopup="listbox"
//             aria-expanded="false" onclick="uiMenuToggle('<ID>')"
//             onkeydown="uiMenuTriggerKeydown(event, '<ID>')">
//       <span class="ui-menu-icon" id="<ID>TriggerIcon" aria-hidden="true"></span>
//       <span class="ui-menu-value" id="<ID>TriggerValue"></span>
//       <span class="ui-icon ui-icon-down ui-menu-caret" aria-hidden="true"></span>
//     </button>
//     <input type="hidden" id="<ID>" value="...">
//     <div class="ui-menu-list" id="<ID>MenuList" role="listbox" tabindex="-1" hidden
//          onclick="uiMenuListClick(event, '<ID>')"
//          onkeydown="uiMenuListKeydown(event, '<ID>')"></div>
//   </div>
// Register once with uiMenuRegister(id, [{value,label,icon?}]); the first option
// is the fallback when the hidden input is empty.
var _uiMenuRegistry = {};
var _uiMenuDocBound = false;

function uiMenuRegister(id, options, inputId) {
  _uiMenuRegistry[id] = { id: id, inputId: inputId || id, options: options || [], activeIndex: -1 };
  if (!_uiMenuDocBound) {
    _uiMenuDocBound = true;
    document.addEventListener('click', function(e) {
      Object.keys(_uiMenuRegistry).forEach(function(key) {
        var root = document.getElementById(key + 'Menu');
        if (root && e.target instanceof Node && root.contains(e.target)) return;
        if (uiMenuIsOpen(key)) uiMenuClose(key, false);
      });
    });
  }
  uiMenuSync(id);
}

function uiMenuEls(id) {
  var inputId = (_uiMenuRegistry[id] || {}).inputId || id;
  return {
    root: document.getElementById(id + 'Menu'),
    trigger: document.getElementById(id + 'Trigger'),
    icon: document.getElementById(id + 'TriggerIcon'),
    value: document.getElementById(id + 'TriggerValue'),
    input: document.getElementById(inputId),
    list: document.getElementById(id + 'MenuList')
  };
}

function uiMenuOptions(id) { return (_uiMenuRegistry[id] || {}).options || []; }

function uiMenuFindOption(id, value) {
  var options = uiMenuOptions(id);
  for (var i = 0; i < options.length; i++) { if (options[i].value === value) return options[i]; }
  return null;
}

function uiMenuSync(id) {
  if (!_uiMenuRegistry[id]) return;
  var els = uiMenuEls(id);
  if (!els.trigger) return;
  var current = uiMenuFindOption(id, els.input ? els.input.value : '') || uiMenuOptions(id)[0];
  if (current && els.input && els.input.value !== current.value) els.input.value = current.value;
  if (els.value) els.value.textContent = current ? current.label : '';
  if (els.icon) els.icon.innerHTML = current && current.icon ? uiIcon(current.icon) : '';
  uiMenuRenderList(id);
}

function uiMenuRenderList(id) {
  var els = uiMenuEls(id);
  if (!els.list) return;
  var current = els.input ? els.input.value : '';
  els.list.innerHTML = uiMenuOptions(id).map(function(option) {
    var selected = option.value === current;
    return '<div class="ui-menu-item' + (selected ? ' is-selected' : '') + '" role="option" tabindex="-1" data-value="' + escapeHtml(option.value) + '" aria-selected="' + (selected ? 'true' : 'false') + '">' +
      '<span class="ui-menu-item-icon">' + (option.icon ? uiIcon(option.icon) : '') + '</span>' +
      '<span class="ui-menu-item-label">' + escapeHtml(option.label) + '</span>' +
      '<span class="ui-icon ui-icon-check ui-menu-item-check" aria-hidden="true"></span>' +
      '</div>';
  }).join('');
}

function uiMenuIsOpen(id) {
  var els = uiMenuEls(id);
  return !!(els.list && !els.list.hidden);
}

function uiMenuOpen(id) {
  var els = uiMenuEls(id);
  if (!els.list || !els.trigger) return;
  Object.keys(_uiMenuRegistry).forEach(function(key) { if (key !== id && uiMenuIsOpen(key)) uiMenuClose(key, false); });
  if (els.list._dlCloseTimer) { clearTimeout(els.list._dlCloseTimer); els.list._dlCloseTimer = null; }
  els.list.classList.remove('is-closing');
  els.list.hidden = false;
  if (els.root) els.root.classList.add('is-open');
  els.trigger.setAttribute('aria-expanded', 'true');
  var current = els.input ? els.input.value : '';
  var options = uiMenuOptions(id);
  var index = 0;
  for (var i = 0; i < options.length; i++) { if (options[i].value === current) index = i; }
  uiMenuHighlight(id, index, true);
}

function uiMenuClose(id, refocus) {
  var els = uiMenuEls(id);
  var list = els.list;
  var wasOpen = !!(list && !list.hidden);
  if (list) {
    if (list._dlCloseTimer) { clearTimeout(list._dlCloseTimer); list._dlCloseTimer = null; }
    list.hidden = true;
    list.querySelectorAll('.ui-menu-item.is-active').forEach(function(el) { el.classList.remove('is-active'); });
    if (wasOpen && !_motionReduced && !isMotionLite()) {
      list.classList.remove('is-closing');
      void list.offsetWidth;
      list.classList.add('is-closing');
      list._dlCloseTimer = setTimeout(function() {
        list._dlCloseTimer = null;
        list.classList.remove('is-closing');
      }, 160);
    } else {
      list.classList.remove('is-closing');
    }
  }
  if (els.root) els.root.classList.remove('is-open');
  if (els.trigger) {
    els.trigger.setAttribute('aria-expanded', 'false');
    if (refocus) els.trigger.focus();
  }
  if (_uiMenuRegistry[id]) _uiMenuRegistry[id].activeIndex = -1;
}

function uiMenuHighlight(id, index, focus) {
  var els = uiMenuEls(id);
  if (!els.list) return;
  var items = els.list.querySelectorAll('.ui-menu-item');
  if (!items.length) return;
  if (index < 0) index = items.length - 1;
  if (index >= items.length) index = 0;
  if (_uiMenuRegistry[id]) _uiMenuRegistry[id].activeIndex = index;
  items.forEach(function(item, i) { item.classList.toggle('is-active', i === index); });
  var active = items[index];
  if (active && focus !== false && active.focus) active.focus();
  if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
}

function uiMenuSetValue(id, value) {
  var els = uiMenuEls(id);
  if (els.input) els.input.value = value;
  uiMenuSync(id);
}

function uiMenuChoose(id, value) {
  var option = uiMenuFindOption(id, value);
  if (!option) return;
  var els = uiMenuEls(id);
  if (els.input) {
    els.input.value = option.value;
    els.input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  uiMenuSync(id);
  uiMenuClose(id, true);
}

function uiMenuToggle(id) {
  if (uiMenuIsOpen(id)) uiMenuClose(id, true); else uiMenuOpen(id);
}

function uiMenuTriggerKeydown(event, id) {
  var key = event.key;
  if (uiMenuIsOpen(id)) {
    if (key === 'Escape') { event.stopPropagation(); event.preventDefault(); uiMenuClose(id, true); return; }
    if (key === 'Tab') { uiMenuClose(id, false); return; }
  }
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Enter' && key !== ' ') return;
  event.preventDefault();
  uiMenuOpen(id);
  var els = uiMenuEls(id);
  var options = uiMenuOptions(id);
  var current = els.input ? els.input.value : '';
  var index = 0;
  for (var i = 0; i < options.length; i++) { if (options[i].value === current) index = i; }
  if (key === 'ArrowUp') index = index <= 0 ? options.length - 1 : index - 1;
  uiMenuHighlight(id, index, true);
}

function uiMenuListKeydown(event, id) {
  var key = event.key;
  if (key === 'Escape') { event.stopPropagation(); event.preventDefault(); uiMenuClose(id, true); return; }
  if (key === 'Tab') { uiMenuClose(id, false); return; }
  var data = _uiMenuRegistry[id] || {};
  if (key === 'ArrowDown') { event.preventDefault(); uiMenuHighlight(id, (data.activeIndex || 0) + 1, true); return; }
  if (key === 'ArrowUp') { event.preventDefault(); uiMenuHighlight(id, (data.activeIndex || 0) - 1, true); return; }
  if (key === 'Home') { event.preventDefault(); uiMenuHighlight(id, 0, true); return; }
  if (key === 'End') { event.preventDefault(); uiMenuHighlight(id, uiMenuOptions(id).length - 1, true); return; }
  if (key === 'Enter' || key === ' ') {
    event.preventDefault();
    var els = uiMenuEls(id);
    var items = els.list ? els.list.querySelectorAll('.ui-menu-item') : [];
    var active = items[data.activeIndex || 0];
    if (active) uiMenuChoose(id, active.getAttribute('data-value'));
  }
}

function uiMenuListClick(event, id) {
  var item = event.target && event.target.closest ? event.target.closest('.ui-menu-item') : null;
  if (!item || !event.currentTarget.contains(item)) return;
  uiMenuChoose(id, item.getAttribute('data-value'));
}

function applyHoverLabels(root) {
  var scope = root && root.querySelectorAll ? root : document;
  var selector = 'button[aria-label], a[aria-label], [role="button"][aria-label], [role="menuitem"][aria-label], input[aria-label]';
  var controls = [];
  if (scope.matches && scope.matches(selector)) controls.push(scope);
  scope.querySelectorAll(selector).forEach(function(control) { controls.push(control); });
  controls.forEach(function(control) {
    if (control.getAttribute('title')) return;
    var label = (control.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (label) control.setAttribute('title', label);
  });
}

var _ICON_ONLY_ACTIONS = {
  '关闭': ['close', '关闭'], '取消': ['close', '取消'], '删除': ['trash', '删除'],
  '编辑': ['edit', '编辑'], '快速编辑': ['edit', '快速编辑'], '导出邮箱': ['mail', '导出邮箱'],
  '导出全部沟通': ['export', '导出全部沟通'],
  '完整日历': ['calendar', '打开完整日历'],
  '复制链接': ['link', '复制链接'], '使用说明': ['info', '使用说明'], '操作日志': ['list', '操作日志'],
  '诊断': ['settings', '诊断'], '重新加载': ['refresh', '重新加载'],
  '重新检测': ['refresh', '重新检测'], '查看原文': ['open', '查看原文'], '清空': ['trash', '清空'],
  '返回修改': ['left', '返回修改'], '上一页': ['left', '上一页'], '下一页': ['right', '下一页']
};

var _INLINE_ICON_ACTIONS = {
  '打开导航': 'list',
  '关闭导航': 'close',
  '搜索客户': 'search',
  '记录沟通': 'message',
  '添加客户': 'plus',
  '批量记录': 'list',
  '打开完整日历': 'calendar'
};

function applyIconButtons(root) {
  var scope = root && root.querySelectorAll ? root : document;
  scope.querySelectorAll('button:not([data-iconified])').forEach(function(button) {
    // 更多工具菜单已经在 HTML 中提供了同一套图标和文字标签；只在
    // 紧凑侧栏用 CSS 隐藏文字，避免动态 iconify 把菜单变成图标/文字混排。
    if (button.closest && button.closest('.sidebar-tools-menu, .desktop-actions')) return;
    // 客户工作区在渲染时指定图标和操作对象，保留上下文名称。
    if (button.closest && button.closest('.cw-app')) return;
    // So does the customer ledger: 重新加载 / 清除搜索 stay readable words.
    if (button.closest && button.closest('.ld-room')) return;
    // A modal footer keeps 取消 / 返回修改 in words; the header ✕ already closes.
    if (button.closest && button.closest('.modal-footer')) return;
    // Settings actions need visible labels, especially on touch screens.
    if (button.closest && button.closest('#page-settings')) return;
    var accessibleLabel = (button.getAttribute('aria-label') || button.getAttribute('title') || '').trim();
    var inlineIcon = _INLINE_ICON_ACTIONS[accessibleLabel];
    // data-hand 是「一笔」内联图标（悬停会描线），不换成遮罩图标。
    if (inlineIcon && button.querySelector('svg:not([data-hand])')) {
      button.querySelectorAll('svg:not([data-hand])').forEach(function(svg) {
        svg.outerHTML = uiIcon(inlineIcon);
      });
      button.dataset.iconified = 'true';
      return;
    }
    var label = (button.textContent || '').replace(/\s+/g, ' ').trim();
    var iconAction = _ICON_ONLY_ACTIONS[label];
    if (!iconAction) return;
    button.dataset.iconified = 'true';
    button.classList.add('icon-action-button');
    button.setAttribute('aria-label', iconAction[1]);
    button.setAttribute('title', iconAction[1]);
    button.innerHTML = uiIcon(iconAction[0]);
  });
}

function initIconButtons() {
  applyIconButtons(document);
  applyHoverLabels(document);
  // Coalesce DOM work from bursts of insertions (large list rebuilds) into a
  // single frame instead of running selector scans synchronously per mutation.
  var pendingNodes = [];
  var flushScheduled = false;
  function flushIconWork() {
    flushScheduled = false;
    var nodes = pendingNodes;
    pendingNodes = [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!node || !node.isConnected) continue;
      if (node.matches && node.matches('button')) applyIconButtons({ querySelectorAll: function() { return [node]; } });
      if (node.querySelector && node.querySelector('button')) applyIconButtons(node);
      applyHoverLabels(node);
    }
  }
  var observer = new MutationObserver(function(mutations) {
    mutations.forEach(function(mutation) {
      mutation.addedNodes.forEach(function(node) {
        if (node.nodeType !== 1) return;
        pendingNodes.push(node);
      });
    });
    if (pendingNodes.length && !flushScheduled) {
      flushScheduled = true;
      requestAnimationFrame(flushIconWork);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

// ========== Global State ==========
let currentPage = 'dashboard';
let _pageNavigationToken = 0;
let calendarData = {};
let calendarYear, calendarMonth;
let selectedCustomers = new Set();
let selectedNewPool = new Set();
let selectedTodayCustomers = new Set();
let currentUser = null;
let overviewWeekOffset = 0;
var _loginViewToken = 0;
var _loginUsersController = null;
let _batchCompleteTargets = [];
let _batchCompleteMode = ''; // today
let dashboardReminders = [];
let todayScheduleData = {};
let inboxItems = [];
let inboxQuestions = [];
var _inboxQuestionsContractLoaded = false;
let inboxFilter = 'all';
let userPreferences = null;
let customerFilters = {};
var _inboxReplyAnalysis = null;
var _inboxReplyAnalysisTimer = null;
var _inboxReplyAnalysisToken = 0;
var _inboxReplyRawContent = '';

// ========== User Colors ==========
const USER_COLORS = { 'hamid': '#4A90D9', 'amy': '#E8726A', 'kelley': '#5BB881' };
const USER_LABELS = { 'hamid': 'Hamid', 'amy': 'Amy', 'kelley': 'Kelley' };

// ========== Initialization ==========
document.addEventListener('DOMContentLoaded', function() {
  initMotionSystem();
  initMotionDiagnostics();
  initCustomerSectionIndicator();
  initModalOriginTracking();
  initDaylightRoom();
  checkLogin();
  initLiquidGlassPrototype();
  initIconButtons();
  initGlobalPageTools();
  initCustomerFileInput();
});

// ========== Motion System ==========
var _motionReduced = false;
var _interfacePerformanceMode = 'auto';
var _performanceMonitorFrame = null;
var _performanceMonitorState = null;
// auto 模式下的运行时档位：0 完整视觉 · 1 轻量 · 2 性能优先。只有连续多个窗口实测卡顿才升档，持续流畅才降回。
var PERFORMANCE_LEVELS = ['full', 'lite', 'performance'];
var _runtimePerformanceLevel = 0;
var _performanceSlowWindows = 0;
var _performanceCalmWindows = 0;

function isMotionLite() {
  return document.documentElement.classList.contains('motion-lite');
}

function shouldAnimateLists() {
  return !_motionReduced && !isMotionLite();
}

function configuredInterfacePerformanceMode() {
  var mode = userPreferences && userPreferences.interface_performance;
  return ['auto', 'lite', 'performance', 'full'].indexOf(mode) >= 0 ? mode : 'auto';
}

// 完整 / 轻量 / 性能优先 三档。自动模式只由实测卡顿决定，不再看核数或内存。
function effectivePerformanceLevel(mode) {
  if (mode === 'auto') return PERFORMANCE_LEVELS[_runtimePerformanceLevel] || 'full';
  return mode === 'full' || mode === 'lite' ? mode : 'performance';
}

function applyInterfacePerformance(mode) {
  mode = ['auto', 'lite', 'performance', 'full'].indexOf(mode) >= 0 ? mode : 'auto';
  _interfacePerformanceMode = mode;
  var html = document.documentElement;
  // 瑞士式排版本身是平面、无模糊无动画，不需要分档：始终完整视觉，不做卡顿自动降级。
  var swiss = html.getAttribute('data-type') === 'swiss';
  var level = swiss ? 'full' : effectivePerformanceLevel(mode);
  // 轻量：去掉毛玻璃、模糊滤镜和循环动画，保留光、渐变与细线阴影。
  html.classList.toggle('perf-lite', level === 'lite');
  // 性能优先：在轻量基础上关闭光与全部材质，只保留层级和文字。
  var priority = level === 'performance';
  html.classList.toggle('motion-lite', priority);
  html.classList.toggle('performance-priority', priority);
  html.dataset.interfacePerformance = mode;
  html.dataset.effectivePerformance = level;
  if (mode === 'auto' && !swiss) initRuntimePerformanceMonitor();
}

function initMotionSystem() {
  var reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  function syncMotionPreference() {
    _motionReduced = reducedQuery.matches;
    document.documentElement.classList.toggle('motion-reduced', _motionReduced);
  }
  syncMotionPreference();
  if (reducedQuery.addEventListener) reducedQuery.addEventListener('change', syncMotionPreference);
  else reducedQuery.addListener(syncMotionPreference);
  document.documentElement.classList.toggle('supports-view-transitions', !!document.startViewTransition);
  applyInterfacePerformance('auto');
}

// ========== Daylight room ==========
// The light is attention. It rests on the one thing the page wants you to do
// (`.lit-anchor`, e.g. the next step), follows the pointer, and when a record row
// (`.lit-row`) is hovered or keyboard-focused it moves onto that row and the row
// is marked `.is-lit` — inside a `.lit-group--dim` every other row stays dim.
//
// The hierarchy never depends on the light itself: `.is-lit` is plain class
// state, so touch, keyboard, reduced-motion and performance modes still see the
// same lit row. Only the moving pool is skipped there. The pool writes at most
// one pair of custom properties per frame while it is travelling.
function initDaylightRoom() {
  var pagePool = document.querySelector('.daylight-room__pool');
  var pool = pagePool;
  var finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  var REST_X = 0.68;
  var REST_Y = 0.42;
  var currentX = window.innerWidth * REST_X;
  var currentY = window.innerHeight * REST_Y;
  var targetX = currentX;
  var targetY = currentY;
  var frameId = null;
  var shown = false;
  var litRow = null;
  var lastPointerAt = 0;

  // The customer workspace is a full-screen layer above the page room, so it
  // carries its own pool; the light belongs to whichever room is on top.
  function openWorkspace() {
    var workspace = document.getElementById('customerEditModal');
    return workspace && workspace.classList.contains('show') && !workspace.classList.contains('is-closing') ? workspace : null;
  }

  function syncPool() {
    var workspace = openWorkspace();
    var next = (workspace && workspace.querySelector('.cw-pool')) || pagePool;
    if (next === pool) return;
    if (pool) pool.style.opacity = '0';
    pool = next;
    shown = false;
  }

  function roomEnabled() {
    return !!pool && finePointer.matches && !isMotionLite() && !_motionReduced &&
      !document.hidden;
  }

  // Where attention rests when nothing is hovered: the page's own focal element.
  function restPoint() {
    var workspace = openWorkspace();
    var anchor = workspace ? workspace.querySelector('.cw-focus.lit-anchor') : document.querySelector('.page-section.active .lit-anchor');
    if (anchor) {
      var box = anchor.getBoundingClientRect();
      if (box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < window.innerHeight) {
        return { x: box.left + box.width * 0.5, y: box.top + box.height * 0.5 };
      }
    }
    return { x: window.innerWidth * REST_X, y: window.innerHeight * REST_Y };
  }

  function hidePool() {
    shown = false;
    if (pool) pool.style.opacity = '0';
  }

  function step() {
    frameId = null;
    if (!roomEnabled()) { if (shown) hidePool(); return; }
    currentX += (targetX - currentX) * 0.055;
    currentY += (targetY - currentY) * 0.055;
    pool.style.setProperty('--pool-x', currentX.toFixed(1) + 'px');
    pool.style.setProperty('--pool-y', currentY.toFixed(1) + 'px');
    if (Math.abs(targetX - currentX) > 0.4 || Math.abs(targetY - currentY) > 0.4) {
      frameId = requestAnimationFrame(step);
    }
  }

  function moveTo(x, y) {
    targetX = x;
    targetY = y;
    syncPool();
    if (!roomEnabled()) return;
    if (!shown) {
      // First appearance: the light is simply already there, it does not travel.
      currentX = x;
      currentY = y;
      pool.style.setProperty('--pool-x', currentX.toFixed(1) + 'px');
      pool.style.setProperty('--pool-y', currentY.toFixed(1) + 'px');
      shown = true;
      pool.style.opacity = '1';
    }
    if (frameId === null) frameId = requestAnimationFrame(step);
  }

  function moveToRest() {
    var rest = restPoint();
    moveTo(rest.x, rest.y);
  }

  function rowOf(node) {
    return node && node.closest ? node.closest('.lit-row') : null;
  }

  function clearLit(row) {
    if (!litRow || (row && row !== litRow)) return false;
    litRow.classList.remove('is-lit');
    var group = litRow.closest('.lit-group');
    if (group) group.classList.remove('has-lit');
    litRow = null;
    return true;
  }

  function setLit(row) {
    if (litRow === row) return;
    clearLit();
    litRow = row;
    row.classList.add('is-lit');
    var group = row.closest('.lit-group');
    if (group) group.classList.add('has-lit');
    var box = row.getBoundingClientRect();
    moveTo(box.left + box.width * 0.3, box.top + box.height * 0.5);
  }

  function isMousePointer(event) {
    return !event.pointerType || event.pointerType === 'mouse' || event.pointerType === 'pen';
  }

  document.addEventListener('pointermove', function(event) {
    if (!finePointer.matches || !isMousePointer(event)) return;
    lastPointerAt = Date.now();
    if (litRow) return;
    moveTo(event.clientX, event.clientY);
  }, { passive: true });

  document.addEventListener('pointerover', function(event) {
    if (!isMousePointer(event)) return;
    var row = rowOf(event.target);
    if (row) setLit(row);
  });
  document.addEventListener('pointerout', function(event) {
    if (!isMousePointer(event)) return;
    var row = rowOf(event.target);
    if (row && !row.contains(event.relatedTarget) && clearLit(row)) moveToRest();
  });
  // Keyboard focus lights a row exactly as hover does.
  document.addEventListener('focusin', function(event) {
    var row = rowOf(event.target);
    if (row) setLit(row);
  });
  document.addEventListener('focusout', function(event) {
    var row = rowOf(event.target);
    if (row && !row.contains(event.relatedTarget) && clearLit(row)) moveToRest();
  });

  document.addEventListener('mouseleave', function() { if (!litRow) moveToRest(); });
  window.addEventListener('blur', hidePool);
  document.addEventListener('visibilitychange', function() {
    if (document.hidden) {
      hidePool();
      if (frameId !== null) { cancelAnimationFrame(frameId); frameId = null; }
    } else if (!litRow) {
      moveToRest();
    }
  });
  window.addEventListener('resize', function() { if (!litRow && Date.now() - lastPointerAt > 1500) moveToRest(); });

  // Pages call this after they render or become active, so the light settles on
  // the new focal element unless the pointer is actively steering it.
  // `force` is for a change of room (the workspace opening or closing): the
  // light moves to the new room's focal even if the pointer was just moving.
  window.refreshDaylightRest = function(force) {
    if (force) {
      clearLit();
      syncPool();
    } else if (litRow || Date.now() - lastPointerAt < 1500) return;
    moveToRest();
  };
  window.clearDaylightLit = function() { if (clearLit()) moveToRest(); };
  moveToRest();
}

// Sample a representative, off-screen list for less than one second.  Hardware
// hints do not describe old integrated GPUs reliably, so Auto mode also uses
// this local result.  It never reads customer data or sends page contents.
// 运行时监测：只在自动模式下运行。每 3 秒一个窗口，超过 10% 的帧慢于 30ms 记为卡顿窗口。
// 连续 3 个卡顿窗口才降一档；连续 4 个流畅窗口（慢帧低于 3%）才升回一档，避免来回跳。
function initRuntimePerformanceMonitor() {
  if (_performanceMonitorFrame || document.hidden || !currentUser || configuredInterfacePerformanceMode() !== 'auto') return;
  _performanceMonitorState = { startedAt: performance.now(), previousFrame: performance.now(), frames: 0, slowFrames: 0 };
  function reset(now) {
    _performanceMonitorState = { startedAt: now, previousFrame: now, frames: 0, slowFrames: 0 };
  }
  function judgeWindow(state) {
    var ratio = state.slowFrames / state.frames;
    var before = _runtimePerformanceLevel;
    if (ratio > 0.1) {
      _performanceSlowWindows++;
      _performanceCalmWindows = 0;
    } else if (ratio < 0.03) {
      _performanceCalmWindows++;
      _performanceSlowWindows = 0;
    } else {
      _performanceSlowWindows = 0;
      _performanceCalmWindows = 0;
    }
    if (_performanceSlowWindows >= 3 && _runtimePerformanceLevel < PERFORMANCE_LEVELS.length - 1) {
      _runtimePerformanceLevel++;
      _performanceSlowWindows = 0;
    } else if (_performanceCalmWindows >= 4 && _runtimePerformanceLevel > 0) {
      _runtimePerformanceLevel--;
      _performanceCalmWindows = 0;
    }
    if (_runtimePerformanceLevel !== before) applyInterfacePerformance('auto');
  }
  function sample(now) {
    if (document.hidden || !currentUser || configuredInterfacePerformanceMode() !== 'auto') {
      _performanceMonitorFrame = null;
      return;
    }
    var state = _performanceMonitorState;
    var delta = now - state.previousFrame;
    state.previousFrame = now;
    // A tab returning from sleep is not evidence that the active UI is slow.
    if (delta > 1000) reset(now);
    else {
      state.frames++;
      if (delta > 30) state.slowFrames++;
      if (now - state.startedAt >= 3000) {
        if (state.frames >= 30) judgeWindow(state);
        reset(now);
      }
    }
    _performanceMonitorFrame = requestAnimationFrame(sample);
  }
  _performanceMonitorFrame = requestAnimationFrame(sample);
}

document.addEventListener('visibilitychange', function() {
  if (document.hidden) {
    if (_performanceMonitorFrame) cancelAnimationFrame(_performanceMonitorFrame);
    _performanceMonitorFrame = null;
    return;
  }
  initRuntimePerformanceMonitor();
});

function runViewUpdate(update, type) {
  if (window.trosaDesktop?.isDesktop || _bgRefreshing || _motionReduced || isMotionLite() || !document.startViewTransition) {
    update();
    return null;
  }
  document.documentElement.dataset.motionType = type || 'content';
  var transition = document.startViewTransition(update);
  transition.finished.finally(function() {
    delete document.documentElement.dataset.motionType;
  });
  return transition;
}

// Opt-in runtime measurements for release checks. They stay dormant in normal
// customer sessions and can be opened with ?motion_debug=1 during QA.
function initMotionDiagnostics() {
  if (!new URLSearchParams(window.location.search).has('motion_debug')) return;
  var metrics = { frames: 0, slowFrames: 0, longestFrame: 0, longTasks: 0, longestTask: 0, startedAt: performance.now(), collecting: false };
  var output = document.createElement('output');
  output.id = 'motionDiagnostics';
  output.hidden = true;
  document.documentElement.dataset.motionDiagnostics = 'active';
  document.body.appendChild(output);
  window.getMotionDiagnostics = function() {
    return { frames: metrics.frames, slowFrames: metrics.slowFrames, longestFrame: Math.round(metrics.longestFrame), longTasks: metrics.longTasks, longestTask: Math.round(metrics.longestTask), elapsed: metrics.collecting ? Math.round(performance.now() - metrics.startedAt) : 0 };
  };
  function publishMetrics() { output.textContent = JSON.stringify(window.getMotionDiagnostics()); }
  publishMetrics();
  setInterval(publishMetrics, 500);
  if (window.PerformanceObserver) {
    try {
      var longTaskObserver = new PerformanceObserver(function(list) {
        if (!metrics.collecting) return;
        list.getEntries().forEach(function(entry) {
          metrics.longTasks++;
          metrics.longestTask = Math.max(metrics.longestTask, entry.duration);
        });
      });
      longTaskObserver.observe({ entryTypes: ['longtask'] });
    } catch (error) { /* Frame sampling remains available. */ }
  }
  var previousFrame = performance.now();
  setTimeout(function() {
    metrics.frames = 0;
    metrics.slowFrames = 0;
    metrics.longestFrame = 0;
    metrics.longTasks = 0;
    metrics.longestTask = 0;
    metrics.startedAt = performance.now();
    metrics.collecting = true;
  }, 500);
  function sampleFrame(now) {
    var delta = now - previousFrame;
    previousFrame = now;
    if (!metrics.collecting) {
      requestAnimationFrame(sampleFrame);
      return;
    }
    metrics.frames++;
    metrics.longestFrame = Math.max(metrics.longestFrame, delta);
    if (delta > 20) metrics.slowFrames++;
    requestAnimationFrame(sampleFrame);
  }
  requestAnimationFrame(sampleFrame);
}

// Keep list elements stable across data refreshes. This preserves reading
// position and lets changed rows move on the compositor instead of flashing.
function createElementFromHtml(html) {
  var template = document.createElement('template');
  template.innerHTML = String(html).trim();
  return template.content.firstElementChild;
}

function syncElementFromTemplate(target, fresh) {
  var transientMotionClasses = ['motion-list-enter', 'motion-list-leave', 'motion-updated'].filter(function(className) {
    return target.classList.contains(className);
  });
  Array.from(target.attributes).forEach(function(attribute) {
    if (!fresh.hasAttribute(attribute.name)) target.removeAttribute(attribute.name);
  });
  Array.from(fresh.attributes).forEach(function(attribute) {
    target.setAttribute(attribute.name, attribute.value);
  });
  // A fast background reconciliation must not cancel the confirmation that was
  // just painted by the write path. These classes are ephemeral UI state, not
  // part of the server template, so restore them after syncing attributes.
  transientMotionClasses.forEach(function(className) { target.classList.add(className); });
  target.innerHTML = fresh.innerHTML;
}

function animateKeyedReflow(nodes, previousRects) {
  if (!shouldAnimateLists()) return;
  var duration = 200;
  nodes.forEach(function(node) {
    var previous = previousRects.get(node.dataset.motionKey);
    if (!previous || !node.isConnected) return;
    var current = node.getBoundingClientRect();
    var deltaX = previous.left - current.left;
    var deltaY = previous.top - current.top;
    if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) return;
    // A row that rests on a transform of its own (a lifted "current" row) ends
    // there: animate to that instead of to none, so clearing the inline style
    // afterwards does not make it jump.
    var resting = window.getComputedStyle(node).transform;
    if (resting === 'none') resting = '';
    // A second reflow that starts before this one has settled owns the row.
    var token = {};
    node._motionReflow = token;
    node.style.transition = 'none';
    node.style.transform = 'translate3d(' + Math.round(deltaX) + 'px,' + Math.round(deltaY) + 'px,0)' + (resting ? ' ' + resting : '');
    node.style.willChange = 'transform';
    requestAnimationFrame(function() {
      if (node._motionReflow !== token) return;
      node.style.transition = 'transform ' + duration + 'ms var(--motion-ease-out)';
      node.style.transform = resting;
      setTimeout(function() {
        if (node._motionReflow !== token) return;
        node.style.transition = '';
        node.style.transform = '';
        node.style.willChange = '';
      }, duration + 30);
    });
  });
}

// A new row keeps its enter animation until it has actually run.  Dropping the
// class on the next frame cancels the keyframes before a single animated frame
// is painted, so new records used to appear with no motion at all.
function playListEnter(node) {
  if (!shouldAnimateLists()) return;
  node.classList.add('motion-list-enter');
  var cleanup = function() { node.classList.remove('motion-list-enter'); };
  node.addEventListener('animationend', cleanup, { once: true });
  window.setTimeout(cleanup, 400);
}

// Opt-in exit motion for lists where a record leaving is itself the message (a
// removed communication, a completed task).  The node is flagged while it
// collapses, so a re-render that arrives meanwhile neither reuses nor re-animates
// a row that is already on its way out.
function collapseListElement(node) {
  if (!shouldAnimateLists() || !node.isConnected) { node.remove(); return; }
  node.setAttribute('data-motion-leaving', '');
  node.classList.add('motion-list-leave');
  var remove = function() { node.remove(); };
  node.addEventListener('animationend', remove, { once: true });
  window.setTimeout(remove, 300);
}

// The same exit, taken out of the list: the row moves to a holder right next
// to the list (out of the flow, at the screen position it stood) and fades
// there, so the rows after it slide straight to their final positions instead
// of waiting for it to disappear, and the list itself holds only live rows.
// It is hidden from assistive tech and cannot be clicked.
function ensureLeaveHost(list) {
  var host = list._motionLeaveHost;
  if (host && host.isConnected) return host;
  host = document.createElement('div');
  host.className = 'motion-leave-host';
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('data-motion-host', '');
  list.parentNode.insertBefore(host, list.nextSibling);
  list._motionLeaveHost = host;
  return host;
}

function parkLeavingElement(node, rect, list) {
  if (!list || !list.parentNode || !node.parentElement) { node.remove(); return; }
  var host = ensureLeaveHost(list);
  var box = host.getBoundingClientRect();
  node.style.position = 'absolute';
  node.style.margin = '0';
  node.style.left = (rect.left - box.left) + 'px';
  node.style.top = (rect.top - box.top) + 'px';
  node.style.width = rect.width + 'px';
  node.style.height = rect.height + 'px';
  node.setAttribute('aria-hidden', 'true');
  if ('inert' in node) node.inert = true;
  host.appendChild(node);
  node.classList.add('motion-list-leave');
  var remove = function() {
    node.remove();
    if (host.isConnected && !host.firstChild) host.remove();
  };
  node.addEventListener('animationend', remove, { once: true });
  window.setTimeout(remove, 300);
}

// The whole block is being replaced (empty state, error block): the rows that
// are going fade out where they stood, and the new content takes the block at
// once.  With nothing to fade the block simply changes.
function replaceAfterRowsFade(scope, rowsSelector, html) {
  var fading = shouldAnimateLists()
    ? Array.prototype.map.call(scope.querySelectorAll(rowsSelector + ':not([data-motion-leaving])'), function(node) {
      node.setAttribute('data-motion-leaving', '');
      return { node: node, rect: node.getBoundingClientRect() };
    })
    : [];
  scope.innerHTML = html;
  fading.forEach(function(entry) { parkLeavingElement(entry.node, entry.rect, scope); });
}

// The pointer light marks the row under the pointer with .is-lit. A redraw that
// replaces a row's attributes would drop it; put it back on the same row.
function keepLitRow(container, selector) {
  var lit = container.querySelector(selector + '.is-lit');
  if (!lit) return null;
  var key = lit.dataset.motionKey;
  return function restore() {
    var row = lit.isConnected && !lit.hasAttribute('data-motion-leaving') ? lit : Array.prototype.find.call(container.querySelectorAll(selector), function(candidate) {
      return candidate.dataset.motionKey === key && !candidate.hasAttribute('data-motion-leaving');
    });
    if (row && !row.classList.contains('is-lit')) row.classList.add('is-lit');
  };
}

// Focus inside a row or a block is lost when its markup is replaced or the node
// is moved. Remember which control had it (by id, by field name, or by where it
// sits) so it can be put back.
function rememberFocusedControl(root) {
  var active = document.activeElement;
  if (!active || active === root || !root.contains(active)) return null;
  var id = active.id || '';
  var field = active.getAttribute('data-inbox-field') || '';
  var choice = active.getAttribute('data-inbox-choice') || '';
  var tag = active.tagName;
  var path = [];
  for (var node = active; node !== root; node = node.parentElement) {
    path.unshift(Array.prototype.indexOf.call(node.parentElement.children, node));
  }
  return function restore(scope) {
    if (!scope) return;
    var target = null;
    if (id) target = Array.prototype.find.call(scope.querySelectorAll('[id]'), function(el) { return el.id === id; });
    if (!target && field) target = Array.prototype.find.call(scope.querySelectorAll('[data-inbox-field]'), function(el) { return el.getAttribute('data-inbox-field') === field; });
    if (!target && choice) target = Array.prototype.find.call(scope.querySelectorAll('[data-inbox-choice]'), function(el) { return el.getAttribute('data-inbox-choice') === choice; });
    if (!target) {
      target = scope;
      for (var step = 0; step < path.length && target; step++) target = target.children[path[step]] || null;
      if (!target || target.tagName !== tag) target = null;
    }
    if (target && target !== document.activeElement && typeof target.focus === 'function') target.focus({ preventScroll: true });
  };
}

// Row-level focus across a keyed redraw: the row is reused when it still
// exists, otherwise the same identity is looked up in the new list.
function captureFocusWithin(container, selector) {
  var active = document.activeElement;
  if (!active || active === document.body || !container.contains(active)) return null;
  var row = active.closest(selector);
  if (!row) return null;
  var motionKey = row.dataset.motionKey;
  var restoreControl = rememberFocusedControl(row);
  return function restore(nextContainer) {
    var host = row.isConnected && !row.hasAttribute('data-motion-leaving') ? row : Array.prototype.find.call(nextContainer.querySelectorAll(selector), function(candidate) {
      return candidate.dataset.motionKey === motionKey && !candidate.hasAttribute('data-motion-leaving');
    });
    if (!host) return;
    if (restoreControl) restoreControl(host);
    else if (host !== document.activeElement && typeof host.focus === 'function') host.focus({ preventScroll: true });
  };
}

// A single block (the open card) is replaced only when the markup this page last
// rendered for it differs; an equal block is left alone with whatever the user
// has done to it since (typed text, an open picker, focus).
function syncBlockElement(host, html) {
  if (!host) return;
  if (host._motionHtml === html) {
    // Nothing new to draw, so typed text, focus and loaded pickers stay. What a
    // redraw would have cleared is cleared here: the "submission failed" line.
    host.querySelectorAll('.inbox-inline-error').forEach(function(line) {
      if (line.textContent) line.textContent = '';
    });
    return;
  }
  var restore = rememberFocusedControl(host);
  host.innerHTML = html;
  host._motionHtml = html;
  if (restore) restore(host.firstElementChild || host);
}

// Whole-block update that keeps the screen still when nothing changed. A
// refresh that returns the same markup leaves the DOM, focus and scroll alone;
// changed markup is swapped once and, if there was content before, settles in
// with a quiet 4px fade. Options: { silent: true } skips the fade.
function setHtmlIfChanged(el, html, options) {
  if (!el) return false;
  html = html == null ? '' : String(html);
  // Empty-state illustrations add hi-draw only on their first appearance so
  // they sketch once. Treat that marker as non-structural, otherwise a refresh
  // of an unchanged empty view would rewrite identical content.
  var sig = html.replace(/ hi-draw(?=[\s"'])/g, '');
  var tracked = Object.prototype.hasOwnProperty.call(el, '_htmlSig') && el._htmlSig !== undefined;
  if (tracked && el._htmlSig === sig) return false;
  var hadContent = tracked ? !!el._htmlSig : !!(el.firstElementChild || (el.textContent || '').trim());
  var active = document.activeElement;
  var keepId = active && active !== el && el.contains(active) && active.id ? active.id : '';
  var selStart = null;
  var selEnd = null;
  if (keepId && typeof active.selectionStart === 'number') {
    try { selStart = active.selectionStart; selEnd = active.selectionEnd; } catch (ignore) {}
  }
  el.innerHTML = html;
  el._htmlSig = sig;
  if (keepId) {
    var nextFocus = document.getElementById(keepId);
    if (nextFocus && nextFocus !== active && el.contains(nextFocus)) {
      try { nextFocus.focus({ preventScroll: true }); } catch (ignore) {}
      if (selStart != null && typeof nextFocus.setSelectionRange === 'function') {
        try { nextFocus.setSelectionRange(selStart, selEnd); } catch (ignore) {}
      }
    }
  }
  if (hadContent && !(options && options.silent)) playContentReveal(el);
  return true;
}

// Restart a one-shot entrance class on a container without touching its DOM.
// The class is removed once the short reveal has run so no animation state
// stays attached to the element.
function playContentReveal(el) {
  if (!el || _motionReduced || isMotionLite()) return;
  el.classList.remove('dl-content-in');
  void el.offsetWidth;
  el.classList.add('dl-content-in');
  if (el._dlRevealTimer) clearTimeout(el._dlRevealTimer);
  el._dlRevealTimer = setTimeout(function() {
    el._dlRevealTimer = null;
    el.classList.remove('dl-content-in');
  }, 240);
}

// After a direct repaint, give each row its identity and the markup it was
// rendered from, so the next refresh can reuse it.
function stampKeyedRows(container, selector, records, htmls, key) {
  if (!container) return;
  var nodes = container.querySelectorAll(selector);
  records.forEach(function(record, index) {
    var node = nodes[index];
    if (!node) return;
    node.dataset.motionKey = String(key(record));
    node._motionHtml = htmls[index];
  });
}

// Puts rows in their final order while moving as few as possible: a row that
// already stands where it belongs is left alone, any other is inserted before
// the next row that still has to come.
function keyedRowPlacer(container, selector) {
  var pending = Array.prototype.filter.call(container.children, function(child) {
    return child.matches(selector);
  });
  var placed = new Set();
  return function place(node) {
    placed.add(node);
    while (pending.length && (placed.has(pending[0]) || pending[0].parentNode !== container)) pending.shift();
    if (pending[0] === node) { pending.shift(); return; }
    container.insertBefore(node, pending[0] || null);
  };
}

function reconcileKeyedElements(container, records, options) {
  if (!container) return Promise.resolve([]);
  var selector = options.selector;
  var shouldAnimate = options.reflow !== false && shouldAnimateLists();
  var previousRects = new Map();
  var existing = new Map();
  Array.from(container.querySelectorAll(selector)).forEach(function(node) {
    var key = node.dataset.motionKey;
    if (!key || node.hasAttribute('data-motion-leaving')) return;
    if (shouldAnimate) previousRects.set(key, node.getBoundingClientRect());
    existing.set(key, node);
  });
  if (!existing.size) {
    if (options.chunkSize && records.length > options.chunkSize * 2) {
      container.textContent = '';
      var cursor = 0;
      return new Promise(function(resolve) {
        function appendChunk() {
          var end = Math.min(records.length, cursor + options.chunkSize);
          container.insertAdjacentHTML('beforeend', records.slice(cursor, end).map(function(record, offset) {
            return options.render(record, cursor + offset);
          }).join(''));
          var renderedNodes = container.querySelectorAll(selector);
          for (var index = cursor; index < end; index++) renderedNodes[index].dataset.motionKey = String(options.key(records[index]));
          cursor = end;
          if (cursor < records.length) requestAnimationFrame(appendChunk);
          else resolve(Array.from(renderedNodes));
        }
        appendChunk();
      });
    }
    // The first paint of a list stays still: motion explains a change, and at
    // this point nothing has changed yet.
    var htmls = records.map(function(record, index) { return options.render(record, index); });
    container.innerHTML = htmls.join('');
    var initialNodes = Array.from(container.querySelectorAll(selector));
    initialNodes.forEach(function(node, index) {
      node.dataset.motionKey = String(options.key(records[index]));
      node._motionHtml = htmls[index];
    });
    return Promise.resolve(initialNodes);
  }
  var nextNodes = records.map(function(record, index) {
    var key = String(options.key(record));
    var html = options.render(record, index);
    var node = existing.get(key);
    if (node) {
      // Opt-in: a row whose markup is identical is not touched at all, so
      // hover, focus and anything the user did to it stay as they are.
      if (options.keepUnchanged && node._motionHtml === html) {
        existing.delete(key);
        return node;
      }
      var fresh = createElementFromHtml(html);
      fresh.dataset.motionKey = key;
      var previousHtml = node.innerHTML;
      syncElementFromTemplate(node, fresh);
      node._motionHtml = html;
      if (options.changed && node.innerHTML !== previousHtml) options.changed(record, node, false);
    } else {
      node = createElementFromHtml(html);
      node.dataset.motionKey = key;
      node._motionHtml = html;
      if (shouldAnimate) playListEnter(node);
      if (options.changed) options.changed(record, node, true);
    }
    existing.delete(key);
    return node;
  });
  var parked = [];
  var leaveList = options.leaveDetached ? (options.leaveList ? options.leaveList() : container) : null;
  existing.forEach(function(node) {
    if (!options.leave || !shouldAnimate || !node.isConnected) { node.remove(); return; }
    node.setAttribute('data-motion-leaving', '');
    if (leaveList) parked.push({ node: node, rect: previousRects.get(node.dataset.motionKey) });
    else collapseListElement(node);
  });
  parked.forEach(function(entry) { parkLeavingElement(entry.node, entry.rect, leaveList); });
  if (options.prepare) options.prepare();
  if (options.place) {
    // Grouped lists put each row into its own container instead of one flat list.
    nextNodes.forEach(function(node, index) { options.place(node, records[index], index); });
  } else {
    var fragment = document.createDocumentFragment();
    nextNodes.forEach(function(node) { fragment.appendChild(node); });
    container.appendChild(fragment);
  }
  if (shouldAnimate) animateKeyedReflow(nextNodes, previousRects);
  return Promise.resolve(nextNodes);
}

// Small-scope Liquid Glass prototype. It only coordinates visual state for the
// command shelf, the global AI lens and the quick-reply modal.
function initLiquidGlassPrototype() {
  var commandShelf = document.querySelector('.command-shelf');
  // The command shelf is a stable frame of reference. It keeps one material
  // treatment while the user scrolls, avoiding decorative glass movement.
  if (commandShelf) commandShelf.classList.remove('is-content-under');

  // 筛选器指示器跟随窗口变化重新定位
  window.addEventListener('resize', function() {
    updateFilterIndicator(document.getElementById('inboxFilters'));
    updateFilterIndicator(document.querySelector('.customer-view-chips'));
  }, { passive: true });

  var replyModal = document.querySelector('#inboxReplyModal .modal');
  var replyBody = document.querySelector('#inboxReplyModal .modal-body');
  if (replyModal && replyBody) {
    var replyGlassFrame = null;
    function syncReplyModalGlass() {
      replyModal.classList.toggle('is-body-scrolled', replyBody.scrollTop > 4);
      replyModal.classList.toggle('is-body-scrollable', replyBody.scrollHeight > replyBody.clientHeight + 2);
    }
    function scheduleReplyModalGlass() {
      if (replyGlassFrame) return;
      replyGlassFrame = requestAnimationFrame(function() {
        replyGlassFrame = null;
        syncReplyModalGlass();
      });
    }
    replyBody.addEventListener('scroll', scheduleReplyModalGlass, { passive: true });
    window.addEventListener('resize', syncReplyModalGlass, { passive: true });
    syncReplyModalGlass();
  }
}

// ========== Toast ==========
function dismissToast(toast) {
  if (!toast || !toast.isConnected || toast.classList.contains('is-leaving')) return;
  toast.classList.add('is-leaving');
  setTimeout(function() { toast.remove(); }, _motionReduced ? 0 : 170);
}

function showToast(message, type) {
  type = type || 'info';
  var container = document.getElementById('toastContainer');
  var toast = document.createElement('div');
  toast.className = 'toast ' + type;
  // 图标在出现时被描一笔（内联 SVG；减少动态时直接到终态）。
  var icons = { success: "done", error: "close", info: "info", warning: "alert" };
  var iconName = icons[type] || "info";
  toast.innerHTML = (typeof handIcon === 'function' ? handIcon(iconName, { cls: 'hi-draw' }) : uiIcon(iconName)) + "<span>" + message + "</span>";
  container.appendChild(toast);
  setTimeout(function() { dismissToast(toast); }, 3500);
}

function showToastAction(message, type, label, action) {
  // 旧版外壳仍会通过 toast 桥把「更新已就绪」送进来；统一落到桌面更新条。
  if (window.trosaDesktop?.isDesktop && label === '立即重启更新') {
    showDesktopUpdateBar('');
    return;
  }
  var container = document.getElementById('toastContainer');
  var toast = document.createElement('div');
  toast.className = 'toast ' + (type || 'info');
  toast.appendChild(document.createTextNode(message + ' '));
  var button = document.createElement('button');
  button.type = 'button'; button.className = 'toast-action'; button.textContent = label;
  button.onclick = function() { action(); dismissToast(toast); };
  toast.appendChild(button); container.appendChild(toast);
  setTimeout(function() { dismissToast(toast); }, 6000);
}

// ========== Page Navigation ==========
var _globalSearchResults = [];
var _customerSearchResultById = {};
var _globalSearchActiveIndex = 0;
var _globalSearchTotal = 0;
var _globalSearchPreviewTimer = null;
var _globalSearchPreviewToken = 0;
var _globalSearchPreviewController = null;

// ========== 全局搜索：最近访问的客户 / 最近搜过的词 ==========
// 只存客户编号和搜索词，按登录用户名分开存在本机 localStorage；客户名和
// 国家每次打开时从现有只读接口读取，不把客户资料留在本机存储里。
var SEARCH_RECENT_CUSTOMER_LIMIT = 5;
var SEARCH_RECENT_TERM_LIMIT = 5;
var SEARCH_RECENT_TERM_MAX_LENGTH = 60;
var _searchRecentItems = [];
var _searchRecentActiveIndex = -1;
var _searchRecentsToken = 0;
var _searchRecentsController = null;
var _searchRecentOpen = false;
// Session-only names for recently visited customers, so reopening the index
// with the same recent ids paints immediately while the refresh runs.
var _searchRecentRowsCache = {};

function searchRecentStorageKey() {
  if (!currentUser) return '';
  var uid = typeof currentUser === 'string' ? currentUser : (currentUser.username || currentUser.id || '');
  uid = String(uid || '').trim();
  return uid ? 'trosa.search-recent.v1:' + uid : '';
}

function normalizeRecentCustomerIds(list) {
  var out = [];
  (Array.isArray(list) ? list : []).forEach(function(item) {
    var id = Number(item);
    if (!isFinite(id) || id <= 0 || Math.floor(id) !== id) return;
    if (out.indexOf(id) !== -1 || out.length >= SEARCH_RECENT_CUSTOMER_LIMIT) return;
    out.push(id);
  });
  return out;
}

function normalizeRecentSearchTerms(list) {
  var out = [];
  (Array.isArray(list) ? list : []).forEach(function(item) {
    var term = String(item == null ? '' : item).replace(/\s+/g, ' ').trim().slice(0, SEARCH_RECENT_TERM_MAX_LENGTH);
    if (!term || out.length >= SEARCH_RECENT_TERM_LIMIT) return;
    var lower = term.toLowerCase();
    if (out.some(function(existing) { return existing.toLowerCase() === lower; })) return;
    out.push(term);
  });
  return out;
}

function readSearchRecents() {
  var key = searchRecentStorageKey();
  if (!key) return { customers: [], terms: [] };
  var raw = null;
  try { raw = JSON.parse(localStorage.getItem(key) || 'null'); } catch (ignore) { raw = null; }
  var data = raw && typeof raw === 'object' ? raw : {};
  return {
    customers: normalizeRecentCustomerIds(data.customers),
    terms: normalizeRecentSearchTerms(data.terms)
  };
}

function writeSearchRecents(data) {
  var key = searchRecentStorageKey();
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify({
      customers: normalizeRecentCustomerIds(data && data.customers),
      terms: normalizeRecentSearchTerms(data && data.terms)
    }));
  } catch (ignore) {}
}

function rememberRecentCustomer(customerId) {
  var id = Number(customerId);
  if (!id || !searchRecentStorageKey()) return;
  var data = readSearchRecents();
  data.customers = normalizeRecentCustomerIds([id].concat(data.customers));
  writeSearchRecents(data);
}

function rememberRecentSearchTerm(value) {
  var term = String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, SEARCH_RECENT_TERM_MAX_LENGTH);
  if (!term || !searchRecentStorageKey()) return;
  var data = readSearchRecents();
  data.terms = normalizeRecentSearchTerms([term].concat(data.terms));
  writeSearchRecents(data);
}

function resetSearchRecentsState() {
  _searchRecentsToken++;
  if (_searchRecentsController) {
    try { _searchRecentsController.abort(); } catch (ignore) {}
  }
  _searchRecentsController = null;
  _searchRecentItems = [];
  _searchRecentActiveIndex = -1;
  _searchRecentOpen = false;
}

function clearGlobalSearchPreviewBox() {
  var preview = document.getElementById('globalSearchPreview');
  var input = document.getElementById('globalPageSearch');
  if (preview) {
    preview.innerHTML = '';
    preview._recentsSig = '';
    preview.classList.remove('show', 'is-recents');
  }
  if (input) {
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
}

function hideGlobalSearchPreview() {
  clearTimeout(_globalSearchPreviewTimer);
  _globalSearchPreviewTimer = null;
  resetSearchRecentsState();
  _globalSearchPreviewToken++;
  if (_globalSearchPreviewController) {
    try { _globalSearchPreviewController.abort(); } catch (ignore) {}
  }
  _globalSearchPreviewController = null;
  clearGlobalSearchPreviewBox();
}

function escapeSearchRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightSearchText(value, query) {
  var text = String(value || '');
  var tokens = Array.from(new Set(String(query || '').trim().split(/\s+/).filter(Boolean)));
  // A lone letter ("a", "s") lights up half of every name; only mark it when it is the whole query.
  var meaningful = tokens.filter(function(token) { return !/^[A-Za-z0-9]$/.test(token); });
  if (meaningful.length) tokens = meaningful;
  tokens.sort(function(a, b) { return b.length - a.length; });
  if (!text || !tokens.length) return escapeHtml(text);
  var matcher;
  try {
    matcher = new RegExp(tokens.map(escapeSearchRegExp).join('|'), 'gi');
  } catch (ignore) {
    return escapeHtml(text);
  }
  var result = '';
  var lastIndex = 0;
  text.replace(matcher, function(match, offset) {
    result += escapeHtml(text.slice(lastIndex, offset));
    result += '<mark class="search-hit">' + escapeHtml(match) + '</mark>';
    lastIndex = offset + match.length;
    return match;
  });
  return result + escapeHtml(text.slice(lastIndex));
}

// 搜索结果里的日期：同年写“10月16日”，跨年才带年份；完整日期留在悬停提示里。
function searchDateLabel(value) {
  var text = String(value || '').trim();
  var match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return formatDate(value);
  var label = formatChineseDate(text);
  return Number(match[1]) === new Date().getFullYear() ? label : match[1] + '年' + label;
}

function searchDateHtml(value) {
  return '<time title="' + escapeHtml(formatDate(value)) + '">' + escapeHtml(searchDateLabel(value)) + '</time>';
}

// 国家只在显示时统一成中文：存的值、接口和搜索都不变；对不上的原样显示。
var COUNTRY_DISPLAY_NAMES = {
  'us': '美国', 'usa': '美国', 'u.s.': '美国', 'u.s.a.': '美国', 'u.s.a': '美国', 'united states': '美国',
  'united states of america': '美国', 'america': '美国',
  'uae': '阿联酋', 'u.a.e.': '阿联酋', 'u.a.e': '阿联酋', 'united arab emirates': '阿联酋', 'emirates': '阿联酋', 'dubai': '阿联酋',
  'saudi arabia': '沙特阿拉伯', 'ksa': '沙特阿拉伯', 'saudi': '沙特阿拉伯',
  'uk': '英国', 'u.k.': '英国', 'united kingdom': '英国', 'great britain': '英国', 'britain': '英国', 'england': '英国',
  'germany': '德国', 'deutschland': '德国', 'france': '法国', 'italy': '意大利', 'spain': '西班牙', 'españa': '西班牙',
  'portugal': '葡萄牙', 'netherlands': '荷兰', 'holland': '荷兰', 'belgium': '比利时', 'luxembourg': '卢森堡',
  'switzerland': '瑞士', 'austria': '奥地利', 'ireland': '爱尔兰', 'sweden': '瑞典', 'norway': '挪威',
  'denmark': '丹麦', 'finland': '芬兰', 'iceland': '冰岛', 'poland': '波兰', 'czech republic': '捷克', 'czechia': '捷克',
  'slovakia': '斯洛伐克', 'hungary': '匈牙利', 'romania': '罗马尼亚', 'bulgaria': '保加利亚', 'greece': '希腊',
  'croatia': '克罗地亚', 'slovenia': '斯洛文尼亚', 'serbia': '塞尔维亚', 'lithuania': '立陶宛', 'latvia': '拉脱维亚',
  'estonia': '爱沙尼亚', 'ukraine': '乌克兰', 'russia': '俄罗斯', 'russian federation': '俄罗斯', 'belarus': '白俄罗斯',
  'cyprus': '塞浦路斯', 'malta': '马耳他', 'turkey': '土耳其', 'türkiye': '土耳其', 'turkiye': '土耳其',
  'canada': '加拿大', 'mexico': '墨西哥', 'méxico': '墨西哥', 'brazil': '巴西', 'brasil': '巴西', 'argentina': '阿根廷',
  'chile': '智利', 'peru': '秘鲁', 'perú': '秘鲁', 'colombia': '哥伦比亚', 'ecuador': '厄瓜多尔', 'venezuela': '委内瑞拉',
  'uruguay': '乌拉圭', 'paraguay': '巴拉圭', 'bolivia': '玻利维亚', 'panama': '巴拿马', 'panamá': '巴拿马',
  'costa rica': '哥斯达黎加', 'guatemala': '危地马拉', 'honduras': '洪都拉斯', 'el salvador': '萨尔瓦多',
  'nicaragua': '尼加拉瓜', 'belize': '伯利兹', 'dominican republic': '多米尼加共和国', 'dominicana': '多米尼加共和国',
  'puerto rico': '波多黎各', 'jamaica': '牙买加', 'trinidad and tobago': '特立尼达和多巴哥', 'trinidad': '特立尼达和多巴哥',
  'barbados': '巴巴多斯', 'bahamas': '巴哈马', 'aruba': '阿鲁巴', 'grenada': '格林纳达', 'guyana': '圭亚那',
  'suriname': '苏里南', 'saint lucia': '圣卢西亚', 'antigua and barbuda': '安提瓜和巴布达', 'cuba': '古巴', 'haiti': '海地',
  'australia': '澳大利亚', 'new zealand': '新西兰', 'aotearoa': '新西兰', 'fiji': '斐济', 'papua new guinea': '巴布亚新几内亚',
  'china': '中国', 'hong kong': '中国香港', 'macau': '中国澳门', 'macao': '中国澳门', 'taiwan': '中国台湾',
  'japan': '日本', 'south korea': '韩国', 'korea': '韩国', 'republic of korea': '韩国', 'mongolia': '蒙古',
  'india': '印度', 'pakistan': '巴基斯坦', 'bangladesh': '孟加拉国', 'sri lanka': '斯里兰卡', 'nepal': '尼泊尔',
  'singapore': '新加坡', 'malaysia': '马来西亚', 'indonesia': '印度尼西亚', 'thailand': '泰国', 'vietnam': '越南',
  'viet nam': '越南', 'philippines': '菲律宾', 'myanmar': '缅甸', 'cambodia': '柬埔寨', 'laos': '老挝', 'brunei': '文莱',
  'kazakhstan': '哈萨克斯坦', 'uzbekistan': '乌兹别克斯坦', 'kyrgyzstan': '吉尔吉斯斯坦', 'azerbaijan': '阿塞拜疆',
  'georgia': '格鲁吉亚', 'armenia': '亚美尼亚', 'afghanistan': '阿富汗',
  'qatar': '卡塔尔', 'kuwait': '科威特', 'oman': '阿曼', 'bahrain': '巴林', 'iran': '伊朗', 'iraq': '伊拉克',
  'israel': '以色列', 'jordan': '约旦', 'lebanon': '黎巴嫩', 'syria': '叙利亚', 'yemen': '也门',
  'egypt': '埃及', 'morocco': '摩洛哥', 'algeria': '阿尔及利亚', 'tunisia': '突尼斯', 'libya': '利比亚', 'sudan': '苏丹',
  'nigeria': '尼日利亚', 'ghana': '加纳', 'kenya': '肯尼亚', 'tanzania': '坦桑尼亚', 'uganda': '乌干达', 'ethiopia': '埃塞俄比亚',
  'south africa': '南非', 'botswana': '博茨瓦纳', 'namibia': '纳米比亚', 'zambia': '赞比亚', 'zimbabwe': '津巴布韦',
  'mozambique': '莫桑比克', 'angola': '安哥拉', 'senegal': '塞内加尔', 'cameroon': '喀麦隆',
  "cote d'ivoire": '科特迪瓦', 'côte d’ivoire': '科特迪瓦', "côte d'ivoire": '科特迪瓦', 'ivory coast': '科特迪瓦'
};

function countryDisplayName(value) {
  var raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  var key = raw.toLowerCase().replace(/\s+/g, ' ').replace(/^the /, '').replace(/[\s,;。]+$/, '');
  return COUNTRY_DISPLAY_NAMES[key] || COUNTRY_DISPLAY_NAMES[key.replace(/\.$/, '')] || raw;
}

function countryCellHtml(value) {
  var raw = String(value == null ? '' : value).trim();
  if (!raw) return '-';
  var shown = countryDisplayName(raw);
  return shown === raw ? escapeHtml(raw) : '<span title="' + escapeHtml(raw) + '">' + escapeHtml(shown) + '</span>';
}

function renderGlobalSearchPreview(customers, total) {
  var preview = document.getElementById('globalSearchPreview');
  var input = document.getElementById('globalPageSearch');
  if (!preview || !input) return;
  preview.innerHTML = '';
  _globalSearchResults = customers || [];
  _globalSearchTotal = Math.max(Number(total || 0), _globalSearchResults.length);
  _customerSearchResultById = {};
  _globalSearchResults.forEach(function(customer) {
    _customerSearchResultById[Number(customer.id)] = customer;
  });
  _globalSearchActiveIndex = 0;
  if (!_globalSearchResults.length) {
    var empty = document.createElement('div');
    empty.className = 'global-search-empty';
    empty.textContent = window.trosaDesktop?.isDesktop ? '未找到客户' : '没有找到匹配客户，回车查看完整搜索结果';
    preview.appendChild(empty);
  } else {
    _globalSearchResults.forEach(function(customer, index) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'global-search-result' + (index === 0 ? ' is-active' : '');
      button.id = 'global-search-result-' + customer.id;
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
      button.setAttribute('aria-posinset', String(index + 1));
      button.setAttribute('aria-setsize', String(_globalSearchTotal || _globalSearchResults.length));
      var company = customer.company || customer.name || '未命名客户';
      var secondary = customer.country ? countryDisplayName(customer.country) : (customer.field || '');
      var detail = [customer.field, customer.primary_contact_name, customer.primary_contact_email].filter(Boolean).join(' · ');
      var match = customer.match_context || {};
      var matchText = match.content || match.title || match.contact_name || detail;
      var name = document.createElement('strong');
      name.innerHTML = highlightSearchText(company, input.value);
      var meta = document.createElement('span');
      meta.textContent = secondary;
      if (customer.country && secondary !== String(customer.country).trim()) meta.title = customer.country;
      var small = document.createElement('small');
      var smallParts = [];
      if (window.trosaDesktop?.isDesktop) {
        if (secondary === company) meta.textContent = '';
        if (matchText === company || matchText === secondary) {
          matchText = [customer.primary_contact_name, customer.primary_contact_email]
            .filter(function(value) { return value && value !== company && value !== secondary; }).join(' · ');
        }
      }
      if (matchText) smallParts.push(highlightSearchText(matchText, input.value));
      if (match.date) smallParts.push(searchDateHtml(match.date));
      small.innerHTML = smallParts.join(' · ') || (window.trosaDesktop?.isDesktop ? '' : '打开客户详情');
      button.appendChild(name);
      button.appendChild(meta);
      button.appendChild(small);
      button.addEventListener('mouseenter', function() { setGlobalSearchActive(index); });
      button.addEventListener('click', function() { openGlobalSearchResult(customer.id); });
      preview.appendChild(button);
    });
  }
  if (window.trosaDesktop?.isDesktop && _globalSearchTotal > _globalSearchResults.length) {
    var all = document.createElement('button');
    all.type = 'submit';
    all.className = 'global-search-preview-summary';
    all.textContent = '全部客户 · ' + _globalSearchTotal;
    preview.appendChild(all);
  } else if (!window.trosaDesktop?.isDesktop && _globalSearchResults.length) {
    var summary = document.createElement('div');
    summary.className = 'global-search-preview-summary';
    summary.textContent = '共 ' + _globalSearchTotal + ' 个客户 · 按回车查看全部';
    preview.appendChild(summary);
  }
  preview.classList.remove('is-recents');
  preview.classList.add('show');
  input.setAttribute('aria-expanded', 'true');
  if (_globalSearchResults.length) input.setAttribute('aria-activedescendant', 'global-search-result-' + _globalSearchResults[0].id);
}

function setGlobalSearchActive(index) {
  if (!_globalSearchResults.length) return;
  _globalSearchActiveIndex = (index + _globalSearchResults.length) % _globalSearchResults.length;
  document.querySelectorAll('.global-search-result').forEach(function(item, itemIndex) {
    var active = itemIndex === _globalSearchActiveIndex;
    item.classList.toggle('is-active', active);
    item.setAttribute('aria-selected', active ? 'true' : 'false');
    if (active) {
      var input = document.getElementById('globalPageSearch');
      if (input) input.setAttribute('aria-activedescendant', item.id);
      if (window.trosaDesktop?.isDesktop) item.scrollIntoView({ block: 'nearest' });
    }
  });
}

function setSearchRecentActive(index) {
  var count = _searchRecentItems.length;
  if (!count) return;
  _searchRecentActiveIndex = ((index % count) + count) % count;
  var preview = document.getElementById('globalSearchPreview');
  var input = document.getElementById('globalPageSearch');
  if (!preview) return;
  Array.prototype.forEach.call(preview.querySelectorAll('.global-search-recent-item'), function(item) {
    var active = Number(item.dataset.recentIndex) === _searchRecentActiveIndex;
    item.classList.toggle('is-active', active);
    item.setAttribute('aria-selected', active ? 'true' : 'false');
    if (active && input) input.setAttribute('aria-activedescendant', item.id);
  });
}

function moveSearchRecentActive(delta) {
  var count = _searchRecentItems.length;
  if (!count) return;
  if (_searchRecentActiveIndex < 0) setSearchRecentActive(delta > 0 ? 0 : count - 1);
  else setSearchRecentActive(_searchRecentActiveIndex + delta);
}

function renderSearchRecents(data, rowsById, options) {
  var preview = document.getElementById('globalSearchPreview');
  var input = document.getElementById('globalPageSearch');
  if (!preview || !input) return;
  var previousActive = _searchRecentActiveIndex;
  var items = [];
  (data.customers || []).forEach(function(id) {
    var row = rowsById ? rowsById[id] : null;
    var shell = row ? null : readCustomerWorkspaceShell(id);
    if (row) {
      items.push({
        type: 'customer', id: id,
        title: row.company || '未命名客户', country: row.country || '', field: row.field || '', person: row.person || ''
      });
    } else if (shell) {
      items.push({
        type: 'customer', id: id,
        title: shell.company || shell.name || ('客户 #' + id), country: shell.country || '', field: shell.field || '', person: ''
      });
    } else {
      items.push({ type: 'customer', id: id, title: '客户 #' + id, country: '', field: '', person: '' });
    }
  });
  (data.terms || []).forEach(function(term) { items.push({ type: 'term', term: term }); });
  _searchRecentItems = items;
  var keepActive = !!(options && options.keepActive) && previousActive >= 0 && previousActive < items.length;
  _searchRecentActiveIndex = keepActive ? previousActive : 0;
  _searchRecentOpen = items.length > 0;
  var recentsForm = preview.closest('.global-page-search');
  if (recentsForm) recentsForm.classList.remove('has-query');
  if (!items.length) {
    preview._recentsSig = '';
    clearGlobalSearchPreviewBox();
    return;
  }
  // Shown as soon as the index opens (from the remembered shell) and refreshed
  // with ledger rows; when both describe the same rows, keep the drawn list.
  var recentsSig = JSON.stringify(items);
  if (preview._recentsSig === recentsSig && preview.classList.contains('show') && preview.classList.contains('is-recents')) {
    input.setAttribute('aria-expanded', 'true');
    setSearchRecentActive(_searchRecentActiveIndex);
    return;
  }
  preview.innerHTML = '';
  var appendOption = function(tag, id, index, className) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'global-search-result ' + className;
    button.id = id;
    button.dataset.recentIndex = String(index);
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', 'false');
    button.setAttribute('aria-posinset', String(index + 1));
    button.setAttribute('aria-setsize', String(items.length));
    button.addEventListener('mouseenter', function() { setSearchRecentActive(index); });
    return button;
  };
  var titleIndex = 0;
  var appendGroup = function(title, entries) {
    if (!entries.length) return;
    var group = document.createElement('div');
    group.className = 'global-search-recent-group';
    group.setAttribute('role', 'group');
    var titleId = 'global-search-recent-title-' + (++titleIndex);
    group.setAttribute('aria-labelledby', titleId);
    var heading = document.createElement('div');
    heading.className = 'global-search-recent-title';
    heading.id = titleId;
    heading.textContent = title;
    group.appendChild(heading);
    // entries are the same objects we pushed; index is found by identity.
    entries.forEach(function(item) {
      var index = items.indexOf(item);
      if (item.type === 'customer') {
        var button = appendOption('customer', 'global-search-recent-customer-' + item.id, index, 'global-search-recent-item');
        var name = document.createElement('strong');
        name.textContent = item.title;
        button.appendChild(name);
        var secondary = item.country ? countryDisplayName(item.country) : (item.field || '');
        if (secondary) {
          var meta = document.createElement('span');
          meta.textContent = secondary;
          if (item.country && secondary !== String(item.country).trim()) meta.title = item.country;
          button.appendChild(meta);
        }
        var detail = [secondary === item.field ? '' : item.field, item.person].filter(Boolean).join(' · ');
        if (detail) {
          var small = document.createElement('small');
          small.textContent = detail;
          button.appendChild(small);
        }
        button.addEventListener('click', function() { openGlobalSearchResult(item.id); });
        group.appendChild(button);
      } else {
        var termButton = appendOption('term', 'global-search-recent-term-' + index, index, 'global-search-recent-item global-search-recent-term');
        var termText = document.createElement('strong');
        termText.textContent = item.term;
        termButton.appendChild(termText);
        termButton.addEventListener('click', function() { runSearchRecentTerm(item.term); });
        group.appendChild(termButton);
      }
    });
    preview.appendChild(group);
  };
  appendGroup(window.trosaDesktop?.isDesktop ? '最近客户' : '最近访问的客户', items.filter(function(item) { return item.type === 'customer'; }));
  appendGroup(window.trosaDesktop?.isDesktop ? '搜索历史' : '最近搜过的词', items.filter(function(item) { return item.type === 'term'; }));
  preview._recentsSig = recentsSig;
  preview.classList.add('show', 'is-recents');
  // Remember how much room the in-flow recents take, so starting a typed query
  // (which floats results over the nav) keeps the nav exactly where it was.
  var form = recentsForm;
  if (form && !window.trosaDesktop?.isDesktop) {
    var marginTop = parseFloat(getComputedStyle(preview).marginTop) || 0;
    form.style.setProperty('--dl-recents-space', Math.max(0, Math.round(preview.offsetHeight + marginTop)) + 'px');
  }
  input.setAttribute('aria-expanded', 'true');
  setSearchRecentActive(_searchRecentActiveIndex);
}

function searchRecentsQueryIsEmpty() {
  var input = document.getElementById('globalPageSearch');
  return !input || !input.value.trim();
}

async function loadSearchRecents() {
  resetSearchRecentsState();
  var token = _searchRecentsToken;
  if (!searchRecentStorageKey() || !searchRecentsQueryIsEmpty()) {
    var noForm = document.querySelector('#roomIndex .global-page-search');
    if (noForm && searchRecentsQueryIsEmpty()) noForm.classList.remove('has-query');
    clearGlobalSearchPreviewBox();
    return;
  }
  var data = readSearchRecents();
  if (!data.customers.length && !data.terms.length) {
    var emptyForm = document.querySelector('#roomIndex .global-page-search');
    if (emptyForm) emptyForm.classList.remove('has-query');
    clearGlobalSearchPreviewBox();
    return;
  }
  if (!isRoomIndexOpen()) return;
  var rowsById = {};
  if (data.customers.length) {
    var cacheKey = data.customers.slice().sort(function(a, b) { return a - b; }).join(',');
    var cachedRows = _searchRecentRowsCache[cacheKey];
    if (cachedRows) {
      cachedRows.forEach(function(row) {
        var cachedId = Number(row && row.id);
        if (cachedId) rowsById[cachedId] = row;
      });
      if (isRoomIndexOpen() && searchRecentsQueryIsEmpty()) {
        renderSearchRecents(data, rowsById, { keepActive: false });
      }
    } else if (isRoomIndexOpen() && searchRecentsQueryIsEmpty()) {
      // Show the remembered shell immediately so the index opens at its final
      // height; the ledger rows below still refresh the names when they arrive.
      renderSearchRecents(data, rowsById, { keepActive: false });
    }
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    _searchRecentsController = controller;
    try {
      var params = new URLSearchParams({ ids: data.customers.join(',') });
      var payload = await api('/api/customers/ledger/rows?' + params.toString(), {
        signal: controller ? controller.signal : undefined,
        silentError: true,
        retryAttempts: 1,
        retryDelayMs: 150
      });
      if (token !== _searchRecentsToken) return;
      if (payload === null) return;
      var freshRows = [];
      rowsById = {};
      ((payload && payload.rows) || []).forEach(function(row) {
        var rowId = Number(row && row.id);
        if (!rowId) return;
        rowsById[rowId] = row;
        freshRows.push(row);
      });
      _searchRecentRowsCache[cacheKey] = freshRows;
    } catch (error) {
      if (token !== _searchRecentsToken || (error && error.name === 'AbortError')) return;
    }
  }
  if (token !== _searchRecentsToken) return;
  if (!searchRecentsQueryIsEmpty() || !isRoomIndexOpen()) return;
  _searchRecentsController = null;
  renderSearchRecents(data, rowsById, { keepActive: false });
}

function runSearchRecentTerm(term) {
  var input = document.getElementById('globalPageSearch');
  if (!input) return;
  input.value = term;
  var form = input.closest('.global-page-search');
  if (form) form.classList.add('has-query');
  submitGlobalPageSearch();
}

function activateSearchRecentItem(index) {
  var item = _searchRecentItems[index];
  if (!item) return;
  if (item.type === 'customer') openGlobalSearchResult(item.id);
  else runSearchRecentTerm(item.term);
}

async function loadGlobalSearchPreview(query) {
  var token = ++_globalSearchPreviewToken;
  if (_globalSearchPreviewController) _globalSearchPreviewController.abort();
  if (!query) {
    _globalSearchResults = [];
    _globalSearchTotal = 0;
    _globalSearchActiveIndex = 0;
    _globalSearchPreviewController = null;
    loadSearchRecents();
    return;
  }
  resetSearchRecentsState();
  _globalSearchPreviewController = typeof AbortController === 'function' ? new AbortController() : null;
  var loadingTimer = window.trosaDesktop?.isDesktop && setTimeout(function() {
    if (token !== _globalSearchPreviewToken) return;
    var preview = document.getElementById('globalSearchPreview');
    preview.innerHTML = waitHtml('搜索中…', 'inline');
    preview.classList.add('show');
    document.getElementById('globalPageSearch').setAttribute('aria-expanded', 'true');
  }, 300);
  try {
    var params = new URLSearchParams({ search: query, view: 'all', page: '1', per_page: '5', sort: 'updated_at', order: 'desc' });
    var data = await api('/api/customers?' + params.toString(), {
      signal: _globalSearchPreviewController ? _globalSearchPreviewController.signal : undefined,
      silentError: true
    });
    if (token !== _globalSearchPreviewToken) return;
    if (data === null) throw loadAuthError();
    renderGlobalSearchPreview((data && data.customers) || [], data && data.total);
  } catch (error) {
    if (token === _globalSearchPreviewToken && (!error || error.name !== 'AbortError')) renderGlobalSearchFailure(error);
  } finally {
    if (loadingTimer) clearTimeout(loadingTimer);
  }
}

// A failed preview search is not an empty result; keep the failure distinct from
// "没有找到匹配客户" and say what happened.
function renderGlobalSearchFailure(error) {
  var preview = document.getElementById('globalSearchPreview');
  var input = document.getElementById('globalPageSearch');
  if (!preview || !input) return;
  var kind = loadFailureKind(error);
  var messages = {
    auth: '登录已过期，请重新登录后再搜索',
    permission: '当前账号没有权限搜索客户',
    network: '网络连不上，搜索没有完成。请检查网络后重试',
    parse: '搜索结果没有读出来，请重试',
    service: '搜索暂时没有完成，请稍后重试'
  };
  preview.innerHTML = '';
  _globalSearchResults = [];
  _globalSearchTotal = 0;
  _globalSearchActiveIndex = 0;
  _customerSearchResultById = {};
  var box = document.createElement('div');
  box.className = 'global-search-empty global-search-error';
  box.setAttribute('role', 'alert');
  box.dataset.state = 'error';
  box.dataset.stateKind = kind;
  if (window.trosaDesktop?.isDesktop) {
    box.textContent = kind === 'auth' ? '登录已过期' : kind === 'permission' ? '无搜索权限' : '搜索失败';
    if (kind !== 'auth' && kind !== 'permission') {
      var retry = document.createElement('button');
      retry.type = 'button';
      retry.title = '重试';
      retry.setAttribute('aria-label', '重试');
      retry.innerHTML = uiIcon('refresh');
      retry.onclick = function() {
        input.focus({preventScroll:true});
        clearTimeout(_globalSearchPreviewTimer);
        loadGlobalSearchPreview(input.value.trim());
      };
      box.appendChild(retry);
    }
  } else box.textContent = messages[kind] || messages.service;
  preview.appendChild(box);
  preview.classList.remove('is-recents');
  preview.classList.add('show');
  input.setAttribute('aria-expanded', 'true');
  input.removeAttribute('aria-activedescendant');
}

function scheduleGlobalSearchPreview() {
  var input = document.getElementById('globalPageSearch');
  var query = input ? input.value.trim() : '';
  var form = input && input.closest('.global-page-search');
  // When a query becomes empty, leave has-query (and the spacing that holds
  // the nav in place) until recents actually replace the results.
  if (form && query) form.classList.add('has-query');
  _globalSearchResults = [];
  _globalSearchTotal = 0;
  _globalSearchActiveIndex = 0;
  clearTimeout(_globalSearchPreviewTimer);
  if (query && _searchRecentOpen) {
    resetSearchRecentsState();
    clearGlobalSearchPreviewBox();
  }
  // Half-typed IME syllables ("a si ta") are not a query yet; wait for compositionend.
  if (window.trosaDesktop?.isDesktop) {
    _globalSearchPreviewToken++;
    clearGlobalSearchPreviewBox();
  }
  if (input && input.dataset.composing === '1') return;
  _globalSearchPreviewTimer = setTimeout(function() { loadGlobalSearchPreview(query); }, 180);
}

function openGlobalSearchResult(customerId) {
  if (window.trosaDesktop?.isDesktop) {
    rememberRecentSearchTerm(getCustomerSearchQuery());
    closeRoomIndex();
    if (currentPage === 'customers' && LD.pos[customerId] != null) ledgerSetCursor(Number(customerId));
    openEditModal(customerId, currentPage === 'dashboard' ? { returnTo: 'dashboard' } : {});
    return;
  }
  hideGlobalSearchPreview();
  switchPage('customers');
  setTimeout(function() { openEditModal(customerId); }, 0);
}

function openSearchMatchContext(customer) {
  var context = customer && customer.match_context;
  var customerId = customer && Number(customer.id);
  if (!context || !customerId) {
    if (window.trosaDesktop?.isDesktop) { openEditModal(customerId); return; }
    switchPage('customers');
    setTimeout(function() { openEditModal(customerId); }, 0);
    return;
  }
  if (context.type === 'inbox' && context.action === 'record') {
    openCommunicationConfirm({
      source: context.source || 'search', inboxItemId: context.id, customerId: customerId,
      customerName: customer.company || customer.name || '当前客户',
      contactId: context.contact_id || '', contactName: context.contact_name || '',
      content: context.content || context.title || '', rawContent: context.content || '', followDate: context.date || '',
      direction: context.direction || 'unknown', activityType: context.activity_type || 'follow_up',
      sourceLabel: context.source_label || '搜索命中', sourceDetail: context.source_url || '',
      subtitle: '已带入 Inbox 原文，请核对后确认。'
    });
    return;
  }
  if (window.trosaDesktop?.isDesktop) { openEditModal(customerId); return; }
  switchPage('customers');
  setTimeout(function() {
    openEditModal(customerId).then(function() {
      if (context.type === 'communication') switchCustomerTab('editTabOutreach');
    });
  }, 0);
}

function submitGlobalPageSearch(event) {
  if (event) event.preventDefault();
  rememberRecentSearchTerm(getCustomerSearchQuery());
  if (window.trosaDesktop?.isDesktop) {
    delete document.getElementById('globalPageSearch').dataset.previousQuery;
    closeRoomIndex({ skipFocus: true });
  }
  var customerModal = document.getElementById('customerEditModal');
  if (customerModal && customerModal.classList.contains('show') && !customerModalIsDirty('customerEditModal')) {
    closeModal('customerEditModal');
  }
  hideGlobalSearchPreview();
  switchPage('customers');
  setTimeout(function() {
    var input = document.getElementById('globalPageSearch');
    if (input) input.focus();
  }, 0);
}

function initGlobalPageTools() {
  var searchInput = document.getElementById('globalPageSearch');
  if (searchInput) {
    searchInput.addEventListener('input', scheduleGlobalSearchPreview);
    searchInput.addEventListener('compositionstart', function() { searchInput.dataset.composing = '1'; });
    searchInput.addEventListener('compositionend', function() { delete searchInput.dataset.composing; scheduleGlobalSearchPreview(); });
    searchInput.addEventListener('focus', function() {
      if (searchInput.value.trim()) scheduleGlobalSearchPreview();
    });
    searchInput.addEventListener('blur', function() {
      var form = searchInput.closest('.global-page-search');
      if (form && !searchInput.value.trim()) form.classList.remove('has-query');
    });
    searchInput.addEventListener('keydown', function(event) {
      if (event.isComposing || event.keyCode === 229) return;
      var recentsShowing = _searchRecentOpen && !_globalSearchResults.length && !searchInput.value.trim();
      if (event.key === 'ArrowDown' && _globalSearchResults.length) {
        event.preventDefault();
        setGlobalSearchActive(_globalSearchActiveIndex + 1);
      } else if (event.key === 'ArrowUp' && _globalSearchResults.length) {
        event.preventDefault();
        setGlobalSearchActive(_globalSearchActiveIndex - 1);
      } else if (event.key === 'ArrowDown' && recentsShowing && _searchRecentItems.length) {
        event.preventDefault();
        moveSearchRecentActive(1);
      } else if (event.key === 'ArrowUp' && recentsShowing && _searchRecentItems.length) {
        event.preventDefault();
        moveSearchRecentActive(-1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (recentsShowing && _searchRecentActiveIndex >= 0) activateSearchRecentItem(_searchRecentActiveIndex);
        else if (window.trosaDesktop?.isDesktop && _globalSearchResults.length) {
          openGlobalSearchResult(_globalSearchResults[_globalSearchActiveIndex].id);
        } else if (window.trosaDesktop?.isDesktop) {
          // Enter can beat the debounce. Only open the matching, current query.
          var term = searchInput.value.trim();
          if (!term || document.querySelector('#globalSearchPreview.show .global-search-empty:not(.global-search-error)')) return;
          clearTimeout(_globalSearchPreviewTimer);
          var pending = loadGlobalSearchPreview(term);
          var token = _globalSearchPreviewToken;
          pending.then(function() {
            if (isRoomIndexOpen() && token === _globalSearchPreviewToken && _globalSearchResults.length) {
              openGlobalSearchResult(_globalSearchResults[0].id);
            }
          });
        } else submitGlobalPageSearch();
      } else if (event.key === 'Escape') {
        hideGlobalSearchPreview();
      }
    });
  }
  document.addEventListener('click', function(event) {
    var form = document.querySelector('.global-page-search');
    // Retrying focuses the field and replaces the button before this click bubbles.
    if (!form || event.composedPath().includes(form)) return;
    // The two buttons that summon the index open the overlay in the same click;
    // when that click bubbles here it must not clear what opening just showed.
    if (event.target && event.target.closest && event.target.closest('#roomBrand, .room-key')) return;
    hideGlobalSearchPreview();
  });
}

function switchPage(page, options) {
  if (window.trosaDesktop?.isDesktop && page === 'inbox') page = 'dialogue';
  options = options || {};
  if (!options.fromRoute && document.querySelector('#customerEditModal.desktop-customer-reader.show')) {
    if (!closeModal('customerEditModal') || page === 'customers') return;
  }
  if (currentPage && !options.fromRoute) saveAppScrollNow();
  cancelAppScrollRestore();
  if (_cancelTodayTaskDrag) _cancelTodayTaskDrag();
  if (currentUser && page === 'overview' && userPreferences && userPreferences.modules && userPreferences.modules.weekly_overview === false) page = 'dashboard';
  var nextPage = page;
  // 退役页面（新客户池、沟通记录）没有任何导航 / hash / 默认页入口可达：目标 section
  // 不存在或带 hidden 属性时一律退回客户列表，绝不激活空壳，也不调用它的 loader。
  var targetSection = document.getElementById('page-' + nextPage);
  if (!targetSection || targetSection.hasAttribute('hidden')) nextPage = 'customers';
  var navigationToken = ++_pageNavigationToken;
  var updatePageState = function() {
    if (navigationToken !== _pageNavigationToken) return;
    currentPage = nextPage;
    document.querySelectorAll('.page-section').forEach(function(s) { s.classList.remove('active'); });
    var nextSection = document.getElementById('page-' + nextPage);
    if (nextSection) nextSection.classList.add('active');
    document.querySelectorAll('.nav-item').forEach(function(n) {
      n.classList.remove('active');
      n.removeAttribute('aria-current');
    });
    var activeNav = document.querySelector('.nav-item[data-page="' + (nextPage === 'dialogue' ? 'inbox' : nextPage) + '"]');
    if (activeNav) {
      activeNav.classList.add('active');
      activeNav.setAttribute('aria-current', 'page');
    }
    closeRoomIndex({ skipFocus: true });
    updateRoomChrome(nextPage);
    syncInboxTabs(nextPage);
    window.scrollTo({ top: 0, behavior: 'auto' });
    if (window.clearDaylightLit) window.clearDaylightLit();
    if (window.refreshDaylightRest) window.refreshDaylightRest();
  };
  if (nextPage === currentPage) updatePageState();
  else runViewUpdate(updatePageState, 'page');
  // The address follows real navigation; back/forward replays the page without
  // pushing a second entry.
  if (!options.fromRoute) syncAddressForPage(nextPage);
  document.title = (ROOM_PAGE_NAMES[nextPage] || '工作台') + ' - 操作台';
  switch(nextPage) {
    case 'dashboard': loadDashboard(); break;
    case 'inbox': loadInbox(); break;
    case 'dialogue': loadDialogue(options.dialogue); break;
    case 'customers':
      loadCustomers(isLedgerView(customerView) && LD.state === 'ok' ? { preservePosition: true } : undefined);
      break;
    case 'calendar': loadCalendar(); break;
    case 'logs': loadLogs(_logsAction); break;
    case 'settings': loadSettings(); break;
    case 'overview': loadOverview(); break;
  }
  if (!options.fromRoute || options.restoreScroll) {
    _appPageRestoreTimer = setTimeout(function() {
      _appPageRestoreTimer = null;
      if (navigationToken !== _pageNavigationToken || currentPage !== nextPage) return;
      restoreAppScroll();
    }, 80);
  }
  // 切换页面后定位筛选器指示器（延迟确保布局完成）
  setTimeout(function() {
    if (nextPage === 'inbox') updateFilterIndicator(document.getElementById('inboxFilters'));
    else if (nextPage === 'customers') updateFilterIndicator(document.querySelector('.customer-view-chips'));
    else if (nextPage === 'settings') initSettingsSectionNav();
  }, 80);
}

// ========== Room chrome: thin top bar, status bar, summoned index ==========
// There is no resident navigation. Pages, the global search and account actions
// live in one full-screen index layer that the user summons and dismisses.
var ROOM_PAGE_NAMES = {
  dashboard: '今天', inbox: 'Inbox', dialogue: 'Inbox', customers: '客户', overview: '本周工作',
  calendar: '跟进日历', logs: '操作日志', settings: '设置'
};
var _roomIndexReturnFocus = null;
var _roomIndexCloseTimer = null;

function roomDateText() {
  var weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return '今天 ' + localDateString() + ' · ' + weekdays[new Date().getDay()];
}

// The status bar carries one quiet line: what the current page is waiting on.
function setRoomStatus(label, value) {
  var labelEl = document.getElementById('roomBotLabel');
  var valueEl = document.getElementById('roomBotValue');
  var dateEl = document.getElementById('roomBotDate');
  if (labelEl) labelEl.textContent = label || '';
  if (valueEl) valueEl.textContent = value || '';
  if (dateEl) dateEl.textContent = roomDateText();
}

function updateRoomChrome(page) {
  var nameEl = document.getElementById('roomPageName');
  if (nameEl) nameEl.textContent = ROOM_PAGE_NAMES[page] || '';
  document.documentElement.dataset.roomPage = page || '';
  if (page !== 'dashboard') setRoomStatus(ROOM_PAGE_NAMES[page] || '', '');
  else updateTodayRoomStatus();
}

// ========== URL routing ==========
// One address per page. switchPage renders the page; this layer keeps the
// address bar in sync and replays browser back / forward. Filters that change
// the list live in the query string; scroll, the open tab and drafts stay in
// local storage so they never clutter a shared link.
var APP_PAGE_PATHS = {
  dashboard: '/today', inbox: '/inbox', dialogue: '/inbox?tab=dialogue',
  customers: '/customers', calendar: '/calendar',
  logs: '/logs', overview: '/weekly', settings: '/settings'
};
var APP_PATH_PAGES = {
  '/today': 'dashboard', '/inbox': 'inbox', '/customers': 'customers',
  '/calendar': 'calendar', '/logs': 'logs',
  '/weekly': 'overview', '/settings': 'settings'
};
// A customer workspace is addressed by the customer's name; a numeric segment
// is still read as the id, so links written before names keep working.
var APP_CUSTOMER_PATH = /^\/customers\/([^/]+)\/?$/;
var CUSTOMER_FILTER_KEYS = [
  'country', 'business_role', 'field', 'level', 'has_judgment', 'next_state',
  'days_min', 'days_max', 'last_from', 'last_to', 'tag', 'source'
];
var _applyingPopState = false;
var _customersListRoute = '/customers';
var _logsAction = 'all';
// True while the shared weekly board is the screen a visitor arrived on.  Its
// address (/weekly) is not a deep link into an account, so signing in from it
// starts the personal workbench at 今天 instead of replaying the board.
var _loginFromOverviewBoard = false;
var _routeScrollSaveTimer = null;
var _appScrollRestoreTimer = null;
var _appPageRestoreTimer = null;
var _appScrollRestoreToken = 0;

if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';

function appRouteFromLocation() {
  var path = window.location.pathname || '/';
  var search = window.location.search || '';
  var detail = APP_CUSTOMER_PATH.exec(path);
  if (detail) {
    var segment = detail[1];
    try { segment = decodeURIComponent(segment); } catch (e) {}
    return { page: 'customers', customerId: /^\d+$/.test(segment) ? Number(segment) : 0,
             customerRef: segment, search: search };
  }
  var page = APP_PATH_PAGES[path] || '';
  if (!page && path === '/') page = 'dashboard';
  // 沟通记录页已移除；旧地址回落到今天，由 showApp() 把地址换回 /today。
  if (path === '/history' || path === '/history/') page = 'dashboard';
  if (page === 'inbox' && new URLSearchParams(search).get('tab') === 'dialogue') page = 'dialogue';
  return { page: page, customerId: 0, customerRef: '', search: search };
}

function customerNameOf(customer) {
  return String((customer && customer.name) || '').replace(/\s+/g, ' ').trim()
    || String((customer && customer.company) || '').replace(/\s+/g, ' ').trim();
}

// The readable half of a customer address.  A name that looks like a number (or
// already ends in one) carries its id too, so the segment can never be mistaken
// for a different customer's id.  A name with a slash cannot be one path
// segment, so that customer keeps the id address.
function customerAddressUrl(customer) {
  if (!customer || !customer.id) return '/customers';
  var name = customerNameOf(customer) || ('客户-' + customer.id);
  if (window.trosaDesktop?.isDesktop || name.indexOf('/') >= 0) return '/customers/' + customer.id;
  if (/^\d+$/.test(name) || /-\d+$/.test(name)) name += '-' + customer.id;
  return '/customers/' + encodeURIComponent(name);
}

async function findCustomerIdByName(name) {
  var payload = await api('/api/customers?search=' + encodeURIComponent(name), {
    silentError: true, retryAttempts: 2
  });
  var list = (payload && payload.customers) || [];
  var exact = list.filter(function(customer) { return customerNameOf(customer) === name; });
  return exact.length ? Number(exact[0].id) : 0;
}

// Resolve whatever the address carries to the one customer it names.  Names are
// what the address shows; ids still resolve directly, and a name that carries
// its id (a duplicated name) is checked against that id before use.
async function resolveCustomerAddress(ref) {
  var value = String(ref || '').trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value);
  var byName = await findCustomerIdByName(value);
  if (byName) return byName;
  var suffix = /^(.+)-(\d+)$/.exec(value);
  if (suffix) {
    var candidate = Number(suffix[2]);
    try {
      var customer = await api('/api/customers/' + candidate + '/summary', { silentError: true });
      if (customer && customerNameOf(customer) === suffix[1]) return candidate;
    } catch (e) {}
  }
  var missing = new Error('客户不存在或已归档');
  missing.status = 404;
  throw missing;
}

async function openCustomerAddress(ref, options) {
  try {
    var id = await resolveCustomerAddress(ref);
    if (!id) throw new Error('客户不存在或已归档');
    var modal = document.getElementById('customerEditModal');
    var loadedId = Number((document.getElementById('editCustomerId') || {}).value || 0);
    if (modal && modal.classList.contains('show') && loadedId === id) return;
    await openEditModal(id, options || { fromRoute: true });
  } catch (e) {
    showToast(e && e.message ? e.message : '客户不存在或已归档', 'error');
    closeCustomerRouteToList();
    if (currentPage !== 'customers') switchPage('customers', { fromRoute: true });
  }
}

function routeUrlForPage(page) {
  return APP_PAGE_PATHS[page] || '/today';
}

function currentLocationUrl() {
  return window.location.pathname + window.location.search + window.location.hash;
}

function pushAppRoute(url) {
  if (!url || url === currentLocationUrl()) return;
  try { window.history.pushState({ trosaRoute: true }, '', url); } catch (e) {}
}

function replaceAppRoute(url) {
  if (!url || url === currentLocationUrl()) return;
  try { window.history.replaceState({ trosaRoute: true }, '', url); } catch (e) {}
}

function appScrollKey() {
  var uid = currentUser && (typeof currentUser === 'object' ? currentUser.id : currentUser) || '';
  return 'tradeos.scroll:' + uid + ':' + window.location.pathname;
}

function saveAppScrollNow() {
  try { window.sessionStorage.setItem(appScrollKey(), String(window.scrollY || 0)); } catch (e) {}
}

function readSavedAppScroll() {
  try {
    var raw = window.sessionStorage.getItem(appScrollKey());
    return raw === null ? null : Number(raw);
  } catch (e) { return null; }
}

function cancelAppScrollRestore() {
  if (_appScrollRestoreTimer) clearTimeout(_appScrollRestoreTimer);
  if (_appPageRestoreTimer) clearTimeout(_appPageRestoreTimer);
  _appScrollRestoreTimer = null;
  _appPageRestoreTimer = null;
  _appScrollRestoreToken++;
}

function restoreAppScroll() {
  var saved = readSavedAppScroll();
  if (_appScrollRestoreTimer) clearTimeout(_appScrollRestoreTimer);
  _appScrollRestoreTimer = null;
  var restoreToken = ++_appScrollRestoreToken;
  var restoreKey = appScrollKey();
  if (saved === null || !isFinite(saved)) return;
  window.scrollTo({ top: saved, behavior: 'auto' });
  // Lists may finish rendering after the first frame; don't undo a newer scroll
  // position or a navigation that happened while that render was in flight.
  _appScrollRestoreTimer = setTimeout(function() {
    _appScrollRestoreTimer = null;
    if (restoreToken !== _appScrollRestoreToken || restoreKey !== appScrollKey() || readSavedAppScroll() !== saved) return;
    window.scrollTo({ top: saved, behavior: 'auto' });
  }, 320);
}

window.addEventListener('wheel', cancelAppScrollRestore, { passive: true });
window.addEventListener('touchstart', cancelAppScrollRestore, { passive: true });
window.addEventListener('pointerdown', cancelAppScrollRestore, { passive: true });
window.addEventListener('keydown', function(event) {
  if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) cancelAppScrollRestore();
}, true);

// The address bar follows the page unless a page already owns it.
function syncAddressForPage(page) {
  var customerModal = document.getElementById('customerEditModal');
  if (page === 'customers' && customerModal && customerModal.classList.contains('show')) return;
  pushAppRoute(routeUrlForPage(page));
}

function applyRouteQuery(route) {
  if (!route) return;
  var params = new URLSearchParams(route.search || '');
  if (route.page === 'customers' || route.customerId) {
    var input = document.getElementById('globalPageSearch');
    if (input) input.value = params.get('search') || '';
    customerView = params.get('view') || 'all';
    customerSort = isLedgerSort(params.get('sort')) ? params.get('sort') : 'recent';
    syncLedgerSortControl();
    customerPage = Math.max(1, Number(params.get('page')) || 1);
    customerFilters = {};
    CUSTOMER_FILTER_KEYS.forEach(function(key) {
      var value = params.get(key);
      if (value) customerFilters[key] = value;
    });
    setCustomerFilterInputs(customerFilters);
    document.querySelectorAll('.customer-view-chip').forEach(function(chip) {
      chip.classList.toggle('active', chip.dataset.view === customerView);
    });
  } else if (route.page === 'logs') {
    _logsAction = params.get('action') || 'all';
  } else if (route.page === 'calendar') {
    var month = /^(\d{4})-(\d{2})$/.exec(params.get('month') || '');
    if (month) {
      calendarYear = Number(month[1]);
      calendarMonth = Number(month[2]) - 1;
    }
  }
}

function customersRouteUrl() {
  var params = new URLSearchParams();
  var search = getCustomerSearchQuery();
  if (search) params.set('search', search);
  if (customerView && customerView !== 'all') params.set('view', customerView);
  if (customerSort && customerSort !== 'recent') params.set('sort', customerSort);
  if (customerPage > 1) params.set('page', String(customerPage));
  Object.keys(customerFilters || {}).forEach(function(key) {
    if (customerFilters[key] !== '' && customerFilters[key] != null) params.set(key, customerFilters[key]);
  });
  var query = params.toString();
  return '/customers' + (query ? '?' + query : '');
}

// Keeps the list address current without adding a history entry per keystroke.
function syncCustomersRoute() {
  var url = customersRouteUrl();
  _customersListRoute = url;
  if (_applyingPopState) return;
  // While one customer's workspace is on screen the detail address owns the
  // URL; the list keeps its own address for when the workspace closes.
  if (APP_CUSTOMER_PATH.test(window.location.pathname)) return;
  replaceAppRoute(url);
}

function syncLogsRoute(action) {
  _logsAction = action || 'all';
  if (_applyingPopState) return;
  replaceAppRoute('/logs' + (_logsAction !== 'all' ? '?action=' + encodeURIComponent(_logsAction) : ''));
}

function syncCalendarRoute() {
  if (_applyingPopState) return;
  var now = new Date();
  var isThisMonth = calendarYear === now.getFullYear() && calendarMonth === now.getMonth();
  var month = calendarYear + '-' + String(calendarMonth + 1).padStart(2, '0');
  replaceAppRoute('/calendar' + (isThisMonth ? '' : '?month=' + month));
}

function closeCustomerRouteToList() {
  if (customerWorkspaceReturnsToday()) {
    replaceAppRoute('/today');
    return;
  }
  var target = _customersListRoute || '/customers';
  replaceAppRoute(target);
}

window.addEventListener('popstate', function() {
  var route = appRouteFromLocation();
  _applyingPopState = true;
  try {
    var customerModal = document.getElementById('customerEditModal');
    var modalOpen = !!(customerModal && customerModal.classList.contains('show'));
    if (route.page === 'dashboard' && history.state?.reminderId && window.deskAgenda) {
      if (modalOpen && !closeModal('customerEditModal')) return;
      window.deskAgenda.locate(history.state.reminderId);
      switchPage('dashboard',{fromRoute:true});
      return;
    }
    if (route.customerRef) {
      applyRouteQuery(route);
      switchPage('customers', { fromRoute: true, restoreScroll: true });
      openCustomerAddress(route.customerRef, { fromRoute: true });
    } else {
      if (modalOpen) closeModal('customerEditModal', true);
      applyRouteQuery(route);
      switchPage(route.page || 'dashboard', { fromRoute: true, restoreScroll: true });
    }
  } finally {
    setTimeout(function() { _applyingPopState = false; }, 0);
  }
});

window.addEventListener('scroll', function() {
  clearTimeout(_routeScrollSaveTimer);
  _routeScrollSaveTimer = setTimeout(function() {
    if (currentPage) saveAppScrollNow();
  }, 200);
}, { passive: true });

// The web view keeps separate tabs. Desktop displays both sources together.
var _inboxOtherCount = 0;

function syncInboxTabs(page) {
  var strip = document.getElementById('inboxTabs');
  if (!strip) return;
  var inInbox = page === 'inbox' || page === 'dialogue';
  strip.hidden = !!window.trosaDesktop?.isDesktop || !inInbox || !_inboxOtherCount;
  if (strip.hidden) return;
  strip.querySelectorAll('[data-inbox-tab]').forEach(function(tab) {
    var on = tab.dataset.inboxTab === page;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function setInboxOtherCount(count) {
  var previous = _inboxOtherCount;
  _inboxOtherCount = Number(count || 0);
  if (window.trosaDesktop?.isDesktop && previous !== _inboxOtherCount) {
    renderDialogueOverview();
    updateTodayDialogueEntry();
  }
  var tabCount = document.getElementById('inboxOtherCount');
  if (tabCount) tabCount.textContent = _inboxOtherCount ? String(_inboxOtherCount) : '';
  syncInboxTabs(currentPage);
  updateInboxNavCount();
}

function updateInboxNavCount() {
  var nav = document.getElementById('inboxNavCount');
  var total = _inboxOtherCount + (typeof dialogueAwaitingCount === 'function' ? dialogueAwaitingCount() : 0);
  if (nav) setWritten(nav, total || '');
  var badge = document.getElementById('desktopInboxCount');
  if (badge) badge.textContent = total > 99 ? '99+' : String(total || '');
}

// The index's "Inbox" always opens the dialogue with sela.
function openInboxRoom() {
  switchPage('dialogue');
}

function isRoomIndexOpen() {
  var layer = document.getElementById('roomIndex');
  return !!layer && !layer.hidden;
}

function setRoomIndexOpen(isOpen, options) {
  var layer = document.getElementById('roomIndex');
  if (!layer) return;
  if (isOpen && _roomIndexCloseTimer) {
    clearTimeout(_roomIndexCloseTimer);
    _roomIndexCloseTimer = null;
  }
  if (!!isOpen === !layer.hidden) return;
  var brand = document.getElementById('roomBrand');
  if (window.trosaDesktop?.isDesktop) {
    if (isOpen && !currentUser) return;
    var field = document.getElementById('globalPageSearch');
    if (isOpen) field.dataset.previousQuery = field.value;
    else if (field.dataset.previousQuery !== undefined) {
      field.value = field.dataset.previousQuery;
      delete field.dataset.previousQuery;
    }
    if (isOpen) document.querySelectorAll('.desktop-actions:popover-open').forEach(function(menu) {
      if (menu instanceof HTMLElement) menu.hidePopover();
    });
    brand = document.querySelector('#roomTop .room-key');
    if (isOpen && toolsMenu.matches(':popover-open')) {
      toolsMenu.hidePopover();
      more.focus();
    }
    if (isOpen) _roomIndexReturnFocus = document.activeElement;
    var activeDialog = document.querySelector('.modal-overlay.show:not([inert])');
    if (isOpen && activeDialog) {
      activeDialog.dataset.searchBlocked = 'true';
      activeDialog.setAttribute('inert', '');
    } else if (!isOpen) {
      document.querySelectorAll('[data-search-blocked]').forEach(function(dialog) {
        delete dialog.dataset.searchBlocked;
        dialog.removeAttribute('inert');
      });
    }
  }
  layer.hidden = !isOpen;
  if (!isOpen) {
    var indexForm = layer.querySelector('.global-page-search');
    if (indexForm) {
      indexForm.style.removeProperty('--dl-recents-space');
      indexForm.classList.remove('has-query');
    }
  }
  layer.classList.remove('is-closing');
  layer.classList.toggle('is-open', !!isOpen);
  if (!isOpen && !window.trosaDesktop?.isDesktop && !_motionReduced && !isMotionLite()) {
    // Keep the layer on screen for a short fade-out after hidden is set, so
    // sighted users do not see it vanish in a single frame. Pointer events and
    // focus semantics already treat it as closed.
    layer.classList.add('is-closing');
    _roomIndexCloseTimer = setTimeout(function() {
      _roomIndexCloseTimer = null;
      layer.classList.remove('is-closing');
    }, 170);
  }
  document.documentElement.classList.toggle('room-index-open', !!isOpen);
  // While the index is up the room behind it must not take clicks or focus.
  ['roomMain', 'roomTop', 'roomBot'].forEach(function(id) {
    var el = document.getElementById(id);
    if (!el) return;
    if (isOpen) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  });
  if (brand) brand.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  if (isOpen) {
    var origin = window.trosaDesktop?.isDesktop ? _roomIndexReturnFocus : document.activeElement;
    _roomIndexReturnFocus = origin && origin !== document.body ? origin : brand;
    var input = document.getElementById('globalPageSearch');
    if (input) { input.focus(); input.select(); }
    if (!input || !input.value.trim()) {
      clearTimeout(_globalSearchPreviewTimer);
      _globalSearchPreviewTimer = null;
      loadGlobalSearchPreview('');
    }
  } else {
    hideGlobalSearchPreview();
    var target = _roomIndexReturnFocus;
    _roomIndexReturnFocus = null;
    if (!(options && options.skipFocus) && target && target.isConnected && target.focus) target.focus({ preventScroll: true });
  }
}

function openRoomIndex() { setRoomIndexOpen(true); }
function closeRoomIndex(options) { setRoomIndexOpen(false, options); }
function toggleRoomIndex() { setRoomIndexOpen(!isRoomIndexOpen()); }
// Older call sites and tests still use the drawer names.
function closeSidebar() { closeRoomIndex(); }
function toggleSidebar() { toggleRoomIndex(); }

function isTypingTarget(node) {
  if (!node || !node.tagName) return false;
  var tag = node.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || !!node.isContentEditable;
}

document.addEventListener('keydown', function(e) {
  var key = e.key;
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && key && key.toLowerCase() === 'k') {
    e.preventDefault();
    toggleRoomIndex();
    return;
  }
  if (key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isTypingTarget(e.target) &&
      !isRoomIndexOpen() && !document.querySelector('.modal-overlay.show')) {
    e.preventDefault();
    openRoomIndex();
    return;
  }
  if (key === 'Escape' && isRoomIndexOpen()) {
    // The index sits above every modal, so it is dismissed first.
    e.preventDefault();
    e.stopImmediatePropagation();
    closeRoomIndex();
    return;
  }
  // Keep focus inside the index while it is open.
  if (key === 'Tab' && isRoomIndexOpen()) {
    var layer = document.getElementById('roomIndex');
    var focusable = Array.prototype.slice.call(layer.querySelectorAll('button, [href], input, [tabindex]:not([tabindex="-1"])'))
      .filter(function(el) { return !el.disabled && el.offsetParent !== null; });
    if (!focusable.length) return;
    var first = focusable[0];
    var last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

(function bindRoomIndexChrome() {
  var hint = document.getElementById('roomKeyHint');
  if (hint && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')) hint.textContent = '⌘ K';
  var layer = document.getElementById('roomIndex');
  // Clicking the empty paper around the index closes it, like the room's own dim.
  if (layer) layer.addEventListener('click', function(event) {
    if (event.target === layer || event.target.classList.contains('room-index-inner')) closeRoomIndex();
  });
  setRoomStatus('今天', '');
})();

document.addEventListener('keydown', function(e) {
  if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
  var item = e.target && e.target.closest ? e.target.closest('.nav-item[role="button"]') : null;
  if (!item) return;
  e.preventDefault();
  item.click();
});

// ========== SETTINGS SECTION NAVIGATION ==========
// Keep panels mounted so switching sections never discards a draft.
// Availability comes from the role and module controls, separately from selection.
function initSettingsSectionNav(requested) {
  var root = document.getElementById('page-settings');
  if (!root) return;
  var picker = root.querySelector('#settingsPicker');
  var buttons = root.querySelectorAll('[data-settings-target]');
  var panels = root.querySelectorAll('[data-settings-section]');
  var selected = requested || picker.value || 'personal';
  var choices = [];
  buttons.forEach(function(button) {
    var key = button.dataset.settingsTarget;
    var panel = root.querySelector('[data-settings-section="' + key + '"]');
    button.hidden = !panel || panel.style.display === 'none' || panel.classList.contains('module-hidden');
    if (!button.hidden) choices.push(new Option(button.textContent.trim(), key));
    if (panel) button.setAttribute('aria-controls', panel.id);
  });
  if (typeof updateSettingsNavGroups === 'function') updateSettingsNavGroups();
  if (!choices.some(function(option) { return option.value === selected; })) selected = 'personal';
  picker.replaceChildren(...choices);
  picker.value = selected;
  buttons.forEach(function(button) {
    var active = button.dataset.settingsTarget === selected;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-current', active ? 'true' : 'false');
  });
  panels.forEach(function(panel) { panel.hidden = panel.dataset.settingsSection !== selected; });
}

function scrollToSettingsSection(id) {
  initSettingsSectionNav(id);
  window.scrollTo({top: 0, behavior: 'instant'});
}

function markPreferenceChange() {
  document.querySelector('#settings-section-personal .btn-primary').textContent = window.trosaDesktop?.isDesktop ? '保存' : '保存更改';
}

function openGlobalSearch() {
  // The search box lives in the summoned index layer; opening it focuses the box.
  openRoomIndex();
}

function openTodayPrimaryAction() {
  var selected = document.querySelector('#todayReminders .today-task-row.selected');
  var reminderId = selected ? Number(selected.dataset.reminderId) : Number((dashboardReminders[0] || {}).id || 0);
  var reminder = (dashboardReminders || []).find(function(item) { return Number(item.id) === reminderId; });
  if (reminder) { openReminderCommunicationConfirm(reminder); return; }
  showToast('今天没有需要记录的到期事项', 'info');
}

function updateSidebarIdentity() {
  if (window.trosaDesktop?.isDesktop) document.getElementById('roomTop').classList.toggle('account-free', !currentUser);
  var name = currentUser && (currentUser.name || currentUser.label || currentUser.id) || '当前用户';
  var label = document.getElementById('sidebarUserName');
  if (label) label.textContent = name;
  syncAccountButton();
}

// 导航里同一个按钮：已登录时是“退出登录”（真正结束服务器上的登录，
// 避免共用电脑上刷新就回到上一个人的账号），只看周报时是“登录”。
function syncAccountButton() {
  var button = document.getElementById('accountButton');
  if (!button) return;
  var text = currentUser ? '退出登录' : '登录';
  button.setAttribute('aria-label', text);
  button.title = text;
  var label = button.querySelector('.sidebar-tool-label');
  if (label) label.textContent = text;
  button.dataset.tip = text;
  var icon = button.querySelector('.ui-icon');
  if (icon) icon.remove();
  if (currentUser) button.insertAdjacentHTML('afterbegin', uiIcon('sign-out'));
}

async function accountButtonAction() {
  if (!currentUser) {
    // 办公网里刷新后总是先进周报，此时服务器上可能还留着上一个人的登录：
    // 顺手结束它。周报网关会拒绝这个请求（405），不影响进入账号选择。
    try {
      await fetch('/api/auth/logout', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
    } catch (error) {}
    showLogin();
    return;
  }
  try {
    var resp = await fetch('/api/auth/logout', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    if (!resp.ok) throw new Error('logout ' + resp.status);
  } catch (error) {
    showToast('退出没有成功，请检查网络后再试', 'error');
    return;
  }
  showLogin();
}

// ========== API Helper ==========
var _pageVersion = '';
var _lastVersionCheck = 0;
var _pendingVersionRefresh = false;
var _connectionState = 'online';
var _connectionRestoreTimer = null;
var _connectionOfflineTimer = null;
var _networkFailureCount = 0;
var _connectionRecoveryPromise = null;
var _connectionHiddenAt = 0;
var _connectionLastViewRefreshAt = 0;
function setConnectionStatus(state, message, retry) {
  var el = document.getElementById('connectionStatus'); var text = document.getElementById('connectionStatusText');
  var retryButton = document.getElementById('connectionStatusRetry');
  if (!el || !text) return;
  var showRetry = state === 'offline' && typeof retry === 'function';
  if (retryButton) {
    retryButton.hidden = !showRetry;
    retryButton.disabled = false;
    retryButton.onclick = showRetry ? function() {
      retryButton.hidden = true;
      retry();
    } : null;
  }
  var showOffline = function() {
    text.textContent = message || '网络中断，正在重连…';
    el.hidden = false;
    el.classList.remove('is-restored');
    clearTimeout(_connectionRestoreTimer);
    // 能让用户自己重试的提示条要一直留着，直到连接真的回来。
    if (!showRetry) _connectionRestoreTimer = setTimeout(function() { el.hidden = true; el.classList.remove('is-blocking'); }, 6000);
  };
  if (state === 'offline') {
    clearTimeout(_connectionOfflineTimer);
    // 只有启动阶段或带重试按钮的提示条才允许压过 CSS 里的“静默恢复”规则。
    el.classList.toggle('is-blocking', !!(showRetry || !currentUser));
    // 启动阶段（还没有进入任何人的工作台）没有页面可看，立即说明正在重连；
    // 已经在用的人只在抖动超过 1 秒后才看到提示，避免闪一下。
    if (showRetry || !currentUser) {
      // 这条提示可能是重新连上服务的唯一入口：页面其余部分可能因为打开的弹窗而
      // inert，不能把按钮一起困在里面。
      el.removeAttribute('inert');
      showOffline();
    } else {
      _connectionOfflineTimer = setTimeout(showOffline, 1200);
    }
  }
  else if (state === 'restored') { text.textContent = '连接已恢复'; el.hidden = false; el.classList.add('is-restored'); clearTimeout(_connectionRestoreTimer); _connectionRestoreTimer = setTimeout(function() { el.hidden = true; el.classList.remove('is-blocking'); }, 1800); }
  else { clearTimeout(_connectionOfflineTimer); el.hidden = true; el.classList.remove('is-blocking'); }
  _connectionState = state;
}
window.addEventListener('offline', function() { setConnectionStatus('offline'); });
window.addEventListener('online', function() { verifyConnectionAfterResume(false); });

// ---- 统一操作状态（用户主动写入的全局反馈）----
// 所有用户触发的写操作，无论有没有专属按钮，都必须让用户看到“处理中 → 已保存 /
// 失败 + 重试”。这里只维护全局状态位，复用 connection-status 的视觉与
// aria-live；按钮态仍由 setActionFeedback 负责，成功/失败文案与重试在 finish 时
// 收口。失败时状态位保持可见并由调用方回滚本地 UI，避免前端长期停留在乐观假象。
var _actionStatusPending = {};
var _actionStatusResult = null;
var _actionStatusSeq = 0;
var _actionStatusTimer = null;

function renderActionStatus() {
  var el = document.getElementById('actionStatus');
  var text = document.getElementById('actionStatusText');
  var retry = document.getElementById('actionStatusRetry');
  if (!el || !text || !retry) return;
  el.classList.remove('is-success', 'is-error');
  retry.hidden = true;
  retry.onclick = null;
  var pendingIds = Object.keys(_actionStatusPending);
  if (pendingIds.length) {
    text.textContent = pendingIds.length > 1
      ? '正在保存 ' + pendingIds.length + ' 项…'
      : (_actionStatusPending[pendingIds[0]] || '正在保存…');
    el.hidden = false;
    return;
  }
  if (!_actionStatusResult) { el.hidden = true; return; }
  el.classList.add(_actionStatusResult.state === 'error' ? 'is-error' : 'is-success');
  text.textContent = _actionStatusResult.message || (_actionStatusResult.state === 'error' ? '未保存' : '已保存');
  if (_actionStatusResult.retry) {
    retry.hidden = false;
    retry.onclick = function() {
      var retryAction = _actionStatusResult.retry;
      _actionStatusResult = null;
      renderActionStatus();
      if (typeof retryAction === 'function') retryAction();
    };
  }
  el.hidden = false;
}

// 开始一个用户操作：返回操作 id，供 finishActionStatus 结算。多个操作并行时
// 显示聚合计数，只有最后一个完成后才展示成功。
function beginActionStatus(id, message) {
  if (!id) id = 'action-' + (++_actionStatusSeq);
  _actionStatusPending[id] = message || '正在保存…';
  _actionStatusResult = null;
  if (_actionStatusTimer) { clearTimeout(_actionStatusTimer); _actionStatusTimer = null; }
  renderActionStatus();
  return id;
}

// 结算一个用户操作。state: 'success' | 'error'。失败时保持可见并可选提供重试动作；
// 成功在最后一个待处理操作结束后短暂展示后自动隐藏。
function finishActionStatus(id, state, message, retry) {
  if (id) delete _actionStatusPending[id];
  var stillPending = Object.keys(_actionStatusPending).length > 0;
  if (state === 'error') {
    _actionStatusResult = { state: 'error', message: message || '未保存', retry: retry || null };
  } else if (!stillPending && !(_actionStatusResult && _actionStatusResult.state === 'error')) {
    // 并行操作里只要有一个失败，就不能被后到的成功掩盖。
    _actionStatusResult = { state: 'success', message: message || '已保存', retry: null };
    if (_actionStatusTimer) clearTimeout(_actionStatusTimer);
    _actionStatusTimer = setTimeout(function() {
      _actionStatusResult = null;
      _actionStatusTimer = null;
      renderActionStatus();
    }, 2200);
  }
  renderActionStatus();
}

// 退出登录 / 切换账号时清空，避免把上一个用户的失败状态留在屏幕上。
function resetActionStatus() {
  _actionStatusPending = {};
  _actionStatusResult = null;
  if (_actionStatusTimer) { clearTimeout(_actionStatusTimer); _actionStatusTimer = null; }
  renderActionStatus();
}

function refreshViewAfterConnectionRestore() {
  if (!currentUser || document.hidden || document.querySelector('.modal-overlay.show')) return;
  var now = Date.now();
  if (now - _connectionLastViewRefreshAt < 5000) return;
  _connectionLastViewRefreshAt = now;
  scheduleGlobalSync();
}

function verifyConnectionAfterResume(refreshView) {
  if (document.hidden) return Promise.resolve(false);
  if (_connectionRecoveryPromise) return _connectionRecoveryPromise;
  _connectionRecoveryPromise = (async function() {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timeout = setTimeout(function() { if (controller) controller.abort(); }, 5000);
    try {
      // A fresh lightweight request verifies the server after a laptop wake;
      // navigator.onLine alone cannot detect a stale Wi-Fi or Tunnel route.
      var response = await fetch('/api/network/ping', {
        credentials: 'include', cache: 'no-store', signal: controller ? controller.signal : undefined
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      await response.json();
      var hadInterruptedConnection = _connectionState === 'offline' || _networkFailureCount > 0;
      _networkFailureCount = 0;
      if (hadInterruptedConnection) setConnectionStatus('restored');
      if (refreshView) refreshViewAfterConnectionRestore();
      return true;
    } catch (error) {
      _networkFailureCount = Math.max(1, _networkFailureCount + 1);
      setConnectionStatus('offline', '服务正在恢复，请稍候…');
      return false;
    } finally {
      clearTimeout(timeout);
      _connectionRecoveryPromise = null;
    }
  })();
  return _connectionRecoveryPromise;
}

document.addEventListener('visibilitychange', function() {
  if (document.hidden) {
    _connectionHiddenAt = Date.now();
    return;
  }
  var hiddenFor = _connectionHiddenAt ? Date.now() - _connectionHiddenAt : 0;
  _connectionHiddenAt = 0;
  // A short tab switch does not need a full page refresh. A display/system
  // sleep does, and it is safe because open editing dialogs are left intact.
  verifyConnectionAfterResume(hiddenFor >= 3000);
});

async function checkVersion() {
  // 桌面 App 自带软件更新（检查→下载→重启替换），页面里的「有新版本」只是
  // 刷新网页壳子，在桌面端没有意义，还会压住页面标题。只在网页端保留。
  if (window.trosaDesktop?.isDesktop) return;
  var now = Date.now();
  if (now - _lastVersionCheck < 5000) return;
  _lastVersionCheck = now;
  var meta = document.querySelector('meta[name="app-version"]');
  _pageVersion = meta ? meta.content : '';
  try {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timeout = setTimeout(function() { if (controller) controller.abort(); }, 800);
    var resp = await fetch('/api/version', { credentials: 'include', signal: controller ? controller.signal : undefined });
    clearTimeout(timeout);
    var data = await resp.json();
    if (data.version && _pageVersion && data.version !== _pageVersion) {
      _pendingVersionRefresh = true;
      maybeShowVersionRefresh();
    }
  } catch(e) {}
}

// A new build is announced, never forced.  One quiet pill offers to update;
// the page only reloads when the person clicks it, and 「稍后」 puts the pill
// away until the next page load.  Nothing reloads behind someone mid-task.
var _versionNoticeShown = false;
var _versionNoticeDismissed = false;

function reloadForNewVersion() {
  persistCustomerDraftNow();
  saveAppScrollNow();
  location.reload();
}

function hideVersionNotice() {
  var bar = document.getElementById('versionNotice');
  if (!bar) return;
  bar.classList.remove('show');
  setTimeout(function() { if (bar.parentNode) bar.parentNode.removeChild(bar); }, 200);
}

function showVersionNotice() {
  if (_versionNoticeShown || _versionNoticeDismissed || !document.body) return;
  _versionNoticeShown = true;
  var bar = document.createElement('div');
  bar.id = 'versionNotice';
  bar.className = 'version-notice';
  bar.setAttribute('role', 'status');
  bar.innerHTML = '<span>有新版本</span>' +
    '<button type="button" class="version-later">稍后</button>' +
    '<button type="button" class="version-update">更新</button>';
  bar.querySelector('.version-update').addEventListener('click', reloadForNewVersion);
  bar.querySelector('.version-later').addEventListener('click', function() {
    _versionNoticeDismissed = true;
    hideVersionNotice();
  });
  document.body.appendChild(bar);
  requestAnimationFrame(function() { bar.classList.add('show'); });
}

function maybeShowVersionRefresh() {
  showVersionNotice();
}

// 桌面 App 自身的新版：只有下载好、可以立刻装上时才出现。底部一条，说清版本和
// 后果——「重启更新」重开后回到这一页；「退出时更新」不再打扰，正常退出时换上。
var _desktopUpdateVersion = '';

function showDesktopUpdateBar(version) {
  if (!window.trosaDesktop?.isDesktop || !document.body) return;
  var label = String(version || '').trim();
  if (label) _desktopUpdateVersion = label;
  var copy = _desktopUpdateVersion
    ? '新版 ' + _desktopUpdateVersion + ' 已就绪，重启后回到这一页。'
    : '新版已下载好，重启后回到这一页。';
  var bar = document.getElementById('desktopUpdateBar');
  if (bar) {
    bar.querySelector('.update-bar-copy').textContent = copy;
    bar.classList.add('show');
    return;
  }
  bar = document.createElement('div');
  bar.id = 'desktopUpdateBar';
  bar.className = 'update-bar';
  bar.setAttribute('role', 'status');
  var text = document.createElement('span');
  text.className = 'update-bar-copy';
  text.textContent = copy;
  var later = document.createElement('button');
  later.type = 'button';
  later.className = 'update-bar-later';
  later.textContent = '退出时更新';
  var restart = document.createElement('button');
  restart.type = 'button';
  restart.className = 'update-bar-restart';
  restart.textContent = '重启更新';
  restart.addEventListener('click', async function() {
    if (restart.disabled) return;
    restart.disabled = later.disabled = true;
    try {
      var result = await window.trosaDesktop.installUpdate();
      if (result?.ok) bar.classList.remove('show');
      else showToast(result?.message || '启动更新失败', 'error');
    } catch (error) {
      showToast('启动更新失败', 'error');
    } finally { restart.disabled = later.disabled = false; }
  });
  later.addEventListener('click', function() {
    bar.classList.remove('show');
    showToast('关掉 App 时自动换上新版', 'info');
  });
  bar.appendChild(text);
  bar.appendChild(later);
  bar.appendChild(restart);
  document.body.appendChild(bar);
  requestAnimationFrame(function() { bar.classList.add('show'); });
}

function isTransientApiStatus(status) {
  return [408, 425, 429, 500, 502, 503, 504, 521, 522, 523, 524].indexOf(Number(status)) >= 0;
}

function isApiNetworkError(error) {
  return !!error && ['AbortError'].indexOf(error.name) < 0 &&
    (error.name === 'TypeError' || error.name === 'NetworkError' || error.message === 'Failed to fetch');
}

function waitForApiRetry(delay) {
  return new Promise(function(resolve) { setTimeout(resolve, delay); });
}

// ---- 写入单飞（transport-level dedupe）----
// 所有写请求都经过 api()，这里是防重复提交的统一咽喉：同 method+URL+body 的
// 非 GET 请求在第一个还在途中时，后续调用共享同一个 Promise，不再发出第二个
// 网络请求。这样“双击 / 回车+点击 / 无按钮路径重复触发”在任何现有与未来新增
// 的写入口上都只会产生一次写入；handler 层的 beginWrite/setActionFeedback 仍
// 负责按钮态与提示，不再单独承担正确性。
var _pendingMutations = {};
/**
 * @typedef {{
 *   method?: string,
 *   body?: any,
 *   headers?: Record<string, string>,
 *   signal?: AbortSignal,
 *   silentError?: boolean,
 *   skipGlobalSync?: boolean,
 *   retryAttempts?: number,
 *   retryDelayMs?: number,
 *   [key: string]: any
 * }} ApiOptions
 */
/** @param {string} url @param {ApiOptions} [options] @returns {Promise<any>} */
function api(url, options) {
  options = options || {};
  var method = String(options.method || 'GET').toUpperCase();
  if (method === 'GET') return apiOnce(url, options);
  var mutationKey = method + ' ' + url + ' ' + (typeof options.body === 'string' ? options.body : '');
  if (_pendingMutations[mutationKey]) return _pendingMutations[mutationKey];
  var promise = apiOnce(url, options);
  _pendingMutations[mutationKey] = promise;
  var cleanup = function() { if (_pendingMutations[mutationKey] === promise) delete _pendingMutations[mutationKey]; };
  promise.then(cleanup, cleanup);
  return promise;
}

// ---- 401 的两种含义 ----
// 会话失效只认服务器明确说的 login_required；其余 401（Sela 凭据、网关拦截）
// 是这一次请求失败，不能把人踢回账号界面。多个请求同时 401 时只处理一次。
var _sessionExpiryHandled = false;
var _loginReturnUrl = '';

// 错误体有两种写法：{"error": "一句话"} 和对话接口的 {"error": {"code","message"}}。
// 直接拿后者去构造 Error 会显示成 [object Object]，这里统一取能给人看的那句话。
function apiErrorText(body, fallback) {
  var raw = body && body.error;
  if (typeof raw === 'string' && raw) return raw;
  if (raw && typeof raw === 'object') return raw.message || raw.code || fallback;
  return fallback;
}

function apiUnauthorizedError(message, url, method, kind) {
  var error = new Error(message);
  error.kind = kind || 'http';
  error.status = 401;
  error.url = url;
  error.method = method;
  return error;
}

// 会话在某个客户页里失效时记住这个地址，登录后回到原处。地址原样保存（客户名
// 地址是百分号编码的），只接受站内页面；共享周报不是账号里的页面，不记。
function sessionReturnUrl() {
  var path = window.location.pathname || '/';
  if (path.charAt(0) !== '/' || path === '/' || path === '/weekly') return '';
  if (path.indexOf('/api/') === 0 || path.indexOf('/invite/') === 0) return '';
  return path + (window.location.search || '');
}

function handleSessionExpired() {
  if (_sessionExpiryHandled) return;
  _sessionExpiryHandled = true;
  var returnUrl = sessionReturnUrl();
  if (returnUrl) _loginReturnUrl = returnUrl;
  showToast('登录已过期，请重新登录', 'error');
  showLogin();
}

// 登录成功后先把地址还回失效前的位置，再让 showApp() 按这个地址渲染；从共享
// 周报登录仍然按原规则回到今天。
function restoreLoginReturnUrl() {
  var url = _loginReturnUrl;
  _loginReturnUrl = '';
  if (!url || _loginFromOverviewBoard) return;
  try { window.history.replaceState({ trosaRoute: true }, '', url); } catch (error) {}
}

/** @param {string} url @param {ApiOptions} [options] @returns {Promise<any>} */
async function apiOnce(url, options) {
  options = options || {};
  var method = String(options.method || 'GET').toUpperCase();
  var attempts = method === 'GET' ? 3 : 1;
  if (method === 'GET' && options.retryAttempts != null) {
    attempts = Math.max(1, Math.min(4, Math.floor(Number(options.retryAttempts) || 1)));
  }
  var retryDelayMs = Math.max(150, Math.min(2000, Number(options.retryDelayMs) || 450));
  try {
    // 版本检查只在后台进行，不能阻塞当前页面的数据请求。
    checkVersion();
    var fetchOptions = Object.assign({ credentials: 'include', headers: { 'Content-Type': 'application/json' } }, options);
    delete fetchOptions.skipGlobalSync;
    delete fetchOptions.silentError;
    delete fetchOptions.retryAttempts;
    delete fetchOptions.retryDelayMs;
    var resp;
    var result;
    var hadTransientFailure = false;
    for (var attempt = 0; attempt < attempts; attempt++) {
      try {
        resp = await fetch(url, /** @type {RequestInit} */ (fetchOptions));
        if (resp.status === 401) {
          var authPayload = {};
          try { authPayload = await resp.json(); } catch (authBodyError) { authPayload = {}; }
          var isAuthRoute = url.indexOf('/api/auth/') === 0;
          // 只有服务器明确说 login_required 才是会话失效。Sela 凭据错误之类的 401
          // 属于这一次请求失败，不能把人踢回账号界面。
          if (!isAuthRoute && authPayload && authPayload.login_required === true) {
            handleSessionExpired();
            // 读取沿用 null 约定（调用方已按它处理）。写入必须以失败抛出：否则调用方
            // 会走成功分支，关闭弹窗并提示“已保存”，而这次写入其实没有发生。
            if (method === 'GET') return null;
            throw apiUnauthorizedError('登录已过期，请重新登录', url, method, 'auth');
          }
          // 登录表单自己处理密码错误：它需要在表单里显示原因，不能被全局提示打断。
          if (isAuthRoute) return null;
          throw apiUnauthorizedError(apiErrorText(authPayload, 'HTTP 401 ' + url.split('?')[0]), url, method);
        }
        if (!resp.ok) {
          var err = await resp.json().catch(function() { return {}; });
          var requestError = new Error(apiErrorText(err, 'HTTP ' + resp.status + ' ' + url.split('?')[0]));
          requestError.kind = 'http';
          requestError.status = resp.status;
          requestError.url = url;
          requestError.method = method;
          Object.keys(err).forEach(function(key) { requestError[key] = err[key]; });
          // 403 是权限问题，不是登录过期：只提示，绝不切回账号界面。
          if (resp.status === 403) requestError.kind = 'permission';
          if (isTransientApiStatus(resp.status) && attempt + 1 < attempts && !(fetchOptions.signal && fetchOptions.signal.aborted)) {
            hadTransientFailure = true;
            setConnectionStatus('offline', '服务响应异常，正在重试…');
            await waitForApiRetry(retryDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 120));
            continue;
          }
          throw requestError;
        }
        try {
          result = await resp.json();
        } catch (parseError) {
          parseError.kind = 'parse';
          parseError.status = resp.status;
          parseError.url = url;
          parseError.method = method;
          if (attempt + 1 < attempts && !(fetchOptions.signal && fetchOptions.signal.aborted)) {
            hadTransientFailure = true;
            setConnectionStatus('offline', '数据传输不完整，正在重试…');
            await waitForApiRetry(retryDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 120));
            continue;
          }
          throw parseError;
        }
        break;
      } catch (requestError) {
        if (fetchOptions.signal && fetchOptions.signal.aborted) throw requestError;
        if (!isApiNetworkError(requestError) || attempt + 1 >= attempts) {
          if (isApiNetworkError(requestError)) requestError.kind = 'network';
          throw requestError;
        }
        hadTransientFailure = true;
        setConnectionStatus('offline');
        await waitForApiRetry(retryDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 120));
      }
    }
    if (result === undefined) throw new Error('服务没有返回有效数据');
    var hadNetworkFailure = _networkFailureCount > 0;
    _networkFailureCount = 0;
    if (method !== 'GET' && url.indexOf('/api/auth/') !== 0) {
      _lastMutationAt = Date.now();
      if (!options.skipGlobalSync) scheduleGlobalSync();
    }
    if ((hadNetworkFailure || hadTransientFailure) && _connectionState === 'offline') setConnectionStatus('restored');
    return result;
  } catch (e) {
    if (isApiNetworkError(e)) {
      _networkFailureCount++;
      if (!navigator.onLine || _networkFailureCount >= 2) setConnectionStatus('offline', '网络中断，正在重连…');
    } else if (e && e.name === 'AbortError') {
      // 请求被主动取消（如搜索输入时替换旧预览请求），是正常流程，不视为失败。
    } else if (e && e.kind === 'auth') {
      // 401 已经提示“登录已过期”并切回账号界面，不再叠加第二条报错；请求仍以
      // 失败抛出，调用方必须走失败分支。
    } else if (e && e.kind === 'permission') {
      // 没权限只说明这一次操作被拒绝，登录状态不变。
      if (!options.silentError) {
        var forbiddenText = String(e.message || '');
        showToast(/权限/.test(forbiddenText) ? forbiddenText : '没有权限，无法完成这次操作', 'error');
      }
    } else {
      if (!options.silentError) showToast('请求失败: ' + e.message, 'error');
    }
    throw e;
  }
}

// ===== 加载失败态（日历 / 操作日志共用）=====
// 加载失败绝不能显示成“没有数据”：每一类失败都明确说明已保存的记录仍在，并给出
// 重试。沿用现有 .empty-state.list-error-state 样式，不新增 CSS。
var _LOAD_FAILURE_TEXT = {
  auth: '登录已过期，请重新登录后继续。已保存的记录都还在，这不是「没有数据」。',
  permission: '当前账号没有权限查看这部分内容。已保存的记录都还在，这不是「没有数据」。',
  network: '网络连接中断。已保存的记录都还在，这不是「没有数据」，请检查网络后重试。',
  service: '服务暂时不可用。已保存的记录都还在，这不是「没有数据」，请稍后重试。',
  parse: '服务返回的数据无法解析。已保存的记录都还在，这不是「没有数据」，请重试。'
};

function loadFailureKind(error) {
  if (!error) return 'service';
  if (error.kind === 'auth') return 'auth';
  // 401 只有带 login_required 才是会话失效（调用方用 loadAuthError 标 auth）；
  // 其它 401 是这次请求被服务拒绝，不能让人以为要重新登录。
  if (Number(error.status || 0) === 401) return error.kind === 'http' ? 'service' : 'auth';
  if (error.kind === 'network' || isApiNetworkError(error)) return 'network';
  if (error.kind === 'parse') return 'parse';
  if (Number(error.status || 0) === 403) return 'permission';
  return 'service';
}

// GET 命中 401 时 apiOnce 返回 null（沿用读取约定）；调用方用这个错误把它变成
// 明确的 auth 失败态，而不是把登录过期当成空列表。
function loadAuthError() {
  var error = new Error('登录已过期');
  error.kind = 'auth';
  error.status = 401;
  return error;
}

function loadFailureHtml(error, what, retryExpr) {
  var kind = loadFailureKind(error);
  var title = (what || '内容') + '加载失败';
  if (window.trosaDesktop?.isDesktop) {
    if (kind === 'auth') title = '登录已过期';
    if (kind === 'permission') title = '无访问权限';
    if (kind === 'network') title = '网络断开';
    return '<div class="desk-load-error" data-state="error" data-state-kind="' + kind + '" role="alert">' +
      '<span>' + escapeHtml(title) + '</span>' +
      (retryExpr ? '<button type="button" title="重试" aria-label="重试" onclick="' + escapeHtml(retryExpr) + '">' + uiIcon('refresh') + '</button>' : '') +
      '</div>';
  }
  return '<div class="empty-state list-error-state" data-state="error" data-state-kind="' + kind + '" role="alert">' +
    '<strong>' + escapeHtml(title) + '</strong>' +
    '<p>' + escapeHtml(_LOAD_FAILURE_TEXT[kind] || _LOAD_FAILURE_TEXT.service) + '</p>' +
    (retryExpr ? '<button class="btn btn-sm" type="button" onclick="' + retryExpr + '">重新加载</button>' : '') +
    '</div>';
}

function loadLoadingHtml(text) {
  return '<div class="empty-state wait-state" data-state="loading">' + waitHtml(text || '正在加载…', 'block') + '</div>';
}

// ========== Badge Helpers ==========
function levelBadge(level) {
  var cls = { 'A': 'badge-level-a', 'B': 'badge-level-b', 'C': 'badge-level-c', 'C+': 'badge-level-cp', 'D': 'badge-level-d' };
  return '<span class="badge ' + (cls[level] || 'badge-level-c') + '">' + (level || '-') + '</span>';
}
function statusBadge(status) {
  var map = {
    '未建联': 'badge-status-pending', '已建联': 'badge-status-active',
    '跟进中': 'badge-status-following', '成交': 'badge-status-done', '流失': 'badge-status-lost',
    '回复过': 'badge-status-replied', '寄过样品': 'badge-status-sampled', '报过价': 'badge-status-quoted',
    'Following': 'badge-status-following', 'Closed': 'badge-status-done', 'Lost': 'badge-status-lost',
    'pending': 'badge-status-pending', 'replied': 'badge-status-active',
    'bounced': 'badge-status-lost', 'no_reply': 'badge-status-following'
  };
  return '<span class="badge ' + (map[status] || 'badge-status-pending') + '">' + (status || '-') + '</span>';
}
// Normalizes a date-ish value to a local calendar date (YYYY-MM-DD).
// The backend can send either a plain date ("2026-09-20") or an RFC 1123
// timestamp ("Sun, 20 Sep 2026 11:48:06 GMT") depending on the column type,
// so both must be handled instead of blindly slicing the first 10 characters.
function normalizeDateString(value) {
  if (value === null || value === undefined) return '';
  var text = String(value).trim();
  if (!text) return '';
  var iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return iso[1] + '-' + iso[2] + '-' + iso[3];
  var parsed = new Date(text);
  if (!isNaN(parsed.getTime())) return localDateString(parsed);
  return text.substring(0, 10);
}
function formatDate(d) { return normalizeDateString(d) || '-'; }
function isOverdue(d) { return d ? d < localDateString() : false; }

// ========== DASHBOARD ==========
/** @param {Date} [date] @returns {string} */
function localDateString(date) {
  var d = date || new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

var _globalSyncTimer = null;
var _inboxAutoRefreshTimer = null;
var _lastMutationAt = 0;
var _pageDataLoadedAt = 0;
function scheduleGlobalSync() {
  clearTimeout(_globalSyncTimer);
  _globalSyncTimer = setTimeout(function() {
    refreshInboxBadge();
    refreshDialogueBadge();
    // A mutation handler that already reloaded the active page makes this
    // refetch redundant; only resync when the visible page predates the change.
    if (_pageDataLoadedAt >= _lastMutationAt) return;
    if (currentPage === 'inbox') loadInbox();
    else if (currentPage === 'dashboard') loadDashboard();
    else if (currentPage === 'customers') loadCustomers({ preservePosition: true });
    else if (currentPage === 'overview') loadOverview();
    else if (currentPage === 'calendar') { loadCalendar({ background: true }); }
  }, 180);
}

function startInboxAutoRefresh() {
  if (_inboxAutoRefreshTimer) return;
  _inboxAutoRefreshTimer = setInterval(function() {
    if (!currentUser) return;
    // Keep the count current without rebuilding the visible list or interrupting edits.
    refreshInboxBadge();
  }, 60000);
  if (!_changesTimer) { _changesTimer = setInterval(checkForRemoteChanges, 20000); checkForRemoteChanges(); }
}

// 其他人 / Sela / 导入写入的新内容：轮询一个轻量指纹，变了就静默刷新当前页，
// 不用手动整页刷新。正在编辑（弹窗、输入框有焦点）时不打断，等下一轮。
// ---- 无感刷新：只改变化的节点 ----
// 后台刷新期间，所有 el.innerHTML = html 都改为"对比后只改不同的部分"：
// 没变的行原封不动（不闪、滚动位置不跳、悬停/焦点保留），只有新增/变化的才动。
var _bgRefreshing = false;
(function installMorphingInnerHTML() {
  var desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  if (!desc || !desc.set) return;
  function keyOf(node) {
    if (node.nodeType !== 1) return '';
    return node.id || node.getAttribute('data-id') || node.getAttribute('data-key') ||
      node.getAttribute('data-question-id') || node.getAttribute('data-customer-id') || '';
  }
  function sameKind(a, b) {
    return a.nodeType === b.nodeType && a.nodeName === b.nodeName && keyOf(a) === keyOf(b);
  }
  function syncAttrs(oldEl, newEl) {
    var i, name;
    for (i = oldEl.attributes.length - 1; i >= 0; i--) {
      name = oldEl.attributes[i].name;
      if (!newEl.hasAttribute(name)) oldEl.removeAttribute(name);
    }
    for (i = 0; i < newEl.attributes.length; i++) {
      name = newEl.attributes[i].name;
      if (oldEl.getAttribute(name) !== newEl.attributes[i].value) oldEl.setAttribute(name, newEl.attributes[i].value);
    }
  }
  function morphNode(oldNode, newNode) {
    if (oldNode.isEqualNode(newNode)) return;
    if (oldNode.nodeType !== 1) { oldNode.nodeValue = newNode.nodeValue; return; }
    var tag = oldNode.nodeName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (oldNode === document.activeElement) return;
      syncAttrs(oldNode, newNode);
      if (tag !== 'SELECT' && oldNode.value !== newNode.value && newNode.value !== undefined) oldNode.value = newNode.value;
      if (oldNode.type === 'checkbox' || oldNode.type === 'radio') oldNode.checked = newNode.checked;
      return;
    }
    syncAttrs(oldNode, newNode);
    morphChildren(oldNode, newNode);
  }
  function morphChildren(oldParent, newParent) {
    var keyed = {};
    Array.prototype.forEach.call(oldParent.childNodes, function(node) {
      var key = keyOf(node);
      if (key) keyed[key] = node;
    });
    var oldNode = oldParent.firstChild;
    var newNode = newParent.firstChild;
    while (newNode) {
      var nextNew = newNode.nextSibling;
      var key = keyOf(newNode);
      var match = key && keyed[key] && keyed[key].parentNode === oldParent ? keyed[key] : null;
      if (match) {
        if (match !== oldNode) oldParent.insertBefore(match, oldNode);
        else oldNode = oldNode.nextSibling;
        morphNode(match, newNode);
      } else if (oldNode && !keyOf(oldNode) && !key && sameKind(oldNode, newNode)) {
        var following = oldNode.nextSibling;
        morphNode(oldNode, newNode);
        oldNode = following;
      } else {
        oldParent.insertBefore(newNode, oldNode);
      }
      newNode = nextNew;
    }
    while (oldNode) {
      var next = oldNode.nextSibling;
      oldParent.removeChild(oldNode);
      oldNode = next;
    }
  }
  Object.defineProperty(Element.prototype, 'innerHTML', {
    get: desc.get,
    set: function(html) {
      if (!_bgRefreshing || !this.isConnected || !this.firstChild || /^(SCRIPT|STYLE|TABLE|TBODY|THEAD|TR|SELECT|TEXTAREA)$/.test(this.nodeName)) {
        return desc.set.call(this, html);
      }
      try {
        var holder = document.createElement('div');
        desc.set.call(holder, html);
        morphChildren(this, holder);
      } catch (e) {
        desc.set.call(this, html);
      }
    },
    configurable: true
  });
})();

async function backgroundRefreshPage() {
  if (_bgRefreshing) return;
  _bgRefreshing = true;
  _lastMutationAt = Date.now();
  try {
    refreshInboxBadge();
    refreshDialogueBadge();
    if (currentPage === 'inbox') await loadInbox();
    else if (currentPage === 'dashboard') await loadDashboard();
    else if (currentPage === 'customers') await loadCustomers({ preservePosition: true });
    else if (currentPage === 'overview') await loadOverview();
    else if (currentPage === 'calendar') await loadCalendar({ background: true });
    // 对话页也用非静默刷新：后台出现新回话或助手归档时要弹提示、留未读。
    else if (currentPage === 'dialogue') await loadDialogue();
    refreshDialogueActivity();
  } catch (e) {
  } finally {
    _bgRefreshing = false;
  }
}

var _changesTimer = null;
var _changesToken = null;
var _changesDirty = false;
var _changesBusy = false;
function _userIsEditing() {
  if (document.querySelector('.modal-overlay.show')) return true;
  var el = document.activeElement;
  if (!el) return false;
  var tag = (el.tagName || '').toLowerCase();
  if (tag === 'textarea' || el.isContentEditable) return true;
  return tag === 'input' && ['checkbox', 'radio', 'button', 'submit', 'range'].indexOf(el.type) < 0;
}
async function checkForRemoteChanges() {
  if (!currentUser || document.hidden || _changesBusy) return;
  _changesBusy = true;
  try {
    var data = await api('/api/changes', { silentError: true, skipGlobalSync: true, retryAttempts: 1 });
    var token = data && data.token;
    if (token) {
      if (_changesToken !== null && token !== _changesToken) _changesDirty = true;
      _changesToken = token;
    }
    if (_changesDirty && !_userIsEditing()) {
      _changesDirty = false;
      await backgroundRefreshPage();
    }
  } catch (e) {
  } finally {
    _changesBusy = false;
  }
}

function stopInboxAutoRefresh() {
  if (_changesTimer) { clearInterval(_changesTimer); _changesTimer = null; }
  if (!_inboxAutoRefreshTimer) return;
  clearInterval(_inboxAutoRefreshTimer);
  _inboxAutoRefreshTimer = null;
}

document.addEventListener('visibilitychange', function() {
  if (document.hidden) stopInboxAutoRefresh();
  else if (currentUser) {
    startInboxAutoRefresh();
    refreshInboxBadge();
    checkForRemoteChanges();
  }
});


// Reuse the actual buttons, including their module visibility and disabled states.
function desktopActionMenu(parent, buttons, id, label) {
  var trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'desktop-actions-trigger';
  trigger.setAttribute('popovertarget', id);
  trigger.title = label;
  trigger.setAttribute('aria-label', label);
  trigger.innerHTML = uiIcon('more');
  var menu = document.createElement('div');
  menu.id = id;
  menu.className = 'desktop-actions';
  menu.setAttribute('popover', 'auto');
  buttons.forEach(function(button) {
    button.className = 'desktop-menu-item';
    button.textContent = button.getAttribute('aria-label');
    menu.appendChild(button);
  });
  parent.appendChild(trigger);
  (parent.closest('.modal-overlay') || document.getElementById('appLayout')).appendChild(menu);
  menu.addEventListener('beforetoggle', function(event) {
    if (event.newState !== 'open') return;
    var rect = trigger.getBoundingClientRect();
    menu.style.top = rect.bottom + 4 + 'px';
    menu.style.right = Math.min(window.innerWidth - 208, Math.max(8, window.innerWidth - rect.right)) + 'px';
  });
  menu.addEventListener('click', function(event) {
    if (event.target.closest('button')) menu.hidePopover();
  });
}

// Keep the desktop toolbar aligned with the page chosen through any route.
if (window.trosaDesktop?.isDesktop) {
  document.querySelector('.desktop-nav [data-desktop-page="dashboard"]').textContent = '今日';
  document.getElementById('dialogueSearchInput').placeholder = '搜索';
  document.querySelector('[data-dialogue-filter=awaiting]').textContent = '待处理';
  document.getElementById('dialogueSearchInput').setAttribute('aria-label', '搜索公司、对话或事项');
  document.querySelector('#page-dialogue h1').textContent = 'Inbox';
  document.querySelector('.dialogue-list-pane').setAttribute('aria-label', 'Inbox 列表');
  document.getElementById('dialogueFilters').setAttribute('aria-label', '筛选状态');
  document.getElementById('dialogueThreadPane').setAttribute('aria-label', '详情');
  var queue = document.getElementById('dialogueList');
  queue.insertAdjacentHTML('beforebegin', '<div id="desktopInboxError" role="status" hidden></div>');
  queue.before(document.getElementById('inboxSelaRuns'));
  queue.after(document.getElementById('inboxLower'));
  document.querySelector('#todayRoom .today-more summary').textContent = '本周记录';
  // Only the weekly recap belongs here; activity logs stay out of today's room.
  document.getElementById('recentActivity')?.parentElement?.remove();
  document.querySelector('#todayRoom .tide-later-head [data-module="calendar_sync"]').remove();
  var shelf = document.querySelector('.customer-command-shelf');
  desktopActionMenu(shelf, document.querySelectorAll('.ld-tools button, .customer-command-shelf .command-icon:not([onclick="openGlobalSearch()"])'), 'desktopListActions', '列表操作');
  document.getElementById('ledgerSearch').placeholder = '搜索客户';
  // Keep search reachable when an open customer dialog makes the layout inert.
  var searchLayer = document.getElementById('roomIndex');
  searchLayer.setAttribute('data-modal-exempt', '');
  document.body.appendChild(searchLayer);
  // Move the existing controls so account and module visibility remain authoritative.
  var toolsMenu = /** @type {HTMLElement} */ (document.querySelector('.room-index-more'));
  var searchKey = document.querySelector('#roomTop .room-key');
  var more = document.createElement('button');
  more.id = 'desktopMore';
  more.type = 'button';
  more.innerHTML = uiIcon('more');
  more.title = '更多';
  toolsMenu.id = 'desktopTools';
  toolsMenu.setAttribute('popover', 'auto');
  ['settings', 'overview', 'logs', 'calendar'].forEach(function(key) {
    toolsMenu.querySelector('[onclick*="' + key + '"]').dataset.desktopPage = key;
  });
  // Calendar remains available under More, not as a fourth primary destination.
  var inboxBadge = document.createElement('span');
  inboxBadge.id = 'desktopInboxCount';
  document.querySelector('.desktop-nav [data-desktop-page="dialogue"]').append(inboxBadge);
  more.setAttribute('aria-label', '更多页面与账户');
  more.setAttribute('popovertarget', toolsMenu.id);
  searchKey.after(more, toolsMenu);
  toolsMenu.prepend(document.getElementById('sidebarIdentity'));
  toolsMenu.addEventListener('click', function(event) {
    if (event.target.closest('button')) toolsMenu.hidePopover();
  });
  document.getElementById('globalPageSearch').placeholder = '搜索';
  document.getElementById('globalPageSearch').insertAdjacentHTML('beforebegin', uiIcon('search'));
  searchKey.title = window.trosaDesktop.platform === 'darwin' ? '搜索 (⌘K)' : '搜索 (Ctrl+K)';
  searchKey.setAttribute('aria-label', '搜索');
  document.getElementById('roomIndexTitle').textContent = '搜索';
  document.querySelector('.room-index-close').setAttribute('aria-label', '关闭搜索');
  document.querySelector('#preferenceDefaultPage option[value=dashboard]').textContent = '今日';
  document.querySelectorAll('#settings-section-personal .settings-group > h4').forEach(function(title) {
    var group = title.parentElement;
    var fold = document.createElement('details');
    var summary = document.createElement('summary');
    summary.textContent = title.textContent;
    title.remove();
    group.before(fold);
    fold.append(summary, group);
  });
  var desktopNav = document.querySelector('.desktop-nav');
  var desktopPages = document.getElementById('roomMain');
  function syncDesktopNav() {
    if (!desktopNav || !desktopPages) return;
    var active = desktopPages.querySelector('.page-section.active');
    var page = active ? active.id.replace(/^page-/, '') : '';
    if (page === 'inbox') page = 'dialogue';
    var currentTool = toolsMenu.querySelector('[data-desktop-page="' + page + '"] .sidebar-tool-label');
    more.title = currentTool ? currentTool.textContent + ' · 更多页面' : '更多页面';
    more.classList.toggle('is-current', !!currentTool);
    inboxBadge.hidden = page === 'dialogue';
    document.querySelectorAll('#roomTop [data-desktop-page]').forEach(function(button) {
      if (button.dataset.desktopPage === page) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }
  if (desktopPages) {
    var desktopPageObserver = new MutationObserver(syncDesktopNav);
    desktopPages.querySelectorAll(':scope > .page-section').forEach(function(page) {
      desktopPageObserver.observe(page, { attributes: true, attributeFilter: ['class'] });
    });
  }
  syncDesktopNav();
}
