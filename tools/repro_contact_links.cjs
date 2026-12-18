/*
 * Real-browser check: customer contact card channel links and one-click copy.
 *
 * Expects on the 联系人 tab of a customer:
 *  - phone with a single clean dialable number is a tel: link (same tab, no target);
 *    landline with (0), two numbers, extension, too short/long, leading-zero local
 *    numbers and numbers with words stay plain text;
 *  - LinkedIn that is an http/https link or a bare domain opens in a new tab with
 *    rel="noopener noreferrer"; javascript:/mailto:/plain text stay plain text;
 *  - WhatsApp stays a wa.me link in a new tab;
 *  - email keeps its mailto link;
 *  - email, phone and WhatsApp each have a short 「复制」 button that copies the raw
 *    value to the real clipboard and shows a 「已复制」 toast, without changing the
 *    primary link.
 *
 *   node tools/repro_contact_links.cjs --url http://127.0.0.1:18330 --label after --out docs/repro/contact-links/after
 * Exit: 0 pass, 20 defect, 21 infrastructure failure.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
function arg(name, def) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; }
const url = arg('--url', 'http://127.0.0.1:18330');
const label = arg('--label', 'run');
const out = arg('--out', '');
if (!out) { console.error('--out required'); process.exit(21); }
let chromium;
try { chromium = require(path.join(ROOT, 'browser-extension', 'node_modules', 'playwright')).chromium; } catch (e) { console.error('playwright missing'); process.exit(21); }

async function json(page, u, method, body) {
  return page.evaluate(async ({ u, method, body }) => {
    const r = await fetch(u, { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    let d = null; try { d = await r.json(); } catch (e) {}
    return { status: r.status, data: d };
  }, { u, method, body });
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const report = { label, url, checks: [], pageErrors: [], consoleErrors: [], screenshots: [] };
  const check = (id, expect, pass, detail) => report.checks.push({ id, expect, pass: !!pass, detail: detail == null ? '' : String(detail) });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => report.pageErrors.push(String(e.message).slice(0, 240)));
    page.on('console', (m) => { if (m.type() === 'error') report.consoleErrors.push(m.text().slice(0, 240)); });
    const shot = async (name, target) => { await page.waitForTimeout(300); await (target || page).screenshot({ path: path.join(out, name) }); report.screenshots.push(name); };

    await page.goto(`${url}/`, { waitUntil: 'load', timeout: 30000 });
    const login = await json(page, '/api/auth/login', 'POST', { user: 'hamid' });
    if (login.status !== 200) throw new Error('login ' + login.status);

    const tag = Date.now().toString(36);
    const phoneTail = String(Math.floor(Math.random() * 90) + 10);
    const phoneRaw = '+1 555 01' + phoneTail;
    const phoneHref = 'tel:+155501' + phoneTail;
    const waHref = 'https://wa.me/155501' + phoneTail;
    const contacts = [
      { name: '国际手机', email: `alice.${tag}@example.com`, phone: phoneRaw, whatsapp: phoneRaw, linkedin: 'https://www.linkedin.com/in/alice/' },
      { name: '括号短横线', phone: '(215) 672-52' + phoneTail },
      { name: '座机括号零', phone: '+44 (0)2476 6412' + phoneTail },
      { name: '两个号码', phone: '407982' + phoneTail + ' / 407491' + phoneTail },
      { name: '分机号', phone: '+1 555 0' + phoneTail + ' ext. 203' },
      { name: '裸域名领英', linkedin: 'linkedin.com/in/bob' },
      { name: '普通文字领英', linkedin: '找不到' },
      { name: '危险协议领英', linkedin: 'javascript:alert(1)' },
    ];
    const made = await json(page, '/api/customers', 'POST', { name: `Contact Links ${tag}`, company: `Contact Links ${tag}`, contacts });
    if (made.status !== 201) throw new Error('create customer ' + made.status + ' ' + JSON.stringify(made.data));
    const id = made.data.id;
    let saved = [];
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const listed = await json(page, `/api/customers/${id}/contacts`, 'GET');
      saved = (listed.data && (listed.data.contacts || listed.data)) || [];
      if (saved.length === contacts.length) break;
      await page.waitForTimeout(100);
    }
    if (saved.length !== contacts.length) throw new Error('seeded contacts ' + saved.length);

    await page.goto(`${url}/`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => typeof openEditModal === 'function', null, { timeout: 20000 });
    await page.waitForTimeout(1000);
    // Dismiss the what's-new notice if it is open so it does not cover the card.
    await page.evaluate(() => {
      const notice = document.getElementById('whatsNewModal');
      if (notice && notice.classList.contains('show')) { const close = notice.querySelector('.modal-close, [data-close]'); if (close) close.click(); }
    });
    await page.evaluate((cid) => openEditModal(cid), id);
    await page.waitForSelector('#customerEditModal.show', { timeout: 20000 });
    await page.click('#customerEditModal [data-customer-tab="editTabContacts"]');
    await page.waitForSelector('#contactsList .cw-prow', { timeout: 15000 });
    await page.waitForTimeout(500);

    const info = await page.evaluate(() => Array.from(document.querySelectorAll('#contactsList .cw-prow')).map((row) => {
      const a = (sel) => { const el = row.querySelector(sel); return el ? { href: el.getAttribute('href'), target: el.getAttribute('target'), rel: el.getAttribute('rel'), text: el.textContent } : null; };
      return {
        name: row.querySelector('b') ? row.querySelector('b').textContent : '',
        phone: a('a.cw-contact-phone'),
        whatsapp: a('a.cw-contact-whatsapp'),
        linkedin: a('a.cw-contact-linkedin'),
        mailto: a('.cw-pemail-line > a'),
        copy: Array.from(row.querySelectorAll('.cw-copy')).map((b) => ({ label: b.getAttribute('aria-label'), text: b.textContent.trim(), value: b.getAttribute('data-copy') })),
        channels: row.querySelector('.cw-sm2') ? row.querySelector('.cw-sm2').textContent : '',
        channelsAnchors: row.querySelectorAll('.cw-sm2 a').length,
      };
    }));
    const by = (name) => info.find((r) => r.name === name) || {};
    report.rows = info;
    await shot('01-contacts-card.png');

    // --- phone ---
    const intl = by('国际手机');
    check('phone-link-href', '国际手机号生成 tel: 链接并保留加号', intl.phone && intl.phone.href === phoneHref, JSON.stringify(intl.phone));
    check('phone-link-same-tab', 'tel 链接不带 target/rel，点一下走系统拨号', intl.phone && intl.phone.target === null && intl.phone.rel === null, JSON.stringify(intl.phone));
    check('phone-link-text', '电话链接显示原文', intl.phone && intl.phone.text === '电话 ' + phoneRaw, intl.phone && intl.phone.text);
    const paren = by('括号短横线');
    check('phone-parens', '括号和短横线清洗成纯数字 tel: 链接', paren.phone && paren.phone.href === 'tel:21567252' + phoneTail, JSON.stringify(paren.phone));
    for (const name of ['座机括号零', '两个号码', '分机号']) {
      const r = by(name);
      check('phone-plain-' + name, name + ' 保持纯文本', !r.phone && r.channels.includes('电话 ') && /复制/.test(r.channels), JSON.stringify({ phone: r.phone, channels: r.channels }));
    }

    // --- LinkedIn ---
    check('linkedin-href', 'LinkedIn 链接保留 https 地址', intl.linkedin && intl.linkedin.href === 'https://www.linkedin.com/in/alice/', JSON.stringify(intl.linkedin));
    check('linkedin-new-tab', 'LinkedIn 新标签打开并带 noopener noreferrer', intl.linkedin && intl.linkedin.target === '_blank' && intl.linkedin.rel === 'noopener noreferrer', JSON.stringify(intl.linkedin));
    const bare = by('裸域名领英');
    check('linkedin-bare-domain', '裸域名补 https:// 后成为链接', bare.linkedin && bare.linkedin.href === 'https://linkedin.com/in/bob' && bare.linkedin.target === '_blank', JSON.stringify(bare.linkedin));
    const plain = by('普通文字领英');
    check('linkedin-plain-text', '不是链接的文字保持纯文本', !plain.linkedin && plain.channels.includes('找不到'), JSON.stringify({ linkedin: plain.linkedin, channels: plain.channels }));
    const danger = by('危险协议领英');
    check('linkedin-dangerous-plain', 'javascript: 不生成链接', !danger.linkedin && danger.channels.includes('javascript:alert(1)'), JSON.stringify({ linkedin: danger.linkedin, channels: danger.channels }));

    // --- WhatsApp and email primary links unchanged ---
    check('whatsapp-stays-link', 'WhatsApp 仍是新标签 wa.me 链接', intl.whatsapp && intl.whatsapp.href === waHref && intl.whatsapp.target === '_blank' && intl.whatsapp.rel === 'noopener noreferrer', JSON.stringify(intl.whatsapp));
    check('email-stays-mailto', '邮箱主链接仍是 mailto', intl.mailto && intl.mailto.href === `mailto:alice.${tag}@example.com`, JSON.stringify(intl.mailto));
    check('copy-button-count', '邮箱、电话、WhatsApp 各有一个「复制」按钮', intl.copy.length === 3 && intl.copy.every((b) => b.text === '复制'), JSON.stringify(intl.copy));

    // --- copy: real clipboard + toast ---
    const clipboardText = () => page.evaluate(() => navigator.clipboard.readText());
    await page.evaluate(() => navigator.clipboard.writeText('__empty__'));
    const rowLocator = page.locator('#contactsList .cw-prow').filter({ hasText: '国际手机' });
    const clickCopy = async (labelText) => {
      const before = page.url();
      await rowLocator.locator(`.cw-copy[aria-label="复制${labelText}"]`).click();
      await page.waitForTimeout(250);
      await page.waitForFunction(() => {
        const t = document.querySelector('#toastContainer .toast');
        return t && t.textContent.indexOf('已复制') !== -1;
      }, null, { timeout: 3000 }).catch(() => {});
      const toast = await page.evaluate(() => {
        const t = document.querySelector('#toastContainer .toast');
        return t ? { text: t.textContent.trim(), cls: t.className } : null;
      });
      return { before, after: page.url(), toast };
    };
    const copyEmail = await clickCopy('邮箱');
    check('copy-email-clipboard', '点邮箱「复制」写入剪贴板', (await clipboardText()) === `alice.${tag}@example.com`, await clipboardText());
    check('copy-email-toast', '复制邮箱后 Toast 提示「已复制」', copyEmail.toast && copyEmail.toast.text === '已复制' && /success/.test(copyEmail.toast.cls), JSON.stringify(copyEmail.toast));
    check('copy-email-stays', '复制后页面没跳走，仍停在客户页', copyEmail.before === copyEmail.after, copyEmail.after);
    await shot('02-copy-email-toast.png');

    await page.evaluate(() => navigator.clipboard.writeText('__empty__'));
    const copyPhone = await clickCopy('电话');
    check('copy-phone-clipboard', '点电话「复制」写入剪贴板（原文）', (await clipboardText()) === phoneRaw, await clipboardText());
    check('copy-phone-toast', '复制电话后 Toast 提示「已复制」', copyPhone.toast && copyPhone.toast.text === '已复制', JSON.stringify(copyPhone.toast));

    await page.evaluate(() => navigator.clipboard.writeText('__empty__'));
    const copyWa = await clickCopy('WhatsApp');
    check('copy-whatsapp-clipboard', '点 WhatsApp「复制」写入剪贴板（原文）', (await clipboardText()) === phoneRaw, await clipboardText());
    check('copy-whatsapp-toast', '复制 WhatsApp 后 Toast 提示「已复制」', copyWa.toast && copyWa.toast.text === '已复制', JSON.stringify(copyWa.toast));
    await shot('03-copy-whatsapp-toast.png');

    // Primary WhatsApp link still opens the wa.me chat in a new tab (loopback only:
    // the wa.me request is fulfilled locally so the check never leaves the machine).
    await ctx.route('https://wa.me/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>wa</title>ok' }));
    const waPopup = await Promise.all([
      ctx.waitForEvent('page', { timeout: 5000 }).catch(() => null),
      rowLocator.locator('a.cw-contact-whatsapp').click().catch(() => null),
    ]).then(([p]) => p);
    if (waPopup) { await waPopup.waitForLoadState('domcontentloaded').catch(() => {}); await waPopup.waitForTimeout(300).catch(() => {}); }
    await page.waitForTimeout(500);
    const waOpened = waPopup ? (waPopup.url() || '') : '';
    check('whatsapp-primary-opens', '点 WhatsApp 主链接仍在新标签打开 wa.me 地址', waOpened.indexOf(waHref.replace('https://', '')) !== -1, waOpened || 'no popup');
    if (waPopup) await waPopup.close().catch(() => {});
    await page.bringToFront();

    // --- edit form unchanged ---
    await page.evaluate(() => startContactEdit(Number(document.querySelector('#contactsList .cw-prow').getAttribute('data-contact-id'))));
    await page.waitForSelector('#contactsList .contact-edit-form', { timeout: 5000 });
    const editForm = await page.evaluate(() => {
      const form = document.querySelector('#contactsList .contact-edit-form');
      return { inputs: form.querySelectorAll('input[data-contact-field]').length, copy: form.querySelectorAll('.cw-copy').length, links: form.querySelectorAll('a').length };
    });
    check('edit-form-unchanged', '编辑表单仍是输入框，没有复制按钮或链接', editForm.inputs === 6 && editForm.copy === 0 && editForm.links === 0, JSON.stringify(editForm));
    await page.evaluate(() => cancelContactEdit(Number(document.querySelector('#contactsList [data-contact-id]').getAttribute('data-contact-id'))));
    await page.waitForTimeout(300);

    // --- narrow width: no horizontal overflow of the card ---
    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForTimeout(400);
    const overflow = await page.evaluate(() => {
      const list = document.getElementById('contactsList');
      const modal = document.querySelector('#customerEditModal .modal') || document.getElementById('customerEditModal');
      return { listScroll: list ? list.scrollWidth - list.clientWidth : 0, docScroll: document.documentElement.scrollWidth - window.innerWidth, modal: modal ? modal.scrollWidth - modal.clientWidth : 0 };
    });
    check('mobile-no-overflow', '375px 宽下联系人卡片不横向溢出', overflow.listScroll <= 1 && overflow.docScroll <= 1, JSON.stringify(overflow));
    await shot('04-contacts-mobile-375.png');
    await page.setViewportSize({ width: 1440, height: 900 });

    check('no-page-errors', '页面没有脚本错误', report.pageErrors.length === 0, report.pageErrors.join(' | '));
  } catch (error) {
    report.error = String(error && error.stack || error).slice(0, 600);
    if (browser) await browser.close();
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    console.error(report.error);
    process.exit(21);
  }
  await browser.close();
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  for (const c of report.checks) console.log((c.pass ? 'PASS ' : 'FAIL ') + c.id + ' — ' + c.expect + (c.pass ? '' : '  [' + c.detail + ']'));
  process.exit(report.checks.every((c) => c.pass) ? 0 : 20);
})();
