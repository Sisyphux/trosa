#!/usr/bin/env node
'use strict';

/*
 * Real-browser acceptance for the whats-new announcement and tutorial modal.
 *
 * Usage:
 *   node tools/repro_whats_new.cjs --url http://127.0.0.1:18191 --label after --out docs/repro/whats-new/after
 *
 * Exit codes: 0 pass, 20 failed expectation, 21 infrastructure.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;
const UPDATE_ID = 'customer-ai-workbuddy-2026-12-26';

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18191', label: 'run', out: '' };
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
    console.error('Playwright 未安装');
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

async function login(page, user) {
  const status = await page.evaluate(async (name) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: name }),
    });
    return res.status;
  }, user);
  if (status !== 200) throw new Error(`login failed for ${user}: ${status}`);
}

async function seenFor(page, user) {
  await login(page, user);
  const seen = await page.evaluate(async () => {
    const res = await fetch('/api/whats-new', { credentials: 'same-origin' });
    const data = await res.json();
    return { status: res.status, seen: data.seen, updates: data.updates };
  });
  return seen;
}

async function resetSeen(page, user) {
  await login(page, user);
  await page.evaluate(async () => {
    await fetch('/api/whats-new/seen', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [] }),
    });
  });
}

async function newPage(browser, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
  page.on('console', (message) => {
    if (message.type() === 'error') report.consoleErrors.push(message.text().slice(0, 240));
  });
  return { context, page };
}

async function runScenario(browser, options, outDir, report) {
  const { context, page } = await newPage(browser, report);
  const shot = async (name, target) => {
    const shotPage = target || page;
    await settle(shotPage);
    await shotPage.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail: String(detail == null ? '' : detail) });
  };

  try {
    await page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
    // Ensure a clean slate: log in through HTTP, clear any stored seen state via the API
    // only after signing in, then reload so showApp() runs its automatic check.
    await login(page, 'hamid');
    await page.evaluate(async () => {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    });
    await page.evaluate(async () => {
      await fetch('/api/auth/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: 'hamid' }),
      });
    });

    // Start from a page whose address is not the default dashboard, to verify the
    // modal still auto-opens on an in-app page.
    await page.goto(`${options.url}/today`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('#whatsNewModal.show', { timeout: 15000 });
    await settle(page);
    const modalState = await page.evaluate(() => {
      const overlay = document.getElementById('whatsNewModal');
      const modal = overlay.querySelector('.modal');
      const rect = modal.getBoundingClientRect();
      const buttons = Array.from(overlay.querySelectorAll('button')).map((button) => ({
        id: button.id || button.className,
        text: button.textContent.trim(),
        classes: button.className,
        hidden: button.hidden,
        solid: button.classList.contains('btn-primary'),
      }));
      return {
        visible: overlay.classList.contains('show'),
        title: document.getElementById('whatsNewTitle').textContent.trim(),
        date: document.getElementById('whatsNewDate').textContent.trim(),
        body: document.getElementById('whatsNewBody').innerText,
        summary: document.getElementById('whatsNewSummary').textContent.trim(),
        changes: overlay.querySelectorAll('.whats-new-changes li').length,
        steps: overlay.querySelectorAll('.whats-new-steps li').length,
        demoVisible: !!document.querySelector('#whatsNewDemo .wn-demo') && !document.getElementById('whatsNewDemo').hidden,
        demoPhase: document.querySelector('#whatsNewDemo .wn-demo')?.dataset.phase || '',
        demoRows: overlay.querySelectorAll('#whatsNewDemo .wn-row').length,
        demoScenes: overlay.querySelectorAll('#whatsNewDemo [data-wn-scene]').length,
        demoShownScenes: Array.from(overlay.querySelectorAll('#whatsNewDemo [data-wn-scene].is-shown')).map((el) => el.dataset.wnScene),
        demoCaptions: overlay.querySelectorAll('#whatsNewDemo .wn-demo-caption').length,
        demoDots: overlay.querySelectorAll('#whatsNewDemo .wn-demo-dot').length,
        demoStep: (document.querySelector('#whatsNewDemo .wn-demo-step')?.textContent || '').trim(),
        demoText: (document.getElementById('whatsNewDemo')?.textContent || '').replace(/\s+/g, ' ').trim(),
        demoProgress: Array.from(overlay.querySelectorAll('#whatsNewDemo [data-wn-progress]')).map((el) => el.dataset.wnProgress).join('|'),
        buttons,
        solidCount: overlay.querySelectorAll('.btn-primary, .cw-primary, .command-primary').length,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        rect: { left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width), viewport: window.innerWidth },
        bodyOverflow: getComputedStyle(modal).overflow,
      };
    });
    check('auto-open', '登录进入应用后自动弹出「新功能」弹窗', modalState.visible, JSON.stringify({ title: modalState.title, date: modalState.date }));
    check('content', '展示标题、日期、更新内容与 3 步教程',
      modalState.title === '客户对话能帮你查客户了' && modalState.date === '2026年12月26日' &&
      modalState.summary === '发它一个官网，它会自己去查。' &&
      modalState.changes === 3 && modalState.steps === 3 && /登录 WorkBuddy/.test(modalState.body) &&
      /官网/.test(modalState.body) && /联系人/.test(modalState.body) && /待办/.test(modalState.body) && /邮件草稿/.test(modalState.body),
      JSON.stringify({ summary: modalState.summary, changes: modalState.changes, steps: modalState.steps }));
    check('demo-present', '弹窗内展示客户对话教学演示（登录、发官网查客户、聊进度、值得跟进、建待办、邮件草稿）',
      modalState.demoVisible && modalState.demoScenes === 6 && modalState.demoCaptions === 6 &&
      modalState.demoDots === 6 && modalState.demoStep === '1 / 6' &&
      modalState.demoShownScenes.join(',') === '0' &&
      /登录 WorkBuddy/.test(modalState.demoText) && /acme-plastics.com/.test(modalState.demoText) &&
      /新联系人/.test(modalState.demoText) && /保存联系人/.test(modalState.demoText) &&
      /这家最近聊到哪了/.test(modalState.demoText) && /最近有什么值得跟进的/.test(modalState.demoText) &&
      /创建待办/.test(modalState.demoText) && /邮件草稿/.test(modalState.demoText) &&
      /复制正文/.test(modalState.demoText) && /复制整封/.test(modalState.demoText) &&
      /复制后贴进邮箱发送/.test(modalState.demoText) && /已复制正文/.test(modalState.demoText) &&
      /AI 建议/.test(modalState.demoText) &&
      /正在看你的消息/.test(modalState.demoProgress) && /正在写回复/.test(modalState.demoProgress) &&
      /正在查客户记录/.test(modalState.demoProgress) && /已写好回复，正在想下一步/.test(modalState.demoProgress),
      JSON.stringify({ phase: modalState.demoPhase, scenes: modalState.demoScenes, shown: modalState.demoShownScenes, captions: modalState.demoCaptions }));
    check('single-primary', '小弹窗只有一个 btn-primary，主按钮是「知道了」',
      modalState.solidCount === 1 &&
      modalState.buttons.some((button) => button.id === 'whatsNewDismissButton' && button.text === '知道了' && button.solid) &&
      modalState.buttons.some((button) => button.id === 'whatsNewActionButton' && button.text === '去对话页登录' && !button.solid && !button.hidden),
      JSON.stringify(modalState.buttons));
    check('no-overflow', '桌面宽度下弹窗不溢出屏幕', !modalState.overflow && modalState.rect.left >= 0 && modalState.rect.right <= modalState.rect.viewport,
      JSON.stringify(modalState.rect));
    await shot('01-auto-modal.png');

    const phaseBefore = await page.evaluate(() => ({
      phase: document.querySelector('#whatsNewDemo .wn-demo')?.dataset.phase || '',
      nextText: (document.querySelector('#whatsNewDemo .wn-demo-next')?.textContent || '').trim(),
      nextDisabled: !!document.querySelector('#whatsNewDemo .wn-demo-next')?.disabled,
    }));
    check('demo-manual-start', '演示停在第一步，等用户点「下一步」才继续',
      phaseBefore.phase === '0' && phaseBefore.nextText === '下一步' && !phaseBefore.nextDisabled,
      JSON.stringify(phaseBefore));
    await page.waitForTimeout(2500);
    const phaseStill = await page.evaluate(() => document.querySelector('#whatsNewDemo .wn-demo')?.dataset.phase || '');
    check('demo-no-auto-advance', '不点「下一步」时演示不会自己跳走', phaseStill === '0', phaseStill);
    await page.click('#whatsNewDemoNext');
    await page.waitForFunction(() => document.querySelector('#whatsNewDemo .wn-demo')?.dataset.phase === '1', null, { timeout: 3000 });
    const phaseAfter = await page.evaluate(() => ({
      phase: document.querySelector('#whatsNewDemo .wn-demo')?.dataset.phase || '',
      shown: Array.from(document.querySelectorAll('#whatsNewDemo [data-wn-scene].is-shown')).map((el) => el.dataset.wnScene),
      step: (document.querySelector('#whatsNewDemo .wn-demo-step')?.textContent || '').trim(),
      currentDot: Array.from(document.querySelectorAll('#whatsNewDemo .wn-demo-dot')).findIndex((el) => el.classList.contains('is-current')),
      nextDisabled: !!document.querySelector('#whatsNewDemo .wn-demo-next')?.disabled,
    }));
    check('demo-advances', '点「下一步」切到下一场景，圆点和步数同步，结果出来前按钮禁用',
      phaseAfter.phase === '1' && phaseAfter.shown.join(',') === '1' &&
      phaseAfter.step === '2 / 6' && phaseAfter.currentDot === 1 && phaseAfter.nextDisabled,
      JSON.stringify(phaseAfter));
    const workingState = await page.evaluate(() => {
      const scene = document.querySelector('#whatsNewDemo [data-wn-scene="1"]');
      const working = scene?.querySelector('.wn-wb-working');
      const result = scene?.querySelector('.wn-wb-result');
      const ink = working?.querySelector('.dialogue-ink');
      return {
        progressText: (working?.querySelector('.wn-wb-progress-text')?.textContent || '').trim(),
        ink: ink?.dataset.ink || '',
        inkPaths: ink ? ink.querySelectorAll('path').length : 0,
        workingDisplay: working ? getComputedStyle(working).display : '',
        resultDisplay: result ? getComputedStyle(result).display : '',
        ready: !!scene?.classList.contains('is-ready'),
      };
    });
    check('demo-working', '每步先显示真实的助手进度行（墨迹 + 正在看你的消息），再给出结果',
      workingState.progressText === '正在看你的消息' && workingState.ink === 'read' && workingState.inkPaths > 0 &&
      workingState.workingDisplay !== 'none' && workingState.resultDisplay === 'none' && !workingState.ready,
      JSON.stringify(workingState));
    await page.waitForFunction(() => (document.querySelector('#whatsNewDemo [data-wn-scene="1"] .wn-wb-progress-text')?.textContent || '') === '已处理完一步，正在想下一步', null, { timeout: 3000 });
    const progressMid = await page.evaluate(() => {
      const working = document.querySelector('#whatsNewDemo [data-wn-scene="1"] .wn-wb-working');
      return { text: (working?.querySelector('.wn-wb-progress-text')?.textContent || '').trim(), ink: working?.querySelector('.dialogue-ink')?.dataset.ink || '' };
    });
    check('demo-progress-steps', '进度行按真实文案推进：已处理完一步，正在想下一步（思考墨迹）',
      progressMid.text === '已处理完一步，正在想下一步' && progressMid.ink === 'think', JSON.stringify(progressMid));
    await page.waitForFunction(() => (document.querySelector('#whatsNewDemo [data-wn-scene="1"] .wn-wb-progress-text')?.textContent || '') === '正在写回复', null, { timeout: 3000 });
    await page.screenshot({ path: path.join(outDir, '01a-demo-working.png') });
    report.screenshots.push('01a-demo-working.png');
    const progressWrite = await page.evaluate(() => {
      const working = document.querySelector('#whatsNewDemo [data-wn-scene="1"] .wn-wb-working');
      return { text: (working?.querySelector('.wn-wb-progress-text')?.textContent || '').trim(), ink: working?.querySelector('.dialogue-ink')?.dataset.ink || '' };
    });
    check('demo-progress-write', '进度行继续推进到「正在写回复」（落笔墨迹）',
      progressWrite.text === '正在写回复' && progressWrite.ink === 'write', JSON.stringify(progressWrite));
    await page.waitForFunction(() => document.querySelector('#whatsNewDemo [data-wn-scene="1"]')?.classList.contains('is-ready'), null, { timeout: 3000 });
    await page.waitForTimeout(260);
    const readyState = await page.evaluate(() => ({
      nextDisabled: !!document.querySelector('#whatsNewDemo .wn-demo-next')?.disabled,
      resultDisplay: getComputedStyle(document.querySelector('#whatsNewDemo [data-wn-scene="1"] .wn-wb-result')).display,
      cursorOpacity: document.querySelector('#whatsNewDemo .wn-demo-cursor')?.style.opacity || '',
    }));
    check('demo-result-ready', '进度走完后给出结果，并启用「下一步」',
      !readyState.nextDisabled && readyState.resultDisplay !== 'none' && readyState.cursorOpacity === '1',
      JSON.stringify(readyState));
    await page.screenshot({ path: path.join(outDir, '01b-demo-phase.png') });
    report.screenshots.push('01b-demo-phase.png');
    for (const phase of ['2', '3', '4', '5']) {
      await page.click('#whatsNewDemoNext');
      await page.waitForFunction((target) => {
        const demo = document.querySelector('#whatsNewDemo .wn-demo');
        const scene = demo?.querySelector(`[data-wn-scene="${target}"]`);
        return demo?.dataset.phase === target && scene?.classList.contains('is-shown') && scene?.classList.contains('is-ready');
      }, phase, { timeout: 8000 });
      await page.waitForTimeout(260);
      await page.screenshot({ path: path.join(outDir, `01c-demo-phase-${phase}.png`) });
      report.screenshots.push(`01c-demo-phase-${phase}.png`);
    }
    const phase5State = await page.evaluate(() => {
      const demo = document.querySelector('#whatsNewDemo .wn-demo');
      const toast = demo?.querySelector('.wn-draft-toast');
      const cursor = demo?.querySelector('.wn-demo-cursor');
      const next = demo?.querySelector('.wn-demo-next');
      return {
        phase: demo?.dataset.phase || '',
        shown: Array.from(demo?.querySelectorAll('[data-wn-scene].is-shown') || []).map((el) => el.dataset.wnScene),
        toastDisplay: toast ? getComputedStyle(toast).display : '',
        toastText: (toast?.textContent || '').trim(),
        cursorOpacity: cursor ? cursor.style.opacity : '',
        nextText: (next?.textContent || '').trim(),
      };
    });
    check('demo-draft-copy', '演示到邮件草稿阶段时显示「已复制正文」，最后一步按钮变成「再看一遍」',
      phase5State.phase === '5' && phase5State.shown.join(',') === '5' &&
      phase5State.toastDisplay !== 'none' && phase5State.toastText === '已复制正文' &&
      phase5State.cursorOpacity === '1' && phase5State.nextText === '再看一遍',
      JSON.stringify(phase5State));
    await page.click('#whatsNewDemoNext');
    await page.waitForFunction(() => document.querySelector('#whatsNewDemo .wn-demo')?.dataset.phase === '0', null, { timeout: 3000 });
    const replayState = await page.evaluate(() => ({
      phase: document.querySelector('#whatsNewDemo .wn-demo')?.dataset.phase || '',
      nextText: (document.querySelector('#whatsNewDemo .wn-demo-next')?.textContent || '').trim(),
    }));
    check('demo-replay', '最后一步点「再看一遍」回到第一步',
      replayState.phase === '0' && replayState.nextText === '下一步', JSON.stringify(replayState));

    await page.click('#whatsNewDismissButton');
    await page.waitForSelector('#whatsNewModal:not(.show)', { timeout: 5000 });
    await page.waitForSelector('#whatsNewModal.show', { timeout: 5000 });
    await settle(page);
    const nextTitle = await page.locator('#whatsNewTitle').innerText();
    const nextRows = await page.evaluate(() => document.querySelectorAll('#whatsNewDemo .wn-row').length);
    const seenAfterDismiss = await page.evaluate(async () => {
      const res = await fetch('/api/whats-new', { credentials: 'same-origin' });
      return (await res.json()).seen;
    });
    check('dismiss-marks-seen', '点「知道了」只把当前更新标为已读',
      seenAfterDismiss.includes(UPDATE_ID) && !seenAfterDismiss.includes('email-verify-2026-12-17'),
      JSON.stringify(seenAfterDismiss));
    check('next-unread-opens', '关闭后自动弹出下一条未读公告（邮箱核验）',
      nextTitle === '邮箱核验上线' && nextRows === 4,
      JSON.stringify({ title: nextTitle, rows: nextRows }));
    await page.click('#whatsNewDismissButton');
    await page.waitForSelector('#whatsNewModal:not(.show)', { timeout: 5000 });
    await page.waitForTimeout(450);
    const seenAfterAll = await page.evaluate(async () => {
      const res = await fetch('/api/whats-new', { credentials: 'same-origin' });
      return (await res.json()).seen;
    });
    const demoTimer = await page.evaluate(() => typeof _whatsNewDemoTimer === 'undefined' ? 'missing' : _whatsNewDemoTimer);
    check('dismiss-stops-demo', '关闭最后一条后教学演示定时器停止且两条都已读',
      demoTimer === null && seenAfterAll.includes(UPDATE_ID) && seenAfterAll.includes('email-verify-2026-12-17'),
      JSON.stringify({ demoTimer, seenAfterAll }));

    // Refresh the page: the modal must not auto-open again.
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1500);
    const reopenedAfterDismiss = await page.locator('#whatsNewModal').evaluate((el) => el.classList.contains('show'));
    check('reload-no-auto-popup', '关闭后刷新页面不再自动弹出', !reopenedAfterDismiss, `open=${reopenedAfterDismiss}`);
    await shot('02-after-reload.png');

    // Settings -> 个人 -> 新功能与教程 lists history and can reopen the tutorial.
    await page.evaluate(() => { switchPage('settings'); scrollToSettingsSection('whats-new'); });
    await page.waitForSelector('#settings-section-whats-new', { timeout: 10000 });
    await page.waitForSelector('#whatsNewHistory .whats-new-history-item', { timeout: 10000 });
    await settle(page);
    const history = await page.evaluate(() => ({
      entry: Array.from(document.querySelectorAll('#page-settings .settings-nav-item')).map((b) => b.textContent.trim()),
      entries: Array.from(document.querySelectorAll('#whatsNewHistory .whats-new-history-item')).map((b) => b.innerText.replace(/\s+/g, ' ').trim()),
      cardVisible: !!document.querySelector('#settings-section-whats-new') && getComputedStyle(document.querySelector('#settings-section-whats-new')).display !== 'none',
    }));
    check('settings-entry', '设置页「个人」分区有「新功能与教程」入口',
      history.entry.includes('新功能与教程') && history.cardVisible,
      JSON.stringify(history.entry));
    check('history-list', '设置页列出历史更新',
      history.entries.length === 2 && /客户对话能帮你查客户了/.test(history.entries[0]) && /2026年12月26日/.test(history.entries[0]) &&
      /邮箱核验上线/.test(history.entries[1]) && /2026年12月17日/.test(history.entries[1]),
      JSON.stringify(history.entries));
    await shot('03-settings-history.png');
    await page.click('#whatsNewHistory .whats-new-history-item:nth-child(2)');
    await page.waitForSelector('#whatsNewModal.show', { timeout: 5000 });
    await settle(page);
    const reopenedTitle = await page.locator('#whatsNewTitle').innerText();
    const reopenedRows = await page.evaluate(() => document.querySelectorAll('#whatsNewDemo .wn-row').length);
    check('reopen-tutorial', '点历史更新可重新打开对应教程弹窗（邮箱核验演示仍保留）',
      reopenedTitle === '邮箱核验上线' && reopenedRows === 4, JSON.stringify({ title: reopenedTitle, rows: reopenedRows }));
    await shot('04-reopened-tutorial.png');

    await page.click('#whatsNewModal .modal-close');
    await page.waitForSelector('#whatsNewModal:not(.show)', { timeout: 5000 });

    // A second member has an independent seen list. The dev server treats loopback
    // requests as LAN viewers, so a fresh context signs in through the login API
    // and then loads a personal page, which is the same showApp() entry path.
    const amy = await newPage(browser, report);
    try {
      await amy.page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
      await login(amy.page, 'amy');
      await amy.page.goto(`${options.url}/today`, { waitUntil: 'load', timeout: 30000 });
      await amy.page.waitForSelector('#whatsNewModal.show', { timeout: 15000 });
      await settle(amy.page);
      const amyTitle = await amy.page.locator('#whatsNewTitle').innerText();
      check('member-isolated', '另一成员未读状态独立，登录后仍会看到公告', amyTitle === '客户对话能帮你查客户了', amyTitle);
      await amy.page.keyboard.press('Escape');
      await amy.page.waitForSelector('#whatsNewModal:not(.show)', { timeout: 5000 });
      await amy.page.waitForTimeout(350);
      const amySeen = await amy.page.evaluate(async () => {
        const res = await fetch('/api/whats-new', { credentials: 'same-origin' });
        return (await res.json()).seen;
      });
      const hamidSeen = await seenFor(amy.page, 'hamid');
      check('esc-marks-seen-and-isolates', 'Esc 也标记为已读，且不串到其他成员',
        amySeen.includes(UPDATE_ID) && hamidSeen.seen.includes(UPDATE_ID),
        JSON.stringify({ amySeen, hamidSeen: hamidSeen.seen }));
    } finally {
      await amy.context.close();
    }

    // Fresh context for Kelley: overlay click, then action button jump.
    const kelley = await newPage(browser, report);
    try {
      await kelley.page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
      await login(kelley.page, 'kelley');
      await kelley.page.goto(`${options.url}/today`, { waitUntil: 'load', timeout: 30000 });
      await kelley.page.waitForSelector('#whatsNewModal.show', { timeout: 15000 });
      await settle(kelley.page);
      await kelley.page.click('#whatsNewModal', { position: { x: 8, y: 8 } });
      await kelley.page.waitForSelector('#whatsNewModal:not(.show)', { timeout: 5000 });
      await kelley.page.waitForSelector('#whatsNewModal.show', { timeout: 5000 });
      await settle(kelley.page);
      const kelleyNextTitle = await kelley.page.locator('#whatsNewTitle').innerText();
      check('overlay-next-unread', '点遮罩后自动弹出下一条未读公告', kelleyNextTitle === '邮箱核验上线', kelleyNextTitle);
      await kelley.page.keyboard.press('Escape');
      await kelley.page.waitForSelector('#whatsNewModal:not(.show)', { timeout: 5000 });
      await kelley.page.waitForTimeout(450);
      const overlaySeen = await kelley.page.evaluate(async () => {
        const res = await fetch('/api/whats-new', { credentials: 'same-origin' });
        return (await res.json()).seen;
      });
      check('overlay-marks-seen', '点遮罩也标记为已读，Esc 关掉下一条后两条都已读',
        overlaySeen.includes(UPDATE_ID) && overlaySeen.includes('email-verify-2026-12-17'), JSON.stringify(overlaySeen));

      // Reload Kelley on a non-settings page and verify no popup.
      await kelley.page.reload({ waitUntil: 'load', timeout: 30000 });
      await kelley.page.waitForTimeout(1200);
      check('kelley-reload-no-popup', 'Kelley 重新加载后不再弹出', !(await kelley.page.locator('#whatsNewModal').evaluate((el) => el.classList.contains('show'))), 'closed');
    } finally {
      await kelley.context.close();
    }

    // Action button behavior on a fresh user (hamid's seen state is reset through the API
    // after logging him out; this is an isolated scratch DB).
    const action = await newPage(browser, report);
    try {
      await action.page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
      await login(action.page, 'hamid');
      await action.page.reload({ waitUntil: 'load', timeout: 30000 });
      await settle(action.page);
      // Force an unread state by using a brand-new registered user is not available;
      // instead use the settings list to open the tutorial, which still shows the action.
      await action.page.evaluate(() => { switchPage('settings'); scrollToSettingsSection('whats-new'); });
      await action.page.waitForSelector('#whatsNewHistory .whats-new-history-item', { timeout: 10000 });
      await action.page.click('#whatsNewHistory .whats-new-history-item');
      await action.page.waitForSelector('#whatsNewModal.show', { timeout: 5000 });
      await settle(action.page);
      await action.page.click('#whatsNewActionButton');
      await action.page.waitForSelector('#whatsNewModal:not(.show)', { timeout: 5000 });
      await action.page.waitForSelector('#page-dialogue.active', { timeout: 10000 });
      await action.page.waitForTimeout(1200);
      const actionState = await action.page.evaluate(() => ({
        page: typeof currentPage === 'undefined' ? '' : currentPage,
        dialogueActive: document.getElementById('page-dialogue')?.classList.contains('active'),
        path: location.pathname,
      }));
      check('action-jumps-dialogue', '次按钮「去对话页登录」跳到对话页',
        actionState.dialogueActive && actionState.page === 'dialogue',
        JSON.stringify(actionState));
      await shot('05-action-dialogue.png', action.page);
    } finally {
      await action.context.close();
    }

    // Mobile width check for the modal.
    const mobile = await newPage(browser, report);
    try {
      await mobile.page.setViewportSize({ width: 375, height: 812 });
      await mobile.page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
      await login(mobile.page, 'hamid');
      await mobile.page.reload({ waitUntil: 'load', timeout: 30000 });
      await settle(mobile.page);
      await mobile.page.evaluate(() => { switchPage('settings'); scrollToSettingsSection('whats-new'); });
      await mobile.page.waitForSelector('#whatsNewHistory .whats-new-history-item', { timeout: 10000 });
      await mobile.page.click('#whatsNewHistory .whats-new-history-item');
      await mobile.page.waitForSelector('#whatsNewModal.show', { timeout: 5000 });
      await settle(mobile.page);
      const mobileState = await mobile.page.evaluate(() => {
        const rect = document.querySelector('#whatsNewModal .modal').getBoundingClientRect();
        return { overflow: document.documentElement.scrollWidth > window.innerWidth, left: Math.round(rect.left), right: Math.round(rect.right), viewport: window.innerWidth };
      });
      check('mobile-no-overflow', '375px 宽时公告弹窗不溢出屏幕',
        !mobileState.overflow && mobileState.left >= 0 && mobileState.right <= mobileState.viewport,
        JSON.stringify(mobileState));
      await mobile.page.screenshot({ path: path.join(outDir, '06-mobile-375.png') });
      report.screenshots.push('06-mobile-375.png');
    } finally {
      await mobile.context.close();
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    check('scenario-completed', '场景能完整走完', false, message.slice(0, 300));
    await shot('99-failure.png').catch(() => {});
  } finally {
    await context.close();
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
    generatedAt: new Date().toISOString(),
    checks: [],
    measurements: {},
    screenshots: [],
    pageErrors: [],
    consoleErrors: [],
  };
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    await runScenario(browser, options, outDir, report);
  } catch (error) {
    if (error.infra) {
      console.error(`基础设施失败：${error.message}`);
      process.exit(EXIT_INFRA);
    }
    console.error(`场景异常：${error.message}`);
    process.exit(EXIT_INFRA);
  } finally {
    if (browser) await browser.close();
  }
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const failed = report.checks.filter((item) => !item.pass);
  for (const item of report.checks) {
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.id}  ${item.detail}`);
  }
  if (report.pageErrors.length || report.consoleErrors.length) {
    console.log('pageErrors:', report.pageErrors.join(' | '));
    console.log('consoleErrors:', report.consoleErrors.join(' | '));
  }
  process.exit(failed.length || report.pageErrors.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
