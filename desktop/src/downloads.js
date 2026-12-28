'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { shell } = require('electron');
const core = require('./core');

/**
 * 下载落到"下载/Trosa"（可用 TROSA_DOWNLOAD_DIR 改），重名自动编号。
 *
 * 下载完成的附件能直接从托盘/系统通知打开所在文件夹，对应"下载的附件存到本地"。
 * 取消或失败的下载会清掉半截文件，不留垃圾。
 */
class Downloads {
  constructor({ directory, onDone, onFailed, notify, historyFile }) {
    this.directory = directory;
    this.onDone = onDone || (() => {});
    this.onFailed = onFailed || (() => {});
    this.notify = notify || (() => {});
    this.historyFile = historyFile || '';
    this.reserved = new Set();
    this.recent = this._readRecent();
  }

  _readRecent() {
    if (!this.historyFile) return [];
    try {
      const rows = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      if (!Array.isArray(rows)) return [];
      return rows
        .filter((row) => row && typeof row.path === 'string' && row.path)
        .slice(0, 10)
        .map((row) => ({ name: String(row.name || path.basename(row.path)), path: row.path, at: Number(row.at) || 0 }));
    } catch (error) {
      return [];
    }
  }

  _writeRecent() {
    if (!this.historyFile) return;
    try {
      fs.mkdirSync(path.dirname(this.historyFile), { recursive: true });
      fs.writeFileSync(this.historyFile, JSON.stringify(this.recent, null, 2), 'utf8');
    } catch (error) {
      // 记不住最近下载不影响下载本身。
    }
  }

  ensureDirectory() {
    fs.mkdirSync(this.directory, { recursive: true });
    return this.directory;
  }

  attach(session) {
    session.on('will-download', (event, item) => {
      const header = item.getResponseHeaders && item.getResponseHeaders()['content-disposition'];
      const suggested = core.fileNameFromDisposition(header)
        || String(item.getFilename() || '').trim()
        || '下载文件';
      const taken = [];
      try {
        taken.push(...fs.readdirSync(this.directory));
      } catch (error) {
        // 目录还不存在就按空目录处理。
      }
      // 同时在下的同名文件还没落盘，也要算占位，否则会选中同一个路径互相覆盖。
      taken.push(...this.reserved);
      const name = core.nextAvailableName(path.basename(suggested), taken);
      const reservedKey = name.toLowerCase();
      this.reserved.add(reservedKey);
      try {
        this.ensureDirectory();
        item.setSavePath(path.join(this.directory, name));
      } catch (error) {
        this.reserved.delete(reservedKey);
        this.notify('无法创建下载目录', String(error && error.message ? error.message : error));
        item.cancel();
        return;
      }
      this.notify('开始下载', name);
      item.once('done', (doneEvent, state) => {
        this.reserved.delete(reservedKey);
        const target = item.getSavePath();
        if (state === 'completed') {
          this.recent.unshift({ name, path: target, at: Date.now() });
          this.recent = this.recent.slice(0, 10);
          this._writeRecent();
          this.onDone({ name, path: target });
          this.notify('下载完成', name, target);
        } else {
          // 取消和失败都要删掉半截文件，不然它占着名字，下次同名下载会变成 (2)。
          try {
            fs.rmSync(target, { force: true });
          } catch (error) {
            // 删不掉也只是一次未完成下载的文件；不阻塞其他下载。
          }
          this.onFailed({ name, state });
          if (state !== 'cancelled') this.notify('下载失败', name);
        }
      });
    });
  }

  openDirectory() {
    return shell.openPath(this.ensureDirectory());
  }

  /** 托盘里的最近下载：用系统默认程序直接打开文件。 */
  async openRecent(index) {
    const entry = this.recent[Number(index) || 0];
    if (!entry) return false;
    try {
      if (!fs.existsSync(entry.path)) {
        shell.showItemInFolder(entry.path);
        return false;
      }
      const error = await shell.openPath(entry.path);
      if (error) shell.showItemInFolder(entry.path);
      return !error;
    } catch (error) {
      return false;
    }
  }

  /** 在文件管理器里定位最近下载的文件。 */
  revealRecent(index) {
    const entry = this.recent[Number(index) || 0];
    if (!entry) return false;
    shell.showItemInFolder(entry.path);
    return true;
  }
}

module.exports = { Downloads };
