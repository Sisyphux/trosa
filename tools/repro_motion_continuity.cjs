#!/usr/bin/env node
/*
 * 工作台动效补齐（分区切换、列表刷新、弹层来源、等待统一）真实浏览器验收。
 *
 *   node tools/repro_motion_continuity.cjs --url http://127.0.0.1:18190 --label after --out docs/repro/motion-continuity/after
 *
 * 服务需用 CRM_SEED_DEMO_DATA=1 启动（只有 Hamid 有演示数据）。
 * 档位：宽屏 1440×900、iPad 820×1180、iPhone 390×844、减少动态；另查 200% 缩放和 280 宽（标签栏会被横向滚动）。
 * 数据经真实接口写入临时库（沟通记录、Inbox 条目、Sela 对话、待办），验收结束不清理。
 * 列表刷新用拦截接口返回的方式模拟“数据变了”（加一条、删一条、调一条顺序），重绘走的仍是页面自己的刷新代码。
 * 退出码：0 全部通过；20 有检查失败；21 基础设施故障。
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(__dirname, '..', 'browser-extension', 'node_modules', 'playwright'));

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const url = opt('url'); const label = opt('label', 'run'); const out = path.resolve(opt('out', 'repro-out'));
if (!url) { console.error('缺少 --url'); process.exit(21); }
fs.mkdirSync(out, { recursive: true });

const todayText = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const checks = []; const errors = [];
const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SCENARIOS = [
  { key: 'wide', viewport: { width: 1440, height: 900 } },
  { key: 'ipad', viewport: { width: 820, height: 1180 } },
  { key: 'iphone', viewport: { width: 390, height: 844 }, extra: { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } },
  { key: 'reduced', viewport: { width: 1440, height: 900 }, extra: { reducedMotion: 'reduce' } },
];

async function login(p) {
  // 同一个上下文里会话还在时不要再登录：重新登录会先关掉工作区、把地址还原成客户列表。
  const signedIn = await p.evaluate(() => {
    try { return !!(typeof currentUser !== 'undefined' && currentUser && currentUser.id); } catch (e) { return false; }
  });
  if (signedIn) return;
  await p.evaluate(() => { try { showLogin(); } catch (e) { /* 已在登录页 */ } });
  await p.waitForTimeout(400);
  await p.locator('button:visible, [role=button]:visible', { hasText: 'Hamid' }).first().click({ timeout: 5000 });
  await p.waitForTimeout(1500);
}

// 只统计当前动作期间的慢帧（帧间隔超过 20ms，即掉了一帧）。
const installFrameSampler = () => {
  window.__frames = { mark: 'idle', slow: [] };
  let previous = performance.now();
  const tick = (now) => {
    const delta = now - previous; previous = now;
    if (delta > 20 && window.__frames.mark !== 'idle') window.__frames.slow.push({ mark: window.__frames.mark, delta: Math.round(delta) });
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

const indicatorState = (p) => p.evaluate(() => {
  const nav = document.querySelector('#customerEditModal .cw-nav');
  const active = nav && nav.querySelector('.cw-tab.active');
  if (!nav || !active) return { missing: true };
  const line = nav.querySelector('.cw-nav-indicator');
  const probe = document.createElement('span'); probe.style.color = 'var(--dl-gold)'; nav.appendChild(probe);
  const gold = getComputedStyle(probe).color; probe.remove();
  const out = {
    exists: !!line, lines: nav.querySelectorAll('.cw-nav-indicator').length, active: active.dataset.customerTab,
    armed: nav.classList.contains('is-armed'), lineColor: line ? getComputedStyle(line).backgroundColor : '', gold,
    activeBorder: getComputedStyle(active).borderBottomColor,
    transition: line ? getComputedStyle(line).transitionProperty + ' ' + getComputedStyle(line).transitionDuration : '',
    dLeft: null, dRight: null, dBottom: null, height: null,
  };
  if (line) {
    const lr = line.getBoundingClientRect(); const ar = active.getBoundingClientRect();
    out.dLeft = +(lr.left - ar.left).toFixed(3); out.dRight = +(lr.right - ar.right).toFixed(3); out.dBottom = +(lr.bottom - ar.bottom).toFixed(3); out.height = lr.height;
  }
  return out;
});
const aligned = (s, tolerance) => !s.missing && s.exists && Math.abs(s.dLeft) <= (tolerance || 1) && Math.abs(s.dRight) <= (tolerance || 1) && Math.abs(s.dBottom) <= (tolerance || 1);

// 一次“数据变了”的刷新：加一条、删一条、调一条顺序。记录每一行前后的节点和位置。
const REFRESH_PROBE = async ({ containerSelector, rowSelector, loader, add, remove, reorder }) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const container = document.querySelector(containerSelector);
  const rows = () => Array.from(container.querySelectorAll(rowSelector + ':not([data-motion-leaving])'));
  const rectOf = (row) => { const r = row.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width) }; };
  const before = rows().map((row) => ({ key: row.dataset.motionKey, node: row, rect: rectOf(row) }));
  const probe = {
    beforeCount: before.length, same: 0, allReplaced: false, emptiedDuring: 0, entersDuring: 0, sliding: 0,
    newKeys: [], leftKeys: [], leftInContainer: 0, leftAfterFade: 0, movedKeys: [], widthChanged: 0, leftovers: 0, order: [], dataOrder: [],
  };
  const observer = new MutationObserver((records) => {
    records.forEach((record) => {
      record.addedNodes.forEach((node) => {
        if (node.nodeType === 1 && node.matches(rowSelector) && node.classList.contains('motion-list-enter')) probe.entersDuring++;
      });
    });
    if (before.length && !container.querySelector(rowSelector)) probe.emptiedDuring++;
  });
  observer.observe(container, { childList: true, subtree: true });
  const originalFetch = window.fetch;
  window.fetch = function (input) {
    const target = typeof input === 'string' ? input : (input && input.url) || '';
    if (/\/api\/inbox(\?|$)/.test(target) || /\/api\/inbox\/threads\?/.test(target) || /\/timeline\?/.test(target)) {
      return originalFetch.apply(this, arguments).then(async (response) => {
        const data = await response.clone().json();
        const items = data.questions || data.threads || data.items;
        if (Array.isArray(items) && window.__mutation) {
          window.__mutation(data, items);
          probe.dataOrder = items.map((item) => (loader === 'today' ? ((item.type === 'outreach' || item.type === 'email' ? 'outreach-' : 'follow-') + item.id) : String(item.id)));
          return new Response(JSON.stringify(data), { status: response.status, headers: { 'Content-Type': 'application/json' } });
        }
        return response;
      });
    }
    return originalFetch.apply(this, arguments);
  };
  window.__mutation = (data, items) => {
    const removeAt = items.findIndex((item) => {
      const key = item.type === 'outreach' ? 'outreach-' + item.id : 'follow-' + item.id;
      return key === String(remove) || String(item.id) === String(remove);
    });
    if (removeAt >= 0) items.splice(removeAt, 1);
    if (add) items.unshift(add);
    if (reorder && items.length > 2) { const last = items.pop(); items.splice(1, 0, last); }
  };
  try {
    if (loader === 'today') {
      delete _todayFactsCache[Number(container.dataset.customerId)];
      await loadTodayFacts(Number(container.dataset.customerId));
    } else if (loader === 'dialogue') await loadDialogue();
    else await loadInbox();
  } finally {
    window.fetch = originalFetch;
    observer.disconnect();
    window.__mutation = null;
  }
  // 刚重绘完：被删的行已经移到列表旁淡出，其余要挪动的行还停在原位、正准备滑过去。
  const after = rows();
  probe.leftInContainer = container.querySelectorAll(rowSelector + '[data-motion-leaving]').length;
  probe.leftKeys = Array.from(document.querySelectorAll('.motion-leave-host ' + rowSelector)).map((row) => row.dataset.motionKey);
  probe.newKeys = after.filter((row) => !before.some((b) => b.node === row)).map((row) => row.dataset.motionKey);
  probe.same = after.filter((row) => before.some((b) => b.node === row)).length;
  probe.allReplaced = before.length > 0 && after.length > 0 && before.every((b) => !after.includes(b.node));
  probe.sliding = after.filter((row) => before.some((b) => b.node === row) && window.getComputedStyle(row).transform !== 'none').length;
  probe.order = after.map((row) => row.dataset.motionKey);
  await sleep(450);
  const settled = rows();
  probe.leftAfterFade = document.querySelectorAll('.motion-leave-host ' + rowSelector).length;
  probe.movedKeys = settled.filter((row) => {
    const previous = before.find((b) => b.node === row);
    if (!previous) return false;
    const now = rectOf(row);
    return Math.abs(now.x - previous.rect.x) > 1 || Math.abs(now.y - previous.rect.y) > 1;
  }).map((row) => row.dataset.motionKey);
  probe.widthChanged = settled.filter((row) => {
    const previous = before.find((b) => b.node === row);
    return previous && Math.abs(rectOf(row).w - previous.rect.w) > 1;
  }).length;
  probe.leftovers = settled.filter((row) => row.style.transform || row.style.transition || row.style.willChange).length;
  probe.focus = document.activeElement ? (document.activeElement.dataset.motionKey || document.activeElement.id || document.activeElement.tagName) : '';
  return probe;
};

