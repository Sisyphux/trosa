// Regression harness: date inputs read and edit as Chinese dates.
//
// The native <input type=date> shows mm/dd/yyyy (and a native English value
// while focused) when the browser UI language is English. The overlay added in
// app.js keeps the Chinese date on top at all times, makes the native text
// transparent, and edits year / month / day segments with the keyboard.
// This harness pins:
//   * every static date input is wrapped once, with Chinese text and no
//     "mm/dd/yyyy" anywhere — focused or not;
//   * typing digits edits the active segment (day by default on a filled field,
//     year first on an empty one), ←→ switch segments, ↑↓ step, Backspace clears;
//   * an invalid or partial draft leaves the native value empty, never a broken
//     string;
//   * the change events reach existing handlers (save label, chips, hints);
//   * programmatic writes (chips, scripts, reset) keep the Chinese text in step;
//   * a dynamically rendered dialogue suggestion date input is wrapped too;
//   * focus stays on the native input (Tab order and modal focus trap unchanged).
//
// Run standalone (needs node + jsdom):
//   node tests/support/date_input_check.cjs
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
const script = require('./app_scripts.cjs').readAppScripts();

const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
const win = dom.window;
const doc = win.document;
win.matchMedia = win.matchMedia || (() => ({
  matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
}));
win.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
win.eval(script);
win._motionReduced = true;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let failures = 0;
function check(label, body) {
  return Promise.resolve()
    .then(body)
    .then(() => console.log('  ok   - ' + label))
    .catch((error) => {
      failures += 1;
      console.log('  FAIL - ' + label + '\n         ' + error.message);
    });
}

const shown = (input) => (input && input._zhDateText ? input._zhDateText.textContent : '');
const activeSeg = (input) => {
  const seg = input._zhDateText && input._zhDateText.querySelector('.zh-date-seg.is-active');
  return seg ? seg.getAttribute('data-seg') : '';
};

function focusInput(input) {
  input.focus();
  input.dispatchEvent(new win.Event('focus'));
}
function blurInput(input) {
  input.blur();
  input.dispatchEvent(new win.FocusEvent('focusout'));
}
function key(input, keyName, extra) {
  input.dispatchEvent(new win.KeyboardEvent('keydown', Object.assign({ key: keyName, bubbles: true, cancelable: true }, extra || {})));
}
function type(input, text) {
  for (const ch of String(text)) key(input, ch);
}

