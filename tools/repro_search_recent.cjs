#!/usr/bin/env node
'use strict';

/*
 * Real-browser acceptance for recent customers and recent search terms in the
 * global search overlay.
 *
 * Checks:
 *   1. With no local records the overlay keeps its original initial state
 *      (no headings, no placeholder, preview hidden).
 *   2. Opening customers from the customer list records them; reopening the
 *      overlay shows "最近访问的客户" sorted by most recent visit with company
 *      name and country, capped at 5; clicking / Enter opens the customer.
 *   3. Submitting searches records the terms; reopening shows "最近搜过的词";
 *      clicking / Enter runs the search; typing a query hides recents.
 *   4. An archived customer stays listed and clicking it goes through the
 *      existing open logic (error shown, not remembered again).
 *   5. Switching to another account in the same browser (logout, sign in as
 *      amy) shows amy's own empty state; hamid's records never appear for amy,
 *      and hamid's list is intact when he returns.
 *
 * Usage:
 *   node tools/repro_search_recent.cjs --url http://127.0.0.1:18192 --label after --out docs/repro/search-recent/after
 *
 * Exit codes: 0 pass, 20 failed expectation, 21 infrastructure.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18192', label: 'run', out: '' };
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

async function signInFromChooser(page, user) {
  await page.waitForSelector(`#loginUsers [data-user-id="${user}"]`, { state: 'visible', timeout: 8000 });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.click(`#loginUsers [data-user-id="${user}"]`, { timeout: 5000 }).catch(() => {});
    const done = await page.waitForFunction(() => {
      const overlay = document.getElementById('loginOverlay');
      const app = document.getElementById('appLayout');
      return overlay && getComputedStyle(overlay).display === 'none'
        && app && getComputedStyle(app).display !== 'none';
    }, null, { timeout: 6000 }).then(() => true, () => false);
    if (done) break;
    await page.waitForTimeout(400);
  }
  await settle(page);
}

async function dismissWhatsNew(page) {
  // /api/whats-new is fetched after the app shell appears; give the modal a
  // moment to show up before deciding there is nothing to dismiss.
  const appeared = await page.waitForSelector('#whatsNewModal.show', { state: 'visible', timeout: 1800 })
    .then(() => true, () => false);
  if (!appeared) return;
  await page.click('#whatsNewDismissButton').catch(() => {});
  await page.waitForFunction(() => !document.getElementById('whatsNewModal').classList.contains('show'), null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(250);
}

async function createCustomer(page, payload) {
  const result = await page.evaluate(async (body) => {
    const res = await fetch('/api/customers', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch (error) {}
    return { status: res.status, body: data };
  }, payload);
  if (result.status !== 201 || !result.body || !result.body.id) {
    throw new Error(`create customer failed: ${result.status} ${JSON.stringify(result.body || {})}`);
  }
  return Number(result.body.id);
}

async function openIndex(page) {
  const open = await page.evaluate(() => !document.getElementById('roomIndex').hidden);
  if (open) return;
  await page.click('#roomBrand');
  await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
  await settle(page);
}

async function closeIndex(page) {
  const open = await page.evaluate(() => !document.getElementById('roomIndex').hidden);
  if (!open) return;
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('roomIndex').hidden, null, { timeout: 5000 });
  await settle(page);
}

async function recentsView(page) {
  return page.evaluate(() => {
    const preview = document.getElementById('globalSearchPreview');
    const input = document.getElementById('globalPageSearch');
    const titles = Array.from(preview.querySelectorAll('.global-search-recent-title')).map((el) => el.textContent.trim());
    const items = Array.from(preview.querySelectorAll('.global-search-recent-item')).map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        id: el.id,
        kind: el.classList.contains('global-search-recent-term') ? 'term' : 'customer',
        company: (el.querySelector('strong') || {}).textContent || '',
        meta: (el.querySelector('span') || {}).textContent || '',
        detail: (el.querySelector('small') || {}).textContent || '',
        text: el.textContent.replace(/\s+/g, ' ').trim(),
        active: el.classList.contains('is-active'),
        height: Math.round(rect.height),
        width: Math.round(rect.width),
      };
    });
    const previewRect = preview.getBoundingClientRect();
    return {
      titles,
      items,
      shown: preview.classList.contains('show'),
      html: preview.innerHTML.length,
      expanded: input.getAttribute('aria-expanded'),
      activeDescendant: input.getAttribute('aria-activedescendant') || '',
      inputValue: input.value,
      previewHeight: Math.round(previewRect.height),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
}

async function openCustomerFromList(page, customer) {
  // The ledger list is virtualized; keep it in search scope for this customer
  // name and open the first row with its "打开" control.
  await page.evaluate((query) => {
    const input = document.getElementById('ledgerSearch');
    if (input) {
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }, customer.name);
  await page.waitForFunction((name) => {
    const row = Array.from(document.querySelectorAll('#ledgerHost .ld-ent .ld-co'))
      .find((el) => el.textContent.trim() === name);
    return !!row;
  }, customer.company, { timeout: 10000 }).catch(() => {});
  await settle(page);
  const opened = await page.evaluate((name) => {
    const nodes = Array.from(document.querySelectorAll('#ledgerHost .ld-ent'));
    const node = nodes.find((el) => {
      const co = el.querySelector('.ld-co');
      return co && co.textContent.trim() === name;
    });
    if (!node) return { ok: false, reason: 'row not rendered' };
    const button = node.querySelector('[data-ld-open]');
    if (!button) return { ok: false, reason: 'open button missing' };
    button.click();
    return { ok: true, id: Number(node.dataset.id) };
  }, customer.company);
  if (!opened.ok) throw new Error(`ledger row not found for ${customer.company}: ${opened.reason}`);
  await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
  await page.waitForFunction(() => {
    const modal = document.getElementById('customerEditModal');
    return modal && !modal.classList.contains('is-loading') && modal.classList.contains('show');
  }, null, { timeout: 20000 });
  await settle(page);
  const modalState = await page.evaluate(() => ({
    id: Number(document.getElementById('editCustomerId').value),
    title: document.getElementById('customerEditTitle').textContent.trim(),
  }));
  return { id: opened.id, modalState };
}

async function closeCustomer(page) {
  await page.evaluate(() => closeModal('customerEditModal', true));
  await page.waitForFunction(() => !document.getElementById('customerEditModal').classList.contains('show'), null, { timeout: 5000 });
  await page.waitForTimeout(250);
}

async function clearLedgerSearch(page) {
  await page.evaluate(() => {
    const input = document.getElementById('ledgerSearch');
    if (input) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await page.waitForTimeout(350);
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
  page.on('console', (message) => {
    if (message.type() === 'error') report.consoleErrors.push(message.text().slice(0, 240));
  });
  const shot = async (name, target) => {
    await settle(target || page);
    await (target || page).screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail: String(detail == null ? '' : detail) });
  };

  try {
    const tag = Date.now().toString(36);
    const customers = {
      alpha: { name: `Alpha Buyer ${tag}`, company: `Alpha Acrylic ${tag}`, country: 'Sweden', field: 'acrylic sheet' },
      beta: { name: `Beta Buyer ${tag}`, company: `Beta Signage ${tag}`, country: 'United States', field: 'signage' },
      gamma: { name: `Gamma Buyer ${tag}`, company: `Gamma Display ${tag}`, country: 'Germany', field: 'displays' },
      gone: { name: `Gone Buyer ${tag}`, company: `Gone Plastics ${tag}`, country: 'Poland', field: 'machining' },
      epsilon: { name: `Epsilon Buyer ${tag}`, company: `Epsilon Studio ${tag}`, country: 'France', field: 'catalog' }
    };
    const ids = {};

    // Sign in through the real account chooser on a fresh browser context.
    await page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1200);
    const overlayShown = await page.evaluate(() => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none');
    if (!overlayShown) {
      await openIndex(page);
      await page.click('#roomIndex .room-index-more #accountButton');
      await page.waitForFunction(() => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none', null, { timeout: 8000 });
    }
    await signInFromChooser(page, 'hamid');
    await dismissWhatsNew(page);
    // Start from a clean browser storage for this test account.
    await page.evaluate(() => {
      Object.keys(localStorage).filter((key) => key.indexOf('trosa.search-recent.') === 0).forEach((key) => localStorage.removeItem(key));
    });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => {
      const overlay = document.getElementById('loginOverlay');
      const app = document.getElementById('appLayout');
      return overlay && getComputedStyle(overlay).display === 'none'
        && app && getComputedStyle(app).display !== 'none';
    }, null, { timeout: 15000 });
    await dismissWhatsNew(page);
    await settle(page);

    ids.alpha = await createCustomer(page, customers.alpha);
    ids.beta = await createCustomer(page, customers.beta);
    ids.gamma = await createCustomer(page, customers.gamma);
    ids.gone = await createCustomer(page, customers.gone);
    ids.epsilon = await createCustomer(page, customers.epsilon);
    report.measurements.created = { tag, ids };

    // ---- 1. No records: overlay initial state unchanged ----
    await openIndex(page);
    await page.waitForTimeout(500);
    const empty = await recentsView(page);
    const indexState = await page.evaluate(() => {
      const layer = document.getElementById('roomIndex');
      const input = document.getElementById('globalPageSearch');
      return {
        open: !layer.hidden,
        focused: document.activeElement === input,
        previewClass: document.getElementById('globalSearchPreview').className,
      };
    });
    check('empty-initial-state', '没有记录时全局搜索保持原来的初始状态（无空标题、无占位行、预览隐藏）',
      indexState.open && indexState.focused && empty.html === 0 && !empty.shown && empty.expanded === 'false',
      JSON.stringify({ ...empty, ...indexState }));
    await shot('01-empty-initial-state.png');
    await closeIndex(page);
    await clearLedgerSearch(page);

    // ---- 2. View customers through the existing customer detail entry ----
    await openIndex(page);
    await page.click('#roomIndex [data-nav-page="customers"]');
    await page.waitForSelector('#page-customers.active', { timeout: 10000 });
    await settle(page);
    const viewOrder = ['alpha', 'beta', 'gamma', 'gone', 'epsilon'];
    const openResults = {};
    for (const key of viewOrder) {
      const opened = await openCustomerFromList(page, customers[key]);
      openResults[key] = opened.modalState.id === ids[key];
      if (key === 'alpha') await shot('02-customer-alpha-open.png');
      await closeCustomer(page);
      await clearLedgerSearch(page);
    }
    check('open-viewed-customers', '从客户列表依次打开五位客户详情',
      viewOrder.every((key) => openResults[key]),
      JSON.stringify({ ids, openResults }));

    const storedAfterViews = await page.evaluate(() => localStorage.getItem('trosa.search-recent.v1:hamid'));
    report.measurements.storedAfterViews = storedAfterViews;
    let parsed = null;
    try { parsed = JSON.parse(storedAfterViews || 'null'); } catch (error) {}
    const expectedViewed = [ids.epsilon, ids.gone, ids.gamma, ids.beta, ids.alpha];
    check('records-viewed-customers', '打开过的客户按最近顺序记录，最多 5 位，且本地只存客户编号',
      !!parsed && Array.isArray(parsed.customers) && parsed.customers.join(',') === expectedViewed.join(',')
      && Object.keys(parsed).sort().join(',') === 'customers,terms' && storedAfterViews.indexOf(tag) === -1,
      storedAfterViews);

    // ---- 3. Reopen the overlay with no input: recents list sorted newest first ----
    await page.evaluate(() => window.scrollTo(0, 0));
    await settle(page);
    await openIndex(page);
    await page.waitForFunction(() => {
      const preview = document.getElementById('globalSearchPreview');
      return preview && preview.classList.contains('show')
        && preview.querySelectorAll('.global-search-recent-item').length === 5;
    }, null, { timeout: 10000 });
    await settle(page);
    const view = await recentsView(page);
    report.measurements.recentsView = view;
    const customerItems = view.items.filter((item) => item.kind === 'customer');
    check('recents-customers-list', '空输入时列出最近访问的客户：按最近访问排序，显示公司名和国家',
      view.shown && view.titles[0] === '最近访问的客户'
      && customerItems.length === 5
      && customerItems.map((item) => item.id.replace('global-search-recent-customer-', '')).join(',') === expectedViewed.join(',')
      && customerItems[0].company === customers.epsilon.company && customerItems[0].meta === '法国'
      && customerItems[1].company === customers.gone.company && customerItems[1].meta === '波兰'
      && customerItems[2].company === customers.gamma.company && customerItems[2].meta === '德国'
      && customerItems[3].company === customers.beta.company && customerItems[3].meta === '美国'
      && customerItems[4].company === customers.alpha.company && customerItems[4].meta === '瑞典',
      JSON.stringify({ titles: view.titles, customers: customerItems }));
    check('recents-target-size', '最近记录的每一行是可点击按钮，高度不小于 36px，不溢出视口',
      view.items.every((item) => item.height >= 36 && item.width > 200) && !view.overflow,
      JSON.stringify({ heights: view.items.map((item) => item.height), overflow: view.overflow }));
    await shot('03-recents-after-views.png');

    // Enter on the first (most recent) item opens it.
    await page.keyboard.press('Enter');
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => {
      const modal = document.getElementById('customerEditModal');
      return modal && !modal.classList.contains('is-loading');
    }, null, { timeout: 20000 });
    await settle(page);
    const enterOpened = await page.evaluate(() => ({
      id: Number(document.getElementById('editCustomerId').value),
      indexHidden: document.getElementById('roomIndex').hidden,
      path: decodeURIComponent(location.pathname),
    }));
    check('recents-enter-opens', '空输入时按回车直接打开最近访问的客户',
      enterOpened.id === ids.epsilon && enterOpened.indexHidden && enterOpened.path.indexOf('/customers/') === 0,
      JSON.stringify(enterOpened));
    await shot('04-recent-customer-opened.png');
    await closeCustomer(page);

    // Arrow down then Enter opens another customer.
    await page.evaluate(() => { const i = document.getElementById('globalPageSearch'); i.value = ''; });
    await openIndex(page);
    await page.waitForFunction(() => document.getElementById('globalSearchPreview').classList.contains('show'), null, { timeout: 10000 });
    await settle(page);
    const beforeArrow = await recentsView(page);
    await page.keyboard.press('ArrowDown');
    const afterArrow = await recentsView(page);
    await page.keyboard.press('Enter');
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => {
      const modal = document.getElementById('customerEditModal');
      return modal && !modal.classList.contains('is-loading');
    }, null, { timeout: 20000 });
    await settle(page);
    const arrowOpened = await page.evaluate(() => Number(document.getElementById('editCustomerId').value));
    check('recents-arrow-enter', '方向键移动高亮，回车打开第二位最近客户',
      beforeArrow.activeDescendant === `global-search-recent-customer-${ids.epsilon}`
      && afterArrow.activeDescendant === `global-search-recent-customer-${ids.gone}`
      && arrowOpened === ids.gone,
      JSON.stringify({ before: beforeArrow.activeDescendant, after: afterArrow.activeDescendant, opened: arrowOpened }));
    await closeCustomer(page);

    // Mouse click on a recent customer row.
    await page.evaluate(() => { const i = document.getElementById('globalPageSearch'); i.value = ''; });
    await openIndex(page);
    await page.waitForFunction(() => document.getElementById('globalSearchPreview').classList.contains('show'), null, { timeout: 10000 });
    await settle(page);
    await page.click(`#global-search-recent-customer-${ids.alpha}`);
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => {
      const modal = document.getElementById('customerEditModal');
      return modal && !modal.classList.contains('is-loading');
    }, null, { timeout: 20000 });
    await settle(page);
    const clickOpened = await page.evaluate(() => Number(document.getElementById('editCustomerId').value));
    check('recents-click-opens', '点击最近访问的客户正常打开详情', clickOpened === ids.alpha, String(clickOpened));
    await closeCustomer(page);

    // ---- 4. Search terms recorded and shown ----
    // Submitting from the global search overlay records the term and switches to customers.
    await page.evaluate(() => { const i = document.getElementById('globalPageSearch'); i.value = ''; });
    await openIndex(page);
    await page.waitForFunction(() => document.getElementById('globalSearchPreview').classList.contains('show'), null, { timeout: 10000 });
    await settle(page);
    const beforeTyping = await recentsView(page);
    await page.keyboard.type('acrylic');
    await page.waitForTimeout(40);
    const midTyping = await page.evaluate(() => ({
      html: document.getElementById('globalSearchPreview').innerHTML.length,
      shown: document.getElementById('globalSearchPreview').classList.contains('show'),
    }));
    await page.waitForTimeout(500);
    const typedPreview = await page.evaluate(() => ({
      summary: (document.querySelector('#globalSearchPreview .global-search-preview-summary, #globalSearchPreview .global-search-empty') || {}).textContent || '',
      results: document.querySelectorAll('#globalSearchPreview .global-search-result').length,
      recents: document.querySelectorAll('#globalSearchPreview .global-search-recent-title').length,
    }));
    check('typing-hides-recents', '开始输入后最近记录立即隐藏，仍显示原来的搜索结果区域',
      beforeTyping.shown && beforeTyping.titles.length >= 1 && midTyping.html === 0 && !midTyping.shown
      && typedPreview.recents === 0,
      JSON.stringify({ midTyping, typedPreview }));
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('roomIndex').hidden, null, { timeout: 5000 });
    await settle(page);
    const afterGlobalSubmit = await page.evaluate(() => ({
      value: document.getElementById('globalPageSearch').value,
      stored: localStorage.getItem('trosa.search-recent.v1:hamid'),
      customersActive: !!document.querySelector('#page-customers.active'),
    }));
    let submitted = null;
    try { submitted = JSON.parse(afterGlobalSubmit.stored || 'null'); } catch (error) {}
    check('global-submit-records-term', '全局搜索回车提交后记录搜索词并回到客户页',
      afterGlobalSubmit.customersActive && !!submitted && submitted.terms[0] === 'acrylic'
      && submitted.terms.length === 1,
      JSON.stringify(afterGlobalSubmit));
    report.measurements.storedAfterGlobalSubmit = afterGlobalSubmit.stored;

    // Second global submit: newest term goes in front.
    await page.evaluate(() => { document.getElementById('globalPageSearch').value = ''; });
    await openIndex(page);
    await page.keyboard.type('signage');
    await page.waitForTimeout(400);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('roomIndex').hidden, null, { timeout: 5000 });
    await settle(page);

    // The customer list search box records terms on Enter too. A term that matches
    // nothing records the term without opening a customer.
    await clearLedgerSearch(page);
    await page.evaluate(() => {
      const input = document.getElementById('ledgerSearch');
      input.focus();
      input.value = 'zzznomatch';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    const afterLedger = await page.evaluate(() => ({
      stored: localStorage.getItem('trosa.search-recent.v1:hamid'),
      modalShown: document.getElementById('customerEditModal').classList.contains('show'),
    }));
    let ledgerParsed = null;
    try { ledgerParsed = JSON.parse(afterLedger.stored || 'null'); } catch (error) {}
    check('records-search-terms', '客户页搜索框回车搜索后也记录搜索词，不打开无关客户',
      !!ledgerParsed && ledgerParsed.terms.join(',') === 'zzznomatch,signage,acrylic'
      && ledgerParsed.customers.join(',') === [ids.alpha, ids.gone, ids.epsilon, ids.gamma, ids.beta].join(',')
      && !afterLedger.modalShown,
      JSON.stringify(afterLedger));
    report.measurements.storedAfterLedger = afterLedger.stored;
    await clearLedgerSearch(page);

    // Reopen the overlay with an empty box: customer + term groups both shown.
    await page.evaluate(() => { document.getElementById('globalPageSearch').value = ''; });
    await openIndex(page);
    await page.waitForFunction(() => {
      const preview = document.getElementById('globalSearchPreview');
      return preview.classList.contains('show') && preview.querySelectorAll('.global-search-recent-title').length === 2;
    }, null, { timeout: 10000 });
    await settle(page);
    const combined = await recentsView(page);
    report.measurements.combinedView = combined;
    const termItems = combined.items.filter((item) => item.kind === 'term');
    check('recents-terms-list', '空输入时列出最近搜过的词（新词在前，最多 5 个）',
      combined.titles.join(',') === '最近访问的客户,最近搜过的词'
      && termItems.map((item) => item.text).join(',') === 'zzznomatch,signage,acrylic'
      && termItems.length <= 5,
      JSON.stringify({ titles: combined.titles, terms: termItems.map((item) => item.text) }));
    const customerItems2 = combined.items.filter((item) => item.kind === 'customer');
    check('recents-customers-capped', '最近访问的客户最多显示 5 位，最近打开的在最前',
      customerItems2.length === 5
      && customerItems2.map((item) => item.id.replace('global-search-recent-customer-', '')).join(',')
        === [ids.alpha, ids.gone, ids.epsilon, ids.gamma, ids.beta].join(','),
      JSON.stringify(customerItems2.map((item) => item.id)));
    await shot('05-recents-customers-and-terms.png');

    // Click a term: fills the search box and runs the search on the customers page.
    const termToClick = termItems.find((item) => item.text === 'signage');
    await page.click(`#${termToClick.id}`);
    await page.waitForFunction(() => document.getElementById('roomIndex').hidden, null, { timeout: 5000 });
    await settle(page);
    await page.waitForFunction(() => {
      const input = document.getElementById('ledgerSearch');
      const list = document.getElementById('ledgerHost');
      return input && input.value === 'signage' && list && !list.hidden;
    }, null, { timeout: 10000 }).catch(() => {});
    const afterTermClick = await page.evaluate(() => ({
      globalValue: document.getElementById('globalPageSearch').value,
      ledgerValue: document.getElementById('ledgerSearch').value,
      customersActive: !!document.querySelector('#page-customers.active'),
      stored: localStorage.getItem('trosa.search-recent.v1:hamid'),
    }));
    let termParsed = null;
    try { termParsed = JSON.parse(afterTermClick.stored || 'null'); } catch (error) {}
    check('click-term-runs-search', '点击最近搜过的词，填入搜索框并在客户页执行搜索',
      afterTermClick.customersActive && afterTermClick.globalValue === 'signage' && afterTermClick.ledgerValue === 'signage'
      && !!termParsed && termParsed.terms.join(',') === 'signage,zzznomatch,acrylic',
      JSON.stringify(afterTermClick));
    await shot('06-term-search-executed.png');

    // Enter on a term after ArrowDown.
    await clearLedgerSearch(page);
    await page.evaluate(() => { document.getElementById('globalPageSearch').value = ''; });
    await openIndex(page);
    await page.waitForFunction(() => {
      const preview = document.getElementById('globalSearchPreview');
      return preview.classList.contains('show') && preview.querySelectorAll('.global-search-recent-title').length === 2;
    }, null, { timeout: 10000 });
    await settle(page);
    const combo2 = await recentsView(page);
    const firstTermIndex = combo2.items.findIndex((item) => item.kind === 'term');
    for (let i = 0; i < firstTermIndex; i += 1) await page.keyboard.press('ArrowDown');
    const activeBeforeEnter = await recentsView(page);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('roomIndex').hidden, null, { timeout: 5000 });
    await settle(page);
    const afterTermEnter = await page.evaluate(() => ({
      globalValue: document.getElementById('globalPageSearch').value,
      ledgerValue: document.getElementById('ledgerSearch').value,
      customersActive: !!document.querySelector('#page-customers.active'),
    }));
    check('enter-term-runs-search', '方向键选中最近搜过的词后回车，同样执行搜索',
      activeBeforeEnter.activeDescendant === 'global-search-recent-term-' + firstTermIndex
      && afterTermEnter.customersActive && afterTermEnter.globalValue === activeBeforeEnter.items[firstTermIndex].text
      && afterTermEnter.ledgerValue === afterTermEnter.globalValue,
      JSON.stringify({ active: activeBeforeEnter.activeDescendant, afterTermEnter }));
    await clearLedgerSearch(page);

    // ---- 5. Archived customer handled through existing open logic ----
    // Let the existing 15s customer workspace cache expire so the archived row
    // really goes to the server the way it would for a user coming back later.
    await page.waitForTimeout(15500);
    const archiveGone = await page.evaluate(async (id) => {
      const res = await fetch(`/api/customers/${id}`, { method: 'DELETE', credentials: 'same-origin' });
      return res.status;
    }, ids.gone);
    await page.evaluate(() => { document.getElementById('globalPageSearch').value = ''; });
    await openIndex(page);
    await page.waitForFunction(() => document.getElementById('globalSearchPreview').classList.contains('show'), null, { timeout: 10000 });
    await settle(page);
    const beforeArchivedClick = await recentsView(page);
    const archivedItem = beforeArchivedClick.items.find((item) => item.id === `global-search-recent-customer-${ids.gone}`);
    await page.click(`#global-search-recent-customer-${ids.gone}`);
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => {
      const modal = document.getElementById('customerEditModal');
      const title = document.getElementById('customerWorkspaceLoadingTitle');
      return modal && modal.classList.contains('show')
        && title && title.textContent.trim() === '客户资料加载失败';
    }, null, { timeout: 15000 });
    await page.waitForTimeout(250);
    const archivedState = await page.evaluate(() => ({
      indexHidden: document.getElementById('roomIndex').hidden,
      modalShown: document.getElementById('customerEditModal').classList.contains('show'),
      toast: Array.from(document.querySelectorAll('#toastContainer .toast')).map((el) => el.textContent.trim()).join(' | '),
      stateTitle: (document.getElementById('customerWorkspaceLoadingTitle') || {}).textContent || '',
      stored: localStorage.getItem('trosa.search-recent.v1:hamid'),
    }));
    let archivedStored = null;
    try { archivedStored = JSON.parse(archivedState.stored || 'null'); } catch (error) {}
    check('archived-customer-handled', '已归档客户仍留在最近列表，点击后走现有打开逻辑并提示失败，不新增记录',
      archiveGone === 200 && !!archivedItem && archivedState.indexHidden && archivedState.modalShown
      && /失败|不存在|归档/.test(archivedState.toast + archivedState.stateTitle)
      && !!archivedStored
      && archivedStored.customers.join(',') === [ids.alpha, ids.gone, ids.epsilon, ids.gamma, ids.beta].join(','),
      JSON.stringify({ archiveGone, archivedItem, archivedState }));
    await shot('07-archived-customer-click.png');
    await closeCustomer(page);
    await clearLedgerSearch(page);

    // ---- 6. Account isolation: switch account in the same browser ----
    await page.evaluate(() => { document.getElementById('globalPageSearch').value = ''; });
    await openIndex(page);
    await page.click('#roomIndex .room-index-more #accountButton');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none', null, { timeout: 10000 });
    await signInFromChooser(page, 'amy');
    await dismissWhatsNew(page);
    await settle(page);
    const amyIdentity = await page.evaluate(async () => {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
      const data = await res.json();
      return { userId: data.user && (data.user.id || data.user.username), me: data.logged_in };
    });
    await page.evaluate(() => { const i = document.getElementById('globalPageSearch'); i.value = ''; });
    await openIndex(page);
    await page.waitForTimeout(500);
    const amyEmpty = await recentsView(page);
    const amyStorage = await page.evaluate(() => ({
      keys: Object.keys(localStorage).filter((key) => key.indexOf('trosa.search-recent.') === 0),
      amy: localStorage.getItem('trosa.search-recent.v1:amy'),
      hamid: localStorage.getItem('trosa.search-recent.v1:hamid'),
    }));
    check('account-switch-empty', '换账号后（amy）最近记录为空，保持原初始状态，不出现 hamid 的记录',
      amyIdentity.userId === 'amy' && amyEmpty.html === 0 && !amyEmpty.shown
      && amyStorage.keys.join(',') === 'trosa.search-recent.v1:hamid' && amyStorage.amy === null
      && JSON.parse(amyStorage.hamid).customers.length === 5,
      JSON.stringify({ amyIdentity, amyEmpty: { html: amyEmpty.html, shown: amyEmpty.shown }, amyStorage }));
    await shot('08-amy-empty-state.png');
    await closeIndex(page);

    // Amy views a customer and searches: stored under amy's own key.
    const amyOnCustomers = await page.evaluate(() => !!document.querySelector('#page-customers.active'));
    if (!amyOnCustomers) {
      await openIndex(page);
      await page.click('#roomIndex [data-nav-page="customers"]');
      await page.waitForSelector('#page-customers.active', { timeout: 10000 });
      await settle(page);
    }
    const amyCustomer = await openCustomerFromList(page, customers.alpha).catch(() => null);
    if (amyCustomer) await closeCustomer(page);
    await clearLedgerSearch(page);
    await openIndex(page);
    await page.keyboard.type('amyterm');
    await page.waitForTimeout(350);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('roomIndex').hidden, null, { timeout: 5000 });
    await page.waitForTimeout(350);
    const amyAfter = await page.evaluate(() => ({
      amy: localStorage.getItem('trosa.search-recent.v1:amy'),
      hamid: localStorage.getItem('trosa.search-recent.v1:hamid'),
    }));
    let amyParsed = null;
    let hamidParsed = null;
    try { amyParsed = JSON.parse(amyAfter.amy || 'null'); hamidParsed = JSON.parse(amyAfter.hamid || 'null'); } catch (error) {}
    check('account-storage-isolated', 'amy 自己的记录只写进 amy 的存储，hamid 的列表不变',
      !!amyParsed && amyParsed.terms[0] === 'amyterm'
      && (amyCustomer ? amyParsed.customers[0] === ids.alpha : true)
      && !!hamidParsed && hamidParsed.customers.length === 5 && hamidParsed.terms[0] === 'signage',
      JSON.stringify({ amyAfter, amyCustomer }));
    report.measurements.storageAfterSwitch = amyAfter;

    // Sign back in as hamid: his recents are intact.
    await page.evaluate(() => { document.getElementById('globalPageSearch').value = ''; });
    await openIndex(page);
    await page.click('#roomIndex .room-index-more #accountButton');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none', null, { timeout: 10000 });
    await signInFromChooser(page, 'hamid');
    await dismissWhatsNew(page);
    await settle(page);
    await page.evaluate(() => { const i = document.getElementById('globalPageSearch'); i.value = ''; });
    await openIndex(page);
    await page.waitForFunction(() => {
      const preview = document.getElementById('globalSearchPreview');
      return preview.classList.contains('show') && preview.querySelectorAll('.global-search-recent-title').length === 2;
    }, null, { timeout: 10000 });
    await settle(page);
    const hamidBack = await recentsView(page);
    check('account-back-hamid', '切回 hamid 后仍看到自己的最近记录，没有混入 amy 的词',
      hamidBack.titles.join(',') === '最近访问的客户,最近搜过的词'
      && hamidBack.items.every((item) => item.text.indexOf('amyterm') === -1)
      && hamidBack.items.some((item) => item.kind === 'term' && item.text === 'signage')
      && hamidBack.items.filter((item) => item.kind === 'customer').length === 5,
      JSON.stringify(hamidBack.items.map((item) => item.text)));
    await shot('09-hamid-back-recents.png');
    await closeIndex(page);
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
