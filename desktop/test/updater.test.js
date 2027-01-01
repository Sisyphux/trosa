'use strict';

/**
 * 软件内更新的行为用例：版本比较、latest-mac.json 校验、下载校验、解包验证、
 * 发现新版到「就绪 → 重启生效」的状态流转，以及退出后替换 App 的脚本。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');

const {
  Updater,
  MAC_MANIFEST_URL,
  MAC_APPLY_SCRIPT,
  compareVersions,
  parseMacManifest,
  pickMacAsset,
  assetDownloadUrl,
  appBundlePath,
  downloadFile,
  extractMacBundle,
} = require('../src/updater');

function tempDir(prefix = 'trosa-updater-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 造一个最小的 adhoc 签名 Trosa.app（真签名，ditto 打包后可校验）。 */
function makeFakeBundle(dir, { version = '1.1.0', bundleId = 'space.trosa.desktop' } = {}) {
  const app = path.join(dir, 'Trosa.app');
  const macos = path.join(app, 'Contents', 'MacOS');
  fs.mkdirSync(macos, { recursive: true });
  fs.copyFileSync('/usr/bin/true', path.join(macos, 'Trosa'));
  fs.writeFileSync(
    path.join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleExecutable</key><string>Trosa</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`
  );
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'ignore' });
  return app;
}

function zipBundle(parentDir, app) {
  const zip = path.join(parentDir, 'update.zip');
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
  return zip;
}

function jsonResponse(data) {
  return {
    ok: true,
    status: 200,
    json: async () => data,
    body: null,
  };
}

function bufferResponse(buffer) {
  return {
    ok: true,
    status: 200,
    json: async () => ({}),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(buffer));
        controller.close();
      },
    }),
    headers: { get: () => null },
  };
}

function makeFakeApp(version = '1.0.0', dir = tempDir()) {
  return {
    isPackaged: true,
    getVersion: () => version,
    getPath: (name) => (name === 'userData' ? dir : dir),
  };
}

test('版本比较：数字逐段比较，正式版高于同号预览版，非法版本当作相同', () => {
  assert.equal(compareVersions('1.1.0', '1.0.0'), 1);
  assert.equal(compareVersions('1.0.0', '1.1.0'), -1);
  assert.equal(compareVersions('v1.1.0', '1.1.0'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0-beta.2'), -1);
  assert.equal(compareVersions('not-a-version', '1.0.0'), 0);
});

test('latest-mac.json 解析：版本与每个架构的 name/size/sha256 必须齐全合法', () => {
  const good = {
    version: '1.1.0',
    files: {
      arm64: { name: 'Trosa-1.1.0-mac-arm64.zip', size: 10, sha256: 'a'.repeat(64) },
      x64: { name: 'Trosa-1.1.0-mac-x64.zip', size: 20, sha256: 'b'.repeat(64) },
    },
  };
  const manifest = parseMacManifest(good);
  assert.equal(manifest.version, '1.1.0');
  assert.deepEqual(pickMacAsset(manifest, 'arm64'), good.files.arm64);
  assert.equal(pickMacAsset(manifest, 'riscv'), null);
  assert.equal(
    assetDownloadUrl('1.1.0', good.files.arm64.name),
    'https://github.com/Sisyphux/trosa/releases/download/v1.1.0/Trosa-1.1.0-mac-arm64.zip'
  );
  assert.throws(() => parseMacManifest({ ...good, version: '' }));
  assert.throws(() => parseMacManifest({ ...good, files: {} }));
  assert.throws(() => parseMacManifest({ ...good, files: { arm64: { ...good.files.arm64, sha256: 'xyz' } } }));
  assert.throws(() => parseMacManifest({ ...good, files: { arm64: { ...good.files.arm64, name: '../evil.zip' } } }));
  assert.throws(() => parseMacManifest({ ...good, files: { arm64: { ...good.files.arm64, size: 0 } } }));
});

test('从可执行文件路径反推 .app 包路径', () => {
  assert.equal(
    appBundlePath('/Applications/Trosa.app/Contents/MacOS/Trosa'),
    '/Applications/Trosa.app'
  );
  assert.equal(appBundlePath('/usr/bin/node'), '');
  assert.equal(appBundlePath(''), '');
});

test('下载校验：sha256 与大小一致才落盘，失败删掉半截文件', async () => {
  const dir = tempDir();
  try {
    const payload = Buffer.from('update-payload');
    const fetchImpl = async () => bufferResponse(payload);
    const dest = path.join(dir, 'out', 'update.zip');
    const result = await downloadFile('https://example.test/update.zip', dest, {
      expectedSha256: sha256(payload),
      expectedSize: payload.length,
      fetchImpl,
    });
    assert.equal(result.size, payload.length);
    assert.equal(fs.readFileSync(dest).toString(), 'update-payload');
    assert.equal(fs.existsSync(`${dest}.part`), false);

    const bad = path.join(dir, 'bad.zip');
    await assert.rejects(
      downloadFile('https://example.test/bad.zip', bad, {
        expectedSha256: '0'.repeat(64),
        expectedSize: payload.length,
        fetchImpl,
      }),
      /sha256 mismatch/
    );
    assert.equal(fs.existsSync(bad), false);
    assert.equal(fs.existsSync(`${bad}.part`), false);

    await assert.rejects(
      downloadFile('https://example.test/404.zip', path.join(dir, '404.zip'), {
        fetchImpl: async () => ({ ok: false, status: 404, body: null }),
      }),
      /download failed \(404\)/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('解包验证：版本、包名、签名都要对；签名被改坏就拒绝', async () => {
  const dir = tempDir();
  try {
    const src = path.join(dir, 'src');
    fs.mkdirSync(src);
    const app = makeFakeBundle(src, { version: '1.1.0' });
    const zip = zipBundle(dir, app);

    const ok = await extractMacBundle(zip, path.join(dir, 'staged'), { version: '1.1.0' });
    assert.equal(ok, path.join(dir, 'staged', 'Trosa.app'));
    assert.equal(fs.existsSync(path.join(ok, 'Contents', 'Info.plist')), true);

    await assert.rejects(
      extractMacBundle(zip, path.join(dir, 'wrong-version'), { version: '1.2.0' }),
      /version mismatch/
    );

    const otherDir = path.join(dir, 'other');
    fs.mkdirSync(otherDir);
    const other = makeFakeBundle(otherDir, { version: '1.1.0', bundleId: 'com.example.other' });
    const otherZip = zipBundle(otherDir, other);
    await assert.rejects(
      extractMacBundle(otherZip, path.join(dir, 'wrong-id'), { version: '1.1.0' }),
      /bundle id mismatch/
    );

    // 签名后再改包内可执行文件，打出来的 zip 解包验证必须拒绝。
    const tamperedSrc = path.join(dir, 'tampered');
    fs.mkdirSync(tamperedSrc);
    const tampered = makeFakeBundle(tamperedSrc, { version: '1.1.0' });
    fs.appendFileSync(path.join(tampered, 'Contents', 'MacOS', 'Trosa'), 'changed');
    const tamperedZip = zipBundle(tamperedSrc, tampered);
    await assert.rejects(
      extractMacBundle(tamperedZip, path.join(dir, 'tampered-out'), { version: '1.1.0' }),
      /codesign failed/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Mac 更新流：发现新版 → 校验下载解包 → 就绪 → 退出时排替换脚本', async () => {
  const dir = tempDir();
  const oldApp = makeFakeBundle(path.join(dir, 'app'), { version: '1.0.0' });
  const newSrc = path.join(dir, 'release-src');
  fs.mkdirSync(newSrc);
  const newApp = makeFakeBundle(newSrc, { version: '1.1.0' });
  const zip = zipBundle(dir, newApp);
  const zipBytes = fs.readFileSync(zip);

  const manifest = {
    version: '1.1.0',
    files: {
      arm64: { name: 'Trosa-1.1.0-mac-arm64.zip', size: zipBytes.length, sha256: sha256(zipBytes) },
    },
  };
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    if (url === MAC_MANIFEST_URL) return jsonResponse(manifest);
    return bufferResponse(zipBytes);
  };
  const notifications = [];
  const spawns = [];
  const dataDir = path.join(dir, 'userData');
  fs.mkdirSync(dataDir, { recursive: true });
  const app = {
    isPackaged: true,
    getVersion: () => '1.0.0',
    getPath: () => dataDir,
  };
  const updater = new Updater({
    app,
    platform: 'darwin',
    arch: 'arm64',
    execPath: path.join(oldApp, 'Contents', 'MacOS', 'Trosa'),
    fetchImpl,
    spawnImpl: (file, args, options) => {
      spawns.push({ file, args, options });
      return { on: () => {}, unref: () => {} };
    },
    notify: (title, body, options) => notifications.push({ title, body, options }),
    userDataPath: dataDir,
    parentPid: 4242,
  });

  // 第一次手动检查：发现新版并开始后台下载。
  const first = await updater.checkManually();
  assert.equal(first.ok, true);
  assert.equal(first.version, '1.1.0');
  assert.match(first.message, /正在后台下载/);

  // 等后台下载解包完成。
  for (let i = 0; i < 200 && !(updater.ready && updater.ready.appPath); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(requested, [MAC_MANIFEST_URL, 'https://github.com/Sisyphux/trosa/releases/download/v1.1.0/Trosa-1.1.0-mac-arm64.zip']);
  assert.equal(updater.ready && updater.ready.version, '1.1.0');
  assert.equal(fs.existsSync(updater.ready.appPath), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'updates', 'v1.1.0', 'Trosa-1.1.0-mac-arm64.zip')), false);
  assert.ok(notifications.some((n) => n.title === '更新已就绪' && n.options && n.options.action === 'install' && n.options.version === '1.1.0'));
  // 发现新版时不再提前弹提示，只在下载好之后说一次。
  assert.equal(notifications.some((n) => n.title === '发现新版本'), false);

  // 再次检查：直接返回就绪状态，不改动通知。
  const countBefore = notifications.length;
  const second = await updater.checkManually();
  assert.equal(second.ready, true);
  assert.equal(second.version, '1.1.0');
  assert.match(second.message, /重启即可生效/);
  assert.equal(notifications.length, countBefore);

  // 立即重启更新：排好脚本，目标是不含 Trosa.app 的临时目录，写权限允许。
  const targetDir = path.join(dir, 'Applications');
  fs.mkdirSync(targetDir, { recursive: true });
  const targetApp = path.join(targetDir, 'Trosa.app');
  fs.cpSync(oldApp, targetApp, { recursive: true });
  updater.execPath = path.join(targetApp, 'Contents', 'MacOS', 'Trosa');
  assert.equal(updater.installReadyCheck().ok, true);
  const install = updater.installNow();
  assert.equal(install.ok, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].file, '/bin/sh');
  assert.deepEqual(spawns[0].args.slice(0, 5), [
    updater.applyScriptPath(),
    '4242',
    updater.ready.appPath,
    targetApp,
    '1',
  ]);
  assert.equal(spawns[0].options.detached, true);
  // 已经排过任务后，退出时不再重复排。
  updater.finishQuit();
  assert.equal(spawns.length, 1);
});

test('Mac 下载失败：通知更新失败并回到未就绪', async () => {
  const dir = tempDir();
  const oldApp = makeFakeBundle(path.join(dir, 'app'), { version: '1.0.0' });
  const payload = Buffer.from('not-a-zip');
  const manifest = {
    version: '1.1.0',
    files: {
      arm64: { name: 'Trosa-1.1.0-mac-arm64.zip', size: payload.length, sha256: sha256(payload) },
    },
  };
  const notifications = [];
  const dataDir = path.join(dir, 'userData');
  fs.mkdirSync(dataDir, { recursive: true });
  const updater = new Updater({
    app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => dataDir },
    platform: 'darwin',
    arch: 'arm64',
    execPath: path.join(oldApp, 'Contents', 'MacOS', 'Trosa'),
    fetchImpl: async (url) => (url === MAC_MANIFEST_URL ? jsonResponse(manifest) : bufferResponse(payload)),
    spawnImpl: () => ({ on: () => {}, unref: () => {} }),
    notify: (title, body) => notifications.push({ title, body }),
    userDataPath: dataDir,
  });
  const result = await updater.check();
  assert.equal(result.ok, true);
  for (let i = 0; i < 200 && !notifications.some((n) => n.title === '更新失败'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(notifications.some((n) => n.title === '更新失败'));
  assert.equal(updater.ready, null);
  assert.equal(updater.downloading, '');
});

test('已是最新或检查失败：返回明确结果，不触发下载', async () => {
  const dir = tempDir();
  const oldApp = makeFakeBundle(path.join(dir, 'app'), { version: '1.1.0' });
  const notifications = [];
  const dataDir = path.join(dir, 'userData');
  fs.mkdirSync(dataDir, { recursive: true });
  let calls = 0;
  const updater = new Updater({
    app: { isPackaged: true, getVersion: () => '1.1.0', getPath: () => dataDir },
    platform: 'darwin',
    arch: 'arm64',
    execPath: path.join(oldApp, 'Contents', 'MacOS', 'Trosa'),
    fetchImpl: async (url) => {
      calls += 1;
      if (url !== MAC_MANIFEST_URL) throw new Error('不应下载');
      return jsonResponse({ version: '1.1.0', files: { arm64: { name: 'x.zip', size: 1, sha256: 'a'.repeat(64) } } });
    },
    notify: (title, body) => notifications.push({ title, body }),
    userDataPath: dataDir,
  });
  const same = await updater.checkManually();
  assert.deepEqual(same, { ok: true, message: '已是最新版本（1.1.0）' });
  assert.equal(calls, 1);
  assert.equal(notifications.length, 0);

  updater.fetchImpl = async () => ({ ok: false, status: 503, body: null });
  const failed = await updater.checkManually();
  assert.deepEqual(failed, { ok: false, message: '检查更新失败，稍后再试' });
  assert.equal(updater.ready, null);
});

test('运行位置不可写（如只读目录）：不下载，提示去 Releases', async () => {
  const dir = tempDir();
  const oldApp = makeFakeBundle(path.join(dir, 'app'), { version: '1.0.0' });
  const dataDir = path.join(dir, 'userData');
  fs.mkdirSync(dataDir, { recursive: true });
  const manifest = {
    version: '1.1.0',
    files: { arm64: { name: 'Trosa-1.1.0-mac-arm64.zip', size: 10, sha256: 'a'.repeat(64) } },
  };
  const requests = [];
  const opened = [];
  const updater = new Updater({
    app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => dataDir },
    platform: 'darwin',
    arch: 'arm64',
    execPath: path.join(oldApp, 'Contents', 'MacOS', 'Trosa'),
    fetchImpl: async (url) => {
      requests.push(url);
      return jsonResponse(manifest);
    },
    openExternal: async (url) => { opened.push(url); },
    notify: () => {},
    userDataPath: dataDir,
  });
  updater.canInstallInPlace = () => false;
  const result = await updater.checkManually();
  assert.equal(result.ok, true);
  assert.equal(result.manual, true);
  assert.match(result.message, /GitHub Releases/);
  assert.equal(requests.length, 1);
  assert.equal(opened.length, 0);
});

test('替换脚本：旧进程退出后把新 App 换到目标目录并清掉备份，不 relaunch 时不开 App', async () => {
  const dir = tempDir();
  const scriptPath = path.join(dir, 'apply-mac.sh');
  fs.writeFileSync(scriptPath, MAC_APPLY_SCRIPT, { mode: 0o755 });
  const targetDir = path.join(dir, 'Applications');
  const stagedParent = path.join(dir, 'staged');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(stagedParent, { recursive: true });
  const targetApp = path.join(targetDir, 'Trosa.app');
  const stagedApp = makeFakeBundle(stagedParent, { version: '1.1.0' });
  fs.mkdirSync(path.join(targetApp, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(targetApp, 'Contents', 'Info.plist'), 'old');

  const log = path.join(dir, 'apply.log');
  const code = await new Promise((resolve) => {
    execFile('/bin/sh', [scriptPath, '999999', stagedApp, targetApp, '0', log], (error) => {
      resolve(error ? error.code : 0);
    });
  });
  assert.equal(code, 0);
  const info = fs.readFileSync(path.join(targetApp, 'Contents', 'Info.plist'), 'utf8');
  assert.match(info, /1\.1\.0/);
  assert.equal(fs.existsSync(stagedApp), false);
  assert.deepEqual(fs.readdirSync(targetDir), ['Trosa.app']);
  const logText = fs.readFileSync(log, 'utf8');
  assert.match(logText, /replaced ok/);
});

test('替换脚本：目标目录不可写时退出码 11，原 App 保持不动', async () => {
  const dir = tempDir();
  const scriptPath = path.join(dir, 'apply-mac.sh');
  fs.writeFileSync(scriptPath, MAC_APPLY_SCRIPT, { mode: 0o755 });
  const targetDir = path.join(dir, 'Applications');
  const stagedParent = path.join(dir, 'staged');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(stagedParent, { recursive: true });
  const targetApp = path.join(targetDir, 'Trosa.app');
  const stagedApp = makeFakeBundle(stagedParent, { version: '1.1.0' });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.writeFileSync(path.join(targetApp, 'keep.txt'), 'old');
  fs.chmodSync(targetDir, 0o555);
  try {
    const log = path.join(dir, 'apply.log');
    const code = await new Promise((resolve) => {
      execFile('/bin/sh', [scriptPath, '999999', stagedApp, targetApp, '0', log], (error) => {
        resolve(error ? error.code : 0);
      });
    });
    assert.equal(code, 11);
    assert.equal(fs.readFileSync(path.join(targetApp, 'keep.txt'), 'utf8'), 'old');
    assert.equal(fs.existsSync(stagedApp), true);
  } finally {
    fs.chmodSync(targetDir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('测试通道不自动更新，即使装成了打包版也保持空闲', () => {
  const logs = [];
  let fetched = 0;
  const updater = new Updater({
    app: { isPackaged: true },
    channel: 'dev',
    platform: 'darwin',
    arch: 'arm64',
    log: (message) => logs.push(message),
    fetchImpl: async () => { fetched += 1; return { ok: false }; },
  });
  updater.start();
  assert.ok(logs.includes('updater idle (dev channel)'));
  assert.equal(fetched, 0);
});
