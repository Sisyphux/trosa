#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction: quote one passage of an assistant message and reply to it.
 *
 * Before the feature selecting text in a message only lets the browser copy it,
 * and the reply box has nothing above it. After the feature the selection alone
 * puts the passage above the reply box (no extra click), and the sent reply
 * carries it as hints.quote so the assistant knows which sentence the answer is
 * about.
 *
 * Usage:
 *   node tools/repro_inbox_quote_reply.cjs --url http://127.0.0.1:18196 --label before --out docs/repro/inbox-quote-reply/before
 *
 * Exit codes: 0 pass, 20 reproduced defect/failed expectation, 21 infrastructure.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;
const ASSISTANT_TEXT = '有的。公开的提单数据里能查到加拿大这家（士嘉堡 100 Dynamic Drive 那个地址）的进口记录：ImportYeti 显示 38 票海运、平均每票 2.19 TEU，最近一票是 2026 年 4 月 8 日，供应商全在中国。\n\n另外他们官网挂着假期通知，12 月 25-27 和 1 月 1 日关门，1 月 4 日才重开，回价的事你可能想压在这几天之前。';
const REPLY_TEXT = '那就压在这几天前回，先给个大概价。';

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18196', label: 'run', out: '' };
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
  } catch (error) { throw new Error('Playwright 未安装：请在 browser-extension 执行 npm ci'); }
}

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(350);
}

