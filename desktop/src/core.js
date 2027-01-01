'use strict';

/**
 * 桌面端纯逻辑：不依赖 Electron，便于用 node:test 直接验证。
 *
 * 这里只放"能被单独证明对错"的规则：服务器地址、路由解析、通知去重、
 * 客户快速记录的请求体。窗口、托盘、系统调用留在各自的模块里。
 */

const DEFAULT_BASE_URL = 'https://app.trosa.space';

// 页面路径与前端 app.js 的 APP_PAGE_PATHS 保持一致（单一事实源在网页里，
// 这里只是桌面端通知跳转需要的映射）。
const PAGE_PATHS = {
  dashboard: '/today',
  inbox: '/inbox',
  dialogue: '/inbox?tab=dialogue',
  customers: '/customers',
  calendar: '/calendar',
  logs: '/logs',
  overview: '/weekly',
  settings: '/settings',
};

const DIRECTIONS = ['outbound', 'inbound', 'two_way', 'unknown'];

/**
 * 发布通道：正式版和测试版是两个独立 App，共用一套代码和同一个真实服务，
 * 但包标识、数据目录、图标、快捷键分开，可以同时运行、互不干扰。
 * 测试版由桌面入口带 TROSA_CHANNEL=dev 启动（源码 Electron 壳 + 本机前端）。
 */
const CHANNELS = {
  stable: {
    id: 'stable',
    appId: 'space.trosa.desktop',
    displayName: '操作台',
    dataFolder: 'Trosa Desktop',
    downloadFolder: 'Trosa',
    icon: 'icon.png',
    captureShortcuts: ['CommandOrControl+Shift+Space', 'CommandOrControl+Alt+Shift+Space'],
  },
  dev: {
    id: 'dev',
    appId: 'space.trosa.desktop.dev',
    displayName: '操作台 · 测试版',
    dataFolder: 'Trosa Desktop Dev',
    downloadFolder: 'Trosa Dev',
    icon: 'icon-dev.png',
    captureShortcuts: ['CommandOrControl+Alt+Shift+Space', 'CommandOrControl+Shift+Space'],
  },
};

function resolveChannel(env) {
  const raw = String((env || {}).TROSA_CHANNEL || '').trim().toLowerCase();
  return raw === 'dev' ? CHANNELS.dev : CHANNELS.stable;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

/**
 * 解析要打开的服务地址。
 *
 * 默认固定正式地址；只有显式给 TROSA_URL 才换服务器（本地隔离开发服务）。
 * 明文 http 只允许回环地址，避免有人把正式账号会话发到不加密的地址上。
 */
function normalizeBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(raw);
  } catch (error) {
    return DEFAULT_BASE_URL;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return DEFAULT_BASE_URL;
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) return DEFAULT_BASE_URL;
  url.username = '';
  url.password = '';
  url.hash = '';
  url.search = '';
  url.pathname = '/';
  return url.href.replace(/\/+$/, '');
}

function resolveBaseUrl(env) {
  return normalizeBaseUrl((env || {}).TROSA_URL);
}

function sameOrigin(target, base) {
  const raw = String(target || '').trim();
  // 空串会被 URL 解析成 base 自身；对"要不要在当前窗口打开"来说那是没有地址。
  if (!raw) return false;
  try {
    return new URL(raw, base).origin === new URL(base).origin;
  } catch (error) {
    return false;
  }
}

/** 系统浏览器才能打开的东西：外站、mailto、tel、非 http(s) 协议。 */
function isExternalUrl(target, base) {
  const raw = String(target || '').trim();
  if (!raw) return false;
  let url;
  try {
    url = new URL(raw, base);
  } catch (error) {
    return false;
  }
  if (url.protocol === 'mailto:' || url.protocol === 'tel:') return true;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  return url.origin !== new URL(base).origin;
}

/**
 * 把通知 / 思维链接里的地址解析成 App 内路由。
 * 支持 App 自己的 /customers/<id> 和 trosa://customer/<id> 两种写法。
 */
