/*
 * Real-browser reproduction: "a server restart or a dropped connection kicks the
 * user out to the account screen, and a 401 from anything is treated as an
 * expired session" (工作台登录不误踢、断线能重连).
 *
 * Runs in the Chromium build pinned by browser-extension/package-lock.json, so the
 * real fetch/paint path is exercised.  Service failures are simulated with
 * page.route, never by changing the server.
 *
 * Scenarios
 *   1. 启动时服务暂时不可用（/api/auth/me 502）：不出现登录页，先显示「正在重连」，
 *      服务回来后原地进入原来的地址。
 *   2. 会话失效（401 + login_required）：提示后回登录，登录成功仍回到同一个客户地址。
 *   3. 401 但不带 login_required（例如 Sela 凭据错误）：只提示，不踢登录。
 *   4. CSV 导出 401：留在原页并提示，不把浏览器导航到 JSON。
 *   5. 403：只提示没权限，不踢登录。
 *   6. 写入 401 仍然失败（历史事故 a677fcfd）：不能变成“已保存”。
 *
 * Usage (see docs/REAL_BROWSER_REPRO.md):
 *   node tools/repro_login_reconnect.cjs --url http://127.0.0.1:18190 --label after \
 *     --out docs/repro/login-reconnect/after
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

const CUSTOMER_NAME = '重连测试客户';
const SIGN_IN_TIMEOUT = 20000;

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

// Waits for a view transition to finish; a frame taken mid-transition still shows
// the previous screen.
async function settle(page) {
  await page.waitForFunction(
    () => !document.documentElement.dataset.motionType && !document.activeViewTransition,
    null,
    { timeout: 5000 },
  ).catch(() => {});
  await page.waitForTimeout(250);
}

// 页面已经被导航走时（例如导出把浏览器带到了 JSON），这些元素就不存在了：
// 找不到元素要按“看不到工作台”处理，而不是让脚本自己崩掉。
const loginShown = (page) => page.evaluate(() => {
  const el = document.getElementById('loginOverlay');
  return !!el && getComputedStyle(el).display !== 'none';
});
const appShown = (page) => page.evaluate(() => {
  const el = document.getElementById('appLayout');
  return !!el && getComputedStyle(el).display !== 'none';
});
const toastText = (page) => page.evaluate(() => (document.getElementById('toastContainer') || {}).textContent || '');
const connectionText = (page) => page.evaluate(() => {
  const el = document.getElementById('connectionStatus');
  return el && !el.hidden ? el.textContent.replace(/\s+/g, ' ').trim() : '';
});

async function openCustomerWorkspace(page, url) {
  await page.goto(`${url}/customers/${encodeURIComponent(CUSTOMER_NAME)}`, { waitUntil: 'load' });
  await page.waitForSelector('#customerEditModal.show', { timeout: SIGN_IN_TIMEOUT });
  await settle(page);
}

let _customerId = 0;
async function ensureCustomer(page) {
  if (_customerId) return _customerId;
  _customerId = await page.evaluate(async (name) => {
    const response = await fetch('/api/customers', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.id) {
      // Already there from an earlier run against the same scratch database.
      const list = await fetch('/api/customers?search=' + encodeURIComponent(name), { credentials: 'include' })
        .then((r) => r.json()).catch(() => ({}));
      const hit = (list.customers || [])[0];
      if (hit) return Number(hit.id);
      throw new Error('无法准备测试客户：' + (data.error || response.status));
    }
    return Number(data.id);
  }, CUSTOMER_NAME);
  return _customerId;
}

// Playwright's URL predicate only sees the URL; the request method comes from the
// route itself.  Returns a function that removes the interception again.
async function intercept(page, pathname, method, handler) {
  const predicate = (urlObject) => urlObject.pathname === pathname;
  await page.route(predicate, (route) => {
    if (method && route.request().method() !== method) return route.fallback();
    return handler(route);
  });
  return () => page.unroute(predicate);
}

// The dev database has no visit codes: choosing a name signs in directly.  A
// visitor from the office LAN lands on the shared weekly board first, so the
// account chooser is opened through the navigation index when it is not shown.
async function signIn(page) {
  const overlayShown = () => page.evaluate(
    () => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none',
  );
  if (!(await overlayShown())) {
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: SIGN_IN_TIMEOUT });
    await page.click('#roomIndex .room-index-more #accountButton');
    await page.waitForFunction(
      () => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none',
      null,
      { timeout: SIGN_IN_TIMEOUT },
    );
  }
  await page.waitForSelector('#loginOverlay .entry-field[data-user-id]', { timeout: SIGN_IN_TIMEOUT });
  await page.click('#loginOverlay .entry-field[data-user-id]');
  await page.waitForFunction(
    () => getComputedStyle(document.getElementById('loginOverlay')).display === 'none'
      && getComputedStyle(document.getElementById('appLayout')).display !== 'none',
    null,
    { timeout: SIGN_IN_TIMEOUT },
  );
  await settle(page);
}

async function runScenario1(browser, options, shot, check) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error.message).slice(0, 200)));
  try {
    await page.goto(`${options.url}/today`, { waitUntil: 'load' });
    await signIn(page);

    // The service answers 502 twice (a restart window), then is released.
    let authMeCount = 0;
    let releaseAuthMe = null;
    await intercept(page, '/api/auth/me', null, async (route) => {
      authMeCount += 1;
      if (authMeCount <= 2) {
        await route.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>502 Bad Gateway</body></html>' });
        return;
      }
      await new Promise((resolve) => { releaseAuthMe = resolve; });
      await route.continue();
    });

    await page.goto(`${options.url}/customers`, { waitUntil: 'load' });
    // The first two attempts fail within ~2.4s; the third is held open, so the
    // reconnect state is observable instead of racing the recovery.
    const sawReconnect = await page.waitForFunction(
      () => {
        const el = document.getElementById('connectionStatus');
        return !!el && !el.hidden && /正在重连|正在连接/.test(el.textContent || '');
      },
      null,
      { timeout: 8000 },
    ).then(() => true, () => false);
    const kickedOutDuringRetry = await loginShown(page);
    await shot('01-reconnect-during-service-gap.png');

    // Release the third attempt: the app must land on the address it was opened at.
    for (let i = 0; i < 40 && !releaseAuthMe; i += 1) await page.waitForTimeout(100);
    if (releaseAuthMe) releaseAuthMe();
    const recovered = await page.waitForFunction(
      () => getComputedStyle(document.getElementById('loginOverlay')).display === 'none'
        && getComputedStyle(document.getElementById('appLayout')).display !== 'none'
        && !!document.querySelector('#page-customers.active'),
      null,
      { timeout: 15000 },
    ).then(() => true, () => false);
    await settle(page);
    await shot('02-recovered-on-original-address.png');
    // 重连提示条带着「重试」按钮，不能恢复后还一直挂着。
    const noticeAfterRecovery = await page.evaluate(() => {
      const el = document.getElementById('connectionStatus');
      const retry = document.getElementById('connectionStatusRetry');
      return {
        hidden: !el || el.hidden,
        text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
        retryVisible: !!retry && !retry.hidden,
      };
    });

    check('startup-unavailable-shows-reconnect',
      '启动时服务暂时不可用（502），先显示「正在重连」',
      sawReconnect,
      sawReconnect ? `提示条：${await connectionText(page)}` : '没有出现重连提示');
    check('startup-unavailable-does-not-show-login',
      '启动时服务暂时不可用，不把用户踢到登录页',
      !kickedOutDuringRetry,
      kickedOutDuringRetry ? '重试期间登录页已经出现' : '重试期间登录页保持关闭');
    check('startup-unavailable-recovers-in-place',
      '服务恢复后原地进入原来的地址（/customers）',
      recovered && /\/customers$/.test(new URL(page.url()).pathname),
      recovered ? `当前地址：${new URL(page.url()).pathname}` : `恢复失败；当前地址：${new URL(page.url()).pathname}`);
    check('startup-reconnect-notice-clears',
      '服务恢复后重连提示和「重试」按钮都收起',
      (noticeAfterRecovery.hidden || /连接已恢复/.test(noticeAfterRecovery.text)) && !noticeAfterRecovery.retryVisible,
      noticeAfterRecovery.hidden ? '提示条已收起' : `提示条仍在：${noticeAfterRecovery.text}（重试按钮${noticeAfterRecovery.retryVisible ? '仍可见' : '已收起'}）`);
    check('startup-no-page-errors', '重连过程中没有页面脚本错误', pageErrors.length === 0, pageErrors.join(' | ') || '无');
  } finally {
    await context.close();
  }
}

async function runScenario2(browser, options, shot, check) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await context.newPage();
  try {
    await page.goto(`${options.url}/today`, { waitUntil: 'load' });
    await signIn(page);
    await ensureCustomer(page);
    await openCustomerWorkspace(page, options.url);
    const workspaceUrl = new URL(page.url()).pathname;

    // 备注里写了一半的草稿：会话失效不能把它悄悄丢掉。
    const draftText = '重连前写了一半的备注';
    await page.evaluate((text) => {
      const notes = document.getElementById('editNotes');
      notes.value = text;
      notes.dispatchEvent(new Event('input', { bubbles: true }));
    }, draftText);

    // A business request answers 401 with the server's logged-out shape.
    const stopExpiry401 = await intercept(page, '/api/customers', 'GET', (route) => route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: '未登录', login_required: true }),
    }));
    await page.evaluate(() => apiOnce('/api/customers').catch(() => null));
    const expiryShown = await page.waitForFunction(
      () => getComputedStyle(document.getElementById('loginOverlay')).display !== 'none',
      null,
      { timeout: 8000 },
    ).then(() => true, () => false);
    await settle(page);
    await shot('03-session-expired-login.png');
    const toastAfterExpiry = await toastText(page);
    await stopExpiry401();

    // 登录界面可能被上一个身份的客户弹窗挡住而点不动：这种情况要作为检查结果
    // 报出来，不能让“点不动”直接把场景中断掉。
    let signInProblem = '';
    try {
      await signIn(page);
    } catch (error) {
      signInProblem = '登录界面没法操作：' + String(error && error.message ? error.message : error).split('\n')[0];
    }
    const backOnCustomer = signInProblem ? false : await page.waitForSelector('#customerEditModal.show', { timeout: SIGN_IN_TIMEOUT })
      .then(() => true, () => false);
    await settle(page);
    await shot('04-back-on-the-same-customer.png');
    const afterLoginUrl = new URL(page.url()).pathname;
    const draftAfterLogin = await page.evaluate(() => {
      const notes = document.getElementById('editNotes');
      const modal = document.getElementById('customerEditModal');
      return { open: !!modal && modal.classList.contains('show'), text: notes ? notes.value : '' };
    });

    check('session-expiry-returns-to-login',
      '会话失效（401 + login_required）回到登录页并说明原因',
      expiryShown && /登录已过期/.test(toastAfterExpiry),
      expiryShown ? `提示：${toastAfterExpiry.replace(/\s+/g, ' ').trim()}` : '没有回到登录页');
    check('session-expiry-remembers-address',
      '登录成功后回到同一个客户地址（含客户名地址）',
      backOnCustomer && afterLoginUrl === workspaceUrl,
      `登录前地址：${workspaceUrl}；登录后地址：${afterLoginUrl}；客户工作区：${backOnCustomer ? '已打开' : '未打开'}${signInProblem ? '；' + signInProblem : ''}`);
    check('session-expiry-keeps-the-open-draft',
      '会话失效时不悄悄丢掉弹窗里没保存的输入',
      draftAfterLogin.open && draftAfterLogin.text === draftText,
      draftAfterLogin.open ? `备注仍为：${draftAfterLogin.text || '(空)'}` : '客户弹窗已被关闭');
  } finally {
    await context.close();
  }
}

async function runScenario3(browser, options, shot, check) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await context.newPage();
  try {
    await page.goto(`${options.url}/today`, { waitUntil: 'load' });
    await signIn(page);

    // /api/integrations/sela/* answers 401 without login_required.
    await intercept(page, '/api/integrations/sela/health', 'GET', (route) => route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: '需要有效的 Sela 服务凭据' }),
    }));
    const outcome = await page.evaluate(() => apiOnce('/api/integrations/sela/health')
      .then(() => 'resolved', (error) => 'rejected:' + (error && error.kind) + ':' + (error && error.status)));
    await settle(page);
    await shot('05-sela-credential-401.png');
    const stillSignedIn = !(await loginShown(page)) && (await appShown(page));
    const messages = await toastText(page);

    check('non-session-401-keeps-the-session',
      '401 但没有 login_required（Sela 凭据错误）只提示，不踢登录',
      stillSignedIn,
      stillSignedIn ? '仍在工作台' : '被踢到了登录页');
    check('non-session-401-is-a-normal-failure',
      '这类 401 按普通请求失败处理（抛出错误，不假装没数据、不假装成功）',
      outcome === 'rejected:http:401',
      `调用结果：${outcome}`);
    check('non-session-401-explains-itself',
      '提示说明是这次请求失败，而不是登录过期',
      /Sela|请求失败/.test(messages) && !/登录已过期/.test(messages),
      messages.replace(/\s+/g, ' ').trim() || '没有提示');
  } finally {
    await context.close();
  }
}

async function runScenario4(browser, options, shot, check) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await context.newPage();
  try {
    await page.goto(`${options.url}/today`, { waitUntil: 'load' });
    await signIn(page);
    await page.goto(`${options.url}/customers`, { waitUntil: 'load' });
    await page.waitForSelector('#page-customers.active', { timeout: SIGN_IN_TIMEOUT });
    await settle(page);

    await intercept(page, '/api/contacts/export.csv', 'GET', (route) => route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'unauthorized' }),
    }));
    await page.evaluate(() => { exportAllContacts(); });
    await page.waitForTimeout(1500);
    await settle(page);
    await shot('06-csv-export-401.png');

    const currentPath = new URL(page.url()).pathname;
    const navigatedAway = currentPath === '/api/contacts/export.csv';
    const stillSignedIn = !(await loginShown(page)) && (await appShown(page));
    const messages = await toastText(page);

    check('csv-401-does-not-navigate',
      'CSV 导出遇到 401 时，浏览器不导航到 JSON',
      !navigatedAway,
      navigatedAway ? '浏览器地址变成了 /api/contacts/export.csv' : `仍在：${currentPath}`);
    check('csv-401-keeps-the-session',
      'CSV 导出遇到 401（不带 login_required）只提示，登录状态保持',
      stillSignedIn,
      stillSignedIn ? '仍在工作台' : '被踢到了登录页');
    check('csv-401-explains-itself',
      'CSV 导出失败有明确提示',
      /导出失败|unauthorized/.test(messages),
      messages.replace(/\s+/g, ' ').trim() || '没有提示');
  } finally {
    await context.close();
  }
}

async function runScenario5(browser, options, shot, check) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await context.newPage();
  try {
    await page.goto(`${options.url}/today`, { waitUntil: 'load' });
    await signIn(page);

    await intercept(page, '/api/customers', 'GET', (route) => route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: '没有权限' }),
    }));
    await page.evaluate(() => apiOnce('/api/customers').catch(() => null));
    await settle(page);
    await shot('07-permission-403.png');
    const stillSignedIn = !(await loginShown(page)) && (await appShown(page));
    const messages = await toastText(page);

    check('permission-403-does-not-kick-login',
      '403（没权限）只提示，不踢登录',
      stillSignedIn,
      stillSignedIn ? '仍在工作台' : '被踢到了登录页');
    check('permission-403-says-permission',
      '403 的文案说明是权限问题，而不是登录过期',
      /权限/.test(messages) && !/登录已过期/.test(messages),
      messages.replace(/\s+/g, ' ').trim() || '没有提示');
  } finally {
    await context.close();
  }
}

async function runScenario6(browser, options, shot, check) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const page = await context.newPage();
  try {
    await page.goto(`${options.url}/today`, { waitUntil: 'load' });
    await signIn(page);

    // Historical accident a677fcfd: a write's 401 was treated as success.
    await intercept(page, '/api/customers/1/follow_history', 'POST', (route) => route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: '未登录', login_required: true }),
    }));
    const outcome = await page.evaluate(() => apiOnce('/api/customers/1/follow_history', {
      method: 'POST', body: '{}',
    }).then(() => 'resolved', (error) => 'rejected:' + (error && error.kind) + ':' + (error && error.status)));
    await settle(page);
    await shot('08-write-401-still-fails.png');
    const expiryShown = await loginShown(page);

    check('write-401-still-fails',
      '写入遇到 401（login_required）仍然抛出失败，不退化成“已保存”',
      outcome === 'rejected:auth:401',
      `调用结果：${outcome}`);
    check('write-401-returns-to-login',
      '写入 401 之后提示重新登录',
      expiryShown,
      expiryShown ? '已回到登录页' : '没有回到登录页');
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
    screenshots: [],
  };
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail });
  };

  // Each scenario opens its own browser context.  The screenshot helper writes the
  // page that context is showing, and a failed check means the defect is present.
  async function run(scenario) {
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
      report.browser = `chromium ${browser.version()}`;
      const wrappedShot = async (name) => {
        const pages = browser.contexts().flatMap((context) => context.pages());
        const target = pages[pages.length - 1];
        if (!target) return;
        await target.screenshot({ path: path.join(outDir, name) }).catch(() => {});
        report.screenshots.push(name);
      };
      await scenario(browser, options, wrappedShot, check);
    } catch (error) {
      const message = String(error && error.message ? error.message : error).split('\n')[0];
      if (/ERR_CONNECTION|ECONNREFUSED|net::ERR_|Timeout.*goto/i.test(message)) {
        throw Object.assign(new Error(message), { infra: true });
      }
      report.checks.push({
        id: `${scenario.name}-completed`,
        title: `${scenario.name} 场景能完整走完`,
        pass: false,
        detail: message.slice(0, 300),
      });
    } finally {
      if (browser) await browser.close();
    }
  }

  const scenarios = [runScenario1, runScenario2, runScenario3, runScenario4, runScenario5, runScenario6];
  try {
    for (const scenario of scenarios) {
      console.log(`scenario: ${scenario.name}`);
      await run(scenario);
    }
  } catch (error) {
    if (error.infra) {
      console.error(`基础设施失败：${error.message}（请确认服务在 ${options.url} 运行）`);
      process.exit(EXIT_INFRA);
    }
    console.error(`浏览器不可用：${error.message}`);
    process.exit(EXIT_INFRA);
  }

  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const failed = report.checks.filter((c) => !c.pass);
  for (const c of report.checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.id}  —  ${c.title}\n        ${c.detail}`);
  }
  console.log(`\n${report.checks.length - failed.length}/${report.checks.length} 项通过；证据：${path.relative(ROOT, outDir) || outDir}`);
  process.exit(failed.length ? EXIT_DEFECT : EXIT_PASS);
}

main().catch((error) => {
  console.error(`脚本异常：${error && error.stack ? error.stack : error}`);
  process.exit(EXIT_INFRA);
});
