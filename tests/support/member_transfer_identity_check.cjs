// Regression harness: the real member-transfer modal binds the selected
// customer's stable account_id from the admin list through submission.
//
// Three interface cases, all driven through openMemberTransfer /
// submitMemberTransfer in a real DOM:
//   1. A request whose response was lost replays with the same key and returns
//      the original receipt, without moving a same-name new customer that
//      reused the old local customer id.
//   2. A new submission from the stale list (old account_id, new key) is
//      rejected with a refresh message.
//   3. After refreshing the list, the same-name new customer (same local id,
//      different account_id) transfers independently with a fresh key.
//
// Run standalone (needs node + jsdom):
//   node tests/support/member_transfer_identity_check.cjs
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
  matches: false,
  media: '',
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
}));

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const NAME = '同名客户';
const COMPANY = '同公司';

function freshServer() {
  return {
    customers: {
      amy: [{ id: 7, name: NAME, company: COMPANY, account_id: ACCOUNT_A }],
      kelley: [],
    },
    receipts: new Map(),
    requests: [],
    dropNextResponse: false,
    reuseAfterMove: false,
  };
}

let server = freshServer();

function requestHash(customerId, body) {
  return JSON.stringify({
    owner: body.from_user,
    customer_id: Number(customerId),
    to_user: body.to_user,
    expected_account_id: body.expected_account_id || '',
  });
}

function moveAccount(accountId, toUser) {
  for (const member of Object.keys(server.customers)) {
    const index = server.customers[member].findIndex((item) => item.account_id === accountId);
    if (index >= 0) {
      const [customer] = server.customers[member].splice(index, 1);
      const newId = Math.max(0, ...server.customers[toUser].map((item) => Number(item.id))) + 1;
      server.customers[toUser].push(Object.assign({}, customer, { id: newId }));
      return { from: member, customer, newId };
    }
  }
  throw new Error('account not found: ' + accountId);
}

function addReplacementB() {
  server.customers.amy.push({ id: 7, name: NAME, company: COMPANY, account_id: ACCOUNT_B });
}

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

function handleTransfer(customerId, body) {
  server.requests.push({ customerId: Number(customerId), body: JSON.parse(JSON.stringify(body)) });
  const key = body.idempotency_key || '';
  const hash = requestHash(customerId, body);
  if (key && server.receipts.has(key)) {
    const receipt = server.receipts.get(key);
    if (receipt.hash !== hash) {
      return { status: 409, data: { error: '幂等键已用于其他转交请求' } };
    }
    return { status: 200, data: receipt.response };
  }
  const from = body.from_user;
  const list = server.customers[from] || [];
  const current = list.find((item) => Number(item.id) === Number(customerId));
  const expected = body.expected_account_id || '';
  if (expected && (!current || current.account_id !== expected)) {
    return { status: 409, data: { error: '客户列表已变化，该编号已属于其他客户，请刷新客户列表后重试' } };
  }
  if (!current) return { status: 404, data: { error: '客户不存在' } };
  const moved = moveAccount(current.account_id, body.to_user);
  if (server.reuseAfterMove) {
    server.reuseAfterMove = false;
    addReplacementB();
  }
  const response = { message: '客户已转移给 ' + body.to_user, customer_id: moved.newId };
  if (key) server.receipts.set(key, { hash, response });
  const drop = server.dropNextResponse;
  server.dropNextResponse = false;
  return { status: 200, data: response, drop };
}

win.fetch = async function (url, options) {
  const pathname = String(url);
  const method = String((options && options.method) || 'GET').toUpperCase();
  if (pathname === '/api/version') return jsonResponse(200, {});
  if (pathname === '/api/auth/users') {
    return jsonResponse(200, { users: [{ id: 'amy', name: 'Amy' }, { id: 'kelley', name: 'Kelley' }] });
  }
  const listMatch = pathname.match(/^\/api\/admin\/members\/([^/]+)\/customers$/);
  if (listMatch && method === 'GET') {
    const member = decodeURIComponent(listMatch[1]);
    return jsonResponse(200, { member, customers: (server.customers[member] || []).map((item) => Object.assign({}, item)) });
  }
  const transferMatch = pathname.match(/^\/api\/customers\/(\d+)\/transfer$/);
  if (transferMatch && method === 'POST') {
    const result = handleTransfer(transferMatch[1], JSON.parse(options.body));
    if (result.drop) throw new Error('simulated lost response');
    return jsonResponse(result.status, result.data);
  }
  return jsonResponse(200, {});
};

win.eval(script);
win.showAppConfirm = async () => true;
win.loadTeamMembers = () => {};
const toasts = [];
win.showToast = (message, type) => { toasts.push({ message, type }); };

function lastToast() { return toasts[toasts.length - 1] || null; }
function listRows() { return Array.from(doc.querySelectorAll('#memberTransferList input[data-transfer-customer]')); }

async function openList() {
  await win.openMemberTransfer('amy');
  const target = doc.getElementById('memberTransferTarget');
  target.value = 'kelley';
  assert.equal(target.value, 'kelley', 'target member should be selectable');
  assert.equal(listRows().length, 1, 'amy list should show exactly one customer');
  assert.match(doc.getElementById('memberTransferList').textContent, /同名客户/);
}

