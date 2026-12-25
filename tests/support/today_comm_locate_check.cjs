// Regression harness: clicking a communication record on Today opens the
// customer workspace on that record, and closing returns to Today's selected
// customer (not the customer list).
//
// Run standalone (needs node + jsdom):
//   node tests/support/today_comm_locate_check.cjs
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

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
win.fetch = async (url) => {
  // 自动会话探测保持挂起：它一旦解析成未登录，会把页面状态清掉。
  if (String(url).indexOf('/api/auth/me') === 0) return new Promise(() => {});
  return { ok: true, status: 200, json: async () => ({}) };
};
win.eval(script + `
;window.__setCurrentUser = function (u) { currentUser = u; };
window.__setCurrentPage = function (p) { currentPage = p; };
window.__switched = [];
switchPage = function (page) { window.__switched.push(page); };
`);
win.__setCurrentUser({ id: 'hamid', username: 'hamid', name: 'Hamid' });

function follow(id, content, date) {
  return {
    type: 'follow', id, follow_date: date, date, content, result: '', next_plan: '',
    activity_type: 'follow_up', direction: 'outbound', is_reported: false, customer_id: 42,
  };
}

const records = [
  follow(4, '最新一条', '2026-12-15'),
  follow(3, '第三条', '2026-12-12'),
  follow(2, '第二条', '2026-12-09'),
  follow(1, '最早一条：确认样品颜色和数量', '2026-12-06'),
];

(async () => {
  // 1. Today entry passes the clicked record key and asks to return to Today.
  win.__setCurrentPage('dashboard');
  const todayHolder = doc.createElement('div');
  todayHolder.innerHTML = win.todayFactRowHtml({
    type: 'follow', id: 1, follow_date: '2026-12-06',
    content: '最早一条：确认样品颜色和数量', activity_type: 'follow_up', direction: 'outbound',
  }, 42);
  doc.body.appendChild(todayHolder);
  const todayRow = todayHolder.querySelector('.room-row');
  assert.equal(todayRow.dataset.commKey, 'follow-1', 'today record row carries its timeline key');
  assert.ok(todayRow.getAttribute('onclick').indexOf('openTodayFactRecord') !== -1);

  // A previously remembered section must not hide the record being located.
  win.sessionStorage.setItem('tradeos.cw-tab:hamid:42', 'editTabBasic');
  const requests = [];
  win.api = async (url) => {
    const text = String(url);
    requests.push(text);
    if (text.indexOf('/api/customers/42/summary') === 0) {
      return {
        id: 42, name: 'Ana', company: 'Acme Plastics', country: 'Spain', timezone: 'Europe/Madrid',
        recent_facts: [], reminders: [], next_task: null,
      };
    }
    if (text.indexOf('/api/customers/42/timeline?page=1&per_page=3') === 0) {
      return { items: records.slice(0, 3), pagination: { page: 1, per_page: 3, total: 4, has_next: true } };
    }
    if (text.indexOf('/api/customers/42/timeline?page=1&per_page=10') === 0) {
      return { items: records, pagination: { page: 1, per_page: 10, total: 4, has_next: false } };
    }
    if (text.indexOf('/api/customers/42/timeline') === 0) {
      return { items: records.slice(0, 3), pagination: { page: 1, per_page: 3, total: 4, has_next: true } };
    }
    return {};
  };

  win.openTodayFactRecord(todayRow, 42);
  await wait(120);

  assert.equal(Array.from(win.__switched).join(','), '', 'opening from Today keeps Today underneath the workspace');
  assert.ok(win.location.pathname.indexOf('/customers/') === 0, 'the workspace still owns the address');
  assert.ok(doc.getElementById('customerEditModal').classList.contains('show'), 'workspace is open');
  assert.equal(doc.querySelector('#customerEditModal .cw-brand').textContent, '返回今天', 'brand says where close goes');
  assert.ok(requests.some((url) => url.indexOf('per_page=10') !== -1),
    'the first timeline page widens until the clicked record is included: ' + requests.join(', '));
  const targetRow = doc.querySelector('#outreachList .cw-row[data-motion-key="follow-1"]');
  assert.ok(targetRow, 'clicked record is rendered in the workspace');
  assert.ok(targetRow.classList.contains('is-lit'), 'clicked record is highlighted');
  assert.equal(doc.getElementById('customerEditModal').dataset.section, 'editTabOutreach',
    'locating a record shows the 最近沟通 section even if another section was remembered');
  assert.equal(doc.activeElement, targetRow, 'focus lands on the located record');

  // 2. Closing returns to Today, not the customer list, and clears the return state.
  win.closeModal('customerEditModal', true);
  assert.equal(win.location.pathname, '/today', 'closing from a Today-opened workspace returns to /today');
  assert.equal(doc.querySelector('#customerEditModal .cw-brand').textContent, '返回客户列表', 'brand resets for the next open');
  assert.equal(win._customerWorkspaceReturn, null, 'return state is cleared with the workspace');
  assert.equal(Array.from(win.__switched).join(','), '', 'closing does not repaint the customer list page');
  await wait(220);

  // 3. Opening the same customer from the customer list still closes back to /customers.
  win.__setCurrentPage('customers');
  await win.openEditModal(42);
  assert.ok(win.location.pathname.indexOf('/customers/') === 0);
  assert.equal(win._customerWorkspaceReturn, null, 'list-opened workspace has no Today return state');
  assert.equal(doc.querySelector('#customerEditModal .cw-brand').textContent, '返回客户列表');
  win.closeModal('customerEditModal', true);
  assert.equal(win.location.pathname, '/customers', 'list-opened workspace keeps its existing return target');
  await wait(220);

  console.log('today communication locate regression: OK');
  process.exit(0);
})().catch((error) => {
  console.error('today communication locate regression: FAIL\n', error);
  process.exit(1);
});
