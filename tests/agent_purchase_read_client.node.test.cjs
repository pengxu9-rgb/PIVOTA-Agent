'use strict';

// src/services/agentPurchaseReadClient.js — get_order's read of the backend's rail-neutral purchase
// (`GET /agent/v2/commerce/purchases/{pp_id}`, pivota-backend docs/agent_purchases_routes.md), plus its
// production wiring in src/server.js. The backend is a STUBBED fetchImpl answering in the backend's own
// envelope shapes (the 404 envelope is the one ErrorHandlerMiddleware writes).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createAgentPurchaseReadClient,
  AGENT_PURCHASES_PATH,
} = require('../src/services/agentPurchaseReadClient');

const PID = 'pp_0123456789abcdef01234567';
const API_KEY = 'ak_agent_fixture';
const USER_JWT = 'eyJ.user.fixture';
const FULL_AUTH = () => ({ 'X-API-Key': API_KEY, 'X-Agent-User-JWT': USER_JWT });

const PURCHASE = {
  purchase_id: PID,
  rail: 'reap',
  executor: 'rail_managed',
  rail_purchase_id: 'rp_0123456789abcdef01234567',
  state: 'completed',
  rail_state: 'completed',
  order_reference: 'ord_merchant_1',
  totals: { currency: 'USD', final_total_minor: 4650 },
  detail: { state: 'completed' },
};

function envelope404(reason) {
  return {
    status: 'error',
    error: { code: 'PRODUCT_NOT_FOUND', message: reason, details: { error: reason } },
    detail: { error: reason },
    metadata: { request_id: 'r', timestamp: 't' },
  };
}

function fakeBackend(answer) {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    calls.push({ url, ...init });
    const out = typeof answer === 'function' ? await answer(url, init) : answer;
    return { status: out.status, text: async () => (typeof out.body === 'string' ? out.body : JSON.stringify(out.body)) };
  }
  return { calls, fetchImpl };
}

function client(answer, auth = FULL_AUTH, extra = {}) {
  const backend = fakeBackend(answer);
  const c = createAgentPurchaseReadClient({ baseUrl: 'https://backend.example/', authHeaders: auth, fetchImpl: backend.fetchImpl, ...extra });
  return { c, backend };
}

test('accepted: one GET to the unified path with the caller\'s two headers, body returned whole', async () => {
  const { c, backend } = client({ status: 200, body: PURCHASE });
  const out = await c.getPurchase(PID);
  assert.deepEqual(out, { kind: 'accepted', purchase: PURCHASE });
  assert.equal(backend.calls.length, 1);
  assert.equal(backend.calls[0].url, `https://backend.example${AGENT_PURCHASES_PATH}/${PID}`);
  assert.equal(backend.calls[0].method, 'GET');
  assert.equal(backend.calls[0].redirect, 'error');
  assert.equal(backend.calls[0].headers['X-API-Key'], API_KEY);
  assert.equal(backend.calls[0].headers['X-Agent-User-JWT'], USER_JWT);
});

test('a 200 for a DIFFERENT purchase, or without a state, is malformed, never accepted', async () => {
  for (const body of [{ ...PURCHASE, purchase_id: 'pp_ffffffffffffffffffffffff' }, { ...PURCHASE, state: undefined }, [PURCHASE], 'not json']) {
    const { c } = client({ status: 200, body });
    assert.deepEqual(await c.getPurchase(PID), { kind: 'unavailable', code: 'malformed' });
  }
});

test('404 purchase_not_found is not_found; every other refusal is unavailable, never a statement about the purchase', async () => {
  assert.deepEqual(await client({ status: 404, body: envelope404('purchase_not_found') }).c.getPurchase(PID),
    { kind: 'not_found', code: 'purchase_not_found' });
  const dark = await client({ status: 404, body: envelope404('not_available') }).c.getPurchase(PID);
  assert.equal(dark.kind, 'unavailable');
  assert.equal(dark.code, 'not_available');
  const bare404 = await client({ status: 404, body: '' }).c.getPurchase(PID);
  assert.equal(bare404.kind, 'unavailable', 'a 404 without the backend envelope (a platform 404) is not an owner miss');
  for (const status of [403, 429, 503, 500]) {
    const out = await client({ status, body: { detail: { error: 'state_unmapped' } } }).c.getPurchase(PID);
    assert.equal(out.kind, 'unavailable', String(status));
  }
});

