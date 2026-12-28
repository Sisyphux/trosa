#!/usr/bin/env node
'use strict';

/*
 * Real-browser acceptance for team memory (docs/team-memory.md).
 *
 * Runs against an isolated loopback Trosa dev server (tools/repro_dev_server.py)
 * seeded by tools/repro_seed_team_memory.py.  Walks the real pages:
 *
 *   - hamid tells the customer dialogue to remember a fact and a personal
 *     writing habit; the light notice appears with 查看 / 撤销;
 *   - 查看 opens the customer profile and shows the fact with its source;
 *   - Sela's service API posts an AI reply plus its memory usage; the reply's
 *     「依据」 panel lists what was used and where it came from;
 *   - 纠正 replaces the fact in place and keeps the old value in history;
 *   - 删除 hides the fact immediately and 撤销 brings it back;
 *   - 我的写作习惯 shows the habit with 「只有你自己能看到」 and delete/undo;
 *   - amy's own settings page does not show hamid's habit, and asking for
 *     hamid explicitly through the API still returns amy's own (empty) list.
 *
 * SQLite dev runs one database per member, so the shared-trait view for a
 * colleague is covered on PostgreSQL by tests/test_team_memory_postgres.py.
 *
 * Usage:
 *   node tools/repro_team_memory.cjs --url http://127.0.0.1:18197 --db-dir /tmp/.../db --label after --out docs/repro/team-memory/after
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
  const options = {
    url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18197',
    label: 'run', out: '', dbDir: '', gatewayPort: 19991,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--url') { options.url = value; i += 1; }
    else if (key === '--label') { options.label = value; i += 1; }
    else if (key === '--out') { options.out = value; i += 1; }
    else if (key === '--db-dir') { options.dbDir = value; i += 1; }
    else if (key === '--gateway-port') { options.gatewayPort = Number(value); i += 1; }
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
  await page.waitForTimeout(300);
}

function startFakeGateway(port) {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/panel/api/overview') {
      res.end(JSON.stringify({ accounts: [
        { uid: 'uid_hamid', credits: 128, credits_total: 500 },
        { uid: 'uid_amy', credits: 64, credits_total: 500 },
      ] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

async function signIn(page, options, user) {
  const status = await page.evaluate(async (name) => {
    const response = await fetch('/api/auth/login', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: name, pin: '', password: '' }),
    });
    return response.status;
  }, user);
  if (status !== 200) throw new Error(`登录 ${user} 失败：status=${status}`);
  await page.goto(`${options.url}/today`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(
    (name) => typeof currentUser !== 'undefined' && currentUser && currentUser.id === name &&
      getComputedStyle(document.getElementById('loginOverlay')).display === 'none',
    user,
    { timeout: 15000 },
  );
  await settle(page);
  const whatsNewDismiss = page.locator('#whatsNewModal.show #whatsNewDismissButton');
  if (await whatsNewDismiss.isVisible().catch(() => false)) {
    await whatsNewDismiss.click();
    await page.waitForTimeout(250);
  }
}

async function goToPage(page, name) {
  const hidden = await page.evaluate(() => document.getElementById('roomIndex') && document.getElementById('roomIndex').hidden);
  if (hidden) {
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

async function apiJson(page, url) {
  return page.evaluate(async (target) => {
    const response = await fetch(target, { credentials: 'same-origin' });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  }, url);
}

async function runHamid(browser, options, outDir, report) {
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
    await signIn(page, options, 'hamid');

    await goToPage(page, 'customers');
    await page.fill('#ledgerSearch', 'Contoso Acrylics');
    await page.waitForSelector('#ld-e-1 [data-ld-open]', { state: 'visible', timeout: 15000 });
    await page.click('#ld-e-1 [data-ld-open]');
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('customerWorkspaceLoading').hidden, null, { timeout: 15000 });
    await settle(page);

    await page.click('#customerAiInboxButton');
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await page.waitForSelector('#dialogueThreadPane article[data-thread-id]', { timeout: 15000 });
    await settle(page);
    const threadId = await page.getAttribute('#dialogueThreadPane article[data-thread-id]', 'data-thread-id');
    report.threadId = threadId;

    await page.fill('#dialogueReplyInput', '记住，客户主要做透明板，以后不要用 Following 开头');
    await page.click('#dialogueComposer button[type="submit"]');
    await page.waitForSelector('#dialogueMessages .dialogue-msg--human', { timeout: 15000 });
    await page.waitForSelector('#dialogueMessages .dialogue-memory-notice', { timeout: 15000 });
    await settle(page);
    const notice = await page.evaluate(() => {
      const box = document.querySelector('#dialogueMessages .dialogue-memory-notice');
      return {
        text: box ? box.textContent.trim() : '',
        buttons: box ? Array.from(box.querySelectorAll('button')).map((b) => b.textContent.trim()) : [],
      };
    });
    check('remember-notice-appears',
      '客户对话里说「记住…」出现轻提示，带 查看 和 撤销，不打断输入',
      notice.text.includes('已记住') && notice.buttons.includes('查看') && notice.buttons.includes('撤销'),
      JSON.stringify(notice));
    await shot('01-memory-notice.png');

    const listed = await page.evaluate(async () => {
      const [traits, habits] = await Promise.all([
        fetch('/api/team-memory/traits?customer_id=1&status=active', { credentials: 'same-origin' }).then((r) => r.json()),
        fetch('/api/team-memory/habits?status=active', { credentials: 'same-origin' }).then((r) => r.json()),
      ]);
      return { traits: traits.traits || [], habits: habits.habits || [] };
    });
    const trait = listed.traits.find((item) => String(item.content).includes('透明板'));
    const habit = listed.habits.find((item) => String(item.content).includes('Following'));
    check('one-sentence-saved-fact-and-habit',
      '一句话同时记下客户特点和写作习惯',
      !!trait && !!habit,
      `traits=${listed.traits.map((t) => t.content).join('|')} habits=${listed.habits.map((h) => h.content).join('|')}`);
    if (!trait || !habit) return;

    // 查看 opens the customer profile with the fact and its source.
    await page.click('#dialogueMessages .dialogue-memory-notice button:has-text("查看")');
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForSelector('#customerTraitsList .customer-trait-row[data-trait-id]', { timeout: 15000 });
    await settle(page);
    const traitView = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#customerTraitsList .customer-trait-row[data-trait-id]'));
      const row = rows.find((el) => String(el.textContent).includes('透明板'));
      return row ? {
        text: row.querySelector('.customer-trait-text').textContent.trim(),
        help: (row.querySelector('.settings-help') || {}).textContent || '',
        actions: Array.from(row.querySelectorAll('.customer-trait-actions .cw-link')).map((b) => b.textContent.trim()),
      } : null;
    });
    check('view-opens-trait-with-source',
      '点「查看」打开客户资料，特点、来源（你记下的 · 原话）和 纠正/删除 都在',
      !!traitView && traitView.text.includes('客户主要做透明板') &&
        traitView.help.includes('你记下的') && traitView.help.includes('原话') && traitView.help.includes('透明板') &&
        traitView.actions.includes('纠正') && traitView.actions.includes('删除'),
      JSON.stringify(traitView));
    await shot('02-trait-source.png');

    await page.click('#customerEditModal .cw-close');
    await page.waitForFunction(() => !document.getElementById('customerEditModal').classList.contains('show'), null, { timeout: 10000 });
    await settle(page);

    // Sela service path: token, AI reply with memory_run_id, memory usage.
    const tokenResult = await page.evaluate(async () => {
      const response = await fetch('/api/integrations/sela/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return { status: response.status, body: await response.json() };
    });
    check('service-token-ready', '隔离环境可创建测试用 Sela 服务令牌', tokenResult.status === 200,
      `status=${tokenResult.status}`);
    if (!tokenResult.body.token) return;
    const token = tokenResult.body.token;
    const runId = `run-ui-${Date.now()}`;
    report.runId = runId;

    const threadRead = await apiJson(page, `/api/inbox/threads/${threadId}`);
    const reply = await serviceFetch(page, token, `/api/integrations/sela/threads/${threadId}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Thanks Ana, short reply drafted for you without the banned opening.',
        seen_revision: threadRead.body.thread.revision,
        hints: { memory_run_id: runId },
      }),
    });
    check('sela-reply-with-run-id', 'Sela 服务接口追加回复并带上本次生成编号', reply.status === 200,
      `status=${reply.status}`);
    if (reply.status !== 200) return;

    const usage = await serviceFetch(page, token, `/api/integrations/sela/customer-threads/${threadId}/memory-usage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        run_id: runId, agent: 'reply', usage: [
          { kind: 'customer_trait', id: trait.id, injected: true, declared: true, validation: 'passed' },
          { kind: 'member_habit', id: habit.id, injected: true, declared: true, validation: 'passed',
            validation_detail: '已检查开头和词数' },
        ],
      }),
    });
    check('sela-posts-usage', 'Sela 回报本次用了哪条客户特点和哪条写作习惯', usage.status === 200,
      `status=${usage.status}`);

    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => { if (typeof switchPage === 'function') switchPage('dialogue'); });
    await page.waitForSelector('#page-dialogue.active', { timeout: 15000 });
    await page.waitForSelector(`#dialogueList [data-dialogue-id="${threadId}"]`, { timeout: 15000 });
    await page.click(`#dialogueList [data-dialogue-id="${threadId}"]`);
    await page.waitForSelector(`#dialogueThreadPane article[data-thread-id="${threadId}"]`, { timeout: 15000 });
    await page.waitForSelector('.dialogue-basis button.dialogue-memory-link', { timeout: 15000 });
    await settle(page);
    const basisButton = await page.textContent('.dialogue-basis button.dialogue-memory-link');
    await page.click('.dialogue-basis button.dialogue-memory-link');
    await page.waitForFunction(() => {
      const body = document.querySelector('.dialogue-basis-body');
      return body && !body.hidden && body.dataset.loaded === '1';
    }, null, { timeout: 10000 });
    await settle(page);
    const basis = await page.evaluate(() => {
      const body = document.querySelector('.dialogue-basis-body');
      return {
        rows: Array.from(body.querySelectorAll('.dialogue-basis-row')).map((row) => row.textContent.trim()),
        text: body.textContent.trim(),
      };
    });
    check('reply-basis-shows-what-and-source',
      '回复下方「依据」展开后列出用到的客户特点和写作习惯、来源与检查结果',
      basisButton.trim() === '依据' && basis.rows.length === 2 &&
        basis.text.includes('客户特点') && basis.text.includes('客户主要做透明板') &&
        basis.text.includes('写作习惯') && basis.text.includes('你明确要求') &&
        basis.text.includes('已用到') && basis.text.includes('模型说明用了') && basis.text.includes('程序检查通过'),
      `button=${basisButton.trim()} rows=${JSON.stringify(basis.rows)}`);
    await shot('03-reply-basis.png');

    // Open the trait panel again from the notice and correct it.
    await page.click('#dialogueMessages .dialogue-memory-notice button:has-text("查看")');
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForSelector('#customerTraitsList .customer-trait-row[data-trait-id]', { timeout: 15000 });
    await page.click('#customerTraitsList .customer-trait-row[data-trait-id] .customer-trait-actions .cw-link:has-text("纠正")');
    await page.waitForSelector('#appDialogModal.show #appDialogInput', { timeout: 10000 });
    await page.fill('#appDialogInput', '客户主要做磨砂板');
    await page.click('#appDialogSubmit');
    await page.waitForFunction(() => !document.getElementById('appDialogModal').classList.contains('show'), null, { timeout: 10000 });
    await page.waitForFunction(() => {
      const active = Array.from(document.querySelectorAll('#customerTraitsList .customer-trait-row[data-trait-id] .customer-trait-text'))
        .map((el) => el.textContent.trim());
      return active.length === 1 && active[0] === '客户主要做磨砂板';
    }, null, { timeout: 15000 });
    await settle(page);
    const corrected = await page.evaluate(() => ({
      active: Array.from(document.querySelectorAll('#customerTraitsList .customer-trait-row[data-trait-id] .customer-trait-text'))
        .map((el) => el.textContent.trim()),
      history: (document.querySelector('#customerTraitsList details.customer-trait-history') || {}).textContent || '',
      toast: (document.querySelector('.toast') || {}).textContent || '',
    }));
    check('correct-trait-in-place',
      '纠正后新说法立即生效，旧说法留在历史版本里',
      corrected.active.length === 1 && corrected.active[0] === '客户主要做磨砂板' &&
        corrected.history.includes('透明板') && corrected.history.includes('历史版本'),
      JSON.stringify(corrected));
    await shot('04-trait-corrected.png');

    // Delete the trait: gone immediately, then undo from the toast.
    await page.click('#customerTraitsList .customer-trait-row[data-trait-id] .customer-trait-actions .cw-link:has-text("删除")');
    await page.waitForSelector('#appDialogModal.show #appDialogSubmit', { timeout: 10000 });
    await page.click('#appDialogSubmit');
    await page.waitForFunction(() => document.querySelectorAll('#customerTraitsList .customer-trait-row[data-trait-id]').length === 0, null, { timeout: 15000 });
    await page.waitForSelector('.toast:has-text("已忘记这条客户特点") .toast-action', { timeout: 10000 });
    const afterDelete = await page.evaluate(async () => {
      const traits = await fetch('/api/team-memory/traits?customer_id=1&status=active', { credentials: 'same-origin' }).then((r) => r.json());
      return {
        apiActive: (traits.traits || []).map((t) => t.content),
        none: (document.querySelector('#customerTraitsList .cw-none') || {}).textContent || '',
        toast: (Array.from(document.querySelectorAll('.toast')).find((el) => el.textContent.includes('已忘记这条客户特点')) || {}).textContent || '',
      };
    });
    check('delete-trait-immediate',
      '删除客户特点后界面和接口立刻不再返回，并给出可撤销提示',
      afterDelete.apiActive.length === 0 && afterDelete.none.includes('还没有客户特点') &&
        afterDelete.toast.includes('已忘记这条客户特点') && afterDelete.toast.includes('撤销'),
      JSON.stringify(afterDelete));
    // 撤销提示只停留 6 秒：截图后立刻点，不等待页面动画收尾。
    await page.screenshot({ path: path.join(outDir, '05-trait-deleted.png') });
    report.screenshots.push('05-trait-deleted.png');

    await page.click('.toast:has-text("已忘记这条客户特点") .toast-action');
    await page.waitForFunction(() => document.querySelectorAll('#customerTraitsList .customer-trait-row[data-trait-id]').length === 1, null, { timeout: 15000 });
    const afterUndo = await page.evaluate(async () => {
      const traits = await fetch('/api/team-memory/traits?customer_id=1&status=active', { credentials: 'same-origin' }).then((r) => r.json());
      return {
        active: Array.from(document.querySelectorAll('#customerTraitsList .customer-trait-row[data-trait-id] .customer-trait-text')).map((el) => el.textContent.trim()),
        apiActive: (traits.traits || []).map((t) => t.content),
      };
    });
    check('undo-delete-restores-trait',
      '撤销删除后磨砂板立刻回来',
      afterUndo.active.length === 1 && afterUndo.active[0] === '客户主要做磨砂板' &&
        afterUndo.apiActive.includes('客户主要做磨砂板'),
      JSON.stringify(afterUndo));
    await shot('06-trait-undo.png');

    await page.click('#customerEditModal .cw-close');
    await page.waitForFunction(() => !document.getElementById('customerEditModal').classList.contains('show'), null, { timeout: 10000 });
    await settle(page);

    // Settings -> 我的写作习惯 (private to hamid).
    await page.evaluate(() => { switchPage('settings'); });
    await page.waitForFunction(() => {
      const el = document.getElementById('page-settings');
      return el && !el.hidden && getComputedStyle(el).display !== 'none';
    }, null, { timeout: 10000 });
    await page.click('[data-settings-target="habits"]');
    await page.waitForSelector('#settings-section-habits:not([hidden]) .habit-row[data-habit-id]', { timeout: 15000 });
    await settle(page);
    const habitView = await page.evaluate(() => {
      const status = (document.getElementById('habitListStatus') || {}).textContent || '';
      const rows = Array.from(document.querySelectorAll('#habitList .habit-row[data-habit-id]')).map((row) => ({
        text: (row.querySelector('.habit-text') || {}).textContent || '',
        meta: (row.querySelector('.settings-help') || {}).textContent || '',
      }));
      const section = (document.getElementById('settings-section-habits') || {}).textContent || '';
      return { status, rows, mentionsOnlyMe: section.includes('只有你自己能看到') };
    });
    check('settings-habits-shows-private-habit',
      '设置 → 我的写作习惯 显示「不要用 Following 开头」，标注你明确要求，并写明只有自己能看到',
      habitView.status.includes('只有你自己能看到') && habitView.mentionsOnlyMe &&
        habitView.rows.some((row) => row.text.includes('Following') && row.meta.includes('你明确要求') && !row.meta.includes('弱偏好')),
      JSON.stringify(habitView));
    await shot('07-habits-settings.png');

    await page.click('#habitList .habit-row[data-habit-id] .habit-actions .cw-link:has-text("删除")');
    await page.waitForSelector('#appDialogModal.show #appDialogSubmit', { timeout: 10000 });
    await page.click('#appDialogSubmit');
    await page.waitForFunction(() => document.querySelectorAll('#habitList .habit-row[data-habit-id]').length === 0, null, { timeout: 15000 });
    await page.waitForSelector('.toast:has-text("习惯已删除") .toast-action', { timeout: 10000 });
    const habitDeleted = await page.evaluate(async () => {
      const habits = await fetch('/api/team-memory/habits?status=active', { credentials: 'same-origin' }).then((r) => r.json());
      return {
        apiActive: (habits.habits || []).map((h) => h.content),
        none: (document.querySelector('#habitList .cw-none') || {}).textContent || '',
        toast: (Array.from(document.querySelectorAll('.toast')).find((el) => el.textContent.includes('习惯已删除')) || {}).textContent || '',
      };
    });
    check('delete-habit-immediate',
      '删除写作习惯后接口立刻为空，界面不残留旧条目，并给出可撤销提示',
      habitDeleted.apiActive.length === 0 && habitDeleted.none.includes('还没有写作习惯') &&
        habitDeleted.toast.includes('习惯已删除') && habitDeleted.toast.includes('撤销'),
      JSON.stringify(habitDeleted));
    await page.screenshot({ path: path.join(outDir, '08-habit-deleted.png') });
    report.screenshots.push('08-habit-deleted.png');

    await page.click('.toast:has-text("习惯已删除") .toast-action');
    await page.waitForSelector('#habitList .habit-row[data-habit-id]', { timeout: 15000 });
    const habitUndo = await page.evaluate(async () => {
      const habits = await fetch('/api/team-memory/habits?status=active', { credentials: 'same-origin' }).then((r) => r.json());
      return (habits.habits || []).map((h) => h.content);
    });
    check('undo-delete-restores-habit', '撤销删除后写作习惯回来',
      habitUndo.some((content) => content.includes('Following')), JSON.stringify(habitUndo));
    await shot('09-habit-undo.png');
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    report.checks.push({ id: 'hamid-flow-completed', title: 'hamid 真实页面流程能走完', pass: false, detail: message.slice(0, 300) });
    await shot('99-hamid-failure.png').catch(() => {});
  } finally {
    await context.close();
  }
}

async function runAmy(browser, options, outDir, report) {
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
    await signIn(page, options, 'amy');
    await page.evaluate(() => { switchPage('settings'); });
    await page.waitForFunction(() => {
      const el = document.getElementById('page-settings');
      return el && !el.hidden && getComputedStyle(el).display !== 'none';
    }, null, { timeout: 10000 });
    await page.click('[data-settings-target="habits"]');
    await page.waitForFunction(() => {
      const panel = document.getElementById('settings-section-habits');
      return panel && !panel.hidden && panel.textContent.includes('只有你自己能看到');
    }, null, { timeout: 15000 });
    await settle(page);
    const view = await page.evaluate(async () => {
      const own = await fetch('/api/team-memory/habits?status=active', { credentials: 'same-origin' }).then((r) => r.json());
      const forged = await fetch('/api/team-memory/habits?status=active&member=hamid&user=hamid', { credentials: 'same-origin' }).then((r) => r.json());
      return {
        rows: document.querySelectorAll('#habitList .habit-row[data-habit-id]').length,
        none: (document.querySelector('#habitList .cw-none') || {}).textContent || '',
        status: (document.getElementById('habitListStatus') || {}).textContent || '',
        own: (own.habits || []).map((h) => h.content),
        forgedMember: forged.member,
        forgedHabits: (forged.habits || []).map((h) => h.content),
      };
    });
    check('habit-private-to-owner',
      'amy 的设置里没有 hamid 的写作习惯，即使手写 member=hamid 也只返回 amy 自己的空列表',
      view.rows === 0 && view.none.includes('还没有写作习惯') && view.own.length === 0 &&
        view.forgedMember === 'amy' && view.forgedHabits.length === 0,
      JSON.stringify(view));
    await shot('10-amy-habits-empty.png');

    const tokenAttempt = await page.evaluate(async () => {
      const response = await fetch('/api/integrations/sela/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      return response.status;
    });
    check('non-admin-cannot-mint-service-token',
      'amy 不能签发 Sela 服务令牌', tokenAttempt === 403 || tokenAttempt === 401, `status=${tokenAttempt}`);
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    report.checks.push({ id: 'amy-flow-completed', title: 'amy 隐私检查能走完', pass: false, detail: message.slice(0, 300) });
    await shot('99-amy-failure.png').catch(() => {});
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
  let gateway;
  try {
    gateway = await startFakeGateway(options.gatewayPort);
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    await runHamid(browser, options, outDir, report);
    await runAmy(browser, options, outDir, report);
  } catch (error) {
    if (error.infra) {
      console.error(`基础设施失败：${error.message}（请确认服务在 ${options.url} 运行）`);
      if (browser) await browser.close().catch(() => {});
      if (gateway) gateway.close();
      process.exit(EXIT_INFRA);
    }
    console.error(`浏览器不可用或场景异常：${error.message}`);
    if (browser) await browser.close().catch(() => {});
    if (gateway) gateway.close();
    process.exit(EXIT_INFRA);
  }
  if (browser) await browser.close();
  if (gateway) gateway.close();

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