async function main() {
  console.log('scenario 1: 旧请求同键重放返回原回执，不移动复用编号的新客户');
  server = freshServer();
  server.dropNextResponse = true;
  server.reuseAfterMove = true;
  await openList();
  await win.submitMemberTransfer();
  assert.equal(lastToast().type, 'error', 'lost response must surface as failure');
  assert.match(lastToast().message, /1 个失败/);
  assert.equal(server.requests.length, 1);
  const firstBody = server.requests[0].body;
  assert.equal(firstBody.from_user, 'amy');
  assert.equal(firstBody.to_user, 'kelley');
  assert.equal(firstBody.expected_account_id, ACCOUNT_A, 'modal must send the selected account_id');
  assert.ok(firstBody.idempotency_key, 'modal must send an idempotency key');
  assert.equal(server.receipts.size, 1);
  assert.deepEqual(server.customers.kelley.map((item) => item.account_id), [ACCOUNT_A]);
  assert.deepEqual(server.customers.amy.map((item) => [item.id, item.account_id]), [[7, ACCOUNT_B]]);

  await win.submitMemberTransfer();
  assert.equal(lastToast().type, 'success', 'same-key replay should succeed: ' + JSON.stringify(lastToast()));
  assert.match(lastToast().message, /已转交 1 个客户/);
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[1].body.idempotency_key, firstBody.idempotency_key, 'pending key is reused for the same account');
  assert.equal(server.requests[1].body.expected_account_id, ACCOUNT_A);
  assert.equal(server.receipts.size, 1, 'replay must not create another receipt');
  assert.deepEqual(server.customers.kelley.map((item) => item.account_id), [ACCOUNT_A]);
  assert.deepEqual(server.customers.amy.map((item) => [item.id, item.account_id]), [[7, ACCOUNT_B]]);

  console.log('scenario 2: 旧列表编号已换人时，新提交被拒绝并要求刷新');
  server = freshServer();
  await openList();
  const externalMoved = moveAccount(ACCOUNT_A, 'kelley');
  server.receipts.set('other-actor-key', {
    hash: requestHash(7, { from_user: 'amy', to_user: 'kelley', expected_account_id: ACCOUNT_A }),
    response: { message: '客户已转移给 kelley', customer_id: externalMoved.newId },
  });
  addReplacementB();
  await win.submitMemberTransfer();
  assert.equal(lastToast().type, 'error');
  assert.match(lastToast().message, /刷新客户列表/);
  assert.equal(server.requests.length, 1);
  const staleBody = server.requests[0].body;
  assert.equal(staleBody.expected_account_id, ACCOUNT_A, 'stale list still names the old account');
  assert.ok(staleBody.idempotency_key && staleBody.idempotency_key !== 'other-actor-key');
  assert.equal(server.receipts.size, 1, 'rejected stale request must not write a receipt');
  assert.deepEqual(server.customers.kelley.map((item) => item.account_id), [ACCOUNT_A]);
  assert.deepEqual(server.customers.amy.map((item) => [item.id, item.account_id]), [[7, ACCOUNT_B]]);

  console.log('scenario 3: 刷新列表后同名新客户以不同 account_id 独立转交');
  server = freshServer();
  server.dropNextResponse = true;
  server.reuseAfterMove = true;
  await openList();
  await win.submitMemberTransfer();
  assert.equal(lastToast().type, 'error', 'lost response leaves the pending key for A');
  assert.equal(server.requests.length, 1);
  const lostBody = server.requests[0].body;
  assert.equal(lostBody.expected_account_id, ACCOUNT_A);
  assert.equal(server.receipts.size, 1);
  assert.deepEqual(server.customers.kelley.map((item) => item.account_id), [ACCOUNT_A]);
  assert.deepEqual(server.customers.amy.map((item) => [item.id, item.account_id]), [[7, ACCOUNT_B]]);

  // Reopen the list after the lost response: B has the same id/name/company
  // but a different account_id, so the modal must use a fresh key and bind B.
  await openList();
  await win.submitMemberTransfer();
  assert.equal(lastToast().type, 'success', 'refreshed same-name customer should transfer: ' + JSON.stringify(lastToast()));
  assert.match(lastToast().message, /已转交 1 个客户/);
  assert.equal(server.requests.length, 2);
  const freshBody = server.requests[1].body;
  assert.equal(freshBody.expected_account_id, ACCOUNT_B, 'refreshed list must bind the new account_id');
  assert.ok(freshBody.idempotency_key && freshBody.idempotency_key !== lostBody.idempotency_key,
    'same-name new customer must not reuse the old account key');
  assert.equal(server.receipts.size, 2, 'old and new customers keep independent receipts');
  assert.deepEqual(server.customers.kelley.map((item) => item.account_id).sort(), [ACCOUNT_A, ACCOUNT_B].sort());
  assert.equal(server.customers.amy.length, 0);

  console.log('member transfer identity regression: OK');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
