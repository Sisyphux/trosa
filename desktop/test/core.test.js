'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const core = require('../src/core');

test('默认连正式地址，只有显式 TROSA_URL 才换服务器', () => {
  assert.equal(core.resolveBaseUrl({}), 'https://app.trosa.space');
  assert.equal(core.resolveBaseUrl({ TROSA_URL: 'http://127.0.0.1:18190' }), 'http://127.0.0.1:18190');
  assert.equal(core.resolveBaseUrl({ TROSA_URL: 'http://localhost:18190/' }), 'http://localhost:18190');
  assert.equal(core.resolveBaseUrl({ TROSA_URL: 'http://app.trosa.space' }), 'https://app.trosa.space');
  assert.equal(core.resolveBaseUrl({ TROSA_URL: 'javascript:alert(1)' }), 'https://app.trosa.space');
  assert.equal(core.resolveBaseUrl({ TROSA_URL: 'https://user:pass@app.trosa.space/x?y=1' }), 'https://app.trosa.space');
});

test('外站链接和特殊协议交给系统浏览器，站内地址留在窗口里', () => {
  const base = 'https://app.trosa.space';
  assert.equal(core.isExternalUrl('https://example.com/a', base), true);
  assert.equal(core.isExternalUrl('/customers/12', base), false);
  assert.equal(core.isExternalUrl('https://app.trosa.space/today', base), false);
  assert.equal(core.isExternalUrl('mailto:hamid@example.com', base), true);
  assert.equal(core.isExternalUrl('tel:+8613800000000', base), true);
  assert.equal(core.isExternalUrl('javascript:alert(1)', base), true);
  assert.equal(core.isExternalUrl('about:blank', base), true);
  // 本地开发服务只放行自己的 origin。
  assert.equal(core.isExternalUrl('http://127.0.0.1:18190/today', 'http://127.0.0.1:18190'), false);
});

test('通知 / 思维链接解析成站内路由', () => {
  const base = 'https://app.trosa.space';
  assert.deepEqual(core.routeFromUrl('/customers/12', base), {
    kind: 'customer', customerId: 12, url: '/customers/12',
  });
  assert.deepEqual(core.routeFromUrl('https://app.trosa.space/customers/12/', base), {
    kind: 'customer', customerId: 12, url: '/customers/12/',
  });
  assert.equal(core.routeFromUrl('/inbox', base).page, 'inbox');
  assert.equal(core.routeFromUrl('/weekly', base).page, 'overview');
  assert.equal(core.routeFromUrl('/today', base).page, 'dashboard');
  assert.equal(core.routeFromUrl('/history', base).page, 'dashboard');
  assert.equal(core.routeFromUrl('trosa://page/history', base), null);
  assert.deepEqual(core.routeFromUrl('trosa://customer/42', base), {
    kind: 'customer', customerId: 42, url: '/customers/42',
  });
  assert.equal(core.routeFromUrl('trosa://page/inbox', base).url, '/inbox');
  assert.equal(core.routeFromUrl('https://elsewhere.example/customers/12', base), null);
});

test('当前用户名下的客户名地址仍可识别', () => {
  const route = core.routeFromUrl('/customers/Acme%20Plastics', 'https://app.trosa.space');
  assert.equal(route.kind, 'customer');
  assert.equal(route.customerId, 0);
  assert.equal(route.customerRef, 'Acme Plastics');
});

test('到期待办比较只对今天新出现的和已逾期的发通知', () => {
  const today = '2026-12-27';
  const reminders = [
    { id: 1, remind_date: '2026-12-27' },
    { id: 2, remind_date: '2026-12-24' },
    { id: 3, remind_date: '2026-12-20' },
    { id: 4 },
    { id: 'x' },
  ];
  const diff = core.diffReminderNotifications(reminders, today);
  assert.deepEqual(diff.newIds, [1]);
  assert.deepEqual(diff.overdueIds, [2, 3]);
  assert.deepEqual(diff.activeIds, [1, 2, 3, 4]);
});

test('待办通知点开跳到今天', () => {
  const note = core.reminderNotification(
    { id: 7, customer_name: 'Acme Plastics', title: '回小批量报价', remind_date: '2026-12-24' }, 'overdue');
  assert.equal(note.title, '逾期未处理 · Acme Plastics');
  assert.equal(note.body, '回小批量报价');
  assert.equal(note.key, 'reminder:overdue:7:2026-12-24');
  assert.equal(note.route.url, '/today');
});

test('长待办标题截断，不撑爆系统通知', () => {
  const note = core.reminderNotification({ id: 1, title: 'x'.repeat(400) }, 'today');
  assert.equal(note.body.length, 118);
  assert.ok(note.body.endsWith('…'));
});

