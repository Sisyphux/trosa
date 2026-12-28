'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { screen } = require('electron');
const core = require('./core');

/** 记住主窗口的位置/大小/最大化状态；显示器变化时回到可见区域。 */
class WindowState {
  constructor(file) {
    this.file = file;
    this.data = this._read();
    this._timer = null;
  }

  _read() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      return {};
    }
  }

  _write() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (error) {
      // 位置记不住不影响使用，不打断任何操作。
    }
  }

  bounds() {
    const areas = screen.getAllDisplays().map((display) => display.workArea);
    return core.clampWindowBounds(this.data.bounds, areas, { width: 1280, height: 820 });
  }

  maximized() {
    return this.data.maximized === true;
  }

  profileId() {
    return String(this.data.profile || '');
  }

  setProfile(profileId) {
    if (profileId && profileId !== this.data.profile) {
      this.data.profile = profileId;
      this._write();
    }
  }

  track(win) {
    const remember = () => {
      if (win.isDestroyed()) return;
      this.data.maximized = win.isMaximized();
      if (!win.isMaximized() && !win.isFullScreen() && !win.isMinimized()) {
        this.data.bounds = win.getBounds();
      }
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this._write(), 400);
    };
    ['resize', 'move', 'maximize', 'unmaximize', 'close'].forEach((event) => win.on(event, remember));
  }

  /** 退出前立即落盘，别让防抖还没到的那一次移动丢掉。 */
  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._write();
  }

  customerBounds(id) {
    const map = this.data.customers && typeof this.data.customers === 'object' ? this.data.customers : {};
    return map[String(id)] || null;
  }

  /** 记住每个独立客户窗上次的位置和大小。 */
  trackCustomer(id, win) {
    const key = String(id);
    let timer = null;
    const remember = () => {
      if (win.isDestroyed()) return;
      if (win.isMaximized() || win.isFullScreen() || win.isMinimized()) return;
      if (!this.data.customers || typeof this.data.customers !== 'object') this.data.customers = {};
      this.data.customers[key] = win.getBounds();
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        this._write();
      }, 400);
      if (timer.unref) timer.unref();
    };
    ['resize', 'move'].forEach((event) => win.on(event, remember));
  }
}

module.exports = { WindowState };
