// 桌面单封来信快捷归属回归检查（jsdom，真实 loadInbox / renderDialogueThread 数据流）。
//
//   * 仅待归属单封、服务端给出 assign_suggested 且客户与来信标识有效时展示快捷确认；
//     理由只沿用服务端；无建议 / 已知客户 / 结构化 / 多证据保持原流程。
//   * 后端同时声明 explicit-v1 与 single-evidence-v1 才开放；任一缺失（含仅 explicit-v1）降级。
//   * 写入带 inbox_item_id、complete_task_id: null 与幂等键；双击只写一次；
//     回执不符自动撤销；结果未知先刷新核实，丢回执用同一幂等键取回原回执。
//   * 切信后旧响应不串信、不改当前选择；阅读位置在重绘后保留；Enter 仍走原入口。
//   * 重试态恢复归档/选客户（改选 B 只写 B、归档零写入），unknown 与提交中仍禁用；
//     建议客户变化清旧 retry 并保留 unknown；首个请求迟到落库时重试同键不重复记录。
//
// Run standalone:
//   node tests/support/desktop_letter_assign_check.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const staticDir = path.join(root, 'app', 'static');
const appHtml = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8').replace(/\{\{VERSION\}\}/g, 'test');
const appScript = require('./app_scripts.cjs').readAppScripts();