test('Inbox 计数：有未处理问题才通知、才显示角标', () => {
  assert.equal(core.inboxNotification({ actionable: 0 }), null);
  const note = core.inboxNotification({ actionable: 3 });
  assert.equal(note.title, 'Inbox 有待确认事项');
  assert.equal(note.route.url, '/inbox');
  assert.equal(core.inboxBadgeCount({ actionable: 3 }), 3);
  assert.equal(core.inboxBadgeCount({ all: 5 }), 5);
  assert.equal(core.inboxBadgeCount({ actionable: 0, all: 5 }), 0);
  assert.equal(core.inboxBadgeCount(null), 0);
  assert.equal(core.inboxBadgeCount({ actionable: '9' }), 9);
});

test('Inbox 通知：客户回信单独成句，其余问题另说', () => {
  const one = core.inboxNotification({ actionable: 1, customer_reply: 1 });
  assert.equal(one.title, '有客户回信待看');
  const many = core.inboxNotification({ actionable: 4, customer_reply: 2 });
  assert.equal(many.title, '有 2 条客户回信待看');
  assert.equal(many.body, 'Inbox 里还有 2 个问题等你确认');
  assert.equal(many.route.url, '/inbox');
  const noReply = core.inboxNotification({ actionable: 3, customer_reply: 0 });
  assert.equal(noReply.title, 'Inbox 有待确认事项');
});

