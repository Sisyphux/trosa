#!/usr/bin/env node
'use strict';

/*
 * Real-browser verification for a human-opened Inbox note ("和助手说").
 *
 * Checks:
 *   - the note page speaks to the user in plain words: title/subtitle use
 *     「助手」, no internal codename (Scout/sela) and no fabricated example;
 *   - the WorkBuddy account/model bar is visible in the top readout row in
 *     note mode and while the note thread is open;
 *   - switching the model in note mode persists, and Sela's service route for
 *     the note thread returns the member's WorkBuddy model;
 *   - an assistant reply in the note thread is attributed to 「助手」.
 *
 * The script runs against an isolated loopback Trosa dev server and writes a
 * linked WorkBuddy binding + synthetic gateway config into --db-dir so the
 * browser shows the signed-in member's real bar without a login popup.
 *
 * Usage:
 *   node tools/repro_inbox_note.cjs --url http://127.0.0.1:18196 --db-dir /tmp/.../db --label after --out docs/repro/inbox-note-workbuddy/after
 *
 * Exit codes: 0 pass, 20 failed expectation, 21 infrastructure.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = { url: 'http://127.0.0.1:18196', label: 'run', out: '', dbDir: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--url') { options.url = value; i += 1; }
    else if (key === '--label') { options.label = value; i += 1; }
    else if (key === '--out') { options.out = value; i += 1; }
    else if (key === '--db-dir') { options.dbDir = value; i += 1; }
    else throw new Error(`unknown argument: ${key}`);
  }
  if (!options.out) throw new Error('--out <directory> is required');
  if (!options.dbDir) throw new Error('--db-dir <directory> is required');
  return options;
}

function loadPlaywright() {
  const candidates = [path.join(ROOT, 'browser-extension', 'node_modules', 'playwright'), 'playwright'];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  console.error('Playwright 未安装：请在 browser-extension 执行 npm ci');
  process.exit(EXIT_INFRA);
}

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(350);
}

function startFakeGateway(port) {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/panel/api/overview') {
      res.end(JSON.stringify({ accounts: [{ uid: 'uid_hamid', credits: 128, credits_total: 500 }] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

function writeWorkbuddyFiles(dbDir, gatewayPort) {
  fs.mkdirSync(dbDir, { recursive: true });
  fs.writeFileSync(path.join(dbDir, 'workbuddy-gateway.json'), JSON.stringify({
    url: `http://127.0.0.1:${gatewayPort}`,
    admin_key: 'repro-admin-key',
  }), 'utf8');
  fs.writeFileSync(path.join(dbDir, 'workbuddy-members.json'), JSON.stringify({
    users: {
      hamid: {
        username: 'hamid', uid: 'uid_hamid', nickname: 'Hamid WB', realm: 'cn',
        group_id: 'g-repro', key_id: 'k-repro', api_key: 'wb-repro-secret-key',
        selected_model: 'hy4flash-free',
      },
    },
  }), 'utf8');
}

async function signIn(page) {
  const status = await page.evaluate(async () => {
    const response = await fetch('/api/auth/login', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: 'hamid', pin: '', password: '' }),
    });
    return response.status;
  });
  if (status !== 200) throw new Error(`登录 hamid 失败：status=${status}`);
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/today`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(
    () => typeof currentUser !== 'undefined' && currentUser && currentUser.id &&
      getComputedStyle(document.getElementById('loginOverlay')).display === 'none',
    null,
    { timeout: 15000 },
  );
  await settle(page);
  const whatsNewDismiss = page.locator('#whatsNewModal.show #whatsNewDismissButton');
  if (await whatsNewDismiss.isVisible().catch(() => false)) {
    await whatsNewDismiss.click();
    await page.waitForTimeout(300);
  }
}

async function runScenario(browser, options, outDir, report) {
  const { request } = loadPlaywright();
  const api = await request.newContext({ baseURL: options.url });
  const gateway = await startFakeGateway(19991);
  writeWorkbuddyFiles(options.dbDir, 19991);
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
    await page.goto(`${options.url}/today`, { waitUntil: 'load', timeout: 30000 });
    await signIn(page);

    const tokenResult = await page.evaluate(async () => {
      const response = await fetch('/api/integrations/sela/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return { status: response.status, body: await response.json() };
    });
    const serviceToken = tokenResult.body && tokenResult.body.token;
    check('service-token-ready', '隔离环境能生成测试用 Sela 服务凭据',
      tokenResult.status === 200 && !!serviceToken, `status=${tokenResult.status}`);
    if (!serviceToken) return;

    // Open Inbox, then click the pencil to start a human-opened note.
    await page.evaluate(() => { switchPage('dialogue'); });
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await page.waitForSelector('.dialogue-note-btn[onclick="startDialogueNote()"]', { timeout: 15000 });
    await page.click('.dialogue-note-btn[onclick="startDialogueNote()"]');
    await page.waitForSelector('.dialogue-thread--note', { timeout: 15000 });
    await page.waitForSelector('#dialogueWorkbuddySlot .dialogue-wb-bar', { timeout: 15000 }).catch(() => {});
    await settle(page);

    const notePage = await page.evaluate(() => {
      const pane = document.getElementById('dialogueThreadPane');
      const slot = document.getElementById('dialogueWorkbuddySlot');
      const stats = slot ? slot.closest('.dialogue-stats') : null;
      const bar = slot ? slot.querySelector('.dialogue-wb-bar') : null;
      const select = slot ? slot.querySelector('.dialogue-wb-model select') : null;
      const input = pane.querySelector('#dialogueReplyInput');
      const btn = document.querySelector('.dialogue-note-btn[onclick="startDialogueNote()"]');
      const title = pane.querySelector('.dialogue-thread-title');
      const sub = pane.querySelector('.dialogue-thread-sub');
      return {
        title: title ? title.textContent.trim() : '',
        sub: sub ? sub.textContent.trim() : '',
        placeholder: input ? (input.getAttribute('placeholder') || '') : null,
        composer: !!input,
        barInStats: !!(stats && bar && stats.contains(bar)),
        barWho: (slot && slot.querySelector('.dialogue-wb-who') || {}).textContent || '',
        credits: (slot && slot.querySelector('.dialogue-wb-credits') || {}).textContent || '',
        options: select ? Array.from(select.options).map((item) => ({ value: item.value, text: item.textContent })) : [],
        selected: select ? select.value : '',
        buttonLabel: btn ? (btn.getAttribute('aria-label') || '') : '',
        buttonTitle: btn ? (btn.getAttribute('title') || '') : '',
        text: document.documentElement.textContent || '',
        html: document.documentElement.innerHTML || '',
      };
    });
    const internalNameInPage = /Scout|sela/i.test(notePage.title + ' ' + notePage.sub + ' ' + notePage.placeholder +
      ' ' + notePage.buttonLabel + ' ' + notePage.buttonTitle);
    check('note-copy-plain-words', '新对话标题和说明用「助手」和业务语言，没有 Scout/sela 等内部名字',
      notePage.title === '和助手说' && notePage.sub.includes('客户') && !internalNameInPage &&
      !/Scout/.test(notePage.text) && !/Scout/.test(notePage.html),
      JSON.stringify({ title: notePage.title, sub: notePage.sub, buttonLabel: notePage.buttonLabel,
        buttonTitle: notePage.buttonTitle }));
    check('note-placeholder-empty', '新对话输入框不写编造的客户例子',
      notePage.placeholder === '', JSON.stringify(notePage.placeholder));
    check('note-shows-workbuddy-model', '新对话上方读数栏显示 WorkBuddy 账号、额度和模型选择，底部可输入',
      notePage.barInStats && notePage.barWho.includes('WorkBuddy') && notePage.barWho.includes('Hamid WB') &&
      notePage.credits.includes('128') && notePage.options.length === 2 &&
      notePage.selected === 'hy4flash-free' && notePage.composer,
      JSON.stringify({ barInStats: notePage.barInStats, who: notePage.barWho, credits: notePage.credits,
        options: notePage.options, selected: notePage.selected, composer: notePage.composer }));
    await shot('01-note-mode-model-bar.png');

    // Switch model in note mode and make sure it persists.
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/workbuddy/model') &&
        response.request().method() === 'POST', { timeout: 10000 }),
      page.selectOption('.dialogue-wb-model select', 'deepseek-v4.1-flash'),
    ]);
    await page.waitForFunction(
      () => {
        const select = document.querySelector('.dialogue-wb-model select');
        return select && select.value === 'deepseek-v4.1-flash';
      }, null, { timeout: 10000 },
    );
    const statusAfter = await page.evaluate(async () => {
      const response = await fetch('/api/workbuddy/status', { credentials: 'same-origin' });
      const body = await response.json();
      return { selected: body.selected_model };
    });
    check('note-model-switch-works', '新对话里切换模型会保存到当前账号',
      statusAfter.selected === 'deepseek-v4.1-flash', JSON.stringify(statusAfter));

    // Send the note and land on the created thread.
    await page.fill('#dialogueReplyInput', '记一笔：今天和客户通了电话');
    await page.click('#dialogueComposer button[type="submit"]');
    await page.waitForSelector('#dialogueThreadPane article[data-thread-id]', { timeout: 15000 });
    const threadId = await page.getAttribute('#dialogueThreadPane article[data-thread-id]', 'data-thread-id');
    await settle(page);
    const noteThread = await page.evaluate(async (id) => {
      const thread = await fetch(`/api/inbox/threads/${id}`, { credentials: 'same-origin' }).then((r) => r.json());
      const slot = document.getElementById('dialogueWorkbuddySlot');
      return {
        subject: thread.thread && thread.thread.subject,
        title: thread.thread && thread.thread.title,
        bar: !!(slot && slot.querySelector('.dialogue-wb-bar')),
        selected: (slot && slot.querySelector('.dialogue-wb-model select') || {}).value || '',
        toast: (document.getElementById('toastContainer') || {}).textContent || '',
      };
    }, threadId);
    check('note-thread-shows-model-bar', '新对话发出后成为 note 线程，仍显示同一个模型栏',
      String(noteThread.subject || '').startsWith('note:') && noteThread.title === '记一笔：今天和客户通了电话' &&
      noteThread.bar && noteThread.selected === 'deepseek-v4.1-flash',
      JSON.stringify(noteThread));

    const route = await api.get(`/api/integrations/sela/customer-threads/${threadId}/model-route`, {
      headers: { Authorization: `Bearer ${serviceToken}` },
    });
    const routeBody = await route.json().catch(() => ({}));
    check('note-service-route-uses-workbuddy', 'Sela 处理新对话时拿到 hamid 选中的 WorkBuddy 模型线路',
      route.status() === 200 && routeBody.success === true && routeBody.mode === 'workbuddy' &&
      routeBody.owner === 'hamid' && routeBody.model === 'cn:deepseek-v4.1-flash' &&
      routeBody.can_send_email === true && !!routeBody.api_key,
      JSON.stringify({ status: route.status(), success: routeBody.success, mode: routeBody.mode,
        owner: routeBody.owner, model: routeBody.model, can_send_email: routeBody.can_send_email,
        has_key: !!routeBody.api_key }));

    // Seed an assistant reply through the service route to check the speaker label.
    const posted = await api.post(`/api/integrations/sela/threads/${threadId}/messages`, {
      headers: { Authorization: `Bearer ${serviceToken}`, 'Content-Type': 'application/json' },
      data: { text: '已记下这条沟通。', awaiting: 'human' },
    });
    check('sela-reply-seeded', 'Sela 服务凭据能往新对话里写助手回复', posted.status() === 200, `status=${posted.status()}`);
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.evaluate(() => { switchPage('dialogue'); });
    await page.waitForSelector(`#dialogueList [data-dialogue-id="${threadId}"]`, { timeout: 15000 });
    await page.click(`#dialogueList [data-dialogue-id="${threadId}"]`);
    await page.waitForSelector(`#dialogueThreadPane article[data-thread-id="${threadId}"]`, { timeout: 15000 });
    await settle(page);
    const sender = await page.evaluate(() => {
      const who = Array.from(document.querySelectorAll('#dialogueMessages .dialogue-msg--sela .dialogue-msg-who'))
        .map((el) => el.textContent.trim());
      return {
        who,
        hasScout: /Scout/.test(document.getElementById('dialogueThreadPane').innerHTML || ''),
        bar: !!document.querySelector('#dialogueWorkbuddySlot .dialogue-wb-bar'),
      };
    });
    check('assistant-speaker-is-plain', '对话里的助手发言署名「助手」，不再出现 Scout',
      sender.who.length >= 1 && sender.who.every((name) => name === '助手') && !sender.hasScout && sender.bar,
      JSON.stringify(sender));
    await shot('02-note-thread-assistant-reply.png');
  } finally {
    await context.close();
    await api.dispose();
    gateway.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, options.out);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  const report = {
    label: options.label, url: options.url, generatedAt: new Date().toISOString(),
    checks: [], screenshots: [], pageErrors: [],
  };
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    await runScenario(browser, options, outDir, report);
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) {
      console.error(`基础设施失败：${message}（请确认服务在 ${options.url} 运行）`);
      process.exit(EXIT_INFRA);
    }
    report.checks.push({ id: 'scenario-completed', title: '真实页面完整流程能走完', pass: false,
      detail: message.slice(0, 300) });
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
