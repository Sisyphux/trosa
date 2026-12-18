#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction: after a reply is sent from the Inbox composer,
 * the textarea must clear right away instead of still showing the previous text.
 *
 * Before the fix, submitDialogueReply() cleared the draft variables, then
 * loadDialogue({quiet:true}) -> selectDialogueThread() ran
 * captureDialogueDraftFromInput(), read the still-filled textarea (disabled but
 * unchanged), put the old text back into dialogueDraft and stored it as a draft,
 * then re-rendered the composer with the old text.  The same capture also runs
 * on background refresh / assistant-reply reload / switching threads while text
 * is still in the box, so the old text comes back into the box (and a draft).
 *
 * Usage:
 *   node tools/repro_inbox_reply_clear.cjs --url http://127.0.0.1:18197 --label before --out docs/repro/inbox-reply-clear/before
 *
 * Exit codes: 0 pass, 20 reproduced defect/failed expectation, 21 infrastructure.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;
const REPLY = '他回信了，说目前没有印尼物流渠道，我们还是简单回复一下。我们中国也是工厂，而且是主体，如果他们习惯在中国采购的话，我们也可以提供报价。';
const SECOND_REPLY = '那就按中国工厂的口径回复，报 FOB 价格并问他常用规格。';
const DRAFT_TEXT = '先写一半的话';

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18197', label: 'run', out: '' };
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

async function signIn(page, baseUrl) {
  await page.goto(`${baseUrl}/`, { waitUntil: 'load', timeout: 30000 });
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
  // 新账号会先弹未读的新功能公告，关掉再操作。
  const whatsNew = page.locator('#whatsNewModal.show');
  await whatsNew.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
  if (await whatsNew.isVisible().catch(() => false)) {
    await page.click('#whatsNewDismissButton');
    await whatsNew.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
    await settle(page);
  }
}

async function openThread(page, threadId) {
  const row = `#dialogueList [data-dialogue-id="${threadId}"]`;
  await page.waitForSelector(row, { state: 'visible', timeout: 15000 });
  await page.click(row);
  await page.waitForSelector(`#dialogueThreadPane article[data-thread-id="${threadId}"]`, { timeout: 15000 });
  await page.waitForSelector('#dialogueReplyInput', { state: 'visible', timeout: 15000 });
  await page.waitForTimeout(500);
}

