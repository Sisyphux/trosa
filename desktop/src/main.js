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
  dialog, clipboard, nativeImage, ipcMain, screen, powerMonitor,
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
const { LastPage } = require('./last-page');
const { createDiagnostics } = require('./diagnostics');
const { badgeOverlayPng } = require('./badge');

const APP_NAME = 'Trosa'; // Keep existing local storage and download paths.
const CHANNEL = core.resolveChannel(process.env);
const DISPLAY_NAME = CHANNEL.displayName;
const BASE_URL = core.resolveBaseUrl(process.env);
const IS_E2E = process.env.TROSA_E2E === '1';
const POLL_INTERVAL_MS = Math.max(15000, Number(process.env.TROSA_POLL_INTERVAL_MS) || 45000);
const NO_TRAY = process.argv.includes('--no-tray');

// 同一个数据目录只跑一个 App。必须在 ready 之前拿到锁，第二个实例直接退出。
//
// 数据目录刻意叫 "Trosa Desktop" 而不是 productName：服务器的部署脚本和日志
// 早就占着 %APPDATA%\Trosa（同样是 ~/Library/Application Support/Trosa），
// 客户端不该往里塞 Cookies 和缓存。测试版用单独的 "Trosa Desktop Dev"，
// 两个通道可以同时运行，登录态、窗口位置、草稿互不串。
const userDataDir = process.env.TROSA_DATA_DIR
  ? path.resolve(process.env.TROSA_DATA_DIR)
  : path.join(app.getPath('appData'), CHANNEL.dataFolder);
fs.mkdirSync(userDataDir, { recursive: true });
app.setPath('userData', userDataDir);
app.setAppUserModelId(CHANNEL.appId);
const diagnostics = createDiagnostics(path.join(userDataDir, 'logs', 'desktop.log'));
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const downloadsDir = process.env.TROSA_DOWNLOAD_DIR
  ? path.resolve(process.env.TROSA_DOWNLOAD_DIR)
  : path.join(app.getPath('downloads'), CHANNEL.downloadFolder);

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
  pollPaused: false,
  lastPoll: null,
  lastActiveAt: Date.now(),
  quitting: false,
  cleanedUp: false,
  pendingUpdateRestart: false,
  systemShutdown: false,
  openedExternal: [],
  startHidden: false,
  traySignature: '',
  trayHintChecked: false,
  lastPage: null,
  quitConfirm: null,
  unresponsiveConfirm: null,
  shortcutRegistered: false,
  captureAccelerator: CHANNEL.captureShortcuts[0],
  childWindows: new Set(),
  logRing: [],
  e2eQuitDecision: 'cancel',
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
    requestQuit: () => requestQuit(),
    unsavedWindows: () => unsavedWindows(),
    setQuitConfirm: (fn) => { state.quitConfirm = typeof fn === 'function' ? fn : null; },
    setUnresponsiveConfirm: (fn) => { state.unresponsiveConfirm = typeof fn === 'function' ? fn : null; },
    handleDeepLink: (url) => handleDeepLink(String(url || '')),
    recoverAfterWake: () => recoverAfterWake(),
    badgeOverlayPng,
  };
}

function log(message) {
  const line = String(message);
  state.logRing.push(`${new Date().toISOString()} ${line}`);
  if (state.logRing.length > 300) state.logRing.splice(0, state.logRing.length - 300);
  if (IS_E2E || process.env.TROSA_DEBUG === '1') console.log(`[trosa] ${line}`);
}

