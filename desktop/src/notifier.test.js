'use strict';

/**
 * Notifier 的行为用例。Electron 的 Notification / app.dock 在这里被替换成
 * 记录器，验证的是"什么时候会提醒、提醒什么、点了去哪"，不碰系统通知本身。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const shown = [];
class FakeNotification {
  static isSupported() {
    return true;
  }
  constructor(options) {
    this.options = options;
    this.handlers = {};
  }
  on(event, handler) {
    this.handlers[event] = handler;
    return this;
  }
  show() {
    shown.push({ notification: this, options: this.options });
  }
}
const originalRequire = Module.prototype.require;
Module.prototype.require = function patchedRequire(id) {
  if (id === 'electron') return { Notification: FakeNotification, app: {} };
  return originalRequire.apply(this, arguments);
};
const { Notifier } = require('./notifier');
Module.prototype.require = originalRequire;

const BASE = 'https://app.trosa.space';

function makeNotifier(visibleUrl) {
  const badges = [];
  const clicks = [];
  const notifier = new Notifier({
    app: {},
    baseUrl: BASE,
    badge: { set: (count) => badges.push(count) },
    onClick: (route) => clicks.push(route),
  });
  return { notifier, badges, clicks, getVisibleUrl: () => visibleUrl };
}

function reminder(id, date, title) {
  return { id, remind_date: date, title: title || `待办 ${id}`, customer_name: 'Acme Plastics' };
}

test('今天到期的待办提醒一次，重复轮询不再打扰', () => {
  shown.length = 0;
  const { notifier, getVisibleUrl: visible } = makeNotifier(`${BASE}/inbox`);
  const poll = { loggedIn: true, today: '2026-12-27', reminders: [reminder(1, '2026-12-27')], counts: {} };
  notifier.apply(poll, visible);
  notifier.apply(poll, visible);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].options.title, '今天到期 · Acme Plastics');
});

test('人正看着今天页时不弹待办通知，但角标照样更新', () => {
  shown.length = 0;
  const { notifier, badges, getVisibleUrl: visible } = makeNotifier(`${BASE}/today?x=1`);
  notifier.apply({ loggedIn: true, today: '2026-12-27', reminders: [reminder(2, '2026-12-27')], counts: {} }, visible);
  assert.equal(shown.length, 0);
  assert.equal(badges.at(-1), 1);
});

test('逾期待办只在逾期集合变化时提醒，处理掉的不再计入', () => {
  shown.length = 0;
  const { notifier, getVisibleUrl: visible } = makeNotifier(`${BASE}/customers`);
  const first = { loggedIn: true, today: '2026-12-27', reminders: [reminder(3, '2026-12-20')], counts: {} };
  notifier.apply(first, visible);
  notifier.apply(first, visible);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].options.title, '逾期未处理 · Acme Plastics');
  const cleaned = { loggedIn: true, today: '2026-12-27', reminders: [], counts: {} };
  notifier.apply(cleaned, visible);
  notifier.apply(first, visible);
  assert.equal(shown.length, 2, '处理完再从数据里消失，之后重新出现应再提醒一次');
});

test('Inbox 新问题提醒一次，计数变化后角标跟上面', () => {
  shown.length = 0;
  const { notifier, badges, getVisibleUrl: visible } = makeNotifier(`${BASE}/today`);
  notifier.apply({ loggedIn: true, today: '2026-12-27', reminders: [], counts: { actionable: 2 } }, visible);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].options.body, '有 2 个问题等你确认');
  assert.equal(badges.at(-1), 2);
  notifier.apply({ loggedIn: true, today: '2026-12-27', reminders: [], counts: { actionable: 3 } }, visible);
  assert.equal(badges.at(-1), 3);
});

test('点通知跳到对应页面', () => {
  shown.length = 0;
  const { notifier, clicks, getVisibleUrl: visible } = makeNotifier(`${BASE}/today`);
  notifier.apply({ loggedIn: true, today: '2026-12-27', reminders: [], counts: { actionable: 1 } }, visible);
  shown[0].notification.handlers.click();
  assert.deepEqual(clicks, [{ kind: 'page', page: 'inbox', url: '/inbox' }]);
});

test('未登录时清空角标和已通知记录', () => {
  shown.length = 0;
  const { notifier, badges, getVisibleUrl: visible } = makeNotifier(`${BASE}/customers`);
  notifier.apply({ loggedIn: true, today: '2026-12-27', reminders: [reminder(9, '2026-12-27')], counts: {} }, visible);
  notifier.apply({ loggedIn: false }, visible);
  assert.equal(badges.at(-1), 0);
  notifier.apply({ loggedIn: true, today: '2026-12-27', reminders: [reminder(9, '2026-12-27')], counts: {} }, visible);
  assert.equal(shown.length, 2);
});

test('只有可见、未最小化且聚焦的窗口才抑制通知', () => {
  const { foregroundUrl } = require('./notifier');
  const url = BASE + '/inbox';
  const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    isFocused: () => true, webContents: { getURL: () => url } };
  assert.equal(foregroundUrl(win), url);
  for (const flag of ['isDestroyed', 'isVisible', 'isMinimized', 'isFocused']) {
    shown.length = 0;
    const { notifier } = makeNotifier(url);
    const background = { ...win, [flag]: () => !win[flag]() };
    const apply = (count, replies = 0, w = background) => notifier.apply({
      loggedIn: true, reminders: [], counts: { actionable: count, customer_reply: replies },
    }, () => foregroundUrl(w));
    apply(1, 0, win);
    apply(1);
    assert.equal(shown.length, 0);
    apply(3);
    apply(3);
    apply(2);
    assert.equal(shown.length, 1);
    apply(2, 1);
    apply(0);
    apply(2, 1);
    assert.equal(shown.length, 3);
  }
});

test('对话页没有展示其他事项，新回信汇总只提醒一次并打开 Inbox', () => {
  shown.length = 0;
  const { notifier, clicks, getVisibleUrl } = makeNotifier(BASE + '/inbox?tab=dialogue');
  const poll = { loggedIn: true, reminders: [], counts: { actionable: 1, customer_reply: 1 } };
  notifier.apply(poll, getVisibleUrl);
  notifier.apply(poll, getVisibleUrl);
  assert.equal(shown.length, 1);
  shown[0].notification.handlers.click();
  assert.deepEqual(clicks, [{ kind: 'page', page: 'inbox', url: '/inbox' }]);
});

test('同时到期的待办合并提醒，下一轮只提醒新增项', () => {
  shown.length = 0;
  const { notifier, getVisibleUrl, badges, clicks } = makeNotifier('');
  const today = '2026-12-27';
  const poll = { loggedIn: true, today, counts: {}, reminders: [reminder(1, today), reminder(2, '2026-12-25'), reminder(3, today)] };
  notifier.apply(poll, getVisibleUrl);
  notifier.apply(poll, getVisibleUrl);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].options.body, '1 项逾期 · 2 项今天到期');
  assert.equal(badges.at(-1), 3);
  shown[0].notification.handlers.click();
  assert.equal(clicks[0].page, 'dashboard');
  poll.reminders.push(reminder(4, today));
  notifier.apply(poll, getVisibleUrl);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].options.body, '待办 4');
});

test('通知对象在点击前一直被持有，关闭或点击后释放', () => {
  shown.length = 0;
  const { notifier, getVisibleUrl } = makeNotifier('');
  notifier.apply({ loggedIn: true, today: '2026-12-27', reminders: [reminder(5, '2026-12-27')], counts: {} }, getVisibleUrl);
  assert.equal(notifier.live.size, 1);
  shown[0].notification.handlers.close();
  assert.equal(notifier.live.size, 0);
  shown.length = 0;
  notifier.apply({ loggedIn: true, today: '2026-12-27', reminders: [], counts: { actionable: 1 } }, getVisibleUrl);
  assert.equal(notifier.live.size, 1);
  shown[0].notification.handlers.failed();
  assert.equal(notifier.live.size, 0);
});

test('系统不支持通知时不吞掉待办提醒记录', () => {
  shown.length = 0;
  const { notifier, getVisibleUrl } = makeNotifier('');
  const original = FakeNotification.isSupported;
  FakeNotification.isSupported = () => false;
  try {
    const poll = { loggedIn: true, today: '2026-12-27', reminders: [reminder(6, '2026-12-27')], counts: {} };
    notifier.apply(poll, getVisibleUrl);
    assert.equal(shown.length, 0);
    FakeNotification.isSupported = () => true;
    notifier.apply(poll, getVisibleUrl);
    assert.equal(shown.length, 1, '支持通知后应补提醒一次');
  } finally {
    FakeNotification.isSupported = original;
  }
});
