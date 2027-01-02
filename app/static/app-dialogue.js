// @ts-check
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
var desktopInboxLoading = false;
var _dialoguePageCacheAt = 0;
var _dialoguePageCacheMutationAt = -1;
var _dialoguePageCacheOwner = '';
var _dialoguePageCacheQuery = '';
var _dialoguePageCacheFilter = 'all';
var _DIALOGUE_PAGE_CACHE_TTL_MS = 10000;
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
var dialogueWorkbuddyLogin = { realm: '', url: '', state: '', busy: false, error: '', popupBlocked: false };
var dialogueWorkbuddyLoginToken = 0;
var dialogueWorkbuddyPollTimer = null;
var dialogueWorkbuddyPollStarted = 0;
// 「和 sela 说」：人自己开一条新对话（还没有 thread），右栏显示空白输入框。
var dialogueNoteMode = false;
var dialogueConflictNote = null;
var dialogueMobileView = 'list';
var dialogueDesktopListScroll = null;
// 在对话里改/撤回自己发过的消息：编辑框或回退确认一次只开一处。
var dialogueEditState = null;      // { messageId, text, busy, error }
var dialogueRollbackState = null;  // { messageId, busy, error }
var dialogueRetryBusyId = null;
// 每条对话各自留一份没发出去的草稿（文字 + 附件）；「和 sela 说」用 'note' 这个键。
var dialogueDrafts = {};
// 回复框上方挂着的引用：每条 {text, author, messageId}。一次可以引好几段，
// 发送时随回复一起交给助手。按对话键归属，切走不串。
var dialogueQuotes = [];
var dialogueQuotesScope = null;
var dialogueSearchQuery = '';
var dialogueSearchTimer = null;
var dialogueFilter = 'all';
var dialogueNextCursor = null;
var dialogueLoadingMore = false;
// 上次完整列表的快照：用来发现有新回话 / 刚被助手归档，并给未读做对比。
var dialogueSeen = null;
var dialogueReadMap = null;
var dialogueReadScope = null;

var DIALOGUE_GROUP_LABELS = { awaiting: window.trosaDesktop?.isDesktop ? '待处理' : '等你', sela: '处理中', done: '已归档' };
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
  if (isDesktopQuestion(dialogueSelectedId)) return isRetiredInboxSendApproval(desktopSelectedQuestion());
  return dialogueThreads.some(function(thread) { return thread.id === dialogueSelectedId && dialogueGroup(thread) === 'done'; });
}

// ---- 草稿：切换对话、刷新、去「和 sela 说」都不丢没发出去的话 -------------------
function dialogueCurrentDraftKey() {
  if (dialogueNoteMode) return 'note';
  if (isDesktopQuestion(dialogueSelectedId)) return null;
  return dialogueSelectedId || null;
}

function dialogueStoreDraft() {
  var key = dialogueCurrentDraftKey();
  if (!key) return;
  var quotes = dialogueQuotesScope === key ? dialogueQuotes.slice() : [];
  if (!dialogueDraft && !dialogueAttachments.length && !quotes.length) { delete dialogueDrafts[key]; return; }
  dialogueDrafts[key] = { text: String(dialogueDraft || ''), attachments: dialogueAttachments.slice(), quotes: quotes };
}

function dialogueLoadDraft(key) {
  var entry = key ? dialogueDrafts[key] : null;
  dialogueDraft = entry ? String(entry.text || '') : '';
  dialogueAttachments = entry && Array.isArray(entry.attachments) ? entry.attachments.slice() : [];
  // 老草稿存的是单个 quote，读进来也当成一条。
  var stored = entry ? (Array.isArray(entry.quotes) ? entry.quotes : (entry.quote ? [entry.quote] : [])) : [];
  dialogueQuotes = stored.slice();
  dialogueQuotesScope = key && dialogueQuotes.length ? key : null;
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
    dialogueQuotes = [];
    dialogueQuotesScope = null;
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
  if (!dialogueNotificationsSupported() || window.Notification.permission !== 'granted') return;
  if (window.trosaDesktop?.isDesktop && document.hasFocus() && !document.hidden &&
      currentPage === 'dialogue' && threadId === dialogueSelectedId && dialogueMobileView === 'thread') return;
  try {
    var note = new window.Notification('对话动态', { body: message, tag: 'trosa-dialogue-' + threadId });
    note.onclick = function() { try { window.focus(); } catch (error) {} openDialogueActivity(threadId); try { note.close(); } catch (error) {} };
  } catch (error) { /* notification is best-effort */ }
}

