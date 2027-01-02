/*
 * Real-browser reproduction: desktop single-letter quick assignment (007).
 *
 * Runs in the Playwright Chromium pinned by browser-extension/package-lock.json.
 * It uses only loopback Trosa servers with throwaway SQLite databases and
 * fictional customers/captures; no production database, mailbox, or send path.
 *
 * Usage (see docs/REAL_BROWSER_REPRO.md):
 *   node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18192 \
 *     --label after --out docs/repro/inbox-letter-quick-assign/after --mode expect-quick
 *   node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18191 \
 *     --label after-old-service --out docs/repro/inbox-letter-quick-assign/after-old-service \
 *     --mode expect-degraded
 *   node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18193 \
 *     --label after-explicit-v1-only --out docs/repro/inbox-letter-quick-assign/after-explicit-v1-only \
 *     --mode expect-degraded
 *
 * Exit codes: 0 all checks pass, 20 at least one check fails (the defect is
 * present), 21 infrastructure failure (server unreachable, browser missing).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = {
    url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18190',
    label: 'run',
    out: '',
    mode: 'expect-quick',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--url') { options.url = value; i += 1; }
    else if (key === '--label') { options.label = value; i += 1; }
    else if (key === '--out') { options.out = value; i += 1; }
    else if (key === '--mode') { options.mode = value; i += 1; }
    else throw new Error(`unknown argument: ${key}`);
  }
  if (!options.out) throw new Error('--out <directory> is required (evidence is saved there)');
  if (options.mode !== 'expect-quick' && options.mode !== 'expect-degraded') {
    throw new Error('--mode must be expect-quick or expect-degraded');
  }
  return options;
}

function loadPlaywright() {
  try {
    return require(path.join(ROOT, 'browser-extension', 'node_modules', 'playwright'));
  } catch (error) {
    console.error('Playwright 未安装：请在 browser-extension 执行 npm ci');
    process.exit(EXIT_INFRA);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 3000 },
  ).catch(() => {});
  await page.waitForTimeout(250);
}

function parseBody(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch (error) { return { _raw: String(text).slice(0, 300) }; }
}

function pathOf(url) {
  try { return new URL(url).pathname; } catch (error) { return String(url); }
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  await context.addInitScript(() => { window.trosaDesktop = { isDesktop: true, platform: 'darwin' }; });
  const helperContext = await browser.newContext({ locale: 'zh-CN' });
  const page = await context.newPage();
  const requests = [];
  const checks = report.checks;
  const check = (id, title, pass, detail) => {
    const item = { id, title, pass: !!pass, detail: detail === undefined ? '' : String(detail) };
    checks.push(item);
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${id}  —  ${title}\n        ${item.detail}`);
    return item.pass;
  };
  const shot = async (name) => {
    const file = path.join(outDir, name);
    await settle(page);
    await page.screenshot({ path: file });
    report.screenshots.push(name);
  };
  const unauthorized = report.unauthorizedPaths;
  page.on('response', (response) => {
    if (response.status() === 401) unauthorized.push(pathOf(response.url()));
  });
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 300)));
  page.on('request', (request) => {
    if (request.method() === 'GET') return;
    const pathname = pathOf(request.url());
    if (!/^\/api\/(customers\/\d+\/follow_history|undo\/[^/]+|inbox\/\d+\/decide)$/.test(pathname)) return;
    const headers = request.headers();
    const entry = {
      method: request.method(),
      path: pathname,
      idempotencyKey: headers['idempotency-key'] || '',
      contentType: headers['content-type'] || '',
      body: parseBody(request.postData()),
      at: new Date().toISOString(),
    };
    requests.push(entry);
    report.network.requests.push(entry);
  });

  async function mainApi(url, method, body) {
    return page.evaluate(async ({ url, method, body }) => {
      const res = await fetch(url, {
        method: method || 'GET',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      let data = null;
      try { data = await res.json(); } catch (error) {}
      return { status: res.status, data };
    }, { url, method, body });
  }

  async function helperApi(method, url, body, extraHeaders) {
    const res = await helperContext.request.fetch(options.url + url, {
      method,
      headers: Object.assign({}, extraHeaders || {}),
      data: body === undefined ? undefined : body,
    });
    let data = null;
    try { data = await res.json(); } catch (error) {}
    return { status: res.status(), data };
  }

  async function createCustomer(company, name, country) {
    const res = await helperApi('POST', '/api/customers', { company, name, country });
    if (res.status !== 201 || !res.data || !res.data.id) throw new Error('创建虚构客户失败：' + JSON.stringify(res.data).slice(0, 200));
    return Number(res.data.id);
  }

  async function addContact(customerId, name, email, primary) {
    const res = await helperApi('POST', `/api/customers/${customerId}/contacts`, {
      name, email, is_primary: primary ? 1 : 0,
    });
    if (![200, 201].includes(res.status) || !res.data || !res.data.contact_id) {
      throw new Error('创建虚构联系人失败：' + JSON.stringify(res.data).slice(0, 200));
    }
    return Number(res.data.contact_id);
  }

  let runTag = '';

  async function createCapture(from, subject, body, receivedAt, messageId) {
    const res = await helperApi('POST', '/api/integrations/sela/inbox-captures', {
      message: {
        id: messageId,
        from,
        subject,
        body,
        received_at: receivedAt,
        thread_id: 'thread-' + messageId,
      },
    });
    if (res.status !== 200 || !res.data || !res.data.inbox_item_id) {
      throw new Error('创建虚构来信失败：' + JSON.stringify(res.data).slice(0, 200));
    }
    return Number(res.data.inbox_item_id);
  }

  async function seedCapture(customerId, key, dateTime, body) {
    const email = `buyer-${key.toLowerCase()}-${runTag}@example.com`;
    const contactId = await addContact(customerId, `Buyer ${key}`, email, false);
    const itemId = await createCapture(
      `Buyer ${key} <${email}>`,
      `虚构询盘 ${key}`,
      body,
      dateTime,
      `msg-${key}-${runTag}`,
    );
    return { key, itemId, email, contactId, body, date: dateTime.slice(0, 10), token: 'REF-' + key.toUpperCase() + '-' + runTag };
  }

  async function inboxSnapshot() {
    const res = await helperApi('GET', '/api/inbox');
    if (res.status !== 200 || !res.data) throw new Error('读取 /api/inbox 失败：' + res.status);
    return res.data;
  }

  async function followRows(customerId) {
    const res = await helperApi('GET', `/api/customers/${customerId}/follow_history`);
    if (res.status !== 200 || !Array.isArray(res.data)) throw new Error('读取时间线失败：' + res.status);
    return res.data;
  }

  async function tasksOf(customerId) {
    const res = await helperApi('GET', `/api/customers/${customerId}/tasks`);
    if (res.status !== 200 || !res.data) throw new Error('读取待办失败：' + res.status);
    return res.data;
  }

  async function outreachOf(customerId) {
    const res = await helperApi('GET', `/api/customers/${customerId}/outreach`);
    return Array.isArray(res.data) ? res.data : ((res.data && res.data.items) || []);
  }

  async function customerCount() {
    const res = await helperApi('GET', '/api/customers?view=all&sort=updated_at&order=desc');
    const list = (res.data && res.data.customers) || [];
    return list.length;
  }

  async function reminderOf(reminderId) {
    const res = await helperApi('GET', `/api/reminders/${reminderId}`);
    return res.data || {};
  }

  async function refreshInbox() {
    await page.evaluate(() => loadInbox());
    await page.waitForTimeout(500);
  }

  async function openInbox() {
    const active = await page.evaluate(() => !!document.querySelector('#page-dialogue.active'));
    if (!active) {
      const nav = page.locator('[data-desktop-page="dialogue"]').first();
      if (await nav.count()) await nav.click();
      else {
        await page.click('#roomBrand');
        await page.waitForTimeout(350);
        await page.click('#roomIndex [data-nav-page="inbox"]');
      }
    }
    await page.waitForSelector('#page-dialogue.active', { timeout: 8000 });
    await page.waitForTimeout(600);
  }

  async function openRow(itemId) {
    const isNarrowThreadOpen = await page.evaluate(() => {
      const pageEl = document.getElementById('page-dialogue');
      return window.innerWidth <= 900 && pageEl && pageEl.classList.contains('dialogue-thread-open');
    });
    if (isNarrowThreadOpen) {
      await page.click('#dialogueThreadPane .inbox-letter-back, #dialogueThreadPane .dialogue-state-back').catch(() => {});
      await page.waitForTimeout(450);
    }
    const selector = `[data-dialogue-id="question:${itemId}"]`;
    await page.waitForSelector(selector, { state: 'attached', timeout: 8000 });
    await page.click(selector);
    await page.waitForSelector(`#inbox-question-${itemId}`, { state: 'visible', timeout: 8000 });
    await page.waitForTimeout(450);
  }

  async function letterSnapshot(itemId) {
    return page.evaluate((id) => {
      const pane = document.getElementById('dialogueThreadPane');
      const card = document.getElementById('inbox-question-' + id);
      const letter = pane && pane.querySelector('.inbox-letter');
      const isLetter = !!(letter && card && letter.id === 'inbox-question-' + id);
      const scope = isLetter ? letter : card;
      const buttons = scope ? Array.from(scope.querySelectorAll('button')).map((button) => ({
        cls: button.className,
        text: (button.textContent || '').trim(),
        disabled: !!button.disabled,
        visible: button.getClientRects().length > 0,
      })) : [];
      return {
        hasCard: !!card,
        isLetter,
        isRegularCard: !!(card && card.classList.contains('inbox-question-active') && !card.classList.contains('inbox-letter')),
        sender: (letter && letter.querySelector('.inbox-letter-sender')?.textContent || '').trim(),
        tag: (letter && letter.querySelector('.inbox-letter-tag')?.textContent || '').trim(),
        bodyText: (letter && letter.querySelector('.inbox-letter-body')?.textContent || '').replace(/\s+/g, ' ').trim(),
        suggestText: (letter && letter.querySelector('.inbox-letter-suggest')?.textContent || '').replace(/\s+/g, ' ').trim(),
        assignState: (letter && letter.querySelector('.inbox-letter-decide')?.dataset.assignState || ''),
        assignText: (letter && letter.querySelector('.inbox-assign-btn')?.textContent || '').trim(),
        assignDisabled: !!(letter && letter.querySelector('.inbox-assign-btn')?.disabled),
        archiveDisabled: !!(letter && letter.querySelector('.inbox-quiet-action')?.disabled),
        recordDisabled: !!(letter && letter.querySelector('.inbox-record-btn')?.disabled),
        manualUndoText: (letter && letter.querySelector('.inbox-assign-undo-btn')?.textContent || '').trim(),
        recordText: (letter && letter.querySelector('.inbox-record-btn')?.textContent || '').trim(),
        archiveText: (letter && letter.querySelector('.inbox-quiet-action')?.textContent || '').trim(),
        buttons,
        cardText: (card ? card.textContent : '').replace(/\s+/g, ' ').trim().slice(0, 500),
      };
    }, itemId);
  }

  async function toastTexts() {
    return page.evaluate(() => Array.from(document.querySelectorAll('#toastContainer .toast, .desk-receipt'))
      .map((node) => (node.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean));
  }

  async function waitForText(pattern, timeout) {
    return page.waitForFunction((source) => {
      const re = new RegExp(source);
      return Array.from(document.querySelectorAll('#toastContainer .toast, .desk-receipt, #dialogueThreadPane .inbox-letter'))
        .some((node) => re.test((node.textContent || '').replace(/\s+/g, ' ')));
    }, pattern, { timeout: timeout || 6000 }).then(() => true, () => false);
  }

  async function loginAndOpenInbox() {
    await page.goto(options.url + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    const login = await mainApi('/api/auth/login', 'POST', { user: 'hamid' });
    if (login.status !== 200) throw new Error('测试账号登录失败：HTTP ' + login.status);
    const helperLogin = await helperContext.request.post(options.url + '/api/auth/login', { data: { user: 'hamid' } });
    if (helperLogin.status() !== 200) throw new Error('辅助会话登录失败：HTTP ' + helperLogin.status());
    await page.goto(options.url + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(2400);
    if (await page.locator('#whatsNewModal.show').isVisible().catch(() => false)) {
      await page.click('#whatsNewDismissButton');
      await page.waitForTimeout(300);
    }
  }

  async function waitForAssignButton(timeout) {
    return page.waitForSelector('#dialogueThreadPane .inbox-assign-btn', { state: 'visible', timeout: timeout || 5000 })
      .then(() => true, () => false);
  }

  async function clearTransient() {
    await page.waitForFunction(
      () => !document.querySelector('.desk-receipt') && !document.querySelector('#toastContainer .toast'),
      null,
      { timeout: 9000 },
    ).catch(() => {});
    await page.waitForTimeout(120);
  }

  runTag = String(Date.now()).slice(-7);

  try {
    await loginAndOpenInbox();

    if (options.mode === 'expect-degraded') {
      await runDegradedScenario();
      return;
    }

    // ---- Initial fictional A/B, an overdue task on A, and one letter for each ----
    const A = await createCustomer(`虚构亚克力采购 A ${runTag}`, 'Ana', 'Spain');
    const B = await createCustomer(`虚构包装 B ${runTag}`, 'Bruno', 'Italy');
    const taskARes = await helperApi('POST', `/api/customers/${A}/tasks`, {
      title: `到期待办 A ${runTag}`, due_date: '2026-04-01', reason: '核对报价',
    });
    if (taskARes.status !== 201 || !taskARes.data || !taskARes.data.id) {
      throw new Error('创建 A 的到期待办失败：' + JSON.stringify(taskARes.data).slice(0, 200));
    }
    const taskA = Number(taskARes.data.id);
    const A1 = await seedCapture(A, 'A1', '2026-04-02 09:00:00', `REF-A1-${runTag} 想采购 5mm 透明亚克力板 200 张，请报价并确认交期。`);
    const B1 = await seedCapture(B, 'B1', '2026-04-03 10:00:00', `REF-B1-${runTag} 需要 3mm 透明亚克力板 100 张，请报价。`);

    await page.goto(options.url + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(2400);
    if (await page.locator('#whatsNewModal.show').isVisible().catch(() => false)) {
      await page.click('#whatsNewDismissButton');
      await page.waitForTimeout(300);
    }
    await openInbox();
    await refreshInbox();
    report.evidence.fixtures = { A, B, taskA, A1, B1 };

    // ---- 1. Main success: single-letter suggestion, explicit record, undo ----
    await openRow(A1.itemId);
    await waitForAssignButton(5000);
    const mainSnap = await letterSnapshot(A1.itemId);
    const mainTasksProbe = await tasksOf(A);
    report.evidence.mainBefore = mainSnap;
    report.evidence.mainContractProbe = mainTasksProbe;
    if (!mainSnap.isLetter) {
      // Baseline f4f34a1e never enters the single-letter view for real identity
      // questions because their response_schema carries the customer_picker field.
      check('letter-view', '桌面待归属单封来信进入单封信件视图', false,
        `基线显示普通卡（无 .inbox-letter）：${mainSnap.cardText.slice(0, 160)}`);
      check('letter-suggestion', '信件视图展示服务端建议客户和理由', false,
        '单封视图不存在，无法在信件里展示建议');
      check('letter-quick-assign', '信件视图提供一次点击的「归到 ××」', false,
        '无 .inbox-assign-btn，普通卡只有旧快捷确认');
      await shot('01-before-regular-card.png');
      const oldQuick = page.locator('#dialogueThreadPane .inbox-options button', { hasText: '归到' }).first();
      const observation = { oldQuickButtonPresent: false };
      if (await oldQuick.count()) {
        observation.oldQuickButtonPresent = true;
        observation.oldQuickButtonText = (await oldQuick.textContent() || '').trim();
        const beforeIndex = requests.length;
        const followBefore = await followRows(A);
        const reminderBefore = await reminderOf(taskA);
        await Promise.all([
          page.waitForResponse((response) => response.request().method() === 'POST' && /\/follow_history$/.test(pathOf(response.url()))).catch(() => null),
          oldQuick.click(),
        ]);
        await page.waitForTimeout(1200);
        const newRequests = requests.slice(beforeIndex);
        const oldPost = newRequests.find((entry) => /\/follow_history$/.test(entry.path)) || null;
        const followAfter = await followRows(A);
        const reminderAfter = await reminderOf(taskA);
        const inboxAfter = await inboxSnapshot();
        observation.request = oldPost;
        observation.requestHasCompleteTaskId = !!(oldPost && oldPost.body && Object.prototype.hasOwnProperty.call(oldPost.body, 'complete_task_id'));
        observation.requestHasIdempotencyKey = !!(oldPost && oldPost.idempotencyKey);
        observation.taskDoneBefore = Number(reminderBefore.is_done || 0);
        observation.taskDoneAfter = Number(reminderAfter.is_done || 0);
        observation.timelineBefore = followBefore.length;
        observation.timelineAfter = followAfter.length;
        observation.inboxStillOpen = !!(inboxAfter.items || []).some((item) => Number(item.id) === A1.itemId);
        report.evidence.beforeBaseline = observation;
        await shot('02-before-old-quick-write.png');
      }
      report.baseline = true;
      return;
    }

    check('letter-view', '桌面待归属单封来信进入单封信件视图', mainSnap.isLetter,
      `信件 id=${mainSnap.isLetter ? 'inbox-question-' + A1.itemId : '无'}，发件人=${mainSnap.sender}`);
    check('letter-suggestion', '信件视图展示服务端建议客户和理由',
      /建议归到/.test(mainSnap.suggestText) && mainSnap.suggestText.includes(`虚构亚克力采购 A ${runTag}`) && /依据：发件邮箱/.test(mainSnap.suggestText),
      mainSnap.suggestText);
    check('letter-suggestion-not-confirmed', '区分建议与已确认归属',
      mainSnap.tag === '待归属' && !/已归到/.test(mainSnap.cardText),
      `标签=${mainSnap.tag}；卡片未写已归到`);
    check('letter-quick-button', '信件视图提供一次点击的「归到 ××」',
      mainSnap.assignText === `归到 虚构亚克力采购 A ${runTag}` && !mainSnap.assignDisabled,
      `按钮=${mainSnap.assignText}；选客户=${mainSnap.recordText}；归档=${mainSnap.archiveText}`);
    check('main-dual-contract', '服务端同时声明 explicit-v1 与 single-evidence-v1 才开放快捷入口',
      mainTasksProbe.task_completion_contract === 'explicit-v1' &&
        mainTasksProbe.inbox_assign_contract === 'single-evidence-v1' &&
        mainSnap.assignText === `归到 虚构亚克力采购 A ${runTag}`,
      JSON.stringify({ task_completion_contract: mainTasksProbe.task_completion_contract, inbox_assign_contract: mainTasksProbe.inbox_assign_contract }).slice(0, 200));
    check('letter-keeps-original-entries', '保留选客户与归档原入口',
      mainSnap.recordText === '选客户' && mainSnap.archiveText === '归档',
      `选客户=${mainSnap.recordText}；归档=${mainSnap.archiveText}`);
    await shot('01-letter-suggestion.png');

    const inboxBeforeMain = await inboxSnapshot();
    const captureItem = (inboxBeforeMain.items || []).find((item) => Number(item.id) === A1.itemId) || {};
    const captureContent = String(captureItem.capture_content || '');
    const beforeMain = {
      followA: await followRows(A),
      tasksA: await tasksOf(A),
      reminderA: await reminderOf(taskA),
      outreachA: await outreachOf(A),
      customers: await customerCount(),
      followB: await followRows(B),
      tasksB: await tasksOf(B),
      outreachB: await outreachOf(B),
    };
    const beforeMainIndex = requests.length;
    const followResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST' && /\/follow_history$/.test(pathOf(response.url())));
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const followResponse = await followResponsePromise;
    const followResponseJson = await followResponse.json();
    const receiptShown = await waitForText(`已归到 虚构亚克力采购 A ${runTag}`, 6000);
    await page.waitForFunction((id) => !document.querySelector(`[data-dialogue-id="question:${id}"]`), A1.itemId, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(250);
    const mainRequests = requests.slice(beforeMainIndex);
    const mainPost = mainRequests.find((entry) => /\/follow_history$/.test(entry.path)) || null;
    const mainPostBody = (mainPost && mainPost.body) || {};
    const mainKey = (mainPost && mainPost.idempotencyKey) || '';
    check('main-single-write', '一次明确点击只发起一次 follow_history 写入',
      mainRequests.filter((entry) => /\/follow_history$/.test(entry.path)).length === 1 && followResponse.status() === 200,
      `POST 次数=${mainRequests.filter((entry) => /\/follow_history$/.test(entry.path)).length}；状态=${followResponse.status()}`);
    check('main-request-contract', '写入请求带 inbox_item_id、complete_task_id:null、inbox_assign_contract 与幂等键',
      mainPostBody.inbox_item_id === A1.itemId && Object.prototype.hasOwnProperty.call(mainPostBody, 'complete_task_id') &&
        mainPostBody.complete_task_id === null && mainPostBody.inbox_assign_contract === 'single-evidence-v1' &&
        /^inbox-assign-\d+-[A-Za-z0-9-]+$/.test(mainKey) &&
        mainPostBody.activity_content === captureContent && mainPostBody.source === 'gmail' &&
        mainPostBody.follow_date === A1.date && mainPostBody.activity_type === 'email' && mainPostBody.direction === 'inbound' &&
        mainPostBody.contact_id === null,
      `key=${mainKey}；body=${JSON.stringify(mainPostBody).slice(0, 420)}`);
    check('main-response-contract', '服务端回执确认解析来信且未完成待办',
      followResponseJson.success === true && Number(followResponseJson.resolved_inbox_item_id) === A1.itemId &&
        followResponseJson.completed_task === null && !!followResponseJson.undo_token &&
        Number((followResponseJson.activity || {}).customer_id) === A,
      JSON.stringify({ resolved_inbox_item_id: followResponseJson.resolved_inbox_item_id, completed_task: followResponseJson.completed_task, undo_token: !!followResponseJson.undo_token, customer_id: (followResponseJson.activity || {}).customer_id }).slice(0, 300));
    check('main-receipt', '成功后显示回执并提供撤销入口',
      receiptShown && (await page.locator('.desk-receipt button', { hasText: '撤销' }).count()) > 0,
      (await toastTexts()).join(' | '));
    await shot('02-success-receipt-undo.png');

    const followAfterMain = await followRows(A);
    const mainRow = followAfterMain.find((row) => String(row.source_reference || '') === 'idem:' + mainKey) || null;
    const tasksAfterMain = await tasksOf(A);
    const reminderAfterMain = await reminderOf(taskA);
    const outreachAfterMain = await outreachOf(A);
    const customersAfterMain = await customerCount();
    const followBAfterMain = await followRows(B);
    const tasksBAfterMain = await tasksOf(B);
    const inboxAfterMain = await inboxSnapshot();
    check('main-timeline-row', '时间线只新增一条 A 的记录，正文/来源/日期/幂等关联正确',
      followAfterMain.length === beforeMain.followA.length + 1 && !!mainRow &&
        String(mainRow.content || '').includes(`REF-A1-${runTag}`) && String(mainRow.content || '').includes(A1.email) &&
        mainRow.source === 'gmail' && String(mainRow.follow_date || '').slice(0, 10) === A1.date &&
        mainRow.related_task_id == null,
      mainRow ? JSON.stringify({ content: String(mainRow.content).slice(0, 120), source: mainRow.source, follow_date: mainRow.follow_date, source_reference: mainRow.source_reference, related_task_id: mainRow.related_task_id }) : '未找到记录');
    check('main-task-stays-open', 'A 的到期待办仍打开，无新增待办',
      Number(reminderAfterMain.is_done || 0) === 0 &&
        tasksAfterMain.tasks.length === beforeMain.tasksA.tasks.length &&
        tasksAfterMain.tasks.some((task) => Number(task.id) === taskA && Number(task.is_done || 0) === 0),
      `reminder.is_done=${reminderAfterMain.is_done}；任务数 ${beforeMain.tasksA.tasks.length}→${tasksAfterMain.tasks.length}`);
    check('main-no-side-effects', '不新增客户、不发信、B 不受影响',
      customersAfterMain === beforeMain.customers &&
        outreachAfterMain.length === beforeMain.outreachA.length &&
        followBAfterMain.length === beforeMain.followB.length &&
        tasksBAfterMain.tasks.length === beforeMain.tasksB.tasks.length &&
        (inboxAfterMain.items || []).some((item) => Number(item.id) === B1.itemId) &&
        !(inboxAfterMain.items || []).some((item) => Number(item.id) === A1.itemId),
      `客户 ${beforeMain.customers}→${customersAfterMain}；A 外联 ${beforeMain.outreachA.length}→${outreachAfterMain.length}；B 时间线 ${beforeMain.followB.length}→${followBAfterMain.length}；B 来信仍开`);
    check('main-list-synced', '待处理列表同步移除已归属来信',
      (await page.locator(`[data-dialogue-id="question:${A1.itemId}"]`).count()) === 0 && receiptShown,
      `列表已无 question:${A1.itemId}`);

    const undoPromise = page.waitForResponse((response) => response.request().method() === 'POST' && pathOf(response.url()).startsWith('/api/undo/'));
    await page.click('.desk-receipt button');
    const undoResponse = await undoPromise;
    const undoShown = await waitForText('已撤销归属，来信回到待归属', 5000);
    await page.waitForTimeout(700);
    const followAfterUndo = await followRows(A);
    const reminderAfterUndo = await reminderOf(taskA);
    const inboxAfterUndo = await inboxSnapshot();
    check('main-undo', '撤销恢复来信与时间线，待办保持打开',
      undoResponse.status() === 200 && undoShown &&
        followAfterUndo.length === beforeMain.followA.length &&
        Number(reminderAfterUndo.is_done || 0) === 0 &&
        (inboxAfterUndo.items || []).some((item) => Number(item.id) === A1.itemId) &&
        (await page.locator(`[data-dialogue-id="question:${A1.itemId}"]`).count()) > 0,
      `undo=${undoResponse.status()}；时间线 ${followAfterMain.length}→${followAfterUndo.length}；来信回列表`);
    report.evidence.mainSuccess = {
      request: mainPost,
      response: {
        status: followResponse.status(),
        success: followResponseJson.success,
        resolved_inbox_item_id: followResponseJson.resolved_inbox_item_id,
        completed_task: followResponseJson.completed_task,
        undo_token: followResponseJson.undo_token ? 'present' : '',
        activity_customer_id: (followResponseJson.activity || {}).customer_id,
      },
      timelineBefore: beforeMain.followA,
      timelineAfter: followAfterMain,
      timelineAfterUndo: followAfterUndo,
      tasksBefore: beforeMain.tasksA,
      tasksAfter: tasksAfterMain,
      reminderBefore: beforeMain.reminderA,
      reminderAfter: reminderAfterMain,
      outreachBefore: beforeMain.outreachA.length,
      outreachAfter: outreachAfterMain.length,
      customersBefore: beforeMain.customers,
      customersAfter: customersAfterMain,
      followBAfter: followBAfterMain,
    };

    // ---- 2. No suggestion: keep the regular card ----
    const noSugEmail = `unknown-${runTag}@example.com`;
    const noSugWritesBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const noSugId = await createCapture(`Unknown Sender <${noSugEmail}>`, '虚构无建议来信',
      `REF-NOSUG-${runTag} 想了解亚克力板，请报价。`, '2026-04-04 08:00:00', `msg-nosug-${runTag}`);
    await refreshInbox();
    await openRow(noSugId);
    await page.waitForTimeout(600);
    const noSugSnap = await letterSnapshot(noSugId);
    const noSugWritesAfter = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    check('no-suggestion-original-flow', '无建议待归属来信保持普通卡原流程',
      noSugSnap.isRegularCard && !noSugSnap.isLetter && noSugSnap.assignText === '' &&
        /选择客户并记录/.test(noSugSnap.cardText) && /不是客户沟通/.test(noSugSnap.cardText),
      noSugSnap.cardText.slice(0, 220));
    check('no-suggestion-no-write', '仅查看无建议来信不产生写入',
      noSugWritesAfter === noSugWritesBefore &&
        (await inboxSnapshot()).items.some((item) => Number(item.id) === noSugId),
      `follow_history ${noSugWritesBefore}→${noSugWritesAfter}`);

    // ---- 3. Multi-evidence after reading: block unsafe quick write, show full review ----
    const A6 = await seedCapture(A, 'A6', '2026-04-05 09:00:00', `REF-A6-${runTag} 想采购 4mm 透明亚克力板 60 张，请报价。`);
    await refreshInbox();
    await openRow(A6.itemId);
    await waitForAssignButton(5000);
    const beforeMulti = await letterSnapshot(A6.itemId);
    const beforeMultiWrites = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    await createCapture(`Buyer A6 <${A6.email}>`, '虚构补充来信 A6B',
      `REF-A6B-${runTag} 补充：还需要 6mm 透明亚克力板 20 张。`, '2026-04-05 11:00:00', `msg-A6B-${runTag}`);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const multiBlocked = await waitForText('已有新的相关证据', 4000);
    await page.waitForTimeout(600);
    const afterMultiClickWrites = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    await refreshInbox();
    await page.waitForTimeout(500);
    const multiSnap = await letterSnapshot(A6.itemId);
    const followAfterMulti = await followRows(A);
    check('multi-evidence-blocked', '读后变多证据：明确报告并阻止快捷写入',
      beforeMulti.isLetter && multiBlocked && afterMultiClickWrites === beforeMultiWrites &&
        !followAfterMulti.some((row) => String(row.content || '').includes(`REF-A6-${runTag}`)) &&
        (await inboxSnapshot()).items.some((item) => Number(item.id) === A6.itemId),
      `toast=${(await toastTexts()).filter((text) => /证据/.test(text)).join(' | ')}；新增写入=0`);
    check('multi-evidence-full-review', '多证据事项切回完整审核卡',
      multiSnap.isRegularCard && !multiSnap.isLetter && multiSnap.assignText === '' &&
        multiSnap.cardText.includes(`REF-A6-${runTag}`) && multiSnap.cardText.includes(`REF-A6B-${runTag}`),
      multiSnap.cardText.slice(0, 240));
    await shot('04-multi-evidence-review.png');

    // ---- 4. Suggestion invalidated after render ----
    const B2 = await createCustomer(`虚构包装 B2 ${runTag}`, 'Bianca', 'France');
    const A5 = await seedCapture(A, 'A5', '2026-04-05 08:00:00', `REF-A5-${runTag} 想采购 5mm 透明亚克力板 45 张，请报价。`);
    await refreshInbox();
    await openRow(A5.itemId);
    await waitForAssignButton(5000);
    const invalidBefore = await letterSnapshot(A5.itemId);
    const invalidWritesBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const movedEmail = `buyer-a5-moved-${runTag}@example.com`;
    const updateContact = await helperApi('PUT', `/api/contacts/${A5.contactId}`, { email: movedEmail });
    const addB2Contact = await helperApi('POST', `/api/customers/${B2}/contacts`, { name: 'Buyer A5 moved', email: A5.email, is_primary: 1 });
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const invalidBlocked = await waitForText('归属建议已更新', 4000);
    await page.waitForTimeout(1000);
    const invalidWritesAfter = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    await page.waitForFunction((company) => {
      const button = document.querySelector('#dialogueThreadPane .inbox-assign-btn');
      return button && button.textContent.includes(company);
    }, `虚构包装 B2 ${runTag}`, { timeout: 5000 }).catch(() => {});
    const invalidAfter = await letterSnapshot(A5.itemId);
    check('suggestion-invalidated-blocks', '建议在打开后变化：阻止写入并提示重新查看',
      invalidBefore.assignText === `归到 虚构亚克力采购 A ${runTag}` && invalidBlocked &&
        invalidWritesAfter === invalidWritesBefore && updateContact.status === 200 && addB2Contact.status === 201 &&
        !(await followRows(A)).some((row) => String(row.content || '').includes(`REF-A5-${runTag}`)),
      `toast=${(await toastTexts()).filter((text) => /建议/.test(text)).join(' | ')}；联系人更新=${updateContact.status}/${addB2Contact.status}`);
    check('suggestion-invalidated-refreshes', '刷新后按最新服务端建议展示',
      invalidAfter.isLetter && invalidAfter.suggestText.includes(`虚构包装 B2 ${runTag}`) &&
        invalidAfter.assignText === `归到 虚构包装 B2 ${runTag}`,
      invalidAfter.suggestText + ' / ' + invalidAfter.assignText);
    report.evidence.suggestionInvalidated = { before: invalidBefore, after: invalidAfter };

    // ---- 5. Cancel zero write, choose B not A, archive not timeline ----
    const A14 = await seedCapture(A, 'A14', '2026-04-06 08:00:00', `REF-A14-${runTag} 想采购 3mm 透明亚克力板 80 张，请报价。`);
    const A15 = await seedCapture(A, 'A15', '2026-04-06 09:00:00', `REF-A15-${runTag} 想采购 5mm 透明亚克力板 90 张，请报价。`);
    const A16 = await seedCapture(A, 'A16', '2026-04-06 10:00:00', `REF-A16-${runTag} 只是广告通知，不需要记录。`);
    await refreshInbox();
    await openRow(A14.itemId);
    await waitForAssignButton(5000);
    const cancelWritesBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    await page.click('#dialogueThreadPane .inbox-record-btn');
    await page.waitForSelector('#inboxReplyModal', { state: 'visible', timeout: 5000 });
    await page.waitForTimeout(500);
    const modalCancelVisible = await page.locator('#communicationConfirmCustomerPicker').isVisible().catch(() => false);
    await page.click('#inboxReplyModal .modal-footer button:has-text("取消")');
    await page.waitForTimeout(500);
    const cancelWritesAfter = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const cancelInbox = await inboxSnapshot();
    check('choose-cancel-zero-write', '选客户后取消：零写入，来信仍在',
      modalCancelVisible && cancelWritesAfter === cancelWritesBefore &&
        cancelInbox.items.some((item) => Number(item.id) === A14.itemId) &&
        !(await page.locator('#inboxReplyModal').isVisible().catch(() => false)),
      `取消前后面板可见=${modalCancelVisible}；follow_history ${cancelWritesBefore}→${cancelWritesAfter}`);

    await openRow(A15.itemId);
    await waitForAssignButton(5000);
    const inboxBeforeA15 = await inboxSnapshot();
    const a15Capture = (inboxBeforeA15.items || []).find((item) => Number(item.id) === A15.itemId) || {};
    await page.click('#dialogueThreadPane .inbox-record-btn');
    await page.waitForSelector('#inboxReplyModal', { state: 'visible', timeout: 5000 });
    await page.fill('#inboxReplyCustomerSearch', `虚构包装 B ${runTag}`);
    await page.waitForSelector('#inboxReplyCustomerResults .customer-picker-option', { timeout: 5000 });
    await page.click('#inboxReplyCustomerResults .customer-picker-option');
    await page.waitForTimeout(250);
    const pickedCustomer = await page.inputValue('#inboxReplyCustomer');
    await shot('03-modal-choose-b.png');
    const chooseResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST' && /\/follow_history$/.test(pathOf(response.url())));
    await page.click('#saveInboxReplyButton');
    const chooseResponse = await chooseResponsePromise;
    await page.waitForTimeout(1000);
    const followAForChoose = await followRows(A);
    const followBForChoose = await followRows(B);
    const b15Row = followBForChoose.find((row) => String(row.content || '').includes(`REF-A15-${runTag}`)) || null;
    const inboxAfterChoose = await inboxSnapshot();
    check('choose-b-not-a', '改选 B：只记入 B 时间线，不写 A',
      Number(pickedCustomer) === B && pathOf(chooseResponse.url()) === `/api/customers/${B}/follow_history` &&
        chooseResponse.status() === 200 &&
        !followAForChoose.some((row) => String(row.content || '').includes(`REF-A15-${runTag}`)) &&
        !!b15Row && followBForChoose.filter((row) => String(row.content || '').includes(`REF-A15-${runTag}`)).length === 1 &&
        !inboxAfterChoose.items.some((item) => Number(item.id) === A15.itemId) &&
        inboxAfterChoose.items.some((item) => Number(item.id) === B1.itemId),
      `目标客户=${pickedCustomer}（B=${B}）；A 有该记录=${followAForChoose.some((row) => String(row.content || '').includes(`REF-A15-${runTag}`))}；B 记录=${!!b15Row}`);
    report.evidence.chooseB = { pickedCustomer, targetB: B, requestPath: pathOf(chooseResponse.url()), record: b15Row };

    await openRow(A16.itemId);
    await waitForAssignButton(5000);
    const archiveWritesBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    await page.click('#dialogueThreadPane .inbox-quiet-action');
    await page.waitForSelector('#appDialogModal', { state: 'visible', timeout: 5000 });
    await page.click('#appDialogSubmit');
    await page.waitForTimeout(900);
    const archiveRequests = requests.slice(-2);
    const archivePost = archiveRequests.find((entry) => new RegExp(`^/api/inbox/${A16.itemId}/decide$`).test(entry.path)) || null;
    const archiveWritesAfter = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const followAAfterArchive = await followRows(A);
    const inboxAfterArchive = await inboxSnapshot();
    check('archive-not-timeline', '归档只关闭来信，不写时间线',
      !!archivePost && archivePost.body && archivePost.body.decision === 'archive' &&
        archiveWritesAfter === archiveWritesBefore &&
        !followAAfterArchive.some((row) => String(row.content || '').includes(`REF-A16-${runTag}`)) &&
        !inboxAfterArchive.items.some((item) => Number(item.id) === A16.itemId),
      `decide=${JSON.stringify(archivePost && archivePost.body)}；follow_history ${archiveWritesBefore}→${archiveWritesAfter}`);

    // ---- 6. Double click: one write ----
    const A13 = await seedCapture(A, 'A13', '2026-04-07 08:00:00', `REF-A13-${runTag} 想采购 5mm 透明亚克力板 33 张，请报价。`);
    await refreshInbox();
    await openRow(A13.itemId);
    await waitForAssignButton(5000);
    const doubleBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const doubleHeld = deferred();
    const doubleRelease = deferred();
    let doubleHeldRequest = null;
    const doubleHandler = async (route) => {
      doubleHeldRequest = {
        key: route.request().headers()['idempotency-key'] || '',
        body: parseBody(route.request().postData()),
      };
      doubleHeld.resolve();
      await doubleRelease.promise;
      await route.continue();
    };
    await page.route('**/api/customers/*/follow_history', doubleHandler);
    await page.evaluate(() => {
      const button = document.querySelector('#dialogueThreadPane .inbox-assign-btn');
      button.click();
      button.click();
    });
    await Promise.race([doubleHeld.promise, sleep(4000)]);
    await page.waitForTimeout(400);
    const doublePostsWhileHeld = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - doubleBefore;
    doubleRelease.resolve();
    const doubleSuccess = await waitForText(`已归到 虚构亚克力采购 A ${runTag}`, 6000);
    await page.waitForTimeout(500);
    await page.unroute('**/api/customers/*/follow_history', doubleHandler);
    const doublePostsAfter = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - doubleBefore;
    const followAfterDouble = await followRows(A);
    check('double-click-single-write', '双击快捷归属只写一次，不重复记录',
      doublePostsWhileHeld === 1 && doublePostsAfter === 1 && doubleSuccess &&
        followAfterDouble.filter((row) => String(row.content || '').includes(`REF-A13-${runTag}`)).length === 1,
      `持有期间 POST=${doublePostsWhileHeld}；最终 POST=${doublePostsAfter}；key=${doubleHeldRequest && doubleHeldRequest.key}`);

    // ---- 7. Switch letter while response is in flight ----
    const A4 = await seedCapture(A, 'A4', '2026-04-07 09:00:00', `REF-A4-${runTag} 想采购 2mm 透明亚克力板 25 张，请报价。`);
    await refreshInbox();
    await openRow(A4.itemId);
    await waitForAssignButton(5000);
    const switchFollowBBefore = (await followRows(B)).length;
    const switchHeld = deferred();
    const switchRelease = deferred();
    let switchHeldRequest = null;
    const switchHandler = async (route) => {
      switchHeldRequest = {
        key: route.request().headers()['idempotency-key'] || '',
        body: parseBody(route.request().postData()),
      };
      switchHeld.resolve();
      await switchRelease.promise;
      await route.continue();
    };
    await page.route('**/api/customers/*/follow_history', switchHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    await Promise.race([switchHeld.promise, sleep(4000)]);
    await openRow(B1.itemId);
    await page.waitForTimeout(400);
    const switchedSnap = await letterSnapshot(B1.itemId);
    switchRelease.resolve();
    const switchSuccess = await waitForText(`已归到 虚构亚克力采购 A ${runTag}`, 6000);
    await page.waitForTimeout(600);
    await page.unroute('**/api/customers/*/follow_history', switchHandler);
    const switchFollowA = await followRows(A);
    const switchFollowB = await followRows(B);
    const switchInbox = await inboxSnapshot();
    const selectedRow = await page.evaluate(() => {
      const row = document.querySelector('.dialogue-row.is-selected');
      return row ? row.dataset.dialogueId : '';
    });
    const currentLetter = await letterSnapshot(B1.itemId);
    check('switch-letter-stale-response', '切信后旧响应不串信：只写 A，不改当前 B 信件与选择',
      switchSuccess && !!switchHeldRequest &&
        switchFollowA.filter((row) => String(row.content || '').includes(`REF-A4-${runTag}`)).length === 1 &&
        switchFollowB.length === switchFollowBBefore &&
        switchInbox.items.some((item) => Number(item.id) === B1.itemId) &&
        !switchInbox.items.some((item) => Number(item.id) === A4.itemId) &&
        selectedRow === `question:${B1.itemId}` && currentLetter.isLetter &&
        currentLetter.sender.includes('Buyer B1') && currentLetter.assignText === `归到 虚构包装 B ${runTag}`,
      `selected=${selectedRow}；当前发件人=${currentLetter.sender}；B 时间线 ${switchFollowBBefore}→${switchFollowB.length}`);

    // ---- 8. Network failure on submit: refresh verifies, then retry reuses the same key ----
    const A9 = await seedCapture(A, 'A9', '2026-04-08 08:00:00', `REF-A9-${runTag} 想采购 6mm 透明亚克力板 18 张，请报价。`);
    await refreshInbox();
    await openRow(A9.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const offlineBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const offlineFollowHandler = async (route) => { await route.abort('failed'); };
    await page.route('**/api/customers/*/follow_history', offlineFollowHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const offlineRetryState = await waitForText('上次提交未写入，可重试', 6000);
    await page.waitForTimeout(350);
    const retrySnap = await letterSnapshot(A9.itemId);
    const offlineWrites = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - offlineBefore;
    await shot('05-offline-retry.png');
    check('offline-verify-shows-retry', '提交断网：先刷新核实，确认未写入才提示可重试，不误报成功',
      offlineRetryState && offlineWrites === 1 && retrySnap.isLetter &&
        /上次提交未写入，可重试/.test(retrySnap.suggestText) &&
        retrySnap.assignText === '重试归属' && !retrySnap.assignDisabled &&
        !retrySnap.archiveDisabled && !retrySnap.recordDisabled &&
        !(await toastTexts()).some((text) => /已归到/.test(text)) &&
        (await followRows(A)).filter((row) => String(row.content || '').includes(`REF-A9-${runTag}`)).length === 0 &&
        (await inboxSnapshot()).items.some((item) => Number(item.id) === A9.itemId),
      `状态=${retrySnap.suggestText}；按钮=${retrySnap.assignText}；POST=${offlineWrites}`);
    await page.unroute('**/api/customers/*/follow_history', offlineFollowHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const offlineSuccess = await waitForText(`已归到 虚构亚克力采购 A ${runTag}`, 6000);
    await page.waitForTimeout(500);
    const offlinePosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).slice(offlineBefore);
    const followAfterOffline = await followRows(A);
    const offlineRow = followAfterOffline.find((row) => String(row.content || '').includes(`REF-A9-${runTag}`)) || null;
    check('offline-retry-writes-once', '重试归属复用原幂等键，只写一次',
      offlineSuccess && offlinePosts.length === 2 &&
        offlinePosts[0].idempotencyKey === offlinePosts[1].idempotencyKey &&
        !!offlineRow && followAfterOffline.filter((row) => String(row.content || '').includes(`REF-A9-${runTag}`)).length === 1 &&
        String(offlineRow.source_reference || '') === 'idem:' + offlinePosts[0].idempotencyKey,
      `POST 数=${offlinePosts.length}；key=${offlinePosts.map((entry) => entry.idempotencyKey).join(' / ')}`);

    // ---- 8b. Retry state restores archive/choose: choosing B writes only B ----
    const A22 = await seedCapture(A, 'A22', '2026-04-08 08:30:00', `REF-A22-${runTag} 想采购 5mm 透明亚克力板 31 张，请报价。`);
    await refreshInbox();
    await openRow(A22.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const retryChooseBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const retryChooseFailHandler = async (route) => { await route.abort('failed'); };
    await page.route('**/api/customers/*/follow_history', retryChooseFailHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const retryChooseState = await waitForText('上次提交未写入，可重试', 6000);
    await page.waitForTimeout(350);
    const retryChooseSnap = await letterSnapshot(A22.itemId);
    check('retry-restores-archive-and-choose', '断网重试态恢复归档与选客户，按钮可点击',
      retryChooseState && retryChooseSnap.isLetter &&
        /上次提交未写入，可重试/.test(retryChooseSnap.suggestText) &&
        retryChooseSnap.assignText === '重试归属' && !retryChooseSnap.assignDisabled &&
        !retryChooseSnap.archiveDisabled && !retryChooseSnap.recordDisabled,
      `状态=${retryChooseSnap.suggestText}；归档禁用=${retryChooseSnap.archiveDisabled}；选客户禁用=${retryChooseSnap.recordDisabled}`);
    await shot('09-retry-state-actions-enabled.png');
    await page.unroute('**/api/customers/*/follow_history', retryChooseFailHandler);
    const followABeforeChooseB = await followRows(A);
    const followBBeforeChooseB = await followRows(B);
    let retryPickedCustomer = '';
    let retryChooseStatus = 0;
    let retryChoosePath = '';
    let retryChoosePosts = [];
    if (!retryChooseSnap.recordDisabled) {
      await page.click('#dialogueThreadPane .inbox-record-btn');
      await page.waitForSelector('#inboxReplyModal', { state: 'visible', timeout: 5000 });
      await page.fill('#inboxReplyCustomerSearch', `虚构包装 B ${runTag}`);
      await page.waitForSelector('#inboxReplyCustomerResults .customer-picker-option', { timeout: 5000 });
      await page.click('#inboxReplyCustomerResults .customer-picker-option');
      await page.waitForTimeout(250);
      retryPickedCustomer = await page.inputValue('#inboxReplyCustomer');
      await shot('10-retry-choose-b-modal.png');
      const retryChooseResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST' && /\/follow_history$/.test(pathOf(response.url())));
      await page.click('#saveInboxReplyButton');
      const retryChooseResponse = await retryChooseResponsePromise;
      retryChooseStatus = retryChooseResponse.status();
      retryChoosePath = pathOf(retryChooseResponse.url());
      await page.waitForTimeout(900);
      retryChoosePosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).slice(retryChooseBefore);
    }
    const followAAfterChooseB = await followRows(A);
    const followBAfterChooseB = await followRows(B);
    const retryAPosts = retryChoosePosts.filter((entry) => entry.path === `/api/customers/${A}/follow_history`);
    const retryBPosts = retryChoosePosts.filter((entry) => entry.path === `/api/customers/${B}/follow_history`);
    const inboxAfterRetryChoose = await inboxSnapshot();
    check('retry-choose-b-writes-only-b', '断网→重试态→改选 B：只写入 B，A 零写入',
      !retryChooseSnap.recordDisabled && Number(retryPickedCustomer) === B &&
        retryChoosePath === `/api/customers/${B}/follow_history` && retryChooseStatus === 200 &&
        retryAPosts.length === 1 && retryBPosts.length === 1 &&
        followAAfterChooseB.length === followABeforeChooseB.length &&
        !followAAfterChooseB.some((row) => String(row.content || '').includes(`REF-A22-${runTag}`)) &&
        followBAfterChooseB.filter((row) => String(row.content || '').includes(`REF-A22-${runTag}`)).length === 1 &&
        !inboxAfterRetryChoose.items.some((item) => Number(item.id) === A22.itemId) &&
        !(await toastTexts()).some((text) => /已归到/.test(text)),
      `目标=${retryPickedCustomer || '未选'}（B=${B}）；A POST=${retryAPosts.length}；B POST=${retryBPosts.length}；A 时间线 ${followABeforeChooseB.length}→${followAAfterChooseB.length}；B 含该记录=${followBAfterChooseB.some((row) => String(row.content || '').includes(`REF-A22-${runTag}`))}`);

    // ---- 8c. Retry state allows archiving: zero timeline write ----
    const A23 = await seedCapture(A, 'A23', '2026-04-08 08:45:00', `REF-A23-${runTag} 只是广告通知，不需要记录。`);
    await refreshInbox();
    await openRow(A23.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const retryArchiveBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const retryArchiveFailHandler = async (route) => { await route.abort('failed'); };
    await page.route('**/api/customers/*/follow_history', retryArchiveFailHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const retryArchiveState = await waitForText('上次提交未写入，可重试', 6000);
    await page.waitForTimeout(350);
    const retryArchiveSnap = await letterSnapshot(A23.itemId);
    await page.unroute('**/api/customers/*/follow_history', retryArchiveFailHandler);
    let retryArchiveDecide = null;
    let retryArchivePostsAfter = 0;
    if (!retryArchiveSnap.archiveDisabled) {
      await page.click('#dialogueThreadPane .inbox-quiet-action');
      await page.waitForSelector('#appDialogModal', { state: 'visible', timeout: 5000 });
      await page.click('#appDialogSubmit');
      const retryArchiveDone = await waitForText('已归档', 5000);
      await page.waitForTimeout(700);
      retryArchivePostsAfter = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - retryArchiveBefore;
      const decideEntry = requests.filter((entry) => entry.path === `/api/inbox/${A23.itemId}/decide`).pop() || null;
      retryArchiveDecide = decideEntry ? { body: decideEntry.body, done: retryArchiveDone } : null;
    }
    const followAAfterRetryArchive = await followRows(A);
    const inboxAfterRetryArchive = await inboxSnapshot();
    check('retry-archive-zero-timeline', '断网→重试态→归档：只关闭来信，时间线零写入',
      retryArchiveState && !retryArchiveSnap.archiveDisabled &&
        !!retryArchiveDecide && retryArchiveDecide.done && retryArchiveDecide.body && retryArchiveDecide.body.decision === 'archive' &&
        retryArchivePostsAfter === 1 &&
        !followAAfterRetryArchive.some((row) => String(row.content || '').includes(`REF-A23-${runTag}`)) &&
        !inboxAfterRetryArchive.items.some((item) => Number(item.id) === A23.itemId),
      `归档按钮禁用=${retryArchiveSnap.archiveDisabled}；decide=${JSON.stringify(retryArchiveDecide && retryArchiveDecide.body)}；follow_history 总数=${retryArchivePostsAfter}（仅失败首试）；时间线含该记录=${followAAfterRetryArchive.some((row) => String(row.content || '').includes(`REF-A23-${runTag}`))}`);

    // ---- 8d. Suggestion changes A -> B while in retry: old retry state is cleared ----
    const B3 = await createCustomer(`虚构包装 B3 ${runTag}`, 'Bella', 'France');
    const A25 = await seedCapture(A, 'A25', '2026-04-08 08:50:00', `REF-A25-${runTag} 想采购 4mm 透明亚克力板 28 张，请报价。`);
    await refreshInbox();
    await openRow(A25.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const suggestionRetryBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const suggestionRetryFailHandler = async (route) => { await route.abort('failed'); };
    await page.route('**/api/customers/*/follow_history', suggestionRetryFailHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const suggestionRetryState = await waitForText('上次提交未写入，可重试', 6000);
    await page.waitForTimeout(350);
    const suggestionRetrySnap = await letterSnapshot(A25.itemId);
    await page.unroute('**/api/customers/*/follow_history', suggestionRetryFailHandler);
    const movedA25Email = `buyer-a25-moved-${runTag}@example.com`;
    const moveA25Contact = await helperApi('PUT', `/api/contacts/${A25.contactId}`, { email: movedA25Email });
    const addA25ToB3 = await helperApi('POST', `/api/customers/${B3}/contacts`, { name: 'Buyer A25 moved', email: A25.email, is_primary: 1 });
    await page.evaluate(() => loadInbox());
    await page.waitForFunction((company) => {
      const button = document.querySelector('#dialogueThreadPane .inbox-assign-btn');
      return button && button.textContent.includes(company);
    }, `虚构包装 B3 ${runTag}`, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);
    const suggestionAfterSnap = await letterSnapshot(A25.itemId);
    const suggestionRetryPostsAfter = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - suggestionRetryBefore;
    check('suggestion-change-clears-retry', '重试态下建议从 A 变 B：清掉旧重试态，按钮与文案一致显示 B',
      suggestionRetryState && suggestionRetrySnap.isLetter && suggestionRetrySnap.assignText === '重试归属' &&
        moveA25Contact.status === 200 && addA25ToB3.status === 201 &&
        suggestionAfterSnap.isLetter && suggestionAfterSnap.assignState === 'idle' &&
        suggestionAfterSnap.assignText === `归到 虚构包装 B3 ${runTag}` &&
        /建议归到/.test(suggestionAfterSnap.suggestText) && suggestionAfterSnap.suggestText.includes(`虚构包装 B3 ${runTag}`) &&
        !/上次提交未写入/.test(suggestionAfterSnap.suggestText) &&
        !suggestionAfterSnap.archiveDisabled && !suggestionAfterSnap.recordDisabled &&
        suggestionRetryPostsAfter === 1,
      `前=${suggestionRetrySnap.assignText}/${suggestionRetrySnap.suggestText}；后=${suggestionAfterSnap.assignText}/${suggestionAfterSnap.suggestText}；POST 总数=${suggestionRetryPostsAfter}（仅失败首试）`);
    await shot('11-suggestion-change-clears-retry.png');
    await helperApi('POST', `/api/inbox/${A25.itemId}/decide`, { decision: 'archive' });
    await refreshInbox();

    // ---- 8e. First request lands late while retry is in flight: single record ----
    const A26 = await seedCapture(A, 'A26', '2026-04-08 08:55:00', `REF-A26-${runTag} 想采购 6mm 透明亚克力板 36 张，请报价。`);
    await refreshInbox();
    await openRow(A26.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const lateBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    let lateFirstRequest = null;
    const lateFirstHandler = async (route) => {
      lateFirstRequest = {
        key: route.request().headers()['idempotency-key'] || '',
        body: parseBody(route.request().postData()),
      };
      await route.abort('failed');
    };
    await page.route('**/api/customers/*/follow_history', lateFirstHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const lateRetryState = await waitForText('上次提交未写入，可重试', 6000);
    await page.waitForTimeout(350);
    await page.unroute('**/api/customers/*/follow_history', lateFirstHandler);
    const lateRetryHeld = deferred();
    const lateRetryRelease = deferred();
    let lateRetryRequest = null;
    let lateRetryResponseStatus = 0;
    let lateRetryResponseBody = null;
    const lateRetryHandler = async (route) => {
      lateRetryRequest = {
        key: route.request().headers()['idempotency-key'] || '',
        body: parseBody(route.request().postData()),
      };
      lateRetryHeld.resolve();
      await lateRetryRelease.promise;
      const response = await route.fetch();
      lateRetryResponseStatus = response.status();
      try { lateRetryResponseBody = await response.json(); } catch (error) { lateRetryResponseBody = null; }
      await route.fulfill({ response });
    };
    await page.route('**/api/customers/*/follow_history', lateRetryHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    await Promise.race([lateRetryHeld.promise, sleep(5000)]);
    const lateFirstSend = lateFirstRequest
      ? await helperApi('POST', `/api/customers/${A}/follow_history`, lateFirstRequest.body, { 'Idempotency-Key': lateFirstRequest.key })
      : { status: 0, data: null };
    lateRetryRelease.resolve();
    const lateSuccess = await waitForText(`已归到 虚构亚克力采购 A ${runTag}`, 6000);
    await page.waitForTimeout(600);
    await page.unroute('**/api/customers/*/follow_history', lateRetryHandler);
    const latePosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).slice(lateBefore);
    const followAfterLate = await followRows(A);
    const lateRows = followAfterLate.filter((row) => String(row.content || '').includes(`REF-A26-${runTag}`));
    const inboxAfterLate = await inboxSnapshot();
    check('late-first-request-single-record', '首个请求迟到落库：重试同键取回原回执，只产生一条记录',
      lateRetryState && !!lateFirstRequest && !!lateRetryRequest &&
        lateRetryRequest.key === lateFirstRequest.key && lateRetryRequest.body && lateFirstRequest.body &&
        JSON.stringify(lateRetryRequest.body) === JSON.stringify(lateFirstRequest.body) &&
        lateFirstSend.status === 200 && lateFirstSend.data && lateFirstSend.data.success === true &&
        lateRetryResponseStatus === 200 && lateRetryResponseBody && lateRetryResponseBody.success === true &&
        lateRetryResponseBody.duplicate === true && lateSuccess &&
        latePosts.length === 2 && lateRows.length === 1 &&
        !inboxAfterLate.items.some((item) => Number(item.id) === A26.itemId),
      `首个 key=${lateFirstRequest && lateFirstRequest.key}；重试 key=${lateRetryRequest && lateRetryRequest.key}；迟到首请求=${lateFirstSend.status}/duplicate=${lateFirstSend.data && lateFirstSend.data.duplicate}；重试响应=${lateRetryResponseStatus}/duplicate=${lateRetryResponseBody && lateRetryResponseBody.duplicate}；时间线记录数=${lateRows.length}`);
    report.evidence.retryRecovery = {
      chooseB: {
        pickedCustomer: retryPickedCustomer,
        targetB: B,
        aPosts: retryAPosts.length,
        bPosts: retryBPosts.length,
        timelineACountBefore: followABeforeChooseB.length,
        timelineACountAfter: followAAfterChooseB.length,
        bRecordPresent: followBAfterChooseB.some((row) => String(row.content || '').includes(`REF-A22-${runTag}`)),
      },
      archive: {
        archiveDisabled: retryArchiveSnap.archiveDisabled,
        decide: retryArchiveDecide,
        followPosts: retryArchivePostsAfter,
        timelineHasRecord: followAAfterRetryArchive.some((row) => String(row.content || '').includes(`REF-A23-${runTag}`)),
      },
      suggestionChange: {
        before: { assignText: suggestionRetrySnap.assignText, suggestText: suggestionRetrySnap.suggestText, state: suggestionRetrySnap.assignState },
        after: { assignText: suggestionAfterSnap.assignText, suggestText: suggestionAfterSnap.suggestText, state: suggestionAfterSnap.assignState },
        followPosts: suggestionRetryPostsAfter,
      },
      lateFirstRequest: {
        firstKey: lateFirstRequest && lateFirstRequest.key,
        retryKey: lateRetryRequest && lateRetryRequest.key,
        firstLateResponse: { status: lateFirstSend.status, duplicate: lateFirstSend.data && lateFirstSend.data.duplicate },
        retryResponse: { status: lateRetryResponseStatus, duplicate: lateRetryResponseBody && lateRetryResponseBody.duplicate },
        timelineRecords: lateRows.length,
        postsFromPage: latePosts.length,
      },
    };

    // ---- 9. Lost receipt: auto verify is read-only; manual refresh replays the same key ----
    const A10 = await seedCapture(A, 'A10', '2026-04-08 09:00:00', `REF-A10-${runTag} 想采购 5mm 透明亚克力板 55 张，请报价。`);
    await refreshInbox();
    await openRow(A10.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const lostBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    let lostFirstKey = '';
    let lostFirstResponse = null;
    let lostReplayKey = '';
    let lostReplayResponse = null;
    const lostReplaySeen = deferred();
    const lostReplayGate = deferred();
    const lostHandler = async (route) => {
      const key = route.request().headers()['idempotency-key'] || '';
      if (!lostFirstKey) {
        lostFirstKey = key;
        const response = await route.fetch();
        lostFirstResponse = await response.json();
        await route.abort('failed');
        return;
      }
      lostReplayKey = key;
      lostReplaySeen.resolve();
      await lostReplayGate.promise;
      const response = await route.fetch();
      lostReplayResponse = await response.json();
      await route.fulfill({ response });
    };
    await page.route('**/api/customers/*/follow_history', lostHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const lostAutoVerified = await waitForText('请点「刷新核实」取回回执', 6000);
    await page.waitForTimeout(1300);
    const lostAutoPosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - lostBefore;
    const lostAutoSnap = await letterSnapshot(A10.itemId);
    const lostAutoReceipt = await page.locator('.desk-receipt').count();
    check('lost-receipt-auto-no-replay', '成功丢回执：自动核实只读，未人工刷新前不自动重放',
      lostAutoVerified && lostAutoPosts === 1 && lostAutoReceipt === 0 &&
        lostAutoSnap.isLetter && /请点「刷新核实」取回回执/.test(lostAutoSnap.suggestText) &&
        lostAutoSnap.assignText === '刷新核实' && !lostAutoSnap.assignDisabled &&
        lostAutoSnap.archiveDisabled && lostAutoSnap.recordDisabled &&
        !lostAutoSnap.manualUndoText &&
        !(await toastTexts()).some((text) => /已归到/.test(text)),
      `自动核实后 POST=${lostAutoPosts}；状态=${lostAutoSnap.suggestText}；按钮=${lostAutoSnap.assignText}`);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    await Promise.race([lostReplaySeen.promise, sleep(5000)]);
    await page.waitForTimeout(300);
    const lostHoldSnap = await letterSnapshot(A10.itemId);
    const lostHoldReceipt = await page.locator('.desk-receipt').count();
    check('lost-receipt-unknown-before-replay', '人工刷新核实触发同键重放；重放前保持未确认，不误报成功',
      lostReplayKey === lostFirstKey && !!lostFirstKey && lostHoldReceipt === 0 &&
        /归属结果尚未确认|正在核实/.test(lostHoldSnap.suggestText) &&
        !(await toastTexts()).some((text) => /已归到/.test(text)),
      `重放 key 相同=${lostReplayKey === lostFirstKey}；持有状态=${lostHoldSnap.suggestText}；按钮=${lostHoldSnap.assignText}`);
    lostReplayGate.resolve();
    const lostSuccess = await waitForText(`已归到 虚构亚克力采购 A ${runTag}`, 6000);
    await page.waitForTimeout(500);
    await page.unroute('**/api/customers/*/follow_history', lostHandler);
    const lostPosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).slice(lostBefore);
    const followAfterLost = await followRows(A);
    check('lost-receipt-replay-success', '同幂等键重放取回原回执：duplicate=true、仅一条记录、可撤销',
      lostSuccess && lostPosts.length === 2 && lostPosts[0].idempotencyKey === lostPosts[1].idempotencyKey &&
        lostReplayResponse && lostReplayResponse.duplicate === true &&
        lostReplayResponse.completed_task === null &&
        lostReplayResponse.undo_token === lostFirstResponse.undo_token &&
        !!lostReplayResponse.undo_token &&
        followAfterLost.filter((row) => String(row.content || '').includes(`REF-A10-${runTag}`)).length === 1 &&
        (await page.locator('.desk-receipt button', { hasText: '撤销' }).count()) > 0,
      `POST 数=${lostPosts.length}；duplicate=${lostReplayResponse && lostReplayResponse.duplicate}；completed_task=${JSON.stringify(lostReplayResponse && lostReplayResponse.completed_task)}`);
    await shot('06-lost-receipt-replay-success.png');
    report.evidence.lostReceipt = {
      autoPostsBeforeManualRefresh: lostAutoPosts,
      autoStateBeforeManualRefresh: lostAutoSnap.suggestText,
      firstKey: lostFirstKey,
      replayKey: lostReplayKey,
      firstResponse: { duplicate: lostFirstResponse && lostFirstResponse.duplicate, completed_task: lostFirstResponse && lostFirstResponse.completed_task, undo_token_present: !!(lostFirstResponse && lostFirstResponse.undo_token) },
      replayResponse: { duplicate: lostReplayResponse && lostReplayResponse.duplicate, completed_task: lostReplayResponse && lostReplayResponse.completed_task, undo_token_present: !!(lostReplayResponse && lostReplayResponse.undo_token) },
    };

    // ---- 10. Mismatched receipt triggers real undo ----
    const A12 = await seedCapture(A, 'A12', '2026-04-08 10:00:00', `REF-A12-${runTag} 想采购 8mm 透明亚克力板 14 张，请报价。`);
    await refreshInbox();
    await openRow(A12.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const mismatchUndoBefore = requests.filter((entry) => /\/undo\//.test(entry.path)).length;
    let mismatchOriginal = null;
    const mismatchHandler = async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      mismatchOriginal = json;
      json.completed_task = { id: 999999, title: '不应完成的待办' };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
    };
    await page.route('**/api/customers/*/follow_history', mismatchHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const mismatchToast = await waitForText('未能安全归属，已撤销本次记录', 6000);
    await page.waitForTimeout(800);
    await page.unroute('**/api/customers/*/follow_history', mismatchHandler);
    const mismatchUndoPosts = requests.filter((entry) => /\/undo\//.test(entry.path)).slice(mismatchUndoBefore);
    const followAfterMismatch = await followRows(A);
    const inboxAfterMismatch = await inboxSnapshot();
    check('mismatch-auto-undo', '回执不符：自动撤销本次记录并明确报错',
      mismatchToast && !!mismatchOriginal && !!mismatchOriginal.undo_token &&
        mismatchUndoPosts.length === 1 && pathOf(mismatchUndoPosts[0].path) === `/api/undo/${mismatchOriginal.undo_token}` &&
        !followAfterMismatch.some((row) => String(row.content || '').includes(`REF-A12-${runTag}`)) &&
        inboxAfterMismatch.items.some((item) => Number(item.id) === A12.itemId),
      `undo 调用=${mismatchUndoPosts.length}；时间线已清理=${!followAfterMismatch.some((row) => String(row.content || '').includes(`REF-A12-${runTag}`))}`);

    // ---- 10b. Mismatch without undo token: stop in unknown, zero auto replay, manual refresh only ----
    const A18 = await seedCapture(A, 'A18', '2026-04-08 12:00:00', `REF-A18-${runTag} 想采购 5mm 透明亚克力板 19 张，请报价。`);
    await refreshInbox();
    await openRow(A18.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const noTokenBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const noTokenUndoBefore = requests.filter((entry) => /\/undo\//.test(entry.path)).length;
    let noTokenOriginal = null;
    const noTokenHandler = async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      if (!noTokenOriginal) noTokenOriginal = json;
      json.completed_task = { id: 999998, title: '不应完成的待办' };
      delete json.undo_token;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
    };
    await page.route('**/api/customers/*/follow_history', noTokenHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const noTokenPrompt = await waitForText('回执异常且未能自动撤销，请勿重复提交；可手动撤销或刷新核实', 6000);
    await page.waitForTimeout(700);
    const noTokenPostsEarly = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - noTokenBefore;
    await page.waitForTimeout(1000);
    const noTokenPostsLate = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - noTokenBefore;
    const noTokenSnap = await letterSnapshot(A18.itemId);
    const noTokenUndoPosts = requests.filter((entry) => /\/undo\//.test(entry.path)).length - noTokenUndoBefore;
    const noTokenReceipt = await page.locator('.desk-receipt').count();
    check('mismatch-no-token-stops', '回执不符且无 token：停在失败态，观察窗口内自动重放为 0 且有手动刷新入口',
      noTokenPrompt && noTokenPostsEarly === 1 && noTokenPostsLate === 1 &&
        noTokenUndoPosts === 0 && noTokenReceipt === 0 &&
        noTokenSnap.assignText === '刷新核实' && !noTokenSnap.assignDisabled &&
        noTokenSnap.archiveDisabled && noTokenSnap.recordDisabled &&
        !noTokenSnap.manualUndoText &&
        /回执异常且未能自动撤销/.test(noTokenSnap.suggestText) &&
        !(await toastTexts()).some((text) => /已归到/.test(text)),
      `自动 POST=${noTokenPostsEarly}→${noTokenPostsLate}；按钮=${noTokenSnap.assignText}；手动撤销=${noTokenSnap.manualUndoText || '无'}；undo=${noTokenUndoPosts}`);
    await shot('06b-mismatch-no-token-stop.png');
    const noTokenReplayResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST' && /\/follow_history$/.test(pathOf(response.url())));
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    await noTokenReplayResponsePromise.catch(() => null);
    await page.waitForTimeout(900);
    const noTokenPostsAfterManual = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - noTokenBefore;
    const noTokenPosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).slice(noTokenBefore);
    const noTokenSnapAfterManual = await letterSnapshot(A18.itemId);
    check('mismatch-no-token-manual-refresh-no-loop', '人工刷新核实只重放一次，重放无 token 仍停住不自激',
      noTokenPostsAfterManual === 2 &&
        noTokenPosts[0].idempotencyKey === noTokenPosts[1].idempotencyKey &&
        noTokenPosts[0].body && noTokenPosts[0].body.inbox_assign_contract === 'single-evidence-v1' &&
        noTokenSnapAfterManual.assignText === '刷新核实' && !noTokenSnapAfterManual.manualUndoText &&
        noTokenSnapAfterManual.archiveDisabled && noTokenSnapAfterManual.recordDisabled &&
        /回执异常且未能自动撤销/.test(noTokenSnapAfterManual.suggestText),
      `人工刷新后 POST 总数=${noTokenPostsAfterManual}；key 相同=${noTokenPosts.length === 2 && noTokenPosts[0].idempotencyKey === noTokenPosts[1].idempotencyKey}`);
    await page.unroute('**/api/customers/*/follow_history', noTokenHandler);
    report.evidence.mismatchNoToken = {
      prompt: noTokenSnap.suggestText,
      autoPostsEarly: noTokenPostsEarly,
      autoPostsLate: noTokenPostsLate,
      postsAfterManualRefresh: noTokenPostsAfterManual,
      undoPosts: noTokenUndoPosts,
      originalUndoTokenPresent: !!(noTokenOriginal && noTokenOriginal.undo_token),
    };
    if (noTokenOriginal && noTokenOriginal.undo_token) {
      await helperApi('POST', `/api/undo/${noTokenOriginal.undo_token}`, {});
      await refreshInbox();
    }

    // ---- 10c. Mismatch + undo 409: stop, zero auto replay, manual undo recovers ----
    const A19 = await seedCapture(A, 'A19', '2026-04-08 13:00:00', `REF-A19-${runTag} 想采购 5mm 透明亚克力板 21 张，请报价。`);
    await refreshInbox();
    await openRow(A19.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const undoFailBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const undoFailUndoBefore = requests.filter((entry) => /\/undo\//.test(entry.path)).length;
    let undoFailToken = '';
    const undoFailFollowHandler = async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      if (!undoFailToken) undoFailToken = json.undo_token || '';
      json.completed_task = { id: 999997, title: '不应完成的待办' };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
    };
    const undoFailHandler = async (route) => {
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '撤销不可用' }) });
    };
    await page.route('**/api/customers/*/follow_history', undoFailFollowHandler);
    await page.route('**/api/undo/*', undoFailHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const undoFailPrompt = await waitForText('回执异常且未能自动撤销，请勿重复提交；可手动撤销或刷新核实', 6000);
    await page.waitForTimeout(700);
    const undoFailPostsEarly = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - undoFailBefore;
    await page.waitForTimeout(1000);
    const undoFailPostsLate = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - undoFailBefore;
    const undoFailUndoPosts = requests.filter((entry) => /\/undo\//.test(entry.path)).length - undoFailUndoBefore;
    const undoFailSnap = await letterSnapshot(A19.itemId);
    const undoFailReceipt = await page.locator('.desk-receipt').count();
    check('mismatch-undo-fail-stops', '回执不符且自动撤销 409：停在失败态，观察窗口内自动重放为 0 且有手动撤销/刷新入口',
      undoFailPrompt && undoFailPostsEarly === 1 && undoFailPostsLate === 1 &&
        undoFailUndoPosts === 1 && undoFailReceipt === 0 &&
        undoFailSnap.assignText === '刷新核实' && undoFailSnap.manualUndoText === '撤销' &&
        undoFailSnap.archiveDisabled && undoFailSnap.recordDisabled &&
        /回执异常且未能自动撤销/.test(undoFailSnap.suggestText) &&
        !(await toastTexts()).some((text) => /已归到/.test(text)),
      `自动 POST=${undoFailPostsEarly}→${undoFailPostsLate}；自动 undo=${undoFailUndoPosts}；按钮=${undoFailSnap.assignText}/${undoFailSnap.manualUndoText}`);
    await shot('06c-mismatch-undo-fail-stop.png');
    await page.unroute('**/api/undo/*', undoFailHandler);
    const manualUndoPromise = page.waitForResponse((response) => response.request().method() === 'POST' && pathOf(response.url()).startsWith('/api/undo/'));
    await page.click('#dialogueThreadPane .inbox-assign-undo-btn');
    const manualUndoResponse = await manualUndoPromise.catch(() => null);
    const manualUndoToast = await waitForText('已撤销本次记录', 5000);
    await page.waitForTimeout(700);
    await page.unroute('**/api/customers/*/follow_history', undoFailFollowHandler);
    const followAfterUndoFail = await followRows(A);
    const inboxAfterUndoFail = await inboxSnapshot();
    check('mismatch-undo-fail-manual-recovery', '手动「撤销」可恢复：撤销本次记录、来信回到待归属',
      manualUndoToast && manualUndoResponse && manualUndoResponse.status() === 200 &&
        !!undoFailToken &&
        !followAfterUndoFail.some((row) => String(row.content || '').includes(`REF-A19-${runTag}`)) &&
        inboxAfterUndoFail.items.some((item) => Number(item.id) === A19.itemId) &&
        (await page.locator(`[data-dialogue-id="question:${A19.itemId}"]`).count()) > 0,
      `手动 undo=${manualUndoResponse && manualUndoResponse.status()}；时间线已清理=${!followAfterUndoFail.some((row) => String(row.content || '').includes(`REF-A19-${runTag}`))}；来信回列表`);
    report.evidence.mismatchUndoFail = {
      prompt: undoFailSnap.suggestText,
      autoPostsEarly: undoFailPostsEarly,
      autoPostsLate: undoFailPostsLate,
      autoUndoPosts: undoFailUndoPosts,
      manualUndoStatus: manualUndoResponse && manualUndoResponse.status(),
    };

    // ---- 10d. 409 inbox_evidence_changed: concurrent second evidence rejected, both stay open ----
    const A20 = await seedCapture(A, 'A20', '2026-04-08 14:00:00', `REF-A20-${runTag} 想采购 5mm 透明亚克力板 23 张，请报价。`);
    await refreshInbox();
    await openRow(A20.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const evidenceBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const evidenceHeld = deferred();
    const evidenceRelease = deferred();
    let evidenceRequest = null;
    let evidenceResponseStatus = 0;
    let evidenceResponseBody = null;
    const evidenceHandler = async (route) => {
      evidenceRequest = {
        key: route.request().headers()['idempotency-key'] || '',
        body: parseBody(route.request().postData()),
      };
      evidenceHeld.resolve();
      await evidenceRelease.promise;
      const response = await route.fetch();
      evidenceResponseStatus = response.status();
      try { evidenceResponseBody = await response.json(); } catch (error) { evidenceResponseBody = null; }
      await route.fulfill({ response });
    };
    await page.route('**/api/customers/*/follow_history', evidenceHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    await Promise.race([evidenceHeld.promise, sleep(5000)]);
    const A20Second = await createCapture(`Buyer A20 <${A20.email}>`, '虚构并发第二证据 A20B',
      `REF-A20B-${runTag} 补充：还需要 6mm 透明亚克力板 12 张。`, '2026-04-08 15:00:00', `msg-A20B-${runTag}`);
    evidenceRelease.resolve();
    const evidenceToast = await waitForText('这封信已有新的相关证据，未写入', 5000);
    await page.waitForTimeout(900);
    await page.unroute('**/api/customers/*/follow_history', evidenceHandler);
    const evidencePosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - evidenceBefore;
    const followAfterEvidence = await followRows(A);
    const inboxAfterEvidence = await inboxSnapshot();
    const evidenceSnap = await letterSnapshot(A20.itemId);
    check('evidence-changed-409-concurrent', '预检后并发插入同组第二证据：服务端 409 拒绝、两封不被关闭、无成功回执',
      !!evidenceRequest && evidenceResponseStatus === 409 &&
        !!evidenceResponseBody && evidenceResponseBody.code === 'inbox_evidence_changed' &&
        /已有新的相关证据/.test(String(evidenceResponseBody.error || '')) &&
        evidenceToast && evidencePosts === 1 &&
        inboxAfterEvidence.items.some((item) => Number(item.id) === A20.itemId) &&
        inboxAfterEvidence.items.some((item) => Number(item.id) === A20Second) &&
        !followAfterEvidence.some((row) => String(row.content || '').includes(`REF-A20-${runTag}`)) &&
        !(await toastTexts()).some((text) => /已归到/.test(text)) &&
        evidenceSnap.isRegularCard && !evidenceSnap.isLetter &&
        evidenceSnap.cardText.includes(`REF-A20-${runTag}`) && evidenceSnap.cardText.includes(`REF-A20B-${runTag}`),
      `状态=${evidenceResponseStatus}；code=${evidenceResponseBody && evidenceResponseBody.code}；POST=${evidencePosts}；两封仍 open=${inboxAfterEvidence.items.some((item) => Number(item.id) === A20.itemId)}/${inboxAfterEvidence.items.some((item) => Number(item.id) === A20Second)}`);
    await shot('06d-evidence-changed-409.png');
    report.evidence.evidenceChanged409 = {
      request: evidenceRequest,
      responseStatus: evidenceResponseStatus,
      responseBody: evidenceResponseBody,
      firstItemId: A20.itemId,
      secondItemId: A20Second,
      bothStillOpen: inboxAfterEvidence.items.some((item) => Number(item.id) === A20.itemId) && inboxAfterEvidence.items.some((item) => Number(item.id) === A20Second),
      timelineHasRecord: followAfterEvidence.some((row) => String(row.content || '').includes(`REF-A20-${runTag}`)),
    };

    // ---- 10e. Click re-checks dual contract: explicit-v1 only degrades with zero writes ----
    const A21 = await seedCapture(A, 'A21', '2026-04-08 16:00:00', `REF-A21-${runTag} 想采购 5mm 透明亚克力板 24 张，请报价。`);
    await refreshInbox();
    await openRow(A21.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const recheckBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const recheckHandler = async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tasks: [], next_task: null, task_completion_contract: 'explicit-v1' }) });
    };
    await page.route('**/api/customers/*/tasks', recheckHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const recheckToast = await waitForText('未声明安全归属能力', 5000);
    await page.waitForTimeout(700);
    await page.unroute('**/api/customers/*/tasks', recheckHandler);
    const recheckPosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - recheckBefore;
    const recheckSnap = await letterSnapshot(A21.itemId);
    check('contract-recheck-on-click', '点击前复核双契约：仅 explicit-v1 时降级、零快捷写入',
      recheckToast && recheckPosts === 0 && recheckSnap.isLetter &&
        recheckSnap.assignText === '' && recheckSnap.recordText === '选客户' && recheckSnap.archiveText === '归档' &&
        !recheckSnap.buttons.some((button) => /inbox-assign-btn/.test(button.cls)),
      `toast=${(await toastTexts()).filter((text) => /未声明/.test(text)).join(' | ')}；POST=${recheckPosts}；按钮=${recheckSnap.buttons.map((b) => b.text).join('/')}`);

    // ---- 11. 403 permission denied (simulated HTTP response; isolated server has no per-customer deny role) ----
    const A11 = await seedCapture(A, 'A11', '2026-04-08 11:00:00', `REF-A11-${runTag} 想采购 5mm 透明亚克力板 11 张，请报价。`);
    await refreshInbox();
    await openRow(A11.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const forbidBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const forbidHandler = async (route) => {
      await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: '没有权限归到这个客户' }) });
    };
    await page.route('**/api/customers/*/follow_history', forbidHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const forbidToast = await waitForText('没有权限归到这个客户，未写入', 4000);
    await page.waitForTimeout(600);
    await page.unroute('**/api/customers/*/follow_history', forbidHandler);
    const forbidPosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - forbidBefore;
    const followAfterForbid = await followRows(A);
    const inboxAfterForbid = await inboxSnapshot();
    check('forbidden-403', '无权限（模拟 403）：明确提示未写入，来信仍在',
      forbidToast && forbidPosts === 1 &&
        !followAfterForbid.some((row) => String(row.content || '').includes(`REF-A11-${runTag}`)) &&
        inboxAfterForbid.items.some((item) => Number(item.id) === A11.itemId),
      `toast=${(await toastTexts()).filter((text) => /权限/.test(text)).join(' | ')}；模拟 403 请求=${forbidPosts}`);

    // ---- 12. Another session processed it first; and race with 409 ----
    const C = await createCustomer(`虚构并发客户 C ${runTag}`, 'Cora', 'Germany');
    const C1 = await seedCapture(C, 'C1', '2026-04-09 08:00:00', `REF-C1-${runTag} 想采购 4mm 透明亚克力板 22 张，请报价。`);
    const C2 = await seedCapture(C, 'C2', '2026-04-09 09:00:00', `REF-C2-${runTag} 想采购 5mm 透明亚克力板 26 张，请报价。`);
    await refreshInbox();
    await openRow(C1.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const otherWritesBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    const otherResolve = await helperApi('POST', `/api/customers/${C}/follow_history`, {
      activity_content: `REF-C1-OTHER-${runTag} 另一会话已先记录`,
      activity_result: '', activity_type: 'email', direction: 'inbound',
      follow_date: '2026-04-09', source: 'gmail', inbox_item_id: C1.itemId,
      contact_id: null, complete_task_id: null,
    }, { 'Idempotency-Key': `other-session-c1-${runTag}` });
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    const otherToast = await waitForText('这封信已处理或不存在，未写入', 4000);
    await page.waitForTimeout(500);
    const otherMainPosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - otherWritesBefore;
    const followAfterOther = await followRows(C);
    check('other-session-processed', '另一会话已处理：预检发现后阻止写入，不重复记录',
      otherResolve.status === 200 && otherToast && otherMainPosts === 0 &&
        followAfterOther.filter((row) => String(row.content || '').includes(`REF-C1-OTHER-${runTag}`)).length === 1 &&
        !followAfterOther.some((row) => String(row.content || '').includes(`REF-C1-${runTag}`)) &&
        !(await inboxSnapshot()).items.some((item) => Number(item.id) === C1.itemId),
      `另一会话写入=${otherResolve.status}；主页面新增 POST=${otherMainPosts}`);

    await openRow(C2.itemId);
    await waitForAssignButton(5000);
    await clearTransient();
    const raceHeld = deferred();
    const raceRelease = deferred();
    let raceHeldRequest = null;
    let raceResponseStatus = 0;
    let raceResponseBody = null;
    const raceHandler = async (route) => {
      raceHeldRequest = {
        key: route.request().headers()['idempotency-key'] || '',
        body: parseBody(route.request().postData()),
      };
      raceHeld.resolve();
      await raceRelease.promise;
      const response = await route.fetch();
      raceResponseStatus = response.status();
      try { raceResponseBody = await response.json(); } catch (error) { raceResponseBody = null; }
      await route.fulfill({ response });
    };
    await page.route('**/api/customers/*/follow_history', raceHandler);
    await page.click('#dialogueThreadPane .inbox-assign-btn');
    await Promise.race([raceHeld.promise, sleep(4000)]);
    const raceOtherResolve = await helperApi('POST', `/api/customers/${C}/follow_history`, {
      activity_content: `REF-C2-OTHER-${runTag} 另一会话并发先记录`,
      activity_result: '', activity_type: 'email', direction: 'inbound',
      follow_date: '2026-04-09', source: 'gmail', inbox_item_id: C2.itemId,
      contact_id: null, complete_task_id: null,
    }, { 'Idempotency-Key': `other-session-c2-${runTag}` });
    raceRelease.resolve();
    const raceToast = await waitForText('这封信已处理或不存在，未写入', 5000);
    await page.waitForTimeout(700);
    await page.unroute('**/api/customers/*/follow_history', raceHandler);
    const followAfterRace = await followRows(C);
    check('race-409', '竞态 409：服务端拒绝第二次写入，明确报告未写入',
      raceOtherResolve.status === 200 && raceResponseStatus === 409 && !!raceHeldRequest &&
        !!raceResponseBody && /已处理或不存在/.test(String(raceResponseBody.error || '')) && raceToast &&
        followAfterRace.filter((row) => String(row.content || '').includes(`REF-C2-OTHER-${runTag}`)).length === 1 &&
        !followAfterRace.some((row) => String(row.content || '').includes(`REF-C2-${runTag}`)),
      `并发写入=${raceOtherResolve.status}；被拒绝状态=${raceResponseStatus}；error=${raceResponseBody && raceResponseBody.error}`);

    // ---- 13. Keyboard: Enter on letter opens record modal (no write), Tab order, Enter on button writes once ----
    const A17 = await seedCapture(A, 'A17', '2026-04-09 10:00:00', `REF-A17-${runTag} 想采购 5mm 透明亚克力板 17 张，请报价。`);
    await refreshInbox();
    await openRow(A17.itemId);
    await waitForAssignButton(5000);
    const keyboardBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    await page.click('#dialogueThreadPane .inbox-letter-text');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(700);
    const enterBodyModal = await page.locator('#inboxReplyModal').isVisible().catch(() => false);
    const enterBodyPosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - keyboardBefore;
    if (enterBodyModal) {
      await page.click('#inboxReplyModal .modal-footer button:has-text("取消")');
      await page.waitForTimeout(450);
    }
    check('keyboard-enter-no-accidental-write', '信件正文按 Enter 只打开选客户入口，不写入',
      enterBodyModal && enterBodyPosts === 0 &&
        (await inboxSnapshot()).items.some((item) => Number(item.id) === A17.itemId),
      `弹窗=${enterBodyModal}；POST=${enterBodyPosts}`);
    await page.evaluate(() => document.querySelector('#dialogueThreadPane .inbox-quiet-action').focus());
    await page.keyboard.press('Tab');
    const tab1 = await page.evaluate(() => document.activeElement.className);
    await page.keyboard.press('Tab');
    const tab2 = await page.evaluate(() => document.activeElement.className);
    check('keyboard-tab-order', '键盘 Tab 可达归档、选客户与归到按钮',
      /inbox-record-btn/.test(tab1) && /inbox-assign-btn/.test(tab2),
      `Tab1=${tab1}；Tab2=${tab2}`);
    await page.evaluate(() => document.querySelector('#dialogueThreadPane .inbox-assign-btn').focus());
    await page.keyboard.press('Enter');
    const keyboardSuccess = await waitForText(`已归到 虚构亚克力采购 A ${runTag}`, 6000);
    await page.waitForTimeout(500);
    const keyboardPosts = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length - keyboardBefore;
    const followAfterKeyboard = await followRows(A);
    check('keyboard-enter-on-assign-writes-once', '聚焦「归到 ××」按 Enter 只写入一次',
      keyboardSuccess && keyboardPosts === 1 &&
        followAfterKeyboard.filter((row) => String(row.content || '').includes(`REF-A17-${runTag}`)).length === 1,
      `POST=${keyboardPosts}；记录=${followAfterKeyboard.filter((row) => String(row.content || '').includes(`REF-A17-${runTag}`)).length}`);

    // ---- 14. Narrow window with a long company name; back to list works ----
    const longCompany = `虚构超长名称亚克力材料国际贸易采购有限公司华东区第一事业部 ${runTag}`;
    const L = await createCustomer(longCompany, 'Lina', 'Spain');
    const L1 = await seedCapture(L, 'L1', '2026-04-09 11:00:00', `REF-L1-${runTag} 想采购 5mm 透明亚克力板 120 张，请报价并确认交期。`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(700);
    await refreshInbox();
    await openRow(L1.itemId);
    await waitForAssignButton(6000);
    await page.waitForTimeout(300);
    const narrowMetrics = await page.evaluate(() => {
      const pane = document.getElementById('dialogueThreadPane');
      const letter = pane && pane.querySelector('.inbox-letter');
      const button = letter && letter.querySelector('.inbox-assign-btn');
      const footer = letter && letter.querySelector('.inbox-letter-decide');
      const paneRect = pane ? pane.getBoundingClientRect() : null;
      const buttonRect = button ? button.getBoundingClientRect() : null;
      const footerRect = footer ? footer.getBoundingClientRect() : null;
      const style = button ? getComputedStyle(button) : null;
      return {
        innerWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        paneScrollWidth: pane ? pane.scrollWidth : 0,
        paneClientWidth: pane ? pane.clientWidth : 0,
        letterScrollWidth: letter ? letter.scrollWidth : 0,
        letterClientWidth: letter ? letter.clientWidth : 0,
        buttonScrollWidth: button ? button.scrollWidth : 0,
        buttonClientWidth: button ? button.clientWidth : 0,
        buttonText: button ? button.textContent.trim() : '',
        buttonWhiteSpace: style ? style.whiteSpace : '',
        buttonOverflowWrap: style ? style.overflowWrap : '',
        buttonInsidePane: !!(buttonRect && paneRect && buttonRect.left >= paneRect.left - 1 && buttonRect.right <= paneRect.right + 1),
        footerInsidePane: !!(footerRect && paneRect && footerRect.left >= paneRect.left - 1 && footerRect.right <= paneRect.right + 1),
        buttons: letter ? Array.from(letter.querySelectorAll('.inbox-letter-decide button')).map((node) => ({
          cls: node.className, text: node.textContent.trim(),
          visible: node.getClientRects().length > 0, width: node.getBoundingClientRect().width,
        })) : [],
      };
    });
    report.measurements.narrowLongCompany = narrowMetrics;
    check('narrow-long-company-layout', '390px 窄窗长公司名不横向溢出，按钮文字完整换行',
      narrowMetrics.docScrollWidth <= narrowMetrics.innerWidth &&
        narrowMetrics.paneScrollWidth <= narrowMetrics.paneClientWidth + 1 &&
        narrowMetrics.letterScrollWidth <= narrowMetrics.letterClientWidth + 1 &&
        narrowMetrics.buttonScrollWidth <= narrowMetrics.buttonClientWidth + 1 &&
        narrowMetrics.buttonInsidePane && narrowMetrics.footerInsidePane &&
        narrowMetrics.buttonText.includes(longCompany) &&
        narrowMetrics.buttonWhiteSpace === 'normal' && narrowMetrics.buttonOverflowWrap === 'anywhere' &&
        narrowMetrics.buttons.filter((button) => button.visible).length >= 3,
      JSON.stringify(narrowMetrics).slice(0, 500));
    await shot('07-narrow-long-company.png');
    await page.click('#dialogueThreadPane .inbox-letter-back');
    await page.waitForTimeout(550);
    const narrowBack = await page.evaluate(() => ({
      threadOpen: document.getElementById('page-dialogue').classList.contains('dialogue-thread-open'),
      visibleRows: Array.from(document.querySelectorAll('.dialogue-row')).filter((row) => row.getClientRects().length > 0).length,
    }));
    check('narrow-back-to-list', '窄窗点返回列表可用',
      !narrowBack.threadOpen && narrowBack.visibleRows > 0,
      JSON.stringify(narrowBack));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(700);

    // ---- 15. Reading position survives a refresh/rename re-render ----
    const SCompanyBefore = `虚构滚动客户 ${runTag}`;
    const S = await createCustomer(SCompanyBefore, 'Sofia', 'Portugal');
    const longBody = Array.from({ length: 24 }, (_, index) => `第 ${index + 1} 段：REF-S1-${runTag} 想采购 5mm 透明亚克力板 200 张，请报价并确认交期与包装方式。`).join('\n');
    const S1 = await seedCapture(S, 'S1', '2026-04-10 09:00:00', longBody);
    await refreshInbox();
    await openRow(S1.itemId);
    await waitForAssignButton(5000);
    const scrollBefore = await page.evaluate(() => {
      const card = document.querySelector('#dialogueThreadPane .inbox-lightbox');
      if (!card) return null;
      card.scrollTop = 180;
      return { top: card.scrollTop, scrollHeight: card.scrollHeight, clientHeight: card.clientHeight };
    });
    const SCompanyAfter = SCompanyBefore + '改名';
    const renameRes = await helperApi('PUT', `/api/customers/${S}`, { company: SCompanyAfter });
    await page.evaluate(() => loadInbox());
    await page.waitForTimeout(900);
    const scrollAfter = await page.evaluate(() => {
      const card = document.querySelector('#dialogueThreadPane .inbox-lightbox');
      const letter = document.querySelector('#dialogueThreadPane .inbox-letter');
      return {
        top: card ? card.scrollTop : -1,
        scrollHeight: card ? card.scrollHeight : 0,
        clientHeight: card ? card.clientHeight : 0,
        suggest: (letter && letter.querySelector('.inbox-letter-suggest')?.textContent || '').replace(/\s+/g, ' ').trim(),
        isLetter: !!letter,
      };
    });
    report.measurements.readingPosition = { before: scrollBefore, after: scrollAfter };
    check('reading-position-preserved', '重绘后保留阅读位置，同时更新建议文案',
      !!scrollBefore && scrollBefore.scrollHeight > scrollBefore.clientHeight + 80 && scrollBefore.top > 0 &&
        renameRes.status === 200 && scrollAfter.isLetter && Math.abs(scrollAfter.top - scrollBefore.top) <= 2 &&
        scrollAfter.suggest.includes(SCompanyAfter),
      JSON.stringify({ before: scrollBefore, after: scrollAfter }).slice(0, 420));
    await shot('08-reading-position-preserved.png');

    // ---- Final invariants ----
    const finalReminderA = await reminderOf(taskA);
    const finalTasksA = await tasksOf(A);
    const finalFollowA = await followRows(A);
    const finalFollowB = await followRows(B);
    const finalTasksB = await tasksOf(B);
    const finalOutreachA = await outreachOf(A);
    const finalOutreachB = await outreachOf(B);
    const finalInbox = await inboxSnapshot();
    check('final-task-a-open', '所有快捷归属后 A 的到期待办仍打开，无新增待办',
      Number(finalReminderA.is_done || 0) === 0 && finalTasksA.tasks.length === 1 &&
        Number(finalTasksA.tasks[0].id) === taskA && finalTasksB.tasks.length === 0,
      `is_done=${finalReminderA.is_done}；A 待办=${finalTasksA.tasks.length}；B 待办=${finalTasksB.tasks.length}`);
    check('final-no-extra-side-effects', '快捷归属未新增客户、发信或其他待办',
      finalOutreachA.length === 0 && finalOutreachB.length === 0 &&
        finalFollowA.every((row) => row.related_task_id == null),
      `A 外联=${finalOutreachA.length}；B 外联=${finalOutreachB.length}；A 记录关联待办=${finalFollowA.filter((row) => row.related_task_id != null).length}`);
    check('final-no-page-errors', '整个场景无页面脚本错误',
      report.pageErrors.length === 0,
      report.pageErrors.join(' | ') || '无 pageerror');
    check('final-no-unauthorized', '场景中没有 401 或登录失效',
      unauthorized.length === 0,
      unauthorized.join(' | ') || '无 401');
    check('final-b-letter-still-open', 'B 的来信始终保留在待归属列表',
      finalInbox.items.some((item) => Number(item.id) === B1.itemId),
      `B 来信 id=${B1.itemId} 仍在 open 列表`);
    report.evidence.finalState = {
      reminderA: finalReminderA,
      tasksA: finalTasksA,
      tasksB: finalTasksB,
      followA: finalFollowA,
      followB: finalFollowB,
      outreachA: finalOutreachA.length,
      outreachB: finalOutreachB.length,
      openInboxIds: (finalInbox.items || []).map((item) => item.id),
    };
  } finally {
    await context.close().catch(() => {});
    await helperContext.close().catch(() => {});
  }

  async function runDegradedScenario() {
    const A = await createCustomer(`虚构亚克力采购 A ${runTag}`, 'Ana', 'Spain');
    const taskRes = await helperApi('POST', `/api/customers/${A}/tasks`, {
      title: `到期待办 A ${runTag}`, due_date: '2026-04-01', reason: '核对报价',
    });
    const taskId = Number(taskRes.data && taskRes.data.id);
    const A1 = await seedCapture(A, 'A1', '2026-04-02 09:00:00', `REF-A1-${runTag} 想采购 5mm 透明亚克力板 200 张，请报价并确认交期。`);
    await page.goto(options.url + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(2400);
    if (await page.locator('#whatsNewModal.show').isVisible().catch(() => false)) {
      await page.click('#whatsNewDismissButton');
      await page.waitForTimeout(300);
    }
    await openInbox();
    await refreshInbox();
    await openRow(A1.itemId);
    await page.waitForTimeout(900);
    const snap = await letterSnapshot(A1.itemId);
    const tasksProbe = await helperApi('GET', `/api/customers/${A}/tasks`);
    const probeData = tasksProbe.data || {};
    const dualDeclared = probeData.task_completion_contract === 'explicit-v1' && probeData.inbox_assign_contract === 'single-evidence-v1';
    check('degraded-contract-missing', '服务端未同时声明 explicit-v1 与 single-evidence-v1',
      tasksProbe.status === 200 && !dualDeclared,
      JSON.stringify({ task_completion_contract: probeData.task_completion_contract, inbox_assign_contract: probeData.inbox_assign_contract }).slice(0, 200));
    check('degraded-letter-view', '未声明双契约仍显示单封来信原排版（归档/选客户）',
      snap.isLetter && snap.tag === '待归属' && snap.recordText === '选客户' && snap.archiveText === '归档',
      `isLetter=${snap.isLetter}；标签=${snap.tag}；按钮=${snap.buttons.map((b) => b.text).join('/')}`);
    check('degraded-no-quick-write', '未声明双契约不开放新的快捷写入',
      snap.assignText === '' && !snap.buttons.some((button) => /inbox-assign-btn/.test(button.cls)) &&
        !/建议归到/.test(snap.suggestText),
      `快捷按钮=${snap.assignText || '无'}；建议文案=${snap.suggestText || '无'}`);
    await shot('01-old-service-degraded.png');
    const writesBefore = requests.filter((entry) => /\/follow_history$/.test(entry.path)).length;
    await page.click('#dialogueThreadPane .inbox-record-btn');
    const modalShown = await page.waitForSelector('#inboxReplyModal', { state: 'visible', timeout: 5000 }).then(() => true, () => false);
    await page.waitForTimeout(300);
    if (modalShown) {
      await page.click('#inboxReplyModal .modal-footer button:has-text("取消")');
      await page.waitForTimeout(400);
    }
    check('degraded-original-entry', '未声明双契约保留选客户原入口且取消零写入',
      modalShown && requests.filter((entry) => /\/follow_history$/.test(entry.path)).length === writesBefore,
      `选客户弹窗=${modalShown}`);
    await page.evaluate((id) => desktopInboxAssignAction(id), A1.itemId);
    const blockedToast = await waitForText('未声明安全归属能力', 3000);
    await page.waitForTimeout(300);
    const followRowsAfter = await followRows(A);
    const reminderAfter = await reminderOf(taskId);
    const inboxAfter = await inboxSnapshot();
    check('degraded-direct-action-blocked', '未声明双契约时即使触发快捷动作也不写入',
      blockedToast && requests.filter((entry) => /\/follow_history$/.test(entry.path)).length === writesBefore &&
        followRowsAfter.length === 0 && Number(reminderAfter.is_done || 0) === 0 &&
        inboxAfter.items.some((item) => Number(item.id) === A1.itemId),
      `提示=${(await toastTexts()).join(' | ')}；follow_history=${requests.filter((entry) => /\/follow_history$/.test(entry.path)).length}`);
    report.evidence.degraded = { snapshot: snap, tasksProbe: tasksProbe.data, followRowsAfter, reminderAfter };
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, options.out);
  fs.mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  const report = {
    label: options.label,
    url: options.url,
    mode: options.mode,
    generatedAt: new Date().toISOString(),
    checks: [],
    measurements: {},
    screenshots: [],
    pageErrors: [],
    unauthorizedPaths: [],
    network: { requests: [] },
    evidence: {},
  };
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    await runScenario(browser, options, outDir, report);
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_|Timeout .* exceeded|browserType\.launch/.test(message)) {
      console.error(`基础设施失败：${message}（请确认服务在 ${options.url} 运行）`);
      process.exit(EXIT_INFRA);
    }
    report.checks.push({ id: 'scenario-completed', title: '场景能完整走完', pass: false, detail: message.slice(0, 400) });
    console.error(error);
  } finally {
    if (browser) await browser.close();
  }
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const failed = report.checks.filter((item) => !item.pass);
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} 项通过；证据：${path.relative(ROOT, outDir) || outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