// 断言一次刷新符合「没变的行保留、新行出现、删掉的行淡出、其余行滑到新位置」。
function judgeRefresh(sc, title, probe, removedKey) {
  const reduced = sc.key === 'reduced';
  const tag = `${sc.key}: ${title}`;
  check(`${tag} 没变的行节点原样保留、没有整块重绘`, probe.same > 0 && !probe.allReplaced && probe.emptiedDuring === 0,
    `same=${probe.same}/${probe.beforeCount} replaced=${probe.allReplaced} emptied=${probe.emptiedDuring}`);
  check(`${tag} 其余行到了新位置、宽度不变、到位后没有残留位移`, probe.movedKeys.length >= 1 && probe.widthChanged === 0 && probe.leftovers === 0,
    `moved=${probe.movedKeys.join(',')} widthChanged=${probe.widthChanged} leftovers=${probe.leftovers}`);
  if (reduced) {
    check(`${tag} 减少动态下新行直接出现、被删的行直接移除`, probe.newKeys.length === 1 && probe.entersDuring === 0 && probe.leftKeys.length === 0 && probe.leftInContainer === 0 && !probe.order.includes(removedKey),
      `new=${probe.newKeys.join(',')} enters=${probe.entersDuring} left=${probe.leftKeys.join(',')} inList=${probe.leftInContainer}`);
  } else {
    check(`${tag} 新行进入时带出现动画`, probe.newKeys.length === 1 && probe.entersDuring >= 1, `new=${probe.newKeys.join(',')} enters=${probe.entersDuring}`);
    check(`${tag} 被删的行移出列表、在原位淡出后移除`, probe.leftKeys.length === 1 && probe.leftKeys[0] === removedKey && probe.leftInContainer === 0 && probe.leftAfterFade === 0 && !probe.order.includes(removedKey),
      `left=${probe.leftKeys.join(',')} inList=${probe.leftInContainer} afterFade=${probe.leftAfterFade}`);
    check(`${tag} 其余行是滑过去的`, probe.sliding >= 1, `sliding=${probe.sliding}`);
  }
  // 重绘后各行的先后，必须和这次数据里的先后一致（数据里没有的行不能留在列表里）。
  const expected = probe.dataOrder.filter((key) => probe.order.includes(key));
  check(`${tag} 行的先后与数据一致`, expected.length === probe.order.length && expected.join(',') === probe.order.join(','), `${probe.order.join(',')} / ${probe.dataOrder.join(',')}`);
}

