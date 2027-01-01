// @ts-check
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
      (mode !== 'download' ? '<button class="cw-link" type="button" onclick="event.stopPropagation();' + open + '" aria-label="预览文件" data-tip="预览文件">' + rowGlyph('eye', '预览') + '</button>' : '') +
      (!f.missing ? '<button class="cw-link" type="button" onclick="event.stopPropagation();downloadCustomerFile(' + f.id + ')" data-tip="下载文件" aria-label="下载文件">' + rowGlyph('export', '下载') + '</button>' : '') +
      '<button class="cw-link" type="button" onclick="event.stopPropagation();deleteCustomerFile(' + f.id + ')" data-tip="删除文件" aria-label="删除文件">' + rowGlyph('trash', '删除') + '</button></span>';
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
  if (!window.trosaDesktop?.isDesktop) showToast('已加入 ' + dt.files.length + ' 个文件，点击“上传所选文件”', 'info');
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
  window.desktopCompany?.refresh();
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
  if (window.trosaDesktop?.isDesktop && item.direction === 'unknown' && !item.meta_text && !isEmail) tail = '';
  var richAttrs = !isEmail && !item.collapsed ? ' data-rich-log-id="' + item.id + '" data-rich-field="' + (item.content ? 'content' : 'result') + '"' : '';
  var acts = '<span class="cw-row-acts">' +
    (!isEmail ? '<button type="button" class="cw-link" onclick="openFollowEditModal(' + item.id + ')" data-tip="编辑沟通记录" aria-label="编辑沟通记录">' + rowGlyph('edit', '编辑') + '</button>' : '') +
    '<button type="button" class="cw-link" onclick="toggleReport(\'' + reportType + '\',' + item.id + ')" aria-pressed="' + (item.is_reported ? 'true' : 'false') +
      '" data-tip="' + reportLabel + '" aria-label="' + reportLabel + '">' +
      (window.trosaDesktop?.isDesktop ? uiIcon('week') : reportLabel) + '</button>' +
    '<button type="button" class="cw-link" onclick="' + (isEmail ? 'deleteOutreach(' : 'deleteFollowLog(') + item.id + ')" data-tip="删除记录" aria-label="删除记录">' + rowGlyph('trash', '删除') + '</button></span>';
  return '<div class="cw-row lit-row" tabindex="0">' +
    '<span class="cw-dt tnum">' + escapeHtml(cwMonthDay(item.date)) + '</span>' +
    '<div class="cw-rmain"><div class="cw-tx"' + richAttrs + '>' + (isEmail ? renderRichText(item.title) : renderRecordedText(item.title, document.getElementById('editCustomerId').value)) + '</div>' +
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
var CW_TIMELINE_EMPTY = window.trosaDesktop?.isDesktop
  ? emptyStateHtml('timeline', '暂无记录', '', '', { compact: true })
  : '<div class="cw-empty">' + emptyStateHtml('timeline', '还没有沟通记录', '第一次沟通发生后，会先出现在这里。',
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
  } catch(e) {
    if (customerModal && removed && liveCustomerCache(scope)) {
      var changedKey = upsertCustomerTimelineEntry(removed);
      syncCustomerWorkspaceAfterOutreach(scope.customerId, removed, changedKey);
    }
    showToast('记录未删除，请重试', 'error');
    finishActionStatus(actionId, 'error', '记录未删除', function() { deleteOutreach(outreachId); });
  }
}



// Only a trailing, numeric capture reference can open a file for this customer.
function renderRecordedText(value, customerId) {
  var html = renderRichText(value);
  if (!window.trosaDesktop?.isDesktop || !/^[1-9]\d*$/.test(String(customerId))) return html;
  return html.replace(/\[截图：客户文件 #([1-9]\d*)\]$/, function(_, fileId) {
    return '<button type="button" class="capture-reference" data-file="' + fileId +
      '" onclick="event.stopPropagation();previewRecordedImage(' + customerId + ',' + fileId + ')">查看截图</button>';
  });
}

function previewRecordedImage(customerId, fileId) {
  var viewer = document.createElement('dialog');
  viewer.className = 'capture-viewer';
  viewer.setAttribute('aria-label', '沟通截图');
  viewer.innerHTML = '<form method="dialog"><button autofocus>关闭</button></form><p role="status">加载中…</p><img alt="沟通截图" hidden>';
  var image = viewer.querySelector('img');
  var status = viewer.querySelector('p');
  image.onload = function() { status.hidden = true; image.hidden = false; };
  image.onerror = function() { status.textContent = '无法读取截图，文件可能已移除'; };
  viewer.onclose = function() { viewer.remove(); };
  viewer.onkeydown = function(event) { event.stopPropagation(); };
  viewer.onclick = function(event) { if (event.target === viewer) viewer.close(); };
  document.body.appendChild(viewer);
  viewer.showModal();
  image.src = '/api/customers/' + Number(customerId) + '/files/' + Number(fileId) + '/download?inline=1';
}