async function signIn(page, baseUrl) {
  await page.goto(`${baseUrl}/`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(
    () => !!document.querySelector('#page-overview.active')
      || getComputedStyle(document.getElementById('loginOverlay')).display !== 'none',
    null,
    { timeout: 20000 },
  );
  if (await page.evaluate(() => !!document.querySelector('#page-overview.active'))) {
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
    await settle(page);
    await page.click('#roomIndex #accountButton');
  }
  await page.waitForSelector('#loginUsers [data-user-id="hamid"]', { state: 'visible', timeout: 10000 });
  await page.click('#loginUsers [data-user-id="hamid"]');
  await page.waitForFunction(
    () => getComputedStyle(document.getElementById('loginOverlay')).display === 'none',
    null,
    { timeout: 15000 },
  );
  await settle(page);
  const whatsNew = page.locator('#whatsNewModal.show');
  await whatsNew.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
  if (await whatsNew.isVisible().catch(() => false)) {
    await page.click('#whatsNewDismissButton');
    await whatsNew.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
    await settle(page);
  }
}

async function goToDialogue(page) {
  if (await page.evaluate(() => document.getElementById('roomIndex').hidden)) {
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
  }
  await page.click('#roomIndex [data-nav-page="inbox"]');
  await page.waitForFunction(() => {
    const el = document.getElementById('page-dialogue');
    return el && !el.hidden && getComputedStyle(el).display !== 'none';
  }, null, { timeout: 12000 });
  await settle(page);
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
  const check = (id, title, pass, detail) => report.checks.push({
    id, title, pass: !!pass, detail: detail === undefined ? '' : String(detail),
  });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const page = await context.newPage();
    page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
    const shot = async (name) => {
      await settle(page);
      await page.screenshot({ path: path.join(outDir, name) });
      report.screenshots.push(name);
    };

    await signIn(page, options.url);

    const token = await page.evaluate(async () => {
      const response = await fetch('/api/integrations/sela/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return (await response.json()).token;
    });
    if (!token) { check('service-token-ready', '隔离开发服务可创建 Sela 测试令牌', false, 'no token'); throw new Error('service token unavailable'); }
    const created = await page.evaluate(async ({ token, text }) => {
      const response = await fetch('/api/integrations/sela/threads', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          subject: `prospect:repro-quote-${Date.now()}`,
          title: 'Sawers：等你回复',
          text,
          awaiting: 'human',
        }),
      });
      return { status: response.status, body: await response.json() };
    }, { token, text: ASSISTANT_TEXT });
    const threadId = ((created.body || {}).thread || {}).id;
    check('thread-created', '建好一条测试对话（虚构公司，只写隔离开发库）', !!threadId, `thread=${threadId}`);
    if (!threadId) throw new Error('thread not created');

    await goToDialogue(page);
    await page.waitForSelector(`#dialogueList [data-dialogue-id="${threadId}"]`, { state: 'visible', timeout: 15000 });
    await page.click(`#dialogueList [data-dialogue-id="${threadId}"]`);
    await page.waitForSelector('#dialogueReplyInput', { state: 'visible', timeout: 15000 });
    await page.waitForTimeout(500);

    // 1) 在助手消息里选中一段话：不用点按钮，这段话直接挂到回复框上方。
    const para = await page.evaluate(() => {
      const el = document.querySelector('#dialogueMessages .dialogue-msg--sela .dialogue-msg-text .dialogue-p');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    check('assistant-paragraph-present', '助手消息里有可选的正文', !!para);
    if (!para) throw new Error('no assistant paragraph');
    await page.mouse.move(para.x + 8, para.y + 8);
    await page.mouse.down();
    await page.mouse.move(para.x + para.w * 0.6, para.y + 9, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    const quoteBlock = await page.evaluate(() => {
      const block = document.querySelector('#dialogueComposer .dialogue-composer-quote');
      return block ? { who: (block.querySelector('.dialogue-composer-quote-who') || {}).textContent || '',
        text: (block.querySelector('.dialogue-composer-quote-text') || {}).textContent || '' } : null;
    });
    check('quote-appears-on-selection', '选中消息里的文字后，这段话直接挂到回复框上方', !!quoteBlock && quoteBlock.text.length > 4,
      quoteBlock ? `${quoteBlock.who}｜${quoteBlock.text.slice(0, 30)}` : 'no block');
    await shot('01-selection.png');

    // 2) 引用一直挂在回复框上方，写回复时也看得到答的是哪句。
    await page.fill('#dialogueReplyInput', REPLY_TEXT);
    await shot('02-quoted-composer.png');

    // 3) 写一句回复发出去：请求带 quote，回复里保留被引用的原话。
    const [request, response] = await Promise.all([
      page.waitForRequest((req) => req.url().includes(`/api/inbox/threads/${threadId}/reply`), { timeout: 15000 }),
      page.waitForResponse((res) => res.url().includes(`/api/inbox/threads/${threadId}/reply`), { timeout: 15000 }),
      page.click('#dialogueComposer button[type="submit"]'),
    ]);
    let sentBody = {};
    try { sentBody = JSON.parse(request.postData() || '{}'); } catch (error) { sentBody = {}; }
    check('reply-carries-quote', '发出的回复带着 quote', !!(sentBody.quote && sentBody.quote.text),
      JSON.stringify(sentBody.quote || null));
    check('reply-status-ok', '回复接口返回成功', response.status() === 200, `status=${response.status()}`);

    const stored = await page.evaluate(async (id) => {
      const res = await fetch(`/api/inbox/threads/${id}`, { credentials: 'same-origin' });
      const body = await res.json();
      const thread = body.thread || {};
      const human = (thread.messages || []).filter((m) => m.role === 'human').pop() || null;
      return { status: res.status, human };
    }, threadId);
    const storedQuote = stored.human && stored.human.hints && stored.human.hints.quote ? stored.human.hints.quote : null;
    check('stored-quote-on-message', '存下来的这条人消息带 hints.quote', !!storedQuote,
      JSON.stringify(storedQuote));

    await page.waitForTimeout(800);
    const rendered = await page.evaluate(() => {
      const block = document.querySelector('#dialogueMessages .dialogue-msg--human .dialogue-msg-quote');
      return block ? block.textContent : '';
    });
    check('sent-message-shows-quote', '回复里显示出被引用的原话', String(rendered).length > 4, rendered.slice(0, 40));
    await shot('03-sent-with-quote.png');

    // 4) 引用用掉就收起，输入框也清空；取消引用也不影响已经发出的消息。
    const gone = await page.evaluate(() => !document.querySelector('#dialogueComposer .dialogue-composer-quote'));
    check('quote-cleared-after-send', '发出后回复框上方的引用收起', gone);

    // 5) 取消引用：挂上再点 ×，请求里就没有 quote。
    const para2 = await page.evaluate(() => {
      const el = document.querySelector('#dialogueMessages .dialogue-msg--sela .dialogue-msg-text .dialogue-p');
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    await page.mouse.move(para2.x + 8, para2.y + 8);
    await page.mouse.down();
    await page.mouse.move(para2.x + para2.w * 0.5, para2.y + 9, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    await page.waitForTimeout(200);
    const attachedAgain = await page.evaluate(() => !!document.querySelector('#dialogueComposer .dialogue-composer-quote'));
    const closeVisible = await page.evaluate(() => !!document.querySelector('#dialogueComposer .dialogue-composer-quote-close'));
    if (closeVisible) await page.click('#dialogueComposer .dialogue-composer-quote-close');
    await page.waitForTimeout(200);
    const clearedByClose = await page.evaluate(() => !document.querySelector('#dialogueComposer .dialogue-composer-quote'));
    check('quote-can-be-cancelled', '引用能取消：「×」之后回复框上方不再挂着它',
      attachedAgain && closeVisible && clearedByClose,
      `attached=${attachedAgain} close=${closeVisible} cleared=${clearedByClose}`);

    // 6) 手机上长按选字不经过 mouseup：松手（touchend）也要挂上引用。
    await page.setViewportSize({ width: 390, height: 844 });
    await settle(page);
    const touchComposer = await page.evaluate(() => !!document.querySelector('#dialogueComposer .dialogue-field'));
    if (touchComposer) {
      await page.evaluate(() => {
        const body = document.querySelector('#dialogueMessages .dialogue-msg--sela .dialogue-msg-text');
        const textNode = body.querySelector('.dialogue-p') ? body.querySelector('.dialogue-p').firstChild : body.firstChild;
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, Math.min(12, textNode.textContent.length));
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const touch = new Touch({ identifier: 1, target: body, clientX: 10, clientY: 10 });
        body.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [touch] }));
      });
      await page.waitForTimeout(700);
    }
    const touchQuote = await page.evaluate(() => {
      const block = document.querySelector('#dialogueComposer .dialogue-composer-quote');
      return block ? { text: (block.querySelector('.dialogue-composer-quote-text') || {}).textContent || '',
        overflow: document.documentElement.scrollWidth > window.innerWidth } : null;
    });
    check('quote-appears-on-touch-selection', '手机上长按选字松手后也挂上引用，窄屏不横向溢出',
      !!touchQuote && touchQuote.text.length > 4 && !touchQuote.overflow,
      touchQuote ? `${touchQuote.text.slice(0, 24)} overflow=${touchQuote.overflow}` : 'no block');
    await shot('04-touch-selection.png');
    await page.evaluate(() => { if (window.clearDialogueQuote) window.clearDialogueQuote(); });
    await page.setViewportSize({ width: 1440, height: 900 });

    check('no-page-errors', '页面没有脚本错误', report.pageErrors.length === 0, report.pageErrors.join(' | '));
  } catch (error) {
    report.error = String((error && error.message) || error);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  const failed = report.checks.filter((item) => !item.pass);
  report.summary = { total: report.checks.length, passed: report.checks.length - failed.length, failed: failed.length };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.summary));
  for (const item of report.checks) console.log(`${item.pass ? 'PASS' : 'FAIL'} ${item.id}: ${item.title}${item.pass ? '' : ' — ' + item.detail}`);
  if (report.error) console.log('ERROR ' + report.error);
  if (report.error && !report.checks.length) process.exit(EXIT_INFRA);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main().catch((error) => { console.error(error); process.exit(EXIT_INFRA); });
