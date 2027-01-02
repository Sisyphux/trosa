// 对话界面回归检查：通过真实 loadDialogue / selectDialogueThread / submitDialogueReply
// 数据流驱动 renderDialogueList / renderDialogueThreadHtml。
//
//   * 列表按「等你 / 处理中 / 已归档」分组，每行是标题、等了多久、最后一句话摘要；已归档不显示条数。
//   * 打开一条对话后显示消息（含 system）；不给现成的回复选项，回话就是自己写一句。
//   * 有这家公司的资料时，右栏卷宗显示开发理由与背调；没有就不出这一栏。
//   * 发送后提示「已收到」，留在原对话，右上角出现「下一条等你」。
//   * 归档不弹确认：留在原对话显示已归档，并给「撤销」；撤销走 /unarchive 放回「等你」。
//   * 切换对话不丢没发出去的字；新回话给提示并留未读记号；搜索能找回已归档的对话。
//   * thread_changed 冲突显示「有新消息，请先看」提示，不静默重试。
//   * 归档的对话照样有输入框，发一句走 /resume 把它重新打开，不当成新对话。
//   * 列表为空显示明确空状态；加载失败显示失败原因而不是「没有数据」。
//   * J/K 在列表内切换，界面里没有按问题类型生成的表单分支。
//   * 对话里可编辑自己的消息、重试最后一条助手回复、回退到某条消息；客户对话/已归档/等助手时不显示操作；
//     编辑空消息拦在本地；回退先确认；冲突显示「有新消息，请先看」，助手处理中提示等它回完。
//
// app.js 的顶层 let/var 绑定不在 window 上，因此用 fetch 桩走真实数据路径。
//
// Run standalone (needs node + jsdom):
//   node tests/support/dialogue_render_check.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const staticDir = path.join(root, 'app', 'static');

function loadJsdom() {
  const candidates = [path.join(root, 'browser-extension', 'node_modules', 'jsdom'), 'jsdom'];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  console.error('jsdom 未安装：请在 browser-extension 目录执行 npm install');
  process.exit(2);
}

const { JSDOM } = loadJsdom();
const html = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8').replace(/\{\{VERSION\}\}/g, 'test');
const script = require('./app_scripts.cjs').readAppScripts();
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
const win = dom.window;
win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const D = 'dddddddd-4444-4444-8444-444444444444';

const now = () => new Date().toISOString();

const summaries = [
  { id: A, subject: 'prospect:alpha', title: 'Alpha 竞品排除', status: 'open', awaiting: 'human', revision: 2,
    opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    last_message_preview: { role: 'sela', text: 'Northwind 是不是已经排除了？', created_at: now() } },
  { id: B, subject: 'prospect:beta', title: 'Beta 联系方式', status: 'open', awaiting: 'human', revision: 3,
    opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    last_message_preview: { role: 'sela', text: '有可用的联系邮箱吗？', created_at: now() } },
  { id: C, subject: 'prospect:gamma', title: 'Gamma 进度', status: 'open', awaiting: 'sela', revision: 1,
    opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    last_message_preview: { role: 'human', text: '继续跟进', created_at: now() } },
  { id: D, subject: 'prospect:delta', title: 'Delta 已完成', status: 'closed', awaiting: 'none', revision: 4,
    opened_at: now(), updated_at: now(), closed_at: now(), closed_by: 'human', closed_summary: '用户关闭',
    last_message_preview: { role: 'sela', text: '这件事已完成', created_at: now() } },
];

function resetSummaries() {
  summaries.length = 0;
  summaries.push(
    { id: A, subject: 'prospect:alpha', title: 'Alpha 竞品排除', status: 'open', awaiting: 'human', revision: 2,
      opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
      last_message_preview: { role: 'sela', text: 'Northwind 是不是已经排除了？', created_at: now() } },
    { id: B, subject: 'prospect:beta', title: 'Beta 联系方式', status: 'open', awaiting: 'human', revision: 3,
      opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
      last_message_preview: { role: 'sela', text: '有可用的联系邮箱吗？', created_at: now() } },
    { id: C, subject: 'prospect:gamma', title: 'Gamma 进度', status: 'open', awaiting: 'sela', revision: 1,
      opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
      last_message_preview: { role: 'human', text: '继续跟进', created_at: now() } },
    { id: D, subject: 'prospect:delta', title: 'Delta 已完成', status: 'closed', awaiting: 'none', revision: 4,
      opened_at: now(), updated_at: now(), closed_at: now(), closed_by: 'human', closed_summary: '用户关闭',
      last_message_preview: { role: 'sela', text: '这件事已完成', created_at: now() } },
  );
}

const threads = {
  [A]: { id: A, subject: 'prospect:alpha', title: 'Alpha 竞品排除', status: 'open', awaiting: 'human', revision: 2,
    opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    context: { kind: 'prospect', customer_id: 7, company: 'Alpha Acrylics', country: '巴西', business_type: '亚克力加工',
      website: 'https://alpha.example', reason: '圣保罗的亚克力加工厂', background: '做什么：切割亚克力板做展示架\n可能买什么：3mm 透明板',
      contact_name: 'Ana', contact_title: '采购', email: 'ana@alpha.example', email_route_status: 'VERIFIED',
      sent_count: 2, last_sent_at: '2026-10-20', replied: false, bounced: false, do_not_contact: false },
    messages: [
      { id: 'm1', thread_id: A, seq: 1, role: 'sela', text: '要不要排除 Northwind？',
        suggested_replies: ['是，排除这家竞品', '不是，保留它'], refs: [{ type: 'customer', id: '7' }],
        hints: null, attachments: [], created_at: now() },
      { id: 'm2', thread_id: A, seq: 2, role: 'system', text: '该问题已超过等待时限（30 天）。',
        suggested_replies: [], refs: [], hints: null, attachments: [], created_at: now() },
    ] },
  [B]: { id: B, subject: 'prospect:beta', title: 'Beta 联系方式', status: 'open', awaiting: 'human', revision: 3,
    opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null, messages: [
      { id: 'm3', thread_id: B, seq: 1, role: 'sela', text: '有可用的联系邮箱吗？',
        suggested_replies: ['用官网上的 info@'], refs: [], hints: null, attachments: [], created_at: now() },
      { id: 'm4', thread_id: B, seq: 2, role: 'human', text: '稍后补', suggested_replies: [], refs: [],
        hints: null, attachments: [], created_at: now() },
      { id: 'm5', thread_id: B, seq: 3, role: 'sela', text: '请再确认一下。', suggested_replies: [],
        refs: [], hints: null, attachments: [], created_at: now() },
    ] },
  [C]: { id: C, subject: 'prospect:gamma', title: 'Gamma 进度', status: 'open', awaiting: 'sela', revision: 1,
    opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null, messages: [
      { id: 'm6', thread_id: C, seq: 1, role: 'human', text: '继续跟进', suggested_replies: ['继续跟进'],
        refs: [], hints: null, attachments: [], created_at: now() },
    ] },
  [D]: { id: D, subject: 'prospect:delta', title: 'Delta 已完成', status: 'closed', awaiting: 'none', revision: 4,
    opened_at: now(), updated_at: now(), closed_at: now(), closed_by: 'human', closed_summary: '用户关闭', messages: [] },
};

const counts = { awaiting_human: 2, awaiting_sela: 1, open: 3 };
let listMode = 'ok';       // 'ok' | 'empty' | 'error'
let listNextCursor = null;
let replyMode = 'success'; // 'success' | 'conflict'
let replyPosts = 0;
const replyBodies = [];
let closePosts = 0;
let resumePosts = 0;
let rewriteMode = 'success'; // 'success' | 'thread_changed' | 'sela_working'
const rewriteCalls = [];

const jsonResponse = (payload, status) => ({
  ok: (status || 200) < 400, status: status || 200, json: async () => payload,
});
const errorResponse = (payload, status) => ({
  ok: false, status: status, json: async () => payload,
});

