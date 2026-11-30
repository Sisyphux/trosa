#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction for Customer detail -> permanent Inbox AI dialogue.
 *
 * Before the change the customer workspace has no dialogue entry, so the script
 * exits 20. After the change it walks the real page, sends a message, seeds one
 * AI reply plus confirmation cards through the real service API, confirms
 * memory/communication/task cards, reloads and checks that everything persists.
 *
 * Usage:
 *   node tools/repro_customer_ai.cjs --url http://127.0.0.1:18192 --label after --out docs/repro/customer-ai/after
 *
 * Exit codes: 0 pass, 20 reproduced defect/failed expectation, 21 infrastructure.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18192', label: 'run', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--url') { options.url = value; i += 1; }
    else if (key === '--label') { options.label = value; i += 1; }
    else if (key === '--out') { options.out = value; i += 1; }
    else throw new Error(`unknown argument: ${key}`);
  }
  if (!options.out) throw new Error('--out <directory> is required');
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

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(350);
}

async function goToPage(page, name) {
  if (await page.evaluate(() => document.getElementById('roomIndex').hidden)) {
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
  }
  await page.click(`#roomIndex [data-nav-page="${name}"]`);
  await page.waitForFunction(
    (pageName) => {
      const el = document.getElementById(`page-${pageName}`);
      return el && !el.hidden && getComputedStyle(el).display !== 'none';
    },
    name,
    { timeout: 12000 },
  );
  await settle(page);
}

async function signIn(page) {
  await page.goto(`${page.url()}/`, { waitUntil: 'load', timeout: 30000 });
  await page.click('#roomBrand');
  await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
  await page.click('#accountButton');
  await page.waitForSelector('#loginUsers [data-user-id="hamid"]', { state: 'visible', timeout: 20000 });
  await page.click('#loginUsers [data-user-id="hamid"]');
  await page.waitForFunction(
    () => getComputedStyle(document.getElementById('loginOverlay')).display === 'none',
    null,
    { timeout: 15000 },
  );
}

