'use strict';
const { launchBrowser, newContext, signIn, openIndex } = require('./repro_shared.cjs');
async function main() {
  const [url, target, user] = process.argv.slice(2);
  const browser = await launchBrowser(false);
  try {
    const context = await newContext(browser, { locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    if (target === 'login') {
      await page.goto(url, { waitUntil: 'load' });
      await page.waitForSelector('#page-overview.active');
      await openIndex(page);
      await page.click('#accountButton');
      await page.waitForSelector('#loginOverlay', { state: 'visible' });
    } else {
      await signIn(page, url, user);
      const pages = { today: 'dashboard', inbox: 'inbox', customers: 'customers', settings: 'settings' };
      await page.evaluate(name => switchPage(name), pages[target]);
      await page.waitForSelector(`#page-${pages[target]}.active`);
    }
    console.log('关闭浏览器窗口即可结束。');
    if (browser.isConnected() && !page.isClosed()) {
      await new Promise(resolve => { page.once('close', resolve); browser.once('disconnected', resolve); });
    }
  } finally { await browser.close().catch(() => {}); }
}
main().catch(error => { console.error(error.message); process.exitCode = 21; });
