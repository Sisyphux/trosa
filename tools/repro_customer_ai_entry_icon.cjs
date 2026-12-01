#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction for the Customer detail AI-dialogue entry icon.
 *
 * The entry sits in the customer workspace toolbar next to the mail/export
 * icons. Before the fix it was a 1em CSS-mask `.ui-icon` inside a `.cw-tools`
 * bar that sets font-size .7em, so it rendered around 10px while the sibling
 * `svg.hi` icons render at 1.2rem (19.2px) with stroke-width 1.9. That is a
 * visibly smaller, thinner glyph in an otherwise uniform icon row.
 *
 * Usage:
 *   node tools/repro_customer_ai_entry_icon.cjs --url http://127.0.0.1:18193 --label before --out docs/repro/customer-ai-entry-icon/before
 *
 * Exit codes: 0 pass, 20 reproduced defect/failed expectation, 21 infrastructure.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18193', label: 'run', out: '' };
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

async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(350);
}

async function goToPage(page, name) {
  if (await page.evaluate(() => document.getElementById('roomIndex').hidden)) {
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
  }
  await page.click(`#roomIndex [data-nav-page="${name}"]`);
  await page.waitForFunction(
    (pageName) => {
      const el = document.getElementById(`page-${pageName}`);
      return el && !el.hidden && getComputedStyle(el).display !== 'none';
    },
    name,
    { timeout: 12000 },
  );
  await settle(page);
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
  const shot = async (name) => {
    await settle(page);
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail });
  };

  try {
    await page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
    await page.click('#accountButton');
    await page.waitForSelector('#loginUsers [data-user-id="hamid"]', { state: 'visible', timeout: 20000 });
    await page.click('#loginUsers [data-user-id="hamid"]');
    await page.waitForFunction(
      () => getComputedStyle(document.getElementById('loginOverlay')).display === 'none',
      null,
      { timeout: 15000 },
    );

    const company = `Entry Icon Repro ${Date.now()}`;
    const created = await page.evaluate(async (name) => {
      const response = await fetch('/api/customers', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, company: name, country: '美国', website: '' }),
      });
      return { status: response.status, body: await response.json() };
    }, company);
    check('fixture-customer-created', '创建真实测试客户', created.status === 200 || created.status === 201,
      `status=${created.status}`);
    if (!created.body.id) return;
    const customerId = created.body.id;
    report.customerId = customerId;

    await goToPage(page, 'customers');
    await page.fill('#ledgerSearch', company);
    await page.waitForSelector(`#ld-e-${customerId} [data-ld-open]`, { state: 'visible', timeout: 15000 });
    await page.click(`#ld-e-${customerId} [data-ld-open]`);
    await page.waitForSelector('#customerEditModal.show', { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('customerWorkspaceLoading').hidden, null, { timeout: 15000 });
    await page.waitForSelector('#customerAiInboxButton:not([hidden])', { state: 'visible', timeout: 15000 });
    await settle(page);

    const measured = await page.evaluate(() => {
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return {
          w: Number(r.width.toFixed(2)),
          h: Number(r.height.toFixed(2)),
          top: Number(r.top.toFixed(2)),
          left: Number(r.left.toFixed(2)),
          cy: Number((r.top + r.height / 2).toFixed(2)),
          cx: Number((r.left + r.width / 2).toFixed(2)),
        };
      };
      const styleOf = (el) => {
        const cs = getComputedStyle(el);
        return { color: cs.color, strokeWidth: cs.strokeWidth, fontSize: cs.fontSize };
      };
      const entryButton = document.getElementById('customerAiInboxButton');
      const entryIcon = entryButton.querySelector('svg, .ui-icon') || entryButton.firstElementChild;
      const mailIcon = document.querySelector('#cwExportTools [aria-label="导出邮箱"] .hi');
      const exportIcon = document.querySelector('#cwExportTools [aria-label="导出全部沟通"] .hi');
      return {
        entry: {
          tag: entryIcon ? entryIcon.tagName.toLowerCase() : null,
          className: entryIcon ? String(entryIcon.getAttribute('class') || '') : null,
          rect: entryIcon ? rect(entryIcon) : null,
          style: entryIcon ? styleOf(entryIcon) : null,
        },
        mail: { rect: rect(mailIcon), style: styleOf(mailIcon) },
        export: { rect: rect(exportIcon), style: styleOf(exportIcon) },
      };
    });
    report.measurements = measured;

    check('entry-icon-is-hand-svg',
      '入口图标和相邻图标同属手绘 SVG（svg.hi），线宽一致',
      measured.entry.tag === 'svg'
        && measured.entry.className.split(/\s+/).includes('hi')
        && Math.abs(parseFloat(measured.entry.style.strokeWidth) - parseFloat(measured.mail.style.strokeWidth)) <= 0.05,
      JSON.stringify({ entry: { tag: measured.entry.tag, className: measured.entry.className,
        strokeWidth: measured.entry.style.strokeWidth }, mailStrokeWidth: measured.mail.style.strokeWidth }));

    const sizeDelta = measured.entry.rect
      ? {
        w: Number(Math.abs(measured.entry.rect.w - measured.mail.rect.w).toFixed(2)),
        h: Number(Math.abs(measured.entry.rect.h - measured.mail.rect.h).toFixed(2)),
      }
      : null;
    check('entry-icon-size-matches',
      '入口图标的渲染尺寸和相邻图标一致（差 ≤ 0.5px）',
      !!sizeDelta && sizeDelta.w <= 0.5 && sizeDelta.h <= 0.5,
      JSON.stringify({ entry: measured.entry.rect, mail: measured.mail.rect, delta: sizeDelta }));

    const centerDelta = measured.entry.rect
      ? Number(Math.abs(measured.entry.rect.cy - measured.mail.rect.cy).toFixed(2))
      : null;
    check('entry-icon-vertically-aligned',
      '入口图标与相邻图标在同一条水平线上（中心差 ≤ 0.5px）',
      centerDelta !== null && centerDelta <= 0.5,
      JSON.stringify({ entryCenterY: measured.entry.rect && measured.entry.rect.cy,
        mailCenterY: measured.mail.rect.cy, delta: centerDelta }));

    check('entry-icon-same-color',
      '入口图标颜色和相邻图标一致',
      measured.entry.style.color === measured.mail.style.color,
      JSON.stringify({ entry: measured.entry.style.color, mail: measured.mail.style.color }));

    await page.locator('#customerEditModal .cw-top').screenshot({ path: path.join(outDir, '01-toolbar.png') });
    report.screenshots.push('01-toolbar.png');
    await shot('02-customer-detail.png');
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    report.checks.push({ id: 'scenario-completed', title: '真实页面能打开客户详情并看到入口', pass: false, detail: message.slice(0, 300) });
    await shot('99-failure.png').catch(() => {});
  } finally {
    await context.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, options.out);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  const report = {
    label: options.label,
    url: options.url,
    generatedAt: new Date().toISOString(),
    checks: [],
    screenshots: [],
    pageErrors: [],
  };
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    await runScenario(browser, options, outDir, report);
  } catch (error) {
    if (error.infra) {
      console.error(`基础设施失败：${error.message}（请确认服务在 ${options.url} 运行）`);
      process.exit(EXIT_INFRA);
    }
    console.error(`浏览器不可用或场景异常：${error.message}`);
    process.exit(EXIT_INFRA);
  } finally {
    if (browser) await browser.close();
  }

  const failed = report.checks.filter((check) => !check.pass);
  report.exitCode = failed.length ? EXIT_DEFECT : EXIT_PASS;
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  for (const check of report.checks) {
    console.log(`${check.pass ? 'PASS' : 'FAIL'} ${check.id}: ${check.title} — ${check.detail}`);
  }
  console.log(`evidence: ${outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(EXIT_INFRA);
});
