'use strict';

/**
 * 自动更新（软件内部更新，不用手动去 Releases 下载替换）。
 *
 * Windows 用 electron-updater 从 GitHub Releases 静默下载，装完可立即重启，或下次启动生效。
 * Mac 没有开发者签名，Squirrel.Mac 用不了：这里自己从 Releases 读 latest-mac.json，
 * 下载当前架构的 zip，校验 sha256 后解包并验证签名与版本，退出时用独立脚本把
 * /Applications/Trosa.app 换掉（需要时重新打开）。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const RELEASES_URL = 'https://github.com/Sisyphux/trosa/releases/latest';
const MAC_MANIFEST_URL = 'https://github.com/Sisyphux/trosa/releases/latest/download/latest-mac.json';
const MAC_DOWNLOAD_BASE = 'https://github.com/Sisyphux/trosa/releases/download';
const MAC_BUNDLE_ID = 'space.trosa.desktop';
const MAC_APP_NAME = 'Trosa.app';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 替换运行中的 Mac App 的脚本：等旧进程退出后原子换目录，失败回滚。 */
const MAC_APPLY_SCRIPT = `#!/bin/sh
set -u
PARENT_PID="$1"
STAGED_APP="$2"
TARGET_APP="$3"
RELAUNCH="$4"
LOG_FILE="$5"

exec >>"$LOG_FILE" 2>&1
echo "$(date '+%Y-%m-%d %H:%M:%S') apply start pid=$PARENT_PID staged=$STAGED_APP target=$TARGET_APP relaunch=$RELAUNCH"

i=0
while kill -0 "$PARENT_PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 600 ]; then
    echo "timeout waiting for app exit"
    exit 10
  fi
  sleep 0.1
done

TARGET_DIR=$(dirname "$TARGET_APP")
if [ ! -w "$TARGET_DIR" ]; then
  echo "target dir not writable: $TARGET_DIR"
  exit 11
fi
if [ ! -d "$STAGED_APP/Contents" ]; then
  echo "staged app missing: $STAGED_APP"
  exit 12
fi

BACKUP="$TARGET_DIR/.$(basename "$TARGET_APP").old-$$"
if [ -e "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP" || { echo "move old app failed"; exit 13; }
fi
if mv "$STAGED_APP" "$TARGET_APP"; then
  /usr/bin/xattr -dr com.apple.quarantine "$TARGET_APP" >/dev/null 2>&1 || true
  rm -rf "$BACKUP"
  echo "replaced ok"
  if [ "$RELAUNCH" = "1" ]; then
    /usr/bin/open "$TARGET_APP"
  fi
  exit 0
else
  echo "move new app failed, restoring"
  [ -e "$BACKUP" ] && mv "$BACKUP" "$TARGET_APP"
  exit 14
fi
`;

function normalizeVersion(value) {
  return String(value || '').trim().replace(/^[vV]/, '');
}

function parseVersion(value) {
  const text = normalizeVersion(value);
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(text);
  if (!match) return null;
  return {
    parts: [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)],
    prerelease: match[4] || '',
  };
}

/** 返回 -1 / 0 / 1；任一边不是合法版本号时返回 0（当作没有新版本，宁可不更新）。 */
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

function parseMacManifest(data) {
  const version = normalizeVersion(data && data.version);
  if (!version || !parseVersion(version)) throw new Error('manifest version invalid');
  const rawFiles = data && data.files;
  if (!rawFiles || typeof rawFiles !== 'object') throw new Error('manifest files missing');
  const files = {};
  for (const arch of ['arm64', 'x64']) {
    const item = rawFiles[arch];
    if (!item) continue;
    const name = String(item.name || '').trim();
    if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
      throw new Error(`manifest file name invalid: ${name}`);
    }
    const sha256 = String(item.sha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`manifest sha256 invalid for ${arch}`);
    const size = Number(item.size);
    if (!Number.isFinite(size) || size <= 0) throw new Error(`manifest size invalid for ${arch}`);
    files[arch] = { name, sha256, size };
  }
  if (!Object.keys(files).length) throw new Error('manifest has no mac assets');
  return { version, files };
}

function pickMacAsset(manifest, arch) {
  if (!manifest || !manifest.files) return null;
  return manifest.files[arch] || null;
}

function assetDownloadUrl(version, fileName) {
  return `${MAC_DOWNLOAD_BASE}/v${normalizeVersion(version)}/${encodeURIComponent(fileName)}`;
}