function routeFromUrl(target, base) {
  const raw = String(target || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw, base);
  } catch (error) {
    return null;
  }
  if (url.protocol === 'trosa:') {
    const parts = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
    const kind = (url.hostname || parts.shift() || '').toLowerCase();
    const value = parts[0] || '';
    if (kind === 'customer' && /^\d+$/.test(value)) {
      return { kind: 'customer', customerId: Number(value), url: `/customers/${value}` };
    }
    if (kind === 'page' && PAGE_PATHS[value]) {
      return { kind: 'page', page: value, url: PAGE_PATHS[value] };
    }
    return null;
  }
  if (url.origin !== new URL(base).origin) return null;
  const customerMatch = /^\/customers\/([^/]+)\/?$/.exec(url.pathname);
  if (customerMatch) {
    const segment = decodeURIComponent(customerMatch[1]);
    // 客户地址既可能用数字 id，也可能用客户名；通知只用数字 id。
    if (/^\d+$/.test(segment)) {
      return { kind: 'customer', customerId: Number(segment), url: url.pathname };
    }
    return { kind: 'customer', customerId: 0, customerRef: segment, url: url.pathname };
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const page = Object.keys(PAGE_PATHS).find((key) => PAGE_PATHS[key].split('?')[0] === path);
  if (page) {
    return { kind: 'page', page, url: url.pathname + url.search };
  }
  return { kind: 'page', page: 'dashboard', url: url.pathname + url.search };
}

/**
 * 浏览器完成授权后回跳到 App 的地址。这类链接不是"去哪个页面"，而是
 * "刚才那次授权结束了，把结果读回来"，所以不能走 routeFromUrl。
 * Windows 上没有 open-url 事件，只能从 second-instance 的 argv 里认出来。
 */
