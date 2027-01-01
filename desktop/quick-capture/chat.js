'use strict';

// A draft, request receipt and response belong to one customer, even after the
// window is hidden or another customer's seed arrives.
function captureConversation(cap, reader, hooks) {
  const $ = id => document.getElementById(id);
  const root = $('reader'), log = $('chatLog'), input = $('chatInput');
  const toggle = $('contextToggle');
  const narrow = matchMedia('(max-width:619px)');
  setupColumnDivider($('columnDivider'), narrow);
  document.body.classList.add('one-to-one');
  toggle.hidden = false;
  const status = $('chatStatus'), retry = status.querySelector('button');
  const sessions = new Map();
  const fresh = () => ({text:'', suggestions:[], decisions:new Map(), sent:new Set(), delay:900});
  let current = fresh(), active = false, timer;
  const dirty = c => !!(c.text.trim() || c.quote || c.image || c.sending || c.deciding);
  const waiting = c => c.thread?.awaiting === 'sela';
  const visible = c => c === current && active && !document.hidden;
  const node = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    el.textContent = text || '';
    if (tag === 'button') el.type = 'button';
    return el;
  };
  async function call(op, args) {
    try { return await cap.chat(op,args); }
    catch { return {ok:false, code:'network_error', error:'连接中断，已保留输入。请重试'}; }
  }
  function controls() {
    const c = current;
    input.readOnly = !!c.sending;
    $('chatSend').disabled = !!(c.sending || c.queued || c.refresh || c.deciding || !c.text.trim());
    log.toggleAttribute('data-composing', !!(c.text || c.quote || c.image));
    $('chatPaste').disabled = !!c.sending;
    const network = c.failures ? '连接中断，暂时无法确认回复。恢复后将自动查看' : '';
    const progress = c.sending ? '正在发送…' : c.queued ? '读取对话后发送，编辑可取消' : c.loading ? '正在读取对话…' : '';
    const note = c.error || progress || network || (c.paused ? '暂未收到回复，可稍后查看' : '');
    status.hidden = !active || !note;
    status.querySelector('span').textContent = note.replace(/\bsela\b/ig,'AI');
    retry.hidden = !c.refresh && !c.failures && !c.paused;
    retry.disabled = !!(c.polling || c.sending || c.loading);
    retry.onclick = () => c.refresh ? load(c) : resume(c);
    $('manualMode').textContent = active ? '写记录' : '问 AI';
    $('manualMode').title = active ? '返回记录 (Esc)' : '问 AI';
    $('manualMode').setAttribute('aria-label', active ? '返回记录' : '问 AI');
  }
  function restoreInput() {
    const c = current;
    if (input.value !== c.text) input.value = c.text;
    $('chatQuote').hidden = !c.quote;
    const quote = $('chatQuote').querySelector('span');
    quote.textContent = quote.title = c.quote ? c.quote.author + '  ·  ' + c.quote.text : '';
    $('chatImage').hidden = !c.image;
    const img = $('chatImage').querySelector('img');
    if (c.image) img.src = c.image;
    else img.removeAttribute('src');
    controls();
  }
  // Keep customer evidence separate from the AI transcript and its payload.
  function context(open) {
    document.body.classList.toggle('show-context',open);
    toggle.setAttribute('aria-expanded',String(open));
    if (!open) reader.dismissSearch();
  }
  function talk(on) {
    log.hidden = !on;
    if (on) {
      if (narrow.matches) context(false);
      log.scrollTop = log.scrollHeight;
    }
  }
  function facts(section) {
    if (!current.owner || current.reading) return;
    reader.load(current.owner,section || 'history',current.initial);
    current.initial = null;
    current.reading = true;
  }
  toggle.onclick = () => {
    context(!document.body.classList.contains('show-context'));
    if (!document.body.classList.contains('show-context')) (active ? input : $('content')).focus();
  };
  narrow.onchange = () => context(!narrow.matches);
  function mode(on, section) {
    if (!on) current.queued = false;
    active = on;
    document.body.classList.toggle('is-chat', on);
    document.querySelector('h1').textContent = on ? '对话' : '记录';
    for (const id of ['chatComposer','chatPaste','chatSend']) $(id).hidden = !on;
    log.hidden = !on || !current.owner;
    if (current.owner) {
      facts(section);
      if (on) log.scrollTop = log.scrollHeight;
      if (section && !narrow.matches) context(true);
    }
    restoreInput();
    if (!on) clearTimeout(timer);
    else if (current.owner && !current.loaded) load(current);
    else if (current.failures || current.paused) resume(current);
    else { schedule(current); refreshSuggestions(current); }
    controls();
  }
  function card(c, item) {
    const task = item.type === 'task', p = item.payload || {};
    const reschedule = task && p.task_id != null && p.task_id !== '';
    const box = node('section', '', 'suggestion');
    box.append(node('small',task ? (reschedule ? '调整待办' : '待办建议') : '记录已发送的沟通'),
      node('div',task ? p.title : p.content), node('small',task ? p.due_date : [p.channel,p.sent_at].filter(Boolean).join(' · ')));
    const confirm = node('button',task ? (reschedule ? '保存改期' : '添加待办') : '确认记录');
    const ignore = node('button','忽略');
    const sent = node('input');
    if (!task) {
      sent.type = 'checkbox';
      sent.checked = c.sent.has(item.id);
      const label = node('label');
      label.append(sent, '我已向客户发出这条消息');
      box.append(label);
      confirm.disabled = !sent.checked;
      sent.onchange = () => {
        if (sent.checked) c.sent.add(item.id); else c.sent.delete(item.id);
        confirm.disabled = !sent.checked;
      };
    }
    confirm.onclick = () => {
      if (!task && !sent.checked) return;
      const taskPayload = {title:p.title,due_date:p.due_date};
      if (reschedule) taskPayload.task_id = p.task_id;
      decide(c,item,'confirm',task ? taskPayload :
        {content:p.content,channel:p.channel,sent_at:p.sent_at,direction:'outbound',sent_confirmed:true});
    };
    ignore.onclick = () => decide(c,item,'ignore',{});
    box.append(confirm,ignore);
    return box;
  }
  // 建议已在别处处理、或目标待办已不存在：卡片状态已经过期，必须重读而不是让按钮反复报错。
  const STALE_DECISION = new Set(['suggestion_already_consumed','not_found','suggestion_not_found',
    'task_not_found','task_completed','task_already_completed','task_already_done']);
  const staleDecision = res => STALE_DECISION.has(res.code) || res.status === 404;
  async function decide(c,item,action,payload) {
    if (c !== current || c.sending || c.deciding || c.loading) return;
    const token = item.id + action;
    if (!c.decisions.has(token)) c.decisions.set(token,crypto.randomUUID());
    c.deciding = true;
    controls();
    const res = await call('decide',{customerId:c.owner.id,threadId:c.thread.id,suggestionId:item.id,
      action,payload,key:c.decisions.get(token)});
    c.deciding = false;
    if (res.ok) {
      c.decisions.delete(token);
      c.sent.delete(item.id);
      c.suggestions = c.suggestions.filter(s => s.id !== item.id);
      const reschedule = item.type === 'task' && item.payload?.task_id != null && item.payload.task_id !== '';
      c.notice = action === 'ignore' ? '已忽略' : item.type === 'task' ? (reschedule ? '已调整待办' : '已添加待办') : '已记录沟通';
      c.reading = false;
      c.initial = null;
      c.error = '';
      if (c === current) {
        if (action === 'confirm') facts();
        render(c);
        readSuggestions(c);
        schedule(c);
      }
      return;
    }
    if (staleDecision(res)) {
      c.decisions.delete(token);
      const consumed = res.code === 'suggestion_already_consumed';
      const message = consumed ? '这条建议已经在别处处理' : (res.error || '这条建议已失效');
      // 后端明确说这条已经处理掉了：先本地移除，重读失败也不会继续挂在线上。
      if (consumed) c.suggestions = c.suggestions.filter(s => s.id !== item.id);
      c.error = '';
      if (c !== current) return;
      render(c);
      const reloaded = await resync(c);
      if (c !== current) return;
      const stillPending = reloaded && c.suggestions.some(s => s.id === item.id && s.status === 'pending');
      if (!reloaded) {
        c.error = message;
      } else if (stillPending) {
        c.error = message;
        c.notice = '';
      } else {
        c.error = '';
        c.notice = consumed ? '这条建议已经在别处处理，已更新列表' : '这条建议已失效，已更新列表';
      }
      render(c);
      return;
    }
    c.error = res.error;
    if (c === current) {
      render(c);
      schedule(c);
    }
  }
  function render(c) {
    if (current !== c) return;
    const previous = log.scrollTop;
    const nearEnd = log.scrollHeight - previous - log.clientHeight < 40;
    log.replaceChildren();
    for (const m of (c.thread?.messages || []).slice(-20)) {
      const row = node('article');
      const author = m.role === 'human' ? '你' : 'AI';
      row.append(node('b',author));
      for (const quote of [m.hints?.quote].flat()) {
        if (quote?.text) row.append(node('blockquote',quote.text));
      }
      if (m.attachments?.length) row.append(node('small',m.attachments.length + ' 个附件'));
      const body = node('div',m.role === 'human' ? m.text : String(m.text || '').replace(/\bsela\b/ig,'AI'),'message');
      body.dataset.author = author;
      row.append(body);
      log.append(row);
    }
    if (!log.children.length && c.loaded) {
      const empty = node('div','','starters');
      for (const question of ['上次聊到哪了？','还有哪些待办？']) {
        const start = node('button',question+' ↗');
        start.onclick = () => { if (!c.text) pasteText(question); else input.focus(); };
        empty.append(start);
      }
      log.append(empty);
    }
    if (waiting(c) && !c.failures && !c.refresh && !c.paused) log.append(node('p','正在回复…','muted'));
    for (const s of c.suggestions) {
      if (s.status !== 'pending') continue;
      if (['task','communication'].includes(s.type)) log.append(card(c,s));
      else log.append(node('p','还有一条建议可在主窗口查看','muted'));
    }
    if (c.suggestionsUnavailable) log.append(node('p','建议暂时无法读取','muted'));
    if (c.notice) log.append(node('p',c.notice,'muted'));
    log.scrollTop = nearEnd || c.sending ? log.scrollHeight : previous;
    controls();
  }
  async function readSuggestions(c) {
    const thread = c.thread;
    if (!thread || !c.owner) return;
    const ticket = c.suggestionsTicket = (c.suggestionsTicket || 0) + 1;
    const res = await call('suggestions',{customerId:c.owner.id,threadId:thread.id,revision:thread.revision});
    // An object identifies this particular load, even if a reload has the same revision.
    // The ticket discards an older response that arrives after a newer read started.
    if (c.suggestionsTicket !== ticket || c.thread !== thread || c.loading || c.sending || c.deciding ||
        sessions.get(Number(c.owner.id)) !== c) return;
    if (res.ok && (res.threadId !== thread.id || res.revision !== thread.revision)) return;
    if (!res.ok) {
      // A transient read failure keeps the cards that were already on screen.
      c.suggestionsUnavailable = true;
      render(c);
      return;
    }
    c.suggestionsUnavailable = false;
    c.suggestions = res.suggestions;
    render(c);
  }
  function refreshSuggestions(c) {
    if (c !== current || !c.owner || !c.thread || !c.loaded || c.loading || c.sending || c.deciding || c.refresh) return;
    return readSuggestions(c);
  }
  function receive(c,res,withSuggestions = true) {
    // Keep the cards already shown on the same thread until the fresh pending
    // list arrives; never wipe them just because a new message was sent.
    const sameThread = !!(c.thread?.id && res.thread?.id === c.thread.id);
    c.thread = res.thread;
    c.loaded = true;
    if (!sameThread) {
      c.suggestions = [];
      c.suggestionsUnavailable = false;
    }
    c.failures = c.rounds = 0;
    c.paused = false;
    c.delay = 900;
    render(c);
    schedule(c);
    return withSuggestions && c.thread ? readSuggestions(c) : Promise.resolve();
  }
  // Re-read the thread and its pending suggestions without disturbing the draft.
  async function resync(c) {
    if (c !== current || !c.owner || c.loading || c.sending || c.deciding) return false;
    clearTimeout(timer);
    c.refresh = false;
    c.error = '';
    c.loading = true;
    controls();
    const res = await call('load',{customerId:c.owner.id});
    c.loading = false;
    if (c !== current) return false;
    if (!res.ok) {
      c.refresh = true;
      c.suggestionsUnavailable = true;
      c.error = res.error || '对话读取失败';
      render(c);
      return false;
    }
    await receive(c,res,true);
    return true;
  }
  async function load(c) {
    if (!c.owner || c.loading || c.sending || c.deciding || c.polling) return;
    clearTimeout(timer);
    c.refresh = false;
    c.error = '';
    c.loading = true;
    controls();
    const pending = c.preload;
    c.preload = null;
    const res = await (pending || call('load',{customerId:c.owner.id}));
    c.loading = false;
    const queued = c.queued && visible(c);
    c.queued = false;
    if (res.ok) {
      await receive(c,res,!queued);
      if (queued) send();
    } else {
      c.refresh = true;
      c.error = res.error || '对话读取失败';
      if (current === c) controls();
    }
  }
  function schedule(c) {
    if (!visible(c)) return;
    clearTimeout(timer);
    if (!waiting(c) || c.deciding || c.loading || c.sending || c.polling || c.refresh || c.paused) return;
    timer = setTimeout(() => poll(c), c.delay);
  }
  function resume(c) {
    if (!waiting(c) || !visible(c) || c.refresh) return;
    clearTimeout(timer);
    c.rounds = 0;
    if (c.paused) { c.paused = false; render(c); }
    if (c.polling) { c.recheck = true; return; }
    poll(c);
  }
  async function poll(c) {
    if (!visible(c) || !waiting(c) || c.polling || c.loading || c.sending || c.deciding || c.refresh) return;
    const thread = c.thread;
    c.polling = true;
    if (c.failures) controls();
    const res = await call('poll',{customerId:c.owner.id,threadId:thread.id,revision:thread.revision});
    c.polling = false;
    const recheck = c.recheck;
    c.recheck = false;
    if (thread !== c.thread || c.sending || c.loading || c.deciding) return schedule(c);
    if (res.ok && !res.unchanged) return receive(c,res);
    const wasOffline = !!c.failures;
    if (!res.ok) {
      if (res.code && res.code !== 'network_error' && res.code !== 'service_unavailable') {
        c.refresh = true;
        c.error = res.error || '无法读取当前对话，请重新读取';
      } else {
        c.failures++;
        c.delay = Math.min(60000, 1000 * 2 ** Math.min(6,c.failures));
        if (recheck) return resume(c);
      }
    } else {
      c.delay = c.failures ? 900 : Math.min(6000,c.delay * 1.55);
      c.failures = 0;
      c.paused = ++c.rounds >= 15;
    }
    if (wasOffline !== !!c.failures || c.paused || c.refresh) render(c);
    else if (c === current && wasOffline) controls();
    schedule(c);
  }
  window.addEventListener('offline', () => {
    const c = current;
    if (!waiting(c) || c.refresh) return;
    c.failures = Math.max(1,c.failures);
    c.paused = false;
    c.delay = Math.max(c.delay,2000);
    render(c);
    schedule(c);
  });
  window.addEventListener('online', () => resume(current));
  async function send() {
    const c = current, text = c.text.trim();
    if (!active || !text || c.sending || c.deciding || hooks.busy()) return;
    if (!c.owner) { $('customerSearch').focus(); c.error = '先选择客户，问题会保留'; return controls(); }
    if (c.loading) {
      c.queued = true;
      return controls();
    }
    if (c.refresh || !c.loaded) return;
    clearTimeout(timer);
    c.sending = true;
    c.notice = c.error = '';
    controls();
    talk(true);
    const t = c.thread;
    c.attempt ||= {customerId:c.owner.id,threadId:t?.id || '',revision:t?.revision || 0,
      status:t?.status || 'open',text,quote:c.quote,image:c.image,key:crypto.randomUUID()};
    const res = await call('send',c.attempt);
    const sent = !!res.ok;
    if (res.ok) {
      c.text = '';
      c.quote = c.image = c.attempt = null;
      receive(c,res,false);
    } else {
      c.error = res.error || '未能发送，请重试';
      if (['thread_changed','thread_closed'].includes(res.code)) { c.refresh = true; c.attempt = null; }
    }
    c.sending = false;
    if (c === current) {
      restoreInput();
      if (active && !log.hidden && document.activeElement !== $('question')) input.focus();
      if (sent && c.thread) readSuggestions(c);
      schedule(c);
    }
  }
  function edit(change) {
    const c = current;
    if (c.sending) return;
    c.queued = false;
    Object.assign(c,change);
    c.attempt = null;
    if (!c.refresh) c.error = '';
    restoreInput();
  }
  function pasteText(text) {
    if (current.sending) return;
    input.focus();
    if (input.value.length + text.length > input.maxLength) {
      current.error = '文字超过 8000 字，请选取需要的部分';
      return controls();
    }
    input.setRangeText(text,input.selectionStart,input.selectionEnd,'end');
    edit({text:input.value});
  }
  async function pasteImage() {
    const c = current;
    const image = await cap.readClipboardImage().catch(() => '');
    if (c !== current || !active || c.sending) return;
    if (!image) { c.error = '剪贴板里没有可用的截图'; return controls(); }
    edit({image});
    input.focus();
  }
  function cite(el, whole) {
    if (current.sending || current.deciding || hooks.busy() || (!root.contains(el) && !log.contains(el))) return;
    const sel = getSelection();
    const selected = el.contains(sel.anchorNode) && el.contains(sel.focusNode) && sel.toString().trim();
    const raw = selected || (whole && el.textContent.trim());
    if (!raw) return;
    if (!active) { hooks.beforeSwitch(); mode(true); }
    const text = raw.length > 500 ? raw.slice(0,499).replace(/[\uD800-\uDBFF]$/,'') + '…' : raw;
    edit({quote:{text,author:el.dataset.author.slice(0,40)}});
    if (raw.length > 500) {
      current.error = '仅引用前 499 字，可重新选取更短的原文';
      controls();
    }
    if (narrow.matches && root.contains(el)) context(false);
    input.focus();
  }
  root.addEventListener('cite',e => cite(e.detail,true));
  $('form').addEventListener('mouseup',e => {
    const el = e.target.closest('.original,.message');
    if (el && e.button === 0) cite(el,false);
  });
  $('readerBack').onclick = () => {
    context(false);
    (active ? input : $('content')).focus();
  };
  $('chatQuote').querySelector('button').onclick = () => { edit({quote:null}); input.focus(); };
  $('chatImage').querySelector('button').onclick = () => { edit({image:null}); input.focus(); };
  $('chatPaste').append($('pasteImage').firstElementChild.cloneNode(true));
  $('chatPaste').onclick = pasteImage;
  $('chatSend').onclick = send;
  input.oninput = () => edit({text:input.value});
  input.onkeydown = e => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.shiftKey || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    if (!e.repeat) send();
  };
  input.onpaste = e => {
    if (e.clipboardData?.files[0]?.type.startsWith('image/')) { e.preventDefault(); pasteImage(); }
    else if (e.clipboardData?.getData('text/plain').length + input.value.length > input.maxLength) {
      e.preventDefault(); pasteText(e.clipboardData.getData('text/plain'));
    }
  };
  $('manualMode').hidden = false;
  $('manualMode').onclick = () => {
    if (hooks.busy() || current.sending || current.deciding) return;
    hooks.beforeSwitch();
    mode(!active);
    (active ? input : $('content')).focus();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { current.queued = false; clearTimeout(timer); controls(); }
    else {
      const c = current;
      refreshSuggestions(c);
      if (waiting(c)) resume(c);
    }
  });
  // 主窗口确认 / 忽略 / 撤销建议，或小窗再次显示时，都重读当前线程的待确认建议。
  window.addEventListener('focus', () => {
    if (!document.hidden) refreshSuggestions(current);
  });
  cap.onCaptureSaved?.(id => {
    const c = current;
    if (!c.owner || Number(c.owner.id) !== Number(id)) return;
    refreshSuggestions(c);
  });
  mode(false);
  return {
    active:() => active, send, restoreInput, pasteText, pasteImage,
    preload:id => sessions.has(id) ? null : call('load',{customerId:id}),
    retain:() => dirty(current) || waiting(current) || !!(active && current.thread),
    hasDraft:() => dirty(current) || [...sessions.values()].some(dirty),
    draftOwners:() => [...sessions.values()].filter(dirty).map(c => c.owner),
    canSelect:customer => !dirty(current) || !dirty(sessions.get(Number(customer.id)) || fresh()),
    reset() {
      clearTimeout(timer);
      current.queued = false;
      if (current.owner) {
        if (!dirty(current) && !waiting(current)) sessions.delete(Number(current.owner.id));
        current = fresh();
      }
      log.replaceChildren();
      talk(false);
      context(false);
      mode(false);
    },
    select(customer,opts,section,manual) {
      const key = Number(customer.id);
      const currentKey = current.owner ? Number(current.owner.id) : null;
      let saved = sessions.get(key);
      if (currentKey === key) {
        saved = current;
      } else if (currentKey === null && dirty(current)) {
        // A question typed before choosing a customer stays with the chosen one.
        saved = current;
      } else if (currentKey !== null && dirty(current)) {
        // Never move one customer's draft onto another.
        sessions.set(currentKey,current);
      }
      current = saved || fresh();
      current.owner = customer;
      current.preload = opts.preload;
      current.initial = opts.facts;
      current.reading = false;
      current.error = current.refresh ? current.error : '';
      sessions.set(key,current);
      context(!narrow.matches);
      render(current);
      const chatDraft = dirty(current) || waiting(current);
      mode(!opts.withText && (!!opts.askAI || (chatDraft && !manual)),section);
    },
    askAbout(quote) {
      if (!current.owner || current.sending || current.deciding || hooks.busy()) return;
      if (!active) { hooks.beforeSwitch(); mode(true); }
      if (narrow.matches) context(false);
      if (!quote || typeof quote.text !== 'string' || !quote.text.trim()) return;
      if (current.attempt || current.queued || (current.quote && current.quote.text !== quote.text)) {
        current.error = '已保留原草稿，请处理后再引用';
        controls();
        return;
      }
      const clip = (s,n) => String(s || '').trim().slice(0,n).replace(/[\uD800-\uDBFF]$/,'');
      edit({quote:{text:clip(quote.text,500),author:clip(quote.author,40)}});
    },
    reopen(seed) {
      if (seed.text) mode(false,seed.section);
      else if (seed.section) { current.reading = false; facts(seed.section); context(true); refreshSuggestions(current); }
      else if (active && current.owner && !waiting(current) && !current.attempt) load(current);
      else if (current.failures || current.paused) { resume(current); refreshSuggestions(current); }
      else { schedule(current); refreshSuggestions(current); }
    },
    back() {
      if (reader.dismissSearch()) return true;
      if (narrow.matches && document.body.classList.contains('show-context')) {
        context(false);
        (active ? input : $('content')).focus();
        return true;
      }
      if (active) {
        if (hooks.busy() || current.sending || current.deciding) return true;
        hooks.beforeSwitch();
        mode(false);
        $('content').focus();
        return true;
      }
      return false;
    },
    searchFacts() { facts(); context(true); reader.find(); }
  };
}

