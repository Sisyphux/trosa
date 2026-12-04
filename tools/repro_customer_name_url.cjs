/*
 * Real-browser reproduction: "a customer's address shows the customer, not the
 * number".
 *
 * The address used to be /customers/<id> only.  A customer workspace should
 * settle on /customers/<name>, a link written with that name should open the
 * same customer, and a name that no longer exists should say so and return to
 * the list instead of showing a server error page.
 *
 * Checks:
 *   1. opening /customers/<id> settles the address on the customer's name;
 *   2. opening /customers/<name> directly opens that customer;
 *   3. opening a name that does not exist shows a message and returns to the
 *      list address.
 *
 * Run it against the pre-fix tree (git archive HEAD) for exit 20, then against
 * the fixed tree for exit 0.  See docs/REAL_BROWSER_REPRO.md.
 *
 * Usage:
 *   node tools/repro_customer_name_url.cjs --url http://127.0.0.1:18190 \
 *     --label after --out docs/repro/customer-name-url/after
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

// Page changes animate with View Transitions; a frame taken while one runs
// still shows the previous screen, so wait for it to finish.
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

// A name that is unique to this run, so the name lookup has exactly one match
// even though earlier runs left their own customers behind.  It ends in letters
// (base36 of the clock always starts with "m"), so it never looks like an id.
async function createCustomer(page) {
  const name = `地址化重现客户-${Date.now().toString(36)}`;
  const result = await page.evaluate(async (customerName) => {
    const response = await fetch('/api/customers', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: customerName, company: 'Customer Name URL Repro Co', country: 'US' }),
    });
    let body = null;
    try { body = await response.json(); } catch (error) {}
    return { status: response.status, body };
  }, name);
  if (result.status !== 201 || !result.body || !result.body.id) {
    throw new Error(`创建重现客户失败：HTTP ${result.status} ${JSON.stringify(result.body || {})}`);
  }
  return { id: Number(result.body.id), name };
}

async function openWorkspace(page) {
  await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
  await page.waitForFunction(() => {
    const modal = document.getElementById('customerEditModal');
    return modal && !modal.classList.contains('is-loading');
  }, null, { timeout: 20000 });
  await settle(page);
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
    const customer = await createCustomer(page);
    const namePath = '/customers/' + encodeURIComponent(customer.name);

    // ---- 1. Opening by id settles the address on the name ----
    try {
      const response = await page.goto(`${options.url}/customers/${customer.id}`, { waitUntil: 'load' });
      if (!response || response.status() !== 200) {
        throw new Error(`/customers/${customer.id} 返回 HTTP ${response ? response.status() : '?'}，没有页面外壳`);
      }
      await openWorkspace(page);
      const state = await page.evaluate(() => ({
        path: decodeURIComponent(window.location.pathname),
        id: Number(document.getElementById('editCustomerId').value),
      }));
      check('customer-address-becomes-name',
        '打开 /customers/<id> 后，地址变成客户名',
        state.path === decodeURIComponent(namePath) && state.id === customer.id,
        `地址 ${state.path}，打开的客户 #${state.id}（期望 ${decodeURIComponent(namePath)} / #${customer.id}）`);
      await shot('01-customer-address-is-name.png');

      // The named address is the one that must survive a refresh.
      await page.reload({ waitUntil: 'load' });
      await openWorkspace(page);
      const afterReload = await page.evaluate(() => ({
        path: decodeURIComponent(window.location.pathname),
        id: Number(document.getElementById('editCustomerId').value),
      }));
      check('customer-name-address-survives-refresh',
        '刷新客户名地址，仍打开同一个客户',
        afterReload.path === decodeURIComponent(namePath) && afterReload.id === customer.id,
        `刷新后地址 ${afterReload.path}，客户 #${afterReload.id}`);
      await shot('02-customer-name-after-refresh.png');
    } catch (error) {
      check('customer-address-becomes-name',
        '打开 /customers/<id> 后，地址变成客户名',
        false,
        String(error && error.message ? error.message : error).split('\n')[0].slice(0, 300));
      await shot('99-customer-address-failure.png').catch(() => {});
    }

    // ---- 2. A link written with the name opens that customer ----
    try {
      const response = await page.goto(`${options.url}${namePath}`, { waitUntil: 'load' });
      if (!response || response.status() !== 200) {
        throw new Error(`客户名地址返回 HTTP ${response ? response.status() : '?'}，没有页面外壳`);
      }
      await openWorkspace(page);
      const state = await page.evaluate(() => ({
        path: decodeURIComponent(window.location.pathname),
        id: Number(document.getElementById('editCustomerId').value),
        name: (document.getElementById('editName') || {}).value || '',
      }));
      check('customer-name-link-opens-customer',
        '直接打开 /customers/<客户名>，打开的是这个客户',
        state.id === customer.id && state.name === customer.name,
        `打开客户 #${state.id}「${state.name}」，地址 ${state.path}`);
      await shot('03-customer-name-link.png');
    } catch (error) {
      check('customer-name-link-opens-customer',
        '直接打开 /customers/<客户名>，打开的是这个客户',
        false,
        String(error && error.message ? error.message : error).split('\n')[0].slice(0, 300));
      await shot('99-customer-name-link-failure.png').catch(() => {});
    }

    // ---- 3. A name that no longer exists says so and returns to the list ----
    try {
      const missingPath = '/customers/' + encodeURIComponent('不存在的客户-' + Date.now().toString(36));
      const response = await page.goto(`${options.url}${missingPath}`, { waitUntil: 'load' });
      if (!response || response.status() !== 200) {
        throw new Error(`不存在的客户名返回 HTTP ${response ? response.status() : '?'}，没有页面外壳`);
      }
      const toast = page.locator('#toastContainer .toast').first();
      const toastShown = await toast.waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true, () => false);
      const toastText = toastShown ? (await toast.innerText()).trim() : '';
      const backOnList = await page.waitForFunction(
        () => window.location.pathname === '/customers',
        null,
        { timeout: 15000 },
      ).then(() => true, () => false);
      const modalOpen = await page.evaluate(() => {
        const modal = document.getElementById('customerEditModal');
        return !!modal && modal.classList.contains('show');
      });
      check('missing-customer-name-returns-to-list',
        '打开不存在的客户名，提示后回到客户列表',
        toastShown && toastText.includes('客户不存在或已归档') && backOnList && !modalOpen,
        `提示「${toastText}」，地址 ${backOnList ? '/customers' : '未回到列表'}，客户窗口${modalOpen ? '仍打开' : '已关闭'}`);
      await shot('04-missing-customer-name.png');
    } catch (error) {
      check('missing-customer-name-returns-to-list',
        '打开不存在的客户名，提示后回到客户列表',
        false,
        String(error && error.message ? error.message : error).split('\n')[0].slice(0, 300));
      await shot('99-missing-customer-name-failure.png').catch(() => {});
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
