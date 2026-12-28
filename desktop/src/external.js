'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { shell } = require('electron');
const core = require('./core');
const service = require('./service');

/**
 * Gmail 授权 / WorkBuddy 登录这类"必须在系统浏览器里完成、回来还得是同一个
 * 会话"的流程。
 *
 * 做法：把服务器发回的 Set-Cookie 存进桌面端自己的 cookie 罐，再用系统浏览器
 * 打开那个授权地址；浏览器带着同一份 cookie 完成授权后，回调页判断的就是这个
 * 会话。服务器目前在授权结束后 302 回站点首页，不返回自定义协议，所以完成后
 * 由主进程轮询 /api/integrations/gmail/status 判断（见 watchAuthorize）；如果
 * 以后服务器改成回跳 trosa://auth-complete，handleCompletion 也已经接好。
 *
 * 默认在"系统浏览器"里做：Chrome 默认使用的 profile 共享 cookie，先登录网页再
 * 去浏览器完成授权时不会冲突。可用 TROSA_EXTERNAL_AUTH_BROWSER 指定浏览器：
 *   system（默认） / chrome / edge / firefox / safari / chromium / brave
 */
class ExternalFlows {
  constructor({ authDir, baseUrl, session, openExternal, log, getMainWindow }) {
    this.authDir = authDir;
    this.baseUrl = baseUrl;
    this.session = session;
    this.openExternal = openExternal || ((url) => shell.openExternal(url));
    this.log = log || (() => {});
    this.getMainWindow = getMainWindow || (() => null);
    this.jar = new Map();
    this.file = path.join(authDir, 'external-auth.json');
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const cookie of raw.cookies || []) this.jar.set(cookie.key, cookie);
    } catch (error) {
      // 第一次用没有记录。
    }
    // 不在这里把罐里的 cookie 写回桌面会话：登录会话本身由 Electron 持久化，
    // 罐只是临时交给系统浏览器的副本；重启时回写反而可能用旧 cookie 盖掉新的。
  }

  _persist() {
    try {
      fs.mkdirSync(this.authDir, { recursive: true, mode: 0o700 });
      const temp = `${this.file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ cookies: Array.from(this.jar.values()) }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(temp, this.file);
    } catch (error) {
      // 写不进磁盘时本次仍可用，只是重启后要重新登录一次。
    }
  }

  _apply() {
    const host = new URL(this.baseUrl).hostname;
    const entries = Array.from(this.jar.values()).filter((cookie) => cookie.key && cookie.key.length < 200 && cookie.value !== undefined);
    return Promise.all(entries.map((cookie) => {
      const sameSite = core.normalizeSameSite(cookie.sameSite);
      const secure = sameSite === 'no_restriction' ? true : cookie.secure !== false;
      return this.session.cookies.set({
        url: this.baseUrl,
        name: cookie.key,
        value: cookie.value,
        path: cookie.path || '/',
        domain: cookie.domain || host,
        secure,
        httpOnly: cookie.httpOnly === true,
        sameSite,
        expirationDate: cookie.expirationDate,
      }).catch(() => false);
    })).then(() => this.log('external cookies applied'));
  }

  /** 退出登录时清掉 cookie 罐，别把上一个账号的会话留给系统浏览器。 */
  clear() {
    this.stopWatching();
    this.jar.clear();
    try {
      fs.rmSync(this.file, { force: true });
    } catch (error) {
      // 删不掉也不影响退出登录。
    }
  }

  _capture(response) {
    const cookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
    for (const line of cookies) {
      const [pair, ...attributes] = line.split(';');
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      const attrs = {};
      for (const attribute of attributes) {
        const [rawKey, rawValue] = attribute.split('=');
        attrs[rawKey.trim().toLowerCase()] = (rawValue || '').trim();
      }
      // Max-Age<=0 或过期时间已过 = 服务端让这个 cookie 失效，罐里也要删掉。
      const maxAge = Number(attrs['max-age']);
      const expires = attrs.expires ? Date.parse(attrs.expires) : NaN;
      if ((Number.isFinite(maxAge) && maxAge <= 0) || (Number.isFinite(expires) && expires <= Date.now())) {
        this.jar.delete(name);
        continue;
      }
      const expirationDate = attrs['max-age'] && Number.isFinite(maxAge)
        ? Math.floor(Date.now() / 1000) + maxAge
        : (Number.isFinite(expires) ? Math.floor(expires / 1000) : undefined);
      this.jar.set(name, {
        key: name,
        value,
        path: attrs.path || '/',
        domain: attrs.domain || new URL(this.baseUrl).hostname,
        secure: attrs.secure !== undefined,
        httpOnly: attrs.httponly !== undefined,
        sameSite: attrs.samesite || 'lax',
        expirationDate,
      });
    }
    if (cookies.length) {
      this._persist();
      return this._apply().catch(() => {});
    }
    return Promise.resolve();
  }

  browserApp() {
    const raw = String(process.env.TROSA_EXTERNAL_AUTH_BROWSER || 'system').trim().toLowerCase();
    const names = {
      system: null,
      chrome: 'Google Chrome',
      'google chrome': 'Google Chrome',
      edge: 'Microsoft Edge',
      firefox: 'Firefox',
      safari: 'Safari',
      chromium: 'Chromium',
      brave: 'Brave Browser',
    };
    return names[raw] === null ? null : (names[raw] || 'Google Chrome');
  }

  open(url) {
    const app = this.browserApp();
    if (app) return this.openExternal(url, { app });
    return this.openExternal(url);
  }

  /** 把桌面端窗口里的会话 cookie 同步到磁盘，系统浏览器开头就能直接登录。 */
  async syncNow() {
    try {
      const host = new URL(this.baseUrl).hostname;
      const cookies = await this.session.cookies.get({ domain: host });
      for (const cookie of cookies) {
        this.jar.set(cookie.name, {
          key: cookie.name,
          value: cookie.value,
          path: cookie.path || '/',
          domain: cookie.domain || host,
          secure: cookie.secure !== false,
          httpOnly: cookie.httpOnly === true,
          sameSite: cookie.sameSite || 'lax',
          expirationDate: cookie.expirationDate,
        });
      }
      this._persist();
      return true;
    } catch (error) {
      this.log(`cookie sync failed ${error && error.message}`);
      return false;
    }
  }

  /**
   * 用于 /api/integrations/gmail/authorize：请求一次（服务端会种下发起的会话
   * cookie 并 302 到 Google），把 cookie 抄进桌面端 cookie 罐，再让系统浏览器
   * 打开同一个地址。
   */
  async startAuthorize() {
    const url = `${this.baseUrl}/api/integrations/gmail/authorize`;
    try {
      const response = await this.session.fetch(url, { redirect: 'manual', credentials: 'include' });
      this._capture(response);
      const location = response.headers.get('location');
      if (!location) {
        // 伺服端没配 Google 凭据时会直接报错；仍然请系统浏览器打开同一个地址，
        // 让用户在浏览器里看到服务器给出的具体原因，而不是 App 里静默失败。
        this.log(`authorize status=${response.status} no location`);
        this.open(url);
        return { ok: false, status: response.status, opened: url };
      }
      this.open(url);
      this.log('gmail authorize opened');
      this.watchAuthorize();
      return { ok: true, opened: url };
    } catch (error) {
      this.log(`authorize failed ${error && error.message}`);
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  }

  /**
   * WorkBuddy 登录：页面已拿到 start 返回的授权地址，这里带着会话 cookie 打开它。
   */
  async startWorkbuddy(target) {
    const url = String(target || '').trim();
    if (!core.isHttpUrl(url) || !/^https?:/i.test(url)) {
      return { ok: false, error: '登录地址无效' };
    }
    this.open(url);
    this.log('workbuddy authorize opened');
    return { ok: true, opened: url };
  }

  /**
   * 等待 Gmail 连接完成。授权在系统浏览器里结束，服务器最后跳回站点首页，
   * 桌面端收不到任何回跳信号，只能自己读 /api/integrations/gmail/status。
   */
  watchAuthorize() {
    if (this._watch) clearInterval(this._watch);
    let left = 60;
    const tick = async () => {
      if (left-- <= 0) return this.stopWatching();
      const status = await service.gmailStatus(this.session, this.baseUrl);
      if (!status.ok || !status.connected) return;
      this.stopWatching();
      this.log('gmail connected via system browser');
      const win = this.getMainWindow();
      if (!win || win.isDestroyed()) return;
      const current = win.webContents.getURL() || '';
      if (current.startsWith(this.baseUrl.replace(/\/+$/, '')) && /\/settings(?:[/?#]|$)/.test(current)) {
        win.webContents.reload();
      }
    };
    this._watch = setInterval(tick, 5000);
    if (this._watch.unref) this._watch.unref();
    tick();
  }

  stopWatching() {
    if (this._watch) clearInterval(this._watch);
    this._watch = null;
  }

  /**
   * 浏览器回到 App 的落地页。trosa://auth-complete -> 主窗口回到设置页重新
   * 读取授权状态；trosa://login-complete -> 回到页面让网页自己轮询结果。
   */
  handleCompletion(url) {
    const target = String(url || '');
    if (!target.startsWith('trosa://')) return { ok: false };
    const kind = target.replace(/^trosa:\/\//, '').split(/[/?#]/)[0];
    if (kind === 'auth-complete' || kind === 'gmail-complete' || kind === 'login-complete') {
      const win = this.getMainWindow();
      if (win && !win.isDestroyed()) {
        const current = win.webContents.getURL() || '';
        const base = this.baseUrl.replace(/\/+$/, '');
        if (!current.startsWith(base)) {
          win.loadURL(core.pageUrl(this.baseUrl, 'settings'));
        } else if (kind === 'login-complete') {
          win.webContents.executeJavaScript(
            'window.dispatchEvent(new CustomEvent("trosa-desktop:external-login-done")); true;'
          ).catch(() => false);
        } else if (kind !== 'login-complete') {
          // 授权回来时页面已经在设置页上，刷新一次让授权状态重新读。
          win.webContents.reload();
        }
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      return { ok: true, kind };
    }
    return { ok: false };
  }
}

module.exports = { ExternalFlows };
