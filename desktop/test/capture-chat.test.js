'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCaptureChat } = require('../src/capture-chat');
const id = '12345678-1234-1234-1234-123456789abc';
const sid = 'abcdefab-1234-1234-1234-123456789abc';
const thread = { id, subject: 'customer:7', revision: 2, status: 'open', messages: Array.from({ length: 25 }, (_, i) => ({ id: String(i), role: 'human', text: 'x' })) };
function fixture(handler) {
  const calls = [];
  const session = { fetch: async (url, options) => {
    calls.push({ url, options });
    const result = await handler(url, options, calls);
    if (result instanceof Error) throw result;
    return { ok: (result.status || 200) < 400, status: result.status || 200, text: async () => JSON.stringify(result.body || {}) };
  } };
  return { chat: createCaptureChat(session, 'https://example.test'), calls };
}
test('load reads only and caps messages; poll unchanged', async () => {
  const { chat, calls } = fixture(async url => ({ body: url.includes('?status=') ? { threads: [thread] } : url.endsWith('?brief=1') ? { thread: { id, revision: 2 } } : url.endsWith('/suggestions') ? { suggestions: [] } : { thread } }));
  const result = await chat('load', { customerId: 7 });
  assert.equal(result.thread.messages.length, 20);
  assert.equal(result.thread.messages[0].id, '5');
  assert.deepEqual(await chat('poll', { customerId: 7, threadId: id, revision: 2 }), { ok: true, unchanged: true });
  assert.ok(calls.every(c => !c.options.method));
});
test('missing thread never creates; foreign thread rejected', async () => {
  const a = fixture(async () => ({ body: { threads: [] } }));
  assert.equal((await a.chat('load', { customerId: 7 })).thread, null);
  assert.equal(a.calls.length, 1);
  const b = fixture(async () => ({ body: { thread: { ...thread, subject: 'customer:8' } } }));
  assert.equal((await b.chat('send', { customerId: 7, threadId: id, revision: 2, status: 'open', text: 'hi', key: 'k' })).code, 'customer_mismatch');
});
test('retry preserves message and uploaded file on timeout', async () => {
  let sends = 0;
  const { chat, calls } = fixture(async url => {
    if (url.endsWith('/uploads')) return { body: { file_object_id: 'file-1' } };
    if (url.endsWith('/reply')) { sends++; return sends === 1 ? new Error('timeout') : { body: { thread } }; }
    return { body: { thread } };
  });
  const args = { customerId: 7, threadId: id, revision: 2, status: 'open', text: 'hello', key: 'k', image: 'data:image/png;base64,YWJj' };
  assert.equal((await chat('send', args)).code, 'network_error');
  assert.equal((await chat('send', args)).ok, true);
  assert.equal(calls.filter(c => c.url.endsWith('/uploads')).length, 1);
  const bodies = calls.filter(c => c.url.endsWith('/reply')).map(c => c.options.body);
  assert.equal(bodies[0], bodies[1]);
  assert.equal((await chat('send', { ...args, text: 'different' })).code, 'idempotency_conflict');
});
test('suggestions require allowed type and decision key', async () => {
  const { chat } = fixture(async url => ({ body: url.endsWith('/suggestions') ? { suggestions: [{ id: sid, type: 'task' }] } : url.endsWith('/decision') ? { suggestion: { id: sid } } : { thread } }));
  const result = await chat('decide', { customerId: 7, threadId: id, suggestionId: sid, action: 'confirm', payload: { title: 'todo' }, key: 'decision' });
  assert.equal(result.ok, true);
  assert.equal(result.suggestion.id, sid);
});
test('archived conversation resumes with a bounded excerpt and no transcript', async () => {
  const { chat, calls } = fixture(async url => url.endsWith('/suggestions') ?
    new Error('suggestions unavailable') : { body: url.includes('?status=') ? { threads:[thread] } : {thread:{...thread,status:'closed'}} });
  const data = await chat('load',{customerId:7});
  assert.equal(data.thread.status,'closed');
  assert.equal(calls.length,2);
  assert.equal((await chat('suggestions',{customerId:7,threadId:id,revision:2})).code,'network_error');
  const q = {customerId:7, threadId:id, revision:2, status:'closed', text:'解释一下', key:'resume', quote:{text:'x'.repeat(500)}};
  assert.equal((await chat('send',{...q,key:'oversize',quote:{text:'x'.repeat(501)}})).ok,false);
  assert.equal((await chat('send',q)).ok,true);
  const posts = calls.filter(c => c.options.method === 'POST');
  assert.equal(posts.length,1);
  assert.ok(posts[0].url.endsWith('/resume'));
  assert.deepEqual(JSON.parse(posts[0].options.body),{text:q.text,seen_revision:2,idempotency_key:q.key,quote:q.quote});
});
test('new customer opens on first send only, identical retry remains one reply', async () => {
  const {chat,calls}=fixture(async url => ({body:url.includes('?status=') ? {threads:[]} : {thread}}));
  await chat('load',{customerId:7});
  const q={customerId:7,text:'待办有哪些',key:'first'};
  await chat('send',q);
  await chat('send',q);
  assert.deepEqual(calls.filter(c=>c.options.method==='POST').map(c=>new URL(c.url).pathname),
    ['/api/inbox/customers/7/thread','/api/inbox/threads/'+id+'/reply']);
});