test('a 401 is the backend refusing the caller (rejected, non-retriable); a 403 stays unavailable (our IAM hop)', async () => {
  const lower = await client({ status: 401, body: { detail: { error: 'agent_user_required' } } }).c.getPurchase(PID);
  assert.deepEqual(lower, { kind: 'rejected' });
  const upper = await client({ status: 401, body: { detail: { error: 'AGENT_USER_JWT_INVALID', message: 'x' } } }).c.getPurchase(PID);
  assert.deepEqual(upper, { kind: 'rejected' }, 'an uppercase backend code is still a caller refusal');
  const forbidden = await client({ status: 403, body: '' }).c.getPurchase(PID);
  assert.equal(forbidden.kind, 'unavailable');
});

test('transport failure and timeout are unavailable', async () => {
  const broken = await client(async () => { throw new Error('ECONNRESET'); }).c.getPurchase(PID);
  assert.deepEqual(broken, { kind: 'unavailable', code: 'transport' });
  const slow = client(async (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }), FULL_AUTH, { timeoutMs: 50 });
  assert.deepEqual(await slow.c.getPurchase(PID), { kind: 'unavailable', code: 'timeout' });
});

test('no caller key or no buyer token: unauthenticated and NO request', async () => {
  for (const auth of [() => ({ 'X-Agent-User-JWT': USER_JWT }), () => ({ 'X-API-Key': API_KEY }), () => { throw new Error('ctx'); }]) {
    const { c, backend } = client({ status: 200, body: PURCHASE }, auth);
    assert.deepEqual(await c.getPurchase(PID), { kind: 'unauthenticated' });
    assert.equal(backend.calls.length, 0);
  }
});

test('an rp_ id is accepted when the body names it as rail_purchase_id, and the answer still carries a pp_ id', async () => {
  const RID = 'rp_0123456789abcdef01234567';
  const { c, backend } = client({ status: 200, body: PURCHASE });
  assert.deepEqual(await c.getPurchase(RID), { kind: 'accepted', purchase: PURCHASE });
  assert.equal(backend.calls[0].url.endsWith(`/${RID}`), true);
  const other = client({ status: 200, body: { ...PURCHASE, rail_purchase_id: 'rp_ffffffffffffffffffffffff' } });
  assert.deepEqual(await other.c.getPurchase(RID), { kind: 'unavailable', code: 'malformed' });
  const noPp = client({ status: 200, body: { ...PURCHASE, purchase_id: RID } });
  assert.deepEqual(await noPp.c.getPurchase(RID), { kind: 'unavailable', code: 'malformed' }, 'purchase_id must be a pp_ id');
});

test('the client and the executor match the same ids (no drift)', async () => {
  const { AGENT_PURCHASE_ID_RE } = require('../src/services/agentPurchaseReadClient');
  const executor = await import('../safety-kernel/src/protocol/canonicalExecutor.js');
  assert.equal(AGENT_PURCHASE_ID_RE.source, executor.AGENT_PURCHASE_ID_RE.source);
  assert.equal(AGENT_PURCHASE_ID_RE.flags, executor.AGENT_PURCHASE_ID_RE.flags);
});

test('only a well-formed pp_/rp_ id is ever sent', async () => {
  for (const id of ['xp_0123456789abcdef01234567', 'pp_short', 'pp_0123456789ABCDEF01234567', `${PID}/../x`, '', null]) {
    const { c, backend } = client({ status: 200, body: PURCHASE });
    assert.deepEqual(await c.getPurchase(id), { kind: 'not_found', code: 'invalid_id' });
    assert.equal(backend.calls.length, 0);
  }
});

test('logs carry no id, header or body', async () => {
  const lines = [];
  const logger = { info: (f) => lines.push(JSON.stringify(f)), warn: (f) => lines.push(JSON.stringify(f)) };
  await client({ status: 200, body: PURCHASE }, FULL_AUTH, { logger }).c.getPurchase(PID);
  await client({ status: 404, body: envelope404('purchase_not_found') }, FULL_AUTH, { logger }).c.getPurchase(PID);
  const text = lines.join('\n');
  for (const secret of [PID, API_KEY, USER_JWT, 'ord_merchant_1']) assert.equal(text.includes(secret), false, secret);
  assert.ok(lines.length >= 2);
});