function flushLog() {
  try {
    const file = path.join(userDataDir, 'logs', 'last-run.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, state.logRing.join('\n') + '\n', 'utf8');
  } catch (error) {
    // 诊断日志写不进去不影响退出。
  }
}

function iconPath(name) {
  const candidates = [
    path.join(__dirname, '..', 'build', 'icons', name),
    path.join(process.resourcesPath || '', 'icons', name),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

function appIcon() {
  let image = nativeImage.createFromPath(iconPath(CHANNEL.icon));
  if (image.isEmpty() && CHANNEL.icon !== 'icon.png') image = nativeImage.createFromPath(iconPath('icon.png'));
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

/** macOS 上 Cmd+H 隐藏后，窗口再 show 也得先把 App 本身露出来。 */
function revealApp() {
  if (process.platform === 'darwin' && typeof app.show === 'function') {
    try { app.show(); } catch (error) { /* 老版本没有 app.show 就跳过 */ }
  }
}

/** 静默通知（下载完成、页面崩溃提示）：同时持有引用，点一下能回到对应位置。 */
function showQuietNotification(title, body, onClick) {
  if (IS_E2E) return null;
  if (typeof Notification !== 'function' || !Notification.isSupported()) return null;
  try {
    const notification = new Notification({ title, body, silent: true });
    if (!state.quietNotifications) state.quietNotifications = new Set();
    state.quietNotifications.add(notification);
    const release = () => state.quietNotifications.delete(notification);
    notification.on('close', release);
    notification.on('failed', release);
    notification.on('click', () => {
      release();
      if (typeof onClick === 'function') onClick();
    });
    notification.show();
    return notification;
  } catch (error) {
    return null;
  }
}

function openAtLoginStatus() {
  if (CHANNEL.id === 'dev') return false;
  try {
    const settings = app.getLoginItemSettings(core.loginItemQueryOptions(process.platform, process.execPath));
    return Boolean(settings.openAtLogin);
  } catch (error) {
    return false;
  }
}

function setOpenAtLogin(enabled) {
  if (CHANNEL.id === 'dev') {
    log('login item skipped (dev channel)');
    return false;
  }
  try {
    app.setLoginItemSettings(core.loginItemSetOptions(process.platform, enabled));
  } catch (error) {
    log(`set login item failed ${error && error.message}`);
  }
  rebuildTrayMenu();
  return openAtLoginStatus();
}

/** Windows 关窗进托盘后花一次气泡说一声，免得以为程序退出了。 */
function maybeShowTrayHint() {
  if (state.trayHintChecked) return;
  state.trayHintChecked = true;
  if (process.platform !== 'win32' || IS_E2E || !state.tray) return;
  const flag = path.join(userDataDir, 'tray-hint-shown');
  try {
    if (fs.existsSync(flag)) return;
    fs.writeFileSync(flag, String(Date.now()), 'utf8');
  } catch (error) {
    return;
  }
  try {
    state.tray.displayBalloon({
      title: DISPLAY_NAME,
      content: '操作台还在后台运行。点右下角托盘图标可以重新打开，右键可以退出。',
    });
  } catch (error) {
    // 系统不支持气泡时静默跳过。
  }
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

const UNSAVED_CHECK = `(() => {
  try {
    if (window.deskAgenda?.dirty() || (typeof dialogueDrafts !== 'undefined' && Object.keys(dialogueDrafts).length)) return true;
    if (typeof modalNeedsUnsavedGuard !== 'function' || typeof customerModalIsDirty !== 'function') return false;
    return Array.from(document.querySelectorAll('.modal-overlay.show')).some(
      (modal) => modalNeedsUnsavedGuard(modal.id) && customerModalIsDirty(modal.id)
    );
  } catch (error) { return false; }
})()`;

/** 有可用窗口就当父窗口弹框，没有（或已销毁）就退回独立弹框。 */
function messageBox(parent, options) {
  const host = parent && !parent.isDestroyed() ? parent : null;
  return host ? dialog.showMessageBox(host, options) : dialog.showMessageBox(options);
}

function wireUnresponsive(win, label) {
  let asking = false;
  win.on('unresponsive', () => {
    diagnostics.warn(`unresponsive ${label || ''}`);
    log(`window unresponsive ${label || ''}`);
    if (state.quitting || asking) return;
    asking = true;
    let prompt;
    if (typeof state.unresponsiveConfirm === 'function') {
      prompt = Promise.resolve(state.unresponsiveConfirm(win));
    } else if (IS_E2E) {
      prompt = Promise.resolve(false);
    } else {
      prompt = messageBox(win, {
        type: 'warning',
        title: '页面无响应',
        message: '页面暂时没有响应',
        detail: '可以再等一会儿；重新载入会丢掉还没保存的修改。',
        buttons: ['继续等待', '重新载入'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }).then((result) => result.response === 1);
    }
    prompt.then((reload) => {
      asking = false;
      if (reload && !state.quitting && !win.isDestroyed()) {
        diagnostics.warn('unresponsive reload');
        win.webContents.reload();
      }
    }).catch(() => { asking = false; });
  });
}

/**
 * 同一个页面在两分钟内连续崩溃三次以上就停掉自动刷新，
 * 改成一张说明页，让用户决定什么时候重试，避免死循环空转。
 */
function wireCrashGuard(webContents) {
  let crashes = [];
  webContents.on('did-finish-load', () => {
    if (isOurUrl(webContents.getURL())) crashes = [];
  });
  webContents.on('render-process-gone', (event, details) => {
    if (!details || details.reason === 'clean-exit' || state.quitting) return;
    const now = Date.now();
    crashes = crashes.filter((at) => now - at < 120000);
    crashes.push(now);
    diagnostics.error(`renderer gone ${details.reason} exit=${details.exitCode} count=${crashes.length}`);
    log(`renderer gone ${details.reason}`);
    if (webContents.isDestroyed()) return;
    const win = BrowserWindow.fromWebContents(webContents);
    if (crashes.length <= 3) {
      const delay = crashes.length === 1 ? 0 : 800 * crashes.length;
      setTimeout(() => {
        if (!webContents.isDestroyed() && !state.quitting) webContents.reload();
      }, delay);
      if (crashes.length === 1 && win && !IS_E2E && typeof Notification === 'function' && Notification.isSupported()) {
        showQuietNotification('页面意外退出', '已自动重新载入，刚才没保存的修改可能需要重填。', win ? () => {
          if (win && !win.isDestroyed()) { win.show(); win.focus(); }
        } : null);
      }
      return;
    }
    showCrashPage(webContents);
  });
}

function showCrashPage(webContents) {
  if (webContents.isDestroyed()) return;
  const win = BrowserWindow.fromWebContents(webContents);
  const current = webContents.getURL() || '';
  const target = isOurUrl(current) ? current : core.pageUrl(BASE_URL, 'dashboard');
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>页面意外退出</title>
<style>
  body { min-height:100vh; margin:0; display:grid; place-items:center; background:#fff;
         color:#111; font:16px/1.6 "PingFang SC","Microsoft YaHei UI",system-ui,sans-serif; }
  main { width:min(380px,82vw); padding:24px 0; }
  h1 { margin:0 0 10px; font-size:24px; line-height:1.25; }
  p { margin:0; color:#444; }
  .row { margin-top:24px; }
  button { border:0; background:#111; color:#fff; font:inherit; font-weight:550;
           padding:9px 18px; border-radius:5px; cursor:pointer; }
  button:hover { background:#333; }
</style></head>
<body><main>
  <h1>页面意外退出</h1>
  <p>这个页面连续崩溃了几次，先停在这里以免一直重试。</p>
  <p>页面里没保存的内容可能已经丢失。</p>
  <div class="row"><button id="retry" type="button">重新载入</button></div>
</main>
<script>
  document.getElementById('retry').addEventListener('click', () => { location.href = ${JSON.stringify(target)}; });
  document.getElementById('retry').focus();
</script>
</body></html>`;
  webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
}

function wireWebContents(webContents, { customerWindow = false, childWindow = false } = {}) {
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
      if (!customerWindow && !childWindow && /^\/customers\/\d+\/?(\?|$)/.test(new URL(url).pathname)) {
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
  // 退出已经确认过了：放行页面 beforeunload 的拦截，否则 app.quit() 会被静默取消。
  webContents.on('will-prevent-unload', (event) => {
    if (state.quitting) event.preventDefault();
  });
  // 断网重试页对所有窗口生效（主窗、客户窗、站内子窗）。
  webContents.on('did-fail-load', (event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    const win = BrowserWindow.fromWebContents(webContents);
    if (!win || win.isDestroyed()) return;
    log(`did-fail-load ${code} ${description}`);
    diagnostics.warn(`did-fail-load ${code} ${description}`);
    showRetryPage(win, failedUrl);
  });
  // 站内允许弹出的子窗也得挂上同一套闸门、右键菜单和崩溃恢复。
  if (!childWindow) {
    webContents.on('did-create-window', (child) => {
      if (!child || child.isDestroyed()) return;
      state.childWindows.add(child);
      wireWebContents(child.webContents, { childWindow: true });
      wireUnresponsive(child, 'child');
      child.on('closed', () => state.childWindows.delete(child));
      child.webContents.on('did-finish-load', () => {
        child.webContents.executeJavaScript(injectSource(), true).catch(() => {});
      });
      child.once('ready-to-show', () => {
        if (!child.isDestroyed()) child.show();
      });
    });
  }
  wireCrashGuard(webContents);
  webContents.on('dom-ready', () => {
    const win = BrowserWindow.fromWebContents(webContents);
    if (win && !childWindow) wireUnresponsiveOnce(win, customerWindow ? 'customer' : 'main');
  });
}

function wireUnresponsiveOnce(win, label) {
  if (!win || win.isDestroyed()) return;
  if (win.__trosaUnresponsiveWired) return;
  win.__trosaUnresponsiveWired = true;
  wireUnresponsive(win, label);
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
  win.on('focus', () => {
    state.lastActiveAt = Date.now();
    if (!state.cleanedUp && state.pollPaused === false && state.external) {
      // 回到工作台时如果之前因藏起来降频，尽快补一次。
      if (Date.now() - (state.lastPollAt || 0) > POLL_INTERVAL_MS) schedulePollSoon();
    }
    rebuildApplicationMenu();
  });
  win.once('ready-to-show', () => {
    if (state.startHidden && !IS_E2E) return;
    if (state.windowState.maximized()) win.maximize();
    win.show();
  });
  win.on('close', (event) => {
    if (state.quitting) return;
    event.preventDefault();
    win.hide();
    maybeShowTrayHint();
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
  const notePage = () => {
    if (!state.lastPage) return;
    const current = win.webContents.getURL();
    if (isOurUrl(current)) state.lastPage.note(current);
  };
  win.webContents.on('did-navigate', notePage);
  win.webContents.on('did-navigate-in-page', notePage);
  const restored = isOurUrl(restorePage || '') ? restorePage : (state.lastPage?.restoreUrl() || '');
  const target = restored || core.pageUrl(BASE_URL, 'dashboard');
  win.loadURL(target).catch((error) => log(`load failed ${error && error.message}`));
  return win;
}

function injectPageHelpers() {
  if (!state.win || state.win.isDestroyed()) return;
  state.win.webContents.executeJavaScript(injectSource(), true).catch((error) => {
    log(`inject failed ${error && error.message}`);
  });
  // 全局快捷键被别的程序占用时，页面加载完给一次提示，别让人一直按都没反应。
  if (!state.shortcutRegistered && !state.shortcutToastShown && !IS_E2E) {
    state.shortcutToastShown = true;
    setTimeout(() => {
      if (!state.win || state.win.isDestroyed()) return;
      state.win.webContents.executeJavaScript(
        `window.showToast && window.showToast('全局快捷键被其他程序占用，可从托盘或菜单“记录…”打开快速记录', 'info'); true;`
      ).catch(() => {});
    }, 1500);
  }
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
  // 每次进入重试页都换一个令牌：只有最新一轮探针还活着，旧探针立刻收手，
  // 否则反复失败会叠出多条探针链。
  const token = Symbol('retry');
  const retryState = { token, target: retryTarget, timer: null };
  win.__trosaRetry = retryState;
  const stillOffline = () => {
    if (win.isDestroyed() || win.__trosaRetry !== retryState) return false;
    if (win.webContents.getURL() !== offline) return false;
    return true;
  };
  // Keep the offline page disconnected. Only probe the configured site, and
  // never take over a window that has navigated away while the probe ran.
  async function probe() {
    retryState.timer = null;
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
    if (stillOffline()) retryState.timer = setTimeout(probe, 10000);
  }
  win.loadURL(offline).then(() => {
    if (stillOffline()) retryState.timer = setTimeout(probe, 6000);
  }).catch(() => {});
}

function openCustomerWindow(customerId) {
  const id = Number(customerId);
  if (!(id > 0)) return null;
  const existing = state.customerWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    revealApp();
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  }
  const source = BrowserWindow.getFocusedWindow() || state.win;
  const display = source && !source.isDestroyed()
    ? screen.getDisplayMatching(source.getBounds())
    : screen.getPrimaryDisplay();
  // 上次放这个客户窗的位置还能用就沿用，否则在工作区正中打开。
  const fallback = core.centeredWindowBounds(display.workArea, { width: 1180, height: 860 });
  const areas = screen.getAllDisplays().map((item) => item.workArea);
  const remembered = state.windowState.customerBounds(id);
  const placed = remembered ? core.clampWindowBounds(remembered, areas, fallback) : fallback;
  const win = new BrowserWindow({
    ...placed,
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
  state.windowState.trackCustomer(id, win);
  wireWebContents(win.webContents, { customerWindow: true });
  win.once('ready-to-show', () => {
    revealApp();
    if (!win.isDestroyed()) win.show();
  });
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
  state.lastActiveAt = Date.now();
  const current = win.webContents.getURL() || '';
  if (!current.startsWith(BASE_URL)) {
    win.loadURL(target).catch((error) => log(`navigate failed ${error && error.message}`));
  } else {
    // 已经在工作台里：用页面自己的路由跳，输入状态和滚动都不丢。
    const relative = route && route.kind === 'customer'
      ? `/customers/${route.customerId}`
      : (route && route.url) || '/today';
    win.webContents.executeJavaScript(
      `(() => { try { history.pushState({ trosaRoute: true, reminderId: ${Number(route?.reminderId) || 0} }, '', ${JSON.stringify(relative)}); ` +
      'window.dispatchEvent(new PopStateEvent("popstate", { state: { trosaRoute: true } })); } ' +
      `catch (error) { location.href = ${JSON.stringify(target)}; } })();`
    ).catch(() => win.loadURL(target).catch(() => {}));
  }
  revealApp();
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

function showMainWindow() {
  if (!state.win || state.win.isDestroyed()) createMainWindow();
  state.lastActiveAt = Date.now();
  revealApp();
  if (state.win.isMinimized()) state.win.restore();
  if (!state.win.isVisible()) {
    state.win.show();
    if (state.windowState.maximized()) state.win.maximize();
  }
  state.win.focus();
}

/* ---------------- 轮询：待办 / Inbox / 角标 ---------------- */

/** 窗口全藏起来且一阵没人用的时候降低轮询频率：后台常驻仍定时看，只是不每 45 秒都打接口。 */
function shouldSkipPoll() {
  if (state.pollPaused) return true;
  if (IS_E2E) return false;
  const visible = BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isVisible());
  if (visible) return false;
  if (Date.now() - state.lastActiveAt <= POLL_INTERVAL_MS * 2) return false;
  state.idleTicks = (state.idleTicks || 0) + 1;
  return state.idleTicks % 4 !== 0;
}

async function pollOnce(options) {
  if (state.pollBusy) return { busy: true };
  if (!(options && options.force) && shouldSkipPoll()) return { ok: false, skipped: true };
  state.pollBusy = true;
  try {
    state.lastPollAt = Date.now();
    const poll = await service.pollView(appSession(), BASE_URL, core.localDateString());
    if (!poll.ok) return { ok: false };
    // A partial failure is not a cleared queue. Keep the last successful snapshot.
    if (poll.loggedIn && state.lastPoll?.loggedIn) {
      if (poll.countsStatus !== 200) poll.counts = state.lastPoll.counts;
      if (poll.reminderStatus !== 200) poll.reminders = state.lastPoll.reminders;
    }
    if (!state.lastPoll && state.localUi) {
      diagnostics.info('local ui ready, session=' + (poll.loggedIn ? 'in' : 'out') +
        ', reminders=' + poll.reminderStatus + ', inbox=' + poll.countsStatus +
        ', shortcut=' + (state.shortcutRegistered ? state.captureAccelerator : 'unavailable'));
    }
    state.lastPoll = poll;
    if (!poll.loggedIn && state.loginKey === 'in') {
      clearCaptureOnLogout();
      if (state.external) state.external.clear();
    }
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
  state.lastActiveAt = Date.now();
  if (state.pollSoonTimer) return;
  state.pollSoonTimer = setTimeout(() => {
    state.pollSoonTimer = null;
    pollOnce();
  }, 1500);
}

/** 系统休眠期间别继续打接口；恢复后马上补一次并处理卡住的页面。 */
function pausePolling() {
  state.pollPaused = true;
}

async function recoverAfterWake() {
  state.pollPaused = false;
  state.lastActiveAt = Date.now();
  const windows = [];
  if (state.win && !state.win.isDestroyed()) windows.push(state.win);
  for (const win of state.customerWindows.values()) {
    if (win && !win.isDestroyed()) windows.push(win);
  }
  for (const win of state.childWindows) {
    if (win && !win.isDestroyed()) windows.push(win);
  }
  for (const win of windows) {
    if (win.__trosaWakeBusy || win.isDestroyed()) continue;
    const current = win.webContents.getURL() || '';
    if (!current.startsWith('data:text/html')) continue;
    const target = win.__trosaRetry && win.__trosaRetry.target;
    if (!target) continue;
    win.__trosaWakeBusy = true;
    try {
      const response = await appSession().fetch(target, {
        method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(6000),
      });
      if (response.status > 0 && response.status < 500 && !win.isDestroyed()) {
        if ((win.webContents.getURL() || '').startsWith('data:text/html')) await win.loadURL(target);
      }
    } catch (error) {
      // 还没联网就留在重试页，重试页自己的探针会继续试。
    } finally {
      win.__trosaWakeBusy = false;
    }
  }
  if (!state.pollPaused && state.win) pollOnce({ force: true });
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

function broadcastCustomersChanged(id, token, completed, label) {
  for (const win of [state.win, ...state.customerWindows.values()]) {
    if (win && !win.isDestroyed()) win.webContents.send('capture:saved', id, token, win === state.win ? completed : null, label || '');
  }
  // The quick capture window already removes its own card; echo the event so
  // it can re-read pending suggestions without reloading from scratch.
  const quick = state.quick?.win;
  if (quick && !quick.isDestroyed()) {
    quick.webContents.send('capture:saved', Number(id), token || '', null, label || '');
  }
  setTimeout(pollOnce, 1200);
}

function quickCaptureItem(seed) {
  state.lastActiveAt = Date.now();
  if (!state.quick) {
    state.quick = new QuickCapture({
      app,
      baseUrl: BASE_URL,
      dataDir: userDataDir,
      icon: appIcon(),
      openExternal: openTarget,
      onSaved: (id, token, completed) => broadcastCustomersChanged(id, token, completed, '已记录'),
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
    { label: '记录…', accelerator: state.captureAccelerator, click: () => quickCaptureItem({}) },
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
          { label: '在文件夹中显示最近下载', click: () => state.downloads.revealRecent(0) },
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
    checked: openAtLoginStatus(),
    click: (item) => setOpenAtLogin(item.checked),
  });
  template.push(updateMenuState());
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

/** 托盘菜单内容签名：同样的内容不重复 setContextMenu，免得打断用户正开着的菜单。 */
function traySignature() {
  const poll = state.lastPoll || {};
  const today = core.localDateString();
  const reminders = Array.isArray(poll.reminders) ? poll.reminders : [];
  const due = reminders.filter((item) => String(item.remind_date || '').slice(0, 10) === today).length;
  const overdue = reminders.filter((item) => {
    const date = String(item.remind_date || '').slice(0, 10);
    return date && date < today;
  }).length;
  const recent = ((state.downloads && state.downloads.recent) || []).slice(0, 5).map((entry) => entry.path);
  const updateReady = state.updater && typeof state.updater.readyInfo === 'function'
    ? state.updater.readyInfo()
    : { ready: false };
  return JSON.stringify({
    due,
    overdue,
    inbox: core.inboxBadgeCount(poll.counts),
    pinned: state.pins.list().map((row) => `${row.id}:${row.name || ''}`),
    recent,
    login: openAtLoginStatus(),
    shortcut: state.captureAccelerator,
    update: updateReady.ready ? updateReady.version : '',
  });
}

function rebuildTrayMenu() {
  if (!state.tray || state.tray.isDestroyed()) return;
  const signature = traySignature();
  if (signature !== state.traySignature) {
    state.traySignature = signature;
    state.tray.setContextMenu(buildTrayMenu());
  }
  const inbox = core.inboxBadgeCount((state.lastPoll || {}).counts);
  const reminders = ((state.lastPoll || {}).reminders || []).length;
  const total = inbox + reminders;
  state.tray.setToolTip(`${DISPLAY_NAME}${total ? ` · 待处理 ${total}` : ''}`);
  if (process.platform === 'darwin') state.tray.setTitle(total > 0 ? String(total) : '');
}

function createTray() {
  const template = nativeImage.createFromPath(iconPath('trayTemplate.png'));
  let trayImage;
  if (process.platform === 'darwin') {
    trayImage = template.isEmpty() ? appIcon() : template.resize({ width: 18, height: 18 });
    if (trayImage && !trayImage.isEmpty() && typeof trayImage.setTemplateImage === 'function') {
      trayImage.setTemplateImage(true);
    }
  } else {
    // Windows 托盘只有 16px，彩色应用图标缩一下才看得清；模板图在浅色任务栏上会看不见。
    const colorful = appIcon();
    trayImage = colorful && !colorful.isEmpty()
      ? colorful.resize({ width: 16, height: 16 })
      : (template.isEmpty() ? undefined : template.resize({ width: 16, height: 16 }));
  }
  state.tray = new Tray(trayImage);
  state.tray.setToolTip(DISPLAY_NAME);
  if (process.platform !== 'darwin') state.tray.on('click', () => showMainWindow());
  state.tray.on('double-click', () => showMainWindow());
  state.traySignature = traySignature();
  state.tray.setContextMenu(buildTrayMenu());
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
  try {
    const image = nativeImage.createFromBuffer(badgeOverlayPng(count));
    return image && !image.isEmpty() ? image : null;
  } catch (error) {
    return null;
  }
}

/** 当前窗口放进所在显示器的左/右半屏。 */
function snapActiveWindow(side) {
  const win = BrowserWindow.getFocusedWindow() || state.win;
  if (!win || win.isDestroyed()) return false;
  const display = screen.getDisplayMatching(win.getBounds());
  const bounds = core.halfWindowBounds(display.workArea, side);
  if (!bounds) return false;
  if (win.isFullScreen()) win.setFullScreen(false);
  if (win.isMaximized()) win.unmaximize();
  win.setBounds(bounds);
  return true;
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

/** 在主窗口里弹一条提示。 */
function injectToast(body, type = 'info') {
  if (!state.win || state.win.isDestroyed()) return;
  const text = JSON.stringify(String(body || ''));
  const script = `window.showToast && window.showToast(${text}, ${JSON.stringify(type)}); true;`;
  state.win.webContents.executeJavaScript(script).catch(() => {});
}

/** 下载好的新版落成页面底部一条，带版本号；页面没开就等下次打开时再出现。 */
function showUpdateReadyBar(version) {
  if (!state.win || state.win.isDestroyed()) return;
  const text = JSON.stringify(String(version || ''));
  state.win.webContents
    .executeJavaScript(`window.showDesktopUpdateBar && window.showDesktopUpdateBar(${text}); true;`)
    .catch(() => {});
}

async function checkUpdatesFromMenu() {
  if (!state.updater) return;
  try {
    const result = await state.updater.checkManually();
    if (!result) return;
    if (!result.ok) injectToast(result.message || '暂时无法检查更新', 'error');
    else if (result.ready) showUpdateReadyBar(result.version);
    else if (result.message) injectToast(result.message, 'info');
  } catch (error) {
    log(`check updates failed ${error && error.message}`);
    injectToast('检查更新失败，稍后再试', 'error');
  }
}

/** 菜单里常显当前版本；新版就绪时这一项直接变成「重启并更新到 X」。 */
function updateMenuState() {
  const info = state.updater && typeof state.updater.readyInfo === 'function'
    ? state.updater.readyInfo()
    : { ready: false };
  if (info.ready) {
    return {
      label: `重启并更新到 ${info.version}…`,
      click: () => {
        installReadyUpdate().then((result) => {
          if (result && !result.ok && result.message) injectToast(result.message, 'error');
        }).catch(() => injectToast('启动更新失败，请稍后再试', 'error'));
      },
    };
  }
  return { label: `检查更新…（当前 ${app.getVersion()}）`, click: () => checkUpdatesFromMenu() };
}

function buildApplicationMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: DISPLAY_NAME,
      submenu: [
        { role: 'about', label: `关于 ${DISPLAY_NAME}` },
        updateMenuState(),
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
        { label: '记录…', accelerator: state.captureAccelerator, click: () => quickCaptureItem({}) },
        updateMenuState(),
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
        { label: '今日', accelerator: 'CommandOrControl+1', click: () => navigate({ page: 'dashboard', url: '/today' }) },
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
        { label: '左半屏', click: () => snapActiveWindow('left') },
        { label: '右半屏', click: () => snapActiveWindow('right') },
        { type: 'separator' },
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭窗口' },
        ...(isMac ? [{ role: 'front', label: '前置全部窗口' }] : []),
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

const CAPTURE_SHORTCUTS = CHANNEL.captureShortcuts;

function registerShortcuts() {
  state.shortcutRegistered = false;
  for (const accelerator of CAPTURE_SHORTCUTS) {
    try {
      if (globalShortcut.register(accelerator, () => quickCaptureItem({}))) {
        state.captureAccelerator = accelerator;
        state.shortcutRegistered = true;
        break;
      }
    } catch (error) {
      log(`shortcut register failed ${error && error.message}`);
    }
  }
  if (!state.shortcutRegistered) {
    state.captureAccelerator = CAPTURE_SHORTCUTS[0];
    log('quick capture shortcut unavailable');
    diagnostics.warn('global shortcut unavailable');
  }
  rebuildApplicationMenu();
  rebuildTrayMenu();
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
  ipcMain.handle('downloads:reveal', (event, index) => state.downloads.revealRecent(index));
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
  // Bind the chat and its retry cache to this capture window only. Logout destroys it.
  ipcMain.handle('capture:chat', async (event, op, args) => {
    const quick = state.quick;
    if (!quick || event.sender !== quick.win?.webContents || event.senderFrame !== event.sender.mainFrame) {
      return { ok:false, code:'forbidden', error:'请在记录小窗打开客户对话' };
    }
    quick.chat ||= require('./capture-chat').createCaptureChat(ses, BASE_URL);
    const result = await quick.chat(op, args);
    if (op === 'decide' && result?.ok) {
      broadcastCustomersChanged(Number(args.customerId), result.undo_token || '', null,
        args?.action === 'ignore' ? 'AI 建议已忽略' : 'AI 建议已保存');
    }
    return result;
  });
  ipcMain.handle('capture:contract', () => 'explicit-v1');
  ipcMain.handle('capture:read', async (event, id, section) => {
    if (event.sender !== state.quick?.win?.webContents || !Number.isSafeInteger(id) || id <= 0) return null;
    const suffix = { facts: '', tasks: '/tasks', mail: '/outreach' };
    if (!Object.hasOwn(suffix, section)) return null;
    const response = await service.requestJson(ses, BASE_URL + '/api/customers/' + id + suffix[section], { cache: 'no-store' });
    if (!response.ok || !response.payload) throw new Error(response.status === 401 ? '请先登录' : '读取失败');
    const data = response.payload;
    if (section !== 'facts') return data;
    if (Number(data.id) !== id) throw new Error('客户不匹配');
    const { name, company, country, website, profile, follow_history, outreach_emails, reminders, files, contacts } = data;
    return { id, name, company, country, website, profile, follow_history, outreach_emails, reminders, files, contacts };
  });
  ipcMain.handle('capture:preview', (event, id, fileId) => {
    if (event.sender !== state.quick?.win?.webContents || ![id,fileId].every(n => Number.isSafeInteger(n) && n > 0)) return;
    state.quick.preview(id, fileId);
  });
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
    return service.saveCaptureFollow(ses, BASE_URL, customerId, follow).then((result) => {
      if (result?.ok && event.sender === state.quick?.win?.webContents) {
        state.quick.notifySaved(customerId, result.result.undo_token, {
          id: result.result.completed_task?.id, content: result.result.activity?.content,
        });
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
  ipcMain.on('page:injected', (event) => {
    log('page injected');
    if (state.localUi && event.sender === state.win?.webContents) {
      event.sender.executeJavaScript("Boolean(window.deskAgenda && document.querySelector('#desktopCapture'))")
        .then(loaded => diagnostics.info('desktop agenda loaded=' + loaded)).catch(() => {});
    }
    // 页面重新加载后把已下载好的更新条补回来。
    if (state.updater && event.sender === state.win?.webContents) {
      const ready = state.updater.readyInfo ? state.updater.readyInfo() : { ready: false };
      if (ready.ready) showUpdateReadyBar(ready.version);
    }
  });
  ipcMain.on('app:session-changed', (event, loggedIn) => {
    log(`session ${loggedIn ? 'in' : 'out'}`);
    if (!loggedIn && event.sender === state.win?.webContents) {
      clearCaptureOnLogout();
      if (state.external) state.external.clear();
    }
    if (loggedIn) {
      pollOnce();
    } else if (state.notifier) {
      // 退出登录：角标和已通知记录都要立刻清掉，别留上一个账号的数字。
      state.loginKey = 'out';
      state.lastPoll = null;
      state.notifier.apply({ loggedIn: false }, () => '');
    }
  });
  ipcMain.handle('app:open-at-login', (event, enabled) => setOpenAtLogin(Boolean(enabled)));
  ipcMain.handle('app:open-at-login-status', () => openAtLoginStatus());
  ipcMain.handle('app:refresh-now', async () => {
    const result = await pollOnce({ force: true });
    return {
      ...result,
      pending: core.inboxBadgeCount(state.lastPoll?.counts),
      counts: (state.lastPoll || {}).counts || {},
      reminders: ((state.lastPoll || {}).reminders || []).length,
    };
  });
  ipcMain.handle('app:open-offline-help', () => {
    messageBox(state.win, {
      type: 'info',
      title: '连接帮助',
      message: '桌面端必须连上服务器才能读写客户资料。',
      detail: `请检查网络或 VPN 后点“重试”。服务器地址：${BASE_URL}`,
      buttons: ['知道了'],
    });
  });
  ipcMain.handle('updater:check', () => (state.updater ? state.updater.checkManually() : null));
  ipcMain.handle('updater:install', () => installReadyUpdate());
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
  requestQuit().catch((error) => log(`quit request failed ${error && error.message}`));
}

/** 工作台 / 客户窗 / 快速记录里还有没有没保存的内容。 */
async function unsavedWindows() {
  const dirty = [];
  const targets = [];
  if (state.win && !state.win.isDestroyed()) targets.push({ win: state.win, label: '工作台' });
  for (const [id, win] of state.customerWindows) {
    if (win && !win.isDestroyed()) targets.push({ win, label: win.__trosaCustomerName || `客户 ${id}` });
  }
  for (const item of targets) {
    if (!item.win.webContents || item.win.webContents.isDestroyed()) continue;
    try {
      const value = await item.win.webContents.executeJavaScript(UNSAVED_CHECK, true).catch(() => false);
      if (value) dirty.push({ win: item.win, label: item.label });
    } catch (error) {
      // 页面正在销毁或不可脚本化：当作没有未保存内容，不拦住退出。
    }
  }
  if (state.quick) {
    try {
      if (await state.quick.hasDraft()) dirty.push({ quick: true, label: '快速记录' });
    } catch (error) {
      // 同样不因为检查失败拦住退出。
    }
  }
  return dirty;
}

async function confirmDirtyQuit(dirty) {
  if (typeof state.quitConfirm === 'function') {
    try {
      return Boolean(await state.quitConfirm(dirty));
    } catch (error) {
      return false;
    }
  }
  if (IS_E2E) return state.e2eQuitDecision !== 'cancel';
  const labels = Array.from(new Set(dirty.map((item) => item.label))).join('、');
  const focused = BrowserWindow.getFocusedWindow();
  const parent = focused && !focused.isDestroyed() ? focused : state.win;
  const result = await messageBox(parent, {
    type: 'warning',
    title: '有未保存的内容',
    message: '还有修改没有保存',
    detail: `${labels}里有没保存的内容，现在退出会丢失这些修改。`,
    buttons: ['继续编辑', '仍然退出'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return result.response === 1;
}

function revealDirtyWindow(dirty) {
  const first = dirty[0];
  if (!first) return;
  if (first.quick) {
    if (state.quick && state.quick.win && !state.quick.win.isDestroyed()) {
      revealApp();
      if (state.quick.win.isMinimized()) state.quick.win.restore();
      state.quick.win.show();
      state.quick.win.focus();
    }
    return;
  }
  const win = first.win;
  if (win && !win.isDestroyed()) {
    revealApp();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

async function requestQuit() {
  if (state.quitting || state.quitChecking) return false;
  state.quitChecking = true;
  try {
    const dirty = await unsavedWindows();
    if (dirty.length && !(await confirmDirtyQuit(dirty))) {
      revealDirtyWindow(dirty);
      return false;
    }
    state.quitting = true;
    app.quit();
    return true;
  } finally {
    state.quitChecking = false;
  }
}

/** 立即重启并安装已经下载好的更新；先和普通退出一样拦一下没保存的内容。 */
async function installReadyUpdate() {
  const updater = state.updater;
  if (!updater) return { ok: false, message: '更新组件不可用' };
  const check = typeof updater.installReadyCheck === 'function' ? updater.installReadyCheck() : { ok: false };
  if (!check.ok) return check;
  if (state.quitting || state.quitChecking) return { ok: false, message: '正在退出，稍后再试' };
  state.quitChecking = true;
  try {
    const dirty = await unsavedWindows();
    if (dirty.length && !(await confirmDirtyQuit(dirty))) {
      revealDirtyWindow(dirty);
      return { ok: false, message: '还有没保存的内容，保存后再更新' };
    }
    state.quitting = true;
    state.pendingUpdateRestart = true;
    const started = updater.installNow();
    if (!started || !started.ok) {
      state.quitting = false;
      state.pendingUpdateRestart = false;
      return started || { ok: false, message: '启动更新失败，请稍后再试' };
    }
    if (process.platform === 'darwin') app.quit();
    return { ok: true, message: '正在重启更新…' };
  } finally {
    state.quitChecking = false;
  }
}

/** 退出前落盘和清理，只跑一次。 */
function shutdownCleanup() {
  if (state.cleanedUp) return;
  state.cleanedUp = true;
  // Mac 下载好的更新在退出后由独立脚本替换 App；系统关机途中不做替换。
  try {
    if (state.updater && typeof state.updater.finishQuit === 'function' && !state.systemShutdown) {
      state.updater.finishQuit({ relaunch: Boolean(state.pendingUpdateRestart) });
    }
  } catch (error) { /* 忽略 */ }
  try { stopPolling(); } catch (error) { /* 忽略 */ }
  try { globalShortcut.unregisterAll(); } catch (error) { /* 忽略 */ }
  try { if (state.updater && typeof state.updater.stop === 'function') state.updater.stop(); } catch (error) { /* 忽略 */ }
  try { if (state.external) state.external.stopWatching(); } catch (error) { /* 忽略 */ }
  try { state.windowState.flush(); } catch (error) { /* 忽略 */ }
  try { if (state.lastPage) state.lastPage.markClean(); } catch (error) { /* 忽略 */ }
  try { if (state.quick) state.quick.destroy(); } catch (error) { /* 忽略 */ }
  state.quick = null;
  for (const win of state.customerWindows.values()) {
    try { if (!win.isDestroyed()) win.destroy(); } catch (error) { /* 忽略 */ }
  }
  state.customerWindows.clear();
  for (const win of state.childWindows) {
    try { if (!win.isDestroyed()) win.destroy(); } catch (error) { /* 忽略 */ }
  }
  state.childWindows.clear();
  try { if (state.win && !state.win.isDestroyed()) state.win.destroy(); } catch (error) { /* 忽略 */ }
  state.win = null;
  try { diagnostics.info('quit'); } catch (error) { /* 忽略 */ }
  try { flushLog(); } catch (error) { /* 忽略 */ }
}

/** 外部链接 / 授权回跳进入 App 的统一入口。 */
function handleDeepLink(url) {
  const raw = String(url || '').trim();
  if (!raw) return;
  showMainWindow();
  if (core.isAuthCompletionLink(raw)) {
    if (state.external) state.external.handleCompletion(raw);
    return;
  }
  const route = core.routeFromUrl(raw, BASE_URL);
  if (route) navigate(route);
}

/** 第二次启动被单实例锁转过来：唤起窗口，有回跳/深链就跟着处理。 */
function handleSecondInstance(argv) {
  const list = Array.isArray(argv) ? argv : [];
  showMainWindow();
  // Windows 的授权回跳只会走这里（没有 open-url），要先认出来交给授权流程，
  // 不能当成普通页面跳转，否则浏览器授权完 App 只会回到首页。
  const completion = deepLinkAuthFromArgv(list);
  if (completion && state.external) {
    state.external.handleCompletion(completion);
    return;
  }
  const route = deepLinkFromArgv(list);
  if (route) navigate(route);
}

function wirePowerMonitor() {
  try {
    powerMonitor.on('suspend', () => {
      pausePolling();
      log('system suspend');
    });
    powerMonitor.on('lock-screen', () => {
      pausePolling();
    });
    powerMonitor.on('resume', () => {
      log('system resume');
      setTimeout(() => recoverAfterWake(), 1500);
    });
    powerMonitor.on('unlock-screen', () => {
      setTimeout(() => recoverAfterWake(), 600);
    });
    powerMonitor.on('shutdown', () => {
      state.systemShutdown = true;
    });
  } catch (error) {
    log(`power monitor unavailable ${error && error.message}`);
  }
  app.on('session-end', () => {
    state.systemShutdown = true;
  });
}

async function bootstrap() {
  diagnostics.info(`start ${app.getVersion()}${CHANNEL.id === 'dev' ? ' dev' : ''}`);
  const loginSettings = process.platform === 'darwin' ? app.getLoginItemSettings() : null;
  state.startHidden = core.shouldStartHidden({ platform: process.platform, argv: process.argv, loginSettings });
  state.lastPage = new LastPage(path.join(userDataDir, 'last-page.json'), BASE_URL);
  Menu.setApplicationMenu(buildApplicationMenu());
  // 浏览器授权完回到 App 用的是 trosa:// 链接；开发时 Electron 自己也是那个
  // 可执行文件，所以只在打包后注册系统协议，避免抢掉别人的 trosa://。
  if (app.isPackaged) app.setAsDefaultProtocolClient('trosa');
  if (process.platform === 'darwin') {
    const dockIcon = appIcon();
    if (dockIcon && app.dock) app.dock.setIcon(dockIcon);
    app.setAboutPanelOptions({
      applicationName: DISPLAY_NAME,
      applicationVersion: app.getVersion(),
      copyright: '团队内部使用',
    });
  }
  state.downloads = new Downloads({
    directory: downloadsDir,
    historyFile: path.join(userDataDir, 'downloads.json'),
    notify: (title, body, filePath) => {
      const onClick = title === '下载完成' && filePath
        ? () => {
            revealApp();
            shell.showItemInFolder(filePath);
          }
        : null;
      showQuietNotification(title, body, onClick);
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
    const preview = !app.isPackaged && !!process.env.TROSA_LOCAL_UI;
    try {
      state.localUi = installLocalUi({
        session: appSession(),
        staticDir: localUiDir,
        preview,
        baseUrl: BASE_URL,
        log,
      });
    } catch (error) {
      log(`local ui install failed: ${error && error.message}`);
    }
    if (preview && !state.localUi) {
      throw new Error('本机页面加载失败。请检查 desktop-ui 的 app/static 目录，未切换到线上页面。');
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
        if (process.platform === 'win32' && state.win && !state.win.isDestroyed() && typeof state.win.setOverlayIcon === 'function') {
          const overlay = value > 0 ? badgeOverlay(value) : null;
          state.win.setOverlayIcon(overlay, value > 0 ? `${value} 项待处理` : '');
        }
      },
    },
    onClick: (route) => {
      state.lastActiveAt = Date.now();
      navigate(route);
    },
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

  wirePowerMonitor();
  const restorePage = deepLinkArgvPage();
  // 带着 trosa:// 深链启动就是要让人看那一页，别藏在托盘里。
  if (restorePage) state.startHidden = false;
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
  registerIpc();
  registerShortcuts();
  if (!NO_TRAY) createTray();

  state.updater = new Updater({
    app,
    channel: CHANNEL.id,
    log,
    notify: (title, body, options) => {
      if (options && options.action === 'install') {
        showUpdateReadyBar(options.version);
        showQuietNotification(title, body, () => showMainWindow());
        rebuildApplicationMenu();
        rebuildTrayMenu();
        return;
      }
      injectToast(body, 'info');
    },
  });
  setTimeout(() => state.updater.start(), 8000);
  startPolling();
  bootstrapped = true;
  for (const url of pendingOpenUrls.splice(0)) {
    handleDeepLink(url);
  }
  for (const argv of pendingSecondInstances.splice(0)) {
    handleSecondInstance(argv);
  }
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

// macOS 冷启动时 open-url 可能在 ready 之前到达；Windows/Linux 的第二次启动
// 也可能更早。先记下来，bootstrap 完成后再处理，别丢深链也别在没初始化时报错。
let bootstrapped = false;
const pendingOpenUrls = [];
const pendingSecondInstances = [];

app.on('second-instance', (event, argv) => {
  if (!bootstrapped) {
    pendingSecondInstances.push(Array.isArray(argv) ? argv : []);
    return;
  }
  handleSecondInstance(argv);
});

app.on('open-url', (event, url) => {
  event.preventDefault();
  if (!bootstrapped) {
    pendingOpenUrls.push(String(url || ''));
    return;
  }
  handleDeepLink(url);
});

app.on('browser-window-focus', () => {
  state.lastActiveAt = Date.now();
});

app.whenReady().then(bootstrap).catch((error) => {
  log(`bootstrap failed ${error && error.stack}`);
  diagnostics.error(`bootstrap failed ${error && error.stack}`);
  if (!IS_E2E) dialog.showErrorBox('桌面端启动失败', String(error && error.message ? error.message : error));
  app.quit();
});

app.on('window-all-closed', () => {
  // 托盘常驻：关窗不退出（macOS / Windows 一致）。
});

// 主窗口和快速记录窗都拦了 close 改成隐藏；真正退出时必须先把它们解开，
// 否则 app.quit() 会被自己的 close 处理卡住，退不出去。
// 退出前先问一声有没有没保存的内容，用户取消就留在原地。
app.on('before-quit', (event) => {
  if (state.quitting || state.systemShutdown) {
    state.quitting = true;
    shutdownCleanup();
    return;
  }
  event.preventDefault();
  requestQuit().catch((error) => log(`quit check failed ${error && error.message}`));
});

app.on('activate', () => showMainWindow());

module.exports = { state };