(async () => {
  let browser;
  try { browser = await chromium.launch(); } catch (e) { console.error('浏览器不可用：' + e.message); process.exit(21); }
  try {
    // ---------- 造数据（真实接口，临时库） ----------
    const seed = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const sp = await seed.newPage();
    sp.on('pageerror', (e) => errors.push(`[seed] ${e.message}`));
    await sp.goto(url); await sp.waitForTimeout(800);
    await login(sp);
    const fixture = await sp.evaluate(async () => {
      const post = async (u, body) => {
        const r = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, data: await r.json().catch(() => ({})) };
      };
      const customers = await fetch('/api/customers?limit=20').then((r) => r.json());
      const list = customers.customers || customers.items || customers;
      const customerId = list[0].id;
      const today = localDateString();
      const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
      const tomorrowText = tomorrow.getFullYear() + '-' + String(tomorrow.getMonth() + 1).padStart(2, '0') + '-' + String(tomorrow.getDate()).padStart(2, '0');
      const followIds = [];
      for (let i = 1; i <= 4; i++) {
        const res = await post('/api/customers/' + customerId + '/follow_history', {
          activity_content: '动效验收沟通记录 ' + i, activity_result: '', activity_type: 'email',
          direction: i % 2 ? 'outbound' : 'inbound', follow_date: today,
        });
        followIds.push(res.status, res.data && (res.data.id || res.data.log_id || res.data.record_id));
      }
      const inboxKeys = [];
      for (let i = 1; i <= 4; i++) {
        const identity = 'motion-check-' + i + '@example.com';
        const messages = [{ text: '动效验收 Inbox 条目 ' + i, at: new Date().toISOString() }];
        const res = await post('/api/extension/unassigned', { conversation_identity: identity, email: identity, messages });
        inboxKeys.push({ identity, status: res.status, created: res.data && res.data.created });
      }
      const threadIds = [];
      for (let i = 1; i <= 3; i++) {
        const res = await post('/api/inbox/threads', { text: '动效验收对话 ' + i + '：请确认这一条', idempotency_key: 'motion-check-' + i + '-' + Date.now() });
        threadIds.push(res.status, res.data && res.data.thread && res.data.thread.id);
      }
      const task = await post('/api/customers/' + customerId + '/tasks', { title: '动效验收待办', due_date: tomorrowText });
      return { customerId, followIds, inboxKeys, threadIds, task: task.status };
    });
    console.log('fixture: ' + JSON.stringify(fixture));
    const customerId = fixture.customerId;
    await seed.close();

    for (const sc of SCENARIOS) {
      const reduced = sc.key === 'reduced';
      const ctx = await browser.newContext({ viewport: sc.viewport, ...(sc.extra || {}) });
      const p = await ctx.newPage();
      p.on('pageerror', (e) => errors.push(`[${sc.key}] ${e.message}`));
      await p.goto(url + '/?motion_debug=1'); await p.waitForTimeout(800);
      await login(p);
      await p.evaluate(installFrameSampler);
      const mark = (name) => p.evaluate((n) => { if (window.__frames) window.__frames.mark = n; }, name);
      const shot = (n, sel) => (sel ? p.locator(sel).first().screenshot({ path: path.join(out, `${sc.key}-${n}.png`) }) : p.screenshot({ path: path.join(out, `${sc.key}-${n}.png`) })).catch(() => {});

      // ===== 效果 1：分区指示器 =====
      await p.evaluate((id) => openEditModal(id), customerId);
      await p.waitForTimeout(2200);
      const open1 = await indicatorState(p);
      check(`${sc.key}: 打开工作区指示器直接到位`, !open1.missing && open1.exists && open1.lines === 1 && !open1.armed && aligned(open1), JSON.stringify(open1));
      check(`${sc.key}: 指示线用现有的 --dl-gold，标签自身不再带底边`, open1.exists && open1.lineColor === open1.gold && open1.activeBorder === 'rgba(0, 0, 0, 0)',
        `${open1.lineColor} / ${open1.activeBorder} / ${open1.gold}`);

      // 依次点 资料 / 联系人 / 文件 / 待办：线滑过去，内容直接换好、不浮动
      for (const tab of ['editTabBasic', 'editTabContacts', 'editTabFiles', 'editTabTasks']) {
        await mark('tab:' + tab);
        const r = await p.evaluate(async (tabId) => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const nav = document.querySelector('#customerEditModal .cw-nav');
          const line = nav.querySelector('.cw-nav-indicator');
          const from = line ? line.getBoundingClientRect().left : null;
          nav.querySelector('[data-customer-tab="' + tabId + '"]').click();
          const transition = line ? getComputedStyle(line).transitionProperty + ' ' + getComputedStyle(line).transitionDuration : '';
          await sleep(60);
          const mid = line ? line.getBoundingClientRect().left : null;
          await sleep(500);
          const active = nav.querySelector('.cw-tab.active');
          const lr = line ? line.getBoundingClientRect() : null; const ar = active.getBoundingClientRect();
          const panel = document.getElementById(tabId);
          return {
            transition, moved: line ? mid !== from : false, armed: nav.classList.contains('is-armed'),
            aligned: !!line && Math.abs(lr.left - ar.left) <= 1 && Math.abs(lr.right - ar.right) <= 1 && Math.abs(lr.bottom - ar.bottom) <= 1,
            active: active.dataset.customerTab, panelVisible: panel.classList.contains('active') && getComputedStyle(panel).display !== 'none',
            panelAnimation: getComputedStyle(panel).animationName, panelTransform: getComputedStyle(panel).transform,
          };
        }, tab);
        await mark('idle');
        if (reduced) check(`${sc.key}: 减少动态下切到 ${tab} 直接到终态`, r.aligned && r.active === tab && r.panelVisible && /0s/.test(r.transition), JSON.stringify(r));
        else check(`${sc.key}: 点 ${tab} 线滑到新标签下、内容直接换好`, r.aligned && r.active === tab && r.panelVisible && r.panelAnimation === 'none' && r.panelTransform === 'none' && r.armed && r.moved, JSON.stringify(r));
      }
      await shot('workspace-tasks', '#customerEditModal .cw-top');

      // 快速连点：线直接到新位置，不排队
      await mark('tab:rapid');
      const rapid = await p.evaluate(async () => {
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        const nav = document.querySelector('#customerEditModal .cw-nav');
        const line = nav.querySelector('.cw-nav-indicator');
        ['editTabOutreach', 'editTabBasic', 'editTabContacts', 'editTabFiles', 'editTabTasks'].forEach((tabId) => nav.querySelector('[data-customer-tab="' + tabId + '"]').click());
        const running = line ? line.getAnimations().filter((a) => a.playState === 'running').length : -1;
        await sleep(450);
        const active = nav.querySelector('.cw-tab.active');
        const lr = line ? line.getBoundingClientRect() : null; const ar = active.getBoundingClientRect();
        return { running, aligned: !!line && Math.abs(lr.left - ar.left) <= 1 && Math.abs(lr.right - ar.right) <= 1, active: active.dataset.customerTab };
      });
      await mark('idle');
      check(`${sc.key}: 快速连点后线直接停在最后点的标签下`, rapid.running === 0 && rapid.aligned && rapid.active === 'editTabTasks', JSON.stringify(rapid));

      // 键盘：真实按键 3 / 4 / 0，再加左右方向键
      await p.focus('#customerEditModal .cw-tab.active');
      const keyResults = [];
      for (const [key, expected] of [['3', 'editTabContacts'], ['4', 'editTabFiles'], ['0', 'editTabOutreach']]) {
        await mark('tab:key-' + key);
        await p.keyboard.press(key);
        await sleep(450);
        const s = await indicatorState(p);
        keyResults.push({ key, active: s.active, expected, aligned: aligned(s) });
      }
      await p.focus('#customerEditModal .cw-tab.active');
      const arrows = [];
      for (const key of ['ArrowRight', 'ArrowLeft']) {
        await mark('tab:key-' + key);
        const from = (await indicatorState(p)).active;
        await p.keyboard.press(key);
        await sleep(450);
        const s = await indicatorState(p);
        arrows.push({ key, from, to: s.active, aligned: aligned(s) });
      }
      await mark('idle');
      check(`${sc.key}: 键盘 3 / 4 / 0 与左右方向键切换分区，线跟随`,
        keyResults.every((k) => k.aligned && k.active === k.expected) && arrows.every((a) => a.aligned && a.from !== a.to), JSON.stringify({ keyResults, arrows }));

      // 窄屏：标签栏横向滚动后仍然对齐
      const narrow = await p.evaluate(async () => {
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        const nav = document.querySelector('#customerEditModal .cw-nav');
        const line = nav.querySelector('.cw-nav-indicator');
        const scrollable = nav.scrollWidth > nav.clientWidth + 1;
        const results = [];
        nav.scrollLeft = 0; await sleep(200);
        for (const tabId of ['editTabFiles', 'editTabTasks', 'editTabOutreach']) {
          nav.querySelector('[data-customer-tab="' + tabId + '"]').click();
          await sleep(550);
          const active = nav.querySelector('.cw-tab.active');
          const lr = line ? line.getBoundingClientRect() : null; const ar = active.getBoundingClientRect();
          results.push({ tabId, scrollLeft: Math.round(nav.scrollLeft), aligned: !!line && Math.abs(lr.left - ar.left) <= 1 && Math.abs(lr.right - ar.right) <= 1 && Math.abs(lr.bottom - ar.bottom) <= 1 });
        }
        return { scrollable, maxScroll: Math.round(nav.scrollWidth - nav.clientWidth), results };
      });
      if (narrow.scrollable) check(`${sc.key}: 标签栏横向滚动后指示器仍对齐`, narrow.maxScroll > 0 && narrow.results.every((r) => r.aligned), JSON.stringify(narrow));
      else check(`${sc.key}: 标签栏在此宽度不滚动，指示器仍对齐`, narrow.results.every((r) => r.aligned), JSON.stringify(narrow));

      // 关闭后重开另一个客户：直接到位，不播滑入
      const reopen = await p.evaluate(async (id) => {
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        closeModal('customerEditModal');
        await sleep(500);
        const other = (await fetch('/api/customers?limit=20').then((r) => r.json()));
        const list = other.customers || other.items || other;
        const nextId = (list.find((c) => Number(c.id) !== Number(id)) || list[0]).id;
        openEditModal(nextId);
        await sleep(1800);
        const nav = document.querySelector('#customerEditModal .cw-nav');
        const line = nav.querySelector('.cw-nav-indicator');
        const active = nav.querySelector('.cw-tab.active');
        const lr = line ? line.getBoundingClientRect() : null; const ar = active.getBoundingClientRect();
        return { armedAtOnce: nav.classList.contains('is-armed'), aligned: !!line && Math.abs(lr.left - ar.left) <= 1 && Math.abs(lr.right - ar.right) <= 1 && Math.abs(lr.bottom - ar.bottom) <= 1, active: active.dataset.customerTab };
      }, customerId);
      check(`${sc.key}: 关闭后重开另一个客户，指示器直接到位`, reopen.aligned && !reopen.armedAtOnce && reopen.active === 'editTabOutreach', JSON.stringify(reopen));

      // 直接打开客户地址
      await p.goto(url + '/customers/' + customerId + '?motion_debug=1'); await p.waitForTimeout(800);
      await login(p);
      await p.waitForFunction(() => {
        const modal = document.getElementById('customerEditModal');
        const line = modal && modal.querySelector('.cw-nav-indicator');
        return !!line && line.getBoundingClientRect().width > 0 && !modal.classList.contains('is-loading');
      }, null, { timeout: 20000 }).catch(() => {});
      await p.waitForTimeout(600);
      await p.evaluate(installFrameSampler);
      const direct = await indicatorState(p);
      check(`${sc.key}: 直接打开客户地址，指示器直接到位`, aligned(direct) && !direct.armed, JSON.stringify(direct));

      // ===== 效果 2：列表刷新 =====
      // 今天 · 最近沟通。右栏只在「今天」有这个客户的待办时出现，而给客户新建下一步会把原来的
      // 待办标成已完成（既有业务规则），所以每个视口先用真实接口补一条今天到期的待办。
      await p.evaluate(() => closeModal('customerEditModal'));
      const ensured = await p.evaluate(async (id) => {
        const today = localDateString();
        const response = await fetch('/api/customers/' + id + '/tasks', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '动效验收：今天要联系', due_date: today }),
        });
        return { status: response.status, today };
      }, customerId);
      await p.evaluate(() => switchPage('dashboard'));
      await p.waitForTimeout(1200);
      const todayRow = await p.evaluate((id) => {
        const row = document.querySelector('#todayReminders .today-task-row[data-customer-id="' + id + '"]');
        if (!row) return false;
        selectTodayReminder(Number(row.dataset.reminderId));
        return true;
      }, customerId);
      await p.waitForTimeout(300);
      const factsShown = await p.evaluate(() => {
        const panel = document.getElementById('todayFacts') && document.getElementById('todayFacts').closest('.room-panel');
        return !!panel && panel.checkVisibility();
      });
      if (!todayRow) {
        check(`${sc.key}: 今天列表里有这个客户的待办，右栏才会出现`, false, JSON.stringify({ ensured, todayRow }));
      } else if (!factsShown) {
        check(`${sc.key}: 窄屏下今天右栏按设计不显示，最近沟通不在此验收`, true, 'room-panel 不可见');
      } else {
        await p.waitForSelector('#todayFacts .room-row', { timeout: 15000 });
        const todayKeys = await p.evaluate(() => Array.from(document.querySelectorAll('#todayFacts .room-row')).map((r) => r.dataset.motionKey));
        const today = todayText();
        await mark('refresh:probe-today');
        const todayProbe = await p.evaluate(REFRESH_PROBE, {
          containerSelector: '#todayFacts', rowSelector: '.room-row', loader: 'today',
          add: { type: 'follow', id: 900001, kind: 'communication', date: today, follow_date: today, activity_type: 'email', direction: 'outbound', content: '动效验收新增沟通', result: '' },
          remove: todayKeys[1], reorder: false,
        });
        await sleep(450);
        await mark('idle');
        judgeRefresh(sc, '今天 · 最近沟通', todayProbe, todayKeys[1]);
        await shot('today-facts', '#todayWideDetail');
        await mark('refresh:today');
        await p.evaluate(async (id) => { delete _todayFactsCache[id]; await loadTodayFacts(id); }, customerId);
        await sleep(500);
        await mark('idle');
      }

      // Inbox 列表
      await p.evaluate(() => switchPage('inbox'));
      await p.waitForTimeout(800);
      await p.evaluate(() => loadInbox());
      await p.waitForSelector('#inboxList .inbox-question-row', { timeout: 15000 });
      await p.waitForTimeout(500);
      const inboxRows = await p.evaluate(() => Array.from(document.querySelectorAll('#inboxTrack .inbox-question-row')).map((r) => r.dataset.motionKey));
      const stamp = todayText() + ' 09:00:00';
      await mark('refresh:probe-inbox');
      const inboxProbe = await p.evaluate(REFRESH_PROBE, {
        containerSelector: '#inboxTrack', rowSelector: '.inbox-question-row', loader: 'inbox',
        add: { id: 'motion-new', kind: 'identity', headline: '动效验收新增问题', question: '动效验收新增问题', subject: { company: '动效验收新增主体' }, customer: {}, evidence_count: 0, primary_item_id: 900002, created_at: stamp, updated_at: stamp, options: [], evidence: [], completion_effects: [], will_not_do: [] },
        remove: inboxRows[1], reorder: true,
      });
      await sleep(450);
      await mark('idle');
      judgeRefresh(sc, 'Inbox 列表', inboxProbe, inboxRows[1]);
      const inboxWidth = await p.evaluate(() => { const row = document.querySelector('#inboxTrack .inbox-question-row'); return row ? Math.round(row.getBoundingClientRect().width) : 0; });
      check(`${sc.key}: Inbox 刷新后条目成行成列（条子有宽度）`, inboxWidth > 0, inboxWidth);
      // 刷新后点击、选中态、焦点
      const inboxAfter = await p.evaluate(async (key) => {
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        const row = document.querySelector('#inboxTrack .inbox-question-row[data-motion-key="' + key + '"]');
        if (!row) return { missing: true };
        row.querySelector('.inbox-question-open').focus();
        const focused = document.activeElement === row.querySelector('.inbox-question-open');
        row.querySelector('.inbox-question-open').click();
        await sleep(300);
        const current = row.classList.contains('is-current');
        const card = document.querySelector('#inboxList .inbox-question-active');
        return { focused, current, cardOpen: !!card, cardId: card && card.id };
      }, inboxRows[0]);
      check(`${sc.key}: Inbox 刷新后条目可点、选中态正确、焦点可落`, inboxAfter.focused && inboxAfter.current && inboxAfter.cardOpen, JSON.stringify(inboxAfter));
      await p.evaluate(() => closeInboxQuestion());
      await shot('inbox-list');
      await mark('refresh:inbox');
      await p.evaluate(() => loadInbox());
      await sleep(500);
      await mark('idle');

      // Sela 对话列表
      await p.evaluate(() => openInboxRoom());
      await p.waitForTimeout(800);
      await p.evaluate(() => loadDialogue());
      await p.waitForSelector('#dialogueList .dialogue-row', { timeout: 15000 });
      await p.waitForTimeout(500);
      const dialogueRows = await p.evaluate(() => Array.from(document.querySelectorAll('#dialogueList .dialogue-row')).map((r) => r.dataset.motionKey));
      await mark('refresh:probe-dialogue');
      const dialogueProbe = await p.evaluate(REFRESH_PROBE, {
        containerSelector: '#dialogueList', rowSelector: '.dialogue-row', loader: 'dialogue',
        add: { id: 'motion-new-thread', title: '动效验收新增对话', subject: 'prospect:motion', status: 'open', awaiting: 'human', revision: 1, updated_at: new Date().toISOString(), opened_at: new Date().toISOString(), last_message_preview: { role: 'sela', text: '新增' } },
        remove: dialogueRows[1], reorder: true,
      });
      await sleep(450);
      await mark('idle');
      judgeRefresh(sc, 'Sela 对话列表', dialogueProbe, dialogueRows[1]);
      const dialogueLayout = await p.evaluate(() => ({
        groups: Array.from(document.querySelectorAll('#dialogueList > .dialogue-group')).map((g) => g.dataset.group).join(','),
        rowsInGroups: Array.from(document.querySelectorAll('#dialogueList .dialogue-row')).every((r) => !!r.closest('.dialogue-group .dialogue-rows')),
      }));
      check(`${sc.key}: 对话列表刷新后分组不乱、每行都在自己的分组里`, /awaiting/.test(dialogueLayout.groups) && dialogueLayout.rowsInGroups, JSON.stringify(dialogueLayout));
      const dialogueAfter = await p.evaluate(async (key) => {
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
        const row = document.querySelector('#dialogueList .dialogue-row[data-motion-key="' + key + '"]');
        if (!row) return { missing: true };
        row.focus();
        const focused = document.activeElement === row;
        row.click();
        await sleep(600);
        return { focused, selected: row.classList.contains('is-selected') };
      }, dialogueRows[0]);
      check(`${sc.key}: 对话列表刷新后条目可点、选中态正确、焦点保留`, dialogueAfter.focused && dialogueAfter.selected, JSON.stringify(dialogueAfter));
      await shot('dialogue-list');
      await mark('refresh:dialogue');
      await p.evaluate(() => loadDialogue());
      await sleep(500);
      await mark('idle');

      // ===== 效果 3：弹层从触发处展开 =====
      await p.evaluate(() => { switchPage('customers'); window.scrollTo(0, 0); });
      await p.waitForTimeout(1500);
      // 窄屏：命令栏还在页面顶部，位于视口下方之外。聚焦它再打开弹层，起点应退回中间。
      if (sc.viewport.width <= 600) {
        const offscreen = await p.evaluate(() => {
          const centeredIn = (card) => {
            const origin = getComputedStyle(card).transformOrigin.split(' ').map(parseFloat);
            return Math.abs(origin[0] - card.offsetWidth * 0.5) <= 1 && Math.abs(origin[1] - card.offsetHeight * 0.48) <= 1;
          };
          window.scrollTo(0, 0);
          const trigger = Array.from(document.querySelectorAll('button[aria-label="添加客户"]'))
            .find((b) => { const q = b.getBoundingClientRect(); return q.width > 0 && (q.bottom <= 0 || q.top >= window.innerHeight); });
          if (!trigger) return { missing: true };
          trigger.focus({ preventScroll: true });
          const box = trigger.getBoundingClientRect();
          const modal = document.getElementById('addCustomerModal'); const card = modal.querySelector(':scope > .modal');
          const out = { focused: document.activeElement === trigger, offscreen: box.bottom <= 0 || box.top >= window.innerHeight, top: Math.round(box.top), viewport: window.innerHeight, scrollY: Math.round(window.scrollY), centered: false };
          openModal('addCustomerModal');
          out.centered = centeredIn(card);
          out.vars = ['--dl-modal-origin-x', '--dl-modal-origin-y', '--dl-modal-from-x', '--dl-modal-from-y'].map((n) => card.style.getPropertyValue(n)).join('|');
          closeModal('addCustomerModal', true);
          if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
          return out;
        });
        check(`${sc.key}: 触发元素在视口之外时退回中间淡入`, !offscreen.missing && offscreen.focused && offscreen.offscreen && offscreen.centered && offscreen.vars === '|||', JSON.stringify(offscreen));
        await p.waitForTimeout(300);
      }
      const triggerSel = 'button[aria-label="添加客户"]';
      const trigger = p.locator(triggerSel + ':visible').first();
      await trigger.evaluate((el) => { el.dataset.probeTrigger = '1'; });
      await mark('modal:open');
      await trigger.click();
      await sleep(450);
      await mark('idle');
      const m1 = await p.evaluate(() => {
        const modal = document.getElementById('addCustomerModal'); const card = modal.querySelector(':scope > .modal');
        const cs = getComputedStyle(card); const cr = card.getBoundingClientRect();
        const origin = cs.transformOrigin.split(' ').map(parseFloat);
        const triggerEl = document.querySelector('[data-probe-trigger]');
        const tr = triggerEl.getBoundingClientRect();
        const ox = cr.left + origin[0]; const oy = cr.top + origin[1];
        const cx = cr.left + cr.width / 2; const cy = cr.top + cr.height / 2;
        const tx = tr.left + tr.width / 2; const ty = tr.top + tr.height / 2;
        return {
          animation: cs.animationName, duration: cs.animationDuration, transform: cs.transform, opacity: cs.opacity, origin: cs.transformOrigin,
          dOrigin: Math.round(Math.hypot(ox - tx, oy - ty)), dCenter: Math.round(Math.hypot(cx - tx, cy - ty)),
          toward: Math.round((ox - cx) * (tx - cx) + (oy - cy) * (ty - cy)),
          triggerOnScreen: tr.width > 0 && tr.bottom > 0 && tr.top < window.innerHeight, focusInside: modal.contains(document.activeElement),
        };
      });
      await mark('modal:close');
      await p.click('#addCustomerModal .modal-close');
      const closing = await p.evaluate(() => { const cs = getComputedStyle(document.querySelector('#addCustomerModal > .modal')); return { animation: cs.animationName, duration: cs.animationDuration }; });
      await sleep(320);
      await mark('idle');
      const closed = await p.evaluate(() => {
        const modal = document.getElementById('addCustomerModal'); const triggerEl = document.querySelector('[data-probe-trigger]');
        return { closed: !modal.classList.contains('show') && !modal.classList.contains('is-closing'), focusReturned: !!triggerEl && document.activeElement === triggerEl };
      });
      if (reduced) check(`${sc.key}: 减少动态下弹层直接到终态、关闭后焦点回到按钮`, m1.animation === 'none' && m1.transform === 'none' && closing.animation === 'none' && closed.closed && closed.focusReturned, JSON.stringify({ m1, closing, closed }));
      else {
        check(`${sc.key}: 点按钮弹出弹层，起点在按钮一侧`, m1.animation === 'dl-modal-in' && m1.triggerOnScreen && m1.toward > 0 && m1.dOrigin < m1.dCenter && m1.focusInside, JSON.stringify(m1));
        check(`${sc.key}: 退场比进场快`, closing.animation === 'dl-modal-out' && parseFloat(closing.duration) < parseFloat(m1.duration), `${m1.duration} → ${closing.duration}`);
        check(`${sc.key}: 关闭后焦点回到触发按钮`, closed.closed && closed.focusReturned, JSON.stringify(closed));
      }
      // 没有触发元素：从中间淡入；同时读起始帧
      const noTrigger = await p.evaluate(() => {
        const modal = document.getElementById('addCustomerModal'); const card = modal.querySelector(':scope > .modal');
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        openModal('addCustomerModal');
        const cs = getComputedStyle(card);
        const origin = cs.transformOrigin.split(' ').map(parseFloat);
        const parts = (cs.transform.match(/matrix\(([^)]+)\)/) || [])[1];
        const m = parts ? parts.split(',').map(parseFloat) : [];
        const out = {
          animation: cs.animationName, opacity: cs.opacity, scale: m.length ? m[0] : null, shift: m.length ? +Math.hypot(m[4], m[5]).toFixed(2) : null,
          centered: Math.abs(origin[0] - card.offsetWidth * 0.5) <= 1 && Math.abs(origin[1] - card.offsetHeight * 0.48) <= 1,
          vars: ['--dl-modal-origin-x', '--dl-modal-origin-y', '--dl-modal-from-x', '--dl-modal-from-y'].map((n) => card.style.getPropertyValue(n)).join('|'),
        };
        closeModal('addCustomerModal', true);
        return out;
      });
      const startOk = reduced ? (noTrigger.animation === 'none' && noTrigger.opacity === '1')
        : (noTrigger.scale !== null && Math.abs(noTrigger.scale - 0.97) < 0.005 && noTrigger.opacity === '0' && noTrigger.shift <= 4.01);
      check(`${sc.key}: 没有触发元素时从中间淡入，起始缩放 0.97、不透明度 0、位移不超过 4px`, noTrigger.centered && noTrigger.vars === '|||' && startOk, JSON.stringify(noTrigger));
      // 触发元素很远：退回中间。窄屏弹层是整屏面板，任何按钮都落在面板里，不存在“很远”，
      // 所以这一条只在宽屏测；窄屏测“触发元素在视口之外”，在点「添加客户」之前测（见上）。
      if (sc.viewport.width > 600) {
      const far = await p.evaluate(() => {
        const centeredIn = (card) => {
          const origin = getComputedStyle(card).transformOrigin.split(' ').map(parseFloat);
          return Math.abs(origin[0] - card.offsetWidth * 0.5) <= 1 && Math.abs(origin[1] - card.offsetHeight * 0.48) <= 1;
        };
        const varsOf = (card) => ['--dl-modal-origin-x', '--dl-modal-origin-y', '--dl-modal-from-x', '--dl-modal-from-y'].map((n) => card.style.getPropertyValue(n)).join('|');
        const farEl = document.getElementById('roomBrand');
        farEl.focus({ preventScroll: true });
        const modal = document.getElementById('batchSetModal'); const card = modal.querySelector(':scope > .modal');
        openModal('batchSetModal');
        const b = farEl.getBoundingClientRect(); const cr = card.getBoundingClientRect();
        const out = {
          kind: 'far', focused: document.activeElement === farEl,
          gap: Math.round(Math.hypot(Math.max(cr.left - b.right, b.left - cr.right, 0), Math.max(cr.top - b.bottom, b.top - cr.bottom, 0))),
          limit: Math.round(Math.min(window.innerWidth, window.innerHeight) * 0.4),
          centered: centeredIn(card),
        };
        out.vars = varsOf(card);
        closeModal('batchSetModal', true);
        return out;
      });
      check(`${sc.key}: 触发元素很远时退回中间淡入`, far.focused && far.gap > far.limit && far.centered && far.vars === '|||', JSON.stringify(far));
      }

      // 客户工作区整屏：没有缩放动画
      await p.evaluate((id) => openEditModal(id), customerId);
      await p.waitForTimeout(2200);
      const workspace = await p.evaluate(() => ({
        transform: getComputedStyle(document.querySelector('#customerEditModal .cw-app')).transform,
        hasModalChild: !!document.querySelector('#customerEditModal > .modal'),
      }));
      check(`${sc.key}: 客户工作区整屏打开保持现状`, workspace.transform === 'none' && !workspace.hasModalChild, JSON.stringify(workspace));

      // ===== 原有四个列表没有退步：工作区时间线和待办（真实写入、真实删除） =====
      const timeline = await p.evaluate(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const list = document.querySelector('#outreachList .cw-rows');
        if (!list) return { empty: true };
        const rows = () => Array.from(list.querySelectorAll('.cw-row:not([data-motion-leaving])'));
        const before = rows();
        const marker = '验收：新增沟通 ' + Date.now();
        setCwForm('followCompose', true);
        document.getElementById('followHistoryContent').textContent = marker;
        await addFollowHistory(); await sleep(900);
        const added = rows();
        const target = added.find((n) => n.textContent.includes(marker));
        const out = { before: before.length, afterAdd: added.length, keptAfterAdd: before.filter((n) => added.includes(n)).length, newRow: !!target, stuckAfterAdd: list.querySelectorAll('.cw-row[data-motion-leaving]').length };
        if (!target) return out;
        target.querySelector('button[onclick^="deleteFollowLog"]').click(); await sleep(500);
        const submit = document.querySelector('#appDialogModal button.btn-primary');
        if (!submit) { out.confirmMissing = true; return out; }
        submit.click(); await sleep(1300);
        const after = rows();
        out.afterDelete = after.length; out.keptAfterDelete = added.filter((n) => n !== target && after.includes(n)).length;
        out.gone = !after.includes(target); out.stuckAfterDelete = list.querySelectorAll('.cw-row[data-motion-leaving]').length;
        return out;
      });
      check(`${sc.key}: 工作区时间线新增一条沟通，原有行保留、新行出现`,
        !timeline.empty && timeline.before >= 2 && timeline.newRow && timeline.afterAdd >= timeline.before && timeline.afterAdd <= timeline.before + 1 && timeline.keptAfterAdd >= 1 && timeline.stuckAfterAdd === 0, JSON.stringify(timeline));
      check(`${sc.key}: 工作区时间线删除一条沟通，原有行保留、删掉的行消失`,
        !timeline.empty && !timeline.confirmMissing && timeline.gone && timeline.afterDelete === timeline.before && timeline.keptAfterDelete >= 1 && timeline.stuckAfterDelete === 0, JSON.stringify(timeline));

      const tasks = await p.evaluate(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        switchCustomerSection('editTabTasks'); await sleep(500);
        const list = document.getElementById('customerTasksList');
        const rows = () => Array.from(list.querySelectorAll('.cw-prow'));
        const before = rows();
        if (!before.length) return { empty: true };
        const used = new Set(((_customerDetailCache && _customerDetailCache.reminders) || []).map((t) => String(t.remind_date || '').slice(0, 10)));
        const base = new Date(); let due = '';
        for (let i = 1; i <= 60 && !due; i++) {
          const d = new Date(base.getTime() + i * 86400000);
          const text = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
          if (!used.has(text)) due = text;
        }
        let enters = 0;
        const observer = new MutationObserver((records) => records.forEach((record) => record.addedNodes.forEach((node) => {
          if (node.nodeType === 1 && node.matches('.cw-prow') && node.classList.contains('motion-list-enter')) enters++;
        })));
        observer.observe(list, { childList: true, subtree: true });
        openCustomerTaskModal('create');
        document.getElementById('customerTaskTitle').value = '验收：新增待办 ' + Date.now();
        document.getElementById('customerTaskDate').value = due;
        await createCustomerTask(document.getElementById('customerTaskSubmit')); await sleep(900);
        observer.disconnect();
        const after = rows();
        return {
          before: before.length, after: after.length, kept: before.filter((n) => after.includes(n)).length, enters,
          modalClosed: !document.getElementById('customerTaskModal').classList.contains('show'),
          widths: after.every((n) => n.getBoundingClientRect().width > 0),
        };
      });
      check(`${sc.key}: 工作区待办新增一条，原有行保留、新行出现`,
        !tasks.empty && tasks.after === tasks.before + 1 && tasks.kept === tasks.before && tasks.modalClosed && tasks.widths && (sc.key === 'reduced' ? tasks.enters === 0 : tasks.enters >= 1), JSON.stringify(tasks));
      await p.evaluate(() => closeModal('customerEditModal'));
      await p.waitForTimeout(500);

      // ===== 效果 4：等待 =====
      const probeWait = async (routePath, routePattern, listId, text, name) => {
        const page = await ctx.newPage();
        page.on('pageerror', (e) => errors.push(`[${sc.key}:${name}] ${e.message}`));
        await page.route(routePattern, async (route) => { await sleep(1600); await route.continue(); });
        await page.goto(url + routePath, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(700);
        const w = await page.evaluate(({ listId, text }) => {
          const list = document.getElementById(listId);
          const wait = list.querySelector('.wait.wait-block');
          const skeleton = document.querySelectorAll('.inbox-skeleton, .inbox-skeleton-line, .dialogue-loading').length;
          if (!wait) return { wait: false, skeleton, html: list.innerHTML.slice(0, 100), page: typeof currentPage !== 'undefined' ? currentPage : null };
          const rect = wait.getBoundingClientRect();
          return {
            wait: true, text: (wait.querySelector('.wait-text') || {}).textContent,
            same: wait.outerHTML === createElementFromHtml(waitHtml(text, 'block')).outerHTML,
            visible: rect.width > 0 && rect.height > 0 && getComputedStyle(wait).opacity === '1',
            lines: Array.from(wait.querySelectorAll('.wait-paper .ln')).map((n) => getComputedStyle(n).animationName),
            skeleton, page: typeof currentPage !== 'undefined' ? currentPage : null,
          };
        }, { listId, text });
        await page.screenshot({ path: path.join(out, `${sc.key}-${name}.png`) }).catch(() => {});
        await page.close();
        return w;
      };
      const waitOk = (w, text, pageName) => w.wait && w.text === text && w.same && w.visible && w.skeleton === 0 && w.page === pageName
        && (reduced ? w.lines.every((n) => n === 'none') : w.lines.includes('waitL1'));
      const inboxWait = await probeWait('/inbox', '**/api/inbox', 'inboxList', '正在加载 Inbox', 'inbox-waiting');
      check(`${sc.key}: Inbox 加载中显示「笔在写」等待，没有骨架屏`, waitOk(inboxWait, '正在加载 Inbox', 'inbox'), JSON.stringify(inboxWait));
      const dialogueWait = await probeWait('/inbox?tab=dialogue', '**/api/inbox/threads*', 'dialogueList', '正在加载对话…', 'dialogue-waiting');
      check(`${sc.key}: 对话列表加载中显示「笔在写」等待`, waitOk(dialogueWait, '正在加载对话…', 'dialogue'), JSON.stringify(dialogueWait));

      // ===== 原有四个列表没有退步：今天待办、客户列表 =====
      // 前面在客户工作区新增下一步时，该客户原来的待办按既有业务规则被标成已完成；
      // 这里换另一个客户补一条今天到期的待办，列表里才有行可以检查。
      const otherCustomerId = await p.evaluate(async (id) => {
        const data = await fetch('/api/customers?limit=20').then((r) => r.json());
        const list = data.customers || data.items || data;
        const other = list.find((c) => Number(c.id) !== Number(id));
        if (!other) return 0;
        await fetch('/api/customers/' + other.id + '/tasks', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '动效验收：今天要联系（另一客户）', due_date: localDateString() }),
        });
        return Number(other.id);
      }, customerId);
      await p.evaluate(() => switchPage('dashboard'));
      await p.waitForTimeout(1500);
      const todayList = await p.evaluate(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const rem = document.getElementById('todayReminders');
        const before = Array.from(rem.querySelectorAll('.today-task-row'));
        const selected = before.find((n) => n.classList.contains('selected'));
        await loadDashboard(); await sleep(400);
        const after = Array.from(rem.querySelectorAll('.today-task-row'));
        return {
          before: before.length, after: after.length, kept: before.filter((n) => after.includes(n)).length,
          selectedKept: !!(selected && after.includes(selected) && selected.classList.contains('selected')),
          selectedCount: after.filter((n) => n.classList.contains('selected')).length,
        };
      });
      check(`${sc.key}: 今天待办刷新后行保留、选中态不变`, todayList.before >= 1 && todayList.after === todayList.before && todayList.kept === todayList.before && todayList.selectedKept && todayList.selectedCount === 1, JSON.stringify(todayList));
      await p.evaluate(() => switchPage('customers'));
      await p.waitForTimeout(1500);
      const ledger = await p.evaluate(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const before = Array.from(document.querySelectorAll('.ld-ent'));
        await loadCustomers(); await sleep(400);
        const after = Array.from(document.querySelectorAll('.ld-ent'));
        return {
          before: before.length, after: after.length,
          sameOrder: before.map((n) => n.dataset.id).join(',') === after.map((n) => n.dataset.id).join(','),
          widths: after.every((n) => n.getBoundingClientRect().width > 0),
        };
      });
      check(`${sc.key}: 客户列表刷新后行数、顺序、宽度不变`, ledger.before >= 1 && ledger.after === ledger.before && ledger.sameOrder && ledger.widths, JSON.stringify(ledger));

      // ===== 慢帧、横向滚动 =====
      const frames = await p.evaluate(() => ({ slow: window.__frames ? window.__frames.slow : [], diag: window.getMotionDiagnostics ? window.getMotionDiagnostics() : null }));
      const motionSlow = frames.slow.filter((s) => /^(tab|refresh|modal):/.test(s.mark));
      check(`${sc.key}: 切换分区、刷新列表、开关弹层时没有慢帧`, motionSlow.length === 0,
        `motion=${JSON.stringify(motionSlow)} other=${JSON.stringify(frames.slow.filter((s) => !/^(tab|refresh|modal):/.test(s.mark)))} pageTotal=${JSON.stringify(frames.diag)}`);
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(`${sc.key}: 无横向滚动`, overflow <= 1, overflow);
      await ctx.close();
    }

    // ---------- 窄屏标签栏横向滚动（280 宽：标签栏真的会被滚到） ----------
    {
      const ctx = await browser.newContext({ viewport: { width: 280, height: 653 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
      const p = await ctx.newPage();
      p.on('pageerror', (e) => errors.push(`[narrow280] ${e.message}`));
      await p.goto(url); await p.waitForTimeout(800);
      await login(p);
      const narrow = await p.evaluate(async (id) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        openEditModal(id); await sleep(2200);
        const nav = document.querySelector('#customerEditModal .cw-nav');
        const line = nav.querySelector('.cw-nav-indicator');
        const results = [];
        nav.scrollLeft = 0; await sleep(200);
        for (const tabId of ['editTabFiles', 'editTabTasks', 'editTabOutreach']) {
          nav.querySelector('[data-customer-tab="' + tabId + '"]').click();
          await sleep(550);
          const active = nav.querySelector('.cw-tab.active');
          const lr = line ? line.getBoundingClientRect() : null; const ar = active.getBoundingClientRect();
          results.push({ tabId, scrollLeft: Math.round(nav.scrollLeft), aligned: !!line && Math.abs(lr.left - ar.left) <= 1 && Math.abs(lr.right - ar.right) <= 1 && Math.abs(lr.bottom - ar.bottom) <= 1 });
        }
        const overflow = document.documentElement.scrollWidth - window.innerWidth;
        return { scrollable: nav.scrollWidth > nav.clientWidth + 1, maxScroll: Math.round(nav.scrollWidth - nav.clientWidth), results, overflow };
      }, customerId);
      check('narrow280: 标签栏横向滚动后指示器仍对齐', narrow.scrollable && narrow.maxScroll > 0 && narrow.results.every((r) => r.aligned) && narrow.overflow <= 1, JSON.stringify(narrow));
      await ctx.close();
    }

    // ---------- 200% 缩放 ----------
    const zoomProbe = (p) => p.evaluate(async (id) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      openEditModal(id); await sleep(2200);
      const nav = document.querySelector('#customerEditModal .cw-nav');
      const line = nav.querySelector('.cw-nav-indicator');
      const results = [];
      for (const tabId of ['editTabBasic', 'editTabContacts', 'editTabFiles', 'editTabTasks', 'editTabOutreach']) {
        nav.querySelector('[data-customer-tab="' + tabId + '"]').click();
        await sleep(500);
        const active = nav.querySelector('.cw-tab.active');
        const lr = line ? line.getBoundingClientRect() : null; const ar = active.getBoundingClientRect();
        results.push({ tabId, active: active.dataset.customerTab === tabId, aligned: !!line && Math.abs(lr.left - ar.left) <= 1.5 && Math.abs(lr.right - ar.right) <= 1.5 && Math.abs(lr.bottom - ar.bottom) <= 1.5 });
      }
      closeModal('customerEditModal'); await sleep(400);
      return results;
    }, customerId);
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await ctx.newPage();
      p.on('pageerror', (e) => errors.push(`[zoom] ${e.message}`));
      await p.goto(url); await p.waitForTimeout(800);
      await login(p);
      await p.evaluate(() => { document.body.style.zoom = '2'; });
      const zoom = await zoomProbe(p);
      await p.evaluate(() => { document.body.style.zoom = ''; });
      check('zoom200: 页面整体缩放 200% 下分区可切换、指示器对齐', zoom.every((r) => r.active && r.aligned), JSON.stringify(zoom));
      await ctx.close();
    }
    {
      // 浏览器真实缩放 200% = 视口折半、像素密度加倍
      const ctx = await browser.newContext({ viewport: { width: 720, height: 450 }, deviceScaleFactor: 2 });
      const p = await ctx.newPage();
      p.on('pageerror', (e) => errors.push(`[zoom] ${e.message}`));
      await p.goto(url); await p.waitForTimeout(800);
      await login(p);
      const zoom = await zoomProbe(p);
      check('zoom200: 浏览器 200% 缩放（视口折半）下分区可切换、指示器对齐', zoom.every((r) => r.active && r.aligned), JSON.stringify(zoom));
      await ctx.close();
    }

    // ---------- 前后对比录屏（宽屏，同一页面、同一宽度） ----------
    const clipDir = path.join(out, 'clips'); fs.mkdirSync(clipDir, { recursive: true });
    const recordClip = async (name, fn) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: clipDir, size: { width: 1440, height: 900 } } });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(`[clip:${name}] ${e.message}`));
      await page.goto(url + '/'); await page.waitForTimeout(600);
      await login(page);
      await fn(page);
      const video = page.video();
      await ctx.close();
      if (!video) return;
      try { fs.copyFileSync(await video.path(), path.join(out, `clip-${name}.webm`)); } catch (e) { console.error('录屏保存失败：' + e.message); }
    };
    await recordClip('tabs', async (page) => {
      await page.evaluate((id) => openEditModal(id), customerId);
      await page.waitForTimeout(2200);
      for (const tabId of ['editTabBasic', 'editTabContacts', 'editTabFiles', 'editTabTasks']) {
        await page.click('#customerEditModal [data-customer-tab="' + tabId + '"]');
        await page.waitForTimeout(650);
      }
      for (const tabId of ['editTabOutreach', 'editTabBasic', 'editTabContacts', 'editTabFiles', 'editTabTasks']) {
        await page.click('#customerEditModal [data-customer-tab="' + tabId + '"]');
        await page.waitForTimeout(90);
      }
      await page.waitForTimeout(900);
      await page.evaluate(() => closeModal('customerEditModal'));
      await page.waitForTimeout(700);
    });
    await recordClip('refresh-inbox', async (page) => {
      await page.evaluate(() => switchPage('inbox'));
      await page.waitForTimeout(1200);
      await page.evaluate(() => loadInbox());
      await page.waitForSelector('#inboxList .inbox-question-row', { timeout: 15000 });
      await page.waitForTimeout(900);
      const rows = await page.evaluate(() => Array.from(document.querySelectorAll('#inboxTrack .inbox-question-row')).map((r) => r.dataset.motionKey));
      const stamp = todayText() + ' 09:00:00';
      await page.evaluate(REFRESH_PROBE, {
        containerSelector: '#inboxTrack', rowSelector: '.inbox-question-row', loader: 'inbox',
        add: { id: 'motion-new', kind: 'identity', headline: '动效验收新增问题', question: '动效验收新增问题', subject: { company: '动效验收新增主体' }, customer: {}, evidence_count: 0, primary_item_id: 900002, created_at: stamp, updated_at: stamp, options: [], evidence: [], completion_effects: [], will_not_do: [] },
        remove: rows[1], reorder: true,
      });
      await page.waitForTimeout(1500);
    });
    await recordClip('popover', async (page) => {
      await page.evaluate(() => { switchPage('customers'); window.scrollTo(0, 0); });
      await page.waitForTimeout(1500);
      await page.locator('button[aria-label="添加客户"]:visible').first().click();
      await page.waitForTimeout(1000);
      await page.click('#addCustomerModal .modal-close');
      await page.waitForTimeout(800);
      await page.evaluate(() => switchPage('dashboard'));
      await page.waitForTimeout(1500);
      await page.locator('button[aria-label="添加客户"]:visible').first().click();
      await page.waitForTimeout(1000);
      await page.click('#addCustomerModal .modal-close');
      await page.waitForTimeout(800);
    });
    try { fs.rmSync(clipDir, { recursive: true, force: true }); } catch (e) { /* 临时目录，删不掉不影响结论 */ }
  } catch (e) {
    console.error('基础设施故障：' + e.message);
    for (const page of browser.contexts().flatMap((c) => c.pages())) {
      const state = await page.evaluate(() => {
        const modal = document.getElementById('customerEditModal');
        const nav = modal && modal.querySelector('.cw-nav');
        const line = nav && nav.querySelector('.cw-nav-indicator');
        return {
          href: location.href,
          modal: modal && modal.className,
          navClass: nav && nav.className,
          line: line ? { width: line.getBoundingClientRect().width, left: line.getBoundingClientRect().left } : null,
          active: nav && nav.querySelector('.cw-tab.active') && nav.querySelector('.cw-tab.active').dataset.customerTab,
          login: !!document.querySelector('#loginOverlay') && getComputedStyle(document.querySelector('#loginOverlay')).display,
        };
      }).catch((err) => ({ unavailable: err.message }));
      console.error('页面状态：' + JSON.stringify(state));
    }
    if (errors.length) console.error('页面错误：' + errors.slice(0, 5).join(' | '));
    await browser.close();
    process.exit(21);
  }
  await browser.close();
  check('全程无页面错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  const failed = checks.filter((c) => !c.ok);
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ label, url, fixture: 'seeded via API', checks, errors, failed: failed.length }, null, 2));
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? '  [' + c.detail.slice(0, 200) + ']' : ''}`);
  console.log(failed.length ? `\n${failed.length} 项失败` : '\n全部通过');
  process.exit(failed.length ? 20 : 0);
})();
