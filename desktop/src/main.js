'use strict';

/**
 * Trosa 桌面端主进程。
 *
 * 网页和后端都不改，桌面端只负责"把它当成一个可靠的窗口"：持久会话、外链走
 * 系统浏览器、下载落到本地、断网有重试页、记住窗口位置、单实例；在底座之上
 * 再做通知、角标、托盘、快捷键快速记录、独立客户窗。
 *
 * 环境变量（本地验证用）：
 *   TROSA_URL      覆盖服务器地址（默认 https://app.trosa.space）
 *   TROSA_DATA_DIR 覆盖本地数据目录（登录态、窗口位置、已通知记录）
 *   TROSA_E2E=1    自动验证模式（不弹系统对话框、允许立即显示窗口）
 */

const {
  app, BrowserWindow, shell, session, Menu, Tray, globalShortcut, Notification,
  dialog, clipboard, nativeImage, ipcMain,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const core = require('./core');
const { installLocalUi } = require('./local-ui');
const service = require('./service');
const { WindowState } = require('./window-state');
const { Downloads } = require('./downloads');
const { Pins } = require('./pins');
const { Notifier, foregroundUrl } = require('./notifier');
const { ExternalFlows } = require('./external');
const { injectSource } = require('./inject');
const { QuickCapture } = require('./quick-capture');
const { Updater } = require('./updater');

const APP_NAME = 'Trosa'; // Keep existing local storage and download paths.
const DISPLAY_NAME = '操作台';
const BASE_URL = core.resolveBaseUrl(process.env);
const IS_E2E = process.env.TROSA_E2E === '1';
const POLL_INTERVAL_MS = Math.max(15000, Number(process.env.TROSA_POLL_INTERVAL_MS) || 45000);
const START_HIDDEN = process.argv.includes('--hidden');
const NO_TRAY = process.argv.includes('--no-tray');

// 同一个数据目录只跑一个 App。必须在 ready 之前拿到锁，第二个实例直接退出。
//
// 数据目录刻意叫 "Trosa Desktop" 而不是 productName：服务器的部署脚本和日志
// 早就占着 %APPDATA%\Trosa（同样是 ~/Library/Application Support/Trosa），
// 客户端不该往里塞 Cookies 和缓存。
const userDataDir = process.env.TROSA_DATA_DIR
  ? path.resolve(process.env.TROSA_DATA_DIR)
  : path.join(app.getPath('appData'), `${APP_NAME} Desktop`);
fs.mkdirSync(userDataDir, { recursive: true });
app.setPath('userData', userDataDir);
app.setAppUserModelId('space.trosa.desktop');
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const downloadsDir = process.env.TROSA_DOWNLOAD_DIR
  ? path.resolve(process.env.TROSA_DOWNLOAD_DIR)
  : path.join(app.getPath('downloads'), APP_NAME);

const state = {
  win: null,
  quick: null,
  customerWindows: new Map(),
  tray: null,
  pins: new Pins(path.join(userDataDir, 'pins.json')),
  windowState: new WindowState(path.join(userDataDir, 'window-state.json')),
  downloads: null,
  notifier: null,
  external: null,
  updater: null,
  pollTimer: null,
  pollBusy: false,
  lastPoll: null,
  quitting: false,
  openedExternal: [],
};
// 自动验证时留一个只读入口；普通运行不挂任何全局。
if (IS_E2E) {
  global.__trosa = {
    state,
    log,
    core,
    windows: () => BrowserWindow.getAllWindows().map((win) => ({ title: win.getTitle(), url: win.webContents.getURL() })),
    trayMenu: () => buildTrayMenu(),
    /** 顶层菜单名 → 子项名，自动验证用。 */
    menuTree: () => {
      const menu = Menu.getApplicationMenu();
      if (!menu) return {};
      const tree = {};
      for (const item of menu.items) {
        if (!item.label) continue;
        tree[item.label] = item.submenu
          ? item.submenu.items.map((sub) => String(sub.label || '')).filter(Boolean)
          : [];
      }
      return tree;
    },
    windowCount: () => BrowserWindow.getAllWindows().length,
    closeExtraWindows: () => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win !== state.win) win.close();
      }
    },
  };
}

function log(message) {
  if (IS_E2E || process.env.TROSA_DEBUG === '1') console.log(`[trosa] ${message}`);
}

