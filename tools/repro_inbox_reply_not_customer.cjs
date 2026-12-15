#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction: replying inside a Sela conversation (for example
 * "<公司>：客户回信了", subject `prospect:<id>`) must not be taken by the old
 * follow-up rule as a customer-name search.
 *
 * Before the fix, "发一下我们的目录如何很简单问一下需求就行，不要超过五十次" is
 * parsed by ask_customer.py as an `ask` for the customer "发一下我们的目录" and
 * the page answers 「没有找到「发一下我们的目录」这位客户…」, flipping the
 * conversation back to awaiting=human.
 *
 * Usage:
 *   node tools/repro_inbox_reply_not_customer.cjs --url http://127.0.0.1:18320 --label before --out docs/repro/inbox-reply-not-customer/before
 *
 * Exit codes: 0 pass, 20 reproduced defect/failed expectation, 21 infrastructure.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;
const REPLY = '发一下我们的目录如何很简单问一下需求就行，不要超过五十次';

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18320', label: 'run', out: '' };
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
  const nav = name === 'dialogue' ? 'inbox' : name;
  if (await page.evaluate(() => document.getElementById('roomIndex').hidden)) {
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
  }
  await page.click(`#roomIndex [data-nav-page="${nav}"]`);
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

async function readThread(page, id) {
  return page.evaluate(async (threadId) => {
    const response = await fetch(`/api/inbox/threads/${threadId}`, { credentials: 'same-origin' });
    const body = await response.json();
    const thread = body.thread || {};
    const messages = thread.messages || [];
    return {
      awaiting: thread.awaiting,
      roles: messages.map((m) => m.role),
      texts: messages.map((m) => String(m.text || '')),
    };
  }, id);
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

    const tokenResult = await page.evaluate(async () => {
      const response = await fetch('/api/integrations/sela/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return { status: response.status, body: await response.json() };
    });
    check('service-token-ready', '隔离开发服务可创建 Sela 测试令牌', tokenResult.status === 200,
      `status=${tokenResult.status}`);
    if (!tokenResult.body.token) return;
    const token = tokenResult.body.token;

    const created = await page.evaluate(async ({ token, stamp }) => {
      const response = await fetch('/api/integrations/sela/threads', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          subject: `prospect:repro-${stamp}`,
          title: 'Acrilicos SIAPA SPA：客户回信了',
          text: '客户回信了：如果你们有现货，按规格确认价格，请发目录和规格。',
          awaiting: 'human',
        }),
      });
      return { status: response.status, body: await response.json() };
    }, { token, stamp: Date.now() });
    const threadId = ((created.body || {}).thread || {}).id;
    report.threadId = threadId || '';
    check('prospect-thread-created', '建好一条「客户回信了」对话（prospect: 开头）',
      (created.status === 200 || created.status === 201) && !!threadId, `status=${created.status}`);
    if (!threadId) return;

    await goToPage(page, 'dialogue');
    const row = `#dialogueList [data-dialogue-id="${threadId}"]`;
    await page.waitForSelector(row, { state: 'visible', timeout: 15000 });
    await page.click(row);
    await page.waitForSelector('#dialogueReplyInput', { state: 'visible', timeout: 15000 });
    await settle(page);

    await page.fill('#dialogueReplyInput', REPLY);
    const replyResponse = page.waitForResponse(
      (res) => res.url().includes(`/api/inbox/threads/${threadId}/reply`), { timeout: 15000 });
    await page.click('#dialogueComposer button[type="submit"]');
    await replyResponse;
    await page.waitForTimeout(1200);
    // 没有被旧规则当场回答时（answered=false），页面按既有行为跳去下一条等你回复的对话，这里点回这条看结果。
    const selected = await page.evaluate(() => {
      const el = document.querySelector('#dialogueThreadPane article[data-thread-id]');
      return el ? el.getAttribute('data-thread-id') : '';
    });
    if (selected !== threadId) {
      const rowAgain = `#dialogueList [data-dialogue-id="${threadId}"]`;
      await page.waitForSelector(rowAgain, { state: 'visible', timeout: 15000 });
      await page.click(rowAgain);
      await page.waitForSelector(`#dialogueThreadPane article[data-thread-id="${threadId}"]`, { timeout: 15000 });
      await page.waitForTimeout(600);
    }
    await shot('01-reply-in-prospect-thread.png');

    const state = await readThread(page, threadId);
    const pageText = await page.evaluate(() => document.getElementById('dialogueMessages').innerText || '');
    check('reply-stays-human-message', '回复留在对话里，没有多出一条旧规则的「没有找到」',
      state.roles.length === 2 && state.roles[0] === 'sela' && state.roles[1] === 'human'
        && !state.texts.some((text) => text.includes('没有找到') || text.includes('换个名字')),
      `roles=${JSON.stringify(state.roles)} texts=${JSON.stringify(state.texts)}`);
    check('reply-waits-for-sela', '回复后对话在等 sela 回答，而不是被改回等人回答',
      state.awaiting === 'sela', `awaiting=${state.awaiting}`);
    check('page-shows-no-not-found', '页面上没有出现「没有找到」',
      !pageText.includes('没有找到') && !pageText.includes('换个名字'), pageText.slice(0, 200));

    // 正常的「和 sela 说」对话里，问某客户该不该跟进仍然由规则当场回答。
    await page.evaluate(() => startDialogueNote());
    await page.waitForSelector('#dialogueReplyInput', { state: 'visible', timeout: 8000 });
    await page.fill('#dialogueReplyInput', '不存在的某某公司是不是该跟进了？');
    await page.click('#dialogueComposer button[type="submit"]');
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('#dialogueMessages .dialogue-msg[data-role="sela"] .dialogue-msg-text'))
        .some((el) => (el.innerText || '').includes('没有找到')),
      null,
      { timeout: 15000 },
    );
    const noteReply = await page.evaluate(() => {
      const list = Array.from(document.querySelectorAll('#dialogueMessages .dialogue-msg[data-role="sela"] .dialogue-msg-text'));
      return list.length ? list[list.length - 1].innerText : '';
    });
    check('note-thread-followup-still-answers', '「和 sela 说」里问跟进仍然当场回答',
      noteReply.includes('没有找到'), noteReply.slice(0, 120));
    await shot('02-note-thread-answer.png');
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
  const failed = report.checks.filter((c) => !c.pass);
  report.exitCode = failed.length ? EXIT_DEFECT : EXIT_PASS;
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  for (const c of report.checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.id}  —  ${c.title}\n        ${c.detail}`);
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} 项通过；证据：${path.relative(ROOT, outDir) || outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