const AUTH_COMPLETION_LINK = /^trosa:\/\/(auth|gmail|login)-complete(?:[/?#]|$)/i;

function isAuthCompletionLink(url) {
  return AUTH_COMPLETION_LINK.test(String(url || '').trim());
}

function pageUrl(base, page) {
  return `${base}${PAGE_PATHS[page] || PAGE_PATHS.dashboard}`;
}

function customerUrl(base, customerId) {
  return `${base}/customers/${Number(customerId)}`;
}

function localDateString(date) {
  const value = date || new Date();
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 通知跳转地址。交给 pageUrl 之前先把路由定死：route 只带 page 时用映射表，
 * 别让 notification 的 route.url 和 page 打架。
 */
function routeUrl(base, route) {
  const value = route || {};
  if (value.kind === 'customer' && Number(value.customerId) > 0) {
    return customerUrl(base, value.customerId);
  }
  return pageUrl(base, value.page || 'dashboard');
}

/** 到期待办（含逾期）里，哪些是这次才出现的、哪些已经逾期。 */
function diffReminderNotifications(reminders, today) {
  const list = Array.isArray(reminders) ? reminders : [];
  const newIds = [];
  const overdueIds = [];
  const activeIds = [];
  for (const item of list) {
    if (!item || item.id == null) continue;
    const id = Number(item.id);
    if (!Number.isFinite(id)) continue;
    activeIds.push(id);
    const date = String(item.remind_date || '').slice(0, 10);
    if (date && today && date === today) newIds.push(id);
    if (date && today && date < today) overdueIds.push(id);
  }
  return { newIds, overdueIds, activeIds };
}

function reminderNotification(reminder, kind) {
  const item = reminder || {};
  const customer = String(item.customer_name || item.customer || '').trim();
  const title = String(item.title || item.content || '到期待办').trim();
  const date = String(item.remind_date || '').slice(0, 10);
  const head = kind === 'overdue' ? '逾期未处理' : '今天到期';
  return {
    key: `reminder:${kind}:${item.id}:${date}`,
    title: `${head} · ${customer || '待办'}`,
    body: title.length > 120 ? `${title.slice(0, 117)}…` : title,
    route: { kind: 'page', page: 'dashboard', url: PAGE_PATHS.dashboard, reminderId: Number(item.id) },
  };
}

function inboxNotification(counts) {
  const data = counts || {};
  const questions = Math.max(0, Number(data.actionable ?? data.all ?? 0) || 0);
  if (!questions) return null;
  // 客户回信是最要紧的一类：单独说清楚有几条回信，其余问题合起来说。
  const replies = Math.max(0, Number(data.customer_reply || 0) || 0);
  if (replies) {
    const others = questions - Math.min(replies, questions);
    return {
      key: `inbox:reply:${replies}:${others}`,
      title: replies === 1 ? '有客户回信待看' : `有 ${replies} 条客户回信待看`,
      body: others ? `Inbox 里还有 ${others} 个问题等你确认` : '打开 Inbox 查看',
      route: { kind: 'page', page: 'inbox', url: PAGE_PATHS.inbox },
    };
  }
  return {
    key: `inbox:${questions}`,
    title: 'Inbox 有待确认事项',
    body: `有 ${questions} 个问题等你确认`,
    route: { kind: 'page', page: 'inbox', url: PAGE_PATHS.inbox },
  };
}

function inboxBadgeCount(counts) {
  const value = (counts || {}).actionable ?? (counts || {}).all ?? 0;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/**
 * 快速记录保存时的请求体。
 *
 * 落在客户的时间线上，必须经过 /api/customers/<id>/follow_history：
 * 内容是"发生了什么"，结果是"这次沟通的结论/下一步"；只有同时给了日期
 * 才创建待办，服务端就是这个约定（_communication_next_step）。
 */
function buildFollowPayload(input) {
  const data = input || {};
  const content = String(data.content || '').trim();
  if (!content) throw new Error('请先粘贴或写下这次沟通的内容');
  const direction = DIRECTIONS.includes(data.direction) ? data.direction : 'unknown';
  const payload = {
    activity_content: content,
    activity_result: String(data.result || '').trim(),
    direction,
    follow_date: String(data.date || '').slice(0, 10) || localDateString(),
    source: 'desktop_quick_capture',
  };
  // 同一次保存的失败重试复用同一个幂等键，服务端据此去重，避免重复写入时间线和待办。
  const idempotencyKey = String(data.idempotencyKey || data.idempotency_key || '').trim();
  if (idempotencyKey) payload.idempotency_key = idempotencyKey;
  if (Object.hasOwn(data, 'completeTaskId') || Object.hasOwn(data, 'complete_task_id')) {
    const raw = Object.hasOwn(data, 'completeTaskId') ? data.completeTaskId : data.complete_task_id;
    if (raw === null || raw === '') {
      payload.complete_task_id = null;
    } else if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
      payload.complete_task_id = raw;
    } else if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim()) && Number.isSafeInteger(Number(raw.trim()))) {
      payload.complete_task_id = Number(raw.trim());
    } else {
      throw new Error('所选待办无效');
    }
  }
  const nextTask = String(data.nextTask || '').trim();
  const nextDate = String(data.nextDate || '').slice(0, 10);
  if (nextTask && nextDate) {
    payload.next_task = nextTask;
    payload.next_follow_up = nextDate;
    if (!payload.activity_result) payload.activity_result = nextTask;
  } else if (nextTask) {
    // 只有下一步、没有日期时留作时间线上的说明，不伪造任务。
    payload.next_plan = nextTask;
    if (!payload.activity_result) payload.activity_result = nextTask;
  }
  return payload;
}

/** 校验保存回执是否完成了请求指定的待办（或确实没有完成任何待办）。 */
function verifyCompletionReceipt(payload, result) {
  if (!payload || !Object.hasOwn(payload, 'complete_task_id')) return { ok: true };
  const expected = payload.complete_task_id === null ? null : Number(payload.complete_task_id);
  const completedId = result?.completed_task?.id;
  const actual = completedId === undefined || completedId === null ? null : Number(completedId);
  return actual === expected ? { ok: true } : { ok: false, expected, actual };
}

/** 从 analyze-reply 的返回里取默认值，全部可被用户改写。 */
function analysisDraft(analysis) {
  const value = analysis || {};
  const needs = Array.isArray(value.needs) ? value.needs.filter(Boolean) : [];
  const facts = Array.isArray(value.key_facts) ? value.key_facts.filter(Boolean) : [];
  return {
    summary: String(value.summary || '').trim(),
    result: String(value.suggested_next_action || '').trim(),
    direction: DIRECTIONS.includes(value.direction) ? value.direction : 'unknown',
    date: String(value.message_date || '').slice(0, 10),
    needs,
    facts,
    aiAvailable: value.ai_available !== false,
  };
}

function clampWindowBounds(bounds, workAreas, fallback) {
  const areas = Array.isArray(workAreas) ? workAreas.filter(Boolean) : [];
  const size = { width: 1280, height: 820 };
  const candidate = Object.assign({}, size, fallback || {}, bounds || {});
  candidate.width = Math.max(600, Math.round(Number(candidate.width) || size.width));
  candidate.height = Math.max(620, Math.round(Number(candidate.height) || size.height));
  if (!areas.length) return candidate;
  const visible = areas.some((area) => {
    const overlapX = Math.min(candidate.x + candidate.width, area.x + area.width) - Math.max(candidate.x, area.x);
    const overlapY = Math.min(candidate.y + candidate.height, area.y + area.height) - Math.max(candidate.y, area.y);
    return overlapX >= 160 && overlapY >= 120;
  });
  if (visible) return candidate;
  const primary = areas[0];
  return {
    x: primary.x + Math.round((primary.width - candidate.width) / 2),
    y: primary.y + Math.round((primary.height - candidate.height) / 2),
    width: Math.min(candidate.width, primary.width),
    height: Math.min(candidate.height, primary.height),
  };
}

function fileNameFromDisposition(header) {
  const raw = String(header || '');
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(raw);
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1].trim());
    } catch (error) {
      return utf8[1].trim();
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(raw);
  return plain ? plain[1].trim() : '';
}