function loadJsdom() {
  const candidates = [path.join(root, 'browser-extension', 'node_modules', 'jsdom'), 'jsdom'];
  for (const candidate of candidates) {
    try { return require(candidate); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  }
  console.error('jsdom 未安装：请在 browser-extension 目录执行 npm install');
  process.exit(2);
}
const { JSDOM } = loadJsdom();
const windows = [];

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await sleep(0);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeItem(id, overrides) {
  return Object.assign({
    id,
    item_type: 'gmail_capture',
    status: 'open',
    customer_id: null,
    question_key: 'identity:buyer-' + id + '@example.com',
    capture_content: '2026-04-02 09:00:00 · Buyer ' + id + ' <buyer-' + id + '@example.com>\n想采购 5mm 透明亚克力板 200 张。',
    capture_date: '2026-04-02',
    capture_direction: 'inbound',
    capture_activity_type: 'email',
    capture_identity: 'Buyer ' + id + ' <buyer-' + id + '@example.com>',
    source_label: 'Gmail',
  }, overrides || {});
}

function makeQuestion(id, overrides) {
  const item = makeItem(id);
  return Object.assign({
    id: String(id),
    key: item.question_key,
    question_key: item.question_key,
    revision: 'rev-' + id,
    kind: 'identity',
    kind_label: '待归属',
    question: '这条沟通属于哪个客户？',
    headline: '这可能属于客户 ' + id + '，请确认归属',
    why: '系统无法从发件邮箱唯一确定客户。',
    customer: null,
    subject: { customer_id: null, company: '', label: '' },
    suggested_customer: { customer_id: 11, company: '虚构客户 A', reason: '发件邮箱' },
    known_facts: [],
    evidence: [{
      item_id: id, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-02',
      identity: 'buyer-' + id + '@example.com', detail: item.capture_content,
    }],
    evidence_count: 1,
    response_schema: {
      fields: [{
        key: 'customer_id', label: '选择客户', input_type: 'customer_picker',
        required: true, validation: {}, help: '请明确选择归属客户。',
      }],
      attachments: { allowed: false },
    },
    options: [
      { key: 'assign_suggested', action: 'record', style: 'primary', label: '归到 虚构客户 A' },
      { key: 'assign_other', action: 'record', label: '选择其他客户并记录' },
      { key: 'archive', action: 'archive', style: 'text', label: '不是客户沟通' },
    ],
    primary_item_id: id,
    item_ids: [id],
    source_type: 'gmail',
    source_label: 'Gmail',
    created_at: '2026-04-02 09:00:00',
    updated_at: '2026-04-02 09:00:00',
  }, overrides || {});
}

function createApp(handle) {
  const dom = new JSDOM(appHtml, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  windows.push(dom);
  const win = dom.window;
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  win.scrollTo = () => {};
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.HTMLElement.prototype.scrollIntoView = function () {};
  win.fetch = async (url) => {
    const target = String(url);
    if (target.indexOf('/api/auth/me') === 0) return new Promise(() => {});
    if (target.indexOf('/api/version') === 0) return { ok: true, status: 200, json: async () => ({ version: 'test' }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  win.eval(appScript + "\nwindow.trosaDesktop = { isDesktop: true, platform: 'darwin' }; currentUser = { id: 7 }; currentPage = 'dialogue';");
  win.document.documentElement.dataset.desktop = 'darwin';
  const notice = win.document.createElement('div');
  notice.id = 'desktopInboxError';
  notice.hidden = true;
  win.document.body.appendChild(notice);
  win.document.getElementById('loginOverlay').style.display = 'none';
  win.document.getElementById('appLayout').style.display = 'flex';
  const page = win.document.getElementById('page-dialogue');
  if (page) page.classList.add('active');
  const calls = [];
  win.api = async function (url, options) {
    options = options || {};
    const call = {
      url: String(url),
      method: String(options.method || 'GET').toUpperCase(),
      body: options.body,
      headers: Object.assign({}, options.headers || {}),
    };
    calls.push(call);
    return handle(call, calls);
  };
  return { dom, win, calls };
}

function apiError(status, message, kind) {
  const error = new Error(message || ('HTTP ' + status));
  error.status = status;
  error.kind = kind || (status === 403 ? 'permission' : 'http');
  return error;
}

function responsePayload(call) {
  try { return JSON.parse(call.body); } catch (e) { return null; }
}

function letter(win) {
  return win.document.querySelector('#dialogueThreadPane .inbox-letter');
}

function assignButton(win) {
  return win.document.querySelector('#dialogueThreadPane .inbox-assign-btn');
}

function toasts(win) {
  return Array.from(win.document.querySelectorAll('#toastContainer .toast')).map((node) => (node.textContent || '').trim());
}

function inboxCalls(calls) {
  return calls.filter((call) => call.method === 'GET' && call.url === '/api/inbox');
}

function followCalls(calls) {
  return calls.filter((call) => call.method === 'POST' && /\/follow_history$/.test(call.url));
}

function clickInline(win, node) {
  if (!node) return undefined;
  const attr = node.getAttribute && node.getAttribute('onclick');
  if (attr) return win.eval(attr);
  return node.click();
}

function undoableButton(win) {
  const buttons = Array.from(win.document.querySelectorAll('button'));
  return buttons.find((button) => (button.textContent || '').trim() === '撤销') || null;
}

async function openLetter(win, id) {
  await win.selectDialogueThread('question:' + id, { keepList: true });
  await flush(8);
}

async function runCase(name, fn) {
  try {
    await fn();
    console.log('PASS ' + name);
  } catch (error) {
    console.error('FAIL ' + name);
    console.error(error && error.stack || error);
    process.exitCode = 1;
  }
}

(async () => {
  // ---- 1. 展示条件：单封待归属 + assign_suggested + 有效标识；其余保持原流程 ----
  await runCase('render-eligibility', async () => {
    const itemA = makeItem(4);
    const qA = makeQuestion(4);
    const itemNoReason = makeItem(5);
    const qNoReason = makeQuestion(5, {
      key: itemNoReason.question_key, question_key: itemNoReason.question_key,
      suggested_customer: { customer_id: 11, company: '虚构客户 A' },
    });
    const itemNoSuggestion = makeItem(6);
    const qNoSuggestion = makeQuestion(6, {
      key: itemNoSuggestion.question_key, question_key: itemNoSuggestion.question_key,
      suggested_customer: null,
      options: [
        { key: 'assign_other', action: 'record', style: 'primary', label: '选择客户并记录' },
        { key: 'archive', action: 'archive', style: 'text', label: '不是客户沟通' },
      ],
    });
    const itemKnown = makeItem(7, { customer_id: 9, question_key: 'identity:known' });
    const qKnown = makeQuestion(7, {
      key: 'identity:known', question_key: 'identity:known', customer: { id: 9, company: '已知客户', name: '' },
      subject: { customer_id: 9, company: '已知客户', label: '客户' }, suggested_customer: null,
      options: [
        { key: 'assign_other', action: 'record', style: 'primary', label: '选择客户并记录' },
        { key: 'archive', action: 'archive', style: 'text', label: '不是客户沟通' },
      ],
    });
    const itemMulti = makeItem(8);
    const qMulti = makeQuestion(8, {
      key: itemMulti.question_key, question_key: itemMulti.question_key,
      evidence_count: 2, item_ids: [8, 108],
      evidence: [
        { item_id: 8, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-02', detail: '第一封' },
        { item_id: 108, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-03', detail: '第二封' },
      ],
    });
    const itemStructured = makeItem(9);
    const qStructured = makeQuestion(9, {
      key: itemStructured.question_key, question_key: itemStructured.question_key,
      evidence: [{ item_id: 9, item_type: 'sela_identity_review', source_label: 'Sela', structured: { kind: '身份待确认', fields: [] } }],
    });
    const itemReply = makeItem(10, { item_type: 'customer_reply', customer_id: 9, question_key: 'reply:10' });
    const qReply = makeQuestion(10, {
      key: 'reply:10', question_key: 'reply:10', kind: 'reply', kind_label: '客户回复',
      customer: { id: 9, company: '已知客户', name: '' }, subject: { customer_id: 9, company: '已知客户', label: '客户' },
      suggested_customer: null,
      response_schema: {
        fields: [{ key: 'answer', label: '请提供所需事实', input_type: 'textarea', required: false, validation: {}, help: '' }],
        attachments: { allowed: false },
      },
      options: [
        { key: 'record', action: 'record', style: 'primary', label: '记录到时间线' },
        { key: 'archive', action: 'archive', style: 'text', label: '无需记录' },
      ],
    });
    const qMissingItem = makeQuestion(11, { key: 'identity:buyer-11@example.com', question_key: 'identity:buyer-11@example.com' });
    const itemMismatch = makeItem(12, { question_key: 'identity:other@example.com' });
    const qMismatch = makeQuestion(12, { key: 'identity:buyer-12@example.com', question_key: 'identity:buyer-12@example.com' });
    const itemEmpty = makeItem(13, { capture_content: '   ' });
    const qEmpty = makeQuestion(13, { key: itemEmpty.question_key, question_key: itemEmpty.question_key });

    const items = [itemA, itemNoReason, itemNoSuggestion, itemKnown, itemMulti, itemStructured, itemReply, itemMismatch, itemEmpty];
    const questions = [qA, qNoReason, qNoSuggestion, qKnown, qMulti, qStructured, qReply, qMissingItem, qMismatch, qEmpty];
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') return { items, questions, counts: { all: questions.length }, sela_resume_runs: [] };
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      return {};
    });
    await win.loadInbox();
    await flush(4);

    await openLetter(win, 4);
    assert.ok(assignButton(win), '单封待归属应展示快捷确认');
    assert.equal(assignButton(win).textContent.trim(), '归到 虚构客户 A');
    assert.ok(!assignButton(win).classList.contains('inbox-record-btn'), '快捷确认不能复用 Enter 选客户按钮类');
    const suggestA = win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest');
    assert.match(suggestA.textContent, /建议归到\s*虚构客户 A/);
    assert.match(suggestA.textContent, /依据：发件邮箱/);
    assert.equal(win.document.querySelector('#dialogueThreadPane .inbox-letter-tag.is-unknown').textContent, '待归属');
    const secondary = win.document.querySelector('#dialogueThreadPane .inbox-record-btn');
    assert.ok(secondary && secondary.textContent.trim() === '选客户', '保留选客户原入口');
    assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-quiet-action'), '保留归档');

    await openLetter(win, 5);
    assert.ok(assignButton(win), '缺少理由时仍可确认');
    const suggest5 = win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest');
    assert.match(suggest5.textContent, /建议归到\s*虚构客户 A/);
    assert.ok(!/依据：/.test(suggest5.textContent), '理由缺失不得编造');

    await openLetter(win, 6);
    assert.equal(assignButton(win), null, '无建议不展示快捷确认');
    assert.equal(letter(win), null, '无建议保持普通卡原流程');
    assert.ok(win.document.querySelector('#inbox-question-6.inbox-question-active:not(.inbox-letter)'));

    await openLetter(win, 7);
    assert.equal(assignButton(win), null, '已知客户不展示快捷确认');
    assert.equal(letter(win), null, '已知客户保持普通卡原流程');
    assert.ok(win.document.querySelector('#inbox-question-7.inbox-question-active:not(.inbox-letter)'));

    await openLetter(win, 8);
    assert.equal(assignButton(win), null, '多证据保持原流程');
    assert.equal(letter(win), null, '多证据不按单封信件渲染');
    await openLetter(win, 9);
    assert.equal(assignButton(win), null, '结构化事项保持原流程');
    await openLetter(win, 10);
    assert.equal(assignButton(win), null, '已知客户回复不展示快捷确认');
    await openLetter(win, 11);
    assert.equal(assignButton(win), null, '来信标识无效不展示快捷确认');
    await openLetter(win, 12);
    assert.equal(assignButton(win), null, '来信与问题键不一致不展示快捷确认');
    await openLetter(win, 13);
    assert.equal(assignButton(win), null, '空正文不展示快捷确认');
    assert.equal(followCalls(calls).length, 0, '仅渲染不得产生写入');
  });

  // ---- 2. 双契约缺失 / 无权限探测：保留原入口，不开放写入 ----
  await runCase('contract-missing-degrades', async () => {
    const item = makeItem(4);
    const question = makeQuestion(4);
    const probes = [
      { tasks: [], next_task: null },
      { tasks: [], next_task: null, task_completion_contract: 'explicit-v1' },
      { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'other-v1' },
      apiError(403, '没有权限', 'permission'),
    ];
    for (const probe of probes) {
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') {
          if (probe instanceof Error) throw probe;
          return probe;
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      assert.equal(assignButton(win), null, '双契约未同时声明时不展示快捷确认');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-record-btn'), '保留原入口');
      await win.desktopInboxAssignAction(4);
      await flush(4);
      assert.equal(followCalls(calls).length, 0, '未声明契约时禁止写入');
      assert.ok(toasts(win).some((text) => /未声明安全归属能力/.test(text)));
    }
  });

  // ---- 3. 成功写入：字段、幂等键、列表同步与撤销 ----
  await runCase('success-write-and-undo', async () => {
    const item = makeItem(4);
    const question = makeQuestion(4);
    let resolved = false;
    let undone = false;
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') {
        const open = !resolved || undone;
        return open
          ? { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] }
          : { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] };
      }
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      if (call.method === 'POST' && call.url === '/api/customers/11/follow_history') {
        const body = responsePayload(call);
        resolved = true;
        return {
          success: true, id: 501, task_id: null, resolved_inbox_item_id: 4,
          completed_task: null, undo_token: 'undo-1', undo_description: '撤销记录沟通',
          activity: { id: 501, customer_id: 11, content: body.activity_content, follow_date: body.follow_date, source: body.source },
        };
      }
      if (call.method === 'POST' && call.url === '/api/undo/undo-1') { undone = true; return { success: true, status: 'undone' }; }
      return {};
    });
    await win.loadInbox();
    await openLetter(win, 4);
    assert.ok(assignButton(win));
    const beforeCalls = calls.length;
    clickInline(win, assignButton(win));
    await flush(16);
    const follow = followCalls(calls);
    assert.equal(follow.length, 1, '一次明确点击只写一次');
    const post = follow[0];
    assert.equal(post.url, '/api/customers/11/follow_history');
    const body = responsePayload(post);
    assert.equal(body.activity_content, item.capture_content);
    assert.equal(body.activity_type, 'email');
    assert.equal(body.direction, 'inbound');
    assert.equal(body.follow_date, '2026-04-02');
    assert.equal(body.source, 'gmail');
    assert.equal(body.inbox_item_id, 4);
    assert.equal(body.contact_id, null);
    assert.ok(Object.prototype.hasOwnProperty.call(body, 'complete_task_id'), '必须显式带 complete_task_id');
    assert.equal(body.complete_task_id, null, '仅记录沟通，不完成待办');
    assert.equal(body.inbox_assign_contract, 'single-evidence-v1', '声明单证据保护契约');
    assert.match(post.headers['Idempotency-Key'], /^inbox-assign-4-[A-Za-z0-9-]+$/);
    assert.equal(post.headers['Content-Type'], 'application/json');
    const afterClick = calls.slice(beforeCalls);
    const preflightIndex = afterClick.findIndex((call) => call.method === 'GET' && call.url === '/api/inbox');
    const postIndex = afterClick.findIndex((call) => call.method === 'POST' && /\/follow_history$/.test(call.url));
    assert.ok(preflightIndex >= 0 && preflightIndex < postIndex, '写入前应先读取最新 Inbox 校验');
    assert.equal(assignButton(win), null, '成功后移除来信');
    assert.ok(toasts(win).some((text) => /已归到 虚构客户 A/.test(text)), '成功回执');
    assert.ok(!toasts(win).some((text) => /已撤销/.test(text)));
    const undoBtn = undoableButton(win);
    assert.ok(undoBtn, '成功回执提供撤销入口');
    clickInline(win, undoBtn);
    await flush(16);
    assert.equal(calls.filter((call) => call.method === 'POST' && call.url === '/api/undo/undo-1').length, 1);
    assert.ok(toasts(win).some((text) => /已撤销归属，来信回到待归属/.test(text)));
    assert.ok(win.document.querySelectorAll('#dialogueList .dialogue-row').length === 1, '撤销后来信回到列表');
  });

  // ---- 4. 双击：只写一次 ----
  await runCase('double-click-single-write', async () => {
    const item = makeItem(4);
    const question = makeQuestion(4);
    const held = deferred();
    let resolved = false;
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') {
        return resolved
          ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
          : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
      }
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      if (call.method === 'POST' && call.url === '/api/customers/11/follow_history') {
        await held.promise;
        resolved = true;
        return { success: true, id: 502, resolved_inbox_item_id: 4, completed_task: null, undo_token: 'undo-2', activity: { id: 502, customer_id: 11 } };
      }
      return {};
    });
    await win.loadInbox();
    await openLetter(win, 4);
    const button = assignButton(win);
    const inline = button.getAttribute('onclick');
    win.eval(inline);
    win.eval(inline);
    win.desktopInboxAssignAction(4);
    await flush(8);
    assert.equal(followCalls(calls).length, 1, '双击和并发调用只产生一次写入');
    assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-quiet-action').disabled, '提交中禁用归档');
    assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-record-btn').disabled, '提交中禁用选客户');
    held.resolve();
    await flush(16);
    assert.equal(followCalls(calls).length, 1);
    assert.ok(toasts(win).some((text) => /已归到 虚构客户 A/.test(text)));
  });

  // ---- 5. 预检发现建议失效 / 多证据 / 已处理 / 无法核实 ----
  await runCase('preflight-blocks-stale-and-multi', async () => {
    const item = makeItem(4);
    const question = makeQuestion(4);
    const variants = [
      {
        name: 'stale-suggestion',
        fresh: () => {
          const nextItem = makeItem(4);
          const nextQuestion = makeQuestion(4, {
            suggested_customer: { customer_id: 12, company: '虚构客户 B', reason: '官网域名' },
            options: [
              { key: 'assign_suggested', action: 'record', style: 'primary', label: '归到 虚构客户 B' },
              { key: 'assign_other', action: 'record', label: '选择其他客户并记录' },
              { key: 'archive', action: 'archive', style: 'text', label: '不是客户沟通' },
            ],
          });
          return { items: [nextItem], questions: [nextQuestion], counts: { all: 1 }, sela_resume_runs: [] };
        },
        expect: /归属建议已更新/,
        after: (win) => assert.equal(assignButton(win).textContent.trim(), '归到 虚构客户 B'),
      },
      {
        name: 'became-multi-evidence',
        fresh: () => {
          const nextItem = makeItem(4);
          const nextQuestion = makeQuestion(4, {
            evidence_count: 2, item_ids: [4, 5],
            evidence: [
              { item_id: 4, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-02', detail: '第一封' },
              { item_id: 5, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-03', detail: '第二封' },
            ],
          });
          return { items: [nextItem, makeItem(5)], questions: [nextQuestion], counts: { all: 1 }, sela_resume_runs: [] };
        },
        expect: /已有新的相关证据，请查看完整审核/,
        after: (win) => {
          assert.equal(assignButton(win), null);
          assert.equal(letter(win), null, '多证据切换为完整审核卡');
        },
      },
      {
        name: 'processed-by-other',
        fresh: () => ({ items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }),
        expect: /已处理或不存在，未写入/,
        after: (win) => assert.equal(win.document.querySelectorAll('#dialogueList .dialogue-row').length, 0),
      },
    ];
    for (const variant of variants) {
      let inboxReads = 0;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          inboxReads += 1;
          if (inboxReads === 1) return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
          return variant.fresh();
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (/\/tasks$/.test(call.url)) return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      assert.ok(assignButton(win), variant.name + ': 初始应有快捷确认');
      clickInline(win, assignButton(win));
      await flush(16);
      assert.equal(followCalls(calls).length, 0, variant.name + ': 预检不通过不得写入');
      assert.ok(toasts(win).some((text) => variant.expect.test(text)), variant.name + ': 应明确提示，实际=' + JSON.stringify(toasts(win)));
      variant.after(win);
    }

    const offline = createApp(async (call) => {
      if (call.url === '/api/inbox') return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      return {};
    });
    const win = offline.win;
    await win.loadInbox();
    await openLetter(win, 4);
    assert.ok(assignButton(win));
    const base = offline.calls.length;
    const original = win.api;
    win.api = async (url, options) => {
      const info = { url: String(url), method: String((options && options.method) || 'GET').toUpperCase(), body: options && options.body, headers: Object.assign({}, (options && options.headers) || {}) };
      offline.calls.push(info);
      if (info.url === '/api/inbox') throw apiError(0, 'Failed to fetch', 'network');
      return original(url, options);
    };
    clickInline(win, assignButton(win));
    await flush(16);
    assert.equal(followCalls(offline.calls.slice(base)).length, 0, '预检无法核实时不写入');
    assert.ok(toasts(win).some((text) => /无法核实最新状态，未写入/.test(text)));
    assert.ok(assignButton(win) && !assignButton(win).disabled, '预检失败后可重试');
  });

  // ---- 6. 明确失败与回执不符 ----
  await runCase('definite-failures-and-mismatch', async () => {
    for (const failure of [
      { error: apiError(403, '没有权限', 'permission'), expect: /没有权限归到这个客户，未写入/ },
      { error: apiError(409, '该 Inbox 条目已处理或不存在'), expect: /这封信已处理或不存在，未写入/ },
      { error: apiError(404, '客户不存在'), expect: /客户或来信已不存在，未写入/ },
    ]) {
      const item = makeItem(4);
      const question = makeQuestion(4);
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) throw failure.error;
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      clickInline(win, assignButton(win));
      await flush(16);
      assert.equal(followCalls(calls).length, 1);
      assert.ok(toasts(win).some((text) => failure.expect.test(text)), '失败提示=' + JSON.stringify(toasts(win)));
      assert.ok(!toasts(win).some((text) => /已归到/.test(text)), '失败不得误报成功');
      assert.ok(assignButton(win), '明确失败后保留原入口');
    }

    const item = makeItem(4);
    const question = makeQuestion(4);
    let undoCalls = 0;
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
        return {
          success: true, id: 503, resolved_inbox_item_id: 4, undo_token: 'undo-bad',
          completed_task: { id: 31, title: '到期待办' }, activity: { id: 503, customer_id: 11 },
        };
      }
      if (call.method === 'POST' && call.url === '/api/undo/undo-bad') { undoCalls += 1; return { success: true }; }
      return {};
    });
    await win.loadInbox();
    await openLetter(win, 4);
    clickInline(win, assignButton(win));
    await flush(16);
    assert.equal(undoCalls, 1, '回执完成了他人的待办时立即撤销');
    assert.ok(toasts(win).some((text) => /未能安全归属，已撤销本次记录/.test(text)));
    assert.ok(!toasts(win).some((text) => /已归到/.test(text)), '回执不符不得报成功');
    assert.ok(assignButton(win), '撤销后仍可重新确认');
  });

  // ---- 7. 结果未知：先刷新核实；丢回执用同一幂等键取回原回执；未写入可重试 ----
  await runCase('unknown-and-lost-receipt', async () => {
    // 7a. 已提交但丢回执：自动核实只读；人工刷新核实后用同一幂等键重放取回原回执
    {
      const item = makeItem(4);
      const question = makeQuestion(4);
      const heldInbox = deferred();
      let inboxReads = 0;
      let resolved = false;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          inboxReads += 1;
          if (inboxReads === 1) return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
          if (inboxReads === 2) return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
          await heldInbox.promise;
          return resolved
            ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
            : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
          if (followCalls(calls).length === 1) {
            resolved = true;
            throw apiError(0, 'Failed to fetch', 'network');
          }
          return {
            success: true, duplicate: true, id: 504, task_id: null, resolved_inbox_item_id: '',
            completed_task: null, undo_token: 'undo-replay', activity: { id: 504, customer_id: 11 },
          };
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      clickInline(win, assignButton(win));
      await flush(12);
      assert.equal(followCalls(calls).length, 1);
      assert.ok(!toasts(win).some((text) => /已归到/.test(text)), '结果未知时不得立即报成功');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('尚未确认'));
      heldInbox.resolve();
      await flush(20);
      await sleep(30);
      assert.equal(followCalls(calls).length, 1, '自动核实只读，绝不自动重放 POST');
      assert.ok(!toasts(win).some((text) => /已归到/.test(text)), '自动核实后仍等待人工刷新');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('请点「刷新核实」取回回执'));
      assert.equal(assignButton(win).textContent.trim(), '刷新核实');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-quiet-action').disabled, 'unknown 状态禁用归档');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-record-btn').disabled, 'unknown 状态禁用选客户');
      clickInline(win, assignButton(win));
      await flush(20);
      const follow = followCalls(calls);
      assert.equal(follow.length, 2, '人工刷新核实后同键重放取回原回执');
      assert.equal(follow[0].headers['Idempotency-Key'], follow[1].headers['Idempotency-Key'], '重放必须复用同一幂等键');
      assert.equal(follow[0].body, follow[1].body, '重放请求体保持一致');
      assert.ok(toasts(win).some((text) => /已归到 虚构客户 A/.test(text)), '取回原回执后确认成功');
      assert.ok(undoableButton(win), '重放回执仍可撤销');
    }

    // 7b. 网络中断且确实未写入：刷新核实后来信仍在，提示可重试，点击后同键重试成功
    {
      const item = makeItem(4);
      const question = makeQuestion(4);
      let resolved = false;
      let failFirst = true;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          return resolved
            ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
            : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
          if (failFirst) { failFirst = false; throw apiError(0, 'Failed to fetch', 'network'); }
          resolved = true;
          return { success: true, id: 505, resolved_inbox_item_id: 4, completed_task: null, undo_token: 'undo-5', activity: { id: 505, customer_id: 11 } };
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      clickInline(win, assignButton(win));
      await flush(20);
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('上次提交未写入，可重试'));
      assert.equal(assignButton(win).textContent.trim(), '重试归属');
      assert.ok(!win.document.querySelector('#dialogueThreadPane .inbox-quiet-action').disabled, 'retry 状态恢复归档');
      assert.ok(!win.document.querySelector('#dialogueThreadPane .inbox-record-btn').disabled, 'retry 状态恢复选客户');
      assert.ok(!toasts(win).some((text) => /已归到/.test(text)));
      clickInline(win, assignButton(win));
      await flush(20);
      const follow = followCalls(calls);
      assert.equal(follow.length, 2);
      assert.equal(follow[0].headers['Idempotency-Key'], follow[1].headers['Idempotency-Key']);
      assert.ok(toasts(win).some((text) => /已归到 虚构客户 A/.test(text)));
    }

    // 7c. 核实请求也断网：保持未确认，不盲重放；恢复后人工刷新核实、再手动重试完成
    {
      const item = makeItem(4);
      const question = makeQuestion(4);
      let inboxReads = 0;
      let inboxOffline = true;
      let failFirst = true;
      let resolved = false;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          inboxReads += 1;
          if (inboxOffline && inboxReads > 2) throw apiError(0, 'Failed to fetch', 'network');
          return resolved
            ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
            : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
          if (failFirst) { failFirst = false; throw apiError(0, 'Failed to fetch', 'network'); }
          resolved = true;
          return { success: true, id: 506, resolved_inbox_item_id: 4, completed_task: null, undo_token: 'undo-6', activity: { id: 506, customer_id: 11 } };
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      clickInline(win, assignButton(win));
      await flush(20);
      assert.equal(followCalls(calls).length, 1, '核实失败时不自动重放');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('网络中断，归属结果尚未确认'));
      assert.equal(assignButton(win).textContent.trim(), '刷新核实');
      inboxOffline = false;
      resolved = false;
      clickInline(win, assignButton(win));
      await flush(20);
      assert.equal(followCalls(calls).length, 1, '人工刷新核实发现仍未写入时只进入可重试态');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('上次提交未写入，可重试'));
      assert.equal(assignButton(win).textContent.trim(), '重试归属');
      clickInline(win, assignButton(win));
      await flush(20);
      assert.equal(followCalls(calls).length, 2, '恢复后手动重试同键写入');
      assert.equal(followCalls(calls)[0].headers['Idempotency-Key'], followCalls(calls)[1].headers['Idempotency-Key']);
      assert.ok(toasts(win).some((text) => /已归到 虚构客户 A/.test(text)));
    }
  });

  // ---- 7d. 重试前重新核实：读后变多证据时不再提交 ----
  await runCase('retry-revalidates-before-submit', async () => {
    const item = makeItem(4);
    const question = makeQuestion(4);
    let multi = false;
    let failFirst = true;
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') {
        if (multi) {
          const second = makeItem(104, { question_key: item.question_key });
          const grouped = makeQuestion(4, {
            evidence_count: 2, item_ids: [4, 104],
            evidence: [
              { item_id: 4, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-02', detail: item.capture_content },
              { item_id: 104, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-03', detail: second.capture_content },
            ],
          });
          return { items: [item, second], questions: [grouped], counts: { all: 1 }, sela_resume_runs: [] };
        }
        return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
      }
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
        if (failFirst) { failFirst = false; throw apiError(0, 'Failed to fetch', 'network'); }
        return { success: true, id: 507, resolved_inbox_item_id: 4, completed_task: null, undo_token: 'undo-7', activity: { id: 507, customer_id: 11 } };
      }
      return {};
    });
    await win.loadInbox();
    await openLetter(win, 4);
    clickInline(win, assignButton(win));
    await flush(20);
    assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('上次提交未写入，可重试'));
    multi = true;
    clickInline(win, assignButton(win));
    await flush(20);
    assert.equal(followCalls(calls).length, 1, '建议或证据变化后不得继续提交');
    assert.ok(toasts(win).some((text) => /已有新的相关证据/.test(text)), '明确报告多证据');
    assert.equal(win.document.querySelector('#dialogueThreadPane .inbox-letter'), null, '切回完整审核卡');
  });

  // ---- 7d2. 重试态恢复归档/选客户：改选 B 只写 B，归档零写入，unknown 与提交中仍禁用 ----
  await runCase('retry-restores-choose-and-archive', async () => {
    // 1a. 提交中断网 → 重试态 → 改选 B：只写入 B，不写 A
    {
      const item = makeItem(4);
      const question = makeQuestion(4);
      const held = deferred();
      let firstFailed = false;
      let resolvedToB = false;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          return resolvedToB
            ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
            : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.url.indexOf('/api/customers?view=all') === 0) return { customers: [{ id: 11, company: '虚构客户 A' }, { id: 12, company: '虚构客户 B' }] };
        if (call.method === 'POST' && call.url === '/api/customers/11/follow_history') {
          if (!firstFailed) {
            firstFailed = true;
            await held.promise;
            throw apiError(0, 'Failed to fetch', 'network');
          }
          throw new Error('改选 B 后不应再写 A');
        }
        if (call.method === 'POST' && call.url === '/api/customers/12/follow_history') {
          resolvedToB = true;
          return { success: true, id: 701, activity: { id: 701, customer_id: 12 } };
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      assert.ok(assignButton(win));
      clickInline(win, assignButton(win));
      await flush(10);
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-quiet-action').disabled, '提交中禁用归档');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-record-btn').disabled, '提交中禁用选客户');
      held.resolve();
      await flush(24);
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('上次提交未写入，可重试'));
      assert.equal(assignButton(win).textContent.trim(), '重试归属');
      const archiveBtn = win.document.querySelector('#dialogueThreadPane .inbox-quiet-action');
      const recordBtn = win.document.querySelector('#dialogueThreadPane .inbox-record-btn');
      assert.ok(archiveBtn && !archiveBtn.disabled, '重试态恢复归档');
      assert.ok(recordBtn && !recordBtn.disabled, '重试态恢复选客户');
      const followBeforeChoose = followCalls(calls).length;
      clickInline(win, recordBtn);
      await flush(16);
      assert.equal(win._desktopInboxAssignStates[4], undefined, '选客户后清掉旧重试状态');
      assert.ok(!/上次提交未写入/.test(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest').textContent), '信件恢复建议展示');
      assert.equal(assignButton(win).textContent.trim(), '归到 虚构客户 A');
      assert.ok(win.document.getElementById('inboxReplyModal').classList.contains('show'), '打开记录弹窗');
      win.document.getElementById('inboxReplyCustomer').value = '12';
      await win.saveInboxReply();
      await flush(16);
      const followAfter = followCalls(calls);
      assert.equal(followAfter.filter((call) => call.url === '/api/customers/11/follow_history').length, 1, '改选 B 后不再写 A');
      const followB = followAfter.filter((call) => call.url === '/api/customers/12/follow_history');
      assert.equal(followB.length, 1, '只写入 B');
      assert.equal(responsePayload(followB[0]).inbox_item_id, 4, 'B 的记录关联这封来信');
      assert.equal(followAfter.length, followBeforeChoose + 1);
      assert.ok(toasts(win).some((text) => /虚构客户 B/.test(text) && /已记录/.test(text)), '提示已记录到 B：' + JSON.stringify(toasts(win)));
    }

    // 1b. 断网 → 重试态 → 归档：时间线零写入，只关闭来信
    {
      const item = makeItem(5);
      const question = makeQuestion(5);
      let archived = false;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          return archived
            ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
            : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) throw apiError(0, 'Failed to fetch', 'network');
        if (call.method === 'POST' && call.url === '/api/inbox/5/decide') {
          const body = responsePayload(call);
          if (body && body.decision === 'archive') { archived = true; return { success: true }; }
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 5);
      clickInline(win, assignButton(win));
      await flush(24);
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('上次提交未写入，可重试'));
      const archiveBtn = win.document.querySelector('#dialogueThreadPane .inbox-quiet-action');
      assert.ok(archiveBtn && !archiveBtn.disabled, '重试态可归档');
      const followBeforeArchive = followCalls(calls).length;
      win.showAppConfirm = async () => true;
      clickInline(win, archiveBtn);
      await flush(20);
      const decideCalls = calls.filter((call) => call.method === 'POST' && call.url === '/api/inbox/5/decide');
      assert.equal(decideCalls.length, 1, '归档只调用一次 decide');
      assert.deepEqual(responsePayload(decideCalls[0]), { decision: 'archive' });
      assert.equal(followCalls(calls).length, followBeforeArchive, '归档不写时间线');
      assert.equal(win._desktopInboxAssignStates[5], undefined, '归档后清掉旧重试状态');
      assert.ok(toasts(win).some((text) => /已归档/.test(text)));
    }
  });

  // ---- 7d3. 建议客户变化：清旧 retry 显示新建议；unknown 不丢失 ----
  await runCase('suggestion-change-clears-retry-keeps-unknown', async () => {
    // 2a. 重试态下服务端建议从 A 变 B：清掉旧 retry，按钮与文案显示 B
    {
      const item = makeItem(4);
      const questionA = makeQuestion(4);
      const questionB = makeQuestion(4, {
        suggested_customer: { customer_id: 12, company: '虚构客户 B', reason: '官网域名' },
        options: [
          { key: 'assign_suggested', action: 'record', style: 'primary', label: '归到 虚构客户 B' },
          { key: 'assign_other', action: 'record', label: '选择其他客户并记录' },
          { key: 'archive', action: 'archive', style: 'text', label: '不是客户沟通' },
        ],
      });
      let useB = false;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          return { items: [item], questions: [useB ? questionB : questionA], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (/\/customers\/(11|12)\/tasks$/.test(call.url)) return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) throw apiError(0, 'Failed to fetch', 'network');
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      clickInline(win, assignButton(win));
      await flush(24);
      assert.equal(assignButton(win).textContent.trim(), '重试归属');
      assert.ok(win._desktopInboxAssignStates[4] && win._desktopInboxAssignStates[4].status === 'retry');
      const postsBefore = followCalls(calls).length;
      useB = true;
      await win.loadInbox();
      await flush(8);
      assert.equal(win._desktopInboxAssignStates[4], undefined, '建议客户变化后清掉旧 retry 状态');
      assert.equal(assignButton(win).textContent.trim(), '归到 虚构客户 B');
      const suggest = win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest');
      assert.match(suggest.textContent, /建议归到\s*虚构客户 B/);
      assert.ok(!/上次提交未写入/.test(suggest.textContent), '不再显示旧重试提示');
      assert.equal(win.document.querySelector('#dialogueThreadPane .inbox-letter-decide').dataset.assignState, 'idle');
      assert.ok(!win.document.querySelector('#dialogueThreadPane .inbox-quiet-action').disabled);
      assert.ok(!win.document.querySelector('#dialogueThreadPane .inbox-record-btn').disabled);
      assert.equal(followCalls(calls).length, postsBefore, '仅刷新建议不产生写入');
    }

    // 2b. unknown 状态不因建议客户变化而丢失，归档/选客户仍禁用
    {
      const item = makeItem(5);
      const questionA = makeQuestion(5);
      const questionB = makeQuestion(5, {
        suggested_customer: { customer_id: 12, company: '虚构客户 B', reason: '官网域名' },
        options: [
          { key: 'assign_suggested', action: 'record', style: 'primary', label: '归到 虚构客户 B' },
          { key: 'assign_other', action: 'record', label: '选择其他客户并记录' },
          { key: 'archive', action: 'archive', style: 'text', label: '不是客户沟通' },
        ],
      });
      let useB = false;
      let inboxReads = 0;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          inboxReads += 1;
          if (inboxReads >= 3) throw apiError(0, 'Failed to fetch', 'network');
          return { items: [item], questions: [useB ? questionB : questionA], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (/\/customers\/(11|12)\/tasks$/.test(call.url)) return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) throw apiError(0, 'Failed to fetch', 'network');
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 5);
      clickInline(win, assignButton(win));
      await flush(24);
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('网络中断，归属结果尚未确认'));
      assert.equal(assignButton(win).textContent.trim(), '刷新核实');
      assert.ok(win._desktopInboxAssignStates[5] && win._desktopInboxAssignStates[5].status === 'unknown');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-quiet-action').disabled, 'unknown 状态禁用归档');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-record-btn').disabled, 'unknown 状态禁用选客户');
      useB = true;
      const originalApi = win.api;
      win.api = async (url, options) => {
        if (String(url) === '/api/inbox') {
          calls.push({ url: '/api/inbox', method: 'GET', body: undefined, headers: {} });
          return { items: [item], questions: [questionB], counts: { all: 1 }, sela_resume_runs: [] };
        }
        return originalApi(url, options);
      };
      await win.loadInbox();
      await flush(8);
      assert.ok(win._desktopInboxAssignStates[5] && win._desktopInboxAssignStates[5].status === 'unknown', 'unknown 状态不得因建议变化丢失');
      assert.equal(assignButton(win).textContent.trim(), '刷新核实');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('网络中断，归属结果尚未确认'));
      assert.equal(win.document.querySelector('#dialogueThreadPane .inbox-letter-decide').dataset.assignState, 'unknown');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-quiet-action').disabled, 'unknown 仍禁用归档');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-record-btn').disabled, 'unknown 仍禁用选客户');
    }
  });

  // ---- 7d4. 首个请求迟到落库：重试同键取回原回执，不产生两条记录 ----
  await runCase('late-first-request-single-record', async () => {
    const item = makeItem(4);
    const question = makeQuestion(4);
    let lateCommitted = false;
    const writtenKeys = new Set();
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') {
        return lateCommitted
          ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
          : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
      }
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      if (call.method === 'POST' && call.url === '/api/customers/11/follow_history') {
        const key = call.headers['Idempotency-Key'];
        if (!key) throw new Error('缺少幂等键');
        if (writtenKeys.has(key)) {
          return {
            success: true, duplicate: true, id: 801, task_id: null, resolved_inbox_item_id: '',
            completed_task: null, undo_token: 'undo-late', activity: { id: 801, customer_id: 11 },
          };
        }
        if (followCalls(calls).length === 1) throw apiError(0, 'Failed to fetch', 'network');
        writtenKeys.add(key);
        return { success: true, duplicate: false, id: 801, resolved_inbox_item_id: 4, completed_task: null, undo_token: 'undo-late', activity: { id: 801, customer_id: 11 } };
      }
      return {};
    });
    await win.loadInbox();
    await openLetter(win, 4);
    clickInline(win, assignButton(win));
    await flush(24);
    assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('上次提交未写入，可重试'));
    assert.equal(assignButton(win).textContent.trim(), '重试归属');
    lateCommitted = true;
    writtenKeys.add(followCalls(calls)[0].headers['Idempotency-Key']);
    clickInline(win, assignButton(win));
    await flush(24);
    const follow = followCalls(calls);
    assert.equal(follow.length, 2, '重试只再发一次同键请求');
    assert.equal(follow[0].headers['Idempotency-Key'], follow[1].headers['Idempotency-Key'], '重试复用首个请求的幂等键');
    assert.equal(follow[0].body, follow[1].body, '重试请求体与首个请求一致');
    assert.equal(writtenKeys.size, 1, '服务端只落一条记录');
    assert.ok(toasts(win).some((text) => /已归到 虚构客户 A/.test(text)), '取回原回执后确认成功');
    assert.ok(undoableButton(win), '重放回执仍可撤销');
    assert.equal(win._desktopInboxAssignStates[4], undefined);
  });

  // ---- 7e. 点击与重试前复核双契约：能力消失时降级且零写入 ----
  await runCase('contract-recheck-on-click-and-retry', async () => {
    {
      const item = makeItem(4);
      const question = makeQuestion(4);
      let dual = true;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return dual
          ? { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' }
          : { tasks: [], next_task: null, task_completion_contract: 'explicit-v1' };
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      assert.ok(assignButton(win), '双能力就绪时展示快捷确认');
      dual = false;
      clickInline(win, assignButton(win));
      await flush(20);
      assert.equal(followCalls(calls).length, 0, '点击前能力消失时不得写入');
      assert.ok(toasts(win).some((text) => /未声明安全归属能力/.test(text)));
      assert.equal(assignButton(win), null, '能力消失后降级为原入口');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-record-btn'), '保留选客户入口');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-quiet-action'), '保留归档入口');
    }
    {
      const item = makeItem(4);
      const question = makeQuestion(4);
      let dual = true;
      let failFirst = true;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return dual
          ? { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' }
          : { tasks: [], next_task: null, task_completion_contract: 'explicit-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
          if (failFirst) { failFirst = false; throw apiError(0, 'Failed to fetch', 'network'); }
          return { success: true, id: 601, resolved_inbox_item_id: 4, completed_task: null, undo_token: 'undo-601', activity: { id: 601, customer_id: 11 } };
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      clickInline(win, assignButton(win));
      await flush(20);
      assert.equal(followCalls(calls).length, 1, '首次网络失败');
      assert.equal(assignButton(win).textContent.trim(), '重试归属');
      dual = false;
      clickInline(win, assignButton(win));
      await flush(20);
      assert.equal(followCalls(calls).length, 1, '重试前能力消失时不得再写入');
      assert.ok(toasts(win).some((text) => /未声明安全归属能力/.test(text)));
      assert.equal(assignButton(win), null, '重试前能力消失后降级为原入口');
    }
  });

  // ---- 7f. 409 inbox_evidence_changed：按 code 明确失败、精确提示并刷新 ----
  await runCase('evidence-changed-409', async () => {
    const item = makeItem(4);
    const question = makeQuestion(4);
    let multi = false;
    let inboxReads = 0;
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') {
        inboxReads += 1;
        if (multi) {
          const second = makeItem(104, { question_key: item.question_key });
          const grouped = makeQuestion(4, {
            evidence_count: 2, item_ids: [4, 104],
            evidence: [
              { item_id: 4, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-02', detail: item.capture_content },
              { item_id: 104, item_type: 'gmail_capture', source_label: 'Gmail', date: '2026-04-03', detail: second.capture_content },
            ],
          });
          return { items: [item, second], questions: [grouped], counts: { all: 1 }, sela_resume_runs: [] };
        }
        return { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
      }
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
        multi = true;
        const error = apiError(409, 'server text ignored');
        error.code = 'inbox_evidence_changed';
        throw error;
      }
      return {};
    });
    await win.loadInbox();
    await openLetter(win, 4);
    const beforeReads = inboxReads;
    clickInline(win, assignButton(win));
    await flush(24);
    assert.equal(followCalls(calls).length, 1, '409 只提交一次');
    assert.ok(toasts(win).some((text) => text === '这封信已有新的相关证据，未写入'), '按 code 精确提示，实际=' + JSON.stringify(toasts(win)));
    assert.ok(!toasts(win).some((text) => /已归到/.test(text)), '失败不得误报成功');
    assert.ok(inboxReads > beforeReads, '明确失败后重新 loadInbox 刷新');
    assert.equal(letter(win), null, '刷新后多证据切回完整审核卡');
    assert.equal(assignButton(win), null, '多证据不再展示快捷确认');
  });

  // ---- 7g. 回执不符且未成功撤销：停住不自激，提供手动撤销/刷新核实 ----
  await runCase('mismatch-stops-without-auto-replay', async () => {
    {
      const item = makeItem(4);
      const question = makeQuestion(4);
      let written = false;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          return written
            ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
            : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
          written = true;
          return { success: true, id: 602, resolved_inbox_item_id: 4, completed_task: { id: 31, title: '到期待办' }, activity: { id: 602, customer_id: 11 } };
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      clickInline(win, assignButton(win));
      await flush(20);
      await sleep(30);
      assert.equal(followCalls(calls).length, 1, 'mismatch 无 token 后自动重放次数必须为 0');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('回执异常且未能自动撤销，请勿重复提交；可手动撤销或刷新核实'));
      assert.equal(assignButton(win).textContent.trim(), '刷新核实', '提供手动刷新核实入口');
      assert.equal(win.document.querySelector('.inbox-assign-undo-btn'), null, '无 token 不展示手动撤销');
      assert.ok(!toasts(win).some((text) => /已归到/.test(text)));
      clickInline(win, assignButton(win));
      await flush(20);
      await sleep(30);
      const follow = followCalls(calls);
      assert.equal(follow.length, 2, '只有人工刷新触发一次同键重放');
      assert.equal(follow[0].headers['Idempotency-Key'], follow[1].headers['Idempotency-Key']);
      assert.equal(follow[0].body, follow[1].body);
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('回执异常且未能自动撤销'));
      assert.equal(assignButton(win).textContent.trim(), '刷新核实');
    }

    for (const undoStatus of [409, 404]) {
      const item = makeItem(4);
      const question = makeQuestion(4);
      let written = false;
      let undoFails = true;
      let undoCount = 0;
      const { win, calls } = createApp(async (call) => {
        if (call.url === '/api/inbox') {
          return written
            ? { items: [], questions: [], counts: { all: 0 }, sela_resume_runs: [] }
            : { items: [item], questions: [question], counts: { all: 1 }, sela_resume_runs: [] };
        }
        if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
        if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
        if (call.method === 'POST' && /\/follow_history$/.test(call.url)) {
          written = true;
          if (followCalls(calls).length === 1) {
            return { success: true, id: 603, resolved_inbox_item_id: 4, completed_task: { id: 31, title: '到期待办' }, undo_token: 'undo-stuck', activity: { id: 603, customer_id: 11 } };
          }
          return { success: true, duplicate: true, id: 603, resolved_inbox_item_id: 4, completed_task: { id: 31, title: '到期待办' }, activity: { id: 603, customer_id: 11 } };
        }
        if (call.method === 'POST' && call.url === '/api/undo/undo-stuck') {
          undoCount += 1;
          if (undoFails) throw apiError(undoStatus, '撤销不可用');
          written = false;
          return { success: true, status: 'undone' };
        }
        return {};
      });
      await win.loadInbox();
      await openLetter(win, 4);
      clickInline(win, assignButton(win));
      await flush(20);
      await sleep(30);
      assert.equal(followCalls(calls).length, 1, 'undo ' + undoStatus + ': 自动重放次数必须为 0');
      assert.equal(undoCount, 1, 'undo ' + undoStatus + ': 自动撤销只尝试一次');
      assert.ok(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest-status').textContent.includes('回执异常且未能自动撤销，请勿重复提交；可手动撤销或刷新核实'));
      assert.equal(assignButton(win).textContent.trim(), '刷新核实');
      const manualUndo = win.document.querySelector('.inbox-assign-undo-btn');
      assert.ok(manualUndo && manualUndo.textContent.trim() === '撤销', '有 token 时提供手动撤销入口');
      clickInline(win, assignButton(win));
      await flush(20);
      await sleep(30);
      assert.equal(followCalls(calls).length, 2, 'undo ' + undoStatus + ': 仅人工刷新触发一次重放');
      assert.equal(followCalls(calls)[0].headers['Idempotency-Key'], followCalls(calls)[1].headers['Idempotency-Key']);
      assert.equal(undoCount, 1, '重放无 token 不自动再撤销');
      assert.ok(win.document.querySelector('.inbox-assign-undo-btn'), '重放无 token 仍保留已有 token 的手动撤销');
      assert.equal(assignButton(win).textContent.trim(), '刷新核实');
      undoFails = false;
      clickInline(win, win.document.querySelector('.inbox-assign-undo-btn'));
      await flush(24);
      assert.equal(undoCount, 2, '手动撤销可恢复');
      assert.ok(toasts(win).some((text) => /已撤销本次记录/.test(text)));
      assert.ok(assignButton(win), '撤销后来信回到待归属');
    }
  });

  // ---- 8. 切信后旧响应：不串信、不改变当前选择 ----
  await runCase('switch-letter-stale-response', async () => {
    const itemA = makeItem(4);
    const qA = makeQuestion(4);
    const itemB = makeItem(6, { question_key: 'identity:buyer-6@example.com' });
    const qB = makeQuestion(6, {
      key: itemB.question_key, question_key: itemB.question_key,
      suggested_customer: { customer_id: 12, company: '虚构客户 B', reason: '官网域名' },
      options: [
        { key: 'assign_suggested', action: 'record', style: 'primary', label: '归到 虚构客户 B' },
        { key: 'assign_other', action: 'record', label: '选择其他客户并记录' },
        { key: 'archive', action: 'archive', style: 'text', label: '不是客户沟通' },
      ],
    });
    const held = deferred();
    let aResolved = false;
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') {
        const items = aResolved ? [itemB] : [itemA, itemB];
        const questions = aResolved ? [qB] : [qA, qB];
        return { items, questions, counts: { all: questions.length }, sela_resume_runs: [] };
      }
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (/\/customers\/(11|12)\/tasks$/.test(call.url)) return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      if (call.method === 'POST' && call.url === '/api/customers/11/follow_history') {
        await held.promise;
        aResolved = true;
        return { success: true, id: 507, resolved_inbox_item_id: 4, completed_task: null, undo_token: 'undo-7', activity: { id: 507, customer_id: 11 } };
      }
      return {};
    });
    await win.loadInbox();
    await openLetter(win, 4);
    assert.equal(assignButton(win).textContent.trim(), '归到 虚构客户 A');
    clickInline(win, assignButton(win));
    await flush(10);
    assert.equal(followCalls(calls).length, 1);
    await openLetter(win, 6);
    assert.equal(letter(win).id, 'inbox-question-6');
    held.resolve();
    await flush(24);
    assert.equal(letter(win).id, 'inbox-question-6', '旧响应到达后仍停留在当前来信');
    assert.equal(assignButton(win).textContent.trim(), '归到 虚构客户 B');
    assert.equal(win.document.querySelectorAll('#dialogueList .dialogue-row').length, 1);
    assert.equal(win.document.querySelector('#dialogueList .dialogue-row').dataset.dialogueId, 'question:6');
    assert.ok(toasts(win).some((text) => /已归到 虚构客户 A/.test(text)));
    assert.equal(followCalls(calls).length, 1);
  });

  // ---- 9. 阅读位置保留与 Enter 走原入口 ----
  await runCase('scroll-position-and-enter', async () => {
    const item = makeItem(4);
    const question = makeQuestion(4);
    let reason = '发件邮箱';
    let opened = [];
    const { win, calls } = createApp(async (call) => {
      if (call.url === '/api/inbox') {
        const next = makeQuestion(4, { suggested_customer: { customer_id: 11, company: '虚构客户 A', reason } });
        return { items: [item], questions: [next], counts: { all: 1 }, sela_resume_runs: [] };
      }
      if (call.url === '/api/inbox/threads?status=all&limit=200') return { threads: [], counts: { awaiting_human: 0 } };
      if (call.url === '/api/customers/11/tasks') return { tasks: [], next_task: null, task_completion_contract: 'explicit-v1', inbox_assign_contract: 'single-evidence-v1' };
      return {};
    });
    await win.loadInbox();
    await openLetter(win, 4);
    assert.ok(assignButton(win));
    const card = win.document.querySelector('#dialogueThreadPane .inbox-lightbox');
    card.scrollTop = 140;
    win.inboxState.questions[0].suggested_customer.reason = '官网域名';
    win.refreshDesktopInboxLetterView(4);
    assert.match(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest').textContent, /依据：官网域名/);
    assert.equal(card.scrollTop, 140, '重绘后保留阅读位置');
    reason = '公司';
    card.scrollTop = 180;
    await win.loadInbox();
    assert.match(win.document.querySelector('#dialogueThreadPane .inbox-letter-suggest').textContent, /依据：公司/);
    assert.equal(card.scrollTop, 180, 'Inbox 刷新重绘后保留阅读位置');

    win.openDesktopInboxRecord = (id) => { opened.push(Number(id)); };
    const recordButton = win.document.querySelector('#dialogueThreadPane .inbox-record-btn');
    recordButton.onclick = function () { win.openDesktopInboxRecord(4); };
    const event = new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    win.document.body.dispatchEvent(event);
    assert.deepEqual(opened, [4], 'Enter 仍打开原记录入口');
    assert.equal(followCalls(calls).length, 0, 'Enter 不得触发快捷写入');
  });

  for (const dom of windows) { try { dom.window.close(); } catch (e) {} }
  if (process.exitCode) {
    console.error('desktop letter assign regression: FAILED');
    process.exit(1);
  }
  console.log('desktop letter assign regression: OK');
  process.exit(0);
})();