test('slow suggestions do not hold up a reply and only the requested customer and thread are returned', async () => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const {chat,calls} = fixture(async url => {
    if (url.endsWith('/suggestions')) return delayed;
    if (url.includes('?status=')) return {body:{threads:[thread]}};
    return {body:{thread}};
  });
  const args = {customerId:7,threadId:id,revision:2};
  assert.ok((await chat('load',{customerId:7})).ok);
  assert.equal(calls.length,2);
  const pending = chat('suggestions',args);
  const sent = await chat('send',{...args,text:'hello',status:'open',key:'while-pending'});
  assert.ok(sent.ok);
  const item = {id:sid,status:'pending',customer_id:7,thread_id:id};
  release({body:{suggestions:[item,{...item,customer_id:8},{...item,thread_id:sid},{...item,status:'ignored'}]}});
  assert.deepEqual(await pending,{ok:true,threadId:id,revision:2,suggestions:[item]});
  assert.equal((await chat('suggestions',{...args,customerId:8})).code,'customer_mismatch');
  assert.equal(calls.filter(c=>c.url.endsWith('/suggestions')).length,1);
});
test('poll rejects another thread or an older version, including after brief check', async () => {
  const args = {customerId:7,threadId:id,revision:2};
  for (const response of [{...thread,id:sid,revision:3},thread]) {
    const {chat} = fixture(async url => ({body:{thread:url.endsWith('?brief=1') ? {...thread,revision:3} : response}}));
    assert.equal((await chat('poll',args)).ok,false);
  }
  const {chat} = fixture(async url=>({body:{thread:url.endsWith('?brief=1') ? {...thread,revision:1} : thread}}));
  assert.equal((await chat('poll',args)).code,'invalid_response');
});
test('decision errors carry the HTTP status so the window can spot stale cards', async () => {
  for (const [status, code, message] of [[409, 'suggestion_already_consumed', '建议已经被处理'], [404, 'not_found', '待办不存在或已完成']]) {
    const { chat } = fixture(async url => url.endsWith('/decision')
      ? { status, body: { error: { code, message } } }
      : url.endsWith('/suggestions') ? { body: { suggestions: [{ id: sid, type: 'task' }] } }
      : { body: { thread } });
    const result = await chat('decide', { customerId: 7, threadId: id, suggestionId: sid, action: 'confirm', payload: { title: 'x' }, key: 'k' });
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(result.status, status);
    assert.equal(result.error, message);
  }
});

