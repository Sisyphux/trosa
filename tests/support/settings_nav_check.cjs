// Regression harness: the settings page side nav scrolls to each visible
// section and the highlight follows the section the reader is at (including
// the three bottom cards that all stop at the bottom of the page).
//
// Run standalone (needs node + jsdom):
//   node tests/support/settings_nav_check.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const staticDir = path.join(root, 'app', 'static');

function loadJsdom() {
  const candidates = [path.join(root, 'browser-extension', 'node_modules', 'jsdom'), 'jsdom'];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  console.error('jsdom 未安装：请在 browser-extension 目录执行 npm install');
  process.exit(2);
}

const { JSDOM } = loadJsdom();
const html = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8').replace(/\{\{VERSION\}\}/g, 'test');
const script = fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
const win = dom.window;
const doc = win.document;
win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
win.fetch = (url) => {
  if (String(url).indexOf('/api/auth/me') === 0) return new Promise(() => {});
  return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
};
win.eval(script + `
;window.__setCurrentPage = function (value) { currentPage = value; };
;window.__initPreferences = function (modules) { userPreferences = defaultUserPreferences(); if (modules) Object.assign(userPreferences.modules, modules); applyUserPreferences(); };
;window.__setModules = function (modules) { userPreferences = defaultUserPreferences(); if (modules) Object.assign(userPreferences.modules, modules); applyUserPreferences(); };
;window.__motionReduced = function (value) { _motionReduced = value; };
`);

// Fixed fake layout matching the measured 1440x900 settings page: each card's
// document top, the viewport, and a scroll height that stops after 系统信息.
const SECTIONS = [
  { key: 'whats-new', top: 243, height: 138 },
  { key: 'personal', top: 419, height: 851 },
  { key: 'ai', top: 1308, height: 436 },
  { key: 'team', top: 1782, height: 307 },
  { key: 'gmail', top: 2127, height: 117 },
  { key: 'excel', top: 2282, height: 168 },
  { key: 'memories', top: 2470, height: 300 },
  { key: 'server', top: 2790, height: 91 },
  { key: 'health', top: 2920, height: 186 },
  { key: 'system', top: 3143, height: 192 },
];
const VIEWPORT = 900;
const SCROLL_HEIGHT = 3335;
const MAX_SCROLL = SCROLL_HEIGHT - VIEWPORT;
const PARK_OFFSET = 72 + 96;
let scrollY = 0;

function setScroll(value) {
  scrollY = Math.max(0, Math.min(MAX_SCROLL, Math.round(value)));
}
Object.defineProperty(win, 'scrollY', { configurable: true, get: () => scrollY });
Object.defineProperty(win, 'pageYOffset', { configurable: true, get: () => scrollY });
Object.defineProperty(win, 'innerHeight', { configurable: true, get: () => VIEWPORT });
Object.defineProperty(doc.documentElement, 'scrollHeight', { configurable: true, get: () => SCROLL_HEIGHT });

const sectionEls = {};
for (const item of SECTIONS) {
  const el = doc.querySelector(`#page-settings [data-settings-section="${item.key}"]`);
  assert.ok(el, `section ${item.key} exists`);
  sectionEls[item.key] = el;
  el.getBoundingClientRect = () => ({
    top: item.top - scrollY,
    bottom: item.top + item.height - scrollY,
    height: item.height,
    left: 0, right: 0, width: 0, x: 0, y: item.top - scrollY,
  });
  // scrollIntoView stops where scroll-padding (72) + scroll-margin (96) meet,
  // clamped to the page's maximum scroll. Smooth scrolling finishes after a
  // tick; instant scrolling lands at once.
  el.scrollIntoView = (options) => {
    const destination = Math.min(Math.max(item.top - PARK_OFFSET, 0), MAX_SCROLL);
    const complete = () => { setScroll(destination); scheduleScrollEvent(); };
    if (options && options.behavior === 'smooth') setTimeout(complete, 10);
    else complete();
  };
}
// Computed park offset comes from the stylesheets; jsdom does not load them,
// so the card's scroll-margin-top is reported here like swiss-d.css does.
const realGetComputedStyle = win.getComputedStyle.bind(win);
win.getComputedStyle = (el, pseudo) => {
  const style = realGetComputedStyle(el, pseudo);
  if (el && el.dataset && el.dataset.settingsSection) {
    // Only override what the stylesheets would say; keep everything else on the
    // real computed style so callers still get an ordinary CSSStyleDeclaration.
    return {
      scrollMarginTop: '96px',
      getPropertyValue(name) {
        if (name === 'scroll-padding-top') return '72px';
        // Inline display:none (team card for non-admins) and module-hidden
        // hide the card exactly like the loaded stylesheets do in a browser.
        if (name === 'display') {
          if (el.hidden || el.style.display === 'none' || el.classList.contains('module-hidden')) return 'none';
          const real = realGetComputedStyle(el);
          return real.display === 'none' ? 'none' : 'block';
        }
        return realGetComputedStyle(el).getPropertyValue(name);
      },
      get display() { return this.getPropertyValue('display'); },
    };
  }
  return style;
};

let scrollScheduled = false;
function scheduleScrollEvent() {
  if (scrollScheduled) return;
  scrollScheduled = true;
  setTimeout(() => {
    scrollScheduled = false;
    win.dispatchEvent(new win.Event('scroll'));
  }, 0);
}
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
function activeKey() {
  const active = doc.querySelector('#page-settings .settings-nav-item.is-active');
  return active ? active.dataset.settingsTarget : null;
}
function buttonFor(key) {
  return doc.querySelector(`#page-settings .settings-nav-item[data-settings-target="${key}"]`);
}
async function scrollTo(value) {
  setScroll(value);
  win.dispatchEvent(new win.Event('scroll'));
  await wait(25);
  // The app applies scroll-follow highlighting inside requestAnimationFrame;
  // wait for a frame so a slow timer tick cannot leave the old highlight behind.
  await new Promise((resolve) => win.requestAnimationFrame(() => resolve()));
  await wait(0);
}

