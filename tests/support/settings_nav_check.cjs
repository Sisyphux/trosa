// Settings panels use the same availability rules for both navigation controls.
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


win.scrollTo = () => {};
win.__setCurrentPage('settings');
win.__initPreferences();
const picker = doc.getElementById('settingsPicker');
const team = doc.getElementById('teamMembersSettingsCard');
function checkActive(key) {
  assert.equal(picker.value, key);
  assert.deepEqual(Array.from(doc.querySelectorAll('[data-settings-section]:not([hidden])'), e => e.dataset.settingsSection), [key]);
  assert.deepEqual(Array.from(doc.querySelectorAll('.settings-nav-item.is-active[aria-current="true"]:not([hidden])'), e => e.dataset.settingsTarget), [key]);
}
function available(key) {
  const button = doc.querySelector('[data-settings-target="' + key + '"]');
  assert.equal(!button.hidden, Array.from(picker.options).some(option => option.value === key));
  assert.equal(doc.getElementById(button.getAttribute('aria-controls')).dataset.settingsSection, key);
  return !button.hidden;
}
checkActive('personal');
assert.ok(!available('team'));
win.scrollToSettingsSection('team');
checkActive('personal');
team.style.display = '';
win.initSettingsSectionNav();
assert.equal(picker.options.length, 10);
for (const key of Array.from(picker.options, option => option.value)) {
  assert.ok(available(key));
  win.scrollToSettingsSection(key);
  win.initSettingsSectionNav();
  checkActive(key);
}
win.scrollToSettingsSection('team');
team.style.display = 'none';
win.initSettingsSectionNav();
checkActive('personal');
win.scrollToSettingsSection('excel');
win.__setModules({excel_import: false});
assert.ok(!available('excel'));
checkActive('personal');
win.__setModules({excel_import: true});
assert.ok(available('excel'));
win.renderPersonalSettings();
const first = doc.querySelector('#navOrderSettings span').textContent;
win.movePreferenceNav(0, 1);
assert.equal(doc.querySelectorAll('#navOrderSettings .nav-order-item > span')[1].textContent, first);
assert.ok(doc.querySelector('#navOrderSettings button').disabled);
console.log('settings nav check: OK');
win.close();
