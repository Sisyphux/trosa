'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDiagnostics } = require('../src/diagnostics');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-diag-'));
}

test('写启动/警告/错误日志，带时间戳和级别', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'logs', 'desktop.log');
    const diag = createDiagnostics(file, { now: () => new Date('2026-12-28T01:02:03.000Z') });
    diag.info('start');
    diag.warn('did-fail-load');
    diag.error('renderer gone');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /2026-12-28T01:02:03\.000Z INFO start\n/);
    assert.match(text, /WARN did-fail-load\n/);
    assert.match(text, /ERROR renderer gone\n/);
    assert.equal(text.trim().split('\n').length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('超过大小上限时轮转一份 .1，新日志写进新文件', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'desktop.log');
    fs.writeFileSync(file, 'x'.repeat(200), 'utf8');
    const diag = createDiagnostics(file, { maxBytes: 100 });
    diag.info('fresh');
    assert.ok(fs.existsSync(`${file}.1`));
    assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), 'x'.repeat(200));
    assert.match(fs.readFileSync(file, 'utf8'), /INFO fresh/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('写不进去时静默停写，不抛错影响正常使用', () => {
  const dir = tempDir();
  try {
    // 把 file 指向一个目录：mkdir 成功但 append 会失败。
    const file = path.join(dir, 'blocked');
    fs.mkdirSync(file);
    const diag = createDiagnostics(file);
    assert.doesNotThrow(() => diag.error('boom'));
    assert.doesNotThrow(() => diag.info('again'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
