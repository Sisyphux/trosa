#!/usr/bin/env node
/*
 * 交互质感与连续性真实浏览器验收：浮层不顶布局、关闭有退场、刷新不闪不丢焦点、
 * 客户工作区与概览详情就位更新、失败保留旧内容。
 *
 *   node tools/repro_interaction_polish.cjs --url http://127.0.0.1:18190 --label after --out docs/repro/interaction-polish/after
 *
 * 服务需用 CRM_SEED_DEMO_DATA=1 启动（只有 Hamid 有演示数据）。
 * 退出码：0 全部通过；20 有检查失败；21 基础设施故障。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18190', label: 'run', out: '' };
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

let chromium;
try {
  chromium = require(path.join(ROOT, 'browser-extension', 'node_modules', 'playwright')).chromium;
} catch (error) {
  console.error('Playwright 未安装：请在 browser-extension 执行 npm ci');
  process.exit(EXIT_INFRA);
}

const options = parseArgs(process.argv.slice(2));
const outDir = path.resolve(options.out);
fs.mkdirSync(outDir, { recursive: true });
const report = { label: options.label, url: options.url, checks: [], measurements: {}, screenshots: [], pageErrors: [], unauthorized: [] };

function check(id, title, pass, detail) {
  report.checks.push({ id, title, pass: !!pass, detail: detail === undefined ? '' : String(detail) });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function login(page) {
  await page.goto(`${options.url}/today`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  await page.evaluate(() => { try { showLogin(); } catch (e) {} });
  await page.waitForTimeout(350);
  await page.locator('button:visible, [role=button]:visible', { hasText: 'Hamid' }).first().click({ timeout: 8000 });
  await page.waitForTimeout(1400);
  await page.evaluate(() => {
    document.querySelectorAll('.modal-overlay.show').forEach((modal) => {
      if (modal.id === 'whatsNewModal' && typeof closeWhatsNewModal === 'function') closeWhatsNewModal();
      else if (typeof closeModal === 'function') closeModal(modal.id, true);
    });
  });
  await page.waitForTimeout(350);
}

async function run() {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
  page.on('response', (response) => {
    if (response.status() === 401) report.unauthorized.push(new URL(response.url()).pathname);
  });
  const shot = async (name) => {
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  try {
    await login(page);
    await page.waitForFunction(() => typeof openRoomIndex === 'function', null, { timeout: 15000 });
    const customerId = await page.evaluate(async () => {
      const response = await fetch('/api/customers?limit=1');
      const data = await response.json();
      const rows = data.customers || data.items || [];
      window.__reproCustomerId = rows[0] && rows[0].id;
      return window.__reproCustomerId;
    });

    // 1. 顶部搜索候选：浮在导航之上，不顶走导航；转场时长收短。
    const search = await page.evaluate(async () => {
      openRoomIndex();
      await new Promise((resolve) => setTimeout(resolve, 350));
      const input = document.getElementById('globalPageSearch');
      const preview = document.getElementById('globalSearchPreview');
      const nav = document.querySelector('.room-index-nav');
      const beforeTop = nav.getBoundingClientRect().top;
      const navIndexDur = parseFloat(getComputedStyle(document.querySelector('.room-index .nav-index')).transitionDuration) || 0;
      input.value = 'demo';
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 700));
      const afterTop = nav.getBoundingClientRect().top;
      const rect = preview.getBoundingClientRect();
      const style = getComputedStyle(preview);
      return {
        show: preview.classList.contains('show'),
        beforeTop, afterTop,
        position: style.position,
        background: style.backgroundColor,
        navIndexDur,
        topmostInside: preview.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height - 24))
      };
    });
    report.measurements.search = search;
    await shot('01-search-preview.png');
    check('search-preview-overlay-no-shift',
      '全局搜索候选浮在索引之上，出现时下方导航不位移',
      search.show && search.position === 'absolute' && Math.abs(search.afterTop - search.beforeTop) < 1 && search.topmostInside,
      JSON.stringify(search));
    check('search-preview-paper-surface',
      '搜索候选是白底纸面浮层，不透明盖住下面的导航文字',
      search.background === 'rgb(255, 255, 255)',
      `background=${search.background}`);
    check('micro-interaction-duration',
      '索引文字的悬停 / 选中变化不再拖到半秒以上',
      search.navIndexDur > 0 && search.navIndexDur <= 0.2,
      `transitionDuration=${search.navIndexDur}s`);

    // 2. 关闭索引：语义立即关闭，画面短淡出后收尾。
    const closeIndex = await page.evaluate(async () => {
      closeRoomIndex();
      const layer = document.getElementById('roomIndex');
      const first = { hidden: layer.hidden, closing: layer.classList.contains('is-closing'), display: getComputedStyle(layer).display, animation: getComputedStyle(layer).animationName };
      await new Promise((resolve) => setTimeout(resolve, 250));
      document.getElementById('globalPageSearch').value = '';
      return { first, closingAfter: layer.classList.contains('is-closing'), displayAfter: getComputedStyle(layer).display };
    });
    report.measurements.closeIndex = closeIndex;
    check('room-index-exit-fade',
      '关闭导航索引有短退场，收尾后不残留关闭状态',
      closeIndex.first.hidden && closeIndex.first.closing && closeIndex.first.display !== 'none' && !closeIndex.closingAfter,
      JSON.stringify(closeIndex));

    // 3. 操作日志筛选：点击后按钮不丢焦点、旧栏不闪成加载。
    await page.evaluate(() => switchPage('logs'));
    await page.waitForTimeout(800);
    const logs = await page.evaluate(async () => {
      const list = document.getElementById('logsList');
      const button = document.getElementById('logsFilter-CREATE');
      if (!button) return { missing: true };
      button.focus();
      button.click();
      const immediate = { active: document.activeElement && document.activeElement.id, pressed: button.getAttribute('aria-pressed'), shell: !!list.querySelector('.logs-filter-bar'), sameButton: document.getElementById('logsFilter-CREATE') === button };
      await new Promise((resolve) => setTimeout(resolve, 600));
      return { immediate, afterActive: document.activeElement && document.activeElement.id, pressedAfter: document.getElementById('logsFilter-CREATE').getAttribute('aria-pressed') };
    });
    report.measurements.logs = logs;
    check('logs-filter-keeps-focus',
      '操作日志切换筛选时按钮不重建、焦点不丢，旧内容留到新数据到达',
      logs && logs.immediate && logs.immediate.sameButton && logs.immediate.active === 'logsFilter-CREATE' && logs.immediate.pressed === 'true' && logs.afterActive === 'logsFilter-CREATE' && logs.pressedAfter === 'true',
      JSON.stringify(logs));

    // 4. 日历：背景刷新保留正在看的某天详情节点。
    await page.evaluate(() => switchPage('calendar'));
    await page.waitForFunction(() => Object.keys(calendarData).length > 0 && document.querySelector('#calendarGrid .calendar-day[onclick]'), null, { timeout: 6000 });
    await page.waitForTimeout(150);
    const calendar = await page.evaluate(async () => {
      const day = document.querySelector('#calendarGrid .calendar-day[onclick]');
      day.click();
      await new Promise((resolve) => setTimeout(resolve, 80));
      const detail = document.getElementById('calendarDetail');
      const before = detail.firstElementChild;
      await loadCalendar({ background: true });
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { kept: !!before && detail.firstElementChild === before, htmlLength: detail.innerHTML.length, date: _calendarDetailDate };
    });
    report.measurements.calendar = calendar;
    check('calendar-detail-not-wiped',
      '日历后台刷新不重建、不清空正在看的那天详情',
      calendar.kept,
      JSON.stringify(calendar));

    // 5. 客户工作区：慢加载显示等待，数据到达内容轻柔淡入一次。
    await page.evaluate(() => switchPage('customers'));
    await page.waitForTimeout(700);
    await page.route(`**/api/customers/${customerId}/summary`, async (route) => {
      await sleep(380);
      try { await route.continue(); } catch (e) {}
    });
    await page.evaluate((id) => {
      window.__seenReady = false;
      window.__readyObserver = new MutationObserver(() => {
        const app = document.querySelector('#customerEditModal .cw-app');
        if (app && app.classList.contains('cw-ready-in')) window.__seenReady = true;
      });
      window.__readyObserver.observe(document.getElementById('customerEditModal'), { subtree: true, attributes: true, attributeFilter: ['class'] });
      openEditModal(id);
    }, customerId);
    await page.waitForTimeout(120);
    const loading = await page.evaluate(() => {
      const modal = document.getElementById('customerEditModal');
      return { show: modal.classList.contains('show'), loading: modal.classList.contains('is-loading'), stateHidden: document.getElementById('customerWorkspaceLoading').hidden };
    });
    await page.waitForTimeout(650);
    const ready = await page.evaluate(() => ({
      loading: document.getElementById('customerEditModal').classList.contains('is-loading'),
      seenReady: window.__seenReady,
      readyClassNow: document.querySelector('#customerEditModal .cw-app').classList.contains('cw-ready-in')
    }));
    report.measurements.workspace = { loading, ready };
    await shot('02-workspace-ready.png');
    check('workspace-loading-state',
      '客户工作区读取较慢时显示加载状态，不直接空壳',
      loading.show && loading.loading && loading.stateHidden === false,
      JSON.stringify(loading));
    check('workspace-ready-reveal',
      '客户工作区数据到达后内容一次性轻柔淡入，不退场后仍残留状态',
      ready.seenReady && !ready.readyClassNow && !ready.loading,
      JSON.stringify(ready));
    await page.unroute(`**/api/customers/${customerId}/summary`);
    await page.evaluate(() => closeModal('customerEditModal', true));
    await page.waitForTimeout(280);

    // 6. 今天页最近沟通：刷新失败保留旧记录并提示，不换成空 / 错误块。
    await page.evaluate(() => switchPage('dashboard'));
    await page.waitForTimeout(900);
    let timelineMode = 'ok';
    await page.route(`**/api/customers/${customerId}/timeline*`, async (route) => {
      if (timelineMode === 'ok') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [{ type: 'follow', id: 9001, date: '2026-12-20', content: '验收用沟通记录', activity_type: 'email', result: '已回复' }], pagination: { page: 1, per_page: 10, total: 1, has_next: false } }) });
      } else {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
      }
    });
    const factsBefore = await page.evaluate(async (id) => {
      _todayFactsCache = {};
      await loadTodayFacts(id);
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { rows: document.querySelectorAll('#todayFacts .room-row').length, text: document.getElementById('todayFacts').textContent.slice(0, 60) };
    }, customerId);
    timelineMode = 'fail';
    const factsAfter = await page.evaluate(async (id) => {
      _todayFactsCache = {};
      await loadTodayFacts(id);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const body = document.getElementById('todayFacts');
      return { rows: body.querySelectorAll('.room-row').length, text: body.textContent.slice(0, 60), errorState: !!body.querySelector('[data-state="error"]'), toasts: Array.from(document.querySelectorAll('#toastContainer .toast')).map((t) => t.textContent) };
    }, customerId);
    report.measurements.todayFacts = { before: factsBefore, after: factsAfter };
    check('today-facts-failure-keeps-rows',
      '今天页最近沟通刷新失败时保留已显示的记录，只提示读取失败',
      factsBefore && factsBefore.rows === 1 && factsAfter.rows === 1 && factsAfter.text === factsBefore.text && !factsAfter.errorState && factsAfter.toasts.some((t) => t.includes('上一次的结果')),
      JSON.stringify({ before: factsBefore, after: factsAfter }));
    await page.unroute(`**/api/customers/${customerId}/timeline*`);

    // 7. 周报客户详情：占位就地换成内容并淡入，关闭有退场。
    const ovOwner = await page.evaluate(() => { try { return Object.keys(OV.labels || {})[0] || 'hamid'; } catch (e) { return 'hamid'; } });
    const overview = await page.evaluate(async ({ id, owner }) => {
      window.__ovSeen = false;
      window.__ovObserver = new MutationObserver((records) => {
        records.forEach((record) => {
          if (record.type === 'attributes' && record.target.classList && record.target.classList.contains('dl-content-in')) window.__ovSeen = true;
        });
      });
      window.__ovObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
      overviewShowCustDetail(id, owner);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const placeholder = document.getElementById('ovDetailModal');
      window.__ovPlaceholder = placeholder;
      await new Promise((resolve) => setTimeout(resolve, 650));
      const modal = document.getElementById('ovDetailModal');
      const reused = !!modal && modal === window.__ovPlaceholder && !!modal.querySelector('.wk-dossier');
      if (!modal) return { reused: false };
      overviewCloseCustDetail();
      const closing = { show: modal.classList.contains('show'), cls: modal.classList.contains('is-closing'), animation: getComputedStyle(modal).animationName, display: getComputedStyle(modal).display };
      await new Promise((resolve) => setTimeout(resolve, 260));
      return { reused, reveal: window.__ovSeen, closing, removedAfter: !document.getElementById('ovDetailModal') };
    }, { id: customerId, owner: ovOwner });
    report.measurements.overview = overview;
    check('overview-detail-in-place',
      '周报客户详情从加载占位就地换成内容并淡入，叠加层不重播不闪',
      overview.reused && overview.reveal,
      JSON.stringify(overview));
    check('overview-close-exit',
      '周报客户详情关闭有短退场，关闭后移除不卡住页面',
      overview.closing && overview.closing.cls && !overview.closing.show && overview.closing.display !== 'none' && overview.removedAfter,
      JSON.stringify(overview.closing));

    // 8. 自绘下拉：关闭先淡出，hidden 语义同步。
    const menu = await page.evaluate(async () => {
      const menuId = Object.keys(_uiMenuRegistry || {})[0];
      if (!menuId) return { skipped: true };
      uiMenuOpen(menuId);
      const list = document.getElementById(menuId + 'MenuList');
      const enter = { hidden: list.hidden, animation: getComputedStyle(list).animationName };
      uiMenuClose(menuId, false);
      const closing = { hidden: list.hidden, cls: list.classList.contains('is-closing'), display: getComputedStyle(list).display, animation: getComputedStyle(list).animationName };
      await new Promise((resolve) => setTimeout(resolve, 240));
      return { menuId, enter, closing, after: list.classList.contains('is-closing') };
    });
    report.measurements.menu = menu;
    check('ui-menu-exit-fade',
      '自绘下拉关闭时 hidden 立即生效，视觉短淡出后收尾',
      !menu.skipped && menu.closing.hidden && menu.closing.cls && menu.closing.display !== 'none' && !menu.after,
      JSON.stringify(menu));

    // 9. 撤销提示：点击后短淡出再移除。
    const toast = await page.evaluate(async () => {
      showToastAction('验收提示', 'success', '撤销', () => {});
      const el = document.querySelector('#toastContainer .toast:last-child');
      if (!el) return { missing: true };
      el.querySelector('button').click();
      const leaving = el.classList.contains('is-leaving');
      await new Promise((resolve) => setTimeout(resolve, 230));
      return { leaving, removed: !el.isConnected };
    });
    report.measurements.toast = toast;
    check('toast-action-exit-fade',
      '带操作的提示点击后先淡出再移除，不瞬消失',
      !toast.missing && toast.leaving && toast.removed,
      JSON.stringify(toast));

    // 10. 打开索引后的最近记录留在文档流里，不盖住导航行；开始输入时候选浮起，导航保持原位。
    await page.evaluate(async () => { openRoomIndex(); await new Promise((resolve) => setTimeout(resolve, 420)); });
    await shot('03-recents-flow.png');
    const recents = await page.evaluate(async () => {
      const preview = document.getElementById('globalSearchPreview');
      const nav = document.querySelector('.room-index-nav');
      const today = document.querySelector('#roomIndex [data-page="dashboard"]');
      const input = document.getElementById('globalPageSearch');
      const pr = preview.getBoundingClientRect();
      const nr = nav.getBoundingClientRect();
      const tr = today.getBoundingClientRect();
      const at = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2);
      const before = {
        show: preview.classList.contains('show'), recents: preview.classList.contains('is-recents'),
        position: getComputedStyle(preview).position, overlap: pr.bottom > nr.top + 1,
        links: preview.querySelectorAll('.global-search-recent-item').length,
        atToday: at && at.closest('[data-page]') ? at.closest('[data-page]').dataset.page : ''
      };
      const navTopBefore = nr.top;
      input.value = 'demo'; input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 600));
      const typingNavShift = Math.abs(nav.getBoundingClientRect().top - navTopBefore);
      input.value = ''; input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
      const afterClear = { recents: preview.classList.contains('is-recents'), show: preview.classList.contains('show') };
      closeRoomIndex();
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { before, typingNavShift, afterClear };
    });
    report.measurements.recents = recents;
    check('recents-flow-keeps-nav-clickable',
      '最近记录留在索引搜索框下方，打开时导航行不被盖住；输入候选时导航保持原位',
      recents.before.show && recents.before.recents && recents.before.position === 'static' && !recents.before.overlap && recents.before.links > 0 && recents.before.atToday === 'dashboard' && recents.typingNavShift <= 2 && recents.afterClear.recents && recents.afterClear.show,
      JSON.stringify(recents));

    if (report.pageErrors.length) {
      check('no-page-errors', '页面脚本无未捕获错误', false, report.pageErrors.join(' | '));
    } else {
      check('no-page-errors', '页面脚本无未捕获错误', true, '');
    }
  } finally {
    await browser.close();
  }
}

run().then(() => {
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  const failed = report.checks.filter((item) => !item.pass);
  for (const item of report.checks) console.log((item.pass ? 'ok   ' : 'FAIL ') + item.id + '  ' + item.title + (item.pass ? '' : '  [' + item.detail + ']'));
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}).catch((error) => {
  console.error(error);
  try { fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2)); } catch (e) {}
  process.exit(EXIT_INFRA);
});
