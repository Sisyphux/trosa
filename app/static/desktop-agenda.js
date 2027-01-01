// The existing tide owns the rows and timezone arithmetic. Keep the editor
// outside its keyed refresh so typing and async replies survive a reflow.
if (window.trosaDesktop?.isDesktop) window.deskAgenda = (() => {
  const drafts = new Map();
  // 未定结果的发送尝试：同一次请求的原身份（会话、版本、幂等键、原文、引用、
  // 附件）跟着草稿走。响应丢失后原样重试才能让服务端认出是同一次；换客户或
  // 改写内容则另起一次。
  const attempts = new Map();
  const saving = new Set();
  const suggestionTask = new Map();
  const customerContacts = new Map();
  // 这家客户现在有哪些待办：建议带 task_id 时用它核对目标是哪一条、还在不在。
  const customerTasks = new Map();
  const dock = document.getElementById('todayDock');
  const list = document.getElementById('todayReminders');
  const recovered = document.createElement('section');
  recovered.className = 'agenda-recovered';
  document.querySelector('#todayRoom .tide-body').before(recovered);
  let wanted = null;
  let lateOpen = false;
  let inbox, epoch = 0;
  const editor = document.createElement('section');
  editor.className = 'agenda-editor';
  dock.append(editor);
  const day = r => String(r.remind_date || '').slice(0,10);
  function reset() {
    attempts.clear();
    cancelMotion();
    epoch++;
    lastDay = null;
    window.deskAgenda.todayReturn = null;
    inbox = null;
    lateOpen = false;
    for (const d of drafts.values()) for (const a of d.attachments || []) if (a?.preview && typeof URL !== 'undefined' && URL.revokeObjectURL) { try { URL.revokeObjectURL(a.preview); } catch {} }
    drafts.clear();
    suggestionTask.clear();
    customerContacts.clear();
    customerTasks.clear();
    wanted = null;
    recovered.replaceChildren();
    saving.clear();
    editor.replaceChildren();
    list.classList.remove('show-late');
    document.querySelector('.desk-filter .desk-working')?.click();
  }
  function locate(id) {
    wanted = Number(id);
    _deskDate = '';
    _tidePreview = null;
    document.querySelector('.desk-filter .desk-working')?.click();
  }
  function recorded() {
    // The inline chat keeps an unsent message as its own draft; an external save
    // should not wipe what the person was about to ask.
  }
  // A failed send keeps what it actually asked for. The draft text alone is not
  // enough: the quote, the images and the task header were part of the request
  // the server may already have written.
  function attemptKey(customerId) { return 'send:' + customerId; }
  function attemptOf(customerId) {
    const a = attempts.get(attemptKey(customerId));
    return a && Array.isArray(a.files) ? a : null;
  }
  function saveAttempt(customerId, attempt) {
    if (!attempt) attempts.delete(attemptKey(customerId));
    else attempts.set(attemptKey(customerId), attempt);
  }
  function attemptMatches(a, parts) {
    if (!a) return false;
    return a.customerId === parts.customerId && a.text === parts.text && a.outbound === parts.outbound &&
      (a.quote?.text || '') === (parts.quote?.text || '') && (a.quote?.author || '') === (parts.quote?.author || '') &&
      JSON.stringify(a.files) === JSON.stringify(parts.files);
  }
  function sameRequestCopy(a) {
    return JSON.parse(JSON.stringify(a));
  }
  // 核对用：直接读这家客户最新的会话。响应丢失后判断上一次到底写没写进去。
  async function readThreadFor(customerId, threadId) {
    let id = threadId ? String(threadId) : '';
    if (!id) {
      const list = await api('/api/inbox/threads?status=all&subject=' + encodeURIComponent('customer:' + customerId) + '&limit=1', {silentError:true, retryAttempts:1});
      id = String((list?.threads || [])[0]?.id || '');
      if (!id) return null;
    }
    const full = (await api('/api/inbox/threads/' + encodeURIComponent(id), {silentError:true, retryAttempts:1}))?.thread;
    if (!full || full.id !== id || full.subject !== 'customer:' + customerId) return null;
    return full;
  }
  function threadHasKey(thread, key) {
    if (!thread || !key) return false;
    return (thread.messages || []).some(m => m.role === 'human' && m.idempotency_key && String(m.idempotency_key) === String(key));
  }
  function revokeDraftFiles(draft) {
    for (const a of draft.attachments || []) if (a?.preview && typeof URL !== 'undefined' && URL.revokeObjectURL) { try { URL.revokeObjectURL(a.preview); } catch {} }
  }
  function copyPlain(text) {
    const done = () => { if (typeof showToast === 'function') showToast('已复制文字', 'success'); };
    const fail = () => { if (typeof showToast === 'function') showToast('复制失败，请手动选择文字', 'error'); };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallback() ? done() : fail());
      return;
    }
    fallback() ? done() : fail();
    function fallback() {
      try {
        const ta = document.createElement('textarea');
        ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.append(ta); ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch { return false; }
    }
  }
  function sync() {
    // A capture or another client can close a task while its result is unsaved.
    // Remain able to copy or discard that draft even if the row has gone.
    const live = new Set([...dashboardReminders,..._tideUpcomingCache].map(t => t.customer_id + '/' + t.id));
    recovered.replaceChildren();
    drafts.forEach((draft,key) => {
      const done = !!draft.completed;
      if (saving.has(key) || (live.has(key) && !done)) return;
      const hasContent = !!(String(draft.chat || '').trim() || draft.quote?.text || (draft.attachments || []).length);
      const row = document.createElement('details');
      row.className = 'agenda-recovered-item' + (done ? ' is-completed' : '');
      const label = document.createElement('summary');
      label.textContent = '未发草稿 · ' + (draft.completed?.customer || draft.name || '');
      row.open = done ? draft.recoveredOpen !== false : !!draft.recoveredOpen;
      row.ontoggle = () => { draft.recoveredOpen = row.open; };
      row.append(label);
      if (done || hasContent) {
        if (String(draft.chat || '').trim()) {
          const p = document.createElement('p');
          p.className = 'agenda-recovered-text';
          p.textContent = draft.chat;
          row.append(p);
        }
        if (draft.quote?.text) {
          const q = document.createElement('blockquote');
          q.className = 'agenda-recovered-quote';
          q.textContent = '引用：' + (draft.quote.author ? draft.quote.author + ' · ' : '') + draft.quote.text;
          row.append(q);
        }
        if ((draft.attachments || []).length) {
          const files = document.createElement('div');
          files.className = 'agenda-recovered-files';
          for (const a of draft.attachments) {
            const chip = document.createElement('span');
            chip.className = 'agenda-recovered-file';
            if (a.preview) {
              const img = document.createElement('img');
              img.onerror = () => img.remove();
              img.src = a.preview; img.alt = '';
              chip.append(img);
            }
            chip.append(document.createTextNode(a.name || '图片'));
            files.append(chip);
          }
          row.append(files);
        }
        const extra = [done ? '' : draft.title, done ? '' : draft.date, done ? '' : draft.move].filter(Boolean).join(' · ');
        if (extra) {
          const p = document.createElement('p');
          p.className = 'agenda-recovered-extra';
          p.textContent = extra;
          row.append(p);
        }
        const actions = document.createElement('div');
        actions.className = 'agenda-recovered-actions';
        const copyText = [
          String(draft.chat || '').trim(),
          draft.quote?.text ? '引用：' + (draft.quote.author ? draft.quote.author + ' · ' : '') + draft.quote.text : ''
        ].filter(Boolean).join('\n\n');
        if (copyText) {
          const copy = document.createElement('button');
          copy.type = 'button'; copy.textContent = '复制文字';
          copy.onclick = () => copyPlain(copyText);
          actions.append(copy);
        }
        const discard = document.createElement('button');
        discard.type = 'button';
        discard.textContent = done ? '丢弃' : '丢弃草稿';
        discard.onclick = () => {
          revokeDraftFiles(draft);
          drafts.delete(key);
          row.remove();
          if (editor.firstChild?.dataset.key === key) editor.replaceChildren();
        };
        actions.append(discard);
        row.append(actions);
      } else {
        const text = document.createElement('p');
        text.textContent = [draft.title,draft.date,draft.move].filter(Boolean).join('\n');
        const discard = document.createElement('button');
        discard.type = 'button';
        discard.textContent = '丢弃草稿';
        discard.onclick = () => {
          revokeDraftFiles(draft);
          drafts.delete(key);
          row.remove();
        };
        row.append(text, discard);
      }
      recovered.append(row);
      if (done && !draft.autoScrolled && Date.now() - (draft.completed?.at || 0) < 4000) {
        draft.autoScrolled = true;
        requestAnimationFrame(() => { if (row.isConnected) row.scrollIntoView({block:'nearest'}); });
      }
    });
    if (!wanted) return;
    const row = list.querySelector('.tide-row[data-reminder-id="' + wanted + '"]');
    wanted = null;
    if (!row) return;
    if (row.dataset.dueGroup === 'overdue' && !lateOpen) list.querySelector('.agenda-late')?.click();
    if (!row.classList.contains('selected')) selectTodayReminder(row.dataset.reminderId);
    row.focus({preventScroll:true});
    row.scrollIntoView({block:'start'});
  }
  const wide = matchMedia('(min-width:900px)');
  wide.addEventListener('change', () => {
    const panel = dock.querySelector('details.room-panel');
    if (panel && !panel.contains(document.activeElement)) panel.open = wide.matches;
  });
  function layout(room, strip, chart) {
    const heading = room.querySelector('.day-heading');
    const weekHeader = document.createElement('div');
    weekHeader.className = 'agenda-week';
    heading.before(weekHeader);
    weekHeader.append(heading,strip);

    // Draw the horizon, let the arc rise, then pull the ground strokes and flick
    // the rays one by one. Each pen has its own weight: long lines settle into a
    // lift, short rays leave quickly instead of dragging a tail.
    const sun = heading.querySelector('.day-title svg');
    sun.setAttribute('viewBox','0 0 90 68');
    const pull = 'cubic-bezier(.3,.12,.4,.86)', rise = 'cubic-bezier(.42,.05,.36,.86)';
    const flick = 'cubic-bezier(.3,.4,.5,.8)', ray = 'cubic-bezier(.22,.5,.45,.8)';
    sun.innerHTML = [
      ['M5 48 Q36 45.7 84 47.2',0,210,pull],
      ['M21 46 C22 15 66 14 69 45',110,280,rise],
      ['M19 55 Q42 53 70 54',236,140,flick], ['M34 62 Q45 61 54 61',306,120,flick],
      ['M16 31 L10 26',326,120,ray], ['M28 20 L24 12',361,120,ray],
      ['M44 14 L44 4',396,120,ray], ['M61 19 L66 10',431,120,ray], ['M73 31 L80 25',466,120,ray]
    ].map(([d,delay,ms,curve])=>'<path d="'+d+'" pathLength="1" style="--start:'+delay+'ms;--stroke:'+ms+'ms;--curve:'+curve+'"/>').join('');

    const title = room.querySelector('.tide-chart-head');
    title.querySelector('h2').className = 'agenda-count';
    chart.before(title);
    const filter = room.querySelector('.desk-working');
    filter.title = '只看处于客户工作时段的待办';
    // Turning the working-hours filter off gives the hidden rows back; let
    // them unfold from the list edge instead of dropping in all at once. The
    // capture listener notes the state before the click handler toggles it, and
    // the grid's own listener runs right after that handler has finished.
    let wasFiltered = false, dockWasHidden = false;
    filter.addEventListener('click', () => {
      const grid = document.getElementById('todayTideGrid');
      wasFiltered = !!grid?.classList.contains('desk-filter');
      dockWasHidden = dock.parentElement === list &&
        !!dock.previousElementSibling?.matches('.tide-row:not([data-tide-state=open])');
    }, true);
    const filterGrid = document.getElementById('todayTideGrid');
    filterGrid?.addEventListener('click', event => {
      if (!wasFiltered || !event.target.closest?.('.desk-working')) return;
      wasFiltered = false;
      if (filterGrid.classList.contains('desk-filter') || reduced.matches ||
        document.documentElement.classList.contains('reduce-motion') || !list.animate) return;
      for (const el of list.children) {
        if (!(el.matches('.tide-row:not([data-tide-state=open])') || (el === dock && dockWasHidden))) continue;
        const cs = getComputedStyle(el);
        const h = el.getBoundingClientRect().height;
        if (h <= 0) continue;
        el.style.overflow = 'hidden';
        const a = el.animate({
          height: ['0px', h + 'px'], paddingTop: ['0px', cs.paddingTop], paddingBottom: ['0px', cs.paddingBottom],
          marginTop: ['0px', cs.marginTop], marginBottom: ['0px', cs.marginBottom], opacity: [0, 1]
        }, {duration: 280, easing: 'cubic-bezier(.2,.72,.18,1)', fill: 'backwards'});
        a.finished.catch(() => {}).then(() => { if (el.style.overflow === 'hidden') el.style.overflow = ''; });
      }
    });
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const ease = 'cubic-bezier(.2,.72,.18,1)';
  let lastDay, arriveTimer;
  // Draw once for a new date. Refreshes, clock ticks and dragging must not restart the ink.
  function drawDay() {
    const key = _deskDate || localDateString();
    if (key === lastDay) return;
    const arriving = !lastDay;
    const direction = lastDay && key < lastDay ? -1 : 1;
    lastDay = key;
    if (reduced.matches || !list.animate) return;
    const room = document.getElementById('todayRoom');
    const soft = 'cubic-bezier(.22,.68,.24,1)';
    const pen = 'cubic-bezier(.3,.12,.32,.94)';
    room.classList.toggle('is-arriving', arriving);
    clearTimeout(arriveTimer);
    if (arriving) arriveTimer = setTimeout(() => room.classList.remove('is-arriving'), 1200);
    const title = room.querySelector('#dashDate');
    const titleDelay = arriving ? 90 : 0;
    title.animate({
      translate: [(arriving ? 8 : 10) * direction + 'px 0', '0 0'],
      opacity: arriving ? [.45, 1] : [.32, 1]
    }, {duration: arriving ? 280 : 380, delay: titleDelay, fill: titleDelay ? 'backwards' : undefined, easing: arriving ? ease : soft});
    if (room.matches('.is-clear,.no-timezones')) return;
    const lead = arriving ? 330 : 50;
    const svg = room.querySelector('#todayTideSvg');
    // The day's tide is drawn with one nib from left to right. Past and future
    // are the same stroke clipped at now, so the pen crosses the current line
    // as one continuous thread instead of a rectangular wipe; the dots settle
    // in behind it.
    const drawMs = arriving ? 520 : 620;
    for (const path of svg.querySelectorAll('.tide-curve')) {
      path.getAnimations().forEach(a => a.cancel());
      path.setAttribute('pathLength', '1');
      path.style.strokeDasharray = '1 1';
      const draw = path.animate({strokeDashoffset: [1, 0]},
        {duration: drawMs, delay: lead, fill: 'both', easing: pen});
      path._drawAnim = draw;
      draw.finished.catch(() => {}).then(() => {
        if (path._drawAnim === draw && draw.playState === 'finished') {
          draw.cancel(); path.style.strokeDasharray = ''; path._drawAnim = null;
        }
      });
    }
    for (const line of svg.querySelectorAll('.tide-gridv, .tide-base')) {
      const target = parseFloat(getComputedStyle(line).opacity) || 1;
      line.animate({opacity: [0, target]}, {duration: 300, delay: lead + 30, fill: 'backwards', easing: soft});
    }
    const dots = svg.querySelector('path[fill="url(#deskDots)"]');
    if (dots) {
      const target = parseFloat(dots.getAttribute('opacity')) || .55;
      dots.animate({opacity: [0, target]}, {duration: 420, delay: lead + drawMs * .24, fill: 'backwards', easing: soft});
    }
    room.querySelector('.tide-nowline').animate({clipPath: ['inset(-4px -5px 100%)', 'inset(-4px -5px 0%)']},
      {duration: arriving ? 420 : 460, delay: lead + (arriving ? 110 : 150), fill: 'backwards', easing: soft});
    // Animate a screenful only. Preserve each bar's actual position and duration.
    let i = 0;
    for (const row of list.children) {
      if (!row.matches('.tide-row') || (!lateOpen && row.dataset.dueGroup === 'overdue')) continue;
      for (const bar of row.querySelectorAll('.tide-win')) {
        bar.animate(arriving
          ? {scale: ['0 1', '1 1']}
          : {scale: ['.6 1', '1 1'], opacity: [.55, 1]},
          {duration: arriving ? 360 : 360, delay: lead + (arriving ? 90 : 150) + i * (arriving ? 32 : 24), fill: 'backwards', easing: soft});
      }
      if (++i === 12) break;
    }
    if (!arriving) {
      // A new day's rows settle up from below in a soft wave, each a short beat
      // after its neighbour, while the ink and bars catch up behind them.
      let j = 0;
      for (const row of list.children) {
        if (!row.matches('.tide-row') || (!lateOpen && row.dataset.dueGroup === 'overdue')) continue;
        row.animate({translate: ['0 9px', '0 0'], opacity: [.4, 1]},
          {duration: 400, delay: lead + j * 24, fill: 'backwards', easing: soft});
        if (++j === 10) break;
      }
    }
  }

  // ---- Panel & row motion ---------------------------------------------------
  // A critically damped spring drives the panel height. Rows below follow the
  // layout, so they stay glued to the panel's lower edge: nothing overlaps and
  // no blank opens while it folds. When a move is interrupted the spring is
  // sampled at the current position and velocity and aimed again, so a reversal
  // decelerates, turns and settles without a jump or a sudden stop.
  const OMEGA = 20;
  const SWITCH_RATE = 26;
  const DOCK_GAP = 8;             // #todayDock margin-bottom
  const rowSprings = new Map();   // row -> {y0,v0,t0} offset from its layout slot
  // A closing slot occupies its own row until the new slot has opened.
  // Never translate the editor through an intervening customer.
  const closingSlots = new Map();
  let revealRow = null;
  let dockFold = null;            // {y0,v0,t0,target,full,live} height around target
  let dockFull = 0;
  let dockH = 0;                  // settled height while the dock is open
  let dockVeil = null;
  let frameId = 0;
  let scrollFlight = null;        // {y0,v0,t0,target} auto-scroll spring
  let scrollOrigin = null;        // where the gesture started, to give back

  function springAt(s, now) {
    const te = Math.max(0, (now - s.t0) / 1000);
    const rate = s.rate || OMEGA;
    const decay = Math.exp(-rate * te);
    const a = s.v0 + rate * s.y0;
    return {y: (s.y0 + a * te) * decay, v: (s.v0 - rate * a * te) * decay};
  }
  function dockVeilEl() {
    if (!dockVeil || !dockVeil.isConnected) dockVeil = dock.querySelector('.tide-dock-row');
    return dockVeil;
  }
  let dockPad = {pt: 0, pb: 0};
  function naturalDock() {
    // Lay the dock out naturally for a moment without showing it; its children
    // keep their own size, so a later measure differs only when content grew.
    const prevH = dock.style.height, prevT = dock.style.paddingTop, prevB = dock.style.paddingBottom;
    dock.style.height = 'auto';
    dock.style.paddingTop = '';
    dock.style.paddingBottom = '';
    const h = dock.getBoundingClientRect().height;
    dock.style.height = prevH; dock.style.paddingTop = prevT; dock.style.paddingBottom = prevB;
    return h;
  }
  function measureDock() {
    // Natural height and vertical padding, ignoring any folded state.
    const prevH = dock.style.height, prevT = dock.style.paddingTop, prevB = dock.style.paddingBottom;
    dock.style.height = 'auto';
    dock.style.paddingTop = '';
    dock.style.paddingBottom = '';
    const cs = getComputedStyle(dock);
    const pt = parseFloat(cs.paddingTop) || 0, pb = parseFloat(cs.paddingBottom) || 0;
    const h = dock.getBoundingClientRect().height;
    dock.style.height = prevH; dock.style.paddingTop = prevT; dock.style.paddingBottom = prevB;
    dockPad = {pt, pb};
    return h;
  }
  function currentPanel(now) {
    if (dockFold) {
      const s = springAt(dockFold, now);
      return {h: dockFold.target + s.y, v: s.v};
    }
    if (dock.parentElement === list && !dock.hidden) return {h: dock.getBoundingClientRect().height, v: 0};
    return {h: 0, v: 0};
  }
  function stripDock() {
    dock.style.translate = '';
    dock.style.removeProperty('--fold-ink');
    dock.style.height = '';
    dock.style.overflow = '';
    dock.style.boxSizing = '';
    dock.style.marginBottom = '';
    dock.style.paddingTop = '';
    dock.style.paddingBottom = '';
    const inner = dockVeilEl();
    if (inner) { inner.style.opacity = ''; inner.style.translate = ''; }
  }
  function placeClosed() {
    const side = document.querySelector('#todayRoom .tide-side');
    if (side && dock.parentElement !== side) side.prepend(dock);
    dock.hidden = true;
    dockFold = null;
    dockFull = 0;
    dockH = 0;
    revealRow = null;
    stripDock();
    delete document.getElementById('todayFocus').dataset.reminderId;
  }
  function retargetDock(nat, now) {
    if (!dockFold || dockFold.target === 0 || !(nat > 0)) return;
    const cur = springAt(dockFold, now);
    const h = Math.max(0, dockFold.target + cur.y);
    const live = !!dockFold.live;
    dockFold = {rate: dockFold.rate, y0: h - nat, v0: cur.v, t0: now, target: nat, full: live ? Math.max(h, nat, 1) : nat, live};
    dockFull = nat;
    if (revealRow) revealSelection(revealRow, nat, now);
    paintDock(now);
    wake();
  }
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      if (dockFold) {
        if (dockFold.target > 0) {
          const nat = naturalDock();
          if (Math.abs(nat - dockFold.target) > 0.5) retargetDock(nat, performance.now());
        }
        return;
      }
      if (dock.parentElement !== list || dock.hidden) return;
      // Editor content can grow or shrink while the panel sits open: switching
      // to 改期/下一步, a validation note, 最近沟通 folding, a reply arriving, or
      // the editor clearing after save. Carry the frame and the rows below to
      // the new height with the same spring instead of snapping.
      const nat = measureDock();
      if (!(nat > 0)) return;
      const cur = dockH || nat;
      // When a short chat grows, keep already visible actions in reach.
      // Don't pull the page back if the user has scrolled past the task.
      const top = dock.getBoundingClientRect().top;
      const selected = dock.previousElementSibling;
      if (nat > cur + .5 && top + cur <= innerHeight + 1 && top + nat > innerHeight &&
          selected?.matches('.tide-row.selected') && selected.getBoundingClientRect().top >= 48) {
        scrollOrigin = window.scrollY;
        revealSelection(selected, nat, performance.now());
      }
      if (reduced.matches) { dockH = nat; dockFull = nat; return; }
      if (Math.abs(nat - cur) <= 0.5) { dockH = nat; dockFull = nat; return; }
      const now = performance.now();
      dock.style.boxSizing = 'border-box';
      dock.style.overflow = 'clip';
      dockFold = {y0: cur - nat, v0: 0, t0: now, target: nat, full: Math.max(cur, nat, 1), live: true};
      dockFull = nat;
      paintDock(now);
      wake();
    });
    ro.observe(editor);
    if (dockVeilEl()) ro.observe(dockVeilEl());
  }
  function paintDock(now) {
    if (!dockFold) return;
    const s = springAt(dockFold, now);
    if (Math.abs(s.y) < 0.3 && Math.abs(s.v) < 2) {
      if (dockFold.target === 0) { placeClosed(); return; }
      // Replies and late content can arrive mid-fold; land on the real height.
      const nat = naturalDock();
      if (Math.abs(nat - dockFold.target) > 0.5) { retargetDock(nat, now); return; }
      dockFold = null;
      revealRow = null;
      dockH = nat;
      rememberReading();
      dock.style.removeProperty('--fold-ink');
      dock.style.height = '';
      dock.style.overflow = '';
      dock.style.boxSizing = '';
      dock.style.marginBottom = '';
      dock.style.paddingTop = '';
      dock.style.paddingBottom = '';
      const inner = dockVeilEl();
      if (inner) { inner.style.opacity = ''; inner.style.translate = ''; }
      return;
    }
    const px = Math.max(0, dockFold.target + s.y);
    if (dockFold.live) {
      // An open panel resizing around its content keeps its padding, words and
      // weight; only the frame travels to the new height.
      dock.style.height = px.toFixed(2) + 'px';
      return;
    }
    const p = dockFold.full ? Math.min(1, px / dockFold.full) : 1;
    // Padding can't shrink below itself, so fold it with the height; otherwise
    // the panel would keep a sliver of its padding and snap shut at the end.
    dock.style.paddingTop = (dockPad.pt * p).toFixed(2) + 'px';
    dock.style.paddingBottom = (dockPad.pb * p).toFixed(2) + 'px';
    dock.style.height = px.toFixed(2) + 'px';
    dock.style.marginBottom = (DOCK_GAP * p).toFixed(2) + 'px';
    // The editor and facts share one reveal. Keep the first line still
    // relative to the task as padding unfolds, including on reversal.
    const show = Math.min(1, Math.max(0, (p - .12) / .56));
    dock.style.setProperty('--fold-ink', show.toFixed(3));
    const inner = dockVeilEl();
    if (inner) inner.style.translate = '0 ' + (dockPad.pt * (1 - p)).toFixed(2) + 'px';
  }
  function paint(now) {
    for (const [row, s] of rowSprings) {
      if (!row.isConnected) { rowSprings.delete(row); continue; }
      const cur = springAt(s, now);
      if (Math.abs(cur.y) < 0.25 && Math.abs(cur.v) < 1.5) { rowSprings.delete(row); row.style.translate = ''; }
      else row.style.translate = '0 ' + cur.y.toFixed(2) + 'px';
    }
    for (const [row, slot] of closingSlots) {
      const {y} = springAt(slot, now);
      if (!slot.el.isConnected || y < .25) {
        slot.el.remove();
        closingSlots.delete(row);
      } else {
        slot.el.style.height = y.toFixed(2) + 'px';
        slot.el.style.opacity = (.72 * Math.min(1, y / slot.y0)).toFixed(3);
      }
    }
    if (dock.parentElement === list && !dock.hidden) paintDock(now);
    if (scrollFlight) {
      const s = springAt(scrollFlight, now);
      if (Math.abs(s.y) < 0.3 && Math.abs(s.v) < 2) {
        window.scrollTo({top: scrollFlight.target, behavior: 'instant'});
        scrollFlight = scrollOrigin = null;
        rememberReading();
      } else window.scrollTo({top: Math.max(0, scrollFlight.target + s.y), behavior: 'instant'});
    }
  }
  function frame(now) {
    frameId = 0;
    paint(now);
    if (rowSprings.size || closingSlots.size || dockFold || scrollFlight) frameId = requestAnimationFrame(frame);
  }
  function wake() { if (!frameId) frameId = requestAnimationFrame(frame); }
  function cancelMotion() {
    if (frameId) cancelAnimationFrame(frameId);
    frameId = 0;
    for (const row of rowSprings.keys()) row.style.translate = '';
    rowSprings.clear();
    for (const slot of closingSlots.values()) slot.el.remove();
    closingSlots.clear();
    revealRow = null;
    dockFold = null;
    dockFull = 0;
    dockH = 0;
    scrollFlight = null;
    scrollOrigin = null;
    stripDock();
  }
  // A wheel or touch during the automatic scroll hands the page back at once.
  for (const type of ['wheel', 'touchstart']) {
    window.addEventListener(type, () => { revealRow = scrollFlight = scrollOrigin = null; }, {passive:true});
  }
  // Reaching the calendar by scrolling up must not erase the reading position.
  function rememberReading() {
    if (_deskDate || currentPage !== 'dashboard' || scrollFlight || dock.hidden) return;
    const row = list.querySelector('.tide-row.selected');
    if (row && document.getElementById('todayScheduleGrid').getBoundingClientRect().bottom <= 48 &&
        row.getBoundingClientRect().top < innerHeight && dock.getBoundingClientRect().bottom > 48)
      row._readingScroll = window.scrollY;
  }
  window.addEventListener('scrollend', rememberReading);
  function setScroll(dest, now) {
    const cur = scrollFlight ? springAt(scrollFlight, now) : {y: 0, v: 0};
    const from = scrollFlight ? scrollFlight.target + cur.y : window.scrollY;
    if (Math.abs(from - dest) < 3 && Math.abs(cur.v) < 2) dest = from;
    const y0 = from - dest;
    if (Math.abs(y0) < 0.4 && Math.abs(cur.v) < 2) { scrollFlight = scrollOrigin = null; return; }
    scrollFlight = {y0, v0: cur.v, t0: now, target: dest, rate: dockFold?.rate};
  }
  function revealSelection(row, height, now) {
    // Work in the final layout. Scroll just enough to fit the controls,
    // keeping the task below the fixed navigation even for a long reply.
    const rect = row.getBoundingClientRect();
    let top = rect.top + window.scrollY;
    for (const slot of closingSlots.values()) {
      if (slot.el.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)
        top -= slot.el.getBoundingClientRect().height;
    }
    const edge = Math.max(56, parseFloat(getComputedStyle(row).scrollMarginTop) || 0);
    // Spend available space below the clicked row before moving it.
    // Closing space above it and scrolling track the same spring.
    const origin = scrollOrigin ?? window.scrollY;
    const min = top + rect.height + height + 16 - window.innerHeight;
    // Keep the calendar together instead of stranding its counts under the toolbar.
    const gridBottom = document.getElementById('todayScheduleGrid').getBoundingClientRect().bottom + scrollY;
    const boundary = gridBottom - 48;
    const fit = min > 0 && min > boundary - 45 && min < boundary ? boundary + 1 : min;
    const dest = Math.max(0, Math.min(top - edge, Math.max(origin, fit)));
    if (reduced.matches) { window.scrollTo({top:dest, behavior:'instant'}); rememberReading(); return; }
    if (scrollFlight && Math.abs(scrollFlight.target - dest) < 1) return;
    setScroll(dest, now);
  }

  // Preserve the space and velocity only. The selected row owns all readable ink.
  function foldPrevious(row, panel, now) {
    const el = document.createElement('div');
    el.className = 'agenda-fold';
    el.inert = true;
    el.setAttribute('aria-hidden','true');
    const h = dock.getBoundingClientRect().height + (parseFloat(getComputedStyle(dock).marginBottom) || 0);
    el.style.height = h + 'px';
    dock.before(el);
    closingSlots.set(row, {el, y0:h, v0:panel.v, t0:now, rate:SWITCH_RATE});
  }

  function transition(target) {
    if (window.deskAgenda.reflow) return;
    delete target._readingScroll;
    const previous = dock.parentElement === list && !dock.hidden ? dock.previousElementSibling : null;
    const close = target.classList.contains('selected');
    const switching = previous && previous !== target;
    const now = performance.now();
    const panel = currentPanel(now);
    const returning = closingSlots.get(target);
    const start = returning ? springAt(returning, now) : {y:0, v:0};
    if (reduced.matches) cancelMotion();
    else if (switching) {
      foldPrevious(previous, panel, now);
      if (returning) {
        returning.el.remove();
        closingSlots.delete(target);
      }
    }
    return () => {
      if (reduced.matches) {
        if (close) placeClosed();
        else {
          stripDock();
          dockH = dockFull = measureDock();
          revealSelection(target, dockFull, now);
        }
        return;
      }
      const t = performance.now();
      dock.style.boxSizing = 'border-box';
      dock.style.overflow = 'clip';
      if (close) {
        revealRow = null;
        dockFold = {y0:panel.h, v0:panel.v, t0:t, target:0, full:dockFull || 1};
        if (scrollFlight && scrollOrigin != null) setScroll(scrollOrigin, t);
      } else {
        const H = measureDock();
        const h = switching ? Math.max(0, start.y - DOCK_GAP) : panel.h;
        const v = switching ? start.v : panel.v;
        if (switching) closingSlots.get(previous).t0 = t;
        dockFold = {y0:h - H, v0:v, t0:t, target:H, full:H, rate:switching ? SWITCH_RATE : OMEGA};
        dockFull = H;
        revealRow = target;
        scrollOrigin = window.scrollY;
        for (const slot of closingSlots.values()) {
          if (slot.el.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING)
            scrollOrigin -= slot.el.getBoundingClientRect().height;
        }
        scrollOrigin = Math.max(0, scrollOrigin);
        paintDock(t);
        revealSelection(target, H, t);
      }
      paint(t);
      wake();
    };
  }

  // Each entry is a fresh pen: the word is readable first, its underline draws
  // a beat later (Follow-through). Leaving is immediate, so the hand never waits.
  list.addEventListener('pointerover', e => {
    const button = e.target.closest?.('.tide-row')?.querySelector('.desk-chat');
    if (!button || button.contains(e.relatedTarget)) return;
    button.classList.remove('is-drawn');
    void button.offsetWidth;
    button.classList.add('is-drawn');
  }, {passive:true});
  list.addEventListener('pointerout', e => {
    const row = e.target.closest?.('.tide-row');
    if (!row || row.contains(e.relatedTarget)) return;
    row.querySelector('.desk-chat')?.classList.remove('is-drawn');
  }, {passive:true});

  function dateTitle(date) {
    const el = document.getElementById('dashDate');
    const day = (date.getMonth()+1) + '月' + date.getDate() + '日';
    const weekday = '星期' + '日一二三四五六'[date.getDay()];
    if (el.firstChild?.textContent === day && el.lastElementChild?.textContent === weekday) return;
    const small = document.createElement('span');
    small.textContent = weekday;
    el.replaceChildren(day, small);
  }
  function week(selected) {
    const grid = document.getElementById('todayScheduleGrid');
    const date = new Date(selected + 'T12:00:00');
    date.setDate(date.getDate() - (date.getDay() + 6) % 7);
    const html = [];
    const addArrow = (n, label) => {
      const target = new Date(selected + 'T12:00:00');
      target.setDate(target.getDate() + n);
      html.push('<button type="button" class="week-shift" data-week="' + localDateString(target) +
        '" title="' + label + '" aria-label="' + label + '">' + uiIcon(n < 0 ? 'left' : 'right') + '</button>');
    };
    addArrow(-7,'上周');
    // The ring is one pen: three turns of the number, then a wrist that lifts
    // as it crosses its own start. The last stretch is a separate, thinner
    // stroke so the loop closes with a point instead of a blunt join.
    const ring = '<svg class="hi date-ring" viewBox="0 0 48 32" aria-hidden="true">' +
      '<path class="r" pathLength="1" d="M33 3.6C22 .7 3 6 2.5 17.5C2 27 15 30.9 28 28.8C39 27 47.3 20.2 45 12.7C43.79 8.74 39.98 6.11 35.3 4.9"/>' +
      '<path class="tail" pathLength="1" d="M35.3 4.9C31.46 3.9 27.05 3.85 23 4.8"/></svg>';
    for (let i=0;i<7;i++,date.setDate(date.getDate()+1)) {
      const iso = localDateString(date);
      const count = (todayScheduleData[iso] || []).length;
      const today = iso === localDateString();
      const label = today ? '今天' : date.getDate() === 1 ? (date.getMonth()+1) + '月' : '一二三四五六日'[i];
      html.push('<button type="button" class="desk-day" data-schedule-date="' + iso + '" aria-pressed="' + (iso===selected) +
        '" aria-label="' + formatChineseToday(date) + '，' + count + ' 项"><span class="schedule-weekday">' + label +
        '</span><strong>' + date.getDate() + ring + '</strong>' +
        (count ? '<span class="schedule-count">' + count + ' 项</span>' : '<span class="schedule-empty">—</span>') + '</button>');
    }
    addArrow(7,'下周');
    setHtmlIfChanged(grid, html.join(''), { silent:true });
    grid.setAttribute('aria-label','每周待办');
    grid.querySelector('[data-schedule-date="' + selected + '"]').classList.add('selected');
    grid.onclick = event => {
      const button = event.target.closest('button');
      if (!button) return;
      const iso = button.dataset.week || button.dataset.scheduleDate;
      showTodayScheduleDetail(iso);
      if (!list.contains(document.activeElement)) grid.querySelector('.selected')?.focus({preventScroll:true});
    };
  }
  let groupedOnce = false;
  function group(groups, byId, t, refresh) {
    // Same rows can trade places while scrubbing the chart or when the clock
    // crosses a working window. Remember where each one was painted so they
    // glide from there instead of teleporting.
    const animate = !refresh && groupedOnce && !reduced.matches;
    const sy = window.scrollY, now = performance.now();
    const before = new Map();
    if (animate) {
      for (const row of list.querySelectorAll('.tide-row, #todayDock')) {
        const s = rowSprings.get(row);
        const cur = s ? springAt(s, now) : {y: 0, v: 0};
        before.set(row, {top: row.getBoundingClientRect().top + sy, v: cur.v});
      }
    }
    const entries = TIDE_GROUP_ORDER.flatMap(key => groups[key]);
    const late = [], regular = [];
    for (const {r,st} of entries) {
      const row = byId[r.id];
      if (!row) continue;
      row.dataset.tideState = st?.k || 'unknown';
      row.querySelector('.tide-c3').innerHTML = tideC3Html(r,t);
      row.querySelector('.tide-track').innerHTML = tideTrackHtml(r,t);
      (!_deskDate && day(r) < localDateString() ? late : regular).push(row);
    }
    late.sort((a,b) => a.dataset.remindDate.localeCompare(b.dataset.remindDate));
    const fragment = document.createDocumentFragment();
    const expanded = list.querySelector('#todayDock');
    const selected = list.querySelector('.tide-row.selected');
    function append(row) {
      fragment.append(row);
      if (row === selected && expanded) fragment.append(expanded);
    }
    if (late.length) {
      const bar = document.createElement('button');
      bar.className = 'agenda-late';
      bar.type = 'button';
      bar.onclick = () => {
        lateOpen = !lateOpen;
        list.classList.toggle('show-late', lateOpen);
        bar.setAttribute('aria-expanded', String(lateOpen));
      };
      bar.setAttribute('aria-expanded', String(lateOpen));
      list.classList.toggle('show-late',lateOpen);
      fragment.append(bar);
      late.forEach(append);
    }
    regular.forEach(append);
    list.replaceChildren(fragment);
    if (animate) {
      for (const el of list.children) {
        const old = before.get(el);
        if (!old) continue;
        const painted = parseFloat((el.style.translate || '0').trim().split(/\s+/).pop()) || 0;
        const slot = el.getBoundingClientRect().top + sy - painted;
        const y0 = old.top - slot;
        if (Math.abs(y0) < 0.35 && Math.abs(old.v) < 1.5) { rowSprings.delete(el); el.style.translate = ''; }
        else rowSprings.set(el, {y0, v0: old.v, t0: now});
      }
      paint(now);
      if (rowSprings.size) wake();
    }
    groupedOnce = true;
    counts();
    refreshTodayTaskIndexes();
    updateTideLines();
  }
  function counts() {
    const limited = document.getElementById('todayTideGrid').classList.contains('desk-filter');
    const rows = Array.from(list.querySelectorAll('.tide-row')).filter(row => !limited || row.dataset.tideState === 'open');
    const late = rows.filter(row => !_deskDate && row.dataset.dueGroup === 'overdue');
    const bar = list.querySelector('.agenda-late');
    if (bar) {
      bar.hidden = !late.length;
      bar.innerHTML = uiIcon('right') + '逾期　' + late.length + (late.length ? '<small>最早　' + formatChineseDate(late[0].dataset.remindDate) + '</small>' : '');
    }
    const heading = document.querySelector('#todayRoom .agenda-count');
    const total = document.createElement('span');
    total.textContent = rows.length - late.length;
    heading.replaceChildren(_deskDate ? '当日待办' : '今日待办',total);
  }
  function taskTitleOf(r) { return String(r?.task_title || r?.title || r?.content || '').trim(); }
  function taskReasonOf(r) { return String(r?.reason || r?.why_today || '').trim(); }
  function taskTextOf(r) { return [taskTitleOf(r), taskReasonOf(r)].filter(Boolean).join(' '); }
  function mentionsContact(name, r) {
    return namesPerson(taskTextOf(r), name);
  }
  function namesPerson(t, name) {
    const n = String(name || '').trim();
    if (!n || !t) return false;
    if (/^[\x00-\x7f]+$/.test(n)) {
      const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp('(^|[^A-Za-z])' + esc + '($|[^A-Za-z])', 'i').test(t);
    }
    return t.includes(n);
  }
  function measurements(text) {
    return (text.match(/\d+(?:\.\d+)?\s*(?:mm|cm|kg|%|卷|张|套)/gi) || [])
      .map(x => x.replace(/\s+/g, '').toLowerCase());
  }
  function taskNumbers(r) {
    // The reason can mention several specs. Prefer the one being checked.
    const primary = measurements(taskTitleOf(r));
    return primary.length ? primary : measurements(taskReasonOf(r));
  }
  function recordPlain(rec) {
    const raw = rec.content || rec.activity_content || rec.subject || '';
    return typeof communicationDisplayText === 'function'
      ? communicationDisplayText(raw, rec.activity_type, rec.direction)
      : String(raw);
  }
  async function timelineFor(cid) {
    const cache = typeof _todayFactsCache !== 'undefined' ? _todayFactsCache : null;
    if (cache?.[cid] && Date.now() - cache[cid].at < 60000) return cache[cid].items || [];
    const data = await api('/api/customers/' + Number(cid) + '/timeline?page=1&per_page=6', {silentError:true, retryAttempts:1});
    const items = typeof normalizeCustomerTimelineItems === 'function'
      ? normalizeCustomerTimelineItems(data?.items || [])
      : (data?.items || []);
    if (cache) cache[cid] = {at:Date.now(), items};
    return items;
  }
  async function replies(r, host) {
    const box = host._replies;
    const historyBox = host._historyInbox;
    if (!box) return;
    const cid = Number(r.customer_id);
    try {
      inbox ||= api('/api/inbox', {silentError:true});
      const [data, timeline] = await Promise.all([inbox, timelineFor(cid).catch(() => [])]);
      if (!host.isConnected || !box.isConnected) return;
      const items = (Array.isArray(data.items) ? data.items : []).filter(item => Number(item.customer_id) === cid &&
        (item.item_type === 'customer_reply' || item.capture_direction === 'inbound'));
      const names = customerContacts.get(cid) || new Set();
      customerContacts.set(cid, names);
      for (const item of items) if (item.contact_name) names.add(String(item.contact_name).trim());
      for (const rec of timeline) if (rec.contact_name) names.add(String(rec.contact_name).trim());

      // Only an explicitly named contact ties an inbox letter or a record to the
      // task at hand; anything else stays under the customer's history.
      const dateOf = x => String(x.capture_date || x.follow_date || x.date || x.sent_date || '').slice(0, 10);
      const relatedItem = items.filter(item => mentionsContact(item.contact_name, r))
        .sort((a, b) => dateOf(b).localeCompare(dateOf(a)))[0];
      const historyItems = items.filter(item => item !== relatedItem);
      const nums = taskNumbers(r);
      const relatedRecord = !relatedItem && timeline.filter(rec => mentionsContact(rec.contact_name, r)).map(rec => {
        const specs = measurements(String(recordPlain(rec)));
        return {rec, score: nums.filter(n => specs.includes(n)).length, date: dateOf(rec)};
      }).sort((a, b) => b.score - a.score || b.date.localeCompare(a.date))[0]?.rec;

      box.replaceChildren();
      let related = null;
      if (relatedItem) {
        related = {
          label: ['来信', relatedItem.contact_name, dateOf(relatedItem)].filter(Boolean).join(' · '),
          text: relatedItem.capture_content || relatedItem.content || ''
        };
      } else if (relatedRecord) {
        const kind = relatedRecord.activity_type && typeof communicationTypeLabel === 'function'
          ? communicationTypeLabel(relatedRecord.activity_type)
          : (relatedRecord.activity_type === 'quote' ? '报价' : '沟通');
        const date = dateOf(relatedRecord);
        related = {
          label: [kind, relatedRecord.contact_name, date].filter(Boolean).join(' · '),
          text: recordPlain(relatedRecord)
        };
      }
      if (related) {
        const source = document.createElement('small');
        source.textContent = related.label;
        const original = document.createElement('p');
        original.textContent = related.text;
        box.append(source, original);
      }
      if (historyBox) {
        historyBox.replaceChildren();
        if (historyItems.length) {
          const details = document.createElement('details');
          details.className = 'agenda-history-letters';
          const summary = document.createElement('summary');
          summary.textContent = '其他来信 · ' + historyItems.length + ' 条';
          details.append(summary);
          for (const item of historyItems) {
            const date = dateOf(item);
            const label = ['来信', item.contact_name, date].filter(Boolean).join(' · ');
            const source = document.createElement('small');
            source.textContent = label;
            const original = document.createElement('p');
            original.textContent = item.capture_content || item.content || '';
            details.append(source, original);
          }
          historyBox.append(details);
        }
      }
      host._renderChat?.();
    } catch {
      if (!host.isConnected || !box.isConnected) return;
      inbox = null;
      box.innerHTML = '<button type="button">来信加载失败，重试</button>';
      box.firstChild.onclick = () => replies(r,host);
      historyBox?.replaceChildren();
    }
  }
  async function check(id, date, excludeId = 0) {
    const {tasks} = await api('/api/customers/' + Number(id) + '/tasks', {silentError:true});
    if (!Array.isArray(tasks)) throw new Error('待办读取失败');
    if (excludeId && !tasks.some(t => Number(t.id) === Number(excludeId))) throw new Error('待办已变动，请刷新');
    const conflict = date && tasks.find(t => Number(t.id) !== Number(excludeId) && day(t) === date && (t.reminder_type || 'follow_up') === 'follow_up');
    if (conflict) throw new Error('同日已有跟进「' + (conflict.title || conflict.content) + '」，请换日期');
  }
  function placeReplies(host) {
    const detail = document.getElementById('todayWideDetail');
    detail.querySelector('.agenda-replies')?.remove();
    detail.querySelector('.agenda-history-inbox')?.remove();
    const box = document.createElement('div');
    box.className = 'agenda-replies agenda-related';
    const history = document.createElement('div');
    history.className = 'agenda-history-inbox';
    const panel = detail.querySelector('.room-panel');
    if (panel) {
      detail.insertBefore(box, panel);
      panel.after(history);
    } else {
      detail.append(box, history);
    }
    host._replies = box;
    host._historyInbox = history;
  }
  function open(r) {
    const key = r.customer_id + '/' + r.id;
    const cid = Number(r.customer_id);
    if (editor.firstChild?.dataset.key === key) {
      placeReplies(editor.firstChild);
      replies(r,editor.firstChild);
      editor.firstChild._resumeChat?.();
      return;
    }
    const host = document.createElement('div');
    host.dataset.key = key;
    const draft = drafts.get(key) || { name:r.customer_company || r.customer_name, chat:'', title:'', date:'', move:'', mode:'', quote:null, attachments:[] };
    if (!Array.isArray(draft.attachments)) draft.attachments = [];
    if (draft.quote === undefined) draft.quote = null;
    // A send that ended without an answer reopens exactly as it was asked: the
    // same text, quote and images, so it can be sent again verbatim.
    const pending = attemptOf(key);
    if (pending && !pending.superseded) {
      if (!String(draft.chat || '').trim()) draft.chat = pending.text;
      if (!draft.quote?.text && pending.quote?.text) draft.quote = {text:pending.quote.text, ...(pending.quote.author ? {author:pending.quote.author} : {})};
      const have = new Set((draft.attachments || []).map(a => a.file_object_id).filter(Boolean));
      for (const f of pending.files) {
        if (have.has(f.id)) continue;
        draft.attachments.push({file_object_id:f.id, name:f.name, preview:'', uploading:false});
      }
      if (draft.chat || draft.quote?.text || draft.attachments.length) drafts.set(key, draft);
    }
    function newKey(prefix) {
      try { if (window.crypto?.randomUUID) return prefix + '-' + crypto.randomUUID(); } catch {}
      return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2,10);
    }
    const sendIcon = '<svg class="hi agenda-send-ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path class="s" pathLength="1" d="M3.4 11.2Q11.6 8.1 20.7 3.7Q17.2 12.3 13.5 20.5Q12 16.1 9.4 13.7Q6.4 12.4 3.4 11.2Z"/>' +
      '<path class="s" pathLength="1" d="M9.4 13.7Q13.2 9.6 18.4 6.5"/></svg>';
    const attachIcon = '<svg class="hi" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path class="s" pathLength="1" d="M3.4 5.2Q12 4.6 20.6 5Q20.9 12 20.4 19Q11.9 19.6 3.3 19.1Q3.7 12.1 3.4 5.2Z"/>' +
      '<path class="s" pathLength="1" d="M3.8 15.8Q7.2 12.4 10.5 10.4Q13.1 14.5 14.2 14.7Q16.6 11.9 20.4 16.8"/>' +
      '<path class="s" pathLength="1" d="M15.4 8.2Q15.4 9.5 16.7 9.5Q18 9.5 18 8.2Q18 7 16.7 7Q15.4 7 15.4 8.2Z"/></svg>';
    const quoteIcon = '<svg class="hi" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path class="s" pathLength="1" d="M9.6 7.4Q5 8.4 4.5 13.4Q4.3 16.9 7.5 17.1Q10.5 16.9 10.3 13.7Q10 10.9 7.4 11.1Q7.5 8.7 10.1 8.1Z"/>' +
      '<path class="s" pathLength="1" d="M19.1 7.4Q14.5 8.4 14 13.4Q13.8 16.9 17 17.1Q20 16.9 19.8 13.7Q19.5 10.9 16.9 11.1Q17 8.7 19.6 8.1Z"/></svg>';
    host.innerHTML =
      '<div class="agenda-chat">' +
        '<div class="agenda-chat-head"><span class="agenda-chat-title">' + handIcon('message') + '和 AI 聊</span></div>' +
        '<div class="agenda-chat-log" role="log" aria-live="polite" aria-label="和 AI 的对话"></div>' +
        '<div class="agenda-chat-compose">' +
          '<div class="agenda-chat-quote" hidden><span></span><button type="button" class="agenda-chat-quote-x" aria-label="移除引用" title="移除引用">×</button></div>' +
          '<div class="agenda-chat-files" hidden></div>' +
          '<div class="agenda-chat-input-row">' +
            '<textarea id="agendaChatInput" rows="1" maxlength="8000" placeholder="输入问题或粘贴截图…" aria-label="向 AI 询问这条待办"></textarea>' +
            '<input type="file" class="agenda-chat-file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden tabindex="-1" aria-hidden="true">' +
            '<button type="button" class="agenda-chat-attach" aria-label="添加图片或截图" title="添加图片或截图 · 也可直接粘贴">' + attachIcon + '</button>' +
            '<button type="button" class="agenda-chat-send" data-action="send" aria-label="发送给 AI" title="发送给 AI · Enter 发送，Shift + Enter 换行">' + sendIcon + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="agenda-chat-status" role="status" hidden><span></span><button type="button" class="agenda-chat-retry" hidden></button></div>' +
      '</div>' +
      '<div class="agenda-plan" hidden><input type="text" placeholder="下一步" aria-label="下一步"><input type="date" data-native aria-label="待办日期"></div>' +
      '<div class="agenda-warning" role="alert" hidden></div>' +
      '<div class="agenda-actions">' +
        '<button type="button" data-action="move">' + handIcon('calendar') + '改期</button><button type="button" data-action="next">' + handIcon('plus') + '下一步</button>' +
        '<button type="button" data-action="save"></button></div>';
    editor.replaceChildren(host);
    placeReplies(host);
    const chatBox = host.querySelector('.agenda-chat');
    const chatLog = host.querySelector('.agenda-chat-log');
    const chatInput = host.querySelector('#agendaChatInput');
    const chatSend = host.querySelector('.agenda-chat-send');
    const chatAttach = host.querySelector('.agenda-chat-attach');
    const fileInput = host.querySelector('.agenda-chat-file');
    const quoteBox = host.querySelector('.agenda-chat-quote');
    const quoteText = quoteBox.querySelector('span');
    const quoteRemove = quoteBox.querySelector('.agenda-chat-quote-x');
    const filesBox = host.querySelector('.agenda-chat-files');
    const chatStatus = host.querySelector('.agenda-chat-status');
    const chatStatusText = chatStatus.querySelector('span');
    const chatRetry = host.querySelector('.agenda-chat-retry');
    const title = host.querySelector('input[type=text]');
    const date = host.querySelector('input[type=date]');
    const error = host.querySelector('.agenda-warning');
    const submit = host.querySelector('[data-action=save]');
    const move = host.querySelector('[data-action=move]');
    const next = host.querySelector('[data-action=next]');
    const chat = {
      thread:null, loaded:false, loading:false, sending:false, polling:false, timer:0,
      pendingText:'', pendingQuote:null, pendingAttachments:[],
      failures:0, rounds:0, paused:false, delay:900, error:'', notice:'', retry:'',
      suggestions:[], suggestionsUnavailable:false, suggestionsTicket:0,
      decisions:new Map(), sentConfirmed:new Set(), deciding:'',
      suggestExpanded:false, anchorId:'', sentTask:null
    };
    const taskTitle = taskTitleOf(r);
    function suggestionText(s) {
      const p = s?.payload || {};
      return [p.title, p.content, p.channel, p.name].filter(Boolean).join(' ');
    }
    function suggestionBelongs(s) {
      const src = s.source_reminder_id ?? s.reminder_id;
      if (src != null && src !== '') suggestionTask.set(s.id, Number(src));
      if (suggestionTask.has(s.id)) return Number(suggestionTask.get(s.id)) === Number(r.id);
      const text = suggestionText(s).toLowerCase();
      const names = customerContacts.get(cid) || new Set();
      for (const raw of names) {
        const name = String(raw || '').trim();
        if (name && mentionsContact(name, r) && text.includes(name.toLowerCase())) return true;
      }
      return false;
    }
    function taskContextPrefix() {
      if (!taskTitle) return '';
      const reason = taskReasonOf(r);
      return '【当前待办：' + taskTitle + (reason ? '（' + reason + '）' : '') + '】';
    }
    function splitTaskText(value) {
      const raw = String(value || '');
      const m = /^【当前待办：([\s\S]*?)】\n?([\s\S]*)$/.exec(raw);
      return m ? { context: m[1], body: m[2] } : { context: '', body: raw };
    }
    chatInput.value = draft.chat;
    title.value = draft.title;
    function fitInput() {
      chatInput.style.height = 'auto';
      chatInput.style.height = Math.min(92, Math.max(46, chatInput.scrollHeight + 2)) + 'px';
    }
    function revokePreview(item) {
      if (item?.preview && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try { URL.revokeObjectURL(item.preview); } catch {}
      }
    }
    function persistDraft() {
      if (draft.chat || draft.title || draft.date || draft.move || draft.quote?.text || draft.attachments.length) drafts.set(key,draft);
      else drafts.delete(key);
    }
    function display() {
      const moving = draft.mode === 'move';
      chatBox.hidden = moving;
      chatBox.classList.toggle('is-planning', draft.mode === 'next');
      date.value = moving ? draft.move : draft.date;
      title.hidden = moving;
      host.querySelector('.agenda-plan').hidden = !draft.mode;
      move.setAttribute('aria-pressed',String(moving));
      next.setAttribute('aria-pressed',String(draft.mode === 'next'));
      submit.textContent = moving ? '保存改期' : draft.mode === 'next' ? '完成并安排' : '完成';
      error.hidden = true;
    }
    function store() {
      draft.chat = chatInput.value;
      draft.title = title.value;
      draft[draft.mode === 'move' ? 'move' : 'date'] = date.value;
      persistDraft();
      error.hidden = true;
    }
    function msgNode(tag, cls, text) {
      const el = document.createElement(tag);
      if (cls) el.className = cls;
      if (text != null) el.textContent = text;
      return el;
    }
    // The text, the quote and the images make up the request. Changing any of
    // them is a new message, not a retry of the one the server may already hold.
    // Editing any part of the request makes it a different message. The old
    // key is kept only to check, once the new one is answered, whether the old
    // one had in fact been written.
    function noteEdited() {
      const a = attemptOf(key);
      if (!a) return;
      a.superseded = true;
      chat.notice = '';
    }
    function setQuote(quote) {
      if (chat.sending || chat.deciding) return;
      if (quote && quote.text) {
        const text = String(quote.text).trim().slice(0,500);
        if (!text) return;
        draft.quote = { text, ...(quote.author ? {author:String(quote.author).slice(0,40)} : {}) };
      } else draft.quote = null;
      noteEdited();
      error.hidden = true;
      persistDraft();
      renderChat();
      chatInput.focus({preventScroll:true});
    }
    function addFiles(files) {
      if (chat.sending || chat.deciding) return;
      noteEdited();
      const images = Array.from(files || []).filter(f => f && /^image\//i.test(f.type || ''));
      if (!images.length) { chat.error = '请选择或粘贴图片'; renderChat(); return; }
      let overflow = false;
      for (const file of images) {
        if (draft.attachments.length >= 4) { overflow = true; break; }
        let preview = '';
        try { preview = typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(file) : ''; } catch {}
        const item = { file_object_id:'', name: file.name || '截图.png', preview, uploading:true };
        draft.attachments.push(item);
        uploadFile(item, file);
      }
      chat.error = overflow ? '最多 4 张图片' : '';
      persistDraft();
      renderChat();
    }
    async function uploadFile(item, file) {
      const form = new FormData();
      form.append('file', file, item.name);
      try {
        const resp = await fetch('/api/inbox/uploads', {method:'POST', body:form, credentials:'same-origin'});
        const uploaded = await resp.json().catch(() => ({}));
        if (!resp.ok || !uploaded?.file_object_id) {
          const detail = uploaded?.error;
          throw new Error(typeof detail === 'string' ? detail : (detail?.message || uploaded?.message || '上传失败'));
        }
        item.file_object_id = uploaded.file_object_id;
        if (uploaded.name) item.name = uploaded.name;
        item.uploading = false;
        persistDraft();
        renderChat();
      } catch (e) {
        const ix = draft.attachments.indexOf(item);
        if (ix >= 0) draft.attachments.splice(ix, 1);
        revokePreview(item);
        chat.error = '图片上传失败：' + (e?.message || '请重试');
        persistDraft();
        renderChat();
      }
    }
    // 建议从这条对话来（source），要动的可能是另一条待办（target）。只动当前待办
    // 才写“调整待办”；目标是别的待办就写明是哪条；目标查不到就只读，不去猜。
    function suggestionTaskState(s) {
      const p = s?.payload || {};
      if (s?.type !== 'task' || p.task_id == null || p.task_id === '') return null;
      const id = Number(p.task_id);
      const tasks = customerTasks.get(cid);
      if (!tasks) return {id, state:'unknown', title:''};
      const task = tasks.find(t => Number(t.id) === id);
      if (!task) return {id, state:'missing', title:''};
      return {id, state:Number(id) === Number(r.id) ? 'current' : 'other', title:String(task.task_title || task.title || task.content || '').trim()};
    }
    async function refreshCustomerTasks() {
      try {
        const {tasks} = await api('/api/customers/' + cid + '/tasks', {silentError:true, retryAttempts:1});
        if (!Array.isArray(tasks)) return;
      customerTasks.set(cid, tasks.map(t => ({id:Number(t.id), title:String(t.task_title || t.title || t.content || '').trim()})));
        const before = chat.suggestions.map(s => suggestionTaskState(s)?.state || '').join(',');
        const after = chat.suggestions.map(s => suggestionTaskState(s)?.state || '').join(',');
        if (before !== after) renderChat();
      } catch {}
    }
    function suggestionCard(s) {
      const task = s.type === 'task', p = s.payload || {};
      const target = suggestionTaskState(s);
      const reschedule = task && p.task_id != null && p.task_id !== '';
      const blocked = !!(target && (target.state === 'unknown' || target.state === 'missing'));
      const card = msgNode('section','agenda-suggest-card');
      card.dataset.suggestionId = s.id;
      const heading = !task ? '记录沟通'
        : !reschedule ? '创建待办'
        : !target ? '调整待办'
        : target.state === 'current' ? '调整当前待办'
        : target.state === 'other' ? '调整另一条待办'
        : target.state === 'missing' ? '待办已不在' : '调整待办';
      card.append(msgNode('b','agenda-suggest-title', heading));
      if (target && (target.state === 'other' || target.state === 'missing')) {
        card.append(msgNode('small','agenda-suggest-source',
          target.state === 'other'
            ? '改的是「' + (target.title || '另一条待办') + '」，不是正在聊的这条'
            : '这条建议指向的待办已经不在了，没有可改的'));
      }
      card.append(msgNode('p','agenda-suggest-main', task ? String(p.title || '') : String(p.content || '')));
      const meta = task ? String(p.due_date || '') : [p.channel, p.sent_at].filter(Boolean).join(' · ');
      if (meta) card.append(msgNode('small','agenda-suggest-meta', meta));
      const taskPayload = {title:String(p.title || ''), due_date:String(p.due_date || '')};
      if (reschedule) taskPayload.task_id = p.task_id;
      const commPayload = {content:String(p.content || ''), channel:String(p.channel || ''), sent_at:String(p.sent_at || ''), direction:'outbound', sent_confirmed:true};
      let confirm = null;
      if (!task) {
        const label = msgNode('label','agenda-suggest-check');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.checked = chat.sentConfirmed.has(s.id);
        check.disabled = !!chat.deciding;
        label.append(check, '我已发给客户');
        card.append(label);
        check.onchange = () => {
          if (check.checked) chat.sentConfirmed.add(s.id);
          else chat.sentConfirmed.delete(s.id);
          if (confirm) confirm.disabled = !!chat.deciding || !check.checked;
        };
      }
      const actions = msgNode('div','agenda-suggest-actions');
      confirm = msgNode('button','agenda-suggest-confirm', task ? (reschedule ? '保存改期' : '添加待办') : '确认记录');
      confirm.type = 'button';
      if (task && reschedule && target?.state === 'other' && target.title) confirm.textContent = '改到「' + target.title + '」';
      confirm.disabled = !!chat.deciding || (!task && !chat.sentConfirmed.has(s.id)) || blocked;
      if (blocked) confirm.title = '这条建议指向的待办不明确，暂时不能保存';
      confirm.onclick = () => decideSuggestion(s, 'confirm', task ? taskPayload : commPayload);
      const ignore = msgNode('button','agenda-suggest-ignore', '忽略');
      ignore.type = 'button';
      ignore.disabled = !!chat.deciding;
      ignore.onclick = () => decideSuggestion(s, 'ignore', {});
      actions.append(confirm, ignore);
      card.append(actions);
      return card;
    }
    async function decideSuggestion(s, action, payload) {
      if (chat.deciding || chat.sending || !chat.thread) return;
      const token = s.id + ':' + action;
      const idem = chat.decisions.get(token) || newKey('decision');
      chat.decisions.set(token, idem);
      chat.deciding = token;
      chat.error = '';
      chat.notice = '';
      renderChat();
      try {
        const t = chat.thread;
        const res = await api('/api/inbox/customer-threads/' + encodeURIComponent(t.id) + '/suggestions/' + encodeURIComponent(s.id) + '/decision', {
          method:'POST', body:JSON.stringify({action, payload, idempotency_key:idem}),
          silentError:true, skipGlobalSync:true, retryAttempts:1
        });
        if (!host.isConnected || chat.thread?.id !== t.id) return;
        if (!res || res.suggestion?.id !== s.id) throw new Error('建议保存结果不明，请重试');
        chat.decisions.delete(token);
        chat.deciding = '';
        chat.suggestions = chat.suggestions.filter(x => x.id !== s.id);
        chat.sentConfirmed.delete(s.id);
        const reschedule = s.type === 'task' && s.payload?.task_id != null && s.payload.task_id !== '';
        chat.notice = action === 'ignore' ? '已忽略' : s.type === 'task' ? (reschedule ? '已调整待办' : '已添加待办') : '已记录沟通';
        renderChat();
        readSuggestions();
        if (action === 'confirm') {
          delete _customerWorkspaceCache[r.customer_id];
          if (typeof _todayFactsCache !== 'undefined') delete _todayFactsCache[r.customer_id];
          if (typeof loadDashboard === 'function' && typeof currentPage !== 'undefined' && currentPage === 'dashboard') loadDashboard();
        }
      } catch (e) {
        if (!host.isConnected) return;
        chat.deciding = '';
        const code = e?.error?.code || e?.code || '';
        const stale = ['suggestion_already_consumed','not_found','suggestion_not_found','task_not_found','task_completed','task_already_completed','task_already_done'].includes(code) || e?.status === 404;
        if (stale) {
          chat.decisions.delete(token);
          if (code === 'suggestion_already_consumed') chat.suggestions = chat.suggestions.filter(x => x.id !== s.id);
          chat.notice = code === 'suggestion_already_consumed' ? '建议已在别处处理' : '建议已失效';
          renderChat();
          readSuggestions();
        } else {
          chat.error = (e?.error?.message || e?.message || '建议保存失败') + '，可重试';
          renderChat();
        }
      }
    }
    async function readSuggestions() {
      const t = chat.thread;
      if (!t || chat.sending || chat.loading || chat.deciding) return;
      const ticket = ++chat.suggestionsTicket;
      try {
        const data = await api('/api/inbox/customer-threads/' + encodeURIComponent(t.id) + '/suggestions', {silentError:true, retryAttempts:1});
        if (!host.isConnected || chat.thread?.id !== t.id || ticket !== chat.suggestionsTicket) return;
        if (!Array.isArray(data?.suggestions)) throw new Error('无法读取建议');
        const list = data.suggestions.filter(s => s?.status === 'pending' && s.thread_id === t.id && Number(s.customer_id) === cid);
        const sent = chat.sentTask;
        for (const s of list) {
          // 建议要动的是哪条待办，只看它自己带的 task_id。来源对话不提，
          // 也不把“刚在这条待办里发过消息”当成目标。没有 task_id 的是新建待办。
          const tid = s.type === 'task' ? s.payload?.task_id : null;
          if (tid != null && tid !== '') suggestionTask.set(s.id, Number(tid));
          else if (sent && Number(sent.id) === Number(r.id) && !sent.known.has(s.id) && !suggestionTask.has(s.id)) suggestionTask.set(s.id, Number(r.id));
          else if (s.source_reminder_id != null && s.source_reminder_id !== '') suggestionTask.set(s.id, Number(s.source_reminder_id));
        }
        const needsTasks = list.some(s => s.type === 'task' && s.payload?.task_id != null && s.payload.task_id !== '');
        if (needsTasks) refreshCustomerTasks();
        const changed = JSON.stringify(chat.suggestions) !== JSON.stringify(list);
        chat.suggestions = list;
        if (chat.suggestionsUnavailable) { chat.suggestionsUnavailable = false; renderChat(); }
        else if (changed) renderChat();
      } catch {
        if (!host.isConnected || chat.thread?.id !== t.id || ticket !== chat.suggestionsTicket) return;
        if (!chat.suggestionsUnavailable) { chat.suggestionsUnavailable = true; renderChat(); }
      }
    }
    function renderComposer() {
      quoteBox.hidden = !draft.quote?.text;
      if (draft.quote?.text) quoteText.textContent = (draft.quote.author ? draft.quote.author + ' · ' : '') + draft.quote.text;
      if (draft.attachments.length) {
        filesBox.hidden = false;
        filesBox.replaceChildren();
        for (const item of draft.attachments) {
          const chip = msgNode('span','agenda-chat-file-chip' + (item.uploading ? ' is-uploading' : ''));
          if (item.preview) {
            const img = document.createElement('img');
            img.onerror = () => img.remove(); img.src = item.preview; img.alt = '';
            chip.append(img);
          }
          chip.append(msgNode('span','agenda-chat-file-name', item.uploading ? '正在上传…' : (item.name || '图片')));
          if (!chat.sending) {
            const x = msgNode('button','agenda-chat-file-x','×');
            x.type = 'button'; x.title = '移除图片'; x.setAttribute('aria-label','移除图片');
            x.onclick = () => {
              const ix = draft.attachments.indexOf(item);
              if (ix >= 0) { draft.attachments.splice(ix, 1); revokePreview(item); }
              noteEdited();
              persistDraft();
              renderChat();
              chatInput.focus({preventScroll:true});
            };
            chip.append(x);
          }
          filesBox.append(chip);
        }
      } else {
        filesBox.hidden = true;
        filesBox.replaceChildren();
      }
      const uploading = draft.attachments.some(a => a.uploading);
      chatSend.disabled = !(chat.loaded && chatInput.value.trim() && !chat.sending && !chat.deciding && !uploading);
      chatAttach.disabled = !(chat.loaded && !chat.sending && !chat.deciding);
      chatInput.readOnly = chat.sending;
    }
    // Only fold earlier, clearly unrelated turns. A reply stays with its
    // question. Ambiguous context stays visible and the thread stays intact.
    const thisTask = splitTaskText(taskContextPrefix()).context;
    function previousTurns(msgs) {
      const names = [...(customerContacts.get(cid) || [])];
      const current = names.filter(name => mentionsContact(name, r));
      let end = 0;
      while (end < msgs.length && msgs[end].role === 'human') {
        const q = splitTaskText(msgs[end].text);
        if (q.context) {
          if (q.context === thisTask || q.context === taskTitle) break;
        } else if (!current.length || current.some(n => namesPerson(q.body,n)) ||
                   !names.some(n => namesPerson(q.body,n))) break;
        end++;
        while (end < msgs.length && msgs[end].role !== 'human') end++;
      }
      return end;
    }
    let paintedChat = '', paintedEmpty = '';
    function renderChat() {
      if (!host.isConnected) return;
      const nearEnd = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 36;
      const msgs = (chat.thread?.messages || []).slice(-20);
      const past = previousTurns(msgs);
      const signature = JSON.stringify([chat.loaded, past,
        msgs.map(m => [m.id, m.role, m.text, m.hints?.quote?.text || '', m.hints?.quote?.author || '', (m.attachments || []).length]),
        chat.sending, chat.pendingText, chat.pendingQuote?.text || '', chat.pendingAttachments?.length || 0,
        chat.loading, chat.thread?.awaiting, chat.paused,
        chat.suggestions.map(s => [s.id, s.status, s.type, s.payload, suggestionBelongs(s)]),
        chat.suggestionsUnavailable, chat.deciding]);
      let rebuilt = false;
      if (signature !== paintedChat) {
        rebuilt = true;
        const hadThread = paintedChat.startsWith('[true,');
        const previousIds = new Set([...chatLog.querySelectorAll('.agenda-msg')].map(el => el.dataset.id).filter(Boolean));
        const history = msgNode('details','agenda-past');
        history.open = !!chatLog.querySelector('.agenda-past[open]');
        chatLog.replaceChildren();
        if (past) {
          const summary = msgNode('summary','agenda-suggest-summary');
          const caret = msgNode('span','agenda-suggest-caret');
          caret.innerHTML = handIcon('right');
          summary.append(caret, '之前的对话');
          history.append(summary);
          chatLog.append(history);
        }
        chatLog.classList.toggle('is-empty', false);
        paintedEmpty = '';
        for (const [i,m] of msgs.entries()) {
          const mine = m.role === 'human';
          const id = String(m.id || (m.role + ':' + m.text));
          const row = msgNode('article', 'agenda-msg ' + (mine ? 'is-user' : 'is-ai') + (hadThread && !previousIds.has(id) ? ' is-new' : ''));
          row.dataset.id = id;
          const head = msgNode('div','agenda-msg-head');
          head.append(msgNode('small','', mine ? '你' : 'AI'));
          const qbtn = msgNode('button','agenda-msg-quote-btn');
          qbtn.type = 'button';
          qbtn.title = '引用这条';
          qbtn.setAttribute('aria-label','引用这条消息');
          qbtn.innerHTML = quoteIcon;
          const parsed = mine ? splitTaskText(m.text) : {context:'', body:String(m.text || '').replace(/\bsela\b/ig,'AI')};
          const bodyText = parsed.body;
          qbtn.onclick = e => { e.stopPropagation(); setQuote({text:bodyText || m.text || '', author: mine ? '你' : 'AI'}); };
          head.append(qbtn);
          row.append(head);
          const quote = m.hints?.quote;
          for (const q of [quote].flat()) {
            if (q?.text) row.append(msgNode('blockquote','agenda-msg-quote', (q.author ? q.author + ' · ' : '') + q.text));
          }
          if (parsed.context && parsed.context !== thisTask)
            row.append(msgNode('small','agenda-msg-task','待办 · ' + parsed.context));
          row.append(msgNode('div','agenda-msg-body', bodyText));
          if (Array.isArray(m.attachments) && m.attachments.length) row.append(msgNode('small','agenda-msg-attachments', m.attachments.length + ' 个附件'));
          (i < past ? history : chatLog).append(row);
        }
        if (chat.sending && chat.pendingText) {
          const row = msgNode('article','agenda-msg is-user is-pending is-new');
          const head = msgNode('div','agenda-msg-head');
          head.append(msgNode('small','','你'));
          row.append(head);
          if (chat.pendingQuote?.text) row.append(msgNode('blockquote','agenda-msg-quote', (chat.pendingQuote.author ? chat.pendingQuote.author + ' · ' : '') + chat.pendingQuote.text));
          const pending = splitTaskText(chat.pendingText);
          row.append(msgNode('div','agenda-msg-body', pending.body));
          if (chat.pendingAttachments?.length) row.append(msgNode('small','agenda-msg-attachments', chat.pendingAttachments.length + ' 个附件'));
          chatLog.append(row);
        }
        paintedChat = signature;
      }
      const emptyKey = msgs.length === past && !chat.sending && chat.loaded && chat.thread?.awaiting !== 'sela' ? 'empty' : '';
      if (emptyKey !== paintedEmpty) {
        chatLog.querySelector('.agenda-chat-empty')?.remove();
        chatLog.classList.toggle('is-empty', !!emptyKey);
        if (emptyKey) {
          const empty = msgNode('div','agenda-chat-empty');
          const starters = msgNode('div','agenda-chat-starters');
          for (const q of ['上次聊到哪了？','还有待办吗？','怎么回？']) {
            const b = msgNode('button','', q);
            b.type = 'button';
            b.onclick = () => {
              if (chat.sending || chat.deciding || !chat.loaded) return;
              if (chatInput.value.trim()) { chatInput.focus(); return; }
              chatInput.value = q;
              sendText();
            };
            starters.append(b);
          }
          empty.append(starters);
          chatLog.append(empty);
        }
        paintedEmpty = emptyKey;
      }
      chatLog.querySelectorAll('.agenda-suggest-wrap').forEach(el => el.remove());
      chatLog.querySelectorAll('.agenda-suggest-note').forEach(el => el.remove());
      const pendingSugs = (chat.suggestions || []).filter(s => s && s.status === 'pending' && ['task','communication'].includes(s.type));
      const otherSugs = (chat.suggestions || []).filter(s => s && s.status === 'pending' && !['task','communication'].includes(s.type));
      const currentSugs = pendingSugs.filter(s => suggestionBelongs(s));
      const historySugs = pendingSugs.filter(s => !suggestionBelongs(s));
      const kindOf = s => s.type === 'task'
        ? (s.payload?.task_id != null && s.payload.task_id !== '' ? '调整待办' : '创建待办')
        : '记录沟通';
      function suggestionDetails(list, history) {
        const details = document.createElement('details');
        details.className = 'agenda-suggest-wrap' + (history ? ' is-history' : '');
        if (!history && chat.suggestExpanded) details.open = true;
        const summary = document.createElement('summary');
        summary.className = 'agenda-suggest-summary';
        const caret = msgNode('span','agenda-suggest-caret');
        caret.innerHTML = handIcon('right');
        const line = msgNode('span','agenda-suggest-summary-text');
        const kinds = new Set(list.map(kindOf));
        if (otherSugs.length) kinds.add('其他');
        const total = list.length + otherSugs.length;
        line.textContent = history ? '其他建议 · ' + list.length + ' 条'
          : '建议 · ' + [...kinds].join('、') + (total > 1 ? '（' + total + '）' : '');
        if (history) summary.title = '未关联当前待办的建议';
        summary.append(caret, line);
        details.append(summary);
        const body = msgNode('div','agenda-suggest-body');
        for (const s of list) body.append(suggestionCard(s));
        details.append(body);
        details.ontoggle = () => {
          if (!history) chat.suggestExpanded = details.open;
          if (details.open) requestAnimationFrame(() => {
            if (details.isConnected) chatLog.scrollTop = Math.max(0, details.offsetTop - chatLog.offsetTop - 2);
          });
        };
        return details;
      }
      if (currentSugs.length || otherSugs.length) {
        const wrap = suggestionDetails(currentSugs, false);
        for (const s of otherSugs) {
          const note = msgNode('p','agenda-suggest-note','请到「对话」处理');
          wrap.querySelector('.agenda-suggest-body').append(note);
        }
        chatLog.append(wrap);
      }
      if (historySugs.length) chatLog.append(suggestionDetails(historySugs, true));
      chatLog.querySelector('.agenda-chat-suggest-error')?.remove();
      if (chat.suggestionsUnavailable) chatLog.append(msgNode('p','agenda-chat-typing agenda-chat-suggest-error','建议加载失败'));
      chatLog.querySelector('.agenda-chat-typing:not(.agenda-chat-suggest-error)')?.remove();
      const thinking = chat.loading && !chat.thread ? '正在读取对话…' :
        chat.sending ? '正在发送…' :
        chat.thread?.awaiting === 'sela' && !chat.paused ? 'AI 正在回复…' : '';
      if (thinking) chatLog.append(msgNode('p','agenda-chat-typing', thinking));
      const status = chat.error || chat.notice || (chat.paused ? '暂未收到回复，可稍后重试' : chat.loading && chat.thread ? '正在更新对话…' : '');
      chatStatus.hidden = !status;
      chatStatus.classList.toggle('is-error', !!chat.error);
      chatStatusText.textContent = status;
      chatRetry.hidden = !chat.retry;
      chatRetry.textContent = chat.retry === 'load' ? '重试' : '查看回复';
      chatRetry.onclick = () => chat.retry === 'load' ? loadThread(true) : resumePoll();
      renderComposer();
      fitInput();
      if (rebuilt && chat.anchorId) {
        const target = chatLog.querySelector('.agenda-msg[data-id="' + (window.CSS?.escape ? CSS.escape(chat.anchorId) : chat.anchorId.replace(/"/g,'\\"')) + '"]');
        if (target) chatLog.scrollTop = Math.max(0, target.offsetTop - chatLog.offsetTop - 2);
        else if (nearEnd || chat.sending) chatLog.scrollTop = chatLog.scrollHeight;
      } else if (nearEnd || chat.sending) chatLog.scrollTop = chatLog.scrollHeight;
    }
    function schedulePoll(delay) {
      clearTimeout(chat.timer);
      if (!host.isConnected || !chat.thread || chat.thread.awaiting !== 'sela' ||
          chat.sending || chat.polling || chat.deciding || chat.paused || chat.retry) return;
      chat.timer = setTimeout(pollThread, delay ?? chat.delay);
    }
    function resumePoll() {
      chat.paused = false;
      chat.failures = 0;
      chat.rounds = 0;
      chat.delay = 900;
      chat.error = '';
      chat.retry = '';
      if (chat.thread?.awaiting === 'sela') pollThread();
      else renderChat();
    }
    async function pollThread() {
      const t = chat.thread;
      if (!host.isConnected || !t || t.awaiting !== 'sela' || chat.polling || chat.sending || chat.deciding) return;
      chat.polling = true;
      chat.timer = 0;
      try {
        const brief = (await api('/api/inbox/threads/' + encodeURIComponent(t.id) + '?brief=1', {silentError:true, retryAttempts:1}))?.thread;
        if (!host.isConnected || chat.thread?.id !== t.id) return;
        if (!brief || brief.id !== t.id || !Number.isSafeInteger(brief.revision) || brief.revision < t.revision) throw new Error('会话状态无效');
        if (brief.revision === t.revision) {
          chat.polling = false;
          chat.rounds++;
          chat.delay = Math.min(6000, Math.max(900, Math.round(chat.delay * 1.55)));
          if (chat.rounds >= 15) { chat.paused = true; chat.retry = 'poll'; renderChat(); return; }
          schedulePoll(chat.delay);
          return;
        }
        const full = (await api('/api/inbox/threads/' + encodeURIComponent(t.id), {silentError:true, retryAttempts:1}))?.thread;
        if (!host.isConnected || chat.thread?.id !== t.id) return;
        if (!full || full.id !== t.id || full.subject !== 'customer:' + cid) throw new Error('会话读取失败');
        const beforeIds = new Set((chat.thread?.messages || []).map(m => String(m.id)));
        const nextMessages = (full.messages || []).slice(-20);
        const newAnswer = [...nextMessages].reverse().find(m => m.role !== 'human' && !beforeIds.has(String(m.id)));
        if (newAnswer) chat.anchorId = String(newAnswer.id);
        chat.thread = {...full, messages:nextMessages};
        chat.polling = false;
        chat.failures = 0;
        chat.rounds = 0;
        chat.delay = 900;
        chat.error = '';
        chat.retry = '';
        chat.paused = false;
        renderChat();
        schedulePoll();
        readSuggestions();
      } catch {
        chat.polling = false;
        if (!host.isConnected) return;
        chat.failures++;
        chat.delay = Math.min(8000, 1000 * 2 ** Math.min(3, chat.failures - 1));
        chat.retry = 'poll';
        chat.error = chat.failures >= 5 ? '暂时连不上，稍后点查看回复' : '连接中断，正在重试…';
        if (chat.failures >= 5) chat.paused = true;
        renderChat();
        if (!chat.paused) schedulePoll(chat.delay);
      }
    }
    async function loadThread(force) {
      if (chat.loading || chat.sending) return;
      if (chat.loaded && !force) return;
      chat.loading = true;
      chat.error = '';
      chat.retry = '';
      renderChat();
      try {
        const list = await api('/api/inbox/threads?status=all&subject=' + encodeURIComponent('customer:' + cid) + '&limit=1', {silentError:true, retryAttempts:1});
        if (!host.isConnected) return;
        const item = (list?.threads || [])[0];
        if (!item || !item.id) {
          chat.thread = null;
          chat.loaded = true;
          chat.loading = false;
          chat.error = '';
          chat.retry = '';
          chat.suggestions = [];
          chat.suggestionsUnavailable = false;
          chat.suggestionsTicket++;
          renderChat();
          return;
        }
        const full = (await api('/api/inbox/threads/' + encodeURIComponent(item.id), {silentError:true, retryAttempts:1}))?.thread;
        if (!host.isConnected) return;
        if (!full || full.id !== item.id || full.subject !== 'customer:' + cid) throw new Error('会话与客户不匹配');
        const threadChanged = chat.thread?.id !== full.id;
        chat.thread = {...full, messages:(full.messages || []).slice(-20)};
        if (threadChanged) { chat.suggestions = []; chat.suggestionsUnavailable = false; }
        chat.loaded = true;
        chat.loading = false;
        chat.failures = 0;
        chat.rounds = 0;
        chat.paused = false;
        chat.delay = 900;
        chat.error = '';
        chat.retry = '';
        renderChat();
        schedulePoll();
        readSuggestions();
      } catch (e) {
        if (!host.isConnected) return;
        chat.loading = false;
        if (chat.loaded) {
          chat.error = '对话刷新失败';
          chat.retry = 'load';
        } else {
          chat.error = e?.message ? '对话读取失败：' + e.message : '对话读取失败';
          chat.retry = 'load';
        }
        renderChat();
      }
    }
    async function sendText() {
      const text = chatInput.value.trim();
      if (!text || chat.sending || chat.deciding || !chat.loaded) return;
      if (draft.attachments.some(a => a.uploading)) { chat.error = '图片上传中…'; renderChat(); return; }
      const attachmentIds = draft.attachments.map(a => a.file_object_id).filter(Boolean);
      const quote = draft.quote?.text ? {text:draft.quote.text, ...(draft.quote.author ? {author:draft.quote.author} : {})} : null;
      const prefix = taskContextPrefix();
      const outboundText = prefix && !text.startsWith(prefix) ? prefix + '\n' + text : text;
      const files = draft.attachments.filter(a => a.file_object_id).map(a => ({id:a.file_object_id, name:a.name || ''}));
      const parts = {customerId:cid, text, outbound:outboundText, quote, files};
      const unresolved = attemptOf(key);
      // 原样重发：正文、引用、附件都没动，沿用上一次的会话、版本和幂等键，
      // 服务端认出是同一次请求，不会再写一条。
      const verbatim = !!(unresolved && !unresolved.superseded && attemptMatches(unresolved, parts));
      // 改写过：这次是新消息，但旧的那次可能其实已经写进去了，发完核对一下并说明。
      const stale = unresolved && !verbatim ? sameRequestCopy(unresolved) : null;
      const attempt = verbatim ? unresolved : {
        customerId:cid, text, outbound:outboundText, quote, files,
        key:newKey('today'), openKey:'', threadId:chat.thread?.id || '',
        seenRevision:null, at:Date.now(), superseded:false
      };
      saveAttempt(key, attempt);
      store();
      chat.anchorId = '';
      chat.sentTask = {id:r.id, known:new Set((chat.suggestions || []).map(s => s.id))};
      chat.sending = true;
      chat.pendingText = text;
      chat.pendingQuote = attempt.quote;
      chat.pendingAttachments = attempt.files.map(f => ({name:f.name}));
      chat.error = '';
      chat.notice = '';
      chat.retry = '';
      chat.paused = false;
      chat.failures = 0;
      chat.rounds = 0;
      chatInput.value = '';
      chatInput.focus({preventScroll:true});
      renderChat();
      function complete(thread) {
        const sentFiles = draft.attachments.slice();
        draft.chat = '';
        draft.quote = null;
        draft.attachments = [];
        for (const f of sentFiles) revokePreview(f);
        persistDraft();
        saveAttempt(key, null);
        chat.thread = {...thread, messages:(thread.messages || []).slice(-20)};
        chat.loaded = true;
        chat.sending = false;
        chat.pendingText = '';
        chat.pendingQuote = null;
        chat.pendingAttachments = [];
        chat.delay = 900;
        // 改写过才可能重复：旧请求其实发出去了，就把两条都说清楚。
        if (stale && threadHasKey(thread, stale.key)) chat.notice = '上一条其实已经发出，两条都在对话里';
        renderChat();
        schedulePoll();
        readSuggestions();
      }
      try {
        let t = chat.thread;
        // 先核对上一次究竟写没写进去：响应丢失时服务端可能已经存下了。
        if (verbatim) {
          const known = await readThreadFor(cid, attempt.threadId).catch(() => null);
          if (!host.isConnected) return;
          if (known && threadHasKey(known, attempt.key)) { complete(known); return; }
          if (known) {
            t = known;
            // 核对之后服务端仍停在同一版：第一次请求根本没写进去（例如没到服务端），
            // 这次直接沿用原来的版本，不必再触发一次“对话已更新”。已经打开了会话，
            // 就不再依赖用户看到的那份快照。
            if (Number.isSafeInteger(attempt.seenRevision) && known.revision === attempt.seenRevision) attempt.seenRevision = null;
            if (Number.isSafeInteger(attempt.seenRevision)) t = {...t, revision:attempt.seenRevision};
          }
        }
        if (!t) {
          const openKey = attempt.openKey || ('open-' + attempt.key.slice(0,190));
          attempt.openKey = openKey;
          const opened = await api('/api/inbox/customers/' + cid + '/thread', {
            method:'POST', body:JSON.stringify({idempotency_key:openKey}),
            silentError:true, skipGlobalSync:true, retryAttempts:1
          });
          if (!host.isConnected) return;
          if (!opened?.thread || opened.thread.subject !== 'customer:' + cid) throw new Error('会话与客户不匹配');
          t = opened.thread;
        }
        attempt.threadId = t.id;
        let res = null;
        for (let pass = 0; pass < 2 && !res; pass++) {
          // 重试沿用第一次的 seen_revision，服务端才能对上同一份请求；
          // 只有确认没写进去（thread_changed 且回执不存在）才换成新版本。
          const seen = pass === 0 && Number.isSafeInteger(attempt.seenRevision) ? attempt.seenRevision : t.revision;
          attempt.seenRevision = seen;
          const endpoint = '/api/inbox/threads/' + encodeURIComponent(t.id) + (t.status === 'closed' ? '/resume' : '/reply');
          const body = {text:attempt.outbound, seen_revision:seen, idempotency_key:attempt.key};
          if (taskTitle) body.task_context = {reminder_id:Number(r.id), title:taskTitle, ...(taskReasonOf(r) ? {reason:taskReasonOf(r)} : {})};
          if (attempt.quote) body.quote = attempt.quote;
          const ids = attempt.files.map(f => f.id);
          if (ids.length) body.attachment_ids = ids;
          try {
            res = await api(endpoint, {
              method:'POST', body:JSON.stringify(body), silentError:true, skipGlobalSync:true, retryAttempts:1
            });
          } catch (err) {
            const code = err?.code || err?.error?.code || '';
            if (pass === 0 && (code === 'thread_changed' || code === 'thread_closed')) {
              const fresh = await readThreadFor(cid, t.id).catch(() => null);
              if (!host.isConnected) return;
              if (fresh && threadHasKey(fresh, attempt.key)) { complete(fresh); return; }
              if (!fresh) throw err;
              t = fresh;
              attempt.threadId = fresh.id;
              attempt.seenRevision = null;
              continue;
            }
            throw err;
          }
        }
        if (!res?.thread || res.thread.id !== t.id || res.thread.subject !== 'customer:' + cid) throw new Error('对话回复无效');
        complete(res.thread);
      } catch (e) {
        if (!host.isConnected) return;
        chat.sending = false;
        chat.sentTask = null;
        chat.pendingText = '';
        chat.pendingQuote = null;
        chat.pendingAttachments = [];
        if (!chatInput.value.trim()) chatInput.value = text;
        draft.chat = chatInput.value;
        persistDraft();
        const code = e?.code || e?.error?.code || '';
        const status = Number(e?.status) || 0;
        if (code === 'idempotency_conflict') {
          // 同一个键被当成另一份请求：先看对话里有没有它，有就是已经发出。
          const known = await readThreadFor(cid, attempt.threadId).catch(() => null);
          if (!host.isConnected) return;
          if (known && threadHasKey(known, attempt.key)) { complete(known); return; }
          // 对话里没有，说明没写进去；键作废，下次换新键发。
          saveAttempt(key, null);
          chat.notice = '这次发送的身份有冲突，已重新读取对话，请核对后再发';
          renderChat();
          loadThread(true);
          return;
        }
        if (code === 'thread_changed' || code === 'thread_closed' || (e?.status === 409 && /新消息|thread/i.test(String(e?.message || '')))) {
          chat.notice = '对话刚有新消息，原内容已保留，再发一次就好';
          renderChat();
          loadThread(true);
          return;
        }
        if (status >= 400 && status < 500) {
          // 服务端明确拒绝，没有写入；这个键不再承载任何请求。
          saveAttempt(key, null);
          chat.error = '没发出去，草稿已保留';
          renderChat();
          return;
        }
        // 连不上、超时：请求可能已经到了，保留原身份，原样再发不会重复。
        chat.error = '没发出去，草稿已保留，再发不会重复';
        renderChat();
      }
    }
    chatInput.addEventListener('input', () => {
      store();
      noteEdited();
      chat.error = '';
      renderChat();
    });
    chatInput.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        sendText();
      }
    });
    chatInput.addEventListener('paste', e => {
      const items = e.clipboardData?.items || [];
      for (const it of items) {
        if (it.kind === 'file' && /^image\//i.test(it.type)) {
          const file = it.getAsFile();
          if (file) { e.preventDefault(); addFiles([file]); return; }
        }
      }
    });
    chatLog.addEventListener('mouseup', () => {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) return;
      const closestBody = node => {
        const el = node?.nodeType === 3 ? node.parentElement : node;
        return el?.closest?.('.agenda-msg-body');
      };
      const body = closestBody(sel.anchorNode);
      if (!body || !chatLog.contains(body) || closestBody(sel.focusNode) !== body) return;
      const row = body.closest('.agenda-msg');
      if (!row || row.classList.contains('is-pending')) return;
      setQuote({text:sel.toString(), author: row.classList.contains('is-user') ? '你' : 'AI'});
      try { sel.removeAllRanges(); } catch {}
    });
    quoteRemove.onclick = () => setQuote(null);
    chatAttach.onclick = () => {
      if (chat.sending || chat.deciding || !chat.loaded) return;
      fileInput.click();
    };
    fileInput.onchange = () => {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      addFiles(files);
    };
    chatSend.onclick = () => sendText();
    host._resumeChat = () => {
      if (chat.thread?.awaiting === 'sela') schedulePoll(400);
    };
    host._renderChat = renderChat;
    renderChat();
    loadThread(false);
    refreshCustomerTasks();
    host.oninput = () => { store(); };
    for (const b of [move,next]) b.onclick = () => {
      draft.mode = draft.mode === b.dataset.action ? '' : b.dataset.action;
      display();
      (draft.mode === 'move' ? date : draft.mode ? title : chatInput).focus();
    };
    submit.onclick = async () => {
      if (saving.has(key)) return;
      store();
      const current = epoch;
      const moving = draft.mode === 'move';
      const planning = draft.mode === 'next';
      const target = draft.mode ? date.value : '';
      if (draft.mode && (!target || (planning && !title.value.trim()) || (moving && target === day(r)))) {
        error.textContent = moving ? '请选择新的日期' : '请填写下一步和日期';
        error.hidden = false;
        (planning && !title.value.trim() ? title : date).focus();
        return;
      }
      saving.add(key);
      host.inert = true;
      submit.textContent = '保存中…';
      try {
        await check(r.customer_id,target,r.id);
        if (current !== epoch) return;
        const payload = moving ? {customer_id:r.customer_id,remind_date:target} :
          { activity_content:'',activity_type:'task_completed',
            direction:'unknown', ...(planning ? {next_task:draft.title.trim(), next_follow_up:target} : {}) };
        const saved = await api('/api/reminders/' + Number(r.id) + (moving ? '/reschedule' : ''), {
          method:moving ? 'POST' : 'PUT', body:JSON.stringify(payload), skipGlobalSync:true, silentError:true, retryAttempts:1
        });
        if (current !== epoch) return;
        if (!saved || !(moving ? saved.success : saved.activity_id)) throw new Error('无法确认保存结果，请刷新核对');
        delete _customerWorkspaceCache[r.customer_id];
        if (typeof _todayFactsCache !== 'undefined') delete _todayFactsCache[r.customer_id];
        let kept = false;
        if (moving) {
          draft.move = draft.mode = '';
          persistDraft();
        } else {
          const hasUnsent = !!(String(draft.chat || '').trim() || draft.quote?.text || (draft.attachments || []).length);
          if (hasUnsent) {
            // Completing the task must not send or record the unsent draft; keep
            // it in the recovery area so the person can read or copy it later.
            draft.mode = ''; draft.title = ''; draft.date = ''; draft.move = '';
            draft.completed = { taskId:Number(r.id), title:taskTitleOf(r), customer:r.customer_company || r.customer_name || draft.name || '', at:Date.now() };
            draft.recoveredOpen = true;
            drafts.set(key, draft);
            kept = true;
          } else {
            for (const a of draft.attachments || []) revokePreview(a);
            drafts.delete(key);
          }
        }
        if (editor.firstChild?.dataset.key === key) editor.replaceChildren();
        const doneLabel = saved.merged_into ? '已与同日待办合并' : moving ? '已改期' : planning ? '已完成并安排' : '已完成';
        showCompleteUndoToast(saved, doneLabel + (kept ? ' · 草稿已保留' : ''));
        if (currentPage === 'dashboard') loadDashboard();
      } catch (e) {
        if (current !== epoch) return;
        const visible = editor.firstChild?.dataset.key === key && !dock.hidden;
        const message = e.message || '保存失败，请核对待办';
        if (!visible) showToast(escapeHtml(message),'error');
        else {
          const notice = editor.querySelector('.agenda-warning');
          notice.textContent = message;
          notice.hidden = false;
        }
      } finally {
        if (current === epoch) {
          saving.delete(key);
          if (editor.firstChild?.dataset.key === key) {
            editor.firstChild.inert = false;
            editor.querySelector('[data-action=save]').textContent = moving ? '保存改期' : planning ? '完成并安排' : '完成';
          }
          // Dashboard refresh may run while the key is still in saving; once it is
          // released, re-render the recovery area so an unsent draft can't be skipped.
          sync();
        }
      }
    };
    host.onkeydown = e => {
      if (e.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submit.click(); }
      if (e.key === 'Escape') { e.stopPropagation(); list.querySelector('.selected')?.focus(); selectTodayReminder(r.id); }
    };
    display();
    host.inert = saving.has(key);
    replies(r,host);
  }
  list.addEventListener('keydown', e => {
    if (!e.target.matches('.tide-row') || !['ArrowDown','ArrowUp'].includes(e.key)) return;
    const rows = [...list.querySelectorAll('.tide-row')].filter(el => el.offsetHeight);
    const ix = rows.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1);
    e.preventDefault();
    rows[ix]?.focus();
  });
  return { wide, layout, dateTitle, drawDay, transition, week, group, counts, open, check, reset, sync, locate, recorded, cancelMotion, refresh: () => { inbox = null; }, dirty: () => !!(drafts.size || saving.size) };
})();