// --- 小窗对话（quick-capture/chat.js）行为测试：用轻量 DOM 桩驱动真实脚本 ---
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { names.forEach(name => this.set.add(name)); }
  remove(...names) { names.forEach(name => this.set.delete(name)); }
  contains(name) { return this.set.has(name); }
  toggle(name, force) {
    const on = force === undefined ? !this.set.has(name) : !!force;
    if (on) this.set.add(name); else this.set.delete(name);
    return on;
  }
}
class FakeElement {
  constructor(tag, document) {
    this.tagName = tag.toUpperCase();
    this._tag = tag.toLowerCase();
    this.ownerDocument = document;
    this.children = [];
    this.attributes = new Map();
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = { setProperty() {} };
    this.hidden = this.disabled = this.readOnly = this.checked = false;
    this.value = this._text = '';
    this.scrollTop = this.scrollHeight = this.clientHeight = 0;
  }
  get textContent() {
    return this._text + this.children.map(child => typeof child === 'string' ? child : child.textContent).join('');
  }
  set textContent(value) { this.children = []; this._text = String(value == null ? '' : value); }
  append(...nodes) { for (const node of nodes) this.children.push(node); }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = [...nodes]; this._text = ''; }
  removeAttribute(name) { this.attributes.delete(name); if (name === 'src') this.src = ''; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.attributes.has(name) : !!force;
    if (on) this.attributes.set(name, ''); else this.attributes.delete(name);
    return on;
  }
  get firstElementChild() { return this.children.find(child => child instanceof FakeElement) || null; }
  _query(selector) {
    const tag = selector.toLowerCase();
    const found = [];
    const walk = el => {
      for (const child of el.children) {
        if (!(child instanceof FakeElement)) continue;
        if (child._tag === tag) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this._query(selector)[0] || null; }
  querySelectorAll(selector) { return this._query(selector); }
  addEventListener(type, fn) { this._events ||= new Map(); this._events.set(type, [...(this._events.get(type) || []), fn]); }
  removeEventListener() {}
  dispatch(type, event) { for (const fn of this._events?.get(type) || []) fn(event || {}); }
  contains(node) { return node === this || this.children.some(child => child instanceof FakeElement && child.contains(node)); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  blur() {}
  cloneNode() {
    const clone = new FakeElement(this._tag, this.ownerDocument);
    clone._text = this._text;
    clone.attributes = new Map(this.attributes);
    return clone;
  }
  scrollIntoView() {}
}
class FakeDocument {
  constructor() {
    this.elements = new Map();
    this.body = new FakeElement('body', this);
    this.hidden = false;
    this.activeElement = null;
    this._events = new Map();
    this._build();
  }
  _el(tag, id, parent) {
    const el = new FakeElement(tag, this);
    if (id) this.elements.set(id, el);
    if (parent) parent.append(el);
    return el;
  }
  _build() {
    ['reader', 'chatLog', 'chatInput', 'contextToggle', 'columnDivider', 'timelineLabel', 'chatSend',
      'chatComposer', 'chatPaste', 'manualMode', 'customerSearch', 'content'].forEach(id => this._el('div', id));
    const status = this._el('div', 'chatStatus');
    this._el('span', '', status);
    this._el('button', '', status);
    const quote = this._el('div', 'chatQuote');
    this._el('span', '', quote);
    this._el('button', '', quote);
    const image = this._el('div', 'chatImage');
    this._el('img', '', image);
    this._el('button', '', image);
    const find = this._el('button', 'find');
    this._el('span', '', find);
    const paste = this._el('button', 'pasteImage');
    this._el('svg', '', paste);
    this._el('form', 'form');
    this._el('input', 'question');
    this._el('h1', '__h1');
  }
  createElement(tag) { return new FakeElement(tag, this); }
  getElementById(id) { return this.elements.get(id) || null; }
  querySelector(selector) { return selector === 'h1' ? this.elements.get('__h1') : null; }
  addEventListener(type, fn) { this._events.set(type, [...(this._events.get(type) || []), fn]); }
  dispatch(type, event) { for (const fn of this._events.get(type) || []) fn(event || {}); }
}
function chatHarness(handler) {
  const calls = [], savedHandlers = [];
  const doc = new FakeDocument();
  const windowEvents = new Map();
  const win = {
    addEventListener(type, fn) { windowEvents.set(type, [...(windowEvents.get(type) || []), fn]); },
    dispatch(type, event) { for (const fn of windowEvents.get(type) || []) fn(event || {}); },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    innerWidth: 1000,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  };
  const cap = {
    chat: async (op, args) => { calls.push({ op, args }); return handler(op, args, calls); },
    readClipboardImage: async () => '',
    onCaptureSaved: fn => { savedHandlers.push(fn); return () => {}; },
  };
  const sandbox = {
    document: doc, window: win, matchMedia: win.matchMedia, innerWidth: 1000,
    localStorage: win.localStorage, getSelection: () => ({ anchorNode: null, focusNode: null, toString: () => '' }),
    crypto: { randomUUID: () => 'key-' + Math.random().toString(36).slice(2) },
    setTimeout, clearTimeout, console,
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'quick-capture', 'chat.js'), 'utf8');
  const captureConversation = vm.runInContext(source + '\n;captureConversation', vm.createContext(sandbox));
  const conv = captureConversation(cap, { load() {}, dismissSearch() { return false; }, find() {} },
    { busy: () => false, beforeSwitch() {} });
  return { conv, doc, win, calls, savedHandlers };
}
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const DTID = '12345678-1234-1234-1234-123456789abc';
const DSID = 'abcdefab-1234-1234-1234-123456789abc';
const CUSTOMER = { id: 7, name: 'Acme' };
const dthread = (revision = 2) => ({ id: DTID, subject: 'customer:7', status: 'open', awaiting: 'human', revision,
  messages: [{ role: 'human', text: 'base' }, { role: 'sela', text: 'answer' }] });
const taskCard = (over = {}) => ({ id: DSID, type: 'task', status: 'pending',
  payload: { title: 'Call buyer', due_date: '2026-01-05' }, ...over });
const logText = doc => doc.getElementById('chatLog').textContent;
const statusText = doc => doc.getElementById('chatStatus').querySelector('span').textContent;
const logButtons = doc => doc.getElementById('chatLog').querySelectorAll('button');
const buttonByText = (doc, text) => logButtons(doc).find(button => button.textContent.trim() === text);
async function openChat(handler) {
  const h = chatHarness(handler);
  h.conv.select(CUSTOMER, { facts: null }, null, false);
  await flush();
  return h;
}

test('sending a new message keeps pending suggestion cards and re-reads them', async () => {
  let suggestions = 0;
  const { conv, doc, calls } = await openChat(async (op, args) => {
    if (op === 'load') return { ok: true, thread: dthread(2) };
    if (op === 'suggestions') {
      suggestions++;
      return suggestions === 1
        ? { ok: true, threadId: DTID, revision: 2, suggestions: [taskCard()] }
        : { ok: false, code: 'network_error', error: '连接中断' };
    }
    if (op === 'send') return { ok: true, thread: { ...dthread(3),
      messages: [...dthread(3).messages, { role: 'human', text: '新消息' }] } };
    throw new Error('unexpected op ' + op);
  });
  assert.ok(logText(doc).includes('Call buyer'), 'initial suggestion card is shown');
  const input = doc.getElementById('chatInput');
  input.value = '新消息';
  input.oninput();
  await conv.send();
  await flush();
  assert.equal(calls.filter(call => call.op === 'send').length, 1);
  assert.ok(suggestions >= 2, 'suggestions are re-read after sending');
  assert.ok(logText(doc).includes('新消息'), 'sent message is rendered');
  assert.ok(logText(doc).includes('Call buyer'), 'pending card stays after a failed re-read');
  assert.ok(buttonByText(doc, '添加待办'), 'card action remains available');
  assert.equal(input.value, '', 'input is cleared after send');
});

test('sending re-reads suggestions and drops a card that is no longer pending', async () => {
  let suggestions = 0;
  const { conv, doc } = await openChat(async (op, args) => {
    if (op === 'load') return { ok: true, thread: dthread(2) };
    if (op === 'suggestions') {
      suggestions++;
      return { ok: true, threadId: DTID, revision: args.revision, suggestions: suggestions === 1 ? [taskCard()] : [] };
    }
    if (op === 'send') return { ok: true, thread: dthread(3) };
    throw new Error('unexpected op ' + op);
  });
  assert.ok(buttonByText(doc, '添加待办'));
  doc.getElementById('chatInput').value = 'next';
  doc.getElementById('chatInput').oninput();
  await conv.send();
  await flush();
  assert.ok(suggestions >= 2);
  assert.equal(buttonByText(doc, '添加待办'), undefined, 'fresh pending list is authoritative');
});

test('409 consumed suggestion reloads thread suggestions and resets deciding', async () => {
  let consumed = false;
  const decisions = [];
  const { doc } = await openChat(async (op, args) => {
    if (op === 'load') return { ok: true, thread: dthread(2) };
    if (op === 'suggestions') return { ok: true, threadId: DTID, revision: args.revision, suggestions: consumed ? [] : [taskCard()] };
    if (op === 'decide') {
      decisions.push(args.key);
      consumed = true;
      return { ok: false, code: 'suggestion_already_consumed', status: 409, error: '建议已经被处理' };
    }
    throw new Error('unexpected op ' + op);
  });
  const confirm = buttonByText(doc, '添加待办');
  assert.ok(confirm && !confirm.disabled);
  confirm.onclick();
  await flush();
  assert.equal(decisions.length, 1);
  assert.equal(buttonByText(doc, '添加待办'), undefined, 'consumed card is removed');
  assert.ok(logText(doc).includes('已经在别处处理'));
  assert.equal(doc.getElementById('chatSend').disabled, true, 'window is no longer deciding');
});

test('409 that reload still reports pending keeps card with explanation and a fresh retry key', async () => {
  const decisions = [];
  let calls = 0;
  const { doc } = await openChat(async (op, args) => {
    if (op === 'load') return { ok: true, thread: dthread(2) };
    if (op === 'suggestions') return { ok: true, threadId: DTID, revision: args.revision, suggestions: [taskCard()] };
    if (op === 'decide') {
      decisions.push(args.key);
      calls++;
      return calls === 1
        ? { ok: false, code: 'suggestion_already_consumed', status: 409, error: '建议已经被处理' }
        : { ok: true, suggestion: { id: DSID, status: 'confirmed' } };
    }
    throw new Error('unexpected op ' + op);
  });
  buttonByText(doc, '添加待办').onclick();
  await flush();
  assert.ok(statusText(doc).includes('已经在别处处理'));
  const retry = buttonByText(doc, '添加待办');
  assert.ok(retry && !retry.disabled, 'card button is usable again');
  retry.onclick();
  await flush();
  assert.equal(decisions.length, 2);
  assert.notEqual(decisions[0], decisions[1], 'stale error releases the old idempotency key');
});

test('404 reschedule target missing keeps the card with a clear message', async () => {
  const reschedule = taskCard({ payload: { title: 'Move follow-up', due_date: '2026-01-08', task_id: 42 } });
  const { doc } = await openChat(async (op, args) => {
    if (op === 'load') return { ok: true, thread: dthread(2) };
    if (op === 'suggestions') return { ok: true, threadId: DTID, revision: args.revision, suggestions: [reschedule] };
    if (op === 'decide') return { ok: false, code: 'not_found', status: 404, error: '待办不存在或已完成' };
    throw new Error('unexpected op ' + op);
  });
  buttonByText(doc, '保存改期').onclick();
  await flush();
  assert.ok(statusText(doc).includes('待办不存在或已完成'));
  const retry = buttonByText(doc, '保存改期');
  assert.ok(retry && !retry.disabled, 'card stays usable after target task disappeared');
});

test('404 removed suggestion drops the card and explains the refresh', async () => {
  let gone = false;
  const { doc } = await openChat(async (op, args) => {
    if (op === 'load') return { ok: true, thread: dthread(2) };
    if (op === 'suggestions') return { ok: true, threadId: DTID, revision: args.revision, suggestions: gone ? [] : [taskCard()] };
    if (op === 'decide') { gone = true; return { ok: false, code: 'not_found', status: 404, error: '建议不存在' }; }
    throw new Error('unexpected op ' + op);
  });
  buttonByText(doc, '添加待办').onclick();
  await flush();
  assert.equal(buttonByText(doc, '添加待办'), undefined);
  assert.ok(logText(doc).includes('已失效'));
});

test('network failure keeps the card and retries with the same idempotency key', async () => {
  const keys = [];
  let attempts = 0, consumed = false;
  const { doc } = await openChat(async (op, args) => {
    if (op === 'load') return { ok: true, thread: dthread(2) };
    if (op === 'suggestions') return { ok: true, threadId: DTID, revision: args.revision, suggestions: consumed ? [] : [taskCard()] };
    if (op === 'decide') {
      keys.push(args.key);
      attempts++;
      if (attempts === 1) return { ok: false, code: 'network_error', error: '网络或请求超时，结果可能已提交，请用原请求重试' };
      consumed = true;
      return { ok: true, suggestion: { id: DSID, status: 'confirmed' } };
    }
    throw new Error('unexpected op ' + op);
  });
  buttonByText(doc, '添加待办').onclick();
  await flush();
  assert.ok(buttonByText(doc, '添加待办'), 'card stays after a retryable failure');
  assert.ok(statusText(doc).includes('网络或请求超时'));
  buttonByText(doc, '添加待办').onclick();
  await flush();
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1], 'timeout retry reuses the original idempotency key');
  assert.equal(buttonByText(doc, '添加待办'), undefined);
});

