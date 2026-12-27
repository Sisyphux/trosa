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
  constructor({ directory, onDone, onFailed, notify }) {
    this.directory = directory;
    this.onDone = onDone || (() => {});
    this.onFailed = onFailed || (() => {});
    this.notify = notify || (() => {});
    this.recent = [];
  }

  ensureDirectory() {
    fs.mkdirSync(this.directory, { recursive: true });
    return this.directory;
  }

  attach(session) {
    session.on('will-download', (event, item, webContents) => {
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
      const name = core.nextAvailableName(path.basename(suggested), taken);
      try {
        this.ensureDirectory();
        item.setSavePath(path.join(this.directory, name));
      } catch (error) {
        this.notify('无法创建下载目录', String(error && error.message ? error.message : error));
        item.cancel();
        return;
      }
      this.notify('开始下载', name);
      item.once('done', (doneEvent, state) => {
        const target = item.getSavePath();
        if (state === 'completed') {
          this.recent.unshift({ name, path: target, at: Date.now() });
          this.recent = this.recent.slice(0, 10);
          this.onDone({ name, path: target, webContents });
          this.notify('下载完成', name);
        } else {
          if (state !== 'cancelled') {
            try {
              fs.rmSync(target, { force: true });
            } catch (error) {
              // 删不掉也只是一次失败下载的文件；不阻塞其他下载。
            }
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

  openRecent(index) {
    const entry = this.recent[Number(index) || 0];
    if (!entry) return false;
    shell.showItemInFolder(entry.path);
    return true;
  }
}

module.exports = { Downloads };
