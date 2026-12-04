/*
 * Real-browser reproduction: "every page has its own address, and nothing
 * reloads the whole app just because a new build was noticed".
 *
 * Three defects are checked, each on a real Chromium (the Playwright build
 * pinned in browser-extension/package-lock.json):
 *   1. after a build is noticed, closing a dialog must not reload the page —
 *      the old shell reloaded to the home page;
 *   2. opening /customers/<id> and refreshing must reopen the same customer —
 *      the old shell had no page addresses at all;
 *   3. opening /inbox or /weekly and refreshing must stay on that page.
 *
 * Every check states what should happen; a failing check is the defect
 * reproducing.  Run it against the pre-fix tree (git archive HEAD) for exit 20,
 * then against the fixed tree for exit 0.  See docs/REAL_BROWSER_REPRO.md.
 *
 * Usage:
 *   node tools/repro_ui_url_routing.cjs --url http://127.0.0.1:18190 --label after \
 *     --out docs/repro/ui-url-routing/after
 *
 * Exit codes: 0 all checks pass, 20 at least one check fails (defect present),
 * 21 infrastructure failure (server unreachable, browser missing).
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

// Page and index changes animate with View Transitions; a frame taken while one
// runs still shows the previous screen, so wait for it to finish.
async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(450);
}

async function openIndex(page) {
  const isOpen = await page.evaluate(() => {
    const index = document.getElementById('roomIndex');
    return !!index && !index.hidden;
  });
  if (isOpen) return;
  await page.click('#roomBrand');
  await page.waitForFunction(() => {
    const index = document.getElementById('roomIndex');
    return !!index && !index.hidden;
  }, null, { timeout: 8000 });
  await settle(page);
}

async function loginOverlayShown(page) {
  return page.evaluate(() => {
    const overlay = document.getElementById('loginOverlay');
    return !!overlay && getComputedStyle(overlay).display !== 'none';
  });
}

async function activePage(page) {
  return page.evaluate(() => (window.currentPage || '') || (document.querySelector('.page-section.active') || {}).id || '');
}

// Dev databases have no PIN: the account chooser lists the members and clicking
// a name signs in.  A fresh internal viewer first lands on the read-only weekly
// board, so the chooser is reached through the navigation index.
async function signIn(page, baseUrl) {
  await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await page.waitForFunction(
    () => !!document.querySelector('#page-dashboard.active, #page-overview.active')
      || (() => {
        const overlay = document.getElementById('loginOverlay');
        return !!overlay && getComputedStyle(overlay).display !== 'none';
      })(),
    null,
    { timeout: 20000 },
  );
  const onWeeklyBoard = await page.evaluate(() => !!document.querySelector('#page-overview.active'));
  if (onWeeklyBoard) {
    await openIndex(page);
    await page.click('#roomIndex #accountButton');
  }
  if (!(await loginOverlayShown(page))) {
    const alreadyIn = await page.evaluate(() => !!document.querySelector('#page-dashboard.active'));
    if (alreadyIn) return;
    await page.waitForFunction(
      () => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none',
      null,
      { timeout: 8000 },
    );
  }
  await page.waitForSelector('#loginUsers [data-user-id="hamid"]', { state: 'visible', timeout: 8000 });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.click('#loginUsers [data-user-id="hamid"]', { timeout: 5000 }).catch(() => {});
    const done = await page.waitForFunction(
      () => getComputedStyle(document.getElementById('loginOverlay')).display === 'none'
        && !!document.querySelector('#page-dashboard.active'),
      null,
      { timeout: 6000 },
    ).then(() => true, () => false);
    if (done) return;
    await page.waitForTimeout(400);
  }
  throw new Error('无法用 hamid 登录开发库');
}

async function createCustomer(page) {
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/customers', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '地址化重现客户',
        company: 'URL Routing Repro Co',
        country: 'US',
      }),
    });
    let body = null;
    try { body = await response.json(); } catch (error) {}
    return { status: response.status, body };
  });
  if (result.status !== 201 || !result.body || !result.body.id) {
    throw new Error(`创建重现客户失败：HTTP ${result.status} ${JSON.stringify(result.body || {})}`);
  }
  return Number(result.body.id);
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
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
    const customerId = await createCustomer(page);

    // ---- 1. A noticed build must not reload the page when a dialog closes ----
    try {
      await openIndex(page);
      await page.click('#roomIndex [data-nav-page="customers"]');
      // The customer list is shown as ledger rows by default; the classic table
      // is only used for archived views.  Open whichever the build renders.
      await page.waitForSelector('#ledgerScroll .ld-open, #customerTableBody .customer-name-button', { timeout: 20000 });
      await settle(page);
      // Simulate a deployed build the open page has not loaded yet.
      await page.route('**/api/version', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ version: 'repro-other-build' }),
      }));
      await page.evaluate(async () => {
        window.__reproMarker = 'alive';
        window._lastVersionCheck = 0;
        await checkVersion();
      });
      const noticed = await page.waitForFunction(() => window._pendingVersionRefresh === true, null, { timeout: 5000 })
        .then(() => true, () => false);
      check('version-mismatch-noticed',
        '版本不一致能被发现（后续检查的前提）',
        noticed,
        noticed ? '已标记待刷新' : 'checkVersion 没有发现版本差异');

      const ledgerRow = await page.$('#ledgerScroll .ld-open');
      if (ledgerRow) await ledgerRow.click();
      else await page.click('#customerTableBody .customer-name-button');
      await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
      await page.waitForFunction(() => {
        const modal = document.getElementById('customerEditModal');
        return modal && !modal.classList.contains('is-loading');
      }, null, { timeout: 15000 });
      await page.click('#customerEditModal .cw-close');
      await page.waitForTimeout(1500);

      const markerAlive = await page.evaluate(() => window.__reproMarker === 'alive');
      const pathAfterClose = await page.evaluate(() => window.location.pathname);
      const noticeShown = await page.evaluate(() => {
        const notice = document.getElementById('versionNotice');
        return !!notice && getComputedStyle(notice).display !== 'none'
          && Number(getComputedStyle(notice).opacity) > 0;
      });
      check('version-mismatch-close-no-reload',
        '发现新版本后关闭弹窗，页面不整页刷新',
        markerAlive,
        markerAlive ? '页面没有重新加载，地址仍是 ' + pathAfterClose : '页面被整页刷新了（旧外壳行为）');
      check('version-mismatch-close-address-stable',
        '关闭客户详情后回到客户列表地址 /customers',
        pathAfterClose === '/customers',
        `关闭后地址：${pathAfterClose || '(空)'}`);
      check('version-mismatch-notice-quiet',
        '有新版本时只显示一条可刷新的轻提示',
        noticeShown,
        noticeShown ? '顶部提示已显示' : '没有看到“有新版本”的提示');
      await shot('01-after-close-version-notice.png');
      await page.unroute('**/api/version');
    } catch (error) {
      check('version-mismatch-scenario',
        '版本不一致后关闭弹窗的场景能完整走完',
        false,
        String(error && error.message ? error.message : error).split('\n')[0].slice(0, 300));
      await shot('99-version-mismatch-failure.png').catch(() => {});
    }

    // ---- 2. A customer workspace address survives a refresh ----
    try {
      const response = await page.goto(`${options.url}/customers/${customerId}`, { waitUntil: 'load' });
      if (!response || response.status() !== 200) {
        throw new Error(`/customers/${customerId} 返回 HTTP ${response ? response.status() : '?'}，没有页面外壳`);
      }
      await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
      const openedBefore = await page.evaluate(() => Number(document.getElementById('editCustomerId').value));
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
      await page.waitForFunction(() => {
        const modal = document.getElementById('customerEditModal');
        return modal && !modal.classList.contains('is-loading');
      }, null, { timeout: 15000 });
      const afterReload = await page.evaluate(() => ({
        path: window.location.pathname,
        id: Number(document.getElementById('editCustomerId').value),
        page: document.querySelector('#page-customers.active') ? 'customers' : '',
      }));
      check('customer-deep-link-survives-refresh',
        '打开 /customers/<id> 再刷新，仍打开同一个客户',
        openedBefore === customerId && afterReload.id === customerId && afterReload.page === 'customers',
        `刷新前客户 #${openedBefore}，刷新后 #${afterReload.id}，页面 ${afterReload.page || '(未激活)'}，地址 ${afterReload.path}`);
      await shot('02-customer-deep-link-after-refresh.png');
    } catch (error) {
      check('customer-deep-link-survives-refresh',
        '打开 /customers/<id> 再刷新，仍打开同一个客户',
        false,
        String(error && error.message ? error.message : error).split('\n')[0].slice(0, 300));
      await shot('99-customer-deep-link-failure.png').catch(() => {});
    }

    // ---- 3. /inbox and /weekly survive a refresh ----
    for (const target of [
      { path: '/inbox', section: 'page-inbox', label: 'Inbox' },
      { path: '/weekly', section: 'page-overview', label: '本周工作' },
    ]) {
      const id = `${target.path === '/inbox' ? 'inbox' : 'weekly'}-deep-link-survives-refresh`;
      try {
        const response = await page.goto(`${options.url}${target.path}`, { waitUntil: 'load' });
        if (!response || response.status() !== 200) {
          throw new Error(`${target.path} 返回 HTTP ${response ? response.status() : '?'}，没有页面外壳`);
        }
        await page.waitForSelector(`#${target.section}.active`, { timeout: 15000 });
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector(`#${target.section}.active`, { timeout: 15000 });
        const state = await page.evaluate(() => ({
          path: window.location.pathname,
          active: (document.querySelector('.page-section.active') || {}).id || '',
          title: document.title,
        }));
        check(id,
          `直接打开 ${target.path} 再刷新，地址和页面都留在${target.label}`,
          state.path === target.path && state.active === target.section,
          `刷新后地址 ${state.path}，激活区块 ${state.active || '(无)'}，标题 ${state.title}`);
        await shot(`03-${target.path === '/inbox' ? 'inbox' : 'weekly'}-after-refresh.png`);
      } catch (error) {
        check(id,
          `直接打开 ${target.path} 再刷新，地址和页面都留在${target.label}`,
          false,
          String(error && error.message ? error.message : error).split('\n')[0].slice(0, 300));
        await shot(`99-${target.path === '/inbox' ? 'inbox' : 'weekly'}-failure.png`).catch(() => {});
      }
    }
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
    label: options.label,
    url: options.url,
    generatedAt: new Date().toISOString(),
    checks: [],
    measurements: {},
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

  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const failed = report.checks.filter((c) => !c.pass);
  for (const c of report.checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.id}  —  ${c.title}\n        ${c.detail}`);
  }
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} 项通过；证据：${path.relative(ROOT, outDir) || outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
