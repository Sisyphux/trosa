// ========== 客户跟进提醒系统 - 应用逻辑 ==========
// ========== Utility ==========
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
function plainTextToHtml(str) {
  if (!str) return '';
  return escapeHtml(str).replace(/\n/g, '<br>');
}

function richTextPlain(el) {
  return el ? (el.innerText || el.textContent || '').trim() : '';
}

function richTextHtml(el) {
  if (!el) return '';
  // contenteditable 在不同浏览器中会用 div/p 包裹换行；存储层只需要 br 与 mark。
  return el.innerHTML.replace(/<(?:div|p)\b[^>]*>/gi, '<br>').replace(/<\/(?:div|p)>/gi, '').trim();
}

function setRichText(el, value, isHtml) {
  if (!el) return;
  el.innerHTML = isHtml ? renderRichText(value || '') : plainTextToHtml(value || '');
}

// tier: 默认 16px 档（只有线）；'md' = 20px 档；'id' = 24px 档，带浅灰片，只给身份位置用。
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
    try { keyboard = event.target.matches(':focus-visible'); } catch (ignore) {}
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
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initZhDateFields);
else initZhDateFields();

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
        if (root && e.target && root.contains(e.target)) return;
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
    if (button.closest && button.closest('.sidebar-tools-menu')) return;
    // The customer workspace names its quiet actions in words (编辑 · 删除).
    if (button.closest && button.closest('.cw-app')) return;
    // So does the customer ledger: 重新加载 / 清除搜索 stay readable words.
    if (button.closest && button.closest('.ld-room')) return;
    // A modal footer keeps 取消 / 返回修改 in words; the header ✕ already closes.
    if (button.closest && button.closest('.modal-footer')) return;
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
  if (_bgRefreshing || _motionReduced || isMotionLite() || !document.startViewTransition) {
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
  if (!container) return;
  var selector = options.selector;
  var shouldAnimate = shouldAnimateLists();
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
      playListEnter(node);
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
  animateKeyedReflow(nextNodes, previousRects);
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
    empty.textContent = '没有找到匹配客户，回车查看完整搜索结果';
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
      if (matchText) smallParts.push(highlightSearchText(matchText, input.value));
      if (match.date) smallParts.push(searchDateHtml(match.date));
      small.innerHTML = smallParts.join(' · ') || '打开客户详情';
      button.appendChild(name);
      button.appendChild(meta);
      button.appendChild(small);
      button.addEventListener('mouseenter', function() { setGlobalSearchActive(index); });
      button.addEventListener('click', function() { openGlobalSearchResult(customer.id); });
      preview.appendChild(button);
    });
  }
  if (_globalSearchResults.length) {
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
  var recentsForm = preview.closest('.global-page-search');
  if (recentsForm) recentsForm.classList.remove('has-query');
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
  appendGroup('最近访问的客户', items.filter(function(item) { return item.type === 'customer'; }));
  appendGroup('最近搜过的词', items.filter(function(item) { return item.type === 'term'; }));
  preview._recentsSig = recentsSig;
  preview.classList.add('show', 'is-recents');
  // Remember how much room the in-flow recents take, so starting a typed query
  // (which floats results over the nav) keeps the nav exactly where it was.
  var form = recentsForm;
  if (form) {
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
  try {
    var params = new URLSearchParams({ search: query, view: 'all', page: 1, per_page: 5, sort: 'updated_at', order: 'desc' });
    var data = await api('/api/customers?' + params.toString(), {
      signal: _globalSearchPreviewController ? _globalSearchPreviewController.signal : undefined,
      silentError: true
    });
    if (token !== _globalSearchPreviewToken) return;
    if (data === null) throw loadAuthError();
    renderGlobalSearchPreview((data && data.customers) || [], data && data.total);
  } catch (error) {
    if (token === _globalSearchPreviewToken && (!error || error.name !== 'AbortError')) renderGlobalSearchFailure(error);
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
  box.textContent = messages[kind] || messages.service;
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
  if (input && input.dataset.composing === '1') return;
  _globalSearchPreviewTimer = setTimeout(function() { loadGlobalSearchPreview(query); }, 180);
}

function openGlobalSearchResult(customerId) {
  hideGlobalSearchPreview();
  switchPage('customers');
  setTimeout(function() { openEditModal(customerId); }, 0);
}

function openSearchMatchContext(customer) {
  var context = customer && customer.match_context;
  var customerId = customer && Number(customer.id);
  if (!context || !customerId) {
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
        else submitGlobalPageSearch();
      } else if (event.key === 'Escape') {
        hideGlobalSearchPreview();
      }
    });
  }
  document.addEventListener('click', function(event) {
    var form = document.querySelector('.global-page-search');
    if (!form || form.contains(event.target)) return;
    // The two buttons that summon the index open the overlay in the same click;
    // when that click bubbles here it must not clear what opening just showed.
    if (event.target && event.target.closest && event.target.closest('#roomBrand, .room-key')) return;
    hideGlobalSearchPreview();
  });
}

function switchPage(page, options) {
  options = options || {};
  if (currentPage && !options.fromRoute) saveAppScrollNow();
  if (_cancelTodayTaskDrag) _cancelTodayTaskDrag();
  if (currentUser && page === 'overview' && userPreferences && userPreferences.modules && userPreferences.modules.weekly_overview === false) page = 'dashboard';
  var nextPage = page;
  // 退役页面（新客户池）没有任何导航 / hash / 默认页入口可达：目标 section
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
    case 'dialogue': loadDialogue(); break;
    case 'customers': loadCustomers(); break;
    case 'calendar': loadCalendar(); break;
    case 'history': loadHistory(); break;
    case 'logs': loadLogs(_logsAction); break;
    case 'settings': loadSettings(); break;
    case 'overview': loadOverview(); break;
  }
  if (!options.fromRoute || options.restoreScroll) setTimeout(restoreAppScroll, 80);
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
  calendar: '跟进日历', history: '沟通记录', logs: '操作日志', settings: '设置'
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
  customers: '/customers', calendar: '/calendar', history: '/history',
  logs: '/logs', overview: '/weekly', settings: '/settings'
};
var APP_PATH_PAGES = {
  '/today': 'dashboard', '/inbox': 'inbox', '/customers': 'customers',
  '/calendar': 'calendar', '/history': 'history', '/logs': 'logs',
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
  if (name.indexOf('/') >= 0) return '/customers/' + customer.id;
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

function restoreAppScroll() {
  var saved = readSavedAppScroll();
  if (saved === null || !isFinite(saved)) return;
  window.scrollTo({ top: saved, behavior: 'auto' });
  // Two late passes cover lists that render after the first frame.
  setTimeout(function() { window.scrollTo({ top: saved, behavior: 'auto' }); }, 320);
}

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

// Inbox is one room with two tabs: sela's dialogue and everything else.
var _inboxOtherCount = 0;

function syncInboxTabs(page) {
  var strip = document.getElementById('inboxTabs');
  if (!strip) return;
  var inInbox = page === 'inbox' || page === 'dialogue';
  // The dialogue is the Inbox.  The tab strip only shows while "other items" has something in it.
  strip.hidden = !inInbox || !_inboxOtherCount;
  if (!inInbox) return;
  strip.querySelectorAll('[data-inbox-tab]').forEach(function(tab) {
    var on = tab.dataset.inboxTab === page;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function setInboxOtherCount(count) {
  _inboxOtherCount = Number(count || 0);
  var tabCount = document.getElementById('inboxOtherCount');
  if (tabCount) tabCount.textContent = _inboxOtherCount || '';
  syncInboxTabs(currentPage);
  updateInboxNavCount();
}

function updateInboxNavCount() {
  var nav = document.getElementById('inboxNavCount');
  var total = _inboxOtherCount + (typeof dialogueAwaitingCount === 'function' ? dialogueAwaitingCount() : 0);
  if (nav) setWritten(nav, total || '');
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
  if (!isOpen && !_motionReduced && !isMotionLite()) {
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
    _roomIndexReturnFocus = document.activeElement && document.activeElement !== document.body ? document.activeElement : brand;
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
// Settings is long enough that it needs an index. The nav is a plain anchor
// list: it only moves the viewport and marks the section you are reading, so it
// can never change a stored preference or submit a form on its own.
var _settingsSectionScrollBound = false;
var _settingsPinnedSection = '';
var _settingsPinnedArrived = false;

function settingsSectionParkOffset(section) {
  // scrollIntoView stops where scroll-padding-top (visual-v5.css) plus the
  // card's scroll-margin-top (swiss-d.css) meet.
  var style = window.getComputedStyle ? window.getComputedStyle(section) : null;
  var pad = style ? parseFloat(style.getPropertyValue('scroll-padding-top')) : NaN;
  if (!(pad >= 0)) {
    var rootStyle = window.getComputedStyle ? window.getComputedStyle(document.documentElement) : null;
    pad = rootStyle ? parseFloat(rootStyle.getPropertyValue('scroll-padding-top')) : NaN;
  }
  var margin = style ? parseFloat(style.scrollMarginTop) : NaN;
  return (isFinite(pad) ? pad : 72) + (isFinite(margin) ? margin : 96);
}

function isSettingsSectionVisible(section) {
  if (!section || section.hidden) return false;
  if (section.style.display === 'none' || section.classList.contains('module-hidden')) return false;
  var style = window.getComputedStyle ? window.getComputedStyle(section) : null;
  return !style || style.display !== 'none';
}

function visibleSettingsSections() {
  return Array.prototype.slice.call(document.querySelectorAll('#page-settings [data-settings-section]')).filter(isSettingsSectionVisible);
}

function settingsSectionScrollTarget(section) {
  var scrollY = window.scrollY || window.pageYOffset || 0;
  var maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  var top = section.getBoundingClientRect().top + scrollY - settingsSectionParkOffset(section);
  return Math.min(Math.max(top, 0), maxScroll);
}

function setActiveSettingsSection(id) {
  document.querySelectorAll('#page-settings .settings-nav-item').forEach(function(button) {
    var isActive = button.dataset.settingsTarget === id;
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-current', isActive ? 'true' : 'false');
  });
}

function scrollToSettingsSection(id) {
  // The nav key is data-settings-target; the matching card carries the same key
  // in data-settings-section, whatever its element id happens to be.
  var target = document.querySelector('#page-settings [data-settings-section="' + id + '"]');
  if (!isSettingsSectionVisible(target)) return;
  // Remember the entry the reader chose: the last few sections all stop at the
  // bottom of the page and cannot be told apart by scroll position alone. The
  // pin is only honoured once the page has reached the target and is dropped
  // as soon as the reader scrolls away, so the highlight still follows them.
  _settingsPinnedSection = id;
  _settingsPinnedArrived = false;
  setActiveSettingsSection(id);
  var reduceMotion = (typeof isMotionLite === 'function' && isMotionLite()) || _motionReduced;
  if (target.scrollIntoView) target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
}

function pickActiveSettingsSection() {
  // Only cards actually shown count: a hidden card (团队成员 for non-admins,
  // or an optional module switched off) reports a zero rectangle at the top.
  var sections = visibleSettingsSections();
  if (!sections.length) return;
  var scrollY = window.scrollY || window.pageYOffset || 0;
  var current = sections[0].dataset.settingsSection;
  var currentTarget = -Infinity;
  var pinnedSection = null;
  sections.forEach(function(section) {
    var key = section.dataset.settingsSection;
    // The active entry is the last section whose parked position the page has
    // reached; this follows the scroll instead of guessing from the click. The
    // last cards all stop at the bottom of the page (same target), so the first
    // of them is the one that tops the viewport and owns a tie.
    var target = settingsSectionScrollTarget(section);
    if (target <= scrollY + 1 && target > currentTarget) {
      current = key;
      currentTarget = target;
    }
    if (_settingsPinnedSection === key) pinnedSection = section;
  });
  if (pinnedSection) {
    var arrived = Math.abs(scrollY - settingsSectionScrollTarget(pinnedSection)) <= 2;
    if (arrived) _settingsPinnedArrived = true;
    else if (_settingsPinnedArrived) { _settingsPinnedSection = ''; pinnedSection = null; }
  }
  setActiveSettingsSection(pinnedSection ? _settingsPinnedSection : current);
}

function initSettingsSectionNav() {
  var sections = document.querySelectorAll('#page-settings [data-settings-section]');
  if (!sections.length) return;
  // A hidden card (for example 团队成员 for non-admins) gets no dead nav entry.
  document.querySelectorAll('#page-settings .settings-nav-item').forEach(function(button) {
    var key = button.dataset.settingsTarget;
    var section = document.querySelector('#page-settings [data-settings-section="' + key + '"]');
    button.hidden = !isSettingsSectionVisible(section);
  });
  if (currentPage === 'settings') pickActiveSettingsSection();
  if (_settingsSectionScrollBound) return;
  _settingsSectionScrollBound = true;
  window.addEventListener('scroll', function() {
    if (currentPage !== 'settings') return;
    if (window.requestAnimationFrame) window.requestAnimationFrame(pickActiveSettingsSection);
    else pickActiveSettingsSection();
  }, { passive: true });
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

// A new build is announced quietly.  An idle page reloads on its own (address,
// scroll and drafts are all restored); a page with a dialog open, a focused
// field or unsaved edits only shows the notice and waits for the person.
var _versionNoticeShown = false;
var _versionIdleTimer = null;
var VERSION_IDLE_DELAY = 60000;

function versionRefreshHasBlockers() {
  if (document.querySelector('.modal-overlay.show')) return true;
  var active = document.activeElement;
  if (active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) return true;
  return Object.keys(_modalCleanStates).some(function(id) { return customerModalIsDirty(id); });
}

function showVersionNotice() {
  if (_versionNoticeShown || !document.body) return;
  _versionNoticeShown = true;
  var bar = document.createElement('div');
  bar.id = 'versionNotice';
  bar.className = 'version-notice';
  bar.setAttribute('role', 'status');
  bar.innerHTML = '<span>有新版本</span><button type="button">刷新</button>';
  bar.querySelector('button').addEventListener('click', function() {
    persistCustomerDraftNow();
    saveAppScrollNow();
    location.reload();
  });
  document.body.appendChild(bar);
  requestAnimationFrame(function() { bar.classList.add('show'); });
}

function scheduleVersionIdleRefresh() {
  clearTimeout(_versionIdleTimer);
  if (!_pendingVersionRefresh) return;
  _versionIdleTimer = setTimeout(function() {
    if (!_pendingVersionRefresh || versionRefreshHasBlockers() || document.hidden) return;
    persistCustomerDraftNow();
    saveAppScrollNow();
    location.reload();
  }, VERSION_IDLE_DELAY);
}

function maybeShowVersionRefresh() {
  showVersionNotice();
  scheduleVersionIdleRefresh();
}

['keydown', 'input', 'pointerdown', 'focusin'].forEach(function(eventName) {
  document.addEventListener(eventName, function() {
    if (_pendingVersionRefresh) scheduleVersionIdleRefresh();
  }, true);
});
document.addEventListener('visibilitychange', function() {
  if (!document.hidden) scheduleVersionIdleRefresh();
});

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
        resp = await fetch(url, fetchOptions);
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

// ===== 加载失败态（日历 / 沟通记录 / 操作日志共用）=====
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

// ========== INBOX ==========
var _inboxLoadToken = 0;
var _dashboardLoadToken = 0;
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
  var token = ++_inboxLoadToken;
  var list = document.getElementById('inboxList');
  setListPending(list, true);
  try {
    if (new URLSearchParams(window.location.search).get('motion_state') === 'inbox_error') throw new Error('QA simulated Inbox failure');
    var data = await api('/api/inbox');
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
      if (inboxState.questions && inboxState.questions.length) {
        // 已经有可读内容：保留它，只在顶部显示可重试的错误横幅。
        inboxState.loadError = (e && e.message) ? e.message : '刷新失败';
        renderInboxQuestionWorkspace(inboxState.counts);
      } else {
        list.innerHTML = '<div class="empty-state list-error-state" role="status"><p>Inbox 暂时无法加载</p><button class="btn btn-sm" type="button" onclick="loadInbox()">重新加载</button></div>';
      }
    }
  } finally {
    if (token === _inboxLoadToken) {
      setListPending(list, false);
      setTimeout(function() { updateFilterIndicator(document.getElementById('inboxFilters')); }, 60);
    }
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
      '<span class="inbox-question-side"><span class="inbox-question-evidence">' + (q.evidence_count || 0) + ' 条证据</span><time title="' + escapeHtml(formatDate(q.updated_at || q.created_at)) + '">' + escapeHtml(inboxDateLabel(q.updated_at || q.created_at)) + '</time><span class="inbox-question-go" aria-hidden="true">' + uiIcon('right') + '</span></span>' +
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
  if (!track) return;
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
    replaceAfterRowsFade(list, '.inbox-question-row', '<div class="inbox-empty"><strong>当前没有需要你判断的问题</strong></div>');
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
      '<div class="inbox-empty"><strong>当前没有需要你判断的问题</strong><span>以下旧请求只需关闭，不会发送邮件，也不会自动处理。</span></div>');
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
    var retiredCount = retiredSection.querySelector('.inbox-retired-heading span');
    if (retiredCount) retiredCount.textContent = retired.length + ' 条 · 关闭后不会发送邮件，也不会自动处理';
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
function renderInboxQuestionCard(q) {
  var open = inboxState.expandedQuestionId === q.id, subjectData = q.subject || {};
  var subject = subjectData.company || (q.kind === 'sela_request' ? '未命名潜在客户' : '待确认主体');
  var subjectLabel = subjectData.label || '';
  var humanReason = String(q.why_human || q.why || '').trim();
  if (humanReason === '系统缺少作出安全判断所需的信息。') humanReason = '';
  var subjectLine = subjectData.company
    ? '<div class="inbox-question-subject"><span>' + escapeHtml(subjectLabel || '关联主体') + '</span><strong>' + escapeHtml(subjectData.company) + '</strong>' + (q.kind === 'sela_request' && !subjectData.customer_id ? '<small>尚未关联客户</small>' : '') + '</div>'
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
  var effectsHtml = '<p class="inbox-effects"><b>会发生什么：</b>' + escapeHtml((q.completion_effects || []).join(' ')) + '<br><b>不会发生什么：</b>' + escapeHtml((q.will_not_do || []).join(' ')) + '</p>';
  var decision = transactional
    ? '<div class="inbox-options">' + optionsHtml + '</div>' + aiSuggestion + effectsHtml
    : (q.response_schema && q.response_schema.retired_send_approval
      ? '<div class="inbox-retired-request"><strong>旧发送审批类型已停用</strong><span>关闭这条旧请求不会发送邮件。</span></div>'
      : fields + attachment + contactSaveHtml) + effectsHtml + '<p class="inbox-inline-error" aria-live="polite"></p><button class="btn btn-primary" onclick="submitInboxQuestion(\'' + escapeHtml(q.id) + '\')">' + (q.response_schema && q.response_schema.retired_send_approval ? '关闭旧请求（不发送）' : '保存回答') + '</button>';
  var title = q.headline || q.question;
  var summary = q.summary && q.summary !== title ? '<p>' + escapeHtml(q.summary) + '</p>' : '';
  return '<article class="inbox-question-active" id="inbox-question-' + escapeHtml(q.id) + '"><section class="inbox-question-queue"><button class="text-action" onclick="closeInboxQuestion()">返回队列</button><h3>' + escapeHtml(title) + '</h3>' + subjectLine + summary + (humanReason ? '<p><b>为什么需要你：</b>' + escapeHtml(humanReason) + '</p>' : '') + '</section><section class="inbox-question-evidence"><h4>相关证据</h4><ol>' + evidence + '</ol></section><section class="inbox-question-decision"><h4>请你提供</h4>' + decision + '</section></article>';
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
  var selects = document.querySelectorAll('#inboxList select[data-inbox-picker]');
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
function openInboxQuestion(id) { inboxState.expandedQuestionId = String(id); renderInboxQuestionWorkspace(inboxState.counts); }
function closeInboxQuestion() { inboxState.expandedQuestionId = ''; renderInboxQuestionWorkspace(inboxState.counts); if (inboxState.analysisResolved) { inboxState.analysisResolved = false; loadInbox(); } }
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
    showToast('已归档', 'success');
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
    autoAnalyze: true,
    subtitle: 'AI 摘要与原文一并保存，请核对后确认。'
  });
}

function recordInboxCapture(itemId) {
  var item = inboxItems.find(function(candidate) { return Number(candidate.id) === Number(itemId); });
  if (!isInboxCommunicationCapture(item)) { showToast('这条待归属沟通已不存在，请刷新 Inbox', 'warning'); return; }
  var remaining = inboxItems.filter(function(entry) { return isInboxCommunicationCapture(entry); }).length;
  openCommunicationConfirm({
    source: item.item_type === 'gmail_capture' ? 'gmail' : 'browser_extension', inboxItemId: item.id,
    // A capture can remain open after its identity was reliably resolved.
    // Keep that confirmed context; only genuinely unassigned captures need the picker.
    customerId: item.customer_id || '', customerName: item.customer_company || item.customer_name || '',
    contactId: item.contact_id || '', contactName: item.contact_name || '',
    content: item.capture_content || '', rawContent: item.capture_content || '', followDate: item.capture_date || '',
    direction: item.capture_direction || 'unknown', activityType: item.capture_activity_type || 'follow_up',
    sourceLabel: item.capture_platform || item.capture_channel || (item.item_type === 'gmail_capture' ? 'Gmail' : '浏览器采集'),
    sourceDetail: item.capture_source_url || item.capture_identity || '',
    autoAnalyze: true, autoPipeline: true, queueSize: remaining,
    subtitle: 'AI 摘要与原文一并保存，请核对归属和内容。'
  });
}

async function openInboxCustomer(customerId) {
  await openEditModal(customerId);
}

var _communicationConfirmContext = null;

async function openCommunicationConfirm(options) {
  var context = Object.assign({ source: 'manual', direction: 'unknown', activityType: 'follow_up' }, options || {});
  _communicationConfirmContext = context;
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
  if (title) title.textContent = context.source === 'today' ? '完成并记录' : '记录沟通';
  if (subtitle) {
    subtitle.textContent = context.subtitle || '';
    subtitle.hidden = !context.subtitle;
  }
  if (contentLabel) contentLabel.innerHTML = '这次发生了什么 <span class="required" aria-hidden="true">*</span><span class="sr-only">必填</span>';
  document.getElementById('inboxReplyContent').value = context.content || '';
  _inboxReplyRawContent = context.content || '';
  _inboxReplyAnalysis = null;
  document.getElementById('inboxReplyAnalysis').hidden = true;
  var directionSelect = document.getElementById('inboxReplyDirectionOverride');
  if (directionSelect) {
    directionSelect.value = ['outbound', 'inbound', 'two_way'].indexOf(context.direction) >= 0 ? context.direction : 'auto';
  }
  document.getElementById('inboxReplyDate').value = context.followDate || localDateString();
  document.getElementById('inboxReplyReport').checked = false;
  updateInboxReplyReportHint();
  resetInboxReplyNextStep(true);
  if (rawDetails && rawText) {
    var hasRaw = !!(context.rawContent && context.rawContent !== context.content);
    rawDetails.hidden = !hasRaw;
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
    // 已有规则匹配建议时先用它，避免每次都重新拉全部客户。
    var match = context.inboxItemId ? _captureMatches[Number(context.inboxItemId)] : null;
    if (match && match.customer_id) {
      try {
        var state = _customerPickerRegistry.inboxReplyCustomerPicker;
        if (state && state.customers) {
          var suggested = state.customers.find(function(entry) { return Number(entry.id) === Number(match.customer_id); });
          if (suggested) chooseInboxReplyCandidate(suggested.id);
        }
      } catch (e) {}
    }
    try {
      var data = await api('/api/customers?view=all&sort=updated_at&order=desc');
      initializeCustomerPicker('inboxReplyCustomerPicker', data.customers || []);
      if (match && match.customer_id && !document.getElementById('inboxReplyCustomer').value) {
        var customers2 = (_customerPickerRegistry.inboxReplyCustomerPicker || {}).customers || [];
        var suggested2 = customers2.find(function(entry) { return Number(entry.id) === Number(match.customer_id); });
        if (suggested2) chooseInboxReplyCandidate(suggested2.id);
      }
    } catch (e) { return; }
  }
  setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '');
  setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', '');
  updateInboxReplyDirectionPreview();
  openModal('inboxReplyModal');
  setTimeout(function() { document.getElementById('inboxReplyContent').focus(); }, 0);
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
  if (override !== 'auto') hint.textContent = '手动指定：' + communicationDirectionLabel(override);
  else if (direction !== 'unknown') hint.textContent = '系统识别：' + communicationDirectionLabel(direction);
  else hint.textContent = '沟通方向会在 AI 整理后自动判断';
}

function clearInboxReplyAnalysis() {
  clearTimeout(_inboxReplyAnalysisTimer);
  _inboxReplyAnalysis = null;
  var panel = document.getElementById('inboxReplyAnalysis');
  if (panel) panel.hidden = true;
  setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '');
  updateInboxReplyDirectionPreview();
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
  var content = document.getElementById('inboxReplyContent').value.trim();
  if (!content) { if (force) showToast('请先粘贴客户回复', 'warning'); return; }
  var panel = document.getElementById('inboxReplyAnalysis');
  var token = ++_inboxReplyAnalysisToken;
  panel.hidden = false;
  if (!autoOptions.autoFillSummary) panel.innerHTML = '<div class="quick-analysis-loading">' + waitHtml('AI 正在识别客户和关键信息…', 'block') + '</div>';
  else panel.innerHTML = '<div class="quick-analysis-loading">' + waitHtml('AI 正在整理这次沟通的摘要…', 'block') + '</div>';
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
    if (candidates.length && candidates[0].score >= 70 && !context.customerId && !document.getElementById('inboxReplyCustomer').value) {
      chooseInboxReplyCandidate(candidates[0].id);
    }
    var analysis = result.analysis || {};
    if (analysis.message_date && /^\d{4}-\d{2}-\d{2}$/.test(analysis.message_date) && !document.getElementById('inboxReplyDate').value) {
      document.getElementById('inboxReplyDate').value = analysis.message_date;
      updateInboxReplyReportHint();
    }
    // 摘要直接进记录框（可编辑），原始文本保留在下方“原始记录”里。
    var summary = String(analysis.summary || '').trim();
    var textarea = document.getElementById('inboxReplyContent');
    if (autoOptions.autoFillSummary && summary && textarea.value.trim() === _inboxReplyRawContent.trim()) {
      textarea.value = summary;
      _inboxReplyRawContent = context.rawContent || _inboxReplyRawContent;
    }
    updateInboxReplyDirectionPreview();
  } catch(e) {
    panel.innerHTML = '<div class="quick-analysis-error">暂时无法使用 AI 分析，仍可手动选择客户并保存原文。</div>';
  }
}

function renderInboxReplyAnalysis(result) {
  var panel = document.getElementById('inboxReplyAnalysis');
  var analysis = result.analysis || {};
  var facts = communicationAnalysisFacts(analysis).slice(0, 12);
  var candidates = (_communicationConfirmContext && _communicationConfirmContext.customerId) ? [] : (result.candidates || []);
  var hasKnownCustomer = !!((_communicationConfirmContext && _communicationConfirmContext.customerId) ||
    (document.getElementById('inboxReplyCustomer') || {}).value);
  var html = '<div class="quick-analysis-head"><strong>AI 整理</strong>' + communicationIntentBadgeHtml(analysis.intent) + '</div>';
  html += '<p>' + escapeHtml(analysis.summary || '已读取原文') + '</p>';
  if (facts.length) html += '<div class="quick-analysis-facts">' + facts.map(function(f) { return '<span>' + escapeHtml(f) + '</span>'; }).join('') + '</div>';
  var nextSection = document.getElementById('communicationConfirmNext');
  if (analysis.suggested_next_action && nextSection && !nextSection.hidden) {
    html += '<div class="quick-analysis-next"><small>建议下一步</small><p>' + escapeHtml(analysis.suggested_next_action) + '</p>' +
      '<button type="button" class="text-action" onclick="applyInboxReplyNextSuggestion()">填入下一步</button></div>';
  }
  if (candidates.length) {
    html += '<div class="quick-analysis-matches"><small>可能对应</small>' + candidates.map(function(c) {
      return '<button type="button" onclick="chooseInboxReplyCandidate(' + c.id + ')"><strong>' + escapeHtml(c.company || c.name) + '</strong><span>' + escapeHtml([c.contact_name, c.country, c.reason].filter(Boolean).join(' · ')) + '</span><em>' + c.score + '%</em></button>';
    }).join('') + '</div>';
  } else if (!hasKnownCustomer) html += '<div class="quick-analysis-no-match">未从原文找到明确客户，请手动搜索确认。</div>';
  panel.innerHTML = html;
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

function setInboxReplyNextDate(days, button) {
  var date = new Date();
  date.setDate(date.getDate() + days);
  document.getElementById('inboxReplyNextDate').value = localDateString(date);
  markInboxReplyNextChip(button);
  setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', '');
  updateInboxReplySaveLabel();
}

function onInboxReplyNextInput(fromDate) {
  if (fromDate) markInboxReplyNextChip(null);
  else setAiFieldTag('inboxReplyNextTask', 'inboxReplyNextTaskAi', false);
  setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', '');
  updateInboxReplySaveLabel();
}

function inboxReplyNextStep() {
  var section = document.getElementById('communicationConfirmNext');
  if (!section || section.hidden) return { task: '', date: '' };
  return {
    task: document.getElementById('inboxReplyNextTask').value.trim(),
    date: document.getElementById('inboxReplyNextDate').value
  };
}

function updateInboxReplySaveLabel() {
  var button = document.getElementById('saveInboxReplyButton');
  if (!button || button.getAttribute('aria-busy') === 'true') return;
  var next = inboxReplyNextStep();
  button.textContent = next.task && next.date ? '保存并安排下一步' : '保存沟通记录';
}

function applyInboxReplyNextSuggestion() {
  var suggestion = String((_inboxReplyAnalysis && _inboxReplyAnalysis.suggested_next_action) || '').trim();
  var input = document.getElementById('inboxReplyNextTask');
  if (!suggestion || !input) return;
  input.value = suggestion;
  setAiFieldTag('inboxReplyNextTask', 'inboxReplyNextTaskAi', true);
  setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', '');
  updateInboxReplySaveLabel();
  if (!document.getElementById('inboxReplyNextDate').value) document.getElementById('inboxReplyNextDate').focus();
}

async function saveInboxReply() {
  var context = _communicationConfirmContext || {};
  var customerId = context.customerId || document.getElementById('inboxReplyCustomer').value;
  var content = document.getElementById('inboxReplyContent').value.trim();
  var followDate = document.getElementById('inboxReplyDate').value || localDateString();
  var reportIt = document.getElementById('inboxReplyReport').checked;
  var savedDirection = resolvedInboxReplyDirection();
  if (!content) {
    setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '请先记录沟通内容');
    document.getElementById('inboxReplyContent').focus();
    return;
  }
  setFieldInlineError('inboxReplyContent', 'inboxReplyContentError', '');
  if (!customerId) {
    setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', '请搜索并选择客户');
    document.getElementById('inboxReplyCustomerSearch').focus();
    return;
  }
  setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', '');
  var next = inboxReplyNextStep();
  if (!!next.task !== !!next.date) {
    setFieldInlineError('inboxReplyNextTask', 'inboxReplyNextError', next.task ? '请选择下一步日期' : '请写下一步要做什么');
    document.getElementById(next.task ? 'inboxReplyNextDate' : 'inboxReplyNextTask').focus();
    return;
  }
  var button = document.getElementById('saveInboxReplyButton');
  setInboxReplyBusy(button, true);
  try {
    var saved = null;
    if (context.reminderId) {
      saved = await api('/api/reminders/' + context.reminderId, {
        method: 'PUT', body: JSON.stringify({
          activity_content: content, activity_result: (_inboxReplyAnalysis && _inboxReplyAnalysis.summary) || '',
          activity_type: context.activityType || 'follow_up', direction: savedDirection,
          next_task: next.task, next_follow_up: next.date, is_reported: reportIt ? 1 : 0,
        })
      });
    } else {
      saved = await api('/api/customers/' + customerId + '/follow_history', {
        method: 'POST', body: JSON.stringify({
          activity_content: content, activity_result: (_inboxReplyAnalysis && _inboxReplyAnalysis.summary) || '',
          activity_type: context.activityType || 'follow_up', direction: savedDirection,
          follow_date: followDate, next_task: next.task, next_follow_up: next.date, is_reported: reportIt,
          source: context.source || 'manual', inbox_item_id: context.inboxItemId || '', contact_id: context.contactId || null,
        })
      });
    }
    if (liveCustomerCache(beginCustomerScope(customerId))) {
      var activity = saved && saved.activity ? Object.assign({ type: 'follow' }, saved.activity) : Object.assign({
        type: 'follow', id: saved && (saved.activity_id || saved.id),
        follow_date: followDate, content: content,
        result: (_inboxReplyAnalysis && _inboxReplyAnalysis.summary) || '',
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
    // 待归属沟通流水线：确认一条后直接载入下一条，不回列表。
    if (context.autoPipeline) {
      loadInbox();
      if (currentPage === 'dashboard') loadDashboard();
      var nextItem = inboxItems.find(function(entry) {
        return isInboxCommunicationCapture(entry) && Number(entry.id) !== Number(context.inboxItemId);
      });
      var total = context.queueSize || 1;
      showToast('已记录，待归属沟通还剩 ' + (nextItem ? Math.max(total - 1, 1) : 0) + ' 条', 'success');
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
    var nextNote = next.task ? ' · 下一步 ' + formatChineseDate(next.date) : '';
    if (context.reminderId && saved && saved.undo_token) {
      // 来自 Today 的「完成并记录」：待办已完成，给出撤销入口并可恢复回今日待办。
      showCompleteUndoToast(saved, '沟通已保存，待办已完成' + nextNote);
    } else {
      showToast((next.task ? '沟通已保存' : '沟通已保存到时间线') + nextNote, 'success');
    }
    loadInbox();
    if (currentPage === 'dashboard') loadDashboard();
  } catch (e) {
  } finally {
    if (!context.autoPipeline) setInboxReplyBusy(button, false);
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
    renderCustomerPicker(pickerId);
  });
  input.addEventListener('keydown', function(event) {
    var state = _customerPickerRegistry[pickerId];
    if (event.key === 'Enter' && state && state.filtered.length) {
      event.preventDefault();
      selectCustomerPicker(pickerId, 0);
    }
    if (event.key === 'Escape') closeCustomerPickerResults(results);
  });
  input.addEventListener('blur', function() {
    setTimeout(function() { closeCustomerPickerResults(results); }, 120);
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
  if (pickerId === 'inboxReplyCustomerPicker') setFieldInlineError('inboxReplyCustomerSearch', 'inboxReplyCustomerError', '');
}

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

function formatChineseToday(date) {
  var value = date || new Date();
  var weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return (value.getMonth() + 1) + '月' + value.getDate() + '日 · ' + weekdays[value.getDay()];
}


function arrangeOverdueReminders(button) {
  var today = localDateString();
  var overdue = (dashboardReminders || []).filter(function(item) {
    return !item.is_done && String(item.reminder_type || '').indexOf('outreach_') !== 0 &&
      String(item.remind_date || '').substring(0, 10) < today;
  });
  if (!overdue.length) { showToast('没有需要重新安排的逾期待办', 'success'); return; }
  if (!window.confirm('将 ' + overdue.length + ' 项逾期待办按当前优先顺序，安排到未来 9 个工作日？')) return;
  var original = button && button.textContent;
  if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); button.title = '正在整理'; }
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
        await api('/api/reminders/' + item.id + '/reschedule', {
          method: 'POST',
          body: JSON.stringify({ remind_date: businessDates[Math.floor(index / 5)], customer_id: item.customer_id })
        });
        changed++;
      } catch (error) {
        failed.push(item.customer_company || item.customer_name || ('#' + item.id));
      }
    }
    if (button) { button.disabled = false; button.removeAttribute('aria-busy'); button.title = '整理逾期'; button.textContent = original; }
    await loadDashboard();
    if (failed.length) showToast('已安排 ' + changed + ' 项，' + failed.length + ' 项因客户匹配冲突保留待处理', 'warning');
    else showToast('已按工作日安排 ' + changed + ' 项逾期待办', 'success');
  })().catch(function() {
    if (button) { button.disabled = false; button.removeAttribute('aria-busy'); button.title = '整理逾期'; button.textContent = original; }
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
var TIDE_GROUP_LABELS = { open: '窗口已开', later: '稍后开窗', none: '今天没有窗口', unknown: '时区未知' };
var TIDE_GROUP_ORDER = ['open', 'later', 'none', 'unknown'];
var _tidePreview = null;          // minutes into our day, or null for "now"
var _tideWindowsCache = {};       // tz@dayStart -> [{start,end,rawStart,rawEnd}]
var _tideActiveReminders = [];
var _tideUpcomingCache = [];
var _tideBound = false;
var _todayRendered = false;

function tideDayStartMs() {
  var d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function tideNowMin() { return (Date.now() - tideDayStartMs()) / 60000; }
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
  var tzs = [];
  for (var i = 0; i < rems.length; i++) {
    if (rems[i].timezone && tzs.indexOf(rems[i].timezone) < 0) tzs.push(rems[i].timezone);
  }
  var dayStart = tideDayStartMs();
  var N = 145, step = 10;
  var counts = [];
  for (var s = 0; s < N; s++) {
    var ms = dayStart + s * step * 60000;
    var c = 0;
    for (var z = 0; z < tzs.length; z++) if (tideIsWorking(tzs[z], ms)) c++;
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
  var hrs = document.querySelector('#todayTideChart .tide-hrs');
  if (hrs) {
    var html = '';
    for (var hh = 0; hh <= 24; hh += 3) html += '<span style="left:' + ((hh / 24) * 100).toFixed(2) + '%">' + (hh < 10 ? '0' : '') + hh + ':00</span>';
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
  if (pvEl) pvEl.style.left = 'calc(var(--c1) + (100% - var(--c1) - var(--c3)) * ' + pvX.toFixed(5) + ')';
  var root = document.getElementById('todayRoom');
  if (root) root.classList.toggle('is-previewing', _tidePreview != null);
  var ticks = document.querySelectorAll('#todayReminders .tide-nowtick');
  for (var i = 0; i < ticks.length; i++) ticks[i].style.left = (nowX * 100).toFixed(3) + '%';
}

function updateTideCaption() {
  var t = tideActiveMin();
  var w = tideWorkingCount(t);
  var label = _tidePreview == null ? ('现在 ' + tideClock(t)) : ('预演 ' + tideClock(t));
  var tideRoom = document.getElementById('todayRoom');
  var text = w.total ? (label + ' · ' + w.working + ' / ' + w.total + ' 位对方在工作时间')
    : (tideRoom && tideRoom.classList.contains('is-clear') ? (label + ' · 今天没有要跟进的客户') : (label + ' · 还没有客户设置时区'));
  var el = document.getElementById('todayTideCaption');
  if (el) el.textContent = text;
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
  var narrow = !!(window.matchMedia && window.matchMedia('(max-width: 820px)').matches);
  chart.setAttribute('tabindex', narrow ? '-1' : '0');
  chart.setAttribute('aria-hidden', narrow ? 'true' : 'false');
  if (narrow) clearTidePreview();
}
function initTodayTide() {
  if (_tideBound) return;
  var chart = document.getElementById('todayTideChart');
  if (!chart) return;
  _tideBound = true;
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
  var rem = r || (_tideActiveReminders || [])[0];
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

async function loadDashboard() {
  _pageDataLoadedAt = Date.now();
  _todayFactsCache = {};
  initTodayTide();
  var loadToken = ++_dashboardLoadToken;
  var errorEl = document.getElementById('todayDashboardError');
  var showError = function(message) {
    if (!errorEl) return;
    errorEl.hidden = false;
    errorEl.innerHTML = '<span>' + escapeHtml(message || '今天数据暂时无法加载') + '</span><button type="button" class="btn btn-sm" onclick="loadDashboard()">重新加载</button>';
  };
  var clearError = function() { if (errorEl) { errorEl.hidden = true; errorEl.innerHTML = ''; } };
  clearError();

  // Keep each panel independent. A failed optional section must not turn the
  // whole workbench into a misleading “没有待办” state. Each request paints as
  // soon as it settles, so a slow stats/weekly/logs read never holds today's
  // todo list back; the two reminder reads still decide the 14-day schedule
  // together so a failed “未来 14 天” never blanks the table.
  var statsRequest = api('/api/stats');
  var todayRequest = api('/api/reminders/today');
  var upcomingRequest = api('/api/reminders/upcoming');
  var logsRequest = api('/api/logs?limit=8');
  var weeklyRequest = api('/api/my-weekly-logs');
  var todaySettled = false;
  var todaySucceeded = false;
  var upcomingSettled = false;
  var upcomingResult = null;
  var todayFailed = false;

  // A slower earlier read must not repaint today's stats/reminders over a newer
  // one (e.g. completing a task then returning to Today).
  var isStale = function() { return loadToken !== _dashboardLoadToken; };
  var renderTodayScheduleIfReady = function() {
    if (isStale() || !todaySettled || !upcomingSettled) return;
    if (upcomingResult && upcomingResult.ok) {
      clearTodayUpcomingError();
      renderTodaySchedule((dashboardReminders || []).concat(upcomingResult.value));
    } else {
      renderTodayUpcomingError();
    }
    // The empty-day line (“下一件：…”) reads _tideUpcomingCache, so refresh it
    // once the upcoming read has settled too.
    if (todaySucceeded && !(dashboardReminders || []).length) renderTodayTasks(dashboardReminders);
  };

  var statsDone = statsRequest.then(function(stats) {
    if (isStale()) return;
    stats = stats || {};
    var followingEl = document.getElementById('statFollowing');
    if (followingEl) followingEl.textContent = stats.pending || 0;
    document.getElementById('dashDate').textContent = formatChineseToday();
    var distEl = document.getElementById('statusDist');
    if (distEl) {
      var total = stats.total || 1;
      var statusColors = { '未标记': '#9B8E82', '成交': '#5B7B5A', '流失': '#A0522D' };
      var sc = stats.stage_counts || {};
      var distHtml = '';
      for (var s in sc) {
        var c = sc[s];
        var pct = Math.round(c / total * 100);
        distHtml += '<div style="margin-bottom:12px;"><div style="display:flex;justify-content:space-between;font-size:0.82rem;"><span style="color:var(--fg-secondary);">' + s + '</span><span style="color:var(--fg-muted);">' + c + ' (' + pct + '%)</span></div><div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%;background:' + (statusColors[s] || '#9B8E82') + ';"></div></div></div>';
      }
      if (!distHtml) distHtml = '<div class="empty-state"><p>暂无数据</p></div>';
      distEl.innerHTML = distHtml;
    }
  }, function() {
    if (isStale() || todayFailed) return;
    showError('今天统计暂时无法加载，客户数据没有被清空。');
  });

  var todayDone = todayRequest.then(function(reminders) {
    if (isStale()) return;
    dashboardReminders = reminders || [];
    _todayRendered = true;
    todaySucceeded = true;
    clearTodayStale();
    renderTodayTasks(dashboardReminders);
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
      todayFailed = true;
      dashboardReminders = [];
      renderTodayError();
      showError('今日跟进暂时无法加载；待办没有被标记完成，客户数据也没有被清空。');
    }
    renderTodayScheduleIfReady();
  });

  var upcomingDone = upcomingRequest.then(function(upcoming) {
    if (isStale()) return;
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

  var logsDone = logsRequest.then(function(logs) {
    if (isStale()) return;
    logs = logs || [];
    var actEl = document.getElementById('recentActivity');
    if (actEl) actEl.innerHTML = logs.length ? logs.map(function(l) {
      return '<div class="log-item"><span class="log-time">' + escapeHtml(l.created_at || '') + '</span><span class="log-action">' + escapeHtml(l.action || '') + '</span><span class="log-detail">' + renderRichText(l.details || '') + '</span></div>';
    }).join('') : '<div class="empty-state"><p>暂无最近动态</p></div>';
  }, function() {});

  var weeklyDone = weeklyRequest.then(function(data) {
    if (isStale()) return;
    loadWeeklyFollowList(data || []);
  }, function() {});

  await Promise.allSettled([statsDone, todayDone, upcomingDone, logsDone, weeklyDone]);
}

function renderTodayError() {
  setTodayWorkspaceEmpty(true);
  updateTodayQueueLabel([]);
  var remEl = document.getElementById('todayReminders');
  if (remEl) {
    remEl.innerHTML = '<div class="today-load-error" role="status"><strong>今天的待办没有加载出来</strong><span>这可能是网络或服务问题，不是「今天没有待办」。待办没有被标记完成，客户数据也没有被清空。</span></div>';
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
  var at = _pageDataLoadedAt ? new Date(_pageDataLoadedAt) : null;
  var hhmm = at ? (('0' + at.getHours()).slice(-2) + ':' + ('0' + at.getMinutes()).slice(-2)) : '';
  el.hidden = false;
  el.innerHTML = '<span>刷新失败 · 显示的是 ' + escapeHtml(hhmm) + ' 加载的内容，没有丢失任何待办</span><button type="button" class="btn btn-sm" onclick="loadDashboard()">重试</button>';
}

function clearTodayStale() {
  var el = document.getElementById('todayStaleBanner');
  if (el) { el.hidden = true; el.innerHTML = ''; }
}

function renderTodayUpcomingError() {
  var el = document.getElementById('todayUpcomingError');
  if (el) {
    el.hidden = false;
    el.innerHTML = '<span>未来 14 天暂时无法加载。</span><button type="button" class="btn btn-sm" onclick="reloadTodayUpcoming()">重试</button>';
  }
  var grid = document.getElementById('todayScheduleGrid');
  if (grid) grid.innerHTML = '';
  var detail = document.getElementById('todayScheduleDetail');
  if (detail) detail.textContent = '加载失败后这里暂不显示';
}

function clearTodayUpcomingError() {
  var el = document.getElementById('todayUpcomingError');
  if (el) { el.hidden = true; el.innerHTML = ''; }
}

function reloadTodayUpcoming() {
  clearTodayUpcomingError();
  return api('/api/reminders/upcoming').then(function(upcoming) {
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

function renderTodayTasks(reminders) {
  var remEl = document.getElementById('todayReminders');
  if (!remEl) return;
  _tideActiveReminders = reminders || [];
  _tideWindowsCache = {};
  var isEmpty = !reminders || reminders.length === 0;
  setTodayWorkspaceEmpty(isEmpty);
  // Nothing due: the empty day chart and its time controls carry no meaning
  // (a brand-new member has no customers at all), so the room drops them.
  var tideRoom = document.getElementById('todayRoom');
  if (tideRoom) tideRoom.classList.toggle('is-clear', isEmpty);
  updateTodayQueueLabel(reminders);
  if (isEmpty) {
    toggleTodayQueue(false);
    clearTidePreview();
    remEl.innerHTML = '<div class="today-clear"><strong>今天已经处理完了</strong><span>' + escapeHtml(tideEmptyNextText()) + '</span></div>';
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
    return;
  }

  var selectedRow = remEl.querySelector('.today-task-row.selected');
  var selectedId = selectedRow ? Number(selectedRow.dataset.reminderId) : Number(reminders[0].id);
  var hadSelection = !!selectedRow && reminders.some(function(item) { return Number(item.id) === selectedId; });
  if (!reminders.some(function(item) { return Number(item.id) === selectedId; })) selectedId = Number(reminders[0].id);
  reconcileKeyedElements(remEl, reminders, {
    selector: '.today-task-row',
    key: function(item) { return 'reminder-' + item.id; },
    render: function(item, index) { return buildTodayTaskRow(item, index, Number(item.id) === selectedId); }
  });
  applyTodayGroups();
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
  renderTodayFocus(reminders.filter(function(item) { return Number(item.id) === selectedId; })[0] || reminders[0]);
}

// One last thing to look forward to, when the day itself is clear.
function tideEmptyNextText() {
  var up = _tideUpcomingCache || [];
  if (!up.length) return '接下来 14 天也没有安排。';
  var first = up[0];
  var date = String(first.remind_date || '').substring(0, 10);
  var who = first.customer_company || first.customer_name || '客户';
  return '下一件：' + formatChineseDate(date) + ' · ' + who;
}

function buildTodayTaskRow(r, index, selected) {
  var today = localDateString();
  var date = String(r.remind_date || '').substring(0, 10);
  var overdueDays = date ? Math.round((new Date(today + 'T00:00:00') - new Date(date + 'T00:00:00')) / 86400000) : 0;
  var overdueLabel = overdueDays > 0 ? ('逾期 ' + overdueDays + ' 天') : '';
  var name = r.customer_company || r.customer_name || '未命名客户';
  var action = r.task_title || r.title || r.content || '联系客户';
  var customerId = Number(r.customer_id);
  var isMultiSelected = selectedTodayCustomers.has(customerId);
  var t = tideActiveMin();
  return '<div class="today-task-row tide-row' + (selected ? ' selected' : '') + (isMultiSelected ? ' is-multi-selected' : '') + '" data-reminder-id="' + r.id + '" data-customer-id="' + customerId + '" data-remind-date="' + escapeHtml(date) + '" data-due-group="' + todayDueGroup(r.remind_date) + '" data-tide-state="' + (r.timezone ? tideGroupOf(r, t) : 'unknown') + '" role="button" tabindex="0" onclick="selectTodayReminder(' + r.id + ')" onkeydown="if(event.target===this&&(event.key===\'Enter\'||event.key===\' \')){event.preventDefault();selectTodayReminder(' + r.id + ')}">' +
    '<div class="tide-c1">' +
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
    if (indexEl) indexEl.textContent = index + 1;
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
function applyTodayGroups() {
  var list = document.getElementById('todayReminders');
  if (!list) return;
  var t = tideActiveMin();
  var rowEls = Array.prototype.slice.call(list.querySelectorAll('.today-task-row'));
  if (!rowEls.length) return;
  var byId = {};
  rowEls.forEach(function(row) { byId[row.dataset.reminderId] = row; });
  var groups = tideOrderedGroups(_tideActiveReminders, t);
  var reduceMotion = document.documentElement.classList.contains('reduce-motion') ||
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
  list.textContent = '';
  list.appendChild(frag);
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
  var selected = dashboardReminders.find(function(r) { return Number(r.id) === Number(reminderId); });
  if (!selected) return;
  document.querySelectorAll('#todayReminders .today-task-row').forEach(function(row) {
    row.classList.toggle('selected', Number(row.dataset.reminderId) === Number(reminderId));
  });
  renderTodayFocus(selected);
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
  // The room holds one sentence and one solid button: what happens next, and the
  // way to record that it happened. Everything else is a quiet secondary action.
  setHtmlIfChanged(el, '<div class="room-acts">' +
      '<button type="button" class="room-act primary" onclick="openTodayCommunicationConfirm()" title="确认记录后，这条待办会一并完成，也可以顺手安排下一步">记录沟通</button>' +
      '<button type="button" class="room-act" onclick="openEditModal(' + Number(r.customer_id) + ',{returnTo:\'dashboard\'})">查看客户</button>' +
      (website ? '<a class="room-act" href="' + escapeHtml(website) + '" target="_blank" rel="noopener">访问网站</a>' : '') +
    '</div>' +
    (contact ? '<p class="room-hint">联系人：' + escapeHtml(contact) + '</p>' : ''));
  renderTodayWideDetail(r, name, meta, website);
  updateTodayFocusClock(r);
  updateTodayRoomStatus();
  if (window.refreshDaylightRest) window.refreshDaylightRest();
}

// "9 月 29 日 · 2 天后" — the date and how far away it is, on one line.
function todayWhenText(dateValue) {
  var date = String(dateValue || '').substring(0, 10);
  if (!date) return '';
  var diff = Math.round((new Date(date + 'T00:00:00') - new Date(localDateString() + 'T00:00:00')) / 86400000);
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
  if (!items.length) {
    // 最后一条先在原处淡出，再换成空状态。
    body.classList.remove('lit-group--dim', 'has-lit');
    replaceAfterRowsFade(body, '.room-row',
      '<div class="room-note">' + emptyStateHtml('timeline', '还没有沟通记录', '第一次沟通发生后，会先出现在这里。', '', { compact: true }) + '</div>');
    if (meta) meta.textContent = '';
    return;
  }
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
  if (meta) meta.textContent = items.length > _TODAY_FACTS_LIMIT ? '最近 ' + _TODAY_FACTS_LIMIT + ' 条' : items.length + ' 条记录';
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
  if (!hasRows) {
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
    if (meta) meta.textContent = '';
    body.innerHTML = '<div class="room-note is-error" role="alert"><span>最近沟通暂时无法读取，客户数据没有被清空。</span> <button type="button" class="room-act" onclick="loadTodayFacts(' + id + ')">重新加载</button></div>';
  }
}

function renderTodayWideDetail(r, name, meta, website) {
  var el = document.getElementById('todayWideDetail');
  if (!el) return;
  el.dataset.reminderId = r.id;
  el.dataset.customerId = r.customer_id;
  el.dataset.customerName = name;
  // 同一个客户、同一份抬头：右栏保持原样，最近沟通的列表容器不重建，刷新时行才能留在原位。
  var signature = JSON.stringify([r.customer_id, name, meta, website]);
  if (el.dataset.shellSignature === signature && el.querySelector('#todayFacts')) { loadTodayFacts(r.customer_id); return; }
  el.dataset.shellSignature = signature;
  setHtmlIfChanged(el,
    '<div class="room-ident"><h3 class="room-company">' + handUnderlined(escapeHtml(name)) + '</h3>' +
      (meta ? '<p class="room-lines">' + escapeHtml(meta) + '</p>' : '') +
      '<div class="tide-dock-clock" id="todayDockClock"></div></div>' +
    '<section class="room-panel" aria-label="最近沟通">' +
      '<div class="room-panel-head"><span class="micro">最近沟通</span><span class="micro tnum" id="todayFactsMeta"></span></div>' +
      '<div class="room-panel-body lit-group" id="todayFacts" aria-live="polite"></div>' +
    '</section>', { silent: true });
  playContentReveal(el);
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
      '<span class="schedule-weekday">' + weekdays[date.getDay()] + '</span><strong>' + date.getDate() + '</strong>' +
      (tasks.length ? '<span class="schedule-count">' + tasks.length + ' 项</span>' : '<span class="schedule-empty">—</span>') + '</button>';
  }
  setHtmlIfChanged(grid, html, { silent: true });
  var initialDate = preferDate || firstTaskDate || localDateString(new Date(Date.now() + 86400000));
  showTodayScheduleDetail(initialDate);
}

function showTodayScheduleDetail(dateStr) {
  document.querySelectorAll('.today-schedule-day').forEach(function(day) {
    day.classList.toggle('selected', day.dataset.scheduleDate === dateStr);
  });
  var tasks = todayScheduleData[dateStr] || [];
  var el = document.getElementById('todayScheduleDetail');
  if (!el) return;
  if (!tasks.length) {
    setHtmlIfChanged(el, '<strong>' + formatChineseDate(dateStr) + '</strong><span>没有安排</span>');
    return;
  }
  var html = '<strong>' + formatChineseDate(dateStr) + '</strong><div class="schedule-detail-items">';
  tasks.forEach(function(r) {
    html += '<div class="schedule-detail-item"><span><b>' + escapeHtml(r.customer_company || r.customer_name || '客户') + '</b>' + escapeHtml(' · ' + (r.task_title || r.title || r.content || '联系客户')) + '</span><button class="text-action" onclick="openCompleteModal(' + r.id + ')">记录</button></div>';
  });
  setHtmlIfChanged(el, html + '</div>');
}

async function loadWeeklyFollowList(prefetchedData) {
  try {
    var data = prefetchedData || await api('/api/my-weekly-logs');
    var el = document.getElementById('weeklyFollowList');
    
    // Merge and sort
    var items = [];
    (data.follow_logs || []).forEach(function(f) {
      items.push({
        type: 'follow',
        id: f.id,
        date: f.follow_date || '',
        customer_id: f.customer_id,
        customer: f.customer_company || f.customer_name || '客户',
        content: f.content || '',
        result: f.result || '',
        is_reported: f.is_reported || false,
        meta: communicationDisplayText(f.result || f.content || '', f.activity_type, f.direction).substring(0, 60),
      });
    });
    (data.outreach_logs || []).forEach(function(o) {
      items.push({
        type: 'outreach',
        id: o.id,
        date: o.sent_date || '',
        customer_id: o.customer_id,
        customer: o.customer_company || o.customer_name || '客户',
        content: o.subject || '',
        result: o.reply_status || '',
        is_reported: o.is_reported || false,
        meta: (o.content || '').substring(0, 60),
      });
    });
    items.sort(function(a, b) { return b.date.localeCompare(a.date); });
    
    if (items.length === 0) {
      el.innerHTML = emptyStateHtml('week', '本周暂无沟通记录', '在“完成跟进”里勾选“同步到周报”后，会出现在这里。', '', { compact: true });
      return;
    }
    
    var html = '';
    items.forEach(function(item) {
      var icon = item.type === 'follow' ? uiIcon('message') : uiIcon('mail');
      var iconClass = item.type === 'follow' ? 'follow' : 'outreach';
      var star = uiIcon('star');
      var starClass = item.is_reported ? 'reported' : '';
      var starTitle = item.is_reported ? '从本周工作中移除' : '加入本周工作';
      
      html += '<div class="dash-wl-item">';
      html += '<div class="dash-wl-icon ' + iconClass + '">' + icon + '</div>';
      html += '<div class="dash-wl-info">';
      html += '<div class="dash-wl-cust"><a href="javascript:void(0)" onclick="openEditModal(' + item.customer_id + ',{returnTo:\'dashboard\',locateKey:\'' + escapeHtml(customerTimelineKey({ type: item.type, id: item.id })) + '\'})">' + escapeHtml(item.customer) + '</a></div>';
      html += '<div class="dash-wl-text" title="' + escapeHtml(item.content) + '">' + (item.type === 'follow' ? renderRichText(item.meta || item.content) : escapeHtml(item.meta || item.content)) + '</div>';
      html += '<div class="dash-wl-date">' + formatDate(item.date) + '</div>';
      html += '</div>';
      html += '<div class="dash-wl-report"><button class="' + starClass + '" onclick="toggleReportFromDashboard(\'' + item.type + '\',' + item.id + ')" title="' + starTitle + '">' + star + '</button></div>';
      html += '</div>';
    });
    el.innerHTML = html;
  } catch(e) { console.error(e); }
}

async function toggleReportFromDashboard(type, id) {
  try {
    var url = type === 'follow'
      ? '/api/follow-history/' + id + '/report'
      : '/api/outreach/' + id + '/report';
    var res = await api(url, { method: 'POST' });
    showToast(res.is_reported ? '已加入本周工作' : '已从本周工作中移除', 'success');
    loadWeeklyFollowList();
  } catch(e) {}
}

async function batchCompleteToday() {
  try {
    var reminders = await api('/api/reminders/today');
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
  if (!_defaultNavOrder) _defaultNavOrder = Object.keys(items);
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
  if (!userPreferences) userPreferences = defaultUserPreferences();
  var modules = userPreferences.modules || {};
  var moduleGrid = document.getElementById('moduleSettingsGrid');
  if (moduleGrid) moduleGrid.innerHTML = Object.keys(MODULE_LABELS).map(function(key) {
    return '<label class="module-setting"><span><strong>' + MODULE_LABELS[key][0] + '</strong></span><input type="checkbox" data-setting-module="' + key + '" ' + (modules[key] !== false ? 'checked' : '') + '></label>';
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

function renderNavOrderSettings() {
  var container = document.getElementById('navOrderSettings');
  if (!container || !userPreferences) return;
  container.innerHTML = (userPreferences.nav_order || []).map(function(page, index) {
    return '<div class="nav-order-item"><span>' + (NAV_LABELS[page] || page) + '</span><button type="button" title="上移" aria-label="上移" onclick="movePreferenceNav(' + index + ',-1)">' + uiIcon('up') + '</button><button type="button" title="下移" aria-label="下移" onclick="movePreferenceNav(' + index + ',1)">' + uiIcon('down') + '</button></div>';
  }).join('');
}

function movePreferenceNav(index, delta) {
  var order = (userPreferences.nav_order || []).slice();
  var target = index + delta;
  if (target < 0 || target >= order.length) return;
  var item = order[index]; order[index] = order[target]; order[target] = item;
  userPreferences.nav_order = order;
  renderNavOrderSettings();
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
  container.innerHTML = '<div class="ai-config-status-main"><span class="ai-config-status-dot ' + stateClass + '" aria-hidden="true"></span><strong>当前接口：' + escapeHtml(provider) + '</strong><span>' + escapeHtml(state) + '</span></div>' +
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
  if (apiKeyField) apiKeyField.hidden = isAuto;
  apiKey.value = '';
  apiKey.placeholder = info.local ? '本地服务无需 API Key' :
    (info.api_key_configured ? '已配置，留空表示保留现有 Key' : '粘贴服务商 API Key');
  baseUrl.value = isAuto ? '' : (info.base_url || AI_CONFIG_PROVIDER_DEFAULTS[provider].base_url);
  model.value = isAuto ? '' : (info.model || AI_CONFIG_PROVIDER_DEFAULTS[provider].model);
  if (help) {
    help.textContent = isAuto
      ? '自动模式只会从已配置连接中选择一套共享连接；如需新增或替换 Key，请选择具体服务商。'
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

async function loadAiConfig() {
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

// ========== CUSTOMERS LIST ==========
var customerView = 'all';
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
  views.push({ name: name.trim(), view: customerView, search: search, filters: getCustomerFilterValues() });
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
  if (panel) panel.hidden = !panel.hidden;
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
  element.innerHTML = searchChip + (filters || []).map(function(item) { return '<span>' + escapeHtml(item) + '</span>'; }).join('');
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
    var params = new URLSearchParams({ search: search, view: customerView, page: customerPage, per_page: customerView === 'priority' ? 100 : 30, sort: 'updated_at', order: 'desc' });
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
// One long scroll ordered by 最近发生 (design/rooms/customers.md).  Everything
// here is read-only: GET /api/customers/ledger gives counts, segment subtotals
// and a light index (id, days, flags) for the ruler; GET
// /api/customers/ledger/rows returns the fixed-height rows currently in view.
// The classic list is kept for the manual-order and archived views only.
var LEDGER_VIEWS = [
  { id: 'all', label: '全部' }, { id: 'uncontacted', label: '未获回复' }, { id: 'communicated', label: '已有联系' },
  { id: 'waiting', label: '等待回复' }, { id: 'silent', label: '长期未联系' }, { id: 'no_next', label: '尚无下一步' }
];
var LEDGER_FLAG_OVERDUE = 1, LEDGER_FLAG_NO_NEXT = 2, LEDGER_FLAG_WAITING = 4, LEDGER_FLAG_SILENT = 8, LEDGER_FLAG_CONTACT = 16;
var LEDGER_BLOCK = 50;
var LEDGER_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
var LD = {
  ready: false, state: 'loading', error: null, view: 'all', query: '', token: 0,
  total: 0, counts: null, segments: [], today: '', hints: {},
  order: [], flags: [], days: [], pos: {},
  items: [], offs: new Float64Array(1), itemOfPos: [], segOfItem: [],
  rows: {}, blocks: {}, cur: null, nodes: {}, erow: 70, hrow: 76,
  raf: 0, fetchTimer: 0, lensTimer: 0, lensPos: -1, dragging: false, refreshing: false
};

function isLedgerView(view) {
  return LEDGER_VIEWS.some(function(item) { return item.id === view; });
}

function ledgerEl(id) { return document.getElementById(id); }

function setCustomerMode(mode) {
  var page = ledgerEl('page-customers');
  if (page) page.dataset.customerMode = mode;
  document.documentElement.dataset.customerMode = mode;
  var shared = ledgerEl('customerSharedTools');
  var slot = ledgerEl('ledgerToolsSlot');
  var legacyList = ledgerEl('customerLegacyList');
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
  });
  scroll.addEventListener('dblclick', function(event) {
    var node = event.target.closest('.ld-ent');
    if (node) ledgerOpen(Number(node.dataset.id));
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
    if (name === 'retry') loadLedger();
    else if (name === 'retry-rows') { LD.blocks = {}; ledgerNotice(''); ledgerEnsureRows(); }
    else if (name === 'clear-search') { clearCustomerSearch(); var box = ledgerEl('ledgerSearch'); if (box) box.focus(); }
    else if (name === 'clear-filters') clearCustomerFilters();
    else if (name === 'all-view') setCustomerView('all');
    else if (name === 'add') openAddCustomerModal();
    else if (name === 'open') ledgerOpen(Number(action.dataset.id));
    else if (name === 'archive') ledgerArchive(Number(action.dataset.id));
  });
  ledgerEl('ledgerViews').addEventListener('click', function(event) {
    var button = event.target.closest('button[data-view]');
    if (button) setCustomerView(button.dataset.view);
  });
  var input = ledgerEl('ledgerSearch');
  var timer = 0;
  var composing = false;
  // Run the search for whatever is in the box right now; resolves once the list is current.
  var searchNow = function() {
    clearTimeout(timer);
    var global = ledgerEl('globalPageSearch');
    if (global) global.value = input.value;
    customerPage = 1;
    return loadLedger();
  };
  var schedule = function() {
    ledgerEl('ledgerSearchBox').classList.toggle('has-text', !!input.value);
    clearTimeout(timer);
    // While a pinyin/kana IME is composing, the box holds half-typed syllables
    // ("a si ta"); searching them makes the list flicker through wrong results.
    if (composing) return;
    timer = setTimeout(searchNow, 220);
  };
  input.addEventListener('compositionstart', function() { composing = true; clearTimeout(timer); });
  input.addEventListener('compositionend', function() { composing = false; schedule(); });
  input.addEventListener('input', function(event) {
    if (event.isComposing) composing = true;
    schedule();
  });
  input.addEventListener('keydown', function(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      scroll.focus({ preventScroll: true });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      // Searching for a name and pressing Enter opens the best match; with an empty box it just enters the list.
      var query = input.value.trim();
      if (!query) { scroll.focus({ preventScroll: true }); return; }
      rememberRecentSearchTerm(input.value);
      clearTimeout(timer);
      var global = ledgerEl('globalPageSearch');
      if (global) global.value = input.value;
      // The list already answers this exact query: open the best match without searching again.
      if (LD.query === query && LD.state === 'ok' && !LD.refreshing && ledgerEl('ledgerNotice').hidden && LD.order.length) {
        ledgerOpen(LD.order[0]);
        return;
      }
      searchNow().then(function() {
        if (ledgerEl('ledgerSearch').value.trim() === LD.query && ledgerEl('ledgerNotice').hidden && LD.state === 'ok' && LD.order.length) ledgerOpen(LD.order[0]);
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
    ledgerFit();
    ledgerLayout(true);
  });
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

async function loadLedger(options) {
  options = options || {};
  ledgerInit();
  _pageDataLoadedAt = Date.now();
  syncCustomersRoute();
  var token = ++LD.token;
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
  try {
    var params = new URLSearchParams({ view: customerView });
    if (LD.query) params.set('search', LD.query);
    Object.keys(customerFilters || {}).forEach(function(key) { if (customerFilters[key] !== '') params.set(key, customerFilters[key]); });
    if (new URLSearchParams(window.location.search).get('motion_state') === 'customer_error') throw new Error('QA simulated customer failure');
    var data = await api('/api/customers/ledger?' + params.toString(), { silentError: true });
    if (token !== LD.token) return;
    if (data === null) {
      var expired = new Error('登录已过期');
      expired.kind = 'auth';
      throw expired;
    }
    ledgerApply(data, keep);
  } catch (error) {
    if (token !== LD.token) return;
    LD.refreshing = false;
    if (hadContent) {
      ledgerNotice('刷新失败，显示的是上一次读取的客户。', true);
    } else {
      LD.error = ledgerDescribeError(error);
      ledgerShowState('error');
    }
    scroll.setAttribute('aria-busy', 'false');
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
  var selectedView = LEDGER_VIEWS.filter(function(item) { return item.id === LD.view; })[0];
  ledgerEl('ledgerLive').textContent = (selectedView ? selectedView.label : '客户') + '，共 ' + LD.total + ' 位客户';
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

function ledgerDue(row) {
  if (!row.next_task_date) return { text: '尚无下一步', cls: 'none' };
  var days = row.next_task_days;
  var parts = String(row.next_task_date).split('-');
  var date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  var short = (date.getMonth() + 1) + '/' + date.getDate();
  if (days === null || days === undefined) return { text: short, cls: 'later' };
  if (days < 0) return { text: '逾期 ' + (-days) + ' 天', cls: 'over' };
  if (days === 0) return { text: '今天', cls: 'soon' };
  if (days === 1) return { text: '明天', cls: 'soon' };
  if (days < 7) return { text: LEDGER_WEEKDAYS[date.getDay()], cls: 'soon' };
  return { text: short, cls: 'later' };
}

function ledgerGroupHtml(segment) {
  var parts = ['<b>' + segment.count + ' 家</b>'];
  if (segment.overdue) parts.push('<span class="ld-over">' + statusGlyph('alert', '逾期 ' + segment.overdue + ' 家', segment.overdue) + '</span>');
  if (segment.waiting) parts.push(statusGlyph('wait', '等待回复 ' + segment.waiting + ' 家', segment.waiting));
  if (segment.no_next) parts.push(statusGlyph('none', '尚无下一步 ' + segment.no_next + ' 家', segment.no_next));
  if (segment.silent) parts.push(statusGlyph('clock', '长期未联系 ' + segment.silent + ' 家', segment.silent));
  return '<span class="ld-gl">' + escapeHtml(segment.label) + '</span><span class="ld-gr">' + parts.join(' · ') + '</span>';
}

function ledgerDuplicateHtml(id) {
  // A search shows one row per same-name company; say what it stands for.
  var hint = LD.hints[id];
  if (!hint || !hint.count) return '';
  var tail = hint.has_activity ? '<em>（含沟通）</em>' : '';
  return '<span class="ld-dup">另有 ' + hint.count + ' 条同名记录' + tail + '</span>';
}

function ledgerRowHtml(row) {
  var due = ledgerDue(row);
  var query = LD.query;
  var company = row.company || '未命名公司';
  var what = row.days === null ? '' : (row.waiting_reply ? statusGlyph('wait', '等待回复') : (row.has_contact ? statusGlyph('done', '已有联系') : statusGlyph('none', '未获回复')));
  var shownCountry = countryDisplayName(row.country);
  var cf = [shownCountry, row.field, customerSourceLabel(row.source)].filter(Boolean).join(' · ') || '—';
  var cfTitle = row.country && shownCountry !== String(row.country).trim() ? ' title="' + escapeHtml(row.country) + '"' : '';
  var dup = ledgerDuplicateHtml(row.id);
  var snippet;
  // A company-name hit is already shown (and marked) on the line above; say where else it matched.
  if (row.match && query && row.match.indexOf('公司名称 · ') !== 0) snippet = '命中 · ' + highlightSearchText(row.match, query);
  else if (row.activity_snippet || row.activity_kind) snippet = escapeHtml([row.activity_kind, row.activity_snippet].filter(Boolean).join(' · '));
  else snippet = '尚无沟通记录';
  var next = row.next_task_date
    ? '<span class="ld-nx ' + (due.cls === 'over' ? 'is-over' : '') + '"><em>' +
        (due.cls === 'over' ? statusGlyph('alert', due.text, (-row.next_task_days) + ' 天') : escapeHtml(due.text)) +
        '</em> · ' + escapeHtml(row.next_task_title || '已安排') + '</span>'
    : '<span class="ld-nx is-none">' + statusGlyph('none', '尚无下一步') + '</span>';
  return '<i class="ld-lit"></i>' +
    '<div class="ld-l1"><span class="ld-co" title="' + escapeHtml(company) + '">' + highlightSearchText(company, query) + '</span>' + dup + '<i class="ld-lead"></i>' +
    '<span class="ld-wh" title="' + escapeHtml(row.event_date || '尚无沟通记录') + '">' + escapeHtml(ledgerRelative(row.days)) + (what ? '<i>' + what + '</i>' : '') + '</span></div>' +
    '<div class="ld-l2"><span class="ld-cf"' + cfTitle + '>' + highlightSearchText(cf, query) + '</span><span class="ld-sn">' + snippet + '</span>' + next + '</div>' +
    '<div class="ld-row-acts"><button class="ld-open" type="button" tabindex="-1" data-ld-open="' + row.id + '">打开 <kbd>↵</kbd></button>' +
    '<button class="ld-quiet" type="button" tabindex="-1" data-ld-archive="' + row.id + '">归档</button></div>';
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
    countryDisplayName(row.country), ledgerRelative(row.days), due.text].filter(Boolean).join('，'));
  node.innerHTML = ledgerRowHtml(row);
}

function ledgerNotice(message, withRetry) {
  var notice = ledgerEl('ledgerNotice');
  if (!notice) return;
  notice.hidden = !message;
  notice.innerHTML = message ? '<span>' + escapeHtml(message) + '</span><button type="button" class="ld-link" data-ld-act="' + (withRetry === 'rows' ? 'retry-rows' : 'retry') + '">重试</button>' : '';
}

function ledgerEnsureRows() {
  if (!LD.items.length) return;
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
  if (LD.blocks[block]) return;
  var ids = LD.order.slice(block * LEDGER_BLOCK, (block + 1) * LEDGER_BLOCK);
  if (!ids.length) return;
  LD.blocks[block] = 'loading';
  var token = LD.token;
  var params = new URLSearchParams({ ids: ids.join(',') });
  if (LD.query) params.set('search', LD.query);
  try {
    var data = await api('/api/customers/ledger/rows?' + params.toString(), { silentError: true });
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
  if (!options.noReveal) ledgerReveal(LD.itemOfPos[LD.pos[id]]);
  ledgerSyncActive();
  ledgerRunning();
  drawLedgerRuler();
  ledgerDockUpdate();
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
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (!LD.items.length) return;
  var scroll = ledgerEl('ledgerScroll');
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
    return '<button type="button" data-view="' + view.id + '" aria-pressed="' + (view.id === customerView ? 'true' : 'false') + '" title="按 ' + (index + 1) + '">' +
      escapeHtml(view.label) + ' <i>' + count + '</i></button>';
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
    escapeHtml([countryDisplayName(row.country), ledgerRelative(row.days), due.text].filter(Boolean).join(' · ')) + '</span></div>' +
    '<button class="ld-quiet" type="button" data-ld-act="archive" data-id="' + row.id + '">归档</button>' +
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
      escapeHtml([countryDisplayName(row.country), ledgerRelative(row.days)].filter(Boolean).join(' · ')) + '</i>';
  } else {
    lens.innerHTML = '<i>' + escapeHtml(ledgerRelative(LD.days[position])) + ' · 第 ' + (position + 1) + ' 条</i>';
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
    tbody.innerHTML = '<div class="empty-state"><p>暂未找到客户</p></div>';
    return;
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
      var dragHeading = row.querySelector('.customer-company-heading').cloneNode(true);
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
    await showAppPrompt({ title: '客户邮箱', message: '浏览器未能直接复制，邮箱已整理在下方。', label: '邮箱地址', value: text, readonly: true, submitLabel: '完成' });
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
  if (number) number.textContent = '客户详情' + (customer.id ? ' ' + String(customer.id).padStart(3, '0') : '');
  var aiButton = document.getElementById('customerAiInboxButton');
  if (aiButton) {
    aiButton.hidden = !(currentUser && currentUser.id && customer.id);
  }
  if (!meta) return;
  var site = customerWebsiteParts(customer);
  var level = customer.level ? customerLevelForDisplay(customer.level) : '';
  var first = [customer.country, customer.industry || customer.field, level].filter(Boolean).map(escapeHtml).join(' · ');
  var second = [customer.source_detail, customerSourceLabel(customer.source)].filter(Boolean).map(escapeHtml);
  if (site.url) second.push('<a class="cw-site" href="' + escapeHtml(site.url) + '" target="_blank" rel="noopener" title="在新窗口访问 ' + escapeHtml(site.host) + '">' + escapeHtml(site.host) + '</a>');
  var aliases = (customer.aliases || []).filter(Boolean);
  if (aliases.length) second.unshift('又名 ' + aliases.map(escapeHtml).join('、'));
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
  brand.textContent = label;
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
  try { sessionStorage.setItem(key, JSON.stringify(collectCustomerProfileValues())); } catch (e) {}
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
    var field = document.getElementById(fieldId);
    if (field) field.value = draft[fieldId];
  });
}

document.addEventListener('input', function(event) {
  var target = event.target;
  if (!target || !target.closest || !target.closest('#customerEditModal')) return;
  if (CUSTOMER_DRAFT_FIELDS.indexOf(target.id) < 0) return;
  scheduleCustomerDraftSave();
}, true);
document.addEventListener('change', function(event) {
  var target = event.target;
  if (!target || !target.closest || !target.closest('#customerEditModal')) return;
  if (CUSTOMER_DRAFT_FIELDS.indexOf(target.id) < 0) return;
  scheduleCustomerDraftSave();
}, true);

function fillCustomerProfileForm(c) {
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
}

// Before a customer's data arrives the room keeps its shape but holds nothing
// from the previous customer: the focal and the column show a quiet placeholder.
function resetCustomerWorkspaceRoom() {
  var aiButton = document.getElementById('customerAiInboxButton');
  if (aiButton) aiButton.hidden = true;
  var who = document.getElementById('cwWho');
  if (who) who.textContent = currentUser && (currentUser.name || currentUser.label || currentUser.id) || '';
  ['customerNextTask', 'cwFocusActions', 'cwProfileView', 'contactsList', 'customerFilesList', 'customerTasksList', 'cwWaiting', 'cwDate'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = '';
  });
  ['contactsList', 'customerFilesList', 'customerTasksList'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) delete el.dataset.loaded;
  });
  var quick = document.getElementById('customerTaskQuickActions');
  if (quick) quick.hidden = true;
  var list = document.getElementById('outreachList');
  if (list) list.innerHTML = '<div class="cw-empty cw-wait">' + waitHtml('正在读取沟通记录…', 'block') + '</div>';
  var more = document.getElementById('customerTimelineMore');
  if (more) { more.hidden = true; more.innerHTML = ''; }
  ['cwCountTimeline', 'cwCountTasks', 'cwCountFiles', 'cwCountContacts'].forEach(function(id) {
    var el = document.getElementById(id);
    if (el) el.textContent = '—';
  });
  closeCwForms();
  armCustomerSectionIndicator(false);
  showCustomerSection('editTabOutreach');
}

async function openEditModal(id, options) {
  id = Number(id);
  if (!id) return;
  options = options || {};
  var locateKey = String(options.locateKey || '');
  var modal = document.getElementById('customerEditModal');
  if (!modal) return;
  var workspaceAlreadyOpen = modal.classList.contains('show');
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
    var parts = await Promise.all([
      useCachedWorkspace ? Promise.resolve(cachedWorkspace.summary) : api('/api/customers/' + id + '/summary', requestOptions),
      useCachedWorkspace ? Promise.resolve(cachedWorkspace.timeline) : api('/api/customers/' + id + '/timeline?page=1&per_page=' + _customerTimelinePerPage, requestOptions)
    ]);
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
    if (!useCachedWorkspace) _customerWorkspaceCache[id] = { savedAt: Date.now(), summary: parts[0], timeline: parts[1] };
    var c = parts[0] || {};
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
    // The summary contains only the nearest task.  The complete task and
    // automatic-node lists are fetched only when their tab is opened.
    c.reminders = c.next_task ? [c.next_task] : [];
    c.tasks = null;
    c.contacts = null;
    c.files = null;
    if (requestToken !== _customerDetailLoadToken) return;
    if (!c || !c.id) throw new Error('客户资料为空');
    writeCustomerWorkspaceShell(c);
    rememberRecentCustomer(c.id);
    // The name is the address; a link written with an id (or a name that has
    // since changed) settles on the customer's current name.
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
    if (!locateKey) restoreCustomerSection(c.id);

    // 基础资料到达后立即显示详情；文件、联系人和待办等次级区块按需加载。
    setCustomerWorkspaceState('ready');
    markModalClean('customerEditModal');
    if (window.refreshDaylightRest) window.refreshDaylightRest(true);
    if (locateKey) {
      window.requestAnimationFrame(function() {
        if (requestToken === _customerDetailLoadToken) locateCustomerTimelineRecord(locateKey);
      });
    }
  } catch(e) {
    if (requestToken !== _customerDetailLoadToken || ((e && e.name === 'AbortError') && !detailTimedOut)) return;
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
    if (requestToken === _customerDetailLoadToken) _customerDetailController = null;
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
    await showAppPrompt({ title: '复制邮箱', message: '浏览器未能直接复制，请从下方复制。', label: '邮箱地址', value: text, readonly: true, submitLabel: '完成' });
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
  if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
  try {
    var opened = await api('/api/inbox/customers/' + encodeURIComponent(customerId) + '/thread', {
      method: 'POST', body: '{}'
    });
    var threadId = opened && opened.thread && opened.thread.id;
    if (!threadId) throw new Error('没有打开客户对话');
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
  document.getElementById('customerTaskTitle').value = isEditing ? (currentTask.title || currentTask.content || '') : '';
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
    submit.textContent = isEditing ? '保存下一步' : '创建下一步';
    submit.dataset.editTaskId = isEditing ? String(currentTask.id) : '';
  }
  document.querySelectorAll('#customerTaskModal .task-date-choices button').forEach(function(choice) {
    choice.classList.remove('is-selected');
    choice.setAttribute('aria-pressed', 'false');
  });
  setFieldInlineError('customerTaskTitle', 'customerTaskTitleError', '');
  setFieldInlineError('customerTaskDate', 'customerTaskDateError', '');
  openModal('customerTaskModal');
  setTimeout(function() { document.getElementById('customerTaskTitle').focus(); }, 0);
}

function setCustomerTaskDate(days, button) {
  var date = new Date();
  date.setDate(date.getDate() + days);
  var value = date.toISOString().slice(0, 10);
  document.getElementById('customerTaskDate').value = value;
  setFieldInlineError('customerTaskDate', 'customerTaskDateError', '');
  document.querySelectorAll('#customerTaskModal .task-date-choices button').forEach(function(choice) {
    choice.classList.toggle('is-selected', choice === button);
    choice.setAttribute('aria-pressed', choice === button ? 'true' : 'false');
  });
  if (button) {
    var original = button.dataset.actionLabel || button.textContent.trim();
    button.dataset.actionLabel = original;
    button.textContent = '已选 ' + formatChineseDate(value);
    setTimeout(function() { if (button.classList.contains('is-selected')) button.textContent = original; }, 1100);
  }
}

// ---- 客户工作区：日期与计数 ----
var CW_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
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
  return date && today ? Math.round((date - today) / 86400000) : null;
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

function renderCustomerNextTask(reminders) {
  var el = document.getElementById('customerNextTask');
  var quickActions = document.getElementById('customerTaskQuickActions');
  var actions = document.getElementById('cwFocusActions');
  var next = (reminders || [])[0];
  if (!el) return;
  el.hidden = false;
  if (!next) {
    // A record without a next step is a normal state, not a warning.
    setHtmlIfChanged(el, '<h2 class="cw-h2 is-empty">还没有安排下一步</h2>' + customerFollowHintHtml() + customerClockHtml(), { silent: true });
    if (actions) setHtmlIfChanged(actions,
      '<button type="button" class="cw-act cw-primary" id="customerTaskActionButton" onclick="openCustomerTaskModal(\'create\')">安排下一步</button>' +
      '<button type="button" class="cw-act" onclick="openCustomerFollowComposer()">记录沟通</button>', { silent: true });
    if (quickActions) quickActions.hidden = true;
    renderCustomerRoomCounts();
    return;
  }
  var title = next.title || next.content || '联系客户';
  setHtmlIfChanged(el, '<h2 class="cw-h2">' + handUnderlined(escapeHtml(title)) + '</h2>' +
    '<p class="cw-when tnum">' + escapeHtml(cwWhen(next.remind_date)) + '</p>' +
    (next.reason ? '<p class="cw-reason">' + escapeHtml(next.reason) + '</p>' : '') + customerClockHtml(), { silent: true });
  if (actions) setHtmlIfChanged(actions,
    '<button type="button" class="cw-act cw-primary" onclick="openCustomerFollowComposer()">记录沟通</button>' +
    '<button type="button" class="cw-act" id="customerTaskActionButton" onclick="openCustomerTaskModal()">调整</button>' +
    '<button type="button" class="cw-act" onclick="completeCustomerNextTask(this)">标记完成</button>', { silent: true });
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
    editTabBasic: '客户身份',
    editTabContacts: contactCount + ' 位',
    editTabFiles: fileCount + ' 个',
    editTabTasks: taskCount + ' 未完成'
  }[section] || '';
  set('cwPanelMeta', meta);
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
    '<button type="button" class="cw-link" onclick="completeCustomerNextTask(this, ' + id + ')">完成</button><i>·</i>' +
    '<button type="button" class="cw-link" onclick="postponeCustomerNextTask(1, this, ' + id + ')">明天</button><i>·</i>' +
    '<button type="button" class="cw-link" onclick="openCustomerTaskModal(\'edit\', ' + id + ')">编辑</button></span>';
  return '<div class="cw-prow lit-row' + (done ? ' is-done' : '') + (overdue ? ' is-overdue' : '') + '" tabindex="0">' +
    '<div class="cw-pmain"><b>' + escapeHtml(task.title || task.content || '待办') + '</b>' +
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
    waitEl.textContent = waitingText || '还没写在等什么，点此填写';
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

function customerTimezoneOption(tz) {
  return CUSTOMER_TIMEZONE_OPTIONS.filter(function(item) { return item.value === tz; })[0] || null;
}
// 时钟和按钮上只说“哪里”：已知的说国家，不认识的退回城市名（Asia/Almaty → Almaty）。
function customerTimezonePlace(tz) {
  var o = customerTimezoneOption(tz);
  return o ? o.name : String(tz || '').split('/').pop().replace(/_/g, ' ');
}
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
  var rows = CUSTOMER_TIMEZONE_OPTIONS.slice();
  if (current && !customerTimezoneOption(current)) rows.push({ value: current, name: customerTimezonePlace(current), city: current, en: current });
  rows = rows.map(function(o) { return { o: o, now: customerTimezoneNow(o.value, ms) }; })
    .filter(function(r) { return r.now; })
    .sort(function(a, b) { return a.now.off - b.now.off; });
  var pop = document.createElement('div');
  pop.className = 'cw-tz-pop';
  pop.innerHTML = '<input type="search" class="cw-tz-search" placeholder="搜国家、城市或 UTC+4" aria-label="搜索时区" autocomplete="off" spellcheck="false">' +
    '<ul class="cw-tz-list" role="listbox" aria-label="客户时区"></ul>';
  var input = pop.querySelector('.cw-tz-search');
  var list = pop.querySelector('.cw-tz-list');
  var shown = [];
  var active = 0;
  function norm(s) { return String(s || '').toLowerCase().replace(/[\s·_\/]+/g, ' ').trim(); }
  function mark(i) {
    var items = list.querySelectorAll('.cw-tz-opt');
    if (!items.length) return;
    active = Math.max(0, Math.min(items.length - 1, i));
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
    if (e.key === 'ArrowDown') { e.preventDefault(); mark(active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); mark(active - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(list.querySelectorAll('.cw-tz-opt')[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeCustomerTimezonePicker(true); }
    else if (e.key === 'Tab') { closeCustomerTimezonePicker(); }
  });
  pop._trigger = trigger;
  pop._outside = function(e) { if (!pop.contains(e.target) && e.target !== trigger && !trigger.contains(e.target)) closeCustomerTimezonePicker(); };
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
  var html = '<dl class="cw-dlg">' +
    row('公司', text(customer.company || customer.name) + (customer.name && customer.company && customer.name !== customer.company ? '<span class="cw-none"> · ' + escapeHtml(customer.name) + '</span>' : '')) +
    row('国家 / 地区', text(customer.country)) +
    row('时区', customerTimezoneControl(customer)) +
    row('一般什么时候回', '<input type="text" class="cw-habit-input" maxlength="200" aria-label="这个客户一般什么时候回复，自己写一句" value="' + escapeHtml(customer.reply_habit || '') + '" onchange="saveCustomerReplyHabit(this)">') +
    row('行业领域', text(customer.industry || customer.field)) +
    row('客户来源', text([customerSourceLabel(customer.source), customer.source_detail].filter(Boolean).join(' · '))) +
    row('网站', site.url ? '<a href="' + escapeHtml(site.url) + '" target="_blank" rel="noopener">' + escapeHtml(site.host) + '</a>' : text('')) +
    row('当前等待', '<button type="button" class="cw-link cw-inline" onclick="editCustomerWaiting()">' + text(customer.customer_judgment) + '</button>') +
    row('简介', text(customer.profile)) +
    (customer.notes ? row('备注', escapeHtml(customer.notes)) : '') +
    (customer.tags ? row('标签', escapeHtml(customer.tags)) : '') +
  '</dl>';
  if (gaps.length) {
    html += '<div class="cw-sub"><span class="cw-subk">资料需检查</span><div class="cw-gaps">' + gaps.map(function(gap) {
      var gapLabel = gap.label || '资料待确认';
      var gapDetail = gap.detail || '需要人工确认';
      return '<button type="button" class="cw-link" title="' + escapeHtml(gapDetail) + '" aria-label="' + escapeHtml(gapLabel + '：' + gapDetail) + '" onclick="focusCustomerGap(\'' + escapeHtml(gap.target || 'editTabBasic') + '\')">' + escapeHtml(gapLabel) + '</button>';
    }).join('') + '</div></div>';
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
  button.textContent = label || original;
  // 处理中是笔在写，成功是画出来的勾（按钮里只有线，不加浅灰片）。
  if (state === 'pending') button.insertAdjacentHTML('afterbegin', _WAIT_PEN.replace('class="wait-pen"', 'class="wait-pen wait-pen-btn"'));
  else if (state === 'success' && typeof handIcon === 'function') button.insertAdjacentHTML('afterbegin', handIcon('check', { cls: 'hi-draw hi-btn' }));
  return function resetActionFeedback(delay) {
    setTimeout(function() {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.classList.remove('is-pending', 'is-confirmed');
      button.textContent = original;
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
    showToast('日期没有保存，请检查网络后重试', 'error');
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
    showToast('下一步没有创建，请重试', 'error');
    reset(1800);
  } finally {
    endWrite('customerTask');
  }
}

async function saveCustomer() {
  var id = document.getElementById('editCustomerId').value;
  var name = document.getElementById('editName').value.trim();
  if (!name) { showToast('客户名称不能为空', 'warning'); return false; }
  
  var country = document.getElementById('editCountry').value.trim();
  
  var businessStage = document.getElementById('editBusinessStage').value;
  var data = {
    name: name,
    company: document.getElementById('editCompany').value.trim(),
    country: country,
    level: document.getElementById('editLevel').value,
    business_role: document.getElementById('editBusinessRole').value,
    field: document.getElementById('editField').value.trim(),
    business_stage: businessStage,
    source: document.getElementById('editSource').value,
    source_detail: document.getElementById('editSourceDetail').value.trim(),
    next_follow_up: document.getElementById('editNextFollowUp').value,
    website: document.getElementById('editWebsite').value.trim(),
    tags: document.getElementById('editTags').value.trim(),
    profile: document.getElementById('editProfile').value.trim(),
    notes: document.getElementById('editNotes').value.trim()
  };
  var scope = beginCustomerScope(id);
  var button = document.getElementById('saveCustomerFooterBtn');
  var reset = setActionFeedback(button, 'pending', '保存中…');
  var actionId = beginActionStatus('customer-save-' + id, '正在保存客户资料…');
  try {
    var previousNextFollowUp = _customerDetailCache && _customerDetailCache.next_follow_up;
    await api('/api/customers/' + id, { method: 'PUT', body: JSON.stringify(data), silentError: true });
    var cache = liveCustomerCache(scope);
    if (cache) {
      Object.keys(data).forEach(function(key) { cache[key] = data[key]; });
      updateCustomerWorkspaceIdentity(cache);
      // Renaming a customer renames the address that opens it.
      if (cache.name) replaceAppRoute(customerAddressUrl(cache));
      renderCustomerFactsBrief(cache);
      if (previousNextFollowUp !== data.next_follow_up) await refreshCustomerWorkspace();
    }
    var msg = '客户更新成功';
    showToast(msg, 'success');
    finishActionStatus(actionId, 'success', '客户资料已保存');
    setActionFeedback(button, 'success', '已保存');
    clearCustomerDraft(id);
    markModalClean('customerEditModal');
    if (currentPage === 'customers') loadCustomers({ preservePosition: true });
    else loadDashboard();
    return true;
  } catch(e) {
    showToast('客户资料未保存，请重试', 'error');
    finishActionStatus(actionId, 'error', '客户资料未保存', function() { saveCustomer(); });
    setActionFeedback(button, 'error', '保存失败');
    reset(1800);
    return false;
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
    else loadDashboard();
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

function contactEditCard(contactId) {
  var id = Number(contactId);
  return Array.from(document.querySelectorAll('#contactsList [data-contact-id]')).find(function(card) {
    return Number(card.getAttribute('data-contact-id')) === id;
  }) || null;
}

function contactEditInputHtml(contact, contactId, field) {
  var inputId = 'contactEdit' + field.key.charAt(0).toUpperCase() + field.key.slice(1) + contactId;
  return '<div class="form-group contact-edit-field"><label class="form-label" for="' + inputId + '">' + field.label + '</label>' +
    '<input class="form-control" id="' + inputId + '" type="' + field.type + '" autocomplete="off" data-contact-field="' + field.key + '" value="' + escapeHtml(contact[field.key] || '') + '"></div>';
}

function contactEditFormHtml(contact) {
  var contactId = Number(contact.id);
  var firstRow = CONTACT_EDIT_FIELDS.slice(0, 2).map(function(field) { return contactEditInputHtml(contact, contactId, field); }).join('');
  var secondRow = CONTACT_EDIT_FIELDS.slice(2, 4).map(function(field) { return contactEditInputHtml(contact, contactId, field); }).join('');
  var thirdRow = CONTACT_EDIT_FIELDS.slice(4, 6).map(function(field) { return contactEditInputHtml(contact, contactId, field); }).join('');
  return '<div class="cw-contact-edit" data-contact-id="' + contactId + '">' +
    '<form class="contact-edit-form" autocomplete="off" onsubmit="return saveContact(event,' + contactId + ')">' +
      '<div class="contact-edit-header"><div><strong>编辑联系人</strong><span>修改后会立即同步到客户资料</span></div><button class="cw-link contact-edit-cancel" type="button" onclick="cancelContactEdit(' + contactId + ')">取消编辑</button></div>' +
      '<div class="form-row">' + firstRow + '</div>' +
      '<div class="form-row">' + secondRow + '</div>' +
      '<div class="form-row">' + thirdRow + '</div>' +
      '<div class="contact-edit-actions"><button class="btn btn-primary cw-act cw-primary btn-sm" type="submit">保存修改</button><span class="contact-edit-status" role="status" aria-live="polite"></span></div>' +
  '</form>' +
  '</div>';
}

function syncContactEditInputValues(contact) {
  if (!contact) return;
  var card = contactEditCard(contact.id);
  if (!card) return;
  CONTACT_EDIT_FIELDS.forEach(function(field) {
    var input = card.querySelector('[data-contact-field="' + field.key + '"]');
    if (input) input.value = contact[field.key] || '';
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

function contactCopyButtonHtml(value, label) {
  var text = String(value || '').trim();
  if (!text) return '';
  return '<button type="button" class="cw-copy" data-copy="' + escapeHtml(text) + '" aria-label="复制' + escapeHtml(label) + '" title="复制' + escapeHtml(label) + '">复制</button>';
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
    showAppPrompt({ title: '复制', message: '浏览器未能直接复制，请从下方复制。', label: '内容', value: text, readonly: true, submitLabel: '完成' });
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
    var sub = [c.title, c.is_primary ? '主要联系人' : ''].filter(Boolean).map(escapeHtml).join(' · ');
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
          ? '<a class="cw-contact-linkedin" href="' + escapeHtml(linkedinUrl) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(c.linkedin) + '</a>'
          : escapeHtml(c.linkedin))
      : '';
    var channels = [phoneHtml, whatsappHtml, linkedinHtml].filter(Boolean).join(' · ');
    var emailBlock = c.email
      ? '<div class="cw-pemail"><span class="cw-pemail-line"><a href="mailto:' + escapeHtml(c.email) + '">' + escapeHtml(c.email) + '</a>' + contactCopyButtonHtml(c.email, '邮箱') + '</span>' + contactEmailVerificationHtml(c) + '</div>'
      : '';
    html += '<div class="cw-prow lit-row' + (c.email ? ' has-email' : '') + '" data-contact-id="' + contactId + '" tabindex="0"><div class="cw-pmain"><b>' + displayName + '</b>' +
      (sub ? '<span class="cw-sm">' + sub + '</span>' : '') +
      (channels ? '<span class="cw-sm2">' + channels + '</span>' : '') +
      '<span class="cw-row-acts"><button class="cw-link" type="button" onclick="startContactEdit(' + contactId + ')" aria-label="编辑联系人 ' + displayName + '">编辑</button><i>·</i>' +
      '<button class="cw-link" type="button" onclick="deleteContact(' + contactId + ')" aria-label="删除联系人 ' + displayName + '">删除</button></span></div>' +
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
    return input && input.value !== String(_editingContactOriginal[field.key] || '');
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
  _editingContactId = null;
  _editingContactOriginal = null;
  if (_customerDetailCache && Array.isArray(_customerDetailCache.contacts)) renderContacts(_customerDetailCache.contacts);
}

async function saveContact(event, contactId) {
  if (event && event.preventDefault) event.preventDefault();
  var id = Number(contactId);
  var card = contactEditCard(id);
  if (!id || !card || Number(_editingContactId) !== id) return false;
  var data = {};
  CONTACT_EDIT_FIELDS.forEach(function(field) {
    var input = card.querySelector('[data-contact-field="' + field.key + '"]');
    data[field.key] = input ? input.value.trim() : '';
  });
  if (!data.name && !data.email) {
    setContactEditStatus(card, '姓名和邮箱至少填一项', true);
    showToast('姓名和邮箱至少填一项', 'warning');
    var nameInput = card.querySelector('[data-contact-field="name"]');
    if (nameInput) nameInput.focus();
    return false;
  }
  var customerId = document.getElementById('editCustomerId').value;
  var scope = beginCustomerScope(customerId);
  var saveButton = card.querySelector('button[type="submit"]');
  card.classList.add('is-saving');
  if (saveButton) { saveButton.disabled = true; saveButton.textContent = '保存中…'; }
  card.querySelectorAll('input').forEach(function(input) { input.disabled = true; });
  setContactEditStatus(card, '正在保存联系人资料…', false);
  try {
    var saved = await api('/api/contacts/' + id, { method: 'PUT', body: JSON.stringify(data) });
    if (!saved) throw new Error('联系人资料未保存，请重新登录');
    _editingContactId = null;
    _editingContactOriginal = null;
    var cache = liveCustomerCache(scope);
    if (!cache) { showToast('联系人资料已保存', 'success'); return false; }
    var current = Array.isArray(cache.contacts)
      ? cache.contacts.find(function(item) { return Number(item.id) === id; }) : null;
    var updated = Object.assign({}, current || {}, data, { id: id });
    if (saved && saved.contact) updated = saved.contact;
    patchCustomerWorkspaceContact(updated);
    showToast('联系人资料已保存', 'success');
  } catch (e) {
    card.classList.remove('is-saving');
    if (saveButton) { saveButton.disabled = false; saveButton.textContent = '保存修改'; }
    card.querySelectorAll('input').forEach(function(input) { input.disabled = false; });
    setContactEditStatus(card, e.message || '保存失败，请检查后重试', true);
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

// ========== 客户文件附件 ==========
// 打开方式：native = 浏览器原生预览（图片/PDF）；preview = 服务端渲染预览页（Office/邮件/压缩包/表格/文本）；其余类型点击即下载。
var _CUSTOMER_FILE_OPEN_MODES = {
  pdf: 'native', jpg: 'native', jpeg: 'native', png: 'native', gif: 'native', webp: 'native', bmp: 'native', heic: 'native',
  xlsx: 'preview', xls: 'preview', csv: 'preview', txt: 'preview', md: 'preview', rtf: 'preview',
  docx: 'preview', pptx: 'preview', eml: 'preview', zip: 'preview', tar: 'preview', gz: 'preview'
};

function customerFileSizeText(bytes) {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function _customerFileOpenMode(name) {
  var ext = String(name || '').split('.').pop().toLowerCase();
  return _CUSTOMER_FILE_OPEN_MODES[ext] || 'download';
}

function openCustomerFile(fileId, mode) {
  var id = document.getElementById('editCustomerId').value;
  if (!id) return;
  var base = '/api/customers/' + id + '/files/' + fileId;
  if (mode === 'native') window.open(base + '/download?inline=1', '_blank', 'noopener');
  else if (mode === 'preview') window.open(base + '/preview', '_blank', 'noopener');
  else downloadCustomerFile(fileId);
}

function renderCustomerFiles(files) {
  var el = document.getElementById('customerFilesList');
  if (!el) return;
  files = files || [];
  if (!files.length) {
    setHtmlIfChanged(el, '<div class="cw-empty">' + emptyStateHtml('files', '还没有客户文件', '报价单、样品图、合同放在这里，随客户保存。',
      '<button type="button" class="cw-link" onclick="setCwForm(\'customerFileCompose\', true)">添加文件</button>', { compact: true }) + '</div>', { silent: true });
    return;
  }
  setHtmlIfChanged(el, files.map(function(f) {
    var mode = f.missing ? 'download' : _customerFileOpenMode(f.original_name);
    var date = (f.created_at || '').slice(0, 10);
    var sub = [f.category, customerFileSizeText(f.file_size), f.uploaded_by ? '由 ' + f.uploaded_by + ' 上传' : '', f.missing ? '文件本体缺失' : ''].filter(Boolean).map(escapeHtml).join(' · ');
    var open = f.missing ? '' : 'openCustomerFile(' + f.id + ',\'' + mode + '\')';
    var acts = '<span class="cw-row-acts">' +
      (mode === 'preview' && !f.missing ? '<button class="cw-link" type="button" onclick="event.stopPropagation();openCustomerFile(' + f.id + ',\'preview\')">预览</button><i>·</i>' : '') +
      (!f.missing ? '<button class="cw-link" type="button" onclick="event.stopPropagation();downloadCustomerFile(' + f.id + ')">下载</button><i>·</i>' : '') +
      '<button class="cw-link" type="button" onclick="event.stopPropagation();deleteCustomerFile(' + f.id + ')">删除</button></span>';
    return '<div class="cw-prow lit-row' + (f.missing ? ' is-missing' : '') + '" role="button" tabindex="0" title="' + (f.missing ? '文件本体缺失' : (mode === 'download' ? '点击下载文件' : '点击预览文件')) + '"' +
      ' onclick="' + open + '" onkeydown="if(event.target===this&&(event.key===\'Enter\'||event.key===\' \')){event.preventDefault();' + open + '}">' +
      '<div class="cw-pmain"><b title="' + escapeHtml(f.original_name) + '">' + escapeHtml(f.original_name) + '</b>' +
      '<span class="cw-sm">' + sub + '</span>' + acts + '</div>' +
      '<time class="tnum">' + escapeHtml(cwMonthDay(date)) + '</time></div>';
  }).join(''), { silent: true });
}

function openCustomerFilePicker() {
  var input = document.getElementById('customerFileInput');
  if (!input) return;
  input.value = '';
  renderCustomerFilePickList();
  input.click();
}

function renderCustomerFilePickList() {
  var input = document.getElementById('customerFileInput');
  var el = document.getElementById('customerFilePickList');
  if (!el || !input) return;
  var files = Array.from(input.files || []);
  el.innerHTML = files.map(function(f) {
    return '<div class="customer-file-pick-item"><span class="customer-file-name">' + escapeHtml(f.name) + '</span>' +
      '<span class="customer-file-pick-size">' + customerFileSizeText(f.size) + '</span></div>';
  }).join('');
}

function setCustomerFileInputFiles(fileList) {
  var input = document.getElementById('customerFileInput');
  if (!input) return;
  try {
    var dt = new DataTransfer();
    Array.from(fileList || []).forEach(function(f) { dt.items.add(f); });
    input.files = dt.files;
  } catch (ignore) {}
  renderCustomerFilePickList();
  if (input.files && input.files.length) setCwForm('customerFileCompose', true);
}

function handleCustomerFileDrop(event) {
  event.preventDefault();
  event.stopPropagation();
  var zone = document.getElementById('customerFileDropzone');
  if (zone) zone.classList.remove('is-dragover');
  var dt = event.dataTransfer;
  if (!dt || !dt.files || !dt.files.length) return;
  setCustomerFileInputFiles(dt.files);
  showToast('已加入 ' + dt.files.length + ' 个文件，点击“上传所选文件”', 'info');
}

function initCustomerFileInput() {
  var input = document.getElementById('customerFileInput');
  if (!input) return;
  input.addEventListener('change', function() {
    renderCustomerFilePickList();
    if (input.files && input.files.length) setCwForm('customerFileCompose', true);
  });
}

async function uploadCustomerFiles() {
  var input = document.getElementById('customerFileInput');
  var files = Array.from(input && input.files ? input.files : []);
  if (!files.length) { showToast('请先选择文件', 'warning'); return false; }
  var id = document.getElementById('editCustomerId').value;
  if (!id) return false;
  var maxBytes = 25 * 1024 * 1024;
  var maxFiles = 10;
  if (files.length > maxFiles) {
    showToast('每次最多上传 ' + maxFiles + ' 个文件', 'warning');
    files = files.slice(0, maxFiles);
  }
  var oversized = files.filter(function(f) { return f.size > maxBytes; });
  if (oversized.length) {
    showToast('已跳过 ' + oversized.length + ' 个超过 25MB 的文件', 'warning');
    files = files.filter(function(f) { return f.size <= maxBytes; });
    if (!files.length) { renderCustomerFilePickList(); return false; }
  }
  var totalBytes = files.reduce(function(sum, f) { return sum + f.size; }, 0);
  if (totalBytes > maxBytes * maxFiles) {
    showToast('本次上传总量不能超过 250MB', 'warning');
    return false;
  }
  var form = new FormData();
  files.forEach(function(f) { form.append('files', f, f.name); });
  var category = (document.getElementById('customerFileCategory').value || '').trim();
  if (category) form.append('category', category);
  var btn = document.getElementById('customerFileUploadBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在上传…'; }
  var scope = beginCustomerScope(id);
  try {
    var resp = await fetch('/api/customers/' + id + '/files', { method: 'POST', credentials: 'include', body: form });
    var data = await resp.json().catch(function() { return {}; });
    if (!resp.ok) throw new Error(data.error || ('上传失败（HTTP ' + resp.status + '）'));
    var uploaded = (data.created || []).length;
    var rejected = (data.rejected || []).length;
    showToast('已上传 ' + uploaded + ' 个文件' + (rejected ? '，跳过 ' + rejected + ' 个不支持的文件' : ''), rejected ? 'warning' : 'success');
    input.value = '';
    renderCustomerFilePickList();
    var categoryInput = document.getElementById('customerFileCategory');
    if (categoryInput) categoryInput.value = '';
    var createdFiles = (data && data.created) || [];
    var cache = liveCustomerCache(scope);
    if (cache && Array.isArray(cache.files)) {
      var currentFiles = createdFiles.concat(cache.files);
      cache.files = currentFiles;
      renderCustomerFiles(currentFiles);
    }
    return true;
  } catch (e) {
    showToast(e.message || '上传失败', 'error');
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '上传所选文件'; }
  }
}

function downloadCustomerFile(fileId) {
  var id = document.getElementById('editCustomerId').value;
  if (!id) return;
  var a = document.createElement('a');
  a.href = '/api/customers/' + id + '/files/' + fileId + '/download';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function deleteCustomerFile(fileId) {
  if (!await showAppConfirm({ title: '删除文件', message: '确认删除这个客户文件？文件会移入可恢复区，可立即撤销。', submitLabel: '删除' })) return;
  var id = document.getElementById('editCustomerId').value;
  if (!id) return;
  var scope = beginCustomerScope(id);
  try {
    var deleted = await api('/api/customers/' + id + '/files/' + fileId, { method: 'DELETE' });
    showToastAction('文件已移入可恢复区。', 'success', '撤销', async function() {
      // 撤销是稍后发生的独立动作：按文件归属客户重新捕获 scope，只有当工作区
      // 仍显示该客户时才做本地回显。
      var restoreScope = beginCustomerScope(id);
      try {
        var restored = await api('/api/customers/' + id + '/files/' + fileId + '/restore', { method: 'POST' });
        var restoreCache = liveCustomerCache(restoreScope);
        if (restoreCache && Array.isArray(restoreCache.files) && restored && restored.file) {
          restoreCache.files = [restored.file].concat(restoreCache.files.filter(function(file) { return Number(file.id) !== Number(fileId); }));
          renderCustomerFiles(restoreCache.files);
        }
        showToast('文件已恢复', 'success');
      } catch (e) { showToast(e.message || '恢复失败', 'error'); }
    });
    var cache = liveCustomerCache(scope);
    if (cache && Array.isArray(cache.files)) {
      cache.files = cache.files.filter(function(file) { return Number(file.id) !== Number(fileId); });
      renderCustomerFiles(cache.files);
    }
  } catch (e) {}
}

// Follow Timeline - 混排跟进记录 + 开发信
var _followTimelineCache = {};
function communicationTypeLabel(type) {
  var labels = { whatsapp:'WhatsApp', email:'邮件', phone:'电话', meeting:'会议', quote:'报价', sample:'寄样', follow_up:'其他跟进', customer_reply:'客户回复', outreach_bounced:'外联退信', task_completed:'完成任务' };
  return labels[type] || type || '沟通记录';
}
// The timeline stores where a fact came from as an internal key. Showing the
// raw key ("manual") next to a business label reads like a bug to the user, so
// only known import channels get named and everything else stays generic.
function interactionSourceLabel(source) {
  var labels = { manual:'手动记录', quick_reply:'快速回复', gmail:'Gmail', gmail_delivery:'Gmail', gmail_reply:'Gmail 回复', excel:'导入 Excel', excel_recovery:'Excel 恢复', import:'导入', sync:'自动同步', agent_confirmed:'AI 建议已确认', sela_agent:'Inbox 建议已处理' };
  return (source && labels[source]) || '';
}
function customerFactLabel(type, sourceDetail) {
  var detail = String(sourceDetail || '');
  var contactTypes = { whatsapp:1, email:1, phone:1, meeting:1, quote:1, sample:1, follow_up:1, customer_reply:1, outreach_bounced:1, task_completed:1 };
  var typeLabel = type === 'outreach' ? '开发邮件'
    : (Object.prototype.hasOwnProperty.call(contactTypes, detail.toLowerCase()) ? communicationTypeLabel(detail) : '');
  var channel = interactionSourceLabel(detail);
  if (typeLabel && channel && channel !== typeLabel) return typeLabel + ' · ' + channel;
  return typeLabel || channel || '沟通记录';
}
function renderCustomerTimelineMore(pagination) {
  var el = document.getElementById('customerTimelineMore');
  if (!el) return;
  el.className = 'cw-more';
  if (!pagination || !pagination.has_next) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.innerHTML = '<button class="cw-link" type="button" onclick="loadMoreCustomerTimeline()">加载更早的沟通</button>';
}

async function loadMoreCustomerTimeline() {
  var customerId = _customerDetailCache && _customerDetailCache.id;
  if (!customerId || _customerTimelineLoading) return;
  var scope = beginCustomerScope(customerId);
  var more = document.getElementById('customerTimelineMore');
  _customerTimelineLoading = true;
  if (more) { more.className = 'cw-more is-loading'; more.innerHTML = waitHtml('正在读取更早的沟通…', 'inline'); more.hidden = false; }
  try {
    var nextPage = _customerTimelinePage + 1;
    var data = await api('/api/customers/' + customerId + '/timeline?page=' + nextPage + '&per_page=' + _customerTimelinePerPage);
    var cache = liveCustomerCache(scope);
    if (!cache) return;
    var nextItems = normalizeCustomerTimelineItems((data && data.items) || []);
    cache.timeline_items = (cache.timeline_items || []).concat(nextItems);
    cache.timeline_pagination = (data && data.pagination) || {};
    cache.follow_history = cache.timeline_items.filter(function(item) { return item.type === 'follow'; });
    cache.outreach_emails = cache.timeline_items.filter(function(item) { return item.type === 'outreach'; });
    _customerTimelinePage = nextPage;
    renderFollowTimeline(cache.follow_history, cache.outreach_emails);
    renderCustomerTimelineMore(cache.timeline_pagination);
  } catch (e) {
    if (liveCustomerCache(scope)) renderCustomerTimelineMore(_customerDetailCache.timeline_pagination);
    showToast('更早的沟通记录暂时无法加载', 'error');
  } finally {
    _customerTimelineLoading = false;
  }
}

function timelineResponseHasKey(data, key) {
  return normalizeCustomerTimelineItems((data && data.items) || []).some(function(item) {
    return customerTimelineKey(item) === key;
  });
}

async function refreshCustomerTimeline(options) {
  options = options || {};
  var customerId = _customerDetailCache && _customerDetailCache.id;
  if (!customerId) return;
  var scope = beginCustomerScope(customerId);
  var perPage = _customerTimelinePerPage;
  var data = await api('/api/customers/' + customerId + '/timeline?page=1&per_page=' + perPage,
    { silentError: !!options.silentError });
  // 时间线按沟通日期排序，只取最新几条。刚保存/改过的记录若日期不在最新几条里
  // （补记较早日期、或客户已有日期靠后的记录），按原页宽读回会把它挤掉，看起来像
  // 没保存。要保证的那条还没出现时，放宽页宽重读，直到它出现或到上限。
  if (options.ensureKey) {
    var steps = [10, 20, 50];
    for (var i = 0; i < steps.length && data && data.pagination && data.pagination.has_next &&
        !timelineResponseHasKey(data, options.ensureKey) && steps[i] > perPage; i++) {
      perPage = steps[i];
      data = await api('/api/customers/' + customerId + '/timeline?page=1&per_page=' + perPage,
        { silentError: !!options.silentError });
    }
  }
  var cache = liveCustomerCache(scope);
  if (!cache) return;
  _customerTimelinePerPage = (data && data.pagination && Number(data.pagination.per_page)) || perPage;
  if (_customerWorkspaceCache[customerId]) {
    _customerWorkspaceCache[customerId].timeline = data;
    _customerWorkspaceCache[customerId].savedAt = Date.now();
  }
  var items = normalizeCustomerTimelineItems((data && data.items) || []);
  cache.timeline_items = items;
  cache.timeline_pagination = (data && data.pagination) || {};
  cache.follow_history = items.filter(function(item) { return item.type === 'follow'; });
  cache.outreach_emails = items.filter(function(item) { return item.type === 'outreach'; });
  _customerTimelinePage = 1;
  renderFollowTimeline(cache.follow_history, cache.outreach_emails);
  renderCustomerTimelineMore(cache.timeline_pagination);
}

// ---------- 写后即时回显（local echo） ----------
// Every timeline write already answers with the durable row it created or
// changed.  Painting that answer is what makes the change visible at the moment
// it is saved; the timeline read afterwards only reconciles, so a slow tunnel
// or an unreachable server can no longer look like "nothing happened".

function customerTimelineKey(entry) {
  if (!entry || !entry.id) return '';
  var isOutreach = entry.type === 'outreach' || entry.type === 'email';
  return (isOutreach ? 'outreach-' : 'follow-') + entry.id;
}

// The server has already confirmed the write, so the tint is a one-shot
// confirmation of *which* record changed, never a stored state.
function markElementConfirmed(node) {
  if (!node || !node.classList || !shouldAnimateLists()) return;
  if (node._motionConfirmTimer) window.clearTimeout(node._motionConfirmTimer);
  node.classList.add('motion-updated');
  node._motionConfirmTimer = window.setTimeout(function() {
    node.classList.remove('motion-updated');
    node._motionConfirmTimer = null;
  }, 1100);
}

// The recent facts are the timeline rows themselves now; confirming the row is
// done by markTimelineEntryConfirmed.
function markCustomerFactConfirmed(key) {}

function markTimelineEntryConfirmed(key) {
  var list = document.getElementById('outreachList');
  if (!list || !key) return;
  var row = list.querySelector('.cw-row[data-motion-key="' + key + '"]');
  markElementConfirmed(row);
  // 刚保存的这一条：下方描一道墨迹再淡去（时间线原本为空时第一条也走这里）。
  inkUnderNode(row);
}

function syncCustomerLatestContact(cache) {
  if (!cache) return;
  var dates = (cache.timeline_items || []).filter(function(item) {
    return item.type === 'follow';
  }).map(function(item) {
    return String(item.follow_date || item.date || '').substring(0, 10);
  }).filter(Boolean).sort().reverse();
  // The first timeline page can contain only outreach rows. In that partial
  // view an empty follow-up slice is not proof that the customer has no prior
  // communication, so keep the summary value until the background summary read
  // supplies the authoritative rollup.
  if (dates.length || !(cache.timeline_pagination && cache.timeline_pagination.has_next)) {
    cache.last_contact = dates[0] || '';
  }
}

function findCustomerTimelineEntry(type, id) {
  var cache = _customerDetailCache;
  if (!cache) return null;
  var recordType = type === 'outreach' ? 'outreach' : 'follow';
  var entry = (cache.timeline_items || []).find(function(item) {
    return item.type === recordType && Number(item.id) === Number(id);
  });
  if (entry) return Object.assign({}, entry);
  if (recordType === 'follow' && _followTimelineCache[id]) {
    return Object.assign({ type: 'follow' }, _followTimelineCache[id]);
  }
  return null;
}

// Reconcile the cached workspace with the row the server just returned.  Ordering
// follows the timeline itself (newest first), so an edited date moves the record
// exactly where a later read will place it.
function adjustCustomerTimelineTotal(cache, delta) {
  var pagination = cache && cache.timeline_pagination;
  if (pagination && pagination.total != null) pagination.total = Math.max(0, Number(pagination.total) + delta);
}

function upsertCustomerTimelineEntry(entry, options) {
  options = options || {};
  var cache = _customerDetailCache;
  if (!cache || !entry || !entry.id) return '';
  var isOutreach = entry.type === 'outreach' || entry.type === 'email';
  var recordType = isOutreach ? 'outreach' : 'follow';
  var key = customerTimelineKey({ type: recordType, id: entry.id });
  var raw = isOutreach ? Object.assign({}, entry, {
    type: 'outreach', id: entry.id, date: entry.sent_date || entry.date || '',
    sent_date: entry.sent_date || entry.date || '', subject: entry.subject || entry.content || '开发邮件',
    content: entry.content || '', reply_content: entry.reply_content || entry.result || '',
    reply_status: entry.reply_status || 'pending', is_reported: entry.is_reported || false
  }) : Object.assign({}, entry, {
    type: 'follow', id: entry.id,
    date: entry.follow_date || entry.date || '',
    follow_date: entry.follow_date || entry.date || ''
  });
  var items = (cache.timeline_items || []).filter(function(item) {
    return !(item.type === recordType && Number(item.id) === Number(entry.id));
  });
  // A new record changes the total the workspace reads out ("N 条记录").
  if (items.length === (cache.timeline_items || []).length) adjustCustomerTimelineTotal(cache, 1);
  items.push(raw);
  items.sort(function(a, b) {
    var dateOrder = String(b.date || b.follow_date || b.sent_date || '')
      .localeCompare(String(a.date || a.follow_date || a.sent_date || ''));
    if (dateOrder) return dateOrder;
    return String(b.created_at || '').localeCompare(String(a.created_at || '')) || Number(b.id || 0) - Number(a.id || 0);
  });
  cache.timeline_items = items;
  cache.follow_history = items.filter(function(item) { return item.type === 'follow'; });
  cache.outreach_emails = items.filter(function(item) { return item.type === 'outreach'; });
  if (!isOutreach) syncCustomerLatestContact(cache);
  if (options.skipRender !== true) renderFollowTimeline(cache.follow_history, cache.outreach_emails, [key]);
  var workspace = _customerWorkspaceCache[cache.id];
  if (workspace) {
    workspace.timeline = Object.assign({}, workspace.timeline || {}, {
      items: cache.timeline_items, pagination: cache.timeline_pagination || {}
    });
    workspace.savedAt = Date.now();
  }
  return key;
}

function removeCustomerTimelineEntry(type, id, options) {
  options = options || {};
  var cache = _customerDetailCache;
  if (!cache) return '';
  var recordType = type === 'outreach' ? 'outreach' : 'follow';
  var key = customerTimelineKey({ type: recordType, id: id });
  var items = (cache.timeline_items || []).filter(function(item) {
    return !(item.type === recordType && Number(item.id) === Number(id));
  });
  if (items.length < (cache.timeline_items || []).length) adjustCustomerTimelineTotal(cache, -1);
  cache.timeline_items = items;
  cache.follow_history = items.filter(function(item) { return item.type === 'follow'; });
  cache.outreach_emails = items.filter(function(item) { return item.type === 'outreach'; });
  if (recordType === 'follow') syncCustomerLatestContact(cache);
  if (cache.recent_facts) {
    cache.recent_facts = cache.recent_facts.filter(function(fact) {
      return !(String(fact.type || '') === recordType && Number(fact.id) === Number(id));
    });
  }
  var workspace = _customerWorkspaceCache[cache.id];
  if (workspace) {
    workspace.timeline = Object.assign({}, workspace.timeline || {}, {
      items: cache.timeline_items, pagination: cache.timeline_pagination || {}
    });
    if (workspace.summary) workspace.summary = Object.assign({}, workspace.summary, {
      last_contact: cache.last_contact || '', recent_facts: cache.recent_facts || []
    });
    workspace.savedAt = Date.now();
  }
  if (options.skipRender !== true) {
    renderFollowTimeline(cache.follow_history, cache.outreach_emails);
    renderCustomerFactsBrief(cache);
  }
  return key;
}

// A read that is still showing earlier pages must not collapse back to the first
// page, and a failed read must not undo a write the user already confirmed.
async function reconcileCustomerTimeline(options) {
  options = options || {};
  if (!_customerDetailCache || !_customerDetailCache.id || _customerTimelinePage !== 1) return;
  try {
    await refreshCustomerTimeline({ silentError: true, ensureKey: options.ensureKey });
    if (options.includeSummary) await refreshCustomerWorkspace();
  } catch (error) {
    // The confirmed row stays on screen; opening the customer again reconciles
    // anything that changed meanwhile.
  }
}

function recentFactFromCommunication(activity) {
  activity = activity || {};
  return {
    type: 'follow', id: activity.id, date: activity.follow_date || activity.date || '',
    activity_type: activity.activity_type || '', content: activity.content || '',
    result: activity.result || '', source: '沟通记录', source_detail: activity.activity_type || '沟通记录'
  };
}

function recentFactFromOutreach(outreach) {
  outreach = outreach || {};
  return {
    type: 'outreach', id: outreach.id, date: outreach.sent_date || outreach.date || '',
    activity_type: '', content: outreach.subject || outreach.content || '',
    result: outreach.reply_content || outreach.result || '', source: '开发邮件', source_detail: 'outreach'
  };
}

// The workspace summary is deliberately cached while its tabs are open.
// A successful write must therefore update the summary and the "现在" card too,
// not only the timeline, otherwise those keep showing pre-save data until the
// entire browser page is reloaded.
function syncCustomerWorkspaceAfterMutation(customerId, fact, changedKey) {
  customerId = Number(customerId);
  if (!customerId || !fact || !_customerDetailCache || Number(_customerDetailCache.id) !== customerId) return;
  var existingFacts = Array.isArray(_customerDetailCache.recent_facts) ? _customerDetailCache.recent_facts : [];
  _customerDetailCache.recent_facts = [fact].concat(existingFacts.filter(function(item) {
    return !(String(item.type || '') === String(fact.type || '') && Number(item.id) === Number(fact.id));
  })).slice(0, 3);
  var cached = _customerWorkspaceCache[customerId];
  if (cached) {
    cached.summary = Object.assign({}, cached.summary || {}, {
      last_contact: _customerDetailCache.last_contact || '',
      next_follow_up: _customerDetailCache.next_follow_up || '',
      next_task: (_customerDetailCache.reminders || [])[0] || null,
      customer_judgment: _customerDetailCache.customer_judgment || '',
      current_next_step: _customerDetailCache.current_next_step || {},
      recent_facts: _customerDetailCache.recent_facts
    });
    cached.timeline = Object.assign({}, cached.timeline || {}, {
      items: _customerDetailCache.timeline_items || [],
      pagination: _customerDetailCache.timeline_pagination || {}
    });
    cached.savedAt = Date.now();
  }
  renderCustomerFactsBrief(_customerDetailCache);
  markCustomerFactConfirmed(changedKey);
  markTimelineEntryConfirmed(changedKey);
}

function syncCustomerWorkspaceAfterCommunication(customerId, activity, changedKey) {
  syncCustomerWorkspaceAfterMutation(customerId, recentFactFromCommunication(activity),
    changedKey || customerTimelineKey({ type: 'follow', id: activity && activity.id }));
}

function syncCustomerWorkspaceAfterOutreach(customerId, outreach, changedKey) {
  syncCustomerWorkspaceAfterMutation(customerId, recentFactFromOutreach(outreach),
    changedKey || customerTimelineKey({ type: 'outreach', id: outreach && outreach.id }));
}

var CW_DIRECTION_LABELS = { inbound: '客户发来', outbound: '我方发出', two_way: '双方沟通' };
var CW_REPLY_LABELS = { pending: '待回复', replied: '已回复', bounced: '退信', no_reply: '无回复' };

// One quiet record row: date, what happened, and "类型 · 结果 — …" (or the
// direction when there is no result). Edit / 加入本周 / delete appear on the
// lit row; they are the same handlers as before.
function timelineItemHtml(item) {
  var isEmail = item.type === 'email';
  var typeLabel = isEmail ? '开发信' : communicationTypeLabel(item.activity_type);
  var reportType = isEmail ? 'outreach' : 'follow';
  var reportWeek = reportWeekLabel(item.date || item.follow_date || item.occurred_on);
  var reportLabel = item.is_reported ? '移出周报' : '加入周报';
  var tail = '';
  if (isEmail) tail = CW_REPLY_LABELS[item.reply_status] || '';
  else if (item.meta_text) tail = '结果 — <span data-rich-log-id="' + item.id + '" data-rich-field="result">' + renderRichText(item.meta_text) + '</span>';
  else if (item.activity_type !== 'task_completed') tail = escapeHtml(CW_DIRECTION_LABELS[item.direction] || communicationDirectionLabel(item.direction));
  var richAttrs = !isEmail && !item.collapsed ? ' data-rich-log-id="' + item.id + '" data-rich-field="' + (item.content ? 'content' : 'result') + '"' : '';
  var acts = '<span class="cw-row-acts">' +
    (!isEmail ? '<button type="button" class="cw-link" onclick="openFollowEditModal(' + item.id + ')">编辑</button><i>·</i>' : '') +
    '<button type="button" class="cw-link" onclick="toggleReport(\'' + reportType + '\',' + item.id + ')" aria-pressed="' + (item.is_reported ? 'true' : 'false') + '">' + reportLabel + '</button><i>·</i>' +
    '<button type="button" class="cw-link" onclick="' + (isEmail ? 'deleteOutreach(' : 'deleteFollowLog(') + item.id + ')">删除</button></span>';
  return '<div class="cw-row lit-row" tabindex="0">' +
    '<span class="cw-dt tnum">' + escapeHtml(cwMonthDay(item.date)) + '</span>' +
    '<div class="cw-rmain"><div class="cw-tx"' + richAttrs + '>' + renderRichText(item.title) + '</div>' +
    (!isEmail && item.next_plan ? '<p class="cw-plan">由此安排：<span data-rich-log-id="' + item.id + '" data-rich-field="next_plan">' + renderRichText(item.next_plan) + '</span></p>' : '') +
    '<span class="cw-rs">' + escapeHtml(typeLabel) + (tail ? ' · ' + tail : '') + (item.is_reported ? ' · 已纳入' + (reportWeek || '本周') + '周报' : '') + '</span>' +
    acts + '</div></div>';
}

function renderCustomerTimelineEmpty(el) {
  var list = el && el.querySelector('.cw-rows');
  var activeRows = list && list.querySelectorAll('.cw-row:not([data-motion-leaving])');
  var rows = list && list.querySelectorAll('.cw-row');
  if (list && rows && rows.length && shouldAnimateLists()) {
    var token = String(Date.now()) + '-' + Math.random();
    el.dataset.timelineEmptyToken = token;
    if (activeRows && activeRows.length) reconcileKeyedElements(list, [], {
      selector: '.cw-row', leave: true,
      key: function(item) { return item.motionKey; },
      render: timelineItemHtml
    });
    window.setTimeout(function() {
      if (el.dataset.timelineEmptyToken !== token || list.querySelector('.cw-row')) return;
      delete el.dataset.timelineEmptyToken;
      el.innerHTML = CW_TIMELINE_EMPTY;
    }, 330);
    renderCustomerTimelineMore(_customerDetailCache && _customerDetailCache.timeline_pagination);
    return;
  }
  delete el.dataset.timelineEmptyToken;
  el.innerHTML = CW_TIMELINE_EMPTY;
}
var CW_TIMELINE_EMPTY = '<div class="cw-empty">' + emptyStateHtml('timeline', '还没有沟通记录', '第一次沟通发生后，会先出现在这里。',
  '<button type="button" class="cw-link" onclick="openCustomerFollowComposer()">记录第一条沟通</button>', { compact: true }) + '</div>';

// The timeline is reconciled by record identity instead of being replaced as a
// block: a saved record slides in where it belongs, an edited one keeps its
// place and is tinted once so the user can see which fact the confirmation
// refers to.  `changedKeys` names the records this render was triggered by.
function renderFollowTimeline(followLogs, outreachEmails, changedKeys) {
  var el = document.getElementById('outreachList');
  if (!el) return;
  var changed = {};
  (changedKeys || []).forEach(function(key) { if (key) changed[key] = true; });
  var items = [];
  _followTimelineCache = {};
  (followLogs || []).forEach(function(f) {
    _followTimelineCache[f.id] = f;
    var displayedDirection = f.direction || 'unknown';
    if (displayedDirection === 'unknown') displayedDirection = inferCommunicationDirectionFromText(f.content || f.result || '');
    items.push({
      motionKey: 'follow-' + f.id,
      type: 'activity', activity_type: f.activity_type || 'follow_up', direction: displayedDirection, id: f.id,
      date: f.follow_date || '', title: communicationDisplayText(f.content || f.result || '沟通记录', f.activity_type, displayedDirection),
      collapsed: looksLikeRawMessageText(f.content || f.result || ''), content: f.content || '',
      result: f.result || '', next_plan: f.next_plan || '', is_reported: f.is_reported || false,
      meta_text: f.content && f.result ? f.result : ''
    });
  });
  (outreachEmails || []).forEach(function(o) {
    items.push({
      motionKey: 'outreach-' + o.id,
      type: 'email', id: o.id, date: o.sent_date || '', title: (!o.subject || /^历史\s*sela\s*外联$/i.test(String(o.subject).trim())) ? '发送开发信' : o.subject,
      content: o.content || '', reply_status: o.reply_status || 'pending', is_reported: o.is_reported || false,
      meta_text: o.content ? o.content.substring(0, 100) + (o.content.length > 100 ? '...' : '') : ''
    });
  });
  items.sort(function(a, b) { return b.date.localeCompare(a.date); });

  if (items.length === 0) {
    renderCustomerTimelineEmpty(el);
    renderCustomerTimelineMore(_customerDetailCache && _customerDetailCache.timeline_pagination);
    return;
  }
  delete el.dataset.timelineEmptyToken;

  var list = el.querySelector('.cw-rows');
  if (!list) {
    el.textContent = '';
    list = document.createElement('div');
    list.className = 'cw-rows';
    el.appendChild(list);
  }
  reconcileKeyedElements(list, items, {
    selector: '.cw-row',
    leave: true,
    key: function(item) { return item.motionKey; },
    render: function(item) { return timelineItemHtml(item); },
    changed: function(item, node, isNew) {
      // A brand-new record already slides in; only the confirmation tint is
      // added on top so "this is the record I just saved" stays readable.
      if (isNew || changed[item.motionKey]) markElementConfirmed(node);
      // 只给“刚写进来”的那一条：行下描一道墨迹再淡去（首屏渲染不会走到这里）。
      if (isNew && changed[item.motionKey]) inkUnderNode(node);
    }
  });
  renderCustomerTimelineMore(_customerDetailCache && _customerDetailCache.timeline_pagination);
  renderCustomerRoomCounts();
}

// 把“本周工作”标记立即应用到当前工作区缓存与时间线；乐观更新与失败回滚共用。
function applyTimelineReportState(scope, recordType, id, isReported) {
  var cache = liveCustomerCache(scope);
  if (!cache) return false;
  (cache.timeline_items || []).forEach(function(item) {
    if (item.type === recordType && Number(item.id) === Number(id)) item.is_reported = isReported;
  });
  cache.follow_history = (cache.timeline_items || []).filter(function(item) { return item.type === 'follow'; });
  cache.outreach_emails = (cache.timeline_items || []).filter(function(item) { return item.type === 'outreach'; });
  renderFollowTimeline(cache.follow_history, cache.outreach_emails,
    [customerTimelineKey({ type: recordType, id: id })]);
  var workspace = cache.id && _customerWorkspaceCache[cache.id];
  if (workspace && workspace.timeline && Array.isArray(workspace.timeline.items)) {
    workspace.timeline.items.forEach(function(item) {
      if (item.type === recordType && Number(item.id) === Number(id)) item.is_reported = isReported;
    });
    workspace.savedAt = Date.now();
  }
  return true;
}

async function toggleReport(type, id) {
  var customerId = _customerDetailCache && _customerDetailCache.id;
  var scope = beginCustomerScope(customerId);
  var recordType = type === 'follow' ? 'follow' : 'outreach';
  var url = type === 'follow'
    ? '/api/follow-history/' + id + '/report'
    : '/api/outreach/' + id + '/report';
  var current = findCustomerTimelineEntry(recordType, id);
  var previous = current ? !!current.is_reported : null;
  var optimistic = previous === null ? true : !previous;
  // 立即反映用户意图：星标先翻转，网络失败再回滚；确认后以服务端权威结果覆盖，
  // 不再等时间线读取回来才动。
  if (previous !== null) applyTimelineReportState(scope, recordType, id, optimistic);
  var actionId = beginActionStatus('report-' + recordType + '-' + id,
    optimistic ? '正在加入周报…' : '正在移出周报…');
  try {
    var res = await api(url, { method: 'POST', silentError: true });
    var isReported = !!res.is_reported;
    applyTimelineReportState(scope, recordType, id, isReported);
    showToast(isReported ? '已加入周报' : '已从周报中移除', 'success');
    finishActionStatus(actionId, 'success', isReported ? '已加入周报' : '已从周报中移除');
    reconcileCustomerTimeline().catch(function() {});
  } catch(e) {
    if (previous !== null) applyTimelineReportState(scope, recordType, id, previous);
    showToast('周报状态未能保存，请重试', 'error');
    finishActionStatus(actionId, 'error', '周报状态未保存', function() { toggleReport(type, id); });
  }
}


// 周报按“沟通日期”归周：记录写在哪天，就进那一天所在那周的周报。
function reportWeekLabel(dateText) {
  var day = String(dateText || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return '';
  var ws = getWeekStart(0);
  if (day >= ws && day <= weekEndOf(ws)) return '本周';
  var prev = getWeekStart(-1);
  if (day >= prev && day < ws) return '上周';
  return formatWeekLabel(weekStartOf(day));
}
function weekStartOf(day) {
  var parts = day.split('-');
  var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12);
  var w = d.getDay();
  d.setDate(d.getDate() - w + (w === 0 ? -6 : 1));
  return localDateString(d);
}
function weekEndOf(ws) {
  var parts = ws.split('-');
  var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12);
  d.setDate(d.getDate() + 6);
  return localDateString(d);
}
function resetFollowHistoryDate() {
  var field = document.getElementById('followHistoryDate');
  if (field) field.value = localDateString();
  updateFollowHistoryReportHint();
}
function updateInboxReplyReportHint() {
  var hint = document.getElementById('inboxReplyReportHint');
  var box = document.getElementById('inboxReplyReport');
  var field = document.getElementById('inboxReplyDate');
  if (!hint || !box || !field) return;
  hint.textContent = box.checked ? '（进' + reportWeekLabel(field.value) + '周报）' : '';
}
function updateFollowHistoryReportHint() {
  var hint = document.getElementById('followHistoryReportHint');
  var box = document.getElementById('followHistoryReport');
  var field = document.getElementById('followHistoryDate');
  if (!hint || !box || !field) return;
  hint.textContent = box.checked ? '（进' + reportWeekLabel(field.value) + '周报）' : '';
}

function updateFollowHistorySaveLabel() {
  var task = document.getElementById('followHistoryNextTask').value.trim();
  var date = document.getElementById('followHistoryNext').value;
  var button = document.getElementById('followHistorySubmit');
  button.textContent = task && date ? '保存并安排下一步' : '只保存记录';
}

async function addFollowHistory() {
  var id = document.getElementById('editCustomerId').value;
  var button = document.getElementById('followHistorySubmit');
  // A record is one atomic write.  Ignore a second click while the first
  // request is in flight so users never see duplicate failures or create
  // duplicate timeline entries when a response is slow.
  if (!id || !button || button.dataset.submitting === 'true') return false;
  var content = richTextHtml(document.getElementById('followHistoryContent'));
  var direction = resolvedCommunicationDirection('history');
  if (!content) { showToast('请填写沟通内容', 'warning'); return false; }
  var nextTask = document.getElementById('followHistoryNextTask').value.trim();
  var nextDate = document.getElementById('followHistoryNext').value;
  if (nextTask && !nextDate) { showToast('安排下一步时需要选择日期', 'warning'); return false; }
  var followDate = document.getElementById('followHistoryDate').value || localDateString();
  var data = {
    activity_type: (document.getElementById('followHistoryType').value || '其他跟进').trim(),
    direction: direction,
    activity_content: content,
    activity_result: richTextHtml(document.getElementById('followHistoryResult')),
    next_task: nextTask,
    next_follow_up: nextTask ? nextDate : '',
    follow_date: followDate,
    is_reported: document.getElementById('followHistoryReport').checked,
  };
  var workspaceModal = document.getElementById('customerEditModal');
  var workspaceOpen = !!(workspaceModal && workspaceModal.classList.contains('show'));
  var workspaceWasDirty = workspaceOpen && customerModalIsDirty('customerEditModal');
  var scope = beginCustomerScope(id);
  button.dataset.submitting = 'true';
  button.disabled = true;
  var originalLabel = button.textContent;
  button.textContent = '正在保存…';
  try {
    var saved = await api('/api/customers/' + id + '/follow_history', { method: 'POST', body: JSON.stringify(data) });
    showToast(nextTask ? '记录已保存，下一步已安排' : (attentionStateMessage(saved.attention) || '记录已保存'), 'success');
    var cache = liveCustomerCache(scope);
    if (cache) {
      document.getElementById('followHistoryContent').innerHTML = '';
      document.getElementById('followHistoryResult').innerHTML = '';
      document.getElementById('followHistoryNextTask').value = '';
      setAiFieldTag('followHistoryNextTask', 'followHistoryNextTaskAi', false);
      document.getElementById('followHistoryNext').value = '';
      document.getElementById('followHistoryReport').checked = false;
      resetFollowHistoryDate();
        document.getElementById('followHistoryDirectionOverride').value = 'auto';
      _communicationAnalyses.history = null;
      updateAutoDirectionPreview('history');
      setCwForm('followCompose', false);
    }
    var activity = Object.assign({ type: 'follow' }, saved.activity || {
      id: saved.id, follow_date: followDate,
      content: data.activity_content, result: data.activity_result, next_plan: data.next_task,
      activity_type: data.activity_type, direction: direction, is_reported: data.is_reported
    });
    if (cache) {
      var changedKey = upsertCustomerTimelineEntry(activity);
      cache.follow_history = cache.timeline_items.filter(function(item) { return item.type === 'follow'; });
      cache.outreach_emails = cache.timeline_items.filter(function(item) { return item.type === 'outreach'; });
      if (saved.completed_task) {
        cache.reminders = (cache.reminders || []).filter(function(task) { return Number(task.id) !== Number(saved.completed_task.id); });
      }
      if (saved.next_step) {
        cache.reminders = (cache.reminders || []).filter(function(task) { return Number(task.id) !== Number(saved.next_step.id); }).concat([saved.next_step]).sort(function(a, b) { return String(a.remind_date || '').localeCompare(String(b.remind_date || '')); });
      }
      // `current_next_step` drives the summary label, while `next_task` is its
      // fallback. Keep both views together so a completed task cannot leave its
      // old date visible beside “没有明确下一步”.
      cache.next_task = (cache.reminders || [])[0] || null;
      cache.last_contact = saved.recent_contact_date || cache.last_contact;
      cache.next_follow_up = saved.next_follow_up || '';
      cache.current_next_step = saved.next_step ? {
        label: saved.next_step.title || saved.next_step.content || '尚无下一步',
        date: saved.next_step.remind_date || '', source: '待办记录'
      } : { label: '尚无下一步', date: '', source: '系统事实' };
      document.getElementById('editNextFollowUp').value = cache.next_follow_up;
      _customerFollowHint = null;
      _customerClockTz = '';
      cache.follow_hint = null;
      renderCustomerNextTask(cache.reminders || []);
      syncCustomerWorkspaceAfterCommunication(id, activity, changedKey);
      // The composer reset and the programmatic 下次跟进 write above are saved
      // server facts, so they must not raise the unsaved-changes prompt.
      if (workspaceOpen && !workspaceWasDirty) markModalClean('customerEditModal');
    }
    // 客户详情可能是从 Today 打开的。后端已经完成了到期待办，
    // 这里刷新底层工作台，让关闭详情后不会留下旧的今日事项。
    if (currentPage === 'dashboard') loadDashboard();
    else if (currentPage === 'customers') loadCustomers({ preservePosition: true });
    reconcileCustomerTimeline({ includeSummary: true, ensureKey: changedKey }).catch(function() {});
    return true;
  } catch(e) { return false; }
  finally {
    button.disabled = false;
    delete button.dataset.submitting;
    updateFollowHistorySaveLabel();
    // The label can be changed while the request is in flight by a pending
    // input event; keep the default usable even if that event did not fire.
    if (!button.textContent) button.textContent = originalLabel;
  }
}

async function saveCustomerWorkspaceAndExit() {
  var bulkInput = document.getElementById('bulkContactEmails');
  if (bulkInput && bulkInput.value.trim() && !(await addBulkContacts())) return false;
  var contactFields = ['contactName', 'contactTitle', 'contactEmail', 'contactPhone', 'contactWhatsapp', 'contactLinkedin'];
  var hasContactDraft = contactFields.some(function(id) {
    var field = document.getElementById(id);
    return field && field.value.trim();
  });
  if (hasContactDraft && !(await addContact())) return false;
  var followContent = document.getElementById('followHistoryContent');
  if (followContent && richTextPlain(followContent) && !(await addFollowHistory())) return false;
  var saved = await saveCustomer();
  // The button that reaches this handler is labelled 保存并退出, so a successful
  // save must actually leave the workspace instead of only clearing dirty state.
  if (saved) closeModal('customerEditModal', true);
  return saved;
}

async function addOutreach() {
  var id = document.getElementById('editCustomerId').value;
  parseOutreachPaste();
  var subject = document.getElementById('outreachSubject').value.trim();
  if (!subject) { showToast('请粘贴邮件或填写主题', 'warning'); return; }
  var data = { subject: subject, content: document.getElementById('outreachContent').value.trim(), sent_date: document.getElementById('outreachDate').value, reply_status: document.getElementById('outreachReply').value };
  var scope = beginCustomerScope(id);
  try {
    var saved = await api('/api/customers/' + id + '/outreach', { method: 'POST', body: JSON.stringify(data) });
    var cache = liveCustomerCache(scope);
    if (cache && saved && saved.outreach) {
      var changedKey = upsertCustomerTimelineEntry(Object.assign({ type: 'outreach' }, saved.outreach));
      syncCustomerWorkspaceAfterOutreach(id, saved.outreach, changedKey);
    }
    showToast('记录已添加', 'success');
    if (cache) {
      document.getElementById('outreachPaste').value = ''; document.getElementById('outreachSubject').value = ''; document.getElementById('outreachContent').value = '';
      document.getElementById('outreachDate').value = ''; document.getElementById('outreachReply').value = 'pending';
    }
    setCwForm('followCompose', false);
    reconcileCustomerTimeline({ includeSummary: true, ensureKey: changedKey }).catch(function() {});
  } catch(e) {}
}

async function deleteOutreach(outreachId) {
  if (!await showAppConfirm({ title: '删除记录', message: '确认删除这条记录？', submitLabel: '删除' })) return;
  var customerModal = document.getElementById('customerEditModal').classList.contains('show');
  var scope = beginCustomerScope();
  var removed = customerModal ? findCustomerTimelineEntry('outreach', outreachId) : null;
  // 立即从时间线移除；失败时把记录放回原位，避免“看似删掉其实还在”。
  if (customerModal && liveCustomerCache(scope)) removeCustomerTimelineEntry('outreach', outreachId);
  var actionId = beginActionStatus('outreach-delete-' + outreachId, '正在删除记录…');
  try {
    await api('/api/outreach/' + outreachId, { method: 'DELETE', silentError: true });
    showToast('记录已删除', 'success');
    finishActionStatus(actionId, 'success', '记录已删除');
    if (customerModal) reconcileCustomerTimeline({ includeSummary: true }).catch(function() {});
    else loadHistory();
  } catch(e) {
    if (customerModal && removed && liveCustomerCache(scope)) {
      var changedKey = upsertCustomerTimelineEntry(removed);
      syncCustomerWorkspaceAfterOutreach(scope.customerId, removed, changedKey);
    }
    showToast('记录未删除，请重试', 'error');
    finishActionStatus(actionId, 'error', '记录未删除', function() { deleteOutreach(outreachId); });
  }
}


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
  var day = document.querySelector('.today-schedule-day.selected');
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

function showCompleteUndoToast(saved, message) {
  var token = saved && saved.undo_token;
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
  var days = Math.round((new Date(today + 'T12:00:00') - new Date(due + 'T12:00:00')) / 86400000);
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
  var ahead = Math.round((day - new Date(localDateString(new Date()) + 'T12:00:00')) / 86400000);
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
    (!primary ? '<button type="button" class="text-action danger" onclick="this.closest(\'.draft-contact-card\').remove()">移除</button>' : '<span>暂时不知道可以留空</span>') + '</div>' +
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
  if (button) button.textContent = showing ? '收起更多资料' : '更多公司资料';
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
  if (error.kind === 'network') return '网络中断，无法连接 Trosa';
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
  if (advancedToggle) advancedToggle.textContent = '更多公司资料';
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
    '<p class="smart-preview-note">' + escapeHtml(methodNote) + '.这些内容还没有存进客户资料。点“填入表单”后会先填进表单，要真正保存还要再点一次保存。</p>';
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
  if (advancedToggle) advancedToggle.textContent = '更多公司资料';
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

// ========== CALENDAR ==========
var _calendarLoadFailed = false;
var _calendarLastError = null;

// 后台刷新失败时保留已显示的日历，只在网格上方留一条“上一次读取的结果”提示。
function calendarRefreshNotice(message) {
  var grid = document.getElementById('calendarGrid');
  if (!grid || !grid.parentNode) return;
  var el = document.getElementById('calendarRefreshNotice');
  if (!message) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'calendarRefreshNotice';
    el.className = 'empty-state';
    el.setAttribute('data-state', 'stale');
    el.setAttribute('role', 'status');
    grid.parentNode.insertBefore(el, grid);
  }
  el.textContent = message;
}

async function loadCalendar(options) {
  _pageDataLoadedAt = Date.now();
  options = options || {};
  var background = !!options.background;
  var grid = document.getElementById('calendarGrid');
  var hasData = Object.keys(calendarData).length > 0;
  if (grid && !hasData && !background) {
    grid.innerHTML = loadLoadingHtml('正在加载跟进日历…');
    grid._htmlSig = undefined;
  }
  try {
    var results = await Promise.all([api('/api/reminders/today'), api('/api/reminders/upcoming')]);
    // GET 命中 401 时 apiOnce 返回 null；那是登录过期，不是“这个月没有安排”。
    if (results[0] === null || results[1] === null) throw loadAuthError();
    var reminders = results[0] || [];
    var upcoming = results[1] || [];
    calendarData = {};
    reminders.concat(upcoming).forEach(function(r) {
      var d = r.remind_date ? r.remind_date.substring(0, 10) : '';
      if (!d) return;
      if (!calendarData[d]) calendarData[d] = [];
      calendarData[d].push(r);
    });
    _calendarLoadFailed = false;
    _calendarLastError = null;
    calendarRefreshNotice('');
    renderCalendar();
  } catch(e) {
    if (background && hasData) {
      // 后台刷新失败不能把已显示的日历替换成错误页：保留旧数据，只提示刷新失败。
      calendarRefreshNotice('刷新失败，显示的是上一次读取的结果。');
      return;
    }
    _calendarLoadFailed = true;
    _calendarLastError = e;
    renderCalendar();
  }
}

function renderCalendar() {
  var grid = document.getElementById('calendarGrid');
  var title = document.getElementById('calendarTitle');
  title.textContent = calendarYear + '年' + (calendarMonth + 1) + '月';
  var detail = document.getElementById('calendarDetail');
  if (_calendarLoadFailed) {
    // 记住最近一次加载失败：翻月 / 局部刷新重画时不能被空月历覆盖。
    grid.setAttribute('data-state', 'error');
    setHtmlIfChanged(grid, loadFailureHtml(_calendarLastError, '跟进日历', 'loadCalendar()'), { silent: true });
    _calendarDetailDate = '';
    if (detail) setHtmlIfChanged(detail, '', { silent: true });
    return;
  }
  grid.removeAttribute('data-state');
  var dayNames = ['日','一','二','三','四','五','六'];
  var html = '';
  dayNames.forEach(function(d) { html += '<div class="calendar-day-header">' + d + '</div>'; });
  var firstDay = new Date(calendarYear, calendarMonth, 1).getDay();
  var daysInMonth = new Date(calendarYear, calendarMonth + 1, 0).getDate();
  var daysInPrevMonth = new Date(calendarYear, calendarMonth, 0).getDate();
  var today = new Date();
  var todayStr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  for (var i = firstDay - 1; i >= 0; i--) {
    var d = daysInPrevMonth - i;
    html += '<div class="calendar-day other-month"><div class="day-num">' + d + '</div></div>';
  }
  for (var d = 1; d <= daysInMonth; d++) {
    var dateStr = calendarYear + '-' + String(calendarMonth + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    var isToday = dateStr === todayStr;
    var tasks = calendarData[dateStr] || [];
    var hasOverdue = tasks.some(function(t) { return t.remind_date < todayStr; });
    html += '<div class="calendar-day' + (isToday ? ' today' : '') + '" onclick="showCalendarDetail(\'' + dateStr + '\')">' +
      '<div class="day-num">' + d + '</div>' +
      (tasks.length > 0 ? '<div class="day-tasks' + (hasOverdue ? ' overdue' : '') + '">' + tasks.length + ' 项</div>' : '') + '</div>';
  }
  var totalCells = firstDay + daysInMonth;
  var remaining = (7 - (totalCells % 7)) % 7;
  for (var d = 1; d <= remaining; d++) {
    html += '<div class="calendar-day other-month"><div class="day-num">' + d + '</div></div>';
  }
  setHtmlIfChanged(grid, html, { silent: true });
  // A background refresh must not clear the day the person is reading; keep it
  // in sync when it still belongs to the month on screen.
  var monthPrefix = calendarYear + '-' + String(calendarMonth + 1).padStart(2, '0');
  if (detail) {
    if (_calendarDetailDate && _calendarDetailDate.substring(0, 7) === monthPrefix) {
      showCalendarDetail(_calendarDetailDate, { silent: true });
    } else {
      setHtmlIfChanged(detail, '', { silent: true });
    }
  }
}

function showCalendarDetail(dateStr, options) {
  _calendarDetailDate = dateStr;
  var tasks = calendarData[dateStr] || [];
  var el = document.getElementById('calendarDetail');
  if (!el) return;
  if (tasks.length === 0) {
    setHtmlIfChanged(el, '<div class="card" style="margin-top:16px;"><div class="card-body">' + emptyStateHtml('day', formatChineseDate(dateStr) + '没有安排', '在客户页确认下一步和日期后，会出现在这里。', '', { compact: true }) + '</div></div>', { silent: !!(options && options.silent) });
    return;
  }
  var html = '<div class="card" style="margin-top:16px;"><div class="card-header"><h3>' + formatChineseDate(dateStr) + ' · ' + tasks.length + ' 项</h3></div><div class="card-body">';
  tasks.forEach(function(r) {
    var overdue = r.remind_date < localDateString();
    var basicInfo = '<span style="color:var(--fg-secondary);font-size:0.85rem;font-weight:600;">' + (r.customer_company || r.customer_name || '客户') + '</span>';
    if (r.country) basicInfo += ' <span style="color:var(--fg-light);margin:0 4px;">·</span> <span style="color:var(--fg-secondary);font-size:0.82rem;">' + r.country + '</span>';
    if (r.business_role === '中间商' || r.business_role === '终端') basicInfo += ' <span class="badge" style="background:var(--bg-warm);color:var(--fg-muted);border-color:var(--border);padding:1px 6px;font-size:0.68rem;">' + r.business_role + '</span>';
    if (r.field) basicInfo += ' <span style="color:var(--fg-light);margin:0 4px;">·</span> <span style="color:var(--fg-muted);font-size:0.78rem;">' + r.field + '</span>';
    var profileHtml = r.profile ? '<div style="font-size:0.78rem;color:var(--fg-muted);margin-top:4px;line-height:1.5;">' + escapeHtml(r.profile) + '</div>' : '';
    var lastContactHtml = r.last_contact ? '<div style="font-size:0.75rem;color:var(--fg-light);margin-top:4px;">上次联系：<span style="color:var(--fg-muted);">' + formatDate(r.last_contact) + '</span></div>' : '';
    html += '<div class="reminder-item"><div class="reminder-info"><div>' + basicInfo + '</div>' + profileHtml + lastContactHtml + '<div style="margin-top:6px;"><span class="reminder-content">' + escapeHtml(r.content || '') + '</span></div></div>' +
      '<div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px;flex-shrink:0;">' +
      (overdue ? '<span class="badge badge-overdue">逾期</span>' : '') + (r.level ? levelBadge(r.level) : '') + '<button class="btn btn-sm" onclick="openCompleteModal(' + r.id + ')">记录沟通</button></div></div>';
  });
  html += '</div></div>';
  setHtmlIfChanged(el, html, { silent: !!(options && options.silent) });
}

function changeMonth(delta) {
  calendarMonth += delta;
  if (calendarMonth > 11) { calendarMonth = 0; calendarYear++; }
  if (calendarMonth < 0) { calendarMonth = 11; calendarYear--; }
  _calendarDetailDate = '';
  syncCalendarRoute();
  loadCalendar();
}

function goToday() {
  var now = new Date(); calendarYear = now.getFullYear(); calendarMonth = now.getMonth();
  _calendarDetailDate = '';
  syncCalendarRoute();
  loadCalendar();
}

var _ephemeralModalSeq = 0;

function showCustomModal(title, bodyHtml) {
  var overlay = document.createElement('div');
  overlay.className = 'modal-overlay show ephemeral-modal';
  var titleId = 'ephemeralModalTitle' + (++_ephemeralModalSeq);
  overlay.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="' + titleId + '" style="max-width:560px;">' +
    '<div class="modal-header"><h3 id="' + titleId + '">' + title + '</h3><button class="modal-close" aria-label="关闭" onclick="closeEphemeralModal(this.closest(\'.modal-overlay\'))">' + uiIcon('close') + '</button></div>' +
    '<div class="modal-body">' + bodyHtml + '</div>' +
    '<div class="modal-footer"><button class="btn" onclick="closeEphemeralModal(this.closest(\'.modal-overlay\'))">关闭</button></div>' +
    '</div>';
  overlay.addEventListener('click', function(e) { if (e.target === this) closeEphemeralModal(this); });
  var active = document.activeElement;
  overlay._returnFocus = (active && active !== document.body && !overlay.contains(active)) ? active : null;
  document.body.appendChild(overlay);
  syncModalBodyLock();
  requestAnimationFrame(function() { focusFirstModalControl(overlay); });
}

// ========== FOLLOW-UP HISTORY ==========
// 沟通记录的日期：同年写“10月21日”，跨年才带年份，和全站日期写法一致。
function historyDateLabel(dateStr) {
  var value = String(dateStr || '').trim();
  var match = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return escapeHtml(value);
  var text = formatChineseDate(value);
  return Number(match[1]) === new Date().getFullYear() ? text : match[1] + '年' + text;
}
var _historyLoadToken = 0;
async function loadHistory() {
  _pageDataLoadedAt = Date.now();
  var token = ++_historyLoadToken;
  var el = document.getElementById('historyTimeline');
  if (!el) return;
  var hasRendered = el.dataset.loaded === '1';
  if (!hasRendered) {
    el.innerHTML = loadLoadingHtml('正在加载沟通记录…');
    el._htmlSig = undefined;
  }
  try {
    var history = await api('/api/follow-history');
    // 快速切换 / 重复进入页面时，先发后到的响应不能覆盖新结果。
    if (token !== _historyLoadToken) return;
    // GET 命中 401 时 apiOnce 返回 null：那是登录过期，不是“暂无沟通记录”。
    if (history === null) throw loadAuthError();
    if (!history || history.length === 0) {
      setHtmlIfChanged(el, emptyStateHtml('log', '暂无沟通记录', ''));
      el.dataset.loaded = '1';
      return;
    }
    _followTimelineCache = {};
    var html = '<div class="timeline">';
    history.forEach(function(h) {
      _followTimelineCache[h.id] = h;
      html += '<div class="timeline-item"><div class="timeline-date" title="' + escapeHtml((h.follow_date || '') + (h.created_at ? ' ' + h.created_at.substring(11, 16) : '')) + '">' + historyDateLabel(h.follow_date) + (h.created_at ? ' ' + h.created_at.substring(11, 16) : '') + '</div><div class="timeline-title">' + escapeHtml(h.customer_name || '未命名客户') + '</div><div class="timeline-desc" data-rich-log-id="' + h.id + '" data-rich-field="content">' + renderRichText(communicationDisplayText(h.content || '', h.activity_type, h.direction)) + '</div>' +
        (h.result ? '<div class="timeline-desc" style="margin-top:2px;"><strong>结果：</strong> <span data-rich-log-id="' + h.id + '" data-rich-field="result">' + renderRichText(h.result) + '</span></div>' : '') +
        (h.next_plan ? '<div class="timeline-desc" style="margin-top:2px;"><strong>下一步：</strong> <span data-rich-log-id="' + h.id + '" data-rich-field="next_plan">' + renderRichText(h.next_plan) + '</span></div>' : '') +
        '<div class="timeline-actions">' +
          '<button class="btn btn-sm" onclick="openFollowEditModal(' + h.id + ')">' + uiIcon('edit') + '编辑</button>' +
          '<button class="btn btn-sm btn-danger" onclick="deleteFollowLog(' + h.id + ')" style="font-size:0.72rem;">删除</button>' +
        '</div></div>';
    });
    html += '</div>';
    setHtmlIfChanged(el, html);
    el.dataset.loaded = '1';
  } catch(e) {
    if (token !== _historyLoadToken) return;
    el.dataset.loaded = '';
    setHtmlIfChanged(el, loadFailureHtml(e, '沟通记录', 'loadHistory()'));
  }
}

// Follow-up history: edit & delete (stored in memory for modal use)
var _followCache = {};

async function openFollowEditModal(logId) {
  try {
    var log = _followTimelineCache[logId];
    if (!log) {
      var history = await api('/api/follow-history');
      log = history.find(function(h) { return h.id === logId; });
    }
    if (!log) { showToast('记录未找到', 'error'); return; }
    _followCache = log;
    document.getElementById('followEditId').value = log.id;
    document.getElementById('followEditCustomer').value = log.customer_name || document.getElementById('customerEditTitle').textContent || '客户';
    document.getElementById('followEditDate').value = (log.follow_date || '').substring(0, 10);
    document.getElementById('followEditType').value = communicationTypeLabel(log.activity_type);
    document.getElementById('followEditDirection').value = log.direction || 'unknown';
    setRichText(document.getElementById('followEditContent'), log.content || '', true);
    setRichText(document.getElementById('followEditResult'), log.result || '', true);
    setRichText(document.getElementById('followEditNextPlan'), log.next_plan || '', true);
    openModal('followEditModal');
    setTimeout(function() {
      var el = document.getElementById('followEditContent');
      el.focus();
      var r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      var s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }, 80);
  } catch(e) {}
}

// 高亮工具栏：对当前选中文本套 mark.hl-{color}
var _highlightRange = null;
var _highlightTarget = null;
function persistHighlightTarget(target) {
  if (target && target.logId) saveTimelineHighlight(target);
}

function _hl_apply(color) {
  var sel = window.getSelection();
  var range = _highlightRange || (sel && sel.rangeCount ? sel.getRangeAt(0) : null);
  if (!range || range.collapsed) {
    showToast('请先选中要高亮的文字', 'info');
    return;
  }
  _highlightRange = null;
  if (color === 'clear') {
    var clearedFragment = _hl_strip_marks_in_range(range);
    if (clearedFragment !== null) {
      range.insertNode(clearedFragment);
    }
    if (sel) sel.removeAllRanges();
    persistHighlightTarget(_highlightTarget);
    _highlightTarget = null;
    return;
  }
  var strippedFragment = _hl_strip_marks_in_range(range);
  if (strippedFragment !== null) {
    var markNode = document.createElement('mark');
    markNode.className = 'hl-' + color;
    markNode.appendChild(strippedFragment);
    range.insertNode(markNode);
    if (sel) sel.removeAllRanges();
    var r2 = document.createRange();
    r2.selectNodeContents(markNode);
    if (sel) { sel.removeAllRanges(); sel.addRange(r2); }
    persistHighlightTarget(_highlightTarget);
    _highlightTarget = null;
    return;
  }
  var simpleMark = document.createElement('mark');
  simpleMark.className = 'hl-' + color;
  try {
    range.surroundContents(simpleMark);
  } catch (e) {
    var contents = range.extractContents();
    simpleMark.appendChild(contents);
    range.insertNode(simpleMark);
  }
  if (sel) sel.removeAllRanges();
  persistHighlightTarget(_highlightTarget);
  _highlightTarget = null;
}

async function saveTimelineHighlight(target) {
  var log = _followTimelineCache[target.logId];
  if (!log || !target.field || !target.element) return;
  var scope = beginCustomerScope();
  log[target.field] = richTextHtml(target.element);
  try {
    await api('/api/follow-history/' + target.logId, { method: 'PUT', body: JSON.stringify({
      follow_date: log.follow_date || '', activity_type: log.activity_type || 'follow_up',
      direction: log.direction || 'unknown', content: log.content || '', result: log.result || '', next_plan: log.next_plan || ''
    }) });
    var cache = liveCustomerCache(scope);
    if (cache) {
      (cache.timeline_items || []).forEach(function(item) {
        if (item.type === 'follow' && Number(item.id) === Number(target.logId)) item[target.field] = log[target.field];
      });
      cache.follow_history = (cache.timeline_items || []).filter(function(item) { return item.type === 'follow'; });
      cache.outreach_emails = (cache.timeline_items || []).filter(function(item) { return item.type === 'outreach'; });
      renderFollowTimeline(cache.follow_history, cache.outreach_emails,
        [customerTimelineKey({ type: 'follow', id: target.logId })]);
      if (_customerWorkspaceCache[cache.id]) {
        _customerWorkspaceCache[cache.id].timeline = Object.assign({}, _customerWorkspaceCache[cache.id].timeline || {}, {
          items: cache.timeline_items
        });
        _customerWorkspaceCache[cache.id].savedAt = Date.now();
      }
    }
    showToast('高亮已保存', 'success');
    reconcileCustomerTimeline().catch(function() {});
  } catch (e) { showToast('高亮保存失败', 'error'); }
}

function _hl_strip_marks_in_range(range) {
  try {
    var fragment = range.extractContents();
    var marks = fragment.querySelectorAll('mark');
    marks.forEach(function(m) {
      var parent = m.parentNode;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
    });
    return fragment;
  } catch (e) {
    return null;
  }
}

function initHighlightInteractions() {
  var menu = document.getElementById('highlightContextMenu');
  if (!menu) return;
  function showForSelection() {
    var selection = window.getSelection();
    var range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
    var node = range && range.commonAncestorContainer;
    var container = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
    var editor = container && container.closest('.rich-text-area[contenteditable="true"]');
    var savedField = container && container.closest('[data-rich-log-id][data-rich-field]');
    if (savedField && savedField.dataset.highlightReadonly === 'true') savedField = null;
    if ((!editor && !savedField) || !range || range.collapsed) { menu.hidden = true; return; }
    _highlightRange = range.cloneRange();
    _highlightTarget = savedField ? {
      logId: savedField.dataset.richLogId,
      field: savedField.dataset.richField,
      element: savedField
    } : { element: editor };
    var rect = range.getBoundingClientRect();
    menu.hidden = false;
    menu.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 12)) + 'px';
    menu.style.top = Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - menu.offsetHeight - 12)) + 'px';
  }
  // 选区变化是浏览器最稳定的信号：拖选、双击和键盘选字都会触发。
  var selectionFrame = null;
  document.addEventListener('selectionchange', function() {
    if (selectionFrame) return;
    selectionFrame = window.requestAnimationFrame(function() {
      selectionFrame = null;
      showForSelection();
    });
  });
  // 鼠标松开作为补充，覆盖少数浏览器延后更新选区的情况。
  document.addEventListener('mouseup', function() { window.setTimeout(showForSelection, 0); });
  document.addEventListener('keyup', function(event) {
    if (event.shiftKey || (event.ctrlKey && /^Arrow/.test(event.key))) showForSelection();
  });
  menu.addEventListener('click', function(event) {
    var button = event.target.closest('button[data-color]');
    if (!button) return;
    _hl_apply(button.dataset.color);
    menu.hidden = true;
  });
  document.addEventListener('pointerdown', function(event) { if (!menu.contains(event.target)) menu.hidden = true; });
  document.querySelectorAll('.rich-text-area[contenteditable="true"]').forEach(function(editor) {
    editor.addEventListener('paste', function(event) {
      event.preventDefault();
      document.execCommand('insertText', false, (event.clipboardData || window.clipboardData).getData('text/plain'));
    });
    editor.addEventListener('keydown', function(event) {
      if (event.key === 'Enter') { event.preventDefault(); document.execCommand('insertHTML', false, '<br>'); }
    });
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initHighlightInteractions);
else initHighlightInteractions();

async function saveFollowEdit() {
  if (!beginWrite('followEdit')) return;
  var resetFollow = setActionFeedback(document.getElementById('followEditSubmit'), 'pending', '保存中…');
  var id = document.getElementById('followEditId').value;
  var data = {
    follow_date: document.getElementById('followEditDate').value,
    activity_type: document.getElementById('followEditType').value,
    direction: document.getElementById('followEditDirection').value,
    content: richTextHtml(document.getElementById('followEditContent')),
    result: richTextHtml(document.getElementById('followEditResult')),
    next_plan: richTextHtml(document.getElementById('followEditNextPlan'))
  };
  try {
    var saved = await api('/api/follow-history/' + id, { method: 'PUT', body: JSON.stringify(data) });
    var customerModal = document.getElementById('customerEditModal').classList.contains('show');
    // Ownership comes from the edited record itself. Reading the *currently*
    // open customer here made the guard compare B to B and let A's edit land
    // in B's timeline when the workspace was switched mid-request.
    var ownerId = (_followCache && _followCache.customer_id) || (_customerDetailCache && _customerDetailCache.id);
    var updated = Object.assign({ type: 'follow' }, _followCache || {}, data, saved || {}, { id: Number(id) });
    if (customerModal && liveCustomerCache(beginCustomerScope(ownerId))) {
      var changedKey = upsertCustomerTimelineEntry(updated);
      syncCustomerWorkspaceAfterCommunication(ownerId, updated, changedKey);
    } else {
      _followTimelineCache[id] = updated;
    }
    showToast('沟通记录已更新', 'success');
    closeModal('followEditModal', true);
    if (customerModal) reconcileCustomerTimeline({ includeSummary: true, ensureKey: changedKey }).catch(function() {});
    else loadHistory();
  } catch(e) { showToast('更新失败', 'error'); }
  finally { endWrite('followEdit'); resetFollow(0); }
}

async function deleteFollowLog(logId) {
  if (!await showAppConfirm({ title: '移除沟通记录', message: '确认移除这条沟通记录？移除后仍可撤销。', submitLabel: '移除' })) return;
  var customerModal = document.getElementById('customerEditModal').classList.contains('show');
  var scope = beginCustomerScope();
  var removed = customerModal ? findCustomerTimelineEntry('follow', logId) : null;
  // 立即从时间线移除；失败时放回，成功后再给出撤销入口。
  if (customerModal && liveCustomerCache(scope)) removeCustomerTimelineEntry('follow', logId);
  var actionId = beginActionStatus('follow-delete-' + logId, '正在移除记录…');
  try {
    await api('/api/follow-history/' + logId, { method: 'DELETE', silentError: true });
    finishActionStatus(actionId, 'success', '记录已移除');
    if (customerModal) {
      showFollowUndoToast(logId, removed);
      reconcileCustomerTimeline({ includeSummary: true }).catch(function() {});
    } else {
      showFollowUndoToast(logId, removed);
      loadHistory();
    }
  } catch(e) {
    if (customerModal && removed && liveCustomerCache(scope)) {
      var changedKey = upsertCustomerTimelineEntry(removed);
      syncCustomerWorkspaceAfterCommunication(removed.customer_id || scope.customerId, removed, changedKey);
    }
    showToast('记录未移除，请重试', 'error');
    finishActionStatus(actionId, 'error', '记录未移除', function() { deleteFollowLog(logId); });
  }
}

function showFollowUndoToast(logId, removed) {
  var container = document.getElementById('toastContainer');
  var toast = document.createElement('div');
  toast.className = 'toast success toast-with-action';
  toast.innerHTML = uiIcon('check') + '<span>记录已移除</span><button type="button">撤销</button>';
  toast.querySelector('button').onclick = async function() {
    var restoreScope = beginCustomerScope(removed && removed.customer_id);
    try {
      await api('/api/follow-history/' + logId + '/restore', { method: 'POST' });
      var customerModal = document.getElementById('customerEditModal').classList.contains('show');
      // Ownership comes from the removed record itself; comparing against the
      // *currently* open customer made the guard self-satisfying and restored
      // A's record into B's timeline.
      if (customerModal && removed && liveCustomerCache(restoreScope)) {
        var changedKey = upsertCustomerTimelineEntry(Object.assign({ type: 'follow' }, removed));
        syncCustomerWorkspaceAfterCommunication(removed.customer_id, removed, changedKey);
      }
      dismissToast(toast);
      showToast('记录已恢复', 'success');
      if (customerModal) reconcileCustomerTimeline({ includeSummary: true, ensureKey: changedKey }).catch(function() {});
      else loadHistory();
    } catch(e) {}
  };
  container.appendChild(toast);
  setTimeout(function() { if (toast.isConnected) dismissToast(toast); }, 10000);
}

// ========== ACTIVITY LOGS ==========
// 操作类型的中文名；没收录的类型原样显示，不丢信息。
var _LOG_ACTION_LABELS = {
  CREATE: '创建', UPDATE: '更新', DELETE: '删除', SOFT_DELETE: '移除', PERMANENT_DELETE: '永久删除',
  RESTORE: '恢复', UNDO: '撤销', ARCHIVE: '归档', MERGE: '合并', TRANSFER: '转交',
  FOLLOW_UP: '跟进', RESCHEDULE: '改期', COMPLETE: '完成', SYNC: '同步',
  BATCH_UPDATE: '批量更新', BATCH_FOLLOW_UP: '批量跟进', BATCH_COMPLETE: '批量完成', BATCH_SOFT_DELETE: '批量移除',
  UPDATE_WAITING: '更新等待', REORDER_TODAY_TASKS: '调整今日顺序', UPLOAD_EXCEL: '导入表格',
  RECOVER_EXCEL_HISTORY: '恢复历史表格', EMPTY_RECYCLE_BIN: '清空回收站',
  INBOX_DECISION: '处理收件', CREATE_INBOX_REPLY: '记录回复', AUTO_LINK_INBOX: '自动关联收件',
  CREATE_AGENT_PROPOSAL: '助手提议', CONFIRM_AGENT_PROPOSAL: '确认提议', CANCEL_AGENT_PROPOSAL: '取消提议',
  CREATE_AGENT_GATEWAY_PROPOSAL: '助手提议', AGENT_GATEWAY_WRITE: '助手写入', UNDO_AGENT_GATEWAY_WRITE: '撤销助手写入',
  CREATE_AGENT_GATEWAY_TOKEN: '创建助手令牌', REVOKE_AGENT_GATEWAY_TOKEN: '撤销助手令牌',
  REVOKE: '撤销', ROTATE: '更换', ACCEPT: '接受', CONNECT: '连接', DISCONNECT: '断开', DISABLE: '停用'
};
function logActionLabel(action) {
  var key = String(action || '');
  return _LOG_ACTION_LABELS[key.toUpperCase()] || key;
}
// 操作日志时间精确到分钟，写法同沟通记录（今年不带年份）。
function logTimeLabel(createdAt) {
  var value = String(createdAt || '').trim();
  if (!/^\d{4}-\d{1,2}-\d{1,2}/.test(value)) return escapeHtml(value);
  return historyDateLabel(value) + ' ' + value.substring(11, 16);
}
var _logsLoadToken = 0;
var _logsCache = {};
function syncLogFilterButtons(el, action) {
  if (!el) return;
  el.querySelectorAll('[data-log-action]').forEach(function(button) {
    var on = button.getAttribute('data-log-action') === action;
    button.classList.toggle('btn-primary', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}
async function loadLogs(action) {
  _pageDataLoadedAt = Date.now();
  var token = ++_logsLoadToken;
  var currentAction = action || 'all';
  syncLogsRoute(currentAction);
  var el = document.getElementById('logsList');
  if (!el) return;

  // 筛选按钮栏始终保留：失败后用户仍能切换筛选或重试。
  var actions_list = ['all', 'CREATE', 'UPDATE', 'DELETE', 'COMPLETE', 'SYNC'];
  var labels = ['全部', '创建', '更新', '已删除', '完成', '同步'];
  var filterHtml = '<div class="logs-filter-bar" style="margin-bottom:12px;display:flex;gap:6px;flex-wrap:wrap;">';
  actions_list.forEach(function(a, i) {
    var isActive = a === currentAction;
    filterHtml += '<button id="logsFilter-' + a + '" data-log-action="' + a + '" aria-pressed="' + (isActive ? 'true' : 'false') + '" class="btn btn-sm' + (isActive ? ' btn-primary' : '') + '" onclick="loadLogs(\'' + a + '\')" style="font-size:0.72rem;">' + labels[i] + '</button>';
  });
  filterHtml += '</div>';
  // The filter bar is the stable shell: once it is on screen (even over an
  // empty or loading state), keep it and its pressed button in place so focus
  // and the visible rows survive the request.
  var hasShell = !!el.querySelector('.logs-filter-bar');
  if (!hasShell) {
    el.innerHTML = filterHtml + loadLoadingHtml('正在加载操作日志…');
    delete el._htmlSig;
  } else {
    // Switching filters keeps the previous rows on screen until the new ones
    // arrive; only the pressed filter changes immediately.
    syncLogFilterButtons(el, currentAction);
    var cachedHtml = _logsCache[currentAction];
    if (cachedHtml) setHtmlIfChanged(el, cachedHtml);
  }
  try {
    var url = '/api/logs?limit=100';
    if (currentAction !== 'all') url += '&action=' + encodeURIComponent(currentAction);
    var logs = await api(url);
    // 快速切换筛选时，先发后到的响应不能覆盖新结果。
    if (token !== _logsLoadToken) return;
    // GET 命中 401 时 apiOnce 返回 null：那是登录过期，不是“暂无操作日志”。
    if (logs === null) throw loadAuthError();
    var html = filterHtml;
    if (!logs || logs.length === 0) {
      html += emptyStateHtml('log', '暂无操作日志', '');
    } else {
      var previousTime = '';
      logs.forEach(function(l) {
        var badgeClass = '';
        if (l.action === 'create') badgeClass = 'badge-today';
        else if (l.action === 'update') badgeClass = 'badge-info';
        else if (l.action === 'delete') badgeClass = 'badge-overdue';
        else if (l.action === 'complete') badgeClass = '';
        // 连续几条同一时刻只写一次时间；完整时间留在悬停提示里。
        var timeText = logTimeLabel(l.created_at);
        var shownTime = timeText === previousTime ? '' : timeText;
        previousTime = timeText;
        html += '<div class="log-item"><span class="log-time" title="' + escapeHtml(l.created_at || '') + '">' + shownTime + '</span><span class="badge' + (badgeClass ? ' ' + badgeClass : '') + '" style="font-size:0.68rem;" title="' + escapeHtml(l.action || '') + '">' + escapeHtml(logActionLabel(l.action)) + '</span><span class="log-detail">' + escapeHtml(l.details || '') + '</span></div>';
      });
    }
    _logsCache[currentAction] = html;
    el.dataset.logAction = currentAction;
    setHtmlIfChanged(el, html);
  } catch(e) {
    if (token !== _logsLoadToken) return;
    // 重试要带当前筛选值；action 只来自固定白名单，仍做一次净化避免引号注入。
    var safeAction = String(currentAction).replace(/[^A-Za-z_]/g, '') || 'all';
    setHtmlIfChanged(el, filterHtml + loadFailureHtml(e, '操作日志', "loadLogs('" + safeAction + "')"));
  }
}

// ========== SETTINGS ==========
function renderGmailIntegrationStatus(status) {
  var container = document.getElementById('gmailIntegrationStatus');
  if (!container) return;
  status = status || {};
  var state = status.status || (status.connected ? 'connected' : 'not_connected');
  var html = '';
  if (!status.configured) {
    html = '<div class="gmail-integration-state gmail-integration-unavailable"><strong>尚未配置</strong><span>' + escapeHtml(status.configuration_message || '请由维护者完成 Gmail OAuth 与令牌加密配置。') + '</span></div>';
  } else if (!status.connected) {
    html = '<div class="gmail-integration-state"><strong>尚未连接 Gmail</strong><span>首次连接默认同步最近 90 天；之后会按新邮件增量读取。</span><button class="btn btn-sm btn-primary" type="button" onclick="connectGmailIntegration()">连接 Gmail</button></div>';
  } else {
    var label = state === 'syncing' ? '正在同步…' : (state === 'needs_reconnect' ? '需要重新连接' : (state === 'error' ? '上次同步未完成' : '已连接'));
    var detail = status.email ? ('账号：' + status.email) : '已连接账号';
    if (status.last_success_at) detail += ' · 上次成功：' + formatDate(status.last_success_at);
    if (state === 'syncing') detail += ' · 邮件会在后台逐步记入时间线或 Inbox。';
    if (status.last_error) detail += ' · ' + status.last_error;
    var result = status.last_result || {};
    var counts = [];
    if (Number(result.matched || 0)) counts.push('已归档 ' + result.matched + ' 封');
    if (Number(result.unmatched || 0)) counts.push('待归属 ' + result.unmatched + ' 封');
    if (Number(result.ambiguous || 0)) counts.push('待确认 ' + result.ambiguous + ' 封');
    if (counts.length) detail += ' · ' + counts.join('，');
    var syncLabel = state === 'syncing' ? '正在同步' : (state === 'needs_reconnect' ? '重新连接 Gmail' : '现在同步');
    var action = state === 'needs_reconnect'
      ? '<button class="btn btn-sm btn-primary" type="button" onclick="connectGmailIntegration()">' + syncLabel + '</button>'
      : '<button class="btn btn-sm btn-primary" type="button" onclick="syncGmailIntegration()" ' + (state === 'syncing' ? 'disabled' : '') + '>' + syncLabel + '</button>';
    html = '<div class="gmail-integration-state gmail-integration-' + escapeHtml(state) + '"><strong>' + escapeHtml(label) + '</strong><span>' + escapeHtml(detail) + '</span><div class="gmail-integration-actions">' + action + '<button class="text-action" type="button" onclick="disconnectGmailIntegration()">停止同步</button></div></div>';
  }
  setHtmlIfChanged(container, html, { silent: true });
  if (state === 'syncing') setTimeout(loadGmailIntegrationStatus, 1800);
}

async function loadGmailIntegrationStatus() {
  try {
    var status = await api('/api/integrations/gmail/status', { skipGlobalSync: true, silentError: true, retryAttempts: 1 });
    if (status) renderGmailIntegrationStatus(status);
  } catch (error) {
    var container = document.getElementById('gmailIntegrationStatus');
    if (container) setHtmlIfChanged(container, '<div class="gmail-integration-state gmail-integration-error"><strong>无法读取 Gmail 状态</strong><button class="btn btn-sm" type="button" onclick="loadGmailIntegrationStatus()">重试</button></div>', { silent: true });
  }
}

function connectGmailIntegration() {
  window.location.assign('/api/integrations/gmail/authorize');
}

async function syncGmailIntegration() {
  try {
    var result = await api('/api/integrations/gmail/sync', { method: 'POST', body: JSON.stringify({}), skipGlobalSync: true });
    if (result && result.already_running) showToast('Gmail 正在同步，请稍候', 'info');
    else showToast('已开始在后台同步 Gmail', 'success');
    loadGmailIntegrationStatus();
  } catch (error) {
    showToast((error && error.message) || '无法开始 Gmail 同步', 'error');
  }
}

async function disconnectGmailIntegration() {
  if (!await showAppConfirm({ title: '停止 Gmail 同步', message: '将停止读取此账号的新邮件，并删除本机保存的授权令牌；已经归档的沟通记录会保留。', submitLabel: '停止同步', danger: true })) return;
  try {
    await api('/api/integrations/gmail', { method: 'DELETE', body: JSON.stringify({}), skipGlobalSync: true });
    showToast('已停止 Gmail 同步并删除本地授权', 'success');
    loadGmailIntegrationStatus();
  } catch (error) {
    showToast((error && error.message) || '无法停止 Gmail 同步', 'error');
  }
}

function showGmailOAuthNotice() {
  var params = new URLSearchParams(window.location.search);
  var state = params.get('gmail');
  if (!state) return;
  var message = {
    connected: 'Gmail 已连接，正在后台同步最近邮件。',
    denied: '未完成 Gmail 授权，尚未读取任何邮件。',
    invalid_state: 'Gmail 授权已过期或不属于当前登录会话，请重新连接。',
    failed: 'Gmail 连接未完成，请检查设置后重试。'
  }[state];
  if (message) showToast(message, state === 'connected' ? 'success' : 'warning');
  params.delete('gmail');
  var query = params.toString();
  window.history.replaceState({}, '', window.location.pathname + (query ? '?' + query : '') + window.location.hash);
}

// 服务器状态：一句结论 + 按组列出的读数。出问题的行排在组内最前，状态靠符号加文字，不靠颜色。
function serverAgeText(seconds) {
  if (seconds < 90) return '刚刚';
  if (seconds < 3600) return Math.round(seconds / 60) + ' 分钟前';
  return Math.round(seconds / 3600) + ' 小时前';
}

async function loadServerStatus() {
  var panel = document.getElementById('serverStatusPanel');
  if (!panel) return;
  if (!panel.firstChild) panel.innerHTML = waitHtml('正在读取服务器状态…', 'block');
  try {
    var data = await api('/api/server-status');
    if (!data.available) {
      panel.innerHTML = '<p class="srv-none">还没有读到服务器自检结果。</p>';
      return;
    }
    var bad = data.checks.filter(function(c) { return !c.ok; });
    var verdict = data.stale ? '自检停了' : (bad.length ? bad.length + ' 项需要处理' : '一切正常');
    var html = '<div class="srv-head"><b class="srv-verdict' + (data.ok ? '' : ' is-bad') + '">' + verdict + '</b>' +
      '<span class="srv-when tnum">' + serverAgeText(data.age_seconds) + '检查</span></div>';
    var groups = [];
    data.checks.forEach(function(c) {
      var g = groups.find(function(x) { return x.name === c.group; });
      if (!g) groups.push(g = { name: c.group, rows: [] });
      g.rows.push(c);
    });
    groups.forEach(function(g) {
      g.rows.sort(function(a, b) { return (a.ok ? 1 : 0) - (b.ok ? 1 : 0); });
      html += '<div class="srv-grp"><h4>' + escapeHtml(g.name) + '</h4>' + g.rows.map(function(c) {
        return '<div class="srv-row' + (c.ok ? '' : ' is-bad') + '"><span class="srv-n">' +
          statusGlyph(c.ok ? 'done' : 'alert', c.ok ? '正常' : '有问题') + escapeHtml(c.name) + '</span>' +
          '<span class="srv-d tnum">' + escapeHtml(c.detail) + '</span></div>';
      }).join('') + '</div>';
    });
    panel.innerHTML = html;
  } catch (e) {
    panel.innerHTML = '<p class="srv-none">服务器状态读取失败：' + escapeHtml(e.message || '网络错误') +
      ' <button class="btn btn-sm" onclick="loadServerStatus()">重试</button></p>';
  }
}

async function loadSettings() {
  if (!userPreferences) await loadUserPreferences();
  renderPersonalSettings();
  loadWhatsNewHistory();
  var teamCard = document.getElementById('teamMembersSettingsCard');
  if (teamCard) teamCard.style.display = currentUser && currentUser.role === 'admin' ? '' : 'none';
  if (typeof initSettingsSectionNav === 'function') initSettingsSectionNav();
  if (currentUser && currentUser.role === 'admin') loadTeamMembers();
  loadAiConfig();
  loadGmailIntegrationStatus();
  loadServerStatus();
  try {
    var sys = await api('/api/system');
    setHtmlIfChanged(document.getElementById('systemInfo'),
      '<div class="settings-row"><span class="label">数据库路径</span><span class="value" style="font-size:0.78rem;">' + (sys.db_path || '-') + '</span></div>' +
      '<div class="settings-row"><span class="label">客户总数（不含已删除）</span><span class="value">' + (sys.customer_count || 0) + '</span></div>' +
      '<div class="settings-row"><span class="label">调度器</span><span class="value" style="color:' + (sys.scheduler_running ? 'var(--success)' : 'var(--danger)') + ';">' + (sys.scheduler_running ? '运行中' : '未运行') + '</span></div>', { silent: true });
  } catch(e) {}
  setHtmlIfChanged(document.getElementById('excelUploadResult'), '', { silent: true });
}

async function loadTeamMembers() {
  var list = document.getElementById('teamMembersList');
  if (!list) return;
  var hadRows = !!list.querySelector('.settings-row');
  if (!hadRows) {
    list.innerHTML = waitHtml('正在读取成员…', 'inline');
    delete list._htmlSig;
  }
  try {
    var data = await api('/api/team/members');
    var html = '<div class="settings-row"><span class="label">成员</span><span class="value">状态</span></div>' +
      (data.members || []).map(function(member) {
        var active = Number(member.active) === 1 || member.active === true;
        return '<div class="settings-row"><span class="label">' + escapeHtml(member.name || member.username) + '</span><span class="value">' +
          (active ? '启用' : '已禁用') + (active && member.username !== currentUser.id ? ' <button class="btn btn-sm" type="button" onclick="disableTeamMember(\'' + escapeHtml(member.username) + '\')">禁用</button>' : '') + '</span></div>';
      }).join('');
    try {
      var invData = await api('/api/team/invitations');
      var invitations = ((invData && invData.invitations) || []).filter(function(invitation) {
        return !invitation.accepted_at && !invitation.revoked_at && new Date(invitation.expires_at) > new Date();
      });
      if (invitations.length) {
        html += '<div class="settings-row"><span class="label">待接受邀请</span><span class="value">' + invitations.map(function(invitation) {
          return '有效至 ' + escapeHtml(new Date(invitation.expires_at).toLocaleDateString()) +
            ' <button class="btn btn-sm" type="button" onclick="revokeTeamInvitation(\'' + escapeHtml(invitation.id) + '\')">撤销</button>';
        }).join('<br>') + '</span></div>';
      }
    } catch (ignore) {}
    setHtmlIfChanged(list, html, { silent: hadRows });
  } catch (error) {
    setHtmlIfChanged(list, error.message || '成员列表暂时无法加载', { silent: true });
  }
}

async function loadTeamInvitations() {
  var list = document.getElementById('teamMembersList');
  if (!list) return;
  try {
    var data = await api('/api/team/invitations');
    var invitations = (data.invitations || []).filter(function(invitation) {
      return !invitation.accepted_at && !invitation.revoked_at && new Date(invitation.expires_at) > new Date();
    });
    if (!invitations.length) return;
    list.innerHTML += '<div class="settings-row"><span class="label">待接受邀请</span><span class="value">' + invitations.map(function(invitation) {
      return '有效至 ' + escapeHtml(new Date(invitation.expires_at).toLocaleDateString()) +
        ' <button class="btn btn-sm" type="button" onclick="revokeTeamInvitation(\'' + escapeHtml(invitation.id) + '\')">撤销</button>';
    }).join('<br>') + '</span></div>';
  } catch (error) {
    // The member list remains useful if invitations happen to fail to load.
  }
}

async function createTeamInvitation(event) {
  event.preventDefault();
  var form = document.getElementById('teamInvitationForm');
  var result = document.getElementById('teamInvitationResult');
  try {
    var data = await api('/api/team/invitations', { method: 'POST', body: JSON.stringify({}) });
    var url = data && data.invitation && data.invitation.url;
    if (!url) throw new Error('邀请链接暂时无法生成');
    result.hidden = false;
    result.innerHTML = '<label class="form-label" for="teamInvitationUrl">请复制并发送给成员（只在此显示一次）</label>' +
      '<div style="display:flex; gap:8px; flex-wrap:wrap;"><input class="form-control" id="teamInvitationUrl" readonly value="' + escapeHtml(url) + '" style="min-width:280px; flex:1;"><button class="btn btn-sm" type="button" onclick="copyTeamInvitationUrl()">复制链接</button></div>';
    copyTeamInvitationUrl();
    showToast('邀请链接已生成并复制', 'success');
    loadTeamMembers();
  } catch (error) { showToast(error.message || '生成邀请失败', 'error'); }
}

async function copyTeamInvitationUrl() {
  var input = document.getElementById('teamInvitationUrl');
  if (!input) return;
  input.select();
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(input.value);
    else document.execCommand('copy');
  } catch (error) {
    // The selected, visible field is the intentional fallback for browsers
    // that deny clipboard access.
  }
}

async function revokeTeamInvitation(invitationId) {
  if (!await showAppConfirm({title: '撤销邀请', message: '撤销后，这个链接将不能再用于创建账号。', submitLabel: '撤销邀请'})) return;
  try {
    await api('/api/team/invitations/' + encodeURIComponent(invitationId) + '/revoke', {method: 'POST'});
    showToast('邀请已撤销', 'success');
    loadTeamMembers();
  } catch (error) { showToast(error.message || '撤销邀请失败', 'error'); }
}

async function disableTeamMember(username) {
  if (!await showAppConfirm({title: '禁用成员账号', message: '禁用后该成员将无法登录，但历史工作记录会保留。', submitLabel: '禁用成员'})) return;
  try {
    await api('/api/team/members/' + encodeURIComponent(username) + '/disable', {method: 'POST'});
    showToast('成员账号已禁用', 'success');
    loadTeamMembers();
  } catch (error) { showToast(error.message || '禁用失败', 'error'); }
}

function uploadExcel() {
  var input = document.getElementById('excelFileInput');
  if (!input.files || !input.files[0]) { showToast('请选择文件', 'warning'); return; }
  var file = input.files[0];
  var formData = new FormData();
  formData.append('file', file);
  var resultEl = document.getElementById('excelUploadResult');
  resultEl.innerHTML = '正在上传导入，请稍候...';
  fetch('/api/excel/upload', { method: 'POST', body: formData, credentials: 'include' })
    .then(function(r){return r.json();})
    .then(function(data){
      if (data.success) {
        resultEl.innerHTML = '<span style="color:var(--success);">' + data.message + '</span>';
        showToast('导入成功: ' + data.message, 'success');
      } else {
        resultEl.innerHTML = '<span style="color:var(--error);">' + (data.error || '导入失败') + '</span>';
      }
    })
    .catch(function(e){
      resultEl.innerHTML = '<span style="color:var(--error);">上传失败: ' + e.message + '</span>';
    });
}

async function recoverExcelHistory() {
  var resultEl = document.getElementById('excelUploadResult');
  if (!await showAppConfirm({ title: '恢复历史沟通记录', message: '系统将从已保存的历史 Excel 恢复沟通记录，自动跳过重复内容，并在开始前创建安全备份。', submitLabel: '开始恢复' })) return;
  resultEl.innerHTML = '正在恢复历史沟通记录，请稍候...';
  try {
    var data = await api('/api/excel/recover-history', { method: 'POST' });
    if (!data.success) throw new Error(data.error || '恢复失败');
    var unmatched = data.unmatched_customers || 0;
    resultEl.innerHTML = '<span style="color:var(--success);">已恢复 ' + data.imported + ' 条活动，跳过 ' + data.skipped + ' 条重复记录。' +
      (unmatched ? ' 另有 ' + unmatched + ' 个未匹配客户已保留待审阅，未自动创建。' : '') + '</span>';
    showToast('历史沟通记录已恢复 ' + data.imported + ' 条', 'success');
  } catch (e) {
    resultEl.innerHTML = '<span style="color:var(--error);">恢复失败：' + escapeHtml(e.message || '未知错误') + '</span>';
    showToast('恢复历史记录失败', 'error');
  }
}

async function runHealthCheck() {
  var panel = document.getElementById('healthCheckPanel');
  panel.innerHTML = '<div class="empty-state"><p style="color:var(--fg-muted);">正在诊断系统健康状态...</p></div>';
  try {
    var health = await api('/api/health');
    var statusColors = { 'ok': 'var(--success)', 'warning': 'var(--warning)', 'error': 'var(--danger)', 'info': 'var(--fg-muted)' };
    var statusLabels = { 'ok': '正常', 'warning': '警告', 'error': '错误', 'info': '信息' };
    var overallLabel = health.overall === 'healthy' ? '系统健康' : '存在问题';
    var overallColor = health.overall === 'healthy' ? 'var(--success)' : 'var(--danger)';
    
    var html = '<div style="display:flex;align-items:center;gap:10px;margin-bottom:16px;padding:12px 16px;background:var(--bg);border-radius:var(--radius-sm);border-left:4px solid ' + overallColor + ';">' +
      '<span style="width:10px;height:10px;border-radius:50%;background:' + overallColor + ';flex-shrink:0;"></span>' +
      '<span style="font-weight:600;color:' + overallColor + ';font-size:0.9rem;">' + overallLabel + '</span>' +
      '<span style="color:var(--fg-muted);font-size:0.78rem;margin-left:auto;">' + (health.timestamp || '') + '</span></div>';
    
    health.checks.forEach(function(check) {
      var c = statusColors[check.status] || 'var(--fg-light)';
      var l = statusLabels[check.status] || check.status;
      html += '<div style="display:flex;align-items:flex-start;gap:10px;padding:10px 0;border-bottom:1px solid var(--border);">' +
        '<span style="width:8px;height:8px;border-radius:50%;background:' + c + ';flex-shrink:0;margin-top:4px;"></span>' +
        '<div style="flex:1;"><div style="display:flex;align-items:center;gap:6px;"><span style="font-weight:600;color:var(--fg-primary);font-size:0.85rem;">' + check.name + '</span><span style="font-size:0.7rem;color:' + c + ';font-weight:500;">[' + l + ']</span></div>' +
        '<div style="color:var(--fg-muted);font-size:0.78rem;margin-top:2px;">' + escapeHtml(check.detail || '') + '</div></div></div>';
    });
    
    html += '<div style="margin-top:12px;"><button class="btn btn-sm" onclick="runHealthCheck()" style="font-size:0.78rem;">重新检测</button></div>';
    panel.innerHTML = html;
  } catch(e) {
    panel.innerHTML = '<div class="empty-state"><p style="color:var(--danger);">健康检测失败: ' + escapeHtml(e.message || '网络错误') + '</p><button class="btn btn-sm" onclick="runHealthCheck()" style="margin-top:10px;">重新检测</button></div>';
  }
}

// ========== 新功能与教程 ==========
var _whatsNewState = {
  updates: [],
  seen: [],
  autoChecked: false,
  activeId: ''
};

function whatsNewById(id) {
  return _whatsNewState.updates.find(function(item) { return item.id === id; }) || null;
}

function whatsNewFormatDate(value) {
  var text = String(value || '');
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  return match ? match[1] + '年' + Number(match[2]) + '月' + Number(match[3]) + '日' : text;
}

function renderWhatsNewList(target, updates, seen) {
  if (!target) return;
  var seenSet = {};
  (seen || []).forEach(function(id) { seenSet[id] = true; });
  if (!updates || !updates.length) {
    target.innerHTML = '<p class="settings-help">还没有新功能记录。</p>';
    return;
  }
  target.innerHTML = '<div class="whats-new-history-list">' + updates.map(function(item) {
    var isUnread = !seenSet[item.id];
    return '<button type="button" class="whats-new-history-item" data-whats-new-id="' + escapeHtml(item.id) + '" onclick="openWhatsNew(this.dataset.whatsNewId)">' +
      '<span class="whats-new-history-copy"><span class="whats-new-history-title">' + escapeHtml(item.title) + '</span>' +
      '<span class="whats-new-history-summary">' + escapeHtml(item.summary || '') + '</span></span>' +
      '<span class="whats-new-history-meta"><span class="tnum">' + escapeHtml(whatsNewFormatDate(item.date)) + '</span>' +
      (isUnread ? '<span class="whats-new-unread">新</span>' : '') + '</span></button>';
  }).join('') + '</div>';
}

function loadWhatsNewHistory() {
  var target = document.getElementById('whatsNewHistory');
  if (!target) return;
  target.innerHTML = '<p class="settings-help">正在读取新功能…</p>';
  api('/api/whats-new').then(function(data) {
    if (!data) return;
    _whatsNewState.updates = Array.isArray(data.updates) ? data.updates : [];
    _whatsNewState.seen = Array.isArray(data.seen) ? data.seen : [];
    renderWhatsNewList(target, _whatsNewState.updates, _whatsNewState.seen);
  }).catch(function() {
    target.innerHTML = '<p class="settings-help">新功能记录暂时无法读取。' +
      '<button type="button" class="btn btn-sm" onclick="loadWhatsNewHistory()">重试</button></p>';
  });
}

function renderWhatsNewDemo(item) {
  var demo = document.getElementById('whatsNewDemo');
  if (!demo) return;
  demo.innerHTML = '';
  demo.hidden = true;
  if (!item || !item.demo) return;
  var template = document.querySelector('template[data-whats-new-demo="' + item.demo + '"]');
  if (!template && item.demo === 'email-verify') template = document.getElementById('whatsNewDemoEmailVerify');
  if (!template) return;
  var node = template.content.cloneNode(true);
  demo.appendChild(node);
  demo.hidden = false;
  startWhatsNewDemo(demo);
}

var _whatsNewDemoTimer = null;
function stopWhatsNewDemo() {
  if (_whatsNewDemoTimer) {
    clearInterval(_whatsNewDemoTimer);
    _whatsNewDemoTimer = null;
  }
}

function startWhatsNewDemo(container) {
  stopWhatsNewDemo();
  var demo = container && container.querySelector('.wn-demo');
  if (!demo) return;
  var captions = Array.prototype.slice.call(demo.querySelectorAll('.wn-demo-caption'));
  var phaseCount = captions.length || 1;
  var reduced = document.documentElement.classList.contains('motion-reduced') || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (reduced) demo.classList.add('is-reduced');
  var cursor = demo.querySelector('.wn-demo-cursor');
  var cursorTargets = [
    demo.querySelector('.wn-btn:not(.is-ghost)'),
    demo.querySelector('.wn-result'),
    demo.querySelector('.wn-copy'),
    demo.querySelector('.wn-btn.is-ghost')
  ];
  var phase = 0;
  var apply = function(next) {
    phase = next % phaseCount;
    demo.dataset.phase = String(phase);
    captions.forEach(function(caption) {
      caption.classList.toggle('is-current', Number(caption.dataset.phase) === phase);
    });
    if (!cursor || reduced) return;
    var target = cursorTargets[phase];
    if (!target) { cursor.style.opacity = '0'; return; }
    var cursorBox = cursor.offsetParent || demo;
    var boxRect = cursorBox.getBoundingClientRect();
    var targetRect = target.getBoundingClientRect();
    if (!boxRect.width || !targetRect.width) return;
    var x = targetRect.left - boxRect.left + Math.min(targetRect.width / 2, 26);
    var y = targetRect.top - boxRect.top + targetRect.height / 2 - 2;
    if (phase === 1) { x = targetRect.left - boxRect.left + 42; y = targetRect.top - boxRect.top + 52; }
    cursor.style.left = x + 'px';
    cursor.style.top = y + 'px';
    cursor.style.opacity = '1';
  };
  apply(reduced ? 1 : 0);
  if (reduced || demo.hidden) return;
  // 弹窗刚插入时可能还没完成布局，等一帧后再按实际位置放一次光标。
  setTimeout(function() {
    if (demo.isConnected) apply(phase);
  }, 360);
  _whatsNewDemoTimer = setInterval(function() {
    apply(phase + 1);
  }, 2200);
}

function renderWhatsNewModal(item) {
  if (!item) return;
  document.getElementById('whatsNewTitle').textContent = item.title || '新功能';
  document.getElementById('whatsNewDate').textContent = whatsNewFormatDate(item.date);
  document.getElementById('whatsNewSummary').textContent = item.summary || '';
  var demo = document.getElementById('whatsNewDemo');
  if (demo) renderWhatsNewDemo(item);
  var changes = Array.isArray(item.changes) ? item.changes : [];
  var steps = Array.isArray(item.steps) ? item.steps : [];
  var changesSection = document.getElementById('whatsNewChangesSection');
  var stepsSection = document.getElementById('whatsNewStepsSection');
  document.getElementById('whatsNewChanges').innerHTML = changes.map(function(line) {
    return '<li>' + escapeHtml(line) + '</li>';
  }).join('');
  document.getElementById('whatsNewSteps').innerHTML = steps.map(function(step) {
    return '<li>' + escapeHtml(step) + '</li>';
  }).join('');
  changesSection.hidden = !changes.length;
  stepsSection.hidden = !steps.length;
  var action = item.action && item.action.label && item.action.page ? item.action : null;
  var actionButton = document.getElementById('whatsNewActionButton');
  actionButton.hidden = !action;
  actionButton.textContent = action ? action.label : '';
  actionButton.dataset.page = action ? action.page : '';
}

function openWhatsNew(id) {
  var item = whatsNewById(id);
  if (!item) return;
  _whatsNewState.activeId = item.id;
  renderWhatsNewModal(item);
  openModal('whatsNewModal');
}

function pendingWhatsNewIds() {
  var seenSet = {};
  _whatsNewState.seen.forEach(function(id) { seenSet[id] = true; });
  return _whatsNewState.updates.filter(function(item) { return !seenSet[item.id]; }).map(function(item) { return item.id; });
}

function checkWhatsNew() {
  if (!currentUser || _whatsNewState.autoChecked) return;
  _whatsNewState.autoChecked = true;
  var appEl = document.getElementById('appLayout');
  if (!appEl || appEl.style.display === 'none') { _whatsNewState.autoChecked = false; return; }
  api('/api/whats-new').then(function(data) {
    if (!data || !currentUser) return;
    _whatsNewState.updates = Array.isArray(data.updates) ? data.updates : [];
    _whatsNewState.seen = Array.isArray(data.seen) ? data.seen : [];
    var unread = _whatsNewState.updates.find(function(item) {
      return _whatsNewState.seen.indexOf(item.id) < 0;
    });
    if (!unread) return;
    _whatsNewState.activeId = unread.id;
    renderWhatsNewModal(unread);
    openModal('whatsNewModal');
  }).catch(function() {
    // 网络失败时下次登录再检查，不把一次错误当成“没有新功能”。
    _whatsNewState.autoChecked = false;
  });
}

function markWhatsNewSeen(ids) {
  var targets = (ids || []).filter(function(id, index, list) { return list.indexOf(id) === index; });
  if (!targets.length) return;
  api('/api/whats-new/seen', {
    method: 'POST', skipGlobalSync: true, silentError: true,
    body: JSON.stringify({ ids: targets })
  }).then(function(data) {
    if (data && Array.isArray(data.seen)) _whatsNewState.seen = data.seen;
    else targets.forEach(function(id) { if (_whatsNewState.seen.indexOf(id) < 0) _whatsNewState.seen.push(id); });
    refreshWhatsNewHistory();
  }).catch(function() {
    targets.forEach(function(id) { if (_whatsNewState.seen.indexOf(id) < 0) _whatsNewState.seen.push(id); });
    refreshWhatsNewHistory();
  });
}

function refreshWhatsNewHistory() {
  var target = document.getElementById('whatsNewHistory');
  if (target && _whatsNewState.updates.length) renderWhatsNewList(target, _whatsNewState.updates, _whatsNewState.seen);
}

function closeWhatsNewModal() {
  var ids = pendingWhatsNewIds();
  stopWhatsNewDemo();
  closeModal('whatsNewModal', true);
  markWhatsNewSeen(ids);
}

function followWhatsNewAction() {
  var button = document.getElementById('whatsNewActionButton');
  var page = button && button.dataset.page ? button.dataset.page : '';
  if (!page) return;
  closeWhatsNewModal();
  switchPage(page);
}

// ========== MODAL HELPERS ==========
var _modalCleanStates = {};
var _pendingCustomerModalClose = '';
var _modalCloseTimers = {};
var _modalReturnFocus = {};
var _unguardedModals = ['unsavedChangesModal', 'smartFillPreviewModal'];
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
    return field.type !== 'hidden' && field.type !== 'button' && field.type !== 'submit' && !field.disabled &&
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
  return open[open.length - 1] || null;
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
    var subtitle = document.getElementById('unsavedChangesSubtitle');
    var title = document.querySelector('#' + id + ' .modal-header h3, #' + id + ' .cw-ident h1');
    if (subtitle) subtitle.textContent = (title ? '“' + title.textContent.trim() + '”中的' : '你刚才填写的') + '内容还没有保存。';
    var saveButton = document.getElementById('unsavedSaveButton');
    if (saveButton) saveButton.style.display = _modalSaveHandlers[id] ? '' : 'none';
    // Show the prompt through openModal so it is raised above the modal it
    // protects and receives focus; otherwise it is unreachable and the user is
    // trapped in the composer with no way back to 继续编辑 / 放弃修改.
    openModal('unsavedChangesModal');
    return false;
  }
  if (id === 'customerEditModal') {
    if (!_applyingPopState) closeCustomerRouteToList();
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
    // Closing the last dialog used to reload the whole page.  Now it only
    // becomes the quiet moment where a pending new build may refresh itself.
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
  overlay.addEventListener('click', function(e) {
    if (e.target !== this || this.id === 'unsavedChangesModal') return;
    if (this.id === 'whatsNewModal') closeWhatsNewModal();
    else closeModal(this.id);
  });
});
document.addEventListener('keydown', function(e) {
  if (e.key !== 'Escape') return;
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
  if (e.key !== 'Tab') return;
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
  if (action) action.innerHTML = '<button type="button" class="cw-link" onclick="' + section.run + '">' + section.action + '</button>';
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
  rememberCustomerSection(tabId);
  if (window.refreshDaylightRest) window.refreshDaylightRest();
}

// Forms never sit on the first screen. A text action opens one in place of the
// section's rows (with "← 返回"); the fields and their ids are unchanged.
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
  if (saved) setCwForm('cwProfileForm', false);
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
  var target = event.target;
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

async function loadCustomerSection(tabId) {
  var customer = _customerDetailCache;
  var customerId = customer && customer.id;
  if (!customerId || _customerSectionLoads[tabId]) return;
  if (tabId === 'editTabContacts' && Array.isArray(customer.contacts)) return;
  if (tabId === 'editTabFiles' && Array.isArray(customer.files)) return;
  if (tabId === 'editTabTasks' && Array.isArray(customer.tasks)) return;

  var scope = beginCustomerScope(customerId);
  _customerSectionLoads[tabId] = true;
  setCustomerSectionLoading(tabId, tabId === 'editTabContacts' ? '正在读取联系人…' : tabId === 'editTabFiles' ? '正在读取文件清单…' : '正在读取待办…');
  try {
    if (tabId === 'editTabContacts') {
      var contacts = await api('/api/customers/' + customerId + '/contacts');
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
      var files = await api('/api/customers/' + customerId + '/files');
      var filesCache = liveCustomerCache(scope);
      if (filesCache) {
        filesCache.files = (files && (files.files || files)) || [];
        filesCache.file_count = filesCache.files.length;
        renderCustomerFiles(filesCache.files);
        settleCustomerSection(tabId);
        renderCustomerRoomCounts();
      }
    } else if (tabId === 'editTabTasks') {
      var tasks = await api('/api/customers/' + customerId + '/tasks');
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
      setHtmlIfChanged(target, '<p class="cw-empty cw-error">这部分内容暂时无法加载。<button class="cw-link" type="button" onclick="loadCustomerSection(\'' + tabId + '\')">重新加载</button></p>', { silent: true });
      settleCustomerSection(tabId);
    }
  } finally {
    _customerSectionLoads[tabId] = false;
  }
}

// ========== AUTH ==========
function invitationTokenFromLocation() {
  var match = /^\/invite\/([^/]+)\/?$/.exec(window.location.pathname || '');
  return match ? decodeURIComponent(match[1]) : '';
}

// 启动时的会话探测：服务重启、Cloudflare 502/52x、网络瞬断都只是“暂时没答复”，
// 不能当成“你被登出了”，否则刷新一下就掉到账号界面。只有真正的答复才决定去留：
// 200（logged_in / logged_in:false）或明确的 401。
var _loginCheckInFlight = null;
var _loginRetryTimer = null;
var LOGIN_RETRY_DELAYS = [800, 1600];
var LOGIN_RETRY_INTERVAL = 5000;

function isLoginProbeRetryable(error) {
  if (!error) return false;
  if (isApiNetworkError(error) || error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  if (error.name === 'SyntaxError') return true;   // 代理返回的 HTML 错误页
  return isTransientApiStatus(error.status);
}

async function fetchSessionProbe() {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var timeout = setTimeout(function() { if (controller) controller.abort(); }, 8000);
  try {
    var response = await fetch('/api/auth/me', {
      credentials: 'include', cache: 'no-store', signal: controller ? controller.signal : undefined
    });
    if (response.status === 401) return { loggedOut: true };
    if (!response.ok) {
      var httpError = new Error('HTTP ' + response.status);
      httpError.status = response.status;
      throw httpError;
    }
    return { data: await response.json() };
  } finally {
    clearTimeout(timeout);
  }
}

function scheduleLoginReconnectRetry() {
  clearTimeout(_loginRetryTimer);
  _loginRetryTimer = setTimeout(function() {
    _loginRetryTimer = null;
    checkLogin();
  }, LOGIN_RETRY_INTERVAL);
}

// 服务还没回来：停在重连状态，给一个可点的「重试」，但不进账号界面，也不把
// #appLayout 藏掉。之后每次自动重试成功就原地进入用户原来打开的地址。
function stayDisconnectedWhileLogin() {
  var overlay = document.getElementById('loginOverlay');
  if (overlay) overlay.style.display = 'none';
  setConnectionStatus('offline', '服务暂时不可用，正在重连…', function() {
    clearTimeout(_loginRetryTimer);
    _loginRetryTimer = null;
    checkLogin();
  });
  scheduleLoginReconnectRetry();
}

// 服务确实答复了：把重连提示条（带着「重试」按钮的那个）收起来。它不会自己
// 超时消失，所以每条成功路径都必须走这里。
function leaveLoginReconnect() {
  clearTimeout(_loginRetryTimer);
  _loginRetryTimer = null;
  _networkFailureCount = 0;
  if (_connectionState === 'offline') setConnectionStatus('restored');
  else setConnectionStatus('online');
}

async function checkLogin() {
  var invitationToken = invitationTokenFromLocation();
  if (invitationToken) {
    showInvitationAcceptance(invitationToken);
    return;
  }
  if (_loginCheckInFlight) return _loginCheckInFlight;
  _loginCheckInFlight = (async function() {
    for (var attempt = 0; ; attempt++) {
      try {
        var probe = await fetchSessionProbe();
        // 拿到真正的答复就走人：重连提示条不能留在屏幕上。
        leaveLoginReconnect();
        if (probe.loggedOut) { showLogin(); return; }
        var data = probe.data || {};
        // An address that names a personal page is a request for that page, even on
        // the office LAN where visitors normally land on the shared weekly board.
        var bootRoute = appRouteFromLocation();
        var wantsPersonalPage = !!bootRoute.page && bootRoute.page !== 'overview';
        if (data.logged_in && data.user && wantsPersonalPage) {
          _sessionExpiryHandled = false;
          _loginReturnUrl = '';
          currentUser = data.user;
          showApp();
          return;
        }
        if (data.weekly_viewer || data.internal_viewer) {
          _sessionExpiryHandled = false;
          _loginReturnUrl = '';
          enterOverview();
          return;
        }
        if (data.logged_in && data.user) {
          _sessionExpiryHandled = false;
          _loginReturnUrl = '';
          currentUser = data.user;
          showApp();
          return;
        }
        // 服务答复“没有登录”：这是正常的未登录，不是故障。
        showLogin();
        return;
      } catch (error) {
        // 只有“暂时不可用”才重试；别把正常的未登录答复也拖进重试。
        if (!isLoginProbeRetryable(error)) { showLogin(); return; }
        var overlay = document.getElementById('loginOverlay');
        if (overlay) overlay.style.display = 'none';
        if (attempt < LOGIN_RETRY_DELAYS.length) {
          setConnectionStatus('offline', '正在重连…');
          await waitForApiRetry(LOGIN_RETRY_DELAYS[attempt]);
          continue;
        }
        stayDisconnectedWhileLogin();
        return;
      }
    }
  })();
  try { await _loginCheckInFlight; } finally { _loginCheckInFlight = null; }
}

async function showInvitationAcceptance(token) {
  var overlay = document.getElementById('invitationOverlay');
  var form = document.getElementById('invitationForm');
  var desc = document.getElementById('invitationDesc');
  var errorEl = document.getElementById('invitationError');
  var loginOverlay = document.getElementById('loginOverlay');
  if (loginOverlay) loginOverlay.style.display = 'none';
  if (overlay) { overlay.hidden = false; overlay.style.display = 'flex'; }
  if (form) form.hidden = true;
  if (errorEl) errorEl.textContent = '';
  if (desc) desc.textContent = '正在验证邀请链接…';
  try {
    var response = await fetch('/api/invitations/' + encodeURIComponent(token), {cache: 'no-store'});
    var data = await response.json();
    if (!response.ok || !data.valid) throw new Error((data && data.error) || '邀请链接无效');
    if (desc) desc.textContent = '请设置姓名与密码。';
    if (form) {
      form.hidden = false;
      form.dataset.token = token;
      var nameInput = document.getElementById('invitationName');
      if (nameInput) nameInput.focus();
    }
  } catch (error) {
    if (desc) desc.textContent = '这个邀请链接无法使用';
    if (errorEl) errorEl.textContent = error.message || '邀请链接无效、已过期或已被使用';
  }
}

function returnToStandardLogin() {
  // An invite can be opened accidentally in an already-used browser.  It must
  // never become a dead end for an existing member or administrator.
  window.history.replaceState({}, '', '/');
  var overlay = document.getElementById('invitationOverlay');
  if (overlay) { overlay.hidden = true; overlay.style.display = 'none'; }
  checkLogin();
}

document.getElementById('invitationForm').addEventListener('submit', async function(event) {
  event.preventDefault();
  var form = event.currentTarget;
  var errorEl = document.getElementById('invitationError');
  var name = document.getElementById('invitationName').value.trim();
  var password = document.getElementById('invitationPassword').value;
  var passwordConfirm = document.getElementById('invitationPasswordConfirm').value;
  if (password !== passwordConfirm) {
    if (errorEl) errorEl.textContent = '两次输入的密码不一致';
    return;
  }
  if (!/^\d{6}$/.test(password)) {
    if (errorEl) errorEl.textContent = '请输入 6 位数字密码';
    return;
  }
  try {
    var data = await api('/api/invitations/' + encodeURIComponent(form.dataset.token || '') + '/accept', {
      method: 'POST', body: JSON.stringify({name: name, password: password})
    });
    if (!data || !data.success) throw new Error('账号创建失败');
    currentUser = data.user;
    window.history.replaceState({}, '', '/');
    document.getElementById('invitationOverlay').style.display = 'none';
    showApp();
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || '暂时无法创建账号，请稍后重试';
  }
});

function switchCustomerCompose(mode) {
  var composer = document.getElementById('followCompose');
  if (!composer) return;
  composer.querySelectorAll('[data-compose-mode]').forEach(function(button) {
    var active = button.dataset.composeMode === mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  composer.querySelectorAll('[data-compose-panel]').forEach(function(panel) {
    panel.hidden = panel.dataset.composePanel !== mode;
  });
}

/* ========== ENTRY SURFACE (account selection) ==========
   The accounts are the page. Choosing one grows that account's colour block
   into the workspace; when a visit code is required the gate waits inside the
   block instead of on a separate card. Nothing here decides identity or
   permissions - it only drives the real /api/auth flow. */
var _entryLaunch = { field: null, entered: false, busy: false, users: [], requiresPin: false };
var _entryResizeTimer = null;

function entryOverlayEl() { return document.getElementById('loginOverlay'); }
function entryShellEl() { return document.getElementById('loginUsers'); }
function entryFieldEls() { return Array.prototype.slice.call(document.querySelectorAll('#loginOverlay .entry-field')); }

function entryCanHover() {
  return !window.matchMedia || window.matchMedia('(hover: hover)').matches;
}

// Only a real colour may reach the field's custom property; anything unexpected
// falls back to the neutral tone instead of leaving the field unstyled.
function entryTone(color) {
  var text = String(color || '').trim();
  if (/^#(?:[0-9a-fA-F]{3,8})$/.test(text)) return text;
  if (/^rgba?\([0-9.,\s%]+\)$/.test(text)) return text;
  return '#d9d0c3';
}

function entrySetActive(target) {
  entryFieldEls().forEach(function(field) {
    var active = field === target;
    field.classList.toggle('is-active', active);
    field.classList.toggle('is-dimmed', !!target && !active);
    field.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function entryUserFields() {
  return entryFieldEls().filter(function(field) {
    return field.hasAttribute('data-user-id') && field.style.display !== 'none';
  });
}

// Keep the account names the loudest thing on the page for any account count.
// The widest field (the hovered one) sets the available width; a name that still
// would not fit is shrunk individually rather than clipped.
function entryFitNames() {
  var overlay = entryOverlayEl();
  var shell = entryShellEl();
  if (!overlay || !shell) return;
  // Only fields the user can actually see set the proportions; the weekly board
  // is removed on non-office clients and must not reserve a column.
  var fields = entryFieldEls().filter(function(field) { return field.style.display !== 'none'; });
  if (!fields.length) return;
  var stacked = window.innerWidth <= 760;
  var count = fields.length;
  var shellW = overlay.clientWidth || window.innerWidth;
  var shellH = overlay.clientHeight || window.innerHeight;
  var gutter = Math.min(35.2, Math.max(19.2, shellW * 0.024));
  var maxSize = stacked ? 48 : 73.6;
  var minSize = stacked ? 22 : 26;
  var activeW = shellW * 2.4 / (count - 1 + 2.4);
  var size = stacked
    ? Math.min(maxSize, Math.max(minSize, (shellH / count) * 0.4))
    : Math.min(maxSize, Math.max(minSize, activeW * 0.135));
  overlay.style.setProperty('--entry-name', size.toFixed(1) + 'px');
  var available = (stacked ? shellW : activeW) - 2 * gutter;
  fields.forEach(function(field) {
    var name = field.querySelector('.entry-name');
    if (!name) return;
    name.style.fontSize = '';
  });
  if (available > 60) {
    fields.forEach(function(field) {
      var name = field.querySelector('.entry-name');
      if (!name) return;
      var width = name.getBoundingClientRect().width;
      if (width > available) {
        name.style.fontSize = Math.max(minSize, size * available / width * 0.97).toFixed(1) + 'px';
      }
    });
  }
}

function entryBindFields() {
  entryFieldEls().forEach(function(field) {
    field.addEventListener('mouseenter', function() {
      if (_entryLaunch.entered || _entryLaunch.busy) return;
      if (!entryCanHover()) return;
      entrySetActive(field);
    });
    field.addEventListener('focus', function() {
      if (_entryLaunch.entered || _entryLaunch.busy) return;
      entrySetActive(field);
    });
    if (field.hasAttribute('data-user-id')) {
      field.addEventListener('click', function() { entryOpen(field, null); });
    } else if (field.hasAttribute('data-login-overview')) {
      // The shared weekly board gets the same expand transition; it is still a
      // different destination, so its click commits to the overview page.
      field.addEventListener('click', function() { entryOpen(field, enterOverview); });
    }
  });
  var shell = entryShellEl();
  if (shell && shell.dataset.entryBound !== '1') {
    shell.dataset.entryBound = '1';
    shell.addEventListener('mouseleave', function() {
      if (_entryLaunch.entered || _entryLaunch.busy) return;
      if (!entryCanHover()) return;
      entrySetActive(null);
    });
  }
  // The gate is the only place with an exit, so the back control is bound once
  // and simply does nothing while no account has been chosen.
  var back = document.getElementById('entryLaunchBack');
  if (back && back.dataset.entryBound !== '1') {
    back.dataset.entryBound = '1';
    back.addEventListener('click', function() { entryClose(); });
  }
}

function entryReset() {
  var overlay = entryOverlayEl();
  if (overlay) overlay.classList.remove('is-launching');
  var launch = document.getElementById('entryLaunch');
  if (launch) {
    launch.classList.remove('is-active', 'is-grown', 'is-gated');
    launch.style.transition = 'none';
    launch.style.left = '';
    launch.style.top = '';
    launch.style.width = '';
    launch.style.height = '';
    launch.style.removeProperty('--tone');
    launch.style.removeProperty('--entry-name');
    launch.setAttribute('aria-hidden', 'true');
    // Finish the style reset before transitions are allowed back on.
    void launch.offsetWidth;
    launch.style.transition = '';
  }
  var nameEl = document.getElementById('entryLaunchName');
  if (nameEl) { nameEl.textContent = ''; nameEl.style.fontSize = ''; }
  var back = document.getElementById('entryLaunchBack');
  if (back) back.blur();
  entryFieldEls().forEach(function(field) {
    field.classList.remove('is-hidden', 'is-active', 'is-dimmed');
    field.removeAttribute('aria-pressed');
  });
  var gate = document.getElementById('loginPinForm');
  if (gate) gate.hidden = true;
  _entryLaunch.field = null;
  _entryLaunch.entered = false;
  _entryLaunch.busy = false;
}

// The clicked field itself becomes the page: the veil starts as that field and
// grows to full bleed while the name stays anchored to the same corner. `commit`
// is what the click means (log in, or open the shared board); it runs once the
// block has finished growing so the transition is never cut short.
function entryOpen(field, commit) {
  if (!field || _entryLaunch.entered || _entryLaunch.busy) return;
  var userId = field.getAttribute('data-user-id');
  var user = null;
  _entryLaunch.users.forEach(function(candidate) {
    if (String(candidate.id) === String(userId)) user = candidate;
  });
  if (!user && typeof commit !== 'function') return;
  var launch = document.getElementById('entryLaunch');
  var launchName = document.getElementById('entryLaunchName');
  if (!launch || !launchName) return;
  var rect = field.getBoundingClientRect();
  var nameEl = field.querySelector('.entry-name');
  _entryLaunch.field = field;
  _entryLaunch.entered = true;
  _entryLaunch.busy = true;
  entrySetActive(field);
  var overlay = entryOverlayEl();
  if (overlay) overlay.classList.add('is-launching');
  launch.style.setProperty('--tone', getComputedStyle(field).backgroundColor);
  if (nameEl) launch.style.setProperty('--entry-name', getComputedStyle(nameEl).fontSize);
  launchName.textContent = nameEl ? nameEl.textContent : (user.name || user.label || user.id);
  launch.setAttribute('aria-hidden', 'false');
  launch.style.transition = 'none';
  launch.style.left = rect.left + 'px';
  launch.style.top = rect.top + 'px';
  launch.style.width = rect.width + 'px';
  launch.style.height = rect.height + 'px';
  void launch.offsetWidth;
  launch.style.transition = '';
  launch.classList.add('is-active');
  // The fields are deliberately left visible: the launch block (z-index 2) grows
  // on top of them, so the paper background never flashes through at the edges.
  window.requestAnimationFrame(function() {
    window.requestAnimationFrame(function() { launch.classList.add('is-grown'); });
  });
  _entryLaunch.busy = false;
  var requiresPin = _entryLaunch.requiresPin;
  window.setTimeout(function() {
    if (!_entryLaunch.entered) return;
    if (typeof commit === 'function') { commit(); return; }
    // Outside production only built-in accounts skip the gate; an invited
    // member still signs in with the password they chose.
    if (requiresPin || user.password_login) {
      // The gate lives inside the grown block; the quiet back control only has a
      // job to do while that gate is open.
      launch.classList.add('is-gated');
      selectLoginUser(user, true);
    } else {
      loginUser(user.id, '');
    }
  }, 620);
}

function entryClose() {
  if (!_entryLaunch.entered || _entryLaunch.busy) return;
  var launch = document.getElementById('entryLaunch');
  var field = _entryLaunch.field;
  if (!launch || !field) { entryReset(); entrySetActive(null); return; }
  var rect = field.getBoundingClientRect();
  _entryLaunch.busy = true;
  var gate = document.getElementById('loginPinForm');
  if (gate) gate.hidden = true;
  window._selectedLoginUser = null;
  var errorEl = document.getElementById('loginError');
  if (errorEl) errorEl.textContent = '';
  launch.style.transition = 'none';
  launch.style.left = rect.left + 'px';
  launch.style.top = rect.top + 'px';
  launch.style.width = rect.width + 'px';
  launch.style.height = rect.height + 'px';
  void launch.offsetWidth;
  launch.style.transition = '';
  launch.classList.remove('is-grown', 'is-gated');
  window.setTimeout(function() {
    entryFieldEls().forEach(function(item) { item.classList.remove('is-hidden'); });
  }, 320);
  window.setTimeout(function() {
    entryReset();
    if (field) field.focus({ preventScroll: true });
    entrySetActive(null);
  }, 940);
}

// Other-device address. Quiet by default, stronger on hover, copied on click.
// The endpoint returns enabled:false in production, so the chip stays away there.
function entryLoadLan() {
  var chip = document.getElementById('loginNetwork');
  if (!chip) return;
  chip.hidden = true;
  chip.classList.remove('is-copied');
  chip.textContent = '';
  chip.removeAttribute('data-address');
  fetch('/api/network/lan', { cache: 'no-store' }).then(function(r) {
    if (!r.ok) throw new Error('no lan hint');
    return r.json();
  }).then(function(data) {
    if (!data || !data.enabled || !data.local_ip) return;
    var address = data.local_ip + ':' + (data.port || window.location.port || '8080');
    var arrow = document.createElement('span');
    arrow.className = 'entry-lan-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    var text = document.createElement('span');
    text.className = 'entry-lan-text';
    text.textContent = address;
    chip.appendChild(arrow);
    chip.appendChild(text);
    chip.dataset.address = address;
    chip.setAttribute('aria-label', '复制其他设备访问地址 ' + address);
    chip.hidden = false;
  }).catch(function() { chip.hidden = true; });
}

function entryCopyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(function() { return true; })
      .catch(function() { return entryCopyTextFallback(text); });
  }
  return Promise.resolve(entryCopyTextFallback(text));
}

// execCommand is the only option on the plain http:// LAN address, where the
// async clipboard API is unavailable outside a secure context.
function entryCopyTextFallback(text) {
  try {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var copied = document.execCommand('copy');
    document.body.removeChild(area);
    return copied;
  } catch (error) {
    return false;
  }
}

function entryBindLan() {
  var chip = document.getElementById('loginNetwork');
  if (!chip || chip.dataset.entryBound === '1') return;
  chip.dataset.entryBound = '1';
  chip.addEventListener('click', function() {
    var address = chip.dataset.address;
    if (!address) return;
    entryCopyText(address).then(function(copied) {
      if (!copied) return;
      chip.classList.add('is-copied');
      var text = chip.querySelector('.entry-lan-text');
      if (text) text.textContent = '已复制';
      window.setTimeout(function() {
        chip.classList.remove('is-copied');
        var current = chip.querySelector('.entry-lan-text');
        if (current) current.textContent = address;
      }, 1200);
    });
  });
}

document.addEventListener('keydown', function(event) {
  var overlay = entryOverlayEl();
  if (!overlay || overlay.style.display === 'none') return;
  if (event.key === 'Escape') {
    if (_entryLaunch.entered) { event.preventDefault(); entryClose(); }
    return;
  }
  if (_entryLaunch.entered) return;
  var candidates = entryUserFields();
  if (!candidates.length) return;
  var current = candidates.indexOf(document.activeElement);
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault();
    candidates[current < 0 ? 0 : (current + 1) % candidates.length].focus();
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    event.preventDefault();
    candidates[current < 0 ? candidates.length - 1 : (current - 1 + candidates.length) % candidates.length].focus();
  } else if (/^[1-9]$/.test(event.key)) {
    var target = candidates[Number(event.key) - 1];
    if (target) { event.preventDefault(); entryOpen(target); }
  }
});

window.addEventListener('resize', function() {
  if (_entryResizeTimer) window.clearTimeout(_entryResizeTimer);
  _entryResizeTimer = window.setTimeout(function() {
    var overlay = entryOverlayEl();
    if (overlay && overlay.style.display !== 'none') entryFitNames();
  }, 140);
});

// 下面这些状态都属于“当前登录身份”。身份结束（退出、切换账号、401）的那一刻必须
// 全部丢弃，否则下一位使用者会在缓存期内读到上一位的客户、时间线和私密备注，
// 旧身份还在途的请求也可能写进新会话。新增任何按用户分域的缓存都要加到这里。
function resetUserScopedState() {
  stopWhatsNewDemo();
  _whatsNewState.updates = [];
  _whatsNewState.seen = [];
  _whatsNewState.autoChecked = false;
  _whatsNewState.activeId = '';
  _customerScopeGeneration++;
  if (_customerDetailController) {
    try { _customerDetailController.abort(); } catch (ignore) {}
  }
  _customerDetailController = null;
  _customerDetailLoadToken++;
  _customerDetailLoadingId = null;
  _customerDetailCache = null;
  _customerWorkspaceCache = {};
  _customerWorkspaceReturn = null;
  _customerSectionLoads = {};
  _customerTimelinePage = 1;
  _customerTimelinePerPage = 3;
  _customerTimelineLoading = false;
  _editingContactId = null;
  _editingContactOriginal = null;
  _customerSearchResultById = {};
  _customerPickerRegistry = {};
  _globalSearchResults = [];
  _globalSearchTotal = 0;
  _globalSearchActiveIndex = 0;
  _searchRecentRowsCache = {};
  hideGlobalSearchPreview();
  _customerLoadToken++;
  _followTimelineCache = {};
  _followCache = {};
  _pendingMutations = {};
  _inboxReplyAnalysis = null;
  _inboxReplyRawContent = '';
  _inboxReplyAnalysisToken++;
  _inboxLoadToken++;
  _inboxQuestionsContractLoaded = false;
  inboxItems = [];
  inboxQuestions = [];
  inboxState.questions = [];
  inboxState.counts = {};
  inboxState.expandedQuestionId = '';
  inboxState.draftResponses = {};
  inboxState.pendingQuestionId = '';
  inboxState.uploadStates = {};
  inboxState.analysisStates = {};
  inboxState.inlineErrors = {};
  inboxState.responseAttempts = {};
  inboxState.contactEmailSaveAttempts = {};
  inboxState.contactEmailSaveResults = {};
  inboxState.contactEmailSavePendingId = '';
  inboxState.selaRuns = [];
  inboxState.tray = [];
  inboxState.questionIndex = null;
  inboxState.loadError = '';
  dialogueThreads = [];
  dialogueCounts = { awaiting_human: 0, awaiting_sela: 0, open: 0 };
  dialogueSelectedId = null;
  dialogueThread = null;
  dialogueListError = null;
  dialogueThreadError = null;
  dialogueDraft = '';
  dialogueAttachments = [];
  dialogueConflictNote = null;
  dialogueMobileView = 'list';
  dialogueListToken++;
  dialogueThreadToken++;
  if (dialogueSearchTimer) { clearTimeout(dialogueSearchTimer); dialogueSearchTimer = null; }
  dialogueDrafts = {};
  dialogueSearchQuery = '';
  dialogueFilter = 'all';
  dialogueNextCursor = null;
  dialogueLoadingMore = false;
  dialogueSeen = null;
  dialogueReadMap = null;
  dialogueReadScope = null;
  stopDialogueWorkbuddyPoll();
  dialogueWorkbuddyLoginToken++;
  dialogueWorkbuddyStatusToken++;
  dialogueWorkbuddyStatus = null;
  dialogueWorkbuddyStatusUser = '';
  dialogueWorkbuddyStatusLoading = false;
  dialogueWorkbuddyStatusError = null;
  dialogueWorkbuddyLogin = { realm: '', url: '', state: '', busy: false, error: '' };
  dialogueWorkbuddyPollStarted = 0;
  var searchInput = document.getElementById('dialogueSearchInput');
  if (searchInput) searchInput.value = '';
  var searchClear = document.getElementById('dialogueSearchClear');
  if (searchClear) searchClear.hidden = true;
  try { syncDialogueFilterButtons(); } catch (ignore) {}
  syncDialogueNotifyButton();
  dashboardReminders = [];
  todayScheduleData = {};
  calendarData = {};
  _todayFactsToken++;
  _todayFactsCache = {};
  _tideWindowsCache = {};
  _tideActiveReminders = [];
  _tideUpcomingCache = [];
  _batchCompleteTargets = [];
  selectedCustomers.clear();
  selectedNewPool.clear();
  selectedTodayCustomers.clear();
  customerFilters = {};
  _pageDataLoadedAt = 0;
  if (LD.ready) {
    // 账页行与行缓存带着上一身份的客户；清空后下一次进入只会显示“正在读取”。
    LD.token++;
    LD.refreshing = false;
    LD.total = 0;
    LD.counts = null;
    LD.segments = [];
    LD.rows = {};
    LD.blocks = {};
    LD.query = '';
    try { ledgerShowState('loading'); } catch (ignore) {}
  }
}

// 退出登录 / 切换账号 / 换成别人登录：关掉上一个身份的弹窗，别把资料留在屏幕上。
// 应用内确认框先按“取消”结算，否则它的 Promise 一直挂着，调用方停在那里。
function closeOverlaysForLogin() {
  var appDialog = document.getElementById('appDialogModal');
  if (appDialog && appDialog.classList.contains('show')) dismissAppDialog();
  Array.prototype.forEach.call(document.querySelectorAll('.modal-overlay.show'), function(modal) {
    closeModal(modal.id, true);
  });
}

function showLogin() {
  // 上一个身份打开的弹窗先关掉：账号界面才点得到，也不会把上一个身份的客户资料
  // 留在屏幕上（共享周报这类未登录页面也能看到）。未保存的输入会随之丢弃——保留
  // 弹窗会让它继续压住账号界面，代价更大。
  closeOverlaysForLogin();
  // 兜底：关掉最后一个弹窗后 inert 已经清空，这里再确保账号界面本身可点。
  var loginOverlayEl = document.getElementById('loginOverlay');
  if (loginOverlayEl) loginOverlayEl.removeAttribute('inert');
  // Account-specific preferences must not affect the shared weekly overview
  // available from the account-selection screen.
  var loginViewToken = ++_loginViewToken;
  if (_loginUsersController) _loginUsersController.abort();
  _loginUsersController = typeof AbortController === 'function' ? new AbortController() : null;
  resetUserScopedState();
  currentUser = null;
  // 服务刚刚答复过，重连提示条可以收起了。
  clearTimeout(_loginRetryTimer);
  _loginRetryTimer = null;
  setConnectionStatus('online');
  resetActionStatus();
  var invitationOverlay = document.getElementById('invitationOverlay');
  if (invitationOverlay) { invitationOverlay.hidden = true; invitationOverlay.style.display = 'none'; }
  stopInboxAutoRefresh();
  userPreferences = null;
  document.getElementById('loginOverlay').style.display = 'flex';
  document.getElementById('appLayout').style.display = 'none';
  // The workspace can send the user back here (switch account), so the expand
  // transition from the previous visit has to be unwound before re-rendering.
  entryReset();
  var container = document.getElementById('loginUsers');
  container.innerHTML = '';
  var pinInput = document.getElementById('loginPin');
  var pinForm = document.getElementById('loginPinForm');
  var errorEl = document.getElementById('loginError');
  window._selectedLoginUser = null;
  if (pinInput) pinInput.value = '';
  if (pinForm) pinForm.hidden = true;
  if (pinForm) delete pinForm.dataset.mode;
  var pinLabel = document.getElementById('loginPinLabel');
  var pinSubmit = document.getElementById('loginPinSubmit');
  if (pinLabel) pinLabel.textContent = '个人访问码';
  if (pinSubmit) pinSubmit.textContent = '进入';
  if (errorEl) errorEl.textContent = '';
  
  // Other-device address (local/LAN only; the API reports enabled:false in production).
  entryBindLan();
  entryLoadLan();
  
  fetch('/api/auth/users', {
    credentials: 'include',
    cache: 'no-store',
    signal: _loginUsersController ? _loginUsersController.signal : undefined
  }).then(function(r) {
    if (!r.ok) throw new Error('无法读取账号列表');
    return r.json();
  }).then(function(data) {
    // Several expired requests can arrive together. Only the latest account
    // screen is allowed to render, otherwise delayed responses append duplicate
    // weekly-report and account cards after the user has already navigated away.
    if (loginViewToken !== _loginViewToken || document.getElementById('loginOverlay').style.display === 'none') return;
    var requiresPin = Boolean(data.requires_pin);
    var users = Array.isArray(data.users) ? data.users.slice() : [];
    users.sort(function(a, b) { return a.name.localeCompare(b.name); });
    _entryLaunch.users = users;
    _entryLaunch.requiresPin = requiresPin;
    // The weekly board stays first, exactly as before. It is hidden further down
    // unless this client is an internal viewer.
    var entries = [{ overview: true }].concat(users);
    container.innerHTML = entries.map(function(item) {
      if (item.overview) {
        return '<button type="button" class="entry-field" data-login-overview="true">' +
          '<span class="entry-spine" aria-hidden="true">本周工作</span>' +
          '<span class="entry-body"><span class="entry-rule"></span><span class="entry-name">本周工作</span></span>' +
        '</button>';
      }
      var label = escapeHtml(item.name);
      return '<button type="button" class="entry-field" data-user-id="' + escapeHtml(item.id) + '">' +
        '<span class="entry-spine" aria-hidden="true">' + label + '</span>' +
        '<span class="entry-body"><span class="entry-rule"></span><span class="entry-name">' + label + '</span></span>' +
      '</button>';
    }).join('');
    entryFieldEls().forEach(function(field, index) {
      field.style.setProperty('--entry-d', (index * 0.07).toFixed(2) + 's');
      var match = null;
      users.forEach(function(candidate) {
        if (String(candidate.id) === String(field.getAttribute('data-user-id'))) match = candidate;
      });
      // The field tone is the account's own colour, so the page never hardcodes
      // a colour per name. entryTone keeps a malformed value out of the style.
      if (match) field.style.setProperty('--tone', entryTone(match.color));
    });
    entryBindFields();
    entryFitNames();
    // The shared weekly board is a LAN-only read-only entry. Hide its button
    // when this client is not an internal viewer, so it cannot fail with a
    // misleading login-expired message from outside the office network.
    fetch('/api/auth/me', { credentials: 'include', cache: 'no-store' }).then(function(r) {
      return r.ok ? r.json() : null;
    }).then(function(me) {
      if (loginViewToken !== _loginViewToken || document.getElementById('loginOverlay').style.display === 'none') return;
      if (!me || !me.internal_viewer) {
        var overviewButton = container.querySelector('[data-login-overview]');
        if (overviewButton) {
          overviewButton.style.display = 'none';
          // The remaining accounts now own the full width, so their names are
          // re-fitted instead of keeping the size computed for one field more.
          entryFitNames();
        }
      }
    }).catch(function() {});
  }).catch(function(error) {
    if (error && error.name === 'AbortError') return;
    if (loginViewToken !== _loginViewToken) return;
    if (errorEl) errorEl.textContent = '账号列表暂时无法加载，请刷新后重试';
  });
}

function selectLoginUser(user, requiresPin) {
  if (!requiresPin) {
    loginUser(user.id, '');
    return;
  }
  window._selectedLoginUser = user;
  document.querySelectorAll('#loginOverlay .entry-field').forEach(function(button) {
    button.classList.toggle('is-selected', button.dataset.userId === user.id);
  });
  var form = document.getElementById('loginPinForm');
  var pinInput = document.getElementById('loginPin');
  var errorEl = document.getElementById('loginError');
  var pinLabel = document.getElementById('loginPinLabel');
  var submit = document.getElementById('loginPinSubmit');
  var isSetup = Boolean(user.pin_setup_required);
  var isPassword = Boolean(user.password_login);
  if (form) form.hidden = false;
  if (form) form.dataset.mode = isSetup ? 'setup' : (isPassword ? 'password' : 'login');
  if (pinLabel) pinLabel.textContent = isSetup ? '创建 6 位个人访问码' : (isPassword ? '密码' : '个人访问码');
  if (submit) submit.textContent = isSetup ? '创建并进入' : '进入';
  if (pinInput) pinInput.placeholder = isSetup ? '设置你的 6 位数字' : (isPassword ? '输入密码' : '输入 6 位数字');
  if (pinInput) { pinInput.value = ''; pinInput.focus(); }
  if (errorEl) errorEl.textContent = '';
}

async function loginUser(userId, pin) {
  var errorEl = document.getElementById('loginError');
  try {
    var data = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ user: userId, pin: pin || '', password: pin || '' }) });
    if (data && data.success) {
      _sessionExpiryHandled = false;
      currentUser = data.user;
      // 被动失效前停在哪一页，登录后回到哪一页；没有记录时按原规则回今天。
      restoreLoginReturnUrl();
      showApp();
    }
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || '无法登录，请稍后重试';
  }
}

async function setupUserPin(userId, pin) {
  var errorEl = document.getElementById('loginError');
  try {
    var data = await api('/api/auth/setup-pin', { method: 'POST', body: JSON.stringify({ user: userId, pin: pin }) });
    if (data && data.success) {
      _sessionExpiryHandled = false;
      currentUser = data.user;
      restoreLoginReturnUrl();
      showApp();
    }
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || '暂时无法创建访问码，请稍后重试';
    if (error && error.pin_setup_required === false) showLogin();
  }
}

document.getElementById('loginPinForm').addEventListener('submit', function(event) {
  event.preventDefault();
  var selected = window._selectedLoginUser;
  var pin = document.getElementById('loginPin').value.trim();
  var errorEl = document.getElementById('loginError');
  if (!selected) return;
  var passwordMode = form && form.dataset.mode === 'password';
  if ((!passwordMode && !/^\d{6}$/.test(pin)) || (passwordMode && pin.length < 1)) {
    if (errorEl) errorEl.textContent = '请输入 6 位数字访问码';
    return;
  }
  var form = document.getElementById('loginPinForm');
  if (form && form.dataset.mode === 'setup') setupUserPin(selected.id, pin);
  else loginUser(selected.id, pin);
});

function enterOverview() {
  _loginViewToken++;
  if (_loginUsersController) _loginUsersController.abort();
  document.getElementById('loginOverlay').style.display = 'none';
  document.getElementById('appLayout').style.display = 'flex';
  // 显示总览导航，隐藏个人导航
  var p = document.querySelector('.nav-personal');
  var o = document.querySelector('.nav-overview');
  if(p) p.style.display = 'none';
  if(o) o.style.display = '';
  // Personal tools need a signed-in account; without one they only bounce to login.
  document.querySelectorAll('.room-personal-tool').forEach(function(button) { button.hidden = true; });
  currentUser = null;
  userPreferences = null;
  _loginFromOverviewBoard = true;
  updateSidebarIdentity();
  applyRouteQuery(appRouteFromLocation());
  switchPage('overview', { fromRoute: true, restoreScroll: true });
  // `/share/weekly` 经 `/?weekly=1` 进来时保留这个参数，只把路径换成本周工作。
  if (window.location.pathname === '/') {
    replaceAppRoute('/weekly' + window.location.search + window.location.hash);
  }
}

async function showApp() {
  _loginViewToken++;
  if (_loginUsersController) _loginUsersController.abort();
  // 进入新身份时不继承上一身份的任何缓存。
  resetUserScopedState();
  document.getElementById('loginOverlay').style.display = 'none';
  document.getElementById('appLayout').style.display = 'flex';
  // 显示个人导航，隐藏总览导航
  var p = document.querySelector('.nav-personal');
  var o = document.querySelector('.nav-overview');
  if(p) p.style.display = '';
  if(o) o.style.display = 'none';
  document.querySelectorAll('.room-personal-tool').forEach(function(button) { button.hidden = false; });
  updateSidebarIdentity();
  // 先显示地址指向的页面，让手机用户可以立即开始工作；偏好设置在后台补齐。
  var now = new Date();
  calendarYear = now.getFullYear();
  calendarMonth = now.getMonth();
  var initialRoute = appRouteFromLocation();
  var fromOverviewBoard = _loginFromOverviewBoard && initialRoute.page === 'overview';
  _loginFromOverviewBoard = false;
  if (fromOverviewBoard) {
    initialRoute = { page: 'dashboard', customerId: 0, search: window.location.search || '' };
  }
  var explicitRoute = window.location.pathname !== '/' && !fromOverviewBoard;
  applyRouteQuery(initialRoute);
  document.getElementById('dashDate').textContent = formatChineseToday(now);
  switchPage(initialRoute.page || 'dashboard', { fromRoute: true, restoreScroll: true });
  if (!explicitRoute) {
    // `/` 打开今天，然后把地址换成今天，不额外跳转。
    replaceAppRoute((initialRoute.page === 'overview' ? '/weekly' : '/today') + window.location.search + window.location.hash);
  }
  if (initialRoute.customerRef) {
    setTimeout(function() { openCustomerAddress(initialRoute.customerRef, { fromRoute: true }); }, 0);
  }
  showGmailOAuthNotice();
  loadUserPreferences().then(function(preferences) {
    if (!explicitRoute && preferences && preferences.default_page && preferences.default_page !== 'dashboard' && currentPage === 'dashboard') switchPage(preferences.default_page);
  }).catch(function(error) { console.warn('偏好设置稍后重试', error); });
  refreshInboxBadge();
  startInboxAutoRefresh();
  refreshDialogueBadge();
  checkWhatsNew();
}

// ========== OVERVIEW（全新设计：周报为主体 + 可展开客户表）==========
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
    '<button type="button" class="wk-record-more" hidden onclick="toggleWeeklyRecord(this)">展开</button>' +
    (r.next_step ? '<p class="wk-record-next"><span>下一步</span>' + renderRichText(weeklyDisplayText(r.next_step)) + '</p>' : '') + '</article>';
}

function toggleWeeklyRecord(button) {
  var text = button.parentNode.querySelector('.wk-record-text');
  var open = text.classList.toggle('is-open');
  button.textContent = open ? '收起' : '展开';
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

// ==================== DIALOGUE (S3: sela ↔ human) ====================
// One text window between the user and sela: a conversation list on the left and
// one conversation on the right with a single reply box. There are deliberately
// no per-question-type forms — every thread has the same shape — because sela
// decides what to ask and the human answers in one sentence. The reply goes
// verbatim to the agent; the UI never re-interprets it.
var dialogueThreads = [];
var dialogueCounts = { awaiting_human: 0, awaiting_sela: 0, open: 0 };
var dialogueSelectedId = null;
var dialogueThread = null;
var dialogueListError = null;
var dialogueThreadError = null;
var dialogueListToken = 0;
var dialogueThreadToken = 0;
var dialogueSending = false;
var dialogueDraft = '';
var dialogueAttachments = [];
var dialogueUploading = false;
var dialogueCustomerSuggestions = [];
var dialogueCustomerMemories = [];
var dialogueCustomerDrafts = [];
var dialogueDraftSending = false;
var dialogueDraftFollowUps = {};
var dialogueCustomerStateError = null;
var dialogueWorkbuddyStatus = null;
var dialogueWorkbuddyStatusUser = '';
var dialogueWorkbuddyStatusLoading = false;
var dialogueWorkbuddyStatusError = null;
var dialogueWorkbuddyStatusToken = 0;
var dialogueWorkbuddyLogin = { realm: '', url: '', state: '', busy: false, error: '' };
var dialogueWorkbuddyLoginToken = 0;
var dialogueWorkbuddyPollTimer = null;
var dialogueWorkbuddyPollStarted = 0;
// 「和 sela 说」：人自己开一条新对话（还没有 thread），右栏显示空白输入框。
var dialogueNoteMode = false;
var dialogueConflictNote = null;
var dialogueMobileView = 'list';
// 每条对话各自留一份没发出去的草稿（文字 + 附件）；「和 sela 说」用 'note' 这个键。
var dialogueDrafts = {};
var dialogueSearchQuery = '';
var dialogueSearchTimer = null;
var dialogueFilter = 'all';
var dialogueNextCursor = null;
var dialogueLoadingMore = false;
// 上次完整列表的快照：用来发现有新回话 / 刚被助手归档，并给未读做对比。
var dialogueSeen = null;
var dialogueReadMap = null;
var dialogueReadScope = null;

var DIALOGUE_GROUP_LABELS = { awaiting: '等你', sela: '处理中', done: '已归档' };
// Finished conversations are archived: the group stays collapsed unless the reader opens it.
var dialogueArchivedOpen = false;
try { dialogueArchivedOpen = localStorage.getItem('trosa.dialogue.archivedOpen') === '1'; } catch (error) { dialogueArchivedOpen = false; }

// The conversation the reader chose to collapse the archived group on; selecting a different
// archived conversation opens the group again.
var dialogueArchivedShutFor = null;

function dialogueSearchActive() { return dialogueSearchQuery.trim() !== ''; }

function dialogueDoneExpanded() {
  return dialogueArchivedIsOpen() || dialogueSearchActive() || dialogueFilter === 'done';
}

function dialogueDoneCollapsible() {
  return !dialogueSearchActive() && dialogueFilter !== 'done';
}

function dialogueArchivedIsOpen() {
  if (dialogueArchivedOpen) return true;
  if (!dialogueSelectedId || dialogueArchivedShutFor === dialogueSelectedId) return false;
  return dialogueThreads.some(function(thread) { return thread.id === dialogueSelectedId && dialogueGroup(thread) === 'done'; });
}

// ---- 草稿：切换对话、刷新、去「和 sela 说」都不丢没发出去的话 -------------------
function dialogueCurrentDraftKey() {
  if (dialogueNoteMode) return 'note';
  return dialogueSelectedId || null;
}

function dialogueStoreDraft() {
  var key = dialogueCurrentDraftKey();
  if (!key) return;
  if (!dialogueDraft && !dialogueAttachments.length) { delete dialogueDrafts[key]; return; }
  dialogueDrafts[key] = { text: String(dialogueDraft || ''), attachments: dialogueAttachments.slice() };
}

function dialogueLoadDraft(key) {
  var entry = key ? dialogueDrafts[key] : null;
  dialogueDraft = entry ? String(entry.text || '') : '';
  dialogueAttachments = entry && Array.isArray(entry.attachments) ? entry.attachments.slice() : [];
}

function dialogueReleaseAttachments(list) {
  (list || []).forEach(function(attachment) {
    if (attachment && attachment.preview && window.URL && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(attachment.preview); } catch (error) { /* preview only */ }
    }
  });
}

function dialogueClearDraft(key) {
  var entry = dialogueDrafts[key];
  if (entry) dialogueReleaseAttachments(entry.attachments);
  delete dialogueDrafts[key];
  if (dialogueCurrentDraftKey() === key) {
    dialogueDraft = '';
    dialogueAttachments = [];
    // 文本框本身也要清掉：否则刷新对话/切换时 captureDialogueDraftFromInput 又会把旧字读回来。
    var input = document.getElementById('dialogueReplyInput');
    if (input) input.value = '';
  }
}

// 文本框里的字可能还没经过 oninput（例如脚本直接赋值）：切换前先收进当前草稿。
function captureDialogueDraftFromInput() {
  var key = dialogueCurrentDraftKey();
  if (!key) return;
  var input = document.getElementById('dialogueReplyInput');
  if (input) dialogueDraft = input.value;
  dialogueStoreDraft();
}

function dialogueDraftChanged(value) {
  dialogueDraft = String(value || '');
  dialogueStoreDraft();
  growDialogueReply();
}

// ---- 未读 / 已读：新回话还没点开时，行上留一个记号 ----------------------------
function dialogueReadStorageKey() {
  var uid = currentUser && currentUser.id ? String(currentUser.id) : 'local';
  return 'trosa.dialogue.read.v1:' + uid;
}

function dialogueEnsureReadMap() {
  var key = dialogueReadStorageKey();
  if (dialogueReadScope === key && dialogueReadMap) return;
  dialogueReadScope = key;
  var parsed = null;
  try { parsed = JSON.parse(localStorage.getItem(key) || 'null'); } catch (error) { parsed = null; }
  dialogueReadMap = parsed && typeof parsed === 'object' ? parsed : null;
}

function dialogueThreadSignature(thread) {
  var preview = (thread && thread.last_message_preview) || {};
  return [thread && thread.status, thread && thread.awaiting, thread && thread.revision,
    preview.role || '', preview.created_at || '', thread && thread.updated_at || ''].join('|');
}

function dialogueSaveReadMap() {
  dialogueEnsureReadMap();
  try { localStorage.setItem(dialogueReadScope, JSON.stringify(dialogueReadMap || {})); } catch (error) { /* per-viewer convenience only */ }
}

function dialogueIsUnread(thread) {
  if (!thread || dialogueGroup(thread) !== 'awaiting') return false;
  if (thread.id === dialogueSelectedId) return false;
  dialogueEnsureReadMap();
  if (!dialogueReadMap) return false;
  return dialogueReadMap[thread.id] !== dialogueThreadSignature(thread);
}

function dialogueMarkRead(id) {
  if (!id) return;
  dialogueEnsureReadMap();
  if (!dialogueReadMap) dialogueReadMap = {};
  var entry = null;
  for (var i = 0; i < dialogueThreads.length; i++) {
    if (dialogueThreads[i].id === id) { entry = dialogueThreads[i]; break; }
  }
  if (!entry || entry.status !== 'open' || entry.awaiting !== 'human') return;
  var signature = dialogueThreadSignature(entry);
  if (dialogueReadMap[id] === signature) return;
  dialogueReadMap[id] = signature;
  dialogueSaveReadMap();
}

// 第一次看到列表时把现有的都当作已读：之后新出现的回话才会留下未读记号。
function dialogueSeedReadMap(threads) {
  dialogueEnsureReadMap();
  if (dialogueReadMap) return;
  dialogueReadMap = {};
  (threads || []).forEach(function(thread) {
    if (thread && thread.status === 'open' && thread.awaiting === 'human') dialogueReadMap[thread.id] = dialogueThreadSignature(thread);
  });
  dialogueSaveReadMap();
}

// ---- 新回话 / 助手归档：给一句提示，点一下就把那条对话打开 ----------------------
function dialogueSummaryState(thread) {
  var preview = (thread && thread.last_message_preview) || {};
  return {
    title: (thread && (thread.title || dialogueSubjectText(thread.subject))) || '对话',
    group: dialogueGroup(thread),
    status: thread && thread.status,
    awaiting: thread && thread.awaiting,
    revision: thread && thread.revision,
    closedBy: thread && thread.closed_by,
    previewRole: preview.role || '',
    previewAt: preview.created_at || ''
  };
}

function openDialogueActivity(id) {
  if (!id) return;
  if (currentPage !== 'dialogue') switchPage('dialogue');
  selectDialogueThread(id);
}

function dialogueNotifyBrowser(message, threadId) {
  if (typeof window.Notification !== 'function' || window.Notification.permission !== 'granted') return;
  try {
    var note = new window.Notification('Trosa 对话', { body: message, tag: 'trosa-dialogue-' + threadId });
    note.onclick = function() { try { window.focus(); } catch (error) {} openDialogueActivity(threadId); try { note.close(); } catch (error) {} };
  } catch (error) { /* notification is best-effort */ }
}

function dialogueAnnounceActivity(events) {
  if (!events || !events.length) return;
  var lead = events[0];
  var message = lead.kind === 'done'
    ? '「' + lead.title + '」处理完了，已归档'
    : '「' + lead.title + '」回话了';
  if (events.length > 1) message += '（另有 ' + (events.length - 1) + ' 条新动态）';
  showToastAction(message, 'info', '查看', function() { openDialogueActivity(lead.id); });
  dialogueNotifyBrowser(message, lead.id);
}

function dialogueDetectActivity(threads, quiet) {
  var next = {};
  (threads || []).forEach(function(thread) { next[thread.id] = dialogueSummaryState(thread); });
  var events = [];
  if (dialogueSeen) {
    (threads || []).forEach(function(thread) {
      var now = next[thread.id];
      var before = dialogueSeen[thread.id];
      if (!before) return;
      if (before.group !== 'done' && now.group === 'done' && before.status === 'open' && now.closedBy === 'sela') {
        events.push({ id: thread.id, kind: 'done', title: now.title });
        return;
      }
      if (now.status === 'open' && now.group === 'awaiting' && before.status === 'open' && before.group !== 'awaiting') {
        events.push({ id: thread.id, kind: 'reply', title: now.title });
      }
    });
  }
  dialogueSeen = next;
  if (!quiet) dialogueAnnounceActivity(events);
}

function dialogueNotificationsSupported() {
  return typeof window.Notification === 'function';
}

function syncDialogueNotifyButton() {
  var button = document.getElementById('dialogueNotifyBtn');
  if (!button) return;
  var supported = dialogueNotificationsSupported();
  var permission = supported ? (window.Notification.permission || 'default') : 'denied';
  button.hidden = !supported || permission !== 'default';
  button.classList.toggle('is-on', supported && permission === 'granted');
}

function requestDialogueNotifications() {
  if (!dialogueNotificationsSupported()) return;
  try {
    var result = window.Notification.requestPermission(function() {
      syncDialogueNotifyButton();
      if (window.Notification.permission === 'granted') showToast('有新回话时会提醒你', 'success');
    });
    if (result && typeof result.then === 'function') {
      result.then(function(permission) {
        syncDialogueNotifyButton();
        if (permission === 'granted') showToast('有新回话时会提醒你', 'success');
      }, function() {});
    }
  } catch (error) { /* permission is optional */ }
}

function toggleDialogueArchived() {
  if (!dialogueDoneCollapsible()) return;
  // Flip what the reader currently sees: a selected archived conversation holds the group open
  // without the stored flag, so toggling the flag alone would never close it.
  if (dialogueArchivedIsOpen()) {
    dialogueArchivedOpen = false;
    dialogueArchivedShutFor = dialogueSelectedId;
  } else {
    dialogueArchivedOpen = true;
    dialogueArchivedShutFor = null;
  }
  try { localStorage.setItem('trosa.dialogue.archivedOpen', dialogueArchivedOpen ? '1' : '0'); } catch (error) { /* per-viewer convenience only */ }
  renderDialogueList();
}

// sela 的线程键（如 prospect:…）是内部标识，不给人看；放进悬停提示里留作排障。
function dialogueSubjectText(subject) {
  var text = String(subject || '');
  return /^[a-z][a-z0-9_-]*:/i.test(text) ? '' : text;
}

function isCustomerDialogueThread(thread) {
  if (!thread) return false;
  if (/^customer:[1-9][0-9]*$/.test(String(thread.subject || ''))) return true;
  return thread.customer_dialogue === true && /^[1-9][0-9]*$/.test(String(thread.customer_id || ''));
}

// 人自己开的新对话（subject note:<uuid>）：和客户对话一样走成员自己的 WorkBuddy 模型。
function isNoteDialogueThread(thread) {
  return !!(thread && /^note:/.test(String(thread.subject || '')));
}

function dialogueCustomerIdFromSubject(thread) {
  if (!isCustomerDialogueThread(thread)) return null;
  var match = /^customer:([1-9][0-9]*)$/.exec(String(thread.subject || ''));
  if (match) return match[1];
  return /^[1-9][0-9]*$/.test(String(thread.customer_id || '')) ? String(thread.customer_id) : null;
}

async function loadDialogueCustomerState(thread, requestToken) {
  if (requestToken !== dialogueThreadToken) return;
  dialogueCustomerSuggestions = [];
  dialogueCustomerMemories = [];
  dialogueCustomerDrafts = [];
  dialogueCustomerStateError = null;
  if (!isCustomerDialogueThread(thread)) return;
  var threadId = encodeURIComponent(thread.id);
  var parts = await Promise.allSettled([
    api('/api/inbox/customer-threads/' + threadId + '/suggestions'),
    api('/api/inbox/customer-threads/' + threadId + '/memories'),
    api('/api/inbox/customer-threads/' + threadId + '/drafts')
  ]);
  if (requestToken !== dialogueThreadToken) return;
  if (parts[0].status === 'fulfilled') dialogueCustomerSuggestions = (parts[0].value && parts[0].value.suggestions) || [];
  if (parts[1].status === 'fulfilled') dialogueCustomerMemories = (parts[1].value && parts[1].value.memories) || [];
  if (parts[2].status === 'fulfilled') dialogueCustomerDrafts = (parts[2].value && parts[2].value.drafts) || [];
  dialogueCustomerStateError = parts[0].status === 'rejected' ? parts[0].reason
    : parts[1].status === 'rejected' ? parts[1].reason
    : parts[2].status === 'rejected' ? parts[2].reason : null;
}

function retryDialogueCustomerState() {
  if (dialogueThread && dialogueSelectedId) selectDialogueThread(dialogueSelectedId, { keepList: true });
}

function dialogueGroup(thread) {
  if (!thread || thread.status === 'closed') return 'done';
  if (thread.awaiting === 'human') return 'awaiting';
  // open 且不是 human：还在助手那边（旧数据可能没有 awaiting）。
  return 'sela';
}

function orderedDialogueThreads() {
  var buckets = { awaiting: [], sela: [], done: [] };
  (dialogueThreads || []).forEach(function(thread) { buckets[dialogueGroup(thread)].push(thread); });
  return buckets.awaiting.concat(buckets.sela, buckets.done);
}

function dialogueNextAwaitingId(excludeId) {
  var list = orderedDialogueThreads();
  for (var i = 0; i < list.length; i++) {
    if (dialogueGroup(list[i]) === 'awaiting' && list[i].id !== excludeId) return list[i].id;
  }
  return null;
}

function dialogueAwaitingCount() { return Number(dialogueCounts.awaiting_human || 0); }

function dialogueNavBadge() {
  var tabCount = document.getElementById('dialogueNavCount');
  if (tabCount) tabCount.textContent = dialogueAwaitingCount() || '';
  updateInboxNavCount();
}

// 顶上一排读数：等你回复 / 助手处理中 / 本周已归档 / 等你最久的那条等了多久。
function dialogueWaitShort(value) {
  if (!value) return '';
  var then = new Date(value);
  if (isNaN(then.getTime())) return '';
  var minutes = Math.max(0, Math.round((Date.now() - then.getTime()) / 60000));
  if (minutes < 60) return { n: minutes, u: '分' };
  var hours = Math.round(minutes / 60);
  if (hours < 24) return { n: hours, u: '小时' };
  return { n: Math.round(hours / 24), u: '天' };
}

function renderDialogueOverview() {
  var overview = document.getElementById('dialogueOverview');
  if (!overview) return;
  var awaiting = dialogueAwaitingCount();
  var weekStart = new Date();
  weekStart.setHours(0, 0, 0, 0);
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
  var archived = 0;
  var oldest = null;
  (dialogueThreads || []).forEach(function(thread) {
    var group = dialogueGroup(thread);
    if (group === 'done' && thread.closed_at && new Date(thread.closed_at) >= weekStart) archived += 1;
    if (group === 'awaiting' && thread.updated_at && (!oldest || thread.updated_at < oldest)) oldest = thread.updated_at;
  });
  var processing = Number(dialogueCounts.awaiting_sela || 0);
  overview.innerHTML =
    '<div class="dialogue-lead' + (awaiting > 0 ? ' is-on' : '') + '">' +
      '<span class="dialogue-lead-n tnum">' + awaiting + '</span>' +
      '<span class="dialogue-lead-t"><span class="dialogue-lead-l">' + handUnderlined('等你回复') + '</span></span>' +
    '</div>' + dialogueRulerHtml();
}

// 候信尺：每条等你的对话按“等了多久”钉在一把尺上（开方刻度，新的在左、久的在右），点一下就打开它。
var _RULER_STROKE = '<svg class="dialogue-ruler-stroke" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="M1 5c16-3 33-2 50-1s33 1 48-2"/></svg>';
function dialogueRulerHtml() {
  var now = Date.now();
  var items = (dialogueThreads || []).filter(function(thread) { return dialogueGroup(thread) === 'awaiting' && thread.updated_at; })
    .map(function(thread) {
      var minutes = Math.max(0, (now - new Date(thread.updated_at).getTime()) / 60000);
      return { thread: thread, minutes: isNaN(minutes) ? 0 : minutes };
    });
  if (!items.length) return '';
  var max = Math.max(1440, Math.max.apply(null, items.map(function(item) { return item.minutes; })) * 1.06);
  var pos = function(minutes) { return Math.min(100, Math.sqrt(minutes / max) * 100); };
  var marks = [[60, '1 小时'], [360, '6 小时'], [1440, '1 天'], [2880, '2 天'], [10080, '7 天']].filter(function(mark) { return mark[0] <= max; })
    .map(function(mark) { return '<span class="dialogue-ruler-mark" style="left:' + pos(mark[0]).toFixed(1) + '%">' + mark[1] + '</span>'; }).join('');
  var ticks = items.map(function(item) {
    var thread = item.thread;
    var wait = dialogueWaitShort(thread.updated_at);
    var title = (thread.title || dialogueSubjectText(thread.subject) || '对话') + (wait ? ' · 等了 ' + wait.n + ' ' + wait.u : '');
    return '<button type="button" class="dialogue-ruler-tick' + (thread.id === dialogueSelectedId ? ' is-selected' : '') + '"' +
      ' style="left:' + pos(item.minutes).toFixed(1) + '%" aria-label="' + escapeHtml(title) + '" title="' + escapeHtml(title) + '"' +
      ' onclick="selectDialogueThread(\'' + thread.id + '\')"></button>';
  }).join('');
  return '<div class="dialogue-ruler" role="group" aria-label="等你的对话各等了多久">' + _RULER_STROKE + marks + ticks + '</div>';
}

// 对话区占满一屏：列表与消息各自滚动，回复框始终在屏幕底部，不随页面滚走。
var dialogueFitObserver = null;
function watchDialogueWorkspace(workspace) {
  if (dialogueFitObserver || typeof ResizeObserver !== 'function') return;
  dialogueFitObserver = new ResizeObserver(function() { fitDialogueWorkspace(); });
  dialogueFitObserver.observe(workspace);
}
function fitDialogueWorkspace() {
  var workspace = document.getElementById('dialogueWorkspace');
  var page = document.getElementById('page-dialogue');
  if (!workspace || !page) return;
  watchDialogueWorkspace(workspace);
  if (window.matchMedia && window.matchMedia('(max-width: 760px)').matches) { workspace.style.height = ''; return; }
  var rect = workspace.getBoundingClientRect();
  // 页面还没显示（或切页过渡还没排出来）时量不到位置：等它真正出现（ResizeObserver）再量。
  if (!rect.width) return;
  var top = rect.top + (window.scrollY || 0);
  var bottomBar = document.getElementById('roomBot');
  var reserve = bottomBar && bottomBar.offsetParent !== null ? bottomBar.getBoundingClientRect().height : 0;
  var height = Math.max(460, Math.round(window.innerHeight - top - reserve - 16)) + 'px';
  if (workspace.style.height !== height) workspace.style.height = height;
}
window.addEventListener('resize', function() { fitDialogueWorkspace(); });

function refreshDialogueBadge() {
  return api('/api/inbox/threads?limit=1').then(function(data) {
    if (!data || !data.counts) return;
    dialogueCounts = data.counts;
    syncDialogueNotifyButton();
    dialogueNavBadge();
    renderDialogueOverview();
    updateTodayDialogueEntry();
  }).catch(function() {});
}

async function loadDialogue(options) {
  options = options || {};
  var token = ++dialogueListToken;
  var listEl = document.getElementById('dialogueList');
  if (listEl && !dialogueThreads.length && !dialogueListError) listEl.innerHTML = loadLoadingHtml('正在加载对话…');
  var query = dialogueSearchQuery.trim();
  var searching = query !== '';
  var url = '/api/inbox/threads?status=all&limit=200';
  if (searching) url += '&q=' + encodeURIComponent(query);
  var data;
  try {
    data = await api(url);
  } catch (error) {
    if (token !== dialogueListToken) return;
    dialogueListError = error; renderDialogueList(); return;
  }
  if (token !== dialogueListToken) return;
  if (data === null) { dialogueListError = loadAuthError(); renderDialogueList(); return; }
  dialogueListError = null;
  dialogueNextCursor = data.next_cursor || null;
  dialogueThreads = Array.isArray(data.threads) ? data.threads : [];
  dialogueCounts = data.counts || dialogueCounts;
  if (!searching) dialogueSeedReadMap(dialogueThreads);
  dialogueDetectActivity(dialogueThreads, searching || options.quiet);
  dialogueMarkRead(dialogueSelectedId);
  _pageDataLoadedAt = Date.now();
  syncDialogueNotifyButton();
  dialogueNavBadge();
  renderDialogueOverview();
  fitDialogueWorkspace();
  if (dialogueNoteMode) { renderDialogueList(); renderDialogueThread(); return; }
  var stillPresent = !!(dialogueSelectedId && dialogueThreads.some(function(t) { return t.id === dialogueSelectedId; }));
  if (options.afterReply) dialogueSelectedId = dialogueNextAwaitingId(options.sentId);
  else if (!stillPresent && !searching) dialogueSelectedId = dialogueNextAwaitingId(null) || (orderedDialogueThreads()[0] || {}).id || null;
  renderDialogueList();
  if (dialogueSelectedId && (stillPresent || !searching)) {
    await selectDialogueThread(dialogueSelectedId, { keepList: true, auto: true });
  } else if (!dialogueSelectedId) {
    dialogueThread = null; dialogueThreadError = null; renderDialogueThread();
  }
}

async function refreshDialogueActivity() {
  // 不在对话页时也要知道有没有新回话 / 刚被助手归档，才能给提示和未读记号。
  if (currentPage === 'dialogue') return;
  var query = dialogueSearchQuery.trim();
  var url = '/api/inbox/threads?status=all&limit=200' + (query ? '&q=' + encodeURIComponent(query) : '');
  var data;
  try { data = await api(url, { silentError: true, skipGlobalSync: true }); }
  catch (error) { return; }
  if (currentPage === 'dialogue' || !data) return;
  dialogueNextCursor = data.next_cursor || null;
  dialogueThreads = Array.isArray(data.threads) ? data.threads : [];
  dialogueCounts = data.counts || dialogueCounts;
  if (!query) dialogueSeedReadMap(dialogueThreads);
  dialogueDetectActivity(dialogueThreads, !!query);
  _pageDataLoadedAt = Date.now();
  syncDialogueNotifyButton();
  dialogueNavBadge();
  renderDialogueOverview();
  updateTodayDialogueEntry();
  renderDialogueList();
}

function syncDialogueLoadMore() {
  var host = document.getElementById('dialogueListMore');
  if (!host) return;
  host.hidden = !!dialogueListError || !dialogueNextCursor;
  var button = host.querySelector('button');
  if (button && !dialogueLoadingMore) { button.disabled = false; button.textContent = '加载更多'; }
}

async function loadMoreDialogue() {
  if (!dialogueNextCursor || dialogueLoadingMore) return;
  dialogueLoadingMore = true;
  var button = document.querySelector('#dialogueListMore button');
  if (button) { button.disabled = true; button.textContent = '正在加载…'; }
  var token = dialogueListToken;
  var query = dialogueSearchQuery.trim();
  var url = '/api/inbox/threads?status=all&limit=200&cursor=' + encodeURIComponent(dialogueNextCursor) + (query ? '&q=' + encodeURIComponent(query) : '');
  var data;
  try {
    data = await api(url);
  } catch (error) {
    dialogueLoadingMore = false;
    syncDialogueLoadMore();
    showToast('加载更多失败：' + ((error && error.message) || '请重试'), 'error');
    return;
  }
  dialogueLoadingMore = false;
  if (token !== dialogueListToken) return;
  if (!data) { syncDialogueLoadMore(); return; }
  var seen = {};
  dialogueThreads.forEach(function(thread) { seen[thread.id] = true; });
  (data.threads || []).forEach(function(thread) {
    if (seen[thread.id]) return;
    seen[thread.id] = true;
    dialogueThreads.push(thread);
  });
  dialogueNextCursor = data.next_cursor || null;
  dialogueCounts = data.counts || dialogueCounts;
  if (!query) dialogueSeedReadMap(dialogueThreads);
  dialogueDetectActivity(dialogueThreads, true);
  dialogueNavBadge();
  renderDialogueOverview();
  renderDialogueList();
  syncDialogueLoadMore();
}

function onDialogueSearchInput(value) {
  dialogueSearchQuery = String(value || '');
  var clear = document.getElementById('dialogueSearchClear');
  if (clear) clear.hidden = !dialogueSearchQuery;
  if (dialogueSearchTimer) clearTimeout(dialogueSearchTimer);
  if (!dialogueSearchQuery.trim()) { dialogueSearchTimer = null; loadDialogue(); return; }
  dialogueSearchTimer = setTimeout(function() { dialogueSearchTimer = null; loadDialogue(); }, 220);
}

function dialogueSearchKeydown(event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    if (dialogueSearchTimer) { clearTimeout(dialogueSearchTimer); dialogueSearchTimer = null; }
    loadDialogue();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    clearDialogueSearch();
  }
}

function resetDialogueSearchAndFilter() {
  if (dialogueSearchTimer) { clearTimeout(dialogueSearchTimer); dialogueSearchTimer = null; }
  dialogueSearchQuery = '';
  dialogueFilter = 'all';
  var input = document.getElementById('dialogueSearchInput');
  if (input) input.value = '';
  var clear = document.getElementById('dialogueSearchClear');
  if (clear) clear.hidden = true;
  syncDialogueFilterButtons();
  loadDialogue();
}

function clearDialogueSearch() {
  if (dialogueSearchTimer) { clearTimeout(dialogueSearchTimer); dialogueSearchTimer = null; }
  dialogueSearchQuery = '';
  var input = document.getElementById('dialogueSearchInput');
  if (input) input.value = '';
  var clear = document.getElementById('dialogueSearchClear');
  if (clear) clear.hidden = true;
  loadDialogue();
}

function syncDialogueFilterButtons() {
  document.querySelectorAll('#dialogueFilters .dialogue-filter-btn').forEach(function(btn) {
    var active = btn.dataset.dialogueFilter === dialogueFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function dialogueSetFilter(filter) {
  if (['all', 'awaiting', 'sela', 'done'].indexOf(filter) < 0) return;
  dialogueFilter = filter;
  syncDialogueFilterButtons();
  renderDialogueList();
}

function dialogueGroupSectionHtml(group) {
  if (group === 'done') {
    var collapsible = dialogueDoneCollapsible();
    var open = dialogueDoneExpanded();
    return '<section class="dialogue-group dialogue-group--archived" data-group="done" data-open="' + (open ? 'true' : 'false') + '">' +
        '<button type="button" class="dialogue-group-label dialogue-group-toggle" aria-expanded="' + (open ? 'true' : 'false') + '"' +
          (collapsible ? '' : ' disabled') +
          ' onclick="toggleDialogueArchived()"><span>' + DIALOGUE_GROUP_LABELS[group] + '</span></button>' +
      '</section>';
  }
  return '<section class="dialogue-group" data-group="' + group + '">' +
      (group === 'awaiting' ? '' : '<div class="dialogue-group-label"><span>' + DIALOGUE_GROUP_LABELS[group] + '</span>' +
        '<span class="tnum"></span></div>') +
    '</section>';
}

// A group exists while it has conversations, stays in 等你 / 处理中 / 已归档 order,
// and carries its count and (for the archive) its open state.
function dialogueGroupSection(listEl, group, count, open) {
  var order = ['awaiting', 'sela', 'done'];
  var section = listEl.querySelector(':scope > .dialogue-group[data-group="' + group + '"]');
  if (!section) {
    section = createElementFromHtml(dialogueGroupSectionHtml(group));
    var following = null;
    for (var index = order.indexOf(group) + 1; index < order.length && !following; index++) {
      following = listEl.querySelector(':scope > .dialogue-group[data-group="' + order[index] + '"]');
    }
    listEl.insertBefore(section, following);
  }
  var countEl = section.querySelector('.dialogue-group-label .tnum');
  if (countEl) countEl.textContent = String(count);
  if (group === 'done') {
    section.dataset.open = open ? 'true' : 'false';
    var toggle = section.querySelector('.dialogue-group-toggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.disabled = !dialogueDoneCollapsible();
    }
  }
  return section;
}

function dialogueGroupRows(section) {
  var rows = section.querySelector(':scope > .dialogue-rows');
  if (!rows) {
    rows = document.createElement('div');
    rows.className = 'dialogue-rows';
    rows.setAttribute('role', 'list');
    section.appendChild(rows);
  }
  return rows;
}

function dialogueEmptyListHtml() {
  var narrow = !!(window.matchMedia && window.matchMedia('(max-width: 760px)').matches);
  var filterOnly = dialogueFilter !== 'all' && !dialogueSearchActive();
  if (dialogueSearchActive() || filterOnly) {
    var label = dialogueSearchActive() ? '没有匹配的对话'
      : dialogueFilter === 'awaiting' ? '没有等你回复的对话'
      : dialogueFilter === 'sela' ? '没有处理中的对话' : '还没有已归档的对话';
    var action = '<button type="button" class="cw-link" onclick="resetDialogueSearchAndFilter()">看全部对话</button>';
    return narrow
      ? emptyStateHtml('inbox', label, '', action)
      : emptyStateHtml('inbox', label, '', action, { compact: true, noArt: true });
  }
  // On a phone the list is the whole page, so the desktop sidebar's text-only
  // compact state would leave the screen blank. Keep the paper illustration,
  // one explanation and one next step there.
  return narrow
    ? emptyStateHtml('inbox', '现在没有对话', '', '<button type="button" class="cw-link" onclick="switchPage(\'dashboard\')">去看今天要跟进的客户</button>')
    : emptyStateHtml('inbox', '现在没有对话', '', '', { compact: true, noArt: true });
}

function dialogueVisibleThreads(ordered) {
  var filter = dialogueFilter;
  if (filter === 'all') {
    var open = dialogueDoneExpanded();
    return ordered.filter(function(thread) { return open || dialogueGroup(thread) !== 'done'; });
  }
  return ordered.filter(function(thread) { return dialogueGroup(thread) === filter; });
}

function renderDialogueList() {
  var listEl = document.getElementById('dialogueList');
  if (!listEl) return;
  syncDialogueLoadMore();
  if (dialogueListError) { replaceAfterRowsFade(listEl, '.dialogue-row', loadFailureHtml(dialogueListError, '对话列表', 'loadDialogue()')); return; }
  if (!dialogueThreads.length) {
    replaceAfterRowsFade(listEl, '.dialogue-row', dialogueEmptyListHtml());
    return;
  }
  var ordered = orderedDialogueThreads();
  // A selected archived conversation keeps the group open until the reader collapses it.
  var open = dialogueDoneExpanded();
  var visible = dialogueVisibleThreads(ordered);
  var filtered = dialogueFilter !== 'all';
  var sectionCounts = { awaiting: 0, sela: 0, done: 0 };
  ordered.forEach(function(thread) {
    var group = dialogueGroup(thread);
    if (filtered && group !== dialogueFilter) return;
    sectionCounts[group] += 1;
  });
  var anySection = sectionCounts.awaiting + sectionCounts.sela + sectionCounts.done;
  if (!anySection) {
    replaceAfterRowsFade(listEl, '.dialogue-row', dialogueEmptyListHtml());
    return;
  }
  var visibleByGroup = { awaiting: [], sela: [], done: [] };
  visible.forEach(function(thread) { visibleByGroup[dialogueGroup(thread)].push(thread); });
  var motionKey = function(thread) { return thread.id; };
  var collapsible = dialogueDoneCollapsible();
  // First paint, or a list with no live rows at all (every conversation is in
  // the collapsed archive): rebuild the group sections outright. The keyed
  // refresh below assumes live rows exist and would otherwise replace the whole
  // list with a bare row, losing its group heading.
  if (!listEl.querySelector(':scope > .dialogue-group') || !listEl.querySelector('.dialogue-row')) {
    // First paint stays still: nothing has changed yet, so nothing moves.
    var htmls = visible.map(dialogueRowHtml);
    var html = '';
    ['awaiting', 'sela', 'done'].forEach(function(group) {
      if (!sectionCounts[group]) return;
      var rows = visibleByGroup[group];
      if (group === 'done') {
        html += '<section class="dialogue-group dialogue-group--archived" data-group="done" data-open="' + (open ? 'true' : 'false') + '">' +
            '<button type="button" class="dialogue-group-label dialogue-group-toggle" aria-expanded="' + (open ? 'true' : 'false') + '"' +
              (collapsible ? '' : ' disabled') +
              ' onclick="toggleDialogueArchived()"><span>' + DIALOGUE_GROUP_LABELS[group] + '</span></button>' +
            (open && rows.length ? '<div class="dialogue-rows" role="list">' + rows.map(dialogueRowHtml).join('') + '</div>' : '') +
          '</section>';
        return;
      }
      if (!rows.length) return;
      html += '<section class="dialogue-group" data-group="' + group + '">' +
          (group === 'awaiting' ? '' : '<div class="dialogue-group-label"><span>' + DIALOGUE_GROUP_LABELS[group] + '</span>' +
            '<span class="tnum">' + rows.length + '</span></div>') +
          '<div class="dialogue-rows" role="list">' + rows.map(dialogueRowHtml).join('') + '</div>' +
        '</section>';
    });
    listEl.innerHTML = html;
    stampKeyedRows(listEl, '.dialogue-row', visible, htmls, motionKey);
    return;
  }
  // A refresh redraws by identity: a row that has not changed stays where it is,
  // a new one appears, a removed one fades where it stood, the rest slide.
  var restoreFocus = captureFocusWithin(listEl, '.dialogue-row');
  var sections = {};
  var placers = {};
  ['awaiting', 'sela', 'done'].forEach(function(group) {
    var count = sectionCounts[group];
    if (!count) return;
    sections[group] = dialogueGroupSection(listEl, group, count, open);
    if (visibleByGroup[group].length) placers[group] = keyedRowPlacer(dialogueGroupRows(sections[group]), '.dialogue-row');
  });
  reconcileKeyedElements(listEl, visible, {
    selector: '.dialogue-row',
    keepUnchanged: true,
    leave: true,
    leaveDetached: true,
    key: motionKey,
    render: dialogueRowHtml,
    place: function(node, thread) { placers[dialogueGroup(thread)](node); },
    prepare: function() {
      listEl.querySelectorAll(':scope > .dialogue-group').forEach(function(section) {
        // Rows that left are already fading beside the list; a group without
        // conversations goes at once.
        if (!sections[section.dataset.group]) { section.remove(); return; }
        var rows = section.querySelector(':scope > .dialogue-rows');
        if (section.dataset.group === 'done' && !open && rows) rows.remove();
      });
    }
  });
  if (restoreFocus) restoreFocus(listEl);
}

function dialogueRowHtml(thread) {
  var group = dialogueGroup(thread);
  var wait = dialogueWaitShort(thread.updated_at);
  var selected = thread.id === dialogueSelectedId;
  var unread = dialogueIsUnread(thread);
  var title = thread.title || dialogueSubjectText(thread.subject) || '对话';
  // 一条对话是台账里的两行：第一行 标题 ……… 等了多久；第二行 最后一句话（带出处）· 国家。
  var preview = (thread.last_message_preview && thread.last_message_preview.text) || '';
  var line = preview.replace(/\s+/g, ' ').trim();
  var role = (thread.last_message_preview && thread.last_message_preview.role) || '';
  var speaker = role === 'human' ? '你' : role === 'sela' ? '助手' : '';
  var parts = [];
  if (thread.country) parts.push(thread.country);
  if (!parts.length && thread.company && thread.company !== title) parts.push(thread.company);
  if (line) parts.push((speaker ? speaker + ' · ' : '') + line);
  var sub = parts.join(' · ');
  return '<div class="dialogue-row dialogue-row--' + group + (selected ? ' is-selected' : '') + (unread ? ' is-unread' : '') + '" role="listitem" tabindex="-1"' +
      ' data-dialogue-id="' + escapeHtml(thread.id) + '" aria-current="' + (selected ? 'true' : 'false') + '"' +
      ' data-unread="' + (unread ? 'true' : 'false') + '"' +
      ' onclick="selectDialogueThread(\'' + thread.id + '\')">' +
      '<span class="dialogue-row-mark" aria-hidden="true"></span>' +
      '<span class="dialogue-row-top">' +
        '<span class="dialogue-row-title">' + escapeHtml(title) + '</span>' +
        '<i class="dialogue-row-leader" aria-hidden="true"></i>' +
        '<time class="dialogue-row-time tnum">' + (wait ? wait.n + ' ' + wait.u : '') + '</time>' +
      '</span>' +
      (sub ? '<span class="dialogue-row-sub">' + escapeHtml(sub) + '</span>' : '') +
      (unread ? '<span class="sr-only">未读</span>' : '') +
      '<span class="sr-only">' + DIALOGUE_GROUP_LABELS[group] + '</span>' +
    '</div>';
}

async function selectDialogueThread(id, options) {
  options = options || {};
  if (!id) return;
  // 离开当前对话前先把没发出去的字和附件收好，回来还在。
  captureDialogueDraftFromInput();
  dialogueStoreDraft();
  if (dialogueNoteMode) dialogueNoteMode = false;
  var notePage = document.getElementById('page-dialogue');
  if (notePage) notePage.classList.remove('dialogue-note-open');
  if (id !== dialogueSelectedId) dialogueConflictNote = null;
  var changed = id !== dialogueSelectedId;
  dialogueSelectedId = id;
  dialogueLoadDraft(id);
  dialogueMarkRead(id);
  // 手机（单栏）上，列表加载完自动选中的那条只在右栏预备好，不替人点进去：先让人看到列表。
  var autoOnPhone = options.auto && window.matchMedia && window.matchMedia('(max-width: 760px)').matches;
  var page = document.getElementById('page-dialogue');
  if (!autoOnPhone) {
    dialogueMobileView = 'thread';
    if (page) page.classList.add('dialogue-thread-open');
  }
  renderDialogueList();
  renderDialogueOverview();
  var token = ++dialogueThreadToken;
  dialogueThreadError = null;
  if (!dialogueThread || dialogueThread.id !== id) dialogueThread = null;
  renderDialogueThread();
  var data;
  try {
    data = await api('/api/inbox/threads/' + encodeURIComponent(id));
  } catch (error) {
    if (token !== dialogueThreadToken) return;
    dialogueThreadError = error; renderDialogueThread(); return;
  }
  if (token !== dialogueThreadToken) return;
  if (data === null) { dialogueThreadError = loadAuthError(); renderDialogueThread(); return; }
  dialogueThread = data.thread || null;
  if (dialogueNeedsWorkbuddy()) ensureDialogueWorkbuddyStatus();
  if (!options.keepConflict) dialogueConflictNote = null;
  reconcileDialogueListEntry(dialogueThread);
  await loadDialogueCustomerState(dialogueThread, token);
  if (token !== dialogueThreadToken) return;
  renderDialogueThread();
  if (changed) dialogueMarkRead(id);
  if (options.focusList) focusDialogueRow(id);
  else if (!options.keepList) focusDialogueReply();
}

// The list is a snapshot; the opened thread is the truth.  When sela has
// already closed or moved a thread since the list loaded, bring the row (and
// the counts) in line instead of showing it as "等你" next to a closed thread.
function reconcileDialogueListEntry(thread) {
  if (!thread || !Array.isArray(dialogueThreads)) return;
  var entry = null;
  for (var i = 0; i < dialogueThreads.length; i++) {
    if (dialogueThreads[i].id === thread.id) { entry = dialogueThreads[i]; break; }
  }
  if (!entry) return;
  var stateChanged = entry.status !== thread.status || entry.awaiting !== thread.awaiting;
  var fields = ['title', 'status', 'awaiting', 'revision', 'closed_at', 'closed_by', 'closed_summary', 'updated_at'];
  fields.forEach(function(field) { if (thread[field] !== undefined) entry[field] = thread[field]; });
  var messages = Array.isArray(thread.messages) ? thread.messages : [];
  var last = messages.length ? messages[messages.length - 1] : null;
  if (last) {
    entry.last_message_preview = { role: last.role, text: String(last.text || '').slice(0, 500), created_at: last.created_at };
  }
  if (!stateChanged) return;
  renderDialogueList();
  refreshDialogueBadge();
}

function renderDialogueWorkbuddySlot() {
  var slot = document.getElementById('dialogueWorkbuddySlot');
  if (!slot) return;
  var onPhoneList = window.matchMedia && window.matchMedia('(max-width: 760px)').matches && dialogueMobileView !== 'thread';
  var showingNote = dialogueNoteMode;
  var showingThread = !dialogueThreadError && dialogueSelectedId && dialogueThread;
  var html = (!onPhoneList && (showingNote || showingThread)) ? dialogueWorkbuddyTopHtml() : '';
  slot.innerHTML = html;
  var stats = slot.closest('.dialogue-stats');
  if (stats) stats.classList.toggle('has-wb', !!html);
}

function renderDialogueThread() {
  var pane = document.getElementById('dialogueThreadPane');
  if (!pane) return;
  renderDialogueWorkbuddySlot();
  dialogueProgressStop();
  if (dialogueNoteMode) { delete pane._htmlSig; pane.innerHTML = dialogueNoteHtml(); return; }
  if (dialogueThreadError) {
    delete pane._htmlSig;
    pane.innerHTML = loadFailureHtml(dialogueThreadError, '对话', "selectDialogueThread('" + String(dialogueSelectedId || '') + "')");
    return;
  }
  if (!dialogueSelectedId) {
    delete pane._htmlSig;
    pane.innerHTML = emptyStateHtml('inbox', '现在没有等你回复的对话', '');
    return;
  }
  if (!dialogueThread) { delete pane._htmlSig; pane.innerHTML = loadLoadingHtml('正在打开对话…'); return; }
  // Polling / re-selecting the same thread must not rebuild the pane under the
  // reader: skip identical markup so the reply box keeps focus and draft.
  setHtmlIfChanged(pane, renderDialogueThreadHtml(), { silent: true });
  syncAllZhDateFields();
  fitDialogueWorkspace();
  growDialogueReply();
  // 打开就停在要你回答的那一句（没有就停在最新一句）。
  var settle = function() {
    var messagesEl = document.getElementById('dialogueMessages');
    if (!messagesEl) return;
    var lit = messagesEl.querySelector('.dialogue-msg.is-focus');
    messagesEl.scrollTop = lit
      ? Math.max(0, lit.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top + messagesEl.scrollTop - 24)
      : messagesEl.scrollHeight;
  };
  settle();
  if (window.requestAnimationFrame) window.requestAnimationFrame(settle);
  dialogueProgressStart();
}

// 在“等你”的对话里，第一条（或下一条）的位置，例如 2 / 4。
function dialogueAwaitingPosition() {
  var awaiting = orderedDialogueThreads().filter(function(thread) { return dialogueGroup(thread) === 'awaiting'; });
  for (var i = 0; i < awaiting.length; i++) {
    if (awaiting[i].id === dialogueSelectedId) return { index: i + 1, total: awaiting.length };
  }
  return null;
}

// 要你回答的那一句：轮到你时，最后一条助手消息。整屏只点亮它。
function dialogueFocusIndex(messages, group) {
  if (group !== 'awaiting') return -1;
  for (var i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'sela') return i;
    if (messages[i] && messages[i].role === 'human') return -1;
  }
  return -1;
}

// ---- sela 正在做什么：一行小字 + 原话里被用到的字面内容画一笔 ----------------------
// 进度是临时状态：只在这条对话等着助手回话时，每 ~1.8 秒取一次很小的状态；
// 只改状态行和标记那一小块，不重绘整页。助手回话出现后整体淡出，再正常刷新对话。
var DIALOGUE_PROGRESS_POLL_MS = 1800;
var dialogueProgressTimer = null;
var dialogueProgressKey = '';
var dialogueProgressBusy = false;
var dialogueProgressSeen = false;

function dialogueProgressStop() {
  if (dialogueProgressTimer) { clearTimeout(dialogueProgressTimer); dialogueProgressTimer = null; }
  dialogueProgressKey = '';
  dialogueProgressSeen = false;
}

function dialogueProgressStart() {
  dialogueProgressStop();
  if (!dialogueThread || dialogueThread.status !== 'open' || dialogueThread.awaiting !== 'sela') return;
  paintDialogueProgress(dialogueThread.progress || null);
  dialogueProgressTimer = setTimeout(dialogueProgressTick, DIALOGUE_PROGRESS_POLL_MS);
}

async function dialogueProgressTick() {
  dialogueProgressTimer = null;
  var thread = dialogueThread;
  if (!thread || thread.status !== 'open' || thread.awaiting !== 'sela') return;
  var page = document.getElementById('page-dialogue');
  var idle = document.hidden || !page || !page.classList.contains('active');
  if (!idle && !dialogueProgressBusy) {
    dialogueProgressBusy = true;
    var data = null;
    try { data = await api('/api/inbox/threads/' + encodeURIComponent(thread.id) + '?brief=1'); }
    catch (error) { data = null; }
    dialogueProgressBusy = false;
    if (dialogueThread !== thread) return;
    var brief = data && data.thread;
    if (brief && (brief.status !== 'open' || brief.awaiting !== 'sela' || brief.revision !== thread.revision)) {
      dialogueProgressLeave();
      return;
    }
    paintDialogueProgress(brief ? brief.progress : null);
  }
  if (dialogueThread === thread) dialogueProgressTimer = setTimeout(dialogueProgressTick, DIALOGUE_PROGRESS_POLL_MS);
}

// 助手回话了（或对话换了状态）：状态行和标记一起淡出，然后照常刷新对话。
function dialogueProgressLeave() {
  var row = document.querySelector('#dialogueMessages .dialogue-msg--writing');
  if (row) row.classList.add('is-leaving');
  paintDialogueMarks([]);
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var id = dialogueSelectedId;
  setTimeout(function() { if (dialogueSelectedId === id) reloadDialogueThread(); }, reduced ? 0 : 300);
}

function dialogueProgressLineHtml(text, marks) {
  var ranges = [];
  marks.forEach(function(mark) {
    var at = text.indexOf(mark);
    if (at < 0) return;
    for (var i = 0; i < ranges.length; i++) { if (at < ranges[i][1] && at + mark.length > ranges[i][0]) return; }
    ranges.push([at, at + mark.length]);
  });
  ranges.sort(function(a, b) { return a[0] - b[0]; });
  var html = '';
  var cursor = 0;
  ranges.forEach(function(range) {
    html += escapeHtml(text.slice(cursor, range[0])) + '<b>' + escapeHtml(text.slice(range[0], range[1])) + '</b>';
    cursor = range[1];
  });
  return html + escapeHtml(text.slice(cursor));
}

function paintDialogueProgress(progress) {
  var row = document.querySelector('#dialogueMessages .dialogue-msg--writing');
  if (!row) return;
  var line = row.querySelector('.dialogue-progress');
  if (!line) return;
  var text = progress && typeof progress.text === 'string' ? progress.text : '';
  var marks = text && Array.isArray(progress.marks) ? progress.marks.filter(function(m) { return typeof m === 'string' && m; }) : [];
  var key = text + '\u0001' + marks.join('\u0001');
  if (key === dialogueProgressKey) return;
  dialogueProgressKey = key;
  row.classList.toggle('has-progress', !!text);
  line.innerHTML = text
    ? '<i class="dialogue-progress-dot" aria-hidden="true"></i><span class="dialogue-progress-text">' + dialogueProgressLineHtml(text, marks) + '</span>'
    : '';
  paintDialogueMarks(marks);
  // 矮屏（比如 200% 缩放）里输入框会盖住它：状态行首次出现时把它带进视野。
  if (text && !dialogueProgressSeen) { dialogueProgressSeen = true; if (row.scrollIntoView) row.scrollIntoView({ block: 'nearest' }); }
}

// 只标人自己最后一条消息；只亮一处（第一个在原话里找得到的）；找不到就不画。
function paintDialogueMarks(marks) {
  var host = document.getElementById('dialogueMessages');
  if (!host) return;
  var messages = dialogueThread && dialogueThread.messages || [];
  var last = messages[messages.length - 1];
  var humans = host.querySelectorAll('.dialogue-msg--human');
  var target = last && last.role === 'human' && humans.length ? humans[humans.length - 1].querySelector('.dialogue-msg-text') : null;
  if (!target) return;
  var wanted = '';
  var plain = target.textContent.toLowerCase();
  for (var i = 0; i < marks.length; i++) {
    if (plain.indexOf(String(marks[i]).toLowerCase()) >= 0) { wanted = String(marks[i]); break; }
  }
  var current = target.querySelector('.dialogue-mark:not(.is-erasing)');
  if (current && wanted && current.getAttribute('data-mark') === wanted.toLowerCase()) return;
  if (current) {
    current.classList.add('is-erasing');
    var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var gone = current;
    setTimeout(function() {
      var parent = gone.parentNode;
      if (!parent) return;
      while (gone.firstChild) parent.insertBefore(gone.firstChild, gone);
      parent.removeChild(gone);
      parent.normalize();
    }, reduced ? 0 : 320);
  }
  if (!wanted) return;
  var needle = wanted.toLowerCase();
  var walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT, {
    acceptNode: function(node) {
      return node.parentNode.closest && node.parentNode.closest('.is-erasing') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    }
  });
  var node;
  while ((node = walker.nextNode())) {
    var at = node.data.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    var range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + needle.length);
    var mark = document.createElement('span');
    mark.className = 'dialogue-mark' + (needle.indexOf('@') >= 0 ? ' dialogue-mark--mail' : '');
    mark.setAttribute('data-mark', needle);
    range.surroundContents(mark);
    return;
  }
}

function renderDialogueThreadHtml() {
  var thread = dialogueThread;
  var messages = Array.isArray(thread.messages) ? thread.messages : [];
  var closed = thread.status === 'closed';
  var customerThread = isCustomerDialogueThread(thread);
  var group = dialogueGroup(thread);
  var titleCustomerId = dialogueLinkCustomerId();
  var titleHtml = titleCustomerId
    ? '<a href="#" class="dialogue-thread-title-link" title="打开客户详情"' +
        ' onclick="return openDialogueCustomer(event)">' + escapeHtml(thread.title || '对话') + '</a>'
    : escapeHtml(thread.title || '对话');
  var position = group === 'awaiting' ? dialogueAwaitingPosition() : null;
  var stepper = position && position.total > 1
    ? '<div class="dialogue-stepper" role="group" aria-label="在等你回复的对话之间切换">' +
        '<button type="button" class="dialogue-step" onclick="moveDialogueSelection(-1)" title="上一条（K）" aria-label="上一条"' +
          (position.index === 1 ? ' disabled' : '') + '>' + uiIcon('left') + '</button>' +
        '<span class="dialogue-step-count tnum">' + position.index + ' / ' + position.total + '</span>' +
        '<button type="button" class="dialogue-step" onclick="moveDialogueSelection(1)" title="下一条（J）" aria-label="下一条">' + uiIcon('right') + '</button>' +
      '</div>'
    : '';
  var archive = closed ? ''
    : '<button type="button" class="dialogue-close-btn" onclick="closeDialogueThread()" title="已经处理好，不用再回复">' +
        uiIcon('archive') + '<span>归档</span></button>';
  var nextAwaitingId = group === 'awaiting' ? null : dialogueNextAwaitingId(thread.id);
  var nextButton = !closed && nextAwaitingId
    ? '<button type="button" class="dialogue-close-btn dialogue-next-btn" onclick="goToNextDialogueAwaiting()" title="去下一条等你回复的对话">' +
        '<span>下一条等你</span>' + uiIcon('right') + '</button>'
    : '';
  var memoryButton = customerThread
    ? '<button type="button" class="dialogue-close-btn" onclick="toggleDialogueMemoryPanel()" aria-expanded="false" title="查看长期记忆">' +
        uiIcon('open') + '<span>记忆</span></button>'
    : '';
  var ctx = thread.context || {};
  var place = [ctx.company, ctx.country || thread.country].filter(Boolean).join(' · ');
  var titleInner = titleHtml;
  var header = '<header class="dialogue-thread-head"' + (thread.subject ? ' title="' + escapeHtml(thread.subject) + '"' : '') + '>' +
      '<button type="button" class="dialogue-back" onclick="showDialogueList()" aria-label="返回对话列表">← 列表</button>' +
      '<div class="dialogue-thread-titles">' +
        '<div class="dialogue-thread-kicker">' + (place ? '<span>' + escapeHtml(place) + '</span>' : '') +
          (group === 'awaiting' ? '' : '<span class="dialogue-thread-status dialogue-thread-status--' + group + '">' + DIALOGUE_GROUP_LABELS[group] + '</span>') + '</div>' +
        '<div class="dialogue-thread-title" role="heading" aria-level="3">' + titleInner + '</div>' +
      '</div>' +
      '<div class="dialogue-thread-tools">' + stepper + nextButton + memoryButton + archive + '</div>' +
    '</header>';
  var conflict = dialogueConflictNote
    ? '<div class="dialogue-conflict" role="alert"><span>有新消息，请先看</span>' +
        '<button type="button" class="btn btn-sm" onclick="reloadDialogueThread()">刷新</button></div>'
    : '';
  var customerStateError = customerThread && dialogueCustomerStateError
    ? '<div class="dialogue-inline-error" role="alert">建议、草稿或记忆读取失败，请重试。<button type="button" class="dialogue-link-btn" onclick="retryDialogueCustomerState()">重新读取</button></div>'
    : '';
  // 助手收尾时那句总结（记了什么、排了哪天的待办）是给人看的最后一句话，不能只存不显示。
  var lastMessage = messages[messages.length - 1];
  var closingSummary = closed && thread.closed_by === 'sela' && thread.closed_summary
    ? '<div class="dialogue-msg dialogue-msg--sela dialogue-msg--summary' + (lastMessage && lastMessage.role === 'sela' ? ' is-cont' : '') + '" data-role="sela">' +
        '<div class="dialogue-msg-head"><span class="dialogue-msg-who">助手</span>' + dialogueClockHtml(thread.closed_at) + '</div>' +
        '<div class="dialogue-msg-body"><div class="dialogue-msg-text">' + dialogueTextHtml(thread.closed_summary) + '</div></div>' +
      '</div>'
    : '';
  var humanNote = '';
  if (closed && thread.closed_by === 'human' && thread.closed_summary) {
    humanNote = String(thread.closed_summary).replace(/^用户关闭[:：]?\s*/, '').trim();
  }
  var closedNoteHtml = closed
    ? '<div class="dialogue-closed-note" role="status"><span class="dialogue-msg-head">归档</span>' +
        '<span class="dialogue-msg-body">已归档' + (humanNote ? '<span class="dialogue-closed-reason">' + escapeHtml(humanNote) + '</span>' : '') + '</span></div>'
    : '';
  var focusIndex = dialogueFocusIndex(messages, group);
  var body = '<div class="dialogue-messages" id="dialogueMessages" role="log" aria-live="polite" aria-relevant="additions">' +
      '<div class="dialogue-stream">' +
      (messages.length ? messages.map(function(message, index) {
          return renderDialogueMessageHtml(message, index, messages, index === focusIndex);
        }).join('')
        : customerThread ? '' : '<div class="dialogue-msg dialogue-msg--system"><div class="dialogue-msg-head"><span class="dialogue-msg-who">系统</span></div><div class="dialogue-msg-body"><div class="dialogue-msg-text">这段对话还没有消息。</div></div></div>') +
      closingSummary +
      (group === 'sela' ? '<div class="dialogue-msg dialogue-msg--writing" data-state="sela-writing">' +
        '<div class="dialogue-msg-head"><span class="dialogue-msg-who">助手</span></div>' +
        '<div class="dialogue-msg-body">' + waitHtml('在处理…', 'inline') +
        '<div class="dialogue-progress" aria-live="polite"></div></div></div>' : '') +
      closedNoteHtml +
      '</div>' +
    '</div>';
  // 归档不等于说完：输入框照样留着，发出去就把这条对话重新打开。
  var composer = dialogueWorkbuddyComposerHtml();
  var memoryPanel = customerThread ? dialogueCustomerMemoryHtml() : '';
  var dossier = dialogueDossierHtml(thread.context);
  return '<article class="dialogue-thread' + (dossier ? ' has-dossier' : '') + '" data-thread-id="' + escapeHtml(thread.id) + '">' +
    '<div class="dialogue-main">' + header + conflict + customerStateError + body + memoryPanel + composer + '</div>' + dossier + '</article>';
}

// ---- 卷宗：回答之前要知道这家是谁 ------------------------------------------------
// 右栏放这家公司的底细：在哪、做什么、为什么开发它、背调、发过几封。数据随对话一起读回
// （thread.context），没有就不出这一栏。窄屏时它收在消息上方，点开才看。
function dialogueDossierDate(value) {
  var text = String(value || '').slice(0, 10);
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return '';
  var year = Number(match[1]);
  var label = Number(match[2]) + '月' + Number(match[3]) + '日';
  return year === new Date().getFullYear() ? label : year + '年' + label;
}

function dialogueWebsiteHtml(url) {
  var raw = String(url || '').trim();
  if (!raw) return '';
  var href = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
  var shown = raw.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '');
  return '<a class="dialogue-dossier-link" href="' + escapeHtml(href) + '" target="_blank" rel="noopener">' +
    escapeHtml(shown) + ' ↗</a>';
}

// 背调按行写成“做什么：…”“市场：…”，小标题单独一行，扫一眼就能找到要的那条。
function dialogueKvHtml(label, html, cls) {
  return html ? '<div class="dialogue-kv' + (cls ? ' ' + cls : '') + '"><span class="dialogue-kv-k">' + escapeHtml(label) + '</span>' +
    '<span class="dialogue-kv-v">' + html + '</span></div>' : '';
}

// 背调按行写成“做什么：…”“市场：…”：每一行就是登记表里的一栏。
function dialogueBackgroundRows(text) {
  var rows = '';
  var loose = [];
  String(text).split(/\n+/).forEach(function(line) {
    line = line.trim();
    if (!line) return;
    var match = /^([^：:]{1,10})[：:]\s*(.+)$/.exec(line);
    if (match) rows += dialogueKvHtml(match[1], escapeHtml(match[2]));
    else loose.push(escapeHtml(line));
  });
  return (loose.length ? dialogueKvHtml('背调', loose.join('<br>')) : '') + rows;
}

// sela 的节奏：首封，然后第 7、14、30、60、90 天各跟一封——六格，发过的涂黑。
function dialogueCadenceHtml(sent) {
  var labels = ['首封', '7', '14', '30', '60', '90'];
  var cells = labels.map(function(label, i) {
    return '<span class="dialogue-cad-cell' + (i < sent ? ' is-sent' : '') + '"><i></i><b>' + label + '</b></span>';
  }).join('');
  return '<span class="dialogue-cad" role="img" aria-label="发过 ' + sent + ' 封">' + cells + '</span>';
}

// 登记表收起时（窄一些的屏）这一行就是它的“一眼”：公司、地点、行业、联系人、发信/联系情况、状态，能放多少放多少。
function dialogueDossierGlanceHtml(context, place) {
  var cell = function(label, value, cls) {
    return value ? '<span class="dialogue-glance-cell' + (cls ? ' ' + cls : '') + '">' + (label ? '<i>' + escapeHtml(label) + '</i>' : '') + '<b>' + value + '</b></span>' : '';
  };
  var person = [context.contact_name, context.contact_title].filter(Boolean).join(' · ');
  var activity;
  if (context.kind === 'prospect') {
    var last = dialogueDossierDate(context.last_sent_at);
    activity = cell('开发信', context.sent_count ? escapeHtml('发过 ' + context.sent_count + ' 封' + (last ? ' · 最近 ' + last : '')) : '还没发过');
  } else {
    var lastContact = dialogueDossierDate(context.last_contact);
    var nextDate = dialogueDossierDate(context.next_follow_up);
    activity = cell('上次联系', lastContact ? escapeHtml(lastContact) : '没有记录') +
      cell('下次跟进', nextDate ? escapeHtml(nextDate) : '') + cell('级别', escapeHtml(context.level || ''));
  }
  var flags = [];
  if (context.do_not_contact) flags.push('不联系');
  if (context.bounced) flags.push('退信');
  if (context.replied) flags.push('回过信');
  // 基本介绍：开发理由，没有就取背调里“做什么”那一行，再没有取背调第一行。
  var bgLines = String(context.background || '').split(/\n+/).map(function(line) { return line.trim(); }).filter(Boolean);
  var doing = bgLines.filter(function(line) { return /^做什么[：:]/.test(line); })[0] || bgLines[0] || '';
  var intro = context.reason || doing || '';
  return '<span class="dialogue-glance-name">' + escapeHtml(context.company) + '</span>' +
    '<span class="dialogue-glance-cells">' +
      cell('', escapeHtml(place.replace(context.company + ' · ', ''))) +
      cell('', escapeHtml(context.business_type || '')) +
      cell('', escapeHtml(person)) +
      cell('', escapeHtml(context.email || '')) +
      activity +
      (flags.length ? cell('状态', flags.map(function(f) { return escapeHtml(f); }).join('、'), 'is-flag') : '') +
    '</span><span class="dialogue-glance-toggle" aria-hidden="true"></span>' +
    (intro ? '<span class="dialogue-glance-intro">' + escapeHtml(intro) + '</span>' : '');
}

function dialogueDossierHtml(context) {
  if (!context || !context.company) return '';
  var place = [context.country, context.city].filter(Boolean).join(' · ');
  var links = [dialogueWebsiteHtml(context.website),
    context.customer_id
      ? '<button type="button" class="dialogue-dossier-open" onclick="openDialogueCustomerById(\'' + escapeHtml(String(context.customer_id)) + '\')">客户资料</button>'
      : ''].filter(Boolean).join('<span class="dialogue-dossier-dot" aria-hidden="true">·</span>');
  var number = context.customer_id ? 'No.' + String(context.customer_id).padStart(4, '0') : '';
  var head = '<header class="dialogue-dossier-head">' +
      '<div class="dialogue-dossier-kicker">' + (context.kind === 'prospect' ? '开发登记' : '客户') + (number ? ' <span class="tnum">' + number + '</span>' : '') + '</div>' +
      '<div class="dialogue-dossier-name">' + escapeHtml(context.company) + '</div>' +
      (links ? '<div class="dialogue-dossier-links">' + links + '</div>' : '') +
    '</header>';
  var rows = dialogueKvHtml('国家', escapeHtml(place)) + dialogueKvHtml('行业', escapeHtml(context.business_type || ''));
  if (context.kind === 'prospect') {
    rows += dialogueKvHtml('开发理由', context.reason ? escapeHtml(context.reason) : '<span class="is-empty">还没写</span>', 'is-key');
    rows += context.background ? dialogueBackgroundRows(context.background) : dialogueKvHtml('背调', '<span class="is-empty">还没做</span>');
    var person = [context.contact_name, context.contact_title].filter(Boolean).join(' · ');
    var routeLabel = { VERIFIED: '已验证', NO_MX: '收不了信', DNS_UNAVAILABLE: '没验证成' }[context.email_route_status] || '';
    rows += dialogueKvHtml('联系人', person ? escapeHtml(person) : '<span class="is-empty">没有</span>');
    rows += dialogueKvHtml('邮箱', context.email
      ? escapeHtml(context.email) + (routeLabel ? '<span class="dialogue-kv-note">' + routeLabel + '</span>' : '')
      : '<span class="is-empty">没有</span>');
    var flags = [];
    if (context.do_not_contact) flags.push('不联系');
    if (context.bounced) flags.push('退信');
    if (context.replied) flags.push('回过信');
    var last = dialogueDossierDate(context.last_sent_at);
    rows += dialogueKvHtml('开发信', dialogueCadenceHtml(Number(context.sent_count || 0)) +
      '<span class="dialogue-cad-text">' + (context.sent_count ? '发过 ' + context.sent_count + ' 封' + (last ? '，最近 ' + last : '') : '还没发过') + '</span>');
    if (flags.length) rows += dialogueKvHtml('状态', flags.map(function(flag) { return '<span class="dialogue-flag">' + flag + '</span>'; }).join(''));
  } else {
    var person2 = [context.contact_name, context.contact_title].filter(Boolean).join(' · ');
    rows += dialogueKvHtml('联系人', person2 ? escapeHtml(person2) : '');
    rows += dialogueKvHtml('邮箱', context.email ? escapeHtml(context.email) : '');
    rows += dialogueKvHtml('级别', escapeHtml(context.level || ''));
    var lastContact = dialogueDossierDate(context.last_contact);
    rows += dialogueKvHtml('上次联系', lastContact || '<span class="is-empty">没有记录</span>');
    rows += dialogueKvHtml('下次跟进', dialogueDossierDate(context.next_follow_up) ? escapeHtml(dialogueDossierDate(context.next_follow_up)) : '');
  }
  var wide = !window.matchMedia || window.matchMedia('(min-width: 1361px)').matches;
  return '<aside class="dialogue-dossier" aria-label="这家公司">' +
    '<details class="dialogue-dossier-fold"' + (wide ? ' open' : '') + '>' +
      '<summary class="dialogue-dossier-summary">' + dialogueDossierGlanceHtml(context, place) + '</summary>' +
      head + '<div class="dialogue-kvs">' + rows + '</div>' +
    '</details>' +
  '</aside>';
}

function dialogueLinkCustomerId() {
  if (dialogueThread && /^\d+$/.test(String(dialogueThread.customer_id || ''))) return String(dialogueThread.customer_id);
  return dialogueCustomerId();
}

function dialogueCustomerId() {
  if (!dialogueThread || !Array.isArray(dialogueThread.messages)) return null;
  for (var i = dialogueThread.messages.length - 1; i >= 0; i--) {
    var refs = dialogueThread.messages[i].refs;
    if (!Array.isArray(refs)) continue;
    for (var j = 0; j < refs.length; j++) {
      if (refs[j] && refs[j].type === 'customer' && /^\d+$/.test(String(refs[j].id))) return String(refs[j].id);
    }
  }
  return null;
}

function openDialogueCustomer(event) {
  if (event) event.preventDefault();
  return openDialogueCustomerById(dialogueLinkCustomerId());
}

function openDialogueCustomerById(customerId) {
  if (!customerId) return false;
  switchPage('customers');
  setTimeout(function() { openEditModal(customerId); }, 0);
  return false;
}

// ---- WorkBuddy：成员自己的账号、额度和模型 ------------------------------------
function dialogueWorkbuddyStatusForCurrentUser() {
  if (!dialogueWorkbuddyStatus || !currentUser || !currentUser.id) return null;
  return dialogueWorkbuddyStatusUser === currentUser.id ? dialogueWorkbuddyStatus : null;
}

function dialogueNeedsWorkbuddy() {
  var conversation = dialogueNoteMode ||
    (dialogueThread && (isCustomerDialogueThread(dialogueThread) || isNoteDialogueThread(dialogueThread)));
  return !!(conversation && currentUser && currentUser.id);
}

function ensureDialogueWorkbuddyStatus(force) {
  if (!dialogueNeedsWorkbuddy()) return;
  if (!force && dialogueWorkbuddyStatusForCurrentUser()) return;
  if (dialogueWorkbuddyStatusLoading) return;
  loadDialogueWorkbuddyStatus();
}

function rerenderAfterWorkbuddyChange() {
  if (!dialogueNeedsWorkbuddy()) return;
  if (!dialogueNoteMode && (!dialogueThread || dialogueSelectedId !== dialogueThread.id)) return;
  var page = document.getElementById('page-dialogue');
  if (!page || !page.classList.contains('active')) return;
  if (typeof captureDialogueDraftFromInput === 'function') captureDialogueDraftFromInput();
  renderDialogueThread();
}

async function loadDialogueWorkbuddyStatus() {
  if (!currentUser || !currentUser.id) return;
  var user = currentUser.id;
  var token = ++dialogueWorkbuddyStatusToken;
  dialogueWorkbuddyStatusLoading = true;
  dialogueWorkbuddyStatusError = null;
  rerenderAfterWorkbuddyChange();
  try {
    var data = await api('/api/workbuddy/status');
    if (token !== dialogueWorkbuddyStatusToken) return;
    if (data && data.success) {
      dialogueWorkbuddyStatus = data;
      dialogueWorkbuddyStatusUser = user;
    } else {
      dialogueWorkbuddyStatus = null;
      dialogueWorkbuddyStatusUser = user;
      dialogueWorkbuddyStatusError = apiErrorText(data, 'WorkBuddy 状态读取失败');
    }
  } catch (error) {
    if (token !== dialogueWorkbuddyStatusToken) return;
    dialogueWorkbuddyStatusError = (error && error.message) || 'WorkBuddy 状态读取失败';
  } finally {
    if (token === dialogueWorkbuddyStatusToken) {
      dialogueWorkbuddyStatusLoading = false;
      rerenderAfterWorkbuddyChange();
    }
  }
}

function stopDialogueWorkbuddyPoll() {
  if (dialogueWorkbuddyPollTimer) {
    clearTimeout(dialogueWorkbuddyPollTimer);
    dialogueWorkbuddyPollTimer = null;
  }
}

function scheduleDialogueWorkbuddyPoll(delay) {
  stopDialogueWorkbuddyPoll();
  var state = dialogueWorkbuddyLogin.state;
  var loginToken = dialogueWorkbuddyLoginToken;
  if (!state || !dialogueWorkbuddyLogin.busy) return;
  dialogueWorkbuddyPollTimer = setTimeout(function() { pollDialogueWorkbuddyLogin(state, loginToken); }, delay || 2000);
}

async function pollDialogueWorkbuddyLogin(state, loginToken) {
  dialogueWorkbuddyPollTimer = null;
  if (loginToken !== dialogueWorkbuddyLoginToken) return;
  if (!dialogueWorkbuddyLogin.busy || dialogueWorkbuddyLogin.state !== state) return;
  if (Date.now() - dialogueWorkbuddyPollStarted > 15 * 60 * 1000) {
    dialogueWorkbuddyLogin.busy = false;
    dialogueWorkbuddyLogin.url = '';
    dialogueWorkbuddyLogin.state = '';
    dialogueWorkbuddyLogin.error = '等待授权超时，请重新点击登录';
    rerenderAfterWorkbuddyChange();
    return;
  }
  try {
    var data = await api('/api/workbuddy/login/poll?state=' + encodeURIComponent(state));
    if (loginToken !== dialogueWorkbuddyLoginToken) return;
    if (!dialogueWorkbuddyLogin.busy || dialogueWorkbuddyLogin.state !== state) return;
    if (data && data.done) {
      stopDialogueWorkbuddyPoll();
      dialogueWorkbuddyLogin = { realm: '', url: '', state: '', busy: false, error: '' };
      if (data.status && data.status.success) {
        dialogueWorkbuddyStatus = data.status;
        dialogueWorkbuddyStatusUser = currentUser && currentUser.id || '';
        dialogueWorkbuddyStatusError = null;
      }
      showToast('WorkBuddy 已登录', 'success');
      rerenderAfterWorkbuddyChange();
      if (!(data.status && data.status.success)) ensureDialogueWorkbuddyStatus(true);
      return;
    }
    scheduleDialogueWorkbuddyPoll(2000);
  } catch (error) {
    if (loginToken !== dialogueWorkbuddyLoginToken) return;
    if (!dialogueWorkbuddyLogin.busy || dialogueWorkbuddyLogin.state !== state) return;
    dialogueWorkbuddyLogin.busy = false;
    dialogueWorkbuddyLogin.error = (error && error.message) || '等待授权结果失败，请重新登录';
    rerenderAfterWorkbuddyChange();
  }
}

async function startDialogueWorkbuddyLogin() {
  if (dialogueWorkbuddyLogin.busy) return;
  stopDialogueWorkbuddyPoll();
  var loginToken = ++dialogueWorkbuddyLoginToken;
  var chosen = 'cn';
  dialogueWorkbuddyLogin = { realm: chosen, url: '', state: '', busy: true, error: '' };
  rerenderAfterWorkbuddyChange();
  try {
    var started = await api('/api/workbuddy/login/start', {
      method: 'POST', body: JSON.stringify({ realm: chosen })
    });
    if (loginToken !== dialogueWorkbuddyLoginToken) return;
    if (!started || !started.url || !started.state) throw new Error('WorkBuddy 登录地址获取失败');
    dialogueWorkbuddyLogin.url = started.url;
    dialogueWorkbuddyLogin.state = started.state;
    dialogueWorkbuddyLogin.realm = started.realm || chosen;
    dialogueWorkbuddyLogin.busy = true;
    dialogueWorkbuddyPollStarted = Date.now();
    rerenderAfterWorkbuddyChange();
    var popup = window.open(started.url, '_blank');
    if (popup) { try { popup.opener = null; } catch (ignore) {} }
    scheduleDialogueWorkbuddyPoll(2000);
  } catch (error) {
    if (loginToken !== dialogueWorkbuddyLoginToken) return;
    dialogueWorkbuddyLogin.busy = false;
    dialogueWorkbuddyLogin.error = (error && error.message) || 'WorkBuddy 登录启动失败，请稍后重试';
    rerenderAfterWorkbuddyChange();
  }
}

async function changeDialogueWorkbuddyModel(model) {
  if (!model || !currentUser || !currentUser.id) return;
  var user = currentUser.id;
  try {
    var data = await api('/api/workbuddy/model', {
      method: 'POST', body: JSON.stringify({ model: model })
    });
    if (!currentUser || currentUser.id !== user) return;
    if (data && data.status && data.status.success) {
      dialogueWorkbuddyStatus = data.status;
      dialogueWorkbuddyStatusUser = user;
    } else {
      throw new Error(apiErrorText(data, '模型切换失败'));
    }
    rerenderAfterWorkbuddyChange();
  } catch (error) {
    if (!currentUser || currentUser.id !== user) return;
    showToast((error && error.message) || '模型切换失败', 'error');
    rerenderAfterWorkbuddyChange();
  }
}

function dialogueWorkbuddyView() {
  if (!dialogueNeedsWorkbuddy()) return 'ready';
  var status = dialogueWorkbuddyStatusForCurrentUser();
  if (status) {
    if (!status.configured) return 'unconfigured';
    return status.linked ? 'ready' : 'gate';
  }
  return dialogueWorkbuddyStatusError ? 'error' : 'loading';
}

function dialogueWorkbuddyGateHtml() {
  var view = dialogueWorkbuddyView();
  if (view === 'loading') {
    return '<div class="dialogue-wb-top">' + waitHtml('正在读取 WorkBuddy…', 'inline') + '</div>';
  }
  if (view === 'error') {
    return '<div class="dialogue-wb-top dialogue-wb-gate--error" role="alert">' +
      '<span>' + escapeHtml(dialogueWorkbuddyStatusError || 'WorkBuddy 状态读取失败') + '</span>' +
      '<button type="button" class="btn btn-sm" onclick="loadDialogueWorkbuddyStatus()">重试</button></div>';
  }
  if (view === 'unconfigured') {
    var unconfigured = dialogueWorkbuddyStatusForCurrentUser() || {};
    return '<div class="dialogue-wb-top dialogue-wb-gate--error" role="alert">' +
      '<span>' + escapeHtml(unconfigured.message || 'WorkBuddy 暂未配置，请联系管理员。') + '</span>' +
      '<button type="button" class="btn btn-sm" onclick="loadDialogueWorkbuddyStatus()">重试</button></div>';
  }
  if (view !== 'gate') return '';
  var login = dialogueWorkbuddyLogin || {};
  var html = '<div class="dialogue-wb-top dialogue-wb-gate">' +
    '<button type="button" class="btn btn-sm btn-primary dialogue-wb-login" onclick="startDialogueWorkbuddyLogin()"' + (login.busy ? ' disabled' : '') + '>登录 WorkBuddy</button>';
  if (login.busy && login.url) {
    html += '<div class="dialogue-wb-gate-status"><span>等待完成授权…</span>' +
      '<a href="' + escapeHtml(login.url) + '" target="_blank" rel="noopener">重新打开授权页</a></div>';
  }
  if (login.error) html += '<div class="dialogue-wb-gate-error" role="alert">' + escapeHtml(login.error) + '</div>';
  return html + '</div>';
}

function dialogueWorkbuddyBarHtml() {
  if (!dialogueNeedsWorkbuddy()) return '';
  var status = dialogueWorkbuddyStatusForCurrentUser();
  if (!status) return '';
  var models = Array.isArray(status.models) ? status.models : [];
  var options = models.map(function(model) {
    var label = String(model.label || model.id || '') + (model.note ? ' · ' + model.note : '');
    return '<option value="' + escapeHtml(model.id) + '"' + (model.id === status.selected_model ? ' selected' : '') + '>' +
      escapeHtml(label) + '</option>';
  }).join('');
  var who = status.nickname || status.uid || '已登录';
  var credits = '';
  if (status.credits !== null && status.credits !== undefined && status.credits !== '') {
    credits = '<span class="dialogue-wb-credits tnum">积分 ' + escapeHtml(String(status.credits)) +
      (status.credits_total !== null && status.credits_total !== undefined && status.credits_total !== '' ? ' / ' + escapeHtml(String(status.credits_total)) : '') + '</span>';
  }
  var login = dialogueWorkbuddyLogin || {};
  var html = '<div class="dialogue-wb-top dialogue-wb-bar">' +
    '<span class="dialogue-wb-who">WorkBuddy · ' + escapeHtml(who) + '</span>' +
    credits +
    '<label class="dialogue-wb-model"><span class="sr-only">模型</span>' +
      '<select onchange="changeDialogueWorkbuddyModel(this.value)"' + (login.busy ? ' disabled' : '') + '>' + options + '</select>' +
    '</label>' +
    (login.busy && login.url ? '<a class="dialogue-wb-open" href="' + escapeHtml(login.url) + '" target="_blank" rel="noopener">打开授权页</a>' : '') +
    (login.error ? '<span class="dialogue-wb-gate-error" role="alert">' + escapeHtml(login.error) + '</span>' : '') +
    (status.gateway_ok === false ? '<span class="dialogue-wb-warn" role="status">WorkBuddy 网关暂时连不上，稍后重试</span>' : '') +
  '</div>';
  return html;
}

function dialogueWorkbuddyTopHtml() {
  if (!dialogueNeedsWorkbuddy()) return '';
  return dialogueWorkbuddyView() === 'ready' ? dialogueWorkbuddyBarHtml() : dialogueWorkbuddyGateHtml();
}

function dialogueWorkbuddyComposerHtml() {
  if (!dialogueNeedsWorkbuddy()) return dialogueComposerHtml('');
  return dialogueWorkbuddyView() === 'ready' ? dialogueComposerHtml('') : '';
}

function dialogueComposerHtml(placeholder) {
  return dialogueComposerFormHtml({ label: '回复', rows: 1, submitLabel: '发送', placeholder: placeholder || '' });
}

// 回复框与新开对话共用一个输入框：文字、附件、发送在同一个框里。
function dialogueComposerFormHtml(opts) {
  return '<form class="dialogue-composer" id="dialogueComposer" onsubmit="return submitDialogueReply(event)">' +
    '<span class="dialogue-composer-who" aria-hidden="true">答</span>' +
    '<div class="dialogue-field">' +
      dialogueComposerAttachmentsHtml() +
      '<label class="sr-only" for="dialogueReplyInput">' + escapeHtml(opts.label) + '</label>' +
      '<textarea id="dialogueReplyInput" class="dialogue-reply-input" rows="' + opts.rows + '"' +
        ' placeholder="' + escapeHtml(opts.placeholder) + '"' +
        ' title="回车发送，Shift+回车换行，可直接粘贴截图"' +
        ' oninput="dialogueDraftChanged(this.value)" onkeydown="return dialogueReplyKeydown(event)" onpaste="return pasteDialogueAttachment(event)">' +
        escapeHtml(dialogueDraft) + '</textarea>' +
      '<div class="dialogue-composer-actions">' + dialogueAttachButtonHtml() +
        (dialogueUploading ? '<span class="dialogue-uploading">' + waitHtml('正在上传…', 'inline') + '</span>' : '') +
        '<button type="submit" class="btn btn-sm btn-primary dialogue-send"' + (dialogueSending || dialogueUploading ? ' disabled' : '') + '>' + escapeHtml(opts.submitLabel) + '</button>' +
      '</div>' +
    '</div>' +
    '<div class="dialogue-composer-error" role="alert" hidden></div>' +
  '</form>';
}

// 回复框随内容长高，最多约 8 行，之后框内滚动。
// Read scrollHeight once per keystroke: the old code read → wrote → read → wrote,
// forcing a second synchronous layout on every input event.
function growDialogueReply() {
  var input = document.getElementById('dialogueReplyInput');
  if (!input || !input.style) return;
  var max = dialogueNoteMode ? 320 : 220;
  input.style.height = 'auto';
  var contentHeight = input.scrollHeight;
  var nextHeight = Math.min(max, contentHeight) + 'px';
  var nextOverflow = contentHeight > max ? 'auto' : 'hidden';
  if (input.style.height !== nextHeight) input.style.height = nextHeight;
  if (input.style.overflowY !== nextOverflow) input.style.overflowY = nextOverflow;
}

function dialogueAttachButtonHtml() {
  return '<label class="dialogue-attach-btn" title="添加截图或文件（也可以直接粘贴、拖进来）">' + uiIcon('file') +
    '<span class="sr-only">添加附件</span>' +
    '<input type="file" id="dialogueAttachInput" accept="image/*,.pdf,.txt,.md,.csv,.xlsx,.xls,.docx,.zip,.eml" multiple onchange="uploadDialogueAttachment(this)"></label>';
}

// 把截图或文件拖进对话区，和粘贴、点附件是同一条上传路。
// 归档的对话也能加：发出去会重新打开它。
function dialogueCanAttach() {
  return dialogueNoteMode || Boolean(dialogueThread && dialogueThread.id);
}

function dialogueDragOver(event) {
  if (!event.dataTransfer || Array.prototype.indexOf.call(event.dataTransfer.types || [], 'Files') < 0) return true;
  if (!dialogueCanAttach()) return true;
  event.preventDefault();
  var pane = document.getElementById('dialogueThreadPane');
  if (pane) pane.classList.add('is-dropping');
  return false;
}

function dialogueDragLeave(event) {
  var pane = document.getElementById('dialogueThreadPane');
  if (!pane || (event.relatedTarget && pane.contains(event.relatedTarget))) return;
  pane.classList.remove('is-dropping');
}

async function dropDialogueAttachment(event) {
  var pane = document.getElementById('dialogueThreadPane');
  if (pane) pane.classList.remove('is-dropping');
  var files = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
  if (!files.length || !dialogueCanAttach()) return true;
  event.preventDefault();
  for (var i = 0; i < files.length; i++) await sendDialogueAttachment(files[i], null);
  return false;
}

function dialogueComposerAttachmentsHtml() {
  return dialogueAttachments.length
    ? '<div class="dialogue-composer-attachments">' + dialogueAttachments.map(function(attachment, index) {
        var name = attachment.name || '附件';
        var remove = '<button type="button" class="dialogue-attachment-remove" aria-label="移除 ' + escapeHtml(name) + '"' +
          ' onclick="removeDialogueAttachment(' + index + ')">' + uiIcon('close') + '</button>';
        if (attachment.preview) {
          return '<span class="dialogue-attachment dialogue-attachment--thumb" title="' + escapeHtml(name) + '">' +
            '<img src="' + escapeHtml(attachment.preview) + '" alt="' + escapeHtml(name) + '">' + remove + '</span>';
        }
        return '<span class="dialogue-attachment">' + uiIcon('file') + '<span class="dialogue-attachment-name">' + escapeHtml(name) + '</span>' + remove + '</span>';
      }).join('') + '</div>'
    : '';
}

// 记录栏里的时间：今天只写时刻，别的日子写日期 + 时刻。
function dialogueClockHtml(value) {
  if (!value) return '';
  var then = new Date(value);
  if (isNaN(then.getTime())) return '';
  var pad = function(n) { return (n < 10 ? '0' : '') + n; };
  var clock = pad(then.getHours()) + ':' + pad(then.getMinutes());
  var now = new Date();
  var sameDay = then.toDateString() === now.toDateString();
  var day = (then.getFullYear() === now.getFullYear() ? '' : then.getFullYear() + '年') + (then.getMonth() + 1) + '月' + then.getDate() + '日';
  return '<time class="dialogue-msg-time tnum" datetime="' + escapeHtml(then.toISOString()) + '">' +
    (sameDay ? '' : '<span>' + day + '</span>') + clock + '</time>';
}

function dialogueRichTextWithLinks(text) {
  var escaped = renderRichText(text);
  return escaped.replace(/(https?:\/\/[^\s<]+)/g, function(raw) {
    var url = raw.replace(/[),.;，。；]+$/, '');
    var tail = raw.slice(url.length);
    return '<a class="dialogue-source-link" href="' + escapeHtml(url) + '" target="_blank" rel="noopener">' +
      escapeHtml(url) + '</a>' + escapeHtml(tail);
  });
}

// 每条消息是台账里的一行：左边一栏写谁、什么时候，右边是正文。轮到你回答的那一行被点亮（focus）。
// 助手的长回复不是一整块字：空行分段，“1. …”这样的编号行变成带大号码的条目。
function dialogueTextHtml(text, asking) {
  var lines = String(text || '').replace(/\r/g, '').split('\n');
  var out = '';
  var items = [];
  var para = [];
  // 要你回答的那一句：整条消息最后一行若是问句，取它的最后一个分句放大成“问题”。
  var askIndex = -1;
  var askHead = '';
  var askText = '';
  if (asking) {
    for (var k = lines.length - 1; k >= 0; k--) {
      if (!lines[k].trim()) continue;
      var tail = lines[k].trim();
      if (/[？?]$/.test(tail) && !/^\d{1,2}[.、．)）]/.test(tail)) {
        var cut = Math.max(tail.lastIndexOf('。', tail.length - 2), tail.lastIndexOf('！', tail.length - 2), tail.lastIndexOf('. ', tail.length - 2));
        askHead = cut >= 0 ? tail.slice(0, cut + 1) : '';
        askText = cut >= 0 ? tail.slice(cut + 1).trim() : tail;
        if (askText.length <= 120) askIndex = k; else askHead = askText = '';
      }
      break;
    }
  }
  function flushItems() {
    if (!items.length) return;
    out += '<ol class="dialogue-pts">' + items.map(function(item) {
      return '<li><span class="dialogue-pt-n tnum">' + escapeHtml(item.n) + '</span><span class="dialogue-pt-t">' + dialogueRichTextWithLinks(item.t) + '</span></li>';
    }).join('') + '</ol>';
    items = [];
  }
  function flushPara() {
    if (!para.length) return;
    out += '<p class="dialogue-p">' + para.map(function(line) { return dialogueRichTextWithLinks(line); }).join('<br>') + '</p>';
    para = [];
  }
  lines.forEach(function(raw, index) {
    var line = raw.trim();
    if (index === askIndex) {
      if (askHead) para.push(askHead);
      flushPara(); flushItems();
      out += '<p class="dialogue-p dialogue-p--ask">' + dialogueRichTextWithLinks(askText) + '</p>';
      return;
    }
    if (!line) { flushPara(); flushItems(); return; }
    var m = /^(\d{1,2})[.、．)）]\s*(.+)$/.exec(line);
    if (m) { flushPara(); items.push({ n: m[1], t: m[2] }); return; }
    flushItems();
    para.push(line);
  });
  flushPara(); flushItems();
  return out;
}

function dialogueMessageDraftHint(message) {
  var hints = message && message.hints;
  if (!hints || typeof hints !== 'object') return null;
  var draft = hints.draft;
  if (!draft || typeof draft !== 'object') return null;
  if (String(message.role || '') !== 'sela') return null;
  return draft;
}

// 助手消息里的草稿块（收件人：… 起）由卡片呈现，正文只留前面的中文判断。
function dialogueDraftIntroText(text) {
  var lines = String(text || '').split('\n');
  var cut = lines.length;
  for (var i = 0; i < lines.length; i++) {
    if (/^\s*收件人\s*[：:]/.test(lines[i])) { cut = i; break; }
  }
  return lines.slice(0, cut).join('\n').trim();
}

function dialogueDraftCardFor(draftId) {
  for (var i = 0; i < dialogueCustomerDrafts.length; i++) {
    if (dialogueCustomerDrafts[i] && dialogueCustomerDrafts[i].draft_id === draftId) return dialogueCustomerDrafts[i];
  }
  return null;
}

function dialogueDraftConfirmedByMessage(draftId) {
  var messages = dialogueThread && Array.isArray(dialogueThread.messages) ? dialogueThread.messages : [];
  for (var i = 0; i < messages.length; i++) {
    var message = messages[i];
    var hints = message && message.hints;
    var confirmation = hints && typeof hints === 'object' ? hints.draft_confirmation : null;
    if (confirmation && typeof confirmation === 'object' && confirmation.draft_id === draftId) {
      return { message: message, confirmation: confirmation };
    }
  }
  return null;
}

function dialogueDraftState(draftId, hint) {
  var card = dialogueDraftCardFor(draftId);
  if (card) return card;
  var confirmed = dialogueDraftConfirmedByMessage(draftId);
  if (confirmed) {
    var confirmation = confirmed.confirmation;
    return {
      draft_id: draftId,
      status: 'confirmed',
      to: confirmation.to || hint.to || '',
      subject: confirmation.subject || hint.subject || '',
      body: confirmation.body || hint.body || '',
      attachments: Array.isArray(confirmation.attachments) ? confirmation.attachments : (hint.attachments || []),
      summary: hint.summary || '',
      changed: Array.isArray(confirmation.changed) ? confirmation.changed : [],
      edited: !!(confirmation.changed && confirmation.changed.length),
      confirmed_at: confirmed.message.created_at || null,
      sent_at: null,
      timeline_recorded: false,
      follow_up: null
    };
  }
  return {
    draft_id: draftId,
    status: 'draft',
    to: hint.to || '',
    subject: hint.subject || '',
    body: hint.body || '',
    attachments: Array.isArray(hint.attachments) ? hint.attachments : [],
    summary: hint.summary || '',
    changed: [],
    edited: false,
    follow_up: null
  };
}

function dialogueDraftAttachmentsText(list) {
  return (Array.isArray(list) ? list : []).join('、');
}

function dialogueDraftFieldsTextHtml(state) {
  var changed = Array.isArray(state.changed) ? state.changed : [];
  var rows = [
    ['收件人', state.to, 'to'],
    ['主题', state.subject, 'subject'],
    ['正文', state.body, 'body'],
    ['附件', dialogueDraftAttachmentsText(state.attachments), 'attachments']
  ];
  var html = '<dl class="dialogue-draft-fields">';
  rows.forEach(function(row) {
    html += '<div class="dialogue-draft-row' + (changed.indexOf(row[2]) >= 0 ? ' is-edited' : '') + '">' +
      '<dt>' + escapeHtml(row[0]) + '</dt>' +
      '<dd class="dialogue-draft-pre">' + escapeHtml(row[1] || '无') + '</dd></div>';
  });
  return html + '</dl>';
}

function dialogueDraftFieldsText(state) {
  return [
    '收件人：' + (state.to || '无'),
    '主题：' + (state.subject || '无'),
    '正文：\n' + (state.body || ''),
    '附件：' + (dialogueDraftAttachmentsText(state.attachments) || '无'),
    '意思：' + (state.summary || '')
  ].join('\n');
}

function dialogueDraftHintFor(draftId) {
  var messages = dialogueThread && Array.isArray(dialogueThread.messages) ? dialogueThread.messages : [];
  for (var i = 0; i < messages.length; i++) {
    var hint = dialogueMessageDraftHint(messages[i]);
    if (!hint) continue;
    if (String(hint.draft_id || (messages[i] && messages[i].id) || '') === draftId) return hint;
  }
  return null;
}

async function copyDialogueDraft(draftId, full) {
  var hint = dialogueDraftHintFor(draftId) || {};
  var state = dialogueDraftState(draftId, hint);
  var text = full ? dialogueDraftFieldsText(state) : String(state.body || '');
  if (!text) { showToast('没有可复制的草稿正文', 'warning'); return; }
  var copied = await entryCopyText(text);
  showToast(copied ? (full ? '已复制整封草稿' : '已复制正文') : '复制失败，请手动选中复制', copied ? 'success' : 'error');
}

function dialogueDraftCardHtml(message) {
  var hint = dialogueMessageDraftHint(message);
  if (!hint) return '';
  var draftId = String(hint.draft_id || message.id || '');
  var state = dialogueDraftState(draftId, hint);
  var status = state.status || 'draft';
  var canSend = !!(currentUser && currentUser.id === 'hamid');
  var html = '<div class="dialogue-draft-card dialogue-draft-card--' + escapeHtml(status) + '" data-draft-card="' + escapeHtml(draftId) + '">';
  if (state.summary) html += '<p class="dialogue-draft-summary">' + escapeHtml(state.summary) + '</p>';
  if (status === 'draft' && canSend) {
    html += '<label class="dialogue-draft-field">收件人<input data-draft-field="to" type="email" value="' + escapeHtml(state.to || '') + '"></label>' +
      '<label class="dialogue-draft-field">主题<input data-draft-field="subject" value="' + escapeHtml(state.subject || '') + '"></label>' +
      '<label class="dialogue-draft-field">正文<textarea data-draft-field="body" rows="' + Math.min(18, Math.max(5, String(state.body || '').split('\n').length + 1)) + '">' + escapeHtml(state.body || '') + '</textarea></label>' +
      '<label class="dialogue-draft-field">附件<input data-draft-field="attachments" value="' + escapeHtml(dialogueDraftAttachmentsText(state.attachments)) + '"></label>' +
      '<div class="dialogue-draft-foot">' +
        '<button type="button" class="btn btn-sm btn-primary" onclick="confirmDialogueDraftCard(\'' + escapeHtml(draftId) + '\')">发送</button>' +
      '</div>';
  } else if (status === 'draft') {
    html += dialogueDraftFieldsTextHtml(state) +
      '<div class="dialogue-draft-foot">' +
        '<button type="button" class="btn btn-sm btn-primary" onclick="copyDialogueDraft(\'' + escapeHtml(draftId) + '\', false)">复制正文</button>' +
        '<button type="button" class="dialogue-link-btn" onclick="copyDialogueDraft(\'' + escapeHtml(draftId) + '\', true)">复制整封</button>' +
      '</div>';
  } else {
    html += dialogueDraftFieldsTextHtml(state);
    if (status === 'confirmed') {
      html += '<div class="dialogue-draft-foot"><span class="dialogue-draft-state">已确认，等待发出</span></div>';
    } else {
      var timeline = state.timeline_recorded ? '已记入时间线' : '时间线待补记';
      var when = state.sent_at ? dialogueClockHtml(state.sent_at) : '';
      html += '<div class="dialogue-draft-foot">' +
        '<span class="dialogue-draft-state">已发出' + (when ? ' ' + when : '') + '</span>' +
        '<span class="dialogue-draft-state">' + escapeHtml(timeline) + '</span>' +
        (state.undo_token ? '<button type="button" class="dialogue-link-btn" onclick="undoDialogueDraftTimeline(\'' + escapeHtml(state.undo_token) + '\')">撤销时间线记录</button>' : '') +
      '</div>';
      if (state.follow_up) {
        var done = !!dialogueDraftFollowUps[draftId];
        html += '<div class="dialogue-draft-follow">' +
          (done ? '<span class="dialogue-draft-state">已建跟进待办</span>'
                : '<button type="button" class="btn btn-sm" onclick="createDialogueDraftFollowUp(\'' + escapeHtml(draftId) + '\')">建跟进待办 ' + escapeHtml(state.follow_up.due_date || '') + '</button>') +
          '</div>';
      }
    }
  }
  return html + '</div>';
}

function renderDialogueMessageHtml(message, index, messages, focus) {
  var role = String(message.role || 'system');
  var who = role === 'human' ? '你' : (role === 'system' ? '系统' : '助手');
  var refs = renderDialogueRefsHtml(message.refs);
  var attachments = renderDialogueAttachmentsHtml(message.attachments);
  var draftHtml = isCustomerDialogueThread(dialogueThread) ? dialogueDraftCardHtml(message) : '';
  var suggestions = isCustomerDialogueThread(dialogueThread)
    ? dialogueCustomerSuggestions.filter(function(item) { return item.status === 'pending' && item.source_message_id === message.id; })
    : [];
  var previous = Array.isArray(messages) && index > 0 ? messages[index - 1] : null;
  var continued = previous && String(previous.role || 'system') === role && role !== 'system';
  var messageText = draftHtml ? dialogueDraftIntroText(message.text || '') : (message.text || '');
  return '<div class="dialogue-msg dialogue-msg--' + escapeHtml(role) + (continued ? ' is-cont' : '') + (focus ? ' is-focus' : '') + '" data-role="' + escapeHtml(role) + '">' +
      '<div class="dialogue-msg-head"><span class="dialogue-msg-who">' + escapeHtml(who) + '</span>' +
        dialogueClockHtml(message.created_at) +
        (focus ? '<span class="dialogue-msg-ask">等你回答</span>' : '') + '</div>' +
      '<div class="dialogue-msg-body">' +
        (messageText ? '<div class="dialogue-msg-text">' + dialogueTextHtml(messageText, focus) + '</div>' : '') +
        (draftHtml ? '<div class="dialogue-draft">' + draftHtml + '</div>' : '') +
        (attachments ? '<div class="dialogue-msg-attachments">' + attachments + '</div>' : '') +
        (refs ? '<div class="dialogue-msg-refs">' + refs + '</div>' : '') +
        (suggestions.length ? '<div class="dialogue-ai-suggestions">' + renderDialogueSuggestionsHtml(suggestions) + '</div>' : '') +
      '</div>' +
    '</div>';
}

function dialogueDraftAttachmentList(text) {
  return String(text || '').split(/[\n,，、;；]+/).map(function(item) { return item.trim(); }).filter(Boolean);
}

async function confirmDialogueDraftCard(draftId) {
  if (!dialogueThread || dialogueDraftSending) return;
  if (!currentUser || currentUser.id !== 'hamid') {
    showToast('当前账号只支持复制邮件草稿，不能代发', 'warning');
    return;
  }
  var card = document.querySelector('[data-draft-card="' + draftId + '"]');
  if (!card) return;
  var to = ((card.querySelector('[data-draft-field="to"]') || {}).value || '').trim();
  var subject = ((card.querySelector('[data-draft-field="subject"]') || {}).value || '').trim();
  var body = ((card.querySelector('[data-draft-field="body"]') || {}).value || '').trim();
  var attachments = dialogueDraftAttachmentList((card.querySelector('[data-draft-field="attachments"]') || {}).value || '');
  if (!to || !subject || !body) { showToast('收件人、主题和正文不能为空', 'warning'); return; }
  var button = card.querySelector('.btn-primary');
  if (button) { button.disabled = true; button.textContent = '正在确认…'; }
  dialogueDraftSending = true;
  var payload = { draft_id: draftId, to: to, subject: subject, body: body, attachments: attachments };
  try {
    await api('/api/inbox/threads/' + encodeURIComponent(dialogueThread.id) + '/reply', {
      method: 'POST',
      body: JSON.stringify({
        text: '发送这封邮件：' + subject,
        seen_revision: dialogueThread.revision,
        draft: payload,
        idempotency_key: 'customer-draft-confirm:' + draftId + ':' + dialogueHashText(JSON.stringify(payload))
      })
    });
    dialogueDraftSending = false;
    await reloadDialogueThread();
  } catch (error) {
    dialogueDraftSending = false;
    if (button) { button.disabled = false; button.textContent = '发送'; }
    if (error && error.error && error.error.code === 'thread_changed') {
      dialogueConflictNote = true;
      await reloadDialogueThread();
    }
    if (error && error.error && error.error.code === 'subject_open') {
      var openId = error.error.details && error.error.details.thread_id;
      showToast('这家已经有一条没归档的对话，去那条接着说', 'warning');
      if (openId && openId !== dialogueThread.id) await selectDialogueThread(openId);
      return;
    }
    showToast((error && error.message) || '确认发送失败', 'error');
  }
}

async function undoDialogueDraftTimeline(token) {
  try {
    await api('/api/undo/' + encodeURIComponent(token), { method: 'POST', body: '{}' });
    showToast('已撤销时间线记录', 'success');
    await reloadDialogueThread();
  } catch (error) { showToast((error && error.message) || '撤销失败', 'error'); }
}

async function createDialogueDraftFollowUp(draftId) {
  var customerId = dialogueCustomerIdFromSubject(dialogueThread);
  var state = dialogueDraftCardFor(draftId);
  if (!customerId || !state || !state.follow_up) return;
  try {
    var result = await api('/api/customers/' + encodeURIComponent(customerId) + '/tasks', {
      method: 'POST',
      body: JSON.stringify({ title: state.follow_up.title, due_date: state.follow_up.due_date })
    });
    dialogueDraftFollowUps[draftId] = true;
    if (result && result.undo_token) {
      showToastAction('已建跟进待办，可撤销', 'success', '撤销', async function() {
        try {
          await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
          delete dialogueDraftFollowUps[draftId];
          showToast('已撤销跟进待办', 'success');
          renderDialogueThread();
        } catch (error) { showToast((error && error.message) || '撤销失败', 'error'); }
      });
    }
    renderDialogueThread();
  } catch (error) { showToast((error && error.message) || '建跟进待办失败', 'error'); }
}

var dialogueMemoryPanelOpen = false;

function dialogueHashText(text) {
  var hash = 2166136261;
  String(text || '').split('').forEach(function(ch) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  });
  return (hash >>> 0).toString(36);
}

function customerAiAttemptKey(suggestionId, action, payload) {
  return 'customer-ai:' + suggestionId + ':' + action + ':' + dialogueHashText(JSON.stringify(payload || {}));
}

function renderDialogueSuggestionsHtml(suggestions) {
  var memories = suggestions.filter(function(item) { return item.type === 'memory'; });
  var others = suggestions.filter(function(item) { return item.type !== 'memory'; });
  var html = '<div class="dialogue-ai-label">AI 建议</div>';
  if (memories.length) {
    html += '<div class="dialogue-suggest-group dialogue-suggest-group--memory">' + memories.map(function(item) {
      var payload = item.payload || {};
      return '<label class="dialogue-memory-suggestion">' +
        '<input type="checkbox" data-memory-suggestion="' + escapeHtml(item.id) + '">' +
        '<span><b>长期记忆</b><textarea rows="2" data-memory-content="' + escapeHtml(item.id) + '" aria-label="编辑记忆">' + escapeHtml(payload.content || '') + '</textarea></span>' +
      '</label>';
    }).join('') + '<button type="button" class="btn btn-sm" onclick="confirmDialogueMemoryBatch()">保存所选记忆</button></div>';
  }
  html += others.map(function(item) {
    var payload = item.payload || {};
    if (item.type === 'communication') {
      return '<div class="dialogue-suggest-card" data-suggestion-id="' + escapeHtml(item.id) + '">' +
        '<b>记录已发送沟通</b>' +
        '<textarea rows="3" data-communication-content="' + escapeHtml(item.id) + '" aria-label="沟通内容">' + escapeHtml(payload.content || '') + '</textarea>' +
        '<div class="dialogue-suggest-fields">' +
          '<label>渠道<input data-communication-channel="' + escapeHtml(item.id) + '" value="' + escapeHtml(payload.channel || '邮件') + '"></label>' +
          '<label>发出日期<input type="date" data-communication-date="' + escapeHtml(item.id) + '" value="' + escapeHtml(String(payload.sent_at || '').slice(0, 10)) + '"></label>' +
        '</div>' +
        '<label class="dialogue-suggest-check"><input type="checkbox" data-communication-sent="' + escapeHtml(item.id) + '"> 已经实际发出</label>' +
        '<div class="dialogue-suggest-actions"><button type="button" class="btn btn-sm btn-primary" onclick="confirmDialogueSuggestion(\'' + escapeHtml(item.id) + '\', \'communication\')">保存记录</button>' +
          '<button type="button" class="dialogue-link-btn" onclick="ignoreDialogueSuggestion(\'' + escapeHtml(item.id) + '\')">忽略</button></div>' +
      '</div>';
    }
    if (item.type === 'contact' || item.type === 'profile') {
      return renderDialogueRecordCardHtml(item, payload);
    }
    return '<div class="dialogue-suggest-card" data-suggestion-id="' + escapeHtml(item.id) + '">' +
      '<b>创建待办</b>' +
      '<label>动作<input data-task-title="' + escapeHtml(item.id) + '" value="' + escapeHtml(payload.title || '') + '"></label>' +
      '<label>日期<input type="date" data-task-date="' + escapeHtml(item.id) + '" value="' + escapeHtml(payload.due_date || '') + '"></label>' +
      '<div class="dialogue-suggest-actions"><button type="button" class="btn btn-sm btn-primary" onclick="confirmDialogueSuggestion(\'' + escapeHtml(item.id) + '\', \'task\')">创建待办</button>' +
        '<button type="button" class="dialogue-link-btn" onclick="ignoreDialogueSuggestion(\'' + escapeHtml(item.id) + '\')">忽略</button></div>' +
    '</div>';
  }).join('');
  return html;
}

// 联系人 / 客户资料卡片：字段直接摆出来可改，确认后才写进客户档案，撤销入口在提示条上。
function dialogueRecordFieldHtml(id, field, label, value, opts) {
  opts = opts || {};
  var attr = ' data-record-' + field + '="' + escapeHtml(id) + '"';
  var inner = opts.multiline
    ? '<textarea rows="' + (opts.rows || 3) + '"' + attr + ' aria-label="' + escapeHtml(label) + '">' + escapeHtml(value || '') + '</textarea>'
    : '<input' + attr + ' value="' + escapeHtml(value || '') + '" aria-label="' + escapeHtml(label) + '">';
  return '<label' + (opts.full ? ' class="is-full"' : '') + '>' + escapeHtml(label) + inner + '</label>';
}

function renderDialogueRecordCardHtml(item, payload) {
  var id = item.id;
  var isContact = item.type === 'contact';
  var editing = isContact && payload.contact_id != null && payload.contact_id !== '';
  var title = isContact ? (editing ? '更新联系人' : '新联系人') : '客户资料';
  var fields = isContact
    ? dialogueRecordFieldHtml(id, 'name', '姓名', payload.name) +
      dialogueRecordFieldHtml(id, 'title', '职位', payload.title) +
      dialogueRecordFieldHtml(id, 'email', '邮箱', payload.email) +
      dialogueRecordFieldHtml(id, 'phone', '电话', payload.phone) +
      dialogueRecordFieldHtml(id, 'whatsapp', 'WhatsApp', payload.whatsapp) +
      dialogueRecordFieldHtml(id, 'linkedin', 'LinkedIn', payload.linkedin)
    : dialogueRecordFieldHtml(id, 'company', '公司', payload.company) +
      dialogueRecordFieldHtml(id, 'country', '国家', payload.country) +
      dialogueRecordFieldHtml(id, 'website', '网站', payload.website) +
      dialogueRecordFieldHtml(id, 'field', '领域', payload.field) +
      dialogueRecordFieldHtml(id, 'industry', '行业', payload.industry) +
      dialogueRecordFieldHtml(id, 'company_size', '规模', payload.company_size) +
      '<label class="is-full">' + '简介' +
        '<textarea rows="4" data-record-profile="' + escapeHtml(id) + '" aria-label="简介">' + escapeHtml(payload.profile || '') + '</textarea></label>';
  var note = String(payload.note || '').trim();
  return '<div class="dialogue-suggest-card dialogue-suggest-card--record" data-suggestion-id="' + escapeHtml(id) + '">' +
    '<b>' + escapeHtml(title) + '</b>' +
    (note ? '<p class="dialogue-record-note">' + escapeHtml(note) + '</p>' : '') +
    '<div class="dialogue-suggest-fields dialogue-record-fields">' + fields + '</div>' +
    '<div class="dialogue-suggest-actions"><button type="button" class="btn btn-sm btn-primary" onclick="confirmDialogueSuggestion(\'' + escapeHtml(id) + '\', \'' + item.type + '\')">' +
      (isContact ? (editing ? '更新联系人' : '保存联系人') : '保存资料') + '</button>' +
      '<button type="button" class="dialogue-link-btn" onclick="ignoreDialogueSuggestion(\'' + escapeHtml(id) + '\')">忽略</button></div>' +
  '</div>';
}

function dialogueRecordPayload(id, type) {
  var names = type === 'contact'
    ? ['name', 'title', 'email', 'phone', 'whatsapp', 'linkedin']
    : ['company', 'country', 'website', 'field', 'industry', 'company_size', 'profile'];
  var data = {};
  names.forEach(function(field) {
    var el = document.querySelector('[data-record-' + field + '="' + id + '"]');
    data[field] = el ? String(el.value || '').trim() : '';
  });
  return data;
}

function dialogueSuggestionPayload(id, type) {
  if (type === 'communication') {
    return {
      content: (document.querySelector('[data-communication-content="' + id + '"]') || {}).value || '',
      channel: (document.querySelector('[data-communication-channel="' + id + '"]') || {}).value || '',
      sent_at: (document.querySelector('[data-communication-date="' + id + '"]') || {}).value || '',
      direction: 'outbound',
      sent_confirmed: !!(document.querySelector('[data-communication-sent="' + id + '"]') || {}).checked
    };
  }
  if (type === 'task') {
    return {
      title: (document.querySelector('[data-task-title="' + id + '"]') || {}).value || '',
      due_date: (document.querySelector('[data-task-date="' + id + '"]') || {}).value || ''
    };
  }
  if (type === 'contact' || type === 'profile') return dialogueRecordPayload(id, type);
  return { content: (document.querySelector('[data-memory-content="' + id + '"]') || {}).value || '' };
}

async function decideDialogueSuggestion(id, action, payload) {
  if (!dialogueThread) return null;
  var key = customerAiAttemptKey(id, action, payload);
  var result = await api('/api/inbox/customer-threads/' + encodeURIComponent(dialogueThread.id) +
    '/suggestions/' + encodeURIComponent(id) + '/decision', {
    method: 'POST', body: JSON.stringify({ action: action, payload: payload, idempotency_key: key })
  });
  if (result && result.undo_token) {
    showToastAction(action === 'ignore' ? '已忽略这条 AI 建议' : '已保存，可撤销', 'success', '撤销', async function() {
      try {
        await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
        await reloadDialogueThread();
        showToast('已撤销', 'success');
      } catch (error) { showToast((error && error.message) || '撤销失败', 'error'); }
    });
  }
  return result;
}

async function confirmDialogueSuggestion(id, type) {
  var payload = dialogueSuggestionPayload(id, type);
  var button = document.querySelector('[data-suggestion-id="' + id + '"] .btn-primary');
  if (button) { button.disabled = true; button.textContent = '正在保存…'; }
  try {
    await decideDialogueSuggestion(id, 'confirm', payload);
    await reloadDialogueThread();
  } catch (error) {
    showToast((error && error.message) || '保存失败，内容已保留', 'error');
    if (button) { button.disabled = false; button.textContent = dialogueSuggestionButtonLabel(type); }
  }
}

function dialogueSuggestionButtonLabel(type) {
  if (type === 'task') return '创建待办';
  if (type === 'contact') return '保存联系人';
  if (type === 'profile') return '保存资料';
  return '保存记录';
}

async function confirmDialogueMemoryBatch() {
  var checked = Array.from(document.querySelectorAll('[data-memory-suggestion]:checked'));
  if (!checked.length) { showToast('先勾选要保存的记忆', 'info'); return; }
  for (var i = 0; i < checked.length; i++) {
    var id = checked[i].getAttribute('data-memory-suggestion');
    var payload = dialogueSuggestionPayload(id, 'memory');
    try {
      await decideDialogueSuggestion(id, 'confirm', payload);
    } catch (error) {
      showToast((error && error.message) || '记忆保存失败，未勾选内容不受影响', 'error');
      await reloadDialogueThread();
      return;
    }
  }
  await reloadDialogueThread();
}

async function ignoreDialogueSuggestion(id) {
  try {
    await decideDialogueSuggestion(id, 'ignore', {});
    await reloadDialogueThread();
  } catch (error) { showToast((error && error.message) || '忽略失败', 'error'); }
}

function dialogueCustomerMemoryHtml() {
  if (!dialogueMemoryPanelOpen) return '';
  var active = dialogueCustomerMemories.filter(function(item) { return item.active; });
  var rows = active.length ? active.map(function(item) {
    return '<div class="dialogue-memory-row" data-memory-id="' + escapeHtml(item.id) + '">' +
      '<textarea rows="2" data-memory-edit="' + escapeHtml(item.id) + '" aria-label="长期记忆">' + escapeHtml(item.content) + '</textarea>' +
      '<div class="dialogue-memory-actions"><button type="button" class="dialogue-link-btn" onclick="saveDialogueMemory(\'' + escapeHtml(item.id) + '\')">保存修改</button>' +
      '<button type="button" class="dialogue-link-btn" onclick="deleteDialogueMemory(\'' + escapeHtml(item.id) + '\')">删除</button></div>' +
    '</div>';
  }).join('') : '<p class="dialogue-memory-empty">还没有确认的长期记忆</p>';
  return '<section class="dialogue-memory-panel" aria-label="长期记忆">' +
    '<div class="dialogue-memory-head"><b>长期记忆</b><button type="button" class="dialogue-link-btn" onclick="toggleDialogueMemoryPanel()">收起</button></div>' +
    (dialogueCustomerStateError ? '<div class="dialogue-inline-error" role="alert">记忆读取失败，请刷新重试。</div>' : '') +
    '<div class="dialogue-memory-list">' + rows + '</div>' +
    '<div class="dialogue-memory-new"><textarea id="newDialogueMemory" rows="2" aria-label="新记忆" placeholder="重要事实、偏好、承诺或关键决定"></textarea>' +
      '<button type="button" class="btn btn-sm" onclick="createDialogueMemory()">添加记忆</button></div>' +
  '</section>';
}

function toggleDialogueMemoryPanel() {
  dialogueMemoryPanelOpen = !dialogueMemoryPanelOpen;
  renderDialogueThread();
  var button = document.querySelector('.dialogue-thread-tools [onclick="toggleDialogueMemoryPanel()"]');
  if (button) button.setAttribute('aria-expanded', dialogueMemoryPanelOpen ? 'true' : 'false');
}

async function saveDialogueMemory(id) {
  var content = (document.querySelector('[data-memory-edit="' + id + '"]') || {}).value || '';
  var key = 'customer-memory:' + id + ':update:' + dialogueHashText(content);
  try {
    var result = await api('/api/inbox/customer-threads/' + encodeURIComponent(dialogueThread.id) +
      '/memories/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ content: content, idempotency_key: key }) });
    if (result && result.undo_token) showToastAction('记忆已修改，可撤销', 'success', '撤销', async function() {
      await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
      await reloadDialogueThread();
    });
    await reloadDialogueThread();
  } catch (error) { showToast((error && error.message) || '记忆保存失败', 'error'); }
}

async function deleteDialogueMemory(id) {
  var confirmed = await showAppConfirm({ title: '删除这条记忆？', message: '删除后可以撤销，原对话不会改变。', submitLabel: '删除记忆' });
  if (!confirmed) return;
  try {
    var result = await api('/api/inbox/customer-threads/' + encodeURIComponent(dialogueThread.id) +
      '/memories/' + encodeURIComponent(id), { method: 'DELETE', body: JSON.stringify({ idempotency_key: 'customer-memory:' + id + ':delete' }) });
    if (result && result.undo_token) showToastAction('记忆已删除，可撤销', 'success', '撤销', async function() {
      await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
      await reloadDialogueThread();
    });
    await reloadDialogueThread();
  } catch (error) { showToast((error && error.message) || '删除失败', 'error'); }
}

async function createDialogueMemory() {
  var input = document.getElementById('newDialogueMemory');
  var content = input ? input.value.trim() : '';
  if (!content) { if (input) input.focus(); return; }
  try {
    var result = await api('/api/inbox/customer-threads/' + encodeURIComponent(dialogueThread.id) + '/memories', {
      method: 'POST', body: JSON.stringify({ content: content, idempotency_key: 'customer-memory:create:' + dialogueThread.id + ':' + dialogueHashText(content) })
    });
    if (result && result.undo_token) showToastAction('记忆已添加，可撤销', 'success', '撤销', async function() {
      await api('/api/undo/' + encodeURIComponent(result.undo_token), { method: 'POST', body: '{}' });
      await reloadDialogueThread();
    });
    await reloadDialogueThread();
  } catch (error) { showToast((error && error.message) || '记忆添加失败', 'error'); }
}

function renderDialogueRefsHtml(refs) {
  if (!Array.isArray(refs) || !refs.length) return '';
  var labels = { customer: '客户', message: '消息', action_receipt: '动作回执', file: '文件', thread: '对话' };
  return refs.map(function(ref) {
    // 线索就是这条对话本身（标题已写明），编号是内部键：不再单独出一个标签。
    if (!ref || !ref.type || ref.type === 'prospect') return '';
    var id = ref.id == null ? '' : String(ref.id);
    if (ref.type === 'customer' && /^\d+$/.test(id)) {
      return '<button type="button" class="dialogue-ref dialogue-ref--link" onclick="openDialogueCustomerById(\'' + id + '\')">' +
        uiIcon('open') + '<span>打开客户</span></button>';
    }
    return '<span class="dialogue-ref" title="' + escapeHtml(ref.type + ' · ' + id) + '">' +
      escapeHtml(labels[ref.type] || ref.type) + escapeHtml(' ' + id) + '</span>';
  }).join('');
}

function renderDialogueAttachmentsHtml(list) {
  if (!Array.isArray(list) || !list.length) return '';
  var threadId = dialogueThread && dialogueThread.id;
  return list.map(function(attachment) {
    attachment = attachment || {};
    var name = attachment.name || '附件';
    var url = threadId && attachment.file_object_id
      ? '/api/inbox/threads/' + encodeURIComponent(threadId) + '/attachments/' + encodeURIComponent(attachment.file_object_id)
      : '';
    if (url && /^image\//.test(String(attachment.mime_type || ''))) {
      return '<a class="dialogue-attachment-image" href="' + escapeHtml(url) + '" target="_blank" rel="noopener" title="' + escapeHtml(name) + '">' +
        '<img src="' + escapeHtml(url) + '" alt="' + escapeHtml(name) + '" loading="lazy"></a>';
    }
    var size = attachment.size_bytes ? ' · ' + Math.max(1, Math.round(attachment.size_bytes / 1024)) + ' KB' : '';
    var label = escapeHtml(name) + escapeHtml(size);
    return url
      ? '<a class="dialogue-attachment" href="' + escapeHtml(url) + '" target="_blank" rel="noopener">' + label + '</a>'
      : '<span class="dialogue-attachment">' + label + '</span>';
  }).join('');
}

function startDialogueNote() {
  if (dialogueNoteMode) { focusDialogueReply(); return; }
  captureDialogueDraftFromInput();
  dialogueStoreDraft();
  dialogueNoteMode = true;
  dialogueSelectedId = null;
  dialogueThread = null;
  dialogueThreadError = null;
  dialogueConflictNote = null;
  dialogueLoadDraft('note');
  dialogueMobileView = 'thread';
  var page = document.getElementById('page-dialogue');
  if (page) { page.classList.add('dialogue-thread-open'); page.classList.add('dialogue-note-open'); }
  renderDialogueList();
  ensureDialogueWorkbuddyStatus();
  renderDialogueThread();
  focusDialogueReply();
}

function dialogueNoteComposerHtml() {
  if (dialogueNeedsWorkbuddy() && dialogueWorkbuddyView() !== 'ready') return '';
  return dialogueComposerFormHtml({ label: '对助手说', rows: 3, submitLabel: '发送', placeholder: '' });
}

function dialogueNoteHtml() {
  return '<article class="dialogue-thread dialogue-thread--note">' +
    '<header class="dialogue-thread-head">' +
      '<button type="button" class="dialogue-back" onclick="showDialogueList()" aria-label="返回对话列表">← 列表</button>' +
      '<div class="dialogue-thread-titles">' +
        '<div class="dialogue-thread-title">和助手说</div>' +
        '<div class="dialogue-thread-sub"><span>说说今天和客户聊了什么，或者要助手帮你办哪一家的事</span></div>' +
      '</div>' +
    '</header>' +
    '<div class="dialogue-messages" id="dialogueMessages">' +
      '<label class="dialogue-note-drop" for="dialogueAttachInput">' +
        (typeof handIcon === 'function' ? handIcon('message', { cls: 'hi-id dialogue-note-art' }) : '') +
        '<span class="dialogue-note-drop-title">粘贴、拖入或点这里选截图、文件</span>' +
      '</label>' +
    '</div>' +
    dialogueNoteComposerHtml() +
  '</article>';
}

async function submitDialogueNote() {
  var input = document.getElementById('dialogueReplyInput');
  if (input) dialogueDraft = input.value;
  var text = (dialogueDraft || '').trim();
  var attachmentIds = dialogueAttachments.map(function(a) { return a.file_object_id; }).filter(Boolean);
  if (dialogueUploading) { showDialogueComposerError({ message: '截图还在上传，稍等一下' }); return false; }
  if (!text && !attachmentIds.length) { if (input) input.focus(); return false; }
  dialogueSending = true;
  setDialogueComposerBusy(true);
  var body = { text: text, idempotency_key: 'note-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10) };
  if (attachmentIds.length) body.attachment_ids = attachmentIds;
  var data;
  try {
    data = await api('/api/inbox/threads', { method: 'POST', body: JSON.stringify(body) });
  } catch (error) {
    dialogueSending = false;
    setDialogueComposerBusy(false);
    showDialogueComposerError(error);
    return false;
  }
  dialogueSending = false;
  // 先清草稿并复位输入框：下面 loadDialogue() 会在「和 sela 说」模式下重绘，旧字不能被读回来再显示。
  dialogueClearDraft('note');
  dialogueNoteMode = false;
  var notePage = document.getElementById('page-dialogue');
  if (notePage) notePage.classList.remove('dialogue-note-open');
  dialogueDraft = '';
  dialogueAttachments = [];
  showToast('已发给助手', 'success');
  var created = data && data.thread && data.thread.id;
  await loadDialogue();
  if (created) await selectDialogueThread(created, { keepList: true });
  return false;
}

function dialogueReplyKeydown(event) {
  // Enter that confirms a half-typed pinyin / IME candidate is not "send" (Safari reports it as keyCode 229).
  if (event.isComposing || event.keyCode === 229) return true;
  if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    submitDialogueReply(event);
    return false;
  }
  return true;
}

function setDialogueComposerBusy(busy) {
  var form = document.getElementById('dialogueComposer');
  if (!form) return;
  form.querySelectorAll('button, textarea, input').forEach(function(el) { el.disabled = busy; });
  form.classList.toggle('is-busy', busy);
}

function showDialogueComposerError(error) {
  var form = document.getElementById('dialogueComposer');
  if (!form) return;
  var box = form.querySelector('.dialogue-composer-error');
  if (!box) return;
  box.hidden = false;
  box.textContent = (error && error.error && error.error.message) || (error && error.message) || '发送失败，请重试';
}

async function submitDialogueReply(event) {
  if (event && event.preventDefault) event.preventDefault();
  if (dialogueSending) return false;
  if (dialogueNoteMode) return submitDialogueNote();
  if (!dialogueThread) return false;
  if (dialogueUploading) { showDialogueComposerError({ message: '附件还在上传，稍等一下' }); return false; }
  var input = document.getElementById('dialogueReplyInput');
  if (input) dialogueDraft = input.value;
  var text = (dialogueDraft || '').trim();
  if (!text) { if (input) input.focus(); return false; }
  var threadId = dialogueThread.id;
  var closed = dialogueThread.status === 'closed';
  dialogueSending = true;
  setDialogueComposerBusy(true);
  var body = { text: text, seen_revision: dialogueThread.revision };
  var attachmentIds = dialogueAttachments.map(function(a) { return a.file_object_id; }).filter(Boolean);
  if (attachmentIds.length) body.attachment_ids = attachmentIds;
  var sent;
  try {
    // 已归档的对话：这一句就是重新打开它，历史留在原处，不当成新对话。
    sent = await api('/api/inbox/threads/' + encodeURIComponent(threadId) + (closed ? '/resume' : '/reply'), { method: 'POST', body: JSON.stringify(body) });
  } catch (error) {
    dialogueSending = false;
    setDialogueComposerBusy(false);
    if (error && error.error && error.error.code === 'thread_changed') {
      dialogueConflictNote = true;
      await selectDialogueThread(threadId, { keepList: true, keepConflict: true });
      showDialogueComposerError({ error: { message: '有新消息，请先看' } });
      return false;
    }
    if (error && error.error && error.error.code === 'subject_open') {
      var openId = error.error.details && error.error.details.thread_id;
      showToast('这家已经有一条没归档的对话，去那条接着说', 'warning');
      if (openId && openId !== threadId) await selectDialogueThread(openId);
      return false;
    }
    showDialogueComposerError(error);
    return false;
  }
  dialogueSending = false;
  dialogueClearDraft(threadId);
  // 发出去就留在这条对话里看「处理中」，不跳走；想换一条，右上角有「下一条等你」。
  var answered = !!(sent && sent.answered);
  if (!answered) showToast(closed ? '已重新打开，助手在处理' : '已收到', 'success');
  if (sent && sent.thread) {
    dialogueThread = Object.assign({}, dialogueThread, sent.thread);
    reconcileDialogueListEntry(dialogueThread);
  }
  await loadDialogue({ quiet: true });
  return false;
}

function goToNextDialogueAwaiting() {
  var next = dialogueNextAwaitingId(dialogueSelectedId);
  if (next) selectDialogueThread(next);
}

async function undoDialogueArchive(threadId, seenRevision) {
  var data;
  try {
    data = await api('/api/inbox/threads/' + encodeURIComponent(threadId) + '/unarchive', {
      method: 'POST',
      body: JSON.stringify({ seen_revision: seenRevision })
    });
  } catch (error) {
    var code = error && error.error && error.error.code;
    if (code === 'thread_changed') {
      showToast('这条对话有新变化，已刷新', 'warning');
      await selectDialogueThread(threadId, { keepList: true });
      return;
    }
    if (code === 'subject_open') {
      var openId = error.error.details && error.error.details.thread_id;
      showToast('这家已经有一条没归档的对话，去那条接着说', 'warning');
      if (openId) openDialogueActivity(openId);
      return;
    }
    showToast('撤销失败：' + ((error && error.error && error.error.message) || (error && error.message) || '请重试'), 'error');
    return;
  }
  if (data && data.thread) {
    if (dialogueThread && dialogueThread.id === threadId) {
      dialogueThread = Object.assign({}, dialogueThread, data.thread);
    }
    reconcileDialogueListEntry(Object.assign({}, data.thread, dialogueThread && dialogueThread.id === threadId ? dialogueThread : {}));
  }
  showToast('已恢复，放回「等你」', 'success');
  await loadDialogue({ quiet: true });
  if (dialogueSelectedId === threadId) await selectDialogueThread(threadId, { keepList: true });
}

async function closeDialogueThread() {
  if (!dialogueThread) return;
  var threadId = dialogueThread.id;
  var seenRevision = dialogueThread.revision;
  var data;
  try {
    data = await api('/api/inbox/threads/' + encodeURIComponent(threadId) + '/close', {
      method: 'POST',
      body: JSON.stringify({ seen_revision: seenRevision, note: '' })
    });
  } catch (error) {
    if (error && error.error && error.error.code === 'thread_changed') {
      dialogueConflictNote = true;
      await selectDialogueThread(threadId, { keepList: true, keepConflict: true });
      showToast('有新消息，请先看', 'error');
      return;
    }
    showToast('归档失败：' + ((error && error.error && error.error.message) || (error && error.message) || '请重试'), 'error');
    return;
  }
  var returned = data && data.thread && data.thread.id === threadId ? data.thread : {};
  var closedThread = Object.assign({}, dialogueThread, returned, {
    status: 'closed', awaiting: 'none', closed_by: 'human',
    closed_summary: returned.closed_summary || '用户关闭', closed_at: returned.closed_at || new Date().toISOString()
  });
  if (dialogueThread && dialogueThread.id === threadId) dialogueThread = closedThread;
  reconcileDialogueListEntry(closedThread);
  if (dialogueSeen && dialogueSeen[threadId]) dialogueSeen[threadId] = dialogueSummaryState(closedThread);
  renderDialogueList();
  renderDialogueThread();
  showToastAction('已归档', 'success', '撤销', function() { undoDialogueArchive(threadId, seenRevision); });
  await loadDialogue({ quiet: true });
}

function pasteDialogueAttachment(event) {
  var items = (event.clipboardData && event.clipboardData.items) || [];
  for (var i = 0; i < items.length; i++) {
    if (items[i].kind !== 'file' || !/^image\//.test(items[i].type)) continue;
    var file = items[i].getAsFile();
    if (!file) continue;
    event.preventDefault();
    if (!file.name || file.name === 'image.png') {
      var ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      file = new File([file], '粘贴的图片-' + Date.now() + '.' + ext, { type: file.type });
    }
    sendDialogueAttachment(file, null);
    return false;
  }
  return true;
}

async function uploadDialogueAttachment(input) {
  var files = Array.from((input && input.files) || []);
  for (var i = 0; i < files.length; i++) await sendDialogueAttachment(files[i], null);
  if (input) input.value = '';
}

async function sendDialogueAttachment(file, input) {
  if (!file) return;
  var targetKey = dialogueCurrentDraftKey();
  dialogueUploading = true;
  if (dialogueThread || dialogueNoteMode) { renderDialogueThread(); focusDialogueReply(); }
  var form = new FormData();
  form.append('file', file);
  try {
    var response = await fetch('/api/inbox/uploads', { method: 'POST', body: form, credentials: 'same-origin' });
    var uploaded = await response.json().catch(function() { return {}; });
    if (!response.ok) throw new Error((uploaded && (uploaded.error || uploaded.message)) || '上传失败');
    if (uploaded.file_object_id) {
      var preview = '';
      if (/^image\//.test(file.type || '') && window.URL && URL.createObjectURL) {
        try { preview = URL.createObjectURL(file); } catch (error) { preview = ''; }
      }
      var attachment = { file_object_id: uploaded.file_object_id, name: uploaded.name || file.name, preview: preview };
      // 上传期间可能已经切到别的对话：附件跟着发起上传时的那份草稿走。
      if (targetKey && dialogueCurrentDraftKey() !== targetKey) {
        if (!dialogueDrafts[targetKey]) dialogueDrafts[targetKey] = { text: '', attachments: [] };
        dialogueDrafts[targetKey].attachments.push(attachment);
      } else {
        dialogueAttachments.push(attachment);
        dialogueStoreDraft();
      }
    } else {
      showToast('上传成功但未返回可用的附件编号。', 'error');
    }
  } catch (error) {
    showToast('附件上传失败：' + ((error && error.message) || '请重试'), 'error');
  } finally {
    dialogueUploading = false;
    if (input) input.value = '';
    if (dialogueThread || dialogueNoteMode) { renderDialogueThread(); focusDialogueReply(); }
  }
}

function removeDialogueAttachment(index) {
  var removed = dialogueAttachments.splice(index, 1)[0];
  if (removed && removed.preview && window.URL && URL.revokeObjectURL) URL.revokeObjectURL(removed.preview);
  dialogueStoreDraft();
  if (dialogueThread || dialogueNoteMode) renderDialogueThread();
  focusDialogueReply();
}

function focusDialogueReply() { var input = document.getElementById('dialogueReplyInput'); if (input) input.focus(); }
function focusDialogueRow(id) {
  var row = document.querySelector('.dialogue-row[data-dialogue-id="' + id + '"]');
  if (row) row.focus();
}
function focusDialogueList() {
  var row = document.querySelector('.dialogue-row.is-selected') || document.querySelector('.dialogue-row');
  if (row) row.focus();
}
function showDialogueList() {
  dialogueMobileView = 'list';
  var page = document.getElementById('page-dialogue');
  if (page) page.classList.remove('dialogue-thread-open');
  focusDialogueList();
}
async function reloadDialogueThread() {
  if (!dialogueSelectedId) return;
  dialogueConflictNote = null;
  await selectDialogueThread(dialogueSelectedId, { keepList: true });
}

function moveDialogueSelection(delta) {
  var list = orderedDialogueThreads();
  if (!list.length) return;
  var index = -1;
  for (var i = 0; i < list.length; i++) { if (list[i].id === dialogueSelectedId) { index = i; break; } }
  var next = index < 0 ? 0 : index + delta;
  if (next < 0) next = 0;
  if (next > list.length - 1) next = list.length - 1;
  if (index >= 0 && next === index) { focusDialogueList(); return; }
  selectDialogueThread(list[next].id, { focusList: true });
}

function dialogueKeydown(event) {
  var page = document.getElementById('page-dialogue');
  if (!page || !page.classList.contains('active')) return;
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  if (document.querySelector('.modal-overlay.show')) return;
  if (event.key === 'Escape') {
    if (isTypingTarget(event.target)) { event.target.blur(); event.preventDefault(); return; }
    if (page.classList.contains('dialogue-thread-open')) { event.preventDefault(); showDialogueList(); }
    return;
  }
  if (isTypingTarget(event.target)) return;
  if (event.key === 'j' || event.key === 'J') { event.preventDefault(); moveDialogueSelection(1); return; }
  if (event.key === 'k' || event.key === 'K') { event.preventDefault(); moveDialogueSelection(-1); return; }
  if (event.key === 'Enter') { event.preventDefault(); focusDialogueReply(); }
}
document.addEventListener('keydown', dialogueKeydown);

function updateTodayDialogueEntry() {
  var entry = document.getElementById('todayDialogueEntry');
  if (!entry) return;
  var count = dialogueAwaitingCount();
  var countEl = document.getElementById('todayDialogueCount');
  var labelEl = document.getElementById('todayDialogueLabel');
  if (countEl) setWritten(countEl, count);
  if (labelEl) labelEl.textContent = '条对话等你回复';
  // 没有等你回复的对话时整块不出现：没在用对话的成员看到的就是普通 CRM。
  entry.hidden = !count;
  entry.setAttribute('aria-label', count + ' 条对话等你回复');
}

function openTodayDialogueEntry() { switchPage('dialogue'); }