win.fetch = async (url, options) => {
  const target = String(url);
  const method = String((options && options.method) || 'GET').toUpperCase();
  // 保持自动会话探测挂起：解析为“无会话”会退回账号界面，丢掉本检查渲染的状态。
  if (target.indexOf('/api/auth/me') === 0) return new Promise(() => {});
  if (target.indexOf('/api/inbox/threads') !== -1) {
    const rewriteMatch = /^\/api\/inbox\/threads\/([^/]+)\/messages\/([^/]+)\/(edit|rollback|retry)$/.exec(target);
    if (method === 'POST' && rewriteMatch) {
      const rewriteThreadId = decodeURIComponent(rewriteMatch[1]);
      const rewriteMessageId = decodeURIComponent(rewriteMatch[2]);
      const rewriteAction = rewriteMatch[3];
      let rewritePayload = {};
      try { rewritePayload = JSON.parse((options && options.body) || '{}'); } catch (error) { rewritePayload = {}; }
      rewriteCalls.push({ action: rewriteAction, threadId: rewriteThreadId, messageId: rewriteMessageId,
        payload: rewritePayload });
      if (rewriteMode === 'thread_changed') {
        return errorResponse({ error: { code: 'thread_changed', message: '对话已被更新',
          details: { current_revision: 99, current_awaiting: 'human' } } }, 409);
      }
      if (rewriteMode === 'sela_working') {
        return errorResponse({ error: { code: 'sela_working', message: '助手还在处理，等它回完再改',
          details: { current_revision: 1, current_awaiting: 'sela' } } }, 409);
      }
      const current = threads[rewriteThreadId];
      if (!current) return errorResponse({ error: { code: 'not_found', message: '对话不存在' } }, 404);
      const currentMessages = current.messages || [];
      const index = currentMessages.findIndex((item) => String(item.id) === rewriteMessageId);
      if (index < 0) return errorResponse({ error: { code: 'not_found', message: '消息不存在' } }, 404);
      const target = currentMessages[index];
      const maxSeq = currentMessages.reduce((m, item) => Math.max(m, Number(item.seq) || 0), 0);
      let kept;
      let message = null;
      if (rewriteAction === 'edit') {
        if (target.role !== 'human') {
          return errorResponse({ error: { code: 'invalid_request', message: '只能编辑你发出的消息' } }, 400);
        }
        message = Object.assign({}, target, {
          text: rewritePayload.text,
          hints: Object.assign({}, target.hints || {}, { edited_at: now() }),
        });
        kept = currentMessages.slice(0, index + 1);
        kept[kept.length - 1] = message;
      } else {
        kept = currentMessages.slice(0, index);
      }
      const removed = currentMessages.length - kept.length;
      const awaiting = rewriteAction === 'rollback'
        ? ((kept.length && kept[kept.length - 1].role === 'human') ? 'sela' : 'human')
        : 'sela';
      const updated = Object.assign({}, current, {
        messages: kept, awaiting,
        revision: Math.max(Number(current.revision) || 0, maxSeq) + 1,
      });
      threads[rewriteThreadId] = updated;
      const summary = summaries.find((item) => item.id === rewriteThreadId);
      if (summary) {
        const last = kept.length ? kept[kept.length - 1] : null;
        Object.assign(summary, { awaiting, revision: updated.revision });
        if (last) {
          summary.last_message_preview = { role: last.role, text: String(last.text || '').slice(0, 500),
            created_at: last.created_at };
        }
      }
      const rewriteBody = { success: true, removed, awaiting, thread: updated, undo_token: null };
      if (message) rewriteBody.message = message;
      return jsonResponse(rewriteBody);
    }
    if (method === 'POST' && /\/resume$/.test(target)) {
      resumePosts += 1;
      const resumedId = decodeURIComponent(target.split('/api/inbox/threads/')[1].split('/')[0]);
      const reopened = Object.assign({}, threads[resumedId], { status: 'open', awaiting: 'sela', revision: 5,
        closed_at: null, closed_by: null, closed_summary: null });
      threads[resumedId] = reopened;
      const summary = summaries.find((item) => item.id === resumedId);
      if (summary) Object.assign(summary, { status: 'open', awaiting: 'sela', revision: 5, closed_at: null, closed_by: null, closed_summary: null });
      return jsonResponse({ success: true, reopened: true, thread: reopened, message: {}, undo_token: null });
    }
    if (method === 'POST' && /\/unarchive$/.test(target)) {
      const id = decodeURIComponent(target.split('/api/inbox/threads/')[1].split('/')[0]);
      const source = summaries.find((item) => item.id === id) || threads[id];
      const reopened = Object.assign({}, threads[id] || source, { status: 'open', awaiting: 'human',
        revision: source.revision, closed_at: null, closed_by: null, closed_summary: null });
      threads[id] = reopened;
      const summary = summaries.find((item) => item.id === id);
      if (summary) Object.assign(summary, { status: 'open', awaiting: 'human', closed_at: null, closed_by: null, closed_summary: null });
      return jsonResponse({ success: true, reopened: true, thread: reopened });
    }
    if (method === 'POST' && /\/reply$/.test(target)) {
      replyPosts += 1;
      let replyPayload = {};
      try { replyPayload = JSON.parse((options && options.body) || '{}'); } catch (error) { replyPayload = {}; }
      replyBodies.push(replyPayload);
      if (replyMode === 'conflict') {
        return errorResponse({ error: { code: 'thread_changed', message: '对话已被更新',
          details: { current_revision: 3, current_awaiting: 'human' } } }, 409);
      }
      const repliedId = decodeURIComponent(target.split('/api/inbox/threads/')[1].split('/')[0]);
      const replied = Object.assign({}, threads[repliedId], { awaiting: 'sela', revision: 3 });
      if (replyPayload.quote) {
        replied.messages = (replied.messages || []).concat([{
          id: 'm-quote-' + replyPosts, thread_id: repliedId, seq: (replied.messages || []).length + 1,
          role: 'human', text: replyPayload.text || '', suggested_replies: [], refs: [],
          hints: { quote: replyPayload.quote }, attachments: [], created_at: now(),
        }]);
      }
      threads[repliedId] = replied;
      const summary = summaries.find((item) => item.id === repliedId);
      if (summary) Object.assign(summary, { awaiting: 'sela', revision: 3 });
      return jsonResponse({ success: true, thread: replied, message: {}, undo_token: null });
    }
    if (method === 'POST' && /^\/api\/inbox\/threads$/.test(target)) {
      // 「和 sela 说」新开一条对话：建好后列表里能打开它。
      const noteId = 'eeeeeeee-5555-4555-8555-555555555555';
      const payload = JSON.parse((options && options.body) || '{}');
      const note = { id: noteId, subject: 'note:m5', title: '和 sela 说', status: 'open', awaiting: 'sela', revision: 1,
        opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
        last_message_preview: { role: 'human', text: payload.text || '', created_at: now() },
        messages: [{ id: 'm9', thread_id: noteId, seq: 1, role: 'human', text: payload.text || '',
          suggested_replies: [], refs: [], hints: null, attachments: [], created_at: now() }] };
      threads[noteId] = note;
      if (!summaries.some((item) => item.id === noteId)) summaries.push(note);
      return jsonResponse({ success: true, thread: note });
    }
    if (method === 'POST' && /\/close$/.test(target)) {
      closePosts += 1;
      const id = decodeURIComponent(target.split('/api/inbox/threads/')[1].split('/')[0]);
      const summary = summaries.find((item) => item.id === id);
      if (summary) Object.assign(summary, { status: 'closed', awaiting: 'none', closed_by: 'human', closed_summary: '用户关闭', closed_at: now() });
      const closed = Object.assign({}, threads[id] || {}, { status: 'closed', awaiting: 'none', closed_by: 'human', closed_summary: '用户关闭', closed_at: now() });
      threads[id] = closed;
      return jsonResponse({ success: true, thread: closed });
    }
    if (target.indexOf('limit=1') !== -1) {
      return jsonResponse({ success: true, threads: summaries.slice(0, 1), next_cursor: null, counts });
    }
    if (target.indexOf('status=all') !== -1) {
      if (listMode === 'empty') return jsonResponse({ success: true, threads: [], next_cursor: null, counts: { awaiting_human: 0, awaiting_sela: 0, open: 0 } });
      if (listMode === 'error') return errorResponse({ error: { code: 'internal_error', message: '对话列表读取失败' } }, 400);
      const qMatch = /[?&]q=([^&]*)/.exec(target);
      let result = summaries;
      if (qMatch) {
        const q = decodeURIComponent(qMatch[1]).toLowerCase();
        result = summaries.filter((item) => [item.title, item.closed_summary || '',
          (item.last_message_preview && item.last_message_preview.text) || ''].join(' ').toLowerCase().includes(q));
      }
      return jsonResponse({ success: true, threads: result, next_cursor: listNextCursor, counts });
    }
    if (target.indexOf('/api/inbox/threads/') !== -1) {
      const id = decodeURIComponent(target.split('/api/inbox/threads/')[1].split('?')[0]);
      if (threads[id]) return jsonResponse({ success: true, thread: threads[id] });
      return errorResponse({ error: { code: 'not_found', message: '对话不存在' } }, 404);
    }
  }
  return jsonResponse({});
};
win.eval(script);

const doc = win.document;
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms || 0));

