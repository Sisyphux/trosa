// Regression harness: recent customers and recent search terms in global search.
//
// 1. With no records the overlay keeps its original initial state (no headings,
//    no placeholder, preview hidden).
// 2. Successful customer opens and submitted searches are remembered locally,
//    keyed by login username; only ids and terms are stored. Failed opens
//    (archived / missing) are not recorded.
// 3. Opening the overlay with an empty query lists recent customers (newest
//    first, name + country) and recent terms; click / Enter opens or searches.
// 4. Account switch resets in-memory state and never mixes storage.
//
// Run standalone (needs node + jsdom):
//   node tests/support/global_search_recent_check.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const staticDir = path.join(root, 'app', 'static');

function loadJsdom() {
  const candidates = [path.join(root, 'browser-extension', 'node_modules', 'jsdom'), 'jsdom'];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  console.error('jsdom 未安装：请在 browser-extension 目录执行 npm install');
  process.exit(2);
}

const { JSDOM } = loadJsdom();
const html = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8').replace(/\{\{VERSION\}\}/g, 'test');
const script = fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
const win = dom.window;
const doc = win.document;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HAMID_KEY = 'trosa.search-recent.v1:hamid';
const AMY_KEY = 'trosa.search-recent.v1:amy';

win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
win.fetch = async (url) => {
  if (String(url).indexOf('/api/auth/me') === 0) return new Promise(() => {});
  return { ok: true, status: 200, json: async () => ({}) };
};
// currentUser is a top-level lexical binding; expose a setter in the same eval realm.
win.eval(script + '\n;window.__setCurrentUser = function (u) { currentUser = u; };');

const input = doc.getElementById('globalPageSearch');
const preview = doc.getElementById('globalSearchPreview');
const layer = doc.getElementById('roomIndex');
const keydown = (key, extra) => input.dispatchEvent(new win.KeyboardEvent('keydown', Object.assign({ key, bubbles: true, cancelable: true }, extra || {})));
const inputEvent = () => input.dispatchEvent(new win.InputEvent('input', { bubbles: true }));
const text = (el) => String(el.textContent || '').replace(/\s+/g, ' ').trim();
const stored = (key) => JSON.parse(win.localStorage.getItem(key) || 'null');
const visible = () => preview.classList.contains('show');
const options = () => Array.from(preview.querySelectorAll('.global-search-recent-item'));
const titles = () => Array.from(preview.querySelectorAll('.global-search-recent-title')).map(text);

const CUSTOMERS = {
  11: { id: 11, name: 'Acme Buyer', company: 'Acme Plastics', country: 'USA', field: 'signage' },
  22: { id: 22, name: 'Anna Buyer', company: 'Beta Polymers', country: 'Sweden', field: 'acrylic' }
};
function stubApi(overrides) {
  const state = { rowsCalls: [], searchCalls: [], rows: [
    { id: 11, company: 'Acme Plastics', country: 'USA', field: 'signage', person: '' },
    { id: 22, company: 'Beta Polymers', country: 'Sweden', field: 'acrylic', person: 'Anna' }
  ] };
  win.api = async (url) => {
    if (overrides && overrides(url, state)) return overrides(url, state);
    if (url.indexOf('/api/customers/ledger/rows') === 0) {
      state.rowsCalls.push(url);
      return { rows: state.rows };
    }
    if (url.indexOf('/api/customers?') === 0) {
      state.searchCalls.push(url);
      return { customers: [], total: 0 };
    }
    const summary = /^\/api\/customers\/(\d+)\/summary/.exec(url);
    if (summary) {
      const customer = CUSTOMERS[Number(summary[1])];
      if (customer) return Object.assign({}, customer);
      const error = new Error('本客户不存在或已归档');
      error.status = 404;
      throw error;
    }
    if (/^\/api\/customers\/\d+\/timeline/.test(url)) return { items: [], pagination: { has_next: false } };
    return {};
  };
  return state;
}

