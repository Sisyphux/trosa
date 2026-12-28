'use strict';

/**
 * 本地前端覆盖（local-ui.js）的行为用例：哪些路径算页面、静态文件怎么解析，
 * 以及登录页 HTML 从本地读、其余请求原样交给正式服务。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installLocalUi, isPagePath, resolveAsset, localVersion } = require('../src/local-ui');

function makeStatic() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-local-ui-'));
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    '<!doctype html><html><head><meta charset="UTF-8"><meta name="app-version" content="{{VERSION}}"></head><body><script src="/app.js?v={{VERSION}}"></script></body></html>'
  );
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("local");');
  fs.writeFileSync(path.join(dir, 'swiss-d.css'), 'body{}');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'nested.js'), '1');
  return dir;
}

test('页面路径：只有正式站点返回 index 的路径才走本地页面', () => {
  for (const ok of ['/', '/today', '/inbox', '/customers', '/customers/12', '/customers/acme', '/calendar', '/history', '/logs', '/weekly', '/settings', '/invite/abc', '/today/']) {
    assert.equal(isPagePath(ok), true, ok);
  }
  for (const no of ['/api/version', '/api/auth/users', '/app.js', '/customers/12/edit', '/index.html', '/privacy', '/shared_weekly_view', '']) {
    assert.equal(isPagePath(no), false, no);
  }
});

test('静态资源解析：命中本地文件，越界和模板文件不放行', () => {
  const dir = makeStatic();
  assert.equal(resolveAsset(dir, '/app.js'), path.join(dir, 'app.js'));
  assert.equal(resolveAsset(dir, '/swiss-d.css'), path.join(dir, 'swiss-d.css'));
  assert.equal(resolveAsset(dir, '/sub/nested.js'), path.join(dir, 'sub', 'nested.js'));
  assert.equal(resolveAsset(dir, '/missing.js'), null);
  assert.equal(resolveAsset(dir, '/index.html'), null);
  assert.equal(resolveAsset(dir, '/../secret'), null);
  assert.equal(resolveAsset(dir, '/sub/../../secret'), null);
  assert.equal(resolveAsset(dir, '/%2e%2e/secret'), null);
  assert.equal(resolveAsset(dir, '/%E0%A4%A'), null);
  assert.equal(resolveAsset(dir, '/sub'), null);
});

test('本地版本指纹：同样的文件得到同样的值，改动后变化', () => {
  const dir = makeStatic();
  const first = localVersion(dir);
  assert.match(first, /^local-[0-9a-f]{12}$/);
  assert.equal(localVersion(dir), first);
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("changed longer");');
  const second = localVersion(dir);
  assert.notEqual(second, first);
  assert.match(second, /^local-[0-9a-f]{12}$/);
});

test('本地覆盖：页面用线上版本号，静态文件从本地读，其他请求转发并带 cookie', async () => {
  const dir = makeStatic();
  let handler = null;
  const forwarded = [];
  const session = {
    protocol: { handle: (scheme, fn) => { assert.equal(scheme, 'https'); handler = fn; } },
    fetch: async (input, options) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'https://app.trosa.space/api/version') {
        return new Response(JSON.stringify({ version: 'abc123def456' }), { status: 200 });
      }
      forwarded.push({ url, options });
      return new Response('upstream', { status: 200 });
    },
  };
  const ok = installLocalUi({ session, staticDir: dir, baseUrl: 'https://app.trosa.space' });
  assert.equal(ok, true);
  assert.equal(typeof handler, 'function');

  const page = await handler({ url: 'https://app.trosa.space/today', method: 'GET' });
  const html = await page.text();
  assert.match(html, /content="abc123def456"/);
  assert.match(html, /app\.js\?v=abc123def456/);
  assert.doesNotMatch(html, /\{\{VERSION\}\}/);
  assert.equal(page.headers.get('cache-control'), 'no-store');

  const asset = await handler({ url: 'https://app.trosa.space/app.js?v=abc123def456', method: 'GET' });
  assert.equal(await asset.text(), 'console.log("local");');
  assert.match(asset.headers.get('content-type'), /javascript/);

  // API 和其他域名原样转发给真实网络
  const api = await handler({ url: 'https://app.trosa.space/api/auth/users', method: 'GET' });
  assert.equal(await api.text(), 'upstream');
  await handler({ url: 'https://app.trosa.space/api/auth/login', method: 'POST' });
  await handler({ url: 'https://fonts.gstatic.com/x.woff2', method: 'GET' });
  assert.deepEqual(forwarded.map((item) => item.url), [
    'https://app.trosa.space/api/auth/users',
    'https://app.trosa.space/api/auth/login',
    'https://fonts.gstatic.com/x.woff2',
  ]);
  for (const item of forwarded) assert.equal(item.options.bypassCustomProtocolHandlers, true);
});

test('本地覆盖：没有 index.html 时不安装', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-local-ui-empty-'));
  let handled = false;
  const session = {
    protocol: { handle: () => { handled = true; } },
    fetch: async () => new Response('x'),
  };
  assert.equal(installLocalUi({ session, staticDir: dir, baseUrl: 'https://app.trosa.space' }), false);
  assert.equal(handled, false);
});
