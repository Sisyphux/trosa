// Regression harness: contact card channel links and one-click copy.
//
// Phone turns into a tel: link only for a single clean dialable number; LinkedIn
// turns into a new-tab http/https link only when the value is a link or a domain;
// everything else stays plain text. Email, phone and WhatsApp keep their primary
// link and gain a small "复制" button that copies the raw value and shows a toast.
//
// Run standalone (needs node + jsdom):
//   node tests/support/contact_links_check.cjs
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

function channelsOf(id) {
  return row(id).querySelector('.cw-sm2');
}

function copyButtons(id) {
  return Array.from(row(id).querySelectorAll('.cw-copy'));
}

function copyButtonFor(id, label) {
  return copyButtons(id).find((button) => button.getAttribute('aria-label') === '复制' + label) || null;
}

win._editingContactId = null;
win.renderContacts([
  { id: 1, name: '国际手机', email: 'one@example.com', phone: '+1 555 0100', whatsapp: '+1 555 0100', linkedin: 'https://www.linkedin.com/in/alice/' },
  { id: 2, name: '括号和短横线', phone: '(215) 672-5225' },
  { id: 3, name: '带点号', phone: '+968 7930.6622' },
  { id: 4, name: '座机带括号', phone: '+61 3 9770 5551' },
  { id: 5, name: '国内前缀括号零', phone: '+44 (0)2476 641210' },
  { id: 6, name: '两个号码', phone: '4079826202 / 4074918886' },
  { id: 7, name: '分机', phone: '+1 555 0100 ext. 203' },
  { id: 8, name: '太短', phone: '12345' },
  { id: 9, name: '太长', phone: '+1234567890123456' },
  { id: 10, name: '零开头国内号码', phone: '0438 136 549' },
  { id: 11, name: '号码带文字', phone: 'Summit of creativity +966 55 765 8773' },
  { id: 12, name: '链接字段', linkedin: 'linkedin.com/in/bob' },
  { id: 13, name: 'www 开头', linkedin: 'www.linkedin.com/in/carol' },
  { id: 14, name: 'http 链接', linkedin: 'http://linkedin.com/in/dave' },
  { id: 15, name: '不是链接的文字', linkedin: '找不到' },
  { id: 16, name: '危险协议', linkedin: 'javascript:alert(1)' },
  { id: 17, name: '非 http 协议', linkedin: 'mailto:hi@example.com' },
  { id: 18, name: '纯文本像名字', linkedin: 'John.Doe' },
  { id: 19, name: '需要转义', phone: '+1 555 0100', linkedin: 'https://example.com/?a=1&b="x"' },
  { id: 20, name: '只有邮箱', email: 'only@example.com' },
  { id: 21, name: '带空格链接', linkedin: 'https://example.com/a b' },
  { id: 22, name: '没有点的主机', linkedin: 'https://localhost/' },
]);

// --- phone ---
const phoneLink = (id) => row(id).querySelector('a.cw-contact-phone');
assert.equal(phoneLink(1).getAttribute('href'), 'tel:+15550100', 'international phone keeps + and digits');
assert.equal(phoneLink(1).textContent, '电话 +1 555 0100', 'phone display keeps the original value');
assert.equal(phoneLink(1).getAttribute('target'), null, 'tel link opens in the same tab');
assert.equal(phoneLink(1).getAttribute('rel'), null, 'tel link has no target blank rel');
assert.equal(phoneLink(2).getAttribute('href'), 'tel:2156725225', 'parentheses and hyphen are stripped');
assert.equal(phoneLink(3).getAttribute('href'), 'tel:+96879306622', 'dot separator is stripped');
assert.equal(phoneLink(4).getAttribute('href'), 'tel:+61397705551', 'plain international landline stays clickable');

