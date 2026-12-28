#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction: a customer-confirmation card that Sela creates a
 * moment after it posts the AI reply must appear on its own.
 *
 * Sela runs as two steps: thread_post (the AI message) and then the suggest
 * call that creates the cards.  When the page is open and polling progress,
 * the sela->human transition triggers one reload; that reload fetches the
 * cards before they exist, and polling stops because the thread is now waiting
 * for the human.  So the reply shows up without its cards until the human
 * switches threads or reloads by hand.
 *
 * Usage:
 *   node tools/repro_customer_suggestion_arrival.cjs --url http://127.0.0.1:18199 --label before --out docs/repro/customer-suggestion-arrival/before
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
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18199', label: 'run', out: '' };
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

// 新账号会先弹未读的新功能公告，它盖住列表和发送按钮；多条未读会逐条弹出，
// 关掉一条后等一会儿看下一条，全部关完再操作。
async function dismissWhatsNew(page) {
  for (let round = 0; round < 8; round += 1) {
    const modal = page.locator('#whatsNewModal.show');
    const visible = round === 0
      ? await modal.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
      : await modal.waitFor({ state: 'visible', timeout: 700 }).then(() => true, () => false);
    if (!visible) return;
    await page.click('#whatsNewDismissButton');
    await modal.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
  }
  await settle(page);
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
  const check = (id, title, pass, detail) => report.checks.push({ id, title, pass: !!pass, detail: detail === undefined ? '' : String(detail) });

  try {
    await page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
    const status = await page.evaluate(async () => {
      const response = await fetch('/api/auth/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: 'hamid', pin: '', password: '' }),
      });
      return response.status;
    });
    if (status !== 200) throw new Error(`登录 hamid 失败：status=${status}`);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(
      () => getComputedStyle(document.getElementById('loginOverlay')).display === 'none',
      null, { timeout: 15000 },
    );
    await dismissWhatsNew(page);

    const customer = await page.evaluate(async (stamp) => {
      const response = await fetch('/api/customers', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `Card Arrival ${stamp}`, company: `Card Arrival ${stamp}`,
          country: '美国', website: `https://card-arrival-${stamp}.example` }),
      });
      return { status: response.status, body: await response.json() };
    }, Date.now());
    if (customer.status !== 201 && customer.status !== 200) throw new Error(`建客户失败：status=${customer.status}`);
    const customerId = customer.body.id;
    const opened = await page.evaluate(async (id) => {
      const response = await fetch(`/api/inbox/customers/${id}/thread`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return { status: response.status, body: await response.json() };
    }, customerId);
    const threadId = opened.body.thread.id;
    check('thread-ready', '客户对话已建立', !!threadId, `thread=${threadId}`);

    // Open the thread in the page, then send a human message so the thread is
    // waiting for Sela and the page starts polling its progress.
    await page.evaluate(() => { if (typeof switchPage === 'function') switchPage('dialogue'); });
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await dismissWhatsNew(page);
    await page.waitForSelector(`#dialogueList [data-dialogue-id="${threadId}"]`, { state: 'visible', timeout: 15000 });
    await page.click(`#dialogueList [data-dialogue-id="${threadId}"]`);
    await page.waitForSelector(`#dialogueThreadPane article[data-thread-id="${threadId}"]`, { timeout: 15000 });
    await page.fill('#dialogueReplyInput', '这个客户的进口情况挺重要，记一下。');
    await page.click('#dialogueComposer button[type="submit"]');
    await page.waitForSelector('#dialogueMessages .dialogue-msg--human', { timeout: 15000 });
    await screenAwaitingSela(page);

    const token = await page.evaluate(async () => {
      const response = await fetch('/api/integrations/sela/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return (await response.json()).token;
    });
    if (!token) throw new Error('服务令牌不可用');

    // Sela step 1: post the AI message (this flips the thread back to "human").
    const ai = await page.evaluate(async ({ token, threadId }) => {
      const response = await fetch(`/api/integrations/sela/threads/${threadId}/messages`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ text: '好，进口这块我提一条长期记忆的卡片给你确认。', seen_revision: 1 }),
      });
      return { status: response.status, body: await response.json() };
    }, { token, threadId });
    check('ai-message-posted', 'AI 回复已写入', ai.status === 200, `status=${ai.status}`);
    const aiMessageId = ai.body.thread.messages[ai.body.thread.messages.length - 1].id;

    // Deterministic timing: wait until the page itself has shown the reply
    // (that is the reload whose suggestions fetch comes back empty), then add
    // a short margin like Sela's second call, and only then create the cards.
    await page.waitForFunction(
      () => document.querySelectorAll('#dialogueMessages .dialogue-msg--sela').length >= 1,
      null, { timeout: 15000 },
    );
    await page.waitForTimeout(Number(process.env.CARD_DELAY || 800));
    const suggestions = await page.evaluate(async ({ token, threadId, aiMessageId }) => {
      const response = await fetch(`/api/integrations/sela/customer-threads/${threadId}/suggestions`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          source_message_id: aiMessageId,
          suggestions: [
            { type: 'memory', payload: { content: '客户以透明板为主', memory_key: 'clear-preference' }, idempotency_key: 'repro-mem-arrival' },
            { type: 'task', payload: { title: '跟进进口计划', due_date: '2027-01-05' }, idempotency_key: 'repro-task-arrival' },
          ],
        }),
      });
      return { status: response.status, body: await response.json() };
    }, { token, threadId, aiMessageId });
    check('cards-created', '卡片已在服务端建立', suggestions.status === 200,
      `status=${suggestions.status} n=${(suggestions.body.suggestions || []).length}`);

    // 卡片晚到时不能把人正在写的一半回信冲掉：先往回信框写几个字。
    await page.fill('#dialogueReplyInput', '先写一半的话');

    // The page was never touched after this point: wait for the reply to show
    // with its cards on its own.
    await page.waitForTimeout(9000);
    const state = await page.evaluate(() => ({
      aiVisible: !!document.querySelector('#dialogueMessages .dialogue-msg--sela'),
      cards: document.querySelectorAll('.dialogue-ai-suggestions').length,
      memory: document.querySelectorAll('[data-memory-suggestion]').length,
      task: document.querySelectorAll('[data-task-title]').length,
    }));
    await shot('01-after-ai-reply.png');
    check('cards-appear-without-manual-refresh', 'AI 回复出现后，稍后建的确认卡自己出现（不需要切走或刷新）',
      state.aiVisible && state.cards >= 1 && state.memory >= 1,
      JSON.stringify(state));
    const typed = await page.evaluate(() => {
      const input = document.getElementById('dialogueReplyInput');
      return input ? input.value : null;
    });
    check('typed-reply-kept', '卡片自己出现时，正在写的回信还在框里', typed === '先写一半的话',
      JSON.stringify(typed));

    // A manual reload must still show them (the data is fine; this is about timing).
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => { if (typeof switchPage === 'function') switchPage('dialogue'); });
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await dismissWhatsNew(page);
    await page.waitForSelector(`#dialogueList [data-dialogue-id="${threadId}"]`, { timeout: 15000 });
    await page.click(`#dialogueList [data-dialogue-id="${threadId}"]`);
    await page.waitForSelector(`#dialogueThreadPane article[data-thread-id="${threadId}"]`, { timeout: 15000 });
    await page.waitForSelector('.dialogue-ai-suggestions', { timeout: 15000 }).catch(() => {});
    await settle(page);
    const after = await page.evaluate(() => ({
      cards: document.querySelectorAll('.dialogue-ai-suggestions').length,
      memory: document.querySelectorAll('[data-memory-suggestion]').length,
    }));
    await shot('02-after-manual-reload.png');
    check('cards-visible-after-manual-reload', '手动刷新后卡片可见（数据本身没问题）',
      after.cards >= 1 && after.memory >= 1, JSON.stringify(after));
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    report.checks.push({ id: 'scenario-completed', title: '真实页面完整流程能走完', pass: false, detail: message.slice(0, 300) });
    await shot('99-failure.png').catch(() => {});
  } finally {
    await context.close();
  }
}

async function screenAwaitingSela(page) {
  // The composer send flips the thread to "sela"; wait until the page agrees.
  await page.waitForFunction(() => {
    const article = document.querySelector('#dialogueThreadPane article[data-thread-id]');
    return article && article.getAttribute('data-awaiting') !== 'sela' ? false : true;
  }, null, { timeout: 2000 }).catch(() => {});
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
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  const failed = report.checks.filter((item) => !item.pass);
  console.log(`${options.label}: ${report.checks.length - failed.length}/${report.checks.length} 项通过`);
  failed.forEach((item) => console.log(`  ✗ ${item.id} ${item.title} — ${item.detail}`));
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
