'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const shellCalls = [];
const fakeShell = {
  openPath: async (target) => { shellCalls.push(['openPath', target]); return ''; },
  showItemInFolder: (target) => { shellCalls.push(['showItemInFolder', target]); },
};
const originalRequire = Module.prototype.require;
Module.prototype.require = function patchedRequire(id) {
  if (id === 'electron') return { shell: fakeShell };
  return originalRequire.apply(this, arguments);
};
const { Downloads } = require('../src/downloads');
Module.prototype.require = originalRequire;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-downloads-'));
}

function fakeItem(filename, extra = {}) {
  const item = new EventEmitter();
  item.getResponseHeaders = () => ({});
  item.getFilename = () => filename;
  item.setSavePath = (target) => { item._path = target; };
  item.getSavePath = () => item._path;
  item.cancel = () => { item._cancelled = true; };
  Object.assign(item, extra);
  return item;
}

test('同名并发下载各自占位，不会选到同一个文件', () => {
  const dir = tempDir();
  try {
    const session = new EventEmitter();
    const downloads = new Downloads({ directory: dir });
    downloads.attach(session);
    const a = fakeItem('报价单.xlsx');
    const b = fakeItem('报价单.xlsx');
    session.emit('will-download', {}, a);
    session.emit('will-download', {}, b);
    assert.equal(path.basename(a.getSavePath()), '报价单.xlsx');
    assert.equal(path.basename(b.getSavePath()), '报价单 (2).xlsx');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('下载完成写历史并通知文件路径；取消会删掉半截文件', () => {
  const dir = tempDir();
  try {
    const downloadDir = path.join(dir, 'out');
    const historyFile = path.join(dir, 'downloads.json');
    const notices = [];
    const session = new EventEmitter();
    const downloads = new Downloads({
      directory: downloadDir,
      historyFile,
      notify: (title, body, filePath) => notices.push({ title, body, filePath }),
    });
    downloads.attach(session);

    const ok = fakeItem('a.pdf');
    session.emit('will-download', {}, ok);
    fs.writeFileSync(ok.getSavePath(), 'pdf', 'utf8');
    ok.emit('done', {}, 'completed');
    assert.equal(downloads.recent[0].name, 'a.pdf');
    assert.equal(downloads.recent[0].path, ok.getSavePath());
    const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert.equal(saved[0].name, 'a.pdf');
    const doneNotice = notices.find((row) => row.title === '下载完成');
    assert.equal(doneNotice.filePath, ok.getSavePath());

    const cancelled = fakeItem('b.pdf');
    session.emit('will-download', {}, cancelled);
    fs.writeFileSync(cancelled.getSavePath(), 'partial', 'utf8');
    cancelled.emit('done', {}, 'cancelled');
    assert.equal(fs.existsSync(cancelled.getSavePath()), false);
    assert.equal(downloads.recent.some((row) => row.name === 'b.pdf'), false);
    assert.equal(notices.some((row) => row.title === '下载失败'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('重启后最近下载从历史文件恢复；缺文件时退回文件夹定位', async () => {
  const dir = tempDir();
  try {
    const historyFile = path.join(dir, 'downloads.json');
    fs.writeFileSync(historyFile, JSON.stringify([
      { name: 'gone.pdf', path: path.join(dir, 'gone.pdf'), at: 1 },
    ]), 'utf8');
    const downloads = new Downloads({ directory: path.join(dir, 'out'), historyFile });
    assert.equal(downloads.recent.length, 1);
    shellCalls.length = 0;
    assert.equal(await downloads.openRecent(0), false);
    assert.deepEqual(shellCalls[0], ['showItemInFolder', path.join(dir, 'gone.pdf')]);
    assert.equal(downloads.revealRecent(0), true);
    assert.deepEqual(shellCalls[1], ['showItemInFolder', path.join(dir, 'gone.pdf')]);
    assert.equal(downloads.revealRecent(5), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
