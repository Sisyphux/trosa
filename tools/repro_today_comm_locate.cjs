/*
 * Real-browser reproduction: 今天页点一条沟通记录打开客户详情，要直接定位到这条
 * 记录；关闭详情后回到今天页原来选中的客户，并恢复原来的滚动位置。
 *
 * Runs in the Playwright Chromium pinned by browser-extension/package-lock.json.
 * The scenario seeds an isolated dev database with enough due-today customers to
 * scroll Today, makes one customer's oldest record fall outside the workspace's
 * first 3-record timeline page, selects that customer, scrolls Today, clicks
 * that record in 最近沟通, and checks both the record locate and the return.
 *
 * Usage (see docs/REAL_BROWSER_REPRO.md):
 *   node tools/repro_today_comm_locate.cjs --url http://127.0.0.1:18194 --label before --out docs/repro/today-comm-locate/before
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
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18194', label: 'run', out: '' };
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

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(500);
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

// A loopback visitor boots into the weekly board; the signed-in member then
// goes to Today the same way the index does.
async function openToday(page, url) {
  await page.goto(`${url}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof switchPage === 'function', null, { timeout: 20000 });
  await page.evaluate(() => { if (currentPage !== 'dashboard') switchPage('dashboard'); });
  await page.waitForSelector('#page-dashboard.active', { timeout: 20000 });
  await page.waitForSelector('#todayFocus .room-act.primary', { timeout: 15000 });
  // A fresh dev account sees the launch announcement after the shell appears.
  const whatsNew = page.locator('#whatsNewModal.show');
  await whatsNew.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
  if (await whatsNew.isVisible().catch(() => false)) {
    await page.click('#whatsNewDismissButton');
    await whatsNew.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
  }
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
  const shot = async (name) => {
    await settle(page);
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => report.checks.push({ id, title, pass: !!pass, detail });

  try {
    // 1. Seed: sign in on the isolated dev server. One customer carries six
    //    records (the oldest is outside the workspace's first 3-record page and
    //    the panel needs scrolling to reach it); every seeded customer has a
    //    real inbound reply and a todo due today so Today is long enough to scroll.
    await page.goto(`${options.url}/`, { waitUntil: 'load' });
    const login = await json(page, '/api/auth/login', 'POST', { user: 'hamid' });
    if (login.status !== 200) throw new Error(`login failed: ${login.status}`);

    const mark = `定位复现${Date.now()}`;
    const targetMarker = `${mark} 最早一条：确认样品颜色和数量`;
    const created = await json(page, '/api/customers', 'POST', {
      company: `${mark} 客户`, name: 'Ana', country: 'Spain', timezone: 'Europe/Madrid',
    });
    if (created.status !== 201) throw new Error(`customer create failed: ${created.status} ${JSON.stringify(created.data)}`);
    const targetCustomerId = created.data.id;
    const records = [
      { content: targetMarker, date: localDate(-12), type: 'follow_up', direction: 'outbound' },
      { content: `${mark} 第二条：发送报价单`, date: localDate(-10), type: 'follow_up', direction: 'outbound' },
      { content: `${mark} 第三条：客户回信索要色卡`, date: localDate(-8), type: 'customer_reply', direction: 'inbound' },
      { content: `${mark} 第四条：确认样品规格`, date: localDate(-6), type: 'customer_reply', direction: 'inbound' },
      { content: `${mark} 第五条：安排寄样`, date: localDate(-4), type: 'follow_up', direction: 'outbound' },
      { content: `${mark} 最新一条：确认下周付款`, date: localDate(-2), type: 'customer_reply', direction: 'inbound' },
    ];
    const recordIds = [];
    for (const record of records) {
      const saved = await json(page, `/api/customers/${targetCustomerId}/follow_history`, 'POST', {
        activity_content: record.content, activity_type: record.type, direction: record.direction,
        follow_date: record.date,
      });
      if (saved.status >= 300) throw new Error(`record seed failed: ${saved.status} ${JSON.stringify(saved.data)}`);
      recordIds.push(Number(saved.data && (saved.data.id || (saved.data.activity && saved.data.activity.id))));
    }
    const targetRecordId = recordIds[0];
    const targetKey = `follow-${targetRecordId}`;
    const targetTask = await json(page, `/api/customers/${targetCustomerId}/tasks`, 'POST', {
      title: '确认样品颜色', due_date: localDate(0),
    });
    if (targetTask.status !== 201) throw new Error(`task create failed: ${targetTask.status} ${JSON.stringify(targetTask.data)}`);

    for (let i = 0; i < 14; i += 1) {
      const other = await json(page, '/api/customers', 'POST', {
        company: `${mark} 陪衬${i + 1}`, name: `Contact ${i + 1}`, country: 'Germany', timezone: 'Europe/Berlin',
      });
      if (other.status !== 201) throw new Error(`other customer failed: ${other.status} ${JSON.stringify(other.data)}`);
      const otherId = other.data.id;
      const reply = await json(page, `/api/customers/${otherId}/follow_history`, 'POST', {
        activity_content: `客户回信：需要亚克力板报价 ${i + 1}`, activity_type: 'customer_reply', direction: 'inbound',
        follow_date: localDate(-1),
      });
      if (reply.status >= 300) throw new Error(`other reply failed: ${reply.status} ${JSON.stringify(reply.data)}`);
      const task = await json(page, `/api/customers/${otherId}/tasks`, 'POST', {
        title: `跟进报价 ${i + 1}`, due_date: localDate(0),
      });
      if (task.status !== 201) throw new Error(`other task failed: ${task.status} ${JSON.stringify(task.data)}`);
    }
    report.measurements = { customer_id: targetCustomerId, target_record_id: targetRecordId, target_key: targetKey };

    // 2. Today: select the seeded customer, make sure Today itself can scroll,
    //    and scroll down before opening the record.
    await openToday(page, options.url);
    await page.waitForSelector(`#todayReminders .today-task-row[data-customer-id="${targetCustomerId}"]`, { timeout: 15000 });
    await page.click(`#todayReminders .today-task-row[data-customer-id="${targetCustomerId}"]`);
    await page.waitForFunction((id) => {
      const focus = document.getElementById('todayFocus');
      return focus && Number(focus.dataset.customerId) === id;
    }, targetCustomerId, { timeout: 15000 });
    await page.waitForSelector(`#todayFacts .room-row[data-motion-key="${targetKey}"]`, { timeout: 15000 });

    const maxScroll = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - window.innerHeight));
    const wantedScroll = Math.min(360, Math.max(0, Math.floor(maxScroll - 40)));
    await page.evaluate((y) => window.scrollTo(0, y), wantedScroll);
    await page.waitForTimeout(450);
    const recordRow = page.locator(`#todayFacts .room-row[data-motion-key="${targetKey}"]`);
    await recordRow.scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    const preScroll = await page.evaluate(() => window.scrollY);
    const preSelection = await page.evaluate(() => {
      const selected = document.querySelector('#todayReminders .today-task-row.selected');
      const focus = document.getElementById('todayFocus');
      return {
        selectedCustomerId: selected ? Number(selected.dataset.customerId) : 0,
        focusCustomerId: focus ? Number(focus.dataset.customerId) : 0,
      };
    });
    report.measurements.pre_scroll = preScroll;
    report.measurements.max_scroll = maxScroll;
    await shot('01-today-selected-scrolled.png');

    // 3. Click that communication record; the customer workspace opens.
    await recordRow.click();
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => {
      const modal = document.getElementById('customerEditModal');
      return !!modal && modal.classList.contains('show') && !modal.classList.contains('is-loading') && !modal.classList.contains('is-error');
    }, null, { timeout: 20000 });
    await settle(page);
    await page.waitForTimeout(600);
    await shot('02-customer-detail-1440.png');

    const located = await page.evaluate((key) => {
      const modal = document.getElementById('customerEditModal');
      const list = document.getElementById('outreachList');
      const rows = Array.from(list ? list.querySelectorAll('.cw-row') : []);
      const row = rows.find((node) => node.dataset.motionKey === key) || null;
      const body = modal ? modal.querySelector('.cw-pbody') : null;
      const scroller = body && body.clientHeight > 0 && body.scrollHeight > body.clientHeight + 1 ? body : modal;
      const box = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const rect = row ? row.getBoundingClientRect() : null;
      return {
        modalOpen: !!modal && modal.classList.contains('show'),
        section: modal ? modal.dataset.section : '',
        rowCount: rows.length,
        rowKeys: rows.map((node) => node.dataset.motionKey),
        exists: !!row,
        text: row ? String(row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140) : '',
        lit: !!row && row.classList.contains('is-lit'),
        inView: !!rect && rect.height > 0 && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1,
        scroller: scroller === modal ? 'modal' : 'cw-pbody',
        scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
        path: location.pathname,
      };
    }, targetKey);
    report.measurements.located = located;

    check('opens-customer-detail',
      '点沟通记录能打开客户详情',
      located.modalOpen,
      `详情弹层：${located.modalOpen ? '已打开' : '未打开'}；地址：${located.path}`);
    check('target-record-loaded-in-view',
      '详情里已加载并显示被点的那条沟通记录（含更早一条，需在可见范围内）',
      located.exists && located.inView && located.section === 'editTabOutreach' && located.text.includes('最早一条：确认样品颜色和数量'),
      `分区：${located.section}；已渲染 ${located.rowCount} 条（${located.rowKeys.join('、') || '无'}）；` +
      `目标 ${targetKey}：${located.exists ? (located.inView ? '在可见范围' : '不在可见范围') : '未渲染'}`);
    check('target-record-highlighted',
      '被点的那条沟通记录有定位高亮',
      located.exists && located.lit,
      located.exists ? `目标行${located.lit ? '已高亮' : '没有高亮'}` : '目标行未渲染，无法高亮');
    await page.screenshot({ path: path.join(outDir, '03-target-record-state.png') });
    report.screenshots.push('03-target-record-state.png');

    // 4. Close the customer detail; Today must come back selected at the same scroll.
    await page.click('#customerEditModal .cw-close');
    await page.waitForFunction(() => !document.getElementById('customerEditModal').classList.contains('show'), null, { timeout: 10000 });
    await settle(page);
    await page.waitForTimeout(300);
    await shot('04-after-close.png');

    const after = await page.evaluate(() => {
      const selected = document.querySelector('#todayReminders .today-task-row.selected');
      const focus = document.getElementById('todayFocus');
      return {
        modalOpen: document.getElementById('customerEditModal').classList.contains('show'),
        path: location.pathname,
        dashboardActive: !!document.getElementById('page-dashboard') && document.getElementById('page-dashboard').classList.contains('active'),
        customersActive: !!document.getElementById('page-customers') && document.getElementById('page-customers').classList.contains('active'),
        selectedCustomerId: selected ? Number(selected.dataset.customerId) : 0,
        focusCustomerId: focus ? Number(focus.dataset.customerId) : 0,
        scrollY: window.scrollY,
      };
    });
    report.measurements.after = after;

    check('returns-to-today',
      '关闭客户详情后回到今天页，地址回到 /today',
      !after.modalOpen && after.dashboardActive && after.path === '/today',
      `弹层：${after.modalOpen ? '仍打开' : '已关闭'}；当前页：${after.dashboardActive ? '今天' : (after.customersActive ? '客户列表' : '其他')}；地址：${after.path}`);
    check('keeps-selected-customer',
      '回到今天页后仍选中原来那位客户',
      after.dashboardActive && after.focusCustomerId === targetCustomerId && after.selectedCustomerId === targetCustomerId && preSelection.focusCustomerId === targetCustomerId,
      `今天页可见：${after.dashboardActive ? '是' : '否'}；焦点客户 ${after.focusCustomerId || '无'}；选中行客户 ${after.selectedCustomerId || '无'}（期望 ${targetCustomerId}）`);
    check('restores-scroll-position',
      '回到今天页后恢复原来的滚动位置',
      after.dashboardActive && preScroll >= 100 && Math.abs(after.scrollY - preScroll) <= 24,
      `打开前滚动 ${Math.round(preScroll)}px（页面最大可滚 ${Math.round(maxScroll)}px）；回来后 ${Math.round(after.scrollY)}px，今天页可见：${after.dashboardActive ? '是' : '否'}`);
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    report.checks.push({ id: 'scenario-completed', title: '场景能完整走完', pass: false, detail: message.slice(0, 300) });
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
    label: options.label, url: options.url, generatedAt: new Date().toISOString(),
    checks: [], screenshots: [], pageErrors: [], measurements: {},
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
