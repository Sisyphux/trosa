'use strict';
/**
 * 端到端验证（主链路）：用 Playwright 驱动真正的 Electron，走一遍登录、外链、
 * Gmail 授权接管、轮询与角标、客户独立窗、下载、断网重试、快速记录、单实例。
 *
 * 需要一个隔离的 Trosa 服务（不要连正式环境）：
 *
 *   python3 tools/repro_dev_server.py --app-root . --port 18191 --db-dir /tmp/trosa-e2e
 *   CRM_INTERNAL_VIEWER_CIDRS=10.255.255.255/32 \
 *     python3 tools/repro_dev_server.py --app-root . --port 18191 --db-dir /tmp/trosa-e2e
 *
 *   node desktop/test/e2e.js
 *   TROSA_E2E_BASE=http://127.0.0.1:18191 TROSA_E2E_USER=hamid TROSA_E2E_PIN=123456 node desktop/test/e2e.js
 *
 * Playwright 从 `playwright` 或仓库里 `browser-extension/node_modules/playwright` 找；
 * 找不到就跳过（退出码 0），不影响 npm test。
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BASE = String(process.env.TROSA_E2E_BASE || 'http://127.0.0.1:18191').replace(/\/+$/, '');
const USER = process.env.TROSA_E2E_USER || 'hamid';
const PIN = process.env.TROSA_E2E_PIN || '123456';
const CUSTOMER_ID = Number(process.env.TROSA_E2E_CUSTOMER || 1);
const SCRATCH = process.env.TROSA_E2E_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-e2e-'));
const DATA = path.join(SCRATCH, 'data');
const DL = path.join(SCRATCH, 'downloads');
const SHOTS = path.join(SCRATCH, 'shots');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');

function loadPlaywright() {
  for (const id of ['playwright', path.join(ROOT, '..', 'browser-extension', 'node_modules', 'playwright')]) {
    try { return require(id); } catch (error) { /* 继续找 */ }
  }
  return null;
}

const playwright = loadPlaywright();
if (!playwright) {
  console.log('跳过端到端：没有找到 playwright（npm i -D playwright 后重跑）');
  process.exit(0);
}
if (!fs.existsSync(EXE)) {
  console.log(`跳过端到端：没有找到 Electron（先在 desktop/ 里 npm install）\n  ${EXE}`);
  process.exit(0);
}

fs.rmSync(DATA, { recursive: true, force: true });
fs.rmSync(DL, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

async function launch(env) {
  const app = await playwright._electron.launch({
    cwd: ROOT,
    executablePath: EXE,
    args: ['.'],
    env: { ...process.env, TROSA_URL: BASE, TROSA_DATA_DIR: DATA, TROSA_DOWNLOAD_DIR: DL, TROSA_E2E: '1', ...env },
    timeout: 60000,
  });
  if (process.env.TROSA_E2E_VERBOSE) {
    app.process().stdout.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) console.log('[main] ' + text);
    });
  }
  return app;
}

async function login(page) {
  await page.waitForTimeout(1500);
  await page.locator(`[data-user-id="${USER}"]`).first().click({ timeout: 15000 });
  await page.waitForTimeout(800);
  if (await page.locator('#loginPin').isVisible().catch(() => false)) {
    await page.locator('#loginPin').fill(PIN);
    // V3 六位码输满自动提交，进入按钮此时隐藏；密码模式才需要点击。
    if (await page.locator('#loginPinSubmit').isVisible().catch(() => false)) {
      await page.locator('#loginPinSubmit').click();
    }
  }
  await page.waitForFunction(() => getComputedStyle(document.getElementById('loginOverlay')).display === 'none', null, { timeout: 20000 });
  await page.waitForTimeout(2500);
}

