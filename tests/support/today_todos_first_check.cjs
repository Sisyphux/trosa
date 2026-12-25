// 今天页待办先到先显示：待办接口返回后立即渲染，不等统计 / 未来 14 天 / 日志 / 周报。
//
// 通过真实 loadDashboard 数据流驱动（api 桩），覆盖：
//   * 待办成功而其余四个请求还挂着时，待办行已经出现，加载中提示消失。
//   * 其余请求全部失败时，待办照常显示，统计与未来 14 天各自出现错误块。
//   * 待办自己失败时显示错误块，不显示成“今天已经处理完了”；随后统计失败也不覆盖待办错误。
//
// Run standalone (needs node + jsdom):
//   node tests/support/today_todos_first_check.cjs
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

win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
win.showToast = function () {};
win.showLogin = function () {};
win.scrollTo = function () {};
win.fetch = async (url) => {
  // 保持自动会话探测挂起：解析成“无会话”会退回账号界面并丢掉待测状态。
  if (String(url).indexOf('/api/auth/me') === 0) return new Promise(() => {});
  if (String(url).indexOf('/api/version') === 0) return { ok: true, status: 200, json: async () => ({ version: 'test' }) };
  return { ok: true, status: 200, json: async () => ({}) };
};
win.eval(script);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function todayDateStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function reminder() {
  return {
    id: 7, customer_id: 42, customer_company: '客户X', customer_name: '客户X',
    task_title: '确认样品反馈', title: '确认样品反馈', content: '确认样品反馈',
    remind_date: todayDateStr(), why_today: '', last_activity: '', timezone: '',
  };
}

// 挂起每一次 api 调用，由测试决定什么时候返回；loadDashboard 会同步发出五个请求。
function installDeferredApi() {
  const pending = [];
  win.api = function (url) {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    pending.push({ url: String(url), resolve, reject, done: false });
    return promise;
  };
  win.__pendingApi = pending;
  return pending;
}

function take(pending, prefix) {
  const entry = pending.find((item) => item.url.indexOf(prefix) === 0 && !item.done);
  assert.ok(entry, `缺少待处理请求：${prefix}`);
  entry.done = true;
  return entry;
}

function settle(pending, prefix, value) {
  const entry = take(pending, prefix);
  entry.resolve(value);
  return entry;
}

function fail(pending, prefix, error) {
  const entry = take(pending, prefix);
  entry.reject(error || new Error('HTTP 403'));
  return entry;
}

function rowText() {
  const list = doc.getElementById('todayReminders');
  return list ? list.textContent : '';
}