test('快速记录请求体：内容是发生了什么，日期默认今天', () => {
  const payload = core.buildFollowPayload({ content: '客户确认收到报价', direction: 'inbound' });
  assert.equal(payload.activity_content, '客户确认收到报价');
  assert.equal(payload.direction, 'inbound');
  assert.equal(payload.source, 'desktop_quick_capture');
  assert.match(payload.follow_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(payload.next_task, undefined);
  assert.equal(payload.next_follow_up, undefined);
});

test('快速记录：只有下一步没有日期时不伪造待办', () => {
  const payload = core.buildFollowPayload({
    content: '客户问起运费', nextTask: '查海运价', direction: 'auto',
  });
  assert.equal(payload.direction, 'unknown');
  assert.equal(payload.next_task, undefined);
  assert.equal(payload.next_plan, '查海运价');
  assert.equal(payload.activity_result, '查海运价');
});

test('快速记录：下一步给了日期才创建待办', () => {
  const payload = core.buildFollowPayload({
    content: '客户要 200 张价格', result: '报价中', nextTask: '发小批量报价', nextDate: '2026-12-30',
    date: '2026-12-27',
  });
  assert.equal(payload.follow_date, '2026-12-27');
  assert.equal(payload.activity_result, '报价中');
  assert.equal(payload.next_task, '发小批量报价');
  assert.equal(payload.next_follow_up, '2026-12-30');
});

test('快速记录：空内容直接拒绝，非法方向退回 unknown', () => {
  assert.throws(() => core.buildFollowPayload({ content: '   ' }), /请先粘贴/);
  const payload = core.buildFollowPayload({ content: '内容', direction: 'sideways' });
  assert.equal(payload.direction, 'unknown');
});

test('快速记录：显式完成目标区分仅记录、指定任务与旧调用', () => {
  const legacy = core.buildFollowPayload({ content: '旧调用' });
  assert.equal(Object.hasOwn(legacy, 'complete_task_id'), false);
  const recordOnly = core.buildFollowPayload({ content: '仅记录', completeTaskId: null });
  assert.equal(Object.hasOwn(recordOnly, 'complete_task_id'), true);
  assert.equal(recordOnly.complete_task_id, null);
  assert.equal(core.buildFollowPayload({ content: '空值', complete_task_id: '' }).complete_task_id, null);
  assert.equal(core.buildFollowPayload({ content: '完成 A', completeTaskId: 42 }).complete_task_id, 42);
  assert.equal(core.buildFollowPayload({ content: '完成 B', complete_task_id: '7' }).complete_task_id, 7);
  for (const bad of [0, -1, 1.5, 'abc', true, undefined]) {
    assert.throws(() => core.buildFollowPayload({ content: 'x', completeTaskId: bad }), /所选待办无效/);
  }
});

test('快速记录回执：只接受请求指定的待办或明确的仅记录', () => {
  assert.equal(core.verifyCompletionReceipt({ complete_task_id: 5 }, { completed_task: { id: 5 } }).ok, true);
  assert.equal(core.verifyCompletionReceipt({ complete_task_id: 5 }, { completed_task: null }).ok, false);
  assert.equal(core.verifyCompletionReceipt({ complete_task_id: 5 }, { completed_task: { id: 6 } }).ok, false);
  assert.equal(core.verifyCompletionReceipt({ complete_task_id: null }, { completed_task: null }).ok, true);
  assert.equal(core.verifyCompletionReceipt({ complete_task_id: null }, { completed_task: { id: 6 } }).ok, false);
  assert.equal(core.verifyCompletionReceipt({}, { completed_task: { id: 6 } }).ok, true);
});

test('AI 整理结果取成可编辑草稿', () => {
  const draft = core.analysisDraft({
    summary: '客户确认收到报价', needs: ['价格', ''], key_facts: ['200 张'],
    direction: 'inbound', message_date: '2026-12-26', suggested_next_action: '回小批量价',
  });
  assert.equal(draft.summary, '客户确认收到报价');
  assert.deepEqual(draft.needs, ['价格']);
  assert.deepEqual(draft.facts, ['200 张']);
  assert.equal(draft.direction, 'inbound');
  assert.equal(draft.date, '2026-12-26');
  assert.equal(draft.result, '回小批量价');
  assert.equal(core.analysisDraft(null).direction, 'unknown');
});

test('窗口位置：显示器拔掉后回到主屏可见区域', () => {
  const areas = [{ x: 0, y: 0, width: 1440, height: 900 }];
  const inside = core.clampWindowBounds({ x: 100, y: 80, width: 1200, height: 800 }, areas, null);
  assert.deepEqual(inside, { x: 100, y: 80, width: 1200, height: 800 });
  const offscreen = core.clampWindowBounds({ x: 3000, y: 2000, width: 1200, height: 800 }, areas, null);
  assert.ok(offscreen.x >= 0 && offscreen.x + offscreen.width <= 1440);
  assert.ok(offscreen.y >= 0 && offscreen.y + offscreen.height <= 900);
  const tooSmall = core.clampWindowBounds({ width: 10, height: 10 }, areas, null);
  assert.equal(tooSmall.width, 600);
  assert.equal(core.clampWindowBounds({ width: 680, height: 720 }, areas).width, 680);
  assert.equal(tooSmall.height, 620);
});

test('下载文件名：优先 UTF-8 名称，重名自动编号', () => {
  assert.equal(
    core.fileNameFromDisposition("attachment; filename=\"quote.xlsx\"; filename*=UTF-8''%E6%8A%A5%E4%BB%B7%E5%8D%95.xlsx"),
    '报价单.xlsx');
  assert.equal(core.fileNameFromDisposition('attachment; filename=plain.pdf'), 'plain.pdf');
  assert.equal(core.fileNameFromDisposition(''), '');
  assert.equal(core.nextAvailableName('报价单.xlsx', []), '报价单.xlsx');
  assert.equal(core.nextAvailableName('报价单.xlsx', ['报价单.xlsx']), '报价单 (2).xlsx');
  assert.equal(core.nextAvailableName('a', ['a', 'a (2)']), 'a (3)');
});

test('页面标题去掉“- 操作台”，窗口标题更干净', () => {
  assert.equal(core.parseAppTitle('今天 - 操作台'), '今天');
  assert.equal(core.parseAppTitle('Acme Plastics - 操作台'), 'Acme Plastics');
  assert.equal(core.parseAppTitle(''), '');
});

test('页面地址与客户地址', () => {
  const base = 'https://app.trosa.space';
  assert.equal(core.pageUrl(base, 'dashboard'), 'https://app.trosa.space/today');
  assert.equal(core.pageUrl(base, 'nope'), 'https://app.trosa.space/today');
  assert.equal(core.customerUrl(base, '12'), 'https://app.trosa.space/customers/12');
});

test('授权回跳认成授权完成，不当成跳页', () => {
  // 浏览器授权回来走的是这几个地址；Windows 上只能从启动参数里认。
  for (const link of ['trosa://auth-complete', 'trosa://gmail-complete', 'trosa://login-complete']) {
    assert.equal(core.isAuthCompletionLink(link), true, link);
    // 同一个地址给 routeFromUrl 只会得到 null，所以必须由 isAuthCompletionLink 先分流。
    assert.equal(core.routeFromUrl(link, 'https://app.trosa.space'), null, link);
  }
  // 普通深链不算授权回跳，仍然按页面/客户跳转处理。
  assert.equal(core.isAuthCompletionLink('trosa://page/inbox'), false);
  assert.equal(core.isAuthCompletionLink('trosa://customer/12'), false);
  assert.equal(core.isAuthCompletionLink('https://app.trosa.space/today'), false);
  assert.equal(core.isAuthCompletionLink(''), false);
  // 前缀相同但不是回跳的地址不能被误认。
  assert.equal(core.isAuthCompletionLink('trosa://auth-completed'), false);
});

test('半屏：左右各占工作区一半，太窄时不做', () => {
  const area = { x: 100, y: 40, width: 1441, height: 900 };
  assert.deepEqual(core.halfWindowBounds(area, 'left'), { x: 100, y: 40, width: 720, height: 900 });
  assert.deepEqual(core.halfWindowBounds(area, 'right'), { x: 821, y: 40, width: 720, height: 900 });
  assert.equal(core.halfWindowBounds({ x: 0, y: 0, width: 800, height: 900 }, 'left'), null);
  assert.equal(core.halfWindowBounds(area, 'top'), null);
  assert.equal(core.halfWindowBounds(null, 'left'), null);
});

test('新客户窗在工作区正中，尺寸受工作区限制并留边距', () => {
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  const bounds = core.centeredWindowBounds(area, { width: 1180, height: 860 });
  assert.equal(bounds.width, 1180);
  assert.equal(bounds.height, 852);
  assert.equal(bounds.x, Math.round((1440 - 1180) / 2));
  assert.equal(bounds.y, Math.round((900 - 852) / 2));
  const small = core.centeredWindowBounds({ x: 100, y: 50, width: 700, height: 600 }, { width: 1180, height: 860 });
  assert.ok(small.x >= 100 && small.x + small.width <= 800);
  assert.ok(small.y >= 50 && small.y + small.height <= 650);
  assert.equal(small.width, 652);
  assert.equal(small.height, 552);
});

test('cookie sameSite 规范化成 Electron 认的三种值', () => {
  assert.equal(core.normalizeSameSite('Strict'), 'strict');
  assert.equal(core.normalizeSameSite('None'), 'no_restriction');
  assert.equal(core.normalizeSameSite('no_restriction'), 'no_restriction');
  assert.equal(core.normalizeSameSite('Lax'), 'lax');
  assert.equal(core.normalizeSameSite(''), 'lax');
  assert.equal(core.normalizeSameSite(undefined), 'lax');
});

test('开机自启：Windows 带 --hidden，mac 靠系统登录项判断', () => {
  assert.deepEqual(core.loginItemSetOptions('win32', true), { openAtLogin: true, args: ['--hidden'] });
  assert.deepEqual(core.loginItemSetOptions('darwin', true), { openAtLogin: true });
  assert.deepEqual(core.loginItemQueryOptions('win32', 'C:\\Trosa.exe'), { path: 'C:\\Trosa.exe', args: ['--hidden'] });
  assert.deepEqual(core.loginItemQueryOptions('darwin', '/Applications/Trosa.app'), {});
  assert.equal(core.shouldStartHidden({ platform: 'win32', argv: ['Trosa.exe', '--hidden'] }), true);
  assert.equal(core.shouldStartHidden({ platform: 'win32', argv: ['Trosa.exe'] }), false);
  assert.equal(core.shouldStartHidden({ platform: 'darwin', argv: ['Trosa'], loginSettings: { wasOpenedAtLogin: true } }), true);
  assert.equal(core.shouldStartHidden({ platform: 'darwin', argv: ['Trosa'], loginSettings: { wasOpenedAtLogin: false } }), false);
  assert.equal(core.shouldStartHidden({ platform: 'darwin', argv: ['Trosa'], loginSettings: null }), false);
});

test('发布通道：默认正式版，TROSA_CHANNEL=dev 用独立身份、数据目录和快捷键', () => {
  const stable = core.resolveChannel({});
  assert.equal(stable.id, 'stable');
  assert.equal(stable.appId, 'space.trosa.desktop');
  assert.equal(stable.dataFolder, 'Trosa Desktop');
  assert.equal(stable.icon, 'icon.png');
  assert.equal(stable.captureShortcuts[0], 'CommandOrControl+Shift+Space');
  assert.equal(core.resolveChannel({ TROSA_CHANNEL: '' }).id, 'stable');
  assert.equal(core.resolveChannel({ TROSA_CHANNEL: 'prod' }).id, 'stable');
  const dev = core.resolveChannel({ TROSA_CHANNEL: ' DEV ' });
  assert.equal(dev.id, 'dev');
  assert.equal(dev.appId, 'space.trosa.desktop.dev');
  assert.equal(dev.dataFolder, 'Trosa Desktop Dev');
  assert.equal(dev.icon, 'icon-dev.png');
  assert.equal(dev.captureShortcuts[0], 'CommandOrControl+Alt+Shift+Space');
  assert.notEqual(dev.dataFolder, stable.dataFolder);
  assert.notEqual(dev.appId, stable.appId);
});