// ── production wiring (src/server.js) ─────────────────────────────────────────────────────────────

test('server wiring: caller headers only, never the internal key; the dial gates the read per call', async (t) => {
  const priorKey = process.env.PIVOTA_API_KEY;
  t.after(() => { if (priorKey === undefined) delete process.env.PIVOTA_API_KEY; else process.env.PIVOTA_API_KEY = priorKey; });
  process.env.PIVOTA_API_KEY = priorKey || 'internal-key-fixture';
  const server = require('../src/server');
  const strict = server._debug.__agentCheckoutStrict;
  const backend = fakeBackend({ status: 200, body: PURCHASE });
  const c = strict.buildAgentPurchaseReadClient(null, { fetchImpl: backend.fetchImpl, baseUrl: 'https://backend.example' });
  const read = strict.buildReadAgentPurchase(c);

  const prior = process.env.AGENT_PURCHASE_ORDER_READ_ENABLED;
  try {
    delete process.env.AGENT_PURCHASE_ORDER_READ_ENABLED;
    assert.equal(strict.isAgentPurchaseOrderReadEnabled(), false, 'default OFF');
    const off = await strict.runInInvokeAuthContextForTest({ api_key: API_KEY, agent_user_jwt: USER_JWT }, () => read(PID));
    assert.equal(off, null, 'dial off: not handled, the kernel path answers');
    assert.equal(backend.calls.length, 0);

    process.env.AGENT_PURCHASE_ORDER_READ_ENABLED = 'true';
    const on = await strict.runInInvokeAuthContextForTest({ api_key: API_KEY, agent_user_jwt: USER_JWT, buyer_ref: 'b' }, () => read(PID));
    assert.equal(on.kind, 'accepted');
    assert.equal(backend.calls[0].headers['X-API-Key'], API_KEY);
    assert.equal(backend.calls[0].headers['X-Agent-User-JWT'], USER_JWT);
    assert.equal(Object.hasOwn(backend.calls[0].headers, 'X-Buyer-Ref'), false);

    const noKey = await strict.runInInvokeAuthContextForTest({ agent_user_jwt: USER_JWT }, () => read(PID));
    assert.equal(noKey.kind, 'unauthenticated', 'no caller key -> no request, NOT the internal key');
    assert.equal(backend.calls.length, 1);

    const mismatch = await strict.runInInvokeAuthContextForTest(
      { api_key: API_KEY, agent_user_jwt: USER_JWT, agent_id: 'agent_a' }, () => read(PID, { agent_id: 'agent_b' }));
    assert.deepEqual(mismatch, { kind: 'identity_mismatch' }, 'ctx and request name different agents -> refuse');
    assert.equal(backend.calls.length, 1, 'no request on a mismatch');
    const same = await strict.runInInvokeAuthContextForTest(
      { api_key: API_KEY, agent_user_jwt: USER_JWT, agent_id: 'agent_a' }, () => read(PID, { agent_id: 'agent_a' }));
    assert.equal(same.kind, 'accepted');
  } finally {
    if (prior === undefined) delete process.env.AGENT_PURCHASE_ORDER_READ_ENABLED;
    else process.env.AGENT_PURCHASE_ORDER_READ_ENABLED = prior;
  }
});

const receipt = {
  order_id: PID, status: 'completed', merchant_domain: 'shop.example',
  product_name: 'Crème légère', variant_title: null, quantity: 1, currency: 'EUR', final_total_minor: 4650,
  placed_at: '2026-12-18T20:30:12.000001Z',
};

