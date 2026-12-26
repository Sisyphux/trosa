/*
 * Real-browser reproduction for the 2026-11-30 UI audit fixes.
 *
 * Covers: settings section navigation, accessible names in the record form,
 * tap-target sizes (desktop 36px / coarse pointer 44px), a single 保存设置,
 * Chinese date wording, 报过价 contrast, the mobile Inbox empty state, page
 * h1 anchors, the retired 等级 · 角色 row, and Inbox card titles.
 *
 * Usage:
 *   node tools/repro_ui_audit_fix.cjs --url http://127.0.0.1:18191 \
 *     --label after --out docs/repro/ui-audit-fix/after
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

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail || '' });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function settle(page, ms) {
  await page.waitForTimeout(ms || 700);
}

async function login(page, url, userId) {
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.getElementById('accountButton').click());
  await page.waitForTimeout(300);
  await page.click(`button[data-user-id=${userId || 'hamid'}]`);
  await page.waitForFunction(() => {
    const overlay = document.getElementById('loginOverlay');
    return !overlay || getComputedStyle(overlay).display === 'none' || !overlay.classList.contains('show');
  }, null, { timeout: 8000 }).catch(() => {});
  await settle(page, 900);
}

async function shot(page, out, name) {
  await page.mouse.move(1, 1).catch(() => {});
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(out, name) });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const out = path.resolve(options.out);
  fs.mkdirSync(out, { recursive: true });
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch();
  const pageErrors = [];
  const badResponses = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(String(error && error.message || error)));
    page.on('response', (response) => {
      if (response.status() >= 400) badResponses.push(`${response.status()} ${response.url()}`);
    });
    await login(page, options.url);

    // ---- 1. Settings section navigation -----------------------------------
    await page.evaluate(() => switchPage('settings'));
    await settle(page, 900);
    const sectionKeys = ['personal', 'whats-new', 'memories', 'ai', 'team', 'gmail', 'excel', 'server', 'health', 'system'];
    const navProbe = await page.evaluate((keys) => keys.map((key) => {
      const button = document.querySelector(`.settings-nav-item[data-settings-target="${key}"]`);
      const section = document.querySelector(`#page-settings [data-settings-section="${key}"]`);
      return {
        key,
        button: !!button && !button.hidden,
        section: !!section && button?.getAttribute('aria-controls') === section.id,
        id: section && section.id,
      };
    }), sectionKeys);
    record('settings: 10 个导航入口都有对应分区',
      navProbe.length === 10 && navProbe.every((item) => item.button && item.section),
      JSON.stringify(navProbe));

    const navClicks = [];
    for (const key of sectionKeys) {
      const clicked = await page.evaluate((target) => {
        const button = document.querySelector(`.settings-nav-item[data-settings-target="${target}"]`);
        if (!button || button.hidden) return { skipped: true };
        button.click();
        return { skipped: false };
      }, key);
      if (clicked.skipped) { navClicks.push({ key, skipped: true }); continue; }
      await settle(page, 700);
      navClicks.push(await page.evaluate((target) => {
        const section = document.querySelector(`#page-settings [data-settings-section="${target}"]`);
        const active = document.querySelector('.settings-nav-item.is-active');
        const rect = section && section.getBoundingClientRect();
        return {
          key: target,
          top: rect ? Math.round(rect.top) : null,
          visible: !!rect && rect.top < window.innerHeight && rect.bottom > 0,
          active: active ? active.dataset.settingsTarget : null,
        };
      }, key));
    }
    record('settings: 每个入口切换到对应分区且高亮一致',
      navClicks.filter((item) => !item.skipped).every((item) => item.visible && item.active === item.key),
      JSON.stringify(navClicks));
    await shot(page, out, '01-settings-1440.png');

    // ---- 2. Form accessible names -----------------------------------------
    await page.evaluate(() => openInboxReplyModal());
    await settle(page, 600);
    const names = await page.evaluate(() => ['inboxReplyImage', 'inboxReplyDirectionOverride', 'inboxReplyReport'].map((id) => {
      const el = document.getElementById(id);
      const label = el ? el.getAttribute('aria-label') : null;
      const labels = el && el.labels ? Array.from(el.labels).map((node) => node.textContent.trim()).join(' ') : '';
      return { id, label, labels, name: label || labels };
    }));
    record('表单: 上传 / 沟通方向 / 加入周报 有可访问名称',
      names.every((item) => item.name && item.name.trim().length > 0),
      JSON.stringify(names));
    await shot(page, out, '02-record-dialog-1440.png');

    // ---- 3. Chinese date wording ------------------------------------------
    const dateText = await page.evaluate(() => {
      const input = document.getElementById('inboxReplyDate');
      const next = document.getElementById('inboxReplyNextDate');
      return {
        value: input && input.value,
        shown: input && input._zhDateText ? input._zhDateText.textContent : '',
        nextShown: next && next._zhDateText ? next._zhDateText.textContent : '',
      };
    });
    record('日期: 沟通日期显示中文年月日，不再是 11/30/2026',
      /^\d{4}年\d{1,2}月\d{1,2}日$/.test(dateText.shown) && !/mm\/dd\/yyyy|\d{2}\/\d{2}\/\d{4}/.test(dateText.shown),
      JSON.stringify(dateText));
    record('日期: 空日期显示“选择日期”，不再显示 mm/dd/yyyy',
      dateText.nextShown === '选择日期', JSON.stringify(dateText));
    await page.evaluate(() => closeModal('inboxReplyModal', true));
    await settle(page, 400);

    // ---- 4. One solid 保存设置 --------------------------------------------
    const saveButtons = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#page-settings button')).filter((button) => button.textContent.trim() === '保存设置').length);
    record('设置: 只剩一个“保存设置”', saveButtons === 1, `count=${saveButtons}`);

    // ---- 5. Tap targets (desktop) -----------------------------------------
    await page.evaluate(() => switchPage('customers'));
    await settle(page, 1400);
    const targets = await page.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { w: Math.round(rect.width), h: Math.round(rect.height) };
      };
      return {
        archive: box(document.querySelector('.ld-ent.is-cur .ld-quiet') || document.querySelector('.ld-quiet')),
      };
    });
    await shot(page, out, '10-customers-1440.png');
    await page.evaluate(() => switchPage('dashboard'));
    await settle(page, 900);
    targets.record = await page.evaluate(() => {
      const el = document.querySelector('.schedule-detail-item .text-action') || Array.from(document.querySelectorAll('.text-action')).find((node) => node.textContent.trim() === '记录');
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { w: Math.round(rect.width), h: Math.round(rect.height) };
    });
    await page.evaluate(() => openEditModal(1));
    await settle(page, 1200);
    targets.cwIcon = await page.evaluate(() => {
      const el = document.querySelector('#customerEditModal .cw-tools .cw-link-ic');
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { w: Math.round(rect.width), h: Math.round(rect.height) };
    });
    const desktopTargetsOk = ['archive', 'record', 'cwIcon'].every((key) => targets[key] && targets[key].w >= 36 && targets[key].h >= 36);
    record('点击目标: 桌面 ≥36px（归档 / 记录 / 工作区图标）', desktopTargetsOk, JSON.stringify(targets));

    // ---- 6. 报过价 contrast ------------------------------------------------
    const contrast = await page.evaluate(() => {
      // The quoted badge is only produced by the retired pool table now, so
      // measure the real stylesheet on a temporary span with the same classes.
      const badge = document.createElement('span');
      badge.className = 'badge badge-status-quoted';
      badge.textContent = '报过价';
      badge.style.position = 'absolute';
      badge.style.left = '-9999px';
      document.body.appendChild(badge);
      const style = getComputedStyle(badge);
      const result = (() => {
        const parse = (value) => {
          const match = value.match(/\d+(\.\d+)?/g);
          if (!match) return null;
          return match.slice(0, 3).map(Number);
        };
        const lum = (rgb) => {
          const parts = rgb.map((v) => {
            const c = v / 255;
            return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2];
        };
        const fg = parse(style.color);
        const bg = parse(style.backgroundColor);
        if (!fg || !bg) return { found: true, ratio: null };
        const l1 = lum(fg), l2 = lum(bg);
        return { found: true, ratio: Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100, color: style.color, background: style.backgroundColor };
      })();
      badge.remove();
      return result;
    });
    record('对比度: 报过价 ≥4.5:1', contrast.found && contrast.ratio >= 4.5, JSON.stringify(contrast));
    await shot(page, out, '03-customer-workspace-1440.png');

    // ---- 7. Retired 等级 · 角色 row --------------------------------------
    await page.evaluate(() => switchCustomerSection('editTabBasic'));
    await settle(page, 700);
    const profileRows = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#cwProfileView dt')).map((node) => node.textContent.trim()));
    record('客户资料: 不再显示“等级 · 角色”', !profileRows.some((text) => /等级/.test(text)), JSON.stringify(profileRows));
    await shot(page, out, '04-customer-profile-1440.png');
    await page.evaluate(() => closeModal('customerEditModal', true));
    await settle(page, 400);

    // ---- 8. Page h1 anchors ------------------------------------------------
    const headings = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.page-section h1')).map((node) => node.textContent.trim()));
    record('标题层级: 每个页面有当前页 h1，两个 Inbox 有区分',
      headings.includes('今天') && headings.includes('客户') && headings.includes('设置') &&
      headings.includes('Inbox 对话') && headings.includes('Inbox 其他事项'),
      JSON.stringify(headings));

    // ---- 9. Inbox other cards ---------------------------------------------
    await page.evaluate(() => switchPage('inbox'));
    await settle(page, 1300);
    const cards = await page.evaluate(() => Array.from(document.querySelectorAll('.inbox-question-row')).map((row) => ({
      title: row.querySelector('strong') ? row.querySelector('strong').textContent.trim() : '',
      tags: row.querySelector('.inbox-question-tags') ? row.querySelector('.inbox-question-tags').innerText.replace(/\s+/g, ' ') : '',
    })));
    record('Inbox 其他事项: 标题是客户名 + 待判断事项，不重复队列标签',
      cards.length > 0 && cards.every((card) => / · /.test(card.title) && !/^Inbox/.test(card.title) && !/其他待处理/.test(card.title) && !/\d+$/.test(card.title)),
      JSON.stringify(cards));
    const hints = await page.evaluate(() => {
      const foot = document.querySelector('.inbox-foot');
      const strip = document.querySelector('.inbox-strip');
      return {
        footShown: !!foot && getComputedStyle(foot).display !== 'none',
        stripHint: strip ? strip.getAttribute('title') : '',
      };
    });
    record('Inbox 其他事项: 键位说明收进提示，不再占页面',
      !hints.footShown && /J K/.test(hints.stripHint || ''), JSON.stringify(hints));
    await shot(page, out, '05-inbox-other-1440.png');

    await page.evaluate(() => switchPage('dialogue'));
    await settle(page, 1000);
    await shot(page, out, '06-inbox-dialogue-1440.png');

    // ---- 10. Loading failure is not an empty state ------------------------
    await page.route('**/api/customers/ledger**', (route) => route.abort());
    await page.evaluate(() => switchPage('customers'));
    await settle(page, 2600);
    const failure = await page.evaluate(() => {
      const text = document.getElementById('page-customers') ? document.getElementById('page-customers').innerText : '';
      return { hasRetry: /重新加载|重试/.test(text), saysEmpty: /没有客户|暂无客户/.test(text) };
    });
    record('加载失败: 显示错误和重试，不伪装成没有客户', failure.hasRetry && !failure.saysEmpty, JSON.stringify(failure));
    await shot(page, out, '07-load-failure-1440.png');
    await page.unroute('**/api/customers/ledger**');

    // ---- 11. Mobile Inbox empty state -------------------------------------
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => switchPage('dialogue'));
    await settle(page, 1200);
    const mobileEmpty = await page.evaluate(() => {
      const empty = document.querySelector('#dialogueList .hand-empty');
      if (!empty) return { found: false };
      return {
        found: true,
        text: empty.innerText.replace(/\s+/g, ' ').trim(),
        art: !!empty.querySelector('svg.hi-illus'),
        action: !!empty.querySelector('button'),
      };
    });
    record('手机 Inbox 空状态: 插画 + 一句说明 + 一个下一步',
      mobileEmpty.found && mobileEmpty.art && mobileEmpty.action && mobileEmpty.text.length > 0,
      JSON.stringify(mobileEmpty));
    await shot(page, out, '08-inbox-empty-390.png');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => switchPage('dashboard'));
    await settle(page, 900);
    await shot(page, out, '09-today-1440.png');

    // ---- 12. Coarse pointer targets ---------------------------------------
    // A touchscreen laptop: coarse pointer, desktop layout, so both the row
    // actions and the workspace icon buttons are laid out.
    const touchContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true });
    const touchPage = await touchContext.newPage();
    touchPage.on('pageerror', (error) => pageErrors.push(String(error && error.message || error)));
    await login(touchPage, options.url);
    await touchPage.evaluate(() => switchPage('customers'));
    await settle(touchPage, 1400);
    const coarse = await touchPage.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { w: Math.round(rect.width), h: Math.round(rect.height) };
      };
      return {
        pointer: matchMedia('(pointer: coarse)').matches,
        archive: box(document.querySelector('.ld-ent.is-cur .ld-quiet') || document.querySelector('.ld-quiet')),
      };
    });
    await touchPage.evaluate(() => openEditModal(1));
    await settle(touchPage, 1200);
    coarse.cwIcon = await touchPage.evaluate(() => {
      const el = document.querySelector('#customerEditModal .cw-tools .cw-link-ic');
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { w: Math.round(rect.width), h: Math.round(rect.height) };
    });
    record('点击目标: 粗指针 ≥44px（归档 / 工作区图标）',
      coarse.pointer && coarse.archive && coarse.archive.w >= 44 && coarse.archive.h >= 44 &&
      (!coarse.cwIcon || (coarse.cwIcon.w >= 44 && coarse.cwIcon.h >= 44)),
      JSON.stringify(coarse));

    // ---- mobile page survey (same states as the desktop shots) ------------
    await touchPage.evaluate(() => closeModal('customerEditModal', true));
    await settle(touchPage, 500);
    await touchPage.setViewportSize({ width: 390, height: 844 });
    await touchPage.evaluate(() => switchPage('dashboard'));
    await settle(touchPage, 900);
    await shot(touchPage, out, '11-today-390.png');
    await touchPage.evaluate(() => switchPage('inbox'));
    await settle(touchPage, 1300);
    await shot(touchPage, out, '12-inbox-other-390.png');
    await touchPage.evaluate(() => switchPage('dialogue'));
    await settle(touchPage, 900);
    await shot(touchPage, out, '13-inbox-dialogue-390.png');
    await touchPage.evaluate(() => switchPage('customers'));
    await settle(touchPage, 1400);
    await shot(touchPage, out, '14-customers-390.png');
    await touchPage.evaluate(() => switchPage('settings'));
    await settle(touchPage, 900);
    await shot(touchPage, out, '15-settings-390.png');
    await touchPage.evaluate(() => openInboxReplyModal());
    await settle(touchPage, 700);
    await shot(touchPage, out, '16-record-dialog-390.png');
    await touchPage.evaluate(() => closeModal('inboxReplyModal', true));
    await touchPage.route('**/api/customers/ledger**', (route) => route.abort());
    await touchPage.evaluate(() => switchPage('customers'));
    await settle(touchPage, 2600);
    await shot(touchPage, out, '17-load-failure-390.png');
    await touchPage.unroute('**/api/customers/ledger**');
    await touchContext.close();

    // ---- page hygiene ------------------------------------------------------
    record('页面: 无 console error / pageerror', pageErrors.length === 0, pageErrors.slice(0, 5).join(' | '));
    const unexpected = badResponses.filter((entry) => !/\/api\/customers\/ledger/.test(entry));
    record('页面: 无 4xx/5xx（故意中断的客户列表除外）', unexpected.length === 0, unexpected.slice(0, 5).join(' | '));

    // ---- horizontal overflow at both widths -------------------------------
    const overflowDesktop = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
    await page.setViewportSize({ width: 390, height: 844 });
    await settle(page, 500);
    const overflowMobile = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
    record('布局: 1440 与 390 宽度均无横向溢出', overflowDesktop && overflowMobile,
      `desktop=${overflowDesktop} mobile=${overflowMobile}`);

    const report = { label: options.label, url: options.url, ranAt: new Date().toISOString(), results };
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    const failed = results.filter((item) => !item.pass);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    process.exitCode = failed.length ? EXIT_DEFECT : EXIT_PASS;
  } catch (error) {
    console.error('reproduction failed:', error);
    try { fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ label: options.label, error: String(error), results }, null, 2)); } catch (ignored) {}
    process.exitCode = EXIT_INFRA;
  } finally {
    await browser.close();
  }
}

main();
