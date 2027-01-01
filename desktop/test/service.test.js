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

test('保存沟通：透出服务端的待办冲突码', async () => {
  const session = fakeSession({ error: '所选待办已完成或已变更，未保存本次记录', code: 'task_conflict' }, { status: 409 });
  const result = await service.saveFollow(session, 'http://127.0.0.1', 7, { activity_content: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.code, 'task_conflict');
  assert.match(result.error, /所选待办已完成或已变更/);
  assert.equal(result.uncertain, undefined);
});

test('保存沟通：网络异常与 5xx 标记结果未知，4xx 明确失败', async () => {
  const base = 'http://127.0.0.1';
  const offline = await service.saveFollow(fakeSession(null, { throws: true }), base, 7, { activity_content: 'x' });
  assert.equal(offline.ok, false);
  assert.equal(offline.uncertain, true);
  assert.match(offline.error, /尚未确认/);
  const serverError = await service.saveFollow(fakeSession({ error: 'boom' }, { status: 500 }), base, 7, { activity_content: 'x' });
  assert.equal(serverError.ok, false);
  assert.equal(serverError.status, 500);
  assert.equal(serverError.uncertain, true);
  const truncated = await service.saveFollow(fakeSession('<html>', { status: 200 }), base, 7, { activity_content: 'x' });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.uncertain, true);
  const timeout = await service.saveFollow(fakeSession({ error: 'timeout' }, { status: 408 }), base, 7, { activity_content: 'x' });
  assert.equal(timeout.uncertain, true);
  const invalid = await service.saveFollow(fakeSession({ error: '请填写发生了什么' }, { status: 400 }), base, 7, { activity_content: 'x' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.uncertain, undefined);
  const conflict = await service.saveFollow(fakeSession({ error: '冲突', code: 'task_conflict' }, { status: 409 }), base, 7, { activity_content: 'x' });
  assert.equal(conflict.uncertain, undefined);
});

test('撤销动作：按令牌提交撤销并识别失败', async () => {
  const okSession = fakeSession({ success: true, status: 'undone' });
  const ok = await service.undoAction(okSession, 'http://127.0.0.1', 'tok-1');
  assert.equal(ok.ok, true);
  assert.deepEqual(okSession.calls, ['http://127.0.0.1/api/undo/tok-1']);
  const bad = await service.undoAction(fakeSession({ error: '撤销记录不存在或已经使用' }, { status: 404 }), 'http://127.0.0.1', 'tok-2');
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 404);
  assert.match(bad.error, /撤销记录不存在/);
  const empty = await service.undoAction(okSession, 'http://127.0.0.1', '');
  assert.equal(empty.ok, false);
  assert.equal(okSession.calls.length, 1);
});

function scriptedSession(handler) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const result = await handler(url, init, calls);
      const body = JSON.stringify(result.body || {});
      return { status: result.status || 200, ok: (result.status || 200) < 400, text: async () => body };
    },
  };
}

test('小窗保存：显式完成 A 且回执一致才成功', async () => {
  const session = scriptedSession(async () => ({
    body: { success: true, id: 11, duplicate: false, undo_token: 'tok-ok', completed_task: { id: 5 }, activity: { content: 'x' } },
  }));
  const follow = { activity_content: 'x', source: 'desktop_quick_capture', complete_task_id: 5 };
  const result = await service.saveCaptureFollow(session, 'http://127.0.0.1', 7, follow);
  assert.equal(result.ok, true);
  assert.equal(result.result.completed_task.id, 5);
  assert.equal(session.calls.length, 1);
  assert.equal(JSON.parse(session.calls[0].init.body).complete_task_id, 5);
});

test('小窗保存：旧服务忽略指定待办而完成其他任务时自动撤销并报错', async () => {
  const session = scriptedSession(async (url) => {
    if (url.endsWith('/api/undo/tok-wrong')) return { body: { success: true, status: 'undone' } };
    return { body: { success: true, id: 12, duplicate: false, undo_token: 'tok-wrong', completed_task: { id: 6 } } };
  });
  const follow = { activity_content: 'x', source: 'desktop_quick_capture', complete_task_id: 5 };
  const result = await service.saveCaptureFollow(session, 'http://127.0.0.1', 7, follow);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'receipt_mismatch');
  assert.equal(result.rolledBack, true);
  assert.match(result.error, /已撤销本次记录/);
  assert.deepEqual(session.calls.map((call) => new URL(call.url).pathname), [
    '/api/customers/7/follow_history', '/api/undo/tok-wrong',
  ]);
});

test('小窗保存：仅记录却完成了待办时自动撤销并报错', async () => {
  const session = scriptedSession(async (url) => {
    if (url.endsWith('/api/undo/tok-race')) return { body: { success: true, status: 'undone' } };
    return { body: { success: true, id: 13, duplicate: false, undo_token: 'tok-race', completed_task: { id: 9 } } };
  });
  const follow = { activity_content: 'x', source: 'desktop_quick_capture', complete_task_id: null };
  const result = await service.saveCaptureFollow(session, 'http://127.0.0.1', 7, follow);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'receipt_mismatch');
  assert.equal(result.rolledBack, true);
  assert.equal(session.calls.length, 2);
});

test('小窗保存：回执不符且没有撤销凭据时不冒充成功', async () => {
  const session = scriptedSession(async () => ({
    body: { success: true, id: 14, duplicate: false, undo_token: '', completed_task: { id: 6 } },
  }));
  const follow = { activity_content: 'x', source: 'desktop_quick_capture', complete_task_id: 5 };
  const result = await service.saveCaptureFollow(session, 'http://127.0.0.1', 7, follow);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'receipt_mismatch');
  assert.equal(result.rolledBack, false);
  assert.match(result.error, /本次结果不明/);
  assert.equal(session.calls.length, 1);
});

test('小窗保存：显式目标冲突原样报错且不触发撤销', async () => {
  const session = scriptedSession(async () => ({
    status: 409, body: { error: '所选待办已完成或已变更，未保存本次记录', code: 'task_conflict' },
  }));
  const follow = { activity_content: 'x', source: 'desktop_quick_capture', complete_task_id: 5 };
  const result = await service.saveCaptureFollow(session, 'http://127.0.0.1', 7, follow);
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.code, 'task_conflict');
  assert.equal(session.calls.length, 1);
});

test('requestJson 用 AbortSignal 做超时，不把 timeout 字段交给 fetch', async () => {
  const seen = [];
  const session = {
    fetch: async (url, init) => {
      seen.push({ url, init });
      return { status: 200, ok: true, text: async () => '{"ok":true}' };
    },
  };
  const result = await service.requestJson(session, 'http://127.0.0.1/x', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', timeout: 1200,
  });
  assert.equal(result.ok, true);
  assert.equal(result.payload.ok, true);
  assert.equal(seen[0].init.timeout, undefined);
  assert.equal(seen[0].init.credentials, 'include');
  assert.ok(seen[0].init.signal instanceof AbortSignal);
  assert.equal(seen[0].init.method, 'POST');
});

test('requestJson 合并调用方传入的 signal 与超时 signal', async () => {
  const controller = new AbortController();
  let seenSignal;
  const session = {
    fetch: async (url, init) => {
      seenSignal = init.signal;
      return { status: 200, ok: true, text: async () => '' };
    },
  };
  await service.requestJson(session, 'http://127.0.0.1/x', { signal: controller.signal, timeout: 5000 });
  assert.ok(seenSignal instanceof AbortSignal);
  controller.abort();
  assert.equal(seenSignal.aborted, true);
});
