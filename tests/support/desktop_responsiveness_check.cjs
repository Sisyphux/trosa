const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require(path.join(__dirname, '..', '..', 'browser-extension', 'node_modules', 'jsdom'));

const root = path.resolve(__dirname, '..', '..');
const staticDir = path.join(root, 'app', 'static');
const appHtml = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8').replace(/\{\{VERSION\}\}/g, 'test');
const appScript = require('./app_scripts.cjs').readAppScripts();
const captureHtml = fs.readFileSync(path.join(root, 'desktop', 'quick-capture', 'index.html'), 'utf8');
const captureScript = [...captureHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].pop()[1];
const captureFacts = fs.readFileSync(path.join(root, 'desktop', 'quick-capture', 'facts.js'), 'utf8');
const windows = [];

function makeApp(page = 'dashboard') {
  const dom = new JSDOM(appHtml, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  windows.push(dom);
  const win = dom.window;
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  win.scrollTo = () => {};
  win.fetch = async (url) => {
    if (String(url).indexOf('/api/auth/me') === 0) return new Promise(() => {});
    return { ok: true, status: 200, json: async () => ({}) };
  };
  win.eval(appScript + '\ncurrentUser = { id: 7 }; currentPage = ' + JSON.stringify(page) + ';');
  win.document.getElementById('loginOverlay').style.display = 'none';
  win.document.getElementById('appLayout').style.display = 'flex';
  const activePage = win.document.getElementById('page-' + page);
  if (activePage) activePage.classList.add('active');
  return { dom, win, doc: win.document };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function wait(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function threadBodyDoesNotWaitForCustomerExtras() {
  const { win, doc } = makeApp('dialogue');
  win.dialogueWorkbuddyStatus = { configured: true, linked: true, models: [] };
  win.dialogueWorkbuddyStatusUser = 7;
  const id = '99999999-1111-4111-8111-111111111111';
  const thread = {
    id, subject: 'customer:41', title: 'Northstar', status: 'open', awaiting: 'human', revision: 1,
    context: { customer_id: 41, company: 'Northstar' },
    messages: [{ id: 'm1', role: 'sela', text: '正文先显示出来', attachments: [], refs: [], created_at: new Date().toISOString() }],
  };
  const extras = [];
  win.api = (url) => {
    if (url === '/api/inbox/threads/' + id) return Promise.resolve({ thread });
    if (url.indexOf('/api/inbox/customer-threads/' + id + '/') === 0) {
      const request = deferred();
      extras.push({ url, ...request });
      return request.promise;
    }
    return Promise.resolve({});
  };
  win.dialogueWorkbuddyStatus = { success: true, configured: true, linked: true, models: [] };
  win.dialogueWorkbuddyStatusUser = 7;

  const opening = win.selectDialogueThread(id);
  await wait();
  assert.equal(extras.length, 3, '客户建议、记忆、草稿应并行请求');
  assert.ok(doc.getElementById('dialogueThreadPane').textContent.includes('正文先显示出来'),
    '对话正文应在可选客户资料返回前显示');
  assert.equal(doc.activeElement.id, 'dialogueReplyInput', '正文显示后应立即聚焦回复框');
  extras.forEach((request, index) => request.resolve(index === 0 ? { suggestions: [] } : index === 1 ? { memories: [] } : { drafts: [] }));
  await opening;
  assert.equal(doc.activeElement.id, 'dialogueReplyInput', '附加资料补绘不应移动回复焦点');
}

function makeCapture(readFacts, searchCustomers) {
  const dom = new JSDOM(captureHtml, { url: 'http://localhost/quick-capture', runScripts: 'outside-only', pretendToBeVisual: true });
  windows.push(dom);
  const win = dom.window;
  win.HTMLElement.prototype.scrollIntoView = function () {};
  let seedHandler;
  const closeCalls = [];
  win.trosaCapture = {
    isDesktop: true,
    platform: 'darwin',
    onSeed(handler) { seedHandler = handler; },
    read(id, section) {
      if (section === 'facts') return readFacts(id);
      if (section === 'mail') return Promise.resolve([]);
      if (section === 'tasks') return Promise.resolve({ tasks: [] });
      return Promise.resolve({});
    },
    customers: searchCustomers,
    customersByIds: async () => [],
    close() { closeCalls.push(true); }, setBusy() {}, preview() {}, analyze() {}, save() {},
    readClipboardText: async () => '', readClipboardImage: async () => '', uploadImage: async () => ({ ok: true }),
  };
  const focusTargets = [];
  win.document.addEventListener('focusin', (event) => focusTargets.push(event.target.id));
  win.eval(captureFacts + '\n' + captureScript);
  return { dom, win, doc: win.document, focusTargets, closeCalls, seed: (value) => seedHandler(value) };
}

async function escapeDismissesResultsBeforeClosingWindow() {
  const { doc, win, closeCalls } = makeCapture(async () => null, async () => ({ customers: [
    { id: 41, company: 'Northstar', name: 'A. Chen' },
  ] }));
  const input = doc.getElementById('customerSearch');
  input.focus();
  input.value = 'Northstar';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  await wait(160);
  await wait();
  assert.equal(doc.getElementById('results').hidden, false, '搜索候选应已展开');
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(doc.getElementById('results').hidden, true, '第一次 Escape 应先收起候选');
  assert.equal(closeCalls.length, 0, '收起候选时小窗应保持打开');
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(closeCalls.length, 1, '界面已收起后再次 Escape 才关闭小窗');
}

async function seededCustomerDoesNotJumpFocus() {
  const facts = deferred();
  const { doc, focusTargets, seed } = makeCapture(() => facts.promise, async () => ({ customers: [] }));
  const seeding = seed({ customerId: 41 });
  await wait();
  facts.resolve({ id: 41, name: 'A. Chen', company: 'Northstar', follow_history: [], outreach_emails: [], reminders: [], files: [], contacts: [] });
  await seeding;
  assert.deepEqual(focusTargets, ['content'], '预置客户就绪后只聚焦记录正文，不先跳到搜索框');
  assert.equal(doc.activeElement.id, 'content');
}

async function seededCustomerShowsLoadingStatus() {
  const facts = deferred();
  const { doc, seed } = makeCapture(() => facts.promise, async () => ({ customers: [] }));
  const seeding = seed({ customerId: 41 });
  await wait();
  const status = doc.getElementById('seedStatus');
  assert.ok(status && !status.hidden, '客户资料读取期间应显示非阻塞状态');
  assert.match(status.textContent, /读取客户资料/);
  facts.resolve({ id: 41, name: 'A. Chen', company: 'Northstar', follow_history: [], outreach_emails: [], reminders: [], files: [], contacts: [] });
  await seeding;
  assert.equal(status.hidden, true, '客户资料返回后应移除加载状态');
  assert.equal(doc.activeElement.id, 'content', '读取完成后仍应聚焦记录正文');
}

async function enterWaitsForFastCustomerSearch() {
  const search = deferred();
  let searchCalls = 0;
  const { doc, win } = makeCapture(async () => null, () => { searchCalls++; return search.promise; });
  const input = doc.getElementById('customerSearch');
  input.focus();
  input.value = 'Northstar';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait();
  assert.equal(searchCalls, 1, 'Enter 应立即启动尚在防抖等待中的搜索');
  search.resolve({ customers: [{ id: 41, company: 'Northstar', name: 'A. Chen' }] });
  await wait();
  await wait();
  assert.equal(doc.getElementById('chipName').textContent, 'Northstar · A. Chen',
    '搜索完成后 Enter 应选择首个匹配客户; results=' + doc.getElementById('results').innerHTML +
    '; focus=' + doc.activeElement.id + '; calls=' + searchCalls);
}

async function refocusReusesCustomerCandidates() {
  let searchCalls = 0;
  const customer = { id: 41, company: 'Northstar', name: 'A. Chen' };
  const { doc, win } = makeCapture(async () => null, async () => {
    searchCalls++;
    return { customers: [customer] };
  });
  const input = doc.getElementById('customerSearch');
  input.focus();
  input.value = 'Northstar';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  await wait(160);
  await wait();
  assert.equal(doc.getElementById('results').hidden, false, '搜索结果应显示');
  input.blur();
  input.focus();
  assert.equal(doc.getElementById('results').hidden, false, '重新聚焦时应立即恢复同一候选列表');
  assert.equal(searchCalls, 1, '重新聚焦相同查询不应再次请求并闪烁候选');
}

async function staleCustomerSearchCannotReplaceNewerResults() {
  const first = deferred();
  const second = deferred();
  let searchCalls = 0;
  const { doc, win } = makeCapture(async () => null, () => (++searchCalls === 1 ? first.promise : second.promise));
  const input = doc.getElementById('customerSearch');
  input.focus();
  input.value = 'North';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  await wait(160);
  input.value = 'Northstar';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  await wait(160);
  assert.equal(searchCalls, 2, '不同查询应分别发起请求');
  second.resolve({ customers: [{ id: 41, company: 'Northstar', name: 'A. Chen' }] });
  await wait();
  assert.equal(doc.getElementById('results').querySelector('.result-name').textContent, 'Northstar');
  first.resolve({ customers: [{ id: 42, company: 'Northwind', name: 'B. Chen' }] });
  await wait();
  assert.equal(doc.getElementById('results').querySelector('.result-name').textContent, 'Northstar',
    '旧查询慢响应不得覆盖新候选');
}

async function todayPageReusesFreshData() {
  const { win, doc } = makeApp();
  const watched = ['/api/reminders/today', '/api/reminders/upcoming'];
  const calls = [];
  win.api = (url) => {
    const target = String(url);
    if (watched.includes(target)) calls.push(target);
    if (target === '/api/reminders/today') return Promise.resolve([{
      id: 17, customer_id: 41, customer_company: 'Northstar', customer_name: 'A. Chen',
      task_title: '确认样品反馈', content: '确认样品反馈', remind_date: new Date().toISOString().slice(0, 10),
    }]);
    return Promise.resolve([]);
  };
  await win.loadDashboard();
  const list = doc.getElementById('todayReminders');
  const row = list.querySelector('.today-task-row');
  assert.ok(row, 'Today 首次加载应显示待办');
  const originalHtml = list.innerHTML;
  list.scrollTop = 42;
  await win.loadDashboard();
  assert.equal(calls.length, watched.length, '短时间再次进入 Today 应复用核心待办与未来安排; cache=' + JSON.stringify({
    at: win._dashboardCacheAt, mutationAt: win._dashboardCacheMutationAt, owner: win._dashboardCacheOwner,
    day: win._dashboardCacheDay, lastMutation: win._lastMutationAt, user: win.currentUser,
  }));
  assert.equal(list.innerHTML, originalHtml, '复用时不应重绘今日待办');
  assert.strictEqual(list.querySelector('.today-task-row'), row, '复用时应保留原待办节点和选中状态');
  assert.equal(list.scrollTop, 42, '复用时应保留今日待办滚动位置');
  win._lastMutationAt = Date.now() + 1;
  await win.loadDashboard();
  assert.equal(calls.length, watched.length * 2, '本地写入后必须绕过缓存刷新');
  win._dashboardCacheAt = Date.now() - win._DASHBOARD_CACHE_TTL_MS;
  await win.loadDashboard();
  assert.equal(calls.length, watched.length * 3, '缓存过期后应重新获取今日数据');
}

async function concurrentTodayLoadsShareRequests() {
  const { win } = makeApp();
  const watched = ['/api/reminders/today', '/api/reminders/upcoming'];
  const calls = [];
  win.api = (url) => {
    const target = String(url);
    if (watched.includes(target)) calls.push(target);
    if (target === '/api/reminders/today') return Promise.resolve([]);
    return Promise.resolve([]);
  };
  await Promise.all([win.loadDashboard(), win.loadDashboard()]);
  assert.equal(calls.length, watched.length, '相同 Today 读取并发时应共享两路核心请求');
}

async function todayDefersSecondaryPanelsAndKeepsCoreCache() {
  const { win, doc } = makeApp();
  const calls = [];
  let logReads = 0;
  let weeklyReads = 0;
  win.api = (url) => {
    const target = String(url);
    calls.push(target);
    if (target === '/api/reminders/today' || target === '/api/reminders/upcoming') return Promise.resolve([]);
    if (target === '/api/logs?limit=8') {
      logReads++;
      return logReads === 1 ? Promise.reject(new Error('secondary panel offline')) : Promise.resolve([]);
    }
    if (target === '/api/my-weekly-logs') {
      weeklyReads++;
      return Promise.resolve({ follow_logs: [], outreach_logs: [] });
    }
    return Promise.resolve({});
  };

  await win.loadDashboard();
  assert.deepEqual(calls.slice().sort(), ['/api/reminders/today', '/api/reminders/upcoming'].sort(),
    '初次进入 Today 只应请求待办与未来安排，不应请求无消费者的统计或折叠面板');

  const details = doc.querySelector('#todayRoom .today-more');
  details.open = true;
  details.dispatchEvent(new win.Event('toggle'));
  await wait();
  assert.equal(calls.filter((url) => url === '/api/logs?limit=8').length, 1, '展开时读取最近动态');
  assert.equal(calls.filter((url) => url === '/api/my-weekly-logs').length, 1, '展开时读取本周记录');
  assert.ok(doc.getElementById('recentActivity').textContent.includes('暂时无法加载'), '次要面板失败应局部显示错误');
  assert.ok(doc.querySelector('#recentActivity button'), '次要面板错误应提供局部重试');

  await win.loadDashboard();
  assert.equal(calls.filter((url) => url === '/api/reminders/today').length, 1, '次要失败不能阻止核心待办缓存复用');
  assert.equal(calls.filter((url) => url === '/api/reminders/upcoming').length, 1, '次要失败不能阻止未来安排缓存复用');
  assert.equal(calls.filter((url) => url === '/api/logs?limit=8').length, 1, '失败面板应等用户主动重试');

  doc.querySelector('#recentActivity button').click();
  await wait();
  assert.equal(calls.filter((url) => url === '/api/logs?limit=8').length, 2, '重试只重新读取失败的最近动态');
  assert.equal(calls.filter((url) => url === '/api/my-weekly-logs').length, 1, '重试不应重读成功的本周记录');

  win._lastMutationAt = Date.now() + 1;
  await win.loadDashboard();
  await wait();
  assert.equal(calls.filter((url) => url === '/api/reminders/today').length, 2, '写入后核心待办仍按变更戳刷新');
  assert.equal(logReads, 3, '写入后展开的最近动态缓存应失效');
  assert.equal(weeklyReads, 2, '写入后展开的本周记录缓存应失效');
}

async function delayedScrollRestoreDoesNotOverrideUserScroll() {
  const { win } = makeApp();
  const scrollCalls = [];
  Object.defineProperty(win, 'scrollY', { configurable: true, value: 0, writable: true });
  win.scrollTo = (options) => scrollCalls.push(options.top);
  win.sessionStorage.setItem('tradeos.scroll:7:/', '120');
  win.restoreAppScroll();
  assert.deepEqual(scrollCalls, [120], '进入页面时应立即恢复之前的位置');
  win.scrollY = 520;
  win.dispatchEvent(new win.Event('scroll'));
  await wait(240);
  assert.equal(win.sessionStorage.getItem('tradeos.scroll:7:/'), '520', '用户滚动后应及时保存新位置');
  await wait(110);
  assert.deepEqual(scrollCalls, [120], '用户开始滚动后，延迟补偿不能再拉回旧位置');
}

async function scrollIntentCancelsPendingRestore() {
  const { win } = makeApp();
  const scrollCalls = [];
  Object.defineProperty(win, 'scrollY', { configurable: true, value: 0, writable: true });
  win.scrollTo = (options) => scrollCalls.push(options.top);
  win.sessionStorage.setItem('tradeos.scroll:7:/', '120');
  win.restoreAppScroll();
  win.dispatchEvent(new win.Event('wheel'));
  await wait(350);
  assert.deepEqual(scrollCalls, [120], '开始滚动就应取消旧页面的延迟位置恢复');
}

async function rapidPageSwitchKeepsOnlyLatestScrollRestore() {
  const { win } = makeApp();
  const scrollCalls = [];
  Object.defineProperty(win, 'scrollY', { configurable: true, value: 0, writable: true });
  win.scrollTo = (options) => scrollCalls.push(options.top);
  win.loadDashboard = () => {};
  win.loadCustomers = () => {};
  win.sessionStorage.setItem('tradeos.scroll:7:/customers', '333');
  win.switchPage('dashboard');
  win.switchPage('customers');
  await wait(100);
  assert.equal(scrollCalls.filter((top) => top === 333).length, 1,
    '连续切页后只能恢复当前页面一次，不能执行旧页面的延迟回调');
}

async function inboxPageReusesFreshData() {
  const { win, doc } = makeApp();
  win.trosaDesktop = { isDesktop: true };
  const notice = doc.createElement('div');
  notice.id = 'desktopInboxError';
  doc.body.appendChild(notice);
  const inboxUrl = '/api/inbox';
  const dialogueUrl = '/api/inbox/threads?status=all&limit=200';
  const calls = [];
  win.api = (url) => {
    const target = String(url);
    calls.push(target);
    if (target === inboxUrl) return Promise.resolve({ items: [], questions: [], counts: {}, sela_resume_runs: [] });
    if (target === dialogueUrl) return Promise.resolve({ threads: [], counts: { awaiting_human: 0, awaiting_sela: 0, open: 0 } });
    return Promise.resolve({});
  };
  await win.loadDialogue();
  assert.deepEqual(calls, [inboxUrl, dialogueUrl], 'Inbox 首次进入应加载问题与对话两路数据');
  const list = doc.getElementById('dialogueList');
  const html = list.innerHTML;
  await win.loadDialogue();
  assert.equal(calls.length, 2, '短时间返回 Inbox 应复用完整页面数据');
  assert.equal(list.innerHTML, html, '复用时不应重绘对话列表');
  win._lastMutationAt = Date.now() + 1;
  await win.loadDialogue();
  assert.equal(calls.length, 4, '本地写入后应重新加载问题与对话数据');
  win._dialoguePageCacheAt = Date.now() - win._DIALOGUE_PAGE_CACHE_TTL_MS;
  await win.loadDialogue();
  assert.equal(calls.length, 6, 'Inbox 缓存过期后应重新加载问题与对话数据');
}

async function concurrentInboxLoadsShareRequests() {
  const { win } = makeApp();
  win.trosaDesktop = { isDesktop: true };
  win.renderInbox = () => {};
  const inbox = deferred();
  const calls = [];
  win.api = (url) => {
    const target = String(url);
    calls.push(target);
    if (target === '/api/inbox') return inbox.promise;
    if (target === '/api/inbox/threads?status=all&limit=200') {
      return Promise.resolve({ threads: [], counts: { awaiting_human: 0, awaiting_sela: 0, open: 0 } });
    }
    return Promise.resolve({});
  };
  const first = win.loadInbox();
  const second = win.loadInbox();
  await wait();
  assert.equal(calls.filter((url) => url === '/api/inbox').length, 1,
    '同一轮 Inbox 读取并发时应合并问题请求');
  inbox.resolve({ items: [], questions: [], counts: {}, sela_resume_runs: [] });
  await Promise.all([first, second]);
  assert.equal(calls.filter((url) => url === '/api/inbox').length, 1,
    '共享读取完成后不应再发重复问题请求');
  win._lastMutationAt += 1;
  await win.loadInbox();
  assert.equal(calls.filter((url) => url === '/api/inbox').length, 2,
    '写入变更戳变化后应启动新 Inbox 读取');
}

async function customerFilesReuseWorkspaceCache() {
  const { win } = makeApp('customers');
  win.trosaDesktop = { isDesktop: true };
  const summary = {
    id: 41, name: 'A. Chen', company: 'Northstar', recent_facts: [], next_task: null,
    reminders: [], follow_history: [], outreach_emails: [], timeline_pagination: { per_page: 3, has_next: false },
  };
  win._customerWorkspaceCache = {
    41: { savedAt: Date.now(), summary, timeline: { items: [], pagination: { per_page: 3, has_next: false } } },
  };
  let fileReads = 0;
  win.api = (url) => {
    if (String(url) === '/api/customers/41/files') {
      fileReads += 1;
      return Promise.resolve({ files: [{ id: 77, original_name: 'brief.pdf', file_size: 120 }] });
    }
    return Promise.resolve({});
  };
  await win.openEditModal(41, { fromRoute: true });
  await win.loadCustomerSection('editTabFiles');
  assert.equal(fileReads, 1, '首次打开文件页应读取一次附件清单');
  win.closeModal('customerEditModal', true);
  await win.openEditModal(41, { fromRoute: true });
  await win.loadCustomerSection('editTabFiles');
  assert.equal(fileReads, 1, '15 秒工作区缓存内重开客户应复用已读附件清单');
  assert.match(win.document.getElementById('customerFilesList').textContent, /brief\.pdf/,
    '重开后的文件面板应从缓存恢复内容，而不是只跳过请求');
}

async function customerLedgerSwitchKeepsPosition() {
  const { win } = makeApp();
  win.LD.state = 'ok';
  win.LD.cur = 41;
  let loadOptions;
  win.loadCustomers = (options) => { loadOptions = options; };
  win.switchPage('customers');
  assert.equal(loadOptions && loadOptions.preservePosition, true,
    '返回已有客户账页时应保留当前客户与虚拟列表位置');
}

(async () => {
  await escapeDismissesResultsBeforeClosingWindow();
  await concurrentTodayLoadsShareRequests();
  await todayDefersSecondaryPanelsAndKeepsCoreCache();
  await threadBodyDoesNotWaitForCustomerExtras();
  await seededCustomerDoesNotJumpFocus();
  await seededCustomerShowsLoadingStatus();
  await enterWaitsForFastCustomerSearch();
  await refocusReusesCustomerCandidates();
  await staleCustomerSearchCannotReplaceNewerResults();
  await todayPageReusesFreshData();
  await rapidPageSwitchKeepsOnlyLatestScrollRestore();
  await delayedScrollRestoreDoesNotOverrideUserScroll();
  await scrollIntentCancelsPendingRestore();
  await inboxPageReusesFreshData();
  await concurrentInboxLoadsShareRequests();
  await customerFilesReuseWorkspaceCache();
  await customerLedgerSwitchKeepsPosition();
  console.log('desktop responsiveness regressions: OK');
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
}).finally(() => {
  windows.forEach((dom) => dom.window.close());
});