for (const id of [5, 6, 7, 8, 9, 10, 11]) {
  assert.equal(phoneLink(id), null, 'contact ' + id + ' phone stays plain text');
  assert.ok(channelsOf(id).textContent.indexOf('电话 ') !== -1, 'contact ' + id + ' still shows the phone text');
}
assert.equal(channelsOf(5).textContent, '电话 +44 (0)2476 641210复制', 'phone display text is kept for (0) format');
assert.equal(channelsOf(6).querySelector('a'), null, 'two numbers produce no anchor');
assert.equal(channelsOf(11).querySelector('a'), null, 'number with words produces no anchor');

// --- LinkedIn ---
const linkedinLink = (id) => row(id).querySelector('a.cw-contact-linkedin');
assert.equal(linkedinLink(1).getAttribute('href'), 'https://www.linkedin.com/in/alice/', 'full https link is kept');
assert.equal(linkedinLink(1).getAttribute('target'), '_blank', 'LinkedIn opens a new tab');
assert.equal(linkedinLink(1).getAttribute('rel'), 'noopener noreferrer', 'LinkedIn rel');
assert.equal(linkedinLink(1).textContent, 'https://www.linkedin.com/in/alice/', 'LinkedIn display keeps the original text');
assert.equal(linkedinLink(12).getAttribute('href'), 'https://linkedin.com/in/bob', 'bare domain becomes https');
assert.equal(linkedinLink(13).getAttribute('href'), 'https://www.linkedin.com/in/carol', 'www domain becomes https');
assert.equal(linkedinLink(14).getAttribute('href'), 'http://linkedin.com/in/dave', 'http link is kept');
assert.equal(linkedinLink(19).getAttribute('href'), 'https://example.com/?a=1&b=%22x%22', 'href is attribute-escaped and normalized');
assert.equal(linkedinLink(19).querySelector('b'), null, 'LinkedIn text is escaped');

for (const id of [15, 16, 17, 18, 21, 22]) {
  assert.equal(linkedinLink(id), null, 'contact ' + id + ' LinkedIn stays plain text');
  assert.ok(channelsOf(id).textContent.length > 0, 'contact ' + id + ' still shows the raw LinkedIn value');
}
assert.equal(channelsOf(16).textContent, 'javascript:alert(1)', 'dangerous protocol shows as plain text');
assert.equal(channelsOf(15).textContent, '找不到', 'non-link text shows as plain text');
assert.equal(channelsOf(18).textContent, 'John.Doe', 'name-like text is not a link');

// --- channels layout ---
assert.equal(channelsOf(1).querySelectorAll('a').length, 3, 'phone, WhatsApp and LinkedIn all render as links');
assert.equal(channelsOf(1).textContent, '电话 +1 555 0100复制 · WhatsApp +1 555 0100复制 · https://www.linkedin.com/in/alice/', 'channel order and labels');
assert.equal(row(20).querySelector('.cw-sm2'), null, 'no channels line when only email exists');

// --- copy buttons ---
assert.equal(copyButtonFor(1, '电话').textContent, '复制', 'phone copy button is short');
assert.equal(copyButtonFor(1, 'WhatsApp').textContent, '复制', 'WhatsApp copy button is short');
assert.equal(copyButtonFor(1, '邮箱').textContent, '复制', 'email copy button is short');
assert.equal(copyButtonFor(1, '电话').getAttribute('data-copy'), '+1 555 0100', 'phone copies the raw value');
assert.equal(copyButtonFor(1, 'WhatsApp').getAttribute('data-copy'), '+1 555 0100', 'WhatsApp copies the raw value');
assert.equal(copyButtonFor(1, '邮箱').getAttribute('data-copy'), 'one@example.com', 'email copies the raw value');
assert.equal(copyButtonFor(1, '邮箱').closest('.cw-pemail-line').querySelector('a').getAttribute('href'), 'mailto:one@example.com', 'email stays a mailto link');
assert.equal(row(1).querySelector('a.cw-contact-whatsapp').getAttribute('href'), 'https://wa.me/15550100', 'WhatsApp stays a wa.me link');
assert.equal(copyButtons(1).length, 3, 'one copy button each for email, phone and WhatsApp');

