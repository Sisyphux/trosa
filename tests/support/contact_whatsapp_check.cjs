// Regression harness: a contact's WhatsApp field opens a wa.me chat in a new tab
// when it cleans to 7–15 digits; otherwise it stays plain text. The phone field
// is never used as a fallback.
//
// Run standalone (needs node + jsdom):
//   node tests/support/contact_whatsapp_check.cjs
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
win.eval(script);

function row(id) {
  return doc.querySelector('#contactsList [data-contact-id="' + id + '"]');
}

function renderAndGet(contacts) {
  win._editingContactId = null;
  win.renderContacts(contacts);
}

function linkOf(id) {
  return row(id).querySelector('a.cw-contact-whatsapp');
}

renderAndGet([
  { id: 1, name: '带空格和短横线', phone: '+1 555 0100', whatsapp: '62 812-3456-7890' },
  { id: 2, name: '括号点号加号', whatsapp: '+62 (812) 3456.7890' },
  { id: 3, name: '双零开头', whatsapp: '0062 812 3456 7890' },
  { id: 4, name: '太少位数', whatsapp: '12345' },
  { id: 5, name: '太多位数', whatsapp: '1234567890123456' },
  { id: 6, name: '没有数字', whatsapp: 'abc--()' },
  { id: 7, name: '只有电话', phone: '+1 555 0100', whatsapp: '' },
  { id: 8, name: '没有字段', phone: '+1 555 0100' },
  { id: 9, name: '需要转义', whatsapp: '62 8123 4567 <b>' },
  { id: 10, name: '最少七位', whatsapp: '1234567' },
  { id: 11, name: '最多十五位', whatsapp: '123456789012345' },
]);

for (const id of [1, 2, 3]) {
  const link = linkOf(id);
  assert.ok(link, 'contact ' + id + ' should render a WhatsApp link');
  assert.equal(link.getAttribute('href'), 'https://wa.me/6281234567890', 'contact ' + id + ' href');
  assert.equal(link.getAttribute('target'), '_blank', 'contact ' + id + ' opens a new tab');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer', 'contact ' + id + ' rel');
}
assert.equal(linkOf(1).textContent, 'WhatsApp 62 812-3456-7890', 'display keeps the original value');
// 电话和 WhatsApp 后面各带一个「复制」小按钮，其余展示文字保持不变。
assert.equal(row(1).querySelector('.cw-sm2').textContent, '电话 +1 555 0100复制 · WhatsApp 62 812-3456-7890复制', 'other channels stay visible');
assert.equal(row(1).querySelectorAll('.cw-sm2 .cw-copy').length, 2, 'phone and WhatsApp each get one copy button');

for (const id of [4, 5, 6]) {
  assert.equal(linkOf(id), null, 'contact ' + id + ' stays plain text');
  const channels = row(id).querySelector('.cw-sm2').textContent;
  assert.ok(channels.indexOf('WhatsApp ') !== -1, 'contact ' + id + ' still shows the raw WhatsApp value');
  assert.equal(row(id).querySelector('.cw-sm2 a'), null, 'contact ' + id + ' has no anchor');
}

assert.equal(linkOf(7), null, 'phone is not used as a WhatsApp fallback');
assert.ok(row(7).querySelector('.cw-sm2').textContent.indexOf('电话 +1 555 0100') !== -1, 'phone display remains');
assert.equal(linkOf(8), null, 'missing whatsapp field does not create a link');
assert.ok(row(8).querySelector('.cw-sm2').textContent.indexOf('WhatsApp') === -1, 'no WhatsApp text when field is absent');

assert.equal(linkOf(9).getAttribute('href'), 'https://wa.me/6281234567', 'non-digits are stripped from the href');
assert.equal(linkOf(9).querySelector('b'), null, 'WhatsApp text is escaped');
assert.ok(linkOf(9).textContent.indexOf('<b>') !== -1, 'original text is shown as plain characters');

assert.equal(linkOf(10).getAttribute('href'), 'https://wa.me/1234567', '7 digits is accepted');
assert.equal(linkOf(11).getAttribute('href'), 'https://wa.me/123456789012345', '15 digits is accepted');

console.log('contact whatsapp link check: OK');
