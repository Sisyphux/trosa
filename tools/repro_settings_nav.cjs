/*
 * Real-browser reproduction for the settings page section navigation.
 *
 * Checks that every visible nav entry scrolls its section into view and stays
 * highlighted afterwards, that the highlight follows manual scrolling (and
 * never lands on a hidden nav entry for members), that the bottom sections can
 * each be highlighted at the bottom of the page, that a disabled optional
 * module drops its nav entry, and that reduced motion jumps without animation.
 *
 * Usage:
 *   node tools/repro_settings_nav.cjs --url http://127.0.0.1:18241 \
 *     --label after --out docs/repro/settings-nav/after
 *
 * Exit codes: 0 all checks pass, 20 a check fails (defect present),
 * 21 infrastructure failure.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;
const NAV_KEYS = ['personal', 'whats-new', 'ai', 'team', 'gmail', 'excel', 'server', 'health', 'system'];

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18191', label: 'run', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--url') { options.url = value; i += 1; }
    else if (key === '--label') { options.label = value; i += 1; }
    else if (key === '--out') { options.out = value; i += 1; }
    else throw new Error(`unknown argument: ${key}`);
  }
  if (!options.out) throw new Error('--out <directory> is required');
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

async function signIn(page, url, user) {
  await page.goto(url, { waitUntil: 'networkidle' });
  const status = await page.evaluate(async (name) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: name }),
    });
    return res.status;
  }, user);
  if (status !== 200) throw new Error(`login failed for ${user}: ${status}`);
  await page.goto(url, { waitUntil: 'networkidle' });
  await dismissWhatsNew(page);
}

async function dismissWhatsNew(page) {
  for (let i = 0; i < 8; i += 1) {
    const open = await page.evaluate(() => {
      const modal = document.getElementById('whatsNewModal');
      return !!modal && modal.classList.contains('show');
    });
    if (!open) return;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }
}

async function openSettings(page) {
  await page.evaluate(() => switchPage('settings'));
  await page.waitForSelector('#page-settings.active', { timeout: 10000 });
  await page.waitForTimeout(900);
  await dismissWhatsNew(page);
}

async function navState(page) {
  return page.evaluate(() => {
    const active = document.querySelector('#page-settings .settings-nav-item.is-active');
    return {
      scrollY: Math.round(window.scrollY),
      active: active ? active.dataset.settingsTarget : null,
      activeHidden: active ? !!active.hidden || getComputedStyle(active).display === 'none' : null,
      maxScroll: Math.round(document.documentElement.scrollHeight - window.innerHeight),
    };
  });
}

async function sectionState(page, key) {
  return page.evaluate((target) => {
    const section = document.querySelector(`#page-settings [data-settings-section="${target}"]`);
    const button = document.querySelector(`#page-settings .settings-nav-item[data-settings-target="${target}"]`);
    const rect = section ? section.getBoundingClientRect() : null;
    const active = document.querySelector('#page-settings .settings-nav-item.is-active');
    const shown = !!rect && getComputedStyle(section).display !== 'none';
    return {
      key: target,
      shown,
      buttonHidden: !button || button.hidden || getComputedStyle(button).display === 'none',
      top: rect ? Math.round(rect.top) : null,
      visibleArea: rect ? Math.round(Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0)) : 0,
      scrollY: Math.round(window.scrollY),
      active: active ? active.dataset.settingsTarget : null,
      activeHidden: active ? !!active.hidden : null,
    };
  }, key);
}

async function clickNav(page, key) {
  return page.evaluate((target) => {
    const button = document.querySelector(`#page-settings .settings-nav-item[data-settings-target="${target}"]`);
    if (!button || button.hidden) return false;
    button.click();
    return true;
  }, key);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, options.out);
  fs.mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  const report = {
    label: options.label,
    url: options.url,
    generatedAt: new Date().toISOString(),
    checks: [],
    measurements: {},
    screenshots: [],
    pageErrors: [],
    consoleErrors: [],
  };
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail: String(detail == null ? '' : detail) });
  };
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const page = await context.newPage();
    page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
    page.on('console', (message) => {
      if (message.type() === 'error') report.consoleErrors.push(message.text().slice(0, 240));
    });
    const shot = async (name) => {
      await page.mouse.move(1, 1).catch(() => {});
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(outDir, name) });
      report.screenshots.push(name);
    };

    // ---- Admin: all nine entries exist and each click parks its section ----
    await signIn(page, options.url, 'hamid');
    await openSettings(page);
    const navList = await page.evaluate(() => Array.from(document.querySelectorAll('#page-settings .settings-nav-item')).map((button) => ({
      key: button.dataset.settingsTarget,
      hidden: !!button.hidden || getComputedStyle(button).display === 'none',
    })));
    check('nine-nav-entries', '管理员看到 9 个导航入口且都有对应分区',
      navList.length === NAV_KEYS.length && NAV_KEYS.every((key) => navList.some((item) => item.key === key && !item.hidden)),
      JSON.stringify(navList));

    const clickResults = [];
    for (const key of NAV_KEYS) {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await page.waitForTimeout(200);
      await clickNav(page, key);
      await page.waitForTimeout(1600);
      clickResults.push(await sectionState(page, key));
    }
    report.measurements.clicks = clickResults;
    check('click-parks-section-and-highlights', '逐个点击 9 个入口：都滚到对应分区且高亮对应项',
      clickResults.every((item) => item.visibleArea > 20 && item.active === item.key && !item.activeHidden),
      JSON.stringify(clickResults.map((item) => ({ key: item.key, top: item.top, area: item.visibleArea, active: item.active }))));
    await clickNav(page, 'ai');
    await page.waitForTimeout(1600);
    await shot('01-desktop-ai.png');

    // ---- Manual scroll: highlight follows the section at the reading line ----
    const scrollSteps = [];
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.waitForTimeout(300);
    scrollSteps.push({ label: 'top', ...(await navState(page)) });
    const marks = await page.evaluate(() => {
      const sections = Array.from(document.querySelectorAll('#page-settings [data-settings-section]'))
        .filter((section) => getComputedStyle(section).display !== 'none');
      return sections.map((section) => {
        const rect = section.getBoundingClientRect();
        return { key: section.dataset.settingsSection, docTop: Math.round(rect.top + window.scrollY) };
      });
    });
    for (const key of ['ai', 'team', 'gmail', 'excel']) {
      const mark = marks.find((item) => item.key === key);
      await page.evaluate((top) => window.scrollTo({ top: top - 120, behavior: 'instant' }), mark.docTop);
      await page.waitForTimeout(250);
      scrollSteps.push({ label: `scroll:${key}`, ...(await navState(page)) });
    }
    await page.evaluate(() => window.scrollTo({ top: 99999, behavior: 'instant' }));
    await page.waitForTimeout(300);
    scrollSteps.push({ label: 'scroll:bottom', ...(await navState(page)) });
    report.measurements.scrollSteps = scrollSteps;
    const scrollExpect = { top: 'whats-new', 'scroll:ai': 'ai', 'scroll:team': 'team', 'scroll:gmail': 'gmail', 'scroll:excel': 'excel' };
    check('scroll-highlight-follows', '手动滚动时高亮跟随所在分区，不靠点击',
      scrollSteps.filter((step) => scrollExpect[step.label]).every((step) => step.active === scrollExpect[step.label] && !step.activeHidden),
      JSON.stringify(scrollSteps));

    // ---- Bottom sections: each click keeps its own highlight at the bottom ----
    // The last three cards all stop at the bottom of the page, so a minute
    // wheel wobble that cannot move the page must not hand the highlight to
    // the last entry (the old latch expired and the bottom rule picked 系统信息).
    const bottomResults = [];
    for (const key of ['server', 'health', 'system']) {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await page.waitForTimeout(200);
      await clickNav(page, key);
      await page.waitForTimeout(1600);
      const state = await sectionState(page, key);
      const atBottom = state.scrollY === (await navState(page)).maxScroll;
      await page.mouse.move(700, 500);
      await page.mouse.wheel(0, 10);
      await page.waitForTimeout(400);
      // Dispatching a scroll event (same as a scrollbar nudge that changes no
      // pixels) exposes whether the highlight is computed or only latched.
      await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
      await page.waitForTimeout(250);
      const after = await navState(page);
      bottomResults.push({ key, atBottom, ...state, afterWheelActive: after.active });
    }
    report.measurements.bottom = bottomResults;
    check('bottom-sections-keep-highlight', '页面已到底时点服务器 / 系统健康 / 系统信息，高亮分别停在被点项',
      bottomResults.every((item) => item.atBottom && item.visibleArea > 20 && item.active === item.key && item.afterWheelActive === item.key),
      JSON.stringify(bottomResults.map((item) => ({ key: item.key, y: item.scrollY, top: item.top, active: item.active, afterWheel: item.afterWheelActive }))));
    await clickNav(page, 'health');
    await page.waitForTimeout(1600);
    await shot('02-desktop-bottom-health.png');

    // ---- Module switched off: the excel nav entry disappears with its card ----
    const toggleState = await page.evaluate(async () => {
      const checkbox = document.querySelector('[data-setting-module="excel_import"]');
      checkbox.checked = false;
      await savePersonalSettings();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const button = document.querySelector('#page-settings .settings-nav-item[data-settings-target="excel"]');
      const section = document.querySelector('#page-settings [data-settings-section="excel"]');
      return { buttonHidden: button.hidden || getComputedStyle(button).display === 'none', sectionHidden: getComputedStyle(section).display === 'none' };
    });
    report.measurements.toggle = toggleState;
    check('module-off-drops-nav-entry', '关闭「导入 Excel」模块后，导航里的「导入与恢复」和卡片一起隐藏',
      toggleState.buttonHidden && toggleState.sectionHidden, JSON.stringify(toggleState));
    await page.evaluate(async () => {
      const checkbox = document.querySelector('[data-setting-module="excel_import"]');
      checkbox.checked = true;
      await savePersonalSettings();
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    const restored = await page.evaluate(() => {
      const button = document.querySelector('#page-settings .settings-nav-item[data-settings-target="excel"]');
      return { buttonHidden: button.hidden || getComputedStyle(button).display === 'none' };
    });
    check('module-on-restores-nav-entry', '重新打开模块后「导入与恢复」入口恢复',
      !restored.buttonHidden, JSON.stringify(restored));

    // ---- Reduced motion: clicking jumps straight to the destination ----
    const reduced = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    try {
      const reducedPage = await reduced.newPage();
      await signIn(reducedPage, options.url, 'hamid');
      await openSettings(reducedPage);
      await clickNav(reducedPage, 'system');
      await reducedPage.waitForTimeout(60);
      const after = await navState(reducedPage);
      check('reduced-motion-jumps', '减少动效时点击直接跳到目标，不做平滑动画',
        after.active === 'system' && after.scrollY === after.maxScroll, JSON.stringify(after));
    } finally {
      await reduced.close();
    }
    await context.close();

    // ---- Member: hidden team section never owns the highlight ----
    const member = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    try {
      const memberPage = await member.newPage();
      memberPage.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
      memberPage.on('console', (message) => {
        if (message.type() === 'error') report.consoleErrors.push(message.text().slice(0, 240));
      });
      await signIn(memberPage, options.url, 'amy');
      await openSettings(memberPage);
      const memberNav = await memberPage.evaluate(() => {
        const team = document.querySelector('#page-settings .settings-nav-item[data-settings-target="team"]');
        return { teamHidden: !team || team.hidden || getComputedStyle(team).display === 'none' };
      });
      const start = await navState(memberPage);
      await clickNav(memberPage, 'personal');
      await memberPage.waitForTimeout(1600);
      const afterClick = await navState(memberPage);
      await memberPage.mouse.move(700, 500);
      await memberPage.mouse.wheel(0, -120);
      await memberPage.waitForTimeout(400);
      const afterWheel = await navState(memberPage);
      await clickNav(memberPage, 'gmail');
      await memberPage.waitForTimeout(1600);
      await memberPage.mouse.wheel(0, -120);
      await memberPage.waitForTimeout(400);
      const afterGmailWheel = await navState(memberPage);
      report.measurements.member = { memberNav, start, afterClick, afterWheel, afterGmailWheel };
      check('member-no-hidden-highlight', '普通成员不显示「团队成员」入口，高亮始终落在可见入口上',
        memberNav.teamHidden
        && start.activeHidden === false
        && afterClick.active === 'personal' && !afterClick.activeHidden
        && !afterWheel.activeHidden && afterWheel.active !== 'team'
        && !afterGmailWheel.activeHidden && afterGmailWheel.active !== 'team',
        JSON.stringify({ memberNav, start, afterClick, afterWheel, afterGmailWheel }));
      await shotMember(memberPage, outDir, report);
      await member.close();
    } catch (error) {
      await member.close();
      throw error;
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ECONNREFUSED|net::ERR_|ERR_CONNECTION/.test(message)) {
      console.error(`基础设施失败：${message}`);
      process.exit(EXIT_INFRA);
    }
    check('scenario-completed', '场景能完整走完', false, message.slice(0, 300));
  } finally {
    if (browser) await browser.close();
  }
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  for (const item of report.checks) {
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.id}  ${item.detail}`);
  }
  if (report.pageErrors.length || report.consoleErrors.length) {
    console.log('pageErrors:', report.pageErrors.join(' | '));
    console.log('consoleErrors:', report.consoleErrors.join(' | '));
  }
  const failed = report.checks.filter((item) => !item.pass);
  process.exit(failed.length || report.pageErrors.length || report.consoleErrors.length ? EXIT_DEFECT : EXIT_PASS);
}

async function shotMember(page, outDir, report) {
  await page.mouse.move(1, 1).catch(() => {});
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(outDir, '03-member-personal.png') });
  report.screenshots.push('03-member-personal.png');
}

main();
