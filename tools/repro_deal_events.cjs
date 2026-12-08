/*
 * Real-browser acceptance: 记录上的「这次涉及」是系统内部标签，界面上不出现。
 *
 * The mark (quote / sample / pi) is derived by the server from the record's own
 * text and stored beside the channel. It exists for the follow-up rules, not for
 * the person writing the record: no checkbox, no line on the timeline, nothing
 * to tick, nothing that can be forgotten. This script proves both halves in a
 * real Chromium and against the real endpoints:
 *   * the three record forms show no such control and no such words;
 *   * typing ordinary text and saving still produces the right marks server-side;
 *   * a record about nothing in particular is saved with no marks;
 *   * the channel (activity_type) is never rewritten by the marks.
 *
 * Usage (see docs/REAL_BROWSER_REPRO.md):
 *   node tools/repro_deal_events.cjs --url http://127.0.0.1:18291 --label after --out docs/repro/deal-events/after
 *
 * Exit codes: 0 all checks pass, 20 at least one check fails, 21 infrastructure failure.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;
const WIDTHS = [1440, 1024, 375];
const MARK = '验收标记';
// 沟通方式下拉里本来就有「报价 / 寄样」两个旧选项，页面上出现这两个词不说明新增了控件，
// 所以只查本次新增的措辞和 PI；控件本身由下面的复选框检查单独验证。
const FORBIDDEN_WORDS = ['这次涉及', 'PI'];

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18290', label: 'run', out: '' };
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
    null, { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(400);
}

async function signIn(page) {
  const overlayShown = () => page.evaluate(() => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none');
  if (!await overlayShown()) {
    await page.click('#roomBrand');
    await page.waitForTimeout(400);
    await page.click('#roomIndex .room-index-more button#accountButton');
    await page.waitForTimeout(1200);
  }
  await page.waitForSelector('#loginOverlay .entry-field[data-user-id="hamid"]', { state: 'visible', timeout: 8000 });
  await page.click('#loginOverlay .entry-field[data-user-id="hamid"]');
  await page.waitForFunction(() => getComputedStyle(document.getElementById('loginOverlay')).display === 'none', null, { timeout: 10000 });
  await settle(page);
}

async function openCustomer(page, customerId) {
  await page.goto(`${page.__baseUrl}/customers/${customerId}`, { waitUntil: 'load' });
  await page.waitForSelector('#followHistoryContent', { state: 'attached', timeout: 20000 });
  await settle(page);
}

// Forms open in place of the section's rows: the section action "+ 手动录入" shows it.
async function openHistoryForm(page) {
  const shown = () => page.evaluate(() => {
    const form = document.getElementById('followCompose');
    return !!form && !form.hidden;
  });
  if (!await shown()) await page.click('#cwPanelAction .cw-link, #cwPanelAction button').catch(() => {});
  if (!await shown()) await page.evaluate(() => { try { window.setCwForm('followCompose', true); } catch (e) {} });
  await page.waitForFunction(() => {
    const form = document.getElementById('followCompose');
    return !!form && !form.hidden && document.getElementById('followHistoryContent');
  }, null, { timeout: 8000 });
  await settle(page);
}

// Every visible word inside the three record forms, so "nothing new was added"
// can be checked as text rather than by looking for one expected id.
async function formWords(page) {
  return page.evaluate(() => {
    const ids = ['followCompose', 'inboxReplyModal', 'completeModal'];
    return ids.map((id) => {
      const el = document.getElementById(id);
      return el ? (el.innerText || el.textContent || '') : '';
    }).join('\n');
  });
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.__baseUrl = options.url;
  const unauthorized = [];
  page.on('response', (response) => {
    if (response.status() === 401) unauthorized.push(new URL(response.url()).pathname);
  });
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
  const shot = async (name) => {
    await settle(page);
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail });
  };
  const api = async (pathname, method, body) => page.evaluate(async ({ pathname, method, body }) => {
    const response = await fetch(pathname, {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (e) { parsed = text; }
    return { status: response.status, body: parsed };
  }, { pathname, method, body });
  const typeInto = async (id, html) => page.evaluate(({ id, html }) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.isContentEditable) el.innerHTML = html;
    else el.value = html;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, { id, html });

  try {
    await page.goto(`${options.url}/`, { waitUntil: 'load' });
    await settle(page);
    await signIn(page);

    const stamp = `${Date.now()}`;
    const created = await api('/api/customers', 'POST', {
      company: `${MARK} ${stamp}`, name: `${MARK} 联系人`, country: '德国',
    });
    const customerId = created.body && created.body.id;
    report.customerId = customerId;
    if (!customerId) throw Object.assign(new Error(`客户创建失败：${JSON.stringify(created).slice(0, 200)}`), { infra: true });
    const today = new Date().toISOString().slice(0, 10);
    const task = await api(`/api/customers/${customerId}/tasks`, 'POST', { title: '寄样跟进', due_date: today });
    const taskId = task.body && (task.body.next_task ? task.body.next_task.id : task.body.id);
    report.taskId = taskId;

    // 1. Nothing new in the forms: no control, no wording.
    await openCustomer(page, customerId);
    await openHistoryForm(page);
    const words = await formWords(page);
    const found = FORBIDDEN_WORDS.filter((word) => words.includes(word));
    check('no-ui-in-history-form', '客户页记录表单里没有「这次涉及 / 报价 / 寄样 / PI」这类控件或文字',
      found.length === 0, found.length ? `出现了：${found.join('、')}` : '未出现');
    const control = await page.evaluate(() => {
      const form = document.getElementById('followCompose');
      if (!form) return 'missing';
      const boxes = form.querySelectorAll('input[type="checkbox"][value="quote"], input[value="sample"], input[value="pi"]');
      return boxes.length;
    });
    check('no-checkbox-control', '表单里没有报价 / 寄样 / PI 的复选框', control === 0, `找到 ${control} 个`);
    await shot('01-history-form.png');

    // 2. An ordinary record still gets the right marks on the server.
    await typeInto('followHistoryContent', '<p>客户要样品，反馈价格太高，想要目标价</p>');
    await typeInto('followHistoryResult', '<p>答应寄样并重发价格</p>');
    await page.click('#followHistorySubmit');
    await page.waitForTimeout(2500);
    const history = await api(`/api/customers/${customerId}/follow_history`);
    const saved = (history.body || []).find((item) => String(item.content || '').includes('要样品'));
    const marks = (saved && saved.deal_events) || [];
    report.savedMarks = marks;
    check('auto-marks-on-save', '不勾任何东西直接保存，系统自己识别出寄样和报价',
      marks.includes('sample') && marks.includes('quote'), `deal_events=${JSON.stringify(marks)}`);
    check('no-pi-guess', '没提到 PI 就不标 PI', !marks.includes('pi'), `deal_events=${JSON.stringify(marks)}`);
    check('channel-untouched', '沟通方式没被标签改写',
      !!saved && String(saved.activity_type || '').length > 0 && !/sample|quote|pi/i.test(String(saved.activity_type)),
      saved ? `activity_type=${saved.activity_type}` : '没有读到记录');

    // 3. A record about nothing in particular carries no marks.
    await openHistoryForm(page);
    await typeInto('followHistoryContent', `<p>${MARK} 只是问候一下，祝节日快乐</p>`);
    await typeInto('followHistoryResult', '<p>无</p>');
    await page.click('#followHistorySubmit');
    await page.waitForTimeout(2500);
    const history2 = await api(`/api/customers/${customerId}/follow_history`);
    const plain = (history2.body || []).find((item) => String(item.content || '').includes('只是问候一下'));
    check('ordinary-record-has-no-marks', '普通沟通不会凭空多出标签',
      !!plain && (plain.deal_events || []).length === 0,
      plain ? `deal_events=${JSON.stringify(plain.deal_events)}` : '没有读到记录');

    // 4. The person never sees the marks: not on the timeline, at any width.
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(350);
      await openCustomer(page, customerId);
      const pageWords = await page.evaluate(() => document.body.innerText || '');
      const visible = FORBIDDEN_WORDS.filter((word) => pageWords.includes(word));
      check(`no-marks-on-page-${width}`, `在 ${width}px 宽时，页面（含时间线）不显示这些标签词`,
        visible.length === 0, visible.length ? `出现了：${visible.join('、')}` : '未出现');
      if (width === 375) await shot('02-customer-375.png');
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    // 5. 完成跟进 from Today: the same form, no control, the same server-side marks.
    await page.goto(`${options.url}/`, { waitUntil: 'load' });
    await settle(page);
    const opened = await page.evaluate((id) => {
      if (typeof window.fillCompleteModal !== 'function') return false;
      window.fillCompleteModal({ id, customer_id: null, customer_name: '', task_title: '寄样跟进' });
      return true;
    }, taskId).catch(() => false);
    if (opened) {
      await page.waitForTimeout(600);
      const completeWords = await page.evaluate(() => (document.getElementById('completeModal') || {}).innerText || '');
      const completeFound = FORBIDDEN_WORDS.filter((word) => completeWords.includes(word));
      check('no-ui-in-complete-modal', '完成跟进弹窗里同样没有这些词或控件',
        completeFound.length === 0, completeFound.length ? `出现了：${completeFound.join('、')}` : '未出现');
      await shot('03-complete-modal.png');
      await typeInto('completeResult', '客户要样品，已寄样');
      await page.click('#completeSubmitBtn');
      await page.waitForTimeout(2500);
      const history3 = await api(`/api/customers/${customerId}/follow_history`);
      const taskSaved = (history3.body || []).find((item) => String(item.content || '').includes('已寄样'));
      const taskMarks = (taskSaved && taskSaved.deal_events) || [];
      report.completeMarks = taskMarks;
      check('complete-auto-marks', '完成跟进保存后，系统自己标出寄样', taskMarks.includes('sample'),
        `deal_events=${JSON.stringify(taskMarks)}`);
      await page.evaluate(() => { try { window.closeModal('completeModal'); } catch (e) {} });
    } else {
      check('no-ui-in-complete-modal', '完成跟进弹窗里同样没有这些词或控件', false, '无法打开完成跟进弹窗');
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    report.checks.push({ id: 'scenario-completed', title: '场景能完整走完', pass: false, detail: message.slice(0, 300) });
    await shot('99-failure.png').catch(() => {});
  } finally {
    report.unauthorizedPaths = unauthorized;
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
    screenshots: [],
    pageErrors: [],
    unauthorizedPaths: [],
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
  if (report.pageErrors.length) console.log(`页面错误：${report.pageErrors.join(' / ')}`);
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} 项通过；证据：${path.relative(ROOT, outDir) || outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
