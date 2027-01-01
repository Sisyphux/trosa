'use strict';

/**
 * 预加载脚本：把桌面端能力收窄后交给页面。
 *
 * 页面本身还是那个网页，只是多了一个 window.trosaDesktop；没有 Node 权限，
 * 全部走 IPC 到主进程，主进程再按名单放行。
 */

const { contextBridge, ipcRenderer, webFrame } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

const api = {
  isDesktop: true,
  platform: process.platform,

  // 页面初始化 / 登录态变化
  ready: () => ipcRenderer.send('page:injected'),
  sessionChanged: (loggedIn) => ipcRenderer.send('app:session-changed', Boolean(loggedIn)),
  baseUrl: () => invoke('app:base-url'),
  version: () => invoke('app:version'),

  // 外部授权
  gmailAuthorize: () => invoke('external:gmail-authorize'),
  openWorkbuddyLogin: (url) => invoke('external:workbuddy-login', url),
  openExternal: (url) => invoke('external:open', url),

  // 客户
  openCustomerWindow: (id) => invoke('customer:open-window', id),
  togglePin: (id, name) => invoke('customer:toggle-pin', id, name || ''),

  // 下载
  openDownloadsFolder: () => invoke('downloads:open-folder'),
  revealDownload: (index) => invoke('downloads:reveal', index),

  // 快速记录
  openQuickCapture: (seed) => invoke('quick:open', seed || {}),
  onCaptureSaved: (handler) => { ipcRenderer.on('capture:saved', (_, id, token, completed, label) => handler(id, token, completed, label)); },
  closeQuickCapture: () => invoke('quick:close'),

  // 轮询 / 设置
  refreshNow: () => invoke('app:refresh-now'),
  setOpenAtLogin: (enabled) => invoke('app:open-at-login', Boolean(enabled)),
  openAtLoginStatus: () => invoke('app:open-at-login-status'),
  openOfflineHelp: () => invoke('app:open-offline-help'),
  checkForUpdates: () => invoke('updater:check'),
  installUpdate: () => invoke('updater:install'),
};

/** 快速记录窗单独用一套接口，避免把工作台的能力带进去。 */
const captureApi = {
  isDesktop: true,
  platform: process.platform,
  close: () => invoke('quick:close'),
  setBusy: (busy) => ipcRenderer.send('quick:busy', Boolean(busy)),
  baseUrl: () => invoke('app:base-url'),
  contract: () => invoke('capture:contract'),
  customers: (term) => invoke('capture:customers', term),
  customersByIds: (ids) => invoke('capture:customers-by-ids', ids),
  read: (id, section) => invoke('capture:read', id, section),
  chat: (op, args) => invoke('capture:chat', op, args),
  openCustomerWindow: (id) => invoke('customer:open-window', id),
  preview: (id, fileId) => invoke('capture:preview', id, fileId),
  analyze: (body) => invoke('capture:analyze', body),
  save: (payload) => invoke('capture:save', payload),
  readClipboardText: () => invoke('capture:read-clipboard-text'),
  readClipboardImage: () => invoke('capture:read-clipboard-image'),
  uploadImage: (customerId, image) => invoke('capture:upload-image', customerId, image),
  openExternal: (url) => invoke('external:open', url),
  onSeed: (handler) => {
    const listener = (event, seed) => handler(seed || {});
    ipcRenderer.on('quick:seed', listener);
    return () => ipcRenderer.removeListener('quick:seed', listener);
  },
  onCaptureSaved: (handler) => {
    const listener = (event, id, token, completed, label) => handler(id, token, completed, label);
    ipcRenderer.on('capture:saved', listener);
    return () => ipcRenderer.removeListener('capture:saved', listener);
  },
};

// 快速记录窗只认本地文件页；站内页面就算带了 ?view=quick-capture 也拿不到精简 API。
const isCaptureWindow = (() => {
  try {
    const url = new URL(window.location.href);
    return url.protocol === 'file:' && /\/quick-capture\/index\.html$/.test(url.pathname);
  } catch (error) {
    return false;
  }
})();

contextBridge.exposeInMainWorld(isCaptureWindow ? 'trosaCapture' : 'trosaDesktop', isCaptureWindow ? captureApi : api);

// 页面里的缩放交给网页自己处理，别让 Chromium 的默认缩放打乱布局。
if (!isCaptureWindow) {
  try {
    const result = webFrame.setVisualZoomLevelLimits(1, 1);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (error) {
    // 某些版本没有这个接口，缩放限制只是锦上添花。
  }
}
