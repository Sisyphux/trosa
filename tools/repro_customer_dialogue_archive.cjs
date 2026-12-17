#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction for archiving a permanent customer dialogue.
 *
 * A customer:<id> thread opened from the customer workspace carries the 归档
 * button.  Archiving it through the real API keeps the thread on screen with an
 * 已归档 note and an undo toast, moves its list row to the 已归档 group, and
 * the customer page still reopens the same thread id.
 *
 * Usage:
 *   node tools/repro_customer_dialogue_archive.cjs --url http://127.0.0.1:18193 --label after --out docs/repro/customer-dialogue-archive/after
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

async function signIn(page, baseUrl) {
  // Dev databases have no PIN: a fresh internal viewer lands on the read-only
  // weekly board, and the account chooser is reached through the navigation index.
  await page.goto(`${baseUrl}/`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(
    () => !!document.querySelector('#page-dashboard.active, #page-overview.active')
      || getComputedStyle(document.getElementById('loginOverlay')).display !== 'none',
    null,
    { timeout: 20000 },
  );
  const onWeeklyBoard = await page.evaluate(() => !!document.querySelector('#page-overview.active'));
  if (onWeeklyBoard) {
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
  // A fresh account sees the unread new-feature announcement first; dismiss it.
  const whatsNew = page.locator('#whatsNewModal.show');
  await whatsNew.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
  if (await whatsNew.isVisible().catch(() => false)) {
    await page.click('#whatsNewDismissButton');
    await whatsNew.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
    await settle(page);
  }
}

async function openCustomerThread(page, company, customerId) {
  await goToPage(page, 'customers');
  await page.fill('#ledgerSearch', company);
  await page.waitForSelector(`#ld-e-${customerId} [data-ld-open]`, { state: 'visible', timeout: 15000 });
  await page.click(`#ld-e-${customerId} [data-ld-open]`);
  await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
  await page.waitForFunction(() => document.getElementById('customerWorkspaceLoading').hidden, null, { timeout: 15000 });
  await settle(page);
  const entry = page.locator('#customerAiInboxButton');
  const entryShown = await entry.isVisible().catch(() => false);
  if (!entryShown) return null;
  await entry.click();
  await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
  await page.waitForSelector('#dialogueThreadPane article[data-thread-id]', { timeout: 15000 });
  await settle(page);
  return page.getAttribute('#dialogueThreadPane article[data-thread-id]', 'data-thread-id');
}

async function threadStatus(page, threadId) {
  return page.evaluate(async (id) => {
    const response = await fetch(`/api/inbox/threads/${id}`, { credentials: 'same-origin' });
    const body = await response.json();
    return { status: response.status, thread: body.thread || null };
  }, threadId);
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
    await signIn(page, options.url);

    const company = `Dialogue Archive Repro ${Date.now()}`;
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

    const threadId = await openCustomerThread(page, company, customerId);
    check('customer-thread-opened', '从客户详情打开客户固定对话', !!threadId,
      threadId ? `thread=${threadId}` : '入口不可用');
    if (!threadId) return;
    report.threadId = threadId;
    await shot('01-thread-before-archive.png');

    const archiveButton = page.locator('#dialogueThreadPane .dialogue-close-btn', { hasText: '归档' });
    const archiveShown = await archiveButton.isVisible().catch(() => false);
    check('customer-thread-has-archive-button', '客户固定对话详情显示「归档」按钮', archiveShown,
      archiveShown ? '归档按钮可见' : '归档按钮不存在或不可见');
    if (!archiveShown) return;

    await archiveButton.click();
    await page.waitForSelector('#dialogueThreadPane .dialogue-closed-note', { timeout: 12000 }).catch(() => {});
    await page.locator('#toastContainer .toast-action').first().waitFor({ timeout: 12000 }).catch(() => {});
    await settle(page);

    const stayState = await page.evaluate((id) => {
      const article = document.querySelector('#dialogueThreadPane article[data-thread-id]');
      const note = document.querySelector('#dialogueThreadPane .dialogue-closed-note');
      const modal = document.getElementById('appDialogModal');
      return {
        threadId: article ? article.getAttribute('data-thread-id') : null,
        note: note ? note.innerText.trim() : '',
        modalOpen: !!(modal && modal.classList.contains('show')),
      };
    }, threadId);
    check('archive-stays-in-thread',
      '点归档后不弹确认框、留在原对话并显示「已归档」提示',
      !stayState.modalOpen && stayState.threadId === threadId && stayState.note.includes('已归档'),
      JSON.stringify(stayState));

    const archived = await threadStatus(page, threadId);
    check('archive-persists', '点归档后服务端状态为已关闭且归档人为人',
      archived.status === 200 && archived.thread && archived.thread.status === 'closed' && archived.thread.closed_by === 'human',
      JSON.stringify(archived.thread && { status: archived.thread.status, closed_by: archived.thread.closed_by }));
    const undoButton = page.locator('#toastContainer .toast-action').first();
    const undoShown = await undoButton.isVisible().catch(() => false);
    check('archive-undo-toast', '归档后的提示带「撤销」按钮', undoShown, '');
    await shot('03-thread-archived.png');

    const listState = await page.evaluate((id) => {
      const row = document.querySelector(`#dialogueList [data-dialogue-id="${id}"]`);
      const group = row && row.closest('.dialogue-group');
      const doneSection = document.querySelector('#dialogueList .dialogue-group[data-group="done"]');
      return {
        present: !!row,
        group: group ? group.getAttribute('data-group') : null,
        doneOpen: doneSection ? doneSection.getAttribute('data-open') : null,
        doneHasCount: !!(doneSection && doneSection.querySelector('.dialogue-group-label .tnum')),
        awaitingCount: typeof dialogueCounts === 'object' ? Number(dialogueCounts.awaiting_human || 0) : null,
      };
    }, threadId);
    check('archived-row-moves-to-archived-group', '归档后列表行进「已归档」分组且该组不显示条数',
      listState.present && listState.group === 'done' && !listState.doneHasCount, JSON.stringify(listState));
    await shot('04-archived-group-expanded.png');

    if (undoShown) {
      await undoButton.click();
      await page.waitForFunction((id) => {
        const article = document.querySelector(`#dialogueThreadPane article[data-thread-id="${id}"]`);
        return !!article && !article.querySelector('.dialogue-closed-note');
      }, threadId, { timeout: 12000 }).catch(() => {});
      await settle(page);
    }
    const undone = await threadStatus(page, threadId);
    check('undo-restores-thread', '点撤销后回到等你回复',
      !!undone.thread && undone.thread.status === 'open' && undone.thread.awaiting === 'human',
      JSON.stringify(undone.thread && { status: undone.thread.status, awaiting: undone.thread.awaiting }));
    await shot('05-thread-undone.png');

    // 搜索能找回已归档的记录：先再归档一次，然后在搜索框输入公司名。
    const archiveAgain = page.locator('#dialogueThreadPane .dialogue-close-btn', { hasText: '归档' });
    if (await archiveAgain.isVisible().catch(() => false)) {
      await archiveAgain.click();
      await page.waitForSelector('#dialogueThreadPane .dialogue-closed-note', { timeout: 12000 }).catch(() => {});
      await settle(page);
    }
    await page.waitForSelector('#dialogueSearchInput', { state: 'visible', timeout: 12000 });
    await page.fill('#dialogueSearchInput', company);
    await page.waitForFunction((id) => !!document.querySelector(`#dialogueList [data-dialogue-id="${id}"]`), threadId, { timeout: 12000 }).catch(() => {});
    await settle(page);
    const searchState = await page.evaluate((id) => {
      const row = document.querySelector(`#dialogueList [data-dialogue-id="${id}"]`);
      const group = row && row.closest('.dialogue-group');
      return { found: !!row, group: group ? group.getAttribute('data-group') : null };
    }, threadId);
    check('search-finds-archived-thread', '在对话搜索框输入公司名能找回已归档的对话',
      searchState.found && searchState.group === 'done', JSON.stringify(searchState));
    await shot('06-search-archived.png');
    await page.fill('#dialogueSearchInput', '');
    await settle(page);

    const reopenedId = await openCustomerThread(page, company, customerId);
    check('customer-page-reopens-same-thread', '归档后从客户页再打开仍是同一条对话',
      reopenedId === threadId, `thread=${reopenedId}`);
    const reopened = await threadStatus(page, threadId);
    check('reopen-persists-open', '重新打开后服务端状态回到等你回复',
      !!reopened.thread && reopened.thread.status === 'open' && reopened.thread.awaiting === 'human',
      JSON.stringify(reopened.thread && { status: reopened.thread.status, awaiting: reopened.thread.awaiting }));
    await shot('04-thread-reopened.png');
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
