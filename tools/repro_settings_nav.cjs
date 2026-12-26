// Settings panels: one visible section per choice, on desktop and mobile.
/*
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
const NAV_KEYS = ['personal', 'whats-new', 'memories', 'ai', 'team', 'gmail', 'excel', 'server', 'health', 'system'];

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

    await signIn(page, options.url, 'hamid');
    await openSettings(page);
    const visible = () => page.locator('[data-settings-section]:visible').evaluateAll(
      panels => panels.map(panel => panel.dataset.settingsSection).join(','));
    await shot('desktop.png');
    check('initial', '默认只显示个人偏好', await visible() === 'personal', await visible());
    const draft = page.locator('#preferencePrioritySilentDays');
    await draft.fill('53');
    for (const key of NAV_KEYS) {
      const entry = page.locator('[data-settings-target="' + key + '"]');
      await entry.click({timeout: 2500});
      check(key, '选中分区与内容一致', await visible() === key && await entry.getAttribute('aria-current') === 'true', await visible());
    }
    await page.click('[data-settings-target="personal"]');
    check('draft', '切换分区保留输入', await draft.inputValue() === '53', await draft.inputValue());
    await draft.fill('45');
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

    await page.setViewportSize({width: 390, height: 844});
    await page.locator('.toast:visible').first().waitFor({state: 'hidden', timeout: 8000});
    await shot('mobile.png');
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const save = page.locator('#settings-section-personal .btn-primary');
    const box = await save.boundingBox();
    check('mobile-save', '滚到底部仍可保存', box && box.y >= 44 && box.y < 760, box?.y);
    await page.evaluate(() => window.scrollTo(0, 0));
    const picker = page.locator('#settingsPicker');
    if (await picker.isVisible()) {
      for (const key of NAV_KEYS) {
        await picker.selectOption(key);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check('mobile-' + key, '手机分区无横向溢出', await visible() === key && overflow <= 0, overflow);
      }
    } else check('mobile-picker', '手机分区选择', false);
    await picker.selectOption('memories');
    await page.click('#memoryNewButton');
    const editor = page.locator('#memoryForm');
    check('memory-edit', '编辑时隐藏浏览列表和筛选', await editor.isVisible()
      && !await page.isVisible('#memoryList') && !await page.isVisible('.memory-filters')
      && !await page.isVisible('#memoryNewButton'));
    await page.fill('#memoryTitle', '临时草稿');
    await picker.selectOption('ai');
    await page.selectOption('#aiConfigBackend', 'auto');
    check('auto-provider', '自动模式隐藏不可编辑的配置', !await page.isVisible('#aiConfigApiKey')
      && !await page.isVisible('#aiConfigBaseUrl') && !await page.isVisible('#aiConfigModel'));
    await page.selectOption('#aiConfigBackend', 'openai');
    check('manual-provider', '手动模式显示连接字段', await page.isVisible('#aiConfigApiKey')
      && await page.isVisible('#aiConfigBaseUrl') && await page.isVisible('#aiConfigModel'));
    await picker.selectOption('memories');
    check('memory-draft', '切回来保留草稿', await page.inputValue('#memoryTitle') === '临时草稿');
    await page.click('.memory-editor-head button');
    check('memory-cancel', '取消后恢复列表', await page.isVisible('#memoryList') && !await editor.isVisible());
    await picker.selectOption('health');
    await page.getByRole('button', {name: '开始检测'}).click();
    await page.waitForSelector('.health-item');
    check('health', '检测结果只有一个复查入口', await page.getByRole('button', {name: '重新检测'}).count() === 1);
    await picker.selectOption('system');
    await page.click('#systemInfo summary');
    check('system-path', '展开数据库路径后不溢出', await page.locator('#systemInfo').evaluate(el => el.scrollWidth <= el.clientWidth));
    await picker.selectOption('personal');
    const original = await draft.inputValue();
    await draft.fill('52');
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/preferences') && r.request().method() === 'PUT'), save.click()]);
    await page.reload({waitUntil: 'networkidle'});
    await openSettings(page);
    check('saved', '刷新后保留提醒设置', await draft.inputValue() === '52', await draft.inputValue());
    await draft.fill(original);
    await page.evaluate(() => savePersonalSettings());
    const member = await browser.newPage({reducedMotion: 'reduce'});
    await signIn(member, options.url, 'amy');
    await openSettings(member);
    check('member', '普通成员没有团队入口', await member.locator('[data-settings-target="team"]:visible, #settingsPicker option[value="team"]').count() === 0);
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

main();