(async () => {
  let app = await launch({ TROSA_POLL_INTERVAL_MS: '15000' });
  const win = await app.firstWindow({ timeout: 45000 });
  await win.waitForLoadState('domcontentloaded');
  await win.waitForTimeout(1200);
  await win.screenshot({ path: path.join(SHOTS, '01-login.png') });
  check('主窗口打开登录页', await win.locator('#loginUsers [data-user-id]').count() >= 1);

  await login(win);
  await win.screenshot({ path: path.join(SHOTS, '02-today.png') });
  check('登录后进入工作台', (await win.evaluate(() => getComputedStyle(document.getElementById('loginOverlay')).display)) === 'none');

  const injected = await win.evaluate(() => Boolean(window.__TROSA_DESKTOP__) && Boolean(window.trosaDesktop));
  check('注入脚本与 preload 桥接生效', injected);

  // ---- 外链走系统浏览器，窗口不离开 ----
  await win.evaluate(() => {
    const a = document.createElement('a');
    a.href = 'https://example.com/trosa-e2e';
    a.id = 'e2e-external';
    a.textContent = 'x';
    document.body.appendChild(a);
    a.click();
  });
  await win.waitForTimeout(1500);
  const opened1 = await app.evaluate(() => (global.__trosa.state.openedExternal || []).map((item) => item.url));
  check('站外链接交给系统浏览器且窗口不离开',
    opened1.some((url) => url.includes('example.com/trosa-e2e')) && (await win.evaluate(() => location.origin)) === BASE,
    JSON.stringify(opened1));
  await win.evaluate(() => document.getElementById('e2e-external').remove());

  // ---- Gmail 授权交给系统浏览器 ----
  await win.evaluate(() => { window.location.assign('/api/integrations/gmail/authorize'); });
  await win.waitForTimeout(2500);
  const attempts = await app.evaluate(() => global.__trosa.state.authorizeAttempts || 0);
  const opened2 = await app.evaluate(() => (global.__trosa.state.openedExternal || []).map((item) => item.url));
  check('Gmail 授权被接管并转到系统浏览器',
    attempts > 0 && opened2.some((url) => url.includes('/api/integrations/gmail/authorize'))
      && (await win.evaluate(() => location.pathname)) !== '/api/integrations/gmail/authorize',
    `attempts=${attempts} opened=${JSON.stringify(opened2.slice(-2))}`);

  const jarPath = path.join(DATA, 'auth', 'external-auth.json');
  const jar = fs.existsSync(jarPath) ? JSON.parse(fs.readFileSync(jarPath, 'utf8')) : { cookies: [] };
  check('系统浏览器可复用桌面端会话', (jar.cookies || []).some((cookie) => cookie.key === 'session'),
    JSON.stringify((jar.cookies || []).map((cookie) => cookie.key)));

  // ---- 轮询：待办 + 角标 ----
  await win.waitForTimeout(3000);
  const poll = await app.evaluate(() => {
    const state = global.__trosa.state;
    return state.lastPoll
      ? { loggedIn: state.lastPoll.loggedIn, reminders: state.lastPoll.reminders.length, counts: state.lastPoll.counts }
      : null;
  });
  check('轮询拿到待办与 Inbox 计数', Boolean(poll && poll.loggedIn), JSON.stringify(poll));
  const badge = await app.evaluate(() => global.__trosa.state.notifier.lastBadge);
  check('角标已计算', typeof badge === 'number', String(badge));

  // ---- 客户独立窗 ----
  await win.evaluate((id) => {
    window.dispatchEvent(new CustomEvent('trosa-desktop:open-customer', { detail: { customerId: id } }));
  }, CUSTOMER_ID);
  await win.waitForTimeout(3500);
  const customerWin = app.windows().find((page) => page !== win);
  check('可打开独立客户窗', Boolean(customerWin), `windows=${app.windows().length}`);
  if (customerWin) {
    await customerWin.waitForTimeout(1500);
    await customerWin.screenshot({ path: path.join(SHOTS, '03-customer-window.png') });
    check('客户窗指向客户详情', (await customerWin.evaluate(() => location.pathname)).startsWith('/customers/'),
      await customerWin.evaluate(() => location.pathname));
    const title = await app.evaluate(() => {
      const found = global.__trosa.windows().find((item) => item.url.includes('/customers/'));
      return found ? found.title : '';
    });
    const company = await customerWin.locator('#customerEditTitle').innerText();
    check('客户窗标题可读', Boolean(company) && title === company, title);
    await customerWin.close({ runBeforeUnload: false }).catch(() => {});
  }

  // ---- 下载落到本地 ----
  const fileId = await win.evaluate(async (id) => {
    const data = new FormData();
    data.append('files', new Blob(['hello from e2e'], { type: 'text/plain' }), '测试附件.txt');
    await fetch(`/api/customers/${id}/files`, { method: 'POST', body: data, credentials: 'include' });
    const list = await fetch(`/api/customers/${id}/files`, { credentials: 'include' }).then((r) => r.json());
    const file = (list.files || [])[0];
    return file ? file.id : 0;
  }, CUSTOMER_ID);
  await app.evaluate((_electron, url) => {
    global.__trosa.state.win.webContents.downloadURL(url);
  }, `${BASE}/api/customers/${CUSTOMER_ID}/files/${fileId}/download`);
  await win.waitForTimeout(500);
  await win.evaluate(({ id, customerId }) => {
    const a = document.createElement('a');
    a.href = `/api/customers/${customerId}/files/${id}/download`;
    a.download = 'second.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, { id: fileId, customerId: CUSTOMER_ID });
  await win.waitForTimeout(6000);
  const downloaded = fs.existsSync(DL) ? fs.readdirSync(DL) : [];
  check('附件下载落到本地下载目录', downloaded.some((name) => name.includes('测试附件')), downloaded.join(','));
  const downloadHistoryFile = path.join(DATA, 'downloads.json');
  const downloadHistory = fs.existsSync(downloadHistoryFile)
    ? JSON.parse(fs.readFileSync(downloadHistoryFile, 'utf8'))
    : [];
  check('下载历史写入本地', Array.isArray(downloadHistory) && downloadHistory.some((row) => String(row.name).includes('测试附件')),
    JSON.stringify(downloadHistory.map((row) => row.name)));

  // ---- 断网重试页 ----
  await app.evaluate(() => {
    setTimeout(() => { global.__trosa.state.win.webContents.loadURL('http://127.0.0.1:1/').catch(() => {}); }, 0);
  });
  await win.waitForTimeout(4000);
  const offlineTitle = await win.evaluate(() => (document.querySelector('h1') || {}).textContent || '').catch(() => '');
  check('连不上时显示重试页', offlineTitle === '无法连接服务器', offlineTitle);
  await win.screenshot({ path: path.join(SHOTS, '04-offline.png') });
  await app.evaluate((_electron, base) => {
    setTimeout(() => { global.__trosa.state.win.webContents.loadURL(base + '/today').catch(() => {}); }, 0);
  }, BASE);
  await win.waitForTimeout(4000);
  check('从重试页回到工作台', (await win.evaluate(() => location.pathname)) === '/today',
    await win.evaluate(() => location.pathname));

  // ---- 快速记录 ----
  await win.evaluate((id) => { window.trosaDesktop.openQuickCapture({ customerId: id }); }, CUSTOMER_ID);
  await win.waitForTimeout(3500);
  const quick = app.windows().find((page) => page !== win && page.url().includes('view=quick-capture'));
  if (quick) {
    await quick.waitForTimeout(1500);
    await quick.screenshot({ path: path.join(SHOTS, '06-quick-capture.png') });
    const chip = await quick.locator('#chipName').textContent().catch(() => '');
    check('快速记录窗预置了客户', Boolean(chip && chip.trim()), chip);
    await quick.locator('#manualMode').click();
    await quick.locator('#content').waitFor({ state: 'visible', timeout: 5000 });
    check('快速记录可切换手动模式', await quick.locator('#content').isVisible());
    await quick.fill('#content', 'E2E：客户说下周一给报价反馈，需要再确认运费。');
    const draftLabels = await app.evaluate(() => global.__trosa.unsavedWindows().then((list) => list.map((item) => item.label)));
    check('快速记录里打了字也算未保存内容', draftLabels.includes('快速记录'), JSON.stringify(draftLabels));
    await quick.locator('#saveBtn').click();
    await quick.waitForFunction(() => !document.getElementById('warning').hidden || !document.getElementById('content').value);
    if (await quick.locator('#warning').isVisible()) await quick.locator('#saveBtn').click();
    await quick.waitForFunction(() => !document.getElementById('content').value);
    check('快速记录保存后收起', await app.evaluate(() => !global.__trosa.state.quick.win.isVisible()));
    const savedLabels = await app.evaluate(() => global.__trosa.unsavedWindows().then((list) => list.map((item) => item.label)));
    check('保存后快速记录不再算草稿', !savedLabels.includes('快速记录'), JSON.stringify(savedLabels));
    await quick.evaluate(() => window.trosaCapture.close()).catch(() => {});
  } else {
    check('快速记录窗弹出', false, '没有第二个窗口');
  }
  const timelineText = JSON.stringify(await win.evaluate(async ({ base, id }) => {
    const r = await fetch(`${base}/api/customers/${id}/follow_history`, { credentials: 'include' });
    return r.ok ? r.json() : { status: r.status };
  }, { base: BASE, id: CUSTOMER_ID }));
  check('记录进入客户时间线', timelineText.includes('E2E：客户说下周一给报价反馈'), timelineText.slice(0, 160));

  // ---- 重启记住登录 ----
  await app.close().catch(() => {});
  const lastPageFile = path.join(DATA, 'last-page.json');
  const cleanExit = fs.existsSync(lastPageFile) ? JSON.parse(fs.readFileSync(lastPageFile, 'utf8')) : null;
  check('正常退出会标记干净退出', Boolean(cleanExit && cleanExit.clean === true), JSON.stringify(cleanExit));
  // 模拟上次是异常退出（崩溃/断电）：下次启动回到当时停的页面。
  fs.writeFileSync(lastPageFile, JSON.stringify({
    url: `${BASE}/customers/${CUSTOMER_ID}`, clean: false, at: Date.now(),
  }), 'utf8');
  app = await launch({ TROSA_POLL_INTERVAL_MS: '60000' });
  const win2 = await app.firstWindow({ timeout: 45000 });
  await win2.waitForTimeout(5000);
  await win2.screenshot({ path: path.join(SHOTS, '05-restart.png') });
  check('重启后仍是登录态', (await win2.evaluate(() => getComputedStyle(document.getElementById('loginOverlay')).display)) === 'none');
  const restoredPath = await win2.evaluate(() => location.pathname);
  check('异常退出后再打开回到上次页面', restoredPath.startsWith(`/customers/${CUSTOMER_ID}`), restoredPath);
  check('重启后最近下载还在', await app.evaluate(() => {
    const recent = global.__trosa.state.downloads ? global.__trosa.state.downloads.recent : [];
    return recent.length >= 1 && recent.some((row) => String(row.name).includes('测试附件'));
  }));

  // ---- 单实例 ----
  await app.evaluate(() => global.__trosa.state.win.hide());
  const second = spawn(EXE, ['.'], {
    cwd: ROOT,
    env: { ...process.env, TROSA_URL: BASE, TROSA_DATA_DIR: DATA, TROSA_E2E: '1' },
  });
  const code = await new Promise((resolve) => {
    second.on('exit', resolve);
    setTimeout(() => { second.kill(); resolve('timeout'); }, 15000);
  });
  check('第二个实例直接退出', code !== 'timeout', String(code));
  await win2.waitForTimeout(1800);
  const reshown = await app.evaluate(() => {
    const st = global.__trosa.state;
    return Boolean(st.win && !st.win.isDestroyed() && st.win.isVisible());
  });
  check('第二个实例会唤出隐藏的主窗口', reshown);

  // ---- 页面崩溃后自动恢复 ----
  await win2.evaluate(() => { window.__e2eBeforeCrash = true; }).catch(() => {});
  await app.evaluate(() => {
    global.__trosa.state.win.webContents.forcefullyCrashRenderer();
  });
  let recovered = { url: '', ready: '', fresh: false };
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    recovered = await app.evaluate(async () => {
      const st = global.__trosa.state;
      if (!st.win || st.win.isDestroyed() || st.win.webContents.isDestroyed()) return { url: '', ready: '', fresh: false };
      const url = st.win.webContents.getURL();
      let ready = '';
      let fresh = false;
      try {
        ready = await st.win.webContents.executeJavaScript('document.readyState');
        fresh = !(await st.win.webContents.executeJavaScript('Boolean(window.__e2eBeforeCrash)'));
      } catch (error) {
        ready = 'error';
      }
      return { url, ready, fresh };
    });
    if (recovered.url.startsWith(BASE) && recovered.ready === 'complete' && recovered.fresh) break;
  }
  check('页面崩溃后自动恢复加载', recovered.url.startsWith(BASE) && recovered.ready === 'complete' && recovered.fresh, JSON.stringify(recovered));

  await app.close().catch(() => {});
  const failed = results.filter((item) => !item.ok);
  fs.writeFileSync(path.join(SHOTS, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} passed（截图在 ${SHOTS}）`);
  process.exit(failed.length ? 1 : 0);
})().catch((error) => {
  console.error('E2E crashed:', (error && error.stack) || error);
  fs.writeFileSync(path.join(SHOTS, 'results.json'), JSON.stringify(results, null, 2));
  process.exit(2);
});