async function replyInputValue(page) {
  return page.evaluate(() => {
    const input = document.getElementById('dialogueReplyInput');
    return input ? input.value : null;
  });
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
  const check = (id, title, pass, detail) => report.checks.push({ id, title, pass: !!pass, detail: detail === undefined ? '' : String(detail) });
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

    // 通过 sela 集成接口建一条测试对话（虚构公司，只写隔离开发库）。
    const tokenResult = await page.evaluate(async () => {
      const response = await fetch('/api/integrations/sela/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return { status: response.status, body: await response.json() };
    });
    if (tokenResult.status !== 200 || !tokenResult.body.token) {
      check('service-token-ready', '隔离开发服务可创建 Sela 测试令牌', false, `status=${tokenResult.status}`);
      throw new Error('service token unavailable');
    }
    const token = tokenResult.body.token;
    const created = await page.evaluate(async ({ token, stamp }) => {
      const response = await fetch('/api/integrations/sela/threads', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          subject: `prospect:repro-reply-clear-${stamp}`,
          title: 'Sawers：等你回复',
          text: '客户回信了，说目前没有印尼物流渠道，问我们是否可以在中国采购。',
          awaiting: 'human',
        }),
      });
      return { status: response.status, body: await response.json() };
    }, { token, stamp: Date.now() });
    const threadId = ((created.body || {}).thread || {}).id;
    const other = await page.evaluate(async ({ token, stamp }) => {
      const response = await fetch('/api/integrations/sela/threads', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          subject: `prospect:repro-reply-clear-other-${stamp}`,
          title: '另一家：等你回复',
          text: '另一条测试对话。',
          awaiting: 'human',
        }),
      });
      return { status: response.status, body: await response.json() };
    }, { token, stamp: Date.now() });
    const otherId = ((other.body || {}).thread || {}).id;
    check('thread-created', '建好两条测试对话', !!threadId && !!otherId, `thread=${threadId} other=${otherId}`);

    await goToPage(page, 'dialogue');
    await openThread(page, threadId);

    // 1) 发送后输入框立刻清空，并且回话刷新完成后仍为空（不会把旧文字带回来）。
    await page.fill('#dialogueReplyInput', REPLY);
    const replyResponse = page.waitForResponse(
      (res) => res.url().includes(`/api/inbox/threads/${threadId}/reply`), { timeout: 15000 });
    await page.click('#dialogueComposer button[type="submit"]');
    await replyResponse;
    await page.waitForFunction(() => {
      const button = document.querySelector('#dialogueComposer button[type="submit"]');
      return button && !button.disabled;
    }, null, { timeout: 10000 });
    const afterSendImmediate = await replyInputValue(page);
    await page.waitForTimeout(1200);
    const afterSendSettled = await replyInputValue(page);
    await shot('01-after-reply.png');
    check('cleared-after-send', '发送后输入框立刻清空', afterSendImmediate === '', JSON.stringify(afterSendImmediate).slice(0, 160));
    check('still-cleared-after-refresh', '回话刷新完成后输入框仍为空（不显示上一条）', afterSendSettled === '', JSON.stringify(afterSendSettled).slice(0, 160));

    // 2) 再发一条：旧文字不会又冒出来，新的发出去并清空。
    await page.fill('#dialogueReplyInput', SECOND_REPLY);
    const secondResponse = page.waitForResponse(
      (res) => res.url().includes(`/api/inbox/threads/${threadId}/reply`), { timeout: 15000 });
    await page.click('#dialogueComposer button[type="submit"]');
    await secondResponse;
    await page.waitForFunction(() => {
      const button = document.querySelector('#dialogueComposer button[type="submit"]');
      return button && !button.disabled;
    }, null, { timeout: 10000 });
    await page.waitForTimeout(1200);
    const secondValue = await replyInputValue(page);
    await shot('02-after-second-reply.png');
    check('second-reply-clear', '连续发第二条后输入框为空', secondValue === '', JSON.stringify(secondValue).slice(0, 160));

    // 3) 切到别的对话再切回来：已发出去的字不变成草稿留在框里。
    await openThread(page, otherId);
    await openThread(page, threadId);
    const afterSwitch = await replyInputValue(page);
    await shot('03-after-switch.png');
    check('no-draft-left-after-switch', '切回原对话不显示已发出的文字', afterSwitch === '', JSON.stringify(afterSwitch).slice(0, 160));

    // 4) 没发出去的草稿：切走再回来还在（不能为了清空把草稿功能弄坏）。
    await page.fill('#dialogueReplyInput', DRAFT_TEXT);
    await page.waitForTimeout(200);
    await openThread(page, otherId);
    const otherInput = await replyInputValue(page);
    await openThread(page, threadId);
    const draftRestored = await replyInputValue(page);
    await shot('04-draft-restored.png');
    check('draft-not-shown-on-other-thread', '切到别的对话不显示这条的草稿', otherInput === '', JSON.stringify(otherInput).slice(0, 120));
    check('draft-restored', '没发出去的草稿切回来还在', draftRestored === DRAFT_TEXT, JSON.stringify(draftRestored).slice(0, 120));

    // 5) 「和 sela 说」发出去后输入框也清空，旧字不留进随后打开的那条对话。
    await page.evaluate(() => startDialogueNote());
    await page.waitForSelector('#dialogueReplyInput', { state: 'visible', timeout: 8000 });
    await page.fill('#dialogueReplyInput', DRAFT_TEXT + '（和 sela 说）');
    const noteResponse = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/inbox\/threads$/.test(new URL(res.url()).pathname), { timeout: 15000 });
    await page.click('#dialogueComposer button[type="submit"]');
    await noteResponse;
    await page.waitForFunction(() => {
      const article = document.querySelector('#dialogueThreadPane article[data-thread-id]');
      const button = document.querySelector('#dialogueComposer button[type="submit"]');
      return article && button && !button.disabled;
    }, null, { timeout: 15000 });
    await page.waitForTimeout(1200);
    const noteCleared = await replyInputValue(page);
    await shot('05-after-note.png');
    check('note-mode-cleared', '「和 sela 说」发出去后输入框清空', noteCleared === '', JSON.stringify(noteCleared).slice(0, 160));

    await context.close();
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    report.checks.push({ id: 'scenario-completed', title: '真实页面完整流程能走完', pass: false, detail: message.slice(0, 300) });
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) {
      console.error(`基础设施失败：${message}（请确认服务在 ${options.url} 运行）`);
      process.exit(EXIT_INFRA);
    }
  } finally {
    if (browser) await browser.close();
  }
  const failed = report.checks.filter((c) => !c.pass);
  report.exitCode = failed.length ? EXIT_DEFECT : EXIT_PASS;
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  for (const c of report.checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.id}  —  ${c.title}${c.pass ? '' : '\n        ' + c.detail}`);
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} 项通过；证据：${path.relative(ROOT, outDir) || outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