/** /Applications/Trosa.app/Contents/MacOS/Trosa → /Applications/Trosa.app */
function appBundlePath(execPath) {
  const text = String(execPath || '');
  if (!text) return '';
  const macosDir = path.dirname(text);
  const contents = path.dirname(macosDir);
  const bundle = path.dirname(contents);
  if (path.basename(contents) !== 'Contents') return '';
  if (!bundle.endsWith('.app')) return '';
  return bundle;
}

function runCommand(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim();
        reject(new Error(`${path.basename(file)} failed${detail ? `: ${detail}` : ''}`));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

/** 下载并校验 sha256 / size；先写 .part，全部通过才改成正式文件。 */
async function downloadFile(url, dest, { expectedSha256 = '', expectedSize = 0, fetchImpl } = {}) {
  const doFetch = fetchImpl || defaultFetch;
  const part = `${dest}.part`;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rm(part, { force: true });
  try {
    const response = await doFetch(url, { redirect: 'follow', cache: 'no-store' });
    if (!response || !response.ok) {
      throw new Error(`download failed (${response ? response.status : 'no response'})`);
    }
    if (!response.body) throw new Error('download body missing');
    const hash = crypto.createHash('sha256');
    let received = 0;
    const source = Readable.fromWeb(response.body);
    source.on('data', (chunk) => {
      hash.update(chunk);
      received += chunk.length;
    });
    await pipeline(source, fs.createWriteStream(part));
    const actual = hash.digest('hex');
    if (expectedSize && received !== expectedSize) {
      throw new Error(`size mismatch (${received} != ${expectedSize})`);
    }
    if (expectedSha256 && actual !== String(expectedSha256).toLowerCase()) {
      throw new Error('sha256 mismatch');
    }
    await fsp.rename(part, dest);
    return { size: received, sha256: actual };
  } catch (error) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw error;
  }
}

