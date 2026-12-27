'use strict';

const { Notification } = require('electron');
const core = require('./core');

/**
 * 主动提醒：到期待办、Inbox 新问题。
 *
 * 规则（故意保守，避免打扰）：
 * - 今天到期的待办只在当天第一次看见时提醒，同一条（id + 日期）只提醒一次；
 * - 逾期待办在逾期集合发生变化（新出现 / 有新的逾期）时各提醒一次；
 * - 主窗口正显示对应页面时不弹通知（人已经看见了）；
 * - 点通知跳到对应页面；Dock / 任务栏角标显示仍未处理的总数。
 */
class Notifier {
  constructor({ app, baseUrl, badge, onClick, log }) {
    this.app = app;
    this.baseUrl = baseUrl;
    this.badge = badge;
    this.onClick = onClick;
    this.log = log || (() => {});
    this.seen = new Set();
    this.lastBadge = null;
    this.lastOverdue = '';
    this.lastActive = '';
  }

  supported() {
    return typeof Notification === 'function' && Notification.isSupported();
  }

  /** 主窗口是否正看着这个页面（是就不打扰）。 */
  isVisibleRoute(getVisibleUrl, route) {
    const visible = String((getVisibleUrl && getVisibleUrl()) || '');
    if (!visible || !route) return false;
    const base = this.baseUrl.replace(/\/+$/, '');
    if (!visible.startsWith(base)) return false;
    const pathname = visible.slice(base.length).split('?')[0].replace(/\/+$/, '') || '/';
    if (route.kind === 'customer') {
      return route.customerId > 0 && pathname === `/customers/${route.customerId}`;
    }
    const target = String(route.url || '').split('?')[0].replace(/\/+$/, '') || '/';
    return pathname === target;
  }

  show(note) {
    if (!note) return false;
    if (this.seen.has(note.key)) return false;
    this.seen.add(note.key);
    if (!this.supported()) return false;
    const notification = new Notification({
      title: note.title,
      body: note.body,
      timeoutType: 'default',
    });
    notification.on('click', () => {
      if (this.onClick) this.onClick(note.route);
      if (this.app && this.app.dock) this.app.dock.bounce('informational');
    });
    notification.show();
    this.log(`notification ${note.key}`);
    return true;
  }

  setBadge(count) {
    if (this.badge) this.badge.set(count);
  }

  /**
   * 一轮轮询的结果 -> 通知 + 角标。
   * poll = { loggedIn, reminders, counts, today }
   */
  apply(poll, getVisibleUrl) {
    if (!poll || !poll.loggedIn) {
      this.setBadge(0);
      this.lastBadge = 0;
      this.seen.clear();
      this.lastOverdue = '';
      this.lastActive = '';
      return;
    }
    const { newIds, overdueIds, activeIds } = core.diffReminderNotifications(poll.reminders, poll.today);
    const reminders = new Map();
    for (const item of poll.reminders || []) {
      if (item && item.id != null) reminders.set(Number(item.id), item);
    }

    const overdueSignature = overdueIds.slice().sort().join(',');
    const overdueChanged = overdueSignature !== this.lastOverdue;
    this.lastOverdue = overdueSignature;

    for (const id of newIds) {
      const note = core.reminderNotification(reminders.get(id), 'today');
      if (!this.isVisibleRoute(getVisibleUrl, note.route)) this.show(note);
    }
    if (overdueChanged) {
      for (const id of overdueIds) {
        const note = core.reminderNotification(reminders.get(id), 'overdue');
        if (!this.isVisibleRoute(getVisibleUrl, note.route)) this.show(note);
      }
    }

    const inboxNote = core.inboxNotification(poll.counts);
    if (inboxNote && !this.isVisibleRoute(getVisibleUrl, inboxNote.route)) this.show(inboxNote);

    // 已经处理掉的提醒不再保留"已通知"记录，之后同一条重新出现还能再提醒一次。
    const activeSignature = activeIds.slice().sort().join(',');
    if (activeSignature !== this.lastActive) {
      this.lastActive = activeSignature;
      const alive = new Set();
      for (const id of activeIds) {
        alive.add(`reminder:today:${id}:`);
        alive.add(`reminder:overdue:${id}:`);
      }
      const inboxKey = inboxNote ? inboxNote.key : '';
      for (const key of Array.from(this.seen)) {
        if (key === inboxKey) continue;
        if (key.startsWith('inbox:')) {
          if (!inboxKey) this.seen.delete(key);
          continue;
        }
        const keep = Array.from(alive).some((prefix) => key.startsWith(prefix));
        if (!keep) this.seen.delete(key);
      }
    }

    const inboxCount = core.inboxBadgeCount(poll.counts);
    const total = inboxCount + activeIds.length;
    if (this.lastBadge !== total) {
      this.setBadge(total);
      this.lastBadge = total;
    }
  }
}

module.exports = { Notifier };
