#!/usr/bin/env node
/*
 * 每个页面进来都要在首屏看到内容（不要下拉才见）。
 *
 *   node tools/repro_page_first_screen.cjs --url http://127.0.0.1:18194 --label after --out docs/repro/page-first-screen/after
 *
 * 服务用 tools/repro_dev_server.py 启动（CRM_SEED_DEMO_DATA=1）。
 * 检查：切到每一页后 scrollY 为 0，页头（标题所在区块）落在顶栏下方、首屏以内；
 * 页节必须还在 #roomMain 里（不在就是被多余结束标签甩出去了）。
 * 退出码：0 全部通过；20 有检查失败；21 基础设施故障。
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(__dirname, '..', 'browser-extension', 'node_modules', 'playwright'));

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const url = opt('url'); const out = path.resolve(opt('out', 'repro-out'));
if (!url) { console.error('缺少 --url'); process.exit(21); }
fs.mkdirSync(out, { recursive: true });

const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGES = [
  { key: 'today', call: () => switchPage('dashboard'), section: 'page-dashboard', label: '今天' },
  { key: 'dialogue', call: () => switchPage('dialogue'), section: 'page-dialogue', label: 'Inbox 对话' },
  { key: 'inbox', call: () => switchPage('inbox'), section: 'page-inbox', label: 'Inbox 其他事项' },
  { key: 'customers', call: () => switchPage('customers'), section: 'page-customers', label: '客户' },
  { key: 'calendar', call: () => switchPage('calendar'), section: 'page-calendar', label: '跟进日历' },
  { key: 'history', call: () => switchPage('history'), section: 'page-history', label: '沟通记录' },
  { key: 'logs', call: () => switchPage('logs'), section: 'page-logs', label: '操作日志' },
  { key: 'settings', call: () => switchPage('settings'), section: 'page-settings', label: '设置' },
  { key: 'overview', call: () => switchPage('overview'), section: 'page-overview', label: '本周工作' },
];

async function login(p) {
  const signedIn = await p.evaluate(() => {
    try { return !!(typeof currentUser !== 'undefined' && currentUser && currentUser.id); } catch (e) { return false; }
  });
  if (signedIn) return;
  await p.evaluate(() => { try { showLogin(); } catch (e) { /* 已在登录页 */ } });
  await p.waitForTimeout(400);
  await p.locator('button:visible, [role=button]:visible', { hasText: 'Hamid' }).first().click({ timeout: 5000 });
  await p.waitForTimeout(1500);
}

async function main() {
  const browser = await chromium.launch();
  let exit = 20;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await login(page);

    // 页面骨架：每个页节都应该在 #roomMain 里面。
    const shell = await page.evaluate(() => {
      const main = document.getElementById('roomMain');
      const ids = Array.from(document.querySelectorAll('.page-section')).map((s) => s.id);
      const inside = ids.filter((id) => main && main.contains(document.getElementById(id)));
      return { ids, inside, bodyLevel: Array.from(document.body.children).filter((c) => c.classList.contains('page-section')).map((c) => c.id) };
    });
    check('所有页节都在 #roomMain 里', shell.ids.length > 0 && shell.inside.length === shell.ids.length,
      `共 ${shell.ids.length} 个，在 main 内 ${shell.inside.length} 个；跑到 body 下的：${shell.bodyLevel.join(',') || '无'}`);

    for (const spec of PAGES) {
      await page.evaluate((fn) => { eval(fn); }, `(${spec.call.toString()})()`);
      await page.waitForTimeout(900);
      const state = await page.evaluate((sectionId) => {
        const main = document.getElementById('roomMain');
        const section = document.getElementById(sectionId);
        const header = section && section.querySelector('.wk-head, .page-header, h2, h3');
        const bar = document.querySelector('.room-top');
        return {
          scrollY: window.scrollY,
          inMain: !!(main && section && main.contains(section)),
          active: document.querySelector('.page-section.active')?.id || '',
          headerTop: header ? Math.round(header.getBoundingClientRect().top) : null,
          barBottom: bar ? Math.round(bar.getBoundingClientRect().bottom) : 0,
          viewport: window.innerHeight,
        };
      }, spec.section);
      await page.screenshot({ path: path.join(out, `${spec.key}.png`) });
      check(`${spec.label} 进来就在首屏`, state.scrollY === 0 && state.headerTop !== null &&
        state.headerTop >= state.barBottom && state.headerTop < state.viewport * 0.35,
        `scrollY=${state.scrollY} 页头 top=${state.headerTop} 顶栏 bottom=${state.barBottom} 视口高=${state.viewport} active=${state.active}`);
      check(`${spec.label} 页节在 #roomMain 内`, state.inMain, state.inMain ? '' : '页节不在 #roomMain 里');
    }

    check('全程没有页面错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    await browser.close();
  }
  const failed = checks.filter((c) => !c.ok);
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ url, checks }, null, 2));
  console.log(`通过 ${checks.length - failed.length} / ${checks.length}`);
  for (const c of failed) console.error(`失败：${c.name} —— ${c.detail}`);
  exit = failed.length ? 20 : 0;
  process.exit(exit);
}

main().catch((error) => { console.error(error); process.exit(21); });
