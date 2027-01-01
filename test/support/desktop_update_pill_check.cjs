/*
 * 浏览器里的桌面端更新提示检查（Chromium，不跑 Electron）。
 *
 * 两件事：
 *   1. 网页端仍然保留「有新版本」轻提示（刷新页面）；
 *   2. 桌面外壳里（window.trosaDesktop.isDesktop）网页版本检查不再弹出提示，
 *      取而代之的是底部「新版 X 已就绪 / 重启更新 / 退出时更新」一条。
 *
 * 用法：
 *   node test/support/desktop_update_pill_check.cjs --url http://127.0.0.1:18190
 * 退出码：0 通过，20 有不符预期项，21 基础设施问题。
 */
'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18190' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--url') { options.url = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument: ${key}`);
  }
  return options;
}

function loadPlaywright() {
  try {
    return require(path.join(ROOT, 'browser-extension', 'node_modules', 'playwright'));
  } catch (error) {
    console.error('Playwright 未安装：请在 browser-extension 执行 npm ci');
    process.exit(EXIT_INFRA);
  }
}

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(400);
}

async function signIn(page, baseUrl) {
  await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!document.querySelector('#page-dashboard.active, #page-overview.active')
    || (() => {
      const overlay = document.getElementById('loginOverlay');
      return !!overlay && getComputedStyle(overlay).display !== 'none';
    })(), null, { timeout: 20000 });
  if (await page.evaluate(() => !!document.querySelector('#page-dashboard.active'))) return;
  // 桌面外壳里没有账号选择页：直接走登录接口拿会话，再进今天页。
  const isDesktop = await page.evaluate(() => !!window.trosaDesktop?.isDesktop);
  if (isDesktop) {
    const result = await page.evaluate(async () => {
      const usersResp = await fetch('/api/auth/users');
      const usersData = await usersResp.json();
      const hamid = (usersData.users || []).find((u) => u.id === 'hamid') || (usersData.users || [])[0];
      if (!hamid) return { ok: false, detail: '账号列表为空' };
      const login = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: hamid.id, pin: '', password: '' }),
      });
      return { ok: login.ok, detail: login.status };
    });
    if (!result.ok) throw new Error(`桌面模式登录失败：${result.detail}`);
    await page.goto(`${baseUrl}/today`, { waitUntil: 'load' });
    await page.waitForSelector('#page-dashboard.active', { state: 'visible', timeout: 15000 });
    await settle(page);
    return;
  }
  if (await page.evaluate(() => !!document.querySelector('#page-overview.active'))) {
    await page.click('#roomBrand');
    await page.waitForFunction(() => {
      const index = document.getElementById('roomIndex');
      return !!index && !index.hidden;
    }, null, { timeout: 8000 });
    await page.click('#roomIndex #accountButton');
  }
  await page.waitForSelector('#loginUsers [data-user-id="hamid"]', { state: 'visible', timeout: 8000 });
  await page.click('#loginUsers [data-user-id="hamid"]');
  await page.waitForFunction(() => getComputedStyle(document.getElementById('loginOverlay')).display === 'none'
    && !!document.querySelector('#page-dashboard.active'), null, { timeout: 10000 });
  await settle(page);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const playwright = loadPlaywright();
  const browser = await playwright.chromium.launch();
  const checks = [];
  const check = (id, title, pass, detail) => checks.push({ id, title, pass: !!pass, detail });
  try {
    // ---- 1. 网页端：版本不一致仍然弹出「有新版本」 ----
    const webContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const web = await webContext.newPage();
    await signIn(web, options.url);
    await web.route('**/api/version', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ version: 'repro-other-build' }),
    }));
    await web.evaluate(async () => {
      window._lastVersionCheck = 0;
      await checkVersion();
    });
    const webNotice = await web.waitForFunction(() => {
      const notice = document.getElementById('versionNotice');
      return !!notice && Number(getComputedStyle(notice).opacity) > 0;
    }, null, { timeout: 5000 }).then(() => true, () => false);
    check('web-version-pill', '网页端发现新版本仍显示刷新提示', webNotice, webNotice ? '已显示' : '没有出现');
    await webContext.close();

    // ---- 2. 桌面外壳：网页提示不出现，桌面更新条出现并带按钮和版本号 ----
    const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await desktopContext.addInitScript(() => {
      window.trosaDesktop = {
        isDesktop: true,
        platform: 'darwin',
        version: async () => '1.1.3',
        installUpdate: async () => ({ ok: true }),
        checkForUpdates: async () => ({ ok: true, ready: true, version: '1.1.3' }),
        onCaptureSaved: () => {},
      };
    });
    const desk = await desktopContext.newPage();
    desk.on('pageerror', (error) => check('desktop-pageerror', '桌面外壳页面没有脚本错误', false, String(error.message).slice(0, 200)));
    await signIn(desk, options.url);
    await desk.evaluate(async () => {
      window._lastVersionCheck = 0;
      await checkVersion();
    });
    await desk.waitForTimeout(600);
    const desktopNotice = await desk.evaluate(() => !!document.getElementById('versionNotice'));
    check('desktop-no-page-pill', '桌面外壳里不再出现网页的「有新版本」提示', !desktopNotice,
      desktopNotice ? '仍然出现了' : '没有出现');

    await desk.evaluate(() => window.showDesktopUpdateBar('1.1.3'));
    const bar = await desk.waitForFunction(() => {
      const node = document.getElementById('desktopUpdateBar');
      return !!node && Number(getComputedStyle(node).opacity) > 0;
    }, null, { timeout: 4000 }).then(() => true, () => false);
    check('desktop-update-bar', '下载好之后出现底部更新条', bar, bar ? '已显示' : '没有出现');
    if (bar) {
      const copy = await desk.$eval('#desktopUpdateBar .update-bar-copy', (node) => node.textContent.trim());
      check('desktop-update-copy', '文案带版本号并说明重启后回到这一页',
        copy.includes('1.1.3') && copy.includes('回到这一页'), copy);
      const buttons = await desk.$$eval('#desktopUpdateBar button', (nodes) => nodes.map((node) => node.textContent.trim()));
      check('desktop-update-actions', '提供「重启更新」和「退出时更新」两个选择',
        buttons.includes('重启更新') && buttons.includes('退出时更新'), buttons.join(' / '));
      await desk.click('#desktopUpdateBar .update-bar-later');
      const dismissed = await desk.waitForFunction(() => {
        const node = document.getElementById('desktopUpdateBar');
        return !node || Number(getComputedStyle(node).opacity) === 0;
      }, null, { timeout: 3000 }).then(() => true, () => false);
      check('desktop-update-later', '「退出时更新」收起更新条', dismissed, dismissed ? '已收起' : '仍然显示');
    }
    await desktopContext.close();
  } finally {
    await browser.close();
  }

  for (const item of checks) {
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.id}  —  ${item.title}\n        ${item.detail}`);
  }
  const failed = checks.filter((item) => !item.pass).length;
  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  process.exit(failed ? EXIT_DEFECT : EXIT_PASS);
}

main().catch((error) => {
  console.error(String(error && error.stack ? error.stack : error));
  process.exit(EXIT_INFRA);
});