function nextAvailableName(fileName, taken) {
  const name = String(fileName || '').trim() || '下载文件';
  const used = new Set((taken || []).map((item) => String(item).toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let index = 2; index < 10000; index += 1) {
    const candidate = `${stem} (${index})${ext}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

function isHttpUrl(target) {
  return /^https?:\/\//i.test(String(target || '').trim());
}

function parseAppTitle(title) {
  const text = String(title || '').trim();
  if (!text) return '';
  return text.replace(/\s*-\s*操作台\s*$/, '');
}

/**
 * 在工作区正中放一个新窗口（独立客户窗用）。默认尺寸不超过工作区，
 * 四周留出边距，避免贴住屏幕边缘。
 */
function centeredWindowBounds(workArea, desired) {
  const area = workArea || { x: 0, y: 0, width: 1280, height: 820 };
  const want = desired || {};
  const margin = 24;
  const maxWidth = Math.max(320, Number(area.width) - margin * 2);
  const maxHeight = Math.max(320, Number(area.height) - margin * 2);
  const width = Math.min(Math.max(600, Math.round(Number(want.width) || 1180)), maxWidth);
  const height = Math.min(Math.max(620, Math.round(Number(want.height) || 860)), maxHeight);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  };
}

/** 半屏：把窗口放进当前显示器工作区的左半或右半；工作区太窄返回 null。 */
function halfWindowBounds(workArea, side) {
  if (!workArea || (side !== 'left' && side !== 'right')) return null;
  const width = Math.floor(Number(workArea.width) / 2);
  const height = Math.floor(Number(workArea.height));
  if (!(width >= 480) || !(height >= 480)) return null;
  return {
    x: Math.round(workArea.x + (side === 'right' ? workArea.width - width : 0)),
    y: Math.round(workArea.y),
    width,
    height,
  };
}

/** Electron cookie.sameSite 只认 no_restriction/lax/strict；Set-Cookie 写的是 None/Lax/Strict。 */
function normalizeSameSite(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'strict') return 'strict';
  if (raw === 'none' || raw === 'no_restriction') return 'no_restriction';
  return 'lax';
}

/**
 * 开机自启。Electron 45 的登录项设置已经没有 openAsHidden：
 * Windows 把 --hidden 写进启动参数；mac 用系统的 wasOpenedAtLogin 判断。
 */
function loginItemSetOptions(platform, enabled) {
  const openAtLogin = Boolean(enabled);
  if (platform === 'win32') return { openAtLogin, args: ['--hidden'] };
  return { openAtLogin };
}

function loginItemQueryOptions(platform, execPath) {
  if (platform === 'win32') return { path: String(execPath || ''), args: ['--hidden'] };
  return {};
}

function shouldStartHidden({ platform, argv, loginSettings }) {
  if ((argv || []).includes('--hidden')) return true;
  if (platform === 'darwin' && loginSettings && loginSettings.wasOpenedAtLogin === true) return true;
  return false;
}

module.exports = {
  DEFAULT_BASE_URL,
  PAGE_PATHS,
  CHANNELS,
  resolveChannel,
  isLoopbackHost,
  normalizeBaseUrl,
  resolveBaseUrl,
  sameOrigin,
  isExternalUrl,
  isHttpUrl,
  routeFromUrl,
  isAuthCompletionLink,
  pageUrl,
  customerUrl,
  routeUrl,
  localDateString,
  diffReminderNotifications,
  reminderNotification,
  inboxNotification,
  inboxBadgeCount,
  buildFollowPayload,
  verifyCompletionReceipt,
  analysisDraft,
  clampWindowBounds,
  fileNameFromDisposition,
  nextAvailableName,
  parseAppTitle,
  centeredWindowBounds,
  halfWindowBounds,
  normalizeSameSite,
  loginItemSetOptions,
  loginItemQueryOptions,
  shouldStartHidden,
};