async function run() {
  win.__setCurrentPage('settings');
  win.__initPreferences();
  // loadSettings() reveals the team card for admins only.
  sectionEls.team.style.display = '';
  win.initSettingsSectionNav();
  await wait(20);

  // 1. Every one of the nine entries is present for an admin and clicking it
  //    parks its section under the header and highlights that entry.
  for (const key of Object.keys(sectionEls)) {
    assert.equal(buttonFor(key).hidden, false, `${key} nav entry is visible for admin`);
  }
  for (const item of SECTIONS) {
    setScroll(0);
    await wait(0);
    win.scrollToSettingsSection(item.key);
    await wait(30);
    assert.equal(activeKey(), item.key, `click ${item.key} highlights it`);
    const expected = Math.min(Math.max(item.top - PARK_OFFSET, 0), MAX_SCROLL);
    assert.equal(scrollY, expected, `click ${item.key} scrolls to its parked position`);
  }

  // 2. The highlight follows manual scrolling: at each section's parked
  //    position the matching entry is active, without any click.
  for (const item of SECTIONS) {
    const target = Math.min(Math.max(item.top - PARK_OFFSET, 0), MAX_SCROLL);
    await scrollTo(target);
    // At the bottom the three last cards share one scroll position; the first
    // of them (服务器) is the one topping the viewport.
    const expected = ['health', 'system'].includes(item.key) && target === MAX_SCROLL ? 'server' : item.key;
    assert.equal(activeKey(), expected, `scroll at ${item.key} highlight`);
  }
  // Just above 系统健康 the page is still at the bottom and 服务器 owns it.
  await scrollTo(MAX_SCROLL);
  assert.equal(activeKey(), 'server', 'bottom highlight starts at the first bottom card');

  // 3. Clicking each bottom card keeps its own highlight even though all three
  //    land on the same bottom scroll position; a scroll event without movement
  //    (scrollbar nudge) must not hand it to 系统信息.
  for (const key of ['server', 'health', 'system']) {
    setScroll(0);
    await wait(0);
    win.scrollToSettingsSection(key);
    await wait(30);
    assert.equal(scrollY, MAX_SCROLL, `click ${key} reaches the bottom`);
    assert.equal(activeKey(), key, `click ${key} highlights itself at the bottom`);
    win.dispatchEvent(new win.Event('scroll'));
    await wait(25);
    assert.equal(activeKey(), key, `${key} stays highlighted after a no-move scroll event`);
  }
  // Scrolling away from the bottom takes the highlight back to the reader's spot.
  await scrollTo(SECTIONS.find((s) => s.key === 'excel').top - PARK_OFFSET);
  assert.equal(activeKey(), 'excel', 'leaving the bottom resumes scroll-follow highlighting');

  // 4. A member does not see 团队成员; the hidden card never steals the
  //    highlight (it has a zero rectangle at the top of the page).
  sectionEls.team.style.display = 'none';
  win.initSettingsSectionNav();
  await scrollTo(0);
  assert.equal(buttonFor('team').hidden, true, 'team entry hides with its card');
  assert.notEqual(activeKey(), 'team', 'top of page never highlights the hidden team entry');
  assert.equal(activeKey(), 'whats-new', 'top of page highlights the first visible card');
  win.scrollToSettingsSection('personal');
  await wait(30);
  await scrollTo(SECTIONS.find((s) => s.key === 'personal').top - PARK_OFFSET);
  assert.equal(activeKey(), 'personal', 'member highlight stays on a visible entry');
  sectionEls.team.style.display = '';
  win.initSettingsSectionNav();
  assert.equal(buttonFor('team').hidden, false, 'admin sees the team entry again');

  // 5. Switching the optional Excel module off hides its card via module-hidden;
  //    applying preferences must drop the now-dead nav entry as well.
  win.__setModules({ excel_import: false });
  assert.equal(sectionEls.excel.classList.contains('module-hidden'), true, 'module off hides the card');
  assert.equal(buttonFor('excel').hidden, true, 'module-hidden card drops its nav entry');
  win.__setModules({ excel_import: true });
  assert.equal(buttonFor('excel').hidden, false, 're-enabling the module restores its nav entry');

  // 6. Reduced motion jumps without the smooth animation.
  win.__motionReduced(true);
  let behavior = null;
  sectionEls.system.scrollIntoView = (options) => { behavior = options.behavior; setScroll(SECTIONS.find((s) => s.key === 'system').top - PARK_OFFSET); };
  setScroll(0);
  await wait(0);
  win.scrollToSettingsSection('system');
  assert.equal(behavior, 'auto', 'reduced motion scrolls instantly');
  win.__motionReduced(false);
  sectionEls.ai.scrollIntoView = (options) => { behavior = options.behavior; setScroll(SECTIONS.find((s) => s.key === 'ai').top - PARK_OFFSET); };
  win.scrollToSettingsSection('ai');
  assert.equal(behavior, 'smooth', 'normal motion keeps smooth scrolling');

  // Hidden targets ignore clicks instead of scrolling nowhere.
  sectionEls.gmail.style.display = 'none';
  setScroll(0);
  await wait(0);
  win.scrollToSettingsSection('gmail');
  assert.equal(scrollY, 0, 'click on a hidden card does not move the page');
  sectionEls.gmail.style.display = '';

  console.log('settings nav check: OK');
}

run().catch((error) => {
  console.error('settings nav check: FAIL\n', error);
  process.exitCode = 1;
});
