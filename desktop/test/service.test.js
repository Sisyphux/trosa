'use strict';

const test = require('node:test');
const assert = require('node:assert');
const service = require('../src/service');

function fakeSession(payload, { status = 200, throws = false } = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push(url);
      if (throws) throw new Error('offline');
      const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      return {
        status,
        ok: status >= 200 && status < 300,
        text: async () => body,
      };
    },
  };
}

test('Gmail 状态：未连接时如实报未连接', async () => {
  const session = fakeSession({ connected: false, status: 'not_connected' });
  const status = await service.gmailStatus(session, 'https://app.trosa.space');
  assert.equal(status.ok, true);
  assert.equal(status.connected, false);
  assert.equal(status.status, 'not_connected');
  assert.equal(session.calls[0], 'https://app.trosa.space/api/integrations/gmail/status');
});

test('Gmail 状态：连上后带出邮箱', async () => {
  const session = fakeSession({ connected: true, status: 'connected', email: 'a@b.com' });
  const status = await service.gmailStatus(session, 'https://app.trosa.space');
  assert.equal(status.ok, true);
  assert.equal(status.connected, true);
  assert.equal(status.email, 'a@b.com');
});

test('Gmail 状态：401 和网络错误都不算连上', async () => {
  const denied = await service.gmailStatus(
    fakeSession({ error: '未登录', login_required: true }, { status: 401 }),
    'https://app.trosa.space'
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 401);

  const offline = await service.gmailStatus(fakeSession(null, { throws: true }), 'https://app.trosa.space');
  assert.equal(offline.ok, false);
  assert.match(offline.error, /offline/);
});

test('Gmail 状态：非 JSON 响应不当成已连接', async () => {
  const session = fakeSession('<html>login</html>', { status: 200 });
  const status = await service.gmailStatus(session, 'https://app.trosa.space');
  assert.equal(status.ok, false);
  assert.equal(status.connected, undefined);
});

test('记录截图上传至所选客户，收到文件编号才算成功', async () => {
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const session = fakeSession({ created: [{ id: 26 }] });
  const base = 'http://127.0.0.1';
  assert.deepEqual(await service.uploadCaptureImage(session, base, 7, image), { ok: true, id: 26 });
  assert.deepEqual(session.calls, [base + '/api/customers/7/files']);
  assert.equal((await service.uploadCaptureImage(session, base, 0, image)).ok, false);
  assert.equal((await service.uploadCaptureImage(session, base, 7, 'invalid')).ok, false);
  assert.equal(session.calls.length, 1);
  assert.equal((await service.uploadCaptureImage(fakeSession({}), base, 7, image)).ok, false);
  assert.equal((await service.uploadCaptureImage(fakeSession({}, { throws: true }), base, 7, image)).ok, false);
});