(async () => {
  doc.documentElement.className = '';
  const page = doc.getElementById('page-dialogue');
  page.classList.add('active');

  // 列表按状态分组，并把「轮到谁」「多久」呈现出来。
  await win.loadDialogue();
  const list = doc.getElementById('dialogueList');
  const groups = Array.from(list.querySelectorAll('.dialogue-group')).map((g) => g.dataset.group);
  assert.deepEqual(groups, ['awaiting', 'sela', 'done'], JSON.stringify(groups));
  assert.ok(list.textContent.includes('等你') && list.textContent.includes('处理中') && list.textContent.includes('已归档'));
  // 已归档默认折叠：只有标题和数量，行内容要点开才显示；选中的归档对话始终可见。
  assert.equal(list.querySelector('[data-group="done"]').dataset.open, 'false');
  assert.ok(!list.querySelector('[data-group="done"]').textContent.includes('Delta 已完成'));
  win.toggleDialogueArchived();
  assert.equal(doc.getElementById('dialogueList').querySelector('[data-group="done"]').dataset.open, 'true');
  assert.ok(doc.getElementById('dialogueList').querySelector('[data-group="done"]').textContent.includes('Delta 已完成'));
  win.toggleDialogueArchived();
  assert.equal(doc.getElementById('dialogueList').querySelector('[data-group="done"]').dataset.open, 'false');
  // 选中一条已归档对话时分组保持展开；此时再点一下标题必须能收起，再点一下又能展开。
  await win.selectDialogueThread(D);
  const archivedGroup = () => doc.getElementById('dialogueList').querySelector('[data-group="done"]');
  assert.equal(archivedGroup().dataset.open, 'true', '选中归档对话时分组应展开');
  // 归档不等于说完：这条对话照样有输入框，发出去是重新打开它。
  const archivedPane = () => doc.getElementById('dialogueThreadPane');
  assert.equal(archivedPane().querySelectorAll('form.dialogue-composer textarea').length, 1, '归档对话也要能接着写');
  assert.ok(archivedPane().querySelector('.dialogue-closed-note').textContent.includes('已归档'),
    archivedPane().querySelector('.dialogue-closed-note').textContent);
  win.toggleDialogueArchived();
  assert.equal(archivedGroup().dataset.open, 'false', '选中归档对话时点标题应能收起');
  assert.equal(win.dialogueSelectedId, D, '收起分组不应改变当前选中的对话');
  win.toggleDialogueArchived();
  assert.equal(archivedGroup().dataset.open, 'true');
  win.toggleDialogueArchived();
  assert.equal(archivedGroup().dataset.open, 'false');
  await win.selectDialogueThread(A);
  assert.equal(archivedGroup().dataset.open, 'false');
  assert.equal(list.querySelectorAll('[data-group="awaiting"] .dialogue-row').length, 2);
  // 列表是一叠条子：标题、等了多久；第二行写最后一句话摘要（有国家时先写国家）。
  const alphaRow = list.querySelector('[data-group="awaiting"] .dialogue-row[data-dialogue-id="' + A + '"]');
  assert.ok(alphaRow && alphaRow.textContent.includes('Alpha 竞品排除'), list.textContent);
  const alphaSub = alphaRow.querySelector('.dialogue-row-sub');
  assert.ok(alphaSub && alphaSub.textContent.includes('该问题已超过等待时限（30 天）。'), '列表第二行应显示最后一句话摘要');
  assert.equal(list.querySelector('[data-group="done"] > .dialogue-group-label .tnum'), null, '已归档分组不显示条数');
  assert.ok(doc.getElementById('dialogueOverview').textContent.includes('2'), doc.getElementById('dialogueOverview').textContent);
  assert.equal(doc.getElementById('dialogueNavCount').textContent, '2');

  // 对话是 Inbox 的页签，不是独立入口：导航里没有「对话」，它的数字并进 Inbox。
  const navPages = Array.from(doc.querySelectorAll('.nav-personal [data-nav-page]')).map((el) => el.dataset.navPage);
  assert.deepEqual(navPages, ['dashboard', 'inbox', 'customers'], JSON.stringify(navPages));
  assert.equal(doc.getElementById('inboxNavCount').textContent, '2');
  win.setInboxOtherCount(3);
  assert.equal(doc.getElementById('inboxNavCount').textContent, '5');
  assert.equal(doc.getElementById('inboxOtherCount').textContent, '3');
  win.setInboxOtherCount(0);

  // 保存过的导航顺序里没有的页面，留在默认位置，不能浮到最前。
  const nav = doc.querySelector('.nav-personal');
  const extra = doc.createElement('div');
  extra.className = 'nav-item';
  extra.dataset.navPage = 'brandnew';
  nav.querySelector('[data-nav-page="inbox"]').after(extra);
  win.applyNavOrder(['customers', 'dashboard']);
  const reordered = Array.from(nav.querySelectorAll('[data-nav-page]')).map((el) => el.dataset.navPage);
  assert.deepEqual(reordered, ['customers', 'dashboard', 'inbox', 'brandnew'], JSON.stringify(reordered));
  win.applyNavOrder([]);
  extra.remove();
  win.updateTodayDialogueEntry();
  assert.equal(doc.getElementById('todayDialogueEntry').hidden, false);
  assert.equal(doc.getElementById('todayDialogueCount').textContent, '2');
  assert.equal(doc.getElementById('todayDialogueLabel').textContent.indexOf('sela'), -1, 'Today 入口不应出现 sela');
  const savedAwaiting = win.dialogueCounts.awaiting_human;
  win.dialogueCounts.awaiting_human = 0;
  win.updateTodayDialogueEntry();
  assert.equal(doc.getElementById('todayDialogueEntry').hidden, true, '没有等你回复的对话时 Today 入口应隐藏');
  win.dialogueCounts.awaiting_human = savedAwaiting;
  win.updateTodayDialogueEntry();

  // 默认选中最靠前的「等你」对话：消息含 sela 与 system；不出现现成的回复选项。
  assert.equal(win.dialogueSelectedId, A, '应默认打开第一条等你对话');
  const threadPane = doc.getElementById('dialogueThreadPane');
  assert.ok(threadPane.querySelector('.dialogue-msg--sela'), '应有 sela 消息');
  assert.ok(threadPane.querySelector('.dialogue-msg--system'), '应有 system 消息');
  assert.equal(threadPane.querySelectorAll('.dialogue-suggestion, .dialogue-suggestions').length, 0, '不应出现回复选项');
  assert.ok(!threadPane.textContent.includes('是，排除这家竞品'), '建议回复文字不应出现在界面上');

  // 卷宗：这家公司在哪、做什么、为什么开发、背调、发过几封。
  const dossier = threadPane.querySelector('.dialogue-dossier');
  assert.ok(dossier, '有公司资料时应有卷宗栏');
  assert.ok(dossier.textContent.includes('巴西'), dossier.textContent);
  assert.ok(dossier.textContent.includes('圣保罗的亚克力加工厂'), '应显示开发理由');
  assert.ok(Array.from(dossier.querySelectorAll('.dialogue-kv-k')).some((k) => k.textContent === '做什么') && dossier.textContent.includes('切割亚克力板做展示架'), '背调按行显示成登记表的栏');
  assert.ok(dossier.textContent.includes('发过 2 封'), dossier.textContent);
  assert.ok(dossier.querySelector('a[href="https://alpha.example"]'), '应有官网链接');

  // 界面里没有按问题类型生成的表单分支。
  assert.equal(threadPane.querySelectorAll('[data-inbox-field]').length, 0);
  assert.equal(threadPane.querySelectorAll('form.dialogue-composer textarea').length, 1);

  // 回车提交：冲突时显示「有新消息，请先看」，不静默重试。
  replyMode = 'conflict';
  doc.getElementById('dialogueReplyInput').value = '是，排除这家竞品';
  await win.submitDialogueReply({ preventDefault() {} });
  assert.ok(threadPane.querySelector('.dialogue-conflict'), '冲突应显示提示横幅');
  assert.ok(threadPane.querySelector('.dialogue-conflict').textContent.includes('有新消息，请先看'));
  assert.ok(threadPane.querySelector('.dialogue-composer-error').textContent.includes('有新消息，请先看'));

  // 正常发送：提示「已收到」，留在原对话，右上角出现「下一条等你」；输入框立刻清空，不能再读回旧字。
  replyMode = 'success';
  doc.getElementById('dialogueReplyInput').value = '是，排除这家竞品';
  await win.submitDialogueReply({ preventDefault() {} });
  assert.ok(doc.getElementById('toastContainer').textContent.includes('已收到'), '应提示 已收到');
  assert.equal(doc.getElementById('dialogueReplyInput').value, '', '发送后输入框应立刻清空，不保留上一条');
  assert.equal(win.dialogueSelectedId, A, '发送后应留在原对话');
  assert.ok(doc.querySelector('.dialogue-row.is-selected[data-dialogue-id="' + A + '"]'));
  assert.equal(doc.getElementById('toastContainer').textContent.includes('已重新打开'), false, '普通发送不说重新打开');
  const nextBtn = threadPane.querySelector('.dialogue-next-btn');
  assert.ok(nextBtn && nextBtn.textContent.includes('下一条等你'), '发送后应出现下一条等你按钮');
  await win.goToNextDialogueAwaiting();
  await tick(20);
  assert.equal(win.dialogueSelectedId, B, '点下一条等你应切到 B');
  assert.equal(threadPane.querySelectorAll('.dialogue-dossier').length, 0, '没有公司资料时不出卷宗栏');
  await win.selectDialogueThread(A);

  // 引用回复：选中消息里一句话就挂到回复框上方（不用再点按钮），可以连着选几段，
  // 发送请求带 quote，发出去的消息显示原话，发出后收起。
  const composer = () => doc.getElementById('dialogueComposer');
  assert.equal(composer().querySelector('.dialogue-composer-quote'), null, '没选字时回复框上方不挂块');
  const quotedMessageId = '11111111-2222-4333-8444-555555555555';
  win.setDialogueQuote({ text: '要不要排除 Northwind？', author: '助手', messageId: quotedMessageId }, { keepFocus: true });
  const quoteBlock = composer().querySelector('.dialogue-composer-quote');
  assert.ok(quoteBlock, '挂上引用后回复框上方应有引用块');
  assert.equal(quoteBlock.querySelector('.dialogue-composer-quote-label').textContent, '引用');
  assert.equal(quoteBlock.querySelector('.dialogue-composer-quote-who').textContent, '助手');
  assert.equal(quoteBlock.querySelector('.dialogue-composer-quote-text').textContent, '要不要排除 Northwind？');
  // 重复挂同一句不重复；再选一段就多一条。
  win.setDialogueQuote({ text: '要不要排除 Northwind？', author: '助手', messageId: quotedMessageId }, { keepFocus: true });
  assert.equal(composer().querySelectorAll('.dialogue-composer-quote').length, 1, '同一句不应重复挂');
  win.setDialogueQuote({ text: '北美的先不用管。', author: '你说', messageId: '22222222-3333-4444-8555-666666666666' }, { keepFocus: true });
  const quoteBlocks = composer().querySelectorAll('.dialogue-composer-quote');
  assert.equal(quoteBlocks.length, 2, '可以同时挂两段引用');
  assert.equal(quoteBlocks[1].querySelector('.dialogue-composer-quote-text').textContent, '北美的先不用管。');
  assert.equal(quoteBlocks[1].querySelector('.dialogue-composer-quote-who').textContent, '你说');
  // 单条「×」只取消那一条（jsdom 不跑内联 onclick，直接调同一函数）。
  win.clearDialogueQuote(0);
  const afterOneCancel = composer().querySelectorAll('.dialogue-composer-quote');
  assert.equal(afterOneCancel.length, 1, '取消一条后还剩一条');
  assert.ok(afterOneCancel[0].textContent.includes('北美的先不用管。'), afterOneCancel[0].textContent);
  win.setDialogueQuote({ text: '要不要排除 Northwind？', author: '助手', messageId: quotedMessageId }, { keepFocus: true });
  doc.getElementById('dialogueReplyInput').value = '排除，它不是我们的客户';
  const quoteBefore = replyBodies.length;
  await win.submitDialogueReply({ preventDefault() {} });
  const quotedBody = replyBodies[quoteBefore] || {};
  assert.deepEqual(quotedBody.quote, [
    { text: '北美的先不用管。', author: '你说', message_id: '22222222-3333-4444-8555-666666666666' },
    { text: '要不要排除 Northwind？', author: '助手', message_id: quotedMessageId },
  ], '多段引用应作为数组发给后端');
  assert.equal(composer().querySelector('.dialogue-composer-quote'), null, '发送后引用块应收起');
  const sentQuotes = threadPane.querySelectorAll('.dialogue-msg--human .dialogue-msg-quote');
  assert.equal(sentQuotes.length, 2, '发出去的消息里应显示两条被引用的原话');
  assert.ok(sentQuotes[0].textContent.includes('北美的先不用管。'), sentQuotes[0].textContent);
  assert.ok(sentQuotes[1].textContent.includes('要不要排除 Northwind？'), sentQuotes[1].textContent);
  win.clearDialogueQuote();

  // 取消引用：挂上再取消，下一条回复的请求里就没有 quote。
  win.setDialogueQuote({ text: '请再确认一下。', author: '助手' }, { keepFocus: true });
  assert.ok(composer().querySelector('.dialogue-composer-quote'), '应能再次挂上引用');
  assert.ok(composer().querySelector('.dialogue-composer-quote-close'), '引用块应有取消按钮');
  win.clearDialogueQuote();
  assert.equal(composer().querySelector('.dialogue-composer-quote'), null, '取消后引用块应消失');
  doc.getElementById('dialogueReplyInput').value = '确认过了';
  const plainBefore = replyBodies.length;
  await win.submitDialogueReply({ preventDefault() {} });
  assert.equal(replyBodies[plainBefore].quote, undefined, '取消后发送的请求不带 quote');

  // 引用跟着草稿保存：切走再切回来，引用还在；别的对话不显示这条的引用。
  win.setDialogueQuote({ text: 'Northwind 是不是已经排除了？', author: '助手' }, { keepFocus: true });
  await win.selectDialogueThread(B);
  assert.equal(composer().querySelector('.dialogue-composer-quote'), null, '另一条对话不该显示这条的引用');
  await win.selectDialogueThread(A);
  assert.ok(composer().querySelector('.dialogue-composer-quote'), '切回来草稿里的引用应还在');
  assert.ok(composer().querySelector('.dialogue-composer-quote').textContent.includes('Northwind'));
  win.clearDialogueQuote();

  // 长摘录在 emoji 处截断：不能留下半个代理字符（后端存不进去，整条回复会失败）。
  const emojiQuote = 'a'.repeat(499) + '😀' + 'b'.repeat(10);
  win.setDialogueQuote({ text: emojiQuote, author: '助手' }, { keepFocus: true });
  const clippedText = win.dialogueQuotes[0].text;
  assert.ok(Array.from(clippedText).length <= 500, '截断后不能超过 500 个字符');
  assert.ok(!/[\uD800-\uDFFF]/.test(clippedText.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')),
    '截断后不能留下孤立的代理字符');
  assert.ok(clippedText.startsWith('a'.repeat(499)), clippedText.slice(-6));
  win.clearDialogueQuote();

  // 最多 8 段：挂满后再选第 9 段不加进去，并给出提示。
  for (let i = 0; i < 8; i += 1) win.setDialogueQuote({ text: '第 ' + i + ' 段', author: '助手' }, { keepFocus: true });
  assert.equal(composer().querySelectorAll('.dialogue-composer-quote').length, 8, '应能挂满 8 段');
  win.setDialogueQuote({ text: '第 9 段', author: '助手' }, { keepFocus: true });
  assert.equal(composer().querySelectorAll('.dialogue-composer-quote').length, 8, '挂满后第 9 段不再加入');
  const toasts = Array.from(doc.querySelectorAll('.toast')).map((node) => node.textContent).join(' | ');
  assert.ok(toasts.includes('最多引用 8 段'), '挂满后应提示最多 8 段，实际：' + toasts);
  win.clearDialogueQuote();

  doc.getElementById('dialogueReplyInput').value = '';
  win.dialogueDraftChanged('');

  // 归档的对话：这一句走 /resume，发出去提示已重新打开，而不是另开一条。
  await win.selectDialogueThread(D);
  doc.getElementById('dialogueReplyInput').value = '那就现在单独给她推一封';
  const resumeBefore = resumePosts;
  const replyBefore = replyPosts;
  await win.submitDialogueReply({ preventDefault() {} });
  assert.equal(resumePosts, resumeBefore + 1, '归档对话的发送应走 /resume');
  assert.equal(replyPosts, replyBefore, '归档对话不应再走 /reply');
  assert.ok(doc.getElementById('toastContainer').textContent.includes('已重新打开'), '应提示 已重新打开');
  assert.equal(doc.getElementById('dialogueReplyInput').value, '', '归档对话发出去后输入框也应清空');

  // 「和 sela 说」发出去后输入框也清空，旧字不能落进随后打开的那条对话。
  await win.selectDialogueThread(A);
  win.startDialogueNote();
  const noteInput = doc.getElementById('dialogueReplyInput');
  noteInput.value = '记一句：今天和 Carlos 通了电话';
  noteInput.dispatchEvent(new win.Event('input'));
  await win.submitDialogueReply({ preventDefault() {} });
  assert.equal(doc.getElementById('dialogueReplyInput').value, '', '「和 sela 说」发出去后输入框应清空');
  await win.selectDialogueThread(A);
  assert.equal(doc.getElementById('dialogueReplyInput').value, '', '旧字不应留在旁边的对话草稿里');

  // 键盘 J/K 在列表内切换（顺序：等你 B → 处理中 A、C、D）。
  await win.selectDialogueThread(B);
  win.dialogueKeydown({ key: 'j', target: doc.body, preventDefault() {}, defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false });
  await tick(5);
  assert.equal(win.dialogueSelectedId, A, 'J 应下移到后一条');
  win.dialogueKeydown({ key: 'k', target: doc.body, preventDefault() {}, defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false });
  await tick(5);
  assert.equal(win.dialogueSelectedId, B, 'K 应上移到前一条');

  // 归档不弹确认：留在原对话显示已归档，toast 给「撤销」；撤销走 /unarchive 放回「等你」。
  await win.selectDialogueThread(B);
  doc.getElementById('dialogueReplyInput').value = '这条先这样';
  await win.closeDialogueThread();
  assert.equal(closePosts >= 1, true, '归档应走 /close');
  assert.equal(doc.getElementById('appDialogModal').classList.contains('show'), false, '归档不再弹确认框');
  assert.equal(win.dialogueSelectedId, B, '归档后留在原对话');
  assert.ok(threadPane.querySelector('.dialogue-closed-note'), '归档后应显示已归档');
  assert.equal(win.dialogueThread.status, 'closed');
  const undoBtn = doc.getElementById('toastContainer').querySelector('.toast-action, button');
  assert.ok(doc.getElementById('toastContainer').textContent.includes('已归档'), '应提示已归档');
  assert.ok(undoBtn, '归档提示应带撤销按钮');
  assert.ok(undoBtn.textContent.includes('撤销'), '按钮应为撤销');
  undoBtn.click();
  await tick(30);
  const restored = summaries.find((item) => item.id === B);
  assert.equal(restored.status, 'open', '撤销后放回未归档');
  assert.equal(restored.awaiting, 'human', '撤销后回到等你');
  assert.ok(doc.getElementById('toastContainer').textContent.includes('已恢复'), '应提示已恢复');

  // 草稿：没发出去的字切换对话再回来还在。
  await win.selectDialogueThread(A);
  const draftInput = doc.getElementById('dialogueReplyInput');
  draftInput.value = '先写一半';
  draftInput.dispatchEvent(new win.Event('input'));
  await win.selectDialogueThread(C);
  assert.equal(doc.getElementById('dialogueReplyInput').value, '', '切到别的对话不显示上一条草稿');
  await win.selectDialogueThread(A);
  assert.equal(doc.getElementById('dialogueReplyInput').value, '先写一半', '切回来草稿还在');
  // 草稿不跟着发送走：清空后不留。
  await win.selectDialogueThread(B);
  assert.equal(doc.getElementById('dialogueReplyInput').value, '', '没有草稿的对话输入框为空');

  // 搜索：能搜到已归档的对话；搜索中已归档分组展开，不显示「已归档」条数。
  // 先把 Delta 放回归档状态（上面测过归档对话重新打开）。
  Object.assign(summaries.find((item) => item.id === D), { status: 'closed', awaiting: 'none', closed_by: 'human', closed_summary: '用户关闭' });
  Object.assign(threads[D], { status: 'closed', awaiting: 'none', closed_by: 'human', closed_summary: '用户关闭' });
  win.dialogueSearchQuery = 'Delta';
  await win.loadDialogue();
  assert.ok(doc.getElementById('dialogueList').textContent.includes('Delta 已完成'), '搜索应能找回已归档对话');
  assert.equal(doc.querySelector('#dialogueList [data-group="done"]').dataset.open, 'true', '搜索时已归档应展开');
  assert.equal(doc.getElementById('dialogueList').querySelector('[data-group="done"] > .dialogue-group-label .tnum'), null, '已归档分组不显示条数');
  // 搜不到时给出明确空态和「看全部对话」。
  win.dialogueSearchQuery = '完全不存在的词';
  await win.loadDialogue();
  assert.ok(doc.getElementById('dialogueList').textContent.includes('没有匹配的对话'), doc.getElementById('dialogueList').textContent);
  assert.ok(doc.getElementById('dialogueList').textContent.includes('看全部对话'), '空态应能清空搜索');
  win.dialogueSearchQuery = '';
  win.dialogueFilter = 'all';
  await win.loadDialogue();

  // 筛选按钮：只看「等你」时不显示处理中和已归档。
  win.dialogueSetFilter('awaiting');
  assert.ok(doc.getElementById('dialogueList').textContent.includes('Beta 联系方式'));
  assert.equal(doc.getElementById('dialogueList').textContent.includes('Gamma 进度'), false, '只看等你不显示处理中');
  assert.equal(doc.getElementById('dialogueList').textContent.includes('Delta 已完成'), false, '只看等你不显示已归档');
  win.dialogueSetFilter('done');
  assert.ok(doc.getElementById('dialogueList').textContent.includes('Delta 已完成'), '只看已归档');
  assert.equal(doc.getElementById('dialogueList').textContent.includes('Beta 联系方式'), false);
  win.dialogueSetFilter('all');

  // 未读：已有基线后另一条回话（revision 变化），行上留未读记号，选中后消失。
  await win.selectDialogueThread(A);
  const betaSummary = summaries.find((item) => item.id === B);
  betaSummary.revision = 9;
  betaSummary.updated_at = now();
  betaSummary.last_message_preview = { role: 'sela', text: '补充一句新的回话', created_at: now() };
  await win.loadDialogue();
  const betaRow = () => doc.querySelector('#dialogueList .dialogue-row[data-dialogue-id="' + B + '"]');
  assert.ok(betaRow().classList.contains('is-unread'), '新回话的行应标未读');
  assert.ok(betaRow().querySelector('.sr-only') && betaRow().textContent.includes('未读'), '未读应给读屏文字');
  await win.selectDialogueThread(B);
  assert.equal(betaRow().classList.contains('is-unread'), false, '打开后未读记号消失');

  // 加载更多：有 next_cursor 时显示按钮，点后追加且不重复。
  listNextCursor = 'cursor-2';
  win.dialogueNextCursor = 'cursor-2';
  const extraId = 'ffffffff-6666-4666-8666-666666666666';
  const originalSummariesLength = summaries.length;
  summaries.push({ id: extraId, subject: 'prospect:omega', title: 'Omega 新线索', status: 'open', awaiting: 'human',
    revision: 1, opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    last_message_preview: { role: 'sela', text: '还有一条', created_at: now() } });
  // 第一次列表请求返回前 N 条，否则会直接带上 Omega；用列表模式模拟下一页。
  const pagingFetch = win.fetch;
  let firstPageOnly = true;
  win.fetch = async (url, options) => {
    const target = String(url);
    if (target.indexOf('/api/inbox/threads?status=all&limit=200') === 0 && !/[?&]cursor=/.test(target) && firstPageOnly) {
      const body = await (await pagingFetch(url, options)).json();
      body.threads = body.threads.filter((item) => item.id !== extraId);
      body.next_cursor = 'cursor-2';
      return jsonResponse(body);
    }
    if (target.indexOf('cursor=cursor-2') !== -1) {
      const body = await (await pagingFetch(url, options)).json();
      const onlyExtra = body.threads.filter((item) => item.id === extraId);
      return jsonResponse(Object.assign({}, body, { threads: onlyExtra, next_cursor: null }));
    }
    return pagingFetch(url, options);
  };
  await win.loadDialogue();
  assert.equal(doc.getElementById('dialogueListMore').hidden, false, '有下一页时应显示加载更多');
  assert.equal(doc.getElementById('dialogueList').textContent.includes('Omega 新线索'), false);
  await win.loadMoreDialogue();
  assert.ok(doc.getElementById('dialogueList').textContent.includes('Omega 新线索'), '加载更多应追加下一页');
  assert.equal(doc.getElementById('dialogueListMore').hidden, true, '没有下一页时隐藏加载更多');
  win.fetch = pagingFetch;
  summaries.length = originalSummariesLength;
  listNextCursor = null;
  win.dialogueNextCursor = null;
  await win.loadDialogue();

  // 空列表显示明确空状态。
  listMode = 'empty';
  win.dialogueSelectedId = null;
  win.dialogueThread = null;
  await win.loadDialogue();
  assert.ok(doc.getElementById('dialogueList').textContent.includes('现在没有对话'), doc.getElementById('dialogueList').textContent);
  assert.ok(doc.getElementById('dialogueList').querySelector('[data-state="empty"]'));
  assert.ok(doc.getElementById('dialogueThreadPane').querySelector('[data-state="empty"]'));

  // 加载失败显示失败原因并给出重试，绝不显示成「没有数据」。
  listMode = 'error';
  win.dialogueListError = null;
  win.dialogueThreads = [];
  await win.loadDialogue();
  const failed = doc.getElementById('dialogueList');
  assert.ok(failed.querySelector('[data-state="error"]'), failed.textContent);
  assert.ok(failed.textContent.includes('失败'), failed.textContent);
  assert.ok(!failed.textContent.includes('现在没有对话'), failed.textContent);
  assert.ok(failed.querySelector('button'), '应提供重试按钮');

  // Inbox 页签：两个页签同属一个 Inbox，导航始终高亮 Inbox。
  win.switchPage('dialogue');
  await tick(50);
  // The dialogue is the Inbox: with nothing under "other items" there is no tab strip at all.
  win.setInboxOtherCount(0);
  assert.equal(doc.getElementById('inboxTabs').hidden, true);
  win.setInboxOtherCount(2);
  assert.equal(doc.getElementById('inboxTabs').hidden, false);
  assert.ok(doc.getElementById('inboxTabDialogue').classList.contains('active'));
  assert.ok(doc.querySelector('.nav-item[data-page="inbox"]').classList.contains('active'), '对话页时导航应高亮 Inbox');
  win.openInboxRoom();
  await tick(50);
  assert.ok(doc.getElementById('inboxTabDialogue').classList.contains('active'), '入口始终打开对话');
  win.switchPage('inbox');
  await tick(50);
  assert.ok(doc.getElementById('inboxTabOther').classList.contains('active'));
  win.syncInboxTabs('customers');
  assert.equal(doc.getElementById('inboxTabs').hidden, true);

  // 客户固定对话（customer:<id>）同样可以归档：右上角有「归档」按钮。
  const E = 'eeeeeeee-5555-4555-8555-555555555555';
  const customerThread = { id: E, subject: 'customer:123', title: 'Customer AI Repro', status: 'open', awaiting: 'human',
    revision: 2, opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    messages: [{ id: 'm7', thread_id: E, seq: 1, role: 'human', text: '这个客户最近怎么样',
      suggested_replies: [], refs: [], hints: null, attachments: [], created_at: now() }] };
  threads[E] = customerThread;
  const originalFetch = win.fetch;
  win.fetch = async (url, options) => {
    const target = String(url);
    if (target.indexOf('/api/inbox/customer-threads/') === 0) return jsonResponse({ suggestions: [], memories: [] });
    if (target.indexOf('/api/inbox/threads/' + E) === 0) return jsonResponse({ success: true, thread: customerThread });
    return originalFetch(url, options);
  };
  await win.selectDialogueThread(E, { keepList: true });
  const customerPane = doc.getElementById('dialogueThreadPane');
  assert.ok(customerPane.querySelector('.dialogue-thread-tools .dialogue-close-btn[onclick="closeDialogueThread()"]'),
    '客户固定对话也应提供「归档」按钮');
  assert.ok(customerPane.querySelector('.dialogue-thread-tools .dialogue-close-btn').closest('.dialogue-thread-tools').textContent.includes('归档'),
    customerPane.querySelector('.dialogue-thread-tools').textContent);

  // 联系人和客户资料卡片：字段可改，按钮是保存到客户档案；不用点开就能看懂是谁、怎么联系。
  const recordCards = win.renderDialogueSuggestionsHtml([
    { id: 'sg-contact', type: 'contact', status: 'pending', source_message_id: 'm7',
      payload: { name: 'Ana Rojas', title: '采购经理', email: 'ana@contoso.example', note: '官网团队页找到' } },
    { id: 'sg-profile', type: 'profile', status: 'pending', source_message_id: 'm7',
      payload: { company: 'Contoso', industry: '卫浴分销', profile: '洛杉矶的浴室柜分销商' } }]);
  const cardHost = doc.createElement('div');
  cardHost.innerHTML = recordCards;
  const contactCard = cardHost.querySelector('[data-suggestion-id="sg-contact"]');
  assert.ok(contactCard, '联系人卡片应渲染');
  assert.ok(contactCard.textContent.includes('新联系人'), contactCard.textContent);
  assert.equal(contactCard.querySelector('[data-record-name="sg-contact"]').value, 'Ana Rojas');
  assert.equal(contactCard.querySelector('[data-record-email="sg-contact"]').value, 'ana@contoso.example');
  assert.ok(contactCard.textContent.includes('官网团队页找到'), '卡片应写清信息怎么来的');
  assert.ok(contactCard.querySelector('.btn-primary').textContent.includes('保存联系人'));
  const profileCard = cardHost.querySelector('[data-suggestion-id="sg-profile"]');
  assert.ok(profileCard, '客户资料卡片应渲染');
  assert.ok(profileCard.textContent.includes('客户资料'));
  assert.equal(profileCard.querySelector('[data-record-industry="sg-profile"]').value, '卫浴分销');
  assert.equal(profileCard.querySelector('[data-record-profile="sg-profile"]').value, '洛杉矶的浴室柜分销商');

  // 待办建议：新建显示「创建待办」；带 task_id 的是改期已有待办，显示「调整待办」并带回 task_id。
  const taskCards = win.renderDialogueSuggestionsHtml([
    { id: 'sg-task-new', type: 'task', status: 'pending', source_message_id: 'm7',
      payload: { title: '确认样品规格', due_date: '2026-12-02' } },
    { id: 'sg-task-move', type: 'task', status: 'pending', source_message_id: 'm7',
      payload: { title: '年后查 DHL 取件', due_date: '2027-01-04', task_id: 3671 } }]);
  const taskHost = doc.createElement('div');
  taskHost.innerHTML = taskCards;
  const newTask = taskHost.querySelector('[data-suggestion-id="sg-task-new"]');
  const moveTask = taskHost.querySelector('[data-suggestion-id="sg-task-move"]');
  assert.ok(newTask && moveTask, taskCards);
  assert.ok(newTask.textContent.includes('创建待办'), newTask.textContent);
  assert.equal(newTask.querySelector('.btn-primary').textContent, '创建待办');
  assert.equal(newTask.querySelector('[data-task-id]'), null, '新建待办不带 task_id');
  assert.ok(moveTask.textContent.includes('调整待办'), moveTask.textContent);
  assert.equal(moveTask.querySelector('.btn-primary').textContent, '保存改期');
  assert.equal(moveTask.querySelector('[data-task-id="sg-task-move"]').value, '3671');

  // 处理过的卡片留在原处：灰掉只读，写的是当初确认时保存的那一份；已忽略的标记出来。
  const doneCards = win.renderDialogueSuggestionsHtml([
    { id: 'sg-done-task', type: 'task', status: 'confirmed', source_message_id: 'm7',
      confirmed_at: now(), payload: { title: '确认样品规格并回复客户', due_date: '2027-01-05' } },
    { id: 'sg-done-memory', type: 'memory', status: 'confirmed', source_message_id: 'm7',
      confirmed_at: now(), payload: { content: '从中国进口 PMMA 板材' } },
    { id: 'sg-ignored', type: 'task', status: 'ignored', source_message_id: 'm7',
      payload: { title: '寄样品目录' } }]);
  const doneHost = doc.createElement('div');
  doneHost.innerHTML = doneCards;
  const doneTask = doneHost.querySelector('[data-suggestion-id="sg-done-task"]');
  const doneMemory = doneHost.querySelector('[data-suggestion-id="sg-done-memory"]');
  const ignored = doneHost.querySelector('[data-suggestion-id="sg-ignored"]');
  assert.ok(doneTask && doneMemory && ignored, doneCards);
  assert.ok(doneTask.classList.contains('dialogue-suggest-card--done'));
  assert.equal(doneTask.getAttribute('data-suggestion-status'), 'confirmed');
  assert.equal(doneTask.querySelectorAll('button,input,textarea').length, 0, '已确认的卡片必须是只读的');
  assert.ok(doneTask.textContent.includes('确认样品规格并回复客户'), doneTask.textContent);
  assert.ok(doneTask.textContent.includes('2027-01-05'), doneTask.textContent);
  assert.ok(doneTask.textContent.includes('已保存'), doneTask.textContent);
  assert.ok(doneMemory.textContent.includes('从中国进口 PMMA 板材'), doneMemory.textContent);
  assert.ok(ignored.classList.contains('is-ignored'));
  assert.ok(ignored.textContent.includes('已忽略'), ignored.textContent);
  assert.ok(doneHost.querySelectorAll('.dialogue-suggest-group--memory').length === 0, '已处理的记忆不再进勾选组');

  // 待办建议卡：新建卡只有主操作；改期卡带隐藏 task_id，并给一个不抢主按钮的「另建一条」。
  const suggestionState = [
    { id: 'sg-resched', type: 'task', status: 'pending', source_message_id: 'm7',
      payload: { title: '重新确认样品规格', due_date: '2027-01-08', task_id: 42, reason: '客户推迟' } },
    { id: 'sg-new-task', type: 'task', status: 'pending', source_message_id: 'm7',
      payload: { title: '寄样品目录', due_date: '2027-01-09' } },
  ];
  let suggestionMode = 'ok'; // 'ok' | 'stale409' | 'task404' | 'fail500'
  let suggestionFetches = 0;
  const suggestionDecisionBodies = [];
  const suggestionFetch = async (url, options) => {
    const target = String(url);
    const method = String((options && options.method) || 'GET').toUpperCase();
    const decisionMatch = new RegExp('^/api/inbox/customer-threads/' + E + '/suggestions/([^/]+)/decision$').exec(target);
    if (method === 'POST' && decisionMatch) {
      const sid = decodeURIComponent(decisionMatch[1]);
      let body = {};
      try { body = JSON.parse((options && options.body) || '{}'); } catch (error) { body = {}; }
      suggestionDecisionBodies.push({ suggestionId: sid, body });
      if (suggestionMode === 'stale409') {
        for (let i = 0; i < suggestionState.length; i += 1) {
          if (suggestionState[i].id !== sid) continue;
          suggestionState[i] = Object.assign({}, suggestionState[i], {
            status: 'confirmed', confirmed_at: now(),
            confirmed_payload: Object.assign({}, suggestionState[i].payload) });
        }
        return errorResponse({ error: { code: 'suggestion_already_consumed', message: '建议已经被处理' } }, 409);
      }
      if (suggestionMode === 'task404') {
        return errorResponse({ error: '待办不存在或已经完成' }, 404);
      }
      if (suggestionMode === 'fail500') {
        return errorResponse({ error: { code: 'internal_error', message: '服务暂时不可用' } }, 500);
      }
      const source = suggestionState.find((item) => item.id === sid);
      const confirmedPayload = Object.assign({}, source ? source.payload : {}, body.payload || {});
      for (let i = 0; i < suggestionState.length; i += 1) {
        if (suggestionState[i].id !== sid) continue;
        suggestionState[i] = Object.assign({}, suggestionState[i], {
          status: 'confirmed', confirmed_at: now(), confirmed_payload: confirmedPayload });
      }
      return jsonResponse({ success: true, suggestion: suggestionState.find((item) => item.id === sid),
        result: {}, undo_token: 'undo-suggestion-1' });
    }
    if (target.indexOf('/api/inbox/customer-threads/') === 0) {
      if (/\/suggestions$/.test(target)) {
        suggestionFetches += 1;
        return jsonResponse({ suggestions: suggestionState.slice(), memories: [] });
      }
      if (/\/memories$/.test(target)) return jsonResponse({ memories: [] });
      if (/\/drafts$/.test(target)) return jsonResponse({ drafts: [] });
      return jsonResponse({ suggestions: suggestionState.slice(), memories: [] });
    }
    if (target.indexOf('/api/inbox/threads/' + E) === 0) return jsonResponse({ success: true, thread: customerThread });
    return originalFetch(url, options);
  };
  win.fetch = suggestionFetch;
  const originalAgenda = win.deskAgenda;
  const agendaStub = { refreshes: 0, refresh() { this.refreshes += 1; } };
  win.deskAgenda = agendaStub;
  await win.selectDialogueThread(E, { keepList: true });
  const suggestionPane = () => doc.getElementById('dialogueThreadPane');
  const reschedCard = suggestionPane().querySelector('[data-suggestion-id="sg-resched"]');
  assert.ok(reschedCard, '改期建议卡应渲染');
  assert.ok(reschedCard.textContent.includes('调整待办'), reschedCard.textContent);
  assert.equal(reschedCard.querySelector('.btn-primary').textContent, '保存改期');
  assert.equal(reschedCard.querySelector('[data-task-id="sg-resched"]').value, '42');
  const createNewButton = reschedCard.querySelector('[data-task-create-new="sg-resched"]');
  assert.ok(createNewButton, '改期卡应提供「另建一条」次要操作');
  assert.equal(createNewButton.textContent, '另建一条');
  assert.equal(createNewButton.getAttribute('title'), '保留原待办，另建一条待办');
  assert.ok(createNewButton.classList.contains('dialogue-link-btn') && !createNewButton.classList.contains('btn-primary'),
    '另建一条用次要链接样式，不抢主按钮');
  assert.ok(createNewButton.getAttribute('onclick').includes("confirmDialogueSuggestion('sg-resched', 'task', true)"),
    createNewButton.getAttribute('onclick'));
  const freshTaskCard = suggestionPane().querySelector('[data-suggestion-id="sg-new-task"]');
  assert.ok(freshTaskCard, '新建建议卡应渲染');
  assert.ok(freshTaskCard.textContent.includes('创建待办'), freshTaskCard.textContent);
  assert.equal(freshTaskCard.querySelector('.btn-primary').textContent, '创建待办');
  assert.equal(freshTaskCard.querySelector('[data-task-id]'), null, '新建卡没有隐藏 task_id');
  assert.equal(freshTaskCard.querySelector('[data-task-create-new]'), null, '新建卡不显示另建一条');

  // payload 语义：普通确认带隐藏 task_id 走改期；另建一条显式传 task_id:null 覆盖原建议；
  // 新建卡不带 task_id 字段。
  reschedCard.querySelector('[data-task-title="sg-resched"]').value = '改期后确认规格';
  reschedCard.querySelector('[data-task-date="sg-resched"]').value = '2027-01-12';
  assert.equal(win.dialogueSuggestionPayload('sg-resched', 'task').task_id, '42');
  const createNewPayload = win.dialogueSuggestionPayload('sg-resched', 'task', true);
  assert.equal(createNewPayload.title, '改期后确认规格');
  assert.equal(createNewPayload.due_date, '2027-01-12');
  assert.ok(Object.prototype.hasOwnProperty.call(createNewPayload, 'task_id') && createNewPayload.task_id === null,
    '另建一条应显式回传 task_id:null');
  freshTaskCard.querySelector('[data-task-title="sg-new-task"]').value = '寄目录';
  const freshTaskPayload = win.dialogueSuggestionPayload('sg-new-task', 'task');
  assert.equal(Object.prototype.hasOwnProperty.call(freshTaskPayload, 'task_id'), false, '新建卡请求不带 task_id');

  // 点「另建一条」：确认同一个建议，但 payload.task_id 为 null；处理后卡片按 confirmed_payload 显示为「创建待办」。
  win.fetch = suggestionFetch;
  suggestionMode = 'ok';
  await win.confirmDialogueSuggestion('sg-resched', 'task', true);
  assert.equal(suggestionDecisionBodies.length, 1);
  assert.equal(suggestionDecisionBodies[0].body.action, 'confirm');
  assert.equal(suggestionDecisionBodies[0].body.payload.task_id, null, '另建一条请求里 task_id 为 null');
  assert.equal(suggestionDecisionBodies[0].body.payload.title, '改期后确认规格');
  assert.equal(suggestionDecisionBodies[0].body.payload.due_date, '2027-01-12');
  assert.ok(String(suggestionDecisionBodies[0].body.idempotency_key).startsWith('customer-ai:sg-resched:confirm:'),
    '幂等键仍按建议和 payload 生成');
  assert.ok(agendaStub.refreshes >= 1, '确认后应失效今日日程缓存');
  const doneResched = suggestionPane().querySelector('[data-suggestion-id="sg-resched"]');
  assert.ok(doneResched && doneResched.classList.contains('dialogue-suggest-card--done'), '处理后应变成只读卡片');
  assert.ok(doneResched.textContent.includes('创建待办'), '另建后的卡片显示为创建待办：' + doneResched.textContent);
  assert.ok(doneResched.textContent.includes('改期后确认规格'), doneResched.textContent);
  assert.equal(doneResched.querySelectorAll('button,input,textarea').length, 0);

  // 撤销成功后除了重读对话，也失效今日日程缓存。
  const savedToast = Array.from(doc.querySelectorAll('#toastContainer .toast'))
    .find((toast) => toast.textContent.includes('已保存，可撤销'));
  assert.ok(savedToast && savedToast.querySelector('.toast-action'), '确认成功提示应带撤销按钮');
  const undoAction = savedToast.querySelector('.toast-action');
  const fetchesBeforeUndo = suggestionFetches;
  const refreshesBeforeUndo = agendaStub.refreshes;
  undoAction.click();
  await tick(40);
  assert.ok(suggestionFetches > fetchesBeforeUndo, '撤销后应重读对话');
  assert.ok(agendaStub.refreshes > refreshesBeforeUndo, '撤销后应失效今日日程缓存');
  assert.ok(doc.getElementById('toastContainer').textContent.includes('已撤销'));

  // 过期建议（409 suggestion_already_consumed）：提示原因并重读，让卡片更新为已处理。
  suggestionMode = 'stale409';
  const fetchesBefore409 = suggestionFetches;
  await win.confirmDialogueSuggestion('sg-new-task', 'task');
  assert.ok(doc.getElementById('toastContainer').textContent.includes('建议已经被处理'), '应提示服务端给的过期原因');
  assert.ok(suggestionFetches > fetchesBefore409, '409 过期后应重读服务端状态');
  const staleCard = suggestionPane().querySelector('[data-suggestion-id="sg-new-task"]');
  assert.ok(staleCard && staleCard.classList.contains('dialogue-suggest-card--done'), '已处理的建议卡应更新为只读');

  // 目标待办已完成/不存在（404）：提示原因、重读，按钮恢复为可点且文案不变。
  suggestionState.push({ id: 'sg-task-404', type: 'task', status: 'pending', source_message_id: 'm7',
    payload: { title: '跟进旧待办', due_date: '2027-01-10', task_id: 99 } });
  await win.selectDialogueThread(E, { keepList: true });
  suggestionMode = 'task404';
  const fetchesBefore404 = suggestionFetches;
  await win.confirmDialogueSuggestion('sg-task-404', 'task');
  assert.ok(doc.getElementById('toastContainer').textContent.includes('待办不存在或已经完成'));
  assert.ok(suggestionFetches > fetchesBefore404, '404 后应重读服务端状态');
  const missingTaskCard = suggestionPane().querySelector('[data-suggestion-id="sg-task-404"]');
  assert.ok(missingTaskCard, '仍是待处理的卡片应保留');
  assert.equal(missingTaskCard.querySelector('.btn-primary').disabled, false, '重读后主按钮恢复可用');
  assert.equal(missingTaskCard.querySelector('.btn-primary').textContent, '保存改期');
  assert.equal(missingTaskCard.querySelector('[data-task-create-new]').disabled, false, '重读后次要按钮恢复可用');

  // 普通失败（500）：内容保留，主/次按钮都恢复原文案和可点状态。
  suggestionMode = 'fail500';
  await win.confirmDialogueSuggestion('sg-task-404', 'task', true);
  assert.ok(doc.getElementById('toastContainer').textContent.includes('服务暂时不可用'));
  const failedCard = suggestionPane().querySelector('[data-suggestion-id="sg-task-404"]');
  assert.equal(failedCard.querySelector('.btn-primary').disabled, false);
  assert.equal(failedCard.querySelector('.btn-primary').textContent, '保存改期');
  assert.equal(failedCard.querySelector('[data-task-create-new]').disabled, false);
  assert.equal(failedCard.querySelector('[data-task-create-new]').textContent, '另建一条');

  // 忽略失败同样是过期 409：提示原因并重读，让卡片更新为只读。
  suggestionMode = 'stale409';
  const fetchesBeforeIgnore = suggestionFetches;
  await win.ignoreDialogueSuggestion('sg-task-404');
  assert.ok(doc.getElementById('toastContainer').textContent.includes('建议已经被处理'));
  assert.ok(suggestionFetches > fetchesBeforeIgnore, '忽略遇到过期 409 后也应重读服务端状态');
  const ignoredStaleCard = suggestionPane().querySelector('[data-suggestion-id="sg-task-404"]');
  assert.ok(ignoredStaleCard && ignoredStaleCard.classList.contains('dialogue-suggest-card--done'), '过期忽略后卡片更新为只读');
  if (originalAgenda === undefined) delete win.deskAgenda;
  else win.deskAgenda = originalAgenda;
  win.fetch = originalFetch;

  // 错误体是 {"error": {"code","message"}} 时提示里要出现那句话，不能是 [object Object]。
  assert.equal(win.apiErrorText({ error: { code: 'suggestion_already_consumed', message: '建议已经被处理' } }),
    '建议已经被处理');
  assert.equal(win.apiErrorText({ error: '邮箱已属于客户' }), '邮箱已属于客户');
  assert.equal(win.apiErrorText({}, 'HTTP 500'), 'HTTP 500');
  win.fetch = originalFetch;
  listMode = 'ok';
  await win.loadDialogue();

  // 对话内编辑 / 回退 / 重试：只有本人对话、未归档、等自己回复时才出现操作。
  // 操作按钮只露图标：可读名称放在 aria-label / data-tip，按钮里没有可见文字。
  const actionLabels = (node) => Array.from(node.querySelectorAll('button.dialogue-msg-action'))
    .map((button) => button.getAttribute('aria-label'));
  const paneMessages = () => Array.from(doc.getElementById('dialogueThreadPane')
    .querySelectorAll('.dialogue-msg:not(.dialogue-msg--writing)'));
  assert.equal(win.dialogueSelectedId, E, '前一段停在客户固定对话');

  // 客户固定对话不显示编辑/回退/重试。
  await win.selectDialogueThread(E, { keepList: true });
  assert.equal(doc.getElementById('dialogueThreadPane').querySelectorAll('button.dialogue-msg-action').length, 0,
    '客户对话不能编辑或回退');

  // 等助手处理中（C）和已归档（D）也不显示操作。
  await win.selectDialogueThread(C, { keepList: true });
  assert.equal(doc.getElementById('dialogueThreadPane').querySelectorAll('button.dialogue-msg-action').length, 0,
    '等助手处理时不能改');
  await win.selectDialogueThread(D, { keepList: true });
  assert.equal(doc.getElementById('dialogueThreadPane').querySelectorAll('button.dialogue-msg-action').length, 0,
    '已归档对话不能改');

  // B 有三条：sela / human / sela，正等自己回复。第一条 sela 不给操作，human 给编辑+回退，最后 sela 给重试+回退。
  await win.selectDialogueThread(B, { keepList: true });
  const threadPaneActions = doc.getElementById('dialogueThreadPane');
  let bMsgs = paneMessages();
  assert.equal(bMsgs.length, 3);
  assert.equal(win.dialogueThread.awaiting, 'human');
  assert.deepEqual(actionLabels(bMsgs[0]), [], '第一条 sela 没有可执行操作');
  assert.deepEqual(actionLabels(bMsgs[1]), ['编辑消息', '回退到这条']);
  assert.deepEqual(actionLabels(bMsgs[2]), ['重试回复', '回退到这条']);
  const humanActions = bMsgs[1].querySelectorAll('button.dialogue-msg-action');
  assert.equal(humanActions[0].textContent.trim(), '', '操作按钮只用图标，不显示文字');
  assert.ok(humanActions[0].querySelector('.ui-icon-edit'), '编辑用铅笔图标');
  assert.ok(humanActions[1].querySelector('.ui-icon-undo'), '回退用弯箭头图标');
  assert.equal(humanActions[0].getAttribute('data-tip'), '编辑消息', '悬停提示简短说明用途');
  const selaActions = bMsgs[2].querySelectorAll('button.dialogue-msg-action');
  assert.ok(selaActions[0].querySelector('.ui-icon-refresh'), '重试用循环箭头图标');
  assert.ok(selaActions[1].querySelector('.ui-icon-undo'), '回退用弯箭头图标');
  assert.equal(rewriteCalls.length, 0);

  // 编辑：内联输入框带原话和「后面会撤回」提示，其他消息的操作先藏起来；Escape 取消。
  win.startDialogueEdit('m4');
  assert.ok(doc.getElementById('dialogueEditInput'), '打开编辑时应出现输入框');
  assert.equal(doc.getElementById('dialogueEditInput').value, '稍后补');
  assert.ok(threadPaneActions.querySelector('.dialogue-edit-hint').textContent.includes('后面的 1 条消息会撤回'),
    threadPaneActions.querySelector('.dialogue-edit-hint').textContent);
  assert.equal(threadPaneActions.querySelectorAll('button.dialogue-msg-action').length, 0, '编辑中不显示其他操作');
  const escEvent = { key: 'Escape', isComposing: false, keyCode: 27, preventDefault() {}, stopPropagation() {} };
  assert.equal(win.dialogueEditKeydown(escEvent), false);
  assert.equal(doc.getElementById('dialogueEditInput'), null, 'Escape 应关闭编辑框');
  assert.equal(actionLabels(paneMessages()[1]).length, 2, '取消后操作按钮回来');

  // 空消息不发请求，就地显示错误。
  win.startDialogueEdit('m4');
  const editInput = doc.getElementById('dialogueEditInput');
  editInput.value = '   ';
  win.dialogueEditInputChanged(editInput.value);
  await win.saveDialogueEdit();
  assert.equal(rewriteCalls.length, 0, '空消息不应发请求');
  assert.ok(threadPaneActions.querySelector('.dialogue-edit-error').textContent.includes('消息不能为空'));

  // 保存：POST /edit 带 seen_revision 和幂等键，更新文本、撤回后面的 sela 回复，提示已保存。
  const editInputAgain = doc.getElementById('dialogueEditInput');
  editInputAgain.value = '邮箱已确认：info@beta.example';
  win.dialogueEditInputChanged(editInputAgain.value);
  await win.saveDialogueEdit();
  assert.equal(rewriteCalls.length, 1);
  const editCall = rewriteCalls[0];
  assert.equal(editCall.action, 'edit');
  assert.equal(editCall.threadId, B);
  assert.equal(editCall.messageId, 'm4');
  assert.equal(editCall.payload.text, '邮箱已确认：info@beta.example');
  assert.equal(editCall.payload.seen_revision, 3);
  assert.ok(editCall.payload.idempotency_key, '编辑请求应带幂等键');
  assert.ok(doc.getElementById('toastContainer').textContent.includes('已保存，助手重新回答'));
  bMsgs = paneMessages();
  assert.equal(bMsgs.length, 2, '编辑后后面的 sela 回复应撤回');
  assert.ok(bMsgs[1].textContent.includes('邮箱已确认：info@beta.example'));
  assert.ok(bMsgs[1].textContent.includes('已编辑'), '编辑过的消息应标已编辑');
  assert.equal(win.dialogueThread.awaiting, 'sela');
  assert.equal(threadPaneActions.querySelectorAll('button.dialogue-msg-action').length, 0, '等助手处理时不能改');

  // 新建 G 测回退：先确认弹层（单条/多条文案），取消不提交；冲突/助手处理中就地提示，成功后撤回并刷新。
  const G = 'gggggggg-7777-4777-8777-777777777777';
  const gMsg = (id, seq, role, text) => ({ id: id, thread_id: G, seq: seq, role: role, text: text,
    suggested_replies: [], refs: [], hints: null, attachments: [], created_at: now() });
  threads[G] = { id: G, subject: 'prospect:eta', title: 'Eta 报价确认', status: 'open', awaiting: 'human',
    revision: 3, opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    messages: [gMsg('g1', 1, 'sela', '报价确认了吗？'), gMsg('g2', 2, 'human', '已确认'),
      gMsg('g3', 3, 'sela', '好的，我记下')] };
  summaries.push({ id: G, subject: 'prospect:eta', title: 'Eta 报价确认', status: 'open', awaiting: 'human',
    revision: 3, opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    last_message_preview: { role: 'sela', text: '好的，我记下', created_at: now() } });
  counts.awaiting_human += 1;
  counts.open += 1;
  await win.selectDialogueThread(G, { keepList: true });
  assert.deepEqual(actionLabels(paneMessages()[1]), ['编辑消息', '回退到这条']);
  assert.deepEqual(actionLabels(paneMessages()[2]), ['重试回复', '回退到这条']);

  win.askDialogueRollback('g3');
  assert.ok(threadPaneActions.querySelector('.dialogue-rollback').textContent.includes('回退会撤回这条消息'));
  win.cancelDialogueRollback();
  assert.equal(threadPaneActions.querySelector('.dialogue-rollback'), null, '取消后确认层消失');

  win.askDialogueRollback('g2');
  const rollbackText = threadPaneActions.querySelector('.dialogue-rollback-text').textContent;
  assert.ok(rollbackText.includes('这条和后面的 1 条消息'), rollbackText);
  assert.ok(rollbackText.includes('已经记到客户档案或已经办的事不会撤销'), rollbackText);
  rewriteMode = 'sela_working';
  await win.confirmDialogueRollback();
  assert.equal(rewriteCalls.length, 2);
  assert.equal(rewriteCalls[1].action, 'rollback');
  assert.equal(rewriteCalls[1].payload.seen_revision, 3);
  assert.ok(doc.getElementById('toastContainer').textContent.includes('助手还在处理，等它回完再改'));
  assert.equal(threadPaneActions.querySelector('.dialogue-rollback'), null, '处理中错误后关闭确认层');

  rewriteMode = 'thread_changed';
  win.askDialogueRollback('g2');
  await win.confirmDialogueRollback();
  assert.equal(rewriteCalls.length, 3);
  assert.ok(threadPaneActions.querySelector('.dialogue-conflict'), '冲突应显示横幅');
  assert.ok(threadPaneActions.querySelector('.dialogue-conflict').textContent.includes('有新消息，请先看'));
  assert.ok(doc.getElementById('toastContainer').textContent.includes('有新消息，请先看'));

  rewriteMode = 'success';
  win.askDialogueRollback('g2');
  await win.confirmDialogueRollback();
  assert.equal(rewriteCalls.length, 4);
  assert.ok(doc.getElementById('toastContainer').textContent.includes('已回退'));
  assert.equal(threadPaneActions.querySelector('.dialogue-conflict'), null, '成功后冲突提示消失');
  assert.equal(paneMessages().length, 1, '回退撤回这条和后面的消息');
  assert.equal(win.dialogueThread.awaiting, 'human');
  assert.equal(threadPaneActions.querySelectorAll('button.dialogue-msg-action').length, 0,
    '只剩第一条 sela 时没有可执行操作');

  // 重试：点重试先显示「重试中…」，POST /retry 后撤回最后一条助手回复并等助手重新回答。
  const H = 'hhhhhhhh-8888-4888-8888-888888888888';
  const hMsg = (id, seq, role, text) => ({ id: id, thread_id: H, seq: seq, role: role, text: text,
    suggested_replies: [], refs: [], hints: null, attachments: [], created_at: now() });
  threads[H] = { id: H, subject: 'prospect:theta', title: 'Theta 报价', status: 'open', awaiting: 'human',
    revision: 3, opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    messages: [hMsg('h1', 1, 'sela', '第一条回复'), hMsg('h2', 2, 'human', '继续'), hMsg('h3', 3, 'sela', '第二条回复')] };
  summaries.push({ id: H, subject: 'prospect:theta', title: 'Theta 报价', status: 'open', awaiting: 'human',
    revision: 3, opened_at: now(), updated_at: now(), closed_at: null, closed_by: null, closed_summary: null,
    last_message_preview: { role: 'sela', text: '第二条回复', created_at: now() } });
  counts.awaiting_human += 1;
  counts.open += 1;
  await win.selectDialogueThread(H, { keepList: true });
  assert.deepEqual(actionLabels(paneMessages()[2]), ['重试回复', '回退到这条']);
  const retryPromise = win.retryDialogueMessage('h3');
  assert.ok(threadPaneActions.textContent.includes('重试中…'), '重试进行中应显示状态');
  await retryPromise;
  assert.equal(rewriteCalls.length, 5);
  assert.equal(rewriteCalls[4].action, 'retry');
  assert.equal(rewriteCalls[4].threadId, H);
  assert.equal(rewriteCalls[4].messageId, 'h3');
  assert.equal(rewriteCalls[4].payload.seen_revision, 3);
  assert.ok(rewriteCalls[4].payload.idempotency_key);
  assert.ok(doc.getElementById('toastContainer').textContent.includes('已重新发送，助手在处理'));
  const afterRetry = paneMessages();
  assert.equal(afterRetry.length, 2, '重试撤回最后一条助手回复');
  assert.equal(afterRetry[1].textContent.includes('第二条回复'), false);
  assert.equal(win.dialogueThread.awaiting, 'sela');
  assert.equal(threadPaneActions.querySelectorAll('button.dialogue-msg-action').length, 0, '重试后等助手处理');

  process.stdout.write('dialogue render regression: OK\n', () => process.exit(0));
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
