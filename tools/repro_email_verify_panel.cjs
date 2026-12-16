#!/usr/bin/env node
'use strict';

/*
 * Real-browser acceptance for the email verification panel and contact summaries.
 * Uses real DNS lookups against an isolated local Trosa server. One cached SMTP
 * accepted row (verified@anthropic.com) may be seeded into the local scratch DB
 * by the caller to exercise the "确定可发" group when SMTP probes are disabled.
 *
 * Usage:
 *   node tools/repro_email_verify_panel.cjs --url http://127.0.0.1:18191 --label after --out docs/repro/email-verification/after
 *
 * Exit codes: 0 pass, 20 failed expectation, 21 infrastructure.
 */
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
    console.error('Playwright 未安装');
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

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    permissions: ['clipboard-read', 'clipboard-write'],
    acceptDownloads: true,
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
  page.on('console', (message) => {
    if (message.type() === 'error') report.consoleErrors.push(message.text().slice(0, 240));
  });
  const shot = async (name, target) => {
    await settle(page);
    await (target || page).screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail: String(detail == null ? '' : detail) });
  };
  const clipboardText = () => page.evaluate(() => navigator.clipboard.readText());
  const tag = Date.now().toString(36);
  const aliceEmail = `alice.${tag}@anthropic.com`;
  const infoEmail = `info.${tag}@anthropic.com`;
  const verifiedEmail = 'verified@anthropic.com';

  try {
    await page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
    const login = await page.evaluate(async () => {
      const res = await fetch('/api/auth/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: 'hamid' }),
      });
      return res.status;
    });
    if (login !== 200) throw new Error(`login failed: ${login}`);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1200);

    const existing = await page.evaluate(async () => {
      const res = await fetch('/api/customers?search=Email%20Verify%20Demo&per_page=50', { credentials: 'same-origin' });
      const data = await res.json();
      return ((data && data.customers) || []).map((item) => item.id);
    });
    let customerId = existing[0] || null;
    if (!customerId) {
      const created = await page.evaluate(async ({ aliceEmail, infoEmail, verifiedEmail, tag }) => {
        const res = await fetch('/api/customers', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            company: `Email Verify Demo Co ${tag}`,
            name: 'Email Verify Demo',
            country: 'Germany',
            contacts: [
              { name: 'Alice Buyer', email: aliceEmail },
              { name: 'Info Desk', email: infoEmail },
              { name: 'Verified Contact', email: verifiedEmail },
            ],
          }),
        });
        return { status: res.status, body: await res.json() };
      }, { aliceEmail, infoEmail, verifiedEmail, tag });
      if (created.status !== 201 || !created.body.id) {
        throw new Error(`customer create failed: ${created.status} ${created.body.error || ''}`);
      }
      customerId = created.body.id;
    } else {
      const refreshed = await page.evaluate(async ({ customerId, aliceEmail, infoEmail }) => {
        const res = await fetch(`/api/customers/${customerId}/contacts`, { credentials: 'same-origin' });
        const data = await res.json();
        const contacts = (data && (data.contacts || data)) || [];
        const updates = [];
        for (const contact of contacts) {
          const name = String(contact.name || '');
          const nextEmail = name === 'Alice Buyer' ? aliceEmail : (name === 'Info Desk' ? infoEmail : '');
          if (nextEmail && String(contact.email || '').toLowerCase() !== nextEmail.toLowerCase()) {
            const put = await fetch(`/api/contacts/${contact.id}`, {
              method: 'PUT', credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email: nextEmail }),
            });
            updates.push({ id: contact.id, status: put.status });
          }
        }
        return updates;
      }, { customerId, aliceEmail, infoEmail });
      report.measurements.contact_email_updates = refreshed;
    }
    report.measurements.customer_id = customerId;
    await page.evaluate(async () => { switchPage('customers'); });
    await page.waitForSelector('#emailVerifyShelfButton', { state: 'visible', timeout: 15000 });
    const shelfEntryVisible = await page.locator('#emailVerifyShelfButton').isVisible();
    await page.click('#emailVerifyShelfButton');
    await page.waitForSelector('#emailVerifyModal.show', { timeout: 10000 });
    check('standalone-entry', '客户页命令架可直接打开邮箱核验面板，不用先打开或新建客户',
      shelfEntryVisible && await page.locator('#emailVerifyInput').isVisible(),
      await page.locator('#emailVerifyShelfButton').getAttribute('aria-label'));
    await page.click('#emailVerifyModal .modal-close');
    await page.waitForSelector('#emailVerifyModal:not(.show)', { timeout: 10000 });

    await page.evaluate(async (id) => { await openEditModal(id); }, customerId);
    await page.waitForSelector('#customerEditModal.show', { timeout: 20000 });
    await page.click('#customerEditModal [data-customer-tab="editTabContacts"]');
    await page.waitForSelector('#contactsList .cw-prow.has-email', { timeout: 15000 });
    await settle(page);
    const contactRows = await page.locator('#contactsList .cw-prow.has-email').count();
    check('toolbar-entry', '客户页工具栏有「邮箱核验」图标入口，不新增导航项',
      await page.locator('#cwExportTools #emailVerifyToolButton').isVisible(),
      await page.locator('#emailVerifyToolButton').getAttribute('aria-label'));
    check('contacts-listed', '客户详情联系人区显示邮箱', contactRows === 3, `${contactRows} 行`);
    const initialContactText = await page.locator('#contactsList').innerText();
    check('contact-unverified', '尚未核验的邮箱旁显示「未核验」，预置缓存过 SMTP 的邮箱显示「确定可发」',
      (initialContactText.match(/未核验/g) || []).length === 2 && initialContactText.includes('确定可发'),
      '2 行未核验，1 行确定可发');
    await shot('01-contacts-before.png');

    const firstRow = page.locator('#contactsList .cw-prow.has-email').filter({ hasText: aliceEmail });
    await firstRow.locator('.cw-ev-recheck').click();
    await page.waitForFunction((target) => {
      const row = Array.from(document.querySelectorAll('#contactsList .cw-prow.has-email'))
        .find((el) => el.textContent.includes(target));
      return row && row.querySelector('.cw-ev-tier') && !row.textContent.includes('未核验');
    }, aliceEmail, { timeout: 30000 });
    await settle(page);
    const checkedContactText = await firstRow.innerText();
    check('contact-shows-result', '核验后邮箱旁显示结论、白话理由、上次核验时间和「重新核验」',
      checkedContactText.includes('可能可发') &&
      checkedContactText.includes('域名可以收信，尚未确认这个邮箱是否存在') &&
      /上次核验时间/.test(await firstRow.locator('.cw-ev time').getAttribute('title') || '') &&
      checkedContactText.includes('重新核验'),
      checkedContactText.replace(/\s+/g, ' ').slice(0, 160));
    await shot('02-contacts-after-recheck.png');

    await page.click('#emailVerifyToolButton');
    await page.waitForSelector('#emailVerifyModal.show', { timeout: 10000 });
    await settle(page);
    const modalOpened = await page.evaluate(() => document.activeElement && document.activeElement.id);
    check('panel-opens', '点工具栏按钮打开核验面板，焦点落在输入框', modalOpened === 'emailVerifyInput', `active=${modalOpened}`);
    const deepDisabled = await page.locator('#emailVerifyDeepButton').isDisabled();
    const deepTitle = await page.locator('#emailVerifyDeepButton').getAttribute('title');
    check('deep-disabled-unconfigured', '未配置 SMTP 时「深度核验（SMTP）」按钮不可点并给出原因',
      deepDisabled && /尚未配置/.test(deepTitle || ''), `disabled=${deepDisabled}, title=${deepTitle}`);

    const pasted = [
      'someone@gmail.com',
      `${aliceEmail}, ${infoEmail}; someone@gmail.com`,
      verifiedEmail,
      'not-an-email',
      'abc@definitely-not-real-domain-xyz123.com',
      'test@example.com',
    ].join('\n');
    await page.fill('#emailVerifyInput', pasted);
    await shot('03-panel-input.png');
    await page.click('#emailVerifyRunButton');
    await page.waitForFunction(() => {
      const status = document.getElementById('emailVerifyStatus');
      return status && /已核验 7 个地址/.test(status.textContent || '');
    }, null, { timeout: 45000 });
    await settle(page);
    const rowCount = await page.locator('#emailVerifyResults .ev-row').count();
    check('dedup-and-count', '重复地址去重，7 个地址逐个出结果', rowCount === 7, `${rowCount} 行`);
    for (const [tier, label, count] of [['deliverable', '确定可发', 1], ['possible', '可能可发', 3], ['undeliverable', '不可发', 3]]) {
      const group = page.locator(`#emailVerifyResults .ev-group[data-tier="${tier}"]`);
      const groupCount = await group.locator('.ev-group-head .ev-group-count').innerText().catch(() => '');
      check(`group-${tier}`, `结果按「${label}」分组`, groupCount === String(count), `${label}: ${groupCount}`);
    }
    const rowParts = await page.locator('#emailVerifyResults .ev-row').evaluateAll((rows) => rows.map((row) => ({
      email: (row.querySelector('.ev-email') || {}).textContent || '',
      tier: (row.querySelector('.ev-tier') || {}).textContent || '',
      reason: (row.querySelector('.ev-reason') || {}).textContent || '',
    })));
    check('every-row-has-reason', '每行都有地址、结论和一句白话理由',
      rowParts.length === 7 && rowParts.every((row) => row.email && /(确定可发|可能可发|不确定|不可发)/.test(row.tier) && row.reason.length > 3),
      `${rowParts.length} 行`);
    const verifiedRow = page.locator('#emailVerifyResults .ev-row').filter({ hasText: verifiedEmail });
    const verifiedText = await verifiedRow.innerText();
    check('deliverable-row', '历史 SMTP 通过结果标为确定可发并注明 SMTP 已核验',
      verifiedText.includes('确定可发') && verifiedText.includes('服务器确认这个邮箱可以收信') && verifiedText.includes('SMTP 已核验'),
      verifiedText.replace(/\s+/g, ' ').slice(0, 140));
    const gmailRow = page.locator('#emailVerifyResults .ev-row').filter({ hasText: 'someone@gmail.com' });
    const gmailText = await gmailRow.innerText();
    check('possible-free-reason', '免费邮箱标为可能可发并说明原因',
      gmailText.includes('可能可发') && gmailText.includes('免费邮箱服务商，无法验证这个地址是否存在'),
      gmailText.replace(/\s+/g, ' ').slice(0, 140));
    const invalidRow = page.locator('#emailVerifyResults .ev-row').filter({ hasText: 'not-an-email' });
    const invalidText = await invalidRow.innerText();
    check('undeliverable-format', '格式错误标为不可发并说明原因',
      invalidText.includes('不可发') && invalidText.includes('邮箱格式不正确'),
      invalidText.replace(/\s+/g, ' ').slice(0, 120));
    const checkboxCount = await page.locator('#emailVerifyResults .ev-check').count();
    const checkedCount = await page.locator('#emailVerifyResults .ev-check:checked').count();
    check('sendable-checked-default', '只有可发送地址有勾选框，默认全选', checkboxCount === 4 && checkedCount === 4, `${checkedCount}/${checkboxCount}`);
    check('copy-primary-action', '主操作是复制可发送地址', await page.locator('#emailVerifyCopySendable').evaluate((el) => el.classList.contains('btn-primary') && el.textContent === '复制可发送地址（4）'),
      await page.locator('#emailVerifyCopySendable').innerText());
    await shot('04-panel-results.png');

    const gmailCheck = gmailRow.locator('.ev-check');
    await gmailCheck.click();
    await page.waitForFunction(() => document.getElementById('emailVerifyCopySendable').textContent === '复制可发送地址（3）', null, { timeout: 3000 });
    const possibleGroupCopy = await page.locator('#emailVerifyResults .ev-group[data-tier="possible"] .ev-group-copy').innerText();
    check('uncheck-one', '取消勾选个别地址后，复制数量和分组数量同步变化',
      possibleGroupCopy === '复制本组（2）', possibleGroupCopy);

    await page.locator('#emailVerifyResults .ev-row').filter({ hasText: aliceEmail }).locator('.ev-email').click();
    await page.waitForTimeout(300);
    check('single-row-copy', '点单行地址复制该邮箱', (await clipboardText()) === aliceEmail, await clipboardText());

    await page.click('#emailVerifyCopySendable');
    await page.waitForTimeout(300);
    const copiedSendable = await clipboardText();
    check('copy-sendable', '「复制可发送地址」只复制勾选的可发送地址，一行一个',
      copiedSendable === `${aliceEmail}\n${infoEmail}\n${verifiedEmail}`,
      JSON.stringify(copiedSendable));

    await page.locator('#emailVerifyResults .ev-group[data-tier="possible"] .ev-group-copy').click();
    await page.waitForTimeout(300);
    const copiedGroup = await clipboardText();
    check('copy-group', '每组有独立复制按钮，只复制本组勾选地址',
      copiedGroup === `${aliceEmail}\n${infoEmail}` && (await page.locator('#emailVerifyResults .ev-group[data-tier="undeliverable"] .ev-group-copy').isVisible()),
      JSON.stringify(copiedGroup));

    await gmailCheck.click();
    await page.waitForFunction(() => document.getElementById('emailVerifyCopySendable').textContent === '复制可发送地址（4）', null, { timeout: 3000 });

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 5000 }),
      page.click('#emailVerifyExportCsv'),
    ]);
    const downloadPath = await download.path();
    const csv = fs.readFileSync(downloadPath, 'utf8');
    check('csv-secondary', 'CSV 只作次要出口，内容包含全部核验行',
      download.suggestedFilename().endsWith('.csv') &&
      csv.includes('邮箱,结论,理由,核验时间') &&
      csv.split(/\r?\n/).filter(Boolean).length === 8,
      `${download.suggestedFilename()} ${csv.split(/\r?\n/).filter(Boolean).length} 行`);
    await shot('05-panel-after-copy.png');

    await page.fill('#emailVerifyInput', 'one@example.com');
    await page.waitForFunction(() => document.querySelectorAll('#emailVerifyResults .ev-row').length === 0, null, { timeout: 3000 });
    check('input-change-clears', '输入变化后旧结果清空，避免深度核验用错列表',
      await page.locator('#emailVerifySummary').evaluate((el) => el.hidden),
      '结果已清空');
    await page.click('#emailVerifyClearButton');
    await page.click('#emailVerifyModal .modal-close');
    await page.waitForFunction(() => !document.getElementById('emailVerifyModal').classList.contains('show'), null, { timeout: 5000 });

    await page.evaluate((id) => { closeModal('customerEditModal', true); }, customerId);
    await page.waitForTimeout(300);
    await page.evaluate(async (id) => { await openEditModal(id); }, customerId);
    await page.waitForSelector('#customerEditModal.show', { timeout: 20000 });
    await page.click('#customerEditModal [data-customer-tab="editTabContacts"]');
    await page.waitForSelector('#contactsList .cw-prow.has-email', { timeout: 15000 });
    await settle(page);
    const verifiedContact = page.locator('#contactsList .cw-prow.has-email').filter({ hasText: verifiedEmail });
    const verifiedContactText = await verifiedContact.innerText();
    check('contacts-read-saved-result', '重新打开客户后，面板核验结果出现在对应邮箱旁',
      verifiedContactText.includes('确定可发') && verifiedContactText.includes('服务器确认这个邮箱可以收信'),
      verifiedContactText.replace(/\s+/g, ' ').slice(0, 160));
    await shot('06-contacts-reopened.png');

    await page.setViewportSize({ width: 375, height: 812 });
    await page.click('#emailVerifyToolButton');
    await page.waitForSelector('#emailVerifyModal.show', { timeout: 10000 });
    await page.fill('#emailVerifyInput', 'someone@gmail.com\nnot-an-email');
    await page.click('#emailVerifyRunButton');
    await page.waitForFunction(() => /已核验 2 个地址/.test((document.getElementById('emailVerifyStatus') || {}).textContent || ''), null, { timeout: 30000 });
    await settle(page);
    await page.waitForTimeout(4200);
    const mobileLayout = await page.evaluate(() => {
      const modal = document.querySelector('#emailVerifyModal .modal');
      const rect = modal.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width), viewport: window.innerWidth,
      };
    });
    check('mobile-layout', '375px 宽时核验面板不溢出屏幕',
      !mobileLayout.overflow && mobileLayout.left >= 0 && mobileLayout.right <= mobileLayout.viewport,
      JSON.stringify(mobileLayout));
    await shot('07-panel-mobile-375.png');
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    check('scenario-completed', '场景能完整走完', false, message.slice(0, 300));
    await shot('99-failure.png').catch(() => {});
  } finally {
    await context.close();
  }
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
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    report.browser = `chromium ${browser.version()}`;
    await runScenario(browser, options, outDir, report);
  } catch (error) {
    if (error.infra) {
      console.error(`基础设施失败：${error.message}`);
      process.exit(EXIT_INFRA);
    }
    console.error(`场景异常：${error.message}`);
    process.exit(EXIT_INFRA);
  } finally {
    if (browser) await browser.close();
  }
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const failed = report.checks.filter((item) => !item.pass);
  for (const item of report.checks) {
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.id}  ${item.detail}`);
  }
  if (report.pageErrors.length || report.consoleErrors.length) {
    console.log('pageErrors:', report.pageErrors.join(' | '));
    console.log('consoleErrors:', report.consoleErrors.join(' | '));
  }
  process.exit(failed.length || report.pageErrors.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