function iconPath(name) {
  const candidates = [
    path.join(__dirname, '..', 'build', 'icons', name),
    path.join(process.resourcesPath || '', 'icons', name),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

function appIcon() {
  const image = nativeImage.createFromPath(iconPath('icon.png'));
  return image.isEmpty() ? undefined : image;
}

const preloadPath = path.join(__dirname, 'preload.js');
const appSession = () => session.defaultSession;
const isOurUrl = (url) => core.sameOrigin(url, BASE_URL);

/** 外链一律走系统浏览器；trosa:// 回到 App 自己的处理。 */
function openTarget(url, options) {
  const raw = String(url || '');
  if (raw.startsWith('trosa://')) {
    if (state.external) state.external.handleCompletion(raw);
    return;
  }
  if (!core.isHttpUrl(raw) && !/^(mailto|tel):/i.test(raw)) {
    log(`blocked non-http link ${raw.slice(0, 80)}`);
    return;
  }
  const preferred = options && options.app;
  if (IS_E2E) {
    state.openedExternal = state.openedExternal || [];
    state.openedExternal.push({ url: raw, app: preferred || null, at: Date.now() });
    return;
  }
  if (preferred) shell.openExternal(raw, { app: preferred }).catch(() => shell.openExternal(raw));
  else shell.openExternal(raw);
}

/** 导航闸门：站内留在窗口里，站外交给系统浏览器。 */
function gateNavigation(targetUrl, actionUrl) {
  let pathname = '';
  try {
    pathname = new URL(targetUrl, BASE_URL).pathname;
  } catch (error) {
    pathname = '';
  }
  // Gmail 授权必须由系统浏览器带着桌面端的会话 cookie 打开；页面里是
  // location.assign，拦不住（location 不可改写），所以在这里接管。
  if (pathname === '/api/integrations/gmail/authorize') {
    state.authorizeAttempts = (state.authorizeAttempts || 0) + 1;
    if (state.external) state.external.startAuthorize();
    return false;
  }
  if (isOurUrl(targetUrl)) return true;
  if (String(targetUrl).startsWith('trosa://')) {
    if (state.external) state.external.handleCompletion(targetUrl);
    return false;
  }
  // 用户自己点的链接才离开窗口；脚本发起的跳转直接丢弃。
  const userInitiated = ['link', 'typed', 'auto_bookmark', 'other', 'form_submit'].includes(actionUrl);
  if (userInitiated) openTarget(targetUrl);
  else log(`blocked scripted navigation ${String(targetUrl).slice(0, 100)}`);
  return false;
}

function wireWebContents(webContents, { customerWindow = false } = {}) {
  webContents.setWindowOpenHandler(({ url, disposition }) => {
    try {
      if (disposition === 'save-to-disk'
          || /\/files\/\d+\/(download|preview)/.test(url)
          || /\/download(\?|$)/.test(url)) {
        try {
          webContents.downloadURL(new URL(url, BASE_URL).href);
        } catch (error) {
          log(`download start failed ${error && error.message}`);
        }
        return { action: 'deny' };
      }
      if (!isOurUrl(url)) {
        openTarget(url);
        return { action: 'deny' };
      }
      if (!customerWindow && /^\/customers\/\d+\/?(\?|$)/.test(new URL(url).pathname)) {
        openCustomerWindow(Number(/\/customers\/(\d+)/.exec(url)[1]));
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          parent: state.win || undefined,
          width: 1200,
          height: 820,
          backgroundColor: '#ffffff',
          autoHideMenuBar: true,
          webPreferences: { preload: preloadPath, contextIsolation: true, sandbox: false, nodeIntegration: false },
        },
      };
    } catch (error) {
      log(`window open handler failed ${error && error.message}`);
      return { action: 'deny' };
    }
  });
  webContents.on('will-navigate', (event, targetUrl) => {
    if (!gateNavigation(targetUrl, 'link')) event.preventDefault();
  });
  webContents.on('will-attach-webview', (event) => event.preventDefault());
  // 页面在站内切换（登录完成、处理完一条待办）后马上补一次轮询，
  // 不必等下个周期，角标和托盘计数跟着人走。
  for (const event of ['did-navigate', 'did-navigate-in-page', 'dom-ready']) {
    webContents.on(event, () => schedulePollSoon());
  }
  wireContextMenu(webContents);
  webContents.on('render-process-gone', (event, details) => {
    if (IS_E2E || details.reason === 'clean-exit') return;
    log(`renderer gone ${details.reason}`);
    webContents.reload();
  });
}

function wireContextMenu(webContents) {
  webContents.on('context-menu', (event, params) => {
    const template = [];
    if (params.linkURL) {
      if (isOurUrl(params.linkURL)) {
        template.push({ label: '在 App 中打开', click: () => webContents.loadURL(params.linkURL) });
      } else {
        template.push({ label: '用系统浏览器打开', click: () => openTarget(params.linkURL) });
      }
      template.push({ label: '复制链接地址', click: () => clipboard.writeText(params.linkURL) });
    }
    if (params.isEditable) {
      if (template.length) template.push({ type: 'separator' });
      template.push(
        { role: 'undo', label: '撤销', enabled: params.editFlags.canUndo },
        { role: 'redo', label: '重做', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', label: '剪切', enabled: params.editFlags.canCut },
        { role: 'copy', label: '复制', enabled: params.editFlags.canCopy },
        { role: 'paste', label: '粘贴', enabled: params.editFlags.canPaste },
        { role: 'selectAll', label: '全选', enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText && params.selectionText.trim()) {
      template.push({ label: '复制', click: () => clipboard.writeText(params.selectionText) });
    }
    if (!template.length) return;
    Menu.buildFromTemplate(template).popup({ window: BrowserWindow.fromWebContents(webContents) || undefined });
  });
}

function createMainWindow({ restorePage } = {}) {
  const bounds = state.windowState.bounds();
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 600,
    minHeight: 620,
    show: false,
    title: DISPLAY_NAME,
    backgroundColor: '#ffffff',
    icon: appIcon(),
    autoHideMenuBar: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      spellcheck: true,
      webSecurity: true,
    },
  });
  state.win = win;
  state.windowState.track(win);
  wireWebContents(win.webContents);
  // 从客户窗切回工作台时，「固定当前客户」要跟着变成不可用。
  win.on('focus', rebuildApplicationMenu);
  win.once('ready-to-show', () => {
    if (!START_HIDDEN || IS_E2E) win.show();
    if (state.windowState.maximized()) win.maximize();
  });
  win.on('close', (event) => {
    if (state.quitting) return;
    event.preventDefault();
    win.hide();
    log('main window hidden to tray');
  });
  win.on('page-title-updated', (event, title) => {
    event.preventDefault();
    const clean = core.parseAppTitle(title);
    win.setTitle(clean || DISPLAY_NAME);
  });
  win.webContents.on('did-finish-load', () => {
    setTimeout(injectPageHelpers, 250);
  });
  win.webContents.on('did-fail-load', (event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    log(`did-fail-load ${code} ${description}`);
    showRetryPage(win, url);
  });
  const target = isOurUrl(restorePage || '') ? restorePage : core.pageUrl(BASE_URL, 'dashboard');
  win.loadURL(target).catch((error) => log(`load failed ${error && error.message}`));
  return win;
}

function injectPageHelpers() {
  if (!state.win || state.win.isDestroyed()) return;
  state.win.webContents.executeJavaScript(injectSource(), true).catch((error) => {
    log(`inject failed ${error && error.message}`);
  });
}

/** 断网/服务不可达时的重试页：说明状态 + 自动重试 + 手动重试。 */
function showRetryPage(win, failedUrl) {
  if (!win || win.isDestroyed()) return;
  const retryTarget = isOurUrl(failedUrl || '') ? failedUrl : core.pageUrl(BASE_URL, 'dashboard');
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>连接中断</title>
<style>
  body { min-height:100vh; margin:0; display:grid; place-items:center; background:#fff;
         color:#111; font:16px/1.6 "PingFang SC","Microsoft YaHei UI",system-ui,sans-serif; }
  main { width:min(360px,82vw); padding:24px 0; }
  h1 { margin:0 0 10px; font-size:24px; line-height:1.25; }
  p { margin:0; color:#444; }
  .status { margin-top:18px; font-size:14px; color:#686868; }
  .row { display:flex; gap:8px; margin-top:24px; }
  button { border:0; background:#111; color:#fff; font:inherit; font-weight:550;
           padding:9px 18px; border-radius:5px; cursor:pointer; }
  button:hover { background:#333; }
  button:focus-visible { outline:2px solid #111; outline-offset:2px; }
  .quiet { background:white; color:#111; }
  .quiet:hover { background:#eee; }

</style></head>
<body><main>
  <h1>无法连接服务器</h1>
  <p>请检查网络或 VPN。</p>
  <div class="row">
    <button id="retry" type="button">重试</button>
    <button id="help" class="quiet" type="button">连接帮助</button>
  </div>
  <div class="status" id="status" role="status" aria-live="polite">联网后自动重试</div>
</main>
<script>
  const target = ${JSON.stringify(retryTarget)};
  const retry = () => { location.href = target; };
  document.getElementById('retry').addEventListener('click', retry);
  document.getElementById('help').addEventListener('click', () => { window.trosaDesktop && window.trosaDesktop.openOfflineHelp(); });
  document.getElementById('retry').focus();
  window.addEventListener('online', retry);
</script>
</body></html>`;
  const offline = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  const stillOffline = () => !win.isDestroyed() && win.webContents.getURL() === offline;
  // Keep the offline page disconnected. Only probe the configured site, and
  // never take over a window that has navigated away while the probe ran.
  async function probe() {
    if (!stillOffline()) return;
    try {
      const response = await win.webContents.session.fetch(retryTarget, {
        method: 'HEAD', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(6000),
      });
      if (stillOffline() && response.status > 0 && response.status < 500) {
        await win.loadURL(retryTarget);
        return;
      }
    } catch {}
    if (stillOffline()) setTimeout(probe, 10000);
  }
  win.loadURL(offline).then(() => setTimeout(probe, 6000)).catch(() => {});
}

function openCustomerWindow(customerId) {
  const id = Number(customerId);
  if (!(id > 0)) return null;
  const existing = state.customerWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  }
  const win = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 600,
    minHeight: 620,
    show: false,
    title: `客户 ${id}`,
    backgroundColor: '#ffffff',
    icon: appIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      spellcheck: true,
    },
  });
  state.customerWindows.set(id, win);
  wireWebContents(win.webContents, { customerWindow: true });
  win.once('ready-to-show', () => win.show());
  let seenName = '';
  win.on('page-title-updated', (event, title) => {
    event.preventDefault();
    const clean = core.parseAppTitle(title);
    const hasName = Boolean(clean && clean !== '客户' && clean !== DISPLAY_NAME);
    win.setTitle(hasName ? clean : `客户 ${id}`);
    if (hasName && clean !== seenName) {
      seenName = clean;
      win.__trosaCustomerName = clean;
      // 客户名从标题里拿到了，顺手补进固定列表（只改本地缓存，不加新项）。
      if (state.pins.has(id)) {
        state.pins.refreshNames([{ id, name: clean }]);
        rebuildApplicationMenu();
        rebuildTrayMenu();
      }
    }
  });
  win.on('closed', () => {
    state.customerWindows.delete(id);
    rebuildApplicationMenu();
  });
  // 「固定当前客户」认的是聚焦窗口，焦点一换菜单就得跟着换。
  win.on('focus', rebuildApplicationMenu);
  win.webContents.on('did-finish-load', () => {
    win.webContents.executeJavaScript(injectSource(), true).catch(() => {});
  });
  win.loadURL(core.customerUrl(BASE_URL, id));
  return win;
}

function navigate(route) {
  if (!state.win || state.win.isDestroyed()) return;
  const target = route && route.kind === 'customer'
    ? core.customerUrl(BASE_URL, route.customerId)
    : core.pageUrl(BASE_URL, (route && route.page) || 'dashboard');
  const win = state.win;
  const current = win.webContents.getURL() || '';
  if (!current.startsWith(BASE_URL)) {
    win.loadURL(target).catch((error) => log(`navigate failed ${error && error.message}`));
  } else {
    // 已经在工作台里：用页面自己的路由跳，输入状态和滚动都不丢。
    const relative = route && route.kind === 'customer'
      ? `/customers/${route.customerId}`
      : (route && route.url) || '/today';
    win.webContents.executeJavaScript(
      `(() => { try { history.pushState({ trosaRoute: true }, '', ${JSON.stringify(relative)}); ` +
      'window.dispatchEvent(new PopStateEvent("popstate", { state: { trosaRoute: true } })); } ' +
      `catch (error) { location.href = ${JSON.stringify(target)}; } })();`
    ).catch(() => win.loadURL(target).catch(() => {}));
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

function showMainWindow() {
  if (!state.win || state.win.isDestroyed()) createMainWindow();
  if (state.win.isMinimized()) state.win.restore();
  state.win.show();
  state.win.focus();
}

/* ---------------- 轮询：待办 / Inbox / 角标 ---------------- */

async function pollOnce() {
  if (state.pollBusy) return { busy: true };
  state.pollBusy = true;
  try {
    const poll = await service.pollView(appSession(), BASE_URL, core.localDateString());
    if (!poll.ok) return { ok: false };
    // A partial failure is not a cleared queue. Keep the last successful snapshot.
    if (poll.loggedIn && state.lastPoll?.loggedIn) {
      if (poll.countsStatus !== 200) poll.counts = state.lastPoll.counts;
      if (poll.reminderStatus !== 200) poll.reminders = state.lastPoll.reminders;
    }
    state.lastPoll = poll;
    if (!poll.loggedIn && state.loginKey === 'in') clearCaptureOnLogout();
    // 登录态变化时把会话 cookie 同步给系统浏览器，Gmail 授权打开就是已登录。
    const loginKey = poll.loggedIn ? 'in' : 'out';
    if (state.loginKey !== loginKey) {
      state.loginKey = loginKey;
      if (poll.loggedIn && state.external) state.external.syncNow();
    }
    if (state.notifier) {
      state.notifier.apply(poll, () => foregroundUrl(state.win));
    }
    rebuildTrayMenu();
    return { ok: poll.loggedIn && poll.countsStatus === 200 && poll.reminderStatus === 200 };
  } catch (error) {
    log(`poll failed ${error && error.message}`);
  } finally {
    state.pollBusy = false;
  }
}

function startPolling() {
  stopPolling();
  pollOnce();
  state.pollTimer = setInterval(pollOnce, POLL_INTERVAL_MS);
}

/** 导航触发的补轮询合并成一次，避免连续跳转把接口打满。 */
function schedulePollSoon() {
  if (state.pollSoonTimer) return;
  state.pollSoonTimer = setTimeout(() => {
    state.pollSoonTimer = null;
    pollOnce();
  }, 1500);
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.pollSoonTimer) {
    clearTimeout(state.pollSoonTimer);
    state.pollSoonTimer = null;
  }
}

/* ---------------- 托盘 / 菜单 ---------------- */

async function togglePin(customerId, name) {
  const id = Number(customerId);
  if (!(id > 0)) return { ok: false, pinned: false };
  let label = String(name || '').trim();
  // 名字只用来在托盘里显示。前端可能没传（托盘/菜单入口就不传），自己补一次。
  if (!label || /^客户\s*\d+$/.test(label)) {
    const win = state.customerWindows.get(id);
    if (win && !win.isDestroyed()) label = core.parseAppTitle(win.getTitle()) || '';
    if (!label || /^客户\s*\d+$/.test(label)) {
      const rows = await service.customersByIds(appSession(), BASE_URL, [id]).catch(() => []);
      const row = rows.find((item) => item.id === id);
      label = (row && row.name) || '';
    }
  }
  const result = state.pins.toggle(id, label);
  rebuildApplicationMenu();
  rebuildTrayMenu();
  return result;
}

// A hidden capture still owns its draft. Never carry it into another login.
function clearCaptureOnLogout() {
  if (!state.quick) return;
  state.quick.destroy();
  state.quick = null;
}

function quickCaptureItem(seed) {
  if (!state.quick) {
    state.quick = new QuickCapture({
      app,
      baseUrl: BASE_URL,
      dataDir: userDataDir,
      icon: appIcon(),
      onSaved: () => {
        if (state.win && !state.win.isDestroyed()) state.win.webContents.send('capture:saved');
        setTimeout(pollOnce, 1200);
      },
      navigate,
      wireContextMenu,
    });
  }
  state.quick.open(seed || {});
}

function buildTrayMenu() {
  const poll = state.lastPoll || {};
  const today = core.localDateString();
  const reminders = Array.isArray(poll.reminders) ? poll.reminders : [];
  const due = reminders.filter((item) => String(item.remind_date || '').slice(0, 10) === today);
  const overdue = reminders.filter((item) => {
    const date = String(item.remind_date || '').slice(0, 10);
    return date && date < today;
  });
  const inbox = core.inboxBadgeCount(poll.counts);
  const pinned = state.pins.list();
  const template = [
    { label: '打开操作台', click: () => showMainWindow() },
    { label: '记录…', accelerator: 'CommandOrControl+Shift+Space', click: () => quickCaptureItem({}) },
    { type: 'separator' },
  ];
  if (pinned.length) {
    template.push({
      label: '固定客户',
      submenu: pinned.map((row) => ({
        label: row.name || `客户 ${row.id}`,
        click: () => openCustomerWindow(row.id),
      })),
    });
    template.push({ type: 'separator' });
  }
  template.push(
    { label: `今天到期 ${due.length} 项`, enabled: false },
    { label: `已逾期 ${overdue.length} 项`, enabled: false },
    { label: `Inbox 待处理 ${inbox} 项`, enabled: false },
    { type: 'separator' },
  );
  const recent = (state.downloads && state.downloads.recent) || [];
  if (recent.length) {
    template.push({
      label: '最近下载',
      submenu: recent.slice(0, 5)
        .map((entry, index) => ({ label: entry.name, click: () => state.downloads.openRecent(index) }))
        .concat([
          { type: 'separator' },
          { label: '打开下载文件夹', click: () => state.downloads.openDirectory() },
        ]),
    });
  } else {
    template.push({ label: '打开下载文件夹', click: () => state.downloads && state.downloads.openDirectory() });
  }
  template.push({ type: 'separator' });
  template.push({
    label: '开机自动启动',
    type: 'checkbox',
    checked: app.getLoginItemSettings().openAtLogin,
    click: (item) => {
      app.setLoginItemSettings({ openAtLogin: item.checked, openAsHidden: true });
      rebuildTrayMenu();
    },
  });
  template.push({ label: '检查更新…', click: () => state.updater && state.updater.checkManually() });
  template.push({ type: 'separator' });
  template.push({ label: '退出操作台', click: () => quitApp() });
  return Menu.buildFromTemplate(template);
}

/**
 * 应用菜单是全局的，「固定客户」会随焦点窗口变。只在固定列表或焦点客户变化时
 * 重建，不要在轮询里重建——那会把用户正开着的菜单关掉。
 */
function rebuildApplicationMenu() {
  Menu.setApplicationMenu(buildApplicationMenu());
}

function rebuildTrayMenu() {
  if (!state.tray || state.tray.isDestroyed()) return;
  state.tray.setContextMenu(buildTrayMenu());
  const inbox = core.inboxBadgeCount((state.lastPoll || {}).counts);
  const reminders = ((state.lastPoll || {}).reminders || []).length;
  const total = inbox + reminders;
  state.tray.setToolTip(`${DISPLAY_NAME}${total ? ` · 待处理 ${total}` : ''}`);
  if (process.platform === 'darwin') state.tray.setTitle(total > 0 ? String(total) : '');
}

function createTray() {
  const image = nativeImage.createFromPath(iconPath('trayTemplate.png'));
  const trayImage = image.isEmpty() ? appIcon() : image.resize({ width: 18, height: 18 });
  state.tray = new Tray(trayImage);
  state.tray.setToolTip(DISPLAY_NAME);
  state.tray.setContextMenu(buildTrayMenu());
  if (process.platform !== 'darwin') state.tray.on('click', () => showMainWindow());
  state.tray.on('double-click', () => showMainWindow());
}

/* ---------------- 启动 ---------------- */

function configureSession() {
  const ses = appSession();
  const allowed = new Set(['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  const trusting = (origin) => origin === new URL(BASE_URL).origin;
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    let origin = '';
    try {
      origin = new URL((details && details.requestingUrl) || webContents.getURL()).origin;
    } catch (error) {
      origin = '';
    }
    callback(trusting(origin) && allowed.has(permission));
  });
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => (
    trusting(requestingOrigin) && allowed.has(permission)
  ));
  // 只有一个下载目录：所有窗口（含预览窗口）的附件都落到同一个地方。
  state.downloads.attach(ses);
}

function badgeOverlay(count) {
  const size = 32;
  const label = count > 99 ? '99+' : String(count);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
    <circle cx="16" cy="16" r="15" fill="#a4443a"/>
    <text x="16" y="21" font-family="Segoe UI, Arial, sans-serif" font-size="${label.length > 2 ? 11 : 15}"
      font-weight="700" fill="#fffdf7" text-anchor="middle">${label}</text>
  </svg>`;
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
}

/** 当前聚焦的客户窗（应用菜单是全局的，只能按焦点的窗口判断是哪个客户）。 */
function focusedCustomerId() {
  const win = BrowserWindow.getFocusedWindow();
  if (!win || win.isDestroyed()) return 0;
  for (const [id, candidate] of state.customerWindows) {
    if (candidate === win) return id;
  }
  return 0;
}

/** 「固定客户」子菜单：上面是已固定的（点一下直接开窗），下面切换当前客户。 */
function pinMenuItems() {
  const pinned = state.pins.list();
  const items = pinned.map((row) => ({
    label: row.name || `客户 ${row.id}`,
    click: () => openCustomerWindow(row.id),
  }));
  if (pinned.length) items.push({ type: 'separator' });
  const activeId = focusedCustomerId();
  if (activeId > 0) {
    const win = state.customerWindows.get(activeId);
    const name = (win && win.__trosaCustomerName) || '';
    const isPinned = state.pins.has(activeId);
    items.push({
      label: isPinned ? `取消固定${name ? ` ${name}` : ''}` : `固定当前客户${name ? ` ${name}` : ''}`,
      click: () => togglePin(activeId, name),
    });
  } else {
    items.push({ label: '打开客户详情后再固定', enabled: false });
  }
  return items;
}

function buildApplicationMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: DISPLAY_NAME,
      submenu: [
        { role: 'about', label: `关于 ${DISPLAY_NAME}` },
        { label: '检查更新…', click: () => state.updater && state.updater.checkManually() },
        { type: 'separator' },
        { label: '设置…', accelerator: 'Command+,', click: () => navigate({ kind: 'page', page: 'settings' }) },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${DISPLAY_NAME}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '显示全部' },
        { type: 'separator' },
        { label: `退出 ${DISPLAY_NAME}`, accelerator: 'Command+Q', click: () => quitApp() },
      ],
    }] : [{
      label: '文件',
      submenu: [
        { label: '记录…', accelerator: 'CommandOrControl+Shift+Space', click: () => quickCaptureItem({}) },
        { label: '检查更新…', click: () => state.updater && state.updater.checkManually() },
        { type: 'separator' },
        { label: `退出 ${DISPLAY_NAME}`, click: () => quitApp() },
      ],
    }]),
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '转到',
      submenu: [
        { label: '今天', accelerator: 'CommandOrControl+1', click: () => navigate({ page: 'dashboard', url: '/today' }) },
        { label: 'Inbox', accelerator: 'CommandOrControl+2', click: () => navigate({ page: 'dialogue', url: '/inbox?tab=dialogue' }) },
        { label: '客户', accelerator: 'CommandOrControl+3', click: () => navigate({ page: 'customers', url: '/customers' }) },
        { label: '日历', accelerator: 'CommandOrControl+5', click: () => navigate({ page: 'calendar', url: '/calendar' }) },
        { label: '设置', accelerator: 'CommandOrControl+4', click: () => navigate({ page: 'settings', url: '/settings' }) },
        { type: 'separator' },
        {
          label: '固定客户',
          submenu: pinMenuItems(),
        },
      ],
    },
    {
      label: '查看',
      submenu: [
        { role: 'reload', label: '重新载入' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        ...(process.env.TROSA_DEBUG === '1'
          ? [{ role: 'toggleDevTools', label: '开发者工具' }]
          : []),
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭窗口' },
        ...(isMac ? [{ role: 'front', label: '前置全部窗口' }] : []),
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

function registerShortcuts() {
  const ok = globalShortcut.register('CommandOrControl+Shift+Space', () => quickCaptureItem({}));
  if (!ok) log('quick capture shortcut unavailable');
}

function registerIpc() {
  const ses = appSession();
  ipcMain.handle('app:base-url', () => BASE_URL);
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('notify:permission', () => (typeof Notification === 'function' && Notification.isSupported()));
  ipcMain.handle('external:gmail-authorize', () => state.external.startAuthorize());
  ipcMain.handle('external:workbuddy-login', (event, url) => state.external.startWorkbuddy(url));
  ipcMain.handle('external:open', (event, url) => {
    openTarget(url);
    return true;
  });
  ipcMain.handle('customer:open-window', (event, id) => Boolean(openCustomerWindow(id)));
  ipcMain.handle('customer:toggle-pin', (event, id, name) => togglePin(id, name));
  ipcMain.handle('downloads:open-folder', () => state.downloads.openDirectory());
  ipcMain.handle('downloads:reveal', (event, index) => state.downloads.openRecent(index));
  ipcMain.handle('quick:open', (event, seed) => {
    quickCaptureItem(seed || {});
    return true;
  });
  ipcMain.handle('quick:close', () => {
    if (state.quick) state.quick.close();
    return true;
  });
  // 快速记录窗在调 AI / 保存时不该因为失焦被藏起来。
  ipcMain.on('quick:busy', (event, value) => {
    if (state.quick && typeof state.quick.setBusy === 'function') state.quick.setBusy(Boolean(value));
  });
  ipcMain.handle('capture:customers', (event, term) => service.fetchCustomers(ses, BASE_URL, term));
  ipcMain.handle('capture:customers-by-ids', (event, ids) => service.customersByIds(ses, BASE_URL, ids));
  ipcMain.handle('capture:analyze', (event, body) => service.analyzeReply(ses, BASE_URL, body));
  ipcMain.handle('capture:save', (event, payload) => {
    const body = payload || {};
    const customerId = Number(body.customerId);
    if (!(customerId > 0)) return { ok: false, error: '请先选择客户' };
    let follow;
    try {
      follow = core.buildFollowPayload(body);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    const saved = service.saveFollow(ses, BASE_URL, customerId, follow);
    return saved.then((result) => {
      if (result && result.ok !== false && state.quick && typeof state.quick.notifySaved === 'function') {
        state.quick.notifySaved();
      }
      return result;
    });
  });
  ipcMain.handle('capture:upload-image', (event, customerId, image) => service.uploadCaptureImage(ses, BASE_URL, customerId, image));
  ipcMain.handle('capture:read-clipboard-text', () => clipboard.readText());
  ipcMain.handle('capture:read-clipboard-image', () => {
    const image = clipboard.readImage();
    if (!image || image.isEmpty()) return '';
    const size = image.getSize();
    if (size.width * size.height > 12 * 1000 * 1000) {
      return image.resize({ width: 1400 }).toDataURL();
    }
    return image.toDataURL();
  });
  ipcMain.on('page:injected', () => log('page injected'));
  ipcMain.on('app:session-changed', (event, loggedIn) => {
    log(`session ${loggedIn ? 'in' : 'out'}`);
    if (!loggedIn && event.sender === state.win?.webContents) clearCaptureOnLogout();
    if (loggedIn) {
      pollOnce();
    } else if (state.notifier) {
      // 退出登录：角标和已通知记录都要立刻清掉，别留上一个账号的数字。
      state.loginKey = 'out';
      state.lastPoll = null;
      state.notifier.apply({ loggedIn: false }, () => '');
    }
  });
  ipcMain.handle('app:open-at-login', (event, enabled) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled), openAsHidden: true });
    return app.getLoginItemSettings().openAtLogin;
  });
  ipcMain.handle('app:open-at-login-status', () => app.getLoginItemSettings().openAtLogin);
  ipcMain.handle('app:refresh-now', async () => {
    const result = await pollOnce();
    return {
      ...result,
      pending: core.inboxBadgeCount(state.lastPoll?.counts),
      counts: (state.lastPoll || {}).counts || {},
      reminders: ((state.lastPoll || {}).reminders || []).length,
    };
  });
  ipcMain.handle('app:open-offline-help', () => {
    dialog.showMessageBox(state.win || undefined, {
      type: 'info',
      title: '连接帮助',
      message: '桌面端必须连上服务器才能读写客户资料。',
      detail: `请检查网络或 VPN 后点“重试”。服务器地址：${BASE_URL}`,
      buttons: ['知道了'],
    });
  });
  ipcMain.handle('updater:check', () => (state.updater ? state.updater.checkManually() : null));
}

function deepLinkFromArgv(argv) {
  const links = (argv || []).filter((arg) => String(arg).startsWith('trosa://'));
  const link = links.find((arg) => !core.isAuthCompletionLink(arg));
  return link ? core.routeFromUrl(link, BASE_URL) : null;
}

/**
 * 启动参数里带着授权回跳（Windows 上 App 没开着时，浏览器会把整个程序重新
 * 唤起来）。只认回跳，不做跳页：授权结果由 external.handleCompletion 读回来。
 */
function deepLinkAuthFromArgv(argv) {
  const link = (argv || []).find((arg) => core.isAuthCompletionLink(arg));
  return link ? String(link) : '';
}

function quitApp() {
  state.quitting = true;
  stopPolling();
  globalShortcut.unregisterAll();
  if (state.quick) state.quick.destroy();
  app.quit();
}

async function bootstrap() {
  Menu.setApplicationMenu(buildApplicationMenu());
  // 浏览器授权完回到 App 用的是 trosa:// 链接；开发时 Electron 自己也是那个
  // 可执行文件，所以只在打包后注册系统协议，避免抢掉别人的 trosa://。
  if (app.isPackaged) app.setAsDefaultProtocolClient('trosa');
  if (process.platform === 'darwin') {
    app.setAboutPanelOptions({
      applicationName: DISPLAY_NAME,
      applicationVersion: app.getVersion(),
      copyright: '团队内部使用',
    });
  }
  state.downloads = new Downloads({
    directory: downloadsDir,
    notify: (title, body) => {
      if (typeof Notification === 'function' && Notification.isSupported() && !IS_E2E) {
        new Notification({ title, body, silent: true }).show();
      }
    },
    onDone: () => {
      rebuildTrayMenu();
      setTimeout(pollOnce, 1500);
    },
  });
  configureSession();
  // 本机试用：把这一版前端（app/static）盖在正式站点的页面和静态资源上，
  // 其他请求照常走正式服务。未指定目录、或打包时没带前端时什么都不做。
  const localUiDir = resolveLocalUiDir();
  if (localUiDir) {
    try {
      state.localUi = installLocalUi({
        session: appSession(),
        staticDir: localUiDir,
        baseUrl: BASE_URL,
        log,
      });
    } catch (error) {
      log(`local ui install failed: ${error && error.message}`);
    }
  }

  state.notifier = new Notifier({
    app,
    baseUrl: BASE_URL,
    badge: {
      set: (count) => {
        const value = Number(count) || 0;
        if (process.platform === 'darwin' && app.dock) {
          app.dock.setBadge(value > 0 ? String(value) : '');
        }
        if (state.win && !state.win.isDestroyed()) {
          state.win.setOverlayIcon(value > 0 ? badgeOverlay(value) : null, value > 0 ? `${value} 项待处理` : '');
        }
      },
    },
    onClick: (route) => navigate(route),
    log,
  });

  state.external = new ExternalFlows({
    authDir: path.join(userDataDir, 'auth'),
    baseUrl: BASE_URL,
    session: appSession(),
    openExternal: (url, options) => openTarget(url, options),
    getMainWindow: () => state.win,
    log,
  });

  const restorePage = deepLinkArgvPage();
  createMainWindow({ restorePage });
  // App 没开着时被授权回跳唤起：窗口加载完再把结果读回来，别当成一次普通跳页。
  const pendingAuth = deepLinkAuthFromArgv(process.argv);
  if (pendingAuth && state.win && !state.win.isDestroyed()) {
    state.win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        if (state.external) state.external.handleCompletion(pendingAuth);
      }, 1200);
    });
  }
  if (!NO_TRAY) createTray();
  registerIpc();
  registerShortcuts();

  state.updater = new Updater({
    app,
    log,
    notify: (title, body) => {
      if (state.win && !state.win.isDestroyed()) {
        state.win.webContents.executeJavaScript(
          `window.showToast && window.showToast(${JSON.stringify(body)}, 'info'); true;`
        ).catch(() => {});
      }
    },
  });
  setTimeout(() => state.updater.start(), 8000);
  startPolling();

  app.on('second-instance', (event, argv) => {
    showMainWindow();
    // Windows 的授权回跳只会走这里（没有 open-url），要先认出来交给授权流程，
    // 不能当成普通页面跳转，否则浏览器授权完 App 只会回到首页。
    const completion = deepLinkAuthFromArgv(argv);
    if (completion && state.external) {
      state.external.handleCompletion(completion);
      return;
    }
    const route = core.routeFromUrl((argv || []).find((arg) => String(arg).startsWith('trosa://')) || '', BASE_URL);
    if (route) navigate(route);
  });
}