(async () => {
  // 1) 待办接口先返回，其余四个请求仍挂着：待办必须已经显示。
  let pending = installDeferredApi();
  let loading = win.loadDashboard();
  assert.equal(pending.length, 5, '一次今天页加载发出五个请求');
  settle(pending, '/api/reminders/today', [reminder()]);
  await wait(5);

  let list = doc.getElementById('todayReminders');
  assert.equal(list.querySelectorAll('.today-task-row').length, 1, '待办接口返回后应立即画出待办行');
  assert.ok(rowText().includes('客户X') && rowText().includes('确认样品反馈'), '待办行显示客户与动作');
  assert.ok(!rowText().includes('正在加载今日跟进'), '待办不能停在加载中');
  assert.equal(list.querySelector('.today-load-error'), null, '待办成功时不能出现错误块');
  assert.equal(list.querySelector('.today-clear'), null, '待办成功时不能显示成空日');
  // 渲染焦点卡片还会顺带读取客户最近沟通；这里只确认四个非待办面板仍未返回。
  for (const prefix of ['/api/stats', '/api/reminders/upcoming', '/api/logs', '/api/my-weekly-logs']) {
    assert.ok(pending.some((item) => item.url.indexOf(prefix) === 0 && !item.done),
      `其余面板此时仍未返回：${prefix}`);
  }

  // 放行其余请求，加载正常收尾。
  settle(pending, '/api/reminders/upcoming', []);
  settle(pending, '/api/stats', { pending: 3, total: 1, stage_counts: { '未标记': 1 } });
  settle(pending, '/api/logs', []);
  settle(pending, '/api/my-weekly-logs', { follow_logs: [], outreach_logs: [] });
  await loading;
  await wait(5);
  assert.ok(doc.getElementById('dashDate').textContent.trim().length > 0, '统计返回后日期正常更新');
  assert.equal(doc.querySelectorAll('#todayScheduleGrid .today-schedule-day').length, 14, '未来 14 天正常渲染');

  // 2) 另外四个请求失败：待办照常显示，失败显示为错误块而不是空。
  pending = installDeferredApi();
  loading = win.loadDashboard();
  settle(pending, '/api/reminders/today', [reminder()]);
  fail(pending, '/api/stats');
  fail(pending, '/api/reminders/upcoming');
  fail(pending, '/api/logs');
  fail(pending, '/api/my-weekly-logs');
  await loading;
  await wait(5);

  list = doc.getElementById('todayReminders');
  assert.equal(list.querySelectorAll('.today-task-row').length, 1, '其他请求失败不影响待办显示');
  assert.ok(!rowText().includes('今天已经处理完了'), '其他请求失败不能把待办区显示成空日');
  assert.equal(list.querySelector('.today-load-error'), null, '待办本身成功时不显示待办错误块');
  const dashboardError = doc.getElementById('todayDashboardError');
  assert.ok(dashboardError && !dashboardError.hidden && dashboardError.textContent.includes('统计'), '统计失败显示错误块');
  const upcomingError = doc.getElementById('todayUpcomingError');
  assert.ok(upcomingError && !upcomingError.hidden && upcomingError.textContent.includes('未来 14 天'), '未来 14 天失败显示错误块');

  // 3) 待办自己失败：显示错误块，不显示成空；之后再来的统计失败不覆盖待办错误说明。
  // 模拟首次进入今天页（之前没有成功渲染过），否则会走“保留旧数据 + 刷新失败提示”。
  win._todayRendered = false;
  pending = installDeferredApi();
  loading = win.loadDashboard();
  fail(pending, '/api/reminders/today');
  await wait(5);
  list = doc.getElementById('todayReminders');
  assert.equal(list.querySelectorAll('.today-task-row').length, 0, '待办失败时不显示旧行');
  assert.ok(list.querySelector('.today-load-error'), '待办失败时显示错误块');
  assert.equal(list.querySelector('.today-clear'), null, '待办失败不能显示成“今天已经处理完了”');
  fail(pending, '/api/stats');
  settle(pending, '/api/reminders/upcoming', []);
  settle(pending, '/api/logs', []);
  settle(pending, '/api/my-weekly-logs', { follow_logs: [], outreach_logs: [] });
  await loading;
  await wait(5);
  assert.ok(dashboardError.textContent.includes('今日跟进'), '待办错误说明保留，不被统计错误覆盖');
  assert.ok(upcomingError && upcomingError.hidden, '未来 14 天成功后清掉上一次的错误块');

  // 4) 空日时“下一件”文案要等未来 14 天返回后更新到最新结果。
  win._tideUpcomingCache = [{ remind_date: '2099-01-01', customer_company: '旧客户', customer_name: '旧客户' }];
  pending = installDeferredApi();
  loading = win.loadDashboard();
  settle(pending, '/api/reminders/today', []);
  settle(pending, '/api/stats', {});
  settle(pending, '/api/logs', []);
  settle(pending, '/api/my-weekly-logs', { follow_logs: [], outreach_logs: [] });
  await wait(5);
  assert.ok(rowText().includes('今天已经处理完了'), '待办为空时立即显示空日状态');
  settle(pending, '/api/reminders/upcoming', [
    { remind_date: '2099-01-02', customer_company: '新客户', customer_name: '新客户', task_title: '新任务' },
  ]);
  await loading;
  await wait(5);
  assert.ok(rowText().includes('新客户') && !rowText().includes('旧客户'),
    '未来 14 天返回后空日的“下一件”更新为最新结果：' + rowText());

  console.log('today todos first regression: OK');
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