assert.equal(copyButtonFor(6, '电话').getAttribute('data-copy'), '4079826202 / 4074918886', 'plain-text phone still has a copy button');
assert.equal(copyButtonFor(16, 'LinkedIn'), null, 'LinkedIn has no copy button');
assert.equal(copyButtonFor(16, '电话'), null, 'absent phone has no copy button');
assert.equal(copyButtons(16).length, 0, 'contact with only plain LinkedIn has no copy buttons');
assert.equal(copyButtonFor(20, '邮箱') !== null, true, 'email copy button exists when email is present');
assert.equal(copyButtonFor(20, '电话'), null, 'no phone copy button without phone');

// Escape in data-copy attribute: value with quotes stays one attribute.
win.renderContacts([{ id: 30, name: '引号', email: 'a"b@example.com', phone: '+1 555 0100' }]);
assert.equal(copyButtonFor(30, '邮箱').getAttribute('data-copy'), 'a"b@example.com', 'quotes in email are preserved in data-copy');

// --- clicking copy: clipboard success shows the toast, primary link untouched ---
(async () => {
  const writes = [];
  const toasts = [];
  const originalToast = win.showToast;
  win.showToast = (message, type) => { toasts.push({ message, type }); };
  Object.defineProperty(win.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (text) => { writes.push(text); return Promise.resolve(); } },
  });
  win.isSecureContext = true;

  win.renderContacts([{ id: 1, name: '复制测试', email: 'one@example.com', phone: '+1 555 0100', whatsapp: '+1 555 0100', linkedin: 'https://www.linkedin.com/in/alice/' }]);
  copyButtonFor(1, '邮箱').click();
  copyButtonFor(1, '电话').click();
  copyButtonFor(1, 'WhatsApp').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(writes, ['one@example.com', '+1 555 0100', '+1 555 0100'], 'each copy button writes its own value');
  assert.equal(toasts.length, 3, 'a toast per copy');
  assert.ok(toasts.every((t) => t.message === '已复制' && t.type === 'success'), 'toast says 已复制');

  // Clipboard failure falls back to the app prompt with the value shown read-only.
  toasts.length = 0;
  Object.defineProperty(win.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: () => Promise.reject(new Error('denied')) },
  });
  let fallback = null;
  win.showAppPrompt = (options) => { fallback = options; return Promise.resolve(null); };
  copyButtonFor(1, '电话').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fallback, 'failed copy opens the manual copy prompt');
  assert.equal(fallback.value, '+1 555 0100', 'fallback prompt carries the value');
  assert.equal(fallback.readonly, true, 'fallback prompt is read-only');
  assert.equal(toasts.length, 0, 'no 已复制 toast when copy fails');

  // Real showToast path renders a toast node (re-check with the original function).
  win.showToast = originalToast;
  Object.defineProperty(win.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (text) => { writes.push(text); return Promise.resolve(); } },
  });
  copyButtonFor(1, 'WhatsApp').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const toastNode = doc.querySelector('#toastContainer .toast.success');
  assert.ok(toastNode && toastNode.textContent.indexOf('已复制') !== -1, 'visible toast says 已复制');

  // Editing form is unchanged: it still renders inputs, not copy buttons or links.
  win._editingContactId = 1;
  win.renderContacts([{ id: 1, name: '编辑中', email: 'one@example.com', phone: '+1 555 0100', whatsapp: '+1 555 0100', linkedin: 'https://www.linkedin.com/in/alice/' }]);
  const form = row(1) || doc.querySelector('#contactsList [data-contact-id="1"]');
  assert.ok(form.querySelector('.contact-edit-form'), 'edit form still renders');
  assert.equal(form.querySelector('.cw-copy'), null, 'edit form has no copy buttons');
  assert.equal(form.querySelector('a.cw-contact-phone'), null, 'edit form has no tel link');
  win._editingContactId = null;

  console.log('contact links check: OK');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
