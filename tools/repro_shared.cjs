'use strict';
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const keepEvidence = !process.env.TROSA_REPRO_ISOLATED || process.env.TROSA_REPRO_SAVE === '1';

function scenarioOptions(port) {
  const { values } = require('node:util').parseArgs({ options: {
    url: { type: 'string', default: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:' + port },
    label: { type: 'string', default: 'run' }, out: { type: 'string' },
  } });
  if (!values.out) throw new Error('--out <directory> is required');
  return values;
}

async function launchBrowser(headless = true) {
  const { chromium } = loadPlaywright();
  return chromium.launch({ headless });
}

function loadPlaywright() {
  try { return require(path.join(ROOT, 'browser-extension', 'node_modules', 'playwright')); }
  catch (error) { throw new Error('Playwright 未安装：请在工具所在工作树的 browser-extension 执行 npm ci', { cause: error }); }
}
async function newContext(browser, options = {}) {
  const context = await browser.newContext(process.env.TROSA_REPRO_ISOLATED ? { ...options, serviceWorkers: 'block' } : options);
  if (process.env.TROSA_REPRO_ISOLATED) {
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      return ['http:', 'https:'].includes(url.protocol) && url.hostname === '127.0.0.1' && url.port === process.env.TROSA_REPRO_PORT
        ? route.fallback() : route.abort();
    });
  }
  return context;
}

async function settle(page) {
  await page.waitForFunction(() => !document.documentElement.dataset.motionType && !document.activeViewTransition, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(500);
}
async function openIndex(page) {
  if (await page.evaluate(() => !document.getElementById('roomIndex').hidden)) return;
  await page.click('#roomBrand');
  await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
  await settle(page);
}
async function dismissWhatsNew(page) {
  for (let i = 0; i < 8; i += 1) {
    if (!await page.evaluate(() => !!document.getElementById('whatsNewModal')?.classList.contains('show'))) return;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }
}
async function signIn(page, url, user) {
  await page.goto(url, { waitUntil: 'networkidle' });
  const status = await page.evaluate(async name => (await fetch('/api/auth/login', {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: name }),
  })).status, user);
  if (status !== 200) throw new Error(`login failed for ${user}: ${status}`);
  await page.goto(url, { waitUntil: 'networkidle' });
  await dismissWhatsNew(page);
}
async function openSettings(page) {
  await page.evaluate(() => switchPage('settings'));
  await page.waitForSelector('#page-settings.active', { timeout: 10000 });
  await page.waitForTimeout(900);
  await dismissWhatsNew(page);
}
module.exports = { scenarioOptions, keepEvidence, launchBrowser, newContext, settle, openIndex, signIn, openSettings };