test('recent orders project only receipt fields and pass the last pp_ cursor to the next independent read', async () => {
  const other = { ...receipt, order_id: 'pp_' + '0'.repeat(24), product_name: null, variant_title: '30 ml' };
  const extra = { merchant_order_number: 'secret', detail: { email: 'buyer@store.example' },
    next_action: { url: 'https://private.example' }, rail_purchase_id: 'ap_' + '1'.repeat(24) };
  const { c, backend } = client(url => url.includes('before=')
    ? { status: 200, body: { orders: [other], next_before: null } }
    : { status: 200, body: { ...extra, orders: [{ ...receipt, ...extra }], next_before: PID } },
    () => ({ ...FULL_AUTH(), Authorization: 'never-forward' }));
  const first = await c.listRecentOrders({ limit: 1 });
  assert.deepEqual(first, { kind: 'accepted', page: { orders: [receipt], next_before: PID } });
  const last = await c.listRecentOrders({ limit: 1, before: first.page.next_before });
  assert.deepEqual(last, { kind: 'accepted', page: { orders: [other], next_before: null } });
  assert.equal(backend.calls.length, 2);
  assert.equal(backend.calls[1].url, 'https://backend.example/agent/v2/commerce/purchases/history/recent?limit=1&before=' + PID);
  for (const call of backend.calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'error');
    assert.deepEqual(call.headers, { ...FULL_AUTH(), 'Cache-Control': 'no-store', Accept: 'application/json' });
  }
});

test('recent orders refuse invalid arguments or absent and mixed credentials before any request', async () => {
  const { c, backend } = client({});
  for (const args of [null, [], '5', { buyer_id: 'x' }, { limit: 1.5 }, { limit: null }, { limit: 11 },
    { before: '' }, { before: null }, { before: PID.toUpperCase() }, { before: [PID] }, { before: PID + '&override' }]) {
    assert.equal((await c.listRecentOrders(args)).kind, 'invalid');
  }
  assert.equal(backend.calls.length, 0);
  for (const supplied of [{}, { 'X-API-Key': API_KEY }, { 'X-Agent-User-JWT': USER_JWT },
    { ...FULL_AUTH(), 'X-Pivota-Purchase-OAuth': 'other' }]) {
    const missing = client({}, () => supplied);
    assert.equal((await missing.c.listRecentOrders({})).kind, 'unauthenticated');
    assert.equal(missing.backend.calls.length, 0);
  }
});

test('recent orders preserve an authoritative zero total on a completed VIC receipt', async () => {
  const page = { orders: [{ ...receipt, final_total_minor: 0 }], next_before: null };
  const { c } = client({ status: 200, body: page });
  assert.deepEqual(await c.listRecentOrders({}), { kind: 'accepted', page });
});

test('recent orders fail the whole page for malformed, incomplete, unsafe or repeated records', async () => {
  const read = (body, query = {}) => client({ status: 200, body }).c.listRecentOrders(query);
  const badRows = [
    { order_id: 'ap_' + '0'.repeat(24) }, { order_id: [PID] }, { status: 'failed' },
    { merchant_domain: 'shop.example/token' }, { merchant_domain: 'a..shop.example' },
    { product_name: 'a@shop.example' }, { product_name: 'a'.repeat(161) }, { product_name: { url: 'hidden' } },
    { variant_title: 'ＨＴＴＰＳ：／／bad' }, { variant_title: 'Buyer\u202e' }, { variant_title: 'https://bad' },
    { variant_title: 'ap_' + '0'.repeat(24) }, { quantity: 0 }, { quantity: 100 }, { quantity: 0.1 },
    { currency: 'usd' }, { final_total_minor: -1 }, { final_total_minor: '12' }, { final_total_minor: 2 ** 53 },
    { placed_at: '2026-02-31T12:00:00Z' }, { placed_at: null }, { placed_at: '2026-12-19' },
  ];
  for (const changed of badRows) {
    const malformed = { ...receipt, order_id: 'pp_' + '0'.repeat(24), ...changed };
    assert.equal((await read({ orders: [receipt, malformed], next_before: null })).kind, 'unavailable', JSON.stringify(changed));
  }
  for (const body of ['not JSON', {}, { orders: [] }, { orders: [], next_before: PID },
    { orders: [receipt], next_before: 'pp_' + '0'.repeat(24) }, { orders: [receipt, receipt], next_before: null },
    { orders: [receipt], next_before: PID }]) {
    assert.equal((await read(body)).kind, 'unavailable');
  }
  assert.equal((await read({ orders: [receipt], next_before: null }, { before: PID })).kind, 'unavailable');
  assert.equal((await read({ orders: [receipt, receipt], next_before: null }, { limit: 1 })).kind, 'unavailable');
});
