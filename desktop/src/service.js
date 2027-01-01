'use strict';

/**
 * 桌面端用到的接口调用。
 *
 * 只走窗口自己的 session cookie（就是网页登录的那一份），不经过渲染进程，
 * 因此注入脚本不需要拿到任何凭据。所有 GET 失败都当"这次没数据"处理，
 * 后续轮询会再试；登录态确认失效才返回 loggedIn:false，交给主进程决定
 * 是否把人带回登录页。
 */

const core = require('./core');

const POLL_TIMEOUT_MS = 15000;

/**
 * session.fetch 用的是标准 RequestInit，不认识 `timeout` 字段；
 * 不挂 AbortSignal 的话连接半开时会一直挂着，把轮询的 pollBusy 永久卡死。
 */
async function requestJson(session, url, options) {
  const { timeout, signal, ...rest } = options || {};
  const limit = Number(timeout) > 0 ? Number(timeout) : POLL_TIMEOUT_MS;
  const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(limit)
    : null;
  const combined = signal && timeoutSignal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : (signal || timeoutSignal);
  const init = Object.assign({ credentials: 'include' }, rest);
  if (combined) init.signal = combined;
  const response = await session.fetch(url, init);
  let payload = null;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch (error) {
      payload = null;
    }
  }
  return { status: response.status, ok: response.ok, payload, text };
}

function jsonRequest(body, timeout) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeout,
  };
}

async function pollView(session, baseUrl, today) {
  const result = {
    ok: false,
    loggedIn: false,
    reminders: [],
    counts: null,
    reminderStatus: null,
    countsStatus: null,
    today,
  };
  try {
    const me = await requestJson(session, `${baseUrl}/api/auth/me`);
    if (me.status === 401 || (me.payload && me.payload.logged_in === false)) {
      return Object.assign(result, { ok: true, loggedIn: false });
    }
    if (!me.ok) return result;
    result.loggedIn = true;
  } catch (error) {
    return result;
  }
  const [reminders, counts] = await Promise.all([
    requestJson(session, `${baseUrl}/api/reminders/today`).catch((error) => ({ error })),
    requestJson(session, `${baseUrl}/api/inbox/counts`).catch((error) => ({ error })),
  ]);
  if (reminders && Array.isArray(reminders.payload)) {
    result.reminders = reminders.payload;
    result.reminderStatus = reminders.status;
  }
  if (counts && counts.payload && typeof counts.payload === 'object') {
    result.counts = counts.payload;
    result.countsStatus = counts.status;
  }
  result.ok = result.reminderStatus === 200 || result.countsStatus === 200;
  return result;
}

async function fetchCustomers(session, baseUrl, search, limit) {
  const term = String(search || '').trim();
  if (!term) return { ok: true, customers: [] };
  const url = new URL('/api/customers', baseUrl);
  url.searchParams.set('search', term);
  url.searchParams.set('per_page', String(Math.min(20, Math.max(5, Number(limit) || 8))));
  try {
    const response = await requestJson(session, url.href);
    if (response.status !== 200 || !response.payload) {
      return { ok: false, status: response.status, customers: [] };
    }
    const rows = Array.isArray(response.payload.customers) ? response.payload.customers : [];
    return {
      ok: true,
      total: Number(response.payload.total || rows.length),
      customers: rows.map((row) => ({
        id: Number(row.id),
        name: String(row.name || row.company || `客户 ${row.id}`),
        company: String(row.company || ''),
        country: String(row.country || ''),
        level: String(row.level || ''),
        stage: String(row.business_stage || row.status || ''),
        contact: String(row.contact_name || row.primary_contact || ''),
      })),
    };
  } catch (error) {
    return { ok: false, customers: [], error: String(error && error.message ? error.message : error) };
  }
}

async function customersByIds(session, baseUrl, ids) {
  const unique = Array.from(new Set((ids || []).map((id) => Number(id)).filter((id) => id > 0))).slice(0, 5);
  const found = [];
  for (const id of unique) {
    try {
      const response = await requestJson(session, `${baseUrl}/api/customers/${id}`);
      if (response.status === 200 && response.payload) {
        // 客户详情是扁平对象（id/name/company/contacts...），不是 {customer: ...}。
        const row = response.payload.customer || response.payload;
        const contacts = Array.isArray(row.contacts) ? row.contacts : [];
        const primary = contacts.find((item) => item && (item.is_primary || Number(item.is_primary) === 1)) || contacts[0] || {};
        found.push({
          id: Number(row.id || id),
          name: String(row.name || row.company || `客户 ${id}`),
          company: String(row.company || ''),
          country: String(row.country || ''),
          level: String(row.level || ''),
          contact: String(primary.name || ''),
        });
      }
    } catch (error) {
      // 读失败就当候选不存在，用户在保存前会再选一次。
    }
  }
  return found;
}