function dialogueAnnounceActivity(events) {
  if (!events || !events.length) return;
  var lead = events[0];
  var message = lead.kind === 'done'
    ? '「' + lead.title + '」已归档'
    : '「' + lead.title + '」有新回复';
  if (events.length > 1) message += '（另有 ' + (events.length - 1) + ' 条新动态）';
  if (window.trosaDesktop?.isDesktop && events.length === 1 && document.hasFocus() && !document.hidden &&
      currentPage === 'dialogue' && lead.id === dialogueSelectedId && dialogueMobileView === 'thread') return;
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
  return typeof window.Notification === 'function' && !(window.trosaDesktop?.isDesktop && appRouteFromLocation().customerRef);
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
  if (window.trosaDesktop?.isDesktop) {
    window.Notification.requestPermission().then(function(permission) {
      syncDialogueNotifyButton();
      if (permission === 'granted') showToast('已开启对话通知', 'success');
      else if (permission === 'denied') showToast('通知已关闭，可在系统设置中开启', 'info');
    }).catch(function() { showToast('无法开启通知，请检查系统设置', 'error'); });
    return;
  }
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

// Desktop uses a shared list key only for presentation. The question keeps its
// own revision, draft and submit handler, and never goes to the threads API.
function desktopInboxNarrow() {
  return !!(window.trosaDesktop?.isDesktop && window.matchMedia && window.matchMedia('(max-width: 900px)').matches);
}

function dialogueNarrowList() {
  if (!window.matchMedia) return false;
  return window.matchMedia(window.trosaDesktop?.isDesktop ? '(max-width: 900px)' : '(max-width: 760px)').matches;
}

function desktopQuestionKey(id) {
  return 'question:' + encodeURIComponent(String(id)).replace(/'/g, '%27');
}

function isDesktopQuestion(id) {
  return window.trosaDesktop?.isDesktop && String(id).startsWith('question:');
}

function desktopSelectedQuestion() {
  if (!isDesktopQuestion(dialogueSelectedId)) return null;
  return inboxState.questions.find(function(q) { return desktopQuestionKey(q.id) === dialogueSelectedId; }) || null;
}

function desktopQuestionRows() {
  var query = dialogueSearchQuery.trim().toLowerCase();
  return inboxState.questions.map(function(q) {
    var subject = q.subject || {};
    var customer = q.customer || {};
    var company = subject.company || customer.company || '';
    var kind = inboxQuestionFilter(q.kind);
    var headline = String(q.headline || q.question || kind);
    if (typeof isDesktopInboxLetter === 'function' && isDesktopInboxLetter(q)) {
      var info = desktopInboxLetterInfo(q);
      var row = {
        id: desktopQuestionKey(q.id), title: info.sender,
        rowOrg: info.known && info.company && info.company !== info.sender ? info.company : '',
        rowTag: info.known ? '待记录' : '待归属', rowTagAlert: !info.known, _isLetter: true,
        updated_at: q.updated_at || q.created_at,
        last_message_preview: { text: info.preview },
        status: isRetiredInboxSendApproval(q) ? 'closed' : 'open', awaiting: 'human'
      };
      if (query) {
        var hay = [info.sender, info.company, info.text, row.rowTag].join(' ').toLowerCase();
        if (hay.indexOf(query) < 0) return null;
      }
      return row;
    }
    var title = company || headline;
    var preview = company ? headline.split(company).join('').replace(/^[·，,\s]+/, '') : '';
    if (!preview || preview === kind) preview = (q.summary !== title && q.summary) || (q.question !== title && q.question) || '';
    if (!preview.startsWith(kind) && kind !== title && kind !== '其他待处理') preview = [kind, preview].filter(Boolean).join(' · ');
    if (query && ![title, preview, q.summary, q.question, customer.contact_name, subject.label]
        .join(' ').toLowerCase().includes(query)) return null;
    return {
      id: desktopQuestionKey(q.id), title: title, updated_at: q.updated_at || q.created_at,
      last_message_preview: { text: preview }, status: isRetiredInboxSendApproval(q) ? 'closed' : 'open',
      awaiting: 'human'
    };
  }).filter(Boolean);
}

function syncDesktopInboxQuestions() {
  renderDialogueOverview();
  renderDialogueList();
  if (!isDesktopQuestion(dialogueSelectedId)) return;
  if (desktopSelectedQuestion()) { renderDialogueThread(); return; }
  // A completed question may disappear during a refresh. Never leave an
  // actionable copy on screen or interrupt a different selection.
  dialogueSelectedId = null;
  inboxState.expandedQuestionId = '';
  renderDialogueThread();
  if (currentPage !== 'dialogue') return;
  showDialogueList();
  var next = dialogueVisibleThreads(orderedDialogueThreads())[0];
  if (!next) {
    document.getElementById('dialogueSearchInput')?.focus({preventScroll:true});
    return;
  }
  // On a narrow window leave the list in front. Don't mark an unseen chat read.
  if (!desktopInboxNarrow() || isDesktopQuestion(next.id)) {
    selectDialogueThread(next.id, { auto: true, keepList: true });
  }
  focusDialogueRow(next.id);
}

function orderedDialogueThreads() {
  var buckets = { awaiting: [], sela: [], done: [] };
  (dialogueThreads || []).forEach(function(thread) { buckets[dialogueGroup(thread)].push(thread); });
  if (window.trosaDesktop?.isDesktop && inboxState.questions.length) {
    desktopQuestionRows().forEach(function(row) { buckets[dialogueGroup(row)].push(row); });
    buckets.awaiting.sort(function(a, b) { return (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0); });
  }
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

function dialoguePendingCount() {
  return dialogueAwaitingCount() + (window.trosaDesktop?.isDesktop ? _inboxOtherCount : 0);
}

function dialogueNavBadge() {
  var tabCount = document.getElementById('dialogueNavCount');
  var count = dialogueAwaitingCount();
  if (tabCount) tabCount.textContent = count ? String(count) : '';
  updateInboxNavCount();
}

// 顶上一排读数：等你回复 / 助手处理中 / 本周已归档 / 等你最久的那条等了多久。
/** @param {any} value @returns {{ n: number, u: string } | ''} */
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

function toggleInboxWait(button) {
  var open = document.getElementById('dialogueWorkspace').classList.toggle('show-wait');
  button.setAttribute('aria-expanded', String(open));
  fitDialogueWorkspace();
}

function renderDialogueOverview() {
  var overview = document.getElementById('dialogueOverview');
  if (!overview) return;
  var awaiting = dialoguePendingCount();
  if (window.trosaDesktop?.isDesktop) {
    var filter = document.querySelector('#dialogueFilters [data-dialogue-filter="awaiting"]');
    var count = filter.querySelector('.dialogue-lead-n');
    if (!count) {
      count = document.createElement('span');
      count.className = 'dialogue-lead-n tnum';
      filter.appendChild(count);
    }
    count.textContent = String(awaiting);
    count.hidden = !awaiting;
    var ruler = dialogueFilter === 'all' || dialogueFilter === 'awaiting' ? dialogueRulerHtml() : '';
    overview.innerHTML = ruler;
    document.getElementById('inboxWaitButton').hidden = !ruler;
    return;
  }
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
      '<span class="dialogue-lead-t"><span class="dialogue-lead-l">' + handUnderlined(window.trosaDesktop?.isDesktop ? '待处理' : '等你回复') + '</span></span>' +
    '</div>' + dialogueRulerHtml();
}

// 候信尺：每条等你的对话按“等了多久”钉在一把尺上（开方刻度，新的在左、久的在右），点一下就打开它。
var _RULER_STROKE = '<svg class="dialogue-ruler-stroke" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="M1 5c16-3 33-2 50-1s33 1 48-2"/></svg>';
function dialogueRulerHtml() {
  var now = Date.now();
  var items = orderedDialogueThreads().filter(function(thread) { return dialogueGroup(thread) === 'awaiting' && thread.updated_at; })
    .map(function(thread) {
      var minutes = Math.max(0, (now - new Date(thread.updated_at).getTime()) / 60000);
      return { thread: thread, minutes: isNaN(minutes) ? 0 : minutes };
    });
  if (!items.length) return '';
  var max = Math.max(1440, Math.max.apply(null, items.map(function(item) { return item.minutes; })) * 1.06);
  var pos = function(minutes) { return Math.min(100, Math.sqrt(minutes / max) * 100); };
  /** @type {[number, string][]} */
  var markDefs = [[60, '1 小时'], [360, '6 小时'], [1440, '1 天'], [2880, '2 天'], [10080, '7 天']];
  var marks = markDefs.filter(function(mark) { return mark[0] <= max; })
    .map(function(mark) { return '<span class="dialogue-ruler-mark" style="left:' + pos(mark[0]).toFixed(1) + '%">' + mark[1] + '</span>'; }).join('');
  var ticks = items.map(function(item) {
    var thread = item.thread;
    var wait = dialogueWaitShort(thread.updated_at);
    var title = (thread.title || dialogueSubjectText(thread.subject) || '对话') + (wait ? ' · 等了 ' + wait.n + ' ' + wait.u : '');
    return '<button type="button" class="dialogue-ruler-tick' + (thread.id === dialogueSelectedId ? ' is-selected' : '') + '"' +
      ' style="left:' + pos(item.minutes).toFixed(1) + '%" aria-label="' + escapeHtml(title) + '" title="' + escapeHtml(title) + '"' +
      ' onclick="selectDialogueThread(\'' + thread.id + '\')"></button>';
  }).join('');
  return '<div class="dialogue-ruler" role="group" aria-label="等待时间">' + _RULER_STROKE + marks + ticks + '</div>';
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
  if (!window.trosaDesktop?.isDesktop && window.matchMedia && window.matchMedia('(max-width: 760px)').matches) { workspace.style.height = ''; return; }
  var rect = workspace.getBoundingClientRect();
  // 页面还没显示（或切页过渡还没排出来）时量不到位置：等它真正出现（ResizeObserver）再量。
  if (!rect.width) return;
  var top = rect.top + (window.scrollY || 0);
  var bottomBar = document.getElementById('roomBot');
  var reserve = bottomBar && bottomBar.offsetParent !== null ? bottomBar.getBoundingClientRect().height : 0;
  var height = Math.max(window.trosaDesktop?.isDesktop ? 300 : 460, Math.round(window.innerHeight - top - reserve - 16)) + 'px';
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
  if (currentUser && currentUser.id) ensureDialogueWorkbuddyStatus();
  var token = ++dialogueListToken;
  var startedAt = Date.now();
  var owner = String(currentUser && currentUser.id || '');
  var query = dialogueSearchQuery.trim();
  var filter = String(dialogueFilter || 'all');
  var normalNavigation = !options.searchOnly && !options.quiet && !options.taskThread && !options.afterReply && !dialogueNoteMode && !dialogueLoadingMore;
  if (!normalNavigation) _dialoguePageCacheAt = 0;
  if (window.trosaDesktop?.isDesktop && normalNavigation && owner && _inboxQuestionsContractLoaded &&
      !inboxState.loadError && !dialogueListError && !dialogueThreadError && _dialoguePageCacheAt &&
      startedAt >= _dialoguePageCacheAt && startedAt - _dialoguePageCacheAt < _DIALOGUE_PAGE_CACHE_TTL_MS &&
      _dialoguePageCacheMutationAt === _lastMutationAt && _dialoguePageCacheOwner === owner &&
      _dialoguePageCacheQuery === query && _dialoguePageCacheFilter === filter) {
    _pageDataLoadedAt = startedAt;
    return;
  }
  var mutationAtStart = _lastMutationAt;
  var listEl = document.getElementById('dialogueList');
  if (listEl && !orderedDialogueThreads().length && !dialogueListError) listEl.innerHTML = loadLoadingHtml(window.trosaDesktop?.isDesktop ? '正在加载…' : '正在加载对话…');
  desktopInboxLoading = !!window.trosaDesktop?.isDesktop;
  var questionsReady = desktopInboxLoading && (!options.searchOnly || !_inboxQuestionsContractLoaded) ? loadInbox() : null;
  var searching = query !== '';
  var url = '/api/inbox/threads?status=all&limit=200';
  if (searching) url += '&q=' + encodeURIComponent(query);
  var data;
  try {
    data = await api(url, { silentError: !!window.trosaDesktop?.isDesktop });
    // Show available rows immediately, but wait for both sources before
    // declaring the entire Inbox empty or opening a non-actionable thread.
    if (questionsReady && !data?.counts?.awaiting_human) await questionsReady;
  } catch (error) {
    if (token !== dialogueListToken) return;
    desktopInboxLoading = false;
    dialogueListError = error; renderDialogueList(); return;
  }
  if (token === dialogueListToken) desktopInboxLoading = false;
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
  if (options.taskThread) {
    // Select the requested thread before any automatic selection can replace a draft.
    var target = options.taskThread;
    if (!dialogueThreads.some(function(t) { return t.id === target.id; })) dialogueThreads.unshift(target);
    await selectDialogueThread(target.id, { keepList: true });
    if (token !== dialogueListToken || dialogueThread?.id !== target.id || dialogueSelectedId !== target.id || dialogueNoteMode) return;
    var input = document.getElementById('dialogueReplyInput');
    if (options.taskText && !input?.value && !dialogueDraft && !dialogueAttachments.length && !dialogueQuotes.length) {
      // The WorkBuddy status may resolve after the thread. Keep the seed in
      // the same draft store used when the composer is mounted again.
      dialogueDraft = options.taskText;
      dialogueStoreDraft();
      if (input) { input.value = dialogueDraft; growDialogueReply(); }
    }
    if (input && currentPage === 'dialogue') focusDialogueReply();
    return;
  }
  if (dialogueNoteMode) { renderDialogueList(); renderDialogueThread(); return; }
  if (!options.afterReply && (searching || dialogueFilter !== 'all') && alignInboxSelection()) return;
  var stillPresent = !!(dialogueSelectedId && orderedDialogueThreads().some(function(t) { return t.id === dialogueSelectedId; }));
  var selection = dialogueSelectedId;
  if (options.afterReply) selection = dialogueNextAwaitingId(options.sentId);
  else if (!stillPresent && !searching) selection = dialogueNextAwaitingId(null) || (orderedDialogueThreads()[0] || {}).id || null;
  if (selection && (stillPresent || !searching)) {
    await selectDialogueThread(selection, { keepList: true, auto: true });
  } else {
    if (!selection) {
      dialogueSelectedId = null;
      dialogueThread = null; dialogueThreadError = null; renderDialogueThread();
    }
    renderDialogueList();
  }
  if (token !== dialogueListToken) return;
  if (window.trosaDesktop?.isDesktop && normalNavigation && owner && _inboxQuestionsContractLoaded &&
      !inboxState.loadError && !dialogueListError && !dialogueThreadError && _lastMutationAt === mutationAtStart) {
    _dialoguePageCacheAt = Date.now();
    _dialoguePageCacheMutationAt = mutationAtStart;
    _dialoguePageCacheOwner = owner;
    _dialoguePageCacheQuery = query;
    _dialoguePageCacheFilter = filter;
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
  if (!dialogueSearchQuery.trim()) { dialogueSearchTimer = null; loadDialogue({ searchOnly: true }); return; }
  dialogueSearchTimer = setTimeout(function() { dialogueSearchTimer = null; loadDialogue({ searchOnly: true }); }, 220);
}

function dialogueSearchKeydown(event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    if (dialogueSearchTimer) { clearTimeout(dialogueSearchTimer); dialogueSearchTimer = null; }
    loadDialogue({ searchOnly: true });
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
  loadDialogue({ searchOnly: true });
}

function clearDialogueSearch() {
  if (dialogueSearchTimer) { clearTimeout(dialogueSearchTimer); dialogueSearchTimer = null; }
  dialogueSearchQuery = '';
  var input = document.getElementById('dialogueSearchInput');
  if (input) input.value = '';
  var clear = document.getElementById('dialogueSearchClear');
  if (clear) clear.hidden = true;
  loadDialogue({ searchOnly: true });
}

function syncDialogueFilterButtons() {
  document.querySelectorAll('#dialogueFilters .dialogue-filter-btn').forEach(function(btn) {
    var active = btn.dataset.dialogueFilter === dialogueFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

// Keep the reading pane and the list in agreement after searching or filtering.
function alignInboxSelection() {
  if (!window.trosaDesktop?.isDesktop || dialogueNoteMode) return false;
  var rows = dialogueVisibleThreads(orderedDialogueThreads());
  if (dialogueSelectedId && rows.some(function(row) { return row.id === dialogueSelectedId; })) return false;
  if (rows.length) {
    selectDialogueThread(rows[0].id, { auto: true, keepList: true });
  } else {
    captureDialogueDraftFromInput();
    dialogueStoreDraft();
    ++dialogueThreadToken;
    dialogueSelectedId = dialogueThread = dialogueThreadError = null;
    inboxState.expandedQuestionId = '';
    renderDialogueList();
    renderDialogueThread();
    renderDialogueOverview();
  }
  return true;
}

function dialogueSetFilter(filter) {
  if (['all', 'awaiting', 'sela', 'done'].indexOf(filter) < 0) return;
  dialogueFilter = filter;
  syncDialogueFilterButtons();
  if (window.trosaDesktop?.isDesktop) renderDialogueOverview();
  if (!alignInboxSelection()) renderDialogueList();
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
  var narrow = dialogueNarrowList();
  if (window.trosaDesktop?.isDesktop && !dialogueSearchActive() && dialogueFilter === 'all') {
    return emptyStateHtml('inbox', '暂无待处理事项', '',
      '<button type="button" class="dialogue-empty-note" title="记录" aria-label="记录" onclick="startDialogueNote()">' + uiIcon('edit','md') + '</button>');
  }
  var filterOnly = dialogueFilter !== 'all' && !dialogueSearchActive();
  if (dialogueSearchActive() || filterOnly) {
    var label = dialogueSearchActive() ? (window.trosaDesktop?.isDesktop ? '未找到对话' : '没有匹配的对话')
      : dialogueFilter === 'awaiting' ? '没有等你回复的对话'
      : dialogueFilter === 'sela' ? '没有处理中的对话' : '还没有已归档的对话';
    if (window.trosaDesktop?.isDesktop) {
      var title = dialogueSearchActive() ? '没有匹配的结果' :
        ({ awaiting: '暂无待处理事项', sela: '暂无处理中的事项', done: '暂无已归档事项' })[dialogueFilter];
      var reset = '<button type="button" class="dialogue-filter-reset" aria-label="显示全部" title="显示全部" onclick="resetDialogueSearchAndFilter()">' + uiIcon('back') + '</button>';
      return emptyStateHtml('inbox', title, '', reset, { compact: !narrow, noArt: !narrow });
    }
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
  var ordered = orderedDialogueThreads();
  var desktop = window.trosaDesktop?.isDesktop;
  var failed = dialogueListError || (desktop && inboxState.loadError);
  if (desktop) {
    var notice = document.getElementById('desktopInboxError');
    notice.hidden = !failed;
    var source = dialogueListError && inboxState.loadError ? 'Inbox' : dialogueListError ? '对话' : '事项';
    notice.innerHTML = failed ? '<span>' + source + '刷新失败</span><button class="text-action" onclick="loadDialogue()">重试</button>' : '';
    if (desktopInboxLoading && !ordered.length && !failed) return;
    document.getElementById('dialogueWorkspace').classList.toggle('desktop-empty',
      !failed && !ordered.length && !dialogueSearchActive() && dialogueFilter === 'all');
  }
  syncDialogueLoadMore();
  if (dialogueListError && !desktop) { replaceAfterRowsFade(listEl, '.dialogue-row', loadFailureHtml(dialogueListError, '对话列表', 'loadDialogue()')); return; }
  if (!ordered.length) {
    replaceAfterRowsFade(listEl, '.dialogue-row', failed ? '' : dialogueEmptyListHtml());
    return;
  }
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
  if (desktop && !filtered && !open && !sectionCounts.awaiting && !sectionCounts.sela && sectionCounts.done) {
    replaceAfterRowsFade(listEl, '.dialogue-row', emptyStateHtml('inbox', '已处理完', ''));
    return;
  }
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

function inboxEnvelope(open) {
  return '<svg class="inbox-envelope" aria-hidden="true" viewBox="0 0 30 28" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.55">' +
    (open ? '<path d="M2.8 11 14.5 2.7Q15 2.3 16 3l11 8.1"/><path d="M6.5 13.2 6 7.7l17.7-.3.1 6.4" fill="white"/><path d="m10 11 8-.2" stroke="#e54225"/>'
          : '<path d="M3 8.6Q15 8 26.6 8.5"/>') +
    '<path d="' + (open ? 'M2.8 11' : 'M3 8.6') + ' 3.4 24Q15 23.2 26.7 23.7L27 ' + (open ? '11' : '8.6') + '"/>' +
    '<path d="' + (open ? 'M3.2 11.3' : 'M3 8.7') + ' 15.1 18 26.8 ' + (open ? '11.4' : '8.6') + 'M4 23l8-6.5m6-.1 8 6.8"/></svg>';
}

function dialogueRowHtml(thread) {
  var group = dialogueGroup(thread);
  var wait = dialogueWaitShort(thread.updated_at);
  var selected = thread.id === dialogueSelectedId;
  var unread = !isDesktopQuestion(thread.id) && dialogueIsUnread(thread);
  var title = thread.title || dialogueSubjectText(thread.subject) || '对话';
  var letter = !!thread._isLetter;
  // 一条对话是台账里的两行：第一行 标题 ……… 等了多久；第二行 最后一句话（带出处）· 国家。
  var preview = (thread.last_message_preview && thread.last_message_preview.text) || '';
  var line = preview.replace(/\s+/g, ' ').trim();
  var role = (thread.last_message_preview && thread.last_message_preview.role) || '';
  var speaker = role === 'human' ? '你' : role === 'sela' ? 'AI' : '';
  var parts = [];
  if (thread.country) parts.push(thread.country);
  if (!parts.length && thread.company && thread.company !== title) parts.push(thread.company);
  if (line) parts.push((speaker ? speaker + ' · ' : '') + line);
  var sub = parts.join(' · ');
  var org = thread.rowOrg ? '<span class="dialogue-row-org">' + escapeHtml(thread.rowOrg) + '</span>' : '';
  var subHtml = '';
  if (letter) {
    subHtml = '<span class="dialogue-row-sub">' +
      (thread.rowTagAlert ? '<span class="dialogue-row-tag' + (thread.rowTagAlert ? ' is-alert' : '') + '">' + escapeHtml(thread.rowTag) + '</span>' : '') +
      (line ? '<span class="dialogue-row-snippet">' + escapeHtml(line) + '</span>' : '') +
    '</span>';
  } else if (sub) {
    subHtml = '<span class="dialogue-row-sub">' + escapeHtml(sub) + '</span>';
  }
  return '<div class="dialogue-row dialogue-row--' + group + (letter ? ' dialogue-row--letter' : '') + (selected ? ' is-selected' : '') + (unread ? ' is-unread' : '') + '" role="listitem" tabindex="-1"' +
      ' data-dialogue-id="' + escapeHtml(thread.id) + '" aria-current="' + (selected ? 'true' : 'false') + '"' +
      ' data-unread="' + (unread ? 'true' : 'false') + '"' +
      ' onclick="selectDialogueThread(\'' + thread.id + '\')">' +
      (letter ? inboxEnvelope(selected && (!desktopInboxNarrow() || dialogueMobileView === 'thread')) : '<span class="dialogue-row-mark" aria-hidden="true"></span>') +
      '<span class="dialogue-row-top">' +
        '<span class="dialogue-row-title">' + escapeHtml(title) + '</span>' + org +
        '<i class="dialogue-row-leader" aria-hidden="true"></i>' +
        '<time class="dialogue-row-time tnum">' + (wait ? wait.n + ' ' + wait.u : '') + '</time>' +
      '</span>' +
      subHtml +
      (unread ? '<span class="sr-only">未读</span>' : '') +
      '<span class="sr-only">' + DIALOGUE_GROUP_LABELS[group] + '</span>' +
    '</div>';
}

async function selectDialogueThread(id, options) {
  options = options || {};
  if (!id) return;
  var question = isDesktopQuestion(id);
  if (question && !inboxState.questions.some(function(q) { return desktopQuestionKey(q.id) === id; })) return;
  // 离开当前对话前先把没发出去的字和附件收好，回来还在。
  captureDialogueDraftFromInput();
  dialogueStoreDraft();
  if (dialogueNoteMode) dialogueNoteMode = false;
  var notePage = document.getElementById('page-dialogue');
  if (notePage) notePage.classList.remove('dialogue-note-open');
  if (id !== dialogueSelectedId) dialogueConflictNote = null;
  var changed = id !== dialogueSelectedId;
  if (changed) {
    dialogueMemoryPanelOpen = false;
    dialogueEditState = null;
    dialogueRollbackState = null;
    dialogueRetryBusyId = null;
  }
  dialogueSelectedId = id;
  if (window.trosaDesktop?.isDesktop) inboxState.expandedQuestionId = '';
  dialogueLoadDraft(question ? null : id);
  if (!question) dialogueMarkRead(id);
  // 半屏（单栏）上，列表加载完自动选中的那条只在右栏预备好，不替人点进去：先让人看到列表。
  var narrowList = dialogueNarrowList();
  var autoOnPhone = options.auto && narrowList;
  var page = document.getElementById('page-dialogue');
  if (!autoOnPhone) {
    if (window.trosaDesktop?.isDesktop && dialogueMobileView === 'list' && narrowList) {
      dialogueDesktopListScroll = document.getElementById('dialogueList').scrollTop;
    }
    dialogueMobileView = 'thread';
    if (page) page.classList.add('dialogue-thread-open');
  }
  renderDialogueList();
  renderDialogueOverview();
  var token = ++dialogueThreadToken;
  dialogueThreadError = null;
  if (!dialogueThread || dialogueThread.id !== id) dialogueThread = null;
  renderDialogueThread();
  if (question) {
    if (options.focusList) focusDialogueRow(id);
    return;
  }
  var data;
  try {
    data = await api('/api/inbox/threads/' + encodeURIComponent(id), { silentError: !!window.trosaDesktop?.isDesktop });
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
  var customerState = loadDialogueCustomerState(dialogueThread, token);
  renderDialogueThread();
  if (options.focusList) focusDialogueRow(id);
  else if (!options.keepList) focusDialogueReply();
  await customerState;
  if (token !== dialogueThreadToken) return;
  renderDialogueThread();
  if (changed) dialogueMarkRead(id);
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
  var onPhoneList = dialogueNarrowList() && dialogueMobileView !== 'thread';
  var showingNote = dialogueNoteMode;
  var showingThread = !dialogueThreadError && !!(dialogueSelectedId && dialogueThread);
  var needsWb = dialogueNeedsWorkbuddy();
  var view = dialogueWorkbuddyView();
  var pageGate = view === 'gate' || view === 'unconfigured' || view === 'error';
  var html = '';
  if (onPhoneList) {
    // 手机列表视图也留入口：未登录时在列表上方显示登录/错误提示。
    if (pageGate) html = dialogueWorkbuddyGateHtml();
  } else if (needsWb && (showingNote || showingThread)) {
    html = dialogueWorkbuddyTopHtml();
  } else if (pageGate) {
    // 没有对话、正在看普通记录，也显示登录入口，避免「去对话页登录」后找不到按钮。
    html = dialogueWorkbuddyGateHtml();
  }
  slot.innerHTML = html;
  var stats = slot.closest('.dialogue-stats');
  if (stats) stats.classList.toggle('has-wb', !!html);
}

function dialogueDesktopBackHtml() {
  return window.trosaDesktop?.isDesktop ? '<button type="button" class="dialogue-back dialogue-state-back" aria-label="返回列表" onclick="showDialogueList()">' + uiIcon('back') + '</button>' : '';
}

function renderDialogueThread() {
  var pane = document.getElementById('dialogueThreadPane');
  if (!pane) return;
  renderDialogueWorkbuddySlot();
  dialogueProgressStop();
  var question = desktopSelectedQuestion();
  if (question) {
    inboxState.expandedQuestionId = question.id;
    var card = pane.querySelector('.inbox-lightbox');
    if (!card) {
      delete pane._htmlSig;
      pane.innerHTML = '<div class="inbox-lightbox is-open"></div>';
      card = pane.firstElementChild;
    }
    var changed = !document.getElementById('inbox-question-' + question.id);
    var markup = renderInboxQuestionCard(question);
    if (changed || card._motionHtml !== markup) syncBlockElement(card, markup);
    if (changed) {
      card.scrollTop = 0;
      if (isDesktopInboxLetter(question)) card.firstElementChild.classList.add('fresh-letter');
    }
    hydrateInboxPickers();
    fitDialogueWorkspace();
    return;
  }
  if (dialogueNoteMode) { delete pane._htmlSig; pane.innerHTML = dialogueNoteHtml(); return; }
  if (dialogueThreadError) {
    delete pane._htmlSig;
    pane.innerHTML = dialogueDesktopBackHtml() + loadFailureHtml(dialogueThreadError, '对话', "selectDialogueThread('" + String(dialogueSelectedId || '') + "')");
    return;
  }
  if (!dialogueSelectedId) {
    delete pane._htmlSig;
    pane.innerHTML = window.trosaDesktop?.isDesktop ? '' : emptyStateHtml('inbox', '现在没有等你回复的对话', '');
    return;
  }
  if (!dialogueThread) { delete pane._htmlSig; pane.innerHTML = dialogueDesktopBackHtml() + loadLoadingHtml('正在打开对话…'); return; }
  // Polling / re-selecting the same thread must not rebuild the pane under the
  // reader: skip identical markup so the reply box keeps focus and draft.
  setHtmlIfChanged(pane, renderDialogueThreadHtml(), { silent: true });
  syncDialogueMemoryPanel();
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
// sela writes the AI reply and its confirmation cards as two calls; the cards
// can land a second or two after the reply.  Keep checking briefly after the
// reply appears so they show up without the reader switching threads.
var DIALOGUE_ARRIVAL_POLL_MS = 1000;
var DIALOGUE_ARRIVAL_WINDOW_MS = 20000;
var dialogueProgressTimer = null;
var dialogueProgressBusy = false;
var dialogueProgressSeen = false;
var dialogueArrivalTimer = null;
var dialogueArrivalUntil = 0;

function dialogueProgressStop() {
  if (dialogueProgressTimer) { clearTimeout(dialogueProgressTimer); dialogueProgressTimer = null; }
  dialogueProgressSeen = false;
  dialogueArrivalStop();
}

// 回复刚到、卡片可能还在路上：这时线程已经回到「等你」，进度轮询停了，但卡片
// 是另一条请求建的。留一段时间每秒重取一次卡片，拿到就不再查。
function dialogueArrivalStop() {
  if (dialogueArrivalTimer) { clearTimeout(dialogueArrivalTimer); dialogueArrivalTimer = null; }
  dialogueArrivalUntil = 0;
}

function dialogueArrivalStart() {
  dialogueArrivalStop();
  if (!dialogueThread || dialogueThread.status !== 'open') return;
  dialogueArrivalUntil = Date.now() + DIALOGUE_ARRIVAL_WINDOW_MS;
  dialogueArrivalTimer = setTimeout(dialogueArrivalTick, DIALOGUE_ARRIVAL_POLL_MS);
}

async function dialogueArrivalTick() {
  dialogueArrivalTimer = null;
  var thread = dialogueThread;
  if (!thread || thread.status !== 'open' || thread.id !== dialogueSelectedId) return;
  if (Date.now() > dialogueArrivalUntil) return;
  if (!isCustomerDialogueThread(thread)) return;
  var page = document.getElementById('page-dialogue');
  if (document.hidden || !page || !page.classList.contains('active')) {
    // 页面看不见时不查，但窗口不算过，回来看时还能补上。
    dialogueArrivalUntil += DIALOGUE_ARRIVAL_POLL_MS;
    dialogueArrivalTimer = setTimeout(dialogueArrivalTick, DIALOGUE_ARRIVAL_POLL_MS);
    return;
  }
  var token = dialogueThreadToken;
  var data = null;
  try { data = await api('/api/inbox/customer-threads/' + encodeURIComponent(thread.id) + '/suggestions'); }
  catch (error) { data = null; }
  if (token !== dialogueThreadToken || dialogueThread !== thread) return;
  if (data) {
    // 只看新出现的待确认卡片：对话里原来就有别的待确认卡片时不能误以为已经到了。
    var fresh = (data.suggestions || []).filter(function(item) { return item.status === 'pending'; });
    var known = {};
    dialogueCustomerSuggestions.forEach(function(item) { known[item.id] = true; });
    if (fresh.some(function(item) { return !known[item.id]; })) {
      dialogueCustomerSuggestions = data.suggestions || [];
      if (dialogueThreadError === null) renderDialogueThread();
      return;
    }
  }
  dialogueArrivalTimer = setTimeout(dialogueArrivalTick, DIALOGUE_ARRIVAL_POLL_MS);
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
  var reduced = _motionReduced || document.documentElement.classList.contains('motion-reduced');
  var id = dialogueSelectedId;
  setTimeout(async function() {
    if (dialogueSelectedId !== id) return;
    await reloadDialogueThread();
    if (dialogueSelectedId !== id) return;
    // 这次刷新看到的是刚写的回复；同一轮的确认卡可能晚一两秒才建好。
    // （重绘会停掉进度轮询，所以要在刷新完成之后再开始补查。）
    dialogueArrivalStart();
  }, reduced ? 0 : 300);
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

// 只按公开进度选画，不推算进度。复合句「已查完…，正在想下一步」按末句绘制。
function dialogueInkMode(text) {
  if (/(^|，)正在想下一步$/.test(text)) return 'think';
  if (/^正在(看|读)/.test(text)) return 'read';
  if (/^正在查/.test(text)) return 'lookup';
  if (/^正在(写|保存|记下|更新)/.test(text)) return 'write';
  return 'idle';
}

function dialogueInkArt(mode) {
  if (mode === 'read') {
    return '<path d="M23 10Q16 6 5 7L5.5 26Q16 25 23 29Q32 25 41 26L41.5 7Q31 6 23 10L23 28"/>' +
      '<path class="ink-faint" d="M9 13L19 14M9 18L17 19M27 14L37 13M27 19L35 18"/>' +
      '<path class="ink-accent ink-read" pathLength="100" d="M9 16Q14 16 19 17"/>' +
      '<path class="ink-accent ink-read ink-next" pathLength="100" d="M27 21Q32 20 36 20"/>';
  }
  if (mode === 'lookup') {
    return '<path class="ink-faint" d="M5 10Q19 9 35 10M5 16L30 16.5M5 22Q15 21 25 22"/>' +
      '<g class="ink-lens"><path fill="white" d="M20 6C7 4 6 23 18 23C29 23 31 8 19 6M24 21Q29 25 33 30"/>' +
      '<path class="ink-accent" d="M14 16Q18 15 23 15"/></g>';
  }
  // 笔尖走的路线和纸上留下的墨迹共用一条曲线。
  var d = mode === 'think' ? 'M2 24C11 25 21 16 16 12C11 8 7 23 17 25C26 27 32 15 26 16C21 17 21 28 33 20'
    : mode === 'write' ? 'M2 23Q7 17 8 21T15 20Q20 14 18 22Q17 25 24 21L32 20'
    : 'M3 22Q9 18 13 22T23 22Q27 20 31 21';
  return '<path class="ink-trail" pathLength="100" d="' + d + '"/>' +
    '<g class="ink-nib" style="offset-path:path(\'' + d + '\')">' +
      '<path fill="white" d="M0 0Q1 -8 8 -13Q18 -20 14 -10Q11 -3 0 0Z"/>' +
      '<path class="ink-accent" d="M0 0Q4 -5 10 -10"/></g>';
}

function paintDialogueProgress(progress) {
  var row = document.querySelector('#dialogueMessages .dialogue-msg--writing');
  if (!row) return;
  var line = row.querySelector('.dialogue-progress');
  if (!line) return;
  var text = progress && typeof progress.text === 'string' ? progress.text : '';
  var marks = text && Array.isArray(progress.marks) ? progress.marks.filter(function(m) { return typeof m === 'string' && m; }) : [];
  var key = text + '\u0001' + marks.join('\u0001');
  // 同一条对话重新渲染时保留落笔位置，不重播同一句或重复播报。
  if (key === line._progressKey) return;
  line._progressKey = key;
  var ink = row.querySelector('.dialogue-ink');
  var mode = dialogueInkMode(text);
  if (ink && ink.dataset.ink !== mode) {
    ink.dataset.ink = mode;
    ink.innerHTML = dialogueInkArt(mode);
  }
  row.classList.toggle('has-progress', !!text);
  line.innerHTML = text
    ? '<span class="dialogue-progress-text">' + dialogueProgressLineHtml(text, marks) + '</span>'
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
  function unwrap(mark) {
    var parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
  // 新旧词可能重叠（公司全称 → 简称）。先还原文本节点再找下一处。
  if (wanted) {
    target.querySelectorAll('.dialogue-mark').forEach(unwrap);
  } else {
    if (current) {
      current.classList.add('is-erasing');
      setTimeout(function() { unwrap(current); }, _motionReduced ? 0 : 300);
    }
    return;
  }
  var needle = wanted.toLowerCase();
  var walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  var node;
  while ((node = walker.nextNode())) {
    var at = /** @type {Text} */ (node).data.toLowerCase().indexOf(needle);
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
    ? '<div class="dialogue-stepper" role="group" aria-label="切换待处理项">' +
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
    ? '<button type="button" class="dialogue-close-btn dialogue-next-btn" onclick="goToNextDialogueAwaiting()" title="下一条待处理">' +
        '<span>下一条等你</span>' + uiIcon('right') + '</button>'
    : '';
  var memoryButton = customerThread
    ? '<button type="button" class="dialogue-close-btn" onclick="toggleDialogueMemoryPanel()" aria-expanded="false" title="查看长期记忆">' +
        uiIcon('open') + '<span>记忆</span></button>'
    : '';
  var ctx = thread.context || {};
  var place = window.trosaDesktop?.isDesktop && ctx.company ? '' : [ctx.company || (window.trosaDesktop?.isDesktop && thread.company), ctx.country || thread.country].filter(Boolean).join(' · ');
  var titleInner = titleHtml;
  var factsButton = window.trosaDesktop?.isDesktop && titleCustomerId
    ? '<button type="button" class="dialogue-close-btn" onclick="window.trosaDesktop.openQuickCapture({customerId:' + Number(titleCustomerId) + '})" title="查客户记录与报价" aria-label="查客户记录与报价">' + uiIcon('search') + '</button>' : '';
  var header = '<header class="dialogue-thread-head"' + (thread.subject ? ' title="' + escapeHtml(thread.subject) + '"' : '') + '>' +
      '<button type="button" class="dialogue-back" onclick="showDialogueList()" aria-label="返回列表" data-tip="返回列表">' + uiIcon('back') + '</button>' +
      '<div class="dialogue-thread-titles">' +
        '<div class="dialogue-thread-kicker">' + (place ? '<span>' + escapeHtml(place) + '</span>' : '') +
          (group === 'awaiting' ? '' : '<span class="dialogue-thread-status dialogue-thread-status--' + group + '">' + DIALOGUE_GROUP_LABELS[group] + '</span>') + '</div>' +
        '<div class="dialogue-thread-title" role="heading" aria-level="3">' + titleInner + '</div>' +
      '</div>' +
      '<div class="dialogue-thread-tools">' + stepper + nextButton + factsButton + memoryButton + archive + '</div>' +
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
        '<div class="dialogue-msg-head"><span class="dialogue-msg-who">AI</span>' + dialogueClockHtml(thread.closed_at) + '</div>' +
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
        '<div class="dialogue-msg-head"><span class="dialogue-msg-who">AI</span></div>' +
        '<div class="dialogue-msg-body">' +
        '<svg class="wait-pen dialogue-ink" data-ink="idle" viewBox="0 0 50 34" aria-hidden="true">' + dialogueInkArt('idle') + '</svg>' +
        '<span class="wait" role="status">在处理…</span>' +
        '<div class="dialogue-progress" aria-live="polite"></div></div></div>' : '') +
      closedNoteHtml +
      '</div>' +
    '</div>';
  // 归档不等于说完：输入框照样留着，发出去就把这条对话重新打开。
  var composer = dialogueWorkbuddyComposerHtml();
  var memoryPanel = customerThread ? '<div id="dialogueMemorySlot" hidden></div>' : '';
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

// 切换并排与上下布局只开合资料，保留正在编辑的表单和回复。
var dialogueDossierWide = window.matchMedia?.('(min-width: 1361px)');
dialogueDossierWide?.addEventListener?.('change', function(event) {
  var fold = document.querySelector('#dialogueWorkspace .dialogue-dossier-fold');
  if (fold) fold.open = event.matches;
});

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
  var wide = !dialogueDossierWide || dialogueDossierWide.matches;
  return '<aside class="dialogue-dossier" aria-label="这家公司">' +
    '<details class="dialogue-dossier-fold"' + (wide ? ' open' : '') + '>' +
      '<summary class="dialogue-dossier-summary">' + dialogueDossierGlanceHtml(context, place) + '</summary>' +
      head + '<div class="dialogue-kvs">' + rows + '</div>' +
    '</details>' +
  '</aside>';
}

function dialogueLinkCustomerId() {
  var question = desktopSelectedQuestion();
  if (question) return question.subject?.customer_id || question.customer?.id || null;
  const linkedId = dialogueCustomerIdFromSubject(dialogueThread);
  if (linkedId) return linkedId;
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
  if (window.trosaDesktop?.isDesktop) {
    openEditModal(customerId);
    return false;
  }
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
  if (!currentUser || !currentUser.id) return;
  if (!force && (dialogueWorkbuddyStatusForCurrentUser() || dialogueWorkbuddyStatusError)) return;
  if (dialogueWorkbuddyStatusLoading) return;
  loadDialogueWorkbuddyStatus();
}

function rerenderAfterWorkbuddyChange() {
  var page = document.getElementById('page-dialogue');
  if (!page || !page.classList.contains('active')) return;
  if (!dialogueNeedsWorkbuddy() ||
      (!dialogueNoteMode && (!dialogueThread || dialogueSelectedId !== dialogueThread.id))) {
    renderDialogueWorkbuddySlot();
    return;
  }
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
    dialogueWorkbuddyLogin = { realm: '', url: '', state: '', busy: false, error: '等待授权超时，请重新点击登录', popupBlocked: false };
    rerenderAfterWorkbuddyChange();
    return;
  }
  try {
    var data = await api('/api/workbuddy/login/poll?state=' + encodeURIComponent(state));
    if (loginToken !== dialogueWorkbuddyLoginToken) return;
    if (!dialogueWorkbuddyLogin.busy || dialogueWorkbuddyLogin.state !== state) return;
    if (data && data.done) {
      stopDialogueWorkbuddyPoll();
      dialogueWorkbuddyLogin = { realm: '', url: '', state: '', busy: false, error: '', popupBlocked: false };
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

if (window.trosaDesktop?.isDesktop) {
  window.addEventListener('trosa-desktop:external-login-done', function() {
    if (!currentUser) return;
    // 回跳只提示重新读取，授权是否成功由服务端确认。轮询已在请求中时避免重复消费 state。
    if (dialogueWorkbuddyPollTimer) scheduleDialogueWorkbuddyPoll(1);
    else if (!dialogueWorkbuddyLogin.busy) ensureDialogueWorkbuddyStatus(true);
    if (currentPage === 'settings') loadGmailIntegrationStatus();
  });
}

async function openDesktopWorkbuddyLogin(url) {
  var result = await window.trosaDesktop.openWorkbuddyLogin?.(url);
  if (!result?.ok) throw new Error('无法打开 WorkBuddy 授权页，请重试');
}

function reopenDesktopWorkbuddyLogin() {
  if (!dialogueWorkbuddyLogin.busy || !dialogueWorkbuddyLogin.url) return;
  openDesktopWorkbuddyLogin(dialogueWorkbuddyLogin.url).catch(function() {
    showToast('无法打开 WorkBuddy 授权页，请重试', 'error');
  });
}

function startDialogueWorkbuddyLogin() {
  if (dialogueWorkbuddyLogin.busy) return undefined;
  stopDialogueWorkbuddyPoll();
  var loginToken = ++dialogueWorkbuddyLoginToken;
  var chosen = 'cn';
  var desktop = !!(window.__TROSA_DESKTOP__ || window.trosaDesktop);
  var popup = null;
  // 网页端必须在点击当下同步开窗：await 之后再 window.open 会被 Safari/严格弹窗策略拦掉。
  // 桌面端的注入脚本只接管外部 http(s) 地址，这里留给它按原路径交给系统浏览器。
  if (!desktop) {
    try { popup = window.open('about:blank', '_blank'); } catch (ignore) { popup = null; }
    if (popup) {
      try { popup.opener = null; } catch (ignore) {}
      try {
        popup.document.title = '正在打开 WorkBuddy 授权页';
        popup.document.body.textContent = '正在打开 WorkBuddy 授权页…';
        popup.document.body.style.cssText = 'margin:24px;font:14px/1.6 sans-serif;color:#111';
      } catch (ignore) {}
    }
  }
  dialogueWorkbuddyLogin = { realm: chosen, url: '', state: '', busy: true, error: '', popupBlocked: false };
  rerenderAfterWorkbuddyChange();
  return (async function finishStart() {
    try {
      var started = await api('/api/workbuddy/login/start', {
        method: 'POST', body: JSON.stringify({ realm: chosen })
      });
      if (loginToken !== dialogueWorkbuddyLoginToken) {
        if (popup && !popup.closed) { try { popup.close(); } catch (ignore) {} }
        return;
      }
      if (!started || !started.url || !started.state) throw new Error('WorkBuddy 登录地址获取失败');
      dialogueWorkbuddyLogin.url = started.url;
      dialogueWorkbuddyLogin.state = started.state;
      dialogueWorkbuddyLogin.realm = started.realm || chosen;
      dialogueWorkbuddyLogin.busy = true;
      dialogueWorkbuddyPollStarted = Date.now();
      if (desktop) {
        // 桌面端 inject 会把外部地址交给系统浏览器打开并返回 null，不算被拦截。
        dialogueWorkbuddyLogin.popupBlocked = false;
        if (window.trosaDesktop?.isDesktop && typeof window.trosaDesktop.openWorkbuddyLogin === 'function') {
          await openDesktopWorkbuddyLogin(started.url);
          if (loginToken !== dialogueWorkbuddyLoginToken) return;
        } else {
          try { window.open(started.url, '_blank'); } catch (ignore) {}
        }
      } else if (popup && !popup.closed) {
        try {
          popup.opener = null;
          popup.location.href = started.url;
          dialogueWorkbuddyLogin.popupBlocked = false;
        } catch (ignore) {
          try { popup.close(); } catch (ignoreClose) {}
          dialogueWorkbuddyLogin.popupBlocked = true;
        }
      } else {
        dialogueWorkbuddyLogin.popupBlocked = true;
      }
      rerenderAfterWorkbuddyChange();
      scheduleDialogueWorkbuddyPoll(2000);
    } catch (error) {
      if (popup && !popup.closed) { try { popup.close(); } catch (ignore) {} }
      if (loginToken !== dialogueWorkbuddyLoginToken) return;
      dialogueWorkbuddyLogin.busy = false;
      dialogueWorkbuddyLogin.popupBlocked = false;
      dialogueWorkbuddyLogin.error = (error && error.message) || 'WorkBuddy 登录启动失败，请稍后重试';
      rerenderAfterWorkbuddyChange();
    }
  })();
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
  if (!currentUser || !currentUser.id) return 'ready';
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
      '<span>' + escapeHtml(window.trosaDesktop?.isDesktop ? 'WorkBuddy 未配置' : (unconfigured.message || 'WorkBuddy 暂未配置，请联系管理员。')) + '</span>' +
      '<button type="button" class="btn btn-sm" onclick="loadDialogueWorkbuddyStatus()">重试</button></div>';
  }
  if (view !== 'gate') return '';
  var status = dialogueWorkbuddyStatusForCurrentUser() || {};
  var relogin = !!status.needs_relogin;
  var login = dialogueWorkbuddyLogin;
  var html = '<div class="dialogue-wb-top dialogue-wb-gate">';
  if (relogin && status.message) {
    html += '<span class="dialogue-wb-gate-note">' + escapeHtml(status.message) + '</span>';
  }
  html += '<button type="button" class="btn btn-sm btn-primary dialogue-wb-login" onclick="startDialogueWorkbuddyLogin()"' + (login.busy ? ' disabled' : '') + '>' +
    (relogin ? '重新登录 WorkBuddy' : '登录 WorkBuddy') + '</button>';
  if (login.busy && login.url) {
    if (window.trosaDesktop?.isDesktop) {
      html += '<div class="dialogue-wb-gate-status"><span>等待完成授权…</span>' +
        '<button type="button" class="text-action" onclick="reopenDesktopWorkbuddyLogin()">重新打开授权页</button></div>';
    } else if (login.popupBlocked) {
      html += '<div class="dialogue-wb-gate-status"><span>授权窗口没有自动打开，请点按钮打开授权页；完成后会自动继续</span>' +
        '<a class="dialogue-wb-open-auth" href="' + escapeHtml(login.url) + '" target="_blank" rel="noopener">打开 WorkBuddy 授权页</a></div>';
    } else {
      html += '<div class="dialogue-wb-gate-status"><span>等待完成授权…</span>' +
        '<a href="' + escapeHtml(login.url) + '" target="_blank" rel="noopener">重新打开授权页</a></div>';
    }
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
  var login = dialogueWorkbuddyLogin;
  var html = '<div class="dialogue-wb-top dialogue-wb-bar">' +
    (window.trosaDesktop?.isDesktop ? '' : '<span class="dialogue-wb-who">WorkBuddy · ' + escapeHtml(who) + '</span>' + credits) +
    '<label class="dialogue-wb-model" title="' + escapeHtml('WorkBuddy · ' + who + (status.credits != null ? ' · 积分 ' + status.credits : '')) + '"><span class="sr-only">模型</span>' +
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
  return dialogueComposerFormHtml({ label: '回复', rows: 1, submitLabel: '发送', placeholder: placeholder || '', quote: true });
}

// 回复框与新开对话共用一个输入框：文字、附件、发送在同一个框里。
function dialogueComposerFormHtml(opts) {
  return '<form class="dialogue-composer" id="dialogueComposer" onsubmit="return submitDialogueReply(event)">' +
    '<span class="dialogue-composer-who" aria-hidden="true">答</span>' +
    '<div class="dialogue-field">' +
      (opts.quote ? dialogueComposerQuoteHtml() : '') +
      dialogueComposerAttachmentsHtml() +
      '<label class="sr-only" for="dialogueReplyInput">' + escapeHtml(opts.label) + '</label>' +
      '<textarea id="dialogueReplyInput" class="dialogue-reply-input" rows="' + opts.rows + '"' +
        ' placeholder="' + escapeHtml(opts.placeholder || '') + '"' +
        ' title="' + (window.trosaDesktop?.isDesktop ? '回车发送 · Shift+回车换行 · 可粘贴截图' : '回车发送，Shift+回车换行，可直接粘贴截图') + '"' +
        ' oninput="dialogueDraftChanged(this.value)" onkeydown="return dialogueReplyKeydown(event)" onpaste="return pasteDialogueAttachment(event)">' +
        escapeHtml(dialogueDraft) + '</textarea>' +
      '<div class="dialogue-composer-actions">' + dialogueAttachButtonHtml() +
        (dialogueUploading ? '<span class="dialogue-uploading">' + waitHtml('正在上传…', 'inline') + '</span>' : '') +
        '<button type="submit" class="btn btn-sm btn-primary dialogue-send" aria-label="发送" title="发送"' + (dialogueSending || dialogueUploading ? ' disabled' : '') + '>' +
          (window.trosaDesktop?.isDesktop ? '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 17V3M4 9l6-6 6 6"/></svg>' : escapeHtml(opts.submitLabel)) + '</button>' +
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
  if (window.trosaDesktop?.isDesktop) max = Math.min(max, Math.round(window.innerHeight * 0.32));
  input.style.height = 'auto';
  var contentHeight = input.scrollHeight;
  var nextHeight = Math.min(max, contentHeight) + 'px';
  var nextOverflow = contentHeight > max ? 'auto' : 'hidden';
  if (input.style.height !== nextHeight) input.style.height = nextHeight;
  if (input.style.overflowY !== nextOverflow) input.style.overflowY = nextOverflow;
}

function dialogueAttachButtonHtml() {
  return '<label class="dialogue-attach-btn" title="' + (window.trosaDesktop?.isDesktop ? '添加、粘贴或拖入附件' : '添加截图或文件（也可以直接粘贴、拖进来）') + '">' + uiIcon('file') +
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

// 引用只属于挂上它的那条对话：换了身份或对话键，旧引用既不显示也不会发出去。
function dialogueActiveQuotes() {
  if (!dialogueQuotes.length) return [];
  return dialogueQuotesScope === dialogueCurrentDraftKey() ? dialogueQuotes : [];
}

// 按字符（码点）截断。不能按 UTF-16 切：切在 emoji 中间会留下半个代理，
// 后端存不进去，整条回复都会失败。孤立代理本身也一并丢掉。
function dialogueClipText(text, limit) {
  var chars = Array.from(String(text || ''));
  var out = [];
  for (var i = 0; i < chars.length && out.length < limit; i++) {
    var code = chars[i].charCodeAt(0);
    if (chars[i].length === 1 && code >= 0xD800 && code <= 0xDFFF) continue;
    out.push(chars[i]);
  }
  return out.join('');
}

var DIALOGUE_MAX_QUOTES = 8;

// 引用：在消息里选中一段话，它就直接挂到回复框上方，答的就是这一句。
// 可以连着选好几段，一段一条，各自带「×」；发送时一起交给助手，存进 hints.quote，
// 不改消息本身，发完就收起。
function dialogueComposerQuoteHtml() {
  var quotes = dialogueActiveQuotes();
  if (!quotes.length) return '';
  return quotes.map(function(quote, index) {
    var who = quote.author || '';
    return '<div class="dialogue-composer-quote" role="group" aria-label="正在引用第 ' + (index + 1) + ' 段"' +
        ' title="引用">' +
      '<span class="dialogue-composer-quote-bar" aria-hidden="true"></span>' +
      '<span class="dialogue-composer-quote-body">' +
        '<span class="dialogue-composer-quote-label">引用</span>' +
        (who ? '<span class="dialogue-composer-quote-who">' + escapeHtml(who) + '</span>' : '') +
        '<span class="dialogue-composer-quote-text">' + escapeHtml(quote.text) + '</span>' +
      '</span>' +
      '<button type="button" class="dialogue-composer-quote-close" aria-label="取消第 ' + (index + 1) + ' 段引用"' +
        ' title="取消这段引用" onclick="clearDialogueQuote(' + index + ')">' + uiIcon('close') + '</button>' +
    '</div>';
  }).join('');
}

// 发给后端的引用：只带摘录、出处和（知道的话）被引用那条消息的 id。
function dialogueQuotePayload() {
  return dialogueActiveQuotes().map(function(quote) {
    var payload = { text: quote.text };
    if (quote.author) payload.author = quote.author;
    // 后端只收 UUID；id 不对就当没有，别为了一个出处让整条回复发不出去。
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(quote.messageId || '')) {
      payload.message_id = quote.messageId;
    }
    return payload;
  });
}

// 往回复框上方再加一条引用（同一句已经挂着就不重复）。
function setDialogueQuote(quote, opts) {
  if (!quote) return;
  var text = dialogueClipText(String(quote.text || '').replace(/\s+/g, ' ').trim(), 500);
  if (!text) return;
  var messageId = String(quote.messageId || '');
  var scope = dialogueCurrentDraftKey();
  if (dialogueQuotesScope !== scope) { dialogueQuotes = []; dialogueQuotesScope = scope; }
  var exists = dialogueQuotes.some(function(item) {
    return item.text === text && item.messageId === messageId;
  });
  if (!exists && dialogueQuotes.length >= DIALOGUE_MAX_QUOTES) {
    // 挂满了就明说，别让人以为这一段没选上。
    showToast('一次最多引用 ' + DIALOGUE_MAX_QUOTES + ' 段，先取消一段再选', 'warning');
    return;
  }
  if (!exists) {
    dialogueQuotes.push({
      text: text,
      author: dialogueClipText(quote.author, 40),
      messageId: messageId
    });
  }
  renderDialogueComposerQuote();
  dialogueStoreDraft();
  // 拖选时自动挂上的引用不抢焦点，免得选到一半光标跳进输入框。
  if (opts && opts.keepFocus) return;
  var input = document.getElementById('dialogueReplyInput');
  if (input) input.focus();
}

// clearDialogueQuote() 清掉全部；clearDialogueQuote(i) 只清第 i 条。
function clearDialogueQuote(index) {
  if (typeof index === 'number' && index >= 0) {
    if (dialogueQuotesScope !== dialogueCurrentDraftKey()) { dialogueQuotes = []; dialogueQuotesScope = null; }
    else dialogueQuotes = dialogueQuotes.filter(function(item, i) { return i !== index; });
  } else {
    dialogueQuotes = [];
    dialogueQuotesScope = null;
  }
  renderDialogueComposerQuote();
  dialogueStoreDraft();
  var input = document.getElementById('dialogueReplyInput');
  if (input) input.focus();
}

// 只换引用块这一块，不重绘整条对话：输入框里的字和光标都留在原处。
function renderDialogueComposerQuote() {
  var field = document.querySelector('#dialogueComposer .dialogue-field');
  if (!field) return;
  Array.prototype.forEach.call(field.querySelectorAll('.dialogue-composer-quote'), function(node) { node.remove(); });
  var html = dialogueComposerQuoteHtml();
  if (html) field.insertAdjacentHTML('afterbegin', html);
}

// 从当前选中的文字拼出一句引用；只在真的消息正文里选字才算数。
// 草稿卡片的输入框、AI 建议区、归档摘要也长在 .dialogue-msg-body 里，
// 所以必须落在 .dialogue-msg-text 内、且有明确身份的消息上。
function dialogueQuoteFromSelection() {
  var selection = window.getSelection && window.getSelection();
  if (!selection || !selection.rangeCount || selection.isCollapsed) return null;
  var text = String(selection.toString() || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  var node = selection.getRangeAt(0).commonAncestorContainer;
  var el = node && (node.nodeType === 1 ? node : node.parentNode);
  var textEl = el && el.closest ? el.closest('.dialogue-msg-text') : null;
  var msg = textEl && textEl.closest ? textEl.closest('.dialogue-msg[data-role]') : null;
  if (!msg) return null;
  var role = msg.getAttribute('data-role');
  var author = role === 'human' ? '你说' : (role === 'system' ? '系统' : 'AI');
  return { text: text, author: author, messageId: msg.getAttribute('data-message-id') || '' };
}

// 选中消息里的一段话，就直接挂到回复框上方；不用再点一个按钮。
// 松手或松开键盘时才取选区：拖选、双击、键盘选字都会走到这里。
function dialogueQuotePick(event) {
  if (dialogueNoteMode || !dialogueThread) return;
  // 点在回复框里（比如点「×」取消）不是在选字，别把刚取消的引用又挂回来。
  var target = event && event.target;
  if (target && target.closest && target.closest('#dialogueComposer')) return;
  if (!document.querySelector('#dialogueComposer .dialogue-field')) return;
  var quote = dialogueQuoteFromSelection();
  if (!quote) return;
  // 同一句已经挂着就不重复加；选中别的句子就再往上加一条。
  setDialogueQuote(quote, { keepFocus: true });
}

document.addEventListener('mouseup', function(event) {
  window.setTimeout(function() { dialogueQuotePick(event); }, 0);
});
document.addEventListener('keyup', function(event) {
  if (event.shiftKey || (event.ctrlKey && /^Arrow/.test(event.key))) dialogueQuotePick(event);
});
// 手机上长按选字不经过 mouseup：松手后等选区落定再取一次（拖动两个选字手柄也走这里）。
document.addEventListener('touchend', function(event) {
  window.setTimeout(function() { dialogueQuotePick(event); }, 350);
});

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

// 非客户对话、未归档、且助手不在处理时，才允许改/重试/回退消息。
// 客户回信线程会写客户档案与记忆，改动风险大，先只开放给普通对话。
function dialogueCanModifyMessages() {
  return !!(dialogueThread && dialogueThread.id && dialogueThread.status === 'open' &&
    !isCustomerDialogueThread(dialogueThread) && dialogueThread.awaiting !== 'sela');
}

function dialogueMessageActionKey(prefix) {
  return prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
}

function dialogueFindMessageIndex(messages, messageId) {
  var list = Array.isArray(messages) ? messages : [];
  for (var i = 0; i < list.length; i++) {
    if (list[i] && String(list[i].id || '') === String(messageId || '')) return i;
  }
  return -1;
}

function dialogueMessageActionsHtml(message, index, messages) {
  if (!dialogueCanModifyMessages()) return '';
  var role = String(message.role || 'system');
  if (role !== 'human' && role !== 'sela') return '';
  var id = escapeHtml(String(message.id || ''));
  if (dialogueRetryBusyId && String(message.id || '') === dialogueRetryBusyId) {
    return '<div class="dialogue-msg-actions"><span class="dialogue-msg-action is-busy" role="status"' +
      ' aria-label="重试中…" data-tip="重试中…">' + uiIcon('refresh') +
      '<span class="sr-only">重试中…</span></span></div>';
  }
  if (dialogueEditState || dialogueRollbackState || dialogueRetryBusyId) return '';
  var buttons = [];
  if (role === 'human') {
    buttons.push('<button type="button" class="dialogue-msg-action" aria-label="编辑消息" data-tip="编辑消息"' +
      ' onclick="startDialogueEdit(\'' + id + '\')">' + uiIcon('edit') + '</button>');
    if (index > 0) buttons.push('<button type="button" class="dialogue-msg-action" aria-label="回退到这条" data-tip="回退到这条"' +
      ' onclick="askDialogueRollback(\'' + id + '\')">' + uiIcon('undo') + '</button>');
  } else {
    var isLast = index === messages.length - 1;
    var hasHumanBefore = false;
    for (var i = 0; i < index; i++) {
      if (messages[i] && messages[i].role === 'human') { hasHumanBefore = true; break; }
    }
    if (isLast && hasHumanBefore) buttons.push('<button type="button" class="dialogue-msg-action" aria-label="重试回复" data-tip="重试回复"' +
      ' onclick="retryDialogueMessage(\'' + id + '\')">' + uiIcon('refresh') + '</button>');
    if (index > 0) buttons.push('<button type="button" class="dialogue-msg-action" aria-label="回退到这条" data-tip="回退到这条"' +
      ' onclick="askDialogueRollback(\'' + id + '\')">' + uiIcon('undo') + '</button>');
  }
  return buttons.length ? '<div class="dialogue-msg-actions">' + buttons.join('') + '</div>' : '';
}

function dialogueEditFormHtml(message, index, messages) {
  var state = dialogueEditState || { text: message.text || '', busy: false, error: '' };
  var removed = Math.max(0, (Array.isArray(messages) ? messages.length : 0) - index - 1);
  var hint = removed > 0
    ? '保存后，后面的 ' + removed + ' 条消息会撤回，并重新生成回复'
    : '保存后重新生成回复';
  return '<div class="dialogue-edit">' +
    '<label class="sr-only" for="dialogueEditInput">编辑消息</label>' +
    '<textarea id="dialogueEditInput" class="dialogue-edit-input" rows="2"' +
      ' oninput="dialogueEditInputChanged(this.value)" onkeydown="return dialogueEditKeydown(event)">' +
      escapeHtml(state.text || '') + '</textarea>' +
    '<div class="dialogue-edit-actions">' +
      '<span class="dialogue-edit-hint">' + escapeHtml(hint) + '</span>' +
      '<button type="button" class="btn btn-sm btn-primary" onclick="saveDialogueEdit()"' + (state.busy ? ' disabled' : '') + '>' +
        (state.busy ? '保存中…' : '保存') + '</button>' +
      '<button type="button" class="dialogue-link-btn" onclick="cancelDialogueEdit()"' + (state.busy ? ' disabled' : '') + '>取消</button>' +
    '</div>' +
    (state.error ? '<div class="dialogue-edit-error" role="alert">' + escapeHtml(state.error) + '</div>' : '') +
  '</div>';
}

function dialogueRollbackConfirmHtml(index, messages) {
  var state = dialogueRollbackState || { busy: false, error: '' };
  var count = Math.max(1, (Array.isArray(messages) ? messages.length : 0) - index);
  var what = count > 1 ? '这条和后面的 ' + (count - 1) + ' 条消息' : '这条消息';
  return '<div class="dialogue-rollback" role="alert">' +
    '<span class="dialogue-rollback-text">回退会撤回' + what + '；已经记到客户档案或已经办的事不会撤销。</span>' +
    '<div class="dialogue-rollback-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" onclick="confirmDialogueRollback()"' + (state.busy ? ' disabled' : '') + '>' +
        (state.busy ? '回退中…' : '确认回退') + '</button>' +
      '<button type="button" class="dialogue-link-btn" onclick="cancelDialogueRollback()"' + (state.busy ? ' disabled' : '') + '>取消</button>' +
    '</div>' +
    (state.error ? '<div class="dialogue-rollback-error" role="alert">' + escapeHtml(state.error) + '</div>' : '') +
  '</div>';
}

function growDialogueEditInput() {
  var input = document.getElementById('dialogueEditInput');
  if (!input || !input.style) return;
  input.style.height = 'auto';
  var contentHeight = input.scrollHeight;
  input.style.height = Math.min(260, contentHeight) + 'px';
  input.style.overflowY = contentHeight > 260 ? 'auto' : 'hidden';
}

function startDialogueEdit(messageId) {
  if (!dialogueCanModifyMessages()) return;
  var messages = dialogueThread && Array.isArray(dialogueThread.messages) ? dialogueThread.messages : [];
  var index = dialogueFindMessageIndex(messages, messageId);
  if (index < 0 || messages[index].role !== 'human') return;
  dialogueRollbackState = null;
  dialogueEditState = { messageId: String(messageId), text: String(messages[index].text || ''), busy: false, error: '' };
  renderDialogueThread();
  var input = document.getElementById('dialogueEditInput');
  if (input) {
    growDialogueEditInput();
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (error) {}
  }
}

function dialogueEditInputChanged(value) {
  if (!dialogueEditState) return;
  dialogueEditState.text = value;
  growDialogueEditInput();
}

function dialogueEditKeydown(event) {
  if (event.isComposing || event.keyCode === 229) return true;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    cancelDialogueEdit();
    return false;
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    saveDialogueEdit();
    return false;
  }
  return true;
}

function cancelDialogueEdit() {
  if (dialogueEditState && dialogueEditState.busy) return;
  dialogueEditState = null;
  renderDialogueThread();
}

function askDialogueRollback(messageId) {
  if (!dialogueCanModifyMessages()) return;
  var messages = dialogueThread && Array.isArray(dialogueThread.messages) ? dialogueThread.messages : [];
  var index = dialogueFindMessageIndex(messages, messageId);
  if (index <= 0) return;
  dialogueEditState = null;
  dialogueRollbackState = { messageId: String(messageId), busy: false, error: '' };
  renderDialogueThread();
  var confirmBtn = document.querySelector('.dialogue-rollback .btn-primary');
  if (confirmBtn) confirmBtn.focus();
}

function cancelDialogueRollback() {
  if (dialogueRollbackState && dialogueRollbackState.busy) return;
  dialogueRollbackState = null;
  renderDialogueThread();
}

async function handleDialogueMessageActionError(error, kind) {
  var code = error && error.error && error.error.code;
  var message = (error && error.error && error.error.message) || (error && error.message) || '操作失败，请重试';
  if (code === 'thread_changed') {
    dialogueEditState = null;
    dialogueRollbackState = null;
    dialogueRetryBusyId = null;
    dialogueConflictNote = true;
    if (dialogueSelectedId) await selectDialogueThread(dialogueSelectedId, { keepList: true, keepConflict: true });
    showToast('有新消息，请先看', 'warning');
    return;
  }
  if (code === 'sela_working') {
    dialogueEditState = null;
    dialogueRollbackState = null;
    dialogueRetryBusyId = null;
    showToast(message, 'warning');
    if (dialogueSelectedId) await selectDialogueThread(dialogueSelectedId, { keepList: true });
    return;
  }
  if (kind === 'edit' && dialogueEditState) {
    dialogueEditState.busy = false;
    dialogueEditState.error = message;
    renderDialogueThread();
    return;
  }
  if (kind === 'rollback' && dialogueRollbackState) {
    dialogueRollbackState.busy = false;
    dialogueRollbackState.error = message;
    renderDialogueThread();
    return;
  }
  dialogueRetryBusyId = null;
  renderDialogueThread();
  showToast(message, 'error');
}

async function saveDialogueEdit() {
  if (!dialogueEditState || dialogueEditState.busy || !dialogueThread) return;
  var input = document.getElementById('dialogueEditInput');
  if (input) dialogueEditState.text = input.value;
  var text = String(dialogueEditState.text || '').trim();
  if (!text) {
    dialogueEditState.error = '消息不能为空';
    renderDialogueThread();
    var emptyInput = document.getElementById('dialogueEditInput');
    if (emptyInput) emptyInput.focus();
    return;
  }
  var thread = dialogueThread;
  var messageId = dialogueEditState.messageId;
  dialogueEditState.busy = true;
  dialogueEditState.error = '';
  renderDialogueThread();
  try {
    var result = await api('/api/inbox/threads/' + encodeURIComponent(thread.id) + '/messages/' + encodeURIComponent(messageId) + '/edit', {
      method: 'POST',
      body: JSON.stringify({ text: text, seen_revision: thread.revision, idempotency_key: dialogueMessageActionKey('edit') })
    });
    dialogueEditState = null;
    if (result && result.thread) {
      dialogueThread = Object.assign({}, dialogueThread, result.thread);
      reconcileDialogueListEntry(dialogueThread);
    }
    showToast(window.trosaDesktop?.isDesktop ? '已保存' :
      (result && result.answered ? '已改好，助手重新回答' : '已保存，助手重新回答'), 'success');
    await loadDialogue({ quiet: true });
  } catch (error) {
    if (dialogueEditState) dialogueEditState.busy = false;
    await handleDialogueMessageActionError(error, 'edit');
  }
}

async function confirmDialogueRollback() {
  if (!dialogueRollbackState || dialogueRollbackState.busy || !dialogueThread) return;
  var thread = dialogueThread;
  var messageId = dialogueRollbackState.messageId;
  dialogueRollbackState.busy = true;
  dialogueRollbackState.error = '';
  renderDialogueThread();
  try {
    var result = await api('/api/inbox/threads/' + encodeURIComponent(thread.id) + '/messages/' + encodeURIComponent(messageId) + '/rollback', {
      method: 'POST',
      body: JSON.stringify({ seen_revision: thread.revision, idempotency_key: dialogueMessageActionKey('rollback') })
    });
    dialogueRollbackState = null;
    if (result && result.thread) {
      dialogueThread = Object.assign({}, dialogueThread, result.thread);
      reconcileDialogueListEntry(dialogueThread);
    }
    showToast('已回退', 'success');
    await loadDialogue({ quiet: true });
  } catch (error) {
    if (dialogueRollbackState) dialogueRollbackState.busy = false;
    await handleDialogueMessageActionError(error, 'rollback');
  }
}

async function retryDialogueMessage(messageId) {
  if (!dialogueCanModifyMessages() || dialogueRetryBusyId || !dialogueThread) return;
  var thread = dialogueThread;
  dialogueRetryBusyId = String(messageId);
  renderDialogueThread();
  try {
    var result = await api('/api/inbox/threads/' + encodeURIComponent(thread.id) + '/messages/' + encodeURIComponent(messageId) + '/retry', {
      method: 'POST',
      body: JSON.stringify({ seen_revision: thread.revision, idempotency_key: dialogueMessageActionKey('retry') })
    });
    dialogueRetryBusyId = null;
    if (result && result.thread) {
      dialogueThread = Object.assign({}, dialogueThread, result.thread);
      reconcileDialogueListEntry(dialogueThread);
    }
    showToast(window.trosaDesktop?.isDesktop ? '已重发' : '已重新发送，助手在处理', 'success');
    await loadDialogue({ quiet: true });
  } catch (error) {
    dialogueRetryBusyId = null;
    await handleDialogueMessageActionError(error, 'retry');
  }
}

function dialogueBasisHtml(message) {
  var hints = message && message.hints;
  if (!hints || typeof hints !== 'object' || String(message.role || '') !== 'sela') return '';
  var runId = String(hints.memory_run_id || '').trim();
  if (!runId) return '';
  return '<div class="dialogue-basis" data-basis-run="' + escapeHtml(runId) + '">' +
    '<button type="button" class="dialogue-memory-link" onclick="toggleDialogueBasis(this)">依据</button>' +
    '<div class="dialogue-basis-body" hidden></div></div>';
}

async function toggleDialogueBasis(button) {
  var box = button && button.closest ? button.closest('.dialogue-basis') : null;
  if (!box) return;
  var body = box.querySelector('.dialogue-basis-body');
  if (!body) return;
  if (!body.hidden) { body.hidden = true; return; }
  body.hidden = false;
  if (body.dataset.loaded) return;
  body.textContent = '正在读取依据…';
  try {
    var data = await api('/api/team-memory/usage?run_id=' + encodeURIComponent(box.dataset.basisRun || ''));
    var rows = (data && data.usage) || [];
    if (!rows.length) { body.textContent = '这次生成没有用到记住的内容'; body.dataset.loaded = '1'; return; }
    body.innerHTML = rows.map(function(item) {
      var flags = [];
      if (item.injected) flags.push('已用到');
      if (item.declared) flags.push('模型说明用了');
      if (item.validation === 'passed') flags.push('程序检查通过');
      else if (item.validation === 'failed') flags.push('程序检查：' + (item.validation_detail || '未通过'));
      var meta = [item.source || '', flags.join(' · ')].filter(Boolean).join('；');
      return '<div class="dialogue-basis-row"><span class="dialogue-basis-kind">' + escapeHtml(item.title || '记忆') + '</span>' +
        '<span class="dialogue-basis-text">' + escapeHtml(item.content || item.id || '') + '</span>' +
        (meta ? '<span class="dialogue-basis-meta">' + escapeHtml(meta) + '</span>' : '') + '</div>';
    }).join('');
    body.dataset.loaded = '1';
  } catch (error) {
    body.textContent = '依据暂时读不到，稍后再试';
  }
}

function renderDialogueMessageHtml(message, index, messages, focus) {
  var role = String(message.role || 'system');
  var who = role === 'human' ? '你' : (role === 'system' ? '系统' : 'AI');
  var refs = renderDialogueRefsHtml(message.refs);
  var attachments = renderDialogueAttachmentsHtml(message.attachments);
  var draftHtml = isCustomerDialogueThread(dialogueThread) ? dialogueDraftCardHtml(message) : '';
  var noticeHtml = role === 'human' && message.hints && message.hints.memory_notice
    ? memoryNoticeHtml(message.hints.memory_notice) : '';
  var basisHtml = dialogueBasisHtml(message);
  // 处理过的建议也留在原话下面：卡片灰掉、原文照旧，一眼能看出这一步做没做。
  var suggestions = isCustomerDialogueThread(dialogueThread)
    ? dialogueCustomerSuggestions.filter(function(item) { return item.source_message_id === message.id; })
    : [];
  var previous = Array.isArray(messages) && index > 0 ? messages[index - 1] : null;
  var continued = previous && String(previous.role || 'system') === role && role !== 'system';
  var messageText = draftHtml ? dialogueDraftIntroText(message.text || '') : (message.text || '');
  // 这条回复引用了哪几句（人选中一段话再回复时才有）。兼容旧的单条 quote。
  var quoteHint = message.hints && typeof message.hints === 'object' ? message.hints.quote : null;
  var quoteList = Array.isArray(quoteHint) ? quoteHint : (quoteHint ? [quoteHint] : []);
  var quoteHtml = quoteList.filter(function(item) { return item && typeof item === 'object' && item.text; })
    .map(function(item) {
      return '<div class="dialogue-msg-quote" title="引用的原话"><span>' + escapeHtml(item.author ? String(item.author) : '') +
        '</span>' + escapeHtml(String(item.text)) + '</div>';
    }).join('');
  var editable = dialogueCanModifyMessages();
  var editingThis = !!(editable && dialogueEditState && String(message.id || '') === dialogueEditState.messageId && role === 'human');
  var rollbackThis = !!(editable && dialogueRollbackState && String(message.id || '') === dialogueRollbackState.messageId);
  var actions = editingThis ? '' : dialogueMessageActionsHtml(message, index, messages);
  var edited = !!(message.hints && typeof message.hints === 'object' && message.hints.edited_at);
  return '<div class="dialogue-msg dialogue-msg--' + escapeHtml(role) + (continued ? ' is-cont' : '') + (focus ? ' is-focus' : '') + '" data-role="' + escapeHtml(role) + '" data-message-id="' + escapeHtml(message.id || '') + '">' +
      '<div class="dialogue-msg-head"><span class="dialogue-msg-who">' + escapeHtml(who) + '</span>' +
        dialogueClockHtml(message.created_at) +
        (edited ? '<span class="dialogue-msg-edited">已编辑</span>' : '') +
        (focus ? '<span class="dialogue-msg-ask">' + DIALOGUE_GROUP_LABELS.awaiting + '</span>' : '') + (window.trosaDesktop?.isDesktop ? actions : '') + '</div>' +
      '<div class="dialogue-msg-body">' +
        quoteHtml +
        (messageText && !editingThis ? '<div class="dialogue-msg-text">' + dialogueTextHtml(messageText, focus) + '</div>' : '') +
        (editingThis ? dialogueEditFormHtml(message, index, messages) : '') +
        (draftHtml ? '<div class="dialogue-draft">' + draftHtml + '</div>' : '') +
        (attachments ? '<div class="dialogue-msg-attachments">' + attachments + '</div>' : '') +
        noticeHtml +
        basisHtml +
        (refs ? '<div class="dialogue-msg-refs">' + refs + '</div>' : '') +
        (suggestions.length ? '<div class="dialogue-ai-suggestions">' + renderDialogueSuggestionsHtml(suggestions) + '</div>' : '') +
        (rollbackThis ? dialogueRollbackConfirmHtml(index, messages) : '') +
        (window.trosaDesktop?.isDesktop ? '' : actions) +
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
    // 引用是给人下一句回复用的：确认发送这封草稿不算回复它，别让旧引用留到之后的回复里。
    if (dialogueActiveQuotes().length) clearDialogueQuote();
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
  var pending = suggestions.filter(function(item) { return item.status === 'pending'; });
  var done = suggestions.filter(function(item) { return item.status !== 'pending'; });
  var memories = pending.filter(function(item) { return item.type === 'memory'; });
  var others = pending.filter(function(item) { return item.type !== 'memory'; });
  var html = '';
  if (pending.length) {
    html += '<div class="dialogue-ai-label">AI 建议</div>';
    if (memories.length) {
      html += '<div class="dialogue-suggest-group dialogue-suggest-group--memory">' + memories.map(function(item) {
        var payload = item.payload || {};
        return '<label class="dialogue-memory-suggestion">' +
          '<input type="checkbox" data-memory-suggestion="' + escapeHtml(item.id) + '">' +
          '<span><b>长期记忆</b><textarea rows="2" data-memory-content="' + escapeHtml(item.id) + '" aria-label="编辑记忆">' + escapeHtml(payload.content || '') + '</textarea></span>' +
        '</label>';
      }).join('') + '<button type="button" class="btn btn-sm" onclick="confirmDialogueMemoryBatch()">保存所选</button></div>';
    }
    html += others.map(function(item) {
      var payload = item.payload || {};
      if (item.type === 'communication') {
        return '<div class="dialogue-suggest-card" data-suggestion-id="' + escapeHtml(item.id) + '">' +
          '<b>记录</b>' +
          '<textarea rows="3" data-communication-content="' + escapeHtml(item.id) + '" aria-label="沟通内容">' + escapeHtml(payload.content || '') + '</textarea>' +
          '<div class="dialogue-suggest-fields">' +
            '<label>渠道<input data-communication-channel="' + escapeHtml(item.id) + '" value="' + escapeHtml(payload.channel || '邮件') + '"></label>' +
            '<label>发出日期<input type="date" data-communication-date="' + escapeHtml(item.id) + '" value="' + escapeHtml(String(payload.sent_at || '').slice(0, 10)) + '"></label>' +
          '</div>' +
          '<label class="dialogue-suggest-check"><input type="checkbox" data-communication-sent="' + escapeHtml(item.id) + '"> 确认已发出</label>' +
          '<div class="dialogue-suggest-actions"><button type="button" class="btn btn-sm btn-primary" onclick="confirmDialogueSuggestion(\'' + escapeHtml(item.id) + '\', \'communication\')">保存记录</button>' +
            '<button type="button" class="dialogue-link-btn" onclick="ignoreDialogueSuggestion(\'' + escapeHtml(item.id) + '\')">忽略</button></div>' +
        '</div>';
      }
      if (item.type === 'contact' || item.type === 'profile') {
        return renderDialogueRecordCardHtml(item, payload);
      }
      var taskEditing = payload.task_id != null && payload.task_id !== '';
      return '<div class="dialogue-suggest-card" data-suggestion-id="' + escapeHtml(item.id) + '">' +
        '<b>' + (taskEditing ? '调整待办' : '创建待办') + '</b>' +
        '<label>动作<input data-task-title="' + escapeHtml(item.id) + '" value="' + escapeHtml(payload.title || '') + '"></label>' +
        '<label>日期<input type="date" data-task-date="' + escapeHtml(item.id) + '" value="' + escapeHtml(payload.due_date || '') + '"></label>' +
        (taskEditing ? '<input type="hidden" data-task-id="' + escapeHtml(item.id) + '" value="' + escapeHtml(String(payload.task_id)) + '">' : '') +
        '<div class="dialogue-suggest-actions"><button type="button" class="btn btn-sm btn-primary" onclick="confirmDialogueSuggestion(\'' + escapeHtml(item.id) + '\', \'task\')">' + (taskEditing ? '保存改期' : '创建待办') + '</button>' +
          (taskEditing ? '<button type="button" class="dialogue-link-btn" data-task-create-new="' + escapeHtml(item.id) + '" title="保留原待办，另建一条待办" aria-label="保留原待办，另建一条待办" onclick="confirmDialogueSuggestion(\'' + escapeHtml(item.id) + '\', \'task\', true)">另建一条</button>' : '') +
          '<button type="button" class="dialogue-link-btn" onclick="ignoreDialogueSuggestion(\'' + escapeHtml(item.id) + '\')">忽略</button></div>' +
      '</div>';
    }).join('');
  }
  if (done.length) html += done.map(dialogueSuggestionDoneHtml).join('');
  return html;
}

// 处理过的建议留在原话下面，只读、灰掉：卡片还在，就能看出这一步做没做、做的是什么。
var DIALOGUE_SUGGESTION_DONE_FIELDS = {
  memory: [['content', '记忆']],
  communication: [['content', '内容'], ['channel', '渠道'], ['sent_at', '发出日期']],
  task: [['title', '动作'], ['due_date', '日期']],
  contact: [['name', '姓名'], ['title', '职位'], ['email', '邮箱'], ['phone', '电话'], ['whatsapp', 'WhatsApp'], ['linkedin', 'LinkedIn']],
  profile: [['company', '公司'], ['country', '国家'], ['website', '网站'], ['field', '领域'], ['industry', '行业'], ['company_size', '规模'], ['profile', '简介']]
};

function dialogueSuggestionCardTitle(item, payload) {
  payload = payload || item.payload || {};
  if (item.type === 'contact') return payload.contact_id != null && payload.contact_id !== '' ? '更新联系人' : '新联系人';
  if (item.type === 'profile') return '客户资料';
  if (item.type === 'communication') return '记录已发送沟通';
  if (item.type === 'task') return payload.task_id != null && payload.task_id !== '' ? '调整待办' : '创建待办';
  return '长期记忆';
}

// 确认时改过内容的话，服务端另给一份 confirmed_payload；处理过的卡片显示那一份。
function dialogueSuggestionStoredPayload(item) {
  var saved = item.confirmed_payload;
  return saved && typeof saved === 'object' ? saved : (item.payload || {});
}

function dialogueSuggestionDoneHtml(item) {
  var payload = dialogueSuggestionStoredPayload(item);
  var ignored = item.status === 'ignored';
  var rows = (DIALOGUE_SUGGESTION_DONE_FIELDS[item.type] || []).map(function(pair) {
    var value = payload[pair[0]] == null ? '' : String(payload[pair[0]]).trim();
    if (!value) return '';
    return '<div class="dialogue-suggest-done-row"><span>' + escapeHtml(pair[1]) + '</span><p>' + escapeHtml(value) + '</p></div>';
  }).join('');
  if (!rows) rows = '<p class="dialogue-suggest-done-empty">没有留下内容</p>';
  return '<div class="dialogue-suggest-card dialogue-suggest-card--done' + (ignored ? ' is-ignored' : '') + '"' +
      ' data-suggestion-id="' + escapeHtml(item.id) + '" data-suggestion-status="' + escapeHtml(item.status) + '">' +
      '<div class="dialogue-suggest-done-head"><b>' + escapeHtml(dialogueSuggestionCardTitle(item, payload)) + '</b>' +
        '<span class="dialogue-suggest-done-state">' + (ignored ? '已忽略' : '已保存 ' + dialogueClockHtml(item.confirmed_at)) + '</span></div>' +
      rows +
    '</div>';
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

function dialogueSuggestionPayload(id, type, createNew) {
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
    var taskPayload = {
      title: (document.querySelector('[data-task-title="' + id + '"]') || {}).value || '',
      due_date: (document.querySelector('[data-task-date="' + id + '"]') || {}).value || ''
    };
    var taskId = (document.querySelector('[data-task-id="' + id + '"]') || {}).value || '';
    // 改期卡上点「另建一条」：显式传 null 覆盖原建议的 task_id，后端 merge 后走新建。
    if (createNew === true) taskPayload.task_id = null;
    else if (taskId) taskPayload.task_id = taskId;
    return taskPayload;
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
        refreshDialogueSuggestionViews();
        showToast('已撤销', 'success');
      } catch (error) { showToast((error && error.message) || '撤销失败', 'error'); }
    });
  }
  return result;
}

// 建议已被别的窗口处理（409）或目标待办已完成/不存在（404）：服务端状态已变，
// 重读对话让过期卡片消失或更新；其他失败保留输入，只恢复按钮。
function dialogueSuggestionErrorIsStale(error) {
  if (!error) return false;
  if (error.status === 404) return true;
  return !!(error.error && error.error.code === 'suggestion_already_consumed');
}

function restoreDialogueSuggestionButtons(items) {
  (items || []).forEach(function(item) {
    if (!item || !item.el || !item.el.isConnected) return;
    item.el.disabled = false;
    item.el.textContent = item.label;
  });
}

// 待办/客户档案变了，主窗口缓存的今日日程和角标也一并失效；当前页面若正好是
// 今日/客户就重拉一次，其余页面等切过去时按既有入口刷新。
function refreshDialogueSuggestionViews() {
  if (window.deskAgenda && typeof window.deskAgenda.refresh === 'function') window.deskAgenda.refresh();
  if (typeof refreshInboxBadge === 'function') { try { refreshInboxBadge(); } catch (error) {} }
  if (typeof refreshDialogueBadge === 'function') { try { refreshDialogueBadge(); } catch (error) {} }
  if (typeof currentPage === 'undefined') return;
  if (currentPage === 'dashboard' && typeof loadDashboard === 'function') loadDashboard();
  else if (currentPage === 'customers' && typeof loadCustomers === 'function') loadCustomers({ preservePosition: true });
}

async function confirmDialogueSuggestion(id, type, createNew) {
  createNew = createNew === true;
  var payload = dialogueSuggestionPayload(id, type, createNew);
  var card = document.querySelector('[data-suggestion-id="' + id + '"]');
  var button = card ? card.querySelector(createNew ? '[data-task-create-new]' : '.btn-primary') : null;
  var restore = card ? Array.from(card.querySelectorAll('.dialogue-suggest-actions button')).map(function(item) {
    return { el: item, label: item.textContent };
  }) : [];
  restore.forEach(function(item) { item.el.disabled = true; });
  if (button) button.textContent = '正在保存…';
  try {
    await decideDialogueSuggestion(id, 'confirm', payload);
  } catch (error) {
    showToast((error && error.message) || '保存失败，内容已保留', 'error');
    if (dialogueSuggestionErrorIsStale(error)) {
      try { await reloadDialogueThread(); } catch (reloadError) {}
      refreshDialogueSuggestionViews();
    }
    restoreDialogueSuggestionButtons(restore);
    return;
  }
  try {
    await reloadDialogueThread();
    refreshDialogueSuggestionViews();
  } catch (reloadError) {
    showToast('已保存，但对话刷新失败，请重试', 'warning');
    restoreDialogueSuggestionButtons(restore);
  }
}

function dialogueSuggestionButtonLabel(type, editing) {
  if (type === 'task') return editing ? '保存改期' : '创建待办';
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
    refreshDialogueSuggestionViews();
  } catch (error) {
    showToast((error && error.message) || '忽略失败', 'error');
    if (dialogueSuggestionErrorIsStale(error)) {
      try { await reloadDialogueThread(); } catch (reloadError) {}
      refreshDialogueSuggestionViews();
    }
  }
}

function dialogueCustomerMemoryHtml() {
  if (!dialogueMemoryPanelOpen) return '';
  var active = dialogueCustomerMemories.filter(function(item) { return item.active; });
  var rows = active.length ? active.map(function(item) {
    return '<div class="dialogue-memory-row" data-memory-id="' + escapeHtml(item.id) + '">' +
      '<textarea rows="2" data-memory-edit="' + escapeHtml(item.id) + '" aria-label="长期记忆">' + escapeHtml(item.content) + '</textarea>' +
      '<div class="dialogue-memory-actions"><button type="button" class="dialogue-link-btn" onclick="saveDialogueMemory(\'' + escapeHtml(item.id) + '\')">保存</button>' +
      '<button type="button" class="dialogue-link-btn" onclick="deleteDialogueMemory(\'' + escapeHtml(item.id) + '\')">删除</button></div>' +
    '</div>';
  }).join('') : '<p class="dialogue-memory-empty">暂无记忆</p>';
  return '<section class="dialogue-memory-panel" aria-label="长期记忆">' +
    '<div class="dialogue-memory-head"><b>长期记忆</b><button type="button" class="dialogue-link-btn" onclick="toggleDialogueMemoryPanel()" aria-label="收起" title="收起">' + uiIcon('close') + '</button></div>' +
    (dialogueCustomerStateError ? '<div class="dialogue-inline-error" role="alert">记忆读取失败，请刷新重试。</div>' : '') +
    '<div class="dialogue-memory-list">' + rows + '</div>' +
    '<div class="dialogue-memory-new"><textarea id="newDialogueMemory" rows="2" aria-label="新记忆" placeholder="新记忆"></textarea>' +
      '<button type="button" class="btn btn-sm" onclick="createDialogueMemory()">添加记忆</button></div>' +
  '</section>';
}

// Keep the editor independent of the message list and its unfinished suggestions.
function syncDialogueMemoryPanel() {
  var slot = document.getElementById('dialogueMemorySlot');
  if (!slot) return;
  var button = document.querySelector('.dialogue-thread-tools [onclick="toggleDialogueMemoryPanel()"]');
  if (button) button.setAttribute('aria-expanded', String(dialogueMemoryPanelOpen));
  if (dialogueMemoryPanelOpen) setHtmlIfChanged(slot, dialogueCustomerMemoryHtml(), { silent: true });
  else if (slot.contains(document.activeElement) && button) button.focus({ preventScroll: true });
  slot.hidden = !dialogueMemoryPanelOpen;
}

function toggleDialogueMemoryPanel() {
  dialogueMemoryPanelOpen = !dialogueMemoryPanelOpen;
  syncDialogueMemoryPanel();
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
  if (dialogueNoteMode) {
    if (window.trosaDesktop?.isDesktop) {
      dialogueMobileView = 'thread';
      document.getElementById('page-dialogue').classList.add('dialogue-thread-open');
    }
    focusDialogueReply();
    return;
  }
  captureDialogueDraftFromInput();
  dialogueStoreDraft();
  dialogueNoteMode = true;
  dialogueSelectedId = null;
  dialogueThread = null;
  dialogueThreadError = null;
  dialogueConflictNote = null;
  dialogueEditState = null;
  dialogueRollbackState = null;
  dialogueRetryBusyId = null;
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
  return dialogueComposerFormHtml({ label: '记录', rows: 3, submitLabel: '发送', placeholder: '' });
}

function dialogueNoteHtml() {
  return '<article class="dialogue-thread dialogue-thread--note">' +
    '<header class="dialogue-thread-head">' +
      '<button type="button" class="dialogue-back" onclick="showDialogueList()" aria-label="返回列表" data-tip="返回列表">' + uiIcon('back') + '</button>' +
      '<div class="dialogue-thread-titles">' +
        '<div class="dialogue-thread-title">记录</div>' +
      '</div>' +
    '</header>' +
    '<div class="dialogue-messages" id="dialogueMessages">' +
      '<label class="dialogue-note-drop" for="dialogueAttachInput" title="添加附件" aria-label="添加附件">' +
        (window.trosaDesktop?.isDesktop ? emptyIllustration('timeline') :
          (typeof handIcon === 'function' ? handIcon('message', { cls: 'hi-id dialogue-note-art' }) : '') + '<span class="dialogue-note-drop-title">粘贴、拖入或点这里选截图、文件</span>') +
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
  showToast('已发送', 'success');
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
  // 引用随这一条回复一起交给助手：它看得到人答的是哪几句。
  var quotePayload = dialogueQuotePayload();
  if (quotePayload.length) body.quote = quotePayload.length === 1 ? quotePayload[0] : quotePayload;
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
  if (!answered) showToast(closed ? '已重新打开' : '已收到', 'success');
  if (sent && sent.thread) {
    dialogueThread = Object.assign({}, dialogueThread, sent.thread);
    reconcileDialogueListEntry(dialogueThread);
  }
  await loadDialogue({ quiet: true });
  // 这句话可能写了客户特点或个人习惯：列表要跟上，提示条在消息里。
  var memoryNotice = sent && sent.message && sent.message.hints && sent.message.hints.memory_notice;
  var memoryItems = memoryNotice && Array.isArray(memoryNotice.items) ? memoryNotice.items : [];
  var memoryCustomerId = isCustomerDialogueThread(dialogueThread) ? dialogueCustomerIdFromSubject(dialogueThread) : null;
  // 人自己发的那句已经在对话里；对话数据可能在这一刻还没带上提示，用回包补上，
  // 让「已记住 · 查看 · 撤销」紧跟着消息出现。
  var messages = dialogueThread && Array.isArray(dialogueThread.messages) ? dialogueThread.messages : [];
  var selfEntry = messages.filter(function(item) {
    return sent && sent.message && String(item.id) === String(sent.message.id);
  })[0];
  if (selfEntry) {
    selfEntry.hints = Object.assign({}, selfEntry.hints || {}, { memory_notice: memoryNotice });
    renderDialogueThread();
  }
  if (memoryItems.length) {
    showToastAction(memoryNotice.summary || '已记住这句话', 'success', memoryNotice.undo_token ? '撤销' : '好',
      memoryNotice.undo_token ? function() { undoMemoryNotice(memoryNotice.undo_token); } : function() {});
  }
  if (memoryCustomerId) loadCustomerTraits(memoryCustomerId);
  memberHabitsLoaded = false;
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
  showToast('已恢复', 'success');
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

function focusDialogueReply() {
  var input = document.getElementById('dialogueReplyInput');
  if (input) input.focus({ preventScroll: !!window.trosaDesktop?.isDesktop });
}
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
  if (window.trosaDesktop?.isDesktop && dialogueDesktopListScroll !== null) {
    document.getElementById('dialogueList').scrollTop = dialogueDesktopListScroll;
    dialogueDesktopListScroll = null;
    var row = document.querySelector('.dialogue-row.is-selected') || document.querySelector('.dialogue-row');
    if (row) row.focus({ preventScroll: true });
  } else focusDialogueList();
}
async function reloadDialogueThread() {
  if (!dialogueSelectedId) return;
  dialogueConflictNote = null;
  await selectDialogueThread(dialogueSelectedId, { keepList: true });
}

function moveDialogueSelection(delta, stayInList) {
  var list = orderedDialogueThreads();
  if (window.trosaDesktop?.isDesktop) list = dialogueVisibleThreads(list);
  if (!list.length) return;
  var index = -1;
  for (var i = 0; i < list.length; i++) { if (list[i].id === dialogueSelectedId) { index = i; break; } }
  var next = index < 0 ? 0 : index + delta;
  if (next < 0) next = 0;
  if (next > list.length - 1) next = list.length - 1;
  if (index >= 0 && next === index) { focusDialogueList(); return; }
  selectDialogueThread(list[next].id, { focusList: true, auto: !!stayInList });
}

function dialogueKeydown(event) {
  var page = document.getElementById('page-dialogue');
  if (!page || !page.classList.contains('active')) return;
  if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  if (document.querySelector('.modal-overlay.show')) return;
  if (event.key === 'Escape') {
    if (isTypingTarget(event.target)) { event.target.blur(); event.preventDefault(); return; }
    if (page.classList.contains('dialogue-thread-open')) { event.preventDefault(); showDialogueList(); }
    return;
  }
  if (isTypingTarget(event.target)) return;
  if (window.trosaDesktop?.isDesktop && !event.shiftKey && !event.isComposing &&
      !event.target.closest?.('button,a,summary,[role="menu"]')) {
    var listMode = desktopInboxNarrow() && !page.classList.contains('dialogue-thread-open');
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
        (listMode || event.target.closest?.('.dialogue-list') || (desktopSelectedQuestion() && !desktopInboxNarrow()))) {
      event.preventDefault();
      moveDialogueSelection(event.key === 'ArrowDown' ? 1 : -1, listMode);
      return;
    }
    if (listMode && event.key === 'Enter' && event.target.dataset.dialogueId) {
      event.preventDefault();
      if (!event.repeat) selectDialogueThread(event.target.dataset.dialogueId);
      return;
    }
    if (event.key === 'Enter' && !event.repeat && !listMode && isDesktopInboxLetter(desktopSelectedQuestion())) {
      event.preventDefault();
      document.querySelector('#dialogueThreadPane .inbox-record-btn')?.click();
      return;
    }
  }
  if (event.key === 'j' || event.key === 'J') { event.preventDefault(); moveDialogueSelection(1); return; }
  if (event.key === 'k' || event.key === 'K') { event.preventDefault(); moveDialogueSelection(-1); return; }
  if (event.key === 'Enter' && !event.target.closest?.('button,a')) {
    event.preventDefault();
    if (isDesktopQuestion(dialogueSelectedId)) selectDialogueThread(dialogueSelectedId);
    else focusDialogueReply();
  }
}
document.addEventListener('keydown', dialogueKeydown);

function updateTodayDialogueEntry() {
  var entry = document.getElementById('todayDialogueEntry');
  if (!entry) return;
  var count = dialoguePendingCount();
  var countEl = document.getElementById('todayDialogueCount');
  var labelEl = document.getElementById('todayDialogueLabel');
  if (countEl) setWritten(countEl, count);
  if (labelEl) labelEl.textContent = window.trosaDesktop?.isDesktop ? '待处理' : '条对话等你回复';
  // 没有等你回复的对话时整块不出现：没在用对话的成员看到的就是普通 CRM。
  entry.hidden = !count;
  entry.setAttribute('aria-label', count + (window.trosaDesktop?.isDesktop ? ' 项待处理' : ' 条对话等你回复'));
}

function openTodayDialogueEntry() { switchPage('dialogue'); }
