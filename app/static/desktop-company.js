/* Desktop reader. Keep mutations in the existing customer forms and the AI
   conversation in the single capture panel. The reader itself only uses GETs. */
(() => {
  'use strict';
  if (!window.trosaDesktop?.isDesktop) return;
  const $ = id => document.getElementById(id);
  const modal = $('customerEditModal');
  if (!modal) return;
  const app = modal.querySelector('.cw-app'), top = app.querySelector('.cw-top');
  const narrow = matchMedia('(max-width: 739px)');
  const node = (tag, text = '', cls = '') => {
    const el = document.createElement(tag);
    el.textContent = text;
    if (cls) el.className = cls;
    if (tag === 'button') el.type = 'button';
    return el;
  };
  const action = (text, fn, cls) => {
    const el = node('button', text, cls);
    el.onclick = fn;
    return el;
  };
  const back = action('←', () => closeModal('customerEditModal'));
  back.id = 'companyBack';
  const title = node('div','','co-heading');
  const toggle = action('资料', () => showSide(!page.classList.contains('with-info')), 'co-toggle');
  toggle.setAttribute('aria-controls','companyInfo');
  const home = action('← 往来', () => overview(),'co-home');
  home.hidden = true;
  top.prepend(back, title, toggle, home);
  const page = node('section');
  page.id = 'companyOverview';
  page.hidden = true;
  page.innerHTML = `
    <section class="co-main">
      <div class="co-toolbar"><h2>往来</h2>
        <div class="co-find">
          <span id="companyFindCount" class="co-find-n" aria-live="polite"></span>
          <input type="search" id="companyFind" autocomplete="off" aria-label="搜索往来" hidden>
          <button type="button" id="companySearch" aria-controls="companyFind" aria-expanded="false" title="搜索往来" aria-label="搜索往来"></button>
        </div>
      </div>
      <div id="companyHistory" tabindex="0" aria-label="往来记录"></div>
      <div class="co-bottom">
        <button type="button" id="companyRecords">管理记录</button>
        <span class="co-staged" id="companyStaged" hidden><span class="co-staged-k">引用</span><span class="co-staged-text" id="companyStagedText"></span><button type="button" id="companyUncite" title="取消引用" aria-label="取消引用">×</button></span>
        <button type="button" id="companyAsk">问 AI ↗</button>
      </div>
    </section>
    <div id="companyDivider" role="separator" tabindex="0" aria-label="调整往来与资料宽度" aria-orientation="vertical" title="拖动调整宽度，双击复位"></div>
    <aside id="companyInfo" aria-label="公司资料"></aside>`;
  top.after(page);
  const history = $('companyHistory'), aside = $('companyInfo'), divider = $('companyDivider');
  const find = $('companyFind'), findCount = $('companyFindCount'), search = $('companySearch'), ask = $('companyAsk');
  const staged = $('companyStaged'), stagedText = $('companyStagedText'), uncite = $('companyUncite');
  const openPrices = new Set();
  const SEARCH_ICON = uiIcon('search'), CLOSE_ICON = uiIcon('close');
  search.innerHTML = SEARCH_ICON;
  let record, scope, selected, selection, selectedKey, locatedKey, pendingLocate, locateDraw, returnScroll, expanded = new Set(), mail;
  let wideSide = true, historyTop = 0, infoTop = 0, searchReturnTop = 0, paintedKey = '';
  history.onscroll = () => { if (history.clientHeight) historyTop = history.scrollTop; };
  aside.onscroll = () => { if (aside.clientHeight) infoTop = aside.scrollTop; };
  const live = () => scope && liveCustomerCache(scope) && modal.classList.contains('show');
  const clean = value => String(value ?? '').trim().replace(/<\/?(?:mark|strong|em|b|i)>/gi,'').replace(/<br\s*\/?>/gi,'\n');
  function showSide(on) {
    page.classList.toggle('with-info',on);
    if (!page.hidden && live()) {
      if (!narrow.matches || !on) renderHistory();
      if (on) aside.scrollTop = infoTop;
    }
    if (!narrow.matches) wideSide = on;
    toggle.setAttribute('aria-expanded',String(on));
    toggle.textContent = on && narrow.matches ? '往来' : '资料';
    toggle.title = on ? '收起资料' : '查看客户资料';
  }
  narrow.addEventListener('change', () => showSide(!narrow.matches && wideSide));
  let width, drag;
  try { width = Number(localStorage.getItem('trosa.company.width')) || 0; } catch {}
  function split(w = width) {
    const full = page.clientWidth;
    if (!full || narrow.matches) return;
    const min = 252, max = full - 368;
    const size = Math.round(Math.max(min, Math.min(max,w || full * 0.35)));
    page.style.setProperty('--info-width',size+'px');
    divider.setAttribute('aria-valuemin',full - max);
    divider.setAttribute('aria-valuemax',full - min);
    divider.setAttribute('aria-valuenow',full - size);
    return size;
  }
  function storeWidth(next) {
    width = next ? split(next) : 0;
    try { localStorage.setItem('trosa.company.width', String(width)); } catch {}
    split();
  }
  new ResizeObserver(() => { split(); paintCite(false); }).observe(page);
  divider.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    divider.setPointerCapture(e.pointerId);
    drag = { x:e.clientX, size:split(), id:e.pointerId };
  };
  divider.onpointermove = e => {
    if (drag?.id === e.pointerId) split(Math.max(1,drag.size+drag.x-e.clientX));
  };
  divider.onpointerup = e => {
    if (drag?.id === e.pointerId) storeWidth(Math.max(1,drag.size+drag.x-e.clientX));
  };
  divider.onlostpointercapture = () => { drag = null; split(); };
  divider.ondblclick = () => storeWidth(0);
  divider.onkeydown = e => {
    if (e.key === 'ArrowLeft') storeWidth(split()+16);
    else if (e.key === 'ArrowRight') storeWidth(split()-16);
    else if (e.key === 'Enter') storeWidth(0);
    else return;
    e.preventDefault(); e.stopPropagation();
  };
  function identity() {
    const c = record;
    const company = node('strong', c.company || c.name || '客户详情');
    if (company.textContent.length > 20) company.title = company.textContent;
    title.replaceChildren(company);
    if (c.country) title.append(node('span',countryDisplayName(c.country)));
    const site = customerWebsiteParts(c);
    if (site.url && /^https?:\/\//i.test(site.url)) {
      try {
        const url = new URL(site.url);
        if (url.hostname.includes('.') && !url.username && !url.password) {
          const link = node('a',site.host+' ↗');
          link.href = url.href; link.title = url.href; link.target = '_blank'; link.rel = 'noopener';
          title.append(link);
        }
      } catch { /* No external action on an invalid site. */ }
    }
  }
  function manage(tab, key) {
    page.hidden = true;
    modal.classList.remove('is-company');
    modal.setAttribute('aria-labelledby','customerEditTitle');
    home.hidden = false;
    back.hidden = title.hidden = toggle.hidden = true;
    switchCustomerSection(tab);
    modal.scrollTop = 0;
    if (key) {
      const row = [...modal.querySelectorAll('.cw-room [data-motion-key]')].find(el => el.dataset.motionKey === key);
      if (row) {
        row.scrollIntoView({block:'center'});
        row.tabIndex = -1;
        row.focus({preventScroll:true});
      }
    }
  }
  function openFilesForm() {
    if (modal.classList.contains('is-company')) manage('editTabFiles');
    setCwForm('customerFileCompose', true);
  }
  function overview() {
    if (!live()) return;
    record = _customerDetailCache;
    modal.setAttribute('aria-labelledby','companyTitle');
    modal.classList.add('is-company');
    home.hidden = true;
    page.hidden = back.hidden = title.hidden = toggle.hidden = false;
    modal.scrollTop = 0;
    identity(); renderInfo(); renderHistory(); split();
  }

  /* ---- Quote facts: only what the record itself states. Missing stays missing. ---- */
  const CUR_WORDS = '美元|美金|人民币|欧元|日元|港元|元|USD|EUR|CNY|RMB|GBP|JPY|HKD|AUD|SGD|IDR|CAD|CHF';
  const CUR_RE = new RegExp('(' + CUR_WORDS + ')\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)|([$€¥£])\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)|([0-9][0-9,]*(?:\\.[0-9]+)?)\\s*(' + CUR_WORDS + ')', 'gi');
  const pad2 = n => String(n).padStart(2,'0');
  function todayIso() { const d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth()+1) + '-' + pad2(d.getDate()); }
  function resolveValid(phrase, iso) {
    const src = String(phrase || '').trim();
    const d = String(iso || '').slice(0,10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!src || !d || /或|待定|暂定|预计|以.*为准/.test(src)) return '';
    const y = +d[1], mo = +d[2], day = +d[3];
    const mk = (Y,M,D) => {
      if (M < 1 || M > 12 || D < 1 || D > 31) return '';
      const dt = new Date(Date.UTC(Y, M-1, D));
      if (dt.getUTCFullYear() !== Y || dt.getUTCMonth() !== M-1 || dt.getUTCDate() !== D) return '';
      return Y + '-' + pad2(M) + '-' + pad2(D);
    };
    if (!mk(y,mo,day)) return '';
    if (/^(?:本|当|下个?)?月[底末]$/.test(src)) { const dt = new Date(Date.UTC(y, mo + (src.startsWith('下') ? 1 : 0), 0)); return dt.getUTCFullYear() + '-' + pad2(dt.getUTCMonth()+1) + '-' + pad2(dt.getUTCDate()); }
    let m = src.match(/下个?月(?:份)?\s*(\d{1,2})\s*[日号]/);
    if (m) return mo === 12 ? mk(y+1, 1, +m[1]) : mk(y, mo+1, +m[1]);
    m = src.match(/本月(?:份)?\s*(\d{1,2})\s*[日号]/);
    if (m) return mk(y, mo, +m[1]);
    m = src.match(/(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})/);
    if (m) return mk(+m[1], +m[2], +m[3]);
    m = src.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
    if (m) {
      const M = +m[1], D = +m[2];
      if (M < mo || (M === mo && D < day)) return '';
      return mk(y, M, D);
    }
    return '';
  }
  function dueLabel(iso) {
    const [y,m,d] = iso.split('-').map(Number);
    return y === new Date().getFullYear() ? m + '月' + d + '日' : y + '年' + m + '月' + d + '日';
  }
  function materialOf(before) {
    const tail = before.replace(/[\s（(【\[：:，,。；;、]+$/, '').replace(/(?:的)?(?:报价|单价|价格)$/, '').trim();
    const take = text => { const m = text.match(/([\u4e00-\u9fff]{1,4}(?:板|片|膜|管|棒|卷|材|料|件))$/); return m ? m[1] : ''; };
    const direct = take(tail);
    if (direct) return direct;
    const withoutThick = tail.replace(/\d+(?:\.\d+)?\s*(?:mm|cm|m|μm|um|毫米|厘米|微米)\s*$/i, '').trim();
    return withoutThick !== tail ? take(withoutThick) : '';
  }
  function parseQuoteFacts(body, date, type) {
    const entries = [];
    const iso = String(date || '').slice(0,10);
    for (const line of String(body || '').split('\n').map(s => s.trim()).filter(Boolean)) {
      CUR_RE.lastIndex = 0;
      const hits = [];
      let m;
      while ((m = CUR_RE.exec(line))) hits.push({ start:m.index, end:m.index+m[0].length, text:m[0].replace(/\s+/g,' ').trim() });
      for (let i = 0; i < hits.length; i++) {
        const hit = hits[i];
        const prevEnd = i ? hits[i-1].end : 0;
        const nextStart = i+1 < hits.length ? hits[i+1].start : line.length;
        const before = line.slice(prevEnd, hit.start).split(/[；;。]/).pop();
        const after = line.slice(hit.end, nextStart).split(/[；;。]/)[0];
        // Don't assign the previous price's terms to another specification.
        const separate = /[；;。]/.test(line.slice(prevEnd,hit.start));
        const segment = (i && !separate ? '' : before) + ' ' + after;
        const tm = before.match(/(\d+(?:\.\d+)?)\s*(mm|cm|m|μm|um|毫米|厘米|微米)/i);
        const thick = tm ? tm[1] + ' ' + tm[2].toLowerCase() : '';
        const spec = [thick, materialOf(before)].filter(Boolean).join(' ');
        const um = after.match(/^\s*(\/[A-Za-z\u4e00-\u9fff]+|每\s*[A-Za-z\u4e00-\u9fff]+|[A-Za-z\u4e00-\u9fff]+\s*\/\s*[A-Za-z\u4e00-\u9fff]+)/);
        const unit = um ? um[1].replace(/\s+/g,'') : '';
        const incoterm = segment.match(/\b(EXW|FCA|FAS|FOB|CFR|CIF|CPT|CIP|DAP|DPU|DDP)\b(?:\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)?))?/);
        const tax = incoterm ? '' : segment.match(/(不含税|含税|不含运费|含运费|包邮|不含邮)/);
        const terms = incoterm ? (incoterm[1] + (incoterm[2] ? ' ' + incoterm[2] : '')).trim() : tax ? tax[1] : '';
        const vm = segment.match(/(?:报价)?有效期(?:限)?\s*(?:至|到|为|：|:)?\s*([^，,。；;\n]+)/) || segment.match(/(?:有效至|有效到)\s*([^，,。；;\n]+)/) || segment.match(/\d+\s*天(?:内)?有效/);
        const valid = vm ? (vm[1] !== undefined ? vm[1] : vm[0]).trim() : '';
        const validDate = resolveValid(valid, iso);
        entries.push({ amount:hit.text, unit, spec, terms, valid, validDate, date:iso, expired:!!validDate && validDate < todayIso() });
      }
    }
    if (!entries.length && type === 'quote') entries.push({ amount:'', unit:'', spec:'', terms:'', valid:'', validDate:'', date:iso, expired:false });
    return entries;
  }
  function shortSpec(spec) {
    if (!spec) return '';
    const m = spec.match(/\d+(?:\.\d+)?\s*(?:mm|cm|m|μm|um|毫米|厘米|微米)/i);
    return m ? m[0].replace(/\s+/g,' ') : spec;
  }
  function quoteBlock(row) {
    const box = node('div','','co-quotes');
    for (const q of row.quotes) {
      const dl = node('dl','','co-quote');
      dl.setAttribute('aria-label','报价核对');
      const fact = (label,value,cls) => {
        const item = node('div','','co-fact' + (cls ? ' ' + cls : '') + (value ? '' : ' is-missing'));
        item.append(node('dt',label),node('dd',value || '未注明'));
        dl.append(item);
      };
      fact('规格',q.spec,'is-key');
      fact('金额',q.amount,'is-key');
      fact('单位',q.unit);
      fact('条款',q.terms);
      const due = node('div','','co-fact' + (q.valid ? '' : ' is-missing'));
      const dd = node('dd',q.valid || '未注明');
      if (q.valid && q.validDate) {
        const label = dueLabel(q.validDate);
        const literal = q.valid.replace(/\s/g,'');
        if (!literal.includes(label) && !literal.includes(q.validDate)) {
          const when = node('small',label,'co-due' + (q.expired ? ' is-over' : ''));
          when.title = '按记录日期 ' + q.date + ' 推算';
          dd.append(' ',when);
        }
        if (q.expired && row.quotes.length > 1) dd.append(' ',node('small','已过期','co-over'));
      }
      due.append(node('dt','有效期'),dd);
      dl.append(due);
      box.append(dl);
    }
    return box;
  }

  /* ---- Search, citation and the one hand-drawn stroke. ---- */
  function normOf(text) {
    let norm = '', map = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (/\s/.test(ch)) continue;
      const low = ch.toLowerCase();
      for (let k = 0; k < low.length; k++) { norm += low[k]; map.push(i); }
    }
    return { norm, map };
  }
  function matchRanges(text, needle) {
    if (!needle) return [];
    const { norm, map } = normOf(text);
    const out = [];
    let from = 0;
    while (from <= norm.length - needle.length) {
      const at = norm.indexOf(needle, from);
      if (at < 0) break;
      out.push([map[at], map[at + needle.length - 1] + 1]);
      from = at + needle.length;
    }
    return out;
  }
  function fillHits(el, text, needle) {
    text = String(text ?? '');
    if (!needle || !text) { el.append(text); return el; }
    const hits = matchRanges(text, needle);
    if (!hits.length) { el.append(text); return el; }
    let pos = 0;
    for (const [s,e] of hits) {
      if (s > pos) el.append(text.slice(pos,s));
      el.append(node('mark',text.slice(s,e),'co-hit'));
      pos = e;
    }
    if (pos < text.length) el.append(text.slice(pos));
    return el;
  }
  const INK_SVG = '<svg class="co-ink" viewBox="0 0 120 9" preserveAspectRatio="none" focusable="false" aria-hidden="true"><path class="co-ink-press" pathLength="100" d="M1.4 6.3C2.4 4.7 5.6 4.1 8.4 5"/><path class="co-ink-line" pathLength="100" d="M2.6 5.5C20 4.2 42 4.9 64 4.4C86 3.9 103 4.6 116.4 3.5"/><path class="co-ink-lift" pathLength="100" d="M109.5 2.2C113 2.7 116.2 3.6 118.6 5.3"/></svg>';
  function inkSvg(cls, draw) {
    const holder = document.createElement('span');
    holder.innerHTML = INK_SVG;
    const svg = holder.firstChild;
    if (cls) svg.classList.add(...cls.split(' '));
    if (draw) svg.classList.add('is-drawing');
    return svg;
  }
  function pointOffset(root, target, offset) {
    if (target === root || (target.nodeType === 1 && target.contains(root))) {
      const r = document.createRange();
      r.setStart(root, 0);
      try { r.setEnd(target, Math.min(offset, target === root ? root.childNodes.length : target.childNodes.length)); } catch { return -1; }
      return r.toString().length;
    }
    let total = 0, n;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while ((n = walker.nextNode())) {
      if (n === target) return total + offset;
      total += n.nodeValue.length;
    }
    if (target.nodeType === 1 && root.contains(target)) {
      const r = document.createRange();
      try { r.setStart(root, 0); r.setEnd(target, offset); } catch { return -1; }
      return r.toString().length;
    }
    return -1;
  }
  function pointAtOffset(root, offset) {
    let total = 0, last = null, n;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while ((n = walker.nextNode())) {
      const len = n.nodeValue.length;
      if (offset <= total + len) return { node:n, offset:Math.max(0, offset - total) };
      total += len; last = n;
    }
    return last ? { node:last, offset:last.nodeValue.length } : null;
  }
  function pickFromSelection(row, original) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!original.contains(range.startContainer) || !original.contains(range.endContainer)) return;
    let a = pointOffset(original, range.startContainer, range.startOffset);
    let b = pointOffset(original, range.endContainer, range.endOffset);
    if (a < 0 || b < 0) return;
    if (a > b) [a,b] = [b,a];
    while (a < b && /\s/.test(row.text[a])) a++;
    while (b > a && /\s/.test(row.text[b-1])) b--;
    if (b > a) choose(row, a, b);
  }
  function choose(row, start, end) {
    const raw = row.text.slice(start, end);
    const text = raw.trim();
    if (!text) return;
    start += raw.indexOf(text);
    end = start + text.length;
    const clipped = text.length > 500 ? text.slice(0,499).replace(/[\uD800-\uDBFF]$/,'') + '…' : text;
    selection = { key:row.key, start, end:start + clipped.length };
    selected = { author:[row.date.slice(0,10),row.label].filter(Boolean).join(' · ').slice(0,40), text:clipped };
    selectedKey = row.key;
    updateStaged();
    paintCite(true);
  }
  function updateStaged() {
    ask.textContent = selected ? '引用提问 ↗' : '问 AI ↗';
    ask.title = selected ? '引用选中的原文问 AI' : '打开这家公司的 AI 对话';
    staged.hidden = !selected;
    stagedText.textContent = selected ? selected.text.replace(/\s+/g,' ') : '';
    stagedText.title = selected ? selected.author + ' · ' + selected.text : '';
  }
  function clearChoice() {
    selected = selection = selectedKey = null;
    paintedKey = '';
    updateStaged();
    paintCite(false);
  }
  function alignSelection(p) {
    if (!selection || !selected) return false;
    const plain = p.textContent || '';
    const want = selected.text.endsWith('…') ? selected.text.slice(0,-1) : selected.text;
    if (plain.slice(selection.start, selection.start + want.length) === want) return true;
    const at = plain.indexOf(want);
    if (at < 0) return false;
    selection.start = at;
    selection.end = at + selected.text.length;
    return true;
  }
  function paintCite(animate) {
    history.querySelectorAll('.co-ink-layer').forEach(el => el.remove());
    history.querySelectorAll('article').forEach(el => el.classList.toggle('is-cited', el.dataset.key === selectedKey));
    if (!selection) { paintedKey = ''; return; }
    const art = [...history.children].find(el => el.dataset.key === selection.key);
    const p = art?.querySelector('p.co-text');
    if (!p) return;
    if (!alignSelection(p)) { clearChoice(); return; }
    const a = pointAtOffset(p, selection.start);
    const b = pointAtOffset(p, selection.end);
    if (!a || !b) return;
    const range = document.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    const base = art.getBoundingClientRect();
    const raw = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 2).sort((a,b) => a.top - b.top || a.left - b.left);
    const rects = [];
    for (const r of raw) {
      const last = rects[rects.length - 1];
      if (last && Math.abs(last.top - r.top) < 4 && r.left <= last.right + 6) {
        last.right = Math.max(last.right, r.right);
        last.bottom = Math.max(last.bottom, r.bottom);
      } else rects.push({ left:r.left, right:r.right, top:r.top, bottom:r.bottom });
    }
    if (!rects.length) return;
    const sig = selection.key + ':' + selection.start + ':' + selection.end;
    const draw = !!animate && paintedKey !== sig && shouldAnimateLists();
    paintedKey = sig;
    const layer = node('span','','co-ink-layer');
    layer.setAttribute('aria-hidden','true');
    for (const rect of rects) {
      const svg = inkSvg('', draw);
      const left = Math.max(0, Math.round(rect.left - base.left - 3));
      const right = Math.min(base.width, Math.round(rect.right - base.left + 3));
      const w = Math.max(14, right - left);
      svg.style.left = left + 'px';
      svg.style.top = Math.round(rect.bottom - base.top - 5) + 'px';
      svg.style.width = w + 'px';
      svg.style.setProperty('--co-line-len', w + 'px');
      layer.append(svg);
    }
    art.append(layer);
  }

  /* ---- Info column ---- */
  function infoSection(label,tab) {
    const box = node('section');
    const head = node('div','','co-subhead');
    const more = action('↗',()=>manage(tab));
    more.title = '管理'+label;
    more.setAttribute('aria-label',more.title);
    head.append(node('h3',label),more);
    box.append(head); aside.append(box);
    return box;
  }
  const tasks = () => (record.tasks || record.reminders || []).filter(t=>!t.is_done);
  const taskText = t => t.title || t.task_title || t.content || '待办';
  function fileButton(file) {
    const button = action((file.original_name || file.filename || '附件')+' ↗',
      () => openCustomerFile(file.id,_customerFileOpenMode(file.original_name || file.filename)), 'co-file');
    if (file.missing) { button.disabled = true; button.textContent = (file.original_name || '附件')+' · 缺失'; }
    return button;
  }
  function contactRelation(person) {
    const name = person?.name;
    if (!name) return null;
    const rows = timeline().filter(r => !r.task && !r.file && !r.mail && r.person === name);
    if (!rows.length) return null;
    const order = [], counts = new Map(), specs = [];
    for (const r of rows) {
      const k = r.kindLabel || '沟通';
      if (!counts.has(k)) { counts.set(k,0); order.push(k); }
      counts.set(k,counts.get(k)+1);
      if (k === '报价') for (const q of r.quotes || []) { const s = shortSpec(q.spec); if (s && !specs.includes(s)) specs.push(s); }
    }
    const text = order.map(k => k + ' ' + counts.get(k)).join(' · ') + (specs.length ? ' · ' + specs.join('、') : '');
    return { text, key: rows[0].key };
  }
  // A preview stops at an existing paragraph or sentence. The original stays untouched.
  function notePreview(text) {
    const chars = Array.from(text);
    if (chars.length <= 165) return text;
    const start = chars.slice(0,125).join('');
    const paragraph = start.lastIndexOf('\n\n');
    if (paragraph >= 58) return start.slice(0,paragraph);
    const ends = [...start.matchAll(/[。！？…](?:[」”])?|[.!?](?=\s)|\n/gu)];
    const last = ends.pop();
    if (last && last.index>=52) return start.slice(0,last.index+last[0].length).trimEnd();
    return start.trimEnd()+'…';
  }
  function renderNote(section, text, wasOpen) {
    const preview = notePreview(text);
    const body = node('div','','co-prose');
    body.id='coNoteText';
    const full = preview !== text;
    const more = action('',()=>{
      const opening = more.getAttribute('aria-expanded') !== 'true';
      paint(opening);
      if (!opening) aside.scrollTop=0;
    },'co-read-note');
    more.setAttribute('aria-controls',body.id);
    const label = node('span');
    more.append(label,inkSvg('co-note-stroke',false));
    function paint(on) {
      body.replaceChildren(...(on ? text : preview).split(/\n{2,}/).map(paragraph=>node('p',paragraph)));
      more.setAttribute('aria-expanded',String(on));
      label.textContent = on ? '收起' : '展开全文';
    }
    paint(full && wasOpen);
    section.append(body);
    if (full) section.querySelector('.co-subhead').append(more);
  }
  function renderInfo() {
    const c = record;
    const pos = infoTop;
    const wasOpen = aside.dataset.noteOwner===String(c.id) && !!aside.querySelector('.co-read-note[aria-expanded=true]');
    aside.dataset.noteOwner=String(c.id);
    aside.replaceChildren();
    const paragraphs = [c.profile, c.industry || c.field, c.notes].map(value=>clean(value)
      .replace(/【客户背调(?:[ \t]+\d{4}-\d{2}-\d{2})?】|【\/客户背调】/g,'')
      .replace(/\r\n?/g,'\n').trim()).filter(Boolean);
    const text = [...new Set(paragraphs)].join('\n\n');
    const profile = infoSection(text || c.customer_judgment ? '概况' : '补充资料','editTabBasic');
    if (text) renderNote(profile,text,wasOpen);
    if (c.customer_judgment && !paragraphs.includes(clean(c.customer_judgment))) {
      profile.append(node('p',clean(c.customer_judgment),'co-judgment'));
    }
    const contacts = c.contacts || (c.primary_contact ? [c.primary_contact] : []);
    const missing = [];
    if (contacts.length) {
      const box = infoSection('联系人','editTabContacts');
      for (const person of contacts) {
        const part = node('div','','co-contact');
        part.dataset.person = person.name || '';
        part.append(node('b',person.name || '联系人'));
        const role = person.title || person.position || person.role;
        if (role) part.append(node('span',role));
        for (const [value,scheme] of [[person.email,'mailto:'],[person.phone,'tel:'],[person.whatsapp,'']]) {
          if (!value || (value===person.phone && !scheme)) continue;
          const line = node(scheme?'a':'small',scheme?value:'WhatsApp · '+value);
          if (scheme) line.href=scheme+value;
          part.append(line);
        }
        const rel = contactRelation(person);
        if (rel) {
          const button = action(rel.text, () => locateRow(rel.key), 'co-rel');
          button.title = '查看 ' + (person.name || '联系人') + ' 的往来';
          button.setAttribute('aria-label', button.title + '：' + rel.text);
          part.append(button);
        }
        box.append(part);
      }
    } else missing.push(['联系人','editTabContacts']);
    if (tasks().length) {
      const box = infoSection('待办','editTabTasks');
      for (const item of tasks()) {
        const button=action('',()=>manage('editTabTasks',customerTaskMotionKey(item)),'co-task');
        const iso = item.remind_date?.slice(0,10) || '';
        const stamp = node('time',iso === todayIso() ? '今天' : /^\d{4}-\d{2}-\d{2}$/.test(iso) ? dueLabel(iso) : iso);
        stamp.title = iso;
        button.append(stamp,node('span',taskText(item)));
        const why = clean(item.reason || '');
        button.title = why && why !== taskText(item) ? why : taskText(item);
        if (why) button.setAttribute('aria-description',why);
        box.append(button);
      }
    } else missing.push(['待办','editTabTasks']);
    if (c.files?.length) {
      const box = infoSection('文件','editTabFiles');
      for (const file of c.files) box.append(fileButton(file));
    } else missing.push(['文件','editTabFiles']);
    const extra=node('div','','co-extra');
    for (const [name,tab] of missing) {
      const field = {editTabContacts:'contacts', editTabTasks:'tasks', editTabFiles:'files'}[tab];
      const failed = !Array.isArray(c[field]) && !_customerSectionLoads[tab];
      extra.append(action((failed?'重试 · ':'+ ')+name,()=>failed ? readSection(tab) : manage(tab)));
    }
    if (missing.length) aside.append(extra);
    for (const [field,tab,label] of [['contacts','editTabContacts','联系人'],['tasks','editTabTasks','待办']]) {
      if (!Array.isArray(c[field]) && !_customerSectionLoads[tab] && !missing.some(m=>m[1]===tab)) {
        aside.append(action('重试读取全部'+label,()=>readSection(tab)));
      }
    }
    aside.scrollTop=pos;
  }
  function focusContact(name) {
    if (!live() || !name) return;
    if (!page.classList.contains('with-info')) showSide(true);
    const card = [...aside.querySelectorAll('.co-contact')].find(el => el.dataset.person === name);
    if (!card) return;
    card.scrollIntoView({block:'nearest'});
    card.classList.remove('is-flash');
    void card.offsetWidth;
    card.classList.add('is-flash');
    clearTimeout(card._flash);
    card._flash = setTimeout(() => card.classList.remove('is-flash'), 1500);
  }
  function locateRow(key) {
    if (!live() || !key) return;
    if (!find.hidden) closeSearch(false);
    locatedKey = key;
    pendingLocate = key;
    locateDraw = true;
    if (narrow.matches && page.classList.contains('with-info')) showSide(false);
    else renderHistory();
  }
  function prefetch(id, signal) {
    const requests = {};
    for (const [tab, section] of Object.entries({editTabContacts:'contacts',editTabTasks:'tasks',editTabFiles:'files'})) {
      requests[tab] = api('/api/customers/'+id+'/'+section, {silentError:true,signal})
        .then(data=>({data}),error=>({error}));
    }
    return requests;
  }
  let sectionFrame;
  async function readSection(tab, prefetched) {
    const request = scope;
    await loadCustomerSection(tab, prefetched);
    if (scope!==request || !live()) return;
    cancelAnimationFrame(sectionFrame);
    sectionFrame = requestAnimationFrame(() => {
      if (scope===request && live()) { renderInfo(); renderHistory(); }
    });
  }

  /* ---- Timeline ---- */
  function timeline() {
    const all = [];
    for (const row of record.timeline_items || []) {
      if (row.customer_id && Number(row.customer_id)!==Number(record.id)) continue;
      const key = customerTimelineKey(row);
      const date = row.date || row.follow_date || row.sent_date || '';
      if (row.type === 'outreach') {
        const item = mail?.find(m=>String(m.id)===String(row.id)) || row;
        const bounced = [item.reply_status,row.delivery_status,row.reply_status].includes('bounced');
        const subject = clean(item.subject || '').split('\n').map(s=>s.trim()).find(Boolean)
          || clean(item.body || item.content || '').split('\n').map(s=>s.trim()).find(Boolean);
        all.push({key,date,label:bounced?'邮件退信':'我方邮件',text:subject || '未保存正文',mail:true});
        if (!bounced && item.reply_content && (item!==row || item.reply_date || item.reply_status==='replied')) all.push({key:key+'-reply',date:item.reply_date || '',label:'客户回信',text:clean(item.reply_content),mail:true});
        continue;
      }
      const kind = ['whatsapp','email','phone','meeting','quote','sample','outreach_bounced','task_completed'].includes(row.activity_type)
        ? communicationTypeLabel(row.activity_type) : '';
      const events = (Array.isArray(row.deal_events) ? row.deal_events : []).map(k=>({quote:'报价',sample:'寄样',pi:'形式发票'})[k]).filter(Boolean);
      const person = row.contact_name || (row.contact_id && record.contacts?.find(p=>Number(p.id)===Number(row.contact_id))?.name) || '';
      const direction = {inbound:'收到',outbound:'发出',two_way:'沟通'}[row.direction];
      const who = row.activity_type === 'outreach_bounced' ? '' : direction || (row.activity_type==='customer_reply' ? '客户回复' : '');
      const detail = [...new Set([kind,...events].filter(Boolean))].join(' · ');
      const actionLabel = who === '收到' && row.activity_type==='customer_reply' ? ['回复',detail].filter(Boolean).join(' · ') :
        detail && who === '发出' ? '我方' + detail : [who,detail].filter(Boolean).join(' · ');
      const label = [person,actionLabel,interactionSourceLabel(row.source)].filter(Boolean).join(' · ') || '沟通';
      const body = clean(row.content);
      const text = [body,row.result && '结果 · '+clean(row.result),row.next_plan && '下一步 · '+clean(row.next_plan)].filter(Boolean).join('\n');
      const quotes = parseQuoteFacts(body, date, row.activity_type);
      const isQuote = row.activity_type === 'quote' || events.includes('报价') || quotes.some(q=>q.amount && q.unit && (q.terms || q.valid));
      const kindLabel = row.activity_type === 'customer_reply' ? '回复' : kind || (row.direction === 'outbound' ? '发出' : row.direction === 'inbound' ? '回复' : '沟通');
      all.push({key,date,label,text,person,kindLabel,quotes:isQuote ? quotes : null});
    }
    for (const t of tasks()) all.push({key:'task-'+t.id,date:t.remind_date || '',label:'待办',text:[taskText(t),t.reason].filter(Boolean).join('\n'),task:t});
    for (const f of record.files || []) all.push({key:'file-'+f.id,date:f.created_at || '',label:'文件',text:f.original_name || f.filename || '',file:f});
    all.sort((a,b)=>String(b.date).slice(0,10).localeCompare(String(a.date).slice(0,10)));
    const last = all.findIndex(r=>!r.file && !r.task && !r.label.includes('退信') && !r.label.includes('完成任务'));
    if (last>0) all.unshift(...all.splice(last,1));
    return all;
  }
  function historyArticle(row, needle) {
    const article = node('article');
    article.dataset.key = row.key;
    if (row.key === locatedKey) article.classList.add('is-located');
    if (row.key === selectedKey) article.classList.add('is-cited');
    if (row.quotes) article.classList.add('is-quote');
    const head = node('div','','co-byline');
    const iso = row.date.slice(0,10);
    const dateText = !needle && /^\d{4}-\d{2}-\d{2}$/.test(iso) ? dueLabel(iso) : iso;
    const time = node('time');
    time.title = iso;
    if (iso) time.dateTime = iso;
    if (row.key === locatedKey) {
      const loc = node('span','','co-loc');
      fillHits(loc, dateText, needle);
      loc.append(inkSvg('co-loc-ink', locateDraw && shouldAnimateLists()));
      time.append(loc);
    } else fillHits(time, dateText, needle);
    head.append(time);
    const label = node('b');
    const hasContact = row.person && record.contacts?.some(p=>p.name===row.person);
    if (hasContact) {
      const who = action(row.person, () => focusContact(row.person), 'co-person');
      who.title = '查看联系人 ' + row.person;
      who.setAttribute('aria-label', who.title);
      if (needle && row.person.toLowerCase().replace(/\s/g,'').includes(needle)) who.classList.add('co-hit');
      label.append(who);
      fillHits(label, row.label.slice(row.person.length), needle);
    } else fillHits(label, row.label, needle);
    head.append(label);
    const overdue = row.quotes?.filter(q=>q.expired);
    if (overdue?.length) {
      const mixed = overdue.length !== row.quotes.length;
      const warning = node('small',mixed ? overdue.length + ' 项过期' : '已过期','co-over');
      warning.title = overdue.map(q=>[q.spec,q.amount,q.validDate].filter(Boolean).join(' · ')).join('\n');
      head.append(warning);
    }
    if (row.quotes?.length) {
      const togglePrice = action('核对', () => {
        if (openPrices.has(row.key)) openPrices.delete(row.key);
        else openPrices.add(row.key);
        const on = openPrices.has(row.key);
        togglePrice.setAttribute('aria-expanded', String(on));
        article.querySelector('.co-quotes').hidden = !on;
        paintCite(false);
      },'co-review');
      togglePrice.title = '核对报价明细';
      togglePrice.setAttribute('aria-expanded',String(openPrices.has(row.key)));
      head.append(togglePrice);
    }
    if (!row.file) {
      const cite = action('引用',()=>{
        if (selectedKey!==row.key || !selection || selection.start!==0 || selection.end < row.text.length) choose(row,0,row.text.length);
        openChat();
      },'co-cite');
      cite.title='引用这条原文问 AI';
      cite.setAttribute('aria-label',cite.title);
      head.append(cite);
    }
    if (row.task) {
      const go=action('查看',()=>manage('editTabTasks',row.key),'co-task-open');
      head.append(go);
    }
    article.append(head);
    if (row.file) {
      article.append(fileButton(row.file));
      return article;
    }
    const original=node('p','',row.mail?'co-mail co-text':'co-text');
    // Keep the authored text intact, including offsets for range selection.
    if (!needle && row.quotes?.length) {
      let pos = 0;
      for (const q of row.quotes) {
        if (!q.amount) continue;
        const start = row.text.indexOf(q.amount,pos);
        if (start < 0) continue;
        original.append(row.text.slice(pos,start));
        const end = start + q.amount.length;
        pos = end + (q.unit && row.text.startsWith(q.unit,end) ? q.unit.length : 0);
        original.append(node('strong',row.text.slice(start,pos)));
      }
      original.append(row.text.slice(pos));
    } else fillHits(original,row.text,needle);
    if (row.mail && row.text.length>120) original.title=row.text.replace(/\s+/g,' ').slice(0,240);
    original.onmouseup=()=>pickFromSelection(row,original);
    original.ondblclick=()=>requestAnimationFrame(()=>pickFromSelection(row,original));
    article.append(original);
    if (row.quotes?.length) {
      const facts = quoteBlock(row);
      facts.hidden = !openPrices.has(row.key);
      article.append(facts);
    }
    const short=!row.mail && (row.text.length>230 || row.text.split('\n').length>5);
    if (short && !expanded.has(row.key)) original.classList.add('co-short');
    if (short) {
      const more=action(expanded.has(row.key)?'收起':'展开',()=>{
        const open=original.classList.toggle('co-short')===false;
        if(open)expanded.add(row.key);else expanded.delete(row.key);
        more.textContent=open?'收起':'展开';
        paintCite(false);
      },'co-expand');
      article.append(more);
    }
    return article;
  }
  function renderHistory() {
    const pos=historyTop;
    const needle=find.value.trim().toLowerCase().replace(/\s/g,'');
    const sideVisible = !narrow.matches && page.classList.contains('with-info');
    const items=timeline().filter(row=>{
      if (!needle) return !sideVisible || (!row.task && !row.file) || row.key===locatedKey;
      return [row.label,row.text,row.date].join('').toLowerCase().replace(/\s/g,'').includes(needle);
    });
    findCount.textContent = needle && items.length ? items.length+' 条' : '';
    const frag=document.createDocumentFragment();
    for (const row of items) frag.append(historyArticle(row,needle));
    if (!items.length) frag.append(node('p',needle?'没有匹配的往来':'暂无往来','co-empty'));
    if (record.timeline_pagination?.has_next) {
      const more=action('加载更早的往来',async()=>{
        more.disabled=true;
        const request=scope;
        await loadMoreCustomerTimeline();
        if(scope===request && live()) { renderHistory(); readMail(); }
      },'co-more');
      frag.append(more);
    }
    history.replaceChildren(frag);
    history.scrollTop=pos;
    if (pendingLocate) {
      const row=[...history.children].find(el=>el.dataset.key===pendingLocate);
      pendingLocate='';
      if (row) { row.scrollIntoView({block:'center'}); historyTop=history.scrollTop; }
    }
    locateDraw=false;
    paintCite(false);
  }
  async function readMail() {
    if (mail || !record.outreach_emails?.length) return;
    const request=scope;
    try {
      const data=await api('/api/customers/'+record.id+'/outreach',{silentError:true});
      if(scope!==request || !live() || !Array.isArray(data)) return;
      mail=data.filter(m=>Number(m.customer_id)===Number(record.id));
      renderHistory();
    } catch { /* The stored timeline remains available. */ }
  }
  function closeSearch(restore) {
    const wasOpen = !find.hidden;
    find.value=''; find.hidden=true;
    findCount.textContent='';
    search.setAttribute('aria-expanded','false');
    search.innerHTML=SEARCH_ICON;
    search.title=search.dataset.tip='搜索往来'; search.setAttribute('aria-label','搜索往来');
    if (restore && record) { historyTop=searchReturnTop; renderHistory(); }
    return wasOpen;
  }
  function toggleSearch(on) {
    if (on) {
      if (find.hidden) searchReturnTop = history.scrollTop;
      find.hidden=false;
      search.setAttribute('aria-expanded','true');
      search.innerHTML=CLOSE_ICON;
      search.title=search.dataset.tip='关闭搜索'; search.setAttribute('aria-label','关闭搜索');
      find.focus(); find.select();
    } else if (closeSearch(true)) {
      search.focus();
    }
  }
  async function openChat() {
    if (!live()) return;
    const id = Number(record.id);
    const quote = selected;
    try {
      await window.trosaDesktop.openQuickCapture({customerId:id,askAI:true,...(quote?{quote:{author:quote.author,text:quote.text}}:{})});
      if (record?.id === id && selected===quote) clearChoice();
    } catch { showToast('暂时不能打开对话，请重试','error'); }
  }
  function detailIsTop() {
    const open = [...document.querySelectorAll('.modal-overlay.show')].filter(el => el.getClientRects().length);
    return !open.length || open[open.length - 1] === modal;
  }
  search.onclick=()=>toggleSearch(find.hidden);
  find.oninput=()=>{ historyTop=0; renderHistory(); };
  ask.onclick=openChat;
  uncite.onclick=()=>{ clearChoice(); history.focus({preventScroll:true}); };
  $('companyRecords').onclick=()=>manage('editTabOutreach');
  window.addEventListener('keydown',e=>{
    if (!live() || page.hidden || !modal.classList.contains('is-company') || !detailIsTop()) return;
    if ((e.metaKey||e.ctrlKey) && e.key.toLowerCase()==='f') {if(narrow.matches)showSide(false);toggleSearch(true)}
    else if(e.key==='Escape' && selected) clearChoice();
    else if(e.key==='Escape' && !find.hidden) toggleSearch(false);
    else if(e.key==='Escape' && narrow.matches && page.classList.contains('with-info')) showSide(false);
    else return;
    e.stopPropagation(); e.preventDefault();
  },true);
  function reset() {
    page.hidden=true;
    title.hidden=back.hidden=toggle.hidden=home.hidden=true;
    modal.classList.remove('is-company');
    scope=record=mail=null;
    modal.setAttribute('aria-labelledby','customerEditTitle');
    find.value=''; find.hidden=true; search.setAttribute('aria-expanded','false');
    search.innerHTML=SEARCH_ICON; search.title=search.dataset.tip='搜索往来'; search.setAttribute('aria-label','搜索往来');
    findCount.textContent='';
    history.replaceChildren(); aside.replaceChildren(); title.replaceChildren();
    historyTop=infoTop=searchReturnTop=0;
    locatedKey=pendingLocate=null; locateDraw=false; paintedKey='';
    expanded.clear(); openPrices.clear(); clearChoice();
  }
  function open(c,key,sections) {
    record=c; scope=beginCustomerScope(c.id);
    returnScroll=$('ledgerScroll')?.scrollTop;
    back.title=customerWorkspaceReturnsToday()?'回到今天':currentPage==='customers'?'返回客户列表':'返回';
    back.setAttribute('aria-label',back.title);
    title.id='companyTitle';
    locatedKey=key || null;
    pendingLocate=key || '';
    locateDraw=!!key;
    showSide(!narrow.matches && wideSide);
    for(const tab of Object.keys(sections)) readSection(tab, sections[tab]);
    overview();
    readMail();
  }
  function leaving() {
    const pos=returnScroll;
    scope=null;
    modal.setAttribute('aria-labelledby','customerEditTitle');
    if (currentPage==='customers' && pos!=null) requestAnimationFrame(()=>{if($('ledgerScroll'))$('ledgerScroll').scrollTop=pos;});
  }
  reset();
  function refresh() {
    if (live() && !page.hidden) {
      record = _customerDetailCache;
      identity(); renderHistory(); renderInfo(); readMail();
    }
  }
  window.desktopCompany={open,reset,leaving,refresh,prefetch,openFilesForm};
})();