async function analyzeReply(session, baseUrl, body) {
  try {
    const response = await requestJson(
      session,
      `${baseUrl}/api/inbox/analyze-reply`,
      jsonRequest(body || {}, 45000)
    );
    if (!response.ok || !response.payload) {
      const detail = (response.payload && (response.payload.error || response.payload.message)) || '整理失败';
      return { ok: false, status: response.status, error: String(detail) };
    }
    return { ok: true, analysis: response.payload.analysis || {}, candidates: response.payload.candidates || [] };
  } catch (error) {
    return { ok: false, error: 'AI 整理暂时不可用，请手动填写', detail: String(error && error.message ? error.message : error) };
  }
}

async function saveFollow(session, baseUrl, customerId, payload) {
  const id = Number(customerId);
  if (!id) return { ok: false, error: '请先选择客户' };
  try {
    const response = await requestJson(
      session,
      `${baseUrl}/api/customers/${id}/follow_history`,
      jsonRequest(payload, 30000)
    );
    if (!response.ok || !response.payload?.success || !response.payload.id) {
      const detail = (response.payload && (response.payload.error || response.payload.message)) || '无法确认保存结果，请核对记录';
      const uncertain = response.ok || response.status >= 500 || response.status === 408 || response.status === 429;
      return {
        ok: false, status: response.status, error: String(detail),
        ...(response.payload?.code ? { code: String(response.payload.code) } : {}),
        ...(uncertain ? { uncertain: true } : {}),
      };
    }
    return { ok: true, result: response.payload || {} };
  } catch (error) {
    return {
      ok: false, uncertain: true,
      error: '保存结果尚未确认，请稍后重试',
      detail: String(error && error.message ? error.message : error),
    };
  }
}

async function undoAction(session, baseUrl, token) {
  const value = String(token || '').trim();
  if (!value) return { ok: false, error: '撤销令牌无效' };
  try {
    const response = await requestJson(
      session,
      `${baseUrl}/api/undo/${encodeURIComponent(value)}`,
      { method: 'POST', timeout: 30000 }
    );
    if (!response.ok || !response.payload?.success) {
      return {
        ok: false, status: response.status,
        error: String(response.payload?.error || '撤销失败，请核对结果'),
      };
    }
    return { ok: true, result: response.payload };
  } catch (error) {
    return { ok: false, error: '撤销结果不明，请刷新核对', detail: String(error && error.message ? error.message : error) };
  }
}

async function saveCaptureFollow(session, baseUrl, customerId, follow) {
  const explicit = Boolean(follow) && Object.hasOwn(follow, 'complete_task_id');
  const result = await saveFollow(session, baseUrl, customerId, follow);
  if (result?.ok && explicit && !core.verifyCompletionReceipt(follow, result.result).ok) {
    const token = result.result?.undo_token || '';
    const undone = token ? await undoAction(session, baseUrl, token) : { ok: false };
    return {
      ok: false,
      code: 'receipt_mismatch',
      rolledBack: Boolean(undone?.ok),
      error: undone?.ok
        ? '服务端完成的任务与所选待办不一致，已撤销本次记录，请重试'
        : '服务端完成的任务与所选待办不一致，本次结果不明，请刷新核对',
    };
  }
  return result;
}

async function uploadCaptureImage(session, baseUrl, customerId, dataUrl) {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match || !(Number(customerId) > 0)) return { ok: false, error: '截图无效，请重新粘贴' };
  try {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from(match[1], 'base64')], { type: 'image/png' }), '记录截图.png');
    form.append('category', '沟通截图');
    const response = await requestJson(session, `${baseUrl}/api/customers/${Number(customerId)}/files`, { method: 'POST', body: form, timeout: 30000 });
    const file = response.payload?.created?.[0];
    if (!response.ok || !file?.id) return { ok: false, error: response.payload?.error || '截图上传失败，请重试' };
    return { ok: true, id: Number(file.id) };
  } catch (error) {
    return { ok: false, error: '截图上传失败，请检查网络后重试' };
  }
}

/**
 * Gmail 授权在系统浏览器里完成，服务器最后 302 回站点首页而不是自定义协议，
 * 桌面端拿不到"回跳"信号。这里直接读状态：连上（refresh_token 已存）就算完成。
 */
async function gmailStatus(session, baseUrl) {
  try {
    const response = await requestJson(session, `${baseUrl}/api/integrations/gmail/status`);
    if (!response.ok || !response.payload || typeof response.payload !== 'object') {
      return { ok: false, status: response.status };
    }
    return {
      ok: true,
      connected: response.payload.connected === true,
      status: String(response.payload.status || ''),
      email: String(response.payload.email || ''),
    };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

module.exports = { requestJson, pollView, fetchCustomers, customersByIds, analyzeReply, saveFollow, saveCaptureFollow, undoAction, uploadCaptureImage, gmailStatus };
