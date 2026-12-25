/*
 * Real-browser reproduction: "Today's todo list waits for stats / weekly / logs
 * before it appears" (今天页待办被统计、周报等请求阻塞).
 *
 * Runs in the Playwright Chromium pinned by browser-extension/package-lock.json.
 * The scenario seeds one customer with a todo due today in an isolated dev
 * database, then opens Today while stats / upcoming / logs / weekly requests are
 * held open (or fail). Today's todo list must show as soon as
 * /api/reminders/today returns, without waiting for those other requests.
 *
 * Usage (see docs/REAL_BROWSER_REPRO.md):
 *   node tools/repro_today_todos_first.cjs --url http://127.0.0.1:18193 --label after --out docs/repro/today-todos-first/after
 *
 * Exit codes: 0 all checks pass, 20 at least one check fails (the defect is
 * present), 21 infrastructure failure (server unreachable, browser missing).
 */
'use strict';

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
  if (!options.out) throw new Error('--out <directory> is required (evidence is saved there)');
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

function localDate(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(500);
}

async function waitUntil(fn, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return true;
    await sleep(50);
  }
  return !!fn();
}

// A fresh database shows the "新功能"介绍 on first visit; close it so the
// screenshots and checks see the Today page itself.
async function dismissWhatsNew(page) {
  const modal = page.locator('#whatsNewModal.show');
  const appeared = await modal.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false);
  if (!appeared) return;
  await page.click('#whatsNewDismissButton');
  await page.waitForFunction(
    () => !document.getElementById('whatsNewModal').classList.contains('show'),
    null,
    { timeout: 5000 },
  ).catch(() => {});
}

function pathnameOf(url) {
  try { return new URL(url).pathname; } catch (error) { return ''; }
}

async function json(page, url, method, body) {
  return page.evaluate(async ({ url, method, body }) => {
    const res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data };
  }, { url, method, body });
}

async function readToday(page, company) {
  return page.evaluate((company) => {
    const list = document.getElementById('todayReminders');
    const rows = list ? Array.from(list.querySelectorAll('.today-task-row')) : [];
    const text = list ? (list.textContent || '').replace(/\s+/g, ' ').trim() : '';
    const errorEl = document.getElementById('todayDashboardError');
    const upcomingEl = document.getElementById('todayUpcomingError');
    return {
      hasRow: rows.some((row) => (row.textContent || '').includes(company)),
      rowCount: rows.length,
      loading: text.includes('正在加载今日跟进'),
      loadError: !!(list && list.querySelector('.today-load-error')),
      clear: !!(list && list.querySelector('.today-clear')),
      text: text.slice(0, 120),
      dashboardError: !!(errorEl && !errorEl.hidden && errorEl.textContent.trim()),
      dashboardErrorText: errorEl ? errorEl.textContent.trim().slice(0, 120) : '',
      upcomingError: !!(upcomingEl && !upcomingEl.hidden),
      scheduleDays: document.querySelectorAll('#todayScheduleGrid .today-schedule-day').length,
    };
  }, company);
}