/** 解包 zip，并验证是新版 Trosa.app（版本、包名、adhoc 签名完整）。 */
async function extractMacBundle(zipPath, destDir, { version = '' } = {}) {
  await fsp.rm(destDir, { recursive: true, force: true });
  await fsp.mkdir(destDir, { recursive: true });
  await runCommand('/usr/bin/ditto', ['-x', '-k', zipPath, destDir]);
  let bundle = path.join(destDir, MAC_APP_NAME);
  if (!fs.existsSync(bundle)) {
    const apps = (await fsp.readdir(destDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'));
    if (apps.length !== 1) throw new Error('app bundle missing');
    bundle = path.join(destDir, apps[0].name);
  }
  const infoPlist = path.join(bundle, 'Contents', 'Info.plist');
  const executable = path.join(bundle, 'Contents', 'MacOS', 'Trosa');
  if (!fs.existsSync(infoPlist) || !fs.existsSync(executable)) throw new Error('app bundle incomplete');
  const foundVersion = (await runCommand('/usr/bin/plutil', [
    '-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', infoPlist,
  ])).trim();
  const wanted = normalizeVersion(version);
  if (wanted && foundVersion !== wanted) throw new Error(`version mismatch (${foundVersion} != ${wanted})`);
  const bundleId = (await runCommand('/usr/bin/plutil', [
    '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', infoPlist,
  ])).trim();
  if (bundleId !== MAC_BUNDLE_ID) throw new Error(`bundle id mismatch (${bundleId})`);
  await runCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  return bundle;
}

function defaultFetch(url, options) {
  try {
    const { net } = require('electron');
    if (net && typeof net.fetch === 'function') return net.fetch(url, options);
  } catch (error) {
    // 非 Electron 环境（单测）退回 Node 自带的 fetch。
  }
  return fetch(url, options);
}

function defaultOpenExternal(url) {
  try {
    const { shell } = require('electron');
    if (shell && typeof shell.openExternal === 'function') {
      return shell.openExternal(url).catch(() => {});
    }
  } catch (error) {
    // 忽略
  }
  return Promise.resolve();
}

class Updater {
  constructor({
    app = null,
    log,
    notify,
    fetchImpl,
    openExternal,
    spawnImpl,
    platform,
    arch,
    execPath,
    userDataPath,
    parentPid,
  } = {}) {
    this.app = app;
    this.log = log || (() => {});
    this.notify = notify || (() => {});
    this.fetchImpl = fetchImpl || defaultFetch;
    this.openExternal = openExternal || defaultOpenExternal;
    this.spawnImpl = spawnImpl || spawn;
    this.platform = platform || process.platform;
    this.arch = arch || process.arch;
    this.execPath = execPath || process.execPath;
    this.userDataPath = userDataPath || (app && typeof app.getPath === 'function' ? app.getPath('userData') : '');
    this.parentPid = parentPid || process.pid;
    this.autoUpdater = null;
    this.started = false;
    this.timer = null;
    this.checking = null;
    this.downloading = '';
    this.availableNotified = '';
    this.ready = null;
    this.installing = false;
  }

  supportsAutoUpdate() {
    if (!this.app || !this.app.isPackaged) return false;
    return this.platform === 'win32' || this.platform === 'darwin';
  }

  updatesDir() {
    return this.userDataPath ? path.join(this.userDataPath, 'updates') : '';
  }

  applyScriptPath() {
    return path.join(this.updatesDir(), 'apply-mac.sh');
  }

  applyLogPath() {
    return path.join(this.updatesDir(), 'apply.log');
  }

  ensureApplyScript() {
    const dir = this.updatesDir();
    if (!dir) throw new Error('userData path missing');
    fs.mkdirSync(dir, { recursive: true });
    const scriptPath = this.applyScriptPath();
    fs.writeFileSync(scriptPath, MAC_APPLY_SCRIPT, { mode: 0o755 });
    fs.chmodSync(scriptPath, 0o755);
    return scriptPath;
  }

  macTargetApp() {
    return appBundlePath(this.execPath);
  }

  /** 当前运行位置能不能原地替换：必须是从 /Applications 之类可写目录里的 .app 启动。 */
  canInstallInPlace() {
    if (this.platform !== 'darwin') return false;
    if (!this.app || !this.app.isPackaged) return false;
    const bundle = this.macTargetApp();
    if (!bundle) return false;
    if (bundle.includes(`${path.sep}AppTranslocation${path.sep}`) || bundle.startsWith('/Volumes/')) return false;
    if (!fs.existsSync(path.join(bundle, 'Contents', 'Info.plist'))) return false;
    try {
      fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    } catch (error) {
      return false;
    }
    return true;
  }

  notifyReady(version) {
    this.notify(
      '更新已就绪',
      `新版本 ${version} 已下载好，点这里立即重启更新，或下次打开时自动生效。`,
      { action: 'install' }
    );
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (!this.app || !this.app.isPackaged) {
      this.log('updater idle (dev build)');
      return;
    }
    if (this.platform === 'win32') {
      this.startWindows();
      return;
    }
    if (this.platform === 'darwin') {
      this.startMac();
      return;
    }
    this.log('updater manual-only on this platform');
  }

  startWindows() {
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
      const version = normalizeVersion(info && info.version);
      this.log(`update available ${version}`);
      this.notify('发现新版本', `${version} 正在后台下载，装好后会提示你重启。`);
    });
    autoUpdater.on('update-not-available', () => this.log('update not available'));
    autoUpdater.on('update-downloaded', (info) => {
      const version = normalizeVersion(info && info.version);
      this.log(`update downloaded ${version}`);
      this.ready = { version };
      this.notifyReady(version);
    });
    this.check();
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
  }

  startMac() {
    this.cleanupOldUpdates(this.app.getVersion());
    this.check();
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
  }

  cleanupOldUpdates(currentVersion) {
    const dir = this.updatesDir();
    if (!dir) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('v')) continue;
      if (compareVersions(entry.name.slice(1), currentVersion) <= 0) {
        try {
          fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
        } catch (error) {
          // 下次启动再清
        }
      }
    }
  }

  check() {
    if (this.platform === 'win32') {
      if (!this.autoUpdater) return Promise.resolve();
      return this.autoUpdater.checkForUpdates().catch((error) => this.log(`check failed ${error && error.message}`));
    }
    if (this.platform === 'darwin') return this.checkMac({ manual: false });
    return Promise.resolve();
  }

  async fetchMacManifest() {
    const response = await this.fetchImpl(MAC_MANIFEST_URL, { redirect: 'follow', cache: 'no-store' });
    if (!response || !response.ok) {
      throw new Error(`manifest request failed (${response ? response.status : 'no response'})`);
    }
    return parseMacManifest(await response.json());
  }

  readyInfo() {
    if (!this.ready || !this.ready.version) return { ok: true, ready: false };
    if (this.platform === 'darwin' && (!this.ready.appPath || !fs.existsSync(this.ready.appPath))) {
      this.ready = null;
      return { ok: true, ready: false };
    }
    return { ok: true, ready: true, version: this.ready.version };
  }

  async checkMac({ manual = false } = {}) {
    const ready = this.readyInfo();
    if (ready.ready) {
      return {
        ok: true,
        ready: true,
        version: ready.version,
        message: `新版本 ${ready.version} 已下载，重启即可生效`,
      };
    }
    if (this.checking) return this.checking;
    const task = this._checkMac(manual).finally(() => {
      this.checking = null;
    });
    this.checking = task;
    return task;
  }

  async _checkMac(manual) {
    let manifest;
    try {
      manifest = await this.fetchMacManifest();
    } catch (error) {
      this.log(`check failed ${error && error.message}`);
      return { ok: false, message: '检查更新失败，稍后再试' };
    }
    const current = normalizeVersion(this.app.getVersion());
    if (compareVersions(manifest.version, current) <= 0) {
      this.log(`update not available (${current})`);
      return { ok: true, message: '已是最新版本' };
    }
    if (!this.canInstallInPlace()) {
      this.log('update available but current location is not writable');
      if (manual) {
        return { ok: true, manual: true, message: `发现 ${manifest.version}，当前运行位置不能自动更新，请到 GitHub Releases 下载` };
      }
      return { ok: true, manual: true, version: manifest.version, message: `发现 ${manifest.version}` };
    }
    if (this.downloading === manifest.version) {
      if (manual) return { ok: true, version: manifest.version, message: `新版本 ${manifest.version} 正在下载中` };
      return { ok: true, version: manifest.version, message: `发现 ${manifest.version}` };
    }
    if (this.downloading) {
      if (manual) return { ok: true, version: manifest.version, message: `新版本 ${this.downloading} 正在下载中` };
      return { ok: true, version: manifest.version, message: `发现 ${manifest.version}` };
    }
    this.downloading = manifest.version;
    if (!manual && this.availableNotified !== manifest.version) {
      this.availableNotified = manifest.version;
      this.notify('发现新版本', `${manifest.version} 正在后台下载更新。`);
    }
    this.log(`update available ${manifest.version}`);
    this.downloadMacUpdate(manifest)
      .catch((error) => {
        this.log(`mac update failed ${error && error.message}`);
        this.notify('更新失败', `新版本下载失败：${error && error.message ? error.message : '未知错误'}`);
      })
      .finally(() => {
        this.downloading = '';
      });
    return { ok: true, version: manifest.version, message: `发现 ${manifest.version}，正在后台下载更新` };
  }

  async downloadMacUpdate(manifest) {
    const asset = pickMacAsset(manifest, this.arch);
    if (!asset) throw new Error(`没有当前架构 (${this.arch}) 的更新包`);
    const updatesDir = this.updatesDir();
    if (!updatesDir) throw new Error('userData path missing');
    const workDir = path.join(updatesDir, `v${manifest.version}`);
    const zipPath = path.join(workDir, asset.name);
    const stagedDir = path.join(workDir, 'staged');
    await fsp.mkdir(workDir, { recursive: true });
    this.log(`downloading update ${manifest.version} (${asset.name}, ${asset.size} bytes)`);
    await downloadFile(assetDownloadUrl(manifest.version, asset.name), zipPath, {
      expectedSha256: asset.sha256,
      expectedSize: asset.size,
      fetchImpl: this.fetchImpl,
    });
    this.log(`update downloaded, extracting ${manifest.version}`);
    const bundle = await extractMacBundle(zipPath, stagedDir, { version: manifest.version });
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    this.ensureApplyScript();
    this.ready = { version: manifest.version, appPath: bundle };
    this.log(`update ready ${manifest.version} at ${bundle}`);
    this.notifyReady(manifest.version);
  }

  /** 下载好的更新现在能不能装；给 IPC 用。 */
  installReadyCheck() {
    const info = this.readyInfo();
    if (!info.ready) return { ok: false, message: '还没有下载好的更新' };
    if (this.platform === 'darwin' && !this.canInstallInPlace()) {
      return { ok: false, message: '当前运行位置不能自动更新，请到 GitHub Releases 下载' };
    }
    if (this.platform === 'win32' && !this.autoUpdater) {
      return { ok: false, message: '更新组件不可用' };
    }
    return { ok: true, version: info.version };
  }

  /** 立即重启并安装更新；调用方负责先确认退出（没保存的内容）再把 app.quit() 放行。 */
  installNow() {
    const check = this.installReadyCheck();
    if (!check.ok) return check;
    if (this.platform === 'win32') {
      try {
        this.autoUpdater.quitAndInstall(false, true);
        return { ok: true };
      } catch (error) {
        this.log(`quitAndInstall failed ${error && error.message}`);
        return { ok: false, message: '启动更新失败，请稍后再试' };
      }
    }
    if (this.platform === 'darwin') {
      if (this.installing) return { ok: true };
      const target = this.macTargetApp();
      try {
        const scriptPath = this.ensureApplyScript();
        this.spawnApply({
          scriptPath,
          stagedApp: this.ready.appPath,
          targetApp: target,
          relaunch: true,
        });
        this.installing = true;
        this.log(`update apply scheduled ${this.ready.version} -> ${target}`);
        return { ok: true };
      } catch (error) {
        this.log(`schedule apply failed ${error && error.message}`);
        return { ok: false, message: '准备更新失败，请稍后再试' };
      }
    }
    return { ok: false, message: '当前平台不支持自动更新' };
  }

  /** 正常退出时把已下载的更新换上去，不主动重新打开（下次打开就是新版）。 */
  finishQuit({ relaunch = false } = {}) {
    if (this.platform !== 'darwin') return;
    if (this.installing) return;
    const info = this.readyInfo();
    if (!info.ready || !this.canInstallInPlace()) return;
    const target = this.macTargetApp();
    try {
      const scriptPath = this.ensureApplyScript();
      this.spawnApply({
        scriptPath,
        stagedApp: this.ready.appPath,
        targetApp: target,
        relaunch: Boolean(relaunch),
      });
      this.installing = true;
      this.log(`update apply on quit ${info.version} -> ${target}`);
    } catch (error) {
      this.log(`schedule apply on quit failed ${error && error.message}`);
    }
  }

  spawnApply({ scriptPath, stagedApp, targetApp, relaunch }) {
    const logFile = this.applyLogPath();
    const child = this.spawnImpl(
      '/bin/sh',
      [scriptPath, String(this.parentPid), stagedApp, targetApp, relaunch ? '1' : '0', logFile],
      { detached: true, stdio: 'ignore' }
    );
    if (child && typeof child.on === 'function') {
      child.on('error', (error) => this.log(`apply helper error ${error && error.message}`));
    }
    if (child && typeof child.unref === 'function') child.unref();
  }

  /** 菜单/托盘里点了"检查更新"：有就提示，没有也明确说一句。 */
  async checkManually() {
    if (!this.app || !this.app.isPackaged) {
      return { ok: false, message: '开发模式不检查更新' };
    }
    if (this.platform === 'win32') return this.checkWindowsManual();
    if (this.platform === 'darwin') return this.checkMac({ manual: true });
    this.notify('手动更新', '请到 GitHub Releases 下载最新安装包。');
    this.openReleases();
    return { ok: true, manual: true };
  }

  async checkWindowsManual() {
    if (!this.autoUpdater) {
      this.start();
      if (!this.autoUpdater) return { ok: false, message: '更新组件不可用' };
    }
    const ready = this.readyInfo();
    if (ready.ready) {
      return {
        ok: true,
        ready: true,
        version: ready.version,
        message: `新版本 ${ready.version} 已下载，重启即可生效`,
      };
    }
    try {
      const result = await this.autoUpdater.checkForUpdates();
      if (!result || !result.updateInfo || !result.updateInfo.version) {
        return { ok: true, message: '已是最新版本' };
      }
      const version = normalizeVersion(result.updateInfo.version);
      const current = normalizeVersion(this.app.getVersion());
      if (compareVersions(version, current) <= 0) {
        return { ok: true, message: '已是最新版本' };
      }
      return { ok: true, version, message: `发现 ${version}，正在后台下载` };
    } catch (error) {
      this.log(`manual check failed ${error && error.message}`);
      return { ok: false, message: '检查更新失败，稍后再试' };
    }
  }

  openReleases() {
    this.openExternal(RELEASES_URL).catch(() => {});
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = {
  Updater,
  RELEASES_URL,
  MAC_MANIFEST_URL,
  MAC_APPLY_SCRIPT,
  normalizeVersion,
  compareVersions,
  parseMacManifest,
  pickMacAsset,
  assetDownloadUrl,
  appBundlePath,
  downloadFile,
  extractMacBundle,
};
