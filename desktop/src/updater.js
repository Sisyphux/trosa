'use strict';

/**
 * 自动更新。
 *
 * Windows 用 electron-updater 从 GitHub Releases 静默下载，装完下次启动生效；
 * Mac 没有开发者签名，走"提示有新版本 + 打开下载页"，由用户手动装。
 */

const { app } = require('electron');

const RELEASES_URL = 'https://github.com/Sisyphux/trosa/releases/latest';

class Updater {
  constructor({ log, notify } = {}) {
    this.log = log || (() => {});
    this.notify = notify || (() => {});
    this.autoUpdater = null;
    this.started = false;
    this.lastPrompted = '';
  }

  supportsAutoUpdate() {
    if (!app.isPackaged) return false;
    // 没有签名和公证，macOS 的自动更新会被系统拒绝，只能提示手动下载。
    return process.platform === 'win32';
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (!app.isPackaged) {
      this.log('updater idle (dev build)');
      return;
    }
    if (!this.supportsAutoUpdate()) {
      this.log('updater manual-only on this platform');
      return;
    }
    let electronUpdater;
    try {
      electronUpdater = require('electron-updater');
    } catch (error) {
      this.log(`electron-updater missing ${error && error.message}`);
      return;
    }
    const { autoUpdater } = electronUpdater;
    this.autoUpdater = autoUpdater;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = null;
    autoUpdater.on('error', (error) => this.log(`update error ${error && error.message}`));
    autoUpdater.on('update-available', (info) => {
      this.log(`update available ${info && info.version}`);
      this.notify('Trosa 有新版本', `${info && info.version} 正在后台下载，装好后下次打开生效。`);
    });
    autoUpdater.on('update-not-available', () => this.log('update not available'));
    autoUpdater.on('update-downloaded', (info) => {
      this.log(`update downloaded ${info && info.version}`);
      this.notify('Trosa 已更新', `新版本 ${info && info.version} 已就绪，下次打开就是新版。`);
    });
    this.check();
    this.timer = setInterval(() => this.check(), 6 * 60 * 60 * 1000);
  }

  check() {
    if (!this.autoUpdater) return;
    this.autoUpdater.checkForUpdates().catch((error) => this.log(`check failed ${error && error.message}`));
  }

  /** 菜单/托盘里点了"检查更新"：有就提示，没有也明确说一句。 */
  async checkManually() {
    if (!app.isPackaged) {
      return { ok: false, message: '开发模式不检查更新' };
    }
    if (!this.supportsAutoUpdate()) {
      this.notify('手动更新', 'Mac 版请到 GitHub Releases 下载最新安装包，替换后打开即可。');
      this.openReleases();
      return { ok: true, manual: true };
    }
    if (!this.autoUpdater) {
      this.start();
      if (!this.autoUpdater) return { ok: false, message: '更新组件不可用' };
    }
    try {
      const result = await this.autoUpdater.checkForUpdates();
      if (!result || !result.updateInfo || !result.updateInfo.version) {
        return { ok: true, message: '已是最新版本' };
      }
      if (result.updateInfo.version === app.getVersion()) {
        this.notify('已是最新版本', `当前 ${app.getVersion()}。`);
        return { ok: true, message: '已是最新版本' };
      }
      this.notify('发现新版本', `${result.updateInfo.version} 正在后台下载。`);
      return { ok: true, message: `发现 ${result.updateInfo.version}` };
    } catch (error) {
      this.log(`manual check failed ${error && error.message}`);
      return { ok: false, message: '检查更新失败，稍后再试' };
    }
  }

  openReleases() {
    const { shell } = require('electron');
    shell.openExternal(RELEASES_URL).catch(() => {});
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = { Updater, RELEASES_URL };