async function seedCustomer(page, options, report) {
  await page.goto(`${options.url}/`, { waitUntil: 'load' });
  const login = await json(page, '/api/auth/login', 'POST', { user: 'hamid' });
  if (login.status !== 200) throw new Error(`login failed: ${login.status}`);
  const company = `Repro Todos First ${Date.now()}`;
  const created = await json(page, '/api/customers', 'POST', { company, name: 'Ana', country: 'Spain' });
  if (created.status !== 201) throw new Error(`customer create failed: ${created.status} ${JSON.stringify(created.data)}`);
  const customerId = created.data.id;
  // A customer with no real two-way contact belongs to Sela and stays off Today,
  // so the seed starts from a customer reply, as a real handed-over customer does.
  const reply = await json(page, `/api/customers/${customerId}/follow_history`, 'POST', {
    activity_content: '客户回信：样品收到了，下周给测试结果。', activity_type: 'customer_reply', direction: 'inbound',
  });
  if (reply.status >= 300) throw new Error(`reply seed failed: ${reply.status} ${JSON.stringify(reply.data)}`);
  const task = await json(page, `/api/customers/${customerId}/tasks`, 'POST', { title: '确认样品反馈', due_date: localDate(0) });
  if (task.status !== 201) throw new Error(`task create failed: ${task.status} ${JSON.stringify(task.data)}`);
  report.seed = { company, customerId, taskId: task.data && task.data.id };
  return company;
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const shot = async (page, name) => {
    await settle(page);
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => report.checks.push({ id, title, pass: !!pass, detail });

  try {
    // 0. Sign in and seed one customer with a todo due today.
    const setup = await context.newPage();
    const company = await seedCustomer(setup, options, report);
    await setup.close();

    // 1. Slow panels: hold stats / upcoming / logs / weekly; only the todo read answers.
    {
      const page = await context.newPage();
      page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
      const held = [];
      let released = 0;
      const SLOW = new Set(['/api/stats', '/api/logs', '/api/my-weekly-logs', '/api/reminders/upcoming']);
      await page.route('**/api/**', async (route) => {
        const pathname = pathnameOf(route.request().url());
        if (SLOW.has(pathname)) {
          held.push({ pathname, route });
          return; // leave pending until the todo list has been checked
        }
        await route.continue();
      });
      const todayResponse = page.waitForResponse(
        (response) => pathnameOf(response.url()) === '/api/reminders/today',
        { timeout: 15000 },
      );
      await page.goto(`${options.url}/today`, { waitUntil: 'load' });
      await page.waitForSelector('#page-dashboard.active', { timeout: 15000 });
      await todayResponse;
      const todayResponseAt = Date.now();
      await dismissWhatsNew(page);
      const allHeld = await waitUntil(() => held.length >= 4, 5000);
      // Give the UI plenty of time to paint the todo list from the response that
      // has already arrived while the other four requests stay pending.
      await page.waitForTimeout(900);
      const state = await readToday(page, company);
      const pendingPaths = held.map((item) => item.pathname).sort();
      check('slow-requests-held',
        '场景前提：统计 / 未来 14 天 / 日志 / 周报请求仍在等待返回',
        allHeld && held.length >= 4 && released === 0,
        `等待中的请求：${pendingPaths.join(', ') || '无'}`);
      check('todo-visible-while-others-pending',
        '待办接口已返回时，待办立刻显示，不等统计 / 周报 / 日志 / 未来 14 天',
        state.hasRow && !state.loadError && !state.clear,
        `今日待办返回后 ${Math.round((Date.now() - todayResponseAt) / 100) / 10}s 检查：` +
        `rowCount=${state.rowCount} 包含客户=${state.hasRow} 仍是加载中=${state.loading} ` +
        `错误块=${state.loadError} 空日=${state.clear}；区域文字：${state.text || '空'}`);
      await shot(page, '01-todo-while-others-pending.png');

      // Release the held panels and make sure the normal page finishes as before.
      released = held.length;
      for (const item of held.splice(0)) {
        await item.route.continue();
      }
      await page.waitForFunction(
        () => document.querySelectorAll('#todayScheduleGrid .today-schedule-day').length === 14,
        null,
        { timeout: 8000 },
      ).catch(() => {});
      await page.waitForTimeout(800);
      const after = await readToday(page, company);
      check('todo-still-visible-after-others-return',
        '其他请求返回后待办仍在，未来 14 天也正常渲染',
        after.hasRow && !after.loadError && !after.clear && after.scheduleDays === 14,
        `rowCount=${after.rowCount} scheduleDays=${after.scheduleDays} 错误块=${after.loadError} 空日=${after.clear}`);
      await shot(page, '02-after-slow-panels-return.png');
      await page.close();
    }

    // 2. Other panels fail: todo must still show, failures shown as errors not empty.
    {
      const page = await context.newPage();
      page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
      await page.route('**/api/**', async (route) => {
        const pathname = pathnameOf(route.request().url());
        if (pathname === '/api/stats' || pathname === '/api/logs' ||
            pathname === '/api/my-weekly-logs' || pathname === '/api/reminders/upcoming') {
          await route.fulfill({
            status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'forbidden' }),
          });
          return;
        }
        await route.continue();
      });
      await page.goto(`${options.url}/today`, { waitUntil: 'load' });
      await page.waitForSelector('#page-dashboard.active', { timeout: 15000 });
      await dismissWhatsNew(page);
      await page.waitForFunction(
        (text) => {
          const list = document.getElementById('todayReminders');
          return !!(list && list.querySelector('.today-task-row') && list.textContent.includes(text));
        },
        company,
        { timeout: 8000 },
      ).catch(() => {});
      await page.waitForTimeout(600);
      const state = await readToday(page, company);
      check('todo-visible-when-others-fail',
        '统计 / 日志 / 周报 / 未来 14 天失败时，待办照常显示',
        state.hasRow && !state.loadError && !state.clear,
        `rowCount=${state.rowCount} 包含客户=${state.hasRow} 错误块=${state.loadError} 空日=${state.clear}`);
      check('other-failures-not-shown-as-empty',
        '其他分区失败显示错误块，不把失败当成没有数据',
        state.dashboardError && state.upcomingError,
        `统计错误块=${state.dashboardError}（${state.dashboardErrorText || '无'}）` +
        `；未来 14 天错误块=${state.upcomingError}`);
      await shot(page, '03-todo-visible-when-others-fail.png');
      await page.close();
    }

    // 3. Today's own todo request fails: error block, never "今天已经处理完了".
    {
      const page = await context.newPage();
      page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
      await page.route('**/api/**', async (route) => {
        const pathname = pathnameOf(route.request().url());
        if (pathname === '/api/reminders/today') {
          await route.fulfill({
            status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'forbidden' }),
          });
          return;
        }
        await route.continue();
      });
      await page.goto(`${options.url}/today`, { waitUntil: 'load' });
      await page.waitForSelector('#page-dashboard.active', { timeout: 15000 });
      await dismissWhatsNew(page);
      await page.waitForFunction(
        () => !!document.querySelector('#todayReminders .today-load-error'),
        null,
        { timeout: 8000 },
      ).catch(() => {});
      await page.waitForTimeout(500);
      const state = await readToday(page, company);
      check('todo-failure-not-empty',
        '待办自己加载失败时显示错误块，不显示成“今天已经处理完了”',
        state.loadError && !state.clear && state.rowCount === 0,
        `错误块=${state.loadError} 空日=${state.clear} rowCount=${state.rowCount}；区域文字：${state.text || '空'}`);
      await shot(page, '04-todo-failure-not-empty.png');
      await page.close();
    }

    check('no-page-errors', '全程没有页面脚本错误', report.pageErrors.length === 0,
      report.pageErrors.slice(0, 3).join(' | ') || '无');
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) {
      throw Object.assign(new Error(message), { infra: true });
    }
    report.checks.push({ id: 'scenario-completed', title: '场景能完整走完', pass: false, detail: message.slice(0, 300) });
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
    label: options.label, url: options.url, generatedAt: new Date().toISOString(),
    checks: [], screenshots: [], pageErrors: [],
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

  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const failed = report.checks.filter((c) => !c.pass);
  for (const c of report.checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.id}  —  ${c.title}\n        ${c.detail}`);
  }
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} 项通过；证据：${path.relative(ROOT, outDir) || outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