// Save only the preferred pane width. A smaller window can temporarily clamp it.
function setupColumnDivider(bar, narrow) {
  const key = 'trosa.capture.contextWidth';
  let preferred = 0, drag;
  try { preferred = Number(localStorage.getItem(key)) || 0; } catch { /* Storage is optional. */ }
  let displayed;
  function layout(width) {
    if (narrow.matches) return;
    const min = 228;
    const max = innerWidth - 330;
    const normal = Math.min(345,Math.max(264,innerWidth * 0.4));
    const size = Math.round(Math.max(min, Math.min(max, width ?? normal)));
    document.body.style.setProperty('--side',size + 'px');
    bar.setAttribute('aria-valuemin', innerWidth - max);
    bar.setAttribute('aria-valuemax', innerWidth - min);
    bar.setAttribute('aria-valuenow', innerWidth - size);
    bar.setAttribute('aria-valuetext','对话 ' + (innerWidth - size) + ' 像素，资料 ' + size + ' 像素');
    displayed = size;
  }
  function save(width) {
    layout(width);
    preferred = width == null ? 0 : displayed;
    try {
      if (preferred) localStorage.setItem(key,String(preferred));
      else localStorage.removeItem(key);
    } catch { /* The width still applies to this window. */ }
  }
  bar.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0 || narrow.matches) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    drag = { id:e.pointerId, x:e.clientX, width:displayed };
    document.body.classList.add('resizing-columns');
  };
  bar.onpointermove = e => {
    if (drag?.id === e.pointerId) layout(drag.width + drag.x - e.clientX);
  };
  bar.onpointerup = e => {
    if (drag?.id !== e.pointerId) return;
    if (drag.x !== e.clientX && !narrow.matches) save(drag.width + drag.x - e.clientX);
    bar.releasePointerCapture(e.pointerId);
  };
  bar.onlostpointercapture = () => {
    drag = null;
    document.body.classList.remove('resizing-columns');
    layout(preferred || undefined);
  };
  bar.ondblclick = () => save();
  bar.onkeydown = e => {
    if (e.key === 'ArrowLeft') save(displayed + 12);
    else if (e.key === 'ArrowRight') save(displayed - 12);
    else if (e.key === 'Home') save(innerWidth);
    else if (e.key === 'End') save(0);
    else if (e.key === 'Enter') save();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener('resize', () => layout(preferred || undefined));
  layout(preferred || undefined);
}
