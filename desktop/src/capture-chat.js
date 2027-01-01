'use strict';

const { requestJson } = require('./service');
const { createHash } = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createCaptureChat(session, baseUrl) {
  const known = new Map();
  const attempts = new Map();
  const base = baseUrl.replace(/\/$/, '');
  const fail = (code, error) => ({ ok: false, code, error });
  async function request(path, options) {
    let result;
    try { result = await requestJson(session, base + path, options); }
    catch { throw new Error('连接中断或请求超时'); }
    if (!result.ok) {
      const detail = result.payload?.error;
      const error = new Error(typeof detail === 'string' ? detail : detail?.message || '请求失败，请重试');
      const transient = result.status >= 500 || [408,429].includes(result.status);
      error.code = transient ? 'service_unavailable' : detail?.code || (result.status === 401 ? 'unauthorized' : 'http_error');
      error.status = result.status;
      throw error;
    }
    if (!result.payload || typeof result.payload !== 'object') throw Object.assign(new Error('无效的响应'), {code:'invalid_response'});
    return result.payload;
  }
  const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const path = id => '/api/inbox/threads/' + encodeURIComponent(id);
  function checkThread(thread, customerId, expectedId) {
    if (!thread || (expectedId && thread.id !== expectedId) || !UUID.test(String(thread.id || '')) || thread.subject !== `customer:${customerId}`) {
      const error = new Error('会话与客户不匹配，请重新打开'); error.code = 'customer_mismatch'; throw error;
    }
    if (known.size >= 128) known.delete(known.keys().next().value);
    known.set(thread.id, customerId);
    return thread;
  }
  async function full(id, customerId, minRevision) {
    const thread = checkThread((await request(path(id))).thread, customerId, id);
    if (!Number.isSafeInteger(thread.revision) || thread.revision < minRevision) {
      return fail('invalid_response', '会话版本不一致，请重新读取');
    }
    return { ok: true, thread: { ...thread, messages: (thread.messages || []).slice(-20) } };
  }
  async function authorize(id, customerId) {
    if (known.get(id) !== customerId) checkThread((await request(path(id))).thread, customerId, id);
  }
  return async function captureChat(op, args = {}) {
    try {
      const customerId = Number(args.customerId);
      if (!Number.isSafeInteger(customerId) || customerId <= 0) return fail('invalid_request', '客户无效');
      if (op === 'load') {
        const list = await request('/api/inbox/threads?status=all&subject=' + encodeURIComponent('customer:' + customerId) + '&limit=1');
        const thread = (list.threads || [])[0];
        if (!thread) return { ok: true, thread: null, suggestions: [] };
        checkThread(thread, customerId);
        return await full(thread.id, customerId, thread.revision);
      }
      const id = String(args.threadId || '');
      if ((op !== 'send' || id) && !UUID.test(id)) return fail('invalid_request', '会话无效');
      if (op === 'poll' || op === 'suggestions') {
        if (!Number.isSafeInteger(args.revision) || args.revision < 0) return fail('invalid_request', '会话版本无效');
        await authorize(id, customerId);
        if (op === 'suggestions') {
          const data = await request('/api/inbox/customer-threads/' + id + '/suggestions');
          if (!Array.isArray(data.suggestions)) return fail('invalid_response', '无法读取建议');
          const suggestions = data.suggestions.filter(s => s?.status === 'pending' &&
            s.thread_id === id && Number(s.customer_id) === customerId);
          return { ok:true, threadId:id, revision:args.revision, suggestions };
        }
        const brief = (await request(path(id) + '?brief=1')).thread;
        if (!brief || brief.id !== id || !Number.isSafeInteger(brief.revision) || brief.revision < args.revision) return fail('invalid_response', '会话状态无效');
        if (brief.revision === args.revision) return { ok: true, unchanged: true };
        return await full(id, customerId, brief.revision);
      }
      if (op !== 'send' && op !== 'decide') return fail('invalid_request', '操作无效');
      const key = String(args.key || '');
      if (!key || key.length > 200) return fail('invalid_request', '缺少有效的请求标识');
      const signature = createHash('sha256').update(JSON.stringify({ op, args })).digest('hex');
      let attempt = attempts.get(key);
      if (attempt && attempt.signature !== signature) return fail('idempotency_conflict', '请求标识已用于其他内容');
      if (attempt?.result) return attempt.result;
      if (attempt?.busy) return fail('in_progress', '正在处理，请稍候');
      if (attempt?.uploadUnknown) return fail('upload_unknown', '截图上传结果不明，请重新选择截图后再试');
      if (!attempt) {
        if (attempts.size >= 64) {
          const oldest = [...attempts].find(([,entry]) => !entry.busy && entry.result);
          if (oldest) attempts.delete(oldest[0]);
        }
        attempt = { signature };
        attempts.set(key, attempt);
      }
      attempt.busy = true;
      try {
        if (op === 'send') {
          const text = typeof args.text === 'string' ? args.text.trim() : '';
          if (!text || text.length > 8000 || (id && (!Number.isSafeInteger(args.revision) || args.revision < 0 || !['open', 'closed'].includes(args.status)))) return fail('invalid_request', '消息或会话版本无效');
          if (args.quote && (typeof args.quote.text !== 'string' || !args.quote.text.trim() || args.quote.text.length > 500 || (args.quote.author != null && (typeof args.quote.author !== 'string' || args.quote.author.length > 40)))) return fail('invalid_request', '引用内容无效');
          if (args.image && (typeof args.image !== 'string' || args.image.length > 14 * 1024 * 1024 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(args.image))) return fail('invalid_request', '截图无效');
          if (!attempt.threadId) {
            if (id) { await authorize(id, customerId); attempt.threadId = id; attempt.revision = args.revision; attempt.status = args.status; }
            else {
              const opened = await request('/api/inbox/customers/' + customerId + '/thread', post({idempotency_key:'open-' + key.slice(0,195)}));
              const thread = checkThread(opened.thread, customerId);
              attempt.threadId = thread.id; attempt.revision = thread.revision; attempt.status = thread.status;
            }
          }
          if (args.image && !attempt.attachmentId) {
            const form = new FormData();
            form.append('file', new Blob([Buffer.from(args.image.split(',')[1], 'base64')], { type: 'image/png' }), '截图.png');
            let uploaded;
            try { uploaded = await request('/api/inbox/uploads', { method: 'POST', body: form, timeout: 30000 }); }
            catch (error) { if (!error.code) attempt.uploadUnknown = true; throw error; }
            if (!uploaded.file_object_id) return fail('invalid_response', '截图上传结果无效');
            attempt.attachmentId = uploaded.file_object_id;
          }
          if (!attempt.body) {
            attempt.body = { text, seen_revision: attempt.revision, idempotency_key: key };
            if (args.quote) attempt.body.quote = { text: args.quote.text, ...(args.quote.author ? { author: args.quote.author } : {}) };
            if (attempt.attachmentId) attempt.body.attachment_ids = [attempt.attachmentId];
          }
          const result = await request(path(attempt.threadId) + (attempt.status === 'closed' ? '/resume' : '/reply'), post(attempt.body));
          const thread = checkThread(result.thread, customerId, attempt.threadId);
          attempt.result = { ok: true, thread: { ...thread, messages: (thread.messages || []).slice(-20) }, message: result.message };
        } else {
          if (!UUID.test(String(args.suggestionId || '')) || !['confirm', 'ignore'].includes(args.action) || (args.payload != null && (typeof args.payload !== 'object' || Array.isArray(args.payload))) || JSON.stringify(args.payload || {}).length > 12000) return fail('invalid_request', '建议操作无效');
          await authorize(id, customerId);
          if (!attempt.body) {
            const data = await request('/api/inbox/customer-threads/' + id + '/suggestions');
            const suggestion = (data.suggestions || []).find(item => item.id === args.suggestionId);
            if (!suggestion || !['task', 'communication'].includes(suggestion.type)) return fail('invalid_request', '该建议不能在小窗处理');
            attempt.body = { action: args.action, payload: args.payload || {}, idempotency_key: key };
          }
          const result = await request('/api/inbox/customer-threads/' + id + '/suggestions/' + encodeURIComponent(args.suggestionId) + '/decision', post(attempt.body));
          if (result.suggestion?.id !== args.suggestionId) return fail('invalid_response','建议保存结果不明，请重试');
          attempt.result = { ok: true, suggestion: result.suggestion, undo_token: result.undo_token };
        }
        return attempt.result;
      } finally { attempt.busy = false; }
    } catch (error) {
      const code = error.code || 'network_error';
      const failure = fail(code, code === 'thread_changed' ? '会话有新消息，请刷新后确认再发送' : code === 'network_error' ? '网络或请求超时，结果可能已提交，请用原请求重试' : error.message || '请求失败');
      if (Number.isInteger(error.status)) failure.status = error.status;
      return failure;
    }
  };
}

module.exports = { createCaptureChat };