/**
 * 本机新版前端目录。TROSA_LOCAL_UI 显式指定（0 关闭）；打包后如果资源里带了
 * frontend/，默认启用（仅供个人试用构建，正式发布不带这个目录）。
 */
function resolveLocalUiDir() {
  const explicit = String(process.env.TROSA_LOCAL_UI || '').trim();
  if (explicit === '0' || explicit === 'off' || explicit === 'false') return '';
  if (explicit) return path.resolve(explicit);
  if (typeof process.resourcesPath === 'string' && app.isPackaged) {
    if (process.env.TROSA_LOCAL_UI === undefined) {
      const bundled = path.join(process.resourcesPath, 'frontend');
      if (fs.existsSync(path.join(bundled, 'index.html'))) return bundled;
    }
  }
  return '';
}

/** 打包后二进制被 trosa:// 链接唤起时，argv 里带着要去的页面。 */
function deepLinkArgvPage() {
  const route = deepLinkFromArgv(process.argv);
  return route && route.url ? `${BASE_URL}${route.url}` : '';
}

app.whenReady().then(bootstrap).catch((error) => {
  log(`bootstrap failed ${error && error.stack}`);
  if (!IS_E2E) dialog.showErrorBox('桌面端启动失败', String(error && error.message ? error.message : error));
  app.quit();
});

app.on('window-all-closed', () => {
  // 托盘常驻：关窗不退出（macOS / Windows 一致）。
});

// 主窗口和快速记录窗都拦了 close 改成隐藏；真正退出时必须先把它们解开，
// 否则 app.quit() 会被自己的 close 处理卡住，退不出去。
app.on('before-quit', () => {
  state.quitting = true;
  stopPolling();
  globalShortcut.unregisterAll();
  if (state.quick) state.quick.destroy();
  for (const win of state.customerWindows.values()) {
    if (!win.isDestroyed()) win.destroy();
  }
  state.customerWindows.clear();
});

app.on('activate', () => showMainWindow());

app.on('open-url', (event, url) => {
  event.preventDefault();
  if (url.startsWith('trosa://') && state.external) state.external.handleCompletion(url);
  else {
    const route = core.routeFromUrl(url, BASE_URL);
    if (route) navigate(route);
  }
  showMainWindow();
});

module.exports = { state };