async function serviceFetch(page, token, url, options = {}) {
  return page.evaluate(async ({ token, url, options }) => {
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` },
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
  }, { token, url, options });
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
  const shot = async (name) => {
    await settle(page);
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail });
  };

  try {
    await page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
    await page.click('#accountButton');
    await page.waitForSelector('#loginUsers [data-user-id="hamid"]', { state: 'visible', timeout: 20000 });
    await page.click('#loginUsers [data-user-id="hamid"]');
    await page.waitForFunction(
      () => getComputedStyle(document.getElementById('loginOverlay')).display === 'none',
      null,
      { timeout: 15000 },
    );

    const company = `Customer AI Repro ${Date.now()} 超长公司名称用于验证换行与布局`;
    const created = await page.evaluate(async (company) => {
      const response = await fetch('/api/customers', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: company, company, country: '美国', website: '' }),
      });
      return { status: response.status, body: await response.json() };
    }, company);
    check('fixture-customer-created', '创建真实测试客户', created.status === 200 || created.status === 201,
      `status=${created.status}`);
    if (!created.body.id) return;
    const customerId = created.body.id;
    report.customerId = customerId;

    await goToPage(page, 'customers');
    await page.fill('#ledgerSearch', company);
    await page.waitForSelector(`#ld-e-${customerId} [data-ld-open]`, { state: 'visible', timeout: 15000 });
    await page.click(`#ld-e-${customerId} [data-ld-open]`);
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => !document.getElementById('customerWorkspaceLoading').hidden, null, { timeout: 1000 }).catch(() => {});
    await page.waitForFunction(() => document.getElementById('customerWorkspaceLoading').hidden, null, { timeout: 15000 });
    await settle(page);
    await shot('01-customer-entry.png');

    const entry = page.locator('#customerAiInboxButton');
    const entryShown = await entry.isVisible().catch(() => false);
    check('hamid-customer-entry-visible', 'hamid 的客户详情显示小对话气泡入口', entryShown,
      entryShown ? '入口可见' : '入口不存在或不可见');
    if (!entryShown) return;

    await entry.click();
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await page.waitForSelector(`#dialogueThreadPane article[data-thread-id]`, { timeout: 15000 });
    await settle(page);
    const threadId = await page.getAttribute('#dialogueThreadPane article[data-thread-id]', 'data-thread-id');
    report.threadId = threadId;
    const empty = await page.evaluate(() => ({
      messages: document.querySelectorAll('#dialogueMessages .dialogue-msg').length,
      draft: (document.getElementById('dialogueReplyInput') || {}).value || '',
      title: (document.querySelector('.dialogue-thread-title') || {}).textContent || '',
    }));
    check('customer-thread-opens-blank', '客户入口打开同一 Inbox 固定对话，初始没有消息且输入框为空',
      empty.messages === 0 && empty.draft === '' && empty.title.includes('Customer AI Repro'),
      JSON.stringify(empty));
    await shot('02-empty-customer-dialogue.png');

    await page.fill('#dialogueReplyInput', '请记住客户偏好邮件沟通，并帮我整理下一步。');
    await page.click('#dialogueComposer button[type="submit"]');
    await page.waitForSelector('#dialogueMessages .dialogue-msg--human', { timeout: 15000 });
    await settle(page);

    const tokenResult = await page.evaluate(async () => {
      const response = await fetch('/api/integrations/sela/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return { status: response.status, body: await response.json() };
    });
    check('isolated-service-token-ready', '隔离浏览器环境可创建测试用服务令牌', tokenResult.status === 200,
      `status=${tokenResult.status}`);
    if (!tokenResult.body.token) return;
    const token = tokenResult.body.token;

    const threadRead = await page.evaluate(async (id) => {
      const response = await fetch(`/api/inbox/threads/${id}`, { credentials: 'same-origin' });
      return { status: response.status, body: await response.json() };
    }, threadId);
    const ai = await serviceFetch(page, token, `/api/integrations/sela/threads/${threadId}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '我建议记住客户偏好邮件沟通。已发送的报价可以补成记录，下一步是确认样品规格。',
        seen_revision: threadRead.body.thread.revision }),
    });
    check('ai-reply-posted', '通过真实服务接口追加 AI 完整回复', ai.status === 200,
      `status=${ai.status}`);
    if (ai.status !== 200) return;
    const aiMessageId = ai.body.thread.messages[ai.body.thread.messages.length - 1].id;
    const suggestions = await serviceFetch(page, token, `/api/integrations/sela/customer-threads/${threadId}/suggestions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_message_id: aiMessageId,
        suggestions: [
          { type: 'memory', payload: { content: '客户偏好邮件沟通', memory_key: 'preferred_channel' }, idempotency_key: 'repro-memory' },
          { type: 'communication', payload: { content: '已发送 3mm 透明板报价', channel: '邮件', sent_at: '2026-11-30', direction: 'outbound', sent_confirmed: true }, idempotency_key: 'repro-communication' },
          { type: 'task', payload: { title: '确认样品规格', due_date: '2026-12-02' }, idempotency_key: 'repro-task' },
        ],
      }),
    });
    check('confirmation-cards-created', 'AI 回复下生成记忆、沟通和待办确认卡', suggestions.status === 200,
      `status=${suggestions.status}`);
    const byType = (type) => (suggestions.body.suggestions || []).find((item) => item.type === type);
    const communicationSuggestionId = byType('communication').id;
    const taskSuggestionId = byType('task').id;

    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => { if (typeof switchPage === 'function') switchPage('dialogue'); });
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await page.waitForSelector(`#dialogueList [data-dialogue-id="${threadId}"]`, { timeout: 15000 });
    await page.click(`#dialogueList [data-dialogue-id="${threadId}"]`);
    await page.waitForSelector(`#dialogueThreadPane article[data-thread-id="${threadId}"]`, { timeout: 15000 });
    await page.waitForSelector('.dialogue-ai-suggestions', { timeout: 15000 });
    await settle(page);
    const cards = await page.evaluate(() => ({
      memory: document.querySelectorAll('[data-memory-suggestion]').length,
      communication: document.querySelectorAll('[data-communication-content]').length,
      task: document.querySelectorAll('[data-task-title]').length,
      checked: document.querySelectorAll('[data-memory-suggestion]:checked').length,
    }));
    check('cards-persist-after-refresh', '刷新后三类确认卡仍存在，记忆默认全部未勾选',
      cards.memory === 1 && cards.communication === 1 && cards.task === 1 && cards.checked === 0,
      JSON.stringify(cards));
    await shot('03-confirmation-cards.png');

    await page.fill('[data-memory-content]', '客户偏好邮件沟通，周二上午联系');
    await page.check('[data-memory-suggestion]');
    await page.click('.dialogue-suggest-group--memory .btn');
    await page.waitForSelector('[data-memory-suggestion]', { state: 'detached', timeout: 15000 });

    await page.check('[data-communication-sent]');
    await page.click(`[data-suggestion-id="${communicationSuggestionId}"] .btn-primary`);
    await page.waitForFunction(() => !document.querySelector('[data-communication-content]'), null, { timeout: 15000 });
    await page.fill('[data-task-title]', '确认样品规格并回复客户');
    await page.click(`[data-suggestion-id="${taskSuggestionId}"] .btn-primary`);
    await page.waitForFunction(() => !document.querySelector('[data-task-title]'), null, { timeout: 15000 });

    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => { if (typeof switchPage === 'function') switchPage('dialogue'); });
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await page.waitForSelector(`#dialogueList [data-dialogue-id="${threadId}"]`, { timeout: 15000 });
    await page.click(`#dialogueList [data-dialogue-id="${threadId}"]`);
    await page.waitForSelector(`#dialogueThreadPane article[data-thread-id="${threadId}"]`, { timeout: 15000 });
    await page.click('.dialogue-thread-tools [onclick="toggleDialogueMemoryPanel()"]');
    await page.waitForSelector('.dialogue-memory-panel', { timeout: 10000 });
    const memoryText = await page.textContent('.dialogue-memory-panel');
    check('confirmed-memory-persists', '确认后的长期记忆刷新仍存在且可编辑', memoryText.includes('客户偏好邮件沟通，周二上午联系'),
      memoryText.trim().slice(0, 160));
    await shot('04-memory-panel.png');

    const persisted = await page.evaluate(async ({ customerId, threadId }) => {
      const [memories, tasks, timeline] = await Promise.all([
        fetch(`/api/inbox/customer-threads/${threadId}/memories`, { credentials: 'same-origin' }).then((r) => r.json()),
        fetch(`/api/customers/${customerId}/tasks`, { credentials: 'same-origin' }).then((r) => r.json()),
        fetch(`/api/customers/${customerId}/timeline`, { credentials: 'same-origin' }).then((r) => r.json()),
      ]);
      return {
        memory: (memories.memories || []).some((m) => m.active && m.content === '客户偏好邮件沟通，周二上午联系'),
        task: (tasks.tasks || []).some((t) => t.title === '确认样品规格并回复客户'),
        communication: (timeline.items || []).some((i) => String(i.content || '').includes('已发送 3mm 透明板报价')),
      };
    }, { customerId, threadId });
    check('confirmed-business-facts-persist', '确认卡保存的沟通和待办刷新后仍存在',
      persisted.memory && persisted.task && persisted.communication, JSON.stringify(persisted));

    const beforeKeyboard = await page.locator('#dialogueMessages .dialogue-msg--human').count();
    await page.focus('#dialogueReplyInput');
    await page.keyboard.type('键盘发送后仍留在当前客户对话');
    await page.keyboard.press('Enter');
    await page.waitForFunction((count) => document.querySelectorAll('#dialogueMessages .dialogue-msg--human').length > count,
      beforeKeyboard, { timeout: 15000 });
    const keyboardThread = await page.getAttribute('#dialogueThreadPane article[data-thread-id]', 'data-thread-id');
    check('keyboard-send-stays-on-customer-thread', '键盘回车发送后仍停在当前客户对话',
      keyboardThread === threadId, `thread=${keyboardThread}`);

    for (const width of [1440, 1280, 960, 768, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.waitForTimeout(250);
      const layout = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth,
        composerVisible: !!document.getElementById('dialogueReplyInput') && document.getElementById('dialogueReplyInput').getClientRects().length > 0,
      }));
      check(`layout-${width}`, `${width}px 宽下输入框可用且页面不横向溢出`,
        layout.composerVisible && layout.scroll <= layout.viewport + 1, JSON.stringify(layout));
      if (width === 390) await shot('05-mobile.png');
    }

    await page.evaluate(() => { document.documentElement.style.zoom = '200%'; });
    await page.waitForTimeout(300);
    const zoom = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
      composerVisible: !!document.getElementById('dialogueReplyInput') && document.getElementById('dialogueReplyInput').getClientRects().length > 0,
    }));
    check('layout-200-percent', '200% 缩放下输入框仍可用且页面不横向溢出',
      zoom.composerVisible && zoom.scroll <= zoom.viewport + 1, JSON.stringify(zoom));
    await page.evaluate(() => { document.documentElement.style.zoom = ''; });

    await page.route('**/api/inbox/customer-threads/*/suggestions', (route) => route.fulfill({
      status: 500, contentType: 'application/json', body: JSON.stringify({ error: { message: 'suggestions unavailable' } }),
    }));
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => { if (typeof switchPage === 'function') switchPage('dialogue'); });
    await page.waitForSelector(`#dialogueList [data-dialogue-id="${threadId}"]`, { timeout: 15000 });
    await page.click(`#dialogueList [data-dialogue-id="${threadId}"]`);
    await page.waitForSelector('.dialogue-inline-error', { timeout: 15000 });
    const stateError = await page.textContent('.dialogue-inline-error');
    check('suggestion-load-error-is-visible', '建议读取失败显示可重试错误，不冒充没有建议',
      stateError.includes('建议或记忆读取失败'), stateError.trim());
    await page.unroute('**/api/inbox/customer-threads/*/suggestions');
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    report.checks.push({ id: 'scenario-completed', title: '真实页面完整流程能走完', pass: false, detail: message.slice(0, 300) });
    await shot('99-failure.png').catch(() => {});
  } finally {
    await context.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, options.out);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  const report = {
    label: options.label,
    url: options.url,
    generatedAt: new Date().toISOString(),
    checks: [],
    screenshots: [],
    pageErrors: [],
  };
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    await runScenario(browser, options, outDir, report);
  } catch (error) {
    if (error.infra) {
      console.error(`基础设施失败：${error.message}（请确认服务在 ${options.url} 运行）`);
      process.exit(EXIT_INFRA);
    }
    console.error(`浏览器不可用或场景异常：${error.message}`);
    process.exit(EXIT_INFRA);
  } finally {
    if (browser) await browser.close();
  }

  const failed = report.checks.filter((check) => !check.pass);
  report.exitCode = failed.length ? EXIT_DEFECT : EXIT_PASS;
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  for (const check of report.checks) {
    console.log(`${check.pass ? 'PASS' : 'FAIL'} ${check.id}: ${check.title} — ${check.detail}`);
  }
  console.log(`evidence: ${outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(EXIT_INFRA);
});
