'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const originalRequire = Module.prototype.require;
Module.prototype.require = function patchedRequire(id) {
  if (id === 'electron') return { shell: { openExternal: async () => {} } };
  return originalRequire.apply(this, arguments);
};
const { ExternalFlows } = require('../src/external');
Module.prototype.require = originalRequire;

const BASE = 'https://app.trosa.space';

function makeSession() {
  const sets = [];
  return {
    sets,
    cookies: {
      set: async (cookie) => { sets.push(cookie); return true; },
      get: async () => [],
    },
    fetch: async () => ({ status: 200, headers: { get: () => null, getSetCookie: () => [] } }),
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-external-'));
}

test('构造时不把旧 cookie 罐写回桌面会话，避免重启盖掉新登录', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'external-auth.json'), JSON.stringify({
      cookies: [{ key: 'session', value: 'old', path: '/', domain: 'app.trosa.space', sameSite: 'Lax' }],
    }), 'utf8');
    const session = makeSession();
    const flows = new ExternalFlows({ authDir: dir, baseUrl: BASE, session });
    assert.equal(session.sets.length, 0);
    assert.equal(flows.jar.size, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('捕获 Set-Cookie：sameSite 规范化、None 强制 Secure、Max-Age/Expires 都能算过期时间', async () => {
  const dir = tempDir();
  try {
    const session = makeSession();
    const flows = new ExternalFlows({ authDir: dir, baseUrl: BASE, session });
    const now = Math.floor(Date.now() / 1000);
    const response = {
      headers: {
        getSetCookie: () => [
          'session=abc; Path=/; SameSite=None; Max-Age=3600; HttpOnly',
          `theme=dark; Path=/; SameSite=Strict; Expires=${new Date((now + 7200) * 1000).toUTCString()}`,
          'stale=gone; Max-Age=0',
        ],
      },
    };
    await flows._capture(response);
    const byName = new Map(session.sets.map((cookie) => [cookie.name, cookie]));
    const sessionCookie = byName.get('session');
    assert.equal(sessionCookie.value, 'abc');
    assert.equal(sessionCookie.sameSite, 'no_restriction');
    assert.equal(sessionCookie.secure, true);
    assert.equal(sessionCookie.httpOnly, true);
    assert.ok(Math.abs(sessionCookie.expirationDate - (now + 3600)) <= 2);
    const theme = byName.get('theme');
    assert.equal(theme.sameSite, 'strict');
    assert.ok(Math.abs(theme.expirationDate - (now + 7200)) <= 5);
    assert.equal(byName.has('stale'), false);
    // 落盘（原子写）且文件里没有失效 cookie。
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'external-auth.json'), 'utf8'));
    assert.deepEqual(saved.cookies.map((cookie) => cookie.key).sort(), ['session', 'theme']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('退出登录清空 cookie 罐并停掉授权轮询', () => {
  const dir = tempDir();
  try {
    const session = makeSession();
    const flows = new ExternalFlows({ authDir: dir, baseUrl: BASE, session });
    flows.jar.set('session', { key: 'session', value: 'abc', path: '/', domain: 'app.trosa.space' });
    flows._persist();
    flows._watch = setInterval(() => {}, 1000);
    const file = path.join(dir, 'external-auth.json');
    assert.ok(fs.existsSync(file));
    flows.clear();
    assert.equal(flows.jar.size, 0);
    assert.equal(fs.existsSync(file), false);
    assert.equal(flows._watch, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
