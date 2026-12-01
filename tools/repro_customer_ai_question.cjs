#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction: a question typed inside the customer's permanent
 * dialogue must reach the customer-restricted assistant, not the old
 * "is X due for a follow-up?" rule that only understands customer names.
 *
 * Before the fix, "这个客户有什么最新的进展，有什么可以跟进的点吗" is parsed as a
 * customer-name lookup by ask_customer.py and the page is answered with
 * 「没有找到「这个客户有什么最新的进展，有什么」这位客户。」. The thread is
 * flipped back to awaiting=human and sela never answers.
 *
 * Usage:
 *   node tools/repro_customer_ai_question.cjs --url http://127.0.0.1:18193 --label after --out docs/repro/customer-ai-question/after
 *
 * Exit codes: 0 pass, 20 reproduced defect/failed expectation, 21 infrastructure.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;
const QUESTION = '这个客户有什么最新的进展，有什么可以跟进的点吗';

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18193', label: 'run', out: '' };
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

    const company = `Customer AI Question ${Date.now()}`;
    const created = await page.evaluate(async (name) => {
      const response = await fetch('/api/customers', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, company: name, country: '澳大利亚', website: '' }),
      });
      return { status: response.status, body: await response.json() };
    }, company);
    check('fixture-customer-created', '创建真实测试客户', created.status === 200 || created.status === 201,
      `status=${created.status}`);
    if (!created.body.id) return;
    const customerId = created.body.id;

    await goToPage(page, 'customers');
    await page.fill('#ledgerSearch', company);
    await page.waitForSelector(`#ld-e-${customerId} [data-ld-open]`, { state: 'visible', timeout: 15000 });
    await page.click(`#ld-e-${customerId} [data-ld-open]`);
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('customerWorkspaceLoading').hidden, null, { timeout: 15000 });
    await settle(page);

    const entry = page.locator('#customerAiInboxButton');
    if (!(await entry.isVisible().catch(() => false))) {
      check('customer-entry-visible', '客户详情显示小对话气泡入口', false, '入口不存在或不可见');
      return;
    }
    await entry.click();
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await page.waitForSelector('#dialogueThreadPane article[data-thread-id]', { timeout: 15000 });
    await settle(page);
    const threadId = await page.getAttribute('#dialogueThreadPane article[data-thread-id]', 'data-thread-id');
    report.threadId = threadId;

    await page.fill('#dialogueReplyInput', QUESTION);
    await page.click('#dialogueComposer button[type="submit"]');
    await page.waitForFunction(
      () => document.querySelectorAll('#dialogueMessages .dialogue-msg--human').length > 0,
      null,
      { timeout: 15000 },
    );
    await page.waitForTimeout(800);
    await shot('01-question-in-customer-dialogue.png');

    const state = await page.evaluate(async (id) => {
      const response = await fetch(`/api/inbox/threads/${id}`, { credentials: 'same-origin' });
      const body = await response.json();
      const messages = (body.thread || {}).messages || [];
      return {
        awaiting: (body.thread || {}).awaiting,
        texts: messages.map((m) => String(m.text || '')),
        roles: messages.map((m) => m.role),
      };
    }, threadId);

    const legacyAnswer = state.texts.some((text) => text.includes('没有找到「') || text.includes('换个名字'));
    check('question-not-treated-as-customer-search', '客户对话里的追问没有被旧的跟进规则当成客户名查找',
      !legacyAnswer, `awaiting=${state.awaiting} messages=${JSON.stringify(state.texts)}`);
    check('question-waits-for-customer-assistant', '追问发出后对话在等客户助手回答，而不是被规则抢先答完',
      state.awaiting === 'sela', `awaiting=${state.awaiting}`);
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