(async function main() {
  console.log('scenario: 每个日期输入都包了一层中文日期');

  await check('14 个静态日期输入都被包好，各有中文文字节点', () => {
    const inputs = Array.from(doc.querySelectorAll('input[type="date"]'));
    assert.equal(inputs.length, 14);
    for (const input of inputs) {
      assert.ok(input._zhDateBound, input.id + ' not bound');
      assert.ok(input._zhDateWrap && input._zhDateWrap.classList.contains('zh-date'), input.id + ' wrapper missing');
      assert.ok(input._zhDateText && input._zhDateWrap.contains(input._zhDateText), input.id + ' text missing');
      assert.equal(input._zhDateText.getAttribute('aria-hidden'), 'true');
    }
  });

  await check('空日期显示“选择日期”，有值显示“2026年11月30日”', () => {
    const next = doc.getElementById('inboxReplyNextDate');
    assert.equal(shown(next), '选择日期');
    assert.ok(next._zhDateWrap.classList.contains('is-empty'));
    const date = doc.getElementById('inboxReplyDate');
    date.value = '2026-11-30';
    assert.equal(shown(date), '2026年11月30日');
    assert.equal(date.value, '2026-11-30');
    assert.equal(date._zhDateWrap.classList.contains('is-empty'), false);
  });

  await check('聚焦编辑时中文仍然显示（不再让出原生控件）', () => {
    const date = doc.getElementById('inboxReplyDate');
    focusInput(date);
    assert.ok(date._zhDateWrap.classList.contains('is-editing'));
    assert.match(shown(date), /^2026年11月30日$/);
    assert.deepEqual(
      Array.from(date._zhDateText.querySelectorAll('.zh-date-seg')).map((seg) => seg.textContent),
      ['2026', '11', '30']);
    // Filled field starts on the day segment.
    assert.equal(activeSeg(date), 'd');
    assert.equal(date.value, '2026-11-30');
  });

  await check('有值时光标默认在“日”：直接输入数字改日，change 到达现有监听', () => {
    const date = doc.getElementById('inboxReplyDate');
    const changes = [];
    const onChange = () => changes.push(date.value);
    date.addEventListener('change', onChange);
    focusInput(date);
    type(date, '05');
    assert.equal(date.value, '2026-11-05');
    assert.equal(shown(date), '2026年11月5日');
    assert.deepEqual(changes, ['2026-11-05']);
    date.removeEventListener('change', onChange);
  });

  await check('←→ 换段，改月 / 改年都写回 ISO 值；月份输完自动跳到日', () => {
    const date = doc.getElementById('inboxReplyDate');
    focusInput(date);
    assert.equal(activeSeg(date), 'd');
    key(date, 'ArrowLeft');
    assert.equal(activeSeg(date), 'm');
    type(date, '12');
    assert.equal(date.value, '2026-12-05');
    assert.equal(activeSeg(date), 'd', 'month commit advances to day');
    key(date, 'ArrowLeft');
    key(date, 'ArrowLeft');
    assert.equal(activeSeg(date), 'y');
    type(date, '2027');
    assert.equal(date.value, '2027-12-05');
    assert.equal(shown(date), '2027年12月5日');
  });

  await check('空日期从年开始输入：2027 / 3 / 15 得到 2027-03-15', () => {
    const date = doc.getElementById('inboxReplyDate');
    const changes = [];
    const onChange = () => changes.push(date.value);
    date.addEventListener('change', onChange);
    blurInput(date);
    date.value = '';
    assert.equal(shown(date), '选择日期');
    focusInput(date);
    assert.equal(activeSeg(date), 'y');
    type(date, '2027');
    assert.equal(date.value, '');
    assert.equal(activeSeg(date), 'm');
    type(date, '3');
    assert.equal(activeSeg(date), 'd');
    type(date, '15');
    assert.equal(date.value, '2027-03-15');
    assert.equal(shown(date), '2027年3月15日');
    assert.deepEqual(changes, ['2027-03-15']);
    date.removeEventListener('change', onChange);
  });

  await check('只填一部分时不写坏值：原生值为空', () => {
    const date = doc.getElementById('inboxReplyDate');
    date.value = '';
    focusInput(date);
    type(date, '2027');
    type(date, '3');
    assert.equal(date.value, '');
    blurInput(date);
    assert.equal(date.value, '');
    assert.equal(shown(date), '选择日期');
  });

  await check('↑↓ 按段加减：日跨月、月跨年、年直接加', () => {
    const date = doc.getElementById('inboxReplyDate');
    blurInput(date);
    date.value = '2026-02-27';
    focusInput(date);
    assert.equal(activeSeg(date), 'd');
    key(date, 'ArrowUp');
    assert.equal(date.value, '2026-02-28');
    key(date, 'ArrowUp');
    assert.equal(date.value, '2026-03-01', 'day rolls over into next month');
    key(date, 'ArrowDown');
    assert.equal(date.value, '2026-02-28');
    date.value = '2026-12-10';
    focusInput(date);
    key(date, 'ArrowLeft');
    assert.equal(activeSeg(date), 'm');
    key(date, 'ArrowUp');
    assert.equal(date.value, '2027-01-10', 'month wraps and year increments');
    key(date, 'ArrowDown');
    assert.equal(date.value, '2026-12-10');
    key(date, 'ArrowDown');
    assert.equal(date.value, '2026-11-10');
    key(date, 'ArrowLeft');
    assert.equal(activeSeg(date), 'y');
    key(date, 'ArrowUp');
    assert.equal(date.value, '2027-11-10');
    key(date, 'ArrowDown');
    assert.equal(date.value, '2026-11-10');
  });

  await check('Backspace 清除当前段；全部清空后原生值为空', () => {
    const date = doc.getElementById('inboxReplyDate');
    date.value = '2026-08-09';
    focusInput(date);
    key(date, 'Backspace');
    assert.equal(date.value, '');
    const blankDay = date._zhDateText.querySelector('.zh-date-seg[data-seg="d"]');
    assert.ok(blankDay.classList.contains('is-blank'), 'blank day segment marked');
    assert.equal(blankDay.textContent, '');
    assert.equal(date._zhDateText.querySelector('.zh-date-seg[data-seg="y"]').textContent, '2026');
    assert.equal(date._zhDateText.querySelector('.zh-date-seg[data-seg="m"]').textContent, '8');
    blurInput(date);
    assert.equal(date.value, '');
    assert.equal(shown(date), '选择日期');
  });

  await check('非法日（2 月 31 日）夹到 2 月 28 日', () => {
    const date = doc.getElementById('inboxReplyDate');
    blurInput(date);
    date.value = '2026-01-31';
    focusInput(date);
    key(date, 'ArrowLeft');
    assert.equal(activeSeg(date), 'm');
    type(date, '02');
    assert.equal(date.value, '2026-02-28');
    assert.equal(shown(date), '2026年2月28日');
  });

  await check('全角数字也能输入', () => {
    const date = doc.getElementById('inboxReplyDate');
    blurInput(date);
    date.value = '2026-03-07';
    focusInput(date);
    type(date, '１２');
    assert.equal(date.value, '2026-03-12');
  });

  await check('paste 2026-10-20 或 2026年10月20日 设置值', () => {
    const date = doc.getElementById('inboxReplyDate');
    blurInput(date);
    date.value = '2026-03-07';
    focusInput(date);
    const event = new win.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => '2026年10月20日' } });
    date.dispatchEvent(event);
    assert.equal(date.value, '2026-10-20');
    assert.equal(shown(date), '2026年10月20日');
  });

  await check('blur 后退出编辑态，文字保持中文', () => {
    const date = doc.getElementById('inboxReplyDate');
    blurInput(date);
    assert.equal(date._zhDateWrap.classList.contains('is-editing'), false);
    assert.equal(shown(date), '2026年10月20日');
    assert.equal(activeSeg(date), '');
  });

  await check('焦点仍在原生 input 上，Tab 顺序和焦点陷阱不变', () => {
    const date = doc.getElementById('inboxReplyDate');
    focusInput(date);
    assert.equal(doc.activeElement, date);
    win.openModal('inboxReplyModal');
    const focusables = win.modalFocusableElements(doc.getElementById('inboxReplyModal'));
    assert.ok(focusables.includes(date), 'date input remains focusable');
    assert.ok(!focusables.some((el) => el.classList && el.classList.contains('zh-date-text')), 'overlay is not focusable');
    win.closeModal('inboxReplyModal', true);
  });

  console.log('scenario: 记录沟通弹层（下一步日期、chip、保存按钮文案）');

  await check('下一步日期输入走键盘编辑后，保存按钮变成“保存并安排下一步”', () => {
    const modal = doc.getElementById('inboxReplyModal');
    win.openModal('inboxReplyModal');
    win.resetInboxReplyNextStep(true);
    const next = doc.getElementById('inboxReplyNextDate');
    const task = doc.getElementById('inboxReplyNextTask');
    task.value = '发报价';
    next.value = '2026-10-20';
    win.updateInboxReplySaveLabel();
    assert.equal(doc.getElementById('saveInboxReplyButton').textContent, '保存并安排下一步');
    focusInput(next);
    type(next, '25');
    assert.equal(next.value, '2026-10-25');
    assert.equal(shown(next), '2026年10月25日');
    assert.equal(win.inboxReplyNextStep().date, '2026-10-25');
    blurInput(next);
    win.closeModal('inboxReplyModal', true);
    modal.classList.remove('show');
  });

  await check('7 天 chip 写值后聚焦中/失焦时文字都同步', async () => {
    const next = doc.getElementById('inboxReplyNextDate');
    next.value = '2026-10-20';
    focusInput(next);
    win.setInboxReplyNextDate(7, doc.querySelector('#communicationConfirmNext .task-date-choices button'));
    assert.match(next.value, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(shown(next), /^\d{4}年\d{1,2}月\d{1,2}日$/);
    assert.equal(next._zhDateWrap.classList.contains('is-editing'), true);
    blurInput(next);
    assert.equal(shown(next), win.zhDateFieldText(next.value));
  });

  await check('沟通日期在聚焦中从外部改值（日期选择器）时文字跟着变', () => {
    const date = doc.getElementById('inboxReplyDate');
    date.value = '2026-11-30';
    focusInput(date);
    date.value = '2026-12-01';
    date.dispatchEvent(new win.Event('input', { bubbles: true }));
    date.dispatchEvent(new win.Event('change', { bubbles: true }));
    assert.equal(shown(date), '2026年12月1日');
    assert.equal(date.value, '2026-12-01');
    blurInput(date);
  });

  await check('必填校验和错误状态仍挂在原生 input 上', () => {
    const date = doc.getElementById('inboxReplyDate');
    win.setFieldInlineError('inboxReplyDate', 'inboxReplyNextError', '请选择日期');
    assert.equal(date.getAttribute('aria-invalid'), 'true');
    assert.ok(date.classList.contains('is-invalid'));
    win.setFieldInlineError('inboxReplyDate', 'inboxReplyNextError', '');
    assert.equal(date.hasAttribute('aria-invalid'), false);
    assert.equal(date.classList.contains('is-invalid'), false);
  });

  console.log('scenario: 添加客户弹层');

  await check('添加客户弹层的“下次跟进”初始显示选择日期，键盘输入后为中文', () => {
    win.openAddCustomerModal();
    const next = doc.getElementById('addExistNextFollow');
    assert.equal(next.value, '');
    assert.equal(shown(next), '选择日期');
    focusInput(next);
    type(next, '20261130');
    assert.equal(next.value, '2026-11-30');
    assert.equal(shown(next), '2026年11月30日');
    blurInput(next);
    assert.equal(shown(next), '2026年11月30日');
    win.closeModal('addCustomerModal', true);
  });

  await check('重新打开添加客户弹层时清空日期和文字', () => {
    win.openAddCustomerModal();
    const next = doc.getElementById('addExistNextFollow');
    assert.equal(next.value, '');
    assert.equal(shown(next), '选择日期');
    win.closeModal('addCustomerModal', true);
  });

  console.log('scenario: 动态渲染的对话建议日期输入');

  await check('对话建议卡片渲染后，其中的发出日期也被包成中文日期', () => {
    const suggestions = [{ id: 's1', type: 'communication', status: 'pending', payload: { content: '发了报价', channel: '邮件', sent_at: '2026-10-20' } }];
    const html2 = win.renderDialogueSuggestionsHtml(suggestions);
    const host = doc.createElement('div');
    host.innerHTML = html2;
    doc.body.appendChild(host);
    win.syncAllZhDateFields();
    const input = host.querySelector('input[type="date"]');
    assert.ok(input && input._zhDateBound, 'dynamic date input is bound');
    assert.equal(shown(input), '2026年10月20日');
    assert.equal(input.value, '2026-10-20');
    host.remove();
  });

  await check('zhDateFieldText 保持原样（其他脚本依赖）', () => {
    assert.equal(win.zhDateFieldText('2026-11-30'), '2026年11月30日');
    assert.equal(win.zhDateFieldText(''), '选择日期');
  });

  await tick();
  if (failures) {
    console.error('\ndate input regression: ' + failures + ' check(s) failed');
    process.exit(1);
  }
  console.log('\ndate input regression: OK');
  process.exit(0);
})();