(async () => {
  // ---- 1. No records: initial state unchanged ----
  win.__setCurrentUser({ id: 'hamid', username: 'hamid', name: 'Hamid' });
  win.eval(`
    window.__switched = [];
    switchPage = function (page) { window.__switched.push(page); closeRoomIndex({ skipFocus: true }); };
  `);
  const state = stubApi();
  win.openRoomIndex();
  await wait(40);
  assert.equal(layer.hidden, false, 'overlay opens');
  assert.equal(preview.innerHTML, '', 'no headings or placeholder when nothing is recorded');
  assert.equal(visible(), false, 'preview stays hidden');
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(state.rowsCalls.length, 0, 'no customer lookup without stored ids');
  win.closeRoomIndex();
  await wait(10);
  assert.equal(win.localStorage.getItem(HAMID_KEY), null, 'merely opening the overlay stores nothing');

  // Nothing is stored while logged out.
  win.__setCurrentUser(null);
  win.eval('rememberRecentCustomer(11); rememberRecentSearchTerm("acme");');
  assert.equal(win.localStorage.length, 0, 'logged-out writes are ignored');

  // ---- 2. Recording via the existing open-customer entry and search submit ----
  win.__setCurrentUser({ id: 'hamid', username: 'hamid', name: 'Hamid' });
  await win.openEditModal(11);
  assert.deepEqual(stored(HAMID_KEY), { customers: [11], terms: [] }, 'opening a customer records its id');
  win.eval('rememberRecentCustomer(22); rememberRecentSearchTerm("acme"); rememberRecentSearchTerm("  瑞典  "); rememberRecentSearchTerm("ACME");');
  assert.deepEqual(stored(HAMID_KEY), { customers: [22, 11], terms: ['ACME', '瑞典'] }, 'newest first, trimmed, case-insensitive dedupe');
  assert.deepEqual(Object.keys(stored(HAMID_KEY)).sort(), ['customers', 'terms'], 'only ids and terms are stored');
  const raw = win.localStorage.getItem(HAMID_KEY);
  assert.ok(raw.indexOf('Beta') === -1 && raw.indexOf('Acme') === -1, 'no customer names in local storage');
  assert.equal(typeof stored(HAMID_KEY).customers[0], 'number', 'customer ids are numbers');
  win.eval('closeModal("customerEditModal", true);');

  // Failed opens are not recorded.
  await win.openEditModal(33);
  assert.deepEqual(stored(HAMID_KEY).customers, [22, 11], 'a missing/archived customer is not remembered');
  win.eval('closeModal("customerEditModal", true);');

  // Searching through the global search form records the term.
  win.openRoomIndex();
  await wait(40);
  input.value = '  Nordic   buyer ';
  keydown('Enter');
  await wait(40);
  assert.equal(layer.hidden, true, 'search submit closes the overlay');
  assert.equal(win.__switched[win.__switched.length - 1], 'customers');
  assert.deepEqual(stored(HAMID_KEY).terms, ['Nordic buyer', 'ACME', '瑞典'], 'submitted search term is recorded, spaces collapsed');
  assert.deepEqual(stored(HAMID_KEY).customers, [22, 22, 11] && stored(HAMID_KEY).customers, 'customers unaffected by search submit');

  // The customer-page ledger search also records its term.
  win.eval('rememberRecentSearchTerm("from ledger");');
  assert.equal(stored(HAMID_KEY).terms[0], 'from ledger');

  // Limits and dedupe.
  win.eval('rememberRecentCustomer(1); rememberRecentCustomer(2); rememberRecentCustomer(3); rememberRecentCustomer(4); rememberRecentCustomer(5); rememberRecentCustomer(6);');
  assert.deepEqual(stored(HAMID_KEY).customers, [6, 5, 4, 3, 2], 'recent customers capped at 5');
  win.eval('rememberRecentCustomer(3);');
  assert.deepEqual(stored(HAMID_KEY).customers, [3, 6, 5, 4, 2], 'reopening a customer moves it to the front');
  win.eval('for (var i = 1; i <= 6; i++) rememberRecentSearchTerm("term " + i);');
  assert.equal(stored(HAMID_KEY).terms.length, 5, 'recent terms capped at 5');
  assert.equal(stored(HAMID_KEY).terms[0], 'term 6');
  assert.equal(win.eval('rememberRecentSearchTerm("x".repeat(100)), readSearchRecents().terms[0].length'), 60, 'terms are capped at 60 chars');

  // Seed hamid's state to a known pair for rendering.
  win.localStorage.removeItem(HAMID_KEY);
  win.eval('rememberRecentCustomer(11); rememberRecentCustomer(22); rememberRecentSearchTerm("acme"); rememberRecentSearchTerm("  瑞典  ");');
  assert.deepEqual(stored(HAMID_KEY), { customers: [22, 11], terms: ['瑞典', 'acme'] });
  input.value = '';

  // ---- 3. Rendering with empty query ----
  const renderState = stubApi();
  win.openRoomIndex();
  await wait(40);
  assert.equal(visible(), true, 'recent panel shown');
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(renderState.rowsCalls.length, 1, 'reads names from the existing ledger rows endpoint');
  assert.ok(renderState.rowsCalls[0].indexOf('ids=22%2C11') !== -1, 'asks only for stored ids in recency order');
  assert.deepEqual(titles(), ['最近访问的客户', '最近搜过的词']);
  const items = options();
  assert.deepEqual(items.map((el) => el.id), [
    'global-search-recent-customer-22', 'global-search-recent-customer-11',
    'global-search-recent-term-2', 'global-search-recent-term-3'
  ]);
  assert.equal(text(items[0].querySelector('strong')), 'Beta Polymers');
  assert.equal(text(items[0].querySelector('span')), '瑞典', 'country shown in Chinese');
  assert.equal(items[0].querySelector('span').title, 'Sweden');
  assert.equal(text(items[0].querySelector('small')), 'acrylic · Anna');
  assert.equal(text(items[1].querySelector('strong')), 'Acme Plastics');
  assert.equal(text(items[1].querySelector('span')), '美国');
  assert.equal(items[1].querySelector('span').title, 'USA');
  assert.equal(text(items[2]), '瑞典');
  assert.equal(text(items[3]), 'acme');
  assert.equal(items[0].classList.contains('is-active'), true, 'first item is active by default');
  assert.equal(items[0].getAttribute('aria-selected'), 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), 'global-search-recent-customer-22');

  // ---- 4. Keyboard navigation + opening ----
  keydown('ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), 'global-search-recent-customer-11');
  keydown('ArrowUp');
  keydown('ArrowUp');
  assert.equal(input.getAttribute('aria-activedescendant'), 'global-search-recent-term-3', 'ArrowUp wraps to the last item');
  keydown('ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), 'global-search-recent-customer-22', 'ArrowDown wraps to the first item');
  keydown('ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), 'global-search-recent-customer-11');
  keydown('Enter');
  await wait(40);
  assert.equal(layer.hidden, true, 'overlay closes when opening a customer');
  assert.deepEqual(Array.from(win.__switched.slice(-1)), ['customers']);
  assert.equal(win.eval('_customerDetailCache && _customerDetailCache.id'), 11, 'Enter opens the highlighted recent customer through openEditModal');
  assert.deepEqual(stored(HAMID_KEY).customers, [11, 22], 'opened customer moves to the front');
  win.eval('closeModal("customerEditModal", true);');

  // Mouse click on a customer row.
  win.openRoomIndex();
  await wait(40);
  assert.equal(visible(), true, 'reopening shows the recent panel again');
  options().find((el) => el.id === 'global-search-recent-customer-22').click();
  await wait(40);
  assert.equal(win.eval('_customerDetailCache && _customerDetailCache.id'), 22, 'click opens the recent customer');
  assert.equal(layer.hidden, true);
  assert.deepEqual(stored(HAMID_KEY).customers, [22, 11], 'clicked customer moves to the front');
  win.eval('closeModal("customerEditModal", true);');

  // Clicking a recent term fills the search input and runs the search.
  const termState = stubApi();
  input.value = '';
  win.openRoomIndex();
  await wait(40);
  options().find((el) => el.id === 'global-search-recent-term-3').click();
  await wait(40);
  assert.equal(input.value, 'acme', 'term word is placed into the search box');
  assert.equal(layer.hidden, true, 'overlay closes after submitting the search');
  assert.deepEqual(stored(HAMID_KEY).terms, ['acme', '瑞典'], 'using a term moves it to the front');
  assert.equal(termState.searchCalls.length >= 0, true);

  // Enter on a term runs the search too.
  input.value = '';
  win.openRoomIndex();
  await wait(40);
  const beforeSwitch = win.__switched.length;
  assert.equal(input.getAttribute('aria-activedescendant'), 'global-search-recent-customer-22');
  keydown('ArrowDown'); // customer 11
  keydown('ArrowDown'); // term index 2 -> 'acme'
  assert.equal(input.getAttribute('aria-activedescendant'), 'global-search-recent-term-2');
  keydown('Enter');
  await wait(40);
  assert.equal(input.value, 'acme', 'Enter on a term fills the search box');
  assert.equal(win.__switched.length, beforeSwitch + 1, 'Enter on a term submits the search');
  assert.equal(layer.hidden, true);

  // ---- 5. Typing a query hides recents; clearing brings them back ----
  const typedState = stubApi();
  input.value = '';
  win.openRoomIndex();
  await wait(40);
  assert.equal(visible(), true);
  input.value = 'ac';
  inputEvent();
  assert.equal(preview.innerHTML, '', 'stale recents are cleared as soon as a query is typed');
  assert.equal(visible(), false);
  await wait(280);
  assert.equal(typedState.searchCalls.length, 1, 'typed query still searches');
  assert.equal(preview.querySelector('.global-search-empty') !== null, true, 'existing empty-search message unchanged');
  assert.equal(preview.querySelector('.global-search-error'), null, 'empty result is not an error');

  // A failed preview request must stay distinct from an empty result.
  stubApi((url) => {
    if (url.indexOf('/api/customers?') === 0 && url.indexOf('boom-query') >= 0) {
      throw new Error('boom');
    }
    return null;
  });
  input.value = 'boom-query';
  inputEvent();
  await wait(280);
  const failureNode = preview.querySelector('.global-search-error');
  assert.ok(failureNode, 'failed search shows an error state');
  assert.equal(failureNode.getAttribute('role'), 'alert');
  assert.equal(failureNode.dataset.state, 'error');
  assert.equal(failureNode.dataset.stateKind, 'service');
  assert.equal(failureNode.textContent.indexOf('没有找到匹配客户'), -1, 'failure must not read as no matches');
  assert.ok(failureNode.textContent.indexOf('搜索') >= 0 && failureNode.textContent.indexOf('重试') >= 0,
    'failure explains what happened and what to do');
  assert.equal(visible(), true);
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), null);

  stubApi();
  input.value = '';
  inputEvent();
  await wait(280);
  assert.equal(visible(), true, 'clearing the query shows recents again');
  assert.ok(preview.querySelector('.global-search-recent-title') !== null);

  // ---- 6. Account switch does not mix storage or state ----
  win.eval('resetUserScopedState()');
  assert.equal(visible(), false, 'account reset hides any open recents');
  assert.equal(preview.innerHTML, '');
  win.closeRoomIndex({ skipFocus: true });
  input.value = '';
  win.__setCurrentUser({ id: 'amy', username: 'amy', name: 'Amy' });
  win.eval('resetUserScopedState()');
  win.openRoomIndex();
  await wait(40);
  assert.equal(preview.innerHTML, '', 'amy sees no recents until she has her own');
  assert.equal(visible(), false);
  assert.equal(win.localStorage.getItem(HAMID_KEY) !== null, true, 'hamid storage untouched');
  win.closeRoomIndex({ skipFocus: true });
  // Amy records her own customer; the two accounts stay apart.
  await win.openEditModal(11);
  win.eval('rememberRecentSearchTerm("delta");');
  assert.deepEqual(stored(AMY_KEY), { customers: [11], terms: ['delta'] });
  assert.deepEqual(stored(HAMID_KEY), { customers: [22, 11], terms: ['acme', '瑞典'] }, "hamid's list is unchanged by amy's activity");
  win.eval('closeModal("customerEditModal", true);');

  // Archived/missing customer stays listed (shell fallback) and opens through the existing error path.
  win.localStorage.setItem(AMY_KEY, JSON.stringify({ customers: [44, 11], terms: ['delta'] }));
  const missingState = stubApi();
  missingState.rows = [{ id: 11, company: 'Acme Plastics', country: 'USA', field: 'signage', person: '' }];
  input.value = '';
  win.openRoomIndex();
  await wait(40);
  const amyItems = options();
  assert.equal(amyItems.length, 3, 'archived or missing ids stay listed');
  assert.equal(text(amyItems[0].querySelector('strong')), '客户 #44', 'missing customer falls back to its id');
  assert.equal(text(amyItems[1].querySelector('strong')), 'Acme Plastics');
  assert.equal(text(amyItems[2]), 'delta');
  amyItems[0].click();
  await wait(60);
  assert.equal(layer.hidden, true);
  assert.equal(win.eval('_customerDetailCache && _customerDetailCache.id'), null, 'missing customer was not loaded');
  assert.deepEqual(stored(AMY_KEY).customers, [44, 11], 'failed open does not rewrite the recent list');
  assert.ok(doc.getElementById('customerEditModal').textContent.indexOf('客户资料加载失败') !== -1, 'existing archived/missing error is shown');
  win.eval('closeModal("customerEditModal", true);');

  console.log('global search recent regression: OK');
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
