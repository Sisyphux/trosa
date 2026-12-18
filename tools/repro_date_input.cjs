/*
 * Real-browser reproduction: date inputs show English `11/30/2026` /
 * `mm/dd/yyyy` once focused, because the native <input type=date> takes over
 * the text in a browser whose UI language is English (记录沟通 / 添加客户弹层).
 *
 * Runs in the Playwright Chromium pinned by browser-extension/package-lock.json,
 * with locale en-US so the native control renders mm/dd/yyyy exactly as the
 * colleagues' browsers do. It opens the record dialog from a customer
 * workspace and the add-customer dialog, checks what is on screen before and
 * after focus, edits dates with the keyboard, and saves both modals, then reads
 * the stored values back from the API.
 *
 * Usage (see docs/REAL_BROWSER_REPRO.md):
 *   node tools/repro_date_input.cjs --url http://127.0.0.1:18232 --label before --out docs/repro/date-input/before
 *
 * Exit codes: 0 all checks pass, 20 at least one check fails (the defect is
 * present), 21 infrastructure failure (server unreachable, browser missing).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18190', label: 'run', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--url') { options.url = value; i += 1; }
    else if (key === '--label') { options.label = value; i += 1; }
    else if (key === '--out') { options.out = value; i += 1; }
    else throw new Error(`unknown argument: ${key}`);
  }
  if (!options.out) throw new Error('--out <directory> is required (evidence is saved there)');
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

async function settle(page, ms) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(ms || 500);
}

async function json(page, url, method, body) {
  return page.evaluate(async ({ url, method, body }) => {
    const res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data };
  }, { url, method, body });
}

// What a colleague sees in the date field: the Chinese overlay text, whether
// the overlay is actually painted, and whether the native control's own text
// is invisible (so mm/dd/yyyy can never show through).
const DATE_STATE_FN = (id) => {
  const input = document.getElementById(id);
  if (!input) return null;
  const wrap = input.closest('.zh-date');
  const text = wrap ? wrap.querySelector('.zh-date-text') : null;
  const segs = text ? Array.from(text.querySelectorAll('.zh-date-seg')) : [];
  const style = getComputedStyle(input);
  const textStyle = text ? getComputedStyle(text) : null;
  const rect = text ? text.getBoundingClientRect() : null;
  const alpha = (value) => {
    if (!value || value === 'transparent') return 0;
    const m = String(value).match(/rgba?\(([^)]+)\)/);
    if (!m) return 1;
    const parts = m[1].split(',').map((p) => p.trim());
    return parts.length > 3 ? Number(parts[3]) : 1;
  };
  return {
    value: input.value,
    focused: document.activeElement === input,
    overlayText: text ? text.textContent : '',
    overlayVisible: !!text && textStyle.display !== 'none' && textStyle.visibility !== 'hidden'
      && !!rect && rect.width > 0 && rect.height > 0 && alpha(textStyle.color) > 0,
    overlayDisplay: textStyle ? textStyle.display : '',
    segments: segs.map((seg) => ({ seg: seg.getAttribute('data-seg'), text: seg.textContent })),
    nativeTextInvisible: alpha(style.color) === 0 && alpha(style.webkitTextFillColor) === 0,
    nativeColor: style.color,
    nativeFill: style.webkitTextFillColor,
    wrapClass: wrap ? wrap.className : '',
  };
};

const CHINESE_DATE = /^\d{4}年\d{1,2}月\d{1,2}日$/;
const ENGLISH_DATE = /mm\/dd\/yyyy|\d{1,2}\/\d{1,2}\/\d{4}/i;

async function openCustomerRecordDialog(page, customerId) {
  await page.evaluate((id) => openEditModal(id), customerId);
  await page.waitForSelector('#customerEditModal.show', { timeout: 10000 });
  await settle(page, 700);
  const clicked = await page.evaluate(() => {
    const button = Array.from(document.querySelectorAll('#customerEditModal button'))
      .find((b) => b.textContent.trim() === '记录沟通' && b.getClientRects().length > 0);
    if (!button) return false;
    button.click();
    return true;
  });
  if (!clicked) throw new Error('客户工作区没有可见的「记录沟通」按钮');
  await page.waitForSelector('#inboxReplyModal.show', { timeout: 8000 });
  await settle(page, 500);
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 200)));
  // Install the date-field probe in the page so every check reads the same state.
  const installProbe = async () => {
    await page.evaluate((source) => { window.__dateState = eval('(' + source + ')'); }, DATE_STATE_FN.toString());
  };
  const dateState = (id) => page.evaluate((inputId) => window.__dateState(inputId), id);
  const shot = async (name) => {
    await settle(page, 400);
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };
  const check = (id, title, pass, detail) => report.checks.push({ id, title, pass: !!pass, detail: String(detail || '') });

  try {
    // 1. Sign in on the isolated dev server and seed one customer to record against.
    await page.goto(`${options.url}/`, { waitUntil: 'load' });
    await page.evaluate(() => document.getElementById('accountButton').click());
    await page.waitForTimeout(300);
    await page.click('button[data-user-id=hamid]');
    await page.waitForTimeout(1200);
    await page.evaluate(() => {
      const modal = document.querySelector('#whatsNewModal');
      if (modal && modal.classList.contains('show')) closeModal('whatsNewModal', true);
    });
    await installProbe();
    const company = `Repro Date Input ${Date.now()}`;
    const created = await json(page, '/api/customers', 'POST', { company, name: company, country: 'Spain' });
    if (created.status !== 201) throw new Error(`customer create failed: ${created.status} ${JSON.stringify(created.data)}`);
    const customerId = created.data.id;
    const today = await page.evaluate(() => localDateString());

    // 2. Record dialog: unread date shows Chinese before focus.
    await openCustomerRecordDialog(page, customerId);
    const initial = await dateState('inboxReplyDate');
    check('record-date-unfocused-chinese',
      '记录沟通：未聚焦时沟通日期显示中文年月日',
      /^\d{4}年\d{1,2}月\d{1,2}日$/.test(initial.overlayText) && initial.overlayVisible && !ENGLISH_DATE.test(initial.overlayText),
      JSON.stringify(initial));
    await shot('01-record-dialog-unfocused-1440.png');

    // 3. Focus the communication date: the Chinese text must stay, not native 12/18/2026.
    await page.click('#inboxReplyDate');
    await page.waitForTimeout(250);
    const focusedDate = await dateState('inboxReplyDate');
    check('record-date-focused-still-chinese',
      '记录沟通：点进沟通日期后仍显示中文年月日，不出现 12/18/2026 或 mm/dd/yyyy',
      focusedDate.focused && focusedDate.overlayVisible && CHINESE_DATE.test(focusedDate.overlayText)
        && !ENGLISH_DATE.test(focusedDate.overlayText) && focusedDate.nativeTextInvisible,
      JSON.stringify(focusedDate));
    await shot('02-record-dialog-focused-date-1440.png');

    // 4. Empty next-step date before and after focus: 选择日期 then 年/月/日, never mm/dd/yyyy.
    const nextInitial = await dateState('inboxReplyNextDate');
    check('record-next-date-empty-placeholder',
      '记录沟通：下一步日期为空时显示「选择日期」，不是 mm/dd/yyyy',
      nextInitial.overlayVisible && nextInitial.overlayText === '选择日期' && !ENGLISH_DATE.test(nextInitial.overlayText),
      JSON.stringify(nextInitial));
    await page.click('#inboxReplyNextDate');
    await page.waitForTimeout(250);
    const nextFocused = await dateState('inboxReplyNextDate');
    check('record-next-date-focused-chinese',
      '记录沟通：点进空的下一步日期后显示 年/月/日 占位，不出现 mm/dd/yyyy',
      nextFocused.focused && nextFocused.overlayVisible
        && nextFocused.overlayText === '年月日' && !ENGLISH_DATE.test(nextFocused.overlayText)
        && nextFocused.nativeTextInvisible,
      JSON.stringify(nextFocused));
    await shot('03-record-dialog-focused-next-date-1440.png');

    // 5. Edit the communication date with the keyboard: 2026-11-30.
    await page.click('#inboxReplyContent');
    await page.click('#inboxReplyDate');
    await page.waitForTimeout(150);
    await page.keyboard.type('30');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.type('11');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.type('2026');
    await page.waitForTimeout(200);
    const typedDate = await dateState('inboxReplyDate');
    check('record-date-keyboard-edit',
      '记录沟通：键盘把沟通日期改成 2026-11-30，显示 2026年11月30日',
      typedDate.value === '2026-11-30' && typedDate.overlayVisible && typedDate.overlayText === '2026年11月30日',
      JSON.stringify(typedDate));

    // 6. Fill the record and next step; type the next-step date from an empty field (2026-12-25).
    await page.fill('#inboxReplyContent', '电话沟通，确认规格与交期。');
    await page.fill('#inboxReplyNextTask', '发送报价单并确认交期');
    await page.click('#inboxReplyNextDate');
    await page.waitForTimeout(150);
    await page.keyboard.type('20261225');
    await page.waitForTimeout(200);
    const typedNext = await dateState('inboxReplyNextDate');
    check('record-next-date-keyboard-edit',
      '记录沟通：键盘输入 20261225，显示 2026年12月25日',
      typedNext.value === '2026-12-25' && typedNext.overlayVisible && typedNext.overlayText === '2026年12月25日',
      JSON.stringify(typedNext));

    // 7. The date change reaches existing handlers: save button says it will arrange the next step.
    const saveLabel = (await page.textContent('#saveInboxReplyButton')).trim();
    check('record-next-date-notifies-form',
      '记录沟通：日期改动触发原有联动，保存按钮显示「保存并安排下一步」',
      saveLabel === '保存并安排下一步', `按钮：${saveLabel}`);

    // 8. Quick chip overwrites the value and the visible Chinese text together.
    await page.click('#communicationConfirmNext .task-date-choices button:nth-child(2)');
    await page.waitForTimeout(250);
    const chipState = await dateState('inboxReplyNextDate');
    const expectedChip = await page.evaluate(() => {
      const d = new Date();
      d.setDate(d.getDate() + 15);
      return localDateString(d);
    });
    check('record-chip-updates-chinese-text',
      '记录沟通：点「15 天」后日期值为 15 天后，显示对应中文日期',
      chipState.value === expectedChip && chipState.overlayVisible
        && chipState.overlayText === await page.evaluate((iso) => zhDateFieldText(iso), expectedChip),
      JSON.stringify(chipState));

    // 9. Arrow keys step the focused segment; here day 25 → 26 → 25.
    await page.click('#inboxReplyNextDate');
    await page.evaluate(() => {
      const input = document.getElementById('inboxReplyNextDate');
      input.value = '2026-12-25';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForTimeout(150);
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(100);
    const upState = await dateState('inboxReplyNextDate');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(100);
    const downState = await dateState('inboxReplyNextDate');
    check('record-arrows-step-day',
      '记录沟通：聚焦日期后 ↑↓ 按天加减（25 → 26 → 25），中文同步',
      upState.value === '2026-12-26' && upState.overlayText === '2026年12月26日'
        && downState.value === '2026-12-25' && downState.overlayText === '2026年12月25日',
      JSON.stringify({ up: upState, down: downState }));

    // 10. Native calendar indicator still opens the picker; picking a date keeps Chinese text.
    await page.click('#inboxReplyContent');
    const indicator = await page.evaluate(() => {
      const rect = document.getElementById('inboxReplyNextDate').getBoundingClientRect();
      return { x: rect.right - 12, y: rect.top + rect.height / 2 };
    });
    await page.mouse.click(indicator.x, indicator.y);
    await page.waitForTimeout(350);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(120);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    const picked = await dateState('inboxReplyNextDate');
    check('record-native-picker-keeps-chinese',
      '记录沟通：日历选择器选中的日期仍是中文显示（2026年12月26日）',
      picked.value === '2026-12-26' && picked.overlayVisible && picked.overlayText === '2026年12月26日',
      JSON.stringify(picked));
    await shot('04-record-dialog-filled-1440.png');

    // 11. Put the next-step date back to 2026-12-25 and save; values read back from the API.
    await page.evaluate(() => {
      const input = document.getElementById('inboxReplyNextDate');
      input.value = '2026-12-25';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForTimeout(150);
    await page.click('#saveInboxReplyButton');
    let saved = true;
    await page.waitForFunction(() => !document.querySelector('#inboxReplyModal.show'), null, { timeout: 8000 }).catch(() => { saved = false; });
    if (!saved) {
      const err = await page.evaluate(() => [
        document.getElementById('inboxReplyContentError'),
        document.getElementById('inboxReplyNextError'),
      ].map((el) => (el && !el.hidden ? el.textContent : '')).filter(Boolean).join(' / '));
      report.checks.push({ id: 'record-save-completes', title: '记录沟通：填好日期后能保存', pass: false, detail: `弹层未关闭；错误提示：${err}` });
      await page.evaluate(() => closeModal('inboxReplyModal', true));
    } else {
      await page.waitForTimeout(700);
    }
    const history = await json(page, `/api/customers/${customerId}/follow_history`, 'GET');
    const entries = Array.isArray(history.data) ? history.data : ((history.data && history.data.follow_history) || []);
    const entry = entries.find((e) => (e.content || e.activity_content || '').includes('确认规格与交期'));
    check('record-saved-follow-date',
      '记录沟通：保存后时间线的沟通日期是 2026-11-30',
      !!entry && String(entry.follow_date || '').slice(0, 10) === '2026-11-30',
      entry ? JSON.stringify({ follow_date: entry.follow_date, content: entry.content || entry.activity_content }) : '未找到刚保存的记录');
    const tasks = await json(page, `/api/customers/${customerId}/tasks`, 'GET');
    const openTasks = ((tasks.data && tasks.data.tasks) || []).filter((t) => !t.is_done);
    const nextTask = openTasks.find((t) => (t.title || t.content) === '发送报价单并确认交期');
    check('record-saved-next-follow-up',
      '记录沟通：保存后下一步待办日期是 2026-12-25',
      !!nextTask && String(nextTask.remind_date || '').slice(0, 10) === '2026-12-25',
      nextTask ? JSON.stringify({ title: nextTask.title || nextTask.content, remind_date: nextTask.remind_date }) : `未找到；未完成待办：${openTasks.map((t) => t.title || t.content).join('、') || '无'}`);
    await shot('05-after-record-save-1440.png');
    await page.evaluate(() => closeModal('customerEditModal', true));
    await settle(page, 400);

    // 12. Add-customer dialog: open through the toolbar button, expand 更多公司资料.
    await page.click('button[aria-label="添加客户"]:visible');
    await page.waitForSelector('#addCustomerModal.show', { timeout: 8000 });
    await settle(page, 400);
    await page.fill('#addExistName', `Repro Add Date ${Date.now()}`);
    await page.click('#addCustomerModal .add-more-toggle');
    await waitForVisible(page, '#addExistNextFollow');
    await page.evaluate(() => { const body = document.querySelector('#addCustomerModal .modal-body'); body.scrollTop = body.scrollHeight; });
    await page.waitForTimeout(250);
    await page.click('#addExistNextFollow');
    await page.waitForTimeout(250);
    const addFocused = await dateState('addExistNextFollow');
    check('add-customer-date-focused-chinese',
      '添加客户：点进「下次跟进」后显示 年/月/日 占位，不出现 mm/dd/yyyy',
      addFocused.focused && addFocused.overlayVisible && addFocused.overlayText === '年月日'
        && !ENGLISH_DATE.test(addFocused.overlayText) && addFocused.nativeTextInvisible,
      JSON.stringify(addFocused));
    await shot('06-add-customer-focused-date-1440.png');
    await page.keyboard.type('20270115');
    await page.waitForTimeout(200);
    const addTyped = await dateState('addExistNextFollow');
    check('add-customer-date-keyboard-edit',
      '添加客户：键盘输入 20270115 后显示 2027年1月15日',
      addTyped.value === '2027-01-15' && addTyped.overlayVisible && addTyped.overlayText === '2027年1月15日',
      JSON.stringify(addTyped));
    await shot('07-add-customer-filled-date-1440.png');
    const addName = await page.inputValue('#addExistName');
    let addSaved = true;
    await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll('#addCustomerModal .modal-footer button'))
        .find((b) => b.textContent.trim() === '仅保存');
      if (button) button.click();
    });
    await page.waitForFunction(() => !document.querySelector('#addCustomerModal.show'), null, { timeout: 8000 }).catch(() => { addSaved = false; });
    if (!addSaved) {
      report.checks.push({ id: 'add-customer-save-completes', title: '添加客户：填好下次跟进后能保存', pass: false, detail: '弹层未关闭' });
      await page.evaluate(() => closeModal('addCustomerModal', true));
    } else {
      await page.waitForTimeout(700);
    }
    const list = await json(page, '/api/customers?view=all&sort=updated_at&order=desc', 'GET');
    const added = ((list.data && list.data.customers) || []).find((c) => (c.company || c.name) === addName);
    check('add-customer-saved-next-follow-up',
      '添加客户：保存后客户的下次跟进是 2027-01-15',
      !!added && String(added.next_follow_up || '').slice(0, 10) === '2027-01-15',
      added ? JSON.stringify({ id: added.id, company: added.company || added.name, next_follow_up: added.next_follow_up }) : '未找到刚添加的客户');
    await shot('08-after-add-customer-save-1440.png');

    // 13. Narrow screen: the record dialog date still shows Chinese and does not overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(({ id, name }) => openCommunicationConfirm({
      source: 'manual', sourceLabel: '客户详情', customerId: id, customerName: name,
      direction: 'unknown', activityType: 'follow_up',
    }), { id: customerId, name: company });
    await page.waitForSelector('#inboxReplyModal.show', { timeout: 8000 });
    await settle(page, 500);
    await page.click('#inboxReplyDate');
    await page.waitForTimeout(250);
    const narrow = await page.evaluate(() => Object.assign(window.__dateState('inboxReplyDate'), {
      docWidth: document.documentElement.scrollWidth, viewport: window.innerWidth,
    }));
    check('record-date-mobile-chinese',
      '记录沟通（390px 窄屏）：聚焦日期仍显示中文，页面没有横向滚动',
      narrow.overlayVisible && CHINESE_DATE.test(narrow.overlayText) && narrow.nativeTextInvisible
        && narrow.docWidth <= narrow.viewport,
      JSON.stringify(narrow));
    await shot('09-record-dialog-mobile-390.png');
    await page.evaluate(() => closeModal('inboxReplyModal', true));

    check('no-page-errors', '整个流程没有脚本错误', report.pageErrors.length === 0, report.pageErrors.join(' | '));
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n')[0];
    if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_/.test(message)) throw Object.assign(new Error(message), { infra: true });
    report.checks.push({ id: 'scenario-completed', title: '场景能完整走完', pass: false, detail: message.slice(0, 300) });
    await shot('99-failure.png').catch(() => {});
  } finally {
    await context.close();
  }
}

async function waitForVisible(page, selector) {
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    return !!el && el.getClientRects().length > 0 && el.getBoundingClientRect().height > 0;
  }, selector, { timeout: 5000 });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, options.out);
  fs.mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  const report = {
    label: options.label, url: options.url, generatedAt: new Date().toISOString(),
    checks: [], screenshots: [], pageErrors: [],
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

  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const failed = report.checks.filter((c) => !c.pass);
  for (const c of report.checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.id}  —  ${c.title}\n        ${c.detail}`);
  }
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} 项通过；证据：${path.relative(ROOT, outDir) || outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main();
