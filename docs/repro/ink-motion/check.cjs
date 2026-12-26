// Run against a fresh tools/repro_dev_server.py database only.
const { chromium } = require('../../../browser-extension/node_modules/playwright');
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1300, height: 820 } });
    const base = 'http://127.0.0.1:' + Number(process.argv[2] || 18196);
    const login = await page.request.post(base + '/api/auth/login', { data: { user: 'hamid', pin: '' } });
    if (!login.ok()) throw Error('local login failed');
    await page.goto(base);
    await page.waitForSelector('.today-clear');
    await page.evaluate(() => closeWhatsNewModal());
    const strokes = selector => page.locator(selector + ' .s').evaluateAll(nodes =>
      nodes.map(n => [getComputedStyle(n).animationName, getComputedStyle(n).animationDelay]));
    await page.locator('.command-icon:visible').first().hover();
    const search = await strokes('.command-icon:hover svg');
    const clear = await strokes('.today-clear svg');
    await page.locator('.today-schedule-day').nth(1).click();
    const date = await strokes('.today-schedule-day.selected svg');
    await page.evaluate(() => switchPage('customers'));
    await page.locator('#ledgerSearch').click();
    const ledger = await strokes('#ledgerSearchBox svg');
    await page.evaluate(() => switchPage('settings'));
    await page.locator('[data-settings-target=memories]').click();
    const settings = await strokes('.settings-nav-item.is-active svg');
    await page.waitForSelector('#page-settings .hand-empty:visible');
    const memory = await page.locator('[data-empty-kind=memory]:visible').count();
    const quill = () => page.locator('.writing-quill').evaluateAll(nodes =>
      nodes.map(n => getComputedStyle(n).animationName));
    const pen = await quill();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await strokes('.settings-nav-item.is-active svg');
    const still = await quill();
    console.log(JSON.stringify({search, clear, date, ledger, settings, memory, pen, reduced, still}));
    const draws = a => a.length && a.every(([name]) => name === 'hiDraw');
    if (![search, clear, date, ledger, settings].every(draws) || !memory ||
        pen[0] !== 'hiWriteLine' || still[0] !== 'none' ||
        search[0][1] === search[1][1] || reduced.some(([name]) => name !== 'none')) process.exitCode = 20;
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
