/*
 * Real-browser reproduction: customer search Enter and failure state.
 *
 * 1. Customer ledger search: once results are already shown for the query, pressing
 *    Enter must open the best match directly without sending the same query again.
 * 2. Search failures must stay distinct from a real empty result: the ledger error
 *    block is not "没有找到", and the global search preview must not say
 *    "没有找到匹配客户" when the preview request fails.
 *
 * Usage (see docs/REAL_BROWSER_REPRO.md):
 *   node tools/repro_customer_search_enter.cjs --url http://127.0.0.1:18196 --label before --out docs/repro/customer-search-enter/before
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
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18196', label: 'run', out: '' };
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

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(350);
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

async function ledgerRows(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('#ledgerHost .ld-ent')).map((row) => ({
    id: Number(row.dataset.id),
    company: (row.querySelector('.ld-co') || {}).textContent || '',
  })));
}

async function closeCustomer(page) {
  await page.evaluate(() => closeModal('customerEditModal', true));
  await page.waitForFunction(() => !document.getElementById('customerEditModal').classList.contains('show'), null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(250);
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const ledgerSearches = [];
  page.on('request', (request) => {
    const url = request.url();
    if (/\/api\/customers\/ledger\?[^#]*search=/.test(url) || /\/api\/customers\/ledger\?/.test(url)) {
      ledgerSearches.push(url);
    }
  });
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
  const shot = async (name) => {
    await settle(page);
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => report.checks.push({ id, title, pass: !!pass, detail });

  try {
    // 1. Seed two distinct customers in the isolated dev database.
    await page.goto(`${options.url}/`, { waitUntil: 'load' });
    const login = await json(page, '/api/auth/login', 'POST', { user: 'hamid' });
    if (login.status !== 200) throw new Error(`login failed: ${login.status}`);
    const mark = String(Date.now()).slice(-6);
    const targetCompany = `阿尔法搜索回车${mark}`;
    const otherCompany = `贝塔搜索回车${mark}`;
    const target = await json(page, '/api/customers', 'POST', { company: targetCompany, name: '目标联系人', country: 'China' });
    if (target.status !== 201) throw new Error(`target create failed: ${target.status} ${JSON.stringify(target.data)}`);
    const other = await json(page, '/api/customers', 'POST', { company: otherCompany, name: '其他联系人', country: 'China' });
    if (other.status !== 201) throw new Error(`other create failed: ${other.status} ${JSON.stringify(other.data)}`);
    report.measurements = { target_id: target.data.id, other_id: other.data.id, targetCompany, otherCompany };

    // 2. Open the customer ledger and search for the target.
    await page.evaluate(() => switchPage('customers'));
    await page.waitForSelector('#page-customers.active', { timeout: 20000 });
    await page.waitForSelector('#ledgerSearch', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#ledgerHost .ld-ent').length > 0, null, { timeout: 15000 }).catch(() => {});
    await settle(page);
    ledgerSearches.length = 0;
    await page.fill('#ledgerSearch', targetCompany);
    await page.waitForFunction((company) => {
      const row = Array.from(document.querySelectorAll('#ledgerHost .ld-ent')).find((node) => {
        const co = node.querySelector('.ld-co');
        return co && co.textContent.trim() === company;
      });
      return !!row;
    }, targetCompany, { timeout: 15000 });
    await page.waitForTimeout(500);
    await settle(page);
    const typedRequests = ledgerSearches.length;
    const rows = await ledgerRows(page);
    report.measurements.rowsAfterSearch = rows;
    check('search-sends-one-query',
      '输入搜索词后只查询一次客户列表',
      typedRequests === 1,
      `查询次数：${typedRequests}；${ledgerSearches.join(' | ')}`);
    await shot('01-ledger-results-shown.png');

    // 3. Press Enter while the results are already displayed: open the top match
    //    without sending the same ledger query again.
    const firstRow = rows[0] || null;
    const beforeEnter = ledgerSearches.length;
    await page.focus('#ledgerSearch');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => {
      const modal = document.getElementById('customerEditModal');
      return modal && !modal.classList.contains('is-loading');
    }, null, { timeout: 20000 });
    await page.waitForTimeout(600);
    const extraRequests = ledgerSearches.length - beforeEnter;
    const opened = await page.evaluate(() => ({
      id: Number(document.getElementById('editCustomerId').value),
      title: (document.getElementById('customerEditTitle') || {}).textContent || '',
    }));
    report.measurements.enter = { beforeEnter, extraRequests, opened, firstRow };
    check('ledger-enter-no-duplicate-request',
      '结果已经显示时按回车，不再重复查询客户列表',
      extraRequests === 0,
      `回车后新增查询：${extraRequests}${extraRequests ? '（' + ledgerSearches.slice(beforeEnter).join(' | ') + '）' : ''}`);
    check('ledger-enter-opens-best-match',
      '按回车打开当前排在最前的客户',
      !!firstRow && opened.id === firstRow.id && opened.id === Number(target.data.id) && opened.title.indexOf(targetCompany) >= 0,
      `打开：${opened.id} ${opened.title}；首位：${firstRow ? firstRow.id + ' ' + firstRow.company : '没有行'}`);
    await shot('02-ledger-enter-opens-customer.png');
    await closeCustomer(page);

    // 4. Pressing Enter before the debounce result arrives still searches once and opens.
    const cleared = ledgerSearches.length;
    await page.fill('#ledgerSearch', '');
    await page.waitForTimeout(700);
    await settle(page);
    ledgerSearches.length = cleared;
    const otherQuery = otherCompany;
    await page.fill('#ledgerSearch', otherQuery);
    await page.focus('#ledgerSearch');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => {
      const modal = document.getElementById('customerEditModal');
      return modal && !modal.classList.contains('is-loading');
    }, null, { timeout: 20000 });
    await page.waitForTimeout(400);
    const quickRequests = ledgerSearches.length - cleared;
    const quickOpened = await page.evaluate(() => Number(document.getElementById('editCustomerId').value));
    check('enter-before-results-searches-and-opens',
      '结果还没返回就按回车，仍会查询并打开匹配客户',
      quickRequests >= 1 && quickOpened === Number(other.data.id),
      `查询次数：${quickRequests}；打开：${quickOpened}`);
    await closeCustomer(page);

    // 5. A real empty result stays the empty state, not an error.
    await page.fill('#ledgerSearch', '');
    await page.waitForTimeout(700);
    await settle(page);
    const noMatch = `不存在的客户${mark}xyz`;
    await page.fill('#ledgerSearch', noMatch);
    await page.waitForFunction(() => {
      const state = document.getElementById('ledgerState');
      return state && state.classList.contains('is-on') && state.dataset.kind === 'none';
    }, null, { timeout: 15000 });
    await settle(page);
    const emptyState = await page.evaluate(() => ({
      kind: document.getElementById('ledgerState').dataset.kind,
      text: document.getElementById('ledgerState').innerText,
    }));
    check('real-empty-result-is-empty',
      '确实搜不到时显示「没有找到」，不是失败状态',
      emptyState.kind === 'none' && emptyState.text.indexOf('没有找到') >= 0 && emptyState.text.indexOf('暂时无法加载') < 0,
      `状态：${emptyState.kind}；文字：${emptyState.text.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
    await shot('03-ledger-real-empty.png');

    // 6. Customer ledger request failure is a failure block, not the empty state.
    await page.route('**/api/customers/ledger?*', (route) => route.fulfill({
      status: 500, contentType: 'application/json', body: '{"error":"人为制造的服务失败"}',
    }));
    await page.fill('#ledgerSearch', `失败查询${mark}`);
    await page.waitForFunction(() => {
      const state = document.getElementById('ledgerState');
      return state && state.classList.contains('is-on') && state.dataset.kind === 'error';
    }, null, { timeout: 15000 });
    await settle(page);
    const ledgerFailure = await page.evaluate(() => ({
      kind: document.getElementById('ledgerState').dataset.kind,
      text: document.getElementById('ledgerState').innerText,
      retry: !!document.querySelector('#ledgerState [data-ld-act="retry"]'),
    }));
    await page.unroute('**/api/customers/ledger?*');
    check('ledger-failure-is-not-empty',
      '客户列表查询失败时显示失败块和重试，不显示成「没有找到」',
      ledgerFailure.kind === 'error' && ledgerFailure.retry
        && ledgerFailure.text.indexOf('暂时无法加载') >= 0
        && ledgerFailure.text.indexOf('没有找到') < 0,
      `状态：${ledgerFailure.kind}；文字：${ledgerFailure.text.replace(/\s+/g, ' ').trim().slice(0, 140)}`);
    await shot('04-ledger-failure.png');

    // 7. Global search preview failure must not look like an empty result.
    await page.evaluate(() => {
      const input = document.getElementById('ledgerSearch');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForTimeout(700);
    await page.evaluate(() => openRoomIndex());
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
    await settle(page);
    await page.route('**/api/customers?*', (route) => route.fulfill({
      status: 500, contentType: 'application/json', body: '{"error":"人为制造的服务失败"}',
    }));
    await page.focus('#globalPageSearch');
    await page.keyboard.type(`全局失败查询${mark}`);
    await page.waitForFunction(() => {
      const preview = document.getElementById('globalSearchPreview');
      return preview && preview.classList.contains('show') && preview.textContent.trim().length > 0;
    }, null, { timeout: 15000 });
    await settle(page);
    const previewFailure = await page.evaluate(() => {
      const preview = document.getElementById('globalSearchPreview');
      const error = preview.querySelector('[data-state="error"], .global-search-error');
      return {
        text: preview.textContent.replace(/\s+/g, ' ').trim(),
        errorShown: !!error,
        errorKind: error ? (error.dataset.stateKind || error.classList.toString()) : '',
        hasNoMatch: preview.textContent.indexOf('没有找到匹配客户') >= 0,
        expanded: document.getElementById('globalPageSearch').getAttribute('aria-expanded'),
      };
    });
    await page.unroute('**/api/customers?*');
    check('global-preview-failure-not-empty',
      '全局搜索预览查询失败时显示失败状态，不显示成「没有找到匹配客户」',
      previewFailure.errorShown && !previewFailure.hasNoMatch && previewFailure.expanded === 'true',
      `失败标记：${previewFailure.errorShown ? previewFailure.errorKind : '没有'}；文字：${previewFailure.text.slice(0, 120)}`);
    await shot('05-global-search-failure.png');

    // 8. A real empty preview result keeps its original wording.
    await page.evaluate(() => {
      const input = document.getElementById('globalPageSearch');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForTimeout(300);
    await page.keyboard.type(`全局无匹配${mark}zzz`);
    await page.waitForFunction(() => {
      const preview = document.getElementById('globalSearchPreview');
      return preview && preview.querySelector('.global-search-empty:not(.global-search-error)')
        && preview.textContent.indexOf('没有找到匹配客户') >= 0;
    }, null, { timeout: 15000 });
    await settle(page);
    const previewEmpty = await page.evaluate(() => {
      const preview = document.getElementById('globalSearchPreview');
      return {
        text: preview.textContent.replace(/\s+/g, ' ').trim(),
        errorShown: !!preview.querySelector('[data-state="error"], .global-search-error'),
      };
    });
    check('global-preview-real-empty-unchanged',
      '全局搜索确实没结果时仍显示原来的「没有找到匹配客户」',
      !previewEmpty.errorShown && previewEmpty.text.indexOf('没有找到匹配客户') >= 0,
      `文字：${previewEmpty.text.slice(0, 120)}`);
    await shot('06-global-search-real-empty.png');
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
    checks: [], measurements: {}, screenshots: [], pageErrors: [],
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
