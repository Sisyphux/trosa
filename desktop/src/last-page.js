'use strict';

/**
 * 记住主窗口最后停留的站内页面。
 *
 * 正常退出后再打开回今天页；异常退出（崩溃、断电、强杀）后下次启动回到
 * 上次正在看的页面，少点一次找回。只记同源页面地址，不记任何查询内容之外的东西。
 */

const fs = require('node:fs');
const path = require('node:path');
const core = require('./core');

class LastPage {
  constructor(file, baseUrl) {
    this.file = file;
    this.baseUrl = String(baseUrl || '');
    this.timer = null;
    this.url = '';
    this.previous = this._read();
    this._write(false);
  }

  _read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  _write(clean) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({
        url: this.url,
        clean: Boolean(clean),
        at: Date.now(),
      }), 'utf8');
    } catch (error) {
      // 记不住页面不影响使用。
    }
  }

  _valid(url) {
    const raw = String(url || '');
    if (!/^https?:\/\//i.test(raw)) return false;
    if (!core.sameOrigin(raw, this.baseUrl)) return false;
    try {
      return !new URL(raw).pathname.startsWith('/api/');
    } catch (error) {
      return false;
    }
  }

  /** 上次是异常退出：返回上次页面地址；正常退出返回空串。 */
  restoreUrl() {
    const saved = this.previous;
    if (!saved || saved.clean !== false) return '';
    return this._valid(saved.url) ? String(saved.url) : '';
  }

  /** 站内页面切换时调用；合并短时间内的连续跳转再落盘。 */
  note(url) {
    const raw = String(url || '');
    if (!this._valid(raw)) return;
    if (raw === this.url) return;
    this.url = raw;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this._write(false);
    }, 400);
    if (this.timer.unref) this.timer.unref();
  }

  /** 正常退出：记成干净退出，下次正常打开回首页。 */
  markClean() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this._write(true);
  }
}

module.exports = { LastPage };