test('visibility, focus and capture:saved re-read pending suggestions so undo restores cards', async () => {
  let pending = [taskCard()];
  let decideOk = false;
  const { doc, win, savedHandlers } = await openChat(async (op, args) => {
    if (op === 'load') return { ok: true, thread: dthread(2) };
    if (op === 'suggestions') return { ok: true, threadId: DTID, revision: args.revision, suggestions: pending };
    if (op === 'decide') { decideOk = true; pending = []; return { ok: true, suggestion: { id: DSID, status: 'confirmed' } }; }
    throw new Error('unexpected op ' + op);
  });
  assert.ok(buttonByText(doc, '添加待办'));
  buttonByText(doc, '添加待办').onclick();
  await flush();
  assert.equal(decideOk, true);
  assert.equal(buttonByText(doc, '添加待办'), undefined, 'confirmed card disappears locally');
  // 主窗口撤销后 pending 恢复：小窗重新可见时重读建议。
  pending = [taskCard()];
  doc.hidden = true;
  doc.dispatch('visibilitychange');
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  await flush();
  assert.ok(buttonByText(doc, '添加待办'), 'card restored after window becomes visible');
  // 焦点回归也会重读。
  pending = [];
  win.dispatch('focus');
  await flush();
  assert.equal(buttonByText(doc, '添加待办'), undefined, 'focus refresh sees removed card');
  // 主进程广播 capture:saved 时，只刷新匹配的客户。
  pending = [taskCard({ payload: { title: 'Follow up call', due_date: '2026-01-09' } })];
  assert.equal(savedHandlers.length, 1);
  savedHandlers[0](8, '', null, '');
  await flush();
  assert.equal(buttonByText(doc, '添加待办'), undefined, 'other customer event is ignored');
  savedHandlers[0](7, '', null, 'AI 建议已保存');
  await flush();
  assert.ok(logText(doc).includes('Follow up call'), 'matching customer refreshes suggestions');
});
