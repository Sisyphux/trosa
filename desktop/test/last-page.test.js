'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LastPage } = require('../src/last-page');

const BASE = 'https://app.trosa.space';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-last-page-'));
  return { dir, file: path.join(dir, 'last-page.json') };
}

test('正常退出后再启动回首页，不恢复上次页面', () => {
  const { dir, file } = tempFile();
  try {
    const first = new LastPage(file, BASE);
    first.note(`${BASE}/customers/12`);
    first.markClean();
    const second = new LastPage(file, BASE);
    assert.equal(second.restoreUrl(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('异常退出（没走正常退出流程）后恢复上次站内页面', () => {
  const { dir, file } = tempFile();
  try {
    // 模拟上次运行停在客户页时断电：文件里是 clean:false 的站内地址。
    fs.writeFileSync(file, JSON.stringify({ url: `${BASE}/customers/12?tab=timeline`, clean: false, at: 1 }), 'utf8');
    const page = new LastPage(file, BASE);
    assert.equal(page.restoreUrl(), `${BASE}/customers/12?tab=timeline`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('不恢复站外、接口和坏掉的地址', () => {
  for (const url of [
    'https://evil.example/today',
    'http://app.trosa.space/today',
    `${BASE}/api/auth/me`,
    'javascript:alert(1)',
    'about:blank',
    '',
  ]) {
    const { dir, file } = tempFile();
    try {
      fs.writeFileSync(file, JSON.stringify({ url, clean: false, at: 1 }), 'utf8');
      const page = new LastPage(file, BASE);
      assert.equal(page.restoreUrl(), '', url);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('note 防抖落盘，markClean 立刻标成正常退出', async () => {
  const { dir, file } = tempFile();
  try {
    const page = new LastPage(file, BASE);
    page.note(`${BASE}/inbox`);
    page.note(`${BASE}/inbox`);
    page.note('https://evil.example/x');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.url, `${BASE}/inbox`);
    assert.equal(saved.clean, false);
    page.markClean();
    const clean = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(clean.clean, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
