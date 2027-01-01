'use strict';
/**
 * 端到端验证（桌面交互）：拖文件上传、托盘常驻、关窗只隐藏、窗口位置记忆、
 * 开机自启开关、重启后回到上次位置。
 *
 * 前置条件与 `e2e.js` 相同（隔离服务 + `npm install`）。默认读取 e2e.js 留下的
 * 同一个临时数据目录；单独跑时也会自己新建。
 *
 *   node desktop/test/e2e-desktop.js
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const BASE = String(process.env.TROSA_E2E_BASE || 'http://127.0.0.1:18191').replace(/\/+$/, '');
const USER = process.env.TROSA_E2E_USER || 'hamid';
const PIN = process.env.TROSA_E2E_PIN || '123456';
const CUSTOMER_ID = Number(process.env.TROSA_E2E_CUSTOMER || 1);
const SCRATCH = process.env.TROSA_E2E_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-e2e-'));
const DATA = path.join(SCRATCH, 'data');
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
  console.log('跳过端到端：没有找到 playwright');
  process.exit(0);
}
if (!fs.existsSync(EXE)) {
  console.log('跳过端到端：没有找到 Electron（先在 desktop/ 里 npm install）');
  process.exit(0);
}
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

function launch() {
  return playwright._electron.launch({
    cwd: ROOT,
    executablePath: EXE,
    args: ['.'],
    env: { ...process.env, TROSA_URL: BASE, TROSA_DATA_DIR: DATA, TROSA_E2E: '1', TROSA_POLL_INTERVAL_MS: '60000' },
    timeout: 60000,
  });
}

async function login(page) {
  await page.waitForTimeout(1500);
  if (await page.locator('#loginOverlay').isVisible().catch(() => false) === false) return;
  const visible = await page.evaluate(() => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none');
  if (!visible) return;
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
  await page.waitForTimeout(2000);
}

(async () => {
  const app = await launch();
  const win = await app.firstWindow({ timeout: 45000 });
  await login(win);
  const whatsNewDismiss = win.locator('#whatsNewDismissButton');
  if (await whatsNewDismiss.isVisible().catch(() => false)) {
    await whatsNewDismiss.click({ timeout: 1200 });
  }
  const boundsBeforeSearch = await app.evaluate(() => global.__trosa.state.win.getBounds());
  await app.evaluate(() => global.__trosa.state.win.setSize(600, 740));
  await win.waitForFunction(() => innerWidth === 600);
  check('半屏工具栏不溢出', await win.evaluate(() => {
    const toolbar = document.getElementById('roomTop');
    const capture = document.getElementById('desktopCapture');
    return toolbar.scrollWidth <= innerWidth && !capture.hidden &&
      capture.getAttribute('aria-label') === '记录' && capture.title === '记录';
  }));
  await win.focus('#roomTop .room-key');
  await win.keyboard.press('Meta+k');
  await win.waitForSelector('#globalPageSearch');
  check('搜索浮层不重复导航', await win.evaluate(() =>
    document.querySelector('.room-index-inner').offsetWidth < innerWidth &&
    !document.querySelector('.room-index-nav').offsetHeight &&
    document.activeElement.id === 'globalPageSearch'));
  await win.keyboard.press('Escape');
  check('关闭搜索回到原控件', await win.evaluate(() =>
    document.getElementById('roomIndex').hidden && document.activeElement.matches('.room-key')));
  await app.evaluate((_, bounds) => global.__trosa.state.win.setBounds(bounds), boundsBeforeSearch);

  await win.goto(`${BASE}/customers/${CUSTOMER_ID}`);
  await win.waitForTimeout(3000);
  // 停在“最近沟通”分区，拖进来的文件应该自动切到“文件”分区
  const startSection = await win.evaluate(() => document.getElementById('customerEditModal').dataset.section);
  const dropped = await win.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['drag e2e content'], '拖拽测试.txt', { type: 'text/plain' }));
    document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const input = document.getElementById('customerFileInput');
    const modal = document.getElementById('customerEditModal');
    return {
      files: input ? input.files.length : 0,
      names: input ? Array.from(input.files).map((file) => file.name) : [],
      section: modal.dataset.section,
      formOpen: !document.getElementById('customerFileCompose').hidden,
      zoneRects: document.getElementById('customerFileDropzone').getClientRects().length,
    };
  });
  await win.waitForFunction(() => {
    const modal = document.getElementById('customerEditModal');
    const form = document.getElementById('customerFileCompose');
    const zone = document.getElementById('customerFileDropzone');
    const input = document.getElementById('customerFileInput');
    return modal?.dataset.section === 'editTabFiles' && form && !form.hidden &&
      zone?.getClientRects().length > 0 && input?.files?.length === 1;
  }, null, { timeout: 3000 }).catch(() => {});
  const dropState = await win.evaluate(() => {
    const modal = document.getElementById('customerEditModal');
    const form = document.getElementById('customerFileCompose');
    const zone = document.getElementById('customerFileDropzone');
    const section = document.getElementById('editTabFiles');
    const styleState = (element) => element && ({
      className: element.className,
      display: getComputedStyle(element).display,
      visibility: getComputedStyle(element).visibility,
      rects: element.getClientRects().length,
    });
    return {
      section: modal.dataset.section, formOpen: !form.hidden, zoneRects: zone.getClientRects().length,
      modalShown: modal.classList.contains('show'), setCwForm: typeof window.setCwForm,
      fileSection: styleState(section), fileForm: styleState(form), dropzone: styleState(zone),
      panel: styleState(section.closest('.cw-panel')), pbody: styleState(section.closest('.cw-pbody')),
      activeTabs: Array.from(modal.querySelectorAll('.cw-tab.active')).map((tab) => tab.dataset.customerTab),
    };
  });
  check('拖文件到任意位置自动切到文件分区', dropState.section === 'editTabFiles' && dropState.formOpen && dropState.zoneRects > 0,
    `起始分区 ${startSection} → ${JSON.stringify(dropState)}`);
  check('拖文件后进入上传框', dropped.files === 1, JSON.stringify(dropped.names));

  const uploadBtn = win.locator('#customerFileUploadBtn');
  if (await uploadBtn.isVisible().catch(() => false)) {
    await uploadBtn.click();
    await win.waitForTimeout(4000);
    const files = await win.evaluate(({ base, id }) => fetch(`${base}/api/customers/${id}/files`, { credentials: 'include' })
      .then((r) => r.json()), { base: BASE, id: CUSTOMER_ID });
    check('拖进来的文件真的上传成功', JSON.stringify(files).includes('拖拽测试.txt'), JSON.stringify(files).slice(0, 160));
  } else {
    check('拖进来的文件真的上传成功', false, '上传按钮不可见');
  }
  await win.screenshot({ path: path.join(SHOTS, '08-drag-upload.png') });

  check('托盘图标常驻', await app.evaluate(() => Boolean(global.__trosa.state.tray) && !global.__trosa.state.tray.isDestroyed()));

  // ---- 固定客户：菜单给入口，托盘给快捷方式，重启后还在 ----
  const pinnedFile = path.join(DATA, 'pins.json');
  check('一开始没有固定客户', await app.evaluate(() => global.__trosa.state.pins.list().length === 0));

  // 走 preload 桥（页面里能用的那条路），名字故意不传：主进程得自己补。
  const pinned = await win.evaluate((id) => window.trosaDesktop.togglePin(id), CUSTOMER_ID);
  await win.waitForTimeout(1200);
  const pinnedRows = fs.existsSync(pinnedFile) ? JSON.parse(fs.readFileSync(pinnedFile, 'utf8')).customers : [];
  check('固定客户写入本地', pinned.ok && pinnedRows.some((row) => row.id === CUSTOMER_ID), JSON.stringify(pinned));

  const pinnedName = pinnedRows.find((row) => row.id === CUSTOMER_ID)?.name || '';
  const trayLabels = await app.evaluate(() => (global.__trosa.state.pins.list() || []).map((row) => row.name));
  check('托盘里列出固定客户', trayLabels.length === 1 && trayLabels[0] === pinnedName, JSON.stringify(trayLabels));

  // 托盘菜单里真的带上了「固定客户」，点它会开对应的客户窗。
  // 只回传基本类型：MenuItem / BrowserWindow 互相引用，JSON 序列化会成环。
  const trayPin = await app.evaluate(async (_, expectedName) => {
    const menu = global.__trosa.trayMenu();
    const group = menu.items.find((item) => item.label === '固定客户');
    const labels = group && group.submenu ? group.submenu.items.map((item) => String(item.label)).join('|') : '';
    const entry = group && group.submenu
      ? group.submenu.items.find((item) => item.label === expectedName)
      : null;
    const before = global.__trosa.windowCount();
    if (entry) entry.click();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return { labels, before, after: global.__trosa.windowCount() };
  }, pinnedName);
  check('托盘里的固定客户能直接开窗',
    trayPin.labels === pinnedName && trayPin.after > trayPin.before,
    JSON.stringify(trayPin));
  await app.evaluate(() => global.__trosa.closeExtraWindows());
  await win.waitForTimeout(1000);

  const appMenuHasPin = await app.evaluate(() => {
    const tree = global.__trosa.menuTree();
    return (tree['转到'] || []).includes('固定客户');
  });
  check('应用菜单“转到”下有固定客户', appMenuHasPin);

  const shortcutState = await app.evaluate(() => ({
    ok: global.__trosa.state.shortcutRegistered,
    accelerator: global.__trosa.state.captureAccelerator,
  }));
  check('全局快捷键已注册', shortcutState.ok === true, JSON.stringify(shortcutState));

  // ---- 窗口半屏 ----
  const half = await app.evaluate(({ Menu, screen }) => {
    const menu = Menu.getApplicationMenu();
    const winMenu = menu.items.find((item) => item.label === '窗口');
    const labels = winMenu && winMenu.submenu
      ? winMenu.submenu.items.map((item) => String(item.label || '')).filter(Boolean)
      : [];
    const win = global.__trosa.state.win;
    const area = screen.getDisplayMatching(win.getBounds()).workArea;
    const leftItem = winMenu && winMenu.submenu ? winMenu.submenu.items.find((item) => item.label === '左半屏') : null;
    const rightItem = winMenu && winMenu.submenu ? winMenu.submenu.items.find((item) => item.label === '右半屏') : null;
    if (leftItem) leftItem.click();
    const left = win.getBounds();
    if (rightItem) rightItem.click();
    const right = win.getBounds();
    return { labels, left, right, area };
  });
  check('窗口菜单可贴左/右半屏',
    half.labels.includes('左半屏') && half.labels.includes('右半屏')
      && half.left.x === half.area.x
      && half.right.x > half.left.x
      && half.right.x + half.right.width <= half.area.x + half.area.width + 2,
    JSON.stringify(half));
  await app.evaluate((_, bounds) => global.__trosa.state.win.setBounds(bounds), boundsBeforeSearch);
  await win.waitForTimeout(600);

  // ---- 深链跳转 ----
  await app.evaluate(() => global.__trosa.handleDeepLink('trosa://page/settings'));
  await win.waitForFunction(() => location.pathname === '/settings', null, { timeout: 6000 }).catch(() => {});
  check('trosa:// 深链能跳到站内页面', (await win.evaluate(() => location.pathname)) === '/settings',
    await win.evaluate(() => location.pathname));
  await app.evaluate(() => global.__trosa.handleDeepLink('trosa://page/dashboard'));
  await win.waitForFunction(() => location.pathname === '/today', null, { timeout: 6000 }).catch(() => {});
  check('trosa:// 深链能回到今天页', (await win.evaluate(() => location.pathname)) === '/today',
    await win.evaluate(() => location.pathname));

  await win.evaluate((id) => window.trosaDesktop.togglePin(id), CUSTOMER_ID);
  await win.waitForTimeout(1200);
  const afterUnpin = fs.existsSync(pinnedFile) ? JSON.parse(fs.readFileSync(pinnedFile, 'utf8')).customers : [];
  check('取消固定后本地清空', afterUnpin.length === 0, JSON.stringify(afterUnpin));

  // 重新固定，用于验证重启后仍在
  await win.evaluate((id) => window.trosaDesktop.togglePin(id), CUSTOMER_ID);
  await win.waitForTimeout(1200);

  await app.evaluate(() => global.__trosa.state.win.close());
  await win.waitForTimeout(1500);
  const hidden = await app.evaluate(() => !global.__trosa.state.win.isVisible() && !global.__trosa.state.win.isDestroyed());
  check('关窗只是隐藏，进程还在', hidden && await app.evaluate(() => !global.__trosa.state.quitting));
  await app.evaluate(() => global.__trosa.state.win.show());

  await app.evaluate(() => {
    global.__trosa.state.win.setBounds({ x: 220, y: 160, width: 1180, height: 760 });
  });
  await win.waitForTimeout(1500);
  const savedBounds = JSON.parse(fs.readFileSync(path.join(DATA, 'window-state.json'), 'utf8')).bounds;
  check('窗口位置写入本地', savedBounds && savedBounds.width === 1180 && savedBounds.height === 760, JSON.stringify(savedBounds));

  const loginItem = await win.evaluate(async () => {
    const before = await window.trosaDesktop.openAtLoginStatus();
    const after = await window.trosaDesktop.setOpenAtLogin(!before);
    await window.trosaDesktop.setOpenAtLogin(before);
    return { before, after };
  });
  check('开机自启开关可读写', loginItem.after === !loginItem.before, JSON.stringify(loginItem));

  // ---- 有未保存修改时退出要确认，取消就留下 ----
  await win.evaluate(() => {
    window.__e2eOrigGuard = window.modalNeedsUnsavedGuard;
    window.__e2eOrigDirty = window.customerModalIsDirty;
    window.modalNeedsUnsavedGuard = () => true;
    window.customerModalIsDirty = () => true;
    const modal = document.createElement('div');
    modal.className = 'modal-overlay show';
    modal.id = 'e2eDirtyModal';
    modal.innerHTML = '<input value="draft">';
    document.body.appendChild(modal);
  });
  const dirtyLabels = await app.evaluate(() => global.__trosa.unsavedWindows().then((list) => list.map((item) => item.label)));
  await app.evaluate(() => { global.__trosa.state.e2eQuitDecision = 'cancel'; });
  const quitWithDirty = await app.evaluate(() => global.__trosa.requestQuit());
  const stillRunning = await app.evaluate(() => {
    const st = global.__trosa.state;
    return !st.quitting && Boolean(st.win) && !st.win.isDestroyed();
  });
  check('有未保存修改时退出会先确认，取消就留下',
    dirtyLabels.includes('工作台') && quitWithDirty === false && stillRunning,
    JSON.stringify({ dirtyLabels, quitWithDirty, stillRunning }));
  await win.evaluate(() => {
    const modal = document.getElementById('e2eDirtyModal');
    if (modal) modal.remove();
    if (window.__e2eOrigGuard) window.modalNeedsUnsavedGuard = window.__e2eOrigGuard;
    if (window.__e2eOrigDirty) window.customerModalIsDirty = window.__e2eOrigDirty;
  });
  const cleanAgain = await app.evaluate(() => global.__trosa.unsavedWindows().then((list) => list.length));
  check('去掉草稿后不再拦截退出', cleanAgain === 0, String(cleanAgain));

  await app.close();
  const lastPageFile = path.join(DATA, 'last-page.json');
  const cleanExit = fs.existsSync(lastPageFile) ? JSON.parse(fs.readFileSync(lastPageFile, 'utf8')) : null;
  check('正常退出会标记干净退出', Boolean(cleanExit && cleanExit.clean === true), JSON.stringify(cleanExit));
  const app2 = await launch();
  const page2 = await app2.firstWindow({ timeout: 45000 });
  await new Promise((resolve) => setTimeout(resolve, 4000));
  const bounds = await app2.evaluate(() => global.__trosa.state.win.getBounds());
  // macOS 开着台前调度时会自己挪窗口，位置允许 40px 内偏移，尺寸必须一致。
  const same = Math.abs(bounds.x - savedBounds.x) <= 40 && Math.abs(bounds.y - savedBounds.y) <= 40
    && bounds.width === savedBounds.width && bounds.height === savedBounds.height;
  check('重启后回到上次的窗口位置', same, `${JSON.stringify(bounds)} vs ${JSON.stringify(savedBounds)}`);
  const pinsAfterRestart = await app2.evaluate(() => global.__trosa.state.pins.list());
  check('重启后固定客户还在', pinsAfterRestart.some((row) => row.id === CUSTOMER_ID), JSON.stringify(pinsAfterRestart));
  const restartPath = await page2.evaluate(() => location.pathname).catch(() => '');
  check('正常退出后重新打开从首页开始', restartPath === '/today', restartPath);
  await app2.close();

  const failed = results.filter((item) => !item.ok);
  fs.writeFileSync(path.join(SHOTS, 'results2.json'), JSON.stringify(results, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} passed（截图在 ${SHOTS}）`);
  process.exit(failed.length ? 1 : 0);
})().catch((error) => {
  console.error('E2E2 crashed:', (error && error.stack) || error);
  fs.writeFileSync(path.join(SHOTS, 'results2.json'), JSON.stringify(results, null, 2));
  process.exit(2);
});
