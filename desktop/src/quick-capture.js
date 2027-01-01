'use strict';

/**
 * 快速记录小窗：只负责窗口本身（建窗、定位、显示/隐藏、失焦收起、忙闲标记）。
 * 客户搜索 / AI 整理 / 保存等 IPC 都注册在主进程，这里不注册 ipcMain。
 */

const path = require('node:path');
const { BrowserWindow, screen } = require('electron');

const WIDTH = 760;
const HEIGHT = 550;
const EDGE = 16;
const HIDE_DELAY_MS = 120;

class QuickCapture {
  constructor({ app, baseUrl, dataDir, icon, onSaved, navigate, wireContextMenu, log, openExternal } = {}) {
    this.app = app || null;
    this.baseUrl = String(baseUrl || '');
    this.dataDir = dataDir || '';
    this.icon = icon;
    this.wireContextMenu = wireContextMenu;
    this.openExternal = openExternal;
    this.onSaved = typeof onSaved === 'function' ? onSaved : null;
    this.navigate = typeof navigate === 'function' ? navigate : null;
    this.log = typeof log === 'function' ? log : () => {};
    this.win = this.pendingSeed = null;
    this.pageReady = this.busy = this.destroyed = false;
    this.hideTimer = null;
  }

  /** 建窗；已经建过就复用，保证再按快捷键能秒开。 */
  ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.pageReady = false;
    const win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      minWidth: 360,
      minHeight: 286,
      show: false,
      frame: false,
      // A non-activating panel takes keyboard input without promoting the main window.
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      resizable: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: '#ffffff',
      icon: this.icon,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
      },
    });
    this.win = win;
    this.wireContextMenu?.(win.webContents);

    // 关窗只隐藏，除非实例正在销毁。
    win.on('close', (event) => {
      if (this.destroyed) return;
      event.preventDefault();
      this.hide();
    });
    win.on('closed', () => { if (this.win === win) this.win = null; });
    win.on('focus', () => this.clearHideTimer());
    win.on('blur', () => { if (!this.busy) this.hideSoon(); });
    // 小窗只能停在本地快速记录页；拖入文件或误点链接都不能把页面导航走。
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (this.openExternal && /^https?:\/\//i.test(String(url || ''))) this.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('did-start-loading', () => { this.pageReady = false; });
    win.webContents.on('did-finish-load', () => {
      this.pageReady = true;
      this.busy = false;
      if (!this.pendingSeed) return;
      const seed = this.pendingSeed;
      this.pendingSeed = null;
      win.webContents.send('quick:seed', seed);
    });
    win.webContents.on('render-process-gone', (event, details) => {
      if (details && details.reason === 'clean-exit') return;
      this.busy = false;
      this.pageReady = false;
      this.clearHideTimer();
      if (!this.destroyed && !win.isDestroyed()) win.webContents.reload();
    });
    win.loadFile(path.join(__dirname, '..', 'quick-capture', 'index.html'), {
      query: { view: 'quick-capture' },
    });
    return win;
  }

  /** 贴着鼠标所在屏幕的右上角，每次 open 都重算位置。 */
  placeAtCursor(win) {
    const point = screen.getCursorScreenPoint();
    const area = screen.getDisplayNearestPoint(point).workArea;
    const [width, height] = win.getSize();
    const w = Math.min(width, area.width - 2 * EDGE);
    const h = Math.min(height, area.height - 2 * EDGE);
    win.setBounds({ x: area.x + area.width - w - EDGE, y: area.y + EDGE, width: w, height: h });
  }

  /** 页面还没加载完就先记下来，did-finish-load 后补发。 */
  sendSeed(seed) {
    const value = seed && typeof seed === 'object' ? seed : {};
    if (!this.win || this.win.isDestroyed()) return;
    if (this.pageReady) this.win.webContents.send('quick:seed', value);
    else this.pendingSeed = value;
  }

  /** 显示并聚焦；已经显示时只聚焦，不重新定位。 */
  open(seed) {
    if (this.destroyed) return;
    this.clearHideTimer();
    const created = !this.win || this.win.isDestroyed();
    const win = this.ensureWindow();
    const value = seed && typeof seed === 'object' ? seed : {};

    if (!created && win.isVisible()) {
      win.focus();
      this.sendSeed(value);
      return;
    }
    this.returnWindow = BrowserWindow.getFocusedWindow();
    this.placeAtCursor(win);

    win.show();
    win.focus();
    this.sendSeed(value);
    this.log('quick capture opened');
  }

  hide() {
    this.clearHideTimer();
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    const previous = this.returnWindow;
    const focused = this.win.isFocused();
    this.returnWindow = null;
    this.win.hide();
    if (focused && previous && previous !== this.win && !previous.isDestroyed() && previous.isVisible()) previous.focus();
  }

  /** 对外语义是"关闭"，实际只隐藏，下次秒开。 */
  close() {
    this.hide();
  }

  /** 主进程在页面忙闲变化时调用；忙的时候失焦不自动收起。 */
  setBusy(value) {
    this.busy = Boolean(value);
    if (this.busy) this.clearHideTimer();
  }

  hideSoon() {
    this.clearHideTimer();
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (!this.busy && !this.viewer) this.hide();
    }, HIDE_DELAY_MS);
  }

  clearHideTimer() {
    if (!this.hideTimer) return;
    clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  /** 保存成功后由主进程调用，用来刷新托盘 / 角标。 */
  preview(id, fileId) {
    const parent = this.win;
    if (this.viewer && !this.viewer.isDestroyed()) return this.viewer.focus();
    const view = this.viewer = new BrowserWindow({
      parent, modal: true, width: 720, height: 680, autoHideMenuBar: true,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
    });
    this.clearHideTimer();
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    view.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(this.baseUrl + '/api/customers/' + id + '/files/' + fileId + '/')) e.preventDefault();
    });
    view.webContents.on('before-input-event', (_, input) => {
      if (input.key === 'Escape') view.close();
    });
    view.on('closed', () => {
      this.viewer = null;
      if (!this.destroyed && !parent.isDestroyed()) parent.focus();
    });
    view.loadURL(this.baseUrl + '/api/customers/' + id + '/files/' + fileId + '/preview').catch(() => {});
  }

  notifySaved(id, token, completed) {
    if (this.onSaved) this.onSaved(id, token, completed);
  }

  /** 小窗里有没有没保存的草稿（文字或截图）。退出前用来提醒。 */
  async hasDraft() {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.pageReady) return false;
    try {
      return Boolean(await win.webContents.executeJavaScript(
        `(() => {
          try {
            if (window.captureHasDraft?.()) return true;
            const text = document.getElementById('content');
            const thumb = document.getElementById('thumb');
            return Boolean((text && text.value.trim()) || (thumb && !thumb.hidden));
          } catch (error) { return false; }
        })()`
      ));
    } catch (error) {
      return false;
    }
  }

  destroy() {
    this.destroyed = true;
    this.pendingSeed = null;
    this.pageReady = false;
    this.clearHideTimer();
    const win = this.win;
    this.win = null;
    if (win && !win.isDestroyed()) win.destroy();
  }
}

module.exports = { QuickCapture };